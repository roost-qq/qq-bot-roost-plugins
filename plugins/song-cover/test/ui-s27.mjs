#!/usr/bin/env node
/**
 * S27 · Applio 界面改用 python.exe + 可见控制台窗口启动（不再用 pythonw）；S28 追加 cmd start 包装（T1–T5）
 * ==========================================================================================================
 * 背景：S18 为“不弹终端窗口”把界面进程换成 pythonw.exe，但 pythonw 没有控制台，且它派生的训练子进程拿不到
 *   stdio（sys.stdout/stderr=None）→ hsvc 训练报错被吞（“Please check the console logs”却啥也没有）、tqdm 直接
 *   AttributeError 退出码 1；同时用户希望训练时能直接看到控制台输出。S27 改为保留 python.exe，用
 *   detached:true + windowsHide:false + stdio:'ignore' 开一个独立可见控制台窗口；S28 发现直接 spawn 时
 *   stdio:'ignore' 会把子进程 stdio 绑到 NUL（窗口有但空白），改为 win32 经
 *   `cmd.exe /d /c start "" /wait python.exe …` 启动，子进程才拿到真实控制台（GetConsoleMode=1）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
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
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s27-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's27-snap-'));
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

/* ------------------------------------------------------------------ */
/* T1 resolveUiSpawnCmd + defaultSpawnDetached 源码                    */
/* ------------------------------------------------------------------ */
test('T1 resolveUiSpawnCmd：win32 同目录有 pythonw.exe 也不再换用（原样返回 python.exe）；defaultSpawnDetached 用 detached + windowsHide:false + stdio:ignore，win32 经 cmd start "" /wait 启动（S28），不再重定向日志', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  assert.equal(typeof mod.resolveUiSpawnCmd, 'function', '应保留命名导出 resolveUiSpawnCmd');
  const dir = tmp('t1');
  const py = path.join(dir, 'python.exe');
  writeFile(py, 'PY');
  writeFile(path.join(dir, 'pythonw.exe'), 'PYW');
  assert.equal(mod.resolveUiSpawnCmd(py, 'win32'), py, 'S27：不再换成 pythonw.exe');
  assert.equal(mod.resolveUiSpawnCmd(py, 'linux'), py, '非 win 原样返回');
  assert.equal(mod.resolveUiSpawnCmd('', 'win32'), '', '空命令原样返回');

  const src = readText(path.join(ENGINES, 'applio.mjs'));
  const fnStart = src.indexOf('function defaultSpawnDetached');
  assert.ok(fnStart >= 0, '应有 defaultSpawnDetached');
  const body = src.slice(fnStart, src.indexOf('\n}', fnStart));
  assert.ok(body.includes('detached: true'), '应 detached: true（独立控制台 + 脱离父进程）');
  assert.ok(body.includes('windowsHide: false'), '应 windowsHide: false（控制台窗口可见）');
  assert.ok(body.includes("stdio: 'ignore'"), "应 stdio: 'ignore'");
  assert.ok(body.includes("'cmd.exe'") && body.includes("'start', '', '/wait'"), "S28：win32 应经 cmd /d /c start \"\" /wait 启动（直接 spawn 时 stdio:'ignore' 会绑到 NUL，控制台空白）");
  assert.ok(!body.includes('openSync('), '不再用 fd 把子进程 stdout 重定向到 applio-ui.log');
  assert.ok(!body.includes('pythonw'), 'defaultSpawnDetached 不应再提 pythonw');
  const uiStart = src.indexOf('export async function openApplioUi');
  const uiSlice = src.slice(uiStart, uiStart + 6000);
  assert.ok(uiSlice.includes("PYTHONUTF8: '0'"), '界面 spawn 仍显式 PYTHONUTF8=0');
  assert.ok(!uiSlice.includes("PYTHONUTF8: '1'"), '界面 spawn 不应再设 PYTHONUTF8=1');
});

/* ------------------------------------------------------------------ */
/* T2 启动文案与 logFile 兼容                                          */
/* ------------------------------------------------------------------ */
test('T2 openApplioUi：启动进度文案为「正在启动 Applio 界面（控制台窗口）…」；仍把 logFile 传给 spawnDetached（兼容旧注入）', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const root = tmp('t2');
  writeFile(path.join(root, 'env', 'Scripts', 'python.exe'), 'PY');
  writeFile(path.join(root, 'env', 'bin', 'python'), 'PY');
  writeFile(path.join(root, 'Applio', 'app.py'), '# fake');
  const spawnCalls = [];
  const progress = [];
  const logFile = path.join(tmp('t2-log'), 'applio-ui.log');
  const deps = {
    run: async () => '',
    spawnDetached: (cmd, args, o) => { spawnCalls.push({ cmd: String(cmd), args: args.map(String), o }); return { pid: 123, onExit() {} }; },
    fetchProbe: async () => ({ status: 200 }),
    pickPort: async () => 6999,
    sleep: async () => {},
  };
  const r = await mod.openApplioUi(root, { pypiMirror: 'off' }, { env: { PATH: '' }, deps, logFile, onProgress: (s) => progress.push(String(s)) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(progress.some((s) => s === '正在启动 Applio 界面（控制台窗口）…'), `应有控制台窗口提示：${JSON.stringify(progress)}`);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].o.logFile, logFile, 'logFile 仍透传给 spawnDetached（默认实现忽略它）');
  assert.equal(spawnCalls[0].o.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(spawnCalls[0].o.env.PYTHONUTF8, '0', 'S26 的 PYTHONUTF8=0 仍保持');
  const wantPy = process.platform === 'win32' ? 'python.exe' : 'python';
  assert.equal(path.basename(spawnCalls[0].cmd).toLowerCase(), wantPy, `命令应是平台对应的 Python 解释器（${wantPy}）：${spawnCalls[0].cmd}`);
});

/* ------------------------------------------------------------------ */
/* T3 真机冒烟：同款 spawn 选项下 python.exe 拿到可见控制台             */
/* ------------------------------------------------------------------ */
test('T3 真机冒烟（win32）：经 cmd /d /c start "" /wait 启动 python.exe → 子进程拿到真实控制台（GetConsoleMode(stdout)=1、isatty=True、窗口可见）', async () => {
  if (process.platform !== 'win32') { assert.ok(true, '非 win32 跳过控制台冒烟'); return; }
  // 找一个可用的 python.exe（优先本机扩展环境，其次 PATH 里的 python）
  const candidates = [
    path.join(os.homedir(), '.dsh', 'dsh-roost', 'extension-data', 'song-cover', 'env', 'env', 'Scripts', 'python.exe'),
    'python.exe',
  ];
  const py = candidates.find((p) => p === 'python.exe' || fs.existsSync(p));
  if (!py) { assert.ok(true, '本机无 python.exe，跳过真机冒烟'); return; }
  const dir = tmp('t3');
  const outFile = path.join(dir, 'child_report.txt');
  const scriptFile = path.join(dir, 'probe.py');
  const code = [
    'import ctypes, msvcrt, sys, time',
    'time.sleep(0.5)',
    'k = ctypes.WinDLL("kernel32", use_last_error=True)',
    'hwnd = k.GetConsoleWindow()',
    'vis = ctypes.windll.user32.IsWindowVisible(hwnd) if hwnd else 0',
    'mode = ctypes.c_ulong()',
    'cm = k.GetConsoleMode(ctypes.c_void_p(msvcrt.get_osfhandle(1)), ctypes.byref(mode))',
    `open(${JSON.stringify(outFile)}, 'w', encoding='utf-8').write('isatty=%r cm=%r vis=%r' % (sys.stdout.isatty() if sys.stdout else None, cm, vis))`,
  ].join('\n');
  writeFile(scriptFile, code);
  const child = spawn('cmd.exe', ['/d', '/c', 'start', '', '/wait', py, scriptFile], { detached: true, windowsHide: false, stdio: 'ignore' });
  child.unref();
  const t0 = Date.now();
  let report = '';
  for (;;) {
    if (fs.existsSync(outFile)) { report = readText(outFile); break; }
    if (Date.now() - t0 > 15000) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(report, '子进程应写出报告文件（15s 内）');
  assert.ok(report.includes('isatty=True'), `子进程应拿到真实控制台 stdout：${report}`);
  assert.ok(report.includes('cm=1'), `stdout 应是真实控制台句柄（GetConsoleMode=1，不是 NUL/管道）：${report}`);
  assert.ok(/vis=1\b/.test(report), `控制台窗口应可见（vis=1）：${report}`);
});

/* ------------------------------------------------------------------ */
/* T4 回归锁                                                           */
/* ------------------------------------------------------------------ */
test('T4 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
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
/* T5 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T5 真机声明 + 无 CRLF：真实在 DSH 里点「打开 Applio 界面」看控制台窗口输出/重跑 HSVC 训练未做（替代：T3 同款 spawn 冒烟 + 源码走查）；无 crlf', () => {
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
