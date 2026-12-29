#!/usr/bin/env node
/**
 * S29 · 音色页修复 action 数组返回 + Applio 训练产物自动发现/一键导入（T1–T6）
 * ==========================================================================================
 * 背景 1：page.html 的 action() 用 `plain(out.data)` 校验，而 `plain` 排除了数组；
 *   `voices {op:'list'}` 与 `search` 都返回数组 → 导入后刷新音色列表/搜索报
 *   「动作返回的数据格式异常，请检查扩展版本」。
 * 背景 2：在 Applio 自带界面训练的模型落在 `<envRoot>/Applio/logs/<模型名>/<模型名>.pth`，
 *   扩展音色页只读 `<envRoot>/models/`，不会自动出现；新增 discoverVoices + voices 动作
 *   `op:'discover'` / `op:'import-discovered'` + 音色页「Applio 训练产物」区块一键导入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const ENGINES = path.join(EXT, 'lib', 'engines');
const PAGE = path.join(EXT, 'page.html');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s29-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
const bigBuf = (fill = 1) => Buffer.alloc(1024 * 1024 + 64, fill);
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's29-snap-'));
  const snap = path.join(base, 'wt');
  const add = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', snap, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (add.status !== 0) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
    return { status: add.status, stdout: '', stderr: add.stderr || '' };
  }
  try { return fn(snap); } finally {
    spawnSync('git', ['worktree', 'remove', '--force', snap], { cwd: ROOT, encoding: 'utf8' });
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
  }
}

/** 构造一个含 Applio logs 的临时环境根：水月友希（主模型 + index + 中间权重 + 判别器）+ ascii 模型。 */
function mkRoot(tag) {
  const root = tmp(tag);
  const logs = path.join(root, 'Applio', 'logs');
  const cn = path.join(logs, '水月友希');
  writeFile(path.join(cn, '水月友希.pth'), bigBuf(1));
  writeFile(path.join(cn, '水月友希.index'), Buffer.from('IDX-CN-DATA'));
  writeFile(path.join(cn, '水月友希_10e_1110s.pth'), bigBuf(2));
  writeFile(path.join(cn, '水月友希_d.pth'), bigBuf(3));
  writeFile(path.join(logs, 'ascii', 'ascii.pth'), bigBuf(4));
  writeFile(path.join(logs, 'tiny', 'tiny.pth'), Buffer.from('tiny'));
  fs.mkdirSync(path.join(logs, 'empty'), { recursive: true });
  return root;
}

function mkActions(mod, { dataDir, envRoot, config }) {
  const fakeApplio = {
    id: 'rvc-applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: async () => ({ ok: true, message: 'ok' }),
  };
  return mod.createActions({
    config: config || { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'cn' },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: { engines: { 'rvc-applio': fakeApplio }, listPids: () => [], killTree: () => {} },
  });
}

/* ------------------------------------------------------------------ */
/* T1 discoverVoices                                                    */
/* ------------------------------------------------------------------ */
test('T1 discoverVoices：只认主模型 <目录名>.pth（>1MB），排除中间权重/判别器/过小文件；hasIndex/imported 正确；目录不存在返回 []', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.equal(typeof mod.discoverVoices, 'function', '应命名导出 discoverVoices');
  const root = mkRoot('t1');
  const list = mod.discoverVoices(root);
  assert.deepEqual(list.map((v) => v.id), ['ascii', '水月友希'], '只列出主模型完整（>1MB）的目录，按 id 排序');
  const cn = list.find((v) => v.id === '水月友希');
  assert.equal(cn.hasIndex, true, '同目录有 水月友希.index → hasIndex');
  assert.ok(cn.index.endsWith('水月友希.index'), 'index 应指向 logs/水月友希/水月友希.index');
  assert.equal(cn.imported, false, '未在 models/ 中 → imported:false');
  assert.equal(cn.backend, 'rvc-applio');
  assert.equal(cn.engine, 'rvc');
  assert.equal(cn.size, bigBuf(1).length, 'size 应是主模型 pth 大小');
  const ascii = list.find((v) => v.id === 'ascii');
  assert.equal(ascii.hasIndex, false, '没有 index → hasIndex:false');
  assert.equal(ascii.index, '', '没有 index 时 index 为空串');
  assert.ok(!list.some((v) => v.id === 'tiny'), '主模型过小（非有效权重）不列出');
  assert.ok(!list.some((v) => v.id === 'empty'), '无主模型目录不列出');
  // 已在音色库 → imported:true
  writeFile(path.join(root, 'models', '水月友希.pth'), bigBuf(9));
  const list2 = mod.discoverVoices(root);
  assert.equal(list2.find((v) => v.id === '水月友希').imported, true, 'models/ 已有同名 pth → imported:true');
  assert.equal(list2.find((v) => v.id === 'ascii').imported, false, '其它未导入仍为 false');
  assert.deepEqual(mod.discoverVoices(path.join(root, 'no-such-root')), [], 'logs 目录不存在返回 []');
});

/* ------------------------------------------------------------------ */
/* T2 actions voices {op:'discover'}                                    */
/* ------------------------------------------------------------------ */
test('T2 actions voices {op:discover}：rvc-applio 返回数组（含 imported 状态）；非 rvc-applio 引擎返回 []', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const root = mkRoot('t2');
  const actions = mkActions(mod, { dataDir: tmp('t2-d'), envRoot: root });
  const r = await actions.voices({ op: 'discover' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(Array.isArray(r.data), 'discover 应返回数组');
  assert.deepEqual(r.data.map((v) => v.id), ['ascii', '水月友希']);
  const cloudActions = mkActions(mod, {
    dataDir: tmp('t2-d2'),
    envRoot: root,
    config: { engine: 'cloud', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot: root, cloudMode: 'cover' },
  });
  const r2 = await cloudActions.voices({ op: 'discover' });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(r2.data, [], '非 rvc-applio 引擎不列 Applio 训练产物');
});

/* ------------------------------------------------------------------ */
/* T3 actions voices {op:'import-discovered'}                           */
/* ------------------------------------------------------------------ */
test('T3 actions voices {op:import-discovered}：复制主 pth + index 到 models/（内容一致）；重复导入跳过；非法 id/空 ids/非 rvc-applio 报错', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const root = mkRoot('t3');
  const dataDir = tmp('t3-d');
  const actions = mkActions(mod, { dataDir, envRoot: root });
  const r = await actions.voices({ op: 'import-discovered', ids: ['水月友希'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.data.added, ['水月友希']);
  assert.match(r.data.message, /已导入 1 个音色：水月友希/);
  const dstPth = path.join(root, 'models', '水月友希.pth');
  const dstIdx = path.join(root, 'models', '水月友希.index');
  assert.ok(fs.existsSync(dstPth), 'models/水月友希.pth 应已复制');
  assert.ok(fs.existsSync(dstIdx), 'models/水月友希.index 应已复制');
  assert.deepEqual(fs.readFileSync(dstPth), bigBuf(1), 'pth 内容应与源一致');
  assert.equal(fs.readFileSync(dstIdx, 'utf8'), 'IDX-CN-DATA', 'index 内容应与源一致');
  // 再导一次：已存在 → 跳过
  const r2 = await actions.voices({ op: 'import-discovered', ids: ['水月友希'] });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(r2.data.added, []);
  assert.match(r2.data.message, /已经在音色库里/);
  // 已导入 + 新 id 混合：只导新 id 并提示跳过数
  const r3 = await actions.voices({ op: 'import-discovered', ids: ['水月友希', 'ascii'] });
  assert.equal(r3.ok, true, JSON.stringify(r3));
  assert.deepEqual(r3.data.added, ['ascii']);
  assert.match(r3.data.message, /已跳过/);
  assert.ok(fs.existsSync(path.join(root, 'models', 'ascii.pth')), 'ascii.pth 应已复制');
  assert.ok(!fs.existsSync(path.join(root, 'models', 'ascii.index')), '无 index 的模型不应生成 index 文件');
  // 参数/引擎校验
  const empty = await actions.voices({ op: 'import-discovered', ids: [] });
  assert.equal(empty.ok, false, '空 ids 应报错');
  assert.match(empty.message, /先选要导入/);
  const bad = await actions.voices({ op: 'import-discovered', ids: ['../evil'] });
  assert.equal(bad.ok, false, '不存在的 id 应报错');
  assert.match(bad.message, /没有找到 Applio 训练产物/);
  const cloudActions = mkActions(mod, {
    dataDir: tmp('t3-d2'),
    envRoot: root,
    config: { engine: 'cloud', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot: root, cloudMode: 'cover' },
  });
  const wrong = await cloudActions.voices({ op: 'import-discovered', ids: ['水月友希'] });
  assert.equal(wrong.ok, false, '非 rvc-applio 引擎应报错');
  assert.match(wrong.message, /只有当前引擎是 RVC · Applio/);
});

/* ------------------------------------------------------------------ */
/* T4 page.html：action 允许数组 + 音色页发现区块                         */
/* ------------------------------------------------------------------ */
test('T4 page.html：action() 允许数组（仍拒绝 null/原始值）；音色页含 Applio 训练产物区块、按钮绑定、进入音色页/刷新时拉取发现列表；内联脚本语法可解析', () => {
  const html = readText(PAGE);
  assert.ok(html.includes('!plain(out.data) && !Array.isArray(out.data)'), 'action() 应同时放行 plain 对象与数组');
  assert.ok(html.includes("throw new Error('动作返回的数据格式异常，请检查扩展版本。')"), '非对象/数组仍应报格式异常');
  for (const id of ['discoveredBox', 'discoveredList', 'discoveredCount', 'btn-import-all-discovered']) {
    assert.ok(html.includes(`id="${id}"`), `音色页应有 #${id}`);
  }
  assert.ok(html.includes('<summary>Applio 训练产物'), '应有「Applio 训练产物」折叠标题');
  for (const fn of ['function renderDiscovered(', 'async function doDiscovered(', 'async function importDiscovered(']) {
    assert.ok(html.includes(fn), `应定义 ${fn}`);
  }
  assert.ok(html.includes("action('voices', { op: 'discover' })"), 'doDiscovered 应调 voices discover');
  assert.ok(html.includes("action('voices', { op: 'import-discovered', ids: pick })"), 'importDiscovered 应调 import-discovered');
  assert.ok(html.includes('if (want === \'voices\') void doDiscovered();'), '进入音色页时应拉取发现列表');
  assert.ok(html.includes('void doDiscovered();') && html.includes('renderVoices(Array.isArray(list) ? list : []);'), 'doVoices 成功后应刷新发现列表');
  assert.ok(html.includes('data-role="import-all-discovered"'), '全部导入按钮应有 data-role 绑定');
  assert.ok(html.includes('const ROLES = [') && html.includes("'import-all-discovered'"), 'ROLES 应包含 import-all-discovered');
  assert.ok(html.includes("document.querySelectorAll('[data-role=\"import-all-discovered\"]')"), '全部导入按钮应按 data-role 绑定事件');
  assert.ok(html.includes("discoveredRows.filter((v) => !v.imported).map((v) => v.id)"), '全部导入只取未导入项');
  assert.ok(html.includes("btn.addEventListener('click', () => { void importDiscovered([v.id]); })"), '单条导入按钮应调 importDiscovered');
  const m = html.match(/<script>([\s\S]*)<\/script>\s*<\/body>/);
  assert.ok(m, '应能提取内联脚本');
  assert.doesNotThrow(() => new Function(m[1]), '页面内联 JS 应语法可解析');
});

/* ------------------------------------------------------------------ */
/* T5 回归锁                                                           */
/* ------------------------------------------------------------------ */
test('T5 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1200)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, 'ext-contract 应 12/12');
});

/* ------------------------------------------------------------------ */
/* T6 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T6 真机声明 + 无 CRLF：真实宿主页面点击导入/刷新未做（替代：离线 mock + 内联脚本语法检查 + 源码走查）；无 crlf', () => {
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
