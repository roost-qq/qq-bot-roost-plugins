/**
 * 「机器人自己记下的知识」——写回 `learned/` 子目录。
 *
 * ## 为什么要单独一个子目录
 *
 * 用户放的资料和机器人记的东西**可信度不一样**：前者是用户特意放进去的，
 * 后者是从网上摘的、可能过时、可能是模型编的。混在一个目录里，
 * 面板上分不出来，用户想清理也无从下手。
 *
 * 分开之后：`learned/` 可以整目录删掉、可以限量淘汰，用户资料一个字都不动。
 *
 * ## 为什么必须带来源
 *
 * 没有来源的自动记录最容易把模型编的东西也存进来。带来源至少能在事后核对，
 * 而且会写进元数据块 —— 那个块在建索引时会被剔掉（`meta.mjs`），
 * 所以来源不会污染检索分数，只在 `read` 全文时给用户看。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** learned 目录最多留几个文件，超了按修改时间删最旧 */
export const LEARNED_MAX_FILES = 500;
/** 单次最多记多少字：从搜索结果里摘的，太长说明在整篇搬运 */
export const LEARNED_MAX_CHARS = 4000;
/** 同名去重：前这么多个字已经出现过就不再追加 */
const DEDUPE_PREFIX = 80;

/** 文件名净化：去掉路径分隔符和 Windows 保留字符，限长 60 */
export function safeName(input) {
  const raw = String(input ?? '').trim();
  const cleaned = raw
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 60);
  return cleaned || `note-${Date.now()}`;
}

/** 递归建目录 + 原子写 */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

/**
 * learned 目录限量：超了删最旧的。
 * @returns {number} 删了几个
 */
export function pruneLearned(learnedDir, maxFiles = LEARNED_MAX_FILES) {
  let files;
  try {
    files = readdirSync(learnedDir)
      .filter((f) => f.endsWith('.md') || f.endsWith('.txt'))
      .map((f) => {
        const abs = join(learnedDir, f);
        try { return { abs, f, mtime: statSync(abs).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtime - b.mtime);
  } catch { return 0; }
  if (files.length <= maxFiles) return 0;
  const doomed = files.slice(0, files.length - maxFiles);
  let n = 0;
  for (const d of doomed) {
    try { unlinkSync(d.abs); n += 1; } catch { /* 删不掉就算了，下次再试 */ }
  }
  return n;
}

/**
 * 记一条。
 *
 * @param {object} o
 * @param {string} o.dir 数据目录（learned 会在它下面建）
 * @param {string} o.title 主题（也是文件名）
 * @param {string} o.content 正文
 * @param {string} [o.source] 来源（网址或标题）。建议必填 —— 没有来源的记录很难事后核对
 * @param {string} [o.tags] 标签，逗号分隔
 * @param {number} [o.maxChars]
 * @param {number} [o.maxFiles]
 * @returns {{ok:true, file:string, appended:boolean, chars:number, pruned:number} | {ok:false, reason:string}}
 */
export function remember({
  dir, title, content, source = '', tags = '',
  maxChars = LEARNED_MAX_CHARS, maxFiles = LEARNED_MAX_FILES,
} = {}) {
  const base = String(dir ?? '').trim();
  if (!base) return { ok: false, reason: '数据目录不可用' };

  const body = String(content ?? '').trim();
  if (!body) return { ok: false, reason: '内容不能为空' };
  if (body.length > maxChars) {
    return { ok: false, reason: `内容太长（${body.length} 字，上限 ${maxChars}）—— 摘要点，别整篇搬` };
  }

  const learnedDir = join(base, 'learned');
  const name = safeName(title);
  const file = join(learnedDir, `${name}.md`);

  try {
    mkdirSync(learnedDir, { recursive: true });

    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    const block = [
      body,
      '',
      source ? `> 来源：${String(source).slice(0, 300)}` : '',
      tags ? `> 标签：${String(tags).slice(0, 120)}` : '',
      `> 记于 ${stamp}（机器人自动记录，可直接编辑或删除）`,
    ].filter(Boolean).join('\n');

    const exists = existsSync(file);
    if (exists) {
      const old = readFileSync(file, 'utf8');
      /** 防重复：同样的开头已经在里面了就不再加 */
      if (old.includes(body.slice(0, Math.min(DEDUPE_PREFIX, body.length)))) {
        return { ok: true, file: `learned/${name}.md`, appended: false, chars: 0, pruned: 0 };
      }
      writeAtomic(file, `${old.trimEnd()}\n\n${block}\n`);
    } else {
      writeAtomic(file, `# ${name}\n\n<!-- 由「本地知识库」自动记录；你可以直接编辑、也可以整个删掉 -->\n${block}\n`);
    }

    const pruned = pruneLearned(learnedDir, maxFiles);
    return { ok: true, file: `learned/${name}.md`, appended: exists, chars: body.length, pruned };
  } catch (e) {
    return { ok: false, reason: `写入失败：${e?.message ?? e}` };
  }
}
