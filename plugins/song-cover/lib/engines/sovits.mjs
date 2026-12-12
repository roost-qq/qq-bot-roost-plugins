/**
 * 引擎适配器 · so-vits-svc（S04 实现，兼容接口）
 * ================================================
 * 形状见 §(a)。本文件是桩：方法体 throw「S04 实现中」。
 * 注意：so-vits 模型喂给 RVC 会报「模型不兼容」，explainError 实现时给中文人话。
 */
export default {
  id: 'sovits',
  engine: 'svc',
  voices(root) { throw new Error('S04 实现中'); },
  importVoice(dir, filename, buffer) { throw new Error('S04 实现中'); },
  probe(root) { throw new Error('S04 实现中'); },
  async convert(ctx) { throw new Error('S04 实现中'); },
  explainError(msg) { throw new Error('S04 实现中'); },
  installSteps: [],
  async install(root, cfg, onProgress) { throw new Error('S04 实现中'); },
};
