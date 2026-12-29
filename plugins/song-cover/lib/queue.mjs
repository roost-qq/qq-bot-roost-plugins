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
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson, ensureDir, pathsOf } from './store.mjs';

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
