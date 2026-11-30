/**
 * 原版插件的安装、更新与卸载
 * ========================
 *
 * 安装：下载 zip、剥掉顶层目录解压到 `runtime/plugins/<名字>`、按需装依赖。
 *
 * 为什么用 zip 而不是 git clone：用户机器不一定有 git，而 GitHub 的 codeload
 * 直链稳定、没有 .git 目录（省一半体积）。解压交给系统自带的 `tar`——
 * Windows 10 以后的 bsdtar 能直接解 zip，不用额外依赖。
 *
 * 国内网络下 codeload 经常连不上，所以带一组镜像，按顺序试。
 *
 * 更新要「知道从哪来」：原版插件的 `package.json` 普遍不写 `repository`
 * （miao 就没写），所以安装时把 `owner/repo` 记到共享根的 `sources.json`。
 * 没记录来源的插件不猜，直接在面板上说「来源未知，重新装一次即可记录」。
 *
 * 链接安装（`linkPlugin`）：插件源码在本机另一处时，建一个目录联结指过去，
 * 不下载、不复制 —— 改源码立刻生效，适合自己开发的原版插件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { zyunzaiPluginsDir, downloadDir, sharedRoot, runtimeDir } from './paths.mjs';
import { fetchBuffer, fetchJson } from './net.mjs';
import { unzipTo } from './unzip.mjs';

const run = promisify(execFile);

/**
 * 原版插件目录，即 TRSS 的 `plugins/`。
 * 用函数不用常量：共享根是在 startCompat 时才确定的，模块加载期还拿不到。
 */
const ZYUNZAI_DIR = () => zyunzaiPluginsDir();

/* ---------------- 来源记录 ---------------- */

/** 安装来源档案：`{ [插件id]: { owner, repo, ref, at } }` */
function sourcesFile () {
  return path.join(sharedRoot(), 'sources.json');
}

function readSources () {
  try {
    return JSON.parse(fs.readFileSync(sourcesFile(), 'utf8'));
  } catch {
    return {};
  }
}

function recordSource (id, patch) {
  const all = readSources();
  all[id] = { ...(all[id] ?? {}), ...patch, at: Date.now() };
  try {
    fs.writeFileSync(sourcesFile(), JSON.stringify(all, null, 2), 'utf8');
  } catch { /* 记录失败不影响安装本身 */ }
  return all[id];
}

/** 插件来源（给面板用）；没有记录就返回 null */
export function sourceOf (id) {
  return readSources()[id] ?? null;
}

/** 全部来源记录（市场用它判断单文件插件装过没） */
export function allSources () {
  return readSources();
}

/** 把 `owner/repo`、GitHub/Gitee 完整 URL 统一成 { owner, repo, host } */
export function parseRepo (input) {
  const s = String(input ?? '').trim();
  const gh = s.match(/github\.com[:/]+([^/]+)\/([^/#?]+)/i);
  const ge = s.match(/gitee\.com[:/]+([^/]+)\/([^/#?]+)/i);
  const m = gh || ge || s.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!m) throw new Error(`看不懂的仓库地址：${s}（要 owner/repo 或 GitHub/Gitee 链接）`);
  return { owner: m[1], repo: m[2].replace(/\.git$/i, ''), host: gh ? 'github' : ge ? 'gitee' : '' };
}

/** 源参数归一：auto / gitee / github，其它值当 auto */
export function normalizeSource (source, fallback = 'auto') {
  const v = String(source ?? '').toLowerCase();
  return v === 'gitee' || v === 'github' ? v : fallback;
}

/**
 * 下载到临时文件，返回字节数。
 *
 * 代理 / 镜像的顺序全在 `net.mjs` 里统一处理：国内直连 codeload 经常超时，
 * 走 `HTTPS_PROXY` 或 ghproxy 前缀都能救回来。
 */
async function download (url, dest, log) {
  const r = await fetchBuffer(url, { mirrors: true, timeout: 90_000 });
  if (r.body.length < 1024) throw new Error(`下载到的文件过小（${r.body.length} 字节），可能被拦截`);
  /**
   * 状态码 200 也可能是网页：Gitee 对某些仓库（要求登录 / 归档过大）回的是
   * 「下载仓库」页面。zip 一定以 `PK` 开头，不是就明说，别让用户去猜解压失败。
   */
  if (r.body[0] === 0x3c /* '<' */) {
    throw new Error('下载到的是网页而不是压缩包：Gitee 可能要求登录或该仓库归档过大，请到仓库页面手动下载');
  }
  fs.writeFileSync(dest, r.body);
  log?.info?.(`[yunzai-compat] 已下载（${Math.round(r.body.length / 1024)} KB，${r.via}）`);
  return r.body.length;
}

/**
 * 解压 zip 并落到插件目录。
 *
 * 解压走自带的 `unzip.mjs`（纯 zlib），**不再调用系统的 tar**：
 * Windows 上的 bsdtar 会把 `C:\x.zip` 的冒号当远程主机，Git Bash 里的 GNU tar
 * 则完全不认 zip —— 同一段代码在两种启动方式下行为不同（2026-11-30 实测）。
 *
 * 中转目录放在下载目录里（和最终位置同一个共享根），最后一步 `rename` 是原子的。
 */
/**
 * 解压并落到插件目录，**保留用户自己的 config/ 与 data/**。
 *
 * 为什么必须保留：这个安装器是「整目录替换」，而插件的用户数据就住在插件目录里 ——
 * 锅巴的账号密码与主题在 `config/application.yaml`，miao 的设置和米游社 cookie 也在这里。
 * 不保留的后果是「一键更新」等于「一键清配置」，用户装一次锅巴就要重设一次密码。
 *
 * 合并语义（不是简单覆盖）：
 *   - 旧目录里**有的文件** → 覆盖新包的同名文件（用户的改动优先）
 *   - 旧目录里**没有的文件** → 保留新包的（新版本新增的配置项不丢）
 *
 * 超过体积上限就跳过备份并记日志：某些插件把图片缓存塞在 data/ 里，几十上百 MB，
 * 每次更新都搬一遍不划算，而那些东西丢了也能重新生成。
 */
const KEEP_DIRS = ['config', 'data'];
const KEEP_MAX_BYTES = 64 * 1024 * 1024;

function dirSize (dir) {
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirSize(p);
      else if (e.isFile()) total += fs.statSync(p).size;
    } catch { /* 读不到就当 0 */ }
  }
  return total;
}

/** 把 backup 里的文件按相对路径覆盖到 dest（dest 里 backup 没有的文件保持不动） */
function mergeInto (backup, dest) {
  let entries = [];
  try {
    entries = fs.readdirSync(backup, { withFileTypes: true });
  } catch {
    return 0;
  }
  let n = 0;
  for (const e of entries) {
    const src = path.join(backup, e.name);
    const target = path.join(dest, e.name);
    if (e.isDirectory()) {
      fs.mkdirSync(target, { recursive: true });
      n += mergeInto(src, target);
    } else if (e.isFile()) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(src, target);
      n += 1;
    }
  }
  return n;
}

async function installZip (zipFile, dest, { log } = {}) {
  const work = path.dirname(zipFile);
  const staging = path.join(work, `extract-${Date.now()}`);
  const r = unzipTo(zipFile, staging, { strip: 1 });
  if (!r.files) throw new Error('zip 里没有文件');

  /** 覆盖前先把用户数据搬出来（跨盘也不怕，这里用复制不用 rename） */
  const backup = path.join(work, `keep-${Date.now()}`);
  const saved = [];
  if (fs.existsSync(dest)) {
    for (const dir of KEEP_DIRS) {
      const src = path.join(dest, dir);
      if (!fs.existsSync(src)) continue;
      const size = dirSize(src);
      if (size > KEEP_MAX_BYTES) {
        log?.warn?.(`[yunzai-compat] ${dir}/ 有 ${Math.round(size / 1024 / 1024)}MB，超过 ${KEEP_MAX_BYTES / 1024 / 1024}MB，本次不备份`);
        continue;
      }
      try {
        fs.mkdirSync(backup, { recursive: true });
        fs.cpSync(src, path.join(backup, dir), { recursive: true });
        saved.push(dir);
      } catch (e) {
        log?.warn?.(`[yunzai-compat] 备份 ${dir}/ 失败，本次更新会丢失里面的改动：${e.message}`);
      }
    }
  }

  removeEntry(dest);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(staging, dest);
  } catch {
    /** 跨盘时 rename 会 EXDEV，退回复制 */
    fs.cpSync(staging, dest, { recursive: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }

  let restored = 0;
  for (const dir of saved) {
    try {
      restored += mergeInto(path.join(backup, dir), path.join(dest, dir));
    } catch (e) {
      log?.warn?.(`[yunzai-compat] 还原 ${dir}/ 失败：${e.message}`);
    }
  }
  if (backup) fs.rmSync(backup, { recursive: true, force: true });
  if (restored) log?.info?.(`[yunzai-compat] 已保留 ${restored} 个配置文件/数据文件`);
}

/** 读已装插件的元信息 */
function pluginInfo (id) {
  const dir = path.join(ZYUNZAI_DIR(), id);
  const info = { id, dir, version: '', name: id, hasIndex: false, linked: false, link: '' };
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      info.linked = true;
      try {
        info.link = fs.readlinkSync(dir);
      } catch { /* 读不到就这样展示成链接 */ }
    }
    const pkgFile = path.join(dir, 'package.json');
    if (fs.existsSync(pkgFile)) {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      info.version = pkg.version ?? '';
      info.name = pkg.name ?? id;
    }
    info.hasIndex = ['index.js', 'index.mjs', 'main.js'].some((f) => fs.existsSync(path.join(dir, f)));
    info.mtime = st.mtimeMs;
  } catch { /* 目录读不到就按空处理 */ }
  return info;
}

/**
 * 已装列表。
 *
 * `example/` 是个特例：TRSS 的加载器对「没有 index.js 的目录」会把里面每个 `.js`
 * 各当一个插件，所以 `plugins/example/*.js` 是若干独立插件，不是「一个叫 example
 * 的插件」。这里把它们摊平展示，否则面板上会多出一条「example · 缺入口」的假条目。
 */
export function listPlugins () {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(ZYUNZAI_DIR(), { withFileTypes: true }).filter((d) => !d.name.startsWith('.'));
  } catch {
    return out;
  }
  for (const d of entries) {
    const full = path.join(ZYUNZAI_DIR(), d.name);
    const isExampleDir = d.name === 'example' && !fs.existsSync(path.join(full, 'index.js'));
    if (isExampleDir) {
      let files = [];
      try {
        files = fs.readdirSync(full).filter((f) => f.endsWith('.js'));
      } catch { /* 读不到就当空目录 */ }
      for (const f of files) {
        out.push({
          id: `example/${f}`,
          dir: path.join(full, f),
          version: '',
          name: f.replace(/\.js$/, ''),
          hasIndex: true,
          linked: false,
          link: '',
          singleFile: true,
          mtime: safeMtime(path.join(full, f)),
        });
      }
      continue;
    }
    out.push(pluginInfo(d.name));
  }
  return out;
}

function safeMtime (p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** 装完之后只补**真正缺的**依赖，见 `deps.mjs` */
async function installOwnDeps (id, { log } = {}) {
  const { depsReport, installMissing } = await import('./deps.mjs');
  const report = depsReport();
  const miss = report.missing.filter((m) => m.plugin === id);
  if (!miss.length) {
    log?.info?.(`[yunzai-compat] ${id} 的依赖在运行时里都已有，跳过安装`);
    return { installed: [], skipped: true };
  }
  return installMissing(miss, { log });
}

/**
 * 安装一个原版插件。
 * @param {string} input `owner/repo` 或 GitHub 链接
 * @param {object} opts
 * @param {object} opts.log
 * @param {boolean} [opts.withDeps] 是否顺带装它自己缺的 npm 依赖，默认 true
 * @param {string} [opts.tag] 装指定 tag（更新时用）；不给就装默认分支
 */
export async function installPlugin (input, { log, withDeps = true, tag = '', source = 'auto' } = {}) {
  const parsed = parseRepo(input);
  const { owner, repo } = parsed;
  const src = normalizeSource(source, parsed.host || 'auto');

  /**
   * 源选择。默认 auto = Gitee 优先，失败回退 GitHub —— 国内 Gitee 直连快得多，
   * 而 miao 这类 400MB+ 的仓库走 GitHub codeload 经常断。
   * 显式 gitee 只走 Gitee（失败就报，不偷偷换源）；显式 github 只走 GitHub。
   */
  if (src === 'gitee') return installGiteePlugin(owner, repo, { log, withDeps, tag });
  if (src === 'auto') {
    try {
      return await installGiteePlugin(owner, repo, { log, withDeps, tag });
    } catch (e) {
      log?.warn?.(`[yunzai-compat] Gitee 安装 ${owner}/${repo} 失败，回退 GitHub：${e?.message ?? e}`);
    }
  }

  /**
   * 默认分支要从 API 问；但 api.github.com 有匿名限流（60 次/小时），
   * 批量装插件时很容易撞上。撞上就按 master → main 顺序试 —— 这两个覆盖了
   * 绝大多数仓库，而且失败只是多下一次。
   */
  let branch = '';
  if (!tag) {
    try {
      const meta = await fetchJson(`https://api.github.com/repos/${owner}/${repo}`);
      branch = String(meta.default_branch || '');
    } catch { /* 限流 / 网络问题，走下面的兜底 */ }
  }
  const id = repo;
  const dest = path.join(ZYUNZAI_DIR(), id);
  const ref = tag ? `refs/tags/${tag}` : `refs/heads/${branch || 'master'}`;
  const zipUrl = `https://codeload.github.com/${owner}/${repo}/zip/${ref}`;
  fs.mkdirSync(downloadDir(), { recursive: true });
  const tmp = path.join(downloadDir(), `yunzai-${id}-${Date.now()}.zip`);
  log?.info?.(`[yunzai-compat] 下载 ${owner}/${repo}@${tag || branch || 'master'}`);

  let size = 0;
  if (tag || branch) {
    size = await download(zipUrl, tmp, log);
  } else {
    /** 不知道分支：master 不行换 main */
    try {
      size = await download(zipUrl, tmp, log);
      branch = 'master';
    } catch (e) {
      const alt = `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/main`;
      size = await download(alt, tmp, log);
      branch = 'main';
    }
  }

  await installZip(tmp, dest, { log });
  fs.rmSync(tmp, { force: true });

  recordSource(id, { owner, repo, ref: tag || branch, host: 'github' });

  let deps = { skipped: true };
  if (withDeps) deps = await installOwnDeps(id, { log });

  const info = pluginInfo(id);
  log?.info?.(`[yunzai-compat] 已安装 ${id} v${info.version || '?'}（${Math.round(size / 1024)} KB）`);
  return { id, version: info.version, branch: tag || branch, bytes: size, deps };
}

/**
 * 从 Gitee 安装（插件市场里不少老插件只在 Gitee 有）。
 *
 * Gitee 没有 codeload，归档地址是 `/repository/archive/<分支>.zip`；
 * 同样不知道分支，master → main 试。Gitee 在国内直连很快，不需要镜像。
 */
export async function installGiteePlugin (owner, repo, { log, withDeps = true, tag = '' } = {}) {
  const id = repo;
  const dest = path.join(ZYUNZAI_DIR(), id);
  fs.mkdirSync(downloadDir(), { recursive: true });
  const tmp = path.join(downloadDir(), `yunzai-${id}-${Date.now()}.zip`);

  let branch = '';
  let lastErr = null;
  const refs = tag ? [tag] : ['master', 'main'];
  for (const b of refs) {
    try {
      const url = `https://gitee.com/${owner}/${repo}/repository/archive/${b}.zip`;
      log?.info?.(`[yunzai-compat] 下载 gitee ${owner}/${repo}@${b}`);
      await download(url, tmp, log);
      branch = b;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!branch) throw new Error(`Gitee 下载失败：${lastErr?.message ?? '未知原因'}`);

  await installZip(tmp, dest, { log });
  fs.rmSync(tmp, { force: true });
  recordSource(id, { owner, repo, ref: branch, host: 'gitee' });

  let deps = { skipped: true };
  if (withDeps) deps = await installOwnDeps(id, { log });

  const info = pluginInfo(id);
  log?.info?.(`[yunzai-compat] 已安装 ${id}（来自 Gitee，v${info.version || '?'}）`);
  return { id, version: info.version, branch, host: 'gitee', deps };
}

/**
 * 单文件插件的安装。
 *
 * TRSS 的加载器扫 `plugins/` 下每个**目录**：目录里有 `index.js` 就当一个插件，
 * 没有就把目录里每个 `.js` 各当一个插件。所以单文件插件统一放进 `plugins/example/`，
 * 和官方 `example` 子模块同一个位置，不污染别人的目录。
 */
export async function installJsFile ({ name, url }, { log } = {}) {
  const dir = path.join(ZYUNZAI_DIR(), 'example');
  fs.mkdirSync(dir, { recursive: true });

  const base = String(name ?? '').trim().replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || `js-${Date.now()}`;
  const file = path.join(dir, `${base}.js`);

  const r = await fetchBuffer(url, { mirrors: /github|githubusercontent/i.test(url) });
  const text = r.body.toString('utf8');
  if (text.length < 200 || /^\s*<!DOCTYPE html>/i.test(text)) {
    throw new Error('下载到的不是 JS 源码（可能被重定向到网页）');
  }
  fs.writeFileSync(file, text, 'utf8');
  recordSource(`example/${path.basename(file)}`, { js: url, host: new URL(url).host });

  log?.info?.(`[yunzai-compat] 已安装单文件插件 ${path.basename(file)}（${Math.round(text.length / 1024)} KB）`);
  return { id: `example/${path.basename(file)}`, bytes: Buffer.byteLength(text), js: true };
}


/** 删掉一个目录或链接：链接只删链接本身，绝不跟着删目标 */
function removeEntry (dir) {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) fs.unlinkSync(dir);
    else fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* 不存在就跳过 */ }
}

/**
 * 从本地目录**链接安装**（不下载、不复制）。
 *
 * Windows 用 junction：不需要管理员权限，也不受「符号链接要开发者模式」限制。
 * 其他平台用普通目录符号链接。
 *
 * @param {string} localDir 本机上的插件源码目录
 */
export async function linkPlugin (localDir, { log } = {}) {
  const src = path.resolve(String(localDir ?? ''));
  if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
    throw new Error(`目录不存在：${src}`);
  }
  const hasEntry = ['index.js', 'index.mjs', 'main.js'].some((f) => fs.existsSync(path.join(src, f)));
  if (!hasEntry) throw new Error('这个目录里没有 index.js / index.mjs / main.js，不像是 yunzai 插件');

  let id = path.basename(src);
  const pkgFile = path.join(src, 'package.json');
  if (fs.existsSync(pkgFile)) {
    try {
      id = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).name || id;
    } catch { /* 名字解析失败就用目录名 */ }
  }
  if (!/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new Error(`插件名不合法：${id}`);

  const dest = path.join(ZYUNZAI_DIR(), id);
  if (fs.existsSync(dest) || isLink(dest)) {
    throw new Error(`已经装过同名插件：${id}，请先卸载`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
  recordSource(id, { linked: true, owner: '', repo: '', path: src, ref: '' });

  const info = pluginInfo(id);
  log?.info?.(`[yunzai-compat] 已链接 ${id} → ${src}`);
  return { id, version: info.version, linked: true, path: src };
}

function isLink (dir) {
  try {
    return fs.lstatSync(dir).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 去掉版本号前缀的 v / V，用来比较 */
const bare = (v) => String(v ?? '').trim().replace(/^v/i, '');

/**
 * 查最新版本。
 *
 * 来源只有两种：`sources.json` 里记的 owner/repo，或者插件 `package.json`
 * 自己写的 `repository` / `homepage`。都没有就明说「来源未知」——
 * 瞎猜一个仓库去覆盖用户的插件比不更新危险得多。
 *
 * @returns {Promise<{ok:boolean, id:string, local:string, latest?:string, repo?:string, behind?:boolean, error?:string}>}
 */
export async function checkUpdate (id) {
  const rec0 = sourceOf(id);
  /** 单文件插件没有版本号，也没有 tag 可对，重新装一次就是更新 */
  if (rec0?.js) return { ok: true, id, local: '', js: true, note: '单文件插件，重新安装即为更新' };

  const local = pluginInfo(id);
  if (local.linked) return { ok: true, id, local: local.version, linked: true, note: '链接安装，更新请直接改源目录' };

  let owner = '';
  let repo = '';
  const rec = sourceOf(id);
  if (rec?.owner && rec?.repo) {
    owner = rec.owner;
    repo = rec.repo;
  } else {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ZYUNZAI_DIR(), id, 'package.json'), 'utf8'));
      const url = String(pkg.repository?.url ?? pkg.repository ?? pkg.homepage ?? '');
      const m = url.match(/github\.com[:/]+([^/]+)\/([^/#?]+)/i);
      if (m) {
        owner = m[1];
        repo = m[2].replace(/\.git$/i, '');
      }
    } catch { /* 没有 package.json 就只能认「来源未知」 */ }
  }
  if (!owner || !repo) {
    return { ok: false, id, local: local.version, error: '来源未知：这个插件不是通过面板装的，重新安装一次即可记录来源' };
  }

  /**
   * Gitee 没有稳定的匿名 tag API（不登录基本拿不到），所以不做版本比对：
   * 直接提供「重装默认分支」这个出口，行为上和更新等价。
   */
  if (rec?.host === 'gitee') {
    return {
      ok: true,
      id,
      local: local.version,
      latest: '',
      tag: '',
      repo: `gitee.com/${owner}/${repo}`,
      noTag: true,
      behind: false,
      note: 'Gitee 仓库，更新请重装默认分支',
    };
  }

  let tag = '';
  let apiError = '';
  try {
    const rel = await fetchJson(`https://api.github.com/repos/${owner}/${repo}/releases/latest`);
    tag = String(rel.tag_name ?? rel.name ?? '');
  } catch (e) {
    /** 404 = 没发过 Release，正常；其他（403 限流 / 网络）记下来 */
    if (!/HTTP 404/.test(e?.message ?? '')) apiError = e?.message ?? String(e);
  }
  if (!tag && !apiError) {
    try {
      const tags = await fetchJson(`https://api.github.com/repos/${owner}/${repo}/tags`);
      tag = String(tags?.[0]?.name ?? '');
    } catch (e) {
      apiError = e?.message ?? String(e);
    }
  }
  if (apiError) {
    return { ok: false, id, local: local.version, repo: `${owner}/${repo}`, error: `查询失败：${apiError}` };
  }
  if (!tag) {
    /**
     * 仓库确实没打 tag（miao-plugin 就是这种：只发 commit）。
     * 这时比不了版本号，但「重装默认分支」仍然有意义，页面上给这个出口。
     */
    return {
      ok: true,
      id,
      local: local.version,
      latest: '',
      tag: '',
      repo: `${owner}/${repo}`,
      noTag: true,
      behind: false,
      note: '仓库没有 tag / Release，只能重装默认分支',
    };
  }

  return {
    ok: true,
    id,
    local: local.version,
    latest: bare(tag),
    tag,
    repo: `${owner}/${repo}`,
    behind: Boolean(local.version) && bare(tag) !== bare(local.version),
  };
}

/** 卸载：只删目录（或链接），不动共享依赖 */
export async function uninstallPlugin (id, { log } = {}) {
  const base = ZYUNZAI_DIR();
  const name = String(id ?? '');
  /**
   * 两道防线：先按插件名白名单挡住 `../xx`、`a/b` 这类输入（和 settings.pluginDir
   * 同一套规则），再用 relative 复核最终落点。原先只判 `dir.startsWith(base)`，
   * `../plugins-evil` 拼出来是 `.../plugins-evil`，仍以 `.../plugins` 开头，
   * 会递归删掉 plugins/ 同级目录 —— 那不是插件，是别人的数据。
   */
  if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') {
    throw new Error('非法的插件名');
  }
  const dir = path.join(base, name);
  const inside = path.relative(path.resolve(base), path.resolve(dir));
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new Error('非法的插件名');
  }
  removeEntry(dir);
  try {
    const all = readSources();
    if (all[id]) {
      delete all[id];
      fs.writeFileSync(sourcesFile(), JSON.stringify(all, null, 2), 'utf8');
    }
  } catch { /* 来源档案清不掉不影响卸载 */ }
  log?.info?.(`[yunzai-compat] 已卸载 ${id}`);
  return true;
}

/* ---------------- 资源完整性 ---------------- */

/**
 * 少数插件把大资源放在仓库里（miao 的 resources/ 有 6000+ 张图、400MB+），
 * 下载中断时 zip 可能解出「代码在、图片丢」的残缺目录，装完看不出问题，
 * 用起来才发现帮助图白底。这里按插件做最小校验。
 *
 * 只校验已知的大资源插件，避免误伤：普通插件只要入口文件在就算装好。
 * 校验失败不自动回滚（用户可能装的是裁剪版），只报错并提示重装。
 */
const ASSET_RULES = {
  'miao-plugin': { dir: 'resources', exts: ['.webp', '.png', '.jpg', '.jpeg'], min: 10 },
};

export function verifyPluginAssets (id, { log } = {}) {
  const rule = ASSET_RULES[String(id ?? '').toLowerCase()];
  if (!rule) return { ok: true, checked: false };

  const dir = path.join(ZYUNZAI_DIR(), String(id), rule.dir);
  let count = 0;
  const walk = (p, depth) => {
    if (depth > 6 || count >= (rule.min ?? 10)) return;
    let entries;
    try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (count >= (rule.min ?? 10)) break;
      const full = path.join(p, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (rule.exts.some((x) => e.name.toLowerCase().endsWith(x))) count += 1;
    }
  };
  walk(dir, 0);

  if (count < (rule.min ?? 10)) {
    const error = `${id} 资源不完整：${rule.dir}/ 下只找到 ${count} 张图片（至少要 ${rule.min} 张）。下载可能中断，请重装一次。`;
    log?.warn?.(`[yunzai-compat] ${error}`);
    return { ok: false, checked: true, count, min: rule.min, error };
  }
  log?.info?.(`[yunzai-compat] ${id} 资源校验通过（≥${count} 张图片）`);
  return { ok: true, checked: true, count, min: rule.min };
}

