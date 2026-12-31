/**
 * 流水线编排（S05 实现）
 * ======================
 * 形状见 lib/CONTRACT.md §(c)：
 *   createPipeline(deps) -> {
 *     status, refreshStatus, request, voices, importModels, deleteVoice,
 *     search, account, resend, dispose
 *   }
 *
 * 编排照 aurabot studio.js process1（MIT，固定 commit c817f1f8…）：
 *   搜歌/下载 → 截取 + 副歌定位 → 分离 → 自动变调 → 换声 → 混音 →
 *   淡入淡出 → SILK → 回传 → 缓存。副歌定位算法（能量包络 + 重复度相关）
 *   在下方内部函数里，不改 CONTRACT；人声分离不在 S03 六模块，这里自己 spawn。
 *
 * 依赖注入：server.mjs 只传 { getConfig, dir }，引擎/音源/音频/音频处理/delivery
 *   在本模块内自己组装。测试可覆盖 deps.* 用 mock 走完整条流水线。
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';

import { atomicJson, ensureDir, pathsOf, readJson } from './store.mjs';
import { listArtifacts as listArtifactsOf, deleteArtifact as deleteArtifactOf, clearArtifacts as clearArtifactsOf } from './artifacts.mjs';
import { launcherDir } from './config.mjs';
import { createQueue, readQueueState } from './queue.mjs';
import { progressOf, queueWithPos } from './progress.mjs';
import { createDelivery, normalizeTarget } from './delivery.mjs';
import { rankCandidates } from './rank.mjs';
import { checkRoot, listDrives, resolveFfmpeg, separatorOk, separatorModelOk } from './envcheck.mjs';
import { nudgeMood } from './hoststate.mjs';
import { cleanDetail } from './studio-errors.mjs';

// S03 六模块 + S04 四引擎（真实实现；deps 可覆盖用于离线测试）
import * as neteaseMod from './netease.mjs';
import * as audioMod from './audio.mjs';
import * as pitchMod from './pitch.mjs';
import * as segmentMod from './segment.mjs';
import applio from './engines/applio.mjs';
import cloud from './engines/cloud.mjs';

const VOCAL_MIN_DB = -50;
const FAIL_NOTICE_GAP = 60_000;

/**
 * 该引擎实际读取音色的目录（S30 起只有 Applio 使用本地音色目录；云端音色由接口决定）。
 * fallback 传 pathsOf(dir)。
 */
export function voiceDirOf(eng, root, fallback) {
  const id = eng && eng.id;
  if (id === 'applio') return join(root, 'models');
  const fb = fallback || {};
  return fb.rvcVoicesDir;
}
// S09：宿主心情是 -1..1 尺度（aurabot 的 +8 是 5..100 尺度，折算约 0.17，取 0.2；宿主单次上限 ±0.5）
const MOOD_NUDGE_DELTA = 0.2;
const NUDGE_TIMEOUT_MS = 5000;
const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024;
const NO_VOCALS_MAX = 500;
const CACHE_MAX = 40;
const DEFAULT_SEPARATOR_MODEL = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt';

/**
 * 缓存上限（S07，照 aurabot pruneCache 语义）：只留最新 max 份 cache/*.silk 及其配对
 * .silk.json，多余的按 mtime 从旧到新删；w-* 工作目录与其它文件不碰；失败静默。
 */
export function pruneCache(cacheDir, max = CACHE_MAX) {
  try {
    if (!cacheDir) return 0;
    const names = readdirSync(cacheDir).filter((n) => n.toLowerCase().endsWith('.silk'));
    const items = [];
    for (const n of names) {
      try { items.push({ name: n, mtime: statSync(join(cacheDir, n)).mtimeMs }); } catch { /* 刚被删 */ }
    }
    items.sort((a, b) => b.mtime - a.mtime);
    const limit = Math.max(0, Number.isFinite(Number(max)) ? Number(max) : CACHE_MAX);
    const excess = items.slice(limit);
    for (const it of excess) {
      try { rmSync(join(cacheDir, it.name), { force: true }); } catch { /* 尽力 */ }
      try { rmSync(join(cacheDir, `${it.name}.json`), { force: true }); } catch { /* 尽力 */ }
    }
    return excess.length;
  } catch {
    return 0;
  }
}

/* ---------------- 副歌定位（迁移自 aurabot studio.js:392-498） ---------------- */

function pcmEnergyEnvelope(pcm, sampleRate = 8000, frameSec = 0.25) {
  if (!pcm || !pcm.length || !(sampleRate > 0) || !(frameSec > 0)) return [];
  const bytes = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const frameSamples = Math.max(1, Math.round(sampleRate * frameSec));
  const totalSamples = Math.floor(bytes.length / 2);
  const out = [];
  for (let start = 0; start + frameSamples <= totalSamples; start += frameSamples) {
    let sum = 0;
    for (let i = 0; i < frameSamples; i++) {
      const v = bytes.readInt16LE((start + i) * 2) / 32768;
      sum += v * v;
    }
    out.push(Math.sqrt(sum / frameSamples));
  }
  return out;
}

function correlation(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 4) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da > n * 1e-8 && db > n * 1e-8 ? num / Math.sqrt(da * db) : 0;
}

/** 从 16-bit 单声道 PCM 估副歌入口秒数；分析不出来返回 null，由调用方回退 30%。 */
function estimateChorusStart(pcm, { sampleRate = 8000, maxSec = 120 } = {}) {
  const frameSec = 0.25;
  const envelope = pcmEnergyEnvelope(pcm, sampleRate, frameSec);
  const totalSec = envelope.length * frameSec;
  if (!(maxSec > 0) || !(totalSec > maxSec)) return null;
  const secCount = Math.floor(totalSec);
  const energy = [];
  for (let s = 0; s < secCount; s++) {
    const a = Math.floor(s / frameSec);
    const b = Math.min(envelope.length, Math.floor((s + 1) / frameSec));
    let sum = 0, n = 0;
    for (let i = a; i < b; i++) { sum += envelope[i]; n++; }
    energy.push(n ? sum / n : 0);
  }
  if (energy.length < 8) return null;
  const smooth = energy.map((_, i) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - 1); j <= Math.min(energy.length - 1, i + 1); j++) { sum += energy[j]; n++; }
    return n ? sum / n : 0;
  });
  const sorted = [...smooth].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
  const med = at(0.5), p90 = at(0.9), maxEnergy = sorted[sorted.length - 1];
  if (!(maxEnergy > 0.005)) return null;
  const threshold = med + (p90 - med) * 0.4;
  const minRun = Math.max(3, Math.min(12, Math.round(maxSec * 0.2)));
  const runs = [];
  let runStart = -1, lastLoud = -1;
  for (let i = 0; i < smooth.length; i++) {
    if (smooth[i] >= threshold) {
      if (runStart < 0) runStart = i;
      else if (i - runStart >= minRun && energy[i] > energy[i - 1] * 1.35) {
        runs.push({ start: runStart, end: i - 1 });
        runStart = i;
      }
      lastLoud = i;
    } else if (runStart >= 0 && i - lastLoud > 2) {
      if (lastLoud - runStart + 1 >= minRun) runs.push({ start: runStart, end: lastLoud });
      runStart = -1;
    }
  }
  if (runStart >= 0 && lastLoud - runStart + 1 >= minRun) runs.push({ start: runStart, end: lastLoud });
  if (!runs.length) return null;
  let best = null;
  for (const run of runs) {
    let sum = 0;
    for (let i = run.start; i <= run.end; i++) sum += smooth[i];
    const avg = sum / (run.end - run.start + 1);
    const margin = run.end - run.start >= 8 ? 2 : 0;
    const len = Math.min(16, run.end - run.start + 1 - margin * 2);
    const patternStart = run.start + margin;
    const pattern = energy.slice(patternStart, patternStart + len);
    let repeat = 0;
    for (let t = 0; t + len <= smooth.length; t += 2) {
      if (t + len > run.start - 2 && t < run.end + 3) continue;
      const c = correlation(pattern, energy.slice(t, t + len));
      if (c > repeat) repeat = c;
    }
    const score = avg * (0.5 + 0.5 * Math.max(0, repeat)) - run.start * 1e-6;
    if (!best || score > best.score) best = { ...run, score };
  }
  const latest = Math.max(0, Math.floor(totalSec - maxSec));
  return Math.max(0, Math.min(best.start, latest));
}

/* ---------------- S14 云端引擎辅助（自定义 HTTP 接口） ---------------- */

const isCloud = (c) => Boolean(c && c.engine === 'cloud');
const cloudMode = (c) => (c && c.cloudMode === 'convert' ? 'convert' : 'cover');
const cloudCfg = (c) => ({
  url: String((c && c.cloudApiUrl) || '').trim(),
  key: String((c && c.cloudApiKey) || '').trim(),
  model: String((c && c.cloudModel) || '').trim(),
});
/** 缓存键只取接口 host+path，绝不把 URL query 里的 key 拼进去。 */
function cloudHostPath(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return `${u.host}${u.pathname}`;
  } catch {
    return raw.replace(/[?#].*$/, '');
  }
}
function scrubSecret(text, key) {
  let s = String(text || '');
  const k = String(key || '').trim();
  if (k) s = s.split(k).join('[已隐藏]');
  return s.replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"']*/gi, '$1[已隐藏]');
}

/* ---------------- 进程 / 分离 / 编码（真实默认实现） ---------------- */

/** 默认外部进程：参数数组、禁 shell、stdout/stderr 逐行喂日志，超时 kill。 */
function defaultRun(cmd, args, { cwd, env, log, onLine, timeoutMs = 20 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, windowsHide: true }); }
    catch (e) { reject(e); return; }
    let tail = '';
    const feed = (buf) => {
      const s = String(buf);
      tail = (tail + s).slice(-4000);
      for (const line of s.split(/\r?\n|\r/)) {
        if (!line.trim()) continue;
        try { onLine?.(line.trim()); log?.(line.trim()); } catch { /* 日志失败不影响主流程 */ }
      }
    };
    child.stdout?.on('data', feed);
    child.stderr?.on('data', feed);
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(tail);
      else reject(new Error(`音频处理失败（退出码 ${code}）`));
    });
  });
}

/**
 * S21：人声分离子进程继承宿主共享 FFmpeg 所在目录的 PATH。
 * 宿主只注入 ROOST_DEPS_DIR（不进 PATH），audio-separator 内部执行 `ffmpeg -version` 会失败；
 * 复用 resolveFfmpeg 语义找到 FFmpeg，把其目录放到 PATH 最前（保留原值、已含则不重复）。
 */
function separatorEnv(env) {
  const sepEnv = { ...process.env, ...(env || {}) };
  const ff = resolveFfmpeg(sepEnv);
  if (!(ff.ok && ff.path)) return sepEnv;
  const ffDir = dirname(ff.path);
  const win = process.platform === 'win32';
  const keys = new Set(Object.keys(sepEnv).filter((k) => /^path$/i.test(k)));
  keys.add('PATH');
  if (win) keys.add('Path');
  for (const key of keys) {
    const orig = typeof sepEnv[key] === 'string' ? sepEnv[key] : '';
    const parts = orig.split(delimiter).filter(Boolean);
    const same = (p) => win ? p.trim().toLowerCase() === ffDir.toLowerCase() : p.trim() === ffDir;
    if (!parts.some(same)) sepEnv[key] = [ffDir, ...parts].join(delimiter);
  }
  return sepEnv;
}

/**
 * S32：解析 audio-separator 可执行文件。显式 cfg/env 优先；否则用环境根 venv 里的
 * `<envRoot>/env/Scripts/audio-separator.exe`（win）或 `.../bin/audio-separator`（posix）——
 * 扩展进程的 PATH 通常不含 venv Scripts，裸名 `audio-separator` 会 ENOENT（试唱失败根因）。
 */
function explicitSeparator(c, env) {
  return (c && c.separatorExe) || (env && env.SONG_COVER_SEPARATOR) || process.env.SONG_COVER_SEPARATOR || '';
}

function envRootOfConfig(c, dir) {
  const root = c && c.envRoot ? String(c.envRoot).trim() : '';
  return root || join(dir, 'env');
}

function safeExists(p) {
  try { return existsSync(p); } catch { return false; }
}

export function separatorExeOf(c, dir, env) {
  const explicit = explicitSeparator(c, env);
  if (explicit) return String(explicit);
  const win = process.platform === 'win32';
  const cand = join(envRootOfConfig(c, dir), 'env', win ? 'Scripts' : 'bin', win ? 'audio-separator.exe' : 'audio-separator');
  return safeExists(cand) ? cand : 'audio-separator';
}

/** 人声分离：spawn audio-separator，产物认 (vocals) / (instrumental) / (other)。 */
export function makeSeparator({ run, cfgOf, dir, env }) {
  return {
    async separate(input, work, cfg) {
      const c = cfg || cfgOf();
      const sepEnv = separatorEnv(env);
      const exe = separatorExeOf(c, dir, env);
      const modelDir = c.separatorModelDir || join(dir, 'separator-models');
      const model = String(c.separatorModel || DEFAULT_SEPARATOR_MODEL);
      const timeoutMs = Math.max(1, Number(c.timeoutMin) || 20) * 60_000;
      ensureDir(modelDir);
      ensureDir(work);
      await run(exe, [input, '--model_filename', model, '--model_file_dir', modelDir, '--output_dir', work, '--output_format', 'WAV'], { timeoutMs, env: sepEnv });
      const files = readdirSync(work);
      const vocals = files.find((f) => /\(vocals\)/i.test(f));
      const inst = files.find((f) => /\(instrumental\)/i.test(f) || /\(other\)/i.test(f));
      if (!vocals || !inst) throw new Error('人声分离没产出文件，请确认分离模型已下载');
      return { vocals: join(work, vocals), inst: join(work, inst) };
    },
  };
}

/** S40：触发消息的被动回复字段（/sing 命令传入；MCP 路径为空）。 */
function passiveFieldsOf(input) {
  return {
    msgId: String(input.msgId || '').trim(),
    receivedAt: Number(input.receivedAt) || 0,
  };
}

/** S40：发送语音时的被动参数——有触发消息就带 msgId/receivedAt，否则让宿主取最近入站。 */
function passiveSendArgs(job) {
  if (job.msgId && Number(job.receivedAt) > 0) return { msgId: job.msgId, receivedAt: Number(job.receivedAt) };
  return { passive: true };
}

/** S40：发送前写任务快照（发送失败也能在面板重发）。 */
function saveJobSnapshot({ jobsDir, job, result, norm, at }) {
  try {
    atomicJson(join(jobsDir, `${job.taskId}.json`), {
      taskId: job.taskId, file: result.file, scene: norm.scene, target: norm.target,
      title: job.title, voice: result.voice, pitch: result.pitch, at,
    });
  } catch { /* 重发记录非必需 */ }
}

function noticeFailed(r, body) {
  if (!r || r.ok === false) return true;
  if (r.status && r.status >= 400) return true;
  return Boolean(body && body.ok === false);
}

async function noticeBody(r) {
  if (!r || typeof r.json !== 'function') return null;
  try { return await r.json(); } catch { return null; }
}

function noticeLogReason(r, body) {
  if (body && body.message) return String(body.message);
  return `宿主返回 HTTP ${r && r.status}`;
}

function errText(e) {
  return String((e && e.message) || e);
}

/**
 * 失败提示：宿主已给凭据时 POST /v1/send 发一句固定中文到原会话。
 * S38：复用 normalizeTarget（群聊 group:<id> / 私聊 openid 都发对）；发送失败写日志，不再静默吞掉。
 */
function makeNotice({ apiUrl, token, fetchImpl, log }) {
  const base = String(apiUrl || '').trim().replace(/\/+$/, '');
  return async (chatId, text) => {
    if (!base || !token) { log(`翻唱失败提示（未送出）：${text}`); return; }
    const norm = normalizeTarget(chatId);
    try {
      const r = await fetchImpl(`${base}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ target: norm.target, scene: norm.scene, text: String(text).slice(0, 500), passive: true }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await noticeBody(r);
      if (noticeFailed(r, body)) log(`翻唱失败提示没送出：${noticeLogReason(r, body)}`);
    } catch (e) { log(`翻唱失败提示没送出：${errText(e)}`); }
  };
}

/* ---------------- 主工厂 ---------------- */

/**
 * S15：本地 RVC 引擎依赖是否装好（仅信息位，不参与 ready/missing）。
 * win 查 <root>/env/Lib/site-packages；其它平台扫 <root>/env/lib/python*。
 */
export function depsInstalled(root) {
  try {
    const envDir = join(root, 'env');
    let sps = [];
    if (process.platform === 'win32') {
      sps = [join(envDir, 'Lib', 'site-packages')];
    } else {
      let entries = [];
      try { entries = readdirSync(join(envDir, 'lib')); } catch { entries = []; }
      sps = entries.filter((n) => n.startsWith('python')).map((n) => join(envDir, 'lib', n, 'site-packages'));
    }
    return sps.some((sp) => existsSync(join(sp, 'torch'))
      && existsSync(join(sp, 'audio_separator'))
      && existsSync(join(sp, 'sklearn')));
  } catch {
    return false;
  }
}

/** S33：status().voices 的单条摘要（带 architecture）。 */
function voiceSummary(v) {
  return { id: v.id, engine: v.engine, backend: v.backend, architecture: v.architecture || '', hasIndex: Boolean(v.hasIndex) };
}

/** S35：按次参数覆盖的校验表（只影响本次任务，不写全局配置）。 */
const OVERRIDE_SPECS = {
  selfVoice: { test: (v) => v === 'female' || v === 'male', msg: '声线只能是 female（女声）或 male（男声）' },
  maxVoiceSec: { test: (v) => Number.isInteger(v) && v >= 30 && v <= 300, msg: '语音条最长要在 30～300 秒之间（整数）' },
  clipStart: { test: (v) => v === 'auto' || v === 'head', msg: '截取位置只能是 auto（副歌附近）或 head（从头开始）' },
  vocalVolume: { test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.2 && v <= 2, msg: '人声音量要在 0.2～2 之间' },
  instVolume: { test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.1 && v <= 2, msg: '伴奏音量要在 0.1～2 之间' },
};

/** 校验并收集按次覆盖参数；未传的键不进结果，非法值返回 { error }。 */
function overridesOf(input) {
  const ov = {};
  for (const [key, spec] of Object.entries(OVERRIDE_SPECS)) {
    const raw = input[key];
    if (raw === undefined || raw === null) continue;
    if (!spec.test(raw)) return { error: spec.msg };
    ov[key] = raw;
  }
  return { overrides: Object.keys(ov).length ? ov : null };
}

/** 请求校验用：返回 { error? , overrides, maxSec }（maxSec 取按次覆盖或配置默认）。 */
function requestOverrides(input, c) {
  const res = overridesOf(input);
  if (res.error) return { error: res.error };
  const ov = res.overrides;
  const maxSec = ov && ov.maxVoiceSec ? ov.maxVoiceSec : Number(c.maxVoiceSec || 120);
  return { overrides: ov, maxSec };
}

/** 把本次任务的覆盖参数记到 job 上（失败历史也能带出用到的音色/音高）。 */
function rememberJob(job, voice, pitch) {
  job.voice = voice ? voice.id : '';
  job.pitchUsed = pitch;
}

function chatIdOfJob(job) { return String((job && job.chatId) || ''); }
function titleOfJob(job) { return String((job && (job.title || job.song)) || ''); }
function durationOfEnc(enc) { const n = Number(enc && enc.durationSec); return Number.isFinite(n) ? n : null; }

export function createPipeline(deps = {}) {
  const getConfig = deps.getConfig || (() => ({}));
  const dir = deps.dir || '';
  const p = pathsOf(dir);
  const log = deps.log || (() => {});
  const now = deps.now || (() => Date.now());
  const env = deps.env || process.env;
  function ffmpegBin() {
    return resolveFfmpeg(env).path || 'ffmpeg';
  }

  const netease = deps.netease || neteaseMod;
  const audio = deps.audio || audioMod;
  const pitchLib = deps.pitch || pitchMod;
  const segment = deps.segment || segmentMod;
  const engines = {
    cloud,
    ...(deps.engines || { 'applio': applio }),
  };
  const run = deps.run || deps.runProc || defaultRun;
  const fetchImpl = deps.fetch || deps.fetchImpl || ((...a) => fetch(...a));
  const apiUrl = deps.apiUrl ?? process.env.ROOST_API_URL ?? '';
  const token = deps.token ?? process.env.ROOST_API_TOKEN ?? '';
  const delivery = deps.delivery || createDelivery({ apiUrl, token, dataDir: dir });
  const separator = deps.separator || makeSeparator({ run, cfgOf: getConfig, dir, env });
  const onNotice = deps.onNotice || makeNotice({ apiUrl, token, fetchImpl, log });

  async function nudgeAfterSong(job) {
    try {
      const title = String(job.title || job.song || '这首歌');
      const reason = `唱完了「${title}」`.slice(0, 60);
      const r = await nudgeMood({
        apiUrl, token, delta: MOOD_NUDGE_DELTA, reason,
        fetchImpl, timeoutMs: NUDGE_TIMEOUT_MS,
      });
      if (!r.ok) log(`唱完没调成心情：${r.why || '未知原因'}`);
    } catch (e) {
      log(`唱完没调成心情：${(e && e.message) || String(e)}`);
    }
  }

  let history = readJson(p.historyFile, []) || [];
  if (!Array.isArray(history)) history = [];
  const failNoticed = new Map();
  let disposed = false;

  const queue = deps.queue || createQueue({
    max: 5, dataDir: dir, log,
    keepWork: Boolean(getConfig().keepWork),
    onDone() { /* history 已在 run 内落盘 */ },
  });

  /**
   * S14：cloudApiKey 是 secret 字段（不进 DEFAULTS）；lib/config.mjs 只合入 neteaseCookie，
   * 这里在缺失时补读宿主 secrets 文件（安装后）或环境变量，保证 MCP 与面板两条路都能拿到。
   */
  function cloudSecretFromEnvOrDisk() {
    try {
      const file = join(launcherDir(env), 'secrets', 'song-cover.config.json');
      if (existsSync(file)) {
        const o = JSON.parse(readFileSync(file, 'utf8'));
        if (o && typeof o.cloudApiKey === 'string') return o.cloudApiKey;
      }
    } catch { /* 读不到当空 */ }
    return String((env && env.ROOST_EXT_SECRET_CLOUDAPIKEY) || '');
  }
  function cfg() {
    const c = getConfig() || {};
    if (c.cloudApiKey !== undefined) return c;
    return { ...c, cloudApiKey: cloudSecretFromEnvOrDisk() };
  }
  function rootOf(c) { return String(c.envRoot || '').trim() || p.envDir; }
  function pickEngine(c) {
    if (c.engine === 'cloud') return engines.cloud;
    return engines['applio'];
  }
  /** 该引擎实际读取音色的目录（S11；S12 起复用模块级导出 voiceDirOf，行为不变）。 */
  function voiceDirOfLocal(eng, root) {
    return voiceDirOf(eng, root, p);
  }
  function currentVoice(c, eng) {
    const list = eng.voices(rootOf(c)) || [];
    const wanted = c.rvcVoice;
    return list.find((v) => v.id === wanted) || list[0] || null;
  }
  /** 从磁盘读最新历史（多进程共享 history.json；删除/清空后不被旧内存覆盖）。 */
  function readHistoryFromDisk() {
    const h = readJson(p.historyFile, []);
    return Array.isArray(h) ? h : [];
  }
  function writeHistory(list) {
    history = list.slice(0, 20);
    try { atomicJson(p.historyFile, history); } catch (e) { log(`历史落盘失败：${(e && e.message) || String(e)}`); }
  }
  function pushHistory(row) {
    writeHistory([{ at: now(), ...row }, ...readHistoryFromDisk()]);
  }
  /** S39：删除一条历史任务记录（按 taskId）；返回 { ok, removed }。 */
  function deleteHistory(taskId) {
    const id = String(taskId || '').trim();
    if (!id) return { ok: false, removed: 0, message: '要删除的任务 id 不能为空' };
    const disk = readHistoryFromDisk();
    const next = disk.filter((h) => !(h && String(h.taskId || '') === id));
    const removed = disk.length - next.length;
    if (removed) writeHistory(next);
    return { ok: true, removed, message: removed ? '已删除任务记录' : '没找到这个任务记录' };
  }
  /** S39：清空全部历史任务记录（不动产物缓存）。 */
  function clearHistory() {
    const removed = readHistoryFromDisk().length;
    writeHistory([]);
    return { ok: true, removed, message: removed ? `已清空 ${removed} 条历史记录` : '没有历史记录' };
  }
  function cacheKey(eng, songKey, voiceId, auto, c, clip) {
    const pitchPart = auto ? `auto:${c.selfVoice === 'male' ? 'male' : 'female'}` : String(c.pitch || 0);
    // S14：仅云端把 cloudMode 与接口 host+path（不含 key/query）纳入缓存键；非云端键不变
    const cloudParts = c.engine === 'cloud'
      ? ['cloud', cloudMode(c), cloudHostPath(c.cloudApiUrl)]
      : [];
    // S33：缓存键升到 v2（截取改 44.1 kHz 立体声 + f0 改 auto）；S35：按次音量覆盖进缓存键（v3）；
    // S41：质量实验参数（indexRate/protect/f0Autotune/mixClean）进缓存键（v4），改设置后旧成品不命中
    return createHash('md5').update([
      'v4', eng.id, eng.engine || eng.id, String(songKey), String(voiceId || ''), pitchPart,
      ...cloudParts,
      ...segment.clipCacheParts(clip || null, c),
      String(c.vocalVolume ?? 1), String(c.instVolume ?? 0.8),
      String(c.indexRate ?? 0), String(c.protect ?? 0.33), Boolean(c.f0Autotune), c.mixClean !== false,
      ...(c.acapella ? ['acapella'] : []),
    ].join('|')).digest('hex').slice(0, 16);
  }

  /** S35：把本次任务的按次覆盖参数叠到配置副本上（不写回全局配置）。 */
  function cfgForJob(job) {
    const base = cfg();
    const ov = job && job.overrides;
    return ov ? { ...base, ...ov } : base;
  }

  /** S35：队列视图——本进程内存队列优先，否则读落盘的 jobs/state.json；附进度/耗时/排队位次。 */
  function queueView(st) {
    // S36：落盘快照过残留判定（写入进程已退出 / 旧快照超时则忽略），避免崩溃后一直显示「还在跑」
    const diskOpts = deps.isAlive ? { now, isAlive: deps.isAlive } : { now };
    const disk = readQueueState(join(p.jobsDir, 'state.json'), diskOpts);
    const cur = st.current || disk.current || null;
    const ownQueue = Array.isArray(st.queue) && st.queue.length ? st.queue : null;
    const queue = ownQueue || disk.queue || [];
    return { current: progressOf(cur, now()), queue: queueWithPos(queue) };
  }

  /* ---------------- 无人声记忆（S07：<dataDir>/no-vocals.json，上限 500 条） ---------------- */
  function noVocalsFile() { return join(dir, 'no-vocals.json'); }
  function readNoVocals() {
    try {
      const v = readJson(noVocalsFile(), []);
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }
  function markNoVocals(id) {
    const sid = String(id ?? '').trim();
    if (!sid) return;
    try {
      const ids = readNoVocals();
      if (ids.includes(sid)) return;
      ensureDir(dir);
      atomicJson(noVocalsFile(), [...ids, sid].slice(-NO_VOCALS_MAX));
    } catch (e) {
      log(`无人声记录落盘失败：${(e && e.message) || String(e)}`);
    }
  }

  async function candidatesOf(job, c) {
    if (job.file) return [{ id: 'file', name: basename(String(job.file)), artists: '', local: String(job.file) }];
    if (job.songId) {
      if (readNoVocals().includes(String(job.songId))) {
        throw new Error('这首没有人声（像是纯音乐或伴奏版），换一首吧');
      }
      const u = await netease.songUrl(job.songId, { cookie: c.neteaseCookie });
      if (!u.url || u.trial) throw new Error('这首歌下载不了（要会员或有版权限制）');
      return [{ id: String(job.songId), name: String(job.song || ''), artists: '', url: u.url }];
    }
    const found = await netease.searchSongs(job.song, { cookie: c.neteaseCookie, limit: 10 }) || [];
    if (!found.length) throw new Error(`网易云上没搜到「${job.song}」`);
    const known = new Set(readNoVocals());
    const ranked = rankCandidates(found, job.song);
    const remaining = ranked.filter((s) => !known.has(String(s.id)));
    if (!remaining.length) throw new Error(`搜到的「${job.song}」都是没有人声的版本`);
    const list = [];
    for (const s of remaining) {
      try {
        const u = await netease.songUrl(s.id, { cookie: c.neteaseCookie });
        if (u.url && !u.trial) list.push({ ...s, url: u.url });
      } catch { /* 这一版拿不到地址就跳下一版 */ }
    }
    if (!list.length) throw new Error(`「${job.song}」要会员或版权限制，下不到完整音频`);
    return list;
  }

  async function downloadSong(cand, work) {
    if (cand.local) return { file: cand.local, songKey: `local:${basename(cand.local)}`, title: `本地：${basename(cand.local)}` };
    const r = await fetchImpl(cand.url, { signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`下载失败（HTTP ${r.status || ''}）`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD_BYTES) throw new Error('歌太大了，换一首短一点的');
    const file = join(work, 'song.mp3');
    writeFileSync(file, buf);
    return { file, songKey: String(cand.id), title: cand.artists ? `${cand.name} - ${cand.artists}` : cand.name };
  }

  async function cutSong(file, work, c, ctx) {
    const dur = Number(await audio.probeDuration(file, ffmpegBin())) || 0;
    let chorusStart = null;
    if (dur > Number(c.maxVoiceSec || 120) && c.clipStart !== 'head') {
      try {
        const pcm = await audio.readPcm(file, 8000, ffmpegBin());
        if (pcm) chorusStart = estimateChorusStart(pcm, { sampleRate: 8000, maxSec: Number(c.maxVoiceSec || 120) });
      } catch { /* 分析失败回退 clipWindow 默认位置 */ }
    }
    const w = segment.clipWindow(dur, Number(c.maxVoiceSec || 120), c.clipStart, chorusStart);
    const clip = dur > (w.length || 0) + 0.5 ? w : null;
    if (!clip) return { file, cut: false, length: dur, clip: null };
    const part = join(work, 'part.wav');
    const timeoutMs = Math.max(1, Number(c.timeoutMin) || 20) * 60_000;
    // S33：对齐 aurabot 的截取参数——44.1 kHz、保留原声道，且 -ss/-t 放在 -i 前（快速定位）。
    // 之前降成 16 kHz 单声道，分离和换声都拿不到高频，成品发闷发糊。
    await run(ffmpegBin(), ['-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(clip.start), '-t', String(clip.length), '-i', file, '-ar', '44100', part], { log, timeoutMs });
    ctx?.setStage?.('截取要唱的那一段');
    return { file: part, cut: true, length: clip.length, clip };
  }

  /** 一次制作尝试；无人声时由外层换下一版。 */
  async function produceOnce(job, cand, ctx) {
    const c = cfgForJob(job);
    const eng = pickEngine(c);
    const root = rootOf(c);
    const cloudOn = isCloud(c);
    const mode = cloudMode(c);
    const work = join(p.cacheDir, `w-${job.taskId}-${randomUUID().slice(0, 8)}`);
    ensureDir(work);
    job.workDir = work;

    ctx?.setStage?.('下载歌曲');
    const song = await downloadSong(cand, work);
    job.title = song.title;
    job.songKey = song.songKey;

    let voice;
    if (cloudOn) {
      // 云端不要求本地音色：cloudModel 即音色/模型名（缓存 meta 写 voice: model）
      const model = cloudCfg(c).model;
      if (!model) throw new Error('云端模型/音色名还没填：请在面板「云端接口」里填写并保存');
      voice = { id: model, engine: 'cloud' };
    } else {
      voice = currentVoice(c, eng);
      if (!voice && !String(c.voiceFile || '')) throw new Error('还没有可用的音色模型，请在面板导入你有权使用的音色');
    }
    const manual = Number.isFinite(Number(job.pitch));
    const auto = !manual && c.autoPitch !== false;
    // cover 模式不支持自动变调：按手动/配置默认 pitch 计算缓存键与元数据
    const effectiveAuto = auto && !(cloudOn && mode === 'cover');
    let pitch = manual ? Math.max(-24, Math.min(24, Math.round(Number(job.pitch)))) : (Number(c.pitch) || 0);
    rememberJob(job, voice, pitch);
    const key = cacheKey(eng, song.songKey, voice && voice.id, effectiveAuto, c, job.clip);
    const cached = join(p.cacheDir, `${key}.silk`);
    if (existsSync(cached)) {
      ctx?.setStage?.('命中缓存');
      try {
        const meta = readJson(cached + '.json', {});
        if (Number.isFinite(meta.pitch)) pitch = meta.pitch;
      } catch { /* 缓存元数据坏了不影响复用成品 */ }
      return { file: cached, voice: voice && voice.id, pitch, cached: true, dir: work };
    }

    const part = await cutSong(song.file, work, c, ctx);
    const timeoutMs = Math.max(1, Number(c.timeoutMin) || 20) * 60_000;
    let finalFile;
    if (cloudOn && mode === 'cover') {
      // S14：整首翻唱（cover）跳过本地分离 / 无人声判定 / 自动变调 / 混音，云端直接返回成品
      ctx?.setStage?.('上传云端翻唱');
      const cloudOut = join(work, 'cloud.wav');
      const returned = await eng.convert({
        input: part.file, output: cloudOut, voice: null, pitch, root, log,
        timeoutMin: c.timeoutMin, cfg: c, fetchImpl,
      });
      finalFile = typeof returned === 'string' && returned ? returned : cloudOut;
      if (!existsSync(finalFile) && existsSync(cloudOut)) finalFile = cloudOut;
      if (part.cut) {
        ctx?.setStage?.('淡入淡出');
        const faded = join(work, 'voice.wav');
        await run(ffmpegBin(), ['-y', '-hide_banner', '-loglevel', 'error', '-i', finalFile,
          '-af', audio.fadeArgs(part.length), '-b:a', '128k', faded], { log, timeoutMs });
        finalFile = faded;
      }
    } else {
      ctx?.setStage?.('分离人声和伴奏');
      const sep = await separator.separate(part.file, join(work, 'sep'), c);
      const vol = Number(await audio.meanVolume(sep.vocals, ffmpegBin()));
      if (vol < VOCAL_MIN_DB) {
        try { rmSync(work, { recursive: true, force: true }); } catch { /* 已清理 */ }
        return { noVocal: true, vol, songKey: song.songKey };
      }

      if (auto) {
        ctx?.setStage?.('听原唱定变调');
        try {
          const pcm = await audio.readPcm(sep.vocals, 8000, ffmpegBin());
          const f0 = audio.medianF0(pcm, 8000);
          const shift = pitchLib.autoShift(f0, c.selfVoice === 'male' ? 'male' : 'female');
          if (shift !== null && shift !== undefined) pitch = shift;
        } catch { /* 定调失败用配置默认变调 */ }
      }

      job.pitchUsed = pitch;
      ctx?.setStage?.('换成她的声音');
      const converted = join(work, 'converted.wav');
      await eng.convert({
        input: sep.vocals, output: converted, voice, pitch, root, log, timeoutMin: c.timeoutMin, cfg: c,
        ...(cloudOn ? { fetchImpl } : {}),
      });

      ctx?.setStage?.('混音');
      const mixed = join(work, 'mixed.wav');
      const mixArgs = audio.mixArgs({
        vocals: converted,
        inst: job.acapella ? null : sep.inst,
        vol: Number(c.vocalVolume) || 1,
        iv: Number(c.instVolume) || 0.8,
        clean: c.mixClean !== false,
        out: mixed,
      });
      await run(ffmpegBin(), mixArgs, { log, timeoutMs });

      finalFile = mixed;
      if (part.cut) {
        ctx?.setStage?.('淡入淡出');
        const faded = join(work, 'voice.wav');
        await run(ffmpegBin(), ['-y', '-hide_banner', '-loglevel', 'error', '-i', mixed,
          '-af', audio.fadeArgs(part.length), '-b:a', '128k', faded], { log, timeoutMs });
        finalFile = faded;
      }
    }

    ctx?.setStage?.('编码语音条');
    const wavBuf = existsSync(finalFile) ? readFileSync(finalFile) : Buffer.from('offline-mock');
    const enc = await audio.encodeSilk(wavBuf);
    ensureDir(p.cacheDir);
    writeFileSync(cached, enc.silk || Buffer.alloc(0));
    try {
      atomicJson(cached + '.json', {
        pitch, auto: effectiveAuto, voice: voice && voice.id, at: now(),
        title: titleOfJob(job), chatId: chatIdOfJob(job), durationSec: durationOfEnc(enc),
      });
    } catch { /* 元数据非必需 */ }
    try { pruneCache(p.cacheDir, CACHE_MAX); } catch { /* 清理失败不影响出歌 */ }
    return { file: cached, voice: voice && voice.id, pitch, cached: false, dir: work };
  }

  async function produce(job, ctx) {
    const c = cfg();
    const candidates = await candidatesOf(job, c);
    const skip = new Set(job.skip || []);
    const tried = [];
    let noVocalCount = 0;
    for (const cand of candidates) {
      if (tried.length >= 3) break;
      if (skip.has(String(cand.id))) continue;
      tried.push(cand.id);
      try {
        const r = await produceOnce(job, cand, ctx);
        if (r.noVocal) {
          noVocalCount++;
          skip.add(String(cand.id));
          markNoVocals(cand.id);
          ctx?.setStage?.('换一版重下');
          continue;
        }
        return r;
      } catch (e) {
        // 下载/版权类错误换下一版；其它（缺音色/换声失败）直接抛出
        if (/会员|版权|下载|HTTP/.test((e && e.message) || '')) { skip.add(String(cand.id)); continue; }
        throw e;
      }
    }
    if (noVocalCount) throw new Error(`搜到的几版都没有人声（像纯音乐或伴奏），换个说法试试（比如带上歌手名）`);
    throw new Error('这几版都做不出来，请换一首或检查面板里的音色与环境设置');
  }

  /** S38：失败提示固定短句直接发回原会话（对齐 aurabot：不依赖模型，llm.text 挂了也能通知到）。 */
  function noticeFail(job, why) {
    const t = now();
    for (const [id, item] of failNoticed) if (t - item.at >= FAIL_NOTICE_GAP) failNoticed.delete(id);
    const key = String(job.chatId || '');
    const last = failNoticed.get(key);
    if (last && t - last.at < FAIL_NOTICE_GAP) return;
    failNoticed.set(key, { at: t, why });
    const title = String(job.title || job.song || '这首歌');
    Promise.resolve()
      .then(() => onNotice(job.chatId, `「${title}」：${why}`))
      .catch(() => {});
  }

  function explain(e) {
    const msg = (e && e.message) || String(e || '');
    const eng = pickEngine(cfg());
    try { return eng.explainError ? eng.explainError(msg) : msg; } catch { return msg; }
  }

  /** S32：任务日志落盘到 <dataDir>/logs/job-<taskId>.log（只追加，失败时记录阶段与原始错误）。 */
  function writeJobLog(taskId, lines) {
    try {
      const logsDir = join(dir, 'logs');
      ensureDir(logsDir);
      const safe = String(taskId || 'x').replace(/[^\w.-]/g, '_');
      appendFileSync(join(logsDir, `job-${safe}.log`), lines.map((x) => `[${new Date().toISOString()}] ${x}`).join('\n') + '\n');
    } catch { /* 日志失败不影响任务 */ }
  }

  function finishSuccess(job, result, startedAt) {
    pushHistory({
      taskId: job.taskId, title: job.title, chatId: chatIdOfJob(job),
      voice: result.voice, pitch: result.pitch,
      ok: true, cached: Boolean(result.cached), message: result.cached ? '用了缓存，已发语音' : '做好了，已发语音', stage: '完成',
    });
    writeJobLog(job.taskId, [
      `翻唱完成：${titleOfJob(job)}`,
      `来源会话：${chatIdOfJob(job)}`,
      `voice=${result.voice || ''} pitch=${result.pitch ?? ''} cached=${Boolean(result.cached)} 用时=${Math.round((now() - startedAt) / 1000)}s`,
    ]);
  }

  function finishFailure(job, e, lastStage) {
    const raw = String((e && e.message) || e || '');
    const why = explain(e);
    const detail = cleanDetail(raw);
    pushHistory({
      taskId: job.taskId, title: titleOfJob(job), chatId: chatIdOfJob(job), ok: false, message: why, stage: lastStage, detail,
      voice: job.voice || null, pitch: Number.isFinite(job.pitchUsed) ? job.pitchUsed : null, cached: false,
    });
    writeJobLog(job.taskId, [
      `翻唱失败：${titleOfJob(job)}`,
      `来源会话：${chatIdOfJob(job)}`,
      `阶段：${lastStage}`,
      `原始错误：${raw.slice(0, 2000)}`,
    ]);
    noticeFail(job, why);
    return { ok: false, message: why };
  }

  function makeRun(job) {
    return async (ctx) => {
      let lastStage = '排队';
      const setStage = (s) => {
        lastStage = String(s);
        try { ctx?.setStage?.(s); } catch { /* 忽略 */ }
      };
      const wrapped = { ...(ctx || {}), setStage };
      const startedAt = now();
      try {
        setStage('排队');
        const result = await produce(job, wrapped);
        const norm = normalizeTarget(job.chatId);
        saveJobSnapshot({ jobsDir: p.jobsDir, job, result, norm, at: now() });
        setStage('发送');
        const sent = await delivery.sendVoice({ file: result.file, scene: norm.scene, target: norm.target, ...passiveSendArgs(job) });
        if (sent && sent.dryRun === true) {
          pushHistory({ taskId: job.taskId, title: job.title, chatId: chatIdOfJob(job), ok: false, message: '已制作但没有实际送达（试运行或总开关关着）', stage: '发送' });
          return { ok: false, message: '试运行，未实际送达', dryRun: true };
        }
        if (!sent || sent.ok !== true) throw new Error((sent && sent.message) || '语音发送失败，请稍后重试');
        finishSuccess(job, result, startedAt);
        await nudgeAfterSong(job);
        return { ok: true, taskId: job.taskId };
      } catch (e) {
        return finishFailure(job, e, lastStage);
      }
    };
  }

  /** S14：云端引擎 status 分支（cover 只需 cloud+ffmpeg；convert 还需 python+separator+separatorModel）。 */
  function cloudStatus(c, st, ffInfo) {
    const cc = cloudCfg(c);
    const cloudOk = Boolean(cc.url);
    const mode = cloudMode(c);
    const ffOk = ffInfo.ok;
    const root = rootOf(c);
    const missing = [];
    let parts;
    let ready;
    let message;
    if (mode === 'cover') {
      parts = { cloud: cloudOk, ffmpeg: ffOk };
      if (!cloudOk) missing.push('云端接口');
      if (!ffOk) missing.push('FFmpeg');
      ready = cloudOk && ffOk;
      if (!cloudOk) message = '云端接口还没配置：请在面板「环境与安装 → 云端接口」填好地址并保存';
      else if (!ffOk) message = `翻唱环境还没装好：还差 ${missing.join(' / ')}`;
      else message = '可以点歌了（云端 · 整首翻唱）';
    } else {
      let py = false;
      try { py = Boolean(applio.probe(root).parts.python); } catch { py = false; }
      const separator = separatorOk(root);
      const separatorModel = separatorModelOk(dir, String(c.separatorModel || DEFAULT_SEPARATOR_MODEL));
      parts = { cloud: cloudOk, ffmpeg: ffOk, python: py, separator, separatorModel };
      if (!cloudOk) missing.push('云端接口');
      if (!ffOk) missing.push('FFmpeg');
      if (!py) missing.push('Python 环境');
      if (!separator) missing.push('人声分离');
      if (!separatorModel) missing.push('分离模型');
      ready = cloudOk && ffOk && py && separator && separatorModel;
      if (!cloudOk) message = '云端接口还没配置：请在面板「环境与安装 → 云端接口」填好地址并保存';
      else if (missing.length) message = `仅换声模式需要本地 Python 与人声分离环境，请先点『一键安装』或改用整首翻唱模式（还差 ${missing.join(' / ')}）`;
      else message = '可以点歌了（云端 · 仅换声）';
    }
    return {
      ready,
      enabled: c.enabled !== false,
      engine: 'cloud',
      parts,
      missing,
      ffmpegSource: ffInfo.source,
      ffmpegPath: ffInfo.path || '',
      envRoot: root,
      rootCheck: checkRoot(String(c.envRoot || '').trim()),
      drives: listDrives(),
      voices: [],
      ...queueView(st),
      history: history.slice(0, 10),
      message,
    };
  }

  function status() {
    const c = cfg();
    const eng = pickEngine(c);
    const root = rootOf(c);
    const st = queue.status();
    const ffInfo = resolveFfmpeg(env);
    if (isCloud(c)) return cloudStatus(c, st, ffInfo);
    let probe = { ready: false, parts: {}, message: '' };
    try { probe = eng.probe(root) || probe; } catch (e) { probe = { ready: false, parts: {}, message: (e && e.message) || String(e) }; }
    let voices = [];
    try { voices = eng.voices(root) || []; } catch { /* 音色目录不存在当空 */ }
    const model = String(c.separatorModel || DEFAULT_SEPARATOR_MODEL);
    const ffmpeg = ffInfo.ok;
    const separator = separatorOk(root);
    const separatorModel = separatorModelOk(dir, model);
    const parts = { ...(probe.parts || {}), ffmpeg, separator, separatorModel };
    if (eng.id === 'applio') parts.deps = depsInstalled(root);
    const missing = [];
    if (!ffmpeg) missing.push('FFmpeg');
    if (!separator) missing.push('人声分离');
    if (!separatorModel) missing.push('分离模型');
    const ready = Boolean(probe.ready) && ffmpeg && separator && separatorModel;
    let message;
    if (!probe.ready) message = probe.message || '翻唱环境还没装好，请在面板点「一键安装」';
    else if (missing.length) message = `翻唱环境还没装好：还差 ${missing.join(' / ')}`;
    else message = '可以点歌了';
    return {
      ready,
      enabled: c.enabled !== false,
      engine: eng.id || c.engine,
      parts,
      ffmpegSource: ffInfo.source,
      ffmpegPath: ffInfo.path || '',
      envRoot: root,
      rootCheck: checkRoot(String(c.envRoot || '').trim()),
      drives: listDrives(),
      voices: voices.map(voiceSummary),
      ...queueView(st),
      history: history.slice(0, 10),
      message,
    };
  }

  /**
   * 单段音频换声（S07 接线；CONTRACT 既有方法签名不动，新增方法）：
   * { input, voice?, pitch?, engine? } -> { ok, output?, voice?, pitch?, message? }，不抛错。
   */
  async function convertVoice(input = {}) {
    const c0 = cfg();
    let eng = pickEngine(c0);
    try {
      const a = input && typeof input === 'object' ? input : {};
      const inputPath = String(a.input ?? '').trim();
      if (!inputPath || !existsSync(inputPath)) return { ok: false, message: '要换声的音频文件不存在' };
      const c = { ...c0 };
      if (a.engine === 'rvc' || a.engine === 'cloud') c.engine = a.engine;
      eng = pickEngine(c);
      const root = rootOf(c);
      if (isCloud(c)) {
        // S14：云端换声（task 固定 convert），不要求本地音色；缺 url/model 返回中文不抛错
        const cc = cloudCfg(c);
        if (!cc.url) return { ok: false, message: '云端接口还没配置：请在面板「环境与安装 → 云端接口」填好地址并保存' };
        if (!cc.model) return { ok: false, message: '云端模型/音色名还没填：请在面板「云端接口」里填写并保存' };
        const cloudPitch = Number.isInteger(a.pitch)
          ? Math.max(-24, Math.min(24, a.pitch))
          : (Number(c.pitch) || 0);
        ensureDir(p.cacheDir);
        const cloudOutput = join(p.cacheDir, `convert-${randomUUID().slice(0, 8)}.wav`);
        const returned = await eng.convert({
          input: inputPath, output: cloudOutput, voice: { id: cc.model }, pitch: cloudPitch, root, log,
          timeoutMin: c.timeoutMin, cfg: { ...c, cloudMode: 'convert' }, fetchImpl,
        });
        const outFile = typeof returned === 'string' && returned && existsSync(returned) ? returned : cloudOutput;
        if (!existsSync(outFile)) return { ok: false, message: '云端换声没有产出文件，请查看本机日志' };
        return { ok: true, output: outFile, voice: cc.model, pitch: cloudPitch };
      }
      let list = [];
      try { list = eng.voices(root) || []; } catch { list = []; }
      let voice = null;
      if (a.voice !== undefined && a.voice !== null && String(a.voice).trim() !== '') {
        const wanted = String(a.voice).trim();
        voice = list.find((v) => v.id === wanted) || null;
        if (!voice) return { ok: false, message: `没有这个音色：${wanted}（先在面板导入音色模型）` };
      } else {
        voice = currentVoice(c, eng);
        if (!voice) return { ok: false, message: '还没有可用的音色模型，请在面板导入你有权使用的音色' };
      }
      const pitch = Number.isInteger(a.pitch)
        ? Math.max(-24, Math.min(24, a.pitch))
        : (Number(c.pitch) || 0);
      ensureDir(p.cacheDir);
      const output = join(p.cacheDir, `convert-${randomUUID().slice(0, 8)}.wav`);
      await eng.convert({ input: inputPath, output, voice, pitch, root, log, timeoutMin: c.timeoutMin });
      if (!existsSync(output)) return { ok: false, message: '换声没有产出文件，请查看本机日志' };
      return { ok: true, output, voice: voice.id, pitch };
    } catch (e) {
      const msg = (e && e.message) || String(e);
      let human = msg;
      try { human = eng.explainError ? eng.explainError(msg) : msg; } catch { human = msg; }
      return { ok: false, message: human };
    }
  }

  async function refreshStatus() {
    return status();
  }

  /**
   * S14：面板「测试连接」。HEAD 请求只探地址可达（405/404/403 也算可达）；不泄露 key。
   * 空地址 / 非 http(s) / 连不上 / HTTP 5xx 返回 { ok:false, message }；其余 { ok:true, status, message }。
   */
  async function testCloud() {
    const c = cfg();
    const cc = cloudCfg(c);
    if (!cc.url) return { ok: false, message: '还没填云端接口地址' };
    if (!/^https?:\/\//i.test(cc.url)) return { ok: false, message: '接口地址要以 http:// 或 https:// 开头' };
    const modelNote = cc.model ? '' : '；别忘了填云端模型/音色名';
    let res;
    try {
      const headers = cc.key ? { Authorization: 'Bearer ' + cc.key } : {};
      res = await fetchImpl(cc.url, { method: 'HEAD', headers, signal: AbortSignal.timeout(8000) });
    } catch (e) {
      const raw = scrubSecret(String((e && e.message) || e || ''), cc.key).slice(0, 120);
      return { ok: false, message: '连不上云端接口：' + (raw || '网络错误') };
    }
    const status = Number(res && res.status) || 0;
    if (status >= 500) return { ok: false, status, message: '云端接口返回 HTTP ' + status + '，请检查服务状态' + modelNote };
    if (status > 0) return { ok: true, status, message: '地址可达（HTTP ' + status + '）；保存后点试唱验证实际调用' + modelNote };
    return { ok: false, message: '连不上云端接口：没有拿到 HTTP 状态' + modelNote };
  }

  async function request(input = {}, permitted = () => true) {
    try {
      if (permitted === false || (typeof permitted === 'function' && !permitted(input))) {
        return { ok: false, message: '没有点歌权限，这次没接下' };
      }
      const chatId = String(input.chatId || '').trim();
      if (!chatId) return { ok: false, message: '缺少 chatId：翻唱做好后要发回这个会话，请从当前聊天重新点歌' };
      const c = cfg();
      if (c.enabled === false) return { ok: false, message: '点歌已关闭（可在面板打开「开放点歌」）' };
      const eng = pickEngine(c);
      let probe;
      try { probe = eng.probe(rootOf(c)); } catch (e) { probe = { ready: false, message: (e && e.message) || String(e) }; }
      if (!probe || !probe.ready) return { ok: false, message: `翻唱环境还没装好：${(probe && probe.message) || '请先点「一键安装」'}` };
      if (!input.song && !input.songId && !input.file) return { ok: false, message: '要说唱哪首歌（歌名或搜索结果 id）' };
      const extra = requestOverrides(input, c);
      if (extra.error) return { ok: false, message: `点歌参数不对：${extra.error}` };
      const v = segment.validateSongClip({ startSec: input.startSec, durationSec: input.durationSec }, extra.maxSec);
      if (!v.ok) return { ok: false, message: v.message };
      if (queue.length() >= 5) return { ok: false, message: '排队的歌太多了，等会儿再点' };

      const taskId = `s${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
      const job = {
        taskId, song: input.song, songId: input.songId, file: input.file,
        chatId, pitch: input.pitch, acapella: Boolean(input.acapella),
        clip: v.clip, title: input.song || basename(String(input.file || '')),
        overrides: extra.overrides,
        ...passiveFieldsOf(input),
      };
      const q = queue.push({
        taskId, title: job.title, chatId, run: makeRun(job),
        workDir: join(p.cacheDir, `w-${taskId}`),
      });
      if (!q.ok) return q;
      const ahead = queue.length();
      return {
        ok: true, taskId,
        message: `已接下「${job.title}」${ahead ? `，前面还有 ${ahead} 首` : ''}。做好会发语音到这个会话，稍等一下。`,
      };
    } catch (e) {
      return { ok: false, message: `点歌没接下：${(e && e.message) || String(e)}` };
    }
  }

  const artifactDirs = { cacheDir: p.cacheDir, jobsDir: p.jobsDir };

  return {
    status,
    refreshStatus,
    request,
    convertVoice,
    testCloud,
    listArtifacts: () => listArtifactsOf(artifactDirs),
    deleteArtifact: (name) => deleteArtifactOf(artifactDirs, name),
    clearArtifacts: () => clearArtifactsOf(artifactDirs),
    deleteHistory,
    clearHistory,
    voices() {
      const c = cfg();
      return (pickEngine(c).voices(rootOf(c)) || []).map((v) => ({ ...v }));
    },
    importModels(filename, buf) {
      try {
        const c = cfg();
        const eng = pickEngine(c);
        const raw = String(filename || '');
        const lower = raw.toLowerCase();
        // S07：分离模型（.ckpt / .onnx / .yaml）直接落到 <dataDir>/separator-models，不走音色导入
        if (/\.(ckpt|onnx|yaml)$/i.test(lower)) {
          const clean = basename(raw.replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_').trim();
          if (!clean || clean === '.' || clean === '..') {
            return { ok: false, added: [], message: '人声分离模型文件名不合法' };
          }
          const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
          if (/\.(ckpt|onnx)$/i.test(clean)) {
            if (data.length < 1024 * 1024) {
              return { ok: false, added: [], message: '文件太小，不像是有效的人声分离模型' };
            }
          } else if (!data.length) {
            return { ok: false, added: [], message: '文件内容是空的' };
          }
          const sepDir = join(dir, 'separator-models');
          ensureDir(sepDir);
          writeFileSync(join(sepDir, clean), data);
          return { ok: true, added: [clean], message: `人声分离模型导入好了（${clean}）` };
        }
        const name = raw;
        const root = rootOf(c);
        if (eng.id === 'cloud') return eng.importVoice('', name, buf);
        const targetDir = voiceDirOfLocal(eng, root);
        ensureDir(targetDir);
        return eng.importVoice(targetDir, name, buf);
      } catch (e) {
        return { ok: false, added: [], message: `音色导入失败：${(e && e.message) || String(e)}` };
      }
    },
    deleteVoice(id, engId) {
      try {
        const c = cfg();
        const all = Object.values(engines).filter(Boolean);
        const byBackend = engId ? all.find((e) => e.id === engId) : null;
        const eng = byBackend || pickEngine(c);
        const safe = basename(String(id || ''));
        if (!safe || safe === '.' || safe === '..') return { ok: false, message: '音色 id 不合法' };
        const root = rootOf(c);
        const dirs = [voiceDirOfLocal(eng, root)];
        let removed = 0;
        for (const d of dirs) {
          let names = [];
          try { names = readdirSync(d); } catch { names = []; }
          for (const f of names) {
            if (f !== safe && !f.startsWith(`${safe}.`)) continue;
            const p2 = join(d, f);
            try {
              let isDir = false;
              try { isDir = statSync(p2).isDirectory(); } catch { isDir = false; }
              rmSync(p2, isDir ? { recursive: true, force: true } : { force: true });
              removed++;
            } catch { /* 单个文件删不掉继续 */ }
          }
        }
        return removed ? { ok: true, message: `删掉了 ${removed} 个音色文件` } : { ok: false, message: '没找到这个音色' };
      } catch (e) {
        return { ok: false, message: `音色删除失败：${(e && e.message) || String(e)}` };
      }
    },
    async search(q) {
      try { return await netease.searchSongs(String(q || ''), { cookie: cfg().neteaseCookie, limit: 8 }) || []; }
      catch (e) { return []; }
    },
    async account() {
      try { return await netease.account(cfg().neteaseCookie); }
      catch (e) { return { ok: false, message: (e && e.message) || String(e) }; }
    },
    async resend(taskId) {
      try {
        const snap = readJson(join(p.jobsDir, `${basename(String(taskId || ''))}.json`), null);
        if (!snap || !snap.file || !existsSync(snap.file)) return { ok: false, message: '这个任务的成品不在了，请重新点歌' };
        const sent = await delivery.sendVoice({ file: snap.file, scene: snap.scene, target: snap.target, passive: true });
        if (sent && sent.dryRun === true) return { ok: false, message: '试运行，没有实际重发' };
        if (!sent || sent.ok !== true) return { ok: false, message: (sent && sent.message) || '重发失败' };
        return { ok: true, message: '已重新发送', id: sent.id };
      } catch (e) {
        return { ok: false, message: `重发失败：${(e && e.message) || String(e)}` };
      }
    },
    dispose() {
      disposed = true;
      try { queue.dispose(); } catch { /* 已停 */ }
    },
  };
  void disposed;
}
