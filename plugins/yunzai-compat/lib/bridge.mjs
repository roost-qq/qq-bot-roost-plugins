/**
 * 兼容层对外的门面。
 *
 * 真正的实现在 `manager.mjs`（父进程侧）与 `worker.mjs`（子进程侧）：
 * Yunzai 运行时跑在 `fork()` 出来的子进程里，cwd 就是 runtime 目录，
 * 插件读相对路径永远正确。这里只把同名接口转出去，让 `index.js` 与
 * 管理页不用感知进程边界。
 *
 * 历史：0.3.x 早期版本在宿主进程内用「临时 chdir + 串行锁」跑 TRSS，
 * 结果插件在加载期注册的 `setTimeout` 会在 chdir 窗口之外触发，
 * `./data/...`、`./plugins/...` 全部落到宿主目录（miao 的 `data/UserData`、
 * genshin 的 `config/mys.pushNews.yaml` 都踩过）。chdir 只能在同步窗口内生效，
 * 这件事没有进程内解法，所以改成进程隔离。
 */
export {
  PLUGIN_ROOT,
  initPaths,
  pathsState,
  runtimeDir,
  startCompat,
  dispatch,
  reload,
  stopRuntime,
  shutdown,
  isReady,
  pushToTarget,
  listPlugins,
  listRules,
  normalizers,
  status,
} from './manager.mjs';

export { default } from './manager.mjs';
