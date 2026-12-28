#!/usr/bin/env node
/**
 * S24 · 下载进度实时流式上报 + 原始输出行进日志（T1–T6）
 * ====================================================================
 * 背景：fetch_file.py 每 2 秒 flush 一行 `progress <done> <total>`，但 downloader 之前把 stdout 攒到
 * 子进程退出后才解析 → 一个大文件下载 3–4 分钟期间 ui.json / 日志完全不动，面板 180 秒无新进展
 * 误报「已 180 秒没有新进展」。修复：runPython 增加 onStdout 流式回调，fetchFile 用
 * createProgressParser 逐块解析并去重。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s24-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's24-snap-'));
  const snap = path.join(base, 'wt');
  const add = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', snap, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (add.status !== 0) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
    return { status: add.status, stdout: '', stderr: add.stderr || '' };
  }
  try { return fn(snap); } finally {
    spawnSync('git', ['worktree', 'remove', '--force', snap], { cwd: ROOT, encoding: 'utf8' });
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
  }
}

/* T1 createProgressParser：跨块行拼接、实时回调、去重、end 处理无换行尾行、忽略其它行 */
test('T1 createProgressParser：分块 feed 实时回调、重复进度去重、半行拼接、end 收尾、忽略无关行', async () => {
  const dl = await importFresh(path.join(EXT, 'lib', 'dl-progress.mjs'));
  assert.equal(typeof dl.createProgressParser, 'function', '应导出 createProgressParser');
  const got = [];
  const p = dl.createProgressParser((d, t) => got.push([d, t]));
  p.feed('hello\nprogres');
  assert.deepEqual(got, [], '半行不回调');
  p.feed('s 100 1000\nprogress 200 1000\nprogress 200 1000\n');
  assert.deepEqual(got, [[100, 1000], [200, 1000]], '应实时回调且重复去重');
  p.feed('retry 1\nprogress 300 1000');
  assert.deepEqual(got, [[100, 1000], [200, 1000]], '无换行尾行先不回调');
  p.end();
  assert.deepEqual(got, [[100, 1000], [200, 1000], [300, 1000]], 'end 应收尾无换行行');
  const errP = dl.createProgressParser(() => { throw new Error('cb boom'); });
  errP.feed('progress 1 2\n');
  errP.end();
  assert.ok(true, '回调抛错不影响解析');
});

/* T2 源码接线：runPython 支持 onStdout 流式回调，fetchFile 用 parser 逐块解析 */
test('T2 源码接线：runPython 的 stdout data 回调 onStdout；fetchFile 用 createProgressParser 流式解析，不再退出后统一解析', () => {
  const src = fs.readFileSync(path.join(EXT, 'lib', 'downloader.mjs'), 'utf8');
  assert.ok(/function runPython\(args, \{[^}]*onStdout/.test(src), 'runPython 应接收 onStdout');
  assert.ok(src.includes('safeCall(onStdout, s)'), 'stdout data 事件应实时回调 onStdout');
  assert.ok(src.includes('const parser = createProgressParser(onProgress);'), 'fetchFile 应创建 parser');
  assert.ok(src.includes('parser.feed(chunk)') && src.includes('raw.feed(chunk)'), '应把流式块同时喂给进度 parser 与原始行 splitter');
  assert.ok(src.includes('parser.end();'), '退出后应收尾 parser');
  assert.ok(!/for \(const line of String\(stdout\)\.split/.test(src), '不应再在退出后统一遍历 stdout 解析进度');
  const prog = fs.readFileSync(path.join(EXT, 'lib', 'dl-progress.mjs'), 'utf8');
  assert.ok(prog.includes('export function createLineSplitter('), 'dl-progress 应导出 createLineSplitter');
  assert.ok(prog.includes('export function parseProgressLine('), 'dl-progress 应导出 parseProgressLine');
  const applioSrc = fs.readFileSync(path.join(EXT, 'lib', 'engines', 'rvc-applio.mjs'), 'utf8');
  assert.ok(applioSrc.includes('onRawLine: (line) => forwardRawLine(opts, line)'), 'ensureUiPrereqs 应把原始行转给 onLog');
  assert.ok(applioSrc.includes('function forwardRawLine(opts, line)'), '应有 forwardRawLine 转给 opts.onLog');
  const actions = fs.readFileSync(path.join(EXT, 'actions-v5.mjs'), 'utf8');
  assert.ok(actions.includes('onLog: (line) => uiLog(line)'), 'actions 应把 uiLog 传给 ensureUiPrereqs');
});

test('T2b createLineSplitter：分块按行切分、去空行、end 收尾尾行', async () => {
  const dl = await importFresh(path.join(EXT, 'lib', 'dl-progress.mjs'));
  assert.equal(typeof dl.createLineSplitter, 'function');
  const got = [];
  const sp = dl.createLineSplitter((l) => got.push(l));
  sp.feed('retry 1\nprogres');
  sp.feed('s 10 100\n\n  done  \n');
  assert.deepEqual(got, ['retry 1', 'progress 10 100', 'done']);
  sp.feed('tail-no-newline');
  sp.end();
  assert.deepEqual(got, ['retry 1', 'progress 10 100', 'done', 'tail-no-newline']);
});

/* T3 ensureUiPrereqs 进度回调：onProgress 连续推进时 notes 多次更新（含百分比） */
test('T3 ensureUiPrereqs：下载器持续 onProgress 时进度文案多次更新并带百分比', async () => {
  const mod = await importFresh(path.join(EXT, 'lib', 'engines', 'rvc-applio.mjs'));
  const root = tmp('t3');
  writeFile(path.join(root, 'env', 'Scripts', 'python.exe'), 'PY');
  writeFile(path.join(root, 'env', 'bin', 'python'), 'PY');
  const notes = [];
  const r = await mod.ensureUiPrereqs(root, { pypiMirror: 'cn' }, {
    env: {},
    fetchImpl: async (dest, urls, opts = {}) => {
      for (const pct of [0, 10, 25, 50, 75, 100]) opts.onProgress?.(pct, 100);
      writeFile(dest, 'X');
    },
    onProgress: (s) => notes.push(String(s)),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const pctNotes = notes.filter((n) => /补齐 Applio 启动预检文件 \d+\/\d+：.*（\d+%）/.test(n));
  assert.ok(pctNotes.length >= 3, `应有多次带百分比的进度文案：${notes.join(' | ')}`);
  assert.ok(notes.some((n) => n.includes('开始补齐 Applio 启动预检文件')));
});

/* T4 actions：下载器原始行进 applio-ui.log */
test('T4 actions {ui:true,prefetch:true}：下载器 onRawLine 的原始行写进 applio-ui.log', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t4-data');
  const envRoot = tmp('t4-env');
  writeFile(path.join(envRoot, 'env', 'Scripts', 'python.exe'), 'PY');
  writeFile(path.join(envRoot, 'env', 'bin', 'python'), 'PY');
  writeFile(path.join(envRoot, 'Applio', 'app.py'), '# fake');
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'off' },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: {
      engines: { 'rvc-applio': { id: 'rvc-applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }), install: async () => ({ ok: true }) } },
      uiDeps: {
        run: async () => '',
        fetch: async (dest, urls, opts = {}) => {
          opts.onRawLine?.('raw-retry-1-from-fetch');
          opts.onRawLine?.('progress 12345 99999');
          opts.onProgress?.(50, 100);
          writeFile(dest, 'X');
        },
        spawnDetached: () => ({ pid: process.pid, onExit() {} }),
        fetchProbe: async () => ({ status: 200 }),
        pickPort: async () => 7401,
        sleep: async () => {},
      },
    },
  });
  const st = await actions.install({ ui: true, prefetch: true });
  assert.equal(st.ok, true, JSON.stringify(st));
  const ready = await waitFor(async () => { const p = await actions.install({ uiPoll: true }); return p.data?.status === 'ready' ? p.data : null; });
  assert.equal(ready.url, 'http://127.0.0.1:7401');
  const logText = readText(path.join(dataDir, 'applio-ui.log'));
  assert.ok(logText.includes('raw-retry-1-from-fetch'), `日志应含下载器原始行：\n${logText}`);
  assert.ok(logText.includes('progress 12345 99999'), '日志应含原始 progress 行');
});

/* T5 回归锁 */
test('T5 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1200)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, 'ext-contract 应 12/12');
});

/* T6 真机声明 + 无 CRLF */
test('T6 真机声明 + 无 CRLF：真实大文件下载期间面板实时看到百分比未做（替代：T1–T3 离线 + 源码走查）；plugins/song-cover 无 crlf', () => {
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
