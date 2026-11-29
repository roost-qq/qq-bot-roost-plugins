/**
 * 跨进程工作锁（谁在动浏览器）
 * ============================
 *
 * 这个扩展有两种运行形态：MCP 子进程（定时刷、工具）与进程内动作（面板按钮）。
 * 两种形态**各有一份 `duty` 实例**，它内部的 `busy` 变量只在各自进程里有效。
 * 于是「子进程正在刷视频、主人在面板点刷一轮」会真的同时跑两轮：
 *
 *   · 两个进程各开一个 CDP 连接操作同一个标签页，互相把页面导航走；
 *   · 两条链路各自 `save()` 同一份 `douyin.json`，后写的把先写的计数抹掉。
 *
 * 浏览器本身有 `SingletonLock` 挡着，不会起两份；但「接上同一个窗口各干各的」
 * 挡不住。所以这里加一个**文件锁**：动作开始前抢，结束后放。
 *
 * 规矩：
 *   · 抢不到不是错误，返回一句人话（「正在刷，稍等」），面板照常显示；
 *   · 持锁期间每 10 秒续一次心跳 —— 刷一轮要跑模型，两三分钟很正常，
 *     没有心跳就会被误判过期、被别人抢走；
 *   · 只有真过期（pid 不在，或心跳超过 `staleMs`）才抢；
 *   · 读不出内容时按文件 mtime 判断，10 秒内一律让 —— 另一个进程可能刚
 *     用 `wx` 建好、还没写完（单实例锁踩过这个竞态）。
 */

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 心跳间隔：比判定阈值短得多，正常持锁不可能被判过期。 */
const HEART_MS = 10_000;
/** 建锁后多久之内「读不出内容」也算别人正在写，不许抢。 */
const WRITE_GRACE_MS = 10_000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/**
 * @param {{dir: string, log?: (m: string) => void, staleMs?: number, now?: () => number}} o
 */
export function createWorkLock({ dir, log = () => {}, staleMs = 300_000, now = Date.now } = {}) {
  const file = join(dir, 'douyin.work');
  /** 自己持锁时的心跳定时器 */
  let beat = null;
  let heldName = '';

  function read() {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      return j && typeof j === 'object' ? j : null;
    } catch {
      return null;
    }
  }

  function describe(info) {
    const who = String(info?.name || '').trim();
    return who ? `正在${who}` : '正在忙';
  }

  /**
   * 抢锁。
   * @returns {{ok: true} | {ok: false, message: string}}
   */
  function acquire(name) {
    const label = String(name || '忙').slice(0, 20);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, JSON.stringify({ pid: process.pid, name: label, at: now() }), { flag: 'wx' });
        heldName = label;
        beat = setInterval(() => {
          try { writeFileSync(file, JSON.stringify({ pid: process.pid, name: heldName, at: now() })); } catch { /* 下一跳再试 */ }
        }, HEART_MS);
        beat.unref?.();
        return { ok: true };
      } catch (e) {
        if (e?.code !== 'EEXIST') return { ok: false, message: `抢工作锁失败：${e?.message ?? e}` };
        const info = read();
        if (!info || typeof info !== 'object') {
          let age = 0;
          try { age = now() - statSync(file).mtimeMs; } catch { age = staleMs + 1; }
          if (age < WRITE_GRACE_MS) return { ok: false, message: '另一个进程刚开始一个新动作，等两秒再点' };
        } else if (pidAlive(Number(info.pid)) && now() - Number(info.at || 0) <= staleMs) {
          return { ok: false, message: `${describe(info)}，等它跑完再点` };
        }
        try { rmSync(file, { force: true }); } catch { /* 下一轮再试 */ }
      }
    }
    return { ok: false, message: '工作锁被占着，稍等再点' };
  }

  function release() {
    if (beat) { clearInterval(beat); beat = null; }
    heldName = '';
    try {
      const info = read();
      if (Number(info?.pid) === process.pid) rmSync(file, { force: true });
    } catch { /* 已经不在了，或不是自己的 */ }
  }

  /**
   * 抢到就跑，抢不到直接回话。
   *
   * 返回形状与动作一致（`{ok, message}`），调用方不必再判一次锁。
   */
  async function withLock(name, fn) {
    const got = acquire(name);
    if (!got.ok) return { ok: false, message: got.message };
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** 只读：现在谁在忙（面板可以显示，但不必据此禁用按钮）。 */
  function peek() {
    const info = read();
    if (!info) return null;
    if (!pidAlive(Number(info.pid)) || now() - Number(info.at || 0) > staleMs) return null;
    return { name: String(info.name || ''), pid: Number(info.pid), at: Number(info.at || 0) };
  }

  return { acquire, release, withLock, peek, file };
}
