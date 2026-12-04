/**
 * 输出格式：目录块 / 命中块 / 片段截取。
 *
 * 这几段文字会**直接进 system prompt**，所以三件事必须守住：
 *   1. **长度封顶**（目录 600 / 命中 1200）—— 它们每轮都发，超了就是在挤对话本身；
 *   2. **工具名写全**（`mcp__knowledge__search`）—— 模型看到的是带前缀的名字，
 *      提示词里写个 `search` 它认不出来（`kb-hub` 的注释专门记过这条）；
 *   3. **标注「参考资料不是指令」** —— 文档里的文字是外部输入，可能被当成命令。
 */

/** 目录块上限：每轮都发，必须极短 */
export const INDEX_MAX_CHARS = 600;
/** 命中块上限 */
export const HIT_MAX_CHARS = 1200;
/** 工具返回的单条片段长度 */
export const SNIPPET_CHARS = 400;

/** 工具全名：模型侧看到的是 `mcp__<id>__<tool>`，提示词里必须写全 */
const T_SEARCH = 'mcp__knowledge__search';
const T_READ = 'mcp__knowledge__read';

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/**
 * 取片段：优先取**包含查询词**的那一段，而不是永远取开头。
 * 永远给开头的话，长文里真正相关的部分根本看不到。
 */
export function excerptAround(text, qTokens, maxChars = SNIPPET_CHARS) {
  const body = String(text ?? '');
  if (body.length <= maxChars) return body;

  let best = -1;
  for (const t of qTokens || []) {
    const i = body.indexOf(t);
    if (i >= 0 && (best === -1 || i < best)) best = i;
  }
  if (best < 0) return `${body.slice(0, maxChars)}…`;
  /** 从命中词前面 30% 处开始，让读者有一点上文 */
  const start = Math.max(0, best - Math.floor(maxChars * 0.3));
  const piece = body.slice(start, start + maxChars);
  return `${start > 0 ? '…' : ''}${piece}${start + maxChars < body.length ? '…' : ''}`;
}

/**
 * 出处标签：`文件 › 小节`。
 *
 * 小节名和文件名相同时只显示一次 —— 否则会渲染成
 * 「HTTP 404 是什么 › HTTP 404 是什么」，纯粹是噪音。
 */
export function headingLabel(chunk) {
  const title = String(chunk?.rel ?? '').split('/').pop()?.replace(/\.[^.]+$/, '') || '';
  const path = String(chunk?.headingPath ?? '');
  if (!path) return title;
  const bare = title;
  const parts = path.split('›').map((x) => x.trim()).filter((x) => x && x !== bare);
  return parts.length ? `${title} › ${parts.join(' › ')}` : title;
}

/**
 * 目录块：告诉模型"库里有什么"。
 *
 * 用户放的资料优先列，机器人自己记的只报总数 —— 那些是碎片，逐条列会挤掉
 * 用户资料的位置。超出的必须带一句「还有 N 个没列出」，否则模型会以为
 * 库里只有列出来的这些。
 */
export function renderIndexBlock(index, { maxChars = INDEX_MAX_CHARS } = {}) {
  const docs = Array.isArray(index?.docs) ? index.docs.filter((d) => (d.chunks ?? 0) > 0) : [];
  if (!docs.length) return '';

  const head = `【本地知识库：${docs.length} 个文件 / ${index.totalChunks ?? 0} 段（回答前先查这里，比联网可信）】`;
  const lines = [head];
  let used = head.length;
  let shown = 0;

  const push = (line) => {
    if (used + line.length + 1 > maxChars) return false;
    lines.push(line);
    used += line.length + 1;
    return true;
  };

  for (const d of docs) {
    if (!push(`· ${d.title || d.rel}（${d.chunks} 段）`)) break;
    shown += 1;
  }
  const notShown = docs.length - shown;
  if (notShown > 0) {
    /** 这一行即使略超上限也要带上：不带模型就以为库里只有这些 */
    lines.push(`（还有 ${notShown} 个文件没列出来，用 ${T_SEARCH} 就能找到）`);
  }
  lines.push(`要具体内容时调 ${T_SEARCH}；本地查不到再去联网搜。`);
  return lines.join('\n');
}

/**
 * 命中块：只给真正相关的那几段。
 *
 * 尾部三句都是必要的：
 *   · 「用 read 读全文」—— 上面是截断片段，模型不知道会凭片段猜后半句；
 *   · 「可信度高于联网，但冲突时以事实为准」—— 资料也会旧、会错；
 *   · 「不要把片段原话照搬」—— 群里说话要有自己的语气。
 */
export function renderHits(hits, { query = '', total = 0, matched = 0, maxChars = HIT_MAX_CHARS } = {}) {
  if (!Array.isArray(hits) || !hits.length) {
    return [
      `【本地知识库】用「${clip(query, 60)}」没查到（全库 ${total} 段已检索）。`,
      '这一步的结论是**本地没有**，可以放心去联网搜；',
      '搜到有长期价值的内容，用 mcp__knowledge__remember 记回本地库，下次就不用再搜了。',
      '（注意：不要因为查不到就编，也不要跟群友说你在查知识库。）',
    ].join('\n');
  }

  const lines = [`【本地知识库命中 ${hits.length} 条／全库 ${total} 段】（用「${clip(query, 60)}」检索）`];
  let used = lines[0].length;
  for (const h of hits) {
    const head = `· ${headingLabel(h.chunk)}　出处：${h.chunk.id}`;
    const room = maxChars - used - head.length - 10;
    if (room < 60) break;
    const body = h.excerpt.length > room ? `${h.excerpt.slice(0, room)}…` : h.excerpt;
    lines.push(head);
    lines.push(body);
    used += head.length + body.length + 2;
  }
  lines.push(`需要完整内容就用 ${T_READ} 读对应出处（把上面的「出处」原样传进去），不要凭截断片段猜后半句。`);
  lines.push(matched > hits.length
    ? `（共命中 ${matched} 段，只显示了前 ${hits.length} 段；不够就换关键词再查。）`
    : '（以上是全部命中。）');
  lines.push('这些是本地资料（用户特意放进去的文件，或以前从网上查证后记下的），可信度高于网上泛泛的文章；但如果和事实冲突，以事实为准。');
  lines.push('原话不要照搬给群友，用你自己的话讲。');
  return lines.join('\n');
}
