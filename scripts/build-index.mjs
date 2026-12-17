#!/usr/bin/env node
/**
 * 生成 / 校验插件市场索引
 * =========================
 *
 *   node scripts/build-index.mjs            # 重算并写回 index.json
 *   node scripts/build-index.mjs --check    # 只校验，不写；不一致退出码 1
 *
 * 为什么插件仓库要自带一份：索引里的 `sha256` 必须和插件目录的真实内容
 * 对得上，否则用户装的时候校验失败——那是我们自己的错，不该让用户撞上。
 * 以前这一步是手改的：改了插件忘了重算哈希、加了插件忘了加条目、
 * 插件删了索引里还留着，都是这么来的。
 *
 * 框架仓库里也有一个 `scripts/build-market-index.mjs`，两个的**合并规则
 * 必须一致**，否则谁跑一次都会把对方写的内容改一遍。改动时两边一起改。
 *
 * 哈希算法和框架的 `src/ext-bundle.js` 是同一套（那边是权威实现）：
 * 按相对路径排序，逐个喂 `路径 \0 大小 \0 内容 \0`，最后取 sha256；
 * 文本文件的 CRLF 先归一成 LF（Windows 检出和 GitHub 打的 tarball
 * 换行符不同，不归一两边永远对不上）。
 *
 * 每个扩展条目双写两个哈希：`sha256` 是 algo1（排除依赖 / VCS 元数据，
 * 文档算进去 —— 已发布的 1.4.0 认这个），`sha256_v2` 是 algo2（额外排除
 * 纯文档与运行时状态 —— 新版优先用）。这样索引一次发布，新旧客户端都装得上。
 * 这里没有 import 框架的代码，因为插件仓库要能单独 clone 下来就能跑。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashDir } from './hashdir.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.join(ROOT, 'plugins');
/** 外接依赖的备选下载源（见 deps/README.md）。没有这个目录就是「没配镜像」 */
const DEPS = path.join(ROOT, 'deps');
const TARGET = path.join(ROOT, 'index.json');
/** 历史版本存档根：archive/<id>/<version>/（由 scripts/archive-version.mjs 生成） */
const ARCHIVE = path.join(ROOT, 'archive');
/** 每个扩展除顶层最新版外，索引最多收录最近 MAX_ARCHIVED 个归档版本（更旧的目录忽略，不报错） */
const MAX_ARCHIVED = 3;
/** 归档目录名/版本字面量允许的字符（不得含路径分隔符或 ..） */
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;

/**
 * 索引结构版本。schema 变更意味着 sha256 算法/结构变了、全量哈希会合法重算；
 * check-versions 的第 2 道闸据此跳过跨版本的「已发布内容不可变」比对。
 * 2 = 2026-11-21 起 hashdir 排除纯文档（.md / LICENSE），所有 sha256 重算。
 * 3 = 2026-11-23 双写：`sha256` 退回 algo1（让已发布的 1.4.0 用户装得上扩展），
 *     新增 `sha256_v2` 存 algo2（新版优先用）。schema 变更让 check-versions
 *     跳过跨版本的「已发布内容不可变」比对——全量 sha256 会合法重算。
 * 4 = 2026-11-23 扩展条目新增 `ui`（page / runtime），让市场卡片能算出和
 *     安装确认一致的权限等级。纯结构变更，不改哈希算法。
 *     （2026-12-17 起扩展条目可选新增 `versions[]` 历史版本数组，仍保持 schema 4：
 *      纯可选字段，旧宿主忽略未知字段，已发布内容哈希不受影响。）
 */
const SCHEMA_VERSION = 4;

const checkOnly = process.argv.includes('--check');

/* ------------------------------------------------------------------ */
/* 目录哈希：见 ./hashdir.mjs（与框架 src/hashdir.js 同一套算法）      */
/* 一致性由 test/hash-consistency.mjs 守卫。                           */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 读插件元信息                                                        */
/* ------------------------------------------------------------------ */

/**
 * 从 index.js 里读一个字符串字面量字段。
 *
 * **不 import 插件代码**：只是为了拿几个元信息，没必要执行一份第三方
 * 逻辑（顶层语句可能有副作用），而且 `import()` 依赖 Node 的模块自动探测，
 * 换个 Node 版本就可能失败。
 *
 * 代价是只认字面量：`version: VERSION` 读不到。这和 `check-versions.mjs`
 * 是同一套规则——CI 本来就要求版本号写成字面量，两边一致才不会出现
 * 「检查过了但索引生成不了」。
 */
function field(src, key) {
  const re = new RegExp(`^\\s*${key}:\\s*['"\`]([^'"\`]*)['"\`]`, 'm');
  return src.match(re)?.[1] ?? '';
}

/**
 * 读字符串数组字面量：`tags: ['示例', '入门']` / `commands: ["roll", 'rank']`。
 *
 * 内建插件（只有 index.js、没有 plugin.json）的 tags/commands 以前只能靠
 * 维护者在 index.json 里手工加，而 check-index-submission 又拿「空索引 +
 * 插件目录」的生成结果当唯一标准 —— 生成器读不到这两个字段，产出恒为 []，
 * 于是作者一改内建插件、或手工加个标签，投稿校验就报「与插件目录不一致」。
 * 给内建插件一个和 name/description 同级的声明入口，投稿人写进 index.js
 * 即可通过校验。
 *
 * 只认纯字面量、不 eval：这是解析第三方投稿的源码，不能执行它。混用单双引号、
 * 带尾逗号都能吃；读不到返回 []，与迁移前的行为一致（存量空值不受影响）。
 */
function fieldArray(src, key) {
  const re = new RegExp(`^\\s*${key}:\\s*\\[([^\\]]*)\\]`, 'm');
  const body = src.match(re)?.[1];
  if (body == null) return [];
  const out = [];
  const item = /['"`]([^'"`]*)['"`]/g;
  for (const m of body.matchAll(item)) out.push(m[1]);
  return out;
}

async function readMeta(dir) {
  // 外部插件（python / go / exec）：plugin.json
  const manifest = path.join(dir, 'plugin.json');
  const hasManifest = await fs.access(manifest).then(() => true, () => false);
  if (hasManifest) {
    const raw = JSON.parse(await fs.readFile(manifest, 'utf8'));
    if (!raw.id) throw new Error('plugin.json 里没有 id');
    /**
     * `kind: "dsh-extension"` 的条目是 **DSH 扩展**（标准 MCP server），
     * 不是框架插件。两者共用 `plugin.json`，但运行形态完全不同：
     *
     *   · 扩展由 DSH 按受管块 spawn，没有 `index.js`、没有 `version` 契约；
     *   · 框架侧绝不能按默认 `runtime:'python'` 去拉子进程 —— 那会启动一个
     *     不存在的 python 进程，表现是「装上了但一点反应都没有」。
     *
     * 所以扩展**显式**给 `runtime:'mcp'`，框架的 market / loader 见到 kind
     * 就跳过（6.2 的两道过滤）。存量插件没有 kind，产出与之前逐字节一致。
     */
    const isExt = raw.kind === 'dsh-extension';
    return {
      id: String(raw.id),
      name: raw.name ?? raw.id,
      version: raw.version ? String(raw.version) : '',
      description: raw.shortDesc ?? raw.description ?? '',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      /**
       * author 只是市场搜索用的展示提示，不是署名依据（署名看 GitHub
       * Contributors / PR 记录）。新条目取插件自述；存量条目的值不在这里
       * 覆盖——它不属于 STRUCT_FIELDS，merge 时会保留 base 索引里的值。
       */
      ...(raw.author ? { author: String(raw.author) } : {}),
      frameworkVersion: raw.frameworkVersion ?? '',
      ...(isExt ? { kind: 'dsh-extension', runtime: 'mcp' } : { runtime: raw.runtime ?? 'python' }),
      /**
       * 权限分级的**原始声明**（2026-11-14）。
       *
       * 只把作者要的 scope / 要接管的内置能力 / 运行形态写进索引，等级本身
       * 由宿主 `ext-tier.js` 实时推导 —— 索引里存一个 `permissionTier` 等于
       * 让作者自己填等级，校验也防不住虚标。这些字段写进索引后，
       * 市场卡片和安装确认都从它们算风险。
       */
      ...(isExt && Array.isArray(raw.scopes) ? { scopes: raw.scopes.map(String) } : {}),
      ...(isExt && Array.isArray(raw.overrides) ? { overrides: raw.overrides.map(String) } : {}),
      ...(isExt && typeof raw.form === 'string' && raw.form ? { form: raw.form } : {}),
      /**
       * 界面声明也要进索引（2026-11-23）：ui.page 同源面板、ui.runtime=inprocess
       * 都会把等级抬到 L2。市场卡片拿不到它就会把「带设置页的扩展」显示成 L0/L1，
       * 和安装确认页算出来的 L2 对不上。只保留分级用得到的两个字段，别把整个
       * ui（actions/nav/config 等一大坨）塞进索引。
       */
      ...(isExt && raw.ui && typeof raw.ui === 'object'
        ? {
          ui: {
            ...(raw.ui.page ? { page: String(raw.ui.page) } : {}),
            ...(raw.ui.runtime ? { runtime: String(raw.ui.runtime) } : {}),
          },
        }
        : {}),
    };
  }

  // 内建插件：index.js 的默认导出
  const entry = path.join(dir, 'index.js');
  const src = await fs.readFile(entry, 'utf8');
  const id = field(src, 'id');
  if (!id) throw new Error('index.js 里读不到 id（要写成 `id: \'xxx\'` 字面量）');
  return {
    id,
    name: field(src, 'name') || id,
    version: field(src, 'version'),
    description: field(src, 'description'),
    tags: fieldArray(src, 'tags'),
    commands: fieldArray(src, 'commands'),
    frameworkVersion: field(src, 'frameworkVersion'),
    runtime: 'node',
    /** 内部标记：内建插件的 tags/commands 以 index.js 为准，merge 后删掉 */
    __builtin: true,
  };
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

/**
 * 和已有索引**按 id 合并**，不整份覆盖。
 *
 * 索引里的字段分两类：
 *   1. 结构字段（id / version / path / runtime / sha256 / frameworkVersion）
 *      —— 必须与仓库一致，否则装错版本、找不到目录、校验对不上，一律以磁盘为准。
 *   2. 展示字段（name / description / tags / author / commands）——
 *      手写的，往往比代码里的短描述更完整（比如 kun 的「24 个命令」）。
 *      脚本不该改文案，只给新插件补默认值。`author` 只是市场搜索用的
 *      GitHub 用户名：新条目取 plugin.json.author，存量条目沿用原值，
 *      不是贡献署名。credits / addedAt / contributors 已退役，索引里不再保留。
 *
 * 早期版本是整份覆盖，结果跑一次「更新索引」就把 tags 清空、把描述里的
 * 补充说明抹掉，看起来像升级，实际是数据丢失。
 */
/**
 * 结构字段：磁盘能算出来、索引里可能过期的那些。
 *
 * `kind` 也要在列 —— 它决定下游怎么处理这个条目（插件 vs 扩展）。
 * 不写进来的话，扩展条目从插件改回来时旧 `kind` 会留在索引里，
 * 框架侧一直当扩展跳过。存量插件没有 `kind`，`merged` 不写入，
 * 产出与之前逐字节一致。
 */
const STRUCT_FIELDS = [
  'id', 'version', 'path', 'runtime', 'sha256', 'sha256_v2', 'frameworkVersion', 'kind',
  /** 权限声明：改了 plugin.json 忘了重建索引，--check 必须能拦住 */
  'scopes', 'overrides', 'form', 'ui',
];

/**
 * 插件分级。
 *
 * **这是我们的判断，不是插件的自述**，所以放在仓库根目录的 `verified.json` 里，
 * 由这个脚本灌进索引——插件自己写的 `verified` 字段一律不认。
 *
 * 三档：
 *   official  官方维护（我们自己写的、跟着框架一起发）
 *   reviewed  我们复核过内容（看过代码、试过跑）
 *   self      作者自证（作者说他是谁，我们没核）
 * 没列出 = 未验证，索引里不写这个键。
 */
const VERIFIED_LEVELS = ['official', 'reviewed', 'self'];

/** 读分级表；文件不存在就当成「一个都没验证」 */
async function readVerified() {
  try {
    const j = JSON.parse(await fs.readFile(path.join(ROOT, 'verified.json'), 'utf8'));
    const out = new Map();
    for (const [id, lv] of Object.entries(j)) {
      if (id.startsWith('_')) continue; // _doc 这类说明字段
      if (!VERIFIED_LEVELS.includes(lv)) {
        throw new Error(`verified.json：${id} 的等级「${lv}」不认识（只认 ${VERIFIED_LEVELS.join(' / ')}）`);
      }
      out.set(id, lv);
    }
    return out;
  } catch (e) {
    if (e.code === 'ENOENT') return new Map();
    throw e;
  }
}

/**
 * 主分类表。
 *
 * 和 `verified` 一样是「我们的判断，不是插件的自述」，所以也放仓库根目录
 * （`categories.json`），由这个脚本灌进索引。
 *
 * 为什么不写进插件清单：分类是市场侧的组织方式，会跟着 UI 一起调整。写进
 * 清单的话每调一次分类就要动 24 个目录、每个插件的 sha256 全变，所有用户
 * 都会收到一次「有新版」的提示，而他们装的代码一个字都没变。
 *
 * 不给默认值：不在表里的插件让框架按 `categoryOf()` 退回第一个 tag，
 * 比在这里编一个「其它」更诚实。
 */
async function readCategories() {
  try {
    const j = JSON.parse(await fs.readFile(path.join(ROOT, 'categories.json'), 'utf8'));
    const out = new Map();
    for (const [id, cat] of Object.entries(j)) {
      if (id.startsWith('_')) continue; // _doc 这类说明字段
      const c = String(cat ?? '').trim();
      if (!c) throw new Error(`categories.json：${id} 的分类是空的`);
      out.set(id, c);
    }
    return out;
  } catch (e) {
    if (e.code === 'ENOENT') return new Map();
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* 历史版本存档（archive/<id>/<version>/）                             */
/* ------------------------------------------------------------------ */

/**
 * 版本比较：与宿主 ts-src/version.ts 同一套「按段数字比」语义
 * （0.10.10 > 0.10.9，字符串比较会得出反的结论）。
 * 数字段全相同时再按字符串字典序兜底，保证稳定排序（宿主对
 * 1.0.0-beta / 1.0.0 返回 0，这里需要确定次序，否则索引顺序随 readdir 抖动）。
 */
function compareVersion(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  const sa = String(a);
  const sb = String(b);
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

/** 读 archive/<id>/releases.json（可选元数据）；不存在返回 {}，非法只 warn 不抛 */
async function readReleases(id) {
  const file = path.join(ARCHIVE, id, 'releases.json');
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    console.warn(`  archive/${id}/releases.json 读不出（${e.message}），忽略`);
    return {};
  }
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) {
      console.warn(`  archive/${id}/releases.json 不是对象，忽略`);
      return {};
    }
    return j;
  } catch (e) {
    console.warn(`  archive/${id}/releases.json 不是合法 JSON（${e.message}），忽略`);
    return {};
  }
}

/**
 * 取某个版本的元数据。字段存在且类型合法才写入；非法字段忽略并 warn，不抛。
 *   releasedAt  YYYY-MM-DD 字符串
 *   minHost     版本字符串（与目录名同字符集）
 *   revoked     boolean；只写 true（false/缺省都不落盘）
 */
function archiveMeta(id, releases, version) {
  const raw = releases[version];
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`  archive/${id}/releases.json 的 ${version} 不是对象，忽略`);
    return {};
  }
  const out = {};
  if (raw.releasedAt !== undefined) {
    if (typeof raw.releasedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.releasedAt)) {
      out.releasedAt = raw.releasedAt;
    } else {
      console.warn(`  archive/${id}/releases.json 的 ${version}.releasedAt 不合法（要 YYYY-MM-DD），忽略`);
    }
  }
  if (raw.minHost !== undefined) {
    if (typeof raw.minHost === 'string' && VERSION_RE.test(raw.minHost)) {
      out.minHost = raw.minHost;
    } else {
      console.warn(`  archive/${id}/releases.json 的 ${version}.minHost 不合法，忽略`);
    }
  }
  if (raw.revoked !== undefined) {
    if (typeof raw.revoked === 'boolean') {
      if (raw.revoked) out.revoked = true;
    } else {
      console.warn(`  archive/${id}/releases.json 的 ${version}.revoked 不合法（要 boolean），忽略`);
    }
  }
  return out;
}

/**
 * 扫描 archive/<id>/ 下所有归档版本。
 * 目录名必须与归档内 plugin.json.version 字面量完全一致；两个目录声明同一
 * version 视为重复（报错）。archive/<id> 不存在返回 null（无归档 = 零变化）。
 * 只读工作树，不调用 git（check-index-submission 的临时目录没有 .git）。
 */
async function scanArchive(id) {
  const dir = path.join(ARCHIVE, id);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
  const releases = await readReleases(id);
  const candidates = [];
  for (const d of entries) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const verDir = path.join(dir, d.name);
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(path.join(verDir, 'plugin.json'), 'utf8'));
    } catch (e) {
      throw new Error(`archive/${id}/${d.name}: 读不出 plugin.json（${e.message}）`);
    }
    const raw = manifest?.version;
    const ver = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
    if (!ver) throw new Error(`archive/${id}/${d.name}: plugin.json 缺少 version`);
    if (!VERSION_RE.test(ver)) throw new Error(`archive/${id}/${d.name}: version「${ver}」含非法字符`);
    candidates.push({ dirName: d.name, ver, verDir });
  }
  const byVer = new Map();
  for (const c of candidates) {
    if (byVer.has(c.ver)) {
      throw new Error(`archive/${id}: 版本 ${c.ver} 重复（目录 ${byVer.get(c.ver)} 与 ${c.dirName}）`);
    }
    byVer.set(c.ver, c.dirName);
  }
  const items = [];
  for (const c of candidates) {
    if (c.dirName !== c.ver) {
      throw new Error(`archive/${id}/${c.dirName}: 目录名必须与 plugin.json.version「${c.ver}」完全一致`);
    }
    items.push({
      version: c.ver,
      path: `archive/${id}/${c.ver}`,
      sha256: await hashDir(c.verDir, { algo: 1 }),
      sha256_v2: await hashDir(c.verDir),
      ...archiveMeta(id, releases, c.ver),
    });
  }
  return { items, releases };
}

/**
 * 产出一个扩展条目的 `versions[]`：
 *   [顶层最新版（plugins/<id>）, ...最近 MAX_ARCHIVED 个归档版本（降序）]
 * 没有任何有效归档版本时返回 undefined —— 不输出 `versions` 键，
 * 保证无 archive/ 的仓库产出与旧 index.json 逐字节一致。
 */
async function buildVersions({ id, version, sha256, sha256_v2 }) {
  const scan = await scanArchive(id);
  if (!scan || !scan.items.length) return undefined;
  const rest = [];
  for (const it of scan.items) {
    if (it.version === version) {
      /** 归档里也有与顶层同版本：必须哈希一致，然后去重丢弃该项（顶层已代表它） */
      if (it.sha256 !== sha256 || it.sha256_v2 !== sha256_v2) {
        throw new Error(
          `archive/${id}/${it.version}: 与顶层同版本（${version}）但内容哈希不一致` +
            `（顶层 sha256=${sha256} / 归档 sha256=${it.sha256}）`,
        );
      }
      continue;
    }
    rest.push(it);
  }
  if (!rest.length) return undefined;
  rest.sort((a, b) => compareVersion(b.version, a.version));
  if (rest.length > MAX_ARCHIVED) {
    for (const dropped of rest.slice(MAX_ARCHIVED)) {
      console.warn(
        `  archive/${id}/${dropped.version}: 超过保留上限（最新 + ${MAX_ARCHIVED} 个归档），不入索引；目录可手动清理`,
      );
    }
    rest.length = MAX_ARCHIVED;
  }
  const top = {
    version,
    path: `plugins/${id}`,
    sha256,
    sha256_v2,
    ...archiveMeta(id, scan.releases, version),
  };
  return [top, ...rest];
}

async function build() {
  let dirs;
  try {
    dirs = await fs.readdir(PLUGINS, { withFileTypes: true });
  } catch {
    console.log('没有 plugins/ 目录，跳过');
    return null;
  }

  const verified = await readVerified();
  const categories = await readCategories();

  const found = [];
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'node_modules') continue;
    const sub = path.join(PLUGINS, d.name);
    let meta;
    try {
      meta = await readMeta(sub);
    } catch (e) {
      console.error(`✗ ${d.name}: ${e.message}`);
      throw new Error(`${d.name} 读不出元信息`);
    }
    /**
     * 版本号契约只对**框架插件**成立：市场按 version 判更新。
     * 扩展没有 version，更新判定走索引的 `sha256`（6.2 的安装器），
     * 所以这里按 kind 分叉，否则扩展一入库就会被判成「读不到 version」。
     */
    if (!meta.version && meta.kind !== 'dsh-extension') {
      throw new Error(`${d.name} 读不到 version（要写成字面量）`);
    }
    if (meta.id !== d.name) {
      console.warn(`  ${d.name}: 声明的 id 是 ${meta.id}，与目录名不一致（以目录名为准）`);
      meta.id = d.name;
    }
    /**
     * 双写哈希（issue #37）：`sha256` 是 algo1，喂给还在跑 1.4.0 的用户；
     * `sha256_v2` 是 algo2，新版安装器优先认。同一个目录算两遍，
     * 任一匹配即通过校验——过渡期无论客户端新旧都装得上。
     */
    const sha256 = await hashDir(sub, { algo: 1 });
    const sha256_v2 = await hashDir(sub);
    const entry = {
      ...meta,
      path: `plugins/${d.name}`,
      sha256,
      sha256_v2,
    };
    /**
     * 多版本索引（087 §4.1）：仅扩展条目、且 archive/<id>/ 下至少有 1 个
     * 合法归档版本时才输出 `versions`；普通插件与无归档仓库完全不产出该键。
     */
    if (meta.kind === 'dsh-extension') {
      const versions = await buildVersions({ id: meta.id, version: meta.version, sha256, sha256_v2 });
      if (versions) entry.versions = versions;
    }
    found.push(entry);
  }
  found.sort((a, b) => a.id.localeCompare(b.id));

  // 旧索引：保留手写字段与 repo/branch/schema
  let prev = { plugins: [] };
  let prevEol = '\n';
  try {
    const raw = await fs.readFile(TARGET, 'utf8');
    prev = JSON.parse(raw);
    if (raw.includes('\r\n')) prevEol = '\r\n';
  } catch {
    /* 第一次生成 */
  }
  const prevById = new Map((prev.plugins ?? []).map((p) => [p.id, p]));

  const merged = found
    .map((p) => {
      const old = prevById.get(p.id);
      const out = old ? { ...old } : { ...p }; // 新插件：全量写入
      if (old) {
        for (const k of STRUCT_FIELDS) {
          if (p[k] !== undefined && p[k] !== '') out[k] = p[k];
        }
        /**
         * 内建插件的 tags/commands 有 index.js 这个声明源了，得以磁盘为准，
         * 否则作者改了 index.js 再跑生成器，index.json 还留着旧标签 ——
         * check-index-submission 的「空索引生成」就永远和提交值对不上，投稿必红。
         * 外部插件（plugin.json）的展示字段仍是维护者手工管理、允许偏离 manifest，
         * 所以只对 __builtin 覆盖，不动它们。
         */
        if (p.__builtin) {
          out.tags = p.tags;
          out.commands = p.commands;
        }
      }
      delete out.__builtin;
      /**
       * 清空判据必须看**磁盘实读的 `p`**，不能看合并结果 `out`。
       * `out` 里旧值还在（`{...old}`），`if (!out.kind)` 恒假 —— 上一版就错在这里：
       * 扩展改回普通插件后 `kind` 永久残留，框架侧一直跳过它，`--check` 也发现不了。
       */
      if (p.kind === undefined) delete out.kind;
      if (!p.version) delete out.version;
      /** 权限声明同样不能继承旧值：扩展删掉一个敏感 scope / ui 必须能降档 */
      for (const k of ['scopes', 'overrides', 'form', 'ui']) {
        if (p[k] === undefined) delete out[k];
      }
      /**
       * `versions` 由 archive/ 计算，不在 STRUCT_FIELDS 里（diff 单独深比较）。
       * 归档被删 / 无归档时必须清掉旧值，不能靠 `{...old}` 继承。
       */
      if (p.versions !== undefined) out.versions = p.versions;
      else delete out.versions;
      return out;
    })
    .map((p) => {
      /** 内部标记不落盘 */
      delete p.__builtin;
      /**
       * `frameworkVersion` 是可选的（插件可以不声明最低框架版本）。
       * 空值一律删掉——否则老插件留着 `""`、新插件干脆没这个键，
       * 同一份索引里出现两种「没有」，读起来容易误以为漏了字段。
       */
      if (!p.frameworkVersion) delete p.frameworkVersion;
      /**
       * `verified` 以 `verified.json` 为准，**不继承旧索引里的值**：
       * 降级（official → self）必须能生效，靠 `{...old}` 是改不掉的。
       */
      const lv = verified.get(p.id);
      if (lv) p.verified = lv;
      else delete p.verified;
      /** `category` 同理：以 `categories.json` 为准，改了表就要能改掉旧值 */
      const cat = categories.get(p.id);
      if (cat) p.category = cat;
      else delete p.category;
      return p;
    });

  // 分级表里有、但插件目录已经没了 —— 提醒一句，别让它悄悄烂在那儿
  for (const id of verified.keys()) {
    if (!merged.some((p) => p.id === id)) console.warn(`  verified.json 里的 ${id} 已经不在 plugins/ 下`);
  }
  // 分类表同理，另外提醒「漏了」的：它们会退回第一个 tag，市场里可能落到奇怪的分组
  for (const id of categories.keys()) {
    if (!merged.some((p) => p.id === id)) console.warn(`  categories.json 里的 ${id} 已经不在 plugins/ 下`);
  }
  for (const p of merged) {
    if (!categories.has(p.id)) console.warn(`  ${p.id} 没有分类，市场会退回用第一个 tag（请在 categories.json 里补一行）`);
  }

  const depsList = await readDeps();

  return {
    out: {
      schema: Math.max(SCHEMA_VERSION, Number(prev.schema) || 0),
      ...(prev.repo ? { repo: prev.repo } : {}),
      branch: prev.branch ?? 'main',
      updated: new Date().toISOString().slice(0, 10),
      plugins: merged,
      /** 空数组不写：老索引没有这个键，写个 `[]` 只会让 diff 噪声变大 */
      ...(depsList.length ? { deps: depsList } : {}),
    },
    prev,
    prevEol,
  };
}

/**
 * 读 `deps/manifest.json`，算出每个包的 sha256 与体积。
 *
 * 两种条目：
 *   · `packages` —— 零依赖单包（`ws` / `silk-wasm`），一个 tarball 解出来就能用；
 *   · `bundles`  —— 带传递依赖的整棵树（`qrcode` 有 29 个包），每个包一个
 *     tarball，装的时候**平铺**进同一个 `node_modules/`（npm 的 hoisted 布局）。
 *
 * 为什么清单是手写的、哈希是算的：版本号与文件名是人的决定（要跟着宿主
 * 白名单的版本范围走），哈希不是——手抄一次哈希就多一个出错的地方。
 * bundle 的清单也别手写，用 `scripts/pack-bundle.mjs` 生成。
 *
 * 文件缺失直接抛错，不能静默跳过：`index.json` 里少一条，用户那边就是
 * 「镜像里没有这个包」，而我们会以为已经发布了。
 *
 * @returns {Promise<Array<object>>}
 */
async function readDeps() {
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(DEPS, 'manifest.json'), 'utf8'));
  } catch (e) {
    /** 没有 deps/ 目录（或还没建清单）＝没配镜像，不是错误 */
    if (e.code === 'ENOENT') return [];
    throw new Error(`deps/manifest.json 读不出：${e.message}`);
  }

  /** 读一个 tgz 的字节；缺文件立刻抛 */
  const readOne = async (rel, owner) => {
    const buf = await fs.readFile(path.join(DEPS, rel)).catch(() => null);
    if (!buf) throw new Error(`deps/${rel} 不存在（manifest 里声明了 ${owner}）`);
    return { buf, hash: createHash('sha256').update(buf).digest('hex') };
  };

  const list = [];
  for (const p of manifest.packages ?? []) {
    if (!p?.name || !p?.version || !p?.file) {
      throw new Error(`deps/manifest.json 里有条目缺 name/version/file：${JSON.stringify(p)}`);
    }
    const { buf, hash } = await readOne(p.file, `${p.name}@${p.version}`);
    list.push({
      name: p.name,
      version: p.version,
      path: `deps/${p.file}`,
      sha256: hash,
      size: buf.length,
      ...(p.license ? { license: p.license } : {}),
    });
  }

  for (const b of manifest.bundles ?? []) {
    if (!b?.name || !b?.version || !b?.dir) {
      throw new Error(`deps/manifest.json 的 bundles 条目缺 name/version/dir：${JSON.stringify(b)}`);
    }
    if (!Array.isArray(b.packages) || !b.packages.length) {
      throw new Error(`bundle ${b.name} 没有 packages：空树发布出去等于告诉用户「有」却装不上`);
    }
    const packages = [];
    for (const p of b.packages) {
      if (!p?.name || !p?.version || !p?.file) {
        throw new Error(`bundle ${b.name} 里有条目缺 name/version/file：${JSON.stringify(p)}`);
      }
      const rel = `${b.dir}/${p.file}`;
      const { buf, hash } = await readOne(rel, `${b.name} → ${p.name}@${p.version}`);
      packages.push({
        name: p.name,
        version: p.version,
        path: `deps/${rel}`,
        sha256: hash,
        size: buf.length,
        ...(p.license ? { license: p.license } : {}),
      });
    }
    list.push({
      name: b.name,
      version: b.version,
      /** `bundle` = 多包平铺；没有这个字段＝单包。宿主据此走不同的安装分支 */
      kind: 'bundle',
      ...(b.license ? { license: b.license } : {}),
      ...(b.why ? { why: b.why } : {}),
      packages,
    });
  }

  return list.sort((a, b) => a.name.localeCompare(b.name));
}

/** 只比「脚本该管的部分」：忽略 updated（天天在变）和字段顺序 */
function diff(prev, next) {
  const problems = [];
  const byId = new Map((prev.plugins ?? []).map((p) => [p.id, p]));
  for (const p of next.plugins) {
    const old = byId.get(p.id);
    if (!old) {
      problems.push(`${p.id}: 索引里没有这个插件`);
      continue;
    }
    byId.delete(p.id);
    /**
     * `verified` 也要比。
     *
     * 它不是结构字段（不来自插件目录，来自 `verified.json`），但同样是
     * "脚本能算出来、索引里可能过期"的东西。漏掉它的话，改了分级表忘了
     * 重跑 `build-index`，CI 一路绿灯，线上索引还是旧等级——
     * 用户看到的是「官方维护」，而我们其实已经把它降级了。
     */
    for (const k of [...STRUCT_FIELDS, 'verified', 'category']) {
      const a = old[k] ?? '';
      const b = p[k] ?? '';
      /** scopes / overrides 是数组，String() 会把 ['a','b'] 和 ['a,b'] 混为一谈 */
      const sa = typeof a === 'object' ? JSON.stringify(a) : String(a);
      const sb = typeof b === 'object' ? JSON.stringify(b) : String(b);
      if (sa !== sb) problems.push(`${p.id}: ${k} 索引里是 ${sa || '(空)'}，实际是 ${sb || '(空)'}`);
    }
    /**
     * `versions` 单独深比较（JSON 字符串，数组顺序有意义）：
     * 索引有、磁盘（archive/）算不出 → 报不一致；两边都没有 → 视为一致。
     * 不一致时外层统一提示跑 `node scripts/build-index.mjs`。
     */
    const ov = old.versions ?? null;
    const nv = p.versions ?? null;
    if (JSON.stringify(ov) !== JSON.stringify(nv)) {
      problems.push(
        `${p.id}: versions 索引里是 ${ov ? JSON.stringify(ov) : '(空)'}，实际是 ${nv ? JSON.stringify(nv) : '(空)'}`,
      );
    }
  }
  for (const id of byId.keys()) problems.push(`${id}: 索引里有，但 plugins/ 下已经没有这个目录`);

  /**
   * `deps` 也要比，理由和 `verified` 一样：它是脚本能算出来、索引里会过期的
   * 东西。`deps/*.tgz` 换了一版忘了重跑，用户拿到的 sha256 对不上，
   * 镜像回退会稳定地失败——而且失败信息看起来像「镜像坏了」。
   */
  const oldDeps = new Map((prev.deps ?? []).map((d) => [d.name, d]));
  for (const d of next.deps ?? []) {
    const old = oldDeps.get(d.name);
    if (!old) { problems.push(`依赖 ${d.name}: 索引里没有这一条`); continue; }
    oldDeps.delete(d.name);
    /** bundle 没有顶层 path/sha256，要逐个子包比——只比 version 会漏掉「换了某个子包」 */
    if (Array.isArray(d.packages)) {
      const op = Array.isArray(old.packages) ? old.packages : [];
      if (!op.length) { problems.push(`依赖 ${d.name}: 索引里还是单包形态，实际已是 bundle`); continue; }
      const byName = new Map(op.map((p) => [p.name, p]));
      for (const p of d.packages) {
        const o = byName.get(p.name);
        if (!o) { problems.push(`依赖 ${d.name}/${p.name}: 索引里没有这一条`); continue; }
        byName.delete(p.name);
        for (const k of ['version', 'sha256', 'path']) {
          if (String(o[k] ?? '') !== String(p[k] ?? '')) {
            problems.push(`依赖 ${d.name}/${p.name}: ${k} 索引里是 ${o[k] ?? '(空)'}，实际是 ${p[k] ?? '(空)'}`);
          }
        }
      }
      for (const n of byName.keys()) problems.push(`依赖 ${d.name}/${n}: 索引里有，deps/ 下已经没有`);
      continue;
    }
    if (Array.isArray(old.packages)) { problems.push(`依赖 ${d.name}: 索引里是 bundle 形态，实际已是单包`); continue; }
    for (const k of ['version', 'path', 'sha256', 'size']) {
      if (String(old[k] ?? '') !== String(d[k] ?? '')) {
        problems.push(`依赖 ${d.name}: ${k} 索引里是 ${old[k] ?? '(空)'}，实际是 ${d[k] ?? '(空)'}`);
      }
    }
  }
  for (const name of oldDeps.keys()) problems.push(`依赖 ${name}: 索引里有，但 deps/ 下已经没有这个包`);
  return problems;
}

const result = await build();
if (!result) process.exit(0);

if (checkOnly) {
  const problems = diff(result.prev, result.out);
  if (problems.length) {
    console.error('索引和插件目录对不上：');
    for (const p of problems) console.error(`  ✗ ${p}`);
    console.error('\n跑 node scripts/build-index.mjs 重新生成。');
    process.exit(1);
  }
  console.log(`✓ 索引一致（${result.out.plugins.length} 个插件${result.out.deps ? `、${result.out.deps.length} 个依赖镜像` : ''}）`);
  process.exit(0);
}

/**
 * 写回索引。
 *
 * 2026-11-19 起本仓不再对 index.json 签名（框架自更新的签名仍保留）。
 * 以前这里有「已签过名、没私钥就拒绝写」的闸门——那是防「只更新 json、
 * .sig 还是旧的」把用户市场弄空。现在没有 .sig 了，闸门自然消失：
 * 索引只是脚本产物，重算后直接写。完整性仍由每个插件的 sha256 保证，
 * 用户安装时按同一算法重算比对（market.js 的 verifyPluginDir）。
 */
await fs.writeFile(TARGET, `${JSON.stringify(result.out, null, 2)}\n`.replace(/\n/g, result.prevEol), 'utf8');

console.log(`已生成 ${path.relative(ROOT, TARGET)}`);
console.log(`  ${result.out.plugins.length} 个插件${result.out.repo ? `，repo=${result.out.repo}` : '（没有 repo，安装会失败）'}`);
for (const p of result.out.plugins) {
  console.log(`  - ${p.id}${p.version ? ` v${p.version}` : ''}（${p.runtime}）${p.sha256 ? '' : '  ⚠ 无 sha256'}`);
}
for (const d of result.out.deps ?? []) {
  if (Array.isArray(d.packages)) {
    const kb = Math.round(d.packages.reduce((s, p) => s + (Number(p.size) || 0), 0) / 1024);
    console.log(`  · 依赖镜像 ${d.name}@${d.version}（${d.packages.length} 个包平铺，${kb}KB）`);
    continue;
  }
  console.log(`  · 依赖镜像 ${d.name}@${d.version}（${Math.round(d.size / 1024)}KB，sha256 ${d.sha256.slice(0, 12)}…）`);
}
