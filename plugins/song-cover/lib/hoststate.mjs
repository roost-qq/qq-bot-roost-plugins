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
