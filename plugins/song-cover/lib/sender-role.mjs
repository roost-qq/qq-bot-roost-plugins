/**
 * S34：查发送者权限档位（宿主 `POST /v1/roost.call` → 框架 `roles.resolve`）
 * ==========================================================================
 * 扩展拿不到发送者等级，只能由宿主代转（scope `message:write`，复用已有权限）。
 * 框架等级数字越小越高：0 主人 / 1 管理员 / 2 群管 / 3 助手 / ≥4 普通成员（9999 无权限）。
 * 缺凭据 / 消息里没发送者 / 请求失败一律 `ok:false`（调用方 fail-closed）。
 */

const CHAT_KINDS = new Set(['group', 'c2c', 'guild', 'dm']);

/** 非 null 对象原样返回，否则空对象。 */
function objOf(v) {
  if (!v) return {};
  if (typeof v !== 'object') return {};
  return v;
}

/** 取字符串值；不是字符串返回空串。 */
function strOf(v) {
  return typeof v === 'string' ? v : '';
}

/** 取两个值里第一个非空字符串（如 groupId 退回 chatId）。 */
function firstOf(a, b) {
  return String(a || b || '');
}

/** 聊天类型归一到框架 isChatKind 认的四种；认不出按 c2c。 */
function kindOf(chat) {
  const raw = String(chat.kind || '').trim().toLowerCase();
  return CHAT_KINDS.has(raw) ? raw : 'c2c';
}

/** 取 msg.sender 里的用户标识（openid 优先，退回 id）；没有返回空串。 */
function senderIdOf(msg) {
  const sender = objOf(objOf(msg).sender);
  return String(sender.openid || sender.id || '').trim();
}

/** 发送者信息 → roles.resolve 参数（缺 openid 返回 null）。 */
function senderParams(msg) {
  const userId = senderIdOf(msg);
  if (!userId) return null;
  const chat = objOf(objOf(msg).chat);
  return {
    userId,
    kind: kindOf(chat),
    chatId: String(chat.chatId || ''),
    groupId: firstOf(chat.groupId, chat.chatId),
    guildId: String(chat.guildId || ''),
    channelId: String(chat.channelId || ''),
  };
}

/** 读响应 JSON；失败返回 null。 */
async function readJson(r) {
  try { return await r.json(); } catch { return null; }
}

/** 从宿主响应里取 roles.resolve 的 data；不合法返回 null。 */
function dataOf(body) {
  if (!body || body.ok !== true) return null;
  const data = body.data;
  if (!data || typeof data !== 'object') return null;
  return data;
}

/** 发一次 roost.call 并解出 roles.resolve 的 data；失败返回 { ok:false, why }。 */
async function callRolesResolve({ base, bearer, params, call, timeoutMs }) {
  const r = await call(`${base}/roost.call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ method: 'roles.resolve', params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r) return { ok: false, why: '宿主没有响应' };
  if (r.status !== 200) return { ok: false, why: `宿主返回 HTTP ${r.status}` };
  const data = dataOf(await readJson(r));
  if (!data) return { ok: false, why: '宿主没有返回权限数据' };
  return { ok: true, data };
}

/** 把 roles.resolve 的 data 整理成统一结果。 */
function resultOf(data) {
  return { ok: true, bucket: strOf(data.bucket), level: data.level, role: strOf(data.role) };
}

/** 取宿主凭据（URL 去尾斜杠 + token）；缺任一返回 null。 */
function credsOf(apiUrl, token) {
  const base = String(apiUrl || '').trim().replace(/\/+$/, '');
  const bearer = String(token || '').trim();
  if (!base) return null;
  if (!bearer) return null;
  return { base, bearer };
}

/**
 * 查发送者权限档位，返回 `{ ok, bucket, level, role, why? }`。
 * @param {{ apiUrl?: string, token?: string, msg?: any, fetchImpl?: Function, timeoutMs?: number }} opts
 */
export async function resolveSender({ apiUrl = '', token = '', msg, fetchImpl = fetch, timeoutMs = 3000 } = {}) {
  const creds = credsOf(apiUrl, token);
  if (!creds) return { ok: false, why: '没有宿主凭据' };
  const params = senderParams(msg);
  if (!params) return { ok: false, why: '消息里没有发送者 openid' };
  const call = fetchImpl || fetch;
  try {
    const res = await callRolesResolve({ base: creds.base, bearer: creds.bearer, params, call, timeoutMs });
    if (!res.ok) return { ok: false, why: res.why };
    return resultOf(res.data);
  } catch (e) {
    const msgText = e && e.message ? e.message : '请求宿主失败';
    return { ok: false, why: String(msgText).slice(0, 120) };
  }
}
