/**
 * S40：/sing 命令入队辅助（从 actions-v5 抽出，避免继续增大 createActions）。
 */

/** 触发消息的被动回复字段（msg.msgId / msg.at）。 */
export function passiveFromMsg(msg) {
  const m = msg && typeof msg === 'object' ? msg : {};
  return { msgId: String(m.msgId || '').trim(), receivedAt: Number(m.at) || 0 };
}

/** 把解析好的点歌参数交给 pipeline 入队，并把结果整理成聊天回复。 */
export async function queueSing(pipeline, parsed, chatId, msg) {
  const r = await pipeline.request({
    song: parsed.song, chatId,
    pitch: parsed.pitch, startSec: parsed.startSec, durationSec: parsed.durationSec,
    ...passiveFromMsg(msg),
  }, true);
  const fallback = r && r.ok ? '已接下，稍等' : '没接下';
  return { reply: String((r && r.message) || fallback) };
}
