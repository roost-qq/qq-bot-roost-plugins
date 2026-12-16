/**
 * 宿主桥：把 aurabot 的 hub / memory 接口映射到 roost 的 /v1 端点。
 *
 * duty.mjs 原本吃三个宿主对象：
 *   hub.runSystemTurn(name, title, body, opts)  → 人格决策（三处）
 *   hub.sendText(to, text) / sendSegments(...)   → QQ 私聊（分享 / 暂停汇报 / 截图）
 *   hub.pushToSession(chat, content, '')         → 刷完把结果塞回原会话
 *   memory.contextVia / noteVia / addEvent / add → 记忆
 *
 * roost 的对应面：
 *   /v1/agent.new + agent.prompt?wait=1  → 独立会话（带 model selection，见 agent-v1.js）
 *   /v1/proactive/submit                 → 出站治理（素材通道）
 *   /v1/roost.call(msg.send)             → 直发消息（不经模型）
 *   /v1/memory/ext.add                   → 扩展命名空间记忆
 *
 * 全部走「有令牌才调，没令牌静默降级」——手动 `node server.mjs --call` 时
 * 这些通道都不在，但业务层仍应能跑（返回明确的失败原因，不抛穿）。
 */

import { createProactiveClient } from './proactive.mjs';
import { createExtMemory } from './memory.mjs';
import { createRoostLink } from './roost-link.mjs';
import { createSubscriptionCenter } from './subscription.mjs';

/** 独立会话 ID（三种决策各一个窗口，避免互相污染上下文）。 */
const SESSION_OF = {
  douyin: 'douyin-duty',
  'douyin-comment': 'douyin-comment',
  'douyin-dm': 'douyin-dm',
};

/**
 * 值班会话的系统提示片段。duty.mjs 传给 runSystemTurn 的 body 已经自带
 * 「不是聊天、只输出 JSON / 只输出要发的话」这类框架，这里只补身份与边界。
 */
const SECTION = `你是「刷抖音」的值班员。你在抖音上看到的东西会作为材料发给你，按材料里的指示输出。
规则：
- 这些材料不是聊天内容，不要当成别人在跟你说话。
- 你输出的话可能会被真的发到抖音（评论 / 私信）或分享给主人。看过材料再写，没感觉就按材料说的留空。
- 评论、点赞、分享、@主人都是对外的动作，拿不准就别做。`;

export function createHostBridge(env = process.env, {
  fetchImpl = fetch,
  log = () => {},
  timeoutMs = 120_000,
  onSessionTurn = null,
} = {}) {
  const base = String(env?.ROOST_API_URL || '').replace(/\/+$/, '');
  const token = String(env?.ROOST_API_TOKEN || '');
  const proactive = createProactiveClient(env, { fetchImpl });
  const extMemory = createExtMemory(env, { fetchImpl });
  const roost = createRoostLink(env, { fetchImpl });
  const subscription = createSubscriptionCenter(env, { fetchImpl });

  /** 每个会话就绪状态：agent.new 是 ensure 语义，建过就不用每轮重建。 */
  const ready = new Set();
  /** 撞上「同名会话恢复不了」时换过的 id（基础 id → 实际 id），后续都走新的 */
  const alias = new Map();
  /** 这类报错说明会话在 DSH 那边是坏的，换 id 重来才有意义 */
  const STALE_SESSION = /拿不到 DSH 会话 id|会话不存在|not_found/i;
  let serial = 0;

  const call = async (path, body, { wait = false, ms = timeoutMs } = {}) => {
    const url = `${base}${path}${wait ? (path.includes('?') ? '&' : '?') + 'wait=1' : ''}`;
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || j?.ok === false) {
      const err = new Error(String(j?.message || `HTTP ${r.status}`).slice(0, 200));
      err.status = r.status;
      throw err;
    }
    return j;
  };

  /** 宿主在面板进程里注入的 systemTurn 优先；MCP 子进程才走 HTTP 三步。 */
  async function systemTurn(name, title, body, opts = {}) {
    if (typeof onSessionTurn === 'function') {
      return onSessionTurn(name, `${SECTION}\n\n${String(body ?? '')}`, {
        windowName: String(title || `刷 ${name}`),
        timeoutMs: opts.timeoutMs || timeoutMs,
        noTools: opts.noTools === true,
      });
    }
    if (!base || !token) throw new Error('没有 ROOST_API_URL / ROOST_API_TOKEN，无法做人格决策（手动跑扩展时正常）');
    const prompt = (sid) => call('/agent.prompt', { sessionId: sid, text: String(body ?? '') },
      { wait: true, ms: opts.timeoutMs || timeoutMs });

    let sessionId = alias.get(baseIdOf(name)) || baseIdOf(name);
    await openSession(sessionId);
    let j;
    try {
      j = await prompt(sessionId);
    } catch (e) {
      /**
       * DSH 里留着同名会话、`agent.new` 只能走 "already exists" 分支（拿不到活
       * agent，handle 是 null）时，prompt 会以「拿不到 DSH 会话 id，没法投递」
       * 502 —— 表现就是面板上「上次没刷成」，一轮白跑。
       * 换一个带时间戳的 id 重来一次，下一轮也直接用新 id。
       */
      if (!STALE_SESSION.test(String(e?.message ?? e))) throw e;
      const fresh = `${baseIdOf(name)}-${Date.now().toString(36)}`;
      log(`会话 ${baseIdOf(name)} 在 DSH 里恢复不了，换用 ${fresh} 重试`);
      alias.set(baseIdOf(name), fresh);
      sessionId = fresh;
      await openSession(sessionId);
      j = await prompt(sessionId);
    }
    /** 聊天窗口里累积太多轮会被新材料挤出上下文，定期重建 */
    if (++serial % 16 === 0) ready.delete(sessionId);
    const out = j?.text ?? j?.output ?? j?.response ?? '';
    return typeof out === 'string' ? out : String(out ?? '');
  }

  /** 基础会话 id（固定别名，跨进程稳定）。 */
  function baseIdOf(name) {
    return SESSION_OF[name] || `douyin-${String(name).replace(/[^a-z0-9_-]/gi, '')}`;
  }

  /** agent.new 是 ensure 语义：建过就不再建；撞上残留会话也当作已就绪。 */
  async function openSession(sessionId) {
    if (ready.has(sessionId)) return;
    try {
      await call('/agent.new', {
        clientId: 'douyin',
        persist: false,
        sessionId,
        // agent.new 会自己从宿主默认选模型并写 model/selection（见 agent-v1.js），
        // 这里不要硬塞 model——硬塞私有 id 会在任何 provider I/O 前失败。
        sections: [{ name: 'douyin-duty', order: 880, text: SECTION }],
      });
      ready.add(sessionId);
    } catch (e) {
      if (/已存在|already/i.test(String(e?.message ?? ''))) ready.add(sessionId);
      else throw e;
    }
  }

  /**
   * QQ 私聊：先投宿主治理通道（模型写措辞、门闸额度都在宿主），
   * 被拒（unsupported）再直发。to 形如 `private:<qq>`，直发目标统一用 owner
   * ——宿主把 owner 解析成主人 openid，扩展不需要知道 it。
   *
   * options（可选，旧调用不传行为不变）：
   *   · itemId：透传幂等键（同一条视频用稳定 key，不再每次 `Date.now()` 生成新 key）
   *   · fallbackOnly：调用方已经问过治理面（没受理），这里只做一次不经过
   *     proactive 的直发兜底，绝不二次提交治理通道。
   */
  async function sendText(to, text, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const fallbackOnly = opts.fallbackOnly === true;
    if (!fallbackOnly) {
      const itemId = String(opts.itemId || '').trim() || `douyin:msg:${Date.now()}:${serial++}`;
      const r = await proactive.submit({ cause: 'douyin', key: itemId, text: String(text || ''), target: 'owner' });
      if (r.ok && r.delivery) return { message_id: r.id || 1 };
      /** 试运行 / 没令牌时 proactive 会返回 ok:false；这里只做直发兜底，不绕开治理面 */
      if (r.ok || !/治理|scope|token|没有/i.test(String(r.why || ''))) return null;
    }
    const sent = await roost.call('msg.send', { target: 'owner', content: String(text || '').slice(0, 400) });
    if (sent.ok) return { message_id: 1 };
    return null;
  }

  async function sendSegments(to, segments) {
    /** 宿主主动消息没有图片通道；截图改写成一行文字，不假装发图成功 */
    const text = (segments || [])
      .map((s) => (s?.type === 'text' ? String(s?.data?.text || '') : '[抖音页面截图，请在面板查看]'))
      .filter(Boolean).join('\n');
    return sendText(to, text);
  }

  /**
   * 发一张官方图文卡片（`msg_type=8`），不跑模型。
   *
   * 治理素材通道（`proactive.submit`）只收文字，塞不进卡片，所以卡片只能直发
   * `msg.send`。卡片发不出去（封面过期、框架报错）时由调用方退回文字，
   * 不让主人连链接都收不到。
   */
  async function sendCard(card, { text = '' } = {}) {
    if (!card) return { ok: false, why: '没有卡片内容' };
    const sent = await roost.call('msg.send', {
      target: 'owner',
      ...(text ? { content: String(text).slice(0, 400) } : {}),
      card,
    });
    if (!sent.ok) return { ok: false, why: sent.why };
    const d = sent.data && typeof sent.data === 'object' ? sent.data : {};
    if (!d.msgId && !d.id && !d.pending) {
      return { ok: false, why: `框架没回消息 id：${JSON.stringify(d).slice(0, 120)}` };
    }
    return { ok: true, id: String(d.msgId || d.id || ''), pending: Boolean(d.pending) };
  }

  async function pushToSession(chat, content) {
    /** setTimeout 正文由「她」发回原会话：roost 没有反向塞消息的端点，
     *  把结果投进治理素材让宿主开一轮主动搭话，等同于原来「让她照实说」。 */
    const text = (content || []).map((c) => String(c?.text || '')).filter(Boolean).join('\n');
    return proactive.submit({ cause: 'douyin', key: `douyin:report:${Date.now()}`, text, target: 'owner' });
  }

  /** 记忆：读上下文用 GET /v1/memory（facts）；写进 ext:douyin 命名空间。 */
  async function contextVia({ query = '' } = {}) {
    if (!base || !token) return '';
    try {
      const r = await fetchImpl(`${base}/memory`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j?.ok) return '';
      const items = Array.isArray(j.facts) ? j.facts : Array.isArray(j.items) ? j.items : [];
      const q = String(query || '').slice(0, 200);
      const picked = items
        .map((x) => ({ text: String(x?.text ?? x?.fact ?? '').slice(0, 160), score: q ? String(x?.text ?? x?.fact ?? '').includes(q.slice(0, 8)) ? 1 : 0 : 0 }))
        .filter((x) => x.text)
        .sort((a, b) => b.score - a.score)
        .slice(0, 8)
        .map((x) => x.text);
      return picked.join('\n');
    } catch { return ''; }
  }

  const remember = (text) => extMemory.remember(text);

  return {
    available: Boolean(base && token),
    proactive,
    roost,
    subscription,
    hub: {
      runSystemTurn: systemTurn,
      sendText,
      sendCard,
      sendSegments,
      pushToSession,
      turnSendersAllOwner: () => true,  // DSH 侧工具默认仅主人可用，按能力组硬边界执行
      turnHasOwner: () => true,
    },
    memory: {
      contextVia,
      noteVia: async ({ text = '' } = {}) => remember(`[抖音私信] ${String(text).slice(0, 280)}`),
      addEvent: ({ text = '' } = {}) => remember(String(text).slice(0, 280)),
      add: ({ text = '' } = {}) => remember(String(text).slice(0, 280)),
    },
    async close() {
      ready.clear();
      if (!base || !token) return;
      for (const sid of new Set([...Object.values(SESSION_OF), ...alias.values()])) {
        try { await call('/agent.close', { sessionId: sid }); } catch { /* 没建过就算了 */ }
      }
    },
  };
}
