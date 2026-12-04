/**
 * 宿主 `/v1` 的薄客户端。
 *
 * 扩展拿不到宿主的私有路径，也拿不到别人的令牌 —— 只有注入进来的
 * `ROOST_API_URL` / `ROOST_API_TOKEN`，凭这两样走 HTTP。
 *
 * 这里只包一个方法：`dataPath()`。索引要落在**自己那一格**数据目录
 * （`<dataDir>/extension-data/knowledge/`），而那个路径只有宿主知道
 * （`ext-launcher.mjs` 的 env 里没有 HOME / TEMP，也没有数据目录）。
 */

const TIMEOUT_MS = 12_000;

export function createHost(env = process.env, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const base = String(env?.ROOST_API_URL || '').replace(/\/+$/, '');
  const token = String(env?.ROOST_API_TOKEN || '');

  const call = async (path, init = {}) => {
    if (!base || !token) {
      return { ok: false, why: '宿主没注入 ROOST_API_URL / ROOST_API_TOKEN（手动跑扩展时正常）' };
    }
    try {
      const res = await fetchImpl(`${base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || body?.ok === false) {
        return { ok: false, why: String(body?.message || `HTTP ${res.status}`).slice(0, 200) };
      }
      return { ok: true, data: body };
    } catch (e) {
      return { ok: false, why: String(e?.message ?? e).slice(0, 200) };
    }
  };

  return {
    get available() { return Boolean(base && token); },

    /**
     * 算向量（走宿主的 `/v1/embed`，本地 e5-small 或用户配的 HTTP 端点）。
     *
     * 宿主没配就返回 `{ ok:false }` —— 调用方据此**回落纯关键词**，
     * 而不是把空向量当成"相似度全是 0"。
     *
     * @param {string[]} texts
     * @returns {Promise<{ok:true, model:string, dim:number, vecs:Float32Array[]} | {ok:false, why:string}>}
     */
    async embed(texts) {
      const list = Array.isArray(texts) ? texts : [];
      if (!list.length) return { ok: true, model: '', dim: 0, vecs: [] };
      const r = await call('/embed', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ texts: list }),
      });
      if (!r.ok) return r;
      const vecs = r.data?.vectors;
      if (!Array.isArray(vecs) || vecs.length !== list.length) {
        return { ok: false, why: '宿主没返回可用的 vectors' };
      }
      return {
        ok: true,
        model: String(r.data?.model || ''),
        dim: Number(r.data?.dim) || 0,
        vecs: vecs.map((v) => Float32Array.from(v)),
      };
    },

    /**
     * 拿自己那一格数据目录。
     *
     * @returns {Promise<{ok:true, dir:string, depsDir:string} | {ok:false, why:string}>}
     */
    async dataPath() {
      const r = await call('/ext.data.path');
      if (!r.ok) return r;
      const dir = String(r.data?.dir ?? '');
      if (!dir) return { ok: false, why: '宿主返回的数据目录是空的' };
      return { ok: true, dir, depsDir: String(r.data?.depsDir ?? '') };
    },
  };
}
