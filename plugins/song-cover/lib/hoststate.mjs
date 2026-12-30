/**
 * 宿主状态读取（S08）
 * ====================
 * 纯函数、可注入 fetch、绝不抛错。
 *
 * 宿主 inprocessApiEnv 给的 `ROOST_API_URL` **已含 `/v1`**（形如
 * `http://127.0.0.1:<port>/v1`），`ROOST_API_TOKEN` 是 Bearer 令牌；
 * 现有 scopes 里的 `state:read` 足够读 `GET ${base}/state`，不扩 scope。
 * 宿主 D4 的 state() 返回 `targets: [{ label, target }]`（没配主人时为 `[]`）。
 */

/**
 * 读宿主可选回传目标。
 * @param {{ apiUrl?: string, token?: string, fetchImpl?: Function, timeoutMs?: number }} opts
 * @returns {Promise<{ ok: boolean, targets: Array<{label: string, target: string}>, why?: string }>}
 */
export async function fetchTargets({ apiUrl = '', token = '', fetchImpl = fetch, timeoutMs = 3000 } = {}) {
  const base = String(apiUrl || '').trim().replace(/\/+$/, '');
  const bearer = String(token || '').trim();
  if (!base || !bearer) return { ok: false, targets: [], why: '没有宿主凭据' };
  try {
    const call = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const r = await call(`${base}/state`, {
      method: 'GET',
      headers: { authorization: `Bearer ${bearer}` },
      signal,
    });
    if (!r || r.status !== 200) return { ok: false, targets: [], why: `宿主返回 HTTP ${r && r.status}` };
    let body;
    try { body = await r.json(); } catch { return { ok: false, targets: [], why: '宿主返回的不是 JSON' }; }
    if (!body || body.ok !== true || !Array.isArray(body.targets)) {
      return { ok: false, targets: [], why: '宿主状态响应格式不对' };
    }
    const targets = [];
    for (const item of body.targets) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.label !== 'string' || typeof item.target !== 'string') continue;
      const label = item.label.trim();
      const target = item.target.trim();
      if (!target || target.length > 256) continue;
      if (label.length > 60) continue;
      targets.push({ label, target });
    }
    return { ok: true, targets };
  } catch (e) {
    const why = String((e && e.message) || '请求宿主失败').slice(0, 120);
    return { ok: false, targets: [], why };
  }
}

/**
 * 唱完歌调一下心情（S09）：`POST ${base}/mood/nudge`（scope `mood:write`）。
 * `ROOST_API_URL` 已含 `/v1`，只去尾斜杠后拼 `/mood/nudge`；缺凭据不发请求；绝不抛错。
 * @param {{ apiUrl?: string, token?: string, delta?: number, reason?: string, fetchImpl?: Function, timeoutMs?: number }} opts
 * @returns {Promise<{ ok: boolean, applied: boolean, why?: string }>}
 */
export async function nudgeMood({ apiUrl = '', token = '', delta, reason = '', fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const base = String(apiUrl || '').trim().replace(/\/+$/, '');
  const bearer = String(token || '').trim();
  if (!base || !bearer) return { ok: false, applied: false, why: '没有宿主凭据' };
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta === 0) {
    return { ok: false, applied: false, why: 'delta 必须是非零有限数字' };
  }
  try {
    const call = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const payload = { delta };
    const rsn = String(reason || '').trim().slice(0, 60);
    if (rsn) payload.reason = rsn;
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const r = await call(`${base}/mood/nudge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify(payload),
      signal,
    });
    let resp = null;
    try { resp = await r.json(); } catch { resp = null; }
    if (r && r.status === 200 && resp && resp.ok === true) {
      return { ok: true, applied: resp.applied !== false };
    }
    const why = String((resp && resp.message) || `宿主返回 HTTP ${r && r.status}`).slice(0, 120);
    return { ok: false, applied: false, why };
  } catch (e) {
    const why = String((e && e.message) || '请求宿主失败').slice(0, 120);
    return { ok: false, applied: false, why };
  }
}

/**
 * 单轮纯文本生成（S09）：`POST ${base}/llm.text`（scope `agent:write`）。
 * `extId` 由宿主从令牌注入，扩展不自报；缺凭据/空 prompt 不发请求；绝不抛错。
 * @param {{ apiUrl?: string, token?: string, prompt?: string, system?: string, maxTokens?: number, temperature?: number, fetchImpl?: Function, timeoutMs?: number }} opts
 * @returns {Promise<{ ok: boolean, text?: string, model?: string, ms?: number, why?: string }>}
 */
export async function llmText({ apiUrl = '', token = '', prompt = '', system = '', maxTokens, temperature, fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const base = String(apiUrl || '').trim().replace(/\/+$/, '');
  const bearer = String(token || '').trim();
  if (!base || !bearer) return { ok: false, why: '没有宿主凭据' };
  const p = String(prompt ?? '').trim().slice(0, 2000);
  if (!p) return { ok: false, why: '缺 prompt' };
  try {
    const call = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const payload = { prompt: p };
    const sys = String(system ?? '').trim().slice(0, 1000);
    if (sys) payload.system = sys;
    if (typeof maxTokens === 'number' && Number.isFinite(maxTokens)) {
      payload.maxTokens = Math.max(16, Math.min(400, maxTokens));
    }
    if (typeof temperature === 'number' && Number.isFinite(temperature)) {
      payload.temperature = Math.max(0, Math.min(1, temperature));
    }
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const r = await call(`${base}/llm.text`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify(payload),
      signal,
    });
    let resp = null;
    try { resp = await r.json(); } catch { resp = null; }
    if (r && r.status === 200 && resp && resp.ok !== false && typeof resp.text === 'string') {
      return {
        ok: true,
        text: resp.text,
        model: typeof resp.model === 'string' ? resp.model : '',
        ms: Number.isFinite(Number(resp.ms)) ? Number(resp.ms) : 0,
      };
    }
    const why = String((resp && resp.message) || `宿主返回 HTTP ${r && r.status}`).slice(0, 120);
    return { ok: false, why };
  } catch (e) {
    const why = String((e && e.message) || '请求宿主失败').slice(0, 120);
    return { ok: false, why };
  }
}
