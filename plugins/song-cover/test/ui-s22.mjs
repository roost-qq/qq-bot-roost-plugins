#!/usr/bin/env node
/**
 * S22 · Applio 更新 EBUSY 修复 / DSH 退出自动关闭界面 / Cookie 检查登录自动保存与教程 / 引擎切换未保存提示（T1–T14）
 * ====================================================================================================================
 * 跑法：node plugins/song-cover/test/ui-s22.mjs
 *
 * T1–T12 覆盖 S22 新行为；T13/T14 是回归锁（干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF）。
 * 离线 mock：不联网、不起真实进程、不杀真实进程；临时目录用 os.tmpdir()。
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
const PAGE_FILE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
const LATEST_SHA = 'f3e49f56506e87b3045a140ae20e69c85c761dab';
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s22-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const tagsOf = (html) => [...html.matchAll(/<(input|select|textarea|button)\b[^>]*>/gi)].map((m) => m[0]);
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
const readText = (p) => fs.readFileSync(p, 'utf8');
const readJson = (p, fallback = null) => { try { return JSON.parse(readText(p)); } catch { return fallback; } };
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's22-snap-'));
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

const HOST_THEME_TOKENS = [
  '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base', '--dsw-alias-bg-l1', '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary', '--dsw-alias-state-danger', '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill', '--dsw-alias-fill-secondary', '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary', '--dsw-alias-label-primary-foreground', '--dsw-alias-markdown-code-block',
];
const FORBIDDEN = [
  'appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance',
  'value="self"', 'localStorage', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary',
];

function mkOldApplio(root) {
  writeFile(path.join(root, 'Applio', 'core.py'), '# old applio\n');
  writeFile(path.join(root, 'Applio', 'requirements-engine.txt'), 'old-req\n');
  writeFile(path.join(root, 'Applio', 'assets', 'config_template.json'), JSON.stringify({ version: '3.7.0' }));
  writeFile(path.join(root, 'Applio', 'rvc', 'models', 'foo.pth'), 'OLD-MODEL');
  writeFile(path.join(root, 'Applio', 'logs', 'x'), 'OLD-LOG');
  writeFile(path.join(root, 'Applio', 'assets', 'config.json'), '{"user":"keep"}');
}
function mkExtractor(version = '3.8.0') {
  return async (cmd, args) => {
    const dest = String(args[args.indexOf('-e') + 2] || '');
    const inner = path.join(dest, 'Applio-main');
    writeFile(path.join(inner, 'core.py'), '@click.command("preprocess")\n@click.command("extract")\n@click.command("train")\n@click.command("index")\n');
    writeFile(path.join(inner, 'requirements-engine.txt'), 'new-req\n');
    writeFile(path.join(inner, 'assets', 'config_template.json'), JSON.stringify({ version }));
    writeFile(path.join(inner, 'rvc', 'lib', 'tools', 'prerequisites_download.py'), 'folder_mapping_list = {}\n');
    return '';
  };
}
const mkFetch = () => async (dest, urls, opts = {}) => { writeFile(dest, 'ZIP'); opts.onProgress?.(1, 1); };
const mkActions = (mod, { dataDir, envRoot, deps = {} }) => mod.createActions({
  config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'off' },
  secrets: {},
  env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
  root: EXT,
  deps: { fetch: async () => { throw new Error('offline'); }, run: async () => '', killTree: () => {}, ...deps },
});
const pyPathOf = (root) => (process.platform === 'win32'
  ? path.join(root, 'env', 'Scripts', 'python.exe')
  : path.join(root, 'env', 'bin', 'python'));

/* ------------------------------------------------------------------ */
/* T1 listApplioPids                                                    */
/* ------------------------------------------------------------------ */
test('T1 listApplioPids：win32 解析 PowerShell 输出的 pid 行；POSIX 过滤 app.py + root 的命令行；空 root/异常返回 []', async () => {
  const proc = await importFresh(path.join(EXT, 'lib', 'applio-proc.mjs'));
  const winCalls = [];
  const winExec = (cmd, args) => {
    winCalls.push({ cmd, args });
    return { stdout: '39260\r\n50004\r\n39260\r\n\r\n' };
  };
  const pids = proc.listApplioPids('C:/Users/x/.dsh/dsh-roost/extension-data/song-cover/env', { platform: 'win32', exec: winExec });
  assert.deepEqual(pids, [39260, 50004], '应去重并解析正整数 pid');
  assert.equal(winCalls[0].cmd, 'powershell');
  const ps = winCalls[0].args.join(' ');
  assert.ok(ps.includes("app\\.py") && ps.includes('song-cover\\env'), `查询应匹配 app.py 与 root 路径：${ps}`);
  assert.ok(ps.includes("'python.exe'") && ps.includes("'pythonw.exe'"), '应限定 python/pythonw');

  const posixExec = () => ({
    stdout: ' 111 /usr/bin/python3 /x/env/Applio/app.py --port 1\n 222 /usr/bin/python3 other.py\n 333 /venv/bin/python app.py --port 2 --root /x/env\n',
  });
  const pp = proc.listApplioPids('/x/env', { platform: 'linux', exec: posixExec });
  assert.deepEqual(pp, [111, 333], 'POSIX 只保留 app.py 且含 root 的进程');
  assert.deepEqual(proc.listApplioPids('', { exec: winExec }), [], '空 root 返回 []');
  assert.deepEqual(proc.listApplioPids('/x/env', { platform: 'win32', exec: () => { throw new Error('boom'); } }), [], '异常返回 []');
});

/* ------------------------------------------------------------------ */
/* T2 killApplioProcesses / waitPidsGone                                */
/* ------------------------------------------------------------------ */
test('T2 killApplioProcesses 杀 ui.json.pid + 扫描残留并去重；waitPidsGone 等退出并返回剩余', async () => {
  const proc = await importFresh(path.join(EXT, 'lib', 'applio-proc.mjs'));
  const dir = tmp('t2');
  const uiFile = path.join(dir, 'ui.json');
  writeFile(uiFile, JSON.stringify({ status: 'ready', pid: 16704 }));
  const killed = [];
  const pids = proc.killApplioProcesses('/x/env', {
    uiFile,
    listPids: () => [39260, 50004, 16704],
    killTree: (p) => killed.push(p),
  });
  assert.deepEqual([...pids].sort((a, b) => a - b), [16704, 39260, 50004], '应合并 ui pid 与扫描 pid 并去重');
  assert.deepEqual([...killed].sort((a, b) => a - b), [16704, 39260, 50004], '每个 pid 都应调用 killTree');
  // 无 ui.json / 坏 JSON 也能工作
  const killed2 = [];
  proc.killApplioProcesses('/x/env', { uiFile: path.join(dir, 'nope.json'), listPids: () => [7], killTree: (p) => killed2.push(p) });
  assert.deepEqual(killed2, [7]);

  let calls = 0;
  const left = proc.waitPidsGone([1, 2], {
    isAlive: (p) => (p === 2 && calls < 2),
    sleep: () => { calls += 1; },
    timeoutMs: 5000,
    stepMs: 10,
  });
  assert.deepEqual(left, [], '等待后应全部退出');
  assert.ok(calls >= 2, '应轮询等待');
  const stuck = proc.waitPidsGone([3], { isAlive: () => true, sleep: () => {}, timeoutMs: 30, stepMs: 5 });
  assert.deepEqual(stuck, [3], '超时应返回仍存活的 pid');
  assert.deepEqual(proc.waitPidsGone([], { isAlive: () => true }), [], '空列表直接返回');
});

/* ------------------------------------------------------------------ */
/* T3 stopApplioProcesses                                               */
/* ------------------------------------------------------------------ */
test('T3 stopApplioProcesses：杀 + 等，返回 { pids, left }', async () => {
  const proc = await importFresh(path.join(EXT, 'lib', 'applio-proc.mjs'));
  const dir = tmp('t3');
  const uiFile = path.join(dir, 'ui.json');
  writeFile(uiFile, JSON.stringify({ status: 'stopped', pid: 0 }));
  const killed = [];
  const res = proc.stopApplioProcesses('/x/env', {
    uiFile, listPids: () => [88, 99], killTree: (p) => killed.push(p),
    isAlive: () => false, sleep: () => {}, timeoutMs: 100,
  });
  assert.deepEqual(res.pids, [88, 99]);
  assert.deepEqual(res.left, []);
  assert.deepEqual(killed, [88, 99]);
});

/* ------------------------------------------------------------------ */
/* T4 updateApplio EBUSY 重试成功                                       */
/* ------------------------------------------------------------------ */
test('T4 updateApplio rename 遇 EBUSY 自动重试并成功（beforeSwap 被调用，deps.renameSync/sleep 可注入）', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const root = tmp('t4');
  mkOldApplio(root);
  let renames = 0;
  let swappedBefore = false;
  let slept = 0;
  const r = await mod.updateApplio(root, { pypiMirror: 'off' }, () => {}, {
    targetCommit: LATEST_SHA,
    fetchImpl: mkFetch(),
    run: mkExtractor('3.8.0'),
    fetchHead: async () => { throw new Error('offline'); },
    beforeSwap: async () => { swappedBefore = true; },
    deps: {
      sleep: () => { slept += 1; },
      renameSync: (from, to) => {
        renames += 1;
        if (renames <= 2) {
          const e = new Error("EBUSY: resource busy or locked, rename '" + from + "' -> '" + to + "'");
          e.code = 'EBUSY';
          throw e;
        }
        fs.renameSync(from, to);
      },
    },
  });
  assert.equal(r.ok, true, `EBUSY 重试后应成功：${JSON.stringify(r)}`);
  assert.equal(r.version, '3.8.0');
  assert.equal(swappedBefore, true, '替换前应调用 beforeSwap');
  assert.ok(renames >= 3, `应重试 rename：${renames}`);
  assert.ok(slept >= 2, `重试之间应 sleep：${slept}`);
  assert.equal(readText(path.join(root, 'Applio', 'rvc', 'models', 'foo.pth')), 'OLD-MODEL', '用户模型应保留');
});

/* ------------------------------------------------------------------ */
/* T5 updateApplio EBUSY 持续失败 → 友好提示 + 原版完好                  */
/* ------------------------------------------------------------------ */
test('T5 updateApplio EBUSY 持续失败：回滚原版、message 含「占用」「关闭界面」，不误报杀毒软件', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const root = tmp('t5');
  mkOldApplio(root);
  const r = await mod.updateApplio(root, { pypiMirror: 'off' }, () => {}, {
    targetCommit: LATEST_SHA,
    fetchImpl: mkFetch(),
    run: mkExtractor('3.8.0'),
    fetchHead: async () => { throw new Error('offline'); },
    deps: {
      sleep: () => {},
      renameSync: () => { const e = new Error('EBUSY: resource busy or locked, rename'); e.code = 'EBUSY'; throw e; },
    },
  });
  assert.equal(r.ok, false);
  assert.ok(r.message.includes('已自动回滚'), r.message);
  assert.ok(r.message.includes('占用') && r.message.includes('关闭界面'), `EBUSY 应提示进程占用与关闭界面：${r.message}`);
  assert.ok(!/杀毒|信任区/.test(r.message), `不应再误报杀毒软件：${r.message}`);
  assert.ok(readText(path.join(root, 'Applio', 'core.py')).includes('old applio'), '原版 core.py 应完好');
  assert.equal(readText(path.join(root, 'Applio', 'rvc', 'models', 'foo.pth')), 'OLD-MODEL');
});

/* ------------------------------------------------------------------ */
/* T6 actions uiStop：ui.json stopped 也清理残留实例                     */
/* ------------------------------------------------------------------ */
test('T6 actions {uiStop:true}：ui.json 为 stopped 时仍扫描并结束残留进程；无残留返回 idle', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t6-data');
  const envRoot = tmp('t6-env');
  writeFile(path.join(dataDir, 'ui.json'), JSON.stringify({ status: 'stopped', ok: true, pid: 0, url: '' }));
  writeFile(path.join(dataDir, 'applio-ui.log'), '[22:00:00] old log\n');
  const killed = [];
  const actions = mkActions(mod, {
    dataDir, envRoot,
    deps: {
      listPids: () => [39260, 50004],
      killTree: (p) => killed.push(p),
      isAlive: () => false,
      sleep: () => {},
    },
  });
  const r = await actions.install({ uiStop: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.status, 'stopped');
  assert.deepEqual(killed, [39260, 50004], '应结束扫描到的残留进程');
  assert.ok(String(r.data.message).includes('已关闭'), r.data.message);
  const disk = readJson(path.join(dataDir, 'ui.json'));
  assert.equal(disk.status, 'stopped');
  assert.ok(readText(path.join(dataDir, 'applio-ui.log')).includes('[停止]'), '应追加 [停止] 日志');

  // 无残留 → idle
  const dataDir2 = tmp('t6-data2');
  const actions2 = mkActions(mod, { dataDir: dataDir2, envRoot, deps: { listPids: () => [], killTree: () => {} } });
  const r2 = await actions2.install({ uiStop: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.data.status, 'idle');
});

/* ------------------------------------------------------------------ */
/* T7 actions ui:true 启动前清理残留；update 传 beforeSwap               */
/* ------------------------------------------------------------------ */
test('T7 actions {ui:true} 启动前清理残留实例；{update:true} 替换前再清理（beforeSwap）且 EBUSY 重试成功', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t7-data');
  const envRoot = tmp('t7-env');
  writeFile(pyPathOf(envRoot), 'PY');
  writeFile(path.join(envRoot, 'Applio', 'app.py'), '# fake');
  const killed = [];
  const actions = mkActions(mod, {
    dataDir, envRoot,
    deps: {
      listPids: () => [999],
      killTree: (p) => killed.push(p),
      isAlive: () => false,
      sleep: () => {},
      uiDeps: {
        run: async () => '',
        spawnDetached: () => ({ pid: 4321, onExit() {} }),
        fetchProbe: async () => ({ status: 200 }),
        pickPort: async () => 7301,
        sleep: async () => {},
        fetch: async (dest) => { writeFile(dest, 'X'); },
      },
    },
  });
  await actions.install({ ui: true, prefetch: true });
  const ready = await waitFor(async () => { const p = await actions.install({ uiPoll: true }); return p.data?.status === 'ready' ? p.data : null; });
  assert.equal(ready.url, 'http://127.0.0.1:7301');
  assert.ok(killed.includes(999), `启动前应清理残留 pid 999：${JSON.stringify(killed)}`);

  // update：替换前清理 + EBUSY 重试
  const dataDir2 = tmp('t7-up-data');
  const envRoot2 = tmp('t7-up-env');
  writeFile(pyPathOf(envRoot2), 'PY');
  mkOldApplio(envRoot2);
  const kills2 = [];
  let renames = 0;
  const actions2 = mkActions(mod, {
    dataDir: dataDir2, envRoot: envRoot2,
    deps: {
      listPids: () => [777],
      killTree: (p) => kills2.push(p),
      isAlive: () => false,
      sleep: () => {},
      fetch: mkFetch(),
      run: mkExtractor('3.8.0'),
      renameSync: (from, to) => {
        renames += 1;
        if (renames === 1) { const e = new Error('EBUSY: resource busy or locked'); e.code = 'EBUSY'; throw e; }
        fs.renameSync(from, to);
      },
    },
  });
  const st = await actions2.install({ update: true, confirm: true, targetCommit: LATEST_SHA });
  assert.equal(st.ok, true, JSON.stringify(st));
  const done = await waitFor(async () => { const p = await actions2.install({ poll: true }); return p.data?.status === 'done' || p.data?.status === 'error' ? p.data : null; });
  assert.equal(done.status, 'done', `更新应成功：${JSON.stringify(done)}`);
  assert.ok(kills2.includes(777), `更新前/替换前应清理残留 pid 777：${JSON.stringify(kills2)}`);
  assert.ok(renames >= 2, 'rename 应重试');
  assert.equal(readJson(path.join(envRoot2, 'applio-commit.json')).commit, LATEST_SHA);
});

/* ------------------------------------------------------------------ */
/* T8 server stopEngineOnExit                                           */
/* ------------------------------------------------------------------ */
test('T8 stopEngineOnExit：宿主退出时关闭运行中的 Applio 并写 stopped；非宿主环境/已停止不触发；二次调用幂等', async () => {
  const procPath = path.join(EXT, 'lib', 'applio-proc.mjs');
  const serverMod = await importFresh(path.join(EXT, 'server.mjs'));
  assert.equal(typeof serverMod.stopEngineOnExit, 'function', 'server.mjs 应导出 stopEngineOnExit');
  const proc = await importFresh(procPath);
  const dir = tmp('t8');
  const uiFile = path.join(dir, 'ui.json');
  writeFile(uiFile, JSON.stringify({ status: 'ready', ok: true, url: 'http://127.0.0.1:1', pid: 4242 }));
  const calls = [];
  const r = proc.stopEngineOnExit({
    env: { ROOST_EXT_ID: 'song-cover' },
    dir,
    config: { envRoot: 'X:/fake-env' },
    isAlive: () => true,
    stop: (root, o) => { calls.push({ root, uiFile: o.uiFile }); return { pids: [4242], left: [] }; },
  });
  assert.equal(r.stopped, true, JSON.stringify(r));
  assert.deepEqual(calls, [{ root: 'X:/fake-env', uiFile }]);
  const disk = readJson(uiFile);
  assert.equal(disk.status, 'stopped');
  assert.ok(String(disk.message).includes('DSH 已退出'), disk.message);
  assert.equal(proc.stopEngineOnExit({ env: { ROOST_EXT_ID: 'song-cover' }, dir }).stopped, false, '已处理过应幂等');

  const proc2 = await importFresh(procPath);
  const dir2 = tmp('t8b');
  writeFile(path.join(dir2, 'ui.json'), JSON.stringify({ status: 'ready', pid: 1 }));
  let called = false;
  const r2 = proc2.stopEngineOnExit({ env: {}, dir: dir2, stop: () => { called = true; return { pids: [] }; } });
  assert.equal(r2.stopped, false);
  assert.equal(r2.reason, 'not-host', '非宿主环境不触发');
  assert.equal(called, false);
  const proc3 = await importFresh(procPath);
  const dir3 = tmp('t8c');
  writeFile(path.join(dir3, 'ui.json'), JSON.stringify({ status: 'stopped', pid: 0 }));
  const r3 = proc3.stopEngineOnExit({ env: { ROOST_EXT_ID: 'song-cover' }, dir: dir3, isAlive: () => false, stop: () => { called = true; return { pids: [] }; } });
  assert.equal(r3.stopped, false);
  assert.equal(r3.reason, 'idle', '未运行不扫描不杀');
});

/* ------------------------------------------------------------------ */
/* T9 页面静态：引擎切换提示 + Cookie 自动保存                          */
/* ------------------------------------------------------------------ */
test('T9 页面静态：engineDirtyHint/切换置脏/doAccount 自动保存', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  assert.ok(html.includes('id="engineDirtyHint"'), '应有 #engineDirtyHint');
  assert.ok(/\.parts\.stale\{opacity:\.45\}/.test(html), '应有 .parts.stale 样式');
  assert.ok(js.includes('function setEngineDirty('), '应有 setEngineDirty');
  const listeners = [
    "$('cfg-engine').addEventListener('change'",
    "rvcBackendSel.addEventListener('change'",
    "$('engine-preset').addEventListener('change'",
  ];
  for (const sel of listeners) {
    const idx = js.indexOf(sel);
    assert.ok(idx >= 0, `应存在监听：${sel}`);
    assert.ok(js.slice(idx, idx + 1600).includes('setEngineDirty(true)'), `${sel} 应调用 setEngineDirty(true)`);
  }
  assert.ok(!js.includes('svcBackendSel'), 'S33 起不再有 svcBackend 监听（SVC 引擎已移除）');
  assert.ok(js.includes('await saveConfig()'), 'doAccount 应先自动保存');
  assert.ok(js.includes('还没保存 Cookie'), '空值且未设置应有提示');
});

/* ------------------------------------------------------------------ */
/* T10 页面静态：Cookie 教程多路径                                       */
/* ------------------------------------------------------------------ */
test('T10 页面静态：Cookie 教程含 Network/Application(>>)/Firefox/网站设置/HttpOnly 多种取法', () => {
  const html = page();
  const guide = html.split('id="cookieGuide"')[1].split('</details>')[0];
  for (const kw of ['Network', 'Request Headers', 'Application', '&gt;&gt;', 'Firefox', '网站设置', 'HttpOnly', 'MUSIC_U']) {
    assert.ok(guide.includes(kw), `Cookie 教程应含「${kw}」`);
  }
});

/* ------------------------------------------------------------------ */
/* T11 页面静态：控件规则与既有约束回归                                   */
/* ------------------------------------------------------------------ */
function checkControls(html, js) {
  const tags = tagsOf(html);
  const ids = [];
  const roles = new Set();
  const cfgs = new Set();
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES');
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定`);
    if (bind[0] === 'data-cfg') cfgs.add(attr(tag, 'data-cfg'));
    if (bind[0] === 'data-act') assert.ok(ACTION_IDS.includes(attr(tag, 'data-act')), `data-act 非法：${id}`);
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  for (const k of cfgs) assert.ok(CONFIG_KEYS.includes(k), `data-cfg="${k}" 不在配置清单`);
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 缺少脚本字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }
}

test('T11 页面静态：控件唯一 id 单绑定、ROLES、禁串、15 token、own-base、外链 target/rel、脚本可解析', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  new Function(js);
  checkControls(html, js);
  for (const gone of FORBIDDEN) assert.ok(!html.includes(gone), `不应含禁串 ${gone}`);
  for (const tok of HOST_THEME_TOKENS) assert.ok(html.includes(tok), `应引用宿主 token ${tok}`);
  assert.ok(html.includes('--sc-own-base:#fff') && html.includes('#16181c'), 'own-base 保留');
  for (const m of html.matchAll(/<a\b[^>]*href="https:\/\/[^"]*"[^>]*>/gi)) {
    const t = m[0];
    assert.ok(/\btarget="_blank"/.test(t) && /\brel="noopener noreferrer"/.test(t), `外链应带 target/rel：${t}`);
  }
});

/* ------------------------------------------------------------------ */
/* T12 文档同步                                                         */
/* ------------------------------------------------------------------ */
test('T12 README 与 CONTRACT 记录 S22：更新 EBUSY 修复、DSH 退出自动关闭、Cookie 自动保存与教程、引擎切换提示', () => {
  const readme = readText(path.join(EXT, 'README.md'));
  const contract = readText(path.join(EXT, 'lib', 'CONTRACT.md'));
  for (const kw of ['S22', 'applio-proc.mjs', 'stopEngineOnExit', 'EBUSY', '自动关闭', '自动保存', 'engineDirtyHint']) {
    assert.ok(readme.includes(kw), `README 应含 ${kw}`);
  }
  for (const kw of ['## S22 追加', 'applio-proc.mjs', 'stopEngineOnExit', 'renameWithRetry', 'beforeSwap', 'doAccount', 'setEngineDirty']) {
    assert.ok(contract.includes(kw), `CONTRACT 应含 ${kw}`);
  }
  assert.ok(readme.includes('Network') && readme.includes('Application'), 'README Cookie 教程应同步多浏览器写法');
});

/* ------------------------------------------------------------------ */
/* T13 回归锁                                                           */
/* ------------------------------------------------------------------ */
test('T13 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1500)}\n${(idx.stderr || '').slice(-1500)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\n${(ext.stdout || '').slice(-1500)}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, 'ext-contract 应 12/12');
});

/* ------------------------------------------------------------------ */
/* T14 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T14 真机声明 + 无 CRLF：真实 Windows 残留进程扫描/真实更新重试/真实 DSH 退出自动关闭未做（替代：T1–T11 离线 mock + 源码走查）；plugins/song-cover 无 crlf', () => {
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
