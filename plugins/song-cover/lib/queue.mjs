/**
 * 串行队列（S05 实现）
 * ====================
 * createQueue(opts) -> { push, status, length, drain, dispose }
 * 设计：单进程串行，最多 5 首；current 记 { taskId, title, chatId, stage, startedAt }；
 * 结束 finally 释放工作目录（keepWork 保留调试）。本文件是桩：
 * 除 length()/dispose() 外，方法一律返回 { ok:false, message:'S05 实现中' }。
 */

const NOT_READY = Object.freeze({ ok: false, message: 'S05 实现中' });

export function createQueue(opts) {
  return {
    push(job) { return { ...NOT_READY }; },
    status() { return { ...NOT_READY }; },
    length() { return 0; },
    drain() { return { ...NOT_READY }; },
    dispose() { /* 无资源可释放 */ },
  };
}
