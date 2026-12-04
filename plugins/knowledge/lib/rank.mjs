/**
 * 关键词榜：BM25 + 字段加权 + 短语加成 + 覆盖率门槛。
 *
 * ## 为什么光有 BM25 不够
 *
 * 中文短句里总有一两个词恰好出现在某段里：问「今天股市怎么样」，「怎么」正好
 * 命中「魂环怎么升」，BM25 分数不为零就返回，等于把无关段落硬塞给模型。
 *
 * 所以加一道**覆盖率门槛**：这一段至少覆盖了查询权重的 25% 才算命中。
 * 用权重比而不是绝对分数，是因为 BM25 分数没有固定量纲 —— 换个语料、
 * 换个块长就全变，写死阈值必然失灵。
 *
 * ## 分母为什么要封顶
 *
 * 覆盖率的分母是「查询词权重之和」。中文按二元组切，一句话切出的词数随长度
 * **线性增长**，于是长句口语查询被稀释到门槛以下 —— 实测
 * 「我想问一下咱们公司现在最新的那个退款流程具体是怎么操作的」覆盖率只有
 * 0.172，正确的那一块被误杀，本地明明有资料却一条都不给。
 *
 * 修法是把分母封顶：`matchedW / min(totalW, COVER_CAP)`。短查询（≤10）
 * 行为完全不变，长查询不再被噪音词稀释。
 *
 * 反面参照：QQagent 用 `score / (sqrt(词数) × 2.2)` 修同一个问题，长查询修好了
 * 但短查询放水（单字命中 0.4 权重就能过 0.12 门槛，「今天股市怎么样」会命中
 * 「天气查询」）。两套各对一半，所以这里只封顶分母、不动算法。
 */

import { queryTerms, termCounts, stripAsk } from './tokenize.mjs';

/** BM25 词频饱和参数（Lucene 默认） */
export const K1 = 1.2;
/** BM25 长度归一参数（Lucene 默认） */
export const B = 0.75;
/** 覆盖率门槛：这一段至少覆盖查询权重的这个比例才算命中 */
export const MIN_COVER = 0.25;
/**
 * 分母封顶值。约等于「5 个双字词」或「一个 8 字短语 + 2 个词」，
 * 覆盖群聊查询的典型信息量。实测 8/10/12 三档在 14 例上通过数相同，取 10 居中。
 */
export const COVER_CAP = 10;
/** 短语全中加成：查询本身是一个连续短语且块里原样出现 */
export const PHRASE_BOOST = 1.35;
/** 标题命中的最大加成：标题短、词密度高，命中说明"这段就是讲这个的" */
export const HEADING_BOOST_MAX = 0.3;
/** 标题**完整包含**查询短语时的额外加成（比词频更强的信号） */
export const HEADING_PHRASE_BOOST = 1.5;

const idfOf = (df, N) => Math.log(1 + (N - df + 0.5) / (df + 0.5));

/**
 * 关键词检索。
 *
 * @param {object} index `buildIndex` 的产物
 * @param {string} query
 * @param {object} [opt]
 * @param {number} [opt.limit] 返回几条
 * @param {number} [opt.minCover] 覆盖率门槛
 * @param {number} [opt.coverCap] 分母封顶
 * @param {string} [opt.stopWords] 逗号/空格分隔的停用词
 * @returns {{ hits: Array<{chunk:object, score:number, cover:number}>, total:number, matched:number }}
 *   `total` 是全库块数（"全库 87 段已检索"要用），`matched` 是过门槛的条数
 */
export function rankKeyword(index, query, {
  limit = 8,
  minCover = MIN_COVER,
  coverCap = COVER_CAP,
  stopWords = '',
} = {}) {
  const q = String(query ?? '').trim();
  const chunks = Array.isArray(index?.chunks) ? index.chunks.filter((c) => c.kind === 'child') : [];
  const N = chunks.length;
  if (!q || !N) return { hits: [], total: N, matched: 0 };

  const extraStop = new Set(
    String(stopWords ?? '').split(/[\s,，、;；\n]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  const terms = new Map();
  for (const [t, w] of queryTerms(q)) if (!extraStop.has(t)) terms.set(t, w);
  if (!terms.size) return { hits: [], total: N, matched: 0 };

  let totalW = 0;
  for (const w of terms.values()) totalW += w;
  const denom = Math.min(totalW, coverCap);

  /** postings: `{ term: [[chunkId, tf], ...] }` —— 先按词取出候选块，不必全表扫 */
  const postings = index?.postings ?? {};
  const dfOf = (t) => (postings[t]?.length ?? 0);
  const avgLen = Number(index?.avgLen) || 1;
  /** id → 块。**必须先建 Map**：在词循环里 `chunks.find()` 是 O(n²)，3000 块会卡住 */
  const byId = new Map(chunks.map((c) => [c.id, c]));

  /** chunkId → 累计分数 / 命中权重 */
  const acc = new Map();
  for (const [t, qw] of terms) {
    const list = postings[t];
    if (!Array.isArray(list)) continue;
    const df = list.length;
    const idf = idfOf(df, N);
    if (!(idf > 0)) continue;
    for (const [cid, tf] of list) {
      const c = byId.get(cid);
      if (!c) continue;
      const len = Number(c.len) || 1;
      const norm = K1 * (1 - B + (B * len) / avgLen);
      const gain = idf * qw * ((tf * (K1 + 1)) / (tf + norm));
      const cur = acc.get(cid) ?? { chunk: c, score: 0, matchedW: 0 };
      cur.score += gain;
      cur.matchedW += qw;
      acc.set(cid, cur);
    }
  }

  /** 短语：查询去疑问词后是一个短连续串，且块里原样出现 */
  const phrase = stripAsk(q).trim().replace(/\s+/g, '');
  const usePhrase = phrase.length >= 2 && phrase.length <= 8;

  const scored = [];
  for (const row of acc.values()) {
    const { chunk, score, matchedW } = row;
    const cover = denom > 0 ? matchedW / denom : 0;
    if (cover < minCover) continue;

    let s = score;

    /** 标题命中：按"查询权重的多少落在标题里"给最多 30% 加成 */
    if (chunk.heading) {
      let hitW = 0;
      for (const [t, qw] of terms) if (chunk.heading.includes(t)) hitW += qw;
      if (hitW > 0 && totalW > 0) s *= 1 + HEADING_BOOST_MAX * Math.min(1, hitW / totalW);
    }

    /** 短语加成：只有原样出现才给，避免"词都中了但顺序不对"也被加 */
    if (usePhrase && chunk.text.includes(phrase)) s *= PHRASE_BOOST;

    /**
     * 标题**完整包含**查询短语 → 再叠一层。
     *
     * 为什么单独给：BM25 的长度归一让短块天然占便宜（同样的词频，分母更小），
     * 于是问「退款流程」时「部分退款」那一段会压过主流程 —— 实测就是这样。
     * 而「标题里就是这个短语」是比词频强得多的信号：这一段**就是**讲这个的。
     */
    if (usePhrase && chunk.heading && chunk.heading.includes(phrase)) s *= HEADING_PHRASE_BOOST;

    scored.push({ chunk, score: s, cover });
  }

  scored.sort((a, b) => b.score - a.score);
  return {
    hits: scored.slice(0, Math.max(1, limit)),
    total: N,
    matched: scored.length,
  };
}

/**
 * 给一块正文算词频（MMR 算相似度要用）。
 * 结果挂在 chunk 上缓存，避免同一轮里重复切词。
 */
export function termsOf(chunk) {
  if (!chunk.__terms) {
    const tf = termCounts(chunk.text);
    chunk.__terms = tf;
    chunk.len = [...tf.values()].reduce((a, b) => a + b, 0) || 1;
  }
  return chunk.__terms;
}
