/**
 * 训练音色（S12 · RVC · Applio 面板训练）
 * ========================================
 * 固定 Applio commit c817f1f8… 的 4 个 CLI 子命令：
 *   python core.py preprocess / extract / train / index
 * 关键坑（已核源码）：
 * - core.py 子进程失败时只打印 `... failed for model ...` 并照常退出码 0
 *   → 成功判定 = 退出码 0 + 无失败标记 + 磁盘产物三合一；
 * - 必须在 <环境根>/Applio 下运行（内部相对路径拼 rvc/models/...）；
 * - 设 APPLIO_LOGS_DIR / APPLIO_CONFIG_FILE 把日志与配置沙箱到任务目录；
 *   不设 APPLIO_TERMINAL_LOG（否则子进程输出读不到）；
 * - 取消要杀整棵进程树（Windows taskkill /T /F；POSIX 进程组 kill）。
 *
 * 约定：日志只走注入的 log 回调 / 任务日志文件，绝不 console.log 到 stdout
 * （MCP stdio 协议通道约定，见 CONTRACT.md §0）。
 * 本模块不 import actions-v5.mjs；复用 pipeline.voiceDirOf 与 audio.probeDuration。
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync,
  readdirSync, readSync, renameSync, rmSync, statSync, statfsSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

import { atomicJson, ensureDir, pathsOf, readJson } from './store.mjs';
import { ROOT } from './config.mjs';
import { voiceDirOf } from './pipeline.mjs';
import * as audioMod from './audio.mjs';
import { resolveFfmpeg } from './envcheck.mjs';
import { readZip } from './zip.mjs';
import { pythonOf, prereqLayout, mapPrereqRel } from './engines/rvc-applio.mjs';

/** 训练五步（面板步骤条按此渲染）。 */
export const TRAIN_STEPS = [
  { key: 'prepare', label: '准备数据集' },
  { key: 'preprocess', label: '切片预处理' },
  { key: 'extract', label: '提取音高与特征' },
  { key: 'train', label: '训练模型' },
  { key: 'finalize', label: '生成索引并入音色库' },
];

/** 数据集/压缩包默认限额（测试可经 limits 注入更小阈值）。 */
export const DATASET_LIMITS = {
  maxFiles: 1000,
  maxFileBytes: 500 * 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
  zipMaxBytes: 100 * 1024 * 1024,
  zipMaxEntries: 500,
  zipMaxTotalBytes: 1024 * 1024 * 1024,
  minSec: 60,
  warnSec: 600,
  probeMax: 200,
};

const AUDIO_EXT_RE = /\.(wav|mp3|flac|ogg)$/i;
const FAIL_LINE_RE = /Preprocessing failed|Feature extraction failed|Training failed|Index generation failed|Traceback \(most recent call last\)|^ERROR[:：]/;
const WARN_NO_INDEX = '索引未生成（相似度可能略低）';

const nowMs = () => Date.now();

/* ------------------------------ 纯函数 ------------------------------ */

/** 音色名 → 安全 id：只留中文/字母/数字/_/-，1..40 字；非法抛中文错误。 */
export function safeVoiceId(name) {
  const raw = String(name ?? '').trim();
  if (!raw) throw new Error('要给新音色起个名字');
  if (raw.length > 40) throw new Error('音色名太长了（最多 40 个字）');
  if (raw === '.' || raw === '..' || raw.startsWith('.')) throw new Error('音色名不能以点开头，也不能是 . 或 ..');
  if (/[\\/]/.test(raw)) throw new Error('音色名不能包含路径分隔符（/ 或 \\）');
  if (/[<>:"|?*\u0000-\u001f]/.test(raw)) throw new Error('音色名不能包含 < > : " | ? * 等特殊字符或控制字符');
  if (!/^[A-Za-z0-9_\-\u4e00-\u9fff]+$/.test(raw)) throw new Error('音色名只能用中文、字母、数字、下划线和短横线（1–40 个字）');
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(raw)) throw new Error(`音色名「${raw}」是 Windows 系统保留名，请换一个`);
  return raw;
}

/** 校验/夹取训练参数；consent 必须为 true（合规硬门）。 */
export function normalizeTrainParams(payload, { cpus } = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (p.consent !== true) throw new Error('训练前请先确认：只训练你有权使用的声音（自己或已获明确授权）');
  const voiceId = safeVoiceId(p.voiceName);
  const srRaw = p.sampleRate === undefined || p.sampleRate === null || p.sampleRate === '' ? 40000 : Number(p.sampleRate);
  if (srRaw !== 40000) throw new Error('采样率目前只支持 40000 Hz（40k）');
  const clampInt = (v, min, max, def) => {
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const epochs = clampInt(p.epochs, 20, 1000, 200);
  const batchSize = clampInt(p.batchSize, 1, 16, 4);
  const lowVram = p.lowVram === true;
  const saveEvery = Math.min(50, epochs);
  const nCpu = Number(cpus) > 0 ? Math.floor(Number(cpus)) : ((os.cpus() || []).length || 1);
  const cpuCores = Math.max(1, Math.min(4, nCpu || 1));
  const timeoutMin = clampInt(p.timeoutMin, 30, 720, 480);
  return { voiceId, sampleRate: 40000, epochs, batchSize, saveEvery, lowVram, cpuCores, timeoutMin };
}

/** 构造 4 条 Applio 命令（argv 严格照先核表；cwd=<环境根>/Applio；不设 APPLIO_TERMINAL_LOG）。 */
export function buildCommands({ python, applioDir, jobDir, logsDir, params }) {
  const p = params || {};
  const id = p.voiceId;
  const sr = String(p.sampleRate);
  const env = {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    APPLIO_LOGS_DIR: logsDir,
    APPLIO_CONFIG_FILE: join(jobDir, 'applio-config.json'),
  };
  const cwd = applioDir;
  const trainArgs = [
    'core.py', 'train',
    '--model-name', id,
    '--vocoder', 'HiFi-GAN',
    '--save-every-epoch', String(p.saveEvery),
    '--total-epoch', String(p.epochs),
    '--sample-rate', sr,
    '--batch-size', String(p.batchSize),
    '--gpu', '0',
    '--pretrained',
    '--save-only-latest',
    '--index-algorithm', 'Auto',
  ];
  if (p.lowVram) trainArgs.push('--checkpointing');
  const timeoutMin = Math.max(30, Math.min(720, Number(p.timeoutMin) || 480));
  return [
    {
      step: 'preprocess',
      cmd: python,
      args: [
        'core.py', 'preprocess',
        '--model-name', id,
        '--dataset-path', join(jobDir, 'dataset'),
        '--sample-rate', sr,
        '--cpu-cores', String(p.cpuCores),
        '--cut-preprocess', 'Automatic',
        '--chunk-len', '3.0',
        '--overlap-len', '0.3',
        '--normalization-mode', 'post',
      ],
      cwd, env: { ...env }, timeoutMs: 30 * 60_000,
    },
    {
      step: 'extract',
      cmd: python,
      args: [
        'core.py', 'extract',
        '--model-name', id,
        '--f0-method', 'rmvpe',
        '--cpu-cores', String(p.cpuCores),
        '--gpu', '0',
        '--sample-rate', sr,
        '--embedder-model', 'contentvec',
        '--include-mutes', '2',
      ],
      cwd, env: { ...env }, timeoutMs: 60 * 60_000,
    },
    {
      step: 'train',
      cmd: python,
      args: trainArgs,
      cwd, env: { ...env }, timeoutMs: timeoutMin * 60_000,
    },
    {
      step: 'index',
      cmd: python,
      args: ['core.py', 'index', '--model-name', id, '--index-algorithm', 'Auto'],
      cwd, env: { ...env }, timeoutMs: 30 * 60_000,
    },
  ];
}

/** 解析 train.py 的每 epoch 进度行：`<id> | epoch=N | step=S | ...`。 */
export function parseEpoch(line) {
  const m = String(line ?? '').match(/epoch=(\d+)\s*\|\s*step=(\d+)/);
  return m ? { epoch: Number(m[1]), step: Number(m[2]) } : null;
}

/** 把训练报错翻成中文人话（OOM / 缺 sklearn / 缺预训练 / 数据太少 / 权限 / 超时）。 */
export function explainTrainError(msg) {
  const m = String(msg || '');
  if (/CUDA out of memory|OutOfMemoryError|not enough memory|out of memory|CUBLAS_STATUS_ALLOC_FAILED|HIP out of memory/i.test(m)) {
    return '显存不够：把批大小降到 2、勾选「省显存模式」再试（或关闭其它占用显存的程序）';
  }
  if (/No module named ['"]?sklearn|ModuleNotFoundError[^\n]*sklearn|scikit-learn/i.test(m)) {
    return '训练缺依赖 scikit-learn，请先点「一键安装」补齐训练依赖（已装好的会跳过）';
  }
  if (/Default pretrains are missing/i.test(m)) {
    return '训练预训练权重没下载齐（f0G40k/f0D40k），请先点「一键安装」补齐训练依赖';
  }
  if (/No audio files|Not enough data|no training data|too few|too small|empty dataset|没有找到音频|数据太少/i.test(m)) {
    return '数据集里有效人声太少，至少准备几分钟清晰人声（推荐 10–30 分钟）';
  }
  if (/Permission denied|Errno 13|EACCES|EPERM|EBUSY|WinError 32/i.test(m)) {
    return '文件被占用或没有权限，多半是杀毒软件正在扫描；请把翻唱目录加入信任区后重试';
  }
  if (/timed? ?out|超时|operation timed/i.test(m)) {
    return '训练超时了：可以减少数据量或降低训练轮数后再试';
  }
  if (/[\u4e00-\u9fff]/.test(m)) return m.length > 300 ? `${m.slice(0, 300)}…` : m;
  return '训练没成功，详细原因请查看训练日志（可点「复制报错」）';
}

/* --------------------------- 数据集校验/准备 --------------------------- */

function stripAnsi(s) {
  return String(s ?? '').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
}

function safeBase(filename) {
  const base = basename(String(filename || '').replace(/\\/g, '/'));
  const noExt = base.replace(/\.[^.]+$/, '');
  let s = noExt.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  if (!s) s = 'audio';
  return s.slice(0, 48);
}

function listDir(d) {
  try { return readdirSync(d); } catch { return []; }
}

function readHead(file, n) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const got = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

/** 扫描数据集（不复制）：返回 { source, entries, files, bytes, warnings, lim }。 */
function scanDataset({ dir, zipBuf, limits } = {}) {
  const lim = { ...DATASET_LIMITS, ...(limits || {}) };
  const warnings = [];
  if (zipBuf !== undefined && zipBuf !== null && zipBuf !== '') {
    const buf = Buffer.isBuffer(zipBuf) ? zipBuf : Buffer.from(zipBuf);
    if (!buf.length) throw new Error('压缩包是空的');
    if (buf.length > lim.zipMaxBytes) {
      throw new Error(`压缩包太大了（${(buf.length / 1048576).toFixed(1)} MB，最多 ${Math.round(lim.zipMaxBytes / 1048576)} MB），建议直接用本机目录`);
    }
    let seen = 0;
    const filter = (name) => {
      seen += 1;
      if (seen > lim.zipMaxEntries) throw new Error(`压缩包里的文件太多了（最多 ${lim.zipMaxEntries} 个），请精简后再试`);
      const norm = String(name || '').replace(/\\/g, '/');
      if (!AUDIO_EXT_RE.test(norm)) return false;
      if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.split('/').includes('..')) {
        throw new Error(`压缩包里有不安全的路径「${name}」，请重新打包后再试`);
      }
      return true;
    };
    let raw;
    try {
      raw = readZip(buf, filter);
    } catch (e) {
      const m = String((e && e.message) || '');
      if (/不安全的路径|文件太多|太大了/.test(m)) throw e;
      throw new Error(`压缩包打不开或不是标准 zip：${m || '请重新打包'}`);
    }
    const entries = [];
    let total = 0;
    for (const f of raw) {
      const norm = String(f.name || '').replace(/\\/g, '/');
      const baseName = basename(norm);
      const ext = extname(baseName).toLowerCase();
      const size = f.data ? f.data.length : 0;
      if (size === 0) { warnings.push(`跳过空文件：${baseName}`); continue; }
      if (size > lim.maxFileBytes) throw new Error(`「${baseName}」太大了（超过 ${Math.round(lim.maxFileBytes / 1048576)} MB），请压缩或裁短后再试`);
      total += size;
      if (total > lim.zipMaxTotalBytes) throw new Error(`解压后的音频总大小超过 ${(lim.zipMaxTotalBytes / 1073741824).toFixed(0)} GB，请精简数据集`);
      if (total > lim.maxTotalBytes) throw new Error(`音频总大小超过 ${(lim.maxTotalBytes / 1073741824).toFixed(0)} GB，请精简数据集`);
      entries.push({ data: f.data, base: safeBase(baseName), ext, size, name: baseName });
      if (entries.length > lim.maxFiles) throw new Error(`音频文件太多了（最多 ${lim.maxFiles} 个），请精简数据集`);
    }
    if (!entries.length) throw new Error('压缩包里没有找到音频文件（支持 .wav/.mp3/.flac/.ogg）');
    return { source: 'zip', entries, files: entries.length, bytes: total, warnings, lim };
  }

  const rawDir = String(dir ?? '').trim();
  if (!rawDir) throw new Error('要先填本机人声目录（绝对路径），或选一个 zip 压缩包');
  if (!isAbsolute(rawDir)) throw new Error('数据集目录要填本机绝对路径（例如 D:/voices/my）');
  let st;
  try { st = statSync(rawDir); } catch { throw new Error(`数据集目录不存在：${rawDir}`); }
  if (!st.isDirectory()) throw new Error(`数据集路径不是文件夹：${rawDir}`);
  const entries = [];
  let total = 0;
  const stack = [rawDir];
  while (stack.length) {
    const cur = stack.pop();
    let items;
    try { items = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const it of items) {
      const name = it.name;
      if (name === '__MACOSX' || name.startsWith('.')) continue;
      const full = join(cur, name);
      let ls;
      try { ls = lstatSync(full); } catch { continue; }
      if (ls.isSymbolicLink()) continue; // 不跟随符号链接
      if (ls.isDirectory()) { stack.push(full); continue; }
      if (!ls.isFile()) continue;
      if (!AUDIO_EXT_RE.test(name)) continue;
      const size = ls.size;
      if (size === 0) { warnings.push(`跳过空文件：${name}`); continue; }
      if (size > lim.maxFileBytes) throw new Error(`「${name}」太大了（超过 ${Math.round(lim.maxFileBytes / 1048576)} MB），请压缩或裁短后再试`);
      total += size;
      if (total > lim.maxTotalBytes) throw new Error(`音频总大小超过 ${(lim.maxTotalBytes / 1073741824).toFixed(0)} GB，请精简数据集`);
      entries.push({ absPath: full, base: safeBase(name), ext: extname(name).toLowerCase(), size, name });
      if (entries.length > lim.maxFiles) throw new Error(`音频文件太多了（最多 ${lim.maxFiles} 个），请精简数据集`);
    }
  }
  entries.sort((a, b) => String(a.absPath).localeCompare(String(b.absPath)));
  if (!entries.length) throw new Error('数据集里没有找到音频文件（支持 .wav/.mp3/.flac/.ogg）');
  return { source: 'dir', entries, files: entries.length, bytes: total, warnings, lim };
}

/** 扁平复制到 <jobDir>/dataset/，探测时长并给警告/拒绝。 */
async function finishDataset(scan, destDir, { audio, ffmpeg, limits } = {}) {
  const lim = scan.lim || { ...DATASET_LIMITS, ...(limits || {}) };
  const warnings = [...(scan.warnings || [])];
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const files = [];
  scan.entries.forEach((e, i) => {
    const fname = `${String(i + 1).padStart(4, '0')}_${e.base}${e.ext}`;
    const dest = join(destDir, fname);
    if (e.data) writeFileSync(dest, e.data);
    else copyFileSync(e.absPath, dest);
    files.push(dest);
  });
  const probeFn = audio && typeof audio.probeDuration === 'function'
    ? audio.probeDuration
    : (typeof audio === 'function' ? audio : audioMod.probeDuration);
  let estSec = 0;
  let known = 0;
  const sample = files.slice(0, Math.max(1, lim.probeMax));
  for (let i = 0; i < sample.length; i += 4) {
    const batch = sample.slice(i, i + 4);
    const secs = await Promise.all(batch.map(async (f) => {
      try {
        const v = await probeFn(f, ffmpeg);
        return Number(v) > 0 ? Number(v) : 0;
      } catch { return 0; }
    }));
    for (const s of secs) { estSec += s; if (s > 0) known += 1; }
  }
  let totalEst = 0;
  if (known > 0) {
    const avg = estSec / known;
    totalEst = files.length > sample.length ? avg * files.length : estSec;
  } else {
    warnings.push('没能探测到音频时长（可能缺 ffmpeg），请自行确认人声不少于 1 分钟');
  }
  if (known > 0 && totalEst < lim.minSec) throw new Error('人声太短，至少准备 1 分钟，推荐 10–30 分钟清晰人声');
  if (known > 0 && totalEst < lim.warnSec) warnings.push('有效人声不足 10 分钟，建议准备 10–30 分钟清晰人声，效果更稳');
  return { files: scan.files, bytes: scan.bytes, estSec: Math.round(totalEst), warnings };
}

/** 校验并扁平复制数据集到 destDir（<jobDir>/dataset）；返回 { files, bytes, estSec, warnings }。 */
export async function collectDataset({ dir, zipBuf, destDir, audio, ffmpeg, limits } = {}) {
  if (!destDir) throw new Error('缺少目标目录 destDir');
  const scan = scanDataset({ dir, zipBuf, limits });
  return finishDataset(scan, destDir, { audio, ffmpeg, limits });
}

/* ------------------------------ 子进程工具 ------------------------------ */

function killTree(pid, platform, spawnKillFn) {
  const n = Number(pid);
  if (!n || !Number.isFinite(n)) return;
  if (platform === 'win32') {
    try { spawnKillFn('taskkill', ['/PID', String(n), '/T', '/F'], { windowsHide: true, shell: false }); } catch { /* 尽力 */ }
  } else {
    try { spawnKillFn('kill', ['-s', 'TERM', '--', `-${n}`], { windowsHide: true, shell: false }); } catch { /* 尽力 */ }
  }
}

function defaultRunStep(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    const platform = opts.platform || process.platform;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env || {}) },
        windowsHide: true,
        shell: false,
        detached: platform !== 'win32',
      });
    } catch (e) {
      resolve({ code: 1, signal: null, timedOut: false, error: String((e && e.message) || e) });
      return;
    }
    let settled = false;
    let timedOut = false;
    let timer = null;
    const mkLine = () => {
      let buf = '';
      return {
        push(chunk) {
          buf += String(chunk);
          const parts = buf.split(/\r?\n|\r/);
          buf = parts.pop() || '';
          for (const p of parts) if (p.trim()) opts.onLine?.(p);
        },
        flush() { if (buf.trim()) opts.onLine?.(buf); buf = ''; },
      };
    };
    const out = mkLine();
    const err = mkLine();
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { opts.signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      out.flush();
      err.flush();
      const numeric = typeof code === 'number' ? code : (signal ? 1 : 0);
      resolve({ code: numeric, signal: signal || null, timedOut, error: error || '' });
    };
    const onAbort = () => {
      if (child.pid) killTree(child.pid, platform, spawn);
      else { try { child.kill(); } catch { /* 已退出 */ } }
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const ms = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
    if (ms) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid, platform, spawn);
        else { try { child.kill(); } catch { /* 已退出 */ } }
      }, ms);
      timer.unref?.();
    }
    child.stdout?.on('data', (b) => out.push(b));
    child.stderr?.on('data', (b) => err.push(b));
    child.on('error', (e) => finish(1, null, String((e && e.message) || e)));
    child.on('close', (code, signal) => finish(code, signal));
    child.on('spawn', () => { try { opts.onSpawn?.(child); } catch { /* ignore */ } });
  });
}

function defaultIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

function freeBytesOf(p) {
  let cur = resolvePath(p || '.');
  for (let i = 0; i < 10; i++) {
    try {
      const s = statfsSync(cur);
      return Number(s.bavail) * Number(s.bsize);
    } catch { /* 目录还没建或不可读，试上级 */ }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return Number.POSITIVE_INFINITY;
}

/* ------------------------------ 工厂 ------------------------------ */

export function createTrainer({ getConfig, dir, env = process.env, root = ROOT, log = () => {}, deps = {} } = {}) {
  const paths = pathsOf(dir);
  const platform = deps.platform || process.platform;
  const now = typeof deps.now === 'function' ? deps.now : nowMs;
  const isAlive = typeof deps.isAlive === 'function' ? deps.isAlive : defaultIsAlive;
  const spawnKill = typeof deps.spawnKill === 'function' ? deps.spawnKill : spawn;
  const runStep = typeof deps.runStep === 'function' ? deps.runStep : defaultRunStep;
  const rootOf = (c) => String((c && c.envRoot) || '').trim() || paths.envDir;
  const logPathOf = (id) => join(paths.trainDir, `${id}.log`);
  const workDirOf = (id) => join(paths.trainDir, 'work', id);
  let activeJob = null;

  function readState() {
    try {
      const v = readJson(paths.trainFile, null);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return { status: 'error', steps: [], logTail: [], message: '训练记录损坏，请重新开始训练' };
    }
  }

  function cleanupWork(id, c) {
    const keep = Boolean(c && c.keepWork === true);
    if (keep) return;
    try { rmSync(workDirOf(id), { recursive: true, force: true }); } catch { /* 尽力 */ }
  }

  /* --------------------------- preflight --------------------------- */
  async function defaultProbeDeps({ python }) {
    if (!python || !existsSync(python)) return false;
    try {
      const r = spawnSync(python, ['-c', 'import sklearn, faiss, tensorboard, librosa'], {
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, ...(env || {}), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
      return r.status === 0;
    } catch {
      return false;
    }
  }

  function defaultGpuInfo() {
    try {
      const r = spawnSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader'], {
        timeout: 3000, windowsHide: true, encoding: 'utf8',
      });
      if (r.status === 0 && r.stdout && r.stdout.trim()) {
        const line = String(r.stdout).trim().split(/\r?\n/)[0];
        const [name, memory] = line.split(',').map((s) => s.trim());
        return { ok: true, name: name || '', memory: memory || '' };
      }
    } catch { /* 没显卡或没 nvidia-smi */ }
    return { ok: false };
  }

  async function preflight(payload = {}) {
    const c = getConfig() || {};
    const rootDir = rootOf(c);
    const py = pythonOf(rootDir, env);
    const applioDir = join(rootDir, 'Applio');
    // S25：Applio 3.7.2+ 把权重迁到 models/，预检按布局取路径
    const layout = prereqLayout(rootDir);
    const at = (rel) => join(applioDir, mapPrereqRel(rel, layout));
    const engineOk = c.engine !== 'svc' && (c.rvcBackend || 'applio') === 'applio';
    const checks = {
      engine: engineOk,
      python: existsSync(py),
      applio: existsSync(join(applioDir, 'core.py')),
      rmvpe: existsSync(at('rvc/models/predictors/rmvpe.pt')),
      contentvec: existsSync(at('rvc/models/embedders/contentvec/pytorch_model.bin'))
        && existsSync(at('rvc/models/embedders/contentvec/config.json')),
      pretrainedG: existsSync(at('rvc/models/pretraineds/hifi-gan/f0G40k.pth')),
      pretrainedD: existsSync(at('rvc/models/pretraineds/hifi-gan/f0D40k.pth')),
      deps: false,
      disk: false,
      gpu: false,
    };
    try {
      const fn = typeof deps.probeDeps === 'function' ? deps.probeDeps : defaultProbeDeps;
      const r = await fn({ python: py, applioDir, root: rootDir });
      checks.deps = typeof r === 'boolean' ? r : Boolean(r && r.ok);
    } catch { checks.deps = false; }

    let free = Number.POSITIVE_INFINITY;
    try {
      const fn = typeof deps.diskFree === 'function' ? deps.diskFree : freeBytesOf;
      const v = await fn(dir, rootDir);
      free = Number(v);
      if (!Number.isFinite(free)) free = Number.POSITIVE_INFINITY;
    } catch { free = Number.POSITIVE_INFINITY; }
    const minDisk = Number.isFinite(Number(deps.minDiskBytes)) && Number(deps.minDiskBytes) > 0
      ? Number(deps.minDiskBytes) : 5 * 1024 ** 3;
    checks.disk = free >= minDisk;

    const warnings = [];
    try {
      const fn = typeof deps.gpuInfo === 'function' ? deps.gpuInfo : defaultGpuInfo;
      const g = await fn();
      checks.gpu = Boolean(g && g.ok !== false && (g.ok === true || g.name || g.memory || g.memoryMb));
    } catch { checks.gpu = false; }
    if (!checks.gpu) warnings.push('没检测到 NVIDIA 显卡（nvidia-smi 不可用），将用 CPU 训练，会非常慢');
    if (checks.disk && free < 10 * 1024 ** 3) warnings.push('磁盘可用空间不足 10 GB，训练 30 分钟数据可能不够（建议至少留 10 GB）');

    const names = {
      python: 'Python 环境',
      applio: 'Applio 源码',
      rmvpe: 'rmvpe.pt 音高模型',
      contentvec: 'ContentVec 特征模型',
      pretrainedG: 'f0G40k.pth 训练预训练',
      pretrainedD: 'f0D40k.pth 训练预训练',
      deps: '训练依赖（scikit-learn 等）',
    };
    const missing = [];
    for (const k of Object.keys(names)) if (!checks[k]) missing.push(names[k]);
    const ok = Boolean(checks.engine && checks.python && checks.applio && checks.rmvpe && checks.contentvec
      && checks.pretrainedG && checks.pretrainedD && checks.deps && checks.disk);
    let message;
    if (ok) {
      message = '训练环境已就绪，可以开始训练';
    } else if (missing.length) {
      const parts = [];
      if (!checks.engine) parts.push('当前引擎不是 RVC · Applio');
      parts.push(`缺少 ${missing.join('、')}`);
      if (!checks.disk) {
        const cur = Number.isFinite(free) ? `${(free / 1073741824).toFixed(1)} GB` : '未知';
        parts.push(`磁盘可用空间不足（至少留 ${Math.round(minDisk / 1073741824)} GB，当前 ${cur}）`);
      }
      message = `训练环境还没准备好（${parts.join('；')}），请先点「一键安装」补齐训练依赖（已装好的会跳过）`;
    } else if (!checks.engine) {
      message = '当前引擎不是 RVC · Applio，训练固定使用 RVC · Applio（请先在引擎区切换并保存）';
    } else if (!checks.disk) {
      const cur = Number.isFinite(free) ? `${(free / 1073741824).toFixed(1)} GB` : '未知';
      message = `训练环境还没准备好（磁盘可用空间不足，至少留 ${Math.round(minDisk / 1073741824)} GB，当前 ${cur}），请清理磁盘后再试`;
    } else {
      message = '训练环境还没准备好，请先点「一键安装」补齐训练依赖（已装好的会跳过）';
    }
    return { ok, checks, warnings, message };
  }

  /* ------------------------------ status ------------------------------ */
  function status() {
    const st = readState();
    if (!st) return { status: 'idle', steps: [], logTail: [], message: '' };
    if (st.status !== 'running') return st;
    const pid = Number(st.pid) || 0;
    if (activeJob && activeJob.id === st.id && !activeJob.cancelled) return st;
    const alive = pid ? Boolean(isAlive(pid)) : false;
    if (!alive) {
      const t = now();
      st.status = 'error';
      st.error = '训练进程已不在（可能被中断），请重新开始';
      st.message = st.error;
      st.finishedAt = t;
      st.updatedAt = t;
      if (Array.isArray(st.steps)) {
        for (const s of st.steps) if (s && s.status === 'running') { s.status = 'error'; s.finishedAt = t; }
      }
      cleanupWork(st.id, getConfig() || {});
      try { ensureDir(dir); atomicJson(paths.trainFile, st); } catch { /* 忽略落盘失败 */ }
      return st;
    }
    const hint = '训练进程仍在后台运行，可等待结束或点「取消训练」终止';
    if (st.message !== hint) {
      st.message = hint;
      st.updatedAt = now();
      try { ensureDir(dir); atomicJson(paths.trainFile, st); } catch { /* 忽略落盘失败 */ }
    }
    return st;
  }

  /* --------------------------- 后台执行 --------------------------- */
  async function runJob(job) {
    const { id, params, voiceId, scan, rootDir, c } = job;
    const jobDir = workDirOf(id);
    const logsDir = join(jobDir, 'logs');
    const expDir = join(logsDir, voiceId);
    const logFile = logPathOf(id);
    const keepWork = Boolean(c && c.keepWork === true);
    const python = pythonOf(rootDir, env);
    const applioDir = join(rootDir, 'Applio');
    const ffmpeg = deps.ffmpeg || resolveFfmpeg(env).path || '';
    const state = job.state;
    let logPending = [];
    let persistTimer = null;
    let lastPersist = 0;
    let stepLines = [];
    let stepFail = false;
    let currentStep = '';

    const flushLog = () => {
      if (!logPending.length) return;
      try {
        ensureDir(paths.trainDir);
        appendFileSync(logFile, `${logPending.join('\n')}\n`, 'utf8');
      } catch { /* 写日志失败不影响训练 */ }
      logPending = [];
    };
    const persist = (force = false) => {
      if (job.cancelled) return;
      const t = now();
      if (!force && t - lastPersist < 350) {
        if (!persistTimer) {
          persistTimer = setTimeout(() => { persistTimer = null; persist(true); }, 350);
          persistTimer.unref?.();
        }
        return;
      }
      lastPersist = t;
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      state.updatedAt = t;
      try { ensureDir(dir); atomicJson(paths.trainFile, state); } catch (e) { log(`训练状态写入失败：${(e && e.message) || e}`); }
    };
    const onLine = (raw) => {
      if (job.cancelled) return;
      const line = stripAnsi(raw).trim();
      if (!line) return;
      if (/^\s*\d+%\|/.test(line) || /\|.*(it\/s|s\/it)\]?$/.test(line)) {
        const prev = state.logTail[state.logTail.length - 1] || '';
        const prefix = (s) => s.replace(/\d+%\|[^|]*\|/, '').replace(/\d+\/\d+/, '').replace(/\d+\.\d+.*$/, '');
        if (prev && prefix(prev) === prefix(line)) state.logTail[state.logTail.length - 1] = line;
        else { state.logTail.push(line); if (state.logTail.length > 80) state.logTail.shift(); }
      } else {
        state.logTail.push(line);
        if (state.logTail.length > 80) state.logTail.shift();
      }
      logPending.push(line);
      if (logPending.length >= 20) flushLog();
      stepLines.push(line);
      if (stepLines.length > 200) stepLines.shift();
      if (FAIL_LINE_RE.test(line)) stepFail = true;
    };
    job.flushLog = flushLog;
    const markStep = (key, status) => {
      const s = Array.isArray(state.steps) ? state.steps.find((x) => x && x.key === key) : null;
      if (!s) return;
      s.status = status;
      if (status === 'running') s.startedAt = now();
      else s.finishedAt = now();
    };
    const beginStep = (key, msg, percent) => {
      currentStep = key;
      state.step = key;
      markStep(key, 'running');
      state.message = msg;
      if (typeof percent === 'number') state.progress.percent = percent;
      persist(true);
    };
    const failJob = (reason) => {
      if (job.cancelled) return;
      flushLog();
      if (currentStep) {
        const s = Array.isArray(state.steps) ? state.steps.find((x) => x && x.key === currentStep) : null;
        if (s && s.status === 'running') { s.status = 'error'; s.finishedAt = now(); }
      }
      const t = now();
      state.status = 'error';
      state.error = String(reason || '').slice(0, 800);
      state.message = explainTrainError(reason);
      state.finishedAt = t;
      cleanupWork(id, c);
      persist(true);
    };

    try {
      /* 1. 准备数据集：扁平复制 + 时长探测 */
      beginStep('prepare', '正在准备数据集…', 0);
      ensureDir(jobDir);
      ensureDir(logsDir);
      const ds = await finishDataset(scan, join(jobDir, 'dataset'), { audio: deps.audio, ffmpeg, limits: deps.limits });
      if (job.cancelled) return;
      state.dataset = { source: scan.source, files: ds.files, bytes: ds.bytes, estSec: ds.estSec, warnings: ds.warnings };
      state.warnings = [...new Set([...(state.warnings || []), ...ds.warnings])];
      markStep('prepare', 'done');
      state.progress.percent = 5;
      persist(true);

      const cmds = buildCommands({ python, applioDir, jobDir, logsDir, params });
      const checkRes = (res, label) => {
        if (job.cancelled) return '';
        if (res && res.timedOut) return 'timed out（超时）';
        const tail = stepLines.slice(-40).join('\n');
        if (res && Number(res.code) !== 0) {
          return `退出码 ${res.code}${tail ? `：${tail}` : (res.error ? `：${res.error}` : '')}`;
        }
        if (stepFail) return tail || `${label} failed`;
        return '';
      };
      const runCmd = async (idx) => {
        stepLines = [];
        stepFail = false;
        const cmdObj = cmds[idx];
        const res = await runStep(cmdObj.cmd, cmdObj.args, {
          cwd: cmdObj.cwd,
          env: { ...cmdObj.env },
          timeoutMs: cmdObj.timeoutMs,
          signal: job.controller.signal,
          onLine: (l) => {
            onLine(l);
            if (cmdObj.step === 'train') {
              const ep = parseEpoch(stripAnsi(l));
              if (ep) {
                state.progress.epoch = ep.epoch;
                const total = params.epochs || 1;
                const pct = 45 + 50 * Math.min(1, ep.epoch / total);
                state.progress.percent = Math.max(state.progress.percent || 0, Math.min(95, Math.round(pct)));
                const mins = Math.max(0, Math.round((now() - state.startedAt) / 60000));
                state.message = `训练中：epoch ${ep.epoch} / ${total}（约已用 ${mins} 分钟）`;
                persist();
              }
            }
          },
          onSpawn: (child) => {
            if (child && child.pid) {
              job.pid = child.pid;
              state.pid = child.pid;
              persist(true);
            }
          },
          windowsHide: true,
          shell: false,
          platform,
        });
        return res || { code: 0, timedOut: false };
      };

      /* 2. 切片预处理 */
      beginStep('preprocess', '正在切片预处理（把长音频切成 3 秒左右片段）…', 5);
      let res = await runCmd(0);
      if (job.cancelled) return;
      let why = checkRes(res, '切片预处理');
      if (!why) {
        const sliced = listDir(join(expDir, 'sliced_audios')).filter((n) => /\.wav$/i.test(n));
        if (!sliced.length) {
          why = `切片预处理没有产出切片文件（sliced_audios 为空）${stepLines.length ? `：${stepLines.slice(-5).join(' | ')}` : ''}`;
        }
      }
      if (why) return failJob(why);
      markStep('preprocess', 'done');
      state.progress.percent = 20;
      persist(true);

      /* 3. 特征提取 */
      beginStep('extract', '正在提取音高与特征…', 20);
      res = await runCmd(1);
      if (job.cancelled) return;
      why = checkRes(res, '特征提取');
      if (!why) {
        const missing = [];
        const extracted = listDir(join(expDir, 'extracted')).filter((n) => /\.npy$/i.test(n));
        if (!extracted.length) missing.push('extracted/*.npy');
        if (!existsSync(join(expDir, 'config.json'))) missing.push('config.json');
        if (!existsSync(join(expDir, 'filelist.txt'))) missing.push('filelist.txt');
        if (missing.length) why = `特征提取没有产出完整文件（缺 ${missing.join('、')}）`;
      }
      if (why) return failJob(why);
      markStep('extract', 'done');
      state.progress.percent = 45;
      persist(true);

      /* 4. 训练 */
      beginStep('train', '正在训练模型…', 45);
      res = await runCmd(2);
      if (job.cancelled) return;
      why = checkRes(res, '训练');
      let pthHit = null;
      if (!why) {
        pthHit = findBestPth(expDir, voiceId);
        if (!pthHit) {
          why = `训练结束但没有找到可用的模型文件（.pth）${stepLines.length ? `：${stepLines.slice(-5).join(' | ')}` : ''}`;
        }
      }
      if (why) return failJob(why);
      markStep('train', 'done');
      state.progress.percent = 95;
      persist(true);

      /* 5. 索引兜底 + 产物落位 + 清理 */
      beginStep('finalize', '正在生成索引并加入音色库…', 95);
      const indexPath = join(expDir, `${voiceId}.index`);
      let indexOk = existsSync(indexPath);
      if (!indexOk) {
        const ires = await runCmd(3);
        if (job.cancelled) return;
        const iwhy = checkRes(ires, '索引');
        if (iwhy) {
          state.warnings = [...new Set([...(state.warnings || []), WARN_NO_INDEX])];
          log(`索引兜底失败：${iwhy}`);
        }
        indexOk = existsSync(indexPath);
      }
      if (!indexOk && !(state.warnings || []).includes(WARN_NO_INDEX)) {
        state.warnings = [...new Set([...(state.warnings || []), WARN_NO_INDEX])];
      }

      const targetDir = voiceDirOf({ id: 'rvc-applio', engine: 'rvc' }, rootDir, paths);
      ensureDir(targetDir);
      const targetPth = join(targetDir, `${voiceId}.pth`);
      const targetIdx = join(targetDir, `${voiceId}.index`);
      if (existsSync(targetPth) || existsSync(targetIdx)) {
        throw new Error(`已有同名音色「${voiceId}」，请换个名字或先在音色区删除`);
      }
      const rand = randomBytes(4).toString('hex');
      const pthTmp = join(targetDir, `.${voiceId}.pth.tmp-${rand}`);
      try {
        copyFileSync(pthHit.full, pthTmp);
        renameSync(pthTmp, targetPth);
      } catch (e) {
        try { rmSync(pthTmp, { force: true }); } catch { /* 尽力 */ }
        throw e;
      }
      let indexBytes = 0;
      let deliveredIdx = '';
      if (indexOk && existsSync(indexPath)) {
        const idxTmp = join(targetDir, `.${voiceId}.index.tmp-${rand}`);
        try {
          copyFileSync(indexPath, idxTmp);
          renameSync(idxTmp, targetIdx);
          indexBytes = statSync(targetIdx).size;
          deliveredIdx = targetIdx;
        } catch (e) {
          try { rmSync(idxTmp, { force: true }); } catch { /* 尽力 */ }
          log(`索引落位失败：${(e && e.message) || e}`);
          state.warnings = [...new Set([...(state.warnings || []), WARN_NO_INDEX])];
        }
      }
      if (!deliveredIdx && !(state.warnings || []).includes(WARN_NO_INDEX)) {
        state.warnings = [...new Set([...(state.warnings || []), WARN_NO_INDEX])];
      }
      markStep('finalize', 'done');
      state.artifacts = {
        pth: targetPth,
        index: deliveredIdx,
        pthBytes: statSync(targetPth).size,
        indexBytes,
      };
      state.progress.percent = 100;
      state.progress.epoch = state.progress.epoch || params.epochs;
      state.status = 'done';
      state.error = '';
      state.message = `音色「${voiceId}」训练好了，已加入 RVC 音色列表`;
      state.finishedAt = now();
      flushLog();
      cleanupWork(id, c);
      persist(true);
    } catch (e) {
      if (job.cancelled) return;
      failJob((e && e.message) || String(e));
    } finally {
      flushLog();
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      job.done = true;
      if (activeJob === job) activeJob = null;
    }
  }

  /* ------------------------------ start ------------------------------ */
  async function start(payload = {}) {
    const params = normalizeTrainParams(payload, { cpus: deps.cpus });
    const c = getConfig() || {};
    const rootDir = rootOf(c);

    if (activeJob && !activeJob.done && !activeJob.cancelled) {
      const prev = activeJob.state || {};
      return {
        started: true,
        id: prev.id || activeJob.id,
        voiceId: prev.voiceId || activeJob.voiceId,
        message: '已有训练任务在进行中',
        state: prev,
      };
    }
    const prev = readState();
    if (prev && prev.status === 'running') {
      const pid = Number(prev.pid) || 0;
      if (pid && isAlive(pid)) {
        return { started: true, id: prev.id, voiceId: prev.voiceId, message: '已有训练任务在进行中', state: prev };
      }
      status(); // 崩溃恢复：标 error 并清 work
    }

    const targetDir = voiceDirOf({ id: 'rvc-applio', engine: 'rvc' }, rootDir, paths);
    if (existsSync(join(targetDir, `${params.voiceId}.pth`)) || existsSync(join(targetDir, `${params.voiceId}.index`))) {
      throw new Error(`已有同名音色「${params.voiceId}」，请换个名字或先在音色区删除`);
    }

    const pf = await preflight(payload);
    if (!pf.ok) throw new Error(pf.message || '训练环境还没准备好，请先点「一键安装」补齐训练依赖');

    let zipBuf = null;
    if (payload && payload.zipData) {
      const s = String(payload.zipData);
      const b64 = s.includes(',') ? s.slice(s.indexOf(',') + 1) : s;
      zipBuf = Buffer.from(b64, 'base64');
    }
    const scan = scanDataset({ dir: payload && payload.datasetDir, zipBuf, limits: deps.limits });

    const id = `tr-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const t = now();
    const steps = TRAIN_STEPS.map((s) => ({ key: s.key, label: s.label, status: 'pending', startedAt: 0, finishedAt: 0 }));
    const state = {
      id,
      status: 'running',
      voiceId: params.voiceId,
      backend: 'rvc-applio',
      params: {
        sampleRate: params.sampleRate,
        epochs: params.epochs,
        batchSize: params.batchSize,
        saveEvery: params.saveEvery,
        lowVram: params.lowVram,
        cpuCores: params.cpuCores,
      },
      dataset: { source: scan.source, files: scan.files, bytes: scan.bytes, estSec: 0, warnings: scan.warnings || [] },
      step: 'prepare',
      steps,
      progress: { epoch: 0, totalEpoch: params.epochs, percent: 0 },
      pid: 0,
      logTail: [],
      warnings: [...(scan.warnings || [])],
      startedAt: t,
      updatedAt: t,
      finishedAt: 0,
      error: '',
      artifacts: { pth: '', index: '', pthBytes: 0, indexBytes: 0 },
      message: '训练已开始，正在准备数据集…',
    };
    ensureDir(dir);
    ensureDir(paths.trainDir);
    atomicJson(paths.trainFile, state);

    const job = {
      id,
      voiceId: params.voiceId,
      params,
      scan,
      rootDir,
      c,
      state,
      controller: new AbortController(),
      pid: 0,
      cancelled: false,
      done: false,
    };
    activeJob = job;
    Promise.resolve()
      .then(() => runJob(job))
      .catch((e) => {
        log(`训练后台异常：${(e && e.message) || e}`);
        job.done = true;
        if (activeJob === job) activeJob = null;
      });
    return { started: true, id, voiceId: params.voiceId, message: '训练已开始，进度每 2 秒自动刷新' };
  }

  /* ------------------------------ cancel ------------------------------ */
  async function cancel() {
    const st = readState();
    if (!st || st.status !== 'running') return { ok: false, message: '当前没有进行中的训练' };
    const job = activeJob && activeJob.id === st.id ? activeJob : null;
    const pid = (job && job.pid) || Number(st.pid) || 0;
    if (job) {
      job.cancelled = true;
      try { job.controller.abort(); } catch { /* ignore */ }
      try { job.flushLog?.(); } catch { /* ignore */ }
    }
    if (pid) killTree(pid, platform, spawnKill);
    const t = now();
    st.status = 'cancelled';
    st.message = '训练已取消，未生成音色';
    st.error = '';
    st.finishedAt = t;
    st.updatedAt = t;
    if (Array.isArray(st.steps)) {
      for (const s of st.steps) if (s && s.status === 'running') { s.status = 'skipped'; s.finishedAt = t; }
    }
    cleanupWork(st.id, getConfig() || {});
    try { ensureDir(dir); atomicJson(paths.trainFile, st); } catch { /* ignore */ }
    return { ok: true, message: '训练已取消，未生成音色', state: st };
  }

  function dispose() {
    if (activeJob) {
      activeJob.cancelled = true;
      try { activeJob.controller.abort(); } catch { /* ignore */ }
      activeJob = null;
    }
  }

  return { preflight, start, status, cancel, dispose };
}

/** 在实验目录里挑 epoch/step 最大的可用成品 .pth（>1MB 且 PK 或 0x80 开头）。 */
function findBestPth(expDir, voiceId) {
  const names = listDir(expDir);
  const esc = String(voiceId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${esc}_(\\d+)e_(\\d+)s\\.pth$`, 'i');
  const hits = [];
  for (const n of names) {
    const m = n.match(re);
    if (!m) continue;
    const full = join(expDir, n);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.size <= 1024 * 1024) continue;
    let head;
    try { head = readHead(full, 2); } catch { continue; }
    if (!((head[0] === 0x50 && head[1] === 0x4b) || head[0] === 0x80)) continue;
    hits.push({ full, name: n, epoch: Number(m[1]), step: Number(m[2]), size: st.size });
  }
  hits.sort((a, b) => b.epoch - a.epoch || b.step - a.step);
  return hits[0] || null;
}
