/**
 * 2026-11-30 自检的四项修复回归
 * ===========================
 *   1. fault 必须放行串行队列（否则 90s 超时卡死所有机器人）
 *   2. unzip 目录穿越：`foo/../../../x` 不能写到解压目录外
 *   3. uninstall 路径校验：`../plugins-evil` 不能删 plugins/ 同级目录
 *   4. setup 顶层同步主人号：抛错不能让整个插件加载失败
 *   5. vendor 全是 LF（否则 git 提交后 sha256 与索引对不上）
 *
 * 跑法：node --test test/security-fixes.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { unzipTo } from '../lib/unzip.mjs';
import { uninstallPlugin } from '../lib/installer.mjs';
import { initPaths } from '../lib/paths.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/* ---------- 造一个最小 zip（只有存储项，method=0） ---------- */
function crc32 (buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

/** entries: [{ name, data:Buffer|string }] */
function makeZip (entries) {
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);           // version
    lh.writeUInt16LE(0, 8);            // method 0 = store
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const local = Buffer.concat([lh, name, data]);
    locals.push(local);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 10);           // method 0
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(off, 42);         // local header offset
    centrals.push(Buffer.concat([ch, name]));
    off += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

/* ---------------- 1. fault 放行队列 ---------------- */
test('fault 收到后 resolve 事件、清 timer，不再干等 90 秒', () => {
  const src = read('lib/manager.mjs');
  const fault = src.slice(src.indexOf("if (msg.type === 'fault')"), src.indexOf("if (msg.type === 'log')"));
  assert.match(fault, /pendingEvents\.get\(msg\.id\)/, 'fault 要找到在途事件');
  assert.match(fault, /if \(ev && !ev\.finished\)/, '不能重复 resolve');
  assert.match(fault, /clearTimeout\(ev\.timer\)/, '要清掉超时定时器');
  assert.match(fault, /ev\.resolve\(false\)/, '必须立刻放行串行队列');
  assert.match(fault, /setTimeout\(\(\) => pendingEvents\.delete\(msg\.id\), 60_000\)/,
    '上下文仍要留 60s，避免丢在途 reply');
});

/* ---------------- 2. unzip 穿越 ---------------- */
test('unzip：`foo/../../../evil.js` 不写到解压目录外', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-unzip-'));
  try {
    const zip = path.join(tmp, 'evil.zip');
    fs.writeFileSync(zip, makeZip([
      { name: 'repo-main/foo/../../../evil.js', data: 'PWNED' },
      { name: 'repo-main/ok.txt', data: 'safe' },
    ]));
    const dest = path.join(tmp, 'out');
    const r = unzipTo(zip, dest, { strip: 1 });
    assert.equal(r.files, 1, '穿越项要跳过，正常项要留下');
    assert.ok(fs.existsSync(path.join(dest, 'ok.txt')), '正常文件仍要解压');
    assert.ok(!fs.existsSync(path.join(tmp, 'evil.js')), '不能写到 destDir 外');
    assert.ok(!fs.existsSync(path.join(tmp, '..', 'evil.js')), '不能写到更上一层');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unzip：反斜杠写的穿越也要挡住', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-unzip-bs-'));
  try {
    const zip = path.join(tmp, 'evil.zip');
    // rawName 里的 \ 在 Windows 上也是分隔符，必须先归一成 /
    fs.writeFileSync(zip, makeZip([
      { name: 'repo-main/foo\\..\\..\\evil.js', data: 'PWNED' },
    ]));
    const dest = path.join(tmp, 'out');
    unzipTo(zip, dest, { strip: 1 });
    assert.ok(!fs.existsSync(path.join(tmp, 'evil.js')), '反斜杠穿越不能得逞');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ---------------- 3. uninstall 路径校验 ---------------- */
test('uninstall：`../plugins-evil` 被拒，不会删到 plugins/ 外面', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-uninst-'));
  try {
    // 造一份假共享根：runtime/plugins 是 base，plugins-evil 是它的兄弟
    initPaths({ sharedDir: path.join(tmp, 'shared') });
    const plugins = path.join(tmp, 'shared', 'runtime', 'plugins');
    const evil = path.join(tmp, 'shared', 'runtime', 'plugins-evil');
    fs.mkdirSync(plugins, { recursive: true });
    fs.mkdirSync(evil, { recursive: true });
    fs.writeFileSync(path.join(evil, 'keep.txt'), 'do not delete');

    await assert.rejects(() => uninstallPlugin('../plugins-evil'), /非法的插件名/);
    assert.ok(fs.existsSync(path.join(evil, 'keep.txt')), '兄弟目录必须原封不动');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('uninstall：正常插件名仍可卸载', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-uninst-ok-'));
  try {
    initPaths({ sharedDir: path.join(tmp, 'shared') });
    const plugins = path.join(tmp, 'shared', 'runtime', 'plugins');
    const p = path.join(plugins, 'miao-plugin');
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'index.js'), '// x');
    await uninstallPlugin('miao-plugin');
    assert.ok(!fs.existsSync(p), '正常插件应该删掉');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ---------------- 4. setup 顶层保护 ---------------- */
test('setup：主人号同步有 try/catch，异常不拖垮插件加载', () => {
  const src = read('index.js');
  assert.match(src, /try \{\s*\n\s*const synced = syncMasterFromRoost\(\);/,
    '顶层同步必须包在 try 里');
  assert.match(src, /锅巴主人自动同步异常，已忽略/, '要有异常日志，不能静默');
});

/* ---------------- 5. vendor LF ---------------- */
test('vendor：14 个核心插件文件全是 LF', () => {
  const dir = path.join(root, 'vendor', 'trss-core');
  const files = [];
  for (const sub of ['other', 'system']) {
    for (const f of fs.readdirSync(path.join(dir, sub))) {
      if (f.endsWith('.js')) files.push(path.join(dir, sub, f));
    }
  }
  assert.equal(files.length, 14, '核心插件文件数量');
  for (const f of files) {
    assert.ok(!fs.readFileSync(f).includes(0x0d), `${path.basename(f)} 含 CR，git 提交后会改哈希`);
  }
});

/* ---------------- 6. 一致性瑕疵 ---------------- */
test('/reload：failed 用真实统计，不再硬编码 0', () => {
  const src = read('index.js');
  const block = src.slice(src.indexOf("ctx.registerRoute('POST', '/reload'"), src.indexOf("/* ---------------- 锅巴面板"));
  assert.match(block, /const loadIds = new Set\(loaded\.map\(\(i\) => i\.id\)\)/);
  assert.match(block, /listPlugins\(\)\.filter\(\(p\) => !loadIds\.has\(p\.id\)\)\.length/);
  assert.doesNotMatch(block, /failed: 0/, '不能再回写死的 0');
});

test('/update/apply：Gitee 分支也传 tag', () => {
  const src = read('index.js');
  const block = src.slice(src.indexOf("ctx.registerRoute('POST', '/update/apply'"), src.indexOf("ctx.registerRoute('POST', '/runtime/start'"));
  assert.match(block, /installGiteePlugin\(src\.owner, src\.repo, \{ log, tag \}\)/,
    'Gitee 更新必须把 tag 传下去');
  assert.match(block, /installPlugin\(`\$\{src\.owner\}\/\$\{src\.repo\}`, \{ log, tag, source: 'github' \}\)/);
});

test('资源校验失败：返回明确说清「已落盘但未生效」', () => {
  const src = read('index.js');
  // 两处安装路由都要带状态字段，不能只回 ok:false 让人以为没装
  const occurrences = [...src.matchAll(/assetCheck: check,\s*\n\s*\/\*\*[^*]*\*\/\s*\n\s*downloaded: true,\s*\n\s*reloaded: false,/g)];
  assert.equal(occurrences.length, 2, '/plugins/install 与 /market/install 都要更新');
  assert.match(src, /文件已落盘但未生效，未重新加载/);
});

test('sent 占位：manager 归一成空，worker 保留兜底过滤', () => {
  const mgr = read('lib/manager.mjs');
  const worker = read('lib/worker.mjs');
  assert.match(mgr, /if \(sentId === 'sent' \|\| sentId === 'ok'\) sentId = ''/,
    'manager 要把占位归一成空，与注释一致');
  assert.match(worker, /mid === 'sent' \|\| mid === 'ok'/,
    'worker 侧的防御过滤不能删');
});

/* ---------------- 7. 第二轮自检发现 ---------------- */
test('installPlugin 的 Gitee 分支用三参数调用，不能把 options 当 repo', () => {
  const src = read('lib/installer.mjs');
  // installGiteePlugin(owner, repo, opts)；曾经传 `${owner}/${repo}` + opts 两个参数，
  // repo 收到对象 → path.join 抛 ERR_INVALID_ARG_TYPE → Gitee 安装全失效。
  assert.match(src, /installGiteePlugin\(owner, repo, \{ log, withDeps, tag \}\)/g);
  const occurrences = [...src.matchAll(/installGiteePlugin\(owner, repo, \{ log, withDeps, tag \}\)/g)];
  assert.ok(occurrences.length >= 2, '显式 gitee 和 auto 回退两处都要用三参数');
  assert.doesNotMatch(src, /installGiteePlugin\(`\$\{owner\}\/\$\{repo\}`, \{ log, withDeps, tag \}\)/,
    '不能再把 owner/repo 拼成一个字符串当第二参数');
});

test('/update/apply 更新 GitHub 插件时锁定 github 源，不被 auto 换到 Gitee', () => {
  const src = read('index.js');
  const block = src.slice(src.indexOf("ctx.registerRoute('POST', '/update/apply'"), src.indexOf("ctx.registerRoute('POST', '/runtime/start'"));
  assert.match(block, /installPlugin\(`\$\{src\.owner\}\/\$\{src\.repo\}`, \{ log, tag, source: 'github' \}\)/);
});
