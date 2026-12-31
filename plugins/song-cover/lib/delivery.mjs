/**
 * 语音条回传（S05 实现）
 * ======================
 * 形状见 lib/CONTRACT.md §(c)：
 *   createDelivery({ apiUrl, token, dataDir }) -> {
 *     sendVoice({ file, scene, target }) -> Promise<{ ok, dryRun?, message? }>
 *   }
 * 真正调用时 POST ${apiUrl}/send { target, scene, voice: file }（S01 已加 voice 字段）。
 *
 * **scene/target 必须先规范化**：qq:group:<id> / group:<id> -> group:<id>，
 * qq:c2c:<openid> / 裸 openid -> c2c:<openid>；不许把带平台前缀的 chatId 原样传给
 * /v1/send，否则宿主的 resolveExtTarget 会按私聊处理（CONTRACT.md §4）。
 * normalizeTarget 是纯函数，pipeline 在调 sendVoice 之前也用同一份规则。
 *
 * 试运行 / 总开关：宿主 channel.sendVoice 内部会拦下并回 dryRun:true，
 * 这里原样透传；调用方（pipeline）不得把 dryRun:true 记成发送成功。
 */
const norm = (s) => String(s ?? '').trim();

/** chatId -> { scene, target }。规则与 CONTRACT.md §4 表格逐字一致。 */
export function normalizeTarget(chatId) {
  const s = norm(chatId);
  let m = /^qq:group:(.+)$/.exec(s);
  if (m) return { scene: 'group', target: `group:${m[1]}` };
  m = /^group:(.+)$/.exec(s);
  if (m) return { scene: 'group', target: `group:${m[1]}` };
  m = /^qq:c2c:(.+)$/.exec(s);
  if (m) return { scene: 'c2c', target: m[1] };
  // 裸 openid（也可能是宿主已经规范化过的 c2c 目标）
  return { scene: 'c2c', target: s };
}

/** 组 /v1/send 请求体：基础三字段 + 可选被动回复字段（空值不写键）。 */
function voiceBody({ file, scene, target, msgId, receivedAt, eventId, passive }) {
  const body = {
    target: norm(target),
    scene: scene === 'group' ? 'group' : 'c2c',
    voice: norm(file),
  };
  if (norm(msgId)) body.msgId = norm(msgId);
  if (Number(receivedAt) > 0) body.receivedAt = Number(receivedAt);
  if (norm(eventId)) body.eventId = norm(eventId);
  if (passive === true) body.passive = true;
  return body;
}

export function createDelivery({ apiUrl, token, dataDir } = {}) {
  void dataDir; // 保留签名；文件合法性由宿主 checkExtDataFile 校验，这里不重复拼路径
  const base = norm(apiUrl).replace(/\/+$/, '');
  const bearer = norm(token);

  return {
    async sendVoice({ file, scene, target, msgId, receivedAt, eventId, passive } = {}) {
      if (!base || !bearer) {
        return { ok: false, message: '没有宿主凭据（手动跑时正常）' };
      }
      if (!norm(file) || !norm(target)) {
        return { ok: false, message: '缺语音文件或目标会话，没法发语音条' };
      }
      try {
        const r = await fetch(`${base}/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
          body: JSON.stringify(voiceBody({ file, scene, target, msgId, receivedAt, eventId, passive })),
          signal: AbortSignal.timeout(120_000),
        });
        let body = {};
        try { body = await r.json(); } catch { /* 非 JSON 响应当空对象处理 */ }
        if (!r.ok || body?.ok === false) {
          const why = body?.message || body?.voice?.message || `宿主返回 HTTP ${r.status}`;
          return { ok: false, message: `语音发送失败：${why}` };
        }
        const dryRun = body?.dryRun === true || body?.voice?.dryRun === true;
        const out = { ok: true };
        if (dryRun) out.dryRun = true;
        if (body?.voice?.id) out.id = String(body.voice.id);
        return out;
      } catch (e) {
        return { ok: false, message: `语音回传失败：${(e && e.message) || String(e)}` };
      }
    },
  };
}
