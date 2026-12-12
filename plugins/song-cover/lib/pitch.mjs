/**
 * 基频 / 变调（S03 实现）
 * =======================
 *   medianF0(samples, rate) -> number|null
 *   voiceKind(f0) -> '' | 'male' | 'female'
 *   autoShift(f0, self) -> number|null
 * 纯算法，零依赖，逐行迁移自 aurabot（MIT），版权声明见 THIRD-PARTY.md。
 * 只用整八度：伴奏不跟着变调，非八度平移会和伴奏跑调。
 */
const MIN_HZ = 60;
const MAX_HZ = 700;
const MALE_FEMALE_SPLIT = 165;

/** 用 YIN（累积均值归一化差分）估单声道人声的中位基频；有声帧 <20 返回 null。 */
export function medianF0(samples, rate) {
  if (!samples || !samples.length || !(rate > 0)) return null;
  const win = Math.round(rate * 0.064);
  const hop = Math.round(rate * 0.02);
  const minLag = Math.floor(rate / MAX_HZ);
  const maxLag = Math.min(win - 1, Math.ceil(rate / MIN_HZ));
  if (!(win > 0) || minLag >= maxLag) return null;
  const d = new Float32Array(maxLag + 1);
  const cmnd = new Float32Array(maxLag + 1);
  const found = [];
  for (let start = 0; start + win + maxLag < samples.length; start += hop) {
    // 太安静的帧（换气、间奏）跳过
    let energy = 0;
    for (let i = 0; i < win; i++) energy += samples[start + i] * samples[start + i];
    if (energy / win < 1e-4) continue;
    for (let lag = 1; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = 0; i < win; i++) { const v = samples[start + i] - samples[start + i + lag]; s += v * v; }
      d[lag] = s;
    }
    // 累积均值归一化：第一个低于阈值的谷，顺着往下走到最低点
    let sum = 0;
    for (let lag = 1; lag <= maxLag; lag++) {
      sum += d[lag];
      cmnd[lag] = sum > 0 ? (d[lag] * lag) / sum : 1;
    }
    let best = -1;
    for (let lag = minLag; lag <= maxLag; lag++) {
      if (cmnd[lag] < 0.15) {
        while (lag + 1 <= maxLag && cmnd[lag + 1] < cmnd[lag]) lag++;
        best = lag;
        break;
      }
    }
    if (best > 0) found.push(rate / best);
  }
  if (found.length < 20) return null;
  found.sort((a, b) => a - b);
  return found[Math.floor(found.length / 2)];
}

/** 原唱是男声还是女声；判断不了返回 ''。 */
export function voiceKind(f0) {
  if (!Number.isFinite(f0) || f0 <= 0) return '';
  return f0 < MALE_FEMALE_SPLIT ? 'male' : 'female';
}

/** 同类 0；女声唱男声歌 +12，男声唱女声歌 -12；判断不了返回 null。 */
export function autoShift(f0, self) {
  const kind = voiceKind(f0);
  if (!kind) return null;
  if (kind === self) return 0;
  return self === 'female' ? 12 : -12;
}
