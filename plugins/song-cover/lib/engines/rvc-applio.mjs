/**
 * 引擎适配器 · RVC / Applio（S04 实现，S07 一键安装真装）
 * ========================================================
 * 形状见 lib/CONTRACT.md §(a)。voice.files 形状：{ pth, index }（index 可空串）。
 * 安装与推理照 aurabot src/song/studio.js（MIT，固定 commit c817f1f8…）与
 * packages/modules/song/studio/env/install.ts、packages/modules/python/{index,uv}.ts
 * 的行为迁移，来源声明见 THIRD-PARTY.md。
 *
 * 约定：
 * - root 是环境根目录（绝对路径），引擎自己拼子目录：root/Applio、root/models、root/env。
 * - 子进程一律 spawn(cmd, argsArray, { cwd, env, windowsHide:true })，禁 shell；
 *   stdout/stderr 逐行喂 log（log 只写日志/回调，绝不 console.log 到 stdout）。
 * - 超时由调用方（S05）包；这里每个 spawn 有 timeoutMs 兜底防挂死。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync, renameSync, rmSync, statSync,
  cpSync, copyFileSync, openSync, closeSync,
} from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readZip } from '../zip.mjs';
import { fetchFile } from '../downloader.mjs';
import { resolveFfmpeg } from '../envcheck.mjs';
import { readLogDelta } from '../install-log.mjs';
import { sleepSync } from '../applio-proc.mjs';

/** Applio 固定 commit（aurabot 已验证的可用版本；S20 作为未记录 commit.json 时的默认版本）。 */
export const APPLIO_COMMIT = 'c817f1f83f689ef72e0dfeb1c17ae990b9248506';
const APPLIO_ZIP_URLS = [
  `https://github.com/IAHispano/Applio/archive/${APPLIO_COMMIT}.zip`,
  `https://codeload.github.com/IAHispano/Applio/zip/${APPLIO_COMMIT}`,
];

/** 镜像 / 索引常量（照 aurabot studio/env/install.ts:25-30 迁入）。 */
export const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128';
export const TORCH_CPU_INDEX = 'https://download.pytorch.org/whl/cpu';
export const CN_PYPI = 'https://mirrors.aliyun.com/pypi/simple';
export const CN_TORCH = 'https://mirrors.aliyun.com/pytorch-wheels/cu128/';
export const CN_PYTHON = 'https://registry.npmmirror.com/-/binary/python-build-standalone';

/** RVC 预训练文件：[Applio 内相对路径, HuggingFace 相对路径, sha256]。 */
export const PREREQS = [
  ['rvc/models/predictors/rmvpe.pt', 'predictors/rmvpe.pt', '6d62215f4306e3ca278246188607209f09af3dc77ed4232efdd069798c4ec193'],
  ['rvc/models/embedders/contentvec/config.json', 'embedders/contentvec/config.json', '2ddde063b795d38d9051a7215a092fecf4cfe148b54251e38de51d88d356898b'],
  ['rvc/models/embedders/contentvec/pytorch_model.bin', 'embedders/contentvec/pytorch_model.bin', 'd8dd400e054ddf4e6be75dab5a2549db748cc99e756a097c496c099f65a4854e'],
  // S12：训练预训练（40k 采样率固定；Applio ensure_pretrained 要求 hifi-gan/f0G40k.pth + f0D40k.pth）
  ['rvc/models/pretraineds/hifi-gan/f0G40k.pth', 'pretrained_v2/f0G40k.pth', '3b2c44035e782c4b14ddc0bede9e2f4a724d025cd073f736d4f43708453adfcb'],
  ['rvc/models/pretraineds/hifi-gan/f0D40k.pth', 'pretrained_v2/f0D40k.pth', '6b6ab091e70801b28e3f41f335f2fc5f3f35c75b39ae2628d419644ec2b0fa09'],
  // S18：Applio app.py 启动预检（prerequisites_download.py）会无条件检查/下载的文件；sha 为空表示只校验落盘存在
  ['rvc/models/pretraineds/hifi-gan/f0D32k.pth', 'pretrained_v2/f0D32k.pth', ''],
  ['rvc/models/pretraineds/hifi-gan/f0G32k.pth', 'pretrained_v2/f0G32k.pth', ''],
  ['rvc/models/pretraineds/hifi-gan/f0D48k.pth', 'pretrained_v2/f0D48k.pth', ''],
  ['rvc/models/pretraineds/hifi-gan/f0G48k.pth', 'pretrained_v2/f0G48k.pth', ''],
  ['rvc/models/predictors/fcpe.pt', 'predictors/fcpe.pt', ''],
  ['rvc/models/predictors/swift.onnx', 'predictors/swift.onnx', ''],
  ['rvc/models/pretraineds/refinegan/f0D24k.pth', 'refinegan/f0D24k.pth', ''],
  ['rvc/models/pretraineds/refinegan/f0G24k.pth', 'refinegan/f0G24k.pth', ''],
  // S19：prerequisites_download.py 的 pretraineds_refinegan_list 共 4 个（补 f0D32k/f0G32k）
  ['rvc/models/pretraineds/refinegan/f0D32k.pth', 'refinegan/f0D32k.pth', ''],
  ['rvc/models/pretraineds/refinegan/f0G32k.pth', 'refinegan/f0G32k.pth', ''],
  // Applio 只在 Windows（os.name == 'nt'）下载 exe；folder_mapping_list 无 "" 键 → 落到 Applio/ffmpeg.exe、Applio/ffprobe.exe
  ...(process.platform === 'win32' ? [
    ['ffmpeg.exe', 'ffmpeg.exe', ''],
    ['ffprobe.exe', 'ffprobe.exe', ''],
  ] : []),
];
const HF_HOSTS = ['https://hf-mirror.com', 'https://huggingface.co'];

/** S18：返回 PREREQS 中 `<root>/Applio/<rel>` 不存在或 0 字节的条目。 */
export function missingPrereqs(root) {
  const applio = join(root, 'Applio');
  return PREREQS.filter(([rel]) => {
    const f = join(applio, rel);
    try {
      return !existsSync(f) || statSync(f).size === 0;
    } catch {
      return true;
    }
  });
}

function forwardRawLine(opts, line) {
  try { opts.onLog?.(String(line)); } catch { /* 忽略 */ }
}

/**
 * S18：补齐 Applio 启动预检文件（复用扩展下载器 + 下载源重排）。
 * opts: { env, fetchHead, fetchImpl, deps:{ fetch }, onProgress, verifySha }
 * 返回 { ok:true, downloaded, total } 或 { ok:false, downloaded, missing, message }。
 */
export async function ensureUiPrereqs(root, cfg, opts = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const deps = opts.deps || {};
  const fetchImpl = opts.fetchImpl || deps.fetch || fetchFile;
  const py = pythonOf(root, opts.env || process.env);
  const missing = missingPrereqs(root);
  const total = missing.length;
  if (!total) return { ok: true, downloaded: 0, total: 0 };
  let mode = 'official';
  try { mode = await sourceMode(c.pypiMirror, opts.fetchHead || fetch); } catch { mode = 'official'; }
  const note = (s) => { try { opts.onProgress?.(String(s)); } catch { /* 回调失败不影响补齐 */ } };
  const verifySha = typeof opts.verifySha === 'function'
    ? opts.verifySha
    : (typeof deps.verifySha === 'function' ? deps.verifySha : null);
  let downloaded = 0;
  // S19：补齐开始/完成提示进 onProgress（actions 会同步写 ui.json.message 与 applio-ui.log）
  note(`开始补齐 Applio 启动预检文件：缺 ${total} 个`);
  for (let i = 0; i < total; i++) {
    const [rel, hfRel, sha] = missing[i];
    const dest = join(root, 'Applio', rel);
    const urls = sourceUrls(HF_HOSTS.map((h) => `${h}/IAHispano/Applio/resolve/main/Resources/${hfRel}`), mode);
    const label = `补齐 Applio 启动预检文件 ${i + 1}/${total}：${basename(rel)}`;
    note(label);
    let lastAt = 0;
    let lastPct = -1;
    const onProgress = (done, tot) => {
      const d = Math.max(0, Number(done) || 0);
      const t = Math.max(0, Number(tot) || 0);
      const pct = t > 0 ? Math.floor((d / t) * 100) : 0;
      const nowT = Date.now();
      if (nowT - lastAt < 250 && pct - lastPct < 10 && pct < 100) return;
      lastAt = nowT;
      lastPct = pct;
      note(`${label}（${pct}%）`);
    };
    try {
      await fetchImpl(dest, urls, {
        sha256: sha || undefined, python: py, timeoutMs: 60 * 60_000, onProgress,
        // S24：下载器原始输出行（progress/retry 等）直接写进面板日志
        onRawLine: (line) => forwardRawLine(opts, line),
      });
      if (!existsSync(dest) || statSync(dest).size === 0) throw new Error('下载后的文件不存在或为空');
      if (sha && verifySha && !verifySha(dest, sha)) throw new Error('sha256 校验不通过');
      downloaded += 1;
    } catch (e) {
      const remaining = total - downloaded;
      const why = explainInstallError(e && e.message);
      return {
        ok: false,
        downloaded,
        missing: missing.slice(downloaded),
        message: `补齐 Applio 启动预检文件失败（还缺 ${remaining} 个，镜像与官方源都试过了）：${why}；可在「环境与安装」切换下载源后重试，或点「一键安装」补齐`,
      };
    }
  }
  note(`启动预检文件已补齐（${total} 个）`);
  return { ok: true, downloaded, total };
}

/** 人声分离模型下载表（照 aurabot SEPARATOR_FILES / SEPARATOR_LIST 迁入）。 */
const GH_UVR = 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models';
const GH_AS = 'https://github.com/nomadkaraoke/python-audio-separator/releases/download/model-configs';
const HF_SEP = [
  'Politrees/UVR_resources/resolve/main/models/Roformer/BandSplit',
  'datasets/SayanoAI/RVC-Studio/resolve/main/UVR',
];
const BS_ROFORMER = 'model_bs_roformer_ep_317_sdr_12.9755';
export const SEPARATOR_FILES = {
  [`${BS_ROFORMER}.ckpt`]: [
    [
      `${BS_ROFORMER}.ckpt`,
      [
        ...HF_SEP.map((p) => `https://hf-mirror.com/${p}/${BS_ROFORMER}.ckpt`),
        `${GH_UVR}/${BS_ROFORMER}.ckpt`,
        `https://huggingface.co/${HF_SEP[0]}/${BS_ROFORMER}.ckpt`,
        `${GH_AS}/${BS_ROFORMER}.ckpt`,
      ],
      '5b84f37e8d444c8cb30c79d77f613a41c05868ff9c9ac6c7049c00aefae115aa',
    ],
    [
      `${BS_ROFORMER}.yaml`,
      [`${GH_AS}/${BS_ROFORMER}.yaml`],
      '2bfdd16c656bd9519aba757cc4f8834b7ede675eb1e00ec4772d74ae1c41af7f',
    ],
  ],
};
const SEPARATOR_LIST_PATH = 'TRvlvr/application_data/main/filelists/download_checks.json';
const SEPARATOR_LIST = [
  'download_checks.json',
  [
    `https://fastly.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
    `https://gcore.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
    `https://testingcf.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
    `https://ghfast.top/https://raw.githubusercontent.com/${SEPARATOR_LIST_PATH}`,
    `https://raw.githubusercontent.com/${SEPARATOR_LIST_PATH}`,
    `https://cdn.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
  ],
];

/**
 * S16：解析 pip / uv 的稳定输出行（纯函数，大小写不敏感，不抛错，无法识别返回 null）。
 * 返回 { kind: 'resolve'|'download'|'collect'|'install'|'done', pkg?, bytes?, count? }。
 */
export function parseInstallLine(line) {
  try {
    const s = String(line === null || line === undefined ? '' : line).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
    if (!s) return null;
    let m = s.match(/^Resolved\s+(\d+)\s+packages?\b/i);
    if (m) return { kind: 'resolve', count: Number(m[1]) };
    if (/^Resolving dependencies\b/i.test(s)) return { kind: 'resolve' };
    m = s.match(/^Downloaded\s+(\d+)\s+packages?\b/i);
    if (m) return { kind: 'download', count: Number(m[1]) };
    // pip: Downloading <name>... (123.4 MB) / uv: Downloading <name> (12.3 MB)
    m = s.match(/^Downloading\s+(.+?)(?:\.\.\.)?\s*\(([\d.]+)\s*(k?b|kb|mb|gb|b)\)/i);
    if (m) {
      let pkg = String(m[1]).trim();
      if (/^https?:\/\//i.test(pkg)) pkg = pkg.split('/').pop() || pkg;
      pkg = pkg.replace(/\.whl$/i, '').replace(/\.\.\.$/, '').trim();
      const val = Number(m[2]);
      const unit = String(m[3]).toLowerCase();
      const mul = unit === 'gb' ? 1024 ** 3 : unit === 'mb' ? 1024 ** 2 : unit === 'kb' ? 1024 : 1;
      const bytes = Number.isFinite(val) ? Math.round(val * mul) : 0;
      return bytes > 0 ? { kind: 'download', pkg, bytes } : { kind: 'download', pkg };
    }
    m = s.match(/^Collecting\s+(.+?)(?:\.\.\.)?$/i);
    if (m) {
      const pkg = String(m[1]).replace(/\.\.\.$/, '').trim();
      if (pkg) return { kind: 'collect', pkg };
    }
    m = s.match(/^Installed\s+(\d+)\s+packages?\b/i);
    if (m) return { kind: 'install', count: Number(m[1]) };
    m = s.match(/^Prepared\s+(\d+)\s+packages?\b/i);
    if (m) return { kind: 'install', count: Number(m[1]) };
    if (/^Installing collected packages\b/i.test(s)) return { kind: 'install' };
    if (/^Successfully installed\b/i.test(s)) return { kind: 'done' };
    return null;
  } catch {
    return null;
  }
}

/** S16：下载源模式：'cn' → 'cn'；'off' → 'official'；其它（auto）探 aliyun 成功则 'cn' 否则 'official'。 */
export async function sourceMode(mode, fetchImpl = fetch) {
  if (mode === 'cn') return 'cn';
  if (mode === 'off') return 'official';
  try {
    const cn = await shouldUseCnMirror(mode, fetchImpl);
    return cn ? 'cn' : 'official';
  } catch {
    return 'official';
  }
}

const MIRROR_HOST_RE = /(?:^|[/.@])(?:mirrors\.aliyun\.com|hf-mirror\.com|registry\.npmmirror\.com|ghfast\.top)|jsdelivr/i;

function isMirrorUrl(url) {
  try { return MIRROR_HOST_RE.test(String(url || '')); } catch { return false; }
}

/**
 * S16：按下载源模式重排候选 URL（纯函数，保持各自相对顺序）：
 * - 'official'：非镜像（官方）URL 排前、镜像排后；
 * - 'cn'：镜像 URL 排前、其余排后；
 * - 其它（auto）：返回原顺序副本。
 */
export function sourceUrls(urls, mode) {
  const list = Array.isArray(urls) ? urls.slice() : [];
  if (mode !== 'official' && mode !== 'cn') return list;
  const mirrors = [];
  const rest = [];
  for (const u of list) {
    if (isMirrorUrl(u)) mirrors.push(u);
    else rest.push(u);
  }
  return mode === 'official' ? [...rest, ...mirrors] : [...mirrors, ...rest];
}

/** S20：读当前 Applio 版本与 commit（无 applio-commit.json 时视作固定 APPLIO_COMMIT）。 */
export function applioVersion(root) {
  let version = '';
  let commit = APPLIO_COMMIT;
  try {
    const j = JSON.parse(readFileSync(join(root, 'Applio', 'assets', 'config_template.json'), 'utf8'));
    const v = j && j.version;
    if (typeof v === 'string' || typeof v === 'number') version = String(v).trim();
  } catch { /* 无模板文件视作未知版本 */ }
  try {
    const j = JSON.parse(readFileSync(join(root, 'applio-commit.json'), 'utf8'));
    const c = j && j.commit;
    if (typeof c === 'string' && /^[0-9a-f]{40}$/.test(c)) commit = c;
  } catch { /* 首次无文件视作固定 commit */ }
  return { commit, version };
}

/** S20：查 GitHub main 分支最新 commit（10 秒超时；失败返回 {ok:false,message}，不改文件）。 */
export async function fetchLatestApplioCommit(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  try {
    const r = await fetchImpl('https://api.github.com/repos/IAHispano/Applio/commits/main', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'song-cover-ext' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r || Number(r.status) >= 400) {
      return { ok: false, message: '查询 Applio 上游版本失败（GitHub 接口暂不可用），请稍后重试' };
    }
    const j = await r.json();
    const sha = String((j && j.sha) || '');
    if (!/^[0-9a-f]{40}$/.test(sha)) return { ok: false, message: '查询 Applio 上游版本失败：返回内容格式不对' };
    const cm = (j && j.commit) || {};
    const date = String((cm.author && cm.author.date) || (cm.committer && cm.committer.date) || '');
    const msg = String(cm.message || '').split(/\r?\n/)[0].slice(0, 200);
    return { ok: true, sha, date, message: msg };
  } catch {
    return { ok: false, message: '查询 Applio 上游版本失败（网络连不上 GitHub），请稍后重试或换网络' };
  }
}

const UPDATE_USER_DATA = ['rvc/models', 'logs', 'assets/config.json', 'ffmpeg.exe', 'ffprobe.exe'];
const APPLIO_CLICK_CMDS = ['preprocess', 'extract', 'train', 'index'];

/** S22：Windows 上目录被进程短暂占用时 rename 会 EBUSY/EPERM，识别这类可重试错误。 */
function isBusyFsErr(e) {
  const code = String((e && e.code) || '');
  const msg = String((e && e.message) || '');
  return /EBUSY|EPERM|EACCES/i.test(code) || /resource busy or locked/i.test(msg);
}

function renameWithRetry(from, to, opts = {}) {
  const rename = opts.rename || renameSync;
  const sleep = opts.sleep || sleepSync;
  const attempts = opts.attempts || 15;
  const waitMs = opts.waitMs || 400;
  const attempt = (i) => {
    try { rename(from, to); } catch (e) {
      if (!isBusyFsErr(e) || i + 1 >= attempts) throw e;
      sleep(waitMs);
      attempt(i + 1);
    }
  };
  attempt(0);
}

/** S22：替换前清理残留进程（beforeSwap）→ 备份旧目录 → 移入新源码；返回是否移动了旧目录。 */
async function swapInNewApplio(applio, backupDir, innerDir, opts) {
  if (typeof opts.beforeSwap === 'function') { try { await opts.beforeSwap(); } catch { /* 忽略 */ } }
  const deps = opts.deps || {};
  const renameOpts = {
    rename: typeof deps.renameSync === 'function' ? deps.renameSync : renameSync,
    sleep: typeof deps.sleep === 'function' ? deps.sleep : sleepSync,
  };
  const movedOld = existsSync(applio);
  if (movedOld) await renameWithRetry(applio, backupDir, renameOpts);
  await renameWithRetry(innerDir, applio, renameOpts);
  return movedOld;
}

/** S22：更新失败时的中文原因（EBUSY 指向进程占用而不是杀毒软件）。 */
function explainUpdateError(e) {
  const raw = String((e && e.message) || '');
  if (isBusyFsErr(e) || /EBUSY|resource busy or locked|EPERM|EACCES/i.test(raw)) {
    return 'Applio 界面进程仍占用目录（请先点「关闭界面」，或手动结束残留的 pythonw.exe 后重试）';
  }
  return explainInstallError(raw);
}

/** S20：兼容核验——硬条件 core.py 四 Click 子命令 + requirements-engine.txt；prereqs 差异仅提示不阻断。 */
function checkApplioCompat(dir) {
  const coreFile = join(dir, 'core.py');
  const reqFile = join(dir, 'requirements-engine.txt');
  if (!existsSync(coreFile)) return { ok: false, missing: 'core.py' };
  let coreText = '';
  try { coreText = readFileSync(coreFile, 'utf8'); } catch { return { ok: false, missing: 'core.py' }; }
  for (const cmd of APPLIO_CLICK_CMDS) {
    if (!coreText.includes(cmd)) return { ok: false, missing: `core.py 的 ${cmd} 子命令` };
  }
  if (!existsSync(reqFile)) return { ok: false, missing: 'requirements-engine.txt' };
  let note = '';
  const pre = join(dir, 'rvc', 'lib', 'tools', 'prerequisites_download.py');
  if (existsSync(pre)) {
    try {
      const txt = readFileSync(pre, 'utf8');
      const i = txt.indexOf('folder_mapping_list');
      if (i >= 0) {
        const seg = txt.slice(i, i + 6000);
        const mapped = new Set([...seg.matchAll(/["']([^"'\n]+)["']\s*:/g)].map((m) => basename(m[1])));
        const extra = [...mapped].filter((k) => k && !PREREQS.some(([rel]) => basename(rel) === k));
        if (extra.length) note = `；新版预检清单新增 ${extra.length} 项，更新后请点「一键安装」补齐`;
      }
    } catch { /* 提示失败不阻断 */ }
  }
  return { ok: true, note };
}

/**
 * S20：Applio 一键更新：下载 zip → 解压 → 兼容核验 → 备份旧目录 → 替换源码 → 恢复用户数据 → 写 commit.json；
 * 失败自动回滚到备份。所有外部能力经 opts / opts.deps 注入，进度经 onProgress 与 opts.onLog。
 */
export async function updateApplio(root, cfg, onProgress, opts = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const deps = opts.deps || {};
  const note = (s) => {
    try { onProgress?.(String(s)); } catch { /* 回调失败不影响更新 */ }
    try { opts.onLog?.(String(s)); } catch { /* 日志失败不影响更新 */ }
  };
  const onSpawn = typeof opts.onSpawn === 'function'
    ? opts.onSpawn
    : (typeof deps.onSpawn === 'function' ? deps.onSpawn : null);
  const isCancelled = () => { try { return Boolean(opts.isCancelled && opts.isCancelled()); } catch { return false; } };
  const runner = opts.run || deps.run || run;
  const fetchImpl = opts.fetchImpl || deps.fetch || fetchFile;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const target = String(opts.targetCommit === undefined || opts.targetCommit === null ? APPLIO_COMMIT : opts.targetCommit).trim();
  if (!/^[0-9a-f]{40}$/.test(target)) {
    return { ok: false, message: '更新目标 commit 不合法（需要 40 位十六进制），已保留原版本' };
  }
  if (isCancelled()) return { ok: false, cancelled: true, message: '已取消安装' };
  const applio = join(root, 'Applio');
  const tmpDir = join(root, 'applio-update-tmp');
  const zipPath = join(root, `applio-update-${target.slice(0, 8)}.zip`);
  const backupDir = join(root, `Applio-backup-${String(now())}`);
  const cleanup = () => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 尽力 */ }
    try { rmSync(zipPath, { force: true }); } catch { /* 尽力 */ }
  };
  let movedOld = false;
  let swapped = false;
  try {
    mkdirSync(root, { recursive: true });
    let mode = 'official';
    try { mode = await sourceMode(c.pypiMirror, opts.fetchHead || fetch); } catch { mode = 'official'; }
    const urls = sourceUrls([
      `https://github.com/IAHispano/Applio/archive/${target}.zip`,
      `https://codeload.github.com/IAHispano/Applio/zip/${target}`,
    ], mode);
    note('下载 Applio 更新包…');
    await fetchImpl(zipPath, urls, {
      python: pythonOf(root), timeoutMs: 30 * 60_000, isCancelled,
      ...(onSpawn ? { onSpawn } : {}),
      onProgress: (done, total) => {
        const d = Math.max(0, Number(done) || 0);
        const t = Math.max(0, Number(total) || 0);
        const pct = t > 0 ? Math.floor((d / t) * 100) : 0;
        note(`下载 Applio 更新包：${pct}%`);
      },
    });
    if (isCancelled()) { cleanup(); return { ok: false, cancelled: true, message: '已取消安装' }; }
    note('解压 Applio 更新包…');
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    await runner(pythonOf(root), ['-m', 'zipfile', '-e', zipPath, tmpDir], {
      timeoutMs: 10 * 60_000, ...(onSpawn ? { onSpawn } : {}),
    });
    if (isCancelled()) { cleanup(); return { ok: false, cancelled: true, message: '已取消安装' }; }
    let inner = '';
    try { inner = readdirSync(tmpDir).find((n) => existsSync(join(tmpDir, n, 'core.py'))) || ''; } catch { inner = ''; }
    if (!inner) {
      cleanup();
      return { ok: false, message: '新版 Applio 与当前扩展不兼容（缺少 core.py），已保留原版本，请等待扩展适配' };
    }
    const innerDir = join(tmpDir, inner);
    note('核验新版 Applio 兼容性…');
    const compat = checkApplioCompat(innerDir);
    if (!compat.ok) {
      cleanup();
      return { ok: false, message: `新版 Applio 与当前扩展不兼容（缺少 ${compat.missing}），已保留原版本，请等待扩展适配` };
    }
    if (isCancelled()) { cleanup(); return { ok: false, cancelled: true, message: '已取消安装' }; }
    note('备份旧版 Applio 并替换源码…');
    movedOld = await swapInNewApplio(applio, backupDir, innerDir, opts);
    swapped = true;
    note('保留模型、日志与配置…');
    for (const rel of UPDATE_USER_DATA) {
      const src = join(backupDir, rel);
      if (!existsSync(src)) continue;
      const dest = join(applio, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest, { recursive: true, force: true });
    }
    writeFileSync(join(root, 'applio-commit.json'), JSON.stringify({ commit: target, updatedAt: now() }, null, 2) + '\n');
    cleanup();
    // 成功且用户数据完整复制后删除备份以释放磁盘；失败则从备份回滚
    if (movedOld) { try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* 备份残留不影响更新 */ } }
    const { version } = applioVersion(root);
    const short = target.slice(0, 8);
    const msg = `Applio 已更新到 ${short}${version ? `（${version}）` : ''}，模型与配置已保留；请点「一键安装」补依赖/预检并「检查环境」${compat.note || ''}`;
    note(msg);
    return { ok: true, commit: target, version, message: msg };
  } catch (e) {
    if (swapped) {
      try { rmSync(applio, { recursive: true, force: true }); } catch { /* 尽力 */ }
      if (movedOld) { try { renameSync(backupDir, applio); } catch { /* 尽力 */ } }
    }
    cleanup();
    return { ok: false, message: `更新 Applio 失败，已自动回滚到原版本：${explainUpdateError(e)}` };
  }
}

/** uv 0.13.5 各平台 wheel（照 aurabot python/uv.ts + uv-sources.ts 迁入）。 */
const UV_WHEELS = {
  x64: {
    path: 'packages/3a/ad/3c2a81d66d1839063662e5b6c0002ec31f8ee987dbc5295747627ca6160a/uv-0.13.5-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
    sha256: 'fa8d26e08e34c29c0c4e820cf3181757086d547240b4f4d31ff1d8bd810ca946',
  },
  arm64: {
    path: 'packages/e8/2e/5bf9acf9d11fb790420e258a875e13bba36bc890858350642aca185efe0e/uv-0.13.5-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.musllinux_1_1_aarch64.whl',
    sha256: '2386c2dc9b59fc1d39b1c500e4319d71d3268232eb3b38e29cd6775d6269e8d4',
  },
};
const UV_WHEEL_WIN =
  'packages/32/ea/771744a784b16aa21d195cb5d5d5a2878d72fa00fc26f11ea3f9646994fe/uv-0.13.5-py3-none-win_amd64.whl';
const UV_SHA_WIN = '1fb29fc46ba12033e2ef95a95ac79d649e71bbb1358419bbbcbd19d86026ef2f';
const UV_ENTRY_DIR = 'uv-0.13.5.data/scripts';

function uvSources(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') {
    return [
      { url: `https://mirrors.aliyun.com/pypi/${UV_WHEEL_WIN}`, sha256: UV_SHA_WIN },
      { url: `https://files.pythonhosted.org/${UV_WHEEL_WIN}`, sha256: UV_SHA_WIN },
      { url: 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip' },
    ];
  }
  if (platform === 'linux' && UV_WHEELS[arch]) {
    const w = UV_WHEELS[arch];
    return [
      { url: `https://mirrors.aliyun.com/pypi/${w.path}`, sha256: w.sha256 },
      { url: `https://files.pythonhosted.org/${w.path}`, sha256: w.sha256 },
    ];
  }
  return [];
}

/** 安装步骤（照 aurabot INSTALL_STEPS 六步，面板据此画步骤条）。 */
export const INSTALL_STEPS = [
  '创建 Python 环境',
  '下载 Applio（RVC 推理引擎）',
  '安装 PyTorch、RVC 和人声分离与训练依赖（最大的一步）',
  '准备 ffmpeg',
  '下载 RVC 需要的预训练文件（音高、音色特征、训练预训练）',
  '下载人声分离模型',
];

/** S13：六步的稳定 key（与 INSTALL_STEPS 一一对应，供分步安装 only 用）。 */
export const INSTALL_STEP_KEYS = ['python', 'applio', 'deps', 'ffmpeg', 'prereqs', 'separator'];
/** S13：各步权重（合计 100），用于结构化 percent 累加。 */
export const INSTALL_STEP_WEIGHTS = { python: 6, applio: 14, deps: 44, ffmpeg: 2, prereqs: 24, separator: 10 };

/** 文件 sha256（本机已有文件复用时校验；测试可经 deps.verifySha 注入）。 */
function sha256File(file) {
  const h = createHash('sha256');
  h.update(readFileSync(file));
  return h.digest('hex');
}

/** 在目录下按文件名找本机已有文件（BFS，最多 maxDepth 层子目录）。 */
function findLocalFile(dir, name, maxDepth = 3) {
  const want = String(name || '').toLowerCase();
  const stack = [{ d: dir, depth: 0 }];
  while (stack.length) {
    const cur = stack.shift();
    let entries;
    try { entries = readdirSync(cur.d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isFile() && e.name.toLowerCase() === want) return join(cur.d, e.name);
    }
    if (cur.depth < maxDepth) {
      for (const e of entries) {
        if (e.isDirectory()) stack.push({ d: join(cur.d, e.name), depth: cur.depth + 1 });
      }
    }
  }
  return '';
}

/** 本机分离模型路径：单文件按 basename 匹配；目录（含 1 层子目录）按 basename 建索引。 */
function localSeparatorLookup(localSep) {
  const out = new Map();
  if (!localSep) return out;
  let st = null;
  try { st = statSync(localSep); } catch { return out; }
  if (st.isFile()) {
    out.set(basename(localSep).toLowerCase(), localSep);
  } else if (st.isDirectory()) {
    let entries = [];
    try { entries = readdirSync(localSep, { withFileTypes: true }); } catch { entries = []; }
    for (const e of entries) {
      const full = join(localSep, e.name);
      if (e.isFile()) out.set(e.name.toLowerCase(), full);
      else if (e.isDirectory()) {
        let sub = [];
        try { sub = readdirSync(full, { withFileTypes: true }); } catch { sub = []; }
        for (const s of sub) if (s.isFile()) out.set(s.name.toLowerCase(), join(full, s.name));
      }
    }
  }
  return out;
}

/**
 * 是否用国内镜像（照 aurabot shouldUseCnMirror 迁入）：
 * 'cn' → true；'off' → false；其余（auto）探 aliyun pypi / torch 索引（2.5 秒超时），失败 false。
 */
export async function shouldUseCnMirror(mode, fetchImpl = fetch) {
  if (mode === 'cn') return true;
  if (mode === 'off') return false;
  const probe = async (url) => {
    try {
      const r = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(2500) });
      return Boolean(r) && Number(r.status) < 500;
    } catch {
      return false;
    }
  };
  const results = await Promise.all([probe(`${CN_PYPI}/pip/`), probe(`${CN_TORCH}torch/`)]);
  return results.some(Boolean);
}

/**
 * 依赖安装命令参数（纯数组，便于跨平台断言）：
 * - win 用 audio-separator[gpu]，其它平台用 audio-separator[cpu]；
 * - 含 -r <requirements>、audio-separator[...]、imageio-ffmpeg、镜像/索引参数；
 * - useUv 时前置 ['pip','install','--python',python] 且带 --index-strategy unsafe-best-match。
 */
export function pipInstallArgs({
  cn = false, platform = process.platform, python = '', requirementsPath = '', useUv = false,
} = {}) {
  const separator = platform === 'win32' ? 'audio-separator[gpu]' : 'audio-separator[cpu]';
  const torch = platform === 'win32'
    ? (cn ? ['--find-links', CN_TORCH] : ['--extra-index-url', TORCH_INDEX])
    : ['--extra-index-url', TORCH_CPU_INDEX];
  const mirror = cn ? (useUv ? ['--default-index', CN_PYPI] : ['-i', CN_PYPI]) : [];
  // S12：训练建索引需要 scikit-learn（requirements-engine.txt 未含），随一键安装幂等补齐
  const pkgs = ['-r', String(requirementsPath), separator, 'imageio-ffmpeg', 'scikit-learn>=1.5'];
  if (useUv) {
    return ['pip', 'install', '--python', String(python), ...pkgs, ...mirror, ...torch, '--index-strategy', 'unsafe-best-match'];
  }
  return ['-m', 'pip', 'install', ...pkgs, ...mirror, ...torch];
}

/** Python 解释器：允许 SONG_COVER_PYTHON 覆盖（同 downloader.mjs 约定）；否则按平台默认。 */
export function pythonOf(root, env = process.env) {
  const override = env && env.SONG_COVER_PYTHON;
  if (override) return override;
  return process.platform === 'win32' ? join(root, 'env', 'Scripts', 'python.exe') : join(root, 'env', 'bin', 'python');
}

/** 文件名安全化：basename + 非法字符替换，防目录穿越。 */
function safeName(name) {
  const clean = String(name ?? '').replace(/\\/g, '/');
  return basename(clean).replace(/[<>:"|?*\x00-\x1f]/g, '_').trim();
}

/**
 * 子进程运行器：参数数组、禁 shell、stdout/stderr 逐行喂 log；超时 kill 后 reject。
 * @returns {Promise<string>} 末尾输出（仅用于错误诊断，不外泄给聊天）
 */
function run(cmd, args, { cwd, log, env, timeoutMs = 20 * 60_000, onLine, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, windowsHide: true });
    } catch (e) { reject(e); return; }
    try { onSpawn?.(child); } catch { /* 回调失败不影响安装 */ }
    let tail = '';
    const feed = (buf) => {
      const s = String(buf);
      tail = (tail + s).slice(-4000);
      for (const raw of s.split(/\r?\n|\r/)) {
        if (!raw.trim()) continue;
        const line = raw.trim();
        try { log?.(line); } catch { /* 忽略 */ }
        try { onLine?.(line); } catch { /* 回调失败不影响安装 */ }
      }
    };
    child.stdout?.on('data', feed);
    child.stderr?.on('data', feed);
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(tail);
      else reject(new Error(`引擎子进程退出码 ${code}：${tail.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300)}`));
    });
  });
}

/** 像不像 RVC 模型：>1MB 且 PK（新 torch zip）或 0x80（老 pickle）开头。 */
export function looksLikePth(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  return b.length > 1024 * 1024 && ((b[0] === 0x50 && b[1] === 0x4b) || b[0] === 0x80);
}

/** 把原始报错翻成人话：不回显英文原文、不外泄路径（CONTRACT §(a) / task §3.2(e)）。 */
function explainError(msg) {
  const m = String(msg || '');
  if (/size mismatch|unexpected key|Missing key|state_dict|KeyError/i.test(m)) return '模型不兼容：可能把 so-vits-svc 之类训练的模型喂给了 RVC，请换用 RVC 格式的 .pth 模型';
  if (/CUDA out of memory|OutOfMemoryError|not enough memory|out of memory/i.test(m)) return '显卡显存不够，请先关闭占用显存的程序（游戏、其它 AI）后再试';
  if (/No module named|ModuleNotFoundError|环境不完整/i.test(m)) return '翻唱环境缺件，请在面板点「检查环境」后重新安装对应引擎';
  if (/Permission denied|Errno 13|EACCES|EPERM|EBUSY/i.test(m)) return '有模型文件读不了，多半是杀毒软件正在扫描或拦截；请把翻唱目录加入信任区后重试，仍不行就重新下载该文件';
  if (/没有人声|都没有人声|no vocal/i.test(m)) return '这段音频没有检测到人声，请换一个片段或换一版歌曲';
  if (/会员|版权|copyright|付费/i.test(m)) return '该歌曲版本受版权或会员限制，暂时下载不了，请换一个版本或检查音乐账号设置';
  if (/timeout|timed? out|超时|处理时间太长/i.test(m)) return '这次处理超时了，请缩短片段后再试';
  return '换声没有完成，详细原因请查看本机翻唱面板的日志';
}

/** 安装/下载报错翻中文人话（照 aurabot explainInstallError 精简迁入）。 */
function explainInstallError(msg) {
  const m = String(msg || '');
  if (/ENOENT/.test(m)) return '找不到需要的程序，请点「检查环境」后重新安装';
  if (/ENOSPC|No space|磁盘空间|not enough space/i.test(m)) return '磁盘空间不够了，换一个空间大的盘再试';
  if (/Failed to build|Could not build wheels|No matching distribution|numpy|not supported on this platform/i.test(m)) {
    return 'Python 版本或依赖轮子不兼容：请点「Python 环境」重建为 3.12 后再试';
  }
  if (/timed? ?out|超时|operation timed/i.test(m)) return '网络太慢或处理超时了，换国内镜像或开着代理再试（已下好的不会重下）';
  if (/CERTIFICATE_VERIFY_FAILED|unable to get local issuer certificate|self[- ]signed certificate|certificate verify failed/i.test(m)) {
    return 'HTTPS 证书校验没通过，通常是代理或安全软件换了证书：先关掉它们再试';
  }
  if (/connection|connect|reset|TLS|SSL|dns|resolve|Failed to fetch|Failed to download|无法连接|网络/i.test(m)) {
    return '网络连接断了，换国内镜像或开着代理再试（已下好的不会重下）';
  }
  if (/sha256|校验不通过|checksum/i.test(m)) return '下载的文件校验不通过（可能下坏了），请重试';
  return m.slice(0, 200) || '未知错误';
}

/** 目录体积（字节），统计失败静默跳过。 */
function deadlineOf(budgetMs) {
  return budgetMs > 0 ? Date.now() + budgetMs : 0;
}

function budgetHit(deadline, count) {
  if (!deadline) return false;
  if (count % 64 !== 0) return false;
  return Date.now() > deadline;
}

/**
 * 目录大小（带时间预算）：超时返回 -1（本次不完整），避免在巨大 site-packages 上同步遍历
 * 阻塞事件循环导致面板轮询超时（S23）。
 */
function dirEntriesOf(dir) {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function fileSizeOf(file) {
  try { return statSync(file).size; } catch { return 0; }
}

export function dirSizeOf(d, budgetMs = 0) {
  const deadline = deadlineOf(budgetMs);
  let total = 0;
  let n = 0;
  const stack = [{ p: d, dir: true }];
  while (stack.length && !budgetHit(deadline, n)) {
    n += 1;
    const cur = stack.pop();
    if (!cur.dir) { total += fileSizeOf(cur.p); continue; }
    for (const e of dirEntriesOf(cur.p)) stack.push({ p: join(cur.p, e.name), dir: e.isDirectory() });
  }
  return stack.length ? -1 : total;
}

/** S23：带缓存的目录大小采样器：只接受完整遍历的结果（-1 丢弃），读取用 get() 不触发遍历。 */
export function createDirSampler(dir, budgetMs = 80) {
  let last = -1;
  const sample = (ms) => {
    const v = dirSizeOf(dir, ms || budgetMs);
    if (v >= 0) last = v;
    return v;
  };
  return { get: () => last, sample };
}

/** S23：deps 步骤的目录大小跟踪（base/去抖/速度都封装在这里，避免撑大 install 的 deps 分支）。 */
export function createDepSizeTracker(watchDir, budgetMs = 80) {
  const sampler = createDirSampler(watchDir, budgetMs);
  const first = sampler.sample(400);
  let base = first >= 0 ? first : 0;
  let ready = first >= 0;
  let lastBytes = base;
  let lastAt = Date.now();
  let speedBps = 0;
  return {
    tick() {
      const bytes = sampler.sample();
      if (bytes < 0) return null;
      if (!ready) { base = bytes; lastBytes = bytes; ready = true; return null; }
      const nowT = Date.now();
      const dt = Math.max(0.001, (nowT - lastAt) / 1000);
      const delta = Math.max(0, bytes - lastBytes);
      lastAt = nowT;
      lastBytes = bytes;
      speedBps = delta / dt;
      if (delta <= 0) return null;
      return { downloaded: Math.max(0, bytes - base), speedBps };
    },
    downloaded() {
      const v = sampler.sample(400);
      const size = v >= 0 ? v : Math.max(0, sampler.get());
      return Math.max(0, size - base);
    },
    speed() { return speedBps; },
  };
}

/** 找可用 uv：SONG_COVER_UV / root/bin / PATH / ~/.local/bin / ~/.cargo/bin，用 --version 校验。 */
async function findUv(runner, root, platform = process.platform) {
  const win = platform === 'win32';
  const candidates = [
    process.env.SONG_COVER_UV,
    join(root, 'bin', win ? 'uv.exe' : 'uv'),
    'uv',
    join(homedir(), '.local', 'bin', 'uv'),
    join(homedir(), '.cargo', 'bin', 'uv'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const out = await runner(file, ['--version'], { timeoutMs: 5000 });
      if (/^uv\s+\d/m.test(String(out || ''))) return file;
    } catch { /* 试下一个 */ }
  }
  return null;
}

/** S13 补丁：从 `python --version` 输出解析主/次版本（无法解析返回 null）。 */
export function parsePythonVersion(text) {
  const m = String(text || '').match(/Python\s+(\d+)\.(\d+)/i);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

/** S13 补丁：仅 Python 3.9–3.12 视为受支持（3.13+ 尚无 numpy 等 wheel）。 */
export function isSupportedPython(text) {
  const v = parsePythonVersion(text);
  return Boolean(v && v.major === 3 && v.minor >= 9 && v.minor <= 12);
}

/** 找受支持的系统 Python（3.9–3.12），--version 2.5s 校验。 */
export async function findSystemPython(runner, platform = process.platform) {
  const list = platform === 'win32'
    ? [['py', ['-3.12']], ['py', ['-3.11']], ['py', ['-3.10']], ['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3.12', []], ['python3.11', []], ['python3.10', []], ['python3', []], ['python', []]];
  for (const [cmd, prefix] of list) {
    try {
      const out = await runner(cmd, [...prefix, '--version'], { timeoutMs: 2500 });
      if (isSupportedPython(out)) return { cmd, prefix };
    } catch { /* 试下一个 */ }
  }
  return null;
}

/** 下 uv：按 aliyun / pythonhosted / github 源依次试（S16：按下载源模式重排），有 sha 的校验；readZip 取 scripts/uv(.exe)。 */
async function downloadUv(fetchImpl, root, py, platform, note, mode = 'auto', fetchExtra = null) {
  const cancelled = () => {
    try { return Boolean(fetchExtra && typeof fetchExtra.isCancelled === 'function' && fetchExtra.isCancelled()); } catch { return false; }
  };
  const win = platform === 'win32';
  const rawSources = uvSources(platform, process.arch);
  if (!rawSources.length) throw new Error('此平台请先安装 uv 或指定 SONG_COVER_UV');
  const byUrl = new Map(rawSources.map((s) => [s.url, s]));
  const sources = sourceUrls(rawSources.map((s) => s.url), mode).map((u) => byUrl.get(u)).filter(Boolean);
  const dest = join(root, 'bin', win ? 'uv.exe' : 'uv');
  mkdirSync(dirname(dest), { recursive: true });
  let lastErr = null;
  for (let i = 0; i < sources.length; i++) {
    if (cancelled()) throw new Error('已取消安装');
    const src = sources[i];
    const tmp = join(root, 'bin', `uv-download-${i}.whl`);
    try {
      rmSync(tmp, { force: true });
      note(`下载 uv（第 ${i + 1} 个源）…`);
      await fetchImpl(tmp, [src.url], { sha256: src.sha256, python: py, timeoutMs: 10 * 60_000, ...(fetchExtra || {}) });
      if (cancelled()) throw new Error('已取消安装');
      const entries = readZip(readFileSync(tmp));
      const exact = `${UV_ENTRY_DIR}/${win ? 'uv.exe' : 'uv'}`;
      const picked = entries.find((f) => f.name.replace(/\\/g, '/') === exact)
        || entries.find((f) => f.name.replace(/\\/g, '/').endsWith(`/${win ? 'uv.exe' : 'uv'}`));
      if (!picked) throw new Error('安装包里找不到 uv');
      writeFileSync(dest, picked.data, { mode: 0o755 });
      try { rmSync(tmp, { force: true }); } catch { /* 尽力 */ }
      return dest;
    } catch (e) {
      lastErr = e;
      try { rmSync(tmp, { force: true }); } catch { /* 尽力 */ }
      // 取消后不再尝试下一个下载源
      if (cancelled()) throw new Error('已取消安装');
    }
  }
  throw new Error(`uv 下载失败：${(lastErr && lastErr.message) || '未知原因'}`);
}

export default {
  id: 'rvc-applio',
  engine: 'rvc',

  voices(root) {
    const modelsDir = join(root, 'models');
    let names = [];
    try { names = readdirSync(modelsDir); } catch { return []; }
    return names.filter((n) => n.toLowerCase().endsWith('.pth')).sort().map((n) => {
      const id = n.slice(0, -4);
      const idx = names.find((m) => m.toLowerCase().endsWith('.index') && m.toLowerCase().includes(id.toLowerCase()));
      return {
        id,
        engine: 'rvc',
        backend: 'rvc-applio',
        files: { pth: join(modelsDir, n), index: idx ? join(modelsDir, idx) : '' },
        hasIndex: Boolean(idx),
      };
    });
  },

  importVoice(dir, filename, buffer) {
    const name = safeName(filename);
    const lower = name.toLowerCase();
    let files;
    if (lower.endsWith('.zip')) {
      try {
        files = readZip(buffer, (n) => /\.(pth|index)$/i.test(n) && !n.includes('__MACOSX'))
          .map((f) => ({ name: safeName(f.name), data: f.data }));
      } catch { return { ok: false, added: [], message: '压缩包打不开或不是标准 zip，请重新打包' }; }
    } else if (lower.endsWith('.pth') || lower.endsWith('.index')) {
      files = [{ name, data: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '') }];
    } else {
      return { ok: false, added: [], message: '只支持 .zip、.pth、.index 文件' };
    }
    const pths = files.filter((f) => f.name.toLowerCase().endsWith('.pth'));
    const idxs = files.filter((f) => f.name.toLowerCase().endsWith('.index'));
    if (!pths.length && !idxs.length) return { ok: false, added: [], message: '压缩包里没有找到 .pth 模型' };
    const bad = pths.find((f) => !looksLikePth(f.data));
    if (bad) return { ok: false, added: [], message: `「${bad.name}」看起来不是有效的 RVC 模型（文件过小或格式不对）` };
    try { mkdirSync(dir, { recursive: true }); } catch { return { ok: false, added: [], message: '目标目录不可写' }; }
    const solo = pths.length === 1 ? pths[0].name.slice(0, -4) : '';
    const added = [];
    for (const f of pths) { writeFileSync(join(dir, f.name), f.data); added.push(f.name.slice(0, -4)); }
    for (const f of idxs) writeFileSync(join(dir, solo && idxs.length === 1 ? `${solo}.index` : f.name), f.data);
    return {
      ok: true,
      added,
      message: added.length
        ? `导入了 ${added.length} 个音色：${added.join('、')}${idxs.length ? `（含 ${idxs.length} 个索引）` : ''}`
        : `导入了 ${idxs.length} 个索引`,
    };
  },

  probe(root) {
    const py = pythonOf(root);
    const applio = join(root, 'Applio');
    const parts = {
      python: existsSync(py),
      applio: existsSync(join(applio, 'core.py')),
      rmvpe: existsSync(join(applio, 'rvc', 'models', 'predictors', 'rmvpe.pt')),
      contentvec: existsSync(join(applio, 'rvc', 'models', 'embedders', 'contentvec', 'pytorch_model.bin')),
    };
    const ready = Object.values(parts).every(Boolean);
    return { ready, parts, message: ready ? 'Applio 环境齐备' : 'Applio 环境未装好，请在面板点「一键安装」' };
  },

  async convert({ input, output, voice, pitch, root, log, timeoutMin }) {
    if (!voice?.files?.pth) throw new Error('没有可用的 RVC 音色模型');
    const py = pythonOf(root);
    const applio = join(root, 'Applio');
    const idx = voice.files.index || '';
    const timeoutMs = Math.max(1, Number(timeoutMin) || 20) * 60_000;
    await run(py, [
      'core.py', 'infer',
      '--input-path', input,
      '--output-path', output,
      '--pth-path', voice.files.pth,
      '--index-path', idx,
      '--pitch', String(pitch),
      '--index-rate', idx ? '0.5' : '0',
      '--protect', '0.33',
      '--f0-method', 'rmvpe',
      '--export-format', 'WAV',
    ], { cwd: applio, log, env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeoutMs });
    if (!existsSync(output)) throw new Error('RVC 换声没有产出文件，请查看本机日志');
    return output;
  },

  explainError,

  installSteps: INSTALL_STEPS,

  async install(root, cfg, onProgress, opts = {}) {
    // S16：onLog 收 note 摘要与子进程原始输出行（异常吞掉）；onSpawn 透传 run（取消用）；isCancelled 取消检查
    const onLog = (line) => { try { opts.onLog?.(String(line)); } catch { /* 日志回调失败不影响安装 */ } };
    const note = (s) => { try { onProgress?.(String(s)); } catch { /* 回调失败不影响安装 */ } onLog(String(s)); };
    const step = (name) => { note(`▶ ${name}`); };
    const onSpawn = typeof opts.onSpawn === 'function' ? opts.onSpawn : null;
    const isCancelled = () => { try { return Boolean(opts.isCancelled && opts.isCancelled()); } catch { return false; } };
    const cancelledResult = () => ({ ok: false, cancelled: true, message: '已取消安装' });
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const deps = opts.deps || {};
    const runner = deps.run || run;
    const pipeOpts = (o = {}) => {
      const out = { ...o, onLine: (line) => onLog(line) };
      if (onSpawn) out.onSpawn = onSpawn;
      return out;
    };
    const loggedRunner = (cmd, args, o) => runner(cmd, args, pipeOpts(o));
    const fetchImpl = deps.fetch || fetchFile;
    // 取消补丁：所有 fetchImpl 调用透传 onSpawn（让 actions 能杀下载子进程）与 isCancelled
    const fetchExtra = { ...(onSpawn ? { onSpawn } : {}), isCancelled };
    const verifySha = typeof deps.verifySha === 'function' ? deps.verifySha : (file, sha) => sha256File(file) === sha;
    const platform = process.platform;
    const win = platform === 'win32';
    const applio = join(root, 'Applio');
    const py = pythonOf(root);
    const sepDir = opts.separatorModelsDir || join(root, 'separator-models');
    const model = String(c.separatorModel || `${BS_ROFORMER}.ckpt`);
    const startedAll = Date.now();
    const cacheDir = join(root, 'uv-cache');
    const lastPct = new Map();
    const local = opts.local && typeof opts.local === 'object' && !Array.isArray(opts.local) ? opts.local : {};

    // S13：分步安装（only）与结构化进度（onState）
    const only = Array.isArray(opts.only) && opts.only.length ? opts.only.map(String) : null;
    if (only) {
      const bad = only.find((k) => !INSTALL_STEP_KEYS.includes(k));
      if (bad) return { ok: false, message: '未知的安装步骤：' + bad };
    }
    const emitState = (patch) => { try { opts.onState?.(patch); } catch { /* 状态回调失败不影响安装 */ } };
    const plan = INSTALL_STEP_KEYS.map((k, i) => ({ key: k, label: INSTALL_STEPS[i], status: 'pending' }));
    let currentKey = null;
    let stepFraction = 0;
    const baseWeight = () => plan.reduce((sum, it, i) => (
      it.status === 'done' || it.status === 'skipped' ? sum + (INSTALL_STEP_WEIGHTS[INSTALL_STEP_KEYS[i]] || 0) : sum
    ), 0);
    const computePercent = () => {
      const w = currentKey ? (INSTALL_STEP_WEIGHTS[currentKey] || 0) : 0;
      const p = baseWeight() + w * Math.max(0, Math.min(1, stepFraction));
      return Math.max(0, Math.min(100, Math.round(p * 10) / 10));
    };
    const setStep = (key, status) => {
      const it = plan.find((x) => x.key === key);
      if (it) it.status = status;
      if (status === 'running') { currentKey = key; stepFraction = 0; } else if (currentKey === key) { currentKey = null; stepFraction = 0; }
      const patch = {
        plan: plan.map((x) => ({ ...x })),
        current: status === 'running' ? { key, label: it ? it.label : key } : null,
        percent: computePercent(),
      };
      if (status !== 'running') patch.detail = null;
      emitState(patch);
    };
    const emitDetail = (detail, fraction) => {
      stepFraction = Math.max(0, Math.min(1, Number(fraction) || 0));
      emitState({ detail, percent: computePercent() });
    };

    /** 下载进度：百分比每 10% 一行 + 实时速度（人话短行）；同时发结构化 detail（250ms/≥1%/100% 节流）。 */
    const progressOf = (label, fileIndex = 0, fileCount = 1) => {
      let lastAt = 0;
      let lastDone = 0;
      let lastEmitAt = 0;
      let lastEmitPct = -1;
      return (done, total) => {
        const d = Math.max(0, Number(done) || 0);
        const t = Math.max(0, Number(total) || 0);
        const nowT = Date.now();
        const speedBps = lastAt ? Math.max(0, d - lastDone) / Math.max(0.001, (nowT - lastAt) / 1000) : 0;
        const speed = speedBps / (1024 * 1024);
        lastAt = nowT;
        lastDone = d;
        const pct = t > 0 ? Math.floor((d / t) * 100) : 0;
        if (nowT - lastEmitAt >= 250 || pct - lastEmitPct >= 1 || pct >= 100) {
          lastEmitAt = nowT;
          lastEmitPct = pct;
          const detailLabel = fileCount > 1 ? `${fileIndex + 1}/${fileCount} ${label}` : label;
          emitDetail({
            label: detailLabel, doneBytes: d, totalBytes: t, percent: pct, speedBps, indeterminate: false,
          }, (fileIndex + pct / 100) / fileCount);
        }
        const bucket = Math.floor(pct / 10) * 10;
        const prev = lastPct.get(label);
        if (prev === bucket && pct < 100) return;
        lastPct.set(label, bucket);
        note(`下载 ${label}：${pct}%（${speed.toFixed(1)} MB/s）`);
      };
    };

    const runBlock = async (key, fn) => {
      if (only && !only.includes(key)) { setStep(key, 'skipped'); return null; }
      if (isCancelled()) return cancelledResult();
      step(INSTALL_STEPS[INSTALL_STEP_KEYS.indexOf(key)]);
      setStep(key, 'running');
      let res = null;
      try { res = await fn(); } catch (e) {
        if (isCancelled()) return cancelledResult();
        res = { ok: false, message: `安装中断：${explainInstallError(e && e.message)}` };
      }
      if (isCancelled()) return cancelledResult();
      if (res && res.ok === false) { setStep(key, 'error'); return res; }
      setStep(key, 'done');
      return null;
    };

    try {
      mkdirSync(root, { recursive: true });
      mkdirSync(join(root, 'models'), { recursive: true });
      let cn = false;
      let mode = 'official';
      try { mode = await sourceMode(c.pypiMirror, opts.fetchHead || fetch); } catch { mode = 'official'; }
      cn = mode === 'cn';
      const sourceLabel = c.pypiMirror === 'cn' ? '国内镜像' : c.pypiMirror === 'off' ? '官方源' : `自动（探测结果：${cn ? '国内镜像' : '官方源'}）`;
      note(`下载源：${sourceLabel}`);
      const uvEnv = {
        UV_CACHE_DIR: cacheDir,
        UV_HTTP_TIMEOUT: '300',
        UV_HTTP_RETRIES: '6',
        UV_PYTHON_INSTALL_DIR: join(root, 'python'),
        ...(cn ? { UV_PYTHON_INSTALL_MIRROR: CN_PYTHON } : {}),
      };
      let uv = null;

      // S15：确保 Python 环境可用（旧 venv 版本不兼容自动删重建 3.12；解析不出版本按已存在跳过）
      const ensurePythonEnv = async () => {
        let needCreate = !existsSync(py);
        if (!needCreate) {
          let out = '';
          let probed = false;
          try {
            out = await loggedRunner(py, ['--version'], { timeoutMs: 5000 });
            probed = true;
          } catch { probed = false; }
          const ver = probed ? parsePythonVersion(out) : null;
          if (ver && !isSupportedPython(out)) {
            note(`现有 Python 环境版本不兼容（${ver.major}.${ver.minor}），正在重建为 3.12…`);
            rmSync(join(root, 'env'), { recursive: true, force: true });
            needCreate = true;
          } else {
            note('Python 环境已经存在，跳过');
          }
        }
        if (!needCreate) return { ok: true };
        try {
          uv = await findUv(loggedRunner, root, platform);
          if (uv) {
            await loggedRunner(uv, ['venv', '--allow-existing', join(root, 'env'), '--python', '3.12'], { env: uvEnv, timeoutMs: 30 * 60_000 });
            note('Python 环境已建好（uv venv）');
          } else {
            const sysPy = await findSystemPython(loggedRunner, platform);
            if (sysPy) {
              await loggedRunner(sysPy.cmd, [...sysPy.prefix, '-m', 'venv', join(root, 'env')], { timeoutMs: 30 * 60_000 });
              note('Python 环境已建好（venv）');
            } else {
              uv = await downloadUv(fetchImpl, root, py, platform, note, mode, fetchExtra);
              await loggedRunner(uv, ['venv', '--allow-existing', join(root, 'env'), '--python', '3.12'], { env: uvEnv, timeoutMs: 30 * 60_000 });
              note('Python 环境已建好（uv venv）');
            }
          }
        } catch (e) {
          const why = explainInstallError(e && e.message);
          note(`创建 Python 环境失败：${why}`);
          return { ok: false, message: `创建 Python 环境失败：${why}` };
        }
        return { ok: true };
      };

      /* 第 1 步：创建 Python 环境 */
      const r1 = await runBlock('python', async () => {
        const envRes = await ensurePythonEnv();
        if (envRes && envRes.ok === false) return envRes;
        return null;
      });
      if (r1) return r1;

      /* 第 2 步：下载并解压 Applio 固定 commit（或复用本机源码目录 / zip） */
      const r2 = await runBlock('applio', async () => {
        try {
          if (existsSync(join(applio, 'core.py'))) {
            note('Applio 源码已经存在，跳过');
            return null;
          }
          const downloads = join(root, 'downloads');
          mkdirSync(downloads, { recursive: true });
          const zip = join(downloads, 'applio.zip');
          const tmpDir = join(downloads, 'applio-src');
          let localZip = '';
          let copiedLocal = false;
          const localApplio = typeof local.applio === 'string' ? local.applio.trim() : '';
          if (localApplio && existsSync(localApplio)) {
            let st = null;
            try { st = statSync(localApplio); } catch { st = null; }
            if (st && st.isDirectory() && existsSync(join(localApplio, 'core.py'))) {
              if (resolve(localApplio) !== resolve(applio)) {
                try {
                  cpSync(localApplio, applio, { recursive: true });
                } catch (e) {
                  return { ok: false, message: `从本机复制 Applio 源码失败：${explainInstallError(e && e.message)}` };
                }
                note('已从本机复制 Applio 源码');
              }
              copiedLocal = true;
            } else if (st && st.isFile() && localApplio.toLowerCase().endsWith('.zip')) {
              localZip = localApplio;
            }
          }
          if (copiedLocal && existsSync(join(applio, 'core.py'))) return null;
          let zipPath = zip;
          if (localZip) {
            zipPath = localZip;
            note(`使用本机 Applio 压缩包：${basename(localZip)}`);
          } else {
            try {
              await fetchImpl(zip, APPLIO_ZIP_URLS, { python: py, onProgress: progressOf('Applio'), timeoutMs: 30 * 60_000, ...fetchExtra });
            } catch (e) {
              return { ok: false, message: `下载 Applio 源码失败：${explainInstallError(e && e.message)}` };
            }
          }
          rmSync(tmpDir, { recursive: true, force: true });
          mkdirSync(tmpDir, { recursive: true });
          try {
            await loggedRunner(py, ['-m', 'zipfile', '-e', zipPath, tmpDir], { timeoutMs: 10 * 60_000 });
          } catch (e) {
            rmSync(tmpDir, { recursive: true, force: true });
            // 坏包直接失败，不在坏 zip 上重试真下载
            return { ok: false, message: `下载或解压 Applio 失败：${explainInstallError(e && e.message)}` };
          }
          let inner = '';
          try { inner = readdirSync(tmpDir).find((n) => existsSync(join(tmpDir, n, 'core.py'))) || ''; } catch { inner = ''; }
          if (!inner) {
            rmSync(tmpDir, { recursive: true, force: true });
            return { ok: false, message: '下载或解压 Applio 失败：压缩包里找不到 core.py，请稍后重试' };
          }
          rmSync(applio, { recursive: true, force: true });
          renameSync(join(tmpDir, inner), applio);
          if (localZip) rmSync(tmpDir, { recursive: true, force: true });
          else rmSync(downloads, { recursive: true, force: true });
          note(localZip ? '已从本机压缩包解压 Applio 源码' : 'Applio 源码解压好了');
          return null;
        } catch (e) {
          return { ok: false, message: `下载或解压 Applio 失败：${explainInstallError(e && e.message)}` };
        }
      });
      if (r2) return r2;

      /* 第 3 步：安装依赖（torch / RVC / audio-separator / imageio-ffmpeg） */
      const r3 = await runBlock('deps', async () => {
        if (only && (!existsSync(py) || !existsSync(join(applio, 'core.py')))) {
          return { ok: false, message: '请先安装「创建 Python 环境」和「下载 Applio」后再安装依赖' };
        }
        if (!existsSync(py)) return { ok: false, message: '请先安装「创建 Python 环境」后再安装依赖' };
        try {
          let out = '';
          let probed = false;
          try {
            out = await loggedRunner(py, ['--version'], { timeoutMs: 5000 });
            probed = true;
          } catch { probed = false; }
          const ver = probed ? parsePythonVersion(out) : null;
          if (ver && !isSupportedPython(out)) {
            note(`当前 Python 环境版本不兼容（${ver.major}.${ver.minor}），先重建为 3.12 再装依赖…`);
            const envRes = await ensurePythonEnv();
            if (envRes && envRes.ok === false) return envRes;
          }
          if (cn) note(c.pypiMirror === 'cn' ? '用国内镜像下载依赖' : '官方源连得慢，自动改用国内镜像下载依赖');
          else note('用官方源下载依赖');
          if (!uv) uv = await findUv(loggedRunner, root, platform);
          const reqPath = join(applio, 'requirements-engine.txt');
          const args = pipInstallArgs({ cn, platform, python: py, requirementsPath: reqPath, useUv: Boolean(uv) });
          const watchDir = uv ? cacheDir : (win ? join(root, 'env', 'Lib', 'site-packages') : join(root, 'env', 'lib'));
          const started = Date.now();
          let lastAt = Date.now();
          const sizeTracker = createDepSizeTracker(watchDir);
          let emitted = false;
          let detailSent = false;
          const weightDeps = INSTALL_STEP_WEIGHTS.deps || 0;
          const basePercent = baseWeight();
          // S16：解析 pip / uv 输出行 → 细粒度阶段 / 当前包 / 包序号 / 已解析累计字节
          let phase = '解析依赖';
          let currentPkg = '';
          let pkgIndex = 0;
          let pkgTotal = 0;
          let parsedBytes = 0;
          let lastSpeedBps = 0;
          const lastKindAt = new Map();
          const fmtSize = (b) => {
            const v = Math.max(0, Number(b) || 0);
            if (v >= 1024 * 1024 * 1024) return (v / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
            if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB';
            if (v >= 1024) return (v / 1024).toFixed(0) + ' KB';
            return v.toFixed(0) + ' B';
          };
          const depsDetail = () => {
            const doneBytes = Math.max(sizeTracker.downloaded(), parsedBytes);
            const settled = phase === '安装到环境' || phase === '完成';
            const depsPct = settled ? 100 : Math.min(85, (doneBytes / (2048 * 1024 * 1024)) * 100);
            const d = {
              label: '依赖包',
              doneBytes,
              totalBytes: 0,
              percent: depsPct,
              speedBps: sizeTracker.speed(),
              indeterminate: !settled,
              phase,
            };
            if (currentPkg) d.current = currentPkg;
            if (pkgIndex > 0) d.pkgIndex = pkgIndex;
            if (pkgTotal > 0) d.pkgTotal = pkgTotal;
            return d;
          };
          const emitDeps = () => {
            const d = depsDetail();
            detailSent = true;
            stepFraction = Math.max(0, Math.min(1, d.percent / 100));
            emitState({ detail: d, percent: basePercent + weightDeps * stepFraction });
          };
          const handleLine = (line) => {
            try {
              const info = parseInstallLine(line);
              if (!info) return;
              if (info.kind === 'resolve') {
                phase = '解析依赖';
                if (info.count > 0) pkgTotal = info.count;
              } else if (info.kind === 'collect') {
                phase = '下载安装包';
                if (info.pkg) currentPkg = info.pkg;
              } else if (info.kind === 'download') {
                phase = '下载安装包';
                if (info.pkg) {
                  pkgIndex += 1;
                  currentPkg = info.bytes ? `${info.pkg} (${fmtSize(info.bytes)})` : info.pkg;
                }
                if (info.bytes) parsedBytes += info.bytes;
                if (info.count > 0) pkgIndex = info.count;
              } else if (info.kind === 'install') {
                phase = '安装到环境';
                if (info.count > 0) pkgIndex = info.count;
              } else if (info.kind === 'done') {
                phase = '完成';
              } else {
                return;
              }
              const nowL = Date.now();
              const prevAt = lastKindAt.get(info.kind) || 0;
              if (nowL - prevAt < 500) return;
              lastKindAt.set(info.kind, nowL);
              emitDeps();
            } catch { /* 解析失败不影响安装 */ }
          };
          const timer = setInterval(() => {
            try {
              const t = sizeTracker.tick();
              if (!t) return;
              emitted = true;
              lastSpeedBps = t.speedBps;
              note(`下载依赖：已下载 ${(t.downloaded / (1024 * 1024)).toFixed(1)} MB（${(t.speedBps / (1024 * 1024)).toFixed(1)} MB/s）`);
              emitDeps();
            } catch { /* 统计失败不影响安装 */ }
          }, 1000);
          timer.unref?.();
          try {
            const depOpts = pipeOpts(uv ? { cwd: applio, env: uvEnv, timeoutMs: 120 * 60_000 } : { cwd: applio, timeoutMs: 120 * 60_000 });
            depOpts.onLine = (line) => { onLog(line); handleLine(line); };
            if (uv) await runner(uv, args, depOpts);
            else await runner(py, args, depOpts);
          } finally {
            clearInterval(timer);
          }
          if (!emitted) {
            const total = sizeTracker.downloaded();
            const elapsed = Math.max(0.1, (Date.now() - started) / 1000);
            note(`下载依赖：已下载 ${(total / (1024 * 1024)).toFixed(1)} MB（${(total / elapsed / (1024 * 1024)).toFixed(1)} MB/s）`);
          }
          if (phase !== '完成' && phase !== '安装到环境') phase = '完成';
          if (!detailSent) {
            const total = sizeTracker.downloaded();
            const elapsed = Math.max(0.1, (Date.now() - started) / 1000);
            lastSpeedBps = total / elapsed;
            stepFraction = 1;
            const d = depsDetail();
            d.doneBytes = Math.max(d.doneBytes, total);
            d.percent = 100;
            d.indeterminate = false;
            d.phase = '完成';
            detailSent = true;
            emitState({ detail: d, percent: basePercent + weightDeps });
          }
          note('推理与训练依赖（含 scikit-learn）已就位');
        } catch (e) {
          return { ok: false, message: `安装依赖失败：${explainInstallError(e && e.message)}（详见面板日志）` };
        }
        return null;
      });
      if (r3) return r3;

      /* 第 4 步：确认 ffmpeg（不单独失败，缺件由 status()/probe 如实亮红灯） */
      const r4 = await runBlock('ffmpeg', async () => {
        try {
          const ff = resolveFfmpeg(opts?.env || process.env);
          if (ff.ok) {
            const src = ff.source === 'shared' ? '宿主功能包' : ff.source === 'path' ? '系统 PATH' : '自定义路径';
            note('ffmpeg 可用（' + src + '）');
          } else {
            note('没检测到 ffmpeg：imageio-ffmpeg 已随依赖安装，也可以把 ffmpeg 加到 PATH 后重试');
          }
        } catch { /* 探测失败不单独失败 */ }
        return null;
      });
      if (r4) return r4;

      /* 第 5 步：预训练文件（sha256 校验；可复用本机目录同名文件） */
      const r5 = await runBlock('prereqs', async () => {
        if (only && !existsSync(join(applio, 'core.py'))) {
          return { ok: false, message: '请先安装「下载 Applio」后再下载预训练文件' };
        }
        const localPrereqs = typeof local.prereqs === 'string' ? local.prereqs.trim() : '';
        let localDir = '';
        if (localPrereqs && existsSync(localPrereqs)) {
          try { if (statSync(localPrereqs).isDirectory()) localDir = localPrereqs; } catch { localDir = ''; }
        }
        for (let i = 0; i < PREREQS.length; i++) {
          const [rel, hfRel, sha] = PREREQS[i];
          const dest = join(applio, rel);
          const urls = sourceUrls(HF_HOSTS.map((h) => `${h}/IAHispano/Applio/resolve/main/Resources/${hfRel}`), mode);
          let reused = false;
          if (localDir) {
            const found = findLocalFile(localDir, basename(rel), 3);
            if (found) {
              let okSha = false;
              try { okSha = Boolean(verifySha(found, sha)); } catch { okSha = false; }
              if (okSha) {
                try {
                  mkdirSync(dirname(dest), { recursive: true });
                  copyFileSync(found, dest);
                  note(`使用本机文件 ${basename(rel)}`);
                  reused = true;
                } catch { reused = false; }
              }
            }
          }
          if (reused) continue;
          try {
            await fetchImpl(dest, urls, { sha256: sha || undefined, python: py, onProgress: progressOf(basename(rel), i, PREREQS.length), timeoutMs: 60 * 60_000, ...fetchExtra });
          } catch (e) {
            note(`预训练文件 ${basename(rel)} 未就绪`);
            return { ok: false, message: `预训练文件 ${basename(rel)} 下载失败：${explainInstallError(e && e.message)}` };
          }
        }
        emitState({ detail: null });
        note('推理预训练与训练预训练（f0G40k/f0D40k）一并就位');
        return null;
      });
      if (r5) return r5;

      /* 第 6 步：人声分离模型（ckpt + yaml + download_checks.json；可复用本机目录/文件） */
      const r6 = await runBlock('separator', async () => {
        if (only && !existsSync(py)) {
          return { ok: false, message: '请先安装「创建 Python 环境」后再下载人声分离模型' };
        }
        try {
          mkdirSync(sepDir, { recursive: true });
          if (!SEPARATOR_FILES[model]) {
            note(`没找到内置分离模型 ${model} 的下载表，只补 download_checks.json（模型请手动导入）`);
          }
          const files = [...(SEPARATOR_FILES[model] || []), SEPARATOR_LIST];
          const localSep = typeof local.separator === 'string' ? local.separator.trim() : '';
          const sepMap = localSep && existsSync(localSep) ? localSeparatorLookup(localSep) : new Map();
          for (let i = 0; i < files.length; i++) {
            const [name, urls, sha] = files[i];
            const dest = join(sepDir, name);
            let reused = false;
            const found = sepMap.get(String(name).toLowerCase());
            if (found) {
              let okSha = true;
              if (sha) { try { okSha = Boolean(verifySha(found, sha)); } catch { okSha = false; } }
              if (okSha) {
                try { copyFileSync(found, dest); note(`使用本机文件 ${name}`); reused = true; } catch { reused = false; }
              }
            }
            if (reused) continue;
            await fetchImpl(dest, sourceUrls(urls, mode), { sha256: sha || undefined, python: py, onProgress: progressOf(name, i, files.length), timeoutMs: 60 * 60_000, ...fetchExtra });
          }
          note('人声分离模型已就位');
        } catch (e) {
          return { ok: false, message: `下载人声分离模型失败：${explainInstallError(e && e.message)}` };
        }
        return null;
      });
      if (r6) return r6;

      try { rmSync(cacheDir, { recursive: true, force: true }); } catch { /* 清理缓存失败不影响安装 */ }
      const minutes = Math.max(1, Math.round((Date.now() - startedAll) / 60000));
      emitState({ plan: plan.map((x) => ({ ...x })), current: null, detail: null, percent: 100 });
      if (only && only.length === 1) {
        return { ok: true, message: `「${INSTALL_STEPS[INSTALL_STEP_KEYS.indexOf(only[0])]}」已完成（用时约 ${minutes} 分钟）` };
      }
      return { ok: true, message: `装好了（用时约 ${minutes} 分钟）；点「检查环境」确认各项绿灯` };
    } catch (e) {
      return { ok: false, message: `安装中断：${explainInstallError(e && e.message)}` };
    }
  },
};

/** 默认空闲端口（node:net，本机 127.0.0.1 随机端口）。 */
function defaultPickPort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      try { srv.close(() => resolvePort(port)); } catch { resolvePort(port); }
    });
  });
}

/**
 * S18：解析 Applio 界面启动用的命令：Windows 且 cmd 为 python.exe 时，同目录有 pythonw.exe 就换用它
 * （pythonw 无控制台，不会弹终端窗口）；否则原样返回。
 */
export function resolveUiSpawnCmd(cmd, platform = process.platform) {
  const c = String(cmd || '');
  if (platform !== 'win32') return c;
  if (basename(c).toLowerCase() !== 'python.exe') return c;
  const pyw = join(dirname(c), 'pythonw.exe');
  try { return existsSync(pyw) ? pyw : c; } catch { return c; }
}

/**
 * 默认后台启动（detached + unref），返回 { pid, onExit(cb) }。
 * S18：Windows 用 pythonw.exe 避免弹终端窗口；o.logFile 提供时把 stdout/stderr 重定向到该文件
 * （spawn 后父进程立即关 fd，子进程保留句柄），否则维持 ignore。
 */
function defaultSpawnDetached(cmd, args, o) {
  const realCmd = resolveUiSpawnCmd(cmd, process.platform);
  let fd = null;
  if (o && o.logFile) {
    try {
      mkdirSync(dirname(o.logFile), { recursive: true });
      // S19：追加写（保留补齐阶段由 actions 写入的日志，不再用 'w' 截断）
      fd = openSync(o.logFile, 'a');
    } catch {
      fd = null;
    }
  }
  let child;
  try {
    child = spawn(realCmd, args, {
      cwd: o.cwd,
      env: o.env,
      detached: true,
      windowsHide: true,
      stdio: fd !== null ? ['ignore', fd, fd] : 'ignore',
    });
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* 子进程已持有句柄 */ } }
  }
  child.unref();
  return {
    pid: child.pid,
    onExit(cb) {
      try { child.on('exit', (code, signal) => cb(code, signal)); } catch { /* 忽略 */ }
    },
  };
}

/** S18：杀 Applio 界面进程树（win32 taskkill /T /F；POSIX 进程组 kill）；吞错。 */
function defaultKillTree(pid) {
  const p = Number(pid) || 0;
  if (!p || p <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { windowsHide: true });
    } else {
      try { process.kill(-p, 'SIGTERM'); } catch { try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ } }
    }
  } catch { /* 杀进程失败不抛错 */ }
}

/**
 * S13：启动 Applio 自带的 Gradio WebUI（训练/推理界面），供面板「打开 Applio 界面」调用。
 * 首次会补装界面依赖 gradio + pypresence；全部进程/端口/探针/睡眠经 opts.deps 注入（测试离线 mock）。
 * S18：opts.logFile 透传给 spawnDetached（日志落盘）；超时/提前退出杀进程树（可注入 opts.killTree / deps.killTree）
 * 并返回 logTail（applio-ui.log 末尾 12 行）。
 * @returns {Promise<{ ok:boolean, url?:string, port?:number, pid?:number, message:string, logTail?:string }>}
 */
export async function openApplioUi(root, cfg, opts = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const env = opts.env || process.env;
  const deps = opts.deps || {};
  const py = pythonOf(root, env);
  const applio = join(root, 'Applio');
  if (!existsSync(py) || !existsSync(join(applio, 'app.py'))) {
    return { ok: false, message: '还没装好 RVC · Applio，请先点「一键安装」' };
  }
  const runner = deps.run || run;
  const spawnDetached = deps.spawnDetached || defaultSpawnDetached;
  const fetchProbe = deps.fetchProbe || ((url) => fetch(url, { signal: AbortSignal.timeout(3000) }));
  const pickPort = deps.pickPort || defaultPickPort;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());
  const pollTimeoutMs = Number.isFinite(Number(deps.pollTimeoutMs)) ? Number(deps.pollTimeoutMs) : 120_000;
  const pollIntervalMs = Number.isFinite(Number(deps.pollIntervalMs)) ? Number(deps.pollIntervalMs) : 1000;
  const progress = (s) => { try { opts.onProgress?.(String(s)); } catch { /* 忽略 */ } };
  const logFile = typeof opts.logFile === 'string' && opts.logFile ? opts.logFile : '';
  const readLogTail = () => {
    if (!logFile) return '';
    try { return readLogDelta(logFile, null, { tailLines: 12 }).lines.join('\n'); } catch { return ''; }
  };
  // 注入的 killTree 优先；未注入时只在真实默认 spawnDetached 路径下杀（测试注入 spawnDetached 时不杀，避免误杀测试进程）
  const injectedKillTree = typeof opts.killTree === 'function'
    ? opts.killTree
    : (typeof deps.killTree === 'function' ? deps.killTree : null);
  const killTree = (pid) => {
    const p = Number(pid) || 0;
    if (!p) return;
    if (injectedKillTree) { try { injectedKillTree(p); } catch { /* 忽略 */ } return; }
    if (deps.spawnDetached) return;
    defaultKillTree(p);
  };

  // 探测 gradio / pypresence，缺则首次补装（与引擎依赖同源镜像策略）
  let hasUiDeps = false;
  try {
    await runner(py, ['-c', 'import gradio, pypresence'], { cwd: applio, timeoutMs: 20_000 });
    hasUiDeps = true;
  } catch { hasUiDeps = false; }
  if (!hasUiDeps) {
    progress('首次启动：正在安装界面依赖（gradio）…');
    let cn = false;
    try { cn = await shouldUseCnMirror(c.pypiMirror, opts.fetchHead || fetch); } catch { cn = false; }
    try {
      await runner(py, ['-m', 'pip', 'install', 'gradio==6.20.0', 'pypresence==4.6.2', ...(cn ? ['-i', CN_PYPI] : [])], { cwd: applio, timeoutMs: 15 * 60_000 });
    } catch (e) {
      return { ok: false, message: '安装界面依赖失败：' + explainInstallError(e && e.message) };
    }
  }

  let port = 0;
  try { port = Number(await pickPort()) || 0; } catch { port = 0; }
  if (!port) return { ok: false, message: '没有可用端口，无法启动 Applio 界面' };
  const url = 'http://127.0.0.1:' + port;
  let exited = false;
  let child = null;
  // S19：spawn 前把启动提示写进 onProgress（message 与 applio-ui.log 都能看到）
  progress('正在启动 Applio 界面（pythonw）…');
  try {
    child = spawnDetached(py, ['app.py', '--port', String(port), '--server-name', '127.0.0.1'], {
      cwd: applio,
      env: { ...env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      ...(logFile ? { logFile } : {}),
    });
  } catch {
    return { ok: false, message: 'Applio 界面启动失败（进程已退出），请检查环境或手动运行 python app.py' };
  }
  const pid = child && child.pid;
  try { child?.onExit?.(() => { exited = true; }); } catch { /* 忽略 */ }
  const startedAt = now();
  for (;;) {
    if (exited) {
      killTree(pid);
      const logTail = readLogTail();
      return { ok: false, message: 'Applio 界面启动失败（进程已退出，请检查环境或手动运行 python app.py）', logTail };
    }
    try {
      const res = await fetchProbe(url);
      if (res && Number(res.status) < 500) {
        return {
          ok: true, url, port, pid, message: 'Applio 界面已启动', logTail: '',
          ...(logFile ? { logFile } : {}),
        };
      }
    } catch { /* 还没就绪，继续等 */ }
    if (now() - startedAt >= pollTimeoutMs) {
      killTree(pid);
      const logTail = readLogTail();
      return { ok: false, message: 'Applio 界面启动超时（首次启动较慢，可稍后重试或手动运行 python app.py）', logTail };
    }
    await sleep(pollIntervalMs);
  }
}
