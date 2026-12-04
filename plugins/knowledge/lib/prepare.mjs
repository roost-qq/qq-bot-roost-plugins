/**
 * 预提取：把 PDF / DOCX 先转成纯文本缓存，再让索引层同步读。
 *
 * ## 为什么要有这一步
 *
 * `buildIndex` 是**同步**的 —— 每轮注入的 `__context` 和面板动作都依赖它同步返回。
 * 而 PDF/DOCX 的解析是异步的（PDF.js 要 await）。两条路走不到一起。
 *
 * 所以拆成两段：**先异步提取到 `.cache/`，再同步建索引读缓存**。
 * 代价是多一次落盘，换来的是索引层对格式完全无感。
 *
 * ## 缓存失效
 *
 * 按 `(mtime, size)` 签名。签名没变就不重新解析 —— PDF 解析是整条链路上最慢的
 * 一步（一个 26MB 的 PDF 要几秒），每次重建都重跑会让人以为卡死了。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { EXTRACT_EXT, extractPdf, extractDocx } from './extract.mjs';
import { walkFiles } from './build-index.mjs';

/** 缓存目录：点开头，`walkFiles` 会跳过，不会被当文档索引 */
export const CACHE_DIR = '.cache';
const MANIFEST = 'manifest.json';

const cacheFileOf = (root, rel) => join(root, CACHE_DIR, `${rel}.txt`);

/**
 * 文件签名。**不要 `Math.round(mtimeMs)`** —— 那会丢掉毫秒小数，
 * 同一毫秒内的两次写入签名完全相同，增量就漏判了（Linux CI 上实测：
 * 写完立刻重建，被当成"没变"直接复用旧块）。
 */
const sigOf = (st) => `${st.mtimeMs.toFixed(3)}:${st.size}`;

function readManifest(root) {
  try {
    const j = JSON.parse(readFileSync(join(root, CACHE_DIR, MANIFEST), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

function writeManifest(root, manifest) {
  const dir = join(root, CACHE_DIR);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${MANIFEST}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 1)}\n`, 'utf8');
  renameSync(tmp, join(dir, MANIFEST));
}

/**
 * 读某个 PDF/DOCX 的缓存文本（同步）。
 *
 * @returns {string|null} null = 没有缓存 / 缓存过期
 */
export function readCachedText(root, rel, sig) {
  const file = cacheFileOf(root, rel);
  if (!existsSync(file)) return null;
  const m = readManifest(root)[rel];
  if (!m || m.sig !== sig) return null;
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

/**
 * 扫描并提取所有 PDF / DOCX。
 *
 * @param {object} o
 * @param {string} o.root 数据目录
 * @param {string} [o.depsDir] 共享依赖目录（`ROOST_DEPS_DIR`）
 * @param {(m:string)=>void} [o.log]
 * @param {number} [o.maxBytes] 单文件上限
 * @returns {Promise<{extracted:number, cached:number, failed:Array<{rel:string, reason:string}>, ms:number}>}
 */
export async function prepareExtracts({
  root, depsDir = '', log = () => {}, maxBytes = 4 * 1024 * 1024,
} = {}) {
  const started = Date.now();
  const out = { extracted: 0, cached: 0, failed: [], ms: 0 };
  if (!root || !existsSync(root)) { out.ms = Date.now() - started; return out; }

  const manifest = readManifest(root);
  const files = walkFiles(root).filter((abs) => EXTRACT_EXT.has(abs.slice(abs.lastIndexOf('.')).toLowerCase()));

  for (const abs of files) {
    const rel = abs.slice(root.length + 1).split(sep).join('/');
    let st;
    try { st = statSync(abs); } catch (e) {
      out.failed.push({ rel, reason: `读不到文件信息：${e?.message ?? e}` });
      continue;
    }
    if (st.size > maxBytes) {
      out.failed.push({ rel, reason: `超过 ${Math.round(maxBytes / 1024)}KB（实际 ${Math.round(st.size / 1024)}KB）` });
      continue;
    }

    const sig = sigOf(st);
    if (manifest[rel]?.sig === sig && existsSync(cacheFileOf(root, rel))) {
      out.cached += 1;
      continue;
    }

    let buf;
    try { buf = readFileSync(abs); } catch (e) {
      out.failed.push({ rel, reason: `读取失败：${e?.message ?? e}` });
      continue;
    }

    const ext = abs.slice(abs.lastIndexOf('.')).toLowerCase();
    const r = ext === '.pdf'
      ? await extractPdf(buf, { depsDir })
      : await extractDocx(buf, { depsDir });

    if (!r.ok) {
      out.failed.push({ rel, reason: r.reason });
      /** 失败也要记签名，否则每次重建都重试一遍同一个坏文件 */
      manifest[rel] = { sig, ok: false, reason: r.reason };
      continue;
    }

    try {
      const file = cacheFileOf(root, rel);
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, r.text, 'utf8');
      renameSync(tmp, file);
      manifest[rel] = { sig, ok: true, chars: r.text.length, pages: r.pages ?? 0 };
      out.extracted += 1;
      log(`已提取 ${rel}（${r.text.length} 字${r.pages ? `，${r.pages} 页` : ''}）`);
    } catch (e) {
      out.failed.push({ rel, reason: `写缓存失败：${e?.message ?? e}` });
    }
  }

  /** 清掉已经不存在的文件的缓存条目（文件删了，缓存也该走） */
  const alive = new Set(files.map((abs) => abs.slice(root.length + 1).split(sep).join('/')));
  let dirty = false;
  for (const rel of Object.keys(manifest)) {
    if (!alive.has(rel)) { delete manifest[rel]; dirty = true; }
  }
  if (out.extracted || dirty) {
    try { writeManifest(root, manifest); } catch (e) { log(`写缓存清单失败：${e?.message ?? e}`); }
  }

  out.ms = Date.now() - started;
  return out;
}
