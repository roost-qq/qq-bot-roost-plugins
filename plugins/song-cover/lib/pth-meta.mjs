/**
 * S33：读 .pth 模型头，判断架构（HSVC / RVC）——纯文件读取，不起 Python、不加载权重。
 *
 * 背景：Applio 的 .pth 是 torch.save 的 zip（`archive/data.pkl` 存元数据 + 权重名）。
 * - HSVC：顶层 dict 含 `architecture: 'hsvc'`（Applio 用 `is_hsvc_checkpoint` 判 `architecture in ('hsvc','harmonix')`）；
 * - RVC：顶层 dict 含 `weight` + `version: 'v1'/'v2'`，没有 `architecture`；
 * - 训练检查点 `G_*.pth` / 判别器 `D_*.pth` 顶层是 `model`，不算推理权重。
 * 只读 zip 末尾目录 + `data.pkl`（几 KB~几百 KB），不读权重数据本身。
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
const MAX_TAIL = 65557;
const MAX_CD = 4 * 1024 * 1024;
const HSVC_ARCH = new Set(['hsvc', 'harmonix']);

/** 读 fd 指定偏移的 length 字节。 */
function readAt(fd, offset, length) {
  const buf = Buffer.alloc(length);
  readSync(fd, buf, 0, length, offset);
  return buf;
}

/** 在 zip 末尾找 EOCD 签名偏移；找不到返回 -1。 */
function findEocd(tail) {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/** 解析中央目录里的一条记录；不是记录头返回 null。 */
function entryAt(cd, p) {
  if (p + 46 > cd.length) return null;
  if (cd.readUInt32LE(p) !== CEN_SIG) return null;
  const nameLen = cd.readUInt16LE(p + 28);
  const extraLen = cd.readUInt16LE(p + 30);
  const commentLen = cd.readUInt16LE(p + 32);
  return {
    method: cd.readUInt16LE(p + 10),
    compSize: cd.readUInt32LE(p + 20),
    localOff: cd.readUInt32LE(p + 42),
    name: cd.toString('utf8', p + 46, p + 46 + nameLen),
    next: p + 46 + nameLen + extraLen + commentLen,
  };
}

/** 在中央目录里找名字满足 match 的条目。 */
function findEntry(cd, count, match) {
  let p = 0;
  for (let n = 0; n < count; n++) {
    const entry = entryAt(cd, p);
    if (!entry) return null;
    if (match(entry.name)) return entry;
    p = entry.next;
  }
  return null;
}

/** 按条目记录读出并解压（store / deflate）数据。 */
function entryData(fd, size, entry) {
  if (!(entry.compSize > 0)) return null;
  const head = readAt(fd, entry.localOff, 30);
  if (head.readUInt32LE(0) !== LOC_SIG) return null;
  const dataOff = entry.localOff + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  if (dataOff + entry.compSize > size) return null;
  const raw = readAt(fd, dataOff, entry.compSize);
  if (entry.method === 0) return raw;
  if (entry.method !== 8) return null;
  try { return inflateRawSync(raw); } catch { return null; }
}

/** 从 zip 中央目录找名字满足 match 的条目并解出内容；不是 zip / 找不到返回 null。 */
export function readZipEntry(file, match) {
  let fd;
  try {
    const size = statSync(file).size;
    if (!(size > 22)) return null;
    fd = openSync(file, 'r');
    const tailLen = Math.min(size, MAX_TAIL);
    const tail = readAt(fd, size - tailLen, tailLen);
    const eocd = findEocd(tail);
    if (eocd < 0) return null;
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (!cdSize) return null;
    if (cdOff + cdSize > size) return null;
    const cd = readAt(fd, cdOff, Math.min(cdSize, MAX_CD));
    const entry = findEntry(cd, count, match);
    if (!entry) return null;
    return entryData(fd, size, entry);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* 已关闭 */ } }
  }
}

/** 读 SHORT_BINUNICODE（0x8c）字符串；不够长返回 null。 */
function shortStringAt(buf, i) {
  const len = buf[i + 1];
  if (i + 2 + len > buf.length) return null;
  return { text: buf.toString('utf8', i + 2, i + 2 + len), next: i + 2 + len };
}

/** 读 BINUNICODE（'X'）字符串；长度不合理返回 null。 */
function longStringAt(buf, i) {
  if (i + 5 > buf.length) return null;
  const len = buf.readUInt32LE(i + 1);
  if (len < 1) return null;
  if (len >= 8192) return null;
  if (i + 5 + len > buf.length) return null;
  return { text: buf.toString('utf8', i + 5, i + 5 + len), next: i + 5 + len };
}

/** 当前位置若是 pickle 字符串操作码则读出；否则 null。 */
function stringAt(buf, i) {
  if (buf[i] === 0x8c) return shortStringAt(buf, i);
  if (buf[i] === 0x58) return longStringAt(buf, i);
  return null;
}

/** 从 pickle 里按出现顺序抽字符串；只用于读元数据键值。 */
function pickleStrings(buf) {
  const out = [];
  let i = 0;
  while (i + 2 <= buf.length) {
    const hit = stringAt(buf, i);
    if (hit) {
      out.push(hit.text);
      i = hit.next;
      continue;
    }
    i++;
  }
  return out;
}

/** 取 strs 里 key 后面的值（dict 键值成对出现）。 */
function valueOf(strs, key) {
  const i = strs.indexOf(key);
  if (i < 0 || i + 1 >= strs.length) return '';
  return strs[i + 1];
}

/**
 * 读 `.pth` 元数据：
 * `{ architecture: 'hsvc' | 'rvc' | '', version: 'v1' | 'v2' | '', embedderModel: string, embeddedIndex: boolean }`。
 * 读不出（非 zip、损坏、未知格式）时返回空值，不抛错。
 */
export function readPthMeta(file) {
  const pkl = readZipEntry(file, (n) => n.endsWith('data.pkl'));
  if (!pkl || !pkl.length) return { architecture: '', version: '', embedderModel: '', embeddedIndex: false };
  const strs = pickleStrings(pkl);
  const embedderModel = valueOf(strs, 'embedder_model');
  const embeddedIndex = strs.includes('feature_index');
  if (HSVC_ARCH.has(valueOf(strs, 'architecture').toLowerCase())) {
    return { architecture: 'hsvc', version: 'v1', embedderModel, embeddedIndex };
  }
  const ver = valueOf(strs, 'version').toLowerCase();
  if (/^v[12]$/.test(ver) && strs.includes('weight')) {
    return { architecture: 'rvc', version: ver, embedderModel, embeddedIndex };
  }
  return { architecture: '', version: '', embedderModel, embeddedIndex };
}

/** 给页面/接口用的架构标签：'hsvc' | 'rvc' | ''（与 readPthMeta 一致，读盘失败静默）。 */
export function archOfFile(file) {
  try { return readPthMeta(file).architecture; } catch { return ''; }
}
