/**
 * 流水线编排（S05 实现）
 * ======================
 * 形状见 lib/CONTRACT.md §(c)：
 *   createPipeline(deps) -> {
 *     status, refreshStatus, request, voices, importModels, deleteVoice,
 *     search, account, resend, dispose
 *   }
 * 本文件是桩：除 dispose() 外，方法一律返回 { ok:false, message:'S05 实现中' }。
 */

const NOT_READY = Object.freeze({ ok: false, message: 'S05 实现中' });

export function createPipeline(deps) {
  return {
    status() { return { ...NOT_READY }; },
    async refreshStatus() { return { ...NOT_READY }; },
    async request(input, permitted) { return { ...NOT_READY }; },
    voices() { return { ...NOT_READY }; },
    importModels(filename, buf) { return { ...NOT_READY }; },
    deleteVoice(id, engine) { return { ...NOT_READY }; },
    async search(q) { return { ...NOT_READY }; },
    async account() { return { ...NOT_READY }; },
    async resend(taskId) { return { ...NOT_READY }; },
    dispose() { /* 无资源可释放 */ },
  };
}
