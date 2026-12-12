/**
 * 语音条回传（S05 实现）
 * ======================
 * 形状见 lib/CONTRACT.md §(c)：
 *   createDelivery({ apiUrl, token, dataDir }) -> {
 *     sendVoice({ file, scene, target }) -> Promise<{ ok, dryRun?, message? }>
 *   }
 * 真正调用时 POST /v1/send { voice: ... }（S01 已加该字段）。
 * **scene/target 必须先规范化**：qq:group:<id> / group:<id> -> group:<id>，
 * 私聊 -> <openid>；不许把带平台前缀的 chatId 原样传进来（见 CONTRACT.md）。
 * 本文件是桩：sendVoice 返回 { ok:false, message:'S05 实现中' }。
 */

export function createDelivery({ apiUrl, token, dataDir } = {}) {
  return {
    async sendVoice({ file, scene, target } = {}) {
      return { ok: false, message: 'S05 实现中' };
    },
  };
}
