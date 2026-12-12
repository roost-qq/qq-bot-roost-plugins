/**
 * 引擎适配器 · RVC / Applio（S04 实现）
 * ======================================
 * 形状见 lib/CONTRACT.md §(a)：五方法 voices / importVoice / probe / convert /
 * explainError，外加 installSteps / install。本文件是桩：方法体 throw「S04 实现中」。
 *
 * voice.files 形状由本引擎自定（RVC: { pth, index }）；调用方不得假设字段，只能整个传给 convert。
 */
export default {
  id: 'rvc-applio',
  engine: 'rvc',
  voices(root) { throw new Error('S04 实现中'); },
  importVoice(dir, filename, buffer) { throw new Error('S04 实现中'); },
  probe(root) { throw new Error('S04 实现中'); },
  async convert(ctx) { throw new Error('S04 实现中'); },
  explainError(msg) { throw new Error('S04 实现中'); },
  installSteps: [],
  async install(root, cfg, onProgress) { throw new Error('S04 实现中'); },
};
