/**
 * PDF / DOCX 提文本。
 *
 * ## 依赖从哪来
 *
 * `unpdf`（1 个包 / 919KB）和 `mammoth`（24 个包 / 1236KB）放在仓库根的
 * `deps/`，由宿主解包到 `<dataDir>/deps/node_modules/`。扩展不自己带依赖 ——
 * 那会让插件目录涨 10MB，每次市场更新都要重传一遍。
 *
 * 所以这里**动态 import** 宿主的 node_modules，找不到就降级：
 * `extractPdf` 返回 `{ ok:false, reason }`，索引层把它记进 skipped，
 * 用户能在面板上看到「PDF 需要先装 unpdf」而不是「PDF 莫名其妙没进库」。
 *
 * ## cmaps 为什么要单独带
 *
 * PDF 里的中文常用 CID 字体（Adobe-GB1），字符码到 Unicode 的映射表**不在
 * PDF 里**，要 PDF.js 自己查 `.bcmap`。不传 `cMapUrl` 的话，一个 4000 字的中文
 * PDF 只能提出一半 —— 实测课表 1934/4062 字。四个映射表共 139KB，直接放扩展
 * 目录（不进 deps：它们不是 npm 包，`pack-bundle` 管不了）。
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 扩展自带的字符映射目录（`plugins/knowledge/cmaps/`） */
const HERE = dirname(fileURLToPath(import.meta.url));
const CMAPS_DIR = join(HERE, '..', 'cmaps');

/** 缓存已加载的模块：一次索引可能解析几十个 PDF，不该每个都 import 一遍 */
const modCache = new Map();

async function loadMod(depsDir, pkg, entry) {
  const key = `${depsDir}|${pkg}`;
  if (modCache.has(key)) return modCache.get(key);

  const base = String(depsDir ?? '').trim();
  if (!base) throw new Error('拿不到共享依赖目录');
  const file = join(base, 'node_modules', pkg, entry);
  if (!existsSync(file)) throw new Error(`没装 ${pkg}（面板 → 依赖里装一下）`);

  const mod = await import(pathToFileURL(file).href);
  modCache.set(key, mod);
  return mod;
}

/** 清缓存：依赖刚装好时调用，否则会一直用「没装」那个结论 */
export function clearExtractCache() {
  modCache.clear();
}

/**
 * PDF 提文本。
 *
 * @param {Buffer} buf
 * @param {object} [o]
 * @param {string} [o.depsDir] 共享依赖目录（`ROOST_DEPS_DIR`）
 * @returns {Promise<{ok:true, text:string, pages:number} | {ok:false, reason:string}>}
 */
export async function extractPdf(buf, { depsDir = '' } = {}) {
  let unpdf;
  try {
    unpdf = await loadMod(depsDir, 'unpdf', 'dist/index.mjs');
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }

  try {
    /**
     * `cMapUrl` 必须是**以 / 结尾的目录 URL**（PDF.js 内部直接拼文件名），
     * 传文件路径或漏掉结尾的斜杠都会静默取不到映射 —— 表现是中文全变成
     * `(cid:1234)` 这种东西，而不是报错。
     */
    const cMapUrl = existsSync(CMAPS_DIR) ? `${pathToFileURL(CMAPS_DIR).href}/` : undefined;
    const pdf = await unpdf.getDocumentProxy(new Uint8Array(buf), {
      ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
    });
    const r = await unpdf.extractText(pdf, { mergePages: true });
    const text = String(r?.text ?? '').trim();
    if (!text) {
      return {
        ok: false,
        reason: cMapUrl
          ? 'PDF 里没有可提取的文本（可能是扫描件，需要 OCR）'
          : 'PDF 里没有可提取的文本（缺字符映射表，且看起来不是文本层）',
      };
    }
    return { ok: true, text, pages: Number(r?.totalPages) || 0 };
  } catch (e) {
    return { ok: false, reason: `PDF 解析失败：${e?.message ?? e}` };
  }
}

/**
 * DOCX 提文本（转成 HTML 再剥标签，保留 h1-h6 的层级）。
 *
 * 为什么先转 HTML 而不是 `extractRawText`：后者会丢掉标题层级，
 * 而切块和 `headingPath` 都依赖 `#` 标记。
 *
 * @param {Buffer} buf
 * @param {object} [o]
 * @param {string} [o.depsDir]
 * @returns {Promise<{ok:true, text:string} | {ok:false, reason:string}>}
 */
export async function extractDocx(buf, { depsDir = '' } = {}) {
  let mammoth;
  try {
    /** mammoth 是 CJS，`import()` 拿到的是 `{ default: ... }` */
    const mod = await loadMod(depsDir, 'mammoth', 'lib/index.js');
    mammoth = mod.default ?? mod;
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }

  try {
    const r = await mammoth.convertToHtml({ buffer: buf });
    const html = String(r?.value ?? '').trim();
    if (!html) return { ok: false, reason: 'DOCX 里没有正文' };
    return { ok: true, text: html };
  } catch (e) {
    return { ok: false, reason: `DOCX 解析失败：${e?.message ?? e}` };
  }
}

/** 这个后缀要不要走「先提取再索引」的流程 */
export const EXTRACT_EXT = new Set(['.pdf', '.docx']);
