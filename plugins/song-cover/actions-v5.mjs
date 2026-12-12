/**
 * inprocess 面板动作（骨架）
 * ==========================
 * 宿主按清单 ui.entry 加载本文件，调 createActions({ config, secrets, env, root })
 * 拿到动作表；面板按 ui.actions 里的 id 逐个调用。
 *
 * 本骨架是桩：每个 action 都是**真函数**、返回一个 promise，resolve 成
 * { ok:false, message:'S03+ 实现中' }——绝不允许 undefined（面板会把它当「没这个动作」）。
 * S03–S06 逐个把 body 换成真实实现。
 */
import { currentConfig, dataDir, ROOT } from './lib/config.mjs';

const wrap = (fn) => async (payload = {}, invocation = null) => {
  try {
    return { ok: true, data: await fn(payload, invocation) };
  } catch (e) {
    return { ok: false, message: String((e && e.message) || '动作失败') };
  }
};

export function createActions({ config = {}, secrets = {}, env = {}, root = ROOT } = {}) {
  // 这两个给 S03+ 用：每次动作现读配置、按扩展数据目录落盘。
  const getConfig = () => currentConfig({ config, secrets, env, root });
  const dir = dataDir(env);
  void getConfig;
  void dir;

  const stub = () => {
    throw new Error('S03+ 实现中');
  };

  return {
    status: wrap(stub),
    probe: wrap(stub),
    install: wrap(stub),
    voices: wrap(stub),
    search: wrap(stub),
    account: wrap(stub),
    test: wrap(stub),
    job: wrap(stub),
    resend: wrap(stub),
  };
}
