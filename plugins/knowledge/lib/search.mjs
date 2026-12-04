/**
 * 检索入口：打分 → 去冗余 → 取片段。
 *
 * 三层各自独立可测，这里只负责串起来并把 `excerpt` 算好 —— 上层（MCP 工具 /
 * 每轮注入）拿到的是**能直接拼进提示词**的结构，不用再关心细节。
 */

import { rankKeyword } from './rank.mjs';
import { diversify, DIVERSITY_LAMBDA } from './fuse.mjs';
import { excerptAround, SNIPPET_CHARS } from './render.mjs';
import { stripMeta } from './meta.mjs';
import { queryTerms, stripAsk } from './tokenize.mjs';
import { knn, rrf } from './vector.mjs';

/**
 * @param {object} index `buildIndex` 的产物
 * @param {string} query
 * @param {object} [opt]
 * @param {number} [opt.limit] 最终返回几条
 * @param {number} [opt.minCover] 覆盖率门槛
 * @param {number} [opt.coverCap] 分母封顶
 * @param {number} [opt.lambda] MMR 的 λ
 * @param {number} [opt.snippetChars] 每条片段长度
 * @param {string} [opt.stopWords]
 * @returns {{ hits:Array<{chunk:object, score:number, cover:number, excerpt:string}>, total:number, matched:number }}
 */
export function search(index, query, {
  limit = 5,
  minCover,
  coverCap,
  lambda = DIVERSITY_LAMBDA,
  snippetChars = SNIPPET_CHARS,
  stopWords = '',
} = {}) {
  const topN = Math.max(1, Math.min(20, Math.round(limit)));

  /**
   * 先多取一些候选再让 MMR 筛：只取 topN 的话，MMR 想换掉一个重复块时
   * 手里没有备选，等于白做。3 倍是经验值（MMR 最多换掉约一半）。
   */
  const kw = rankKeyword(index, query, {
    limit: topN * 3,
    minCover,
    coverCap,
    stopWords,
  });

  const picked = diversify(kw.hits, { topN, lambda, index });

  /** 片段要围绕**查询词**取，不能永远给开头 */
  const tokens = [...queryTerms(query).keys()];
  const phrase = stripAsk(query).trim();

  const hits = picked.slice(0, topN).map((h) => ({
    ...h,
    /**
     * 片段用**剥过元数据**的正文：`<!-- 由…自动记录 -->` 和 `> 来源 / 标签 / 记于`
     * 对答题没用，却会占掉 400 字片段里的一大截（实测占了两行）。
     * `read` 取全文时仍给完整原文 —— 那是用户自己写的，不该被悄悄改。
     */
    excerpt: excerptAround(stripMeta(h.chunk.text), phrase ? [phrase, ...tokens] : tokens, snippetChars),
  }));

  return { hits, total: kw.total, matched: kw.matched };
}

/**
 * 带向量的检索（**异步**）。只给 MCP 的 `search` 工具用 ——
 * 每轮注入那条路必须同步，走不了向量。
 *
 * 融合用 RRF（只看名次）：BM25 分数无上界、余弦在 [-1,1]，
 * 加权平均等于让 BM25 单方面决定排序。
 *
 * 降级：没配向量、算不出来、向量缓存为空，全都安静地退回纯关键词。
 *
 * @param {object} index
 * @param {string} query
 * @param {object} [opt] 同 `search`，另加：
 * @param {(texts:string[]) => Promise<{ok:boolean, vecs?:Float32Array[], model?:string}>} [opt.embed]
 * @param {{vecs:Map<string,Float32Array>}} [opt.vecStore]
 * @param {number} [opt.minSim] 向量独有的命中至少要多少相似度
 * @returns {Promise<object>} 与 `search` 同形状，多一个 `via` 字段说明走了哪路
 */
export async function searchAsync(index, query, {
  limit = 5,
  minCover,
  coverCap,
  lambda = DIVERSITY_LAMBDA,
  snippetChars = SNIPPET_CHARS,
  stopWords = '',
  embed = null,
  vecStore = null,
  minSim = 0.4,
} = {}) {
  const topN = Math.max(1, Math.min(20, Math.round(limit)));
  const kw = search(index, query, { limit: topN * 2, minCover, coverCap, lambda, snippetChars, stopWords });

  /** 没有向量能力 / 没有缓存：原样返回关键词结果 */
  if (typeof embed !== 'function' || !vecStore?.vecs?.size) {
    return { ...kw, via: 'bm25' };
  }

  let qv = null;
  try {
    const r = await embed([query]);
    if (r?.ok && r.vecs?.length) qv = r.vecs[0];
  } catch { /* 向量挂了不该让整次检索失败 */ }
  if (!qv) return { ...kw, via: 'bm25' };

  const byId = new Map((index?.chunks ?? []).map((c) => [c.id, c]));
  const vecHits = knn(vecStore.vecs, qv, { k: topN * 3, alive: byId }).filter((h) => h.sim >= minSim);
  if (!vecHits.length) return { ...kw, via: 'bm25' };

  const fused = rrf([
    kw.hits.map((h) => ({ id: h.chunk.id })),
    vecHits.map((h) => ({ id: h.id })),
  ]);

  const kwById = new Map(kw.hits.map((h) => [h.chunk.id, h]));
  const tokens = [...queryTerms(query).keys()];
  const phrase = stripAsk(query).trim();

  const hits = [];
  for (const f of fused) {
    if (hits.length >= topN) break;
    const c = byId.get(f.id);
    if (!c) continue;
    const old = kwById.get(f.id);
    hits.push({
      chunk: c,
      score: f.score,
      cover: old?.cover ?? 0,
      via: old ? 'both' : 'vec',
      excerpt: old?.excerpt ?? excerptAround(stripMeta(c.text), phrase ? [phrase, ...tokens] : tokens, snippetChars),
    });
  }

  return {
    hits,
    total: kw.total,
    matched: hits.length,
    via: 'hybrid',
    model: vecStore.model || '',
  };
}

/**
 * 按 ref 取全文。
 *
 * ref 是**子块 id**（命中时给的就是它），但返回的是**父块正文** ——
 * 这正是父子分段的意义：小块检索、大块阅读。
 *
 * @returns {{ ok:true, chunk:object, text:string, parent:object } | { ok:false, reason:string }}
 */
export function readRef(index, ref) {
  const id = String(ref ?? '').trim();
  if (!id) return { ok: false, reason: '缺 ref（用 search 返回的「出处」）' };
  const chunks = Array.isArray(index?.chunks) ? index.chunks : [];

  const hit = chunks.find((c) => c.id === id);
  if (!hit) {
    /** 也接受父块 id 直接传进来（用户可能从面板复制的就是父块） */
    const p = chunks.find((c) => c.id === id && c.kind === 'parent');
    if (!p) return { ok: false, reason: `没有 ${id} 这一块（可能文件已经改了，重建索引后再试）` };
    return { ok: true, chunk: p, text: p.text, parent: p };
  }
  if (hit.kind === 'parent') return { ok: true, chunk: hit, text: hit.text, parent: hit };

  const parent = chunks.find((c) => c.id === hit.parentId) ?? hit;
  return { ok: true, chunk: hit, text: parent.text, parent };
}
