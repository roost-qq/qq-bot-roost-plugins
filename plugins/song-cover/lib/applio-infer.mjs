/**
 * S33：Applio 推理参数（按官方文档 docs.applio.org/getting-started/hsvc 与 aurabot 行为适配）。
 * - 音高 `auto`：RVC 走 RMVPE（与 aurabot 相同），HSVC 额外用 SwiftF0 复核不确定音高；
 * - HSVC 官方推荐 index-rate 0.30，RVC 保持 0.5；
 * - 没有外部 .index 但模型内嵌 feature_index 时也要开 index-rate（index-path 传空），
 *   Applio 才会走内嵌索引（HSVC 还有自适应检索）；
 * - 把模型记录的 embedder 传给 --embedder-model，避免换 embedder 后特征错配。
 */
import { readPthMeta } from './pth-meta.mjs';

/** Applio 支持的 embedder（与 backend/lib/utils.py load_embedding 一致）。 */
const KNOWN_EMBEDDERS = new Set([
  'contentvec', 'spin', 'spin-v2', 'chinese-hubert-base', 'japanese-hubert-base', 'korean-hubert-base',
]);

/** 按 .pth 元数据决定 index-rate 与 embedder。 */
export function inferParams(pthPath, idx) {
  const meta = readPthMeta(pthPath);
  const hasIdx = Boolean(idx) || meta.embeddedIndex;
  const rate = meta.architecture === 'hsvc' ? '0.3' : '0.5';
  const embedder = KNOWN_EMBEDDERS.has(meta.embedderModel) ? meta.embedderModel : '';
  return { indexRate: hasIdx ? rate : '0', embedder };
}

/** 组装 `core.py infer` 参数数组。 */
export function inferArgs({ input, output, pth, idx, pitch, indexRate, embedder }) {
  const args = [
    'core.py', 'infer',
    '--input-path', input,
    '--output-path', output,
    '--pth-path', pth,
    '--index-path', idx,
    '--pitch', String(pitch),
    '--index-rate', indexRate,
    '--protect', '0.33',
    '--f0-method', 'auto',
  ];
  if (embedder) args.push('--embedder-model', embedder);
  args.push('--export-format', 'WAV');
  return args;
}
