#!/usr/bin/env node
/**
 * S19 · Applio 界面启动补齐清单补全 / 活动超时 / 补齐阶段实时日志 / 防重复触发测试（T1–T12）
 * ==========================================================================================
 * 跑法：node plugins/song-cover/test/ui-s19.mjs
 *
 * T1–T10 覆盖 S19 新行为（refinegan 4 件 PREREQS / 补齐阶段写 applio-ui.log / spawn 追加不截断 /
 * 防重入 / updatedAt 刷新 / 页面活动超时与已用时 / 页面重开自动接上 / 既有页面约束回归 /
 * 兼容与错误文案 / openApplioUi 回归）；T11/T12 是回归锁：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 离线 mock：不联网、不起真实进程/端口、不跑真实安装；临时目录用 os.tmpdir()；
 * 跨平台（Windows / POSIX）按 process.platform 造 python 路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 从任意位置向上找到插件仓根（三件套同时存在才算，位置无关）。 */
function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根（index.json / scripts/build-index.mjs / test/ext-contract.mjs 三件套不齐）');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const LIB = path.join(EXT, 'lib');
const ENGINES = path.join(LIB, 'engines');
const PAGE_FILE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s19-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const INTERACTIVE_RE = /<(input|select|textarea|button)\b[^>]*>/gi;
const tagsOf = (html) => [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]);
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function readText(p) {
  return fs.readFileSync(p, 'utf8');
}
function pyPathOf(root) {
  return process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'python.exe')
    : path.join(root, 'env', 'bin', 'python');
}

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's19-snap-'));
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

async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** 临时清掉 SONG_COVER_PYTHON（本机门禁可能为 audio-layer 设过），finally 还原。 */
async function withoutPyOverride(fn) {
  const saved = process.env.SONG_COVER_PYTHON;
  delete process.env.SONG_COVER_PYTHON;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = saved;
  }
}

const HOST_THEME_TOKENS = [
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-l1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary',
  '--dsw-alias-state-danger',
  '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-fill-secondary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-markdown-code-block',
];
const FORBIDDEN = [
  'appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance',
  'value="self"', 'localStorage', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary',
];

const CFG_OFF = { pypiMirror: 'off', separatorModel: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt' };
const ENV = { PATH: '', SONG_COVER_PYTHON: '' };

const REFINEGAN = [
  ['rvc/models/pretraineds/refinegan/f0D24k.pth', 'refinegan/f0D24k.pth'],
  ['rvc/models/pretraineds/refinegan/f0G24k.pth', 'refinegan/f0G24k.pth'],
  ['rvc/models/pretraineds/refinegan/f0D32k.pth', 'refinegan/f0D32k.pth'],
  ['rvc/models/pretraineds/refinegan/f0G32k.pth', 'refinegan/f0G32k.pth'],
];

function mkUiEnv(tag) {
  const dataDir = tmp(`t-${tag}-data`);
  const envRoot = tmp(`t-${tag}-env`);
  writeFile(pyPathOf(envRoot), 'PY');
  writeFile(path.join(envRoot, 'Applio', 'app.py'), '# fake app');
  return { dataDir, envRoot };
}

function mkActions(mod, { dataDir, envRoot, uiDeps, pypiMirror = 'cn' }) {
  const fakeApplio = {
    id: 'rvc-applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: async () => ({ ok: true, message: 'ok' }),
  };
  return mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: { engines: { 'rvc-applio': fakeApplio }, uiDeps },
  });
}

/* ------------------------------------------------------------------ */
/* T1 PREREQS refinegan 4 件                                            */
/* ------------------------------------------------------------------ */
test('T1 PREREQS：refinegan 4 件（f0D24k/f0G24k/f0D32k/f0G32k）映射正确且在 f0G24k 之后；前 5 项不变；missingPrereqs 缺任一件都报缺；win 含 exe/非 win 不含', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const rows = mod.PREREQS;
  const idxOf = (rel) => rows.findIndex((r) => r[0] === rel);
  for (const [rel, hfRel] of REFINEGAN) {
    const i = idxOf(rel);
    assert.ok(i >= 0, `PREREQS 应含 ${rel}`);
    assert.equal(rows[i][1], hfRel, `${rel} 的 hfRel 应为 ${hfRel}`);
    assert.equal(rows[i][2], '', `${rel} 的 sha 应为空串`);
  }
  const iD24 = idxOf(REFINEGAN[0][0]);
  const iG24 = idxOf(REFINEGAN[1][0]);
  const iD32 = idxOf(REFINEGAN[2][0]);
  const iG32 = idxOf(REFINEGAN[3][0]);
  assert.ok(iG24 > iD24, 'f0G24k 应在 f0D24k 之后');
  assert.ok(iD32 > iG24, 'f0D32k 应在 f0G24k 之后');
  assert.ok(iG32 > iD32, 'f0G32k 应在 f0D32k 之后');

  const first5 = [
    ['rvc/models/predictors/rmvpe.pt', 'predictors/rmvpe.pt'],
    ['rvc/models/embedders/contentvec/config.json', 'embedders/contentvec/config.json'],
    ['rvc/models/embedders/contentvec/pytorch_model.bin', 'embedders/contentvec/pytorch_model.bin'],
    ['rvc/models/pretraineds/hifi-gan/f0G40k.pth', 'pretrained_v2/f0G40k.pth'],
    ['rvc/models/pretraineds/hifi-gan/f0D40k.pth', 'pretrained_v2/f0D40k.pth'],
  ];
  for (let i = 0; i < first5.length; i++) {
    assert.equal(rows[i][0], first5[i][0], `第 ${i + 1} 项 rel 应保持原顺序`);
    assert.equal(rows[i][1], first5[i][1], `第 ${i + 1} 项 hfRel 应保持原顺序`);
    assert.ok(typeof rows[i][2] === 'string' && rows[i][2].length > 0, `前 5 项应保留 sha256：${rows[i][0]}`);
  }

  // missingPrereqs：缺 refinegan 任一件都报缺
  for (const [rel] of REFINEGAN) {
    const root = tmp('t1-miss');
    for (const [r] of rows) {
      if (r === rel) continue;
      writeFile(path.join(root, 'Applio', r), 'X');
    }
    const miss = mod.missingPrereqs(root);
    assert.equal(miss.length, 1, `缺 ${rel} 时应只报 1 项，实得 ${JSON.stringify(miss.map((m) => m[0]))}`);
    assert.equal(miss[0][0], rel, `应报缺 ${rel}`);
  }
  const allRoot = tmp('t1-all');
  for (const [r] of rows) writeFile(path.join(allRoot, 'Applio', r), 'X');
  assert.deepEqual(mod.missingPrereqs(allRoot), [], '全部存在应返回 []');

  const rels = rows.map((r) => r[0]);
  if (process.platform === 'win32') {
    assert.ok(rels.includes('ffmpeg.exe') && rels.includes('ffprobe.exe'), 'win32 应含 ffmpeg.exe/ffprobe.exe');
  } else {
    assert.ok(!rels.includes('ffmpeg.exe') && !rels.includes('ffprobe.exe'), '非 win 不应含 ffmpeg.exe/ffprobe.exe');
  }
});

/* ------------------------------------------------------------------ */
/* T2 补齐阶段写 applio-ui.log + uiPoll.logTail + updatedAt             */
/* ------------------------------------------------------------------ */
test('T2 补齐阶段写日志：actions {ui:true,prefetch:true} 写 applio-ui.log（含「开始启动」「补齐 Applio 启动预检文件 1/N」）；uiPoll.logTail 非空且含这些行；ui.json 带 updatedAt', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const applio = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const { dataDir, envRoot } = mkUiEnv('t2');
  // 预置除第 1 项外的全部预检文件 → 只缺 1 个，日志尾（12 行）能同时包含首行「开始启动」与补齐进度
  for (let i = 1; i < applio.PREREQS.length; i++) {
    writeFile(path.join(envRoot, 'Applio', applio.PREREQS[i][0]), 'X');
  }
  const uiDeps = {
    run: async () => '',
    spawnDetached: () => ({ pid: process.pid, onExit() {} }),
    fetchProbe: async () => ({ status: 200 }),
    pickPort: async () => 7102,
    sleep: async () => {},
    fetch: async (dest, urls, opts = {}) => {
      writeFile(dest, 'X');
      opts.onProgress?.(100, 100);
    },
  };
  const actions = mkActions(mod, { dataDir, envRoot, uiDeps });
  const started = await actions.install({ ui: true, prefetch: true });
  assert.equal(started.ok, true, `prefetch 启动应 ok：${JSON.stringify(started)}`);
  assert.equal(started.data.status, 'running');
  const ready = await waitFor(async () => {
    const p = await actions.install({ uiPoll: true });
    return p.ok && p.data && p.data.status === 'ready' ? p.data : null;
  });
  assert.equal(ready.url, 'http://127.0.0.1:7102');
  const logFile = path.join(dataDir, 'applio-ui.log');
  assert.ok(fs.existsSync(logFile), '补齐/启动阶段应写 applio-ui.log');
  const log = readText(logFile);
  assert.ok(log.includes('开始启动'), `日志应含「开始启动」：\n${log}`);
  assert.ok(log.includes('补齐 Applio 启动预检文件 1/1'), `日志应含「补齐 Applio 启动预检文件 1/1」：\n${log}`);
  assert.ok(ready.logTail && ready.logTail.includes('开始启动'), `uiPoll.logTail 非空且含「开始启动」：${ready.logTail}`);
  assert.ok(ready.logTail.includes('补齐 Applio 启动预检文件 1/1'), `uiPoll.logTail 应含补齐进度：${ready.logTail}`);
  const disk = JSON.parse(readText(path.join(dataDir, 'ui.json')));
  assert.equal(disk.status, 'ready');
  assert.equal(typeof disk.updatedAt, 'number', 'ui.json 应带数字 updatedAt');
  assert.ok(disk.updatedAt >= Number(disk.startedAt || 0), 'ready 的 updatedAt 应不早于 startedAt');
});

/* ------------------------------------------------------------------ */
/* T3 spawn 追加不截断 + spawn 前进度文案                                */
/* ------------------------------------------------------------------ */
test('T3 spawn 启动（S27 改为控制台窗口）：defaultSpawnDetached 用 windowsHide:false + stdio:ignore（不再 fd 重定向到日志）；openApplioUi spawn 前 progress("正在启动 Applio 界面（控制台窗口）…")', () => {
  const src = readText(path.join(ENGINES, 'rvc-applio.mjs'));
  const fnStart = src.indexOf('function defaultSpawnDetached');
  assert.ok(fnStart >= 0, '应有 defaultSpawnDetached');
  const fnEnd = src.indexOf('\n}', fnStart);
  const body = src.slice(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 1200);
  assert.ok(body.includes('windowsHide: false'), `S27：defaultSpawnDetached 应 windowsHide:false 暴露控制台窗口：\n${body}`);
  assert.ok(body.includes("stdio: 'ignore'"), "S27：defaultSpawnDetached 应用 stdio: 'ignore' 接管新控制台");
  assert.ok(!body.includes("openSync(o.logFile"), 'S27 起 defaultSpawnDetached 不再把子进程 stdout 重定向到 applio-ui.log');
  const uiStart = src.indexOf('export async function openApplioUi');
  assert.ok(uiStart >= 0, '应有 openApplioUi');
  const progressIdx = src.indexOf("progress('正在启动 Applio 界面", uiStart);
  const spawnIdx = src.indexOf('spawnDetached(py,', uiStart);
  assert.ok(progressIdx > uiStart, 'openApplioUi 应调用 progress(\'正在启动 Applio 界面…\')');
  assert.ok(src.slice(progressIdx, progressIdx + 80).includes('（控制台窗口）'), '启动进度文案应含（控制台窗口）');
  assert.ok(spawnIdx > progressIdx, 'progress 应在 spawnDetached 之前调用');
});

/* ------------------------------------------------------------------ */
/* T4 防重入                                                            */
/* ------------------------------------------------------------------ */
test('T4 防重入：running 且 180s 内有更新 → 再次 {ui:true,prefetch:true} 直接返回 running，不增 fetch/spawn；updatedAt 改旧（>180s）后允许重新开始', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const { dataDir, envRoot } = mkUiEnv('t4');
  let fetchCalls = 0;
  let spawnCalls = 0;
  const uiDeps = {
    run: async () => '',
    spawnDetached: () => { spawnCalls += 1; return { pid: process.pid, onExit() {} }; },
    fetchProbe: async () => ({ status: 200 }),
    pickPort: async () => 7104,
    sleep: async () => {},
    fetch: async () => { fetchCalls += 1; return new Promise(() => {}); },
  };
  const actions = mkActions(mod, { dataDir, envRoot, uiDeps });
  const first = await actions.install({ ui: true, prefetch: true });
  assert.equal(first.ok, true, `首次启动应 ok：${JSON.stringify(first)}`);
  assert.equal(first.data.status, 'running');
  await waitFor(async () => fetchCalls >= 1, 4000);
  const callsAfterFirst = fetchCalls;

  const again = await actions.install({ ui: true, prefetch: true });
  assert.equal(again.ok, true, `重复触发应 ok：${JSON.stringify(again)}`);
  assert.equal(again.data.started, true, '重复触发 started 应为 true');
  assert.equal(again.data.status, 'running', '重复触发应直接返回 running');
  assert.equal(fetchCalls, callsAfterFirst, '180s 内重复触发不应再 fetch');
  assert.equal(spawnCalls, 0, '重复触发不应 spawn');

  // 手动把 ui.json 的 updatedAt 改旧（>180s）
  const uiFile = path.join(dataDir, 'ui.json');
  const disk = JSON.parse(readText(uiFile));
  disk.updatedAt = Date.now() - 200_000;
  if (disk.startedAt) disk.startedAt = Date.now() - 200_000;
  writeFile(uiFile, JSON.stringify(disk));
  const logFile = path.join(dataDir, 'applio-ui.log');
  writeFile(logFile, 'OLD-SENTINEL-LINE\n');

  const third = await actions.install({ ui: true, prefetch: true });
  assert.equal(third.ok, true, `过期后重新开始应 ok：${JSON.stringify(third)}`);
  assert.equal(third.data.status, 'running');
  await waitFor(async () => fetchCalls > callsAfterFirst, 4000);
  assert.ok(fetchCalls > callsAfterFirst, '过期后重新开始应再次 fetch');
  assert.equal(spawnCalls, 0, 'fetch 挂起时不应 spawn');
  await waitFor(() => {
    try {
      const text = readText(logFile);
      return text.includes('开始启动') && !text.includes('OLD-SENTINEL-LINE');
    } catch { return false; }
  }, 4000);
  const after = readText(logFile);
  assert.ok(!after.includes('OLD-SENTINEL-LINE'), `重新开始应截断旧日志（writer 重置）：\n${after}`);
  assert.ok(after.includes('开始启动'), `重新开始应重写首行：\n${after}`);
});

/* ------------------------------------------------------------------ */
/* T5 updatedAt 刷新                                                    */
/* ------------------------------------------------------------------ */
test('T5 updatedAt 刷新：onProgress 时 ui.json.message 变化且 updatedAt 为数字且 ≥ 开始时间；ready/error 也带 updatedAt', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const { dataDir, envRoot } = mkUiEnv('t5');
  const uiFile = path.join(dataDir, 'ui.json');
  const t0 = Date.now();
  const seen = [];
  let call = 0;
  const uiDeps = {
    run: async () => '',
    spawnDetached: () => ({ pid: process.pid, onExit() {} }),
    fetchProbe: async () => ({ status: 200 }),
    pickPort: async () => 7105,
    sleep: async () => {},
    fetch: async (dest, urls, opts = {}) => {
      call += 1;
      const before = JSON.parse(readText(uiFile));
      seen.push({ phase: 'before', status: before.status, message: before.message, updatedAt: before.updatedAt });
      writeFile(dest, 'X');
      if (call === 1) {
        await new Promise((r) => setTimeout(r, 30));
        opts.onProgress?.(50, 100);
        const mid = JSON.parse(readText(uiFile));
        seen.push({ phase: 'mid', status: mid.status, message: mid.message, updatedAt: mid.updatedAt });
      }
      opts.onProgress?.(100, 100);
    },
  };
  const actions = mkActions(mod, { dataDir, envRoot, uiDeps });
  const started = await actions.install({ ui: true, prefetch: true });
  assert.equal(started.ok, true);
  const ready = await waitFor(async () => {
    const p = await actions.install({ uiPoll: true });
    return p.ok && p.data && p.data.status === 'ready' ? p.data : null;
  });
  assert.equal(ready.url, 'http://127.0.0.1:7105');

  const firstBefore = seen.find((s) => s.phase === 'before');
  assert.ok(firstBefore, '应记录到 onProgress 前的 ui.json');
  assert.equal(firstBefore.status, 'running');
  assert.equal(typeof firstBefore.updatedAt, 'number', 'running 初始应写数字 updatedAt');
  assert.ok(firstBefore.updatedAt >= t0, 'running 初始 updatedAt 应 ≥ 开始时间');
  const mid = seen.find((s) => s.phase === 'mid');
  assert.ok(mid, '应记录到 onProgress 后的 ui.json');
  assert.ok(String(mid.message).includes('50%'), `onProgress 后 message 应含 50%：${mid.message}`);
  assert.equal(typeof mid.updatedAt, 'number', 'onProgress 后 updatedAt 应为数字');
  assert.ok(mid.updatedAt >= t0, 'onProgress 后 updatedAt 应 ≥ 开始时间');
  assert.ok(mid.updatedAt > firstBefore.updatedAt, 'updatedAt 应随进度严格递增（进度刷新）');

  const disk = JSON.parse(readText(uiFile));
  assert.equal(disk.status, 'ready');
  assert.equal(typeof disk.updatedAt, 'number', 'ready 应带数字 updatedAt');
  assert.ok(disk.updatedAt >= t0, 'ready updatedAt 应 ≥ 开始时间');

  // error 终态也带 updatedAt
  const env2 = mkUiEnv('t5err');
  const uiDeps2 = {
    run: async () => '',
    spawnDetached: () => ({ pid: process.pid, onExit() {} }),
    fetchProbe: async () => ({ status: 200 }),
    pickPort: async () => 7106,
    sleep: async () => {},
    fetch: async () => { throw new Error('connect ECONNREFUSED'); },
  };
  const actions2 = mkActions(mod, { dataDir: env2.dataDir, envRoot: env2.envRoot, uiDeps: uiDeps2 });
  const started2 = await actions2.install({ ui: true, prefetch: true });
  assert.equal(started2.ok, true);
  const err = await waitFor(async () => {
    const p = await actions2.install({ uiPoll: true });
    return p.ok && p.data && p.data.status === 'error' ? p.data : null;
  });
  assert.equal(err.ok, false);
  const disk2 = JSON.parse(readText(path.join(env2.dataDir, 'ui.json')));
  assert.equal(disk2.status, 'error');
  assert.equal(typeof disk2.updatedAt, 'number', 'error 应带数字 updatedAt');
  assert.ok(disk2.updatedAt >= t0, 'error updatedAt 应 ≥ 开始时间');
});

/* ------------------------------------------------------------------ */
/* T6 页面静态（活动超时）                                              */
/* ------------------------------------------------------------------ */
test('T6 页面静态（超时）：不再有 startedAt > 180000 总超时；含 lastUiChangeAt/180000 无变化/1800000 总上限/已用时/运行中 btn-open-ui disabled', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  assert.ok(!/startedAt\s*>\s*180000/.test(js), '脚本不应再有 startedAt > 180000 固定总超时');
  assert.ok(js.includes('lastUiChangeAt'), '脚本应含活动时间变量 lastUiChangeAt');
  assert.match(js, /180000(?!0)/, '脚本应含 180000 用于无变化判断');
  assert.ok(js.includes('1800000'), '脚本应含 1800000 总上限（30 分钟）');
  assert.ok(js.includes('已用时'), '脚本应显示「已用时」');
  assert.ok(js.includes('没有新进展'), '空闲超时文案应含「没有新进展」');
  assert.match(js, /function\s+setUiBusy\s*\([\s\S]{0,300}?btn-open-ui[\s\S]{0,160}?disabled\s*=/, '运行中应通过 setUiBusy 禁用 #btn-open-ui');
  assert.ok(js.includes('disabled = true') || js.includes('disabled = uiBusy'), '运行中应禁用按钮');
  assert.match(js, /function\s+renderUi\s*\(/, '应有可复用 renderUi');
  assert.match(js, /function\s+startUiPoll\s*\(/, '应有可复用 startUiPoll');
  assert.ok(js.includes('Applio 界面启动超时'), '超时文案应保留「Applio 界面启动超时」');
});

/* ------------------------------------------------------------------ */
/* T7 页面静态（自动接上）                                              */
/* ------------------------------------------------------------------ */
test('T7 页面静态（自动接上）：boot 初始化含 uiPoll 调用恢复轮询；startUiPoll/renderUi 支持 openWindow:false 不自动开窗', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const boot = js.match(/async function boot\s*\([\s\S]*?\n\s*\}/);
  assert.ok(boot, '应有 async function boot()');
  assert.ok(boot[0].includes('uiPoll'), 'boot() 应调用 action(\'install\', { uiPoll: true }) 恢复状态');
  assert.ok(boot[0].includes('restoreUi') || boot[0].includes('startUiPoll'), 'boot() 应把 uiPoll 结果交给恢复逻辑');
  assert.ok(js.includes('function restoreUi'), '应有 restoreUi 处理 running/ready/error');
  assert.match(js, /openWindow\s*=\s*opts\.openWindow\s*===\s*true/, 'startUiPoll 应支持 openWindow 开关（默认 false 不自动开窗）');
  assert.ok(js.includes('openWindow: false'), '恢复轮询应以 openWindow: false 调用');
  assert.ok(js.includes('ctx.openWindow'), 'renderUi 应只在 openWindow 为真时跳转窗口');
});

/* ------------------------------------------------------------------ */
/* T8 页面静态（既有约束回归）                                          */
/* ------------------------------------------------------------------ */
test('T8 页面静态（既有约束回归）：uiLogTail/prefetch/logTail/ui 与 uiPoll 字面量/超时与失败文案；唯一 id 单绑定/data-cfg 23 键/ROLES/禁串/15 token/--sc-own-base/new Function(js)', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);

  const logTag = html.match(/<pre\b[^>]*id="uiLogTail"[^>]*>/);
  assert.ok(logTag, '应有 <pre id="uiLogTail">');
  assert.ok(/\bhidden\b/.test(logTag[0]), '#uiLogTail 初始应 hidden');
  for (const kw of [
    'prefetch: true', 'logTail', 'uiLogTail',
    "action('install', { ui: true })",
    "action('install', { uiPoll: true })",
    'Applio 界面启动超时', 'Applio 界面启动失败', 'window.open',
  ]) {
    assert.ok(js.includes(kw), `脚本应含「${kw}」`);
  }

  const ids = [];
  const roles = new Set();
  const cfgs = new Set();
  const acts = new Set();
  const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
  assert.ok(tags.length >= 18, `交互控件应 ≥18，实得 ${tags.length}`);
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定（data-cfg/data-act/data-role），实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') cfgs.add(attr(tag, 'data-cfg'));
    if (bind[0] === 'data-act') acts.add(attr(tag, 'data-act'));
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  assert.equal(CONFIG_KEYS.length, 23, 'plugin.json config 应仍 23 键');
  for (const k of cfgs) assert.ok(CONFIG_KEYS.includes(k), `data-cfg="${k}" 不在 23 键内`);
  for (const a of acts) assert.ok(ACTION_IDS.includes(a), `data-act="${a}" 不在九动作内`);
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES 数组');
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有带引号字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }
  for (const r of ['open-ui', 'copy-ui']) assert.ok(rolesMatch[1].includes(`'${r}'`), `ROLES 应含 '${r}'`);

  for (const gone of FORBIDDEN) assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.ok(html.includes('--sc-own-base'), 'page.html 应含 --sc-own-base');
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应把 --dsw-alias-label-primary 映射到 --sc-ink');
  assert.doesNotThrow(() => new Function(js), '页面脚本应通过 new Function 语法检查');
});

/* ------------------------------------------------------------------ */
/* T9 兼容：无 prefetch / 无文件 uiPoll / 错误与超时文案                  */
/* ------------------------------------------------------------------ */
test('T9 兼容：{ui:true}（无 prefetch）不触发 fetch、ready 带 logFile/logTail；uiPoll 无文件 logTail:""；补齐失败/超时/提前退出文案保留关键词', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const applio = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const { dataDir, envRoot } = mkUiEnv('t9');
  let fetchCalls = 0;
  const uiDeps = {
    run: async () => '',
    spawnDetached: () => ({ pid: process.pid, onExit() {} }),
    fetchProbe: async () => ({ status: 200 }),
    pickPort: async () => 7109,
    sleep: async () => {},
    fetch: async () => { fetchCalls += 1; throw new Error('无 prefetch 不应下载'); },
  };
  const actions = mkActions(mod, { dataDir, envRoot, uiDeps });
  const started = await actions.install({ ui: true });
  assert.equal(started.ok, true, `ui:true 应 ok：${JSON.stringify(started)}`);
  assert.equal(started.data.status, 'running');
  const ready = await waitFor(async () => {
    const p = await actions.install({ uiPoll: true });
    return p.ok && p.data && p.data.status === 'ready' ? p.data : null;
  });
  assert.equal(ready.url, 'http://127.0.0.1:7109');
  assert.equal(fetchCalls, 0, '无 prefetch 不应触发 fetch');
  const disk = JSON.parse(readText(path.join(dataDir, 'ui.json')));
  assert.equal(disk.logFile, 'applio-ui.log', 'ready 应带 logFile');
  assert.equal(typeof disk.logTail, 'string', 'ready 应带 logTail 字符串');
  assert.equal(typeof ready.logTail, 'string', 'uiPoll 应带 logTail 字符串');

  // uiPoll 无文件 → logTail ''
  const env2 = mkUiEnv('t9-idle');
  const actions2 = mkActions(mod, { dataDir: env2.dataDir, envRoot: env2.envRoot, uiDeps: {} });
  const idle = await actions2.install({ uiPoll: true });
  assert.equal(idle.ok, true);
  assert.equal(idle.data.status, 'idle');
  assert.equal(idle.data.logTail, '', '无 applio-ui.log 时 logTail 应为空串');

  await withoutPyOverride(async () => {
    // 补齐失败消息含「补齐」「失败」
    const rootFail = tmp('t9-fail');
    const pre = await applio.ensureUiPrereqs(rootFail, { pypiMirror: 'cn' }, {
      env: ENV,
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    assert.equal(pre.ok, false, '补齐失败应 ok:false');
    for (const kw of ['补齐', '失败']) assert.ok(String(pre.message).includes(kw), `补齐失败消息应含「${kw}」：${pre.message}`);

    // 超时消息含「超时」；提前退出消息含「启动失败」
    const root = tmp('t9-open');
    writeFile(pyPathOf(root), 'PY');
    writeFile(path.join(root, 'Applio', 'app.py'), '# fake app');
    const rTimeout = await applio.openApplioUi(root, CFG_OFF, {
      env: ENV,
      deps: {
        run: async () => '',
        spawnDetached: () => ({ pid: 9201, onExit() {} }),
        fetchProbe: async () => { throw new Error('down'); },
        pickPort: async () => 6999,
        sleep: async () => {},
        pollTimeoutMs: 0,
      },
    });
    assert.equal(rTimeout.ok, false);
    assert.match(rTimeout.message, /超时/, `超时消息应含「超时」：${rTimeout.message}`);
    let exitCb = null;
    const rExit = await applio.openApplioUi(root, CFG_OFF, {
      env: ENV,
      deps: {
        run: async () => '',
        spawnDetached: () => ({ pid: 9202, onExit(cb) { exitCb = cb; } }),
        fetchProbe: async () => { if (exitCb) exitCb(1); throw new Error('down'); },
        pickPort: async () => 6999,
        sleep: async () => {},
      },
    });
    assert.equal(rExit.ok, false);
    assert.match(rExit.message, /启动失败/, `提前退出消息应含「启动失败」：${rExit.message}`);
  });
});

/* ------------------------------------------------------------------ */
/* T10 openApplioUi 回归                                               */
/* ------------------------------------------------------------------ */
test('T10 openApplioUi 回归：直接调用（无 logFile/无 prefetch/root 仅 python+app.py）成功且 0 次 fetch；spawn 前 progress 含「正在启动 Applio 界面」；logFile 透传；超时/提前退出 killTree + logTail', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  await withoutPyOverride(async () => {
    const root = tmp('t10');
    writeFile(pyPathOf(root), 'PY');
    writeFile(path.join(root, 'Applio', 'app.py'), '# fake app');

    // 成功 + progress 顺序 + 0 fetch
    let fetchCalls = 0;
    const spawnCalls = [];
    const events = [];
    const progress = [];
    const deps = {
      run: async () => '',
      spawnDetached: (cmd, args, o) => {
        events.push('spawn');
        spawnCalls.push({ cmd: String(cmd), args: args.map(String), o });
        return { pid: 123, onExit() {} };
      },
      fetchProbe: async () => ({ status: 200 }),
      pickPort: async () => 6999,
      sleep: async () => {},
      fetch: async () => { fetchCalls += 1; throw new Error('openApplioUi 不应下载预检文件'); },
    };
    const r = await mod.openApplioUi(root, CFG_OFF, {
      env: ENV,
      deps,
      onProgress: (s) => { progress.push(String(s)); events.push('progress:' + String(s)); },
    });
    assert.equal(r.ok, true, `应成功：${JSON.stringify(r)}`);
    assert.equal(fetchCalls, 0, '直接调用 openApplioUi 不应触发 fetch');
    assert.equal(spawnCalls.length, 1, '应 spawn 一次');
    assert.equal(spawnCalls[0].o.logFile, undefined, '未传 logFile 时不应带 logFile 键');
    assert.ok(progress.some((s) => s.includes('正在启动 Applio 界面')), `onProgress 应含「正在启动 Applio 界面」：${JSON.stringify(progress)}`);
    const spawnIdx = events.indexOf('spawn');
    const progIdx = events.findIndex((e) => e.startsWith('progress:') && e.includes('正在启动 Applio 界面'));
    assert.ok(progIdx >= 0 && progIdx < spawnIdx, `progress 应在 spawn 之前：${JSON.stringify(events)}`);
    assert.equal(mod.missingPrereqs(root).length, mod.PREREQS.length, 'root 无预检文件应全部缺失（openApplioUi 不补齐）');

    // logFile 透传
    const logFile = path.join(tmp('t10-log'), 'applio-ui.log');
    const spawn2 = [];
    const r2 = await mod.openApplioUi(root, CFG_OFF, {
      env: ENV,
      logFile,
      deps: {
        ...deps,
        spawnDetached: (cmd, args, o) => { spawn2.push(o); return { pid: 124, onExit() {} }; },
      },
    });
    assert.equal(r2.ok, true);
    assert.equal(spawn2[0].logFile, logFile, 'logFile 应透传进 spawnDetached.o');
    assert.equal(r2.logTail, '', '成功返回 logTail 应为空串');

    // 超时/提前退出：killTree + logTail
    const mkLog = (tag) => {
      const f = path.join(tmp(tag), 'applio-ui.log');
      writeFile(f, '[10:00:00] Applio booting\n[10:00:01] still starting\n');
      return f;
    };
    {
      const log = mkLog('t10-timeout');
      const kills = [];
      const rt = await mod.openApplioUi(root, CFG_OFF, {
        env: ENV,
        logFile: log,
        deps: {
          run: async () => '',
          spawnDetached: () => ({ pid: 4321, onExit() {} }),
          fetchProbe: async () => { throw new Error('down'); },
          pickPort: async () => 6999,
          sleep: async () => {},
          pollTimeoutMs: 0,
          killTree: (pid) => kills.push(pid),
        },
      });
      assert.equal(rt.ok, false);
      assert.match(rt.message, /超时/, `超时消息应含「超时」：${rt.message}`);
      assert.deepEqual(kills, [4321], `超时应 killTree(4321)：${JSON.stringify(kills)}`);
      assert.ok(String(rt.logTail).includes('still starting'), `超时 logTail 应含预写日志：${rt.logTail}`);
    }
    {
      const log = mkLog('t10-exit');
      const kills = [];
      let exitCb = null;
      const re = await mod.openApplioUi(root, CFG_OFF, {
        env: ENV,
        logFile: log,
        deps: {
          run: async () => '',
          spawnDetached: () => ({ pid: 4322, onExit(cb) { exitCb = cb; } }),
          fetchProbe: async () => { if (exitCb) exitCb(1); throw new Error('down'); },
          pickPort: async () => 6999,
          sleep: async () => {},
          killTree: (pid) => kills.push(pid),
        },
      });
      assert.equal(re.ok, false);
      assert.match(re.message, /启动失败/, `提前退出消息应含「启动失败」：${re.message}`);
      assert.deepEqual(kills, [4322], `提前退出应 killTree(4322)：${JSON.stringify(kills)}`);
      assert.ok(String(re.logTail).includes('Applio booting'), `提前退出 logTail 应含预写日志：${re.logTail}`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* T11 回归锁：干净 HEAD worktree build-index --check + ext-contract   */
/* ------------------------------------------------------------------ */
test('T11 回归锁：干净 HEAD worktree 的 build-index --check 绿、ext-contract 12/12 绿', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, `ext-contract 应 12/12 通过：\n${String(ext.stdout || '').slice(-800)}`);
});

/* ------------------------------------------------------------------ */
/* T12 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T12 真机声明 + 无 CRLF：真实桌面目视/真实联网补齐 1.4GB/真实 Applio WebUI 启动未做（替代：T1–T10 离线 mock + 源码走查）；plugins/song-cover 无 crlf', () => {
  // 真实 Windows 桌面目视（pythonw 不弹窗、面板实时日志/活动超时/页面重开接上）、真实联网补齐启动预检约 1.4 GB、
  // 真实 Applio WebUI（gradio）启动需宿主运行态、网络与真机环境，本套件不跑真机；替代验证：T1–T10 的静态/单元断言 + 离线 mock + 源码走查（见 report.md §⑦）。
  assert.ok(true, '真实桌面目视、真实联网补齐预检与真实 Applio WebUI 启动未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  const bad = String(eol.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf 文件：\n${bad.join('\n')}`);
});
