/**
 * 文本解码：BOM 判断 → UTF-8 严格 → GB18030 兜底。
 *
 * ## 为什么不能直接 `readFileSync(f,'utf8')`
 *
 * Windows 上大量中文 txt 是 GBK。Node 的 `utf8` 解码**不会报错**，它把非法
 * 字节换成 U+FFFD（�）就继续了 —— 结果是一个能读、能索引、能检索的库，
 * 但里面全是乱码，用户完全看不出发生了什么。这类"静默失效"比崩溃难查得多。
 *
 * 所以顺序是：先**严格** UTF-8（非法字节直接抛），抛了才退 GB18030。
 * 反过来不行：GB18030 几乎能把任意字节序列解成"某些字"，先试它会让
 * 真正的 UTF-8 文件也被解错。
 *
 * ## 为什么 GB18030 而不是 GBK
 *
 * GB18030 是 GBK / GB2312 的超集，覆盖同样的常用字，还能解出更多生僻字。
 * 一个解码器覆盖三代编码，不必判断"这个文件到底是 GBK 还是 GB2312"。
 */

/** 二进制判定：前 8KB 里有 NUL 字节就当二进制。文本文件不会有 NUL */
const NUL_SCAN_BYTES = 8192;

/** 看起来是不是二进制（PDF / 图片 / docx 误放进来的情况） */
export function looksBinary(buf) {
  const n = Math.min(buf.length, NUL_SCAN_BYTES);
  for (let i = 0; i < n; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** BOM 表：命中就剥掉，并把编码钉死（有 BOM 就不用猜） */
const BOMS = [
  { bytes: [0xef, 0xbb, 0xbf], encoding: 'utf-8' },
  { bytes: [0xff, 0xfe], encoding: 'utf-16le' },
  { bytes: [0xfe, 0xff], encoding: 'utf-16be' },
];

function bomOf(buf) {
  for (const b of BOMS) {
    if (buf.length >= b.bytes.length && b.bytes.every((v, i) => buf[i] === v)) {
      return b;
    }
  }
  return null;
}

/**
 * 解码一个 Buffer。
 *
 * @param {Buffer} buf
 * @returns {{ text: string, encoding: string, warning: string }}
 *   `encoding` 用于面板显示与排障（「这个文件是按 GB18030 读的」本身就是线索）；
 *   `warning` 非空表示有损（只能按 UTF-8 替换字符读），调用方要记进状态。
 */
export function decodeText(buf) {
  if (!Buffer.isBuffer(buf)) throw new TypeError('decodeText 需要 Buffer');
  if (buf.length === 0) return { text: '', encoding: 'utf-8', warning: '' };

  const bom = bomOf(buf);
  if (bom) {
    const body = buf.subarray(bom.bytes.length);
    try {
      /**
       * `TextDecoder` 支持 utf-16le/be，且带 BOM 时按 BOM 走。
       * 这里显式去掉 BOM 再解，避免解出来开头多一个 U+FEFF。
       */
      const text = new TextDecoder(bom.encoding, { fatal: true }).decode(body);
      return { text, encoding: bom.encoding, warning: '' };
    } catch (e) {
      return { text: buf.toString('utf8'), encoding: 'utf-8', warning: `BOM 是 ${bom.encoding} 但解码失败：${e?.message ?? e}` };
    }
  }

  /** ① 严格 UTF-8：非法字节抛错，不静默替换 */
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text, encoding: 'utf-8', warning: '' };
  } catch { /* 不是合法 UTF-8，往下退 */ }

  /** ② GB18030（GBK 超集） */
  try {
    const text = new TextDecoder('gb18030', { fatal: true }).decode(buf);
    return { text, encoding: 'gb18030', warning: '' };
  } catch { /* 也不是合法 GB18030 */ }

  /**
   * ③ 都不合法：只能有损读。**必须给 warning**——这种情况下索引进去的是
   * 一堆 U+FFFD，用户搜不到任何东西，得有线索告诉他"这个文件编码有问题"。
   */
  const text = buf.toString('utf8');
  const bad = (text.match(/\uFFFD/g) || []).length;
  return {
    text,
    encoding: 'utf-8',
    warning: `既不是合法 UTF-8 也不是 GB18030，按 UTF-8 有损读取（${bad} 个字符被替换）`,
  };
}

/**
 * 从文件路径读并解码，同时做二进制检测。
 *
 * @returns {{ ok:true, text, encoding, warning } | { ok:false, reason }}
 */
export function decodeFile(buf) {
  if (looksBinary(buf)) return { ok: false, reason: '看起来是二进制文件（含 NUL 字节）' };
  const r = decodeText(buf);
  return { ok: true, ...r };
}
