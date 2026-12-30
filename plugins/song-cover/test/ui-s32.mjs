#!/usr/bin/env node
/**
 * S32 · 错误透出 + 任务 stage/日志落盘 + audio-separator 可执行文件解析（T1–T6）
 * =================================================================================
 * 背景：试唱失败时 explainError 把未知错误统一糊成「换声没有完成…」，且没有 stage/日志落盘；
 *   真正根因是扩展进程 PATH 不含 venv Scripts，makeSeparator 用裸名 audio-separator → spawn ENOENT
 *   → 分离目录为空、换声从未开始。S32：separatorExeOf 解析 venv 内 exe；错误未知保留脱敏原文；
 *   失败历史记录 stage + detail，任务日志落盘 <dataDir>/logs/job-<taskId>.log。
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
const LIB = path.join(EXT, 'lib');
const PAGE = path.join(EXT, 'page.html');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s32-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true;
    await delay(20);
  }
  return false;
}
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's32-snap-'));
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

/* ------------------------------------------------------------------ */
/* T1 explainError：已知翻译、未知保留脱敏原文、不再糊成「换声没有完成」   */
/* ------------------------------------------------------------------ */
test('T1 explainError：已知模式翻中文（含 audio-separator ENOENT）；未知返回脱敏原文；不再统一「换声没有完成」', async () => {
  const mod = await importFresh(path.join(LIB, 'studio-errors.mjs'));
  const known = [
    ['size mismatch when loading state_dict', '模型不兼容'],
    ['CUDA out of memory. Tried to allocate', '显存'],
    ['No module named torch', '环境'],
    ["Permission denied: 'C:\\models\\voice.pth'", '杀毒'],
    ['没有人声检测到', '人声'],
    ['会员限制，版权保护', '版权'],
    ['Request timed out', '超时'],
    ['spawn audio-separator ENOENT', '人声分离'],
  ];
  for (const [raw, kw] of known) {
    const out = mod.explainError(raw);
    assert.ok(out.includes(kw), `「${raw}」应含关键词「${kw}」，实得「${out}」`);
    assert.ok(!out.includes(raw), `「${raw}」不应原样回显`);
  }
  // 未知错误：保留脱敏原文，不再返回「换声没有完成」
  const unknown = '引擎子进程退出码 1：RuntimeError: weird failure 123';
  const out = mod.explainError(unknown);
  assert.ok(out.includes('weird failure 123'), `未知错误应保留原文，实得「${out}」`);
  assert.ok(!out.includes('换声没有完成'), '不应再统一糊成「换声没有完成」');
  // 路径脱敏
  const withPath = 'failed to open C:\\Users\\me\\secret\\voice.pth for writing';
  const masked = mod.explainError(withPath);
  assert.ok(!masked.includes('C:\\Users'), `应脱敏盘符路径，实得「${masked}」`);
  assert.ok(masked.includes('<路径>'), `应把路径替换成 <路径>，实得「${masked}」`);
  // 空消息有兜底
  assert.equal(typeof mod.explainError(''), 'string');
  assert.ok(mod.explainError('').length > 0);
});

/* ------------------------------------------------------------------ */
/* T2 failureReason：聊天用简短原因，未知不外泄原文                       */
/* ------------------------------------------------------------------ */
test('T2 failureReason：已知返回中文短句；未知返回通用句且不含原始英文', async () => {
  const mod = await importFresh(path.join(LIB, 'studio-errors.mjs'));
  const known = mod.failureReason(new Error('CUDA out of memory'));
  assert.ok(known.includes('显存'), `已知错误应返回中文短句：${known}`);
  const unknownRaw = 'boom something unexpected 456';
  const generic = mod.failureReason(new Error(unknownRaw));
  assert.ok(!generic.includes(unknownRaw), `未知错误不应把原文发到聊天：${generic}`);
  assert.ok(/翻唱没完成|任务记录/.test(generic), `未知应给通用中文句：${generic}`);
});

/* ------------------------------------------------------------------ */
/* T3 separatorExeOf / makeSeparator：venv 内 audio-separator 优先        */
/* ------------------------------------------------------------------ */
test('T3 separatorExeOf：cfg.separatorExe > env.SONG_COVER_SEPARATOR > <envRoot>/env/Scripts(audio-separator) > 裸名；makeSeparator 用解析后的 exe', async () => {
  const mod = await importFresh(path.join(LIB, 'pipeline.mjs'));
  assert.equal(typeof mod.separatorExeOf, 'function', '应命名导出 separatorExeOf');
  const dataDir = tmp('t3');
  const root = path.join(dataDir, 'env');
  const exePath = process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'audio-separator.exe')
    : path.join(root, 'env', 'bin', 'audio-separator');
  assert.equal(mod.separatorExeOf({}, dataDir, {}), 'audio-separator', 'venv 无 audio-separator 时回退裸名');
  writeFile(exePath, 'SEP');
  assert.equal(mod.separatorExeOf({}, dataDir, {}), exePath, '默认应解析到 <envRoot>/env/Scripts|bin/audio-separator');
  assert.equal(mod.separatorExeOf({ separatorExe: 'cfg-sep' }, dataDir, {}), 'cfg-sep', 'cfg.separatorExe 最高优先');
  assert.equal(mod.separatorExeOf({}, dataDir, { SONG_COVER_SEPARATOR: 'env-sep' }), 'env-sep', 'env.SONG_COVER_SEPARATOR 次之');
  const customRoot = path.join(tmp('t3r'), 'custom');
  const customExe = process.platform === 'win32'
    ? path.join(customRoot, 'env', 'Scripts', 'audio-separator.exe')
    : path.join(customRoot, 'env', 'bin', 'audio-separator');
  writeFile(customExe, 'SEP');
  assert.equal(mod.separatorExeOf({ envRoot: customRoot }, dataDir, {}), customExe, 'cfg.envRoot 优先于默认数据目录');

  // makeSeparator 实际 spawn 的命令应是解析后的绝对路径
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const outDir = args[args.indexOf('--output_dir') + 1];
    writeFile(path.join(outDir, 'x_(Vocals)_m.wav'), 'V');
    writeFile(path.join(outDir, 'x_(Instrumental)_m.wav'), 'I');
    return '';
  };
  const sep = mod.makeSeparator({ run, cfgOf: () => ({ separatorModel: 'm.ckpt' }), dir: dataDir, env: { PATH: '' } });
  const work = path.join(tmp('t3w'), 'sep');
  const r = await sep.separate(path.join(dataDir, 'in.mp3'), work, { separatorModel: 'm.ckpt' });
  assert.equal(calls[0].cmd, exePath, 'makeSeparator 应 spawn venv 内的 audio-separator 绝对路径');
  assert.ok(r.vocals && r.inst, '应返回 vocals/inst');
});

/* ------------------------------------------------------------------ */
/* T4 失败 history 带 stage/detail + 任务日志落盘                        */
/* ------------------------------------------------------------------ */
test('T4 失败历史：stage=失败阶段、detail=脱敏原文、message=中文解释；任务日志写入 <dataDir>/logs/job-<taskId>.log', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const { explainError } = await importFresh(path.join(LIB, 'studio-errors.mjs'));
  const dir = tmp('t4');
  const engine = {
    id: 'applio', engine: 'rvc',
    probe: () => ({ ready: true, parts: { python: true }, message: 'ok' }),
    voices: () => [{ id: 'voice1', engine: 'rvc', backend: 'applio', files: { pth: 'p.pth' }, hasIndex: false }],
    explainError,
    convert: async () => { throw new Error('should not convert'); },
  };
  const netease = {
    searchSongs: async () => [{ id: 'n1', name: '测试歌', artists: '某歌手', vip: false, durationSec: 200 }],
    songUrl: async () => ({ url: 'https://example.test/song.mp3', trial: false }),
    account: async () => ({ ok: true }),
  };
  const audio = {
    probeDuration: async () => 200,
    readPcm: async () => Buffer.alloc(64000, 7),
    meanVolume: async () => -20,
    medianF0: () => 220,
    mixArgs: () => ['-y', 'out.wav'],
    fadeArgs: () => 'afade=t=in',
    encodeSilk: async () => ({ silk: Buffer.from('SILK') }),
  };
  const pitch = { medianF0: () => 220, voiceKind: () => 'female', autoShift: () => 0 };
  const segment = {
    validateSongClip: () => ({ ok: true, clip: null }),
    clipWindow: (d, max) => ({ start: 0, length: Math.min(d, max) }),
    clipCacheParts: () => ['seg'],
    clipFade: () => '',
  };
  const delivery = { sendVoice: async () => ({ ok: true }) };
  const separator = {
    separate: async () => { throw new Error('spawn audio-separator ENOENT'); },
  };
  const runProc = async () => '';
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3DATA') });
  const pipeline = createPipeline({
    getConfig: () => ({
      engine: 'rvc', rvcBackend: 'applio', envRoot: '', maxVoiceSec: 120, clipStart: 'auto',
      autoPitch: false, pitch: 0, selfVoice: 'female', keepWork: true, timeoutMin: 20, neteaseCookie: '',
    }),
    dir,
    engines: { applio: engine },
    netease, audio, pitch, segment, delivery, separator, runProc, fetchImpl,
    onNotice: () => {}, log: () => {},
  });
  const req = await pipeline.request({ song: '测试歌', chatId: 'group:1' }, true);
  assert.equal(req.ok, true, `request 应入队：${JSON.stringify(req)}`);
  const histFile = path.join(dir, 'history.json');
  assert.equal(await waitFor(() => fs.existsSync(histFile)), true, '失败后应写 history.json');
  const hist = JSON.parse(readText(histFile));
  const row = hist[0];
  assert.equal(row.ok, false, '历史应为失败');
  assert.equal(row.stage, '分离人声和伴奏', `stage 应为失败所在阶段，实得 ${row.stage}`);
  assert.ok(String(row.message).includes('人声分离'), `message 应翻译为中文：${row.message}`);
  assert.ok(String(row.detail).includes('ENOENT'), `detail 应保留脱敏原文：${row.detail}`);
  const logsDir = path.join(dir, 'logs');
  const logFiles = fs.existsSync(logsDir) ? fs.readdirSync(logsDir).filter((f) => f.startsWith('job-')) : [];
  assert.equal(logFiles.length, 1, `应写 1 个任务日志，实得 ${logFiles.join(',')}`);
  const logText = readText(path.join(logsDir, logFiles[0]));
  assert.ok(logText.includes('阶段：分离人声和伴奏'), `日志应含失败阶段：\n${logText}`);
  assert.ok(logText.includes('原始错误') && logText.includes('spawn audio-separator ENOENT'), `日志应含原始错误：\n${logText}`);
  assert.ok(logText.includes('翻唱失败：测试歌'), `日志应含任务标题：\n${logText}`);
  pipeline.dispose();
});

/* ------------------------------------------------------------------ */
/* T5 页面：历史显示 stage/detail                                         */
/* ------------------------------------------------------------------ */
test('T5 page.html renderHistory 显示 [stage] 与 detail 摘要；脚本可解析', () => {
  const html = readText(PAGE);
  assert.ok(html.includes("'[' + (row.stage || '—') + '] '"), '历史失败应显示 [stage]');
  assert.ok(html.includes('row.detail'), '历史失败应展示 detail 摘要');
  const m = html.match(/<script>([\s\S]*)<\/script>\s*<\/body>/);
  assert.ok(m, '应能提取内联脚本');
  assert.doesNotThrow(() => new Function(m[1]), '页面内联 JS 应语法可解析');
});

/* ------------------------------------------------------------------ */
/* T6 回归锁 + 真机声明 + 无 CRLF                                         */
/* ------------------------------------------------------------------ */
test('T6 回归锁：干净 HEAD worktree build-index --check 退出 0、ext-contract 12/12；真机完整试唱未在本套件做（替代：离线 mock + 真机 smoke 由主会话跑）；无 crlf', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1200)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, 'ext-contract 应 12/12');
  assert.ok(true, '真机完整试唱未在本套件做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
