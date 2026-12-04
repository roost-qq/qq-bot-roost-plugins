/**
 * 建索引：扫描 → 解码 → 切块 → 倒排 → 落盘。
 *
 * ## 增量在哪
 *
 * 增量体现在**不重新解码和切块**：每个文件记 `(mtimeMs, size)` 签名，签名没变
 * 就直接复用上次的块（正文 + 块元信息都落盘了，连读盘都省了）。
 * 倒排表本身每次全量重算 —— 3000 块 × 30 个唯一词 ≈ 9 万次 Map 操作，
 * 几十毫秒；而读盘 + 解码 + 切块才是大头（1000 篇实测 1.6 秒）。
 * 用"全量重算倒排"换掉一大坨差量维护的代码，是笔划算的买卖。
 *
 * ## 为什么正文也落盘
 *
 * 每轮注入要**同步**拿命中片段的正文，不能现读文件（同步 IO 几百块会卡住
 * 事件循环）。所以 `index.json` 里带正文：3000 块 × 400 字 ≈ 3.6MB，
 * 一次 load 就够。代价是落盘体积，换来的是注入链路上零 IO。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, posix, sep } from 'node:path';

import { decodeFile } from './decode.mjs';
import { splitDocument } from './chunk.mjs';
import { stripMeta } from './meta.mjs';
import { termCounts } from './tokenize.mjs';
import { EXTRACT_EXT } from './extract.mjs';

/** 索引格式版本：结构变了就 +1，旧文件会被当成「没有索引」重建 */
export const INDEX_VERSION = 1;

/** 认这些后缀。`.html` 也在内：很多人把网页另存为文档 */
export const TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.log', '.html', '.htm']);

/** 单文件上限：再大就不是"知识库文档"了，是数据集 */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
/**
 * PDF / DOCX 单独放宽到 32MB：这两个格式里大量是图片和排版信息，
 * 正文往往只有几十 KB。按 4MB 卡会把正常的扫描件/带图文档全拒掉。
 */
export const MAX_BINARY_BYTES = 32 * 1024 * 1024;

/** 递归深度上限：防止用户把整个盘符扔进来 */
const MAX_DEPTH = 6;

const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
};

/**
 * 递归列出可索引文件（相对路径，POSIX 分隔符）。
 *
 * 跳过：点开头的（`.index.json` 自己、`.git`）、`node_modules`、超深度。
 */
export function walkFiles(root, { depth = 0, out = [] } = {}) {
  if (depth > MAX_DEPTH) return out;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const abs = join(root, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules') continue;
      walkFiles(abs, { depth: depth + 1, out });
    } else if (e.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

/** 极简 HTML 剥标签：知识库只要正文，不要脚本样式 */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 文件签名。**不要 `Math.round(mtimeMs)`** —— 那会丢掉毫秒小数，
 * 同一毫秒内的两次写入签名完全相同，增量就漏判了（Linux CI 上实测：
 * 写完立刻重建，被当成"没变"直接复用旧块）。
 */
const sigOf = (st) => `${st.mtimeMs.toFixed(3)}:${st.size}`;

/**
 * 读 PDF/DOCX 的预提取缓存。
 *
 * **不 import `prepare.mjs`**：那个模块要 `walkFiles`，两边互相 import 会绕成
 * 循环依赖（ESM 能跑但容易踩 TDZ）。这里只需要十行读文件的逻辑，直接内联。
 *
 * @returns {string|null} null = 没缓存 / 缓存过期
 */
function readCached(root, rel, sig) {
  const cacheDir = join(root, '.cache');
  const file = join(cacheDir, `${rel}.txt`);
  if (!existsSync(file)) return null;
  try {
    const manifest = JSON.parse(readFileSync(join(cacheDir, 'manifest.json'), 'utf8'));
    if (manifest?.[rel]?.sig !== sig || manifest?.[rel]?.ok === false) return null;
    return readFileSync(file, 'utf8');
  } catch { return null; }
}

/**
 * 建（或增量更新）索引。
 *
 * @param {object} o
 * @param {string} o.docsDir 文档根目录
 * @param {object|null} [o.prev] 上一次的索引（结构见文件末尾 `saveIndex`）
 * @param {(m:string)=>void} [o.log]
 * @returns {{ index: object, stats: { files:number, chunks:number, reused:number, rebuilt:number, removed:number, skipped:number, ms:number } }}
 */
export function buildIndex({ docsDir, prev = null, log = () => {}, maxBytes = MAX_FILE_BYTES } = {}) {
  const started = Date.now();
  if (!docsDir) throw new TypeError('buildIndex 需要 docsDir');

  const prevOk = prev && prev.version === INDEX_VERSION && Array.isArray(prev.docs) && Array.isArray(prev.chunks);
  /** 旧索引按 rel 索引，方便按文件复用 */
  const prevByRel = new Map();
  if (prevOk) {
    for (const d of prev.docs) prevByRel.set(d.rel, d);
  }
  const prevChunksByRel = new Map();
  if (prevOk) {
    for (const c of prev.chunks) {
      if (!prevChunksByRel.has(c.rel)) prevChunksByRel.set(c.rel, []);
      prevChunksByRel.get(c.rel).push(c);
    }
  }

  const docs = [];
  const chunks = [];
  const skipped = [];
  let reused = 0;
  let rebuilt = 0;

  const files = existsSync(docsDir) ? walkFiles(docsDir) : [];
  for (const abs of files) {
    const rel = abs.slice(docsDir.length + 1).split(sep).join(posix.sep);

    const ext = extOf(abs);
    const needExtract = EXTRACT_EXT.has(ext);
    if (!TEXT_EXT.has(ext) && !needExtract) {
      skipped.push({ rel, reason: `不是可索引的文本格式（${ext || '无后缀'}）` });
      continue;
    }

    let st;
    try { st = statSync(abs); } catch (e) {
      skipped.push({ rel, reason: `读不到文件信息：${e?.message ?? e}` });
      continue;
    }
    const cap = needExtract ? MAX_BINARY_BYTES : maxBytes;
    if (st.size > cap) {
      skipped.push({ rel, reason: `超过 ${Math.round(cap / 1024)}KB（实际 ${Math.round(st.size / 1024)}KB）` });
      continue;
    }
    /** 空文件也记签名，否则每次建索引都会重试一遍 */
    if (st.size === 0) {
      skipped.push({ rel, reason: '空文件' });
      docs.push({ rel, title: rel, encoding: 'utf-8', bytes: 0, mtime: Math.round(st.mtimeMs), chunks: 0, sig: sigOf(st) });
      continue;
    }

    const sig = sigOf(st);
    const old = prevByRel.get(rel);
    /** 签名没变：直接复用上次的块（连读盘都省了） */
    if (old && old.sig === sig && prevChunksByRel.has(rel)) {
      docs.push({ ...old });
      chunks.push(...prevChunksByRel.get(rel));
      reused += 1;
      continue;
    }

    let dec;
    let raw;
    if (needExtract) {
      /**
       * PDF / DOCX 读**预提取的缓存**（`prepare.mjs` 异步写好的），
       * 因为这里必须同步。缓存不存在就跳过 —— 让用户在面板上点「重建索引」，
       * 而不是在这儿 await 一个可能几秒的解析。
       */
      const cached = readCached(docsDir, rel, sig);
      if (cached == null) {
        skipped.push({ rel, reason: 'PDF/DOCX 还没提取文本（点「重建索引」会先提取）' });
        continue;
      }
      dec = { encoding: 'utf-8', warning: '' };
      raw = cached;
    } else {
      let buf;
      try { buf = readFileSync(abs); } catch (e) {
        skipped.push({ rel, reason: `读取失败：${e?.message ?? e}` });
        continue;
      }
      dec = decodeFile(buf);
      if (!dec.ok) { skipped.push({ rel, reason: dec.reason }); continue; }
      if (dec.warning) log(`${rel}：${dec.warning}`);
      raw = ext === '.html' || ext === '.htm' ? htmlToText(dec.text) : dec.text;
    }
    if (!raw.trim()) {
      skipped.push({ rel, reason: '解码后没有正文' });
      docs.push({ rel, title: rel, encoding: dec.encoding, bytes: st.size, mtime: Math.round(st.mtimeMs), chunks: 0, sig });
      continue;
    }

    const title = rel.split('/').pop().replace(/\.[^.]+$/, '');
    /** 切小节 / 合并元数据段 / 切父子块 三步都在 `splitDocument` 里，顺序有讲究 */
    const r = splitDocument(raw, { rel, fileTitle: title });

    chunks.push(...r.parents.map((p) => ({ ...p, kind: 'parent' })));
    chunks.push(...r.children.map((c) => ({ ...c, kind: 'child' })));

    docs.push({
      rel,
      title,
      encoding: dec.encoding,
      bytes: st.size,
      mtime: Math.round(st.mtimeMs),
      chunks: r.children.length,
      dropped: r.dropped,
      sig,
    });
    rebuilt += 1;
  }

  /** 被删掉的文件：不在 docs 里，块自然也不会进 chunks；这里只统计个数 */
  const kept = new Set(docs.map((d) => d.rel));
  let removed = 0;
  if (prevOk) for (const d of prev.docs) if (!kept.has(d.rel)) removed += 1;

  /** 倒排：只对子块建（父块不参与检索，只用于返回正文） */
  const postings = new Map();
  let totalLen = 0;
  let childCount = 0;
  for (const c of chunks) {
    if (c.kind !== 'child') continue;
    childCount += 1;
    /**
     * **算词频用剥过元数据的文本**：`> 来源 / 标签 / 记于` 和 HTML 注释里有
     * 日期与「来源」这类高频词，留在 TF 里会把"整段只有元数据"的块抬到正文前面。
     * 但 `c.text` 本身不动 —— `read` 取全文时还要给用户看完整原文。
     *
     * **标题也要算进去**：标题是"这段在讲什么"最直接的说明，但切块时
     * 标题行已经被 `splitSections` 剥走了。实测漏掉它的后果：问「怎么点歌」
     * 返回空 —— 正文写的是"支持网易云与 QQ 音乐"，一个字都没提"点歌"，
     * 而那个词只在标题里。
     */
    const tf = termCounts(`${c.heading ? `${c.heading}\n` : ''}${stripMeta(c.text)}`);
    c.len = [...tf.values()].reduce((a, b) => a + b, 0) || 1;
    totalLen += c.len;
    for (const [t, n] of tf) {
      if (!postings.has(t)) postings.set(t, new Map());
      postings.get(t).set(c.id, n);
    }
  }

  const index = {
    version: INDEX_VERSION,
    builtAt: Date.now(),
    docs,
    chunks,
    skipped,
    /** 落盘时转成 `{ term: [[chunkId, tf], ...] }`，Map 不能直接 JSON */
    postings: Object.fromEntries([...postings].map(([t, m]) => [t, [...m]])),
    avgLen: childCount ? totalLen / childCount : 1,
    totalChunks: childCount,
  };

  const ms = Date.now() - started;
  return {
    index,
    stats: {
      files: docs.length, chunks: childCount, reused, rebuilt, removed,
      skipped: skipped.length, ms,
    },
  };
}

/** 读旧索引；不存在 / 版本不对 / 坏了都返回 null（当成没有索引） */
export function loadIndex(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw?.version !== INDEX_VERSION) return null;
    return raw;
  } catch { return null; }
}

/** 原子落盘：tmp → rename。写到一半崩了不会留下半个 JSON 让下次启动解析失败 */
export function saveIndex(file, index) {
  const dir = file.slice(0, Math.max(0, file.lastIndexOf(sep))) || '.';
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(index)}\n`, 'utf8');
  renameSync(tmp, file);
}
