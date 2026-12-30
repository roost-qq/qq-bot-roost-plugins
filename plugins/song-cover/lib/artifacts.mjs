/**
 * S38：产物管理（cache/*.silk 与 jobs/*.json 快照）
 * =================================================
 * 纯文件操作、零外部依赖：列产物（合并任务快照得出标题/来源会话/音色/变调/时长/可重发）、
 * 删单条（silk + meta + 对应任务快照）、清空全部。
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './store.mjs';

const ARTIFACT_RE = /^[A-Za-z0-9_-]+\.silk$/;

function jobSnapshotsByFile(jobsDir) {
  const map = new Map();
  let names = [];
  try { names = readdirSync(jobsDir).filter((n) => n.endsWith('.json') && n !== 'state.json'); } catch { names = []; }
  for (const n of names) {
    let snap = null;
    try { snap = readJson(join(jobsDir, n), null); } catch { snap = null; }
    if (snap && snap.file) map.set(String(snap.file).replace(/\\/g, '/').split('/').pop(), snap);
  }
  return map;
}

function readMeta(file) {
  try { return readJson(file, {}) || {}; } catch { return {}; }
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pickText(a, b) {
  return String(a || b || '');
}

function snapPick(snap, meta, key) {
  return pickText(snap && snap[key], meta[key]);
}

function snapPitch(snap, meta) {
  const raw = snap && snap.pitch !== undefined ? snap.pitch : meta.pitch;
  return numOrNull(raw);
}

function snapTaskId(snap) {
  return String((snap && snap.taskId) || '');
}

function snapChatId(snap, meta) {
  return pickText(snap && snap.target, meta.chatId);
}

function canResend(snap) {
  return Boolean(snap && snap.file && existsSync(snap.file));
}

function itemOf(cacheDir, name, snap) {
  let st;
  try { st = statSync(join(cacheDir, name)); } catch { return null; }
  const meta = readMeta(join(cacheDir, `${name}.json`));
  return {
    name,
    size: st.size,
    mtime: st.mtimeMs,
    at: Number(meta.at) || st.mtimeMs,
    title: snapPick(snap, meta, 'title'),
    voice: snapPick(snap, meta, 'voice'),
    pitch: snapPitch(snap, meta),
    durationSec: numOrNull(meta.durationSec),
    chatId: snapChatId(snap, meta),
    taskId: snapTaskId(snap),
    canResend: canResend(snap),
  };
}

export function listArtifacts({ cacheDir, jobsDir }) {
  let names = [];
  try { names = readdirSync(cacheDir).filter((n) => n.toLowerCase().endsWith('.silk')); } catch { names = []; }
  const jobs = jobSnapshotsByFile(jobsDir);
  const items = names.map((n) => itemOf(cacheDir, n, jobs.get(n))).filter(Boolean);
  items.sort((a, b) => b.mtime - a.mtime);
  return { items, count: items.length, totalBytes: items.reduce((sum, x) => sum + x.size, 0) };
}

function dropFile(cacheDir, name) {
  const full = join(cacheDir, name);
  let size = 0;
  try { size = statSync(full).size; } catch { /* 已不在 */ }
  try { rmSync(full, { force: true }); } catch { /* 尽力 */ }
  try { rmSync(`${full}.json`, { force: true }); } catch { /* 尽力 */ }
  return size;
}

function removeJob(jobsDir, name) {
  const snap = jobSnapshotsByFile(jobsDir).get(name);
  if (!snap || !snap.taskId) return;
  try { rmSync(join(jobsDir, `${String(snap.taskId).replace(/[^\w.-]/g, '_')}.json`), { force: true }); } catch { /* 尽力 */ }
}

export function deleteArtifact({ cacheDir, jobsDir }, rawName) {
  const want = String(rawName || '').trim();
  if (!ARTIFACT_RE.test(want)) throw new Error('产物文件名不合法');
  if (!existsSync(join(cacheDir, want))) throw new Error('这个产物已经不在了');
  dropFile(cacheDir, want);
  removeJob(jobsDir, want);
  return { ok: true, name: want };
}

export function clearArtifacts({ cacheDir, jobsDir }) {
  let names = [];
  try { names = readdirSync(cacheDir).filter((n) => n.toLowerCase().endsWith('.silk')); } catch { names = []; }
  let removed = 0;
  let freedBytes = 0;
  for (const name of names) {
    freedBytes += dropFile(cacheDir, name);
    removeJob(jobsDir, name);
    removed += 1;
  }
  return { ok: true, removed, freedBytes };
}
