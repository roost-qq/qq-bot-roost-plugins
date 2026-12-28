/**
 * S22：Applio 界面进程管理（查找 / 结束 / 等待退出 / 退出时清理）。
 * ==============================================================
 * 宿主只注入 ROOST_DEPS_DIR、不管理 Applio 进程；「打开 Applio 界面」是 detached 常驻的
 * `pythonw app.py`，DSH 重启不会清理它，残留实例会占住 `<envRoot>/Applio` 导致更新 rename EBUSY。
 * 这里按命令行扫描（venv python 路径包含 envRoot + app.py）把残留都找出来并结束。
 *
 * 所有外部能力（exec / killTree / isAlive / sleep / stop）均可注入，失败一律吞掉不抛错。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentConfig, dataDir } from './config.mjs';

const APP_CMD_RE = /app\.py/;

function defaultExec(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
}

function defaultKillTree(pid) {
  const p = Number(pid) || 0;
  if (p <= 0) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { windowsHide: true, timeout: 15000 });
    else killPosix(p);
  } catch { /* 杀进程失败不抛错 */ }
}

function killPosix(p) {
  try { process.kill(-p, 'SIGTERM'); } catch { try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ } }
}

function defaultIsAlive(pid) {
  const p = Number(pid) || 0;
  if (p <= 0) return false;
  try { process.kill(p, 0); return true; } catch { return false; }
}

/** 同步小睡（等待进程句柄释放时用）。 */
export function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Number(ms) || 0));
  } catch {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { /* 兜底忙等 */ }
  }
}

function positivePids(lines) {
  const nums = lines.map((s) => Number(String(s).trim())).filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(nums)];
}

function winPids(root, exec) {
  const norm = root.replace(/\//g, '\\').replace(/\\+$/, '');
  const esc = norm.replace(/'/g, "''");
  const ps = "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'python.exe' -or $_.Name -eq 'pythonw.exe') -and $_.CommandLine -match 'app\\.py' -and $_.CommandLine -like '*" + esc + "*' } | ForEach-Object { $_.ProcessId }";
  const out = exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  return positivePids(String((out && out.stdout) || '').split(/\r?\n/));
}

function posixPids(root, exec) {
  const out = exec('ps', ['-eo', 'pid=,args=']);
  const rows = String((out && out.stdout) || '').split(/\r?\n/).map((line) => line.trim().match(/^(\d+)\s+(.*)$/));
  const hit = rows.filter((m) => m && APP_CMD_RE.test(m[2]) && m[2].includes(root)).map((m) => m[1]);
  return positivePids(hit);
}

/**
 * 查找 Applio 界面进程（只匹配 python / pythonw 且命令行同时含 `app.py` 与 root 路径的）。
 * @param {string} root envRoot（如 `<dataDir>/env`）
 * @param {{ platform?: string, exec?: Function }} [opts]
 * @returns {number[]}
 */
export function listApplioPids(root, opts = {}) {
  const r = String(root || '').trim();
  if (!r) return [];
  try {
    const exec = typeof opts.exec === 'function' ? opts.exec : defaultExec;
    return (opts.platform || process.platform) === 'win32' ? winPids(r, exec) : posixPids(r, exec);
  } catch {
    return [];
  }
}

/** 读 ui.json 记录的界面 pid（文件不存在/坏 JSON 返回 0）。 */
export function uiPidOf(uiFile) {
  if (!uiFile) return 0;
  try {
    const p = Number(JSON.parse(readFileSync(String(uiFile), 'utf8')).pid) || 0;
    return p > 0 ? p : 0;
  } catch {
    return 0;
  }
}

function scanPids(root, opts) {
  const found = typeof opts.listPids === 'function' ? opts.listPids(root) : listApplioPids(root, opts);
  return Array.isArray(found) ? found.map((p) => Number(p) || 0) : [];
}

function collectPids(root, opts) {
  const set = new Set();
  const uiPid = uiPidOf(opts.uiFile);
  if (uiPid) set.add(uiPid);
  if (opts.scan !== false) for (const p of scanPids(root, opts)) set.add(p);
  return [...set].filter((p) => p > 0);
}

/**
 * 结束 Applio 界面进程：ui.json 记录的 pid + 按 root 扫描到的所有残留 pid（去重），返回被处理的 pid 列表。
 * 不等待退出；需要等待用 waitPidsGone。
 */
export function killApplioProcesses(root, opts = {}) {
  const killTree = typeof opts.killTree === 'function' ? opts.killTree : defaultKillTree;
  const pids = collectPids(root, opts);
  for (const p of pids) {
    try { killTree(p); } catch { /* 忽略 */ }
  }
  return pids;
}

function normalizePids(pids) {
  return (Array.isArray(pids) ? pids : []).map((p) => Number(p) || 0).filter((p) => p > 0);
}

function aliveOf(list, isAlive) {
  return list.filter((p) => {
    try { return isAlive(p); } catch { return false; }
  });
}

function numOr(v, fallback) {
  return Number.isFinite(Number(v)) ? Number(v) : fallback;
}

/** 等待给定 pid 全部退出；返回超时后仍存活的 pid 列表。 */
export function waitPidsGone(pids, opts = {}) {
  const list = normalizePids(pids);
  if (!list.length) return [];
  const isAlive = typeof opts.isAlive === 'function' ? opts.isAlive : defaultIsAlive;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : sleepSync;
  const timeoutMs = Math.max(0, numOr(opts.timeoutMs, 4000));
  const stepMs = Math.max(10, numOr(opts.stepMs, 200));
  const t0 = Date.now();
  let left = aliveOf(list, isAlive);
  while (left.length && Date.now() - t0 < timeoutMs) {
    sleep(stepMs);
    left = aliveOf(list, isAlive);
  }
  return left;
}

/** 杀 + 等：返回 { pids, left }（left 为超时后仍存活的）。 */
export function stopApplioProcesses(root, opts = {}) {
  const pids = killApplioProcesses(root, opts);
  return { pids, left: waitPidsGone(pids, opts) };
}

function pickProcOpts(deps, uiFile) {
  const out = { uiFile };
  for (const k of ['killTree', 'listPids', 'exec', 'isAlive', 'sleep']) {
    if (deps && typeof deps[k] === 'function') out[k] = deps[k];
  }
  return out;
}

function readUiState(uiFile) {
  try { return JSON.parse(readFileSync(String(uiFile), 'utf8')); } catch { return null; }
}

function isUiRunning(u) {
  return Boolean(u && (u.status === 'ready' || u.status === 'running'));
}

function stoppedMessage(still) {
  return still ? '已发送关闭信号，但仍有 Applio 进程未退出，请稍后重试或手动结束 pythonw.exe' : 'Applio 界面已关闭';
}

function writeStoppedState(uiFile, still) {
  const nowAt = Date.now();
  const state = {
    status: 'stopped', ok: true, url: '', logTail: '',
    message: still ? '已发送关闭信号，但仍有 Applio 进程未退出' : 'Applio 界面已关闭',
    finishedAt: nowAt, updatedAt: nowAt,
  };
  try { writeFileSync(String(uiFile), `${JSON.stringify(state)}\n`); } catch { /* 忽略 */ }
}

function appendStopLog(uiLogFile, shownPid, killed) {
  try {
    if (!uiLogFile || !existsSync(String(uiLogFile))) return;
    const extra = killed > 1 ? `，共 ${killed} 个进程` : '';
    writeFileSync(String(uiLogFile), `${readFileSync(String(uiLogFile), 'utf8')}[停止] 已关闭 Applio 界面（pid ${shownPid}${extra}）\n`);
  } catch { /* 日志失败不影响停止 */ }
}

function safeStop(root, procOpts) {
  try { return stopApplioProcesses(root, procOpts); } catch { return { pids: [], left: [] }; }
}

/**
 * S20/S22：关闭 Applio 界面并落盘 ui.json（杀 ui.json pid + 扫描残留 → 等待退出 → 写 stopped → 追日志）。
 * 即使 ui.json 是 stopped/idle 也会清理残留实例；没有任何运行中/残留时返回 idle。
 */
export function stopApplioUiState({ uiFile, uiLogFile, root, deps = {} }) {
  const u = readUiState(uiFile);
  const running = isUiRunning(u);
  const res = safeStop(root, pickProcOpts(deps, uiFile));
  const killed = res.pids.length;
  if (!running && !killed) return { ok: true, status: 'idle', message: 'Applio 界面未在运行' };
  const still = res.left.length > 0;
  writeStoppedState(uiFile, still);
  appendStopLog(uiLogFile, uiPidOf(uiFile) || Number(u && u.pid) || res.pids[0] || 0, killed);
  return { ok: true, status: 'stopped', message: stoppedMessage(still) };
}

/* ---------------- S22：DSH 退出自动关闭 ---------------- */

function hostExitTarget(opts) {
  const env = opts.env || process.env;
  if (String(env.ROOST_EXT_ID || '') !== 'song-cover') return null;
  const dir = opts.dir;
  if (!dir) return null;
  const uiFile = join(dir, 'ui.json');
  if (!existsSync(uiFile)) return null;
  return { dir, uiFile };
}

function pidAlive(pid, isAlive) {
  if (pid <= 0) return false;
  if (typeof isAlive === 'function') return Boolean(isAlive(pid));
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function writeExitStopped(uiFile) {
  const nowAt = Date.now();
  const state = {
    status: 'stopped', ok: true, url: '', logTail: '',
    message: 'DSH 已退出，Applio 界面已自动关闭', finishedAt: nowAt, updatedAt: nowAt,
  };
  try { writeFileSync(uiFile, `${JSON.stringify(state)}\n`); } catch { /* 忽略 */ }
}

/**
 * DSH 退出（stdin 关闭 / 信号）时自动关闭 Applio 界面。
 * 仅宿主拉起环境（ROOST_EXT_ID=song-cover）生效；没有运行中界面时零开销直接返回。
 */
function shouldStopOnExit(u, isAlive) {
  if (isUiRunning(u)) return true;
  return pidAlive(Number(u && u.pid) || 0, isAlive);
}

export function stopEngineForExit(opts = {}) {
  try {
    const target = hostExitTarget(opts);
    if (!target) return { stopped: false, reason: 'not-host' };
    const u = readUiState(target.uiFile);
    if (!shouldStopOnExit(u, opts.isAlive)) return { stopped: false, reason: 'idle' };
    const cfg = opts.config || {};
    const envRoot = String(cfg.envRoot || '').trim() || join(target.dir, 'env');
    const stop = typeof opts.stop === 'function' ? opts.stop : stopApplioProcesses;
    const res = stop(envRoot, { uiFile: target.uiFile });
    writeExitStopped(target.uiFile);
    return { stopped: true, pids: res.pids };
  } catch {
    return { stopped: false, reason: 'error' };
  }
}

let exitHandled = false;

/** S22：DSH 退出时调用一次（幂等）；默认取当前进程 env / dataDir / currentConfig。 */
export function stopEngineOnExit(opts = {}) {
  if (exitHandled) return { stopped: false, reason: 'already' };
  exitHandled = true;
  const env = opts.env || process.env;
  const dir = opts.dir || dataDir();
  const config = opts.config || currentConfig();
  return stopEngineForExit({ ...opts, env, dir, config });
}

/** 在 stdin 关闭 / 退出信号时调用一次 onStop（幂等）；给 server.mjs 用。 */
export function attachExitStop(onStop) {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    try { onStop(); } catch { /* 忽略 */ }
    process.exit(0);
  };
  process.stdin.on('end', run);
  process.stdin.on('close', run);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, run);
  return run;
}
