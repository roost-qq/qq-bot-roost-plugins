/**
 * S35：翻唱进度估算（给 MCP 的 song_status / 面板用）
 * ====================================================
 * 队列只记阶段名与时间；这里按阶段权重表给 0–100 的估算进度（不是按耗时线性推算），
 * 附带 elapsedMs（总耗时）与 stageElapsedMs（当前阶段耗时）。
 * 未列出的阶段（例如新增文案）进度按 0 计，不会倒退成负数或超过 100。
 */

/** 阶段 → 进度（0–100），与 pipeline 的 setStage 文案一致。 */
const STAGE_PROGRESS = {
  '排队': 0,
  '下载歌曲': 5,
  '截取要唱的那一段': 12,
  '换一版重下': 12,
  '分离人声和伴奏': 20,
  '听原唱定变调': 55,
  '换成她的声音': 62,
  '混音': 90,
  '淡入淡出': 94,
  '命中缓存': 96,
  '编码语音条': 97,
  '发送': 99,
  '完成': 100,
};

/** 阶段名 → 进度百分比；未知阶段返回 0。 */
export function stageProgress(stage) {
  const key = String(stage || '');
  return Object.hasOwn(STAGE_PROGRESS, key) ? STAGE_PROGRESS[key] : 0;
}

/**
 * 把队列的 current 装饰成带进度的视图。
 * @param {object|null} current 队列 current（{ taskId, title, stage, startedAt, stageStartedAt }）
 * @param {number} nowMs 当前时间戳（测试可注入）
 */
export function progressOf(current, nowMs = Date.now()) {
  if (!current) return null;
  const stage = String(current.stage || '排队');
  const startedAt = Number(current.startedAt) || nowMs;
  const stageStartedAt = Number(current.stageStartedAt) || startedAt;
  return {
    ...current,
    stage,
    progress: stageProgress(stage),
    queuePos: 0,
    elapsedMs: Math.max(0, nowMs - startedAt),
    stageElapsedMs: Math.max(0, nowMs - stageStartedAt),
  };
}

/** 排队项加 1 起始的位置序号。 */
export function queueWithPos(queue) {
  const rows = Array.isArray(queue) ? queue : [];
  return rows.map((q, i) => ({ ...q, pos: i + 1 }));
}
