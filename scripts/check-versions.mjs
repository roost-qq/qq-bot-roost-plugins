/**
 * 插件版本号检查
 * =================
 *
 * 防的是这件事：**改了插件内容但忘了升 version**。
 *
 * 为什么这很严重：市场判断「有没有新版」只比版本号
 * （`detectUpdates` 里 `compareVersion(cur, latest) < 0`）。
 * 版本没变，装了旧版的人永远收不到更新——而且他不知道自己错过了什么。
 *
 * 已经踩过两次：ai-chat 的 1.1.0 改过两轮（/ai 格式、模型名+思考模式），
 * dice 的 1.1.0 加了骰子战绩页，都没升版本号。
 *
 * 两道闸，各管一段：
 *
 *   1. **内容变了没升版**：拿 `git diff <基准> -- plugins/<id>` 看目录动没动，
 *      动了但 version 没变就报错。它只看「一次改动」，所以基准一旦取成
 *      `HEAD~1`，一次推多个 commit 时中间那些就被跳过了。
 *
 *   2. **已发布的「版本号 → 内容」不许改**（2026-11-17 补）：扫基准那份
 *      `index.json`，把每个 `id@version` 的 sha256 拎出来，和当前的比。
 *      同一个 `id@version` 的 sha256 变了 = 这个版本号已经发出去过、内容
 *      却被换掉了。**这道闸不看提交数**，批量推送、合并、变基都绕不过去，
 *      而且不需要 git tag（我们仓库没有 tag）。
 *
 * 第 2 道闸是补出来的，因为第 1 道漏过实锤：翻 index.json 的 160 次提交，
 * 有 16 个非扩展 `id@version` 出现过多个不同 sha256，其中 group-admin@1.1.0
 * 换过 4 次内容、dice@1.2.0 换过 2 次，当时版本号一直没动。
 *
 * **纯文档改动豁免**（2026-11-21）：第 1 道闸忽略 .md 与 LICENSE 类文件。
 * 改 README / 协议声明不改变用户装到的代码，不该逼着 bump 版本（此前
 * 「链接改动按 CI 规则升 patch」就是被这条误伤）。第 2 道闸同样豁免——
 * 它比的是 index.json 已发布版本的 `sha256_v2`（algo2，排除文档与 LICENSE），
 * 文档不进这道闸的内容指纹（两份 hashdir 由跨仓一致性测试守卫）。
 * 注意 schema 3 的 `sha256` 已退回 algo1、含文档，不能拿来比；见 indexTriples。
 *
 * **扩展（`kind: 'dsh-extension'`）不参与这两道闸**：它们的更新判定走索引里的
 * `sha256`（安装器每次比对目录哈希），版本号不承载「已发布」语义，改内容
 * 不升版是合法的。判据见 `isExtension`。
 *
 * 用法：
 *   node scripts/check-versions.mjs               对比 origin/main 和工作区（本地用）
 *   node scripts/check-versions.mjs --base <ref>  指定基准（CI 用）
 *
 * 退出码：0 = 没问题，1 = 有插件改了内容但没升版本
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hashDir } from './hashdir.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.join(ROOT, 'plugins');
/** 历史版本存档根（archive/<id>/<version>/）；没有该目录时跳过 */
const ARCHIVE_DIR = path.join(ROOT, 'archive');

const args = process.argv.slice(2);
const baseArg = args.indexOf('--base');

/**
 * 基准怎么取。
 *
 * 本地默认 `origin/main` —— 它代表「已经发出去的那份」，比 `HEAD` 有用：
 * `HEAD` 只看得见「还没提交的改动」，提完再查就永远是绿的。
 *
 * CI 三条路各自传什么见 `.github/workflows/ci.yml`：PR 传目标分支，
 * push 传 `github.event.before`（这次推送之前的那一版，正好是「已发布」），
 * 新分支/取不到时退回 `HEAD`（等于只做语法级检查，不误报）。
 */
const BASE = baseArg >= 0
  ? args[baseArg + 1]
  : (git('rev-parse', '--verify', '--quiet', 'origin/main') ? 'origin/main' : 'HEAD');

/** 跑 git，失败返回空串（比如插件仓库第一次提交时没有 HEAD~1） */
function git(...a) {
  try {
    // stderr 丢掉：`git show HEAD:某个不存在的文件` 会往 stderr 吐 fatal，
    // 那在「这个插件以前是 python 版」的场合是正常的，不该刷屏
    return execFileSync('git', a, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/**
 * 是不是 DSH 扩展。
 *
 * 扩展没有 `plugins/<id>/index.js`，也没有 version 契约 —— 更新判定走索引里
 * 的 `sha256`（dsh-roost 的安装器每次对比目录哈希）。硬套「改了内容必须升
 * version」会让每个扩展一提交就红，所以这里显式跳过。
 */
function isExtension(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    return j?.kind === 'dsh-extension';
  } catch {
    return false;
  }
}

/** 从插件目录里读 version。python 插件看 plugin.json，node 看 index.js */
function readVersion(dir) {
  // node：index.js 里的 version: '1.2.3'
  try {
    const s = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
    const m = s.match(/^\s*version:\s*['"]([^'"]+)['"]/m);
    if (m) return m[1];
  } catch {
    /* 没有 index.js，可能是 python 插件 */
  }
  // python / 外部：plugin.json 里的 version
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    if (j.version) return String(j.version);
  } catch {
    /* 都没有 */
  }
  return null;
}

/**
 * 把一份索引压成 `id@version → sha256`。
 *
 * 扩展跳过：它们改内容不升版是合法的（更新判定走 sha256），压进来必然误报。
 * 没有 sha256 或没有 version 的条目也跳过——那不是「已发布的内容版本」，比不了。
 */
function indexTriples(raw) {
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  const m = new Map();
  for (const p of j?.plugins ?? []) {
    if (!p?.id || !p.version || !p.sha256) continue;
    if (p.kind === 'dsh-extension') continue;
    /**
     * 优先用 algo2（`sha256_v2`）当内容指纹：它排除纯文档，改 README / LICENSE
     * 不会让这道闸误报「已发布内容被换掉」。存量索引没有该字段，退回 `sha256`
     * ——旧 schema 的 sha256 本身就是 algo2 值，语义一致。绝不能用 schema 3
     * 的 `sha256`（algo1，含文档），否则纯文档改动会被判成篡改。
     */
    m.set(`${p.id}@${p.version}`, String(p.sha256_v2 || p.sha256).toLowerCase());
  }
  /**
   * 多版本扩展（087 §4.1）：只对**带 `versions[]`** 的扩展行收集
   * `id@version → sha256_v2 || sha256`。没有 `versions` 的扩展仍按原逻辑跳过；
   * 顶层字段不改，非扩展条目的既有闸门行为保持不变。
   */
  for (const p of j?.plugins ?? []) {
    if (!p?.id || p.kind !== 'dsh-extension' || !Array.isArray(p.versions)) continue;
    for (const v of p.versions) {
      if (!v?.version || !v.sha256) continue;
      const key = `${p.id}@${v.version}`;
      if (!m.has(key)) m.set(key, String(v.sha256_v2 || v.sha256).toLowerCase());
    }
  }
  // schema 变了意味着哈希算法/索引结构变了（如 1→2 排除文档与 LICENSE），
  // 全量 sha256 会合法地重算，跨 schema 比「已发布内容不可变」没有意义。
  return { triples: m, schema: j?.schema };
}

/**
 * 扫描工作区 `archive/<id>/<version>/` 并算出 algo2 哈希，作为当前侧的
 * 归档指纹（与索引 `versions[]` 里的 `sha256_v2` 同口径）。归档目录被改内容
 * 但索引没重建时，这里也会让「已发布版本被换掉」闸门报错。
 * 没有 archive/（或目录不可读）时返回空映射。
 */
async function archiveTriples() {
  const m = new Map();
  let ids;
  try {
    ids = await fs.promises.readdir(ARCHIVE_DIR, { withFileTypes: true });
  } catch {
    return m;
  }
  for (const idDir of ids) {
    if (!idDir.isDirectory() || idDir.name.startsWith('.')) continue;
    let vers;
    try {
      vers = await fs.promises.readdir(path.join(ARCHIVE_DIR, idDir.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const vDir of vers) {
      if (!vDir.isDirectory() || vDir.name.startsWith('.')) continue;
      try {
        const digest = await hashDir(path.join(ARCHIVE_DIR, idDir.name, vDir.name));
        m.set(`${idDir.name}@${vDir.name}`, String(digest).toLowerCase());
      } catch {
        /* 读不了的归档目录忽略；索引一致性由 build-index --check 兜底 */
      }
    }
  }
  return m;
}

/** 基准那一版 `index.json`。基准取不到（新分支、根本身没有这个文件）返回 null。 */
function publishedTriples(ref) {
  return indexTriples(git('show', `${ref}:index.json`));
}

/** 当前工作区的 `index.json`（并入 archive/ 目录的当前指纹）。 */
async function currentTriples() {
  let cur;
  try {
    cur = indexTriples(fs.readFileSync(path.join(ROOT, 'index.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!cur) return null;
  /** 归档目录当前内容优先入表：归档被改内容时即使索引没重建也能抓到 */
  for (const [key, digest] of await archiveTriples()) cur.triples.set(key, digest);
  return cur;
}

const problems = [];
const checked = [];

let ids = [];
try {
  ids = fs
    .readdirSync(PLUGINS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name);
} catch {
  console.log('没有 plugins/ 目录，跳过');
  process.exit(0);
}

for (const id of ids) {
  const dir = path.join(PLUGINS, id);
  /** 扩展不参与版本号检查（判据见 `isExtension`）。 */
  if (isExtension(dir)) {
    checked.push({ id, ver: null, changed: false, skipped: 'dsh-extension' });
    continue;
  }
  const ver = readVersion(dir);
  if (!ver) {
    problems.push({ id, why: '读不到 version（index.js 或 plugin.json 里都没有）' });
    continue;
  }

  // 和 base 比，这个目录有没有改动。
  // 纯文档（README / *.md）不算「内容」：改文档不影响用户装到的代码，
  // 不该逼维护者为一个错别字 bump 版本。市场比的是 index.js 里的 version，
  // 它对应的是用户真正装到的那份东西，文档变更不应承载「已发布」语义。
  // 真正会改变用户端行为的文件（index.js / plugin.json / ui / 素材等）照旧计数。
  const changed = git('diff', '--name-only', BASE, '--', `plugins/${id}`)
    .split('\n')
    .filter((f) => {
      if (!f) return false;
      const name = f.split('/').pop();
      if (/\.md$/i.test(name)) return false;
      if (/^(license|licence|copying)(\.[a-z0-9]+)?$/i.test(name)) return false;
      return true;
    })
    .join('\n');
  if (!changed) {
    checked.push({ id, ver, changed: false });
    continue;
  }

  // 内容改了，那版本号动过没有
  const oldIdx = git('show', `${BASE}:plugins/${id}/index.js`);
  const oldJson = git('show', `${BASE}:plugins/${id}/plugin.json`);
  let oldVer = null;
  if (oldIdx) oldVer = oldIdx.match(/^\s*version:\s*['"]([^'"]+)['"]/m)?.[1] ?? null;
  if (!oldVer && oldJson) {
    try {
      oldVer = JSON.parse(oldJson).version ?? null;
    } catch {
      /* 老版本 JSON 坏了就算了 */
    }
  }

  if (oldVer && oldVer === ver) {
    problems.push({
      id,
      why: `内容改了但版本没变（还是 ${ver}），装了旧版的人收不到更新`,
    });
  } else {
    checked.push({ id, ver, changed: true, from: oldVer });
  }
}

/**
 * 第二道闸：已发布的「版本号 → 内容」不许改。
 *
 * 和上面那道的关键区别是**不看提交数**。上面用 `git diff <基准> -- plugins/<id>`
 * 只能回答「相对基准，这个目录动过吗」，所以基准取成 `HEAD~1` 时，一次推
 * 6 个 commit 就只看得见最后 1 个。这道闸换成「同一份版本号的 sha256 变了没有」，
 * 基准多远都拦得住。
 *
 * 拦不住的情况只有一种：改内容 **且** 忘了重新生成索引——那时当前索引里的
 * sha256 还是旧的，两道闸都看不见。那一段由 `build-index.mjs --check` 负责
 * （索引与磁盘不一致就红），CI 里那一步排在前面。
 */
const published = publishedTriples(BASE);
const current = await currentTriples();
let schemaSkipped = false;
if (published && current) {
  if (published.schema !== current.schema) {
    // 哈希算法/索引结构升级（schema 变更）导致全量 sha256 合法重算，
    // 跨 schema 比「已发布内容不可变」必然全红且没有意义，跳过这一道。
    schemaSkipped = true;
  } else {
    for (const [key, was] of published.triples) {
      const now = current.triples.get(key);
      if (now && now !== was) {
        problems.push({
          id: key,
          why:
            `这个版本号已经发过，但内容被换掉了` +
            `（已发布 sha256 ${was.slice(0, 12)}…，现在 ${now.slice(0, 12)}…）` +
            `——装了这个版本的人收不到更新，请升 version`,
        });
      }
    }
  }
}

console.log(`检查 ${ids.length} 个插件（基准 ${BASE}）`);
for (const c of checked) {
  if (c.changed) console.log(`  ✓ ${c.id}  ${c.from ?? '?'} → ${c.ver}`);
}
if (schemaSkipped) {
  console.log(
    `  · 基准 schema=${published.schema} / 当前 schema=${current.schema}，` +
      `哈希算法已升级，跳过「已发布内容不可变」比对`,
  );
} else if (published) {
  console.log(`  · 已发布内容版本 ${published.triples.size} 个，逐个比过 sha256`);
} else {
  console.log(`  · 基准里没有 index.json，跳过「已发布内容不可变」检查`);
}

if (!problems.length) {
  console.log('OK：改了内容的插件都升了版本');
  process.exit(0);
}

console.error(`\n有 ${problems.length} 处需要处理：\n`);
for (const p of problems) console.error(`  ✗ ${p.id}  ${p.why}`);
console.error(
  '\n怎么改：改内容就顺手把 version 加一。' +
    '\n  · 修 bug / 改文案 → patch（1.2.0 → 1.2.1）' +
    '\n  · 加功能 / 加配置项 → minor（1.2.0 → 1.3.0）' +
    '\n  市场只比版本号，不升版就等于没发。\n',
);
process.exit(1);
