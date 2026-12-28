#!/usr/bin/env node
/**
 * S26 · HSVC 训练补齐 spin-v2 embedder + 音频设备解码报错 + 打开界面自动拉起浏览器（T1–T11）
 * ==============================================================================================
 * 背景 1：HSVC 训练 prepare 默认 embedder 是 spin-v2（core.py 见 models/embedders/spin-v2/pytorch_model.bin 才用本地目录，
 *   否则 hsvc.hub.load_embedder 直连 huggingface.co 下载 → 超时 → 「Preparation failed for HSVC model …」）。
 * 背景 2：Applio 配置 realtime.asio_enabled=true 时 platform_config() 设 SD_ENABLE_ASIO=1，sounddevice 用
 *   locale.getpreferredencoding() 解码 ASIO 设备名（中文 Windows 是 GBK 字节）；扩展之前用 PYTHONUTF8=1 拉起界面，
 *   UTF-8 模式下该方法返回 utf-8 → 解码失败 → 「An error occurred while querying the audio device: 'utf-8' codec …」。
 * 背景 3：宿主 webview/沙箱 iframe 里 window.open 可能返回 null → 空白窗口没打开、地址也没跳转 → 浏览器没被拉起；
 *   改由扩展进程用系统默认浏览器打开（openInBrowser）。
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
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s26-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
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
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's26-snap-'));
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

const SPIN_BIN_SHA = '9a9ac0be326057b17607a988be497793817f8274e987cf691a1b61192510f823';
const SPIN_CFG_SHA = '8d3fbf68edffae2afafaa9083002fdb53a8ccc5fe1c0b6af5f0db1bd9f7fad61';
const pyPathOf = (root) => (process.platform === 'win32'
  ? path.join(root, 'env', 'Scripts', 'python.exe')
  : path.join(root, 'env', 'bin', 'python'));

function mkNewRoot(tag) {
  const root = tmp(tag);
  fs.mkdirSync(path.join(root, 'Applio', 'models'), { recursive: true });
  writeFile(pyPathOf(root), 'PY');
  writeFile(path.join(root, 'Applio', 'app.py'), '# fake app');
  return root;
}

function mkActions(mod, { dataDir, envRoot, uiDeps = {}, openUrl }) {
  const fakeApplio = {
    id: 'rvc-applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: async () => ({ ok: true, message: 'ok' }),
  };
  return mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'cn' },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: {
      engines: { 'rvc-applio': fakeApplio },
      uiDeps,
      listPids: () => [],
      killTree: () => {},
      ...(typeof openUrl === 'function' ? { openUrl } : {}),
    },
  });
}

/* ------------------------------------------------------------------ */
/* T1 HSVC_PREREQS 补 spin-v2 embedder                                  */
/* ------------------------------------------------------------------ */
test('T1 HSVC_PREREQS：补 spin-v2 embedder 2 件（官方 sha、Resources/embedders/spin-v2/），共 8 项；新布局 25/23 项；映射到 models/embedders/spin-v2', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const rows = mod.HSVC_PREREQS;
  assert.equal(rows.length, 8, 'HSVC_PREREQS 应 8 项（spin-v2 2 + HSPE 2 + HSVC/HSTTS 4）');
  const bin = rows.find((r) => r[0] === 'rvc/models/embedders/spin-v2/pytorch_model.bin');
  const cfg = rows.find((r) => r[0] === 'rvc/models/embedders/spin-v2/config.json');
  assert.ok(bin && cfg, '应含 spin-v2 的 pytorch_model.bin 与 config.json');
  assert.equal(bin[1], 'embedders/spin-v2/pytorch_model.bin');
  assert.equal(cfg[1], 'embedders/spin-v2/config.json');
  assert.equal(bin[2], SPIN_BIN_SHA, 'pytorch_model.bin sha256 应与实下核对值一致');
  assert.equal(cfg[2], SPIN_CFG_SHA, 'config.json sha256 应与实下核对值一致');
  assert.ok(!bin[3] && !cfg[3], 'spin-v2 走 Applio Resources（仓库缺省）');
  assert.ok(!mod.PREREQS.some((r) => /spin-v2/.test(r[0])), '旧布局 PREREQS 不应混入 spin-v2');
  assert.equal(mod.mapPrereqRel('rvc/models/embedders/spin-v2/pytorch_model.bin', 'models'), 'models/embedders/spin-v2/pytorch_model.bin');
  const root = mkNewRoot('t1');
  assert.equal(mod.prereqRows(root).length, process.platform === 'win32' ? 25 : 23, '新布局清单 25(win)/23(非 win)');
});

/* ------------------------------------------------------------------ */
/* T2 ensureUiPrereqs：spin-v2 走 hf-mirror + sha256，落 models/embedders/spin-v2 */
/* ------------------------------------------------------------------ */
test('T2 ensureUiPrereqs 新布局：spin-v2 两项下载到 models/embedders/spin-v2，URL 走 hf-mirror Resources/embedders/spin-v2 且带官方 sha256', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const root = mkNewRoot('t2');
  const fetches = [];
  const r = await mod.ensureUiPrereqs(root, { pypiMirror: 'cn' }, {
    env: {},
    fetchImpl: async (dest, urls, opts = {}) => { fetches.push({ dest, urls: urls.map(String), sha256: opts.sha256 || '' }); writeFile(dest, 'X'); },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const N = mod.prereqRows(root).length;
  assert.equal(r.downloaded, N);
  assert.equal(fetches.length, N);
  const bin = fetches.find((f) => f.dest === path.join(root, 'Applio', 'models', 'embedders', 'spin-v2', 'pytorch_model.bin'));
  assert.ok(bin, '应落盘 models/embedders/spin-v2/pytorch_model.bin');
  assert.equal(bin.urls[0], 'https://hf-mirror.com/IAHispano/Applio/resolve/main/Resources/embedders/spin-v2/pytorch_model.bin');
  assert.equal(bin.sha256, SPIN_BIN_SHA);
  const cfg = fetches.find((f) => f.dest === path.join(root, 'Applio', 'models', 'embedders', 'spin-v2', 'config.json'));
  assert.ok(cfg && cfg.sha256 === SPIN_CFG_SHA, 'config.json 应带官方 sha256');
  assert.ok(fs.existsSync(path.join(root, 'Applio', 'models', 'embedders', 'spin-v2', 'pytorch_model.bin')));
});

/* ------------------------------------------------------------------ */
/* T3 openApplioUi：spawn env 关掉 UTF-8 模式                            */
/* ------------------------------------------------------------------ */
test("T3 openApplioUi：spawn env 为 PYTHONIOENCODING=utf-8 + PYTHONUTF8='0'（父 env 里是 '1' 也被覆盖），避免 ASIO 设备名解码失败", async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const root = mkNewRoot('t3');
  const spawnCalls = [];
  const deps = {
    run: async () => '',
    spawnDetached: (cmd, args, o) => { spawnCalls.push({ cmd: String(cmd), args: args.map(String), o }); return { pid: 123, onExit() {} }; },
    fetchProbe: async () => ({ status: 200 }),
    pickPort: async () => 6999,
    sleep: async () => {},
  };
  const r = await mod.openApplioUi(root, { pypiMirror: 'off' }, { env: { PATH: '', PYTHONUTF8: '1' }, deps });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(spawnCalls[0].o.env.PYTHONIOENCODING, 'utf-8', '日志仍需 UTF-8');
  assert.equal(spawnCalls[0].o.env.PYTHONUTF8, '0', '必须显式关掉 UTF-8 模式（覆盖父 env 的 1）');
  const src = readText(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.ok(!/PYTHONUTF8:\s*'1'/.test(src.slice(src.indexOf('export async function openApplioUi'))), 'openApplioUi 不应再设 PYTHONUTF8=1');
  assert.ok(src.includes('asio') || src.includes('ASIO'), '源码注释应说明 ASIO 设备名解码原因');
});

/* ------------------------------------------------------------------ */
/* T4 openInBrowser                                                     */
/* ------------------------------------------------------------------ */
test('T4 openInBrowser：win32 用 cmd /d /c start "" <url>、darwin 用 open、linux 用 xdg-open；只接受 http(s)；spawn 异常返回 false', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.equal(typeof mod.openInBrowser, 'function', '应命名导出 openInBrowser');
  const mk = () => { const calls = []; const spawn = (cmd, args, o) => { calls.push({ cmd, args, o }); return { unref() { calls[calls.length - 1].unreffed = true; } }; }; return { calls, spawn }; };
  const url = 'http://127.0.0.1:9425';
  const w = mk();
  assert.equal(mod.openInBrowser(url, { platform: 'win32', spawn: w.spawn }), true);
  assert.equal(w.calls[0].cmd, 'cmd.exe');
  assert.deepEqual(w.calls[0].args, ['/d', '/c', 'start', '', url], 'cmd start 的第一个引号参数必须是空标题');
  assert.equal(w.calls[0].o.detached, true);
  assert.equal(w.calls[0].o.stdio, 'ignore');
  assert.equal(w.calls[0].o.windowsHide, true);
  assert.equal(w.calls[0].unreffed, true, '应 unref 不阻塞扩展退出');
  const m = mk();
  assert.equal(mod.openInBrowser('https://example.com/x?a=1', { platform: 'darwin', spawn: m.spawn }), true);
  assert.equal(m.calls[0].cmd, 'open');
  assert.deepEqual(m.calls[0].args, ['https://example.com/x?a=1']);
  const l = mk();
  assert.equal(mod.openInBrowser(url, { platform: 'linux', spawn: l.spawn }), true);
  assert.equal(l.calls[0].cmd, 'xdg-open');
  const none = mk();
  for (const bad of ['', 'file:///C:/Windows/calc.exe', 'javascript:alert(1)', 'http://x/"; calc', 'http://x/&calc', 'http://x/ a']) {
    assert.equal(mod.openInBrowser(bad, { platform: 'win32', spawn: none.spawn }), false, `应拒绝非法 URL：${bad}`);
  }
  assert.equal(none.calls.length, 0, '非法 URL 不应 spawn');
  assert.equal(mod.openInBrowser(url, { platform: 'win32', spawn: () => { throw new Error('boom'); } }), false, 'spawn 异常应吞掉返回 false');
});

/* ------------------------------------------------------------------ */
/* T5 actions {ui:true, openBrowser:true} 已就绪分支                     */
/* ------------------------------------------------------------------ */
test('T5 actions {ui:true}：界面已就绪且 openBrowser:true → 调 openUrl(url) 一次并返回 opened:true；不带 openBrowser 不打开', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const mkReady = (tag) => {
    const dataDir = tmp(tag);
    writeFile(path.join(dataDir, 'ui.json'), JSON.stringify({ status: 'ready', ok: true, url: 'http://127.0.0.1:7777', pid: process.pid }));
    return dataDir;
  };
  {
    const calls = [];
    const actions = mkActions(mod, { dataDir: mkReady('t5-a'), envRoot: mkNewRoot('t5-e1'), openUrl: (u) => { calls.push(u); return true; } });
    const r = await actions.install({ ui: true, openBrowser: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.status, 'ready');
    assert.deepEqual(calls, ['http://127.0.0.1:7777'], '应以界面地址调 openUrl 一次');
    assert.equal(r.data.opened, true);
  }
  {
    const calls = [];
    const actions = mkActions(mod, { dataDir: mkReady('t5-b'), envRoot: mkNewRoot('t5-e2'), openUrl: (u) => { calls.push(u); return true; } });
    const r = await actions.install({ ui: true });
    assert.equal(r.data.status, 'ready');
    assert.equal(calls.length, 0, '不带 openBrowser 不应打开浏览器');
    assert.ok(!('opened' in r.data), '不带 openBrowser 不应返回 opened');
  }
});

/* ------------------------------------------------------------------ */
/* T6/T7 actions {ui:true, prefetch:true, openBrowser:true} 完整启动     */
/* ------------------------------------------------------------------ */
test('T6 actions 启动完成：openBrowser:true → ready 时 openUrl(url) 一次、ui.json 带 opened:true 且清掉 pendingOpenBrowser；不传则不打开', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const run = async ({ dataDir, envRoot, openBrowser }) => {
    const calls = [];
    const uiDeps = {
      run: async () => '',
      spawnDetached: () => ({ pid: process.pid, onExit() {} }),
      fetchProbe: async () => ({ status: 200 }),
      pickPort: async () => 7002,
      sleep: async () => {},
      fetch: async (dest, urls, opts = {}) => { writeFile(dest, 'X'); opts.onProgress?.(100, 100); },
    };
    const actions = mkActions(mod, { dataDir, envRoot, uiDeps, openUrl: (u) => { calls.push(u); return true; } });
    const started = await actions.install({ ui: true, prefetch: true, ...(openBrowser ? { openBrowser: true } : {}) });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.data.status, 'running');
    const ready = await waitFor(async () => { const p = await actions.install({ uiPoll: true }); return p.ok && p.data && p.data.status === 'ready' ? p.data : null; });
    return { calls, ready, dataDir };
  };
  const a = await run({ dataDir: tmp('t6-a'), envRoot: mkNewRoot('t6-e1'), openBrowser: true });
  assert.equal(a.ready.url, 'http://127.0.0.1:7002');
  assert.deepEqual(a.calls, ['http://127.0.0.1:7002'], 'ready 时应打开默认浏览器一次');
  assert.equal(a.ready.opened, true);
  assert.ok(!('pendingOpenBrowser' in a.ready), '完成后不应残留 pendingOpenBrowser');
  const b = await run({ dataDir: tmp('t6-b'), envRoot: mkNewRoot('t6-e2'), openBrowser: false });
  assert.equal(b.ready.status, 'ready');
  assert.equal(b.calls.length, 0, '不带 openBrowser 不应打开');
});

test('T7 actions running 复用：启动中再点「打开界面」(openBrowser:true) → 置 pendingOpenBrowser，原启动完成时打开浏览器一次', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t7');
  const envRoot = mkNewRoot('t7-e');
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const uiDeps = {
    run: async () => '',
    spawnDetached: () => ({ pid: process.pid, onExit() {} }),
    fetchProbe: async () => { await gate; return { status: 200 }; },
    pickPort: async () => 7004,
    sleep: async () => {},
    fetch: async (dest, urls, opts = {}) => { writeFile(dest, 'X'); opts.onProgress?.(100, 100); },
  };
  const actions = mkActions(mod, { dataDir, envRoot, uiDeps, openUrl: (u) => { calls.push(u); return true; } });
  const s1 = await actions.install({ ui: true, prefetch: true });
  assert.equal(s1.data.status, 'running');
  const s2 = await actions.install({ ui: true, openBrowser: true });
  assert.equal(s2.data.status, 'running', 'running 中应复用当前任务');
  const cur = JSON.parse(readText(path.join(dataDir, 'ui.json')));
  assert.equal(cur.pendingOpenBrowser, true, '应记下 pendingOpenBrowser');
  assert.equal(calls.length, 0, '还没就绪不应打开');
  release();
  await waitFor(async () => { const p = await actions.install({ uiPoll: true }); return p.ok && p.data && p.data.status === 'ready' ? p.data : null; });
  assert.deepEqual(calls, ['http://127.0.0.1:7004'], '就绪后应打开一次');
});

/* ------------------------------------------------------------------ */
/* T8 page.html 静态                                                    */
/* ------------------------------------------------------------------ */
test('T8 page.html：doOpenUi 检测 window.open 被拦截（!win）→ 传 openBrowser:true；renderUi 提示「已在默认浏览器打开」；既有 window.open 保留', () => {
  const html = readText(PAGE);
  const js = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
  assert.ok(js.includes('window.open'), '既有 window.open 保留');
  assert.ok(/const\s+win\s*=\s*window\.open\('',\s*'_blank'\)/.test(js), 'doOpenUi 仍先预占窗口');
  assert.ok(js.includes('const serverOpened = !win'), '应检测 window.open 被拦截');
  assert.ok(js.includes('openBrowser: serverOpened'), '应把 openBrowser 传给扩展');
  assert.ok(js.includes('已在默认浏览器打开'), 'ready 文案应提示已在默认浏览器打开');
  assert.ok(js.includes('serverOpened: opts.serverOpened === true'), '轮询上下文应带 serverOpened');
  assert.ok(js.includes('openWindow: true, win, serverOpened'), 'startUiPoll 调用应带 serverOpened');
  assert.ok(js.includes('openWindow: true, win, serverOpened }'), '就绪直返分支应带 serverOpened');
});

/* ------------------------------------------------------------------ */
/* T9 回归锁                                                           */
/* ------------------------------------------------------------------ */
test('T9 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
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
/* T10 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T10 真机声明 + 无 CRLF：真机重跑 HSVC 训练 / 宿主 webview 里点按钮拉起默认浏览器未做（替代：离线 mock + 本机实跑 prepare 参数核对 + 源码走查）；无 crlf', () => {
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
