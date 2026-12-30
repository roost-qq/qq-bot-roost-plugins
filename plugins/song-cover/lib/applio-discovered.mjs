/**
 * S29/S33：发现 Applio 自带界面训练完成的模型，供音色页「Applio 训练产物」一键导入。
 * - HSVC / Applio 主模型：`<root>/Applio/logs/<模型名>/<模型名>.pth`；
 * - RVC 训练导出：`<root>/Applio/logs/<模型名>/<模型名>_<epoch>e_<step>s.pth`（取 epoch/step 最大的一个；
 *   `G_*.pth` 是含优化器的训练检查点、`D_*.pth` 是判别器，都不是推理权重，天然排除）。
 * 纯文件扫描（不联网、不起进程）；`architecture` 由 pth 元数据读出（HSVC / RVC）。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readPthMeta } from './pth-meta.mjs';

/** RVC 训练导出文件名：`{模型名}_{epoch}e_{step}s.pth`。 */
const RVC_SAVED_RE = /^(.+)_(\d+)e_(\d+)s\.pth$/i;

/** 列出 `<root>/Applio/logs` 下的子目录名（已排序）；目录不存在返回 []。 */
function logDirsOf(logsDir) {
  try {
    return readdirSync(logsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** 读取 `<root>/models` 下已导入音色的 id（.pth 去后缀）；目录不存在返回空集合。 */
function importedIdsOf(modelsDir) {
  const ids = new Set();
  try {
    for (const n of readdirSync(modelsDir)) {
      if (n.toLowerCase().endsWith('.pth')) ids.add(n.slice(0, -4));
    }
  } catch { /* 目录不存在当空 */ }
  return ids;
}

/** 文件大于 1MB 才算模型权重（过滤空文件/占位文件）；不满足返回 null。 */
function fileInfo(pth) {
  try {
    const st = statSync(pth);
    if (!st.isFile() || st.size < 1024 * 1024) return null;
    return { pth, size: st.size, mtime: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

/** 取目录里的主模型 `<name>.pth`；不满足返回 null。 */
function mainModelOf(dir, name) {
  return fileInfo(join(dir, `${name}.pth`));
}

/** 候选是否比当前最优更新（先比 epoch 再比 step）。 */
function isNewer(cand, best) {
  if (!best) return true;
  if (cand.epoch !== best.epoch) return cand.epoch > best.epoch;
  return cand.step > best.step;
}

/** 取目录里 RVC 训练导出的最新权重（`{name}_{epoch}e_{step}s.pth`）；没有返回 null。 */
function rvcSavedOf(dir, name) {
  let entries = [];
  try { entries = readdirSync(dir); } catch { return null; }
  let best = null;
  for (const n of entries) {
    const m = n.match(RVC_SAVED_RE);
    if (!m || m[1] !== name) continue;
    const info = fileInfo(join(dir, n));
    if (!info) continue;
    const cand = { ...info, epoch: Number(m[2]), step: Number(m[3]) };
    if (isNewer(cand, best)) best = cand;
  }
  return best;
}

/** 目录里可推理的模型权重：主模型优先，否则 RVC 训练导出最新一个。 */
function modelOf(logsDir, name) {
  const dir = join(logsDir, name);
  const model = mainModelOf(dir, name) || rvcSavedOf(dir, name);
  return model ? { dir, ...model } : null;
}

/**
 * 返回 `[{ id, engine, backend, architecture, pth, index, hasIndex, imported, size, mtime }]`（按 id 排序）。
 * - `pth`：主模型 `<目录名>.pth`，没有时取 RVC 训练导出 `{目录名}_<N>e_<M>s.pth` 中最新的；
 * - `architecture`：`'hsvc' | 'rvc' | ''`（读 pth 元数据）；
 * - `hasIndex`：同目录存在 `<模型名>.index`；`imported`：`<root>/models/<模型名>.pth` 已存在。
 */
export function discoverVoices(root) {
  const logsDir = join(root, 'Applio', 'logs');
  const imported = importedIdsOf(join(root, 'models'));
  const out = [];
  for (const name of logDirsOf(logsDir)) {
    const model = modelOf(logsDir, name);
    if (!model) continue;
    const idx = join(model.dir, `${name}.index`);
    const hasIndex = existsSync(idx);
    out.push({
      id: name,
      engine: 'rvc',
      backend: 'applio',
      architecture: readPthMeta(model.pth).architecture,
      pth: model.pth,
      index: hasIndex ? idx : '',
      hasIndex,
      imported: imported.has(name),
      size: model.size,
      mtime: model.mtime,
    });
  }
  return out;
}
