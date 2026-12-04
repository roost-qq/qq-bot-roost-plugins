/**
 * 记录元数据的清洗。
 *
 * 「机器人自己记的」和「用户手写的」都可能带一段元数据：
 *
 * ```
 * 退款要走原路退回，一到三个工作日到账。
 *
 * > 来源：官网帮助中心
 * > 标签：退款, 售后
 * > 记于 2026-12-04（机器人自动记录，可直接编辑或删除）
 * ```
 *
 * 这段东西对检索**只有害处**：
 *   · 里面有日期和「来源」「记于」这类高频词，参与 TF 打分会把这一段的分数
 *     抬高 —— 实测出现过「整段只有『来源：人工整理 / 记于 …』却排在正文前面」，
 *     模型拿到的命中详情全是噪音；
 *   · 按空行切块时，那两行引用会各自变成一个独立"知识段"。
 *
 * 所以：**切块前合并、建索引时剔除**。注意只影响索引文本，
 * `read` 取全文时仍给用户看到完整原文（用户自己写的，不该被悄悄改）。
 */

/** 元数据行的前缀。`>` 引用块 + 「来源 / 标签 / 记于」开头 */
const META_LINE_RE = /^\s*>\s*(来源|标签|记于)\s*[:：]?/;

export function isMetaLine(line) {
  return META_LINE_RE.test(String(line ?? ''));
}

/**
 * 判断一段正文是不是**纯元数据**（所有非空行都是元数据行）。
 * 纯元数据的段落要并回上一段，而不是自己成段。
 */
export function isMetaOnly(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(isMetaLine);
}

/**
 * 建索引用的正文：剔掉元数据行。
 * 连续被剔掉之后留下的多余空行要收掉，否则块里全是空行。
 */
export function stripMeta(text) {
  const kept = String(text ?? '')
    /**
     * HTML 注释也要剥：自动记录的文件开头有
     * `<!-- 由「本地知识库」自动记录；你可以直接编辑、也可以整个删掉 -->`，
     * 它对检索毫无价值，却会占掉命中详情里正文的位置（实测就是这么暴露出来的）。
     */
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .split('\n')
    .filter((l) => !isMetaLine(l))
    .join('\n');
  return kept.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 把「纯元数据段落」并回上一段。
 *
 * 输入是 `splitSections` 的结果（`{ heading, headingPath, body }` 数组），
 * 输出同形状。合并后 `body` 保留原文（含元数据），索引时再 `stripMeta`。
 *
 * 为什么不在切块后做：切块已经按父块上限切开了，合并就没法"并回上一段"。
 */
export function mergeMetaSections(sections) {
  const out = [];
  for (const sec of sections || []) {
    const body = String(sec?.body ?? '');
    if (isMetaOnly(body) && out.length) {
      out[out.length - 1] = {
        ...out[out.length - 1],
        body: `${out[out.length - 1].body}\n\n${body}`.trim(),
      };
      continue;
    }
    out.push(sec);
  }
  return out;
}
