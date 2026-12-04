/**
 * 切块：Markdown 标题层级 → 父块 → 子块。
 *
 * ## 为什么是两层（父子分段）
 *
 * 单层切块永远在"检索准"和"上下文够"之间二选一：
 *   · 块小（400 字）→ 检索准，但命中后给模型看的两三句话根本不够答题；
 *   · 块大（1500 字）→ 上下文够，但一个块里塞了五件事，检索分数被摊薄。
 *
 * 业界（Dify 的 `hierarchical_model`）的做法是切两层：**子块建索引参与打分，
 * 命中后返回它所属的父块**。检索粒度与阅读粒度解耦，两边都不将就。
 *
 * ## 分隔符优先级链
 *
 * 超长段落不能按字数硬切 —— 切在「…以上就是完整」+「的退款流程说明」中间，
 * 一句话被劈成两半，那个短语的 tf 就摊到两块里，哪块都拿不到满分。
 * 所以依次降级：空行 → 换行 → 中文句号 → 叹号问号 → 分号 → 英文句号 → 空格 → 逐字。
 *
 * 中文标点必须在空格之前：中文句子之间通常没有空格，跳过句号直接按空格切
 * 等于按字数硬切。
 */

import { mergeMetaSections } from './meta.mjs';

/** 子块目标长度：检索粒度 */
export const CHILD_SIZE = 400;
/** 子块重叠：避免答案正好被切断 */
export const CHILD_OVERLAP = 60;
/** 父块上限：命中后返回给模型的正文，超过就再切一个父块 */
export const PARENT_MAX = 1500;
/** 一个段落短于这个长度就不单独成块（避免"来源：xxx"这种噪音成段） */
export const MIN_SECTION_CHARS = 8;

/**
 * 分隔符优先级：从粗到细。
 *
 * 空串是最后一档（逐字硬切），必须有 —— 一个 3000 字没有任何标点的串
 * （比如 base64 或者一整段拼音）也得能切。
 */
export const SEPARATORS = ['\n\n', '\n', '。', '！', '？', '；', '. ', ' ', ''];

/** Markdown ATX 标题：`# 标题` 到 `###### 标题` */
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/**
 * 按分隔符链把文本切到目标长度以内。
 *
 * @param {string} text
 * @param {number} size 目标长度
 * @param {number} [overlap] 相邻块重叠字数（只在同一父块内做，跨父块不重叠）
 * @returns {string[]}
 */
export function splitBySeparators(text, size, overlap = 0) {
  const src = String(text ?? '');
  if (!src) return [];
  if (src.length <= size) return [src.trim()].filter(Boolean);

  /** 找这一层最粗的分隔符 */
  let sep = '';
  for (const s of SEPARATORS) {
    if (s === '') { sep = ''; break; }
    if (src.includes(s)) { sep = s; break; }
  }

  /**
   * 已经到最后一档：只能硬切。
   * **必须在递归之前处理**，否则 `splitBySeparators(p, size)` 里
   * `p.length > size` 仍然成立、`sep` 仍然是空串 → 无限递归。
   */
  if (sep === '') {
    const out = [];
    const step = Math.max(1, size - overlap);
    for (let i = 0; i < src.length; i += step) {
      const piece = src.slice(i, i + size).trim();
      if (piece) out.push(piece);
      if (i + size >= src.length) break;
    }
    return out;
  }

  /** 切开但把分隔符留在前一段尾部，避免句号丢失影响阅读 */
  const raw = src.split(sep);
  const parts = raw.map((p, i) => (i < raw.length - 1 ? p + sep : p)).filter((p) => p !== '');

  const out = [];
  let buf = '';
  for (const p of parts) {
    if (p.length > size) {
      /** 单片段自己就超长：先把攒的吐出去，再对它降级切 */
      if (buf.trim()) { out.push(buf.trim()); buf = ''; }
      for (const sub of splitBySeparators(p, size, overlap)) out.push(sub);
      continue;
    }
    if (buf.length + p.length > size) {
      if (buf.trim()) out.push(buf.trim());
      buf = overlap > 0 ? buf.slice(Math.max(0, buf.length - overlap)) + p : p;
    } else {
      buf += p;
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/**
 * 按 Markdown 标题切成小节。
 *
 * @returns {Array<{ level:number, heading:string, headingPath:string, body:string }>}
 *   `headingPath` 形如「项目术语表 › 摸鱼模式」，用于命中详情里标出处。
 */
export function splitSections(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  const out = [];

  /**
   * `crumbs` 维护当前标题链。
   *
   * ⚠️ 截断必须用 `length = level - 1`，**不能** `crumbs = crumbs.slice(0, level - 1)`
   * 之后直接 `crumbs[level - 1] = title`：对 `level = 2`，slice 保留 index 0，
   * 而 `crumbs[1] = …` 写的是一个**仍然存在**的数组尾巴（index 1 上可能还留着
   * 上一个二级标题），于是新标题会带上旧的父级。
   * 实测后果：`# 标题` + `## 标题` 被解析成「标题 › 标题 › 标题」，
   * 多级文档整篇出处都会错位。
   */
  const crumbs = [];
  let cur = null;

  const flush = () => {
    if (!cur) return;
    const body = cur.lines.join('\n').trim();
    if (body) {
      out.push({
        level: cur.level,
        heading: cur.title,
        headingPath: [...cur.path, cur.title].filter(Boolean).join(' › '),
        body,
      });
    }
    cur = null;
  };

  for (const line of lines) {
    const m = HEADING_RE.exec(line);
    if (m) {
      flush();
      const level = m[1].length;
      const title = m[2].trim();
      crumbs.length = Math.max(0, level - 1);
      const path = [...crumbs].filter(Boolean);
      crumbs[level - 1] = title;
      cur = { level, title, path, lines: [] };
      continue;
    }
    if (cur) cur.lines.push(line);
    else {
      /** 第一个标题之前的正文：挂在「无标题」节上，用文件名当 heading */
      cur = { level: 0, title: '', path: [], lines: [line] };
    }
  }
  flush();

  /** 整篇没有标题：按空行分段，heading 用文件名（由调用方填） */
  if (!out.length) {
    const body = src.trim();
    if (body) out.push({ level: 0, heading: '', headingPath: '', body });
  }
  return out;
}

/**
 * 把一篇文档切成「父块 + 子块」。
 *
 * @param {string} text 已解码的正文
 * @param {object} [opt]
 * @param {string} [opt.rel] 相对路径，用来生成 ref
 * @param {string} [opt.fileTitle] 文件名（无标题文档的 heading 兜底）
 * @returns {{ parents: Array, children: Array, dropped: number }}
 *   `dropped` = 因为太短被丢掉的段落数（面板上要能看见"有内容没进库"）
 */
export function splitDocument(text, {
  rel = '',
  fileTitle = '',
  childSize = CHILD_SIZE,
  childOverlap = CHILD_OVERLAP,
  parentMax = PARENT_MAX,
  minChars = MIN_SECTION_CHARS,
} = {}) {
  /**
   * 顺序：先按标题切小节 → 再把纯元数据段并回上一段 → 最后切父/子块。
   *
   * **不能反过来**：切完父块就没办法"并回上一段"了；也不能在调用方先合并
   * 再传进来 —— 那样标题行已经被 `splitSections` 剥掉，`headingPath` 全空。
   */
  const sections = mergeMetaSections(splitSections(text));
  const parents = [];
  const children = [];
  let dropped = 0;

  for (const sec of sections) {
    const heading = sec.heading || fileTitle || '';
    const headingPath = sec.headingPath || heading;

    /**
     * 小节正文按父块上限再切。父块不重叠：重叠是为了"答案不被切断"，
     * 而父子结构里子块已经承担了细粒度，父块重叠只会让返回的正文重复。
     */
    const pieces = sec.body.length > parentMax
      ? splitBySeparators(sec.body, parentMax, 0)
      : [sec.body];

    for (const piece of pieces) {
      const body = piece.trim();
      /** 太短的不单独成块：`> 来源：xxx` 这类元数据被切开后会变成噪音块 */
      if (body.replace(/\s+/g, '').length < minChars) { dropped += 1; continue; }

      const pIdx = parents.length + 1;
      const parentId = `${rel}#${pIdx}`;
      parents.push({ id: parentId, rel, heading, headingPath, text: body, level: sec.level });

      const subs = splitBySeparators(body, childSize, childOverlap);
      subs.forEach((sub, i) => {
        const t = sub.trim();
        if (t.replace(/\s+/g, '').length < minChars) { dropped += 1; return; }
        children.push({
          id: `${parentId}.${i + 1}`,
          parentId,
          rel,
          heading,
          headingPath,
          text: t,
        });
      });
    }
  }

  return { parents, children, dropped };
}
