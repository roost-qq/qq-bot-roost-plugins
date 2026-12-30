/**
 * 串行队列（S05 实现）
 * ====================
 * createQueue(opts) -> { push, status, length, drain, dispose }
 * 单进程串行，最多 max=5 首；current 记 { taskId, title, chatId, stage, startedAt }；
 * 结束时释放工作目录（keepWork=true 保留调试）。
 *
 * 状态落盘：current / queue 变化（含 stage 推进）时用 store.mjs 的 atomicJson
 * 写 <dataDir>/jobs/state.json。stdio 的 server.mjs 与 inprocess 的 actions-v5 是
 * 两个进程——面板读的是这个文件，不是本进程内存（CONTRACT.md §4 / task.md §3.2）。
 */
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson, ensureDir, pathsOf } from './store.mjs';

/** S36：无 pid 的旧快照按最后活动时间判残留（超时上限 60 分钟，留 2 小时余量）。 */
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

/** 进程是否还活着：process.kill(pid, 0) 不抛（EPERM 也算存在）。 */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function hasPid(snap) {
  return snap.pid !== undefined && snap.pid !== null && snap.pid !== '';
}

function lastActiveAt(snap) {
  return Number(snap.updatedAt || snap.current?.stageStartedAt || snap.current?.startedAt || 0);
}

function staleByAge(snap, now, maxAgeMs) {
  const ts = lastActiveAt(snap);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  const t = typeof now === 'function' ? Number(now()) : Number(now);
  return t - ts > maxAgeMs;
}

/**
 * 落盘快照是否已失效（S36）：带 pid 看写入进程是否还活着；
 * 旧格式没有 pid 时按最后活动时间超过 STALE_AFTER_MS 视为残留。
 * 进程被杀 / 崩溃后留下的 state.json 不应一直显示成「还在跑」。
 */
export function snapshotStale(snap, { now = Date.now, isAlive = pidAlive, maxAgeMs = STALE_AFTER_MS } = {}) {
  if (!snap || typeof snap !== 'object') return true;
  if (hasPid(snap)) return !isAlive(Number(snap.pid));
  return staleByAge(snap, now, maxAgeMs);
}

/** 读 jobs/state.json 并过滤残留快照；读不到 / 损坏 / 残留都返回空队列。 */
export function readQueueState(stateFile, opts = {}) {
  const empty = { current: null, queue: [], length: 0 };
  if (!stateFile) return empty;
  let snap = null;
  try { snap = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { snap = null; }
  if (snapshotStale(snap, opts)) return empty;
  const queue = Array.isArray(snap.queue) ? snap.queue : [];
  return { current: snap.current || null, queue, length: queue.length };
}

export function createQueue({
  max = 5,
  workDir = '',
  keepWork = false,
  dataDir = '',
  log = () => {},
  onDone = () => {},
} = {}) {
  const limit = Number.isInteger(max) && max > 0 ? max : 5;
  const stateFile = dataDir ? join(pathsOf(dataDir).jobsDir, 'state.json') : '';
  const pending = [];
  let current = null;
  let stopped = false;
  let pumping = false;

  function snapshot() {
    return {
      pid: process.pid,
      updatedAt: Date.now(),
      current: current ? { ...current } : null,
      queue: pending.map((j, i) => ({
        taskId: j.taskId || '', query: j.title || j.query || '', chatId: j.chatId || '', pos: i + 1,
      })),
      length: pending.length,
    };
  }

  function persist() {
    if (!stateFile) return;
    try {
      ensureDir(pathsOf(dataDir).jobsDir);
      atomicJson(stateFile, snapshot());
    } catch (e) {
      log(`任务状态落盘失败：${(e && e.message) || String(e)}`);
    }
  }

  /** 队列占用 = 正在跑的 1 首 + 排队的 N 首；满了就不再收。 */
  function used() {
    return (current ? 1 : 0) + pending.length;
  }

  function releaseWork(job) {
    if (keepWork) return;
    const dir = job?.workDir || workDir;
    if (!dir) return;
    try { rmSync(dir, { recursive: true, force: true }); } catch (e) { log(`临时目录清理失败：${(e && e.message) || String(e)}`); }
  }

  async function pump() {
    if (stopped || pumping || !pending.length) return;
    pumping = true;
    try {
      while (!stopped && pending.length) {
        const job = pending.shift();
        current = {
          taskId: job.taskId,
          title: job.title || job.query || '',
          chatId: job.chatId || '',
          stage: '排队',
          startedAt: Date.now(),
          stageStartedAt: Date.now(),
        };
        persist();
        const ctx = {
          setStage(stage) {
            if (current && current.taskId === job.taskId) {
              current.stage = String(stage);
              current.stageStartedAt = Date.now();
              persist();
            }
          },
        };
        let result;
        try {
          result = await job.run(ctx);
        } catch (e) {
          result = { ok: false, message: (e && e.message) || String(e) };
        } finally {
          releaseWork(job);
          current = null;
          persist();
          try { await onDone(job, result); } catch (e) { log(`任务收尾失败：${(e && e.message) || String(e)}`); }
        }
      }
    } finally {
      pumping = false;
    }
  }

  return {
    push(job) {
      if (stopped) return { ok: false, message: '翻唱队列已停止，请稍后再试' };
      if (!job || typeof job.run !== 'function') return { ok: false, message: '任务缺少执行体' };
      if (used() >= limit) return { ok: false, message: '排队的歌太多了，等会儿再点' };
      const taskId = job.taskId || `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      pending.push({ ...job, taskId });
      persist();
      // 不 await：push 必须立即返回，pump 在后台串行推进
      pump();
      return { ok: true, taskId };
    },

    status() {
      return snapshot();
    },

    length() {
      return pending.length;
    },

    drain() {
      const cleared = pending.splice(0).map((j) => ({ taskId: j.taskId, query: j.title || j.query || '', chatId: j.chatId || '' }));
      persist();
      return { ok: true, cleared };
    },

    dispose() {
      stopped = true;
    },
  };
}
