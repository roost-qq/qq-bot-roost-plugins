/**
 * 引擎适配器 · DDSP-SVC（S04 实现）
 * =================================
 * 形状见 §(a)。voice.files 形状由本引擎自定（SVC: { pt, yaml }）。
 * 本文件是桩：方法体 throw「S04 实现中」。
 */
export default {
  id: 'svc-ddsp',
  engine: 'svc',
  voices(root) { throw new Error('S04 实现中'); },
  importVoice(dir, filename, buffer) { throw new Error('S04 实现中'); },
  probe(root) { throw new Error('S04 实现中'); },
  async convert(ctx) { throw new Error('S04 实现中'); },
  explainError(msg) { throw new Error('S04 实现中'); },
  installSteps: [],
  async install(root, cfg, onProgress) { throw new Error('S04 实现中'); },
};
