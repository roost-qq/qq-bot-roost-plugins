/**
 * 数据目录路径拼装 + JSON 原子读写小工具（完整实现，非桩）
 * ==========================================================
 * 数据目录布局（与 lib/CONTRACT.md §数据目录 一致）：
 *
 *   <dataDir>/
 *   ├── env/                 # 一键安装的 Python 环境 / 引擎权重（envRoot 留空时）
 *   ├── voices/rvc/          # RVC 音色模型（.pth + .index）
 *   ├── voices/svc/          # SVC 音色模型（.pt + .yaml）
 *   ├── cache/               # 下载/截取/分离的中间产物
 *   ├── jobs/                # 每个任务的 JSON 快照
 *   ├── history.json         # 最近任务摘要
 *   └── install.json         # 一键安装的进度与日志
 *
 * 路径只做拼装，不在这里 mkdir；需要时由调用方 ensureDir。
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/** 递归建目录（0700），返回该目录。 */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** 原子写 JSON：写临时文件再 rename，避免读到半个文件。 */
export function atomicJson(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* 已 rename 或从未创建 */ }
  }
}

/** 读 JSON；文件不存在返回 fallback，损坏则抛可读错误（不静默吞掉）。 */
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error('运行记录损坏，请保留原文件后检查');
  }
}

/** 一次性拿到数据目录下所有关键路径。 */
export function pathsOf(dir) {
  return {
    dataDir: dir,
    envDir: join(dir, 'env'),
    rvcVoicesDir: join(dir, 'voices', 'rvc'),
    svcVoicesDir: join(dir, 'voices', 'svc'),
    cacheDir: join(dir, 'cache'),
    jobsDir: join(dir, 'jobs'),
    historyFile: join(dir, 'history.json'),
    installFile: join(dir, 'install.json'),
    trainFile: join(dir, 'train.json'),
    trainDir: join(dir, 'train'),
  };
}
