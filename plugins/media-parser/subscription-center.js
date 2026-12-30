/**
 * media-parser 订阅中心客户端（订阅中心 S4b 批 4b，0.8.0）。
 *
 * 只经宿主白名单桥 `ctx.ext.call('dsh', 'subscriptions.*', payload)` 工作：
 *   · register / unregister / publish / list 的归属由宿主按 `pluginId` 合成 `fw:<pluginId>`；
 *   · 宿主不可用（旧 DSH / 未接外接桥 / `ctx.ext.available === false` / 注册失败）→
 *     状态为 'unavailable'，调用方回退 `ctx.push`，不抛不崩；
 *   · 只接「单段纯文本」：多段 / 图片 / 文件 / 卡片 / 结构数组返回 null，整条仍走旧路；
 *   · 本模块不直接碰全局，所有依赖（ctx / log）由调用方注入。
 */

export const SOURCE_ID = 'media-parser';
export const HOST_EXT_ID = 'dsh';

const OWNER_ORIGIN = Object.freeze({ type: 'private', id: 'owner' });

export const FEATURES = Object.freeze([
  Object.freeze({
    id: 'bili_dm',
    name: 'B站私信提醒',
    origins: Object.freeze([OWNER_ORIGIN]),
  }),
  Object.freeze({
    id: 'douyin_dm',
    name: '抖音私信提醒',
    origins: Object.freeze([OWNER_ORIGIN]),
  }),
  Object.freeze({
    id: 'xiaoheihe_dm',
    name: '小黑盒私信提醒',
    origins: Object.freeze([OWNER_ORIGIN]),
  }),
  Object.freeze({
    id: 'bili_interaction',
    name: 'B站互动提醒',
    origins: Object.freeze([OWNER_ORIGIN]),
  }),
]);

const FEATURE_IDS = new Set(FEATURES.map((feature) => feature.id));
const SOURCE_TYPES = new Set(['private', 'group', 'channel']);

/**
 * 从投递 body 抽纯文本。
 *   · 字符串 → trim 后非空返回该文本；
 *   · plain object 且只有唯一文本字段（`{ text }` 或 `{ type:'text', text }`）→ 返回 text；
 *   · 其余（多段 / 图片 / 文件 / 卡片 / 结构数组 / null）→ null（不接中心，走 ctx.push）。
 */
export function plainTextOf(body) {
  if (typeof body === 'string') {
    const text = body.trim();
    return text ? text : null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (!keys.includes('text')) return null;
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return null;
  if (keys.length === 1) return text;
  if (keys.length === 2 && keys.includes('type') && body.type === 'text') return text;
  return null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function featuresPayload() {
  return FEATURES.map((feature) => ({
    id: feature.id,
    name: feature.name,
    origins: feature.origins.map((origin) => ({ ...origin })),
  }));
}

function replyOk(reply) {
  if (!isPlainObject(reply) || reply.ok !== true) return false;
  const result = reply.result;
  if (isPlainObject(result) && result.ok === false) return false;
  return true;
}

function errorTextOf(reply) {
  const raw = reply?.error
    ?? reply?.result?.message
    ?? reply?.result?.error
    ?? 'unknown';
  return String(raw).slice(0, 200);
}

/** list 失败文案：去换行/控制符、遮罩常见密钥样式、截断 200，绝不抛。 */
function safeListError(raw) {
  let text = String(raw ?? 'unknown')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  text = text.replace(/\b(token|secret|password|passwd|authorization|cookie|api[_-]?key|key)\b\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
  if (!text) text = 'unknown';
  return text.slice(0, 200);
}

function listText(value, max = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

/**
 * 宿主 `subscriptions.list` 回执的只读白名单提取。
 * 宿主返回 `{ ok, room?, sources:[{ id, name?, features:[{id,name,...}], targets, reports }] }`；
 * 这里只保留展示所需的结构字段（id / name / feature id+name / 目标数），
 * `reports`、正文、未知键一律丢弃，不原样透传。
 */
function sanitizeListResult(result) {
  const sourceRows = Array.isArray(result?.sources) ? result.sources
    : Array.isArray(result?.rows) ? result.rows
      : Array.isArray(result?.items) ? result.items
        : [];
  const rows = [];
  for (const raw of sourceRows) {
    if (!isPlainObject(raw)) continue;
    const id = listText(raw.id, 80);
    if (!id) continue;
    const features = [];
    if (Array.isArray(raw.features)) {
      for (const feature of raw.features) {
        if (!isPlainObject(feature)) continue;
        const featureId = listText(feature.id, 64);
        if (!featureId) continue;
        features.push({ id: featureId, name: listText(feature.name, 80) });
        if (features.length >= 32) break;
      }
    }
    const targets = Array.isArray(raw.targets) ? raw.targets : [];
    const targetCount = targets.filter((target) => typeof target === 'string' && target.length > 0).length;
    rows.push({ id, name: listText(raw.name, 80), features, targetCount });
    if (rows.length >= 20) break;
  }
  const declared = Number(result?.total ?? result?.count);
  const total = Number.isFinite(declared) && declared >= 0 ? Math.floor(declared) : rows.length;
  return { rows, total };
}

export function createSubscriptionCenter({
  ctx,
  pluginId = SOURCE_ID,
  log = () => {},
} = {}) {
  let status = 'off';
  let attempted = false;
  let attemptedAvailable = false;
  let registered = false;
  let failureLogged = false;
  let listFailureLogged = false;
  let disposed = false;

  const say = (message) => {
    try { log(message); } catch { /* 日志失败不影响状态机 */ }
  };
  const logFailure = (message) => {
    if (failureLogged) return;
    failureLogged = true;
    say(message);
  };
  const extAvailable = () => {
    try { return Boolean(ctx?.ext?.available); } catch { return false; }
  };
  const callHost = async (action, payload) => {
    const ext = ctx?.ext;
    if (!ext || typeof ext.call !== 'function') {
      throw new Error('宿主扩展桥不可用');
    }
    return await ext.call(HOST_EXT_ID, action, payload);
  };

  async function register() {
    if (!extAvailable()) {
      status = 'unavailable';
      registered = false;
      return false;
    }
    try {
      const reply = await callHost('subscriptions.register', {
        pluginId,
        body: {
          id: pluginId,
          name: '媒体解析通知',
          features: featuresPayload(),
        },
      });
      if (replyOk(reply)) {
        status = 'active';
        registered = true;
        failureLogged = false;
        return true;
      }
      status = 'unavailable';
      registered = false;
      logFailure(`注册失败：${errorTextOf(reply)}`);
      return false;
    } catch (error) {
      status = 'unavailable';
      registered = false;
      logFailure(`注册异常：${String(error?.message || error || 'unknown').slice(0, 200)}`);
      return false;
    }
  }

  async function configure(enabled) {
    const want = enabled === true;
    if (disposed) {
      status = 'off';
      return status;
    }
    if (!want) {
      attempted = false;
      attemptedAvailable = false;
      failureLogged = false;
      const wasRegistered = registered || status === 'active';
      status = 'off';
      registered = false;
      if (wasRegistered) {
        try {
          await callHost('subscriptions.unregister', {
            pluginId,
            body: { id: pluginId },
          });
        } catch { /* 关闭开关时注销失败可忽略 */ }
      }
      return status;
    }
    if (attempted && (status === 'active' || status === 'unavailable')) {
      const nowAvailable = extAvailable();
      const canRetry = status === 'unavailable' && nowAvailable && !attemptedAvailable;
      if (!canRetry) return status;
    }
    attempted = true;
    attemptedAvailable = extAvailable();
    if (!extAvailable()) {
      status = 'unavailable';
      registered = false;
      logFailure('宿主扩展桥不可用');
      return status;
    }
    await register();
    return status;
  }

  function wantsPublish({ body, singleSegment } = {}) {
    return status === 'active'
      && singleSegment === true
      && plainTextOf(body) !== null;
  }

  async function publish({ feature, key, text, source } = {}) {
    if (status !== 'active') return { ok: false, attempted: false, error: 'inactive' };
    if (!FEATURE_IDS.has(feature)) return { ok: false, attempted: false, error: 'unknown_feature' };
    const noticeKey = typeof key === 'string' ? key.trim() : '';
    if (!noticeKey) return { ok: false, attempted: false, error: 'empty_key' };
    const contentText = typeof text === 'string' ? text.trim() : '';
    if (!contentText) return { ok: false, attempted: false, error: 'empty_text' };
    const srcType = isPlainObject(source) && SOURCE_TYPES.has(source.type) ? source.type : '';
    const srcId = isPlainObject(source) && typeof source.id === 'string' ? source.id.trim() : '';
    if (!srcType || !srcId) return { ok: false, attempted: false, error: 'bad_source' };
    try {
      const reply = await callHost('subscriptions.publish', {
        pluginId,
        body: {
          source: pluginId,
          notice: {
            feature,
            key: noticeKey,
            content: { text: contentText },
            source: { type: srcType, id: srcId },
          },
        },
      });
      if (replyOk(reply)) return { ok: true, attempted: true };
      return { ok: false, attempted: true, error: errorTextOf(reply) };
    } catch (error) {
      return {
        ok: false,
        attempted: true,
        error: String(error?.message || error || 'publish_failed').slice(0, 200),
      };
    }
  }

  /**
   * 只读查询当前登记项（`subscriptions.list` 白名单动作）。
   *   · query 必须是 plain object（缺省 {}），否则 bad-params 且零调用；
   *   · 未启用 / 宿主不可用 → inactive / unavailable 且零调用；
   *   · 失败或抛错不抛、截断 ≤200 且只记一次日志；不改变状态机、不写盘、不重试。
   */
  async function list(query = {}) {
    if (!isPlainObject(query)) return { ok: false, attempted: false, error: 'bad-params' };
    if (status === 'unavailable') return { ok: false, attempted: false, error: 'unavailable' };
    if (status !== 'active') return { ok: false, attempted: false, error: 'inactive' };
    if (!extAvailable()) return { ok: false, attempted: false, error: 'unavailable' };
    try {
      const reply = await callHost('subscriptions.list', { pluginId, query });
      if (replyOk(reply)) {
        listFailureLogged = false;
        return { ok: true, attempted: true, data: sanitizeListResult(reply.result) };
      }
      const error = safeListError(errorTextOf(reply));
      if (!listFailureLogged) {
        listFailureLogged = true;
        say(`订阅明细读取失败：${error}`);
      }
      return { ok: false, attempted: true, error };
    } catch (error) {
      const safe = safeListError(error?.message || error || 'list_failed');
      if (!listFailureLogged) {
        listFailureLogged = true;
        say(`订阅明细读取异常：${safe}`);
      }
      return { ok: false, attempted: true, error: safe };
    }
  }

  async function dispose() {
    disposed = true;
    const wasRegistered = registered || status === 'active';
    status = 'off';
    attempted = false;
    attemptedAvailable = false;
    failureLogged = false;
    registered = false;
    if (!wasRegistered) return;
    try {
      await callHost('subscriptions.unregister', {
        pluginId,
        body: { id: pluginId },
      });
    } catch { /* 停用时注销失败可忽略 */ }
  }

  return {
    pluginId,
    features: FEATURES,
    get status() { return status; },
    configure,
    register,
    list,
    publish,
    wantsPublish,
    dispose,
  };
}

/**
 * 订阅中心实例按宿主 ctx 绑定（WeakMap，不改宿主对象、不建全局单例）。
 * index.js 在构造各 delivery 之前绑定一次；delivery 的 `center` 参数缺省时据此解析，
 * 未绑定（例如既有单测直接构造 delivery）时解析为 null，行为与旧实现一致。
 */
const CENTER_BY_CONTEXT = new WeakMap();

export function bindSubscriptionCenter(ctx, center) {
  if (ctx && (typeof ctx === 'object' || typeof ctx === 'function')) {
    CENTER_BY_CONTEXT.set(ctx, center || null);
  }
  return center;
}

export function resolveSubscriptionCenter(center, ctx) {
  if (center) return center;
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return null;
  return CENTER_BY_CONTEXT.get(ctx) || null;
}

/**
 * 管理页只读状态摘要（不改状态机、不抛）：
 *   off → 未启用；unavailable → 宿主不支持；active → list() 取计数，
 *   失败降级为「已接入（明细不可用）」。
 */
export async function describeSubscriptionCenter(center) {
  const current = center?.status || 'off';
  if (current === 'off') return { ok: true, status: 'off', label: '未启用' };
  if (current !== 'active') return { ok: true, status: 'unavailable', label: '宿主不支持' };
  let result = null;
  try { result = await center.list(); } catch { result = null; }
  if (result && result.ok === true) {
    const total = Number.isInteger(result.data?.total) ? result.data.total : 0;
    return { ok: true, status: 'active', label: `已接入 ${total} 项`, total };
  }
  return { ok: true, status: 'active', label: '已接入（明细不可用）' };
}
