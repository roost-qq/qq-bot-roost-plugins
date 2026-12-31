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

function pickIndexRate(cfg, autoRate) {
  const custom = Number(cfg && cfg.indexRate);
  if (!Number.isFinite(custom) || custom <= 0) return autoRate;
  return Math.min(1, custom);
}

function pickProtect(cfg) {
  const n = Number(cfg && cfg.protect);
  if (!Number.isFinite(n)) return 0.33;
  return Math.max(0, Math.min(0.5, n));
}

/** 按 .pth 元数据与配置决定 index-rate、protect、embedder、autotune。 */
export function inferParams(pthPath, idx, cfg = {}) {
  const meta = readPthMeta(pthPath);
  const hasIdx = Boolean(idx) || meta.embeddedIndex;
  const autoRate = meta.architecture === 'hsvc' ? 0.3 : 0.5;
  const rate = pickIndexRate(cfg, autoRate);
  const embedder = KNOWN_EMBEDDERS.has(meta.embedderModel) ? meta.embedderModel : '';
  return {
    indexRate: hasIdx ? String(rate) : '0',
    embedder,
    protect: String(pickProtect(cfg)),
    f0Autotune: Boolean(cfg && cfg.f0Autotune),
  };
}

/** 组装 `core.py infer` 参数数组。 */
export function inferArgs({ input, output, pth, idx, pitch, indexRate, embedder, protect, f0Autotune }) {
  const args = [
    'core.py', 'infer',
    '--input-path', input,
    '--output-path', output,
    '--pth-path', pth,
    '--index-path', idx,
    '--pitch', String(pitch),
    '--index-rate', indexRate,
    '--protect', String(protect === undefined ? '0.33' : protect),
    '--f0-method', 'auto',
  ];
  if (f0Autotune) args.push('--f0-autotune');
  if (embedder) args.push('--embedder-model', embedder);
  args.push('--export-format', 'WAV');
  return args;
}
