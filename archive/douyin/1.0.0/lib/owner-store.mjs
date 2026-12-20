/**
 * 主人抖音号的核对结果（跨进程共享）
 * ==================================
 *
 * 「核对主人号」这个动作要开浏览器查主页，只能由**一个进程**做；另一侧
 * （定时刷要 @ 主人、面板要显示昵称）必须马上看到新值。所以结果落
 * `<数据目录>/douyin-owner.json`，两侧都读它，谁核对谁写。
 *
 * 用 mtime 做缓存键：面板点一次动作就读一次文件，但绝大多数时候文件没变，
 * 不必每次 `JSON.parse`。文件被另一侧改了，mtime 变了，下一次读就重新解析。
 *
 * 注意**不进扩展目录**：`extensions/<id>/` 整目录参与插件哈希，写进去会
 * 让索引里的 sha256 对不上。
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FIELDS = ['input', 'secUid', 'uid', 'nickname', 'confirmedInput'];

const empty = () => Object.fromEntries(FIELDS.map((k) => [k, '']));

/**
 * @param {{dir: string, log?: (m: string) => void, onChange?: (v: object) => void}} o
 */
export function createOwnerStore({ dir, log = () => {}, onChange = null } = {}) {
  const file = join(dir, 'douyin-owner.json');
  let mtime = -1;
  let cached = empty();

  function read() {
    let m = 0;
    try { m = statSync(file).mtimeMs; } catch { m = 0; }
    if (!m) { mtime = -1; cached = empty(); return cached; }
    if (m !== mtime) {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8'));
        if (j && typeof j === 'object' && !Array.isArray(j)) {
          cached = Object.fromEntries(FIELDS.map((k) => [k, String(j[k] ?? '').slice(0, 400)]));
          mtime = m;
        }
      } catch { /* 半截文件：保留上一次的值，下次再试 */ }
    }
    return cached;
  }

  /** 合并写。只传要改的字段即可。 */
  function save(patch) {
    const next = { ...read(), ...Object.fromEntries(
      Object.entries(patch || {}).map(([k, v]) => [k, String(v ?? '').slice(0, 400)]),
    ) };
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(next));
      cached = next;
      try { mtime = statSync(file).mtimeMs; } catch { mtime = -1; }
    } catch (e) {
      log(`保存主人抖音号失败：${e?.message ?? e}`);
    }
    try { onChange?.(next); } catch { /* 回调出错不影响写入 */ }
    return next;
  }

  return { get: read, save, file };
}
