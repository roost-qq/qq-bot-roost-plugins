/**
 * 片段截取（S03 实现）
 * ====================
 *   validateSongClip({ startSec, durationSec }, maxSec) -> { ok, clip?, message? }
 *   clipWindow(duration, maxSec, start, chorusStart) -> { start, length }
 *   clipCacheParts(clip, cfg) -> string[]
 *   clipFade(length) -> string
 * 迁移自 aurabot 的 segment.js / studio.js（MIT），版权声明见 THIRD-PARTY.md。
 */
class SongClipError extends Error {}

export function validateSongClip(clip, maxSec) {
  const { startSec, durationSec } = clip || {};
  if (startSec === undefined && durationSec === undefined) return { ok: true, clip: null };
  if (startSec !== undefined && (!Number.isSafeInteger(startSec) || startSec < 0 || startSec > 86400)) {
    return { ok: false, message: '开始位置请填 0～86400 的整数秒数。' };
  }
  if (durationSec !== undefined && (!Number.isSafeInteger(durationSec) || durationSec < 1)) {
    return { ok: false, message: '时长请填大于 0 的整数秒数。' };
  }
  const limit = Number(maxSec) > 0 ? Number(maxSec) : 120;
  if (durationSec > limit) {
    return { ok: false, message: `这次最多唱 ${limit} 秒；想更长，请先在翻唱面板调整「语音条最长」。` };
  }
  return { ok: true, clip: { startSec: startSec ?? 0, durationSec: durationSec ?? limit } };
}

/** 歌不长不截；head 从头；有 chorusStart 用它；否则回退 30%；一律夹在 duration-maxSec 内。 */
export function clipWindow(duration, maxSec, start, chorusStart) {
  if (!(duration > maxSec)) return { start: 0, length: duration };
  if (start === 'head') return { start: 0, length: maxSec };
  const latest = Math.max(0, Math.floor(duration - maxSec));
  if (Number.isFinite(chorusStart) && chorusStart >= 0) {
    return { start: Math.min(Math.round(chorusStart), latest), length: maxSec };
  }
  const s = Math.max(0, Math.min(Math.round(duration * 0.3), latest));
  return { start: s, length: maxSec };
}

/** 无指定片段时保留原来的缓存身份；不同片段不能串用成品。 */
export function clipCacheParts(clip, cfg) {
  return clip ? ['segment-v1', clip.startSec, clip.durationSec] : [cfg.maxVoiceSec, cfg.clipStart];
}

export function clipFade(length) {
  const fadeIn = Math.min(1.5, length / 4);
  const fadeOut = Math.min(3, length / 4);
  return `afade=t=in:d=${fadeIn},afade=t=out:st=${Math.max(0, length - fadeOut)}:d=${fadeOut}`;
}
