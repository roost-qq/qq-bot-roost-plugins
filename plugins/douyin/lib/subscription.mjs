/**
 * 订阅中心（S4b）：抖音分享接入宿主 `/v1/subscriptions/*`。
 *
 * 契约（宿主 dsh-roost）：
 *   GET  /v1/whoami                 看令牌 scopes（要有 subscriptions:write）
 *   POST /v1/subscriptions/register 注册本扩展的来源（origin 别名 owner 由宿主解析）
 *   POST /v1/subscriptions/publish  投递一条播报（中心原文直发，只认 content.text）
 *   POST /v1/subscriptions/unregister 注销来源（幂等）
 *
 * 设计要点：
 *   · 插件侧永远只写 `{ type: 'private', id: 'owner' }` 这种别名，不碰真实 openid；
 *     注册后看宿主回显的 origins —— `id` 仍是 `'owner'` 说明宿主不支持别名，判失败。
 *   · 默认关闭（useSubscriptionCenter=false）时旧链路一行不变；开启且自检成功后，
 *     `douyin:share:*` 只走中心 publish，失败也不回落旧路径（避免双发）。
 *   · 所有网络调用都 try/catch + AbortSignal.timeout，失败返回 `{ ok:false, status?, why? }`，不抛。
 *   · 不跨插件 import：这里的纯函数是本插件专用的一份，与 bili 各自维护并用测试钉住。
 */

/** 来源 id（宿主正则 ^[a-z][a-z0-9_-]{1,47}$，不能带冒号）。 */
export const SOURCE_ID = 'douyin';

export const SOURCE_NAME = '抖音分享';

export const EMPTY_HINT = '还没开 QQ 分享：到「刷抖音」设置里把「分享到」设为 QQ 或两边都发';

export const FEATURE = Object.freeze({
  id: 'share',
  name: '刷到值得分享的视频',
  identity: 'douyin:share',
  description: '刷抖音时决定分享给主人的视频（她的话 + 链接）',
});

const SOURCE_RE = /^[a-z][a-z0-9_-]{1,47}$/;
const REQ_SCOPE = 'subscriptions:write';

/** 与 `lib/site.mjs` 的 videoLink 同形；这里独立复制一份，避免 subscription 反向依赖站点模块。 */
export function videoLinkOf(awemeId) {
  return `https://www.douyin.com/video/${String(awemeId ?? '').trim()}`;
}

/**
 * 这个配置下订阅中心应把播报发去哪里。
 *
 * 入参是 `readConfig()` 的完整返回（顶层 `ownerQQ` / 可选 `qqSide` + 嵌套 `douyin.shareTo`），
 * 也兼容只写 `{ qqSide, douyin:{ shareTo } }` 的等价精简对象。
 * 只有 QQ 侧开着且分享目标包含 QQ（qq / both）才有一个 owner 来源；否则没有目标。
 */
export function buildOrigins(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const shareTo = c.douyin && c.douyin.shareTo;
  const qqSide = c.qqSide === undefined ? true : c.qqSide !== false;
  /** readConfig 在 qqSide 关掉时把 ownerQQ 派生成空串；精简入参可能没给 ownerQQ，视为不拦。 */
  const qqKnown = c.ownerQQ === undefined || Boolean(c.ownerQQ);
  if (qqSide && qqKnown && (shareTo === 'qq' || shareTo === 'both')) {
    return [{ type: 'private', id: 'owner' }];
  }
  return [];
}

/**
 * 中心播报的 notice 体（feature / key / content / source）。
 *
 * `content.text` 只认文本：她的话 + 视频链接。调用方可能直接传 `text2`
 *（她的话+链接，旧 QQ 文本口径），也可能只传她的话：已有链接就不重复拼，
 * 没有就补一行链接；总长截到 1500（宿主 MAX_OUTBOUND_TEXT）。
 */
export function buildShareNotice({ awemeId, text } = {}) {
  const id = String(awemeId ?? '').trim();
  const link = videoLinkOf(id);
  const said = String(text ?? '').replace(/\s+$/, '');
  let body;
  if (!said) body = link;
  else if (said.includes(link)) body = said;
  else body = `${said}\n${link}`;
  return {
    feature: FEATURE.id,
    key: `douyin:share:${id}`,
    content: { text: body.slice(0, 1500) },
    source: { type: 'private', id: 'owner' },
  };
}

/**
 * 注册回显自检：宿主必须把 `owner` 别名（以及平台五元组）补成真实会话。
 *
 * 支持传 `createSubscriptionCenter().register()` 的返回（`.source`）或宿主原始响应
 *（`.data.source` / `.source`）。任何一条回显 origin 的 `id` 仍是 `owner` / `recent`
 * 占位，或缺 `platform/botId/selfId`，都视为宿主不支持别名解析 → false。
 */
export function echoOriginsResolved(resp, want = []) {
  const bag = resp && typeof resp === 'object' ? resp : null;
  const src = !bag ? null
    : (bag.source
      || (bag.data && bag.data.source)
      || (bag.data && Array.isArray(bag.data.features) ? bag.data : null)
      || (Array.isArray(bag.features) ? bag : null));
  const features = src && Array.isArray(src.features) ? src.features : [];
  const feat = features.find((f) => f && f.id === FEATURE.id) || features[0];
  const origins = feat && Array.isArray(feat.origins) ? feat.origins : [];
  if (!Array.isArray(want) || want.length === 0) return false;
  if (origins.length < want.length) return false;
  const good = (o) => Boolean(o) && typeof o === 'object'
    && ['private', 'group', 'channel'].includes(o.type)
    && typeof o.id === 'string' && o.id.trim() !== ''
    && o.id !== 'owner' && o.id !== 'recent'
    && ['platform', 'botId', 'selfId'].every((k) => typeof o[k] === 'string' && o[k].trim() !== '');
  if (!origins.every(good)) return false;
  return want.every((w) => origins.some((o) => o.type === w.type));
}

/**
 * 宿主 `/v1/subscriptions/*` 的薄客户端。
 *
 * @param {object} env 默认 process.env（ROOST_API_URL 已含 /v1）
 * @param {{fetchImpl?: Function, timeoutMs?: number}} [opts]
 */
export function createSubscriptionCenter(env = process.env, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const base = String(env && env.ROOST_API_URL ? env.ROOST_API_URL : '').replace(/\/+$/, '');
  const token = String(env && env.ROOST_API_TOKEN ? env.ROOST_API_TOKEN : '');
  const available = Boolean(base && token);

  async function request(path, { method = 'POST', body } = {}) {
    if (!available) return { ok: false, why: '没有 ROOST_API_URL / ROOST_API_TOKEN（手动跑扩展时正常）' };
    try {
      const init = {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const r = await fetchImpl(`${base}${path}`, init);
      const j = await r.json().catch(() => null);
      if (!r.ok) {
        const why = String((j && (j.message || j.why || j.error)) || `HTTP ${r.status}`).slice(0, 200);
        return { ok: false, status: r.status, why };
      }
      if (!j || typeof j !== 'object') return { ok: false, status: r.status, why: '宿主返回的不是 JSON' };
      if (j.ok === false) {
        return {
          ok: false,
          status: r.status,
          error: String(j.error || ''),
          why: String(j.message || j.why || '宿主返回 ok:false').slice(0, 200),
        };
      }
      return { ok: true, status: r.status, data: j };
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e).slice(0, 200) };
    }
  }

  return {
    available,

    /** GET /v1/whoami → { ok, status, id, name, extId, scopes } */
    async whoami() {
      const r = await request('/whoami', { method: 'GET' });
      if (!r.ok) return r;
      const d = r.data || {};
      return {
        ok: true,
        status: r.status,
        id: String(d.id || ''),
        name: String(d.name || ''),
        extId: String(d.extId || ''),
        scopes: Array.isArray(d.scopes) ? d.scopes.map(String) : [],
        data: d,
      };
    },

    /** POST /v1/subscriptions/register → { ok, status, updated, source } */
    async register(input = {}) {
      const r = await request('/subscriptions/register', { body: input });
      if (!r.ok) return r;
      return {
        ok: true,
        status: r.status,
        updated: Boolean(r.data && r.data.updated),
        source: (r.data && r.data.source) || null,
        data: r.data,
      };
    },

    /** POST /v1/subscriptions/publish → { ok, status, receipts }；HTTP 200 但宿主投递 false 时 ok:false。 */
    async publish({ source, notice } = {}) {
      const r = await request('/subscriptions/publish', { body: { source, notice } });
      if (!r.ok) return r;
      const d = r.data || {};
      return {
        ok: d.ok === true,
        status: r.status,
        receipts: Array.isArray(d.receipts) ? d.receipts : [],
        data: d,
      };
    },

    /** POST /v1/subscriptions/unregister（幂等） */
    async unregister(id) {
      const r = await request('/subscriptions/unregister', { body: { id } });
      if (!r.ok) return r;
      return { ok: true, status: r.status, data: r.data };
    },
  };
}

function warnOf(log) {
  return (msg) => {
    try {
      if (typeof log === 'function') log(`警告：${msg}`);
      else if (log && typeof log.warn === 'function') log.warn(msg);
    } catch { /* 日志失败不影响业务 */ }
  };
}

function infoOf(log) {
  return (msg) => {
    try {
      if (typeof log === 'function') log(msg);
      else if (log && typeof log.info === 'function') log.info(msg);
    } catch { /* 日志失败不影响业务 */ }
  };
}

/**
 * 订阅中心状态机：off / unavailable / active。
 *
 * 状态只在开关打开、令牌带 subscriptions:write、非试运行、有 QQ 分享目标、
 * 且注册回显已解析别名时才进入 active；active 后同一个事件只 publish，
 * 失败也不回退旧路径。状态变化才 warn 一次，避免每分钟刷日志。
 *
 * @param {{getConfig: Function, center: object, log?: any}} deps
 */
export function createCenterRunner({ getConfig, center, log } = {}) {
  const warn = warnOf(log);
  const info = infoOf(log);
  let state = 'off';
  let lastError = '';
  let lastOk = null;
  let sig = '';
  let registered = false;
  let inflight = null;

  function setState(next, why = '') {
    const prev = state;
    state = next;
    if (next === 'active' || next === 'off') lastError = '';
    else lastError = why;
    if (prev === next) return state;
    if (next === 'unavailable') warn(`订阅中心不可用，改走旧消息通道：${why || '未知原因'}`);
    else if (next === 'active') info(`订阅中心已启用：来源 ${SOURCE_ID} 已注册`);
    else info('订阅中心已关闭');
    return state;
  }

  async function runSelfCheck(force) {
    const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {};
    if (cfg.useSubscriptionCenter !== true) {
      if (registered) {
        registered = false;
        sig = '';
        try { await center?.unregister?.(SOURCE_ID); } catch { /* best-effort */ }
      }
      return setState('off');
    }
    const origins = buildOrigins(cfg);
    const wantSig = JSON.stringify(origins);
    if (!force && state === 'active' && registered && sig === wantSig) return state;

    if (!center || center.available !== true) {
      return setState('unavailable', '没有 ROOST_API_URL / ROOST_API_TOKEN');
    }

    let who;
    try { who = await center.whoami(); } catch (e) { who = { ok: false, why: e && e.message }; }
    if (!who || who.ok !== true) {
      return setState('unavailable', `whoami 失败：${(who && (who.why || who.status)) || '未知原因'}`);
    }
    const scopes = Array.isArray(who.scopes) ? who.scopes : [];
    if (!scopes.includes(REQ_SCOPE)) {
      return setState('unavailable', `令牌缺少 ${REQ_SCOPE}（升级后在 DSH 面板重新确认一次即可）`);
    }
    if (cfg.dryRun === true) return setState('unavailable', '试运行中不往订阅中心投递');
    if (origins.length === 0) return setState('unavailable', '还没开 QQ 分享：「分享到」不是 qq / both，或 QQ 侧关着');

    const body = {
      id: SOURCE_ID,
      name: SOURCE_NAME,
      emptyHint: EMPTY_HINT,
      features: [{ ...FEATURE, origins }],
    };
    let res;
    try { res = await center.register(body); } catch (e) { res = { ok: false, why: e && e.message }; }
    if (!res || res.ok !== true) {
      return setState('unavailable', `注册订阅来源失败：${(res && (res.why || res.status)) || '未知原因'}`);
    }
    registered = true;
    if (!echoOriginsResolved(res, origins)) {
      sig = '';
      return setState('unavailable', '宿主未解析来源别名（回显 origin.id 仍是占位 owner），请升级宿主');
    }
    sig = wantSig;
    return setState('active');
  }

  function selfCheck(options = {}) {
    const force = options === true || Boolean(options && options.force);
    if (inflight) {
      if (!force) return inflight;
      return inflight.then(() => selfCheck({ force: true }));
    }
    inflight = runSelfCheck(force).finally(() => { inflight = null; });
    return inflight;
  }

  async function reRegister() {
    const st = await selfCheck({ force: true });
    return st === 'active';
  }

  async function publishShare(input = {}) {
    const notice = buildShareNotice(input);
    let res;
    try {
      res = await center.publish({ source: SOURCE_ID, notice });
    } catch (e) {
      res = { ok: false, why: String((e && e.message) || e).slice(0, 200) };
    }
    if (!res || typeof res !== 'object') res = { ok: false, why: '订阅中心无响应' };
    lastOk = res.ok === true;
    lastError = lastOk ? '' : String(res.why || (res.status ? `HTTP ${res.status}` : '订阅中心未确认发出')).slice(0, 200);
    return res;
  }

  return {
    state: () => state,
    lastError: () => lastError,
    lastOk: () => lastOk,
    selfCheck,
    reRegister,
    publishShare,
  };
}

/** 来源/feature 契约自检（供测试或诊断使用）。 */
export function isSourceMetaValid() {
  return SOURCE_RE.test(SOURCE_ID)
    && SOURCE_NAME.length <= 80
    && EMPTY_HINT.length <= 200
    && FEATURE.name.length <= 80
    && FEATURE.identity.length <= 120
    && FEATURE.description.length <= 500;
}
