#!/usr/bin/env node
/**
 * 历史版本存档工具（维护者用）
 * ============================
 *
 *   node scripts/archive-version.mjs <id> [--from <rev>]
 *
 * 把某个扩展（`plugins/<id>/`）的某个版本复制到 `archive/<id>/<version>/`，
 * 供 `build-index.mjs` 扫描产出索引里的 `versions[]`（市场「选择版本」）。
 *
 *   · 版本号取自被复制目录的 `plugin.json.version` 字面量（不规范化、不带 v），
 *     同时作为目标目录名；目录名必须与清单字面量完全一致。
 *   · 默认复制当前工作区；`--from <rev>` 从指定 git 提交读取（`git ls-tree` /
 *     `git show`），不读工作区残留内容。
 *   · 目标目录已存在时**拒绝覆盖**（退出码 1）——已发布版本不可变，
 *     确需替换请手动删除该归档目录后再执行。
 *   · 复制时排除运行时/测试临时项（见下方排除清单），存档只保留纯净内容。
 *   · 本脚本不改 `index.json`：写完请手动运行 `node scripts/build-index.mjs`
 *     并提交 `archive/**` 与 `index.json`。
 *
 * 只用 Node 内置模块，不联网，不依赖 git（除非传了 `--from`）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.join(ROOT, 'plugins');
const ARCHIVE = path.join(ROOT, 'archive');

/** 扩展 id 规则（与索引/宿主一致） */
const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
/** 版本字面量允许的字符集（不含 `/`、`\`、`..`；首个字符必须是字母或数字） */
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;

/**
 * 复制排除清单（集中常量）。
 *
 * 依据：仓库 `.gitignore`、`scripts/hashdir.mjs` 的 SKIP_DIRS / SKIP_FILES，
 * 以及插件测试运行后可能留在目录里的临时夹具名（见 plugins/media-parser/test
 * 的 `.test-data`、`.tmp-*`、`xhh-login-test-*` 等）。存档里只放该版本的
 * 纯净内容——运行时状态、依赖、日志、覆盖率与测试临时目录一律不复制。
 */
const EXCLUDE_DIR_NAMES = new Set([
  // 依赖 / VCS / IDE / 打包缓存（与 hashdir.mjs 一致）
  'node_modules', '.git', '.venv', 'venv', '__pycache__', '.idea', '.vscode', '.framework',
  // 测试 / 覆盖率产物
  'coverage', '.test-data',
  // 运行时生成目录（见 .gitignore 与 hashdir.mjs）
  'shots', 'deps', '.novel-data', '.data',
]);
/** 前缀匹配的运行时/测试临时目录（任何层级） */
const EXCLUDE_PREFIXES = ['.tmp-', 'xhh-login-test-'];
/** 运行时状态 / 系统垃圾文件（见 hashdir.mjs SKIP_FILES 与 .gitignore） */
const EXCLUDE_FILE_NAMES = new Set([
  '.DS_Store', 'Thumbs.db', '.deps.json',
  'ui-data.json', 'qr.png', 'cookie.txt', 'replies.json', 'replied.json',
  'pending.json', 'history.json', 'seen.json',
]);
/** 日志文件 */
const EXCLUDE_FILE_SUFFIXES = ['.log'];

function excluded(rel) {
  const parts = rel.split('/').filter(Boolean);
  for (const part of parts) {
    if (EXCLUDE_DIR_NAMES.has(part)) return true;
    if (EXCLUDE_PREFIXES.some((p) => part.startsWith(p))) return true;
  }
  const base = parts[parts.length - 1] ?? '';
  if (EXCLUDE_FILE_NAMES.has(base)) return true;
  if (EXCLUDE_FILE_SUFFIXES.some((s) => base.toLowerCase().endsWith(s))) return true;
  return false;
}

const USAGE = `用法: node scripts/archive-version.mjs <id> [--from <rev>]

把 plugins/<id>/ 的某个版本存档到 archive/<id>/<version>/（维护者用）。

参数:
  <id>           扩展 id（小写字母/数字/_/-，须存在于 plugins/<id>）
  --from <rev>   从指定 git 提交读取（默认读当前工作区）
  -h, --help     显示本帮助

说明:
  · 版本号取自被复制目录的 plugin.json.version 字面量，并作为目录名；
  · 目标 archive/<id>/<version>/ 已存在时拒绝覆盖（退出码 1）；
  · 存档后运行 node scripts/build-index.mjs 并提交 archive/** 与 index.json。`;

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                            */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

let id = '';
let from = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--from') {
    const v = argv[++i];
    if (!v || v.startsWith('--')) fail('--from 需要一个 git 提交/引用');
    from = v;
  } else if (a.startsWith('--')) {
    fail(`不认识的参数：${a}（用 --help 看用法）`);
  } else if (id) {
    fail(`多余的参数：${a}（用 --help 看用法）`);
  } else {
    id = a;
  }
}
if (!id) fail('缺少 <id>（用 --help 看用法）');
if (!ID_RE.test(id)) fail(`非法插件 id「${id}」（只允许小写字母、数字、_、-，且以字母或数字开头）`);
if (id.includes('..')) fail(`非法插件 id「${id}」`);

function parseVersion(raw, where) {
  const version = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  if (!version) fail(`${where}: plugin.json 缺少 version`);
  if (!VERSION_RE.test(version) || version.includes('..')) {
    fail(`${where}: version「${version}」非法（只允许字母/数字/._+-，且不能以符号开头或包含 ..）`);
  }
  return version;
}

async function exists(p) {
  return fs.access(p).then(() => true, () => false);
}

/* ------------------------------------------------------------------ */
/* 从工作区复制                                                        */
/* ------------------------------------------------------------------ */

async function copyFromDisk(srcRoot, destRoot, rel = '') {
  const entries = await fs.readdir(path.join(srcRoot, rel), { withFileTypes: true });
  for (const d of entries) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (excluded(r)) continue;
    if (d.isDirectory()) {
      await fs.mkdir(path.join(destRoot, r), { recursive: true });
      await copyFromDisk(srcRoot, destRoot, r);
    } else if (d.isFile()) {
      await fs.mkdir(path.dirname(path.join(destRoot, r)), { recursive: true });
      await fs.copyFile(path.join(srcRoot, r), path.join(destRoot, r));
    }
    // 符号链接等非常规项跳过：内容不稳定且可能指向仓库外
  }
}

/* ------------------------------------------------------------------ */
/* 从 git 提交复制（不读工作区）                                       */
/* ------------------------------------------------------------------ */

function gitBuffer(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function copyFromRev(rev, destRoot) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    fail(`git 里找不到提交/引用「${rev}」`);
  }
  const prefix = `plugins/${id}/`;
  const raw = gitBuffer(['ls-tree', '-r', '-z', '--name-only', rev, '--', `plugins/${id}`]);
  const files = raw
    .toString('utf8')
    .split('\0')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(prefix));
  if (!files.length) fail(`提交「${rev}」里没有 plugins/${id}/`);

  const manifestPath = `${prefix}plugin.json`;
  if (!files.includes(manifestPath)) fail(`提交「${rev}」的 plugins/${id}/ 缺少 plugin.json`);
  let manifest;
  try {
    manifest = JSON.parse(gitBuffer(['show', `${rev}:${manifestPath}`]).toString('utf8'));
  } catch (e) {
    fail(`提交「${rev}」的 plugins/${id}/plugin.json 读不出（${e.message}）`);
  }
  const version = parseVersion(manifest?.version, `提交 ${rev} 的 plugins/${id}`);

  /* 先校验版本再返回，调用方统一检查目标目录是否已存在 */
  return { version, files };
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

let version = '';
let filesFromRev = null;

if (from) {
  const r = await copyFromRev(from, null);
  version = r.version;
  filesFromRev = r.files;
} else {
  const srcDir = path.join(PLUGINS, id);
  if (!(await exists(srcDir))) fail(`plugins/${id}/ 不存在`);
  const manifestPath = path.join(srcDir, 'plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (e) {
    fail(`plugins/${id}/plugin.json 读不出（${e.message}）`);
  }
  version = parseVersion(manifest?.version, `plugins/${id}`);
}

const relTarget = `archive/${id}/${version}`;
const target = path.join(ARCHIVE, id, version);
if (await exists(target)) {
  fail(`${relTarget}/ 已存在，拒绝覆盖（已发布版本不可变；确需替换请手动删除该目录后重试）`);
}

/* 先写目标目录（非递归 mkdir 保证不会误覆盖）；失败时清理半成品 */
await fs.mkdir(path.join(ARCHIVE, id), { recursive: true });
await fs.mkdir(target);
try {
  if (filesFromRev) {
    const prefix = `plugins/${id}/`;
    for (const file of filesFromRev) {
      const rel = file.slice(prefix.length);
      if (!rel || excluded(rel)) continue;
      const buf = gitBuffer(['show', `${from}:${file}`]);
      const dest = path.join(target, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, buf);
    }
  } else {
    await copyFromDisk(path.join(PLUGINS, id), target);
  }
} catch (e) {
  await fs.rm(target, { recursive: true, force: true }).catch(() => {});
  fail(`复制失败，已清理半成品：${e.message}`);
}

console.log(`✓ 已写入 ${relTarget}/（来源：${from ? `提交 ${from} 的 plugins/${id}` : `工作区 plugins/${id}`}）`);
console.log('下一步：');
console.log('  node scripts/build-index.mjs');
console.log(`  git add archive/${id}/${version} index.json`);
console.log('  git commit -m "chore(market): 归档 ' + id + '@' + version + '"');
