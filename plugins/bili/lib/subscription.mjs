/**
 * 订阅中心接入（0.12.0）
 * ======================
 *
 * 宿主 `/v1/subscriptions/*` 是「原文直发」通道：扩展注册一个来源（feature +
 * origins），之后每条事件 `publish` 一段纯文本，由宿主按 origins 展开出的
 * 会话直接发出去。没有模型措辞、没有审批、没有免打扰、没有每日额度——
 * 只有 `pushDailyLimit` 仍由插件侧自己计数（见 `push.mjs`）。
 *
 * 所以这里**默认关**（`cfg.useSubscriptionCenter === false`）：关着时本模块
 * 不被调用，行为与 0.11.x 逐字节一致。开着时启动 / 配置变化做一次自检：
 *
 *   off         开关关着（非 active；曾注册过则顺手注销）
 *   unavailable 没令牌 / 没 scope / 开着审批 / 没目标 / 注册失败 / 旧宿主不认别名
 *   active      已注册且宿主回显的 origins 已解析成真实会话
 *
 * 只有 `active` 才走 publish；`publish` 失败（含 403）**绝不回落**旧素材通道：
 * 403 时重新注册后同 key 重试 1 次，仍失败就把这条记进 errors 丢掉。回旧路
 * 只发生在自检阶段（能力不可用），避免「中心其实发出去了 + 旧路又发一次」。
 *
 * `ROOST_API_URL` 已经带 `/v1`（见 `lib/proactive.mjs` 注释），路径只拼
 * `/whoami`、`/subscriptions/...`，别再加 `/v1`。
 */

import process from 'node:process';

export const BILI_SOURCE_ID = 'bili';
export const BILI_FEATURE_ID = 'feed';
export const REQUIRED_SCOPE = 'subscriptions:write';

const SOURCE_NAME = 'B 站刷视频';
const SOURCE_EMPTY_HINT = '还没开推送：到「刷 B 站」设置里打开「推给主人 / 推到群」';
const FEATURE_NAME = '刷到好视频';
const FEATURE_IDENTITY = 'bili:feed';
const FEATURE_DESCRIPTION = '定时刷 B 站挑中的高播放视频（标题、UP、播放量、链接）';
const NO_CLIENT_WHY = '没有令牌或地址';

const linkOf = (bvid) => `https://www.bilibili.com/video/${bvid}`;

/** 与 `push.mjs` 同口径（不 import 它，免得 push ↔ subscription 成环） */
const playText = (n) => {
  const v = Number(n) || 0;
  return v >= 10000 ? `${(v / 10000).toFixed(1)} 万` : String(v);
};

/**
 * 由插件配置生成要注册的 origins（顺序：先私聊后群；按 `type|id` 去重；最多 200）。
 *
 * - `pushOwner` → `{ type:'private', id:'owner' }`（别名，宿主解析成主人私聊）
 * - `pushGroup` 且 `pushGroupTarget` 非空：
 *     `recent` / `group:recent` → `{ type:'group', id:'recent' }`（别名，宿主解析成
 *     最近说话且有 `group_push` 授权的群）；`group:<id>` 先剥前缀；否则具体 chatId
 * - 都没开 / 没选群 → `[]`（调用方据此判 unavailable，不注册空来源）
 *
 * 注意 `pushApproval === true` 的互斥**不在这里判**：由 `createCenterRunner` 在
 * 自检阶段整体判 unavailable（审批语义只能走旧通道）。
 */
export function buildOrigins(cfg = {}) {
  const out = [];
  const seen = new Set();
  const add = (o) => {
    const k = `${o.type}|${o.id}`;
    if (seen.has(k)) return;
    seen.add(k);
    if (out.length < 200) out.push(o);
  };
  if (cfg?.pushOwner) add({ type: 'private', id: 'owner' });
  if (cfg?.pushGroup) {
    let to = String(cfg?.pushGroupTarget || '').trim();
    if (to.startsWith('group:')) to = to.slice('group:'.length).trim();
    if (to === 'recent') add({ type: 'group', id: 'recent' });
    else if (to) add({ type: 'group', id: to });
  }
  return out;
}

/**
 * 一条视频 → 订阅中心 `notice`（纯文本；`content` 里只有 `text` 会被宿主发出）。
 *
 * 文案固定模板（中心不跑模型措辞）：
 *   【B站】《标题》
 *   UP：作者 · 播放 50.0 万 · 分区
 *   https://www.bilibili.com/video/BV...
 *
 * 不带 `<<card:>>` / `<<image-alone:>>` / 封面说明 / 简介——那些是旧素材通道给
 * 模型看的，原文直发时发不出去（宿主 `send` 只读 `content.text`）。
 * `notice.source` 只是来源标注、不参与路由；定时事件没有真实触发会话，统一
 * 填 `{ type:'private', id:'owner' }` 占位（宿主按别名解析成合法会话）。
 */
export function buildNotice(v = {}) {
  const title = String(v?.title ?? '').slice(0, 60);
  const author = String(v?.author ?? '').slice(0, 30);
  const tname = String(v?.tname ?? '').slice(0, 12);
  const bits = [
    author ? `UP：${author}` : '',
    `播放 ${playText(v?.play)}`,
    tname,
  ].filter(Boolean);
  const text = [
    `【B站】《${title}》`,
    bits.join(' · '),
    linkOf(String(v?.bvid ?? '')),
  ].join('\n').slice(0, 1500);
  return {
    feature: BILI_FEATURE_ID,
    key: String(v?.bvid ?? ''),
    content: { text },
    source: { type: 'private', id: 'owner' },
  };
}

/**
 * 自检宿主有没有把 origins 里的别名解析成真实会话。
 *
 * 旧宿主（批 1 之前）也认 `{type,id}`，但会把 `owner` / `recent` 当成字面 id
 * 原样回显（甚至原样存进 hub）——那样 publish 只会发给一个叫 `owner` 的假会话。
 * 所以拿 register 响应里**回显的** `source.features[*].origins` 逐条核对：
 *
 * - 想要 `{type:'private', id:'owner'}` → 回显里要有 `type === 'private'` 且 id
 *   非空且 **不是** `owner` 的项；
 * - 想要 `{type:'group', id:'recent'}` → 回显里要有 `type === 'group'` 且 id
 *   非空且 **不是** `recent` 的项；
 * - 其它具体 `{type,id}`（如真实群 chatId）→ 回显里要有同 `type` 且 id 相同的项；
 * - `want` 为空 → 没有目标可发，按不通过处理（`ok:false`）。
 *
 * @returns {{ ok: boolean, unresolved: Array<{type:string,id:string}> }}
 */
export function echoOriginsResolved(resp, want) {
  const feats = Array.isArray(resp?.data?.source?.features) ? resp.data.source.features : [];
  const f = feats.find((x) => x && x.id === BILI_FEATURE_ID) || feats[0];
  const echoed = Array.isArray(f?.origins) ? f.origins.filter((o) => o && typeof o === 'object') : [];
  const wants = [];
  for (const w of Array.isArray(want) ? want : []) {
    if (!w || typeof w !== 'object') continue;
    const type = String(w.type ?? '');
    const id = String(w.id ?? '').trim();
    const alias = type === 'private' && id === 'owner' ? 'owner'
      : type === 'group' && id === 'recent' ? 'recent' : '';
    wants.push({ type, id, alias, ok: false });
  }
  /** 回显项只能用一次：先让具体目标（真实 chatId）认领，再让别名认领剩下的 */
  const used = new Set();
  const idOf = (o) => String(o?.id ?? '').trim();
  for (const want of wants) {
    if (want.alias) continue;
    const i = echoed.findIndex((o, idx) => !used.has(idx) && o?.type === want.type && idOf(o) === want.id);
    if (i >= 0) { used.add(i); want.ok = true; }
  }
  for (const want of wants) {
    if (!want.alias || want.ok) continue;
    const i = echoed.findIndex((o, idx) => {
      if (used.has(idx) || o?.type !== want.type) return false;
      const oid = idOf(o);
      return oid !== '' && oid !== want.alias;
    });
    if (i >= 0) { used.add(i); want.ok = true; }
  }
  const unresolved = wants.filter((w) => !w.ok).map((w) => ({ type: w.type, id: w.id }));
  return { ok: wants.length > 0 && echoed.length > 0 && unresolved.length === 0, unresolved };
}

/**
 * 宿主订阅中心 API 客户端（只做 HTTP + 形状归一，不抛到调用方）。
 *
 * 永远只返回 `{ ok, status?, data?, why? }` 形状；网络错误 / 超时 / 非 2xx /
 * 响应体 `ok:false` 都折成 `{ ok:false, ... }`。没令牌或没地址时 `available`
 * 为 false 且所有方法安全返回 `{ ok:false, why }`（不发请求）。
 *
 * 不传 `callbacks`：宿主明确回 `unsupported`。
 */
export function createSubscriptionCenter(env = process.env, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const base = String(env?.ROOST_API_URL || '').trim().replace(/\/+$/, '');
  const token = String(env?.ROOST_API_TOKEN || '').trim();

  async function call(method, path, body) {
    if (!base || !token) return { ok: false, why: NO_CLIENT_WHY };
    try {
      const headers = { authorization: `Bearer ${token}` };
      const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const r = await fetchImpl(`${base}${path}`, init);
      const j = await r.json().catch(() => null);
      if (!r.ok || j?.ok === false) {
        return {
          ok: false,
          status: Number(r.status) || 0,
          ...(j && typeof j === 'object' ? { data: j } : {}),
          why: String(j?.message || j?.error || `HTTP ${r.status}`).slice(0, 200),
        };
      }
      return {
        ok: true,
        status: Number(r.status) || 0,
        ...(j && typeof j === 'object' ? { data: j } : {}),
      };
    } catch (e) {
      return { ok: false, why: String(e?.message ?? e).slice(0, 200) };
    }
  }

  return {
    get available() { return Boolean(base && token); },

    /** GET `${base}/whoami` → `{ ok, scopes?, why? }` */
    async whoami() {
      const r = await call('GET', '/whoami');
      if (!r.ok) return r;
      const scopes = Array.isArray(r.data?.scopes) ? r.data.scopes.map(String) : [];
      return { ...r, scopes };
    },

    /** POST `${base}/subscriptions/register`（不带 callbacks） */
    async register({ id, name, emptyHint, features } = {}) {
      return call('POST', '/subscriptions/register', { id, name, emptyHint, features });
    },

    /** POST `${base}/subscriptions/publish`（保留 HTTP status 供 403 分支判断） */
    async publish({ source, notice } = {}) {
      return call('POST', '/subscriptions/publish', { source, notice });
    },

    /** POST `${base}/subscriptions/unregister`（幂等） */
    async unregister(id) {
      return call('POST', '/subscriptions/unregister', { id });
    },
  };
}

/**
 * 订阅中心状态机（`off` / `unavailable` / `active`）+ 注册 / 重注册 / 发布。
 *
 * 纯依赖注入（`cfg` / `center` / `log`），不自己读 env、不直接发请求，便于用假
 * center 做行为测试。`cfg` 是 server.mjs 里那个被 `Object.assign` 原地更新的
 * 活对象，所以每次自检都读最新值。
 *
 * 去重：`active` 且相关性配置签名（开关 / 审批 / origins）没变时 `selfCheck()`
 * 直接返回，不重复 whoami / register（配置热读在每轮/每次工具调用前都会跑，
 * 不去重会打成请求风暴）。`unavailable` 时每次显式 selfCheck 会重试（用户改
 * 配置正是重试时机）；`reRegister()` 强制绕过签名（403 后必须真注册一次）。
 *
 * 警告：按「状态 + 原因」变化才 warn 一次，不刷屏。
 */
export function createCenterRunner({
  cfg = {},
  center = null,
  log = () => {},
  sourceId = BILI_SOURCE_ID,
  sourceDef = null,
  buildOrigins: originsOf = buildOrigins,
  buildNotice: noticeOf = buildNotice,
} = {}) {
  let state = 'off';
  let lastError = '';
  let lastOk = null;
  /** 宿主侧可能有我们注册过的来源（开→关时据此决定要不要注销） */
  let registered = false;
  /** 上次 active 时的配置签名 */
  let activeSig = '';
  /** 上次 warn 的 key（状态 / 原因 / why 变化才再打日志） */
  let warned = '';
  let queue = Promise.resolve();

  const safeLog = (m) => { try { log(m); } catch { /* 日志失败不影响业务 */ } };
  const warnOnce = (key, msg) => {
    if (warned === key) return;
    warned = key;
    safeLog(msg);
  };
  const whyOf = (r) => String(r?.why || (r?.status ? `HTTP ${r.status}` : '失败')).slice(0, 200);

  function sigOf() {
    const on = cfg?.useSubscriptionCenter === true;
    const approval = cfg?.pushApproval === true;
    const origins = originsOf(cfg) || [];
    return { on, approval, origins, sig: JSON.stringify({ on, approval, origins }) };
  }

  async function runCheck(force) {
    const { on, approval, origins, sig } = sigOf();

    if (!on) {
      const wasRegistered = registered;
      registered = false;
      activeSig = '';
      state = 'off';
      lastError = '';
      lastOk = null;
      warned = '';
      if (wasRegistered) {
        try {
          const r = await center?.unregister?.(sourceId);
          if (r && r.ok === false) {
            safeLog(`订阅中心：注销来源 ${sourceId} 没成功（${whyOf(r)}），宿主会在重启/卸载时自行清理`);
          }
        } catch (e) {
          safeLog(`订阅中心：注销来源失败：${String(e?.message ?? e).slice(0, 200)}`);
        }
      }
      return state;
    }

    if (!force && state === 'active' && sig === activeSig) return state;

    const fail = (reason, why) => {
      state = 'unavailable';
      lastError = String(why || reason).slice(0, 200);
      lastOk = null;
      warnOnce(`${reason}|${lastError}`, `订阅中心不可用（${reason}）：${lastError}；推送继续走旧的素材通道`);
      return state;
    };

    if (!center || center.available === false) {
      return fail('no_client', NO_CLIENT_WHY);
    }

    let who;
    try { who = await center.whoami(); } catch (e) { who = { ok: false, why: String(e?.message ?? e) }; }
    if (!who?.ok) return fail('whoami_failed', whyOf(who));
    const scopes = Array.isArray(who.scopes) ? who.scopes.map(String) : [];
    if (!scopes.includes(REQUIRED_SCOPE)) {
      return fail('missing_scope', `令牌缺少 ${REQUIRED_SCOPE}（升级后在 DSH 扩展页确认一次权限）`);
    }

    if (approval) {
      return fail('push_approval', '开着「推群前先问主人」：订阅中心没有审批，请关掉「走订阅中心播报」或先关审批');
    }

    if (!origins.length) {
      return fail('no_origins', '没开任何推送目标（推给主人 / 推到群）');
    }

    const def = sourceDef || {
      id: sourceId,
      name: SOURCE_NAME,
      emptyHint: SOURCE_EMPTY_HINT,
      features: [{
        id: BILI_FEATURE_ID,
        name: FEATURE_NAME,
        identity: FEATURE_IDENTITY,
        description: FEATURE_DESCRIPTION,
        origins,
      }],
    };

    let reg;
    try { reg = await center.register(def); } catch (e) { reg = { ok: false, why: String(e?.message ?? e) }; }
    if (!reg?.ok) return fail('register_failed', `注册来源失败：${whyOf(reg)}`);
    /** register 成功宿主就记住了这个来源 id（哪怕回显别名未解析，也要在关开关时注销） */
    registered = true;

    const echo = echoOriginsResolved(reg, origins);
    if (!echo.ok) {
      return fail('alias_unsupported', '宿主不支持 origins 别名（回显里仍是 owner / recent），需要先把宿主升级到支持别名解析的版本');
    }

    state = 'active';
    lastError = '';
    lastOk = null;
    activeSig = sig;
    warned = '';
    safeLog(`订阅中心已启用：来源 ${sourceId}，${origins.length} 个目标（${origins.map((o) => `${o.type}:${o.id}`).join('、')}）`);
    return state;
  }

  /** 串行化的自检（并发调用排队，永远 resolve 成状态串，不抛） */
  function selfCheck({ force = false } = {}) {
    const p = queue.then(() => runCheck(Boolean(force)));
    queue = p.catch(() => '');
    return p.catch(() => state);
  }

  /**
   * 403 后强制重注册（宿主重启会让 owners 内存表清空）。只回 boolean 并更新 state。
   */
  async function reRegister() {
    const s = await selfCheck({ force: true });
    return s === 'active';
  }

  /**
   * 在 active 状态下发布一条视频。非 active 不发（返回 ok:false，不抛）。
   * 调用方（push.deliver）负责额度闸与「不回落旧路径」。
   */
  async function publish(v) {
    if (state !== 'active') {
      return { ok: false, status: 0, why: `订阅中心未启用（${state}）` };
    }
    let r;
    try {
      r = await center.publish({ source: sourceId, notice: noticeOf(v) });
    } catch (e) {
      r = { ok: false, why: String(e?.message ?? e).slice(0, 200) };
    }
    const out = r && typeof r === 'object' ? r : { ok: false, why: '发布结果为空' };
    lastOk = Boolean(out.ok);
    lastError = out.ok ? '' : whyOf(out);
    return out;
  }

  return {
    state: () => state,
    info: () => ({ status: state, lastError, lastOk }),
    selfCheck,
    reRegister,
    publish,
  };
}
