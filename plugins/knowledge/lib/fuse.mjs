/**
 * 去冗余与限流：同族限流 + MMR。
 *
 * 两个问题分开治：
 *
 * **同族限流**——一个 1500 字的父块切成 4 个子块，检索时这 4 块分数往往挨在一起，
 * Top3 全是同一段的不同碎片。模型看到的是"同一件事说三遍"，别的资料被挤掉。
 * 所以同一父块最多占 2 席。
 *
 * **MMR**——不同父块之间也可能内容重复（比如两份文档都抄了同一段群规）。
 * MMR 在"相关度"和"与已选内容的差异"之间做贪心平衡。
 *
 * ## MMR 的相似度必须 IDF 加权
 *
 * 纯 Jaccard 会被「讨论」「事情」「相关」这类通用词误导：聊火锅和聊显卡的两个块
 * 只要有 5 个关键词里 3 个是通用词，算出来相似度 0.67，于是**真正不同的两件事
 * 被判成同一件**，MMR 就白做了。加权之后通用词的 idf 趋近 0，不再参与判断。
 */

import { termsOf } from './rank.mjs';

/** MMR 的 λ：0 = 只看相关度，1 = 只看差异。0.3 是"以相关为主、兼顾多样" */
export const DIVERSITY_LAMBDA = 0.3;
/** 同一父块最多占几席 */
export const MAX_PER_PARENT = 2;

/**
 * 同族限流：同一父块超过 `maxPerParent` 席的，**不丢弃、排到末尾**。
 *
 * 为什么排末尾而不是丢：被限流的那块可能确实是第二相关的内容，
 * 只是排序上要让位给别的父块。真丢了下游 `limit` 一截就可能凑不满。
 */
export function limitPerParent(hits, maxPerParent = MAX_PER_PARENT) {
  const count = new Map();
  const head = [];
  const tail = [];
  for (const h of hits) {
    const p = h.chunk?.parentId ?? '';
    const n = count.get(p) ?? 0;
    if (n < maxPerParent) {
      count.set(p, n + 1);
      head.push(h);
    } else {
      tail.push(h);
    }
  }
  return [...head, ...tail];
}

/** IDF 加权 Jaccard：交集权重 / 并集权重 */
function weightedJaccard(a, b, idfOf) {
  let inter = 0;
  let union = 0;
  for (const t of a.keys()) {
    const w = idfOf(t);
    union += w;
    if (b.has(t)) inter += w;
  }
  for (const t of b.keys()) {
    if (!a.has(t)) union += idfOf(t);
  }
  return union > 0 ? inter / union : 0;
}

/**
 * 贪心 MMR：依次挑「相关度高 **且** 与已选内容重叠低」的块。
 *
 * @param {Array<{chunk:object, score:number}>} hits 已按分数降序
 * @param {object} [opt]
 * @param {number} [opt.lambda] 0~1
 * @param {number} [opt.topN] 选几个
 * @param {object} [opt.index] 用来算 df（拿不到就退化成纯 Jaccard，行为保守）
 * @returns {Array} 与输入同形状，顺序已按 MMR 重排
 */
export function mmrSelect(hits, { lambda = DIVERSITY_LAMBDA, topN = 8, index = null } = {}) {
  const list = Array.isArray(hits) ? hits.slice() : [];
  if (list.length <= 2 || lambda <= 0) return list.slice(0, topN);

  const N = Number(index?.totalChunks) || list.length;
  const postings = index?.postings ?? {};
  const idfOf = (t) => {
    const df = postings[t]?.length ?? 0;
    return Math.log(1 + (N - df + 0.5) / (df + 0.5));
  };

  /** 相关度归一化到 0~1：MMR 的加减必须同量纲 */
  const maxScore = list.reduce((m, h) => Math.max(m, Number(h.score) || 0), 0) || 1;
  const rel = new Map(list.map((h) => [h, (Number(h.score) || 0) / maxScore]));
  const terms = new Map(list.map((h) => [h, termsOf(h.chunk)]));

  const picked = [];
  const pool = new Set(list);

  /** 第一席直接取最高分：MMR 的第一步没有"已选"可比较 */
  const first = list[0];
  picked.push(first);
  pool.delete(first);

  while (picked.length < Math.min(topN, list.length) && pool.size) {
    let best = null;
    let bestVal = -Infinity;
    for (const cand of pool) {
      let maxSim = 0;
      for (const p of picked) {
        const sim = weightedJaccard(terms.get(cand), terms.get(p), idfOf);
        if (sim > maxSim) maxSim = sim;
      }
      const val = (1 - lambda) * rel.get(cand) - lambda * maxSim;
      if (val > bestVal) { bestVal = val; best = cand; }
    }
    if (!best) break;
    picked.push(best);
    pool.delete(best);
  }
  return picked;
}

/**
 * 一次做完：限流 → MMR → 截断。
 *
 * 顺序不能反：先 MMR 的话，同一父块的碎片会因为"内容相似"被 MMR 排除，
 * 看起来效果一样，但**被排除的块再也回不到 tail**，下游凑不满 `limit` 时
 * 就少给结果。先限流能保住"限流的不丢弃"这条语义。
 */
export function diversify(hits, { topN = 8, lambda = DIVERSITY_LAMBDA, maxPerParent = MAX_PER_PARENT, index = null } = {}) {
  const limited = limitPerParent(hits, maxPerParent);
  const picked = mmrSelect(limited, { lambda, topN, index });
  /** MMR 只排了前 topN，剩下的按原顺序接上（tail 里那些"限流但没丢"的） */
  const pickedSet = new Set(picked);
  const rest = limited.filter((h) => !pickedSet.has(h));
  return [...picked, ...rest].slice(0, Math.max(topN, picked.length));
}
