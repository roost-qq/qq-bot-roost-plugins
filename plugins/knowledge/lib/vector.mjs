/**
 * 向量检索：**可选增强**，宿主配了才算，没配就安静地只走关键词。
 *
 * ## 为什么不是默认开
 *
 * 向量要真模型（本地 e5-small 或用户填的 API），首次给整个库算向量是几十秒级的
 * 开销。默认开会让「装完扩展第一次重建」变成一次长等待，而绝大多数群的知识库
 * 就几十段文本 —— 关键词完全够用。
 *
 * ## 为什么用宿主的 `/v1/embed` 而不是自己装 onnx
 *
 * 宿主已经有 `embed.js`（本地 e5-small 优先，否则 OpenAI 兼容端点），记忆检索
 * 在用同一套。扩展再装一份 onnx 等于同一台机器上下载两遍模型。
 *
 * ## 为什么是暴力 KNN
 *
 * 3000 块 × 384 维的余弦，约 115 万次乘加，十几毫秒 —— 比引入 sqlite-vec
 * 再管一个 `.sqlite` 的 WAL、备份、跨平台二进制要划算得多。等库真的到几万块
 * 再换索引结构也不迟，那时瓶颈也不在这儿。
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 向量缓存文件（点开头，不会被索引扫描到） */
export const VECTOR_FILE = '.vectors.json';

/** 一次发多少条给宿主：`/v1/embed` 上限 32 */
const BATCH = 32;

const b64Of = (f32) => Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
const f32Of = (b64) => {
  const buf = Buffer.from(b64, 'base64');
  /** 复制一份：`Buffer` 的内存可能被复用，直接 view 会读到别人的数据 */
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
};

/** 余弦相似度（两边都已归一化时就是点积；这里仍然按完整公式算，防上游没归一化） */
function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * 读缓存。模型指纹对不上就当没有 —— 换了模型（384 → 768 维）之后
 * 旧向量和新查询不在同一个空间，混用会算出毫无意义的相似度。
 */
export function loadVectors(dir, { model = '' } = {}) {
  const file = join(dir, VECTOR_FILE);
  if (!existsSync(file)) return null;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    if (!j || typeof j.vecs !== 'object') return null;
    if (model && j.model && j.model !== model) return null;
    const map = new Map();
    for (const [id, b64] of Object.entries(j.vecs)) map.set(id, f32Of(b64));
    return { model: String(j.model || ''), dim: Number(j.dim) || 0, at: Number(j.at) || 0, vecs: map };
  } catch { return null; }
}

/** 原子落盘 */
export function saveVectors(dir, { model, dim, vecs }) {
  const file = join(dir, VECTOR_FILE);
  const obj = { model, dim, at: Date.now(), vecs: Object.fromEntries([...vecs].map(([k, v]) => [k, b64Of(v)])) };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj)}\n`, 'utf8');
  renameSync(tmp, file);
}

/**
 * 给一批块算向量。
 *
 * @param {object} o
 * @param {Array<{id:string, text:string}>} o.chunks 子块
 * @param {(texts:string[]) => Promise<Float32Array[]|null>} o.embed 宿主向量能力
 * @param {Map<string,Float32Array>} [o.prev] 已有的（增量：只算新块）
 * @param {(done:number,total:number)=>void} [o.onProgress]
 * @returns {Promise<{ok:boolean, model?:string, dim?:number, vecs?:Map, reason?:string}>}
 */
export async function buildVectors({ chunks, embed, prev = null, onProgress = () => {} }) {
  const todo = [];
  const vecs = new Map();
  for (const c of chunks) {
    const old = prev?.get(c.id);
    if (old) vecs.set(c.id, old);
    else todo.push(c);
  }

  /** 缓存命中就不必再调宿主（也顺带确认了"模型有没有配"这件事） */
  if (!todo.length) {
    const dim = vecs.values().next().value?.length ?? 0;
    return { ok: true, dim, vecs };
  }

  let model = '';
  let dim = 0;
  for (let i = 0; i < todo.length; i += BATCH) {
    const slice = todo.slice(i, i + BATCH);
    const out = await embed(slice.map((c) => c.text));
    if (!out || out.length !== slice.length) {
      return { ok: false, reason: '向量接口返回条数不对或没有结果' };
    }
    out.forEach((v, j) => vecs.set(slice[j].id, v));
    dim = out[0]?.length ?? dim;
    onProgress(Math.min(i + BATCH, todo.length), todo.length);
  }
  return { ok: true, model, dim, vecs };
}

/**
 * 暴力 KNN。返回 `[{id, sim}]`，按相似度降序。
 *
 * 只对**当前索引里还存在**的块算 —— 文件删了但缓存里还留着向量时，
 * 那些 id 不该出现在结果里。
 */
export function knn(vecs, qvec, { k = 8, alive = null } = {}) {
  const out = [];
  for (const [id, v] of vecs) {
    if (alive && !alive.has(id)) continue;
    out.push({ id, sim: cosine(qvec, v) });
  }
  out.sort((a, b) => b.sim - a.sim);
  return out.slice(0, Math.max(1, k));
}

/**
 * RRF 融合（只看名次，不看分数）。
 *
 * 为什么不用加权平均：BM25 分数无上界（一个块可能 12 分，另一个 0.3），
 * 余弦固定在 [-1,1]。直接加权等于让 BM25 单方面决定排序，向量那路形同虚设。
 *
 * @param {Array<Array<{id:string}>>} lists 各路的有序结果
 * @param {number} [k] RRF 的平滑常数（60 是原论文默认）
 * @returns {Array<{id:string, score:number}>} 按融合分降序
 */
export function rrf(lists, { k = 60 } = {}) {
  const acc = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    list.forEach((item, rank) => {
      const id = item?.id ?? item?.chunk?.id;
      if (!id) return;
      acc.set(id, (acc.get(id) ?? 0) + 1 / (k + rank + 1));
    });
  }
  return [...acc].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}
