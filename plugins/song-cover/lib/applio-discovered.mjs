/**
 * S29：发现 Applio 自带界面训练完成的模型（`<root>/Applio/logs/<模型名>/<模型名>.pth`）。
 * 纯文件扫描（不联网、不起进程），供音色页「Applio 训练产物」一键导入使用。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

/** 取目录里的主模型 `<name>.pth`（存在、是文件且 > 1MB）；不满足返回 null。 */
function mainModelOf(logsDir, name) {
  const pth = join(logsDir, name, `${name}.pth`);
  try {
    const st = statSync(pth);
    if (!st.isFile() || st.size < 1024 * 1024) return null;
    return { pth, size: st.size, mtime: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

/**
 * 返回 `[{ id, engine, backend, pth, index, hasIndex, imported, size, mtime }]`（按 id 排序）。
 * - 只认主模型 `<目录名>.pth`：中间权重 `*_<N>e_<M>s.pth` 与判别器 `*_d.pth` 文件名不匹配，天然排除；
 * - `hasIndex`：同目录存在 `<模型名>.index`；`imported`：`<root>/models/<模型名>.pth` 已存在。
 */
export function discoverVoices(root) {
  const logsDir = join(root, 'Applio', 'logs');
  const imported = importedIdsOf(join(root, 'models'));
  const out = [];
  for (const name of logDirsOf(logsDir)) {
    const main = mainModelOf(logsDir, name);
    if (!main) continue;
    const idx = join(logsDir, name, `${name}.index`);
    const hasIndex = existsSync(idx);
    out.push({
      id: name,
      engine: 'rvc',
      backend: 'rvc-applio',
      pth: main.pth,
      index: hasIndex ? idx : '',
      hasIndex,
      imported: imported.has(name),
      size: main.size,
      mtime: main.mtime,
    });
  }
  return out;
}
