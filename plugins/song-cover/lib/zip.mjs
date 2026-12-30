/**
 * 极简 zip 读取（S03 实现）
 * =========================
 * readZip(buf, want?) -> [{ name, data }]
 * 只支持「不压缩」与 deflate 两种（模型包/音色包几乎都是这两种）。
 * 实现迁移自 aurabot（MIT），版权声明见 THIRD-PARTY.md。
 * Windows 打的中文 zip 名多为 GBK：UTF-8 解出替换字符时按 GBK 回退。
 */
import { inflateRawSync } from 'node:zlib';

function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return bytes.toString('utf8');
  const s = bytes.toString('utf8');
  if (!s.includes('\uFFFD')) return s;
  try { return new TextDecoder('gbk').decode(bytes); } catch { return s; }
}

export function readZip(buf, want) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const filter = typeof want === 'function' ? want : () => true;

  // 从尾部找中央目录结束记录（EOCD），最多回看 64 KB（注释长度上限）。
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 zip 文件（或者文件不完整）');
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 目录损坏');
    const flags = b.readUInt16LE(p + 8);
    const method = b.readUInt16LE(p + 10);
    const compSize = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = decodeName(b.subarray(p + 46, p + 46 + nameLen), Boolean(flags & 0x800));
    p += 46 + nameLen + extraLen + commentLen;
    if (name.startsWith('__MACOSX/') || name.endsWith('/') || !filter(name)) continue;
    if (flags & 1) throw new Error(`「${name}」加了密码，解不开`);
    if (local + 30 > b.length || b.readUInt32LE(local) !== 0x04034b50) throw new Error('zip 目录损坏（文件头对不上）');
    const lNameLen = b.readUInt16LE(local + 26);
    const lExtraLen = b.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    if (start + compSize > b.length) throw new Error('zip 文件数据截断');
    const raw = b.subarray(start, start + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`「${name}」用了不支持的压缩方式（${method}），请重新打包成普通 zip`);
    out.push({ name, data });
  }
  return out;
}
