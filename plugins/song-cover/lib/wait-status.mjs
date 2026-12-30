/**
 * S35：MCP 翻唱工具的等待/查询辅助（从 server.mjs 拆出，便于离线测试与保持 server 精简）
 * - statusFor(pipeline, args)：song_status 实现；taskId → task 视图；waitSec → 轮询等待。
 * - waitForTask(pipeline, taskId, waitSec)：等某任务进 history，返回 { done, result? }。
 * - coverResult(pipeline, out, args)：song_cover 入队后按 waitSec 补 done/result。
 * - statusTool(pipeline, params)：把 MCP params.arguments 归一后调 statusFor。
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** waitSec 夹到 0–60 的整数秒。 */
function waitSecondsOf(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(60, Math.max(0, Math.floor(n)));
}

/** 取状态里的历史数组（缺失当空）。 */
function historyOf(status) {
  if (!status) return [];
  return Array.isArray(status.history) ? status.history : [];
}

/** 在历史里找已完成的任务行。 */
function finishedRow(status, taskId) {
  return historyOf(status).find((row) => Boolean(row) && row.taskId === taskId) || null;
}

/** 是否是同一个任务对象。 */
function sameTask(obj, taskId) {
  return Boolean(obj) && obj.taskId === taskId;
}

/** 在排队列表里找某任务项。 */
function queuedOf(status, taskId) {
  if (!status) return null;
  const queue = Array.isArray(status.queue) ? status.queue : [];
  return queue.find((q) => sameTask(q, taskId)) || null;
}

/** 某任务当前状态：done / running / queued / unknown。 */
function taskView(status, taskId) {
  const row = finishedRow(status, taskId);
  if (row) return { state: 'done', ok: Boolean(row.ok), result: row };
  const cur = status ? status.current : null;
  if (sameTask(cur, taskId)) return { state: 'running', current: cur };
  const queued = queuedOf(status, taskId);
  if (queued) return { state: 'queued', pos: queued.pos || 0 };
  return { state: 'unknown' };
}

/** 当前阶段或任务是否发生变化（无 taskId 的等待用）。 */
function movedOn(now, first) {
  const a = now ? now.current : null;
  const b = first ? first.current : null;
  if (!a || !b) return true;
  if (a.taskId !== b.taskId) return true;
  return a.stage !== b.stage;
}

/** 轮询直到 done(st) 为真或超时；返回最后一次状态。 */
async function pollUntil(pl, waitSec, done) {
  const end = Date.now() + waitSec * 1000;
  let st = pl.status();
  while (Date.now() < end) {
    if (done(st)) return st;
    await sleep(250);
    st = pl.status();
  }
  return st;
}

/** 无 taskId 等待时判断是否该返回：任务结束或阶段/任务变了。 */
function doneWaiting(st, first, taskId) {
  if (taskId) return Boolean(finishedRow(st, taskId));
  return movedOn(st, first);
}

/**
 * song_status 工具实现：查状态；waitSec>0 时最多等这么多秒
 * （有 taskId 等到任务进历史，否则等到阶段变化/任务结束）。
 */
export async function statusFor(pl, args = {}) {
  const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
  const waitSec = waitSecondsOf(args.waitSec);
  const first = pl.status();
  let st = first;
  if (waitSec) st = await pollUntil(pl, waitSec, (s) => doneWaiting(s, first, taskId));
  return taskId ? { ...st, task: taskView(st, taskId) } : st;
}

/** 等某任务结束（入历史）最多 waitSec 秒；返回 { done, result? }。 */
export async function waitForTask(pl, taskId, waitSec) {
  const limit = waitSecondsOf(waitSec);
  if (!limit || !taskId) return { done: false };
  const st = await pollUntil(pl, limit, (s) => Boolean(finishedRow(s, taskId)));
  const row = finishedRow(st, taskId);
  if (row) return { done: true, result: row };
  return { done: false };
}

/** song_cover 入队后按 waitSec 等结果（只改返回，不影响入队）。 */
export async function coverResult(pl, out, args) {
  if (!out || !out.ok) return out;
  if (!waitSecondsOf(args.waitSec)) return out;
  const waited = await waitForTask(pl, out.taskId, args.waitSec);
  return { ...out, ...waited };
}

/** song_status 参数归一后查询。 */
export async function statusTool(pl, params) {
  const args = (params && params.arguments) || {};
  return statusFor(pl, args);
}
