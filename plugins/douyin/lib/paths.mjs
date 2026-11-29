/**
 * 路径与日志（MCP 子进程与进程内动作共用）
 * ==========================================
 *
 * 这个扩展有两种运行形态，两份代码必须落在**同一个数据目录**，否则：
 *
 *   · 浏览器 profile 两份（一份在子进程算出来的目录、一份在宿主算出来的）；
 *   · `douyin.json` 两份（面板上的计数、历史各看各的）；
 *   · 日志两份，出问题时不知道该翻哪个。
 *
 * 所以推断逻辑只写一次，两侧都调 `resolveDataDir()`。
 *
 * ## 为什么不能只读 `ROOST_LAUNCHER_DIR`
 *
 * 宿主启动扩展子进程时并没有把这个变量传下来（`ext-launcher.mjs` 只注入
 * token / API 地址 / 扩展 id 和一张系统变量白名单）。回退成「扩展目录」的
 * 后果是 528MB 的浏览器 profile 写进 `extensions/douyin/`，插件哈希被污染、
 * 日志也落不下来（2026-11-28 真机踩过）。
 *
 * 装好的扩展目录结构是 `<数据目录>/extensions/<id>`，所以往上两级就是数据
 * 目录。开发时（`plugins/douyin`）往上两级是仓库根，那里没有宿主特征文件，
 * 这种情况退到系统临时目录，绝不往仓库里写运行时数据。
 */

import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** 日志单文件上限：超了就重开一份，避免长期运行把磁盘写满。 */
export const LOG_MAX_BYTES = 512 * 1024;

/**
 * 推断宿主数据目录。
 *
 * @param {string} here 扩展根目录（绝对路径）
 * @returns {string}
 */
export function resolveDataDir(here) {
  const fromEnv = String(process.env.ROOST_LAUNCHER_DIR || '').trim();
  if (fromEnv) return fromEnv;
  const up = dirname(dirname(here));
  try {
    if (up && up !== here
      && (existsSync(join(up, 'api-clients.json')) || existsSync(join(up, 'extensions')))) {
      return up;
    }
  } catch { /* 推不出来就走临时目录 */ }
  return join(tmpdir(), 'roost-douyin');
}

/**
 * 日志：写数据目录下的一份文件，可选同时回显到 stderr。
 *
 * 宿主的扩展子进程用 `stdio: inherit`，图形界面启动时 stderr 没有地方去，
 * 出了问题只能靠猜。进程内动作（宿主进程）则相反——stderr 是宿主自己的，
 * 不该往那儿写中文，`echo` 传 false 只落文件。
 *
 * @param {{file?: string, tag?: string, echo?: boolean}} o
 * @returns {(m: string) => void}
 */
export function createLogger({ file = '', tag = 'douyin', echo = true } = {}) {
  let bytes = 0;
  try { bytes = statSync(file).size; } catch { /* 还没有日志 */ }

  return function log(message) {
    const m = String(message ?? '');
    const line = `${new Date().toISOString()} [${tag}] ${m}\n`;
    if (echo) process.stderr.write(`[${tag}] ${m}\n`);
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      if (bytes > LOG_MAX_BYTES) { writeFileSync(file, ''); bytes = 0; }
      appendFileSync(file, line, 'utf8');
      bytes += Buffer.byteLength(line);
    } catch { /* 写不进去不影响主流程 */ }
  };
}
