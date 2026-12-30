/**
 * S16 · 安装实时日志（纯 Node，无外部依赖）
 * ========================================
 * createLogWriter：节流批量追加写 + 2MB 轮转（保留后半、按行对齐）+ 写盘异常一律吞掉。
 * readLogDelta：按字节偏移增量读取新增完整行（首次/偏移失效返回末尾 tailLines 行 + reset:true）。
 *
 * 行格式：`[HH:MM:SS] 文本\n`（本地时间）；push 前清洗 ANSI 转义、`\r` 进度条只留最后一次快照、
 * 去首尾空白、跳过空行、单行截断 500 字符。
 */
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const MAX_LINE_CHARS = 500;

/** 清洗一行原始输出（导出供测试）：返回空串表示应跳过。 */
export function cleanLogLine(line) {
  let s = String(line === null || line === undefined ? '' : line);
  // 进度条 \r 只保留最后一次快照
  if (s.includes('\r')) {
    const parts = s.split('\r').map((x) => x.trim()).filter(Boolean);
    s = parts.length ? parts[parts.length - 1] : '';
  }
  s = s.replace(ANSI_RE, '');
  if (s.includes('\n')) s = s.split('\n').map((x) => x.trim()).filter(Boolean).join(' ');
  s = s.trim();
  if (!s) return '';
  if (s.length > MAX_LINE_CHARS) s = s.slice(0, MAX_LINE_CHARS);
  return s;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function stamp(nowFn) {
  let d;
  try { d = new Date(nowFn()); } catch { d = new Date(); }
  if (Number.isNaN(d.getTime())) d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 取 buf 末尾约一半（按 maxBytes/2 字节）并按行对齐（丢弃半行）。 */
function rotateTail(buf, maxBytes) {
  const keep = Math.max(1, Math.floor(Math.max(1, Number(maxBytes) || 0) / 2));
  if (buf.length <= keep) {
    // 仍然超过阈值时至少保证从行首开始
    const nl = buf.indexOf(0x0a);
    return nl >= 0 && nl + 1 < buf.length ? buf.subarray(nl + 1) : buf;
  }
  let start = buf.length - keep;
  const nl = buf.indexOf(0x0a, start);
  if (nl >= 0 && nl + 1 <= buf.length) start = nl + 1;
  else if (nl < 0) {
    // 没找到换行：从下一个换行开始（保底空）
    start = buf.length;
  }
  return buf.subarray(start);
}

/**
 * 日志写入器：节流（≥ flushLines 行或距上次 flush ≥ flushMs）+ 轮转（> maxBytes 保留末尾约一半）。
 * @param {{ file: string, maxBytes?: number, now?: () => number, flushMs?: number, flushLines?: number, truncate?: boolean }} opts
 */
export function createLogWriter({
  file,
  maxBytes = 2 * 1024 * 1024,
  now = Date.now,
  flushMs = 200,
  flushLines = 8,
  truncate = false,
} = {}) {
  const target = String(file || '');
  const limit = Math.max(64, Number(maxBytes) || 2 * 1024 * 1024);
  const intervalMs = Math.max(1, Number(flushMs) || 200);
  const batchLines = Math.max(1, Number(flushLines) || 8);
  let buffer = [];
  let lastFlush = (() => { try { return Number(now()) || Date.now(); } catch { return Date.now(); } })();
  let timer = null;
  let closed = false;

  if (truncate && target) {
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, '');
    } catch { /* 日志失败不影响安装 */ }
  }

  const clearTimer = () => {
    if (timer) {
      try { clearTimeout(timer); } catch { /* 忽略 */ }
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (!buffer.length) return;
    const lines = buffer;
    buffer = [];
    lastFlush = (() => { try { return Number(now()) || Date.now(); } catch { return Date.now(); } })();
    if (!target) return;
    try {
      const text = Buffer.from(lines.join(''), 'utf8');
      let size = 0;
      try { size = statSync(target).size; } catch { size = 0; }
      try { mkdirSync(dirname(target), { recursive: true }); } catch { /* 目录已存在 */ }
      if (size > limit || size + text.length > limit) {
        let prev = Buffer.alloc(0);
        try { if (existsSync(target)) prev = readFileSync(target); } catch { prev = Buffer.alloc(0); }
        const merged = Buffer.concat([prev, text]);
        const kept = merged.length > limit ? rotateTail(merged, limit) : merged;
        writeFileSync(target, kept);
      } else {
        appendFileSync(target, text);
      }
    } catch { /* 写盘异常一律吞掉 */ }
  };

  const schedule = () => {
    if (closed || timer) return;
    let elapsed = 0;
    try { elapsed = (Number(now()) || Date.now()) - lastFlush; } catch { elapsed = 0; }
    const wait = Math.max(0, intervalMs - elapsed);
    if (wait <= 0) { flush(); return; }
    try {
      timer = setTimeout(() => { timer = null; flush(); }, wait);
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch { /* 忽略 */ }
  };

  return {
    push(line) {
      if (closed) return;
      try {
        const clean = cleanLogLine(line);
        if (!clean) return;
        buffer.push(`[${stamp(now)}] ${clean}\n`);
        let elapsed = 0;
        try { elapsed = (Number(now()) || Date.now()) - lastFlush; } catch { elapsed = 0; }
        if (buffer.length >= batchLines || elapsed >= intervalMs) flush();
        else schedule();
      } catch { /* 日志失败不影响安装 */ }
    },
    flush,
    close() {
      if (closed) return;
      try { flush(); } catch { /* 忽略 */ }
      clearTimer();
      closed = true;
    },
  };
}

/**
 * 增量读取日志。
 * - offset 为 null/undefined/负数/大于 size → 返回末尾 tailLines 行 + offset=size + reset:true；
 * - 否则从 offset 读到末尾（最多 maxRead 字节），只返回完整行（最后一行无换行不返回），offset 推进到已返回内容末尾；
 * - 文件不存在 → { lines: [], offset: 0, size: 0, reset: true }。
 */
export function readLogDelta(file, offset, { tailLines = 80, maxRead = 64 * 1024 } = {}) {
  const target = String(file || '');
  let size = 0;
  try {
    if (!target || !existsSync(target)) return { lines: [], offset: 0, size: 0, reset: true };
    size = statSync(target).size;
  } catch {
    return { lines: [], offset: 0, size: 0, reset: true };
  }
  const maxBytes = Math.max(1, Number(maxRead) || 64 * 1024);
  const tailN = Math.max(1, Number(tailLines) || 80);
  const off = offset === null || offset === undefined ? NaN : Number(offset);
  const invalid = !Number.isFinite(off) || off < 0 || off > size;
  if (invalid) {
    let lines = [];
    try {
      if (size > 0) {
        const want = Math.min(size, maxBytes);
        const start = size - want;
        const len = want;
        // 读末尾 want 字节
        const buf = readFileSync(target);
        const tail = buf.subarray(start, start + len);
        let text = tail.toString('utf8');
        if (start > 0) {
          // 丢掉开头可能是半行
          const nl = text.indexOf('\n');
          text = nl >= 0 ? text.slice(nl + 1) : text;
        }
        const all = text.split('\n');
        if (all.length && all[all.length - 1] === '') all.pop();
        lines = all.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)).filter((l) => l.length > 0);
        if (lines.length > tailN) lines = lines.slice(-tailN);
      }
    } catch {
      lines = [];
    }
    return { lines, offset: size, size, reset: true };
  }
  // 增量读
  try {
    if (off === size) return { lines: [], offset: size, size, reset: false };
    const want = Math.min(size - off, maxBytes);
    const buf = readFileSync(target);
    const chunk = buf.subarray(off, off + want);
    const nl = chunk.lastIndexOf(0x0a);
    if (nl < 0) return { lines: [], offset: off, size, reset: false };
    const content = chunk.subarray(0, nl).toString('utf8');
    const lines = content.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)).filter((l) => l.length > 0);
    return { lines, offset: off + nl + 1, size, reset: false };
  } catch {
    return { lines: [], offset: off, size, reset: false };
  }
}
