/**
 * 面板数据（扩展 → 面板的唯一通道）
 *
 * 宿主只读扩展目录里的 ui-data.json，不执行扩展代码。只写标量字段，
 * 对象/数组会被宿主清空。两个写入方：MCP 子进程（定时器、工具）与
 * 进程内动作（面板按钮）；setMeta 每次从磁盘读回再合并，互不覆盖。
 */

import { writeFileSync, renameSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const UI_FILE = 'ui-data.json';
export const QR_FILE = 'ui/qr.png';

export function createUiData({ dir, log = () => {} } = {}) {
  const file = () => join(dir, UI_FILE);
  const qrFile = () => join(dir, QR_FILE);
  let lastMeta = null;

  function write(rows, meta) {
    try {
      mkdirSync(dir, { recursive: true });
      if (meta !== undefined) lastMeta = meta;
      const tmp = `${file()}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ updatedAt: Date.now(), rows, meta: lastMeta }, null, 0)}\n`, 'utf8');
      renameSync(tmp, file());
      return true;
    } catch (e) {
      log(`面板数据写盘失败：${e?.message || e}`);
      return false;
    }
  }

  function setMeta(patch) {
    let rows = [];
    let meta = {};
    try {
      const cur = JSON.parse(readFileSync(file(), 'utf8'));
      if (Array.isArray(cur?.rows)) rows = cur.rows;
      if (cur?.meta && typeof cur.meta === 'object' && !Array.isArray(cur.meta)) meta = cur.meta;
    } catch { /* 还没有数据文件 */ }
    const next = { ...meta };
    for (const [k, v] of Object.entries(patch || {})) {
      const prev = meta[k];
      const deep = v && typeof v === 'object' && !Array.isArray(v)
        && prev && typeof prev === 'object' && !Array.isArray(prev);
      next[k] = deep ? { ...prev, ...v } : v;
    }
    return write(rows, next);
  }

  /** 扫码截图：data:image/png;base64,… → ui/qr.png，面板用 /ext-pages 取。 */
  function saveQr(dataUrl) {
    const b64 = String(dataUrl || '').replace(/^data:image\/png;base64,/, '');
    if (!b64) return false;
    try {
      mkdirSync(join(dir, 'ui'), { recursive: true });
      writeFileSync(qrFile(), Buffer.from(b64, 'base64'));
      return true;
    } catch (e) {
      log(`二维码写盘失败：${e?.message || e}`);
      return false;
    }
  }

  return { write, setMeta, saveQr, file, qrFile };
}
