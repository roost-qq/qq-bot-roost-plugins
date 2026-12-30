#!/usr/bin/env node
/**
 * S21 · 人声分离子进程注入共享 FFmpeg 到 PATH（T1–T7）
 * ====================================================
 * 跑法：node plugins/song-cover/test/sep-path.mjs
 * 修前必红：把本文件单独放到基线 18c7fef 的干净 detached worktree 下跑，
 *          T1–T5 应红（makeSeparator 未导出且 separate() 未传 env），T6/T7 应绿。
 *
 * 离线 mock：不依赖真实音频、真实 audio-separator 或联网；临时文件放 os.tmpdir()。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 从任意位置向上找到插件仓根（三件套同时存在才算，位置无关）。 */
function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根（index.json / scripts/build-index.mjs / test/ext-contract.mjs 三件套不齐）');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const LIB = path.join(ROOT, 'plugins', 'song-cover', 'lib');
const PIPELINE = path.join(LIB, 'pipeline.mjs');
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s21-${tag}-`));

function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}

/** 与 envcheck.sharedFfmpegPath 同一路径布局（不另写路径解析逻辑，仅造测试夹具）。 */
const FF_PLAT = ['win32', 'darwin', 'linux'].includes(process.platform) ? process.platform : 'win32';
const FF_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const FF_NAME = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
function fakeSharedFfmpeg(depsDir) {
  const p = path.join(depsDir, 'node_modules', '@ffmpeg-installer', `${FF_PLAT}-${FF_ARCH}`, FF_NAME);
  writeFile(p, 'FAKE-FFMPEG');
  return p;
}

/** fakeRun：记录调用参数与 env，并写 (vocals)/(instrumental) 两个产物满足产物判定。 */
function mkFakeRun(work) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    writeFile(path.join(work, 'in_(Vocals)_model_bs_roformer_ep_317_sdr_12.wav'), 'FAKE-VOCALS');
    writeFile(path.join(work, 'in_(Instrumental)_model_bs_roformer_ep_317_sdr_12.wav'), 'FAKE-INST');
    return '';
  };
  return { calls, run };
}

async function makeSep(deps, cfg = {}) {
  const { makeSeparator } = await import(pathToFileURL(PIPELINE).href + `?t=${Date.now()}_${Math.random()}`);
  assert.equal(typeof makeSeparator, 'function', 'pipeline.mjs 应命名导出 makeSeparator');
  return makeSeparator(deps);
}

function pathOccurrences(pathStr, dir) {
  const eq = process.platform === 'win32'
    ? (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase()
    : (a, b) => a.trim() === b.trim();
  return String(pathStr || '').split(path.delimiter).filter((p) => eq(p, dir)).length;
}

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's21-snap-'));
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
/* T1 共享 FFmpeg 注入 PATH（保持原参数/timeoutMs 与产物判定）           */
/* ------------------------------------------------------------------ */
test('T1 共享 FFmpeg 目录注入子进程 PATH 最前，保留原 PATH 且其它参数不变', async () => {
  const base = tmp('t1');
  const depsDir = path.join(base, 'deps');
  const dataDir = path.join(base, 'data');
  const work = path.join(base, 'work');
  const ff = fakeSharedFfmpeg(depsDir);
  const ffDir = path.dirname(ff);
  const env = { ROOST_DEPS_DIR: depsDir, PATH: '/orig/bin' };
  const cfg = { timeoutMin: 7, separatorModelDir: path.join(dataDir, 'separator-models'), separatorModel: 'test.ckpt' };
  const { calls, run } = mkFakeRun(work);
  const sep = await makeSep({ run, cfgOf: () => cfg, dir: dataDir, env });

  const input = path.join(base, 'in.mp3');
  const out = await sep.separate(input, work, cfg);
  assert.equal(calls.length, 1, 'run 应被调用一次');
  const call = calls[0];
  assert.equal(call.cmd, 'audio-separator', '默认 exe 不变');
  assert.deepEqual(call.args, [
    input, '--model_filename', 'test.ckpt', '--model_file_dir', cfg.separatorModelDir,
    '--output_dir', work, '--output_format', 'WAV',
  ], '原参数数组不变');
  assert.equal(call.opts.timeoutMs, 7 * 60_000, 'timeoutMs 不变');
  assert.ok(call.opts.env && typeof call.opts.env === 'object', 'run 应收到 env');
  assert.equal(call.opts.env.ROOST_DEPS_DIR, depsDir, '继承宿主 ROOST_DEPS_DIR');
  assert.ok(call.opts.env.PATH.startsWith(ffDir + path.delimiter),
    `PATH 应以共享 FFmpeg 目录开头：${call.opts.env.PATH}`);
  assert.ok(call.opts.env.PATH.includes('/orig/bin'), `PATH 应保留原值：${call.opts.env.PATH}`);
  assert.equal(pathOccurrences(call.opts.env.PATH, ffDir), 1, 'PATH 只含一次 ffDir');
  assert.ok(fs.existsSync(out.vocals) && fs.existsSync(out.inst), '产物判定保持原样');
});

/* ------------------------------------------------------------------ */
/* T2 原 PATH 已含 ffDir 时不重复拼接                                   */
/* ------------------------------------------------------------------ */
test('T2 原 PATH 已含共享 FFmpeg 目录时不重复拼接', async () => {
  const base = tmp('t2');
  const depsDir = path.join(base, 'deps');
  const work = path.join(base, 'work');
  const ff = fakeSharedFfmpeg(depsDir);
  const ffDir = path.dirname(ff);
  const origPath = ['/orig/bin', ffDir, '/orig/tail'].join(path.delimiter);
  const env = { ROOST_DEPS_DIR: depsDir, PATH: origPath };
  const { calls, run } = mkFakeRun(work);
  const sep = await makeSep({ run, cfgOf: () => ({}), dir: base, env });
  await sep.separate(path.join(base, 'in.mp3'), work, {});
  assert.equal(calls.length, 1);
  assert.equal(pathOccurrences(calls[0].opts.env.PATH, ffDir), 1,
    `ffDir 不应重复出现：${calls[0].opts.env.PATH}`);
  assert.equal(calls[0].opts.env.PATH, origPath, '已含时不改变原 PATH 顺序');
});

/* ------------------------------------------------------------------ */
/* T3 自定义 SONG_COVER_FFMPEG（不存在时不回退）                         */
/* ------------------------------------------------------------------ */
test('T3 SONG_COVER_FFMPEG 指向自定义可执行文件时注入其目录，不存在时不回退', async () => {
  const base = tmp('t3');
  const depsDir = path.join(base, 'deps');
  fakeSharedFfmpeg(depsDir);
  const customDir = path.join(base, 'custom-bin');
  const customExe = path.join(customDir, 'my-ffmpeg');
  writeFile(customExe, 'FAKE-CUSTOM-FFMPEG');

  const work1 = path.join(base, 'work1');
  const env1 = { ROOST_DEPS_DIR: depsDir, SONG_COVER_FFMPEG: customExe, PATH: '/orig/bin' };
  const c1 = mkFakeRun(work1);
  await (await makeSep({ run: c1.run, cfgOf: () => ({}), dir: base, env: env1 }))
    .separate(path.join(base, 'in.mp3'), work1, {});
  assert.equal(c1.calls.length, 1);
  assert.ok(c1.calls[0].opts.env.PATH.startsWith(customDir + path.delimiter),
    `应注入自定义 ffmpeg 目录：${c1.calls[0].opts.env.PATH}`);
  assert.ok(c1.calls[0].opts.env.PATH.includes('/orig/bin'));

  const missing = path.join(base, 'not-exists', 'ffmpeg');
  const work2 = path.join(base, 'work2');
  const env2 = { ROOST_DEPS_DIR: depsDir, SONG_COVER_FFMPEG: missing, PATH: '/orig/bin' };
  const c2 = mkFakeRun(work2);
  await (await makeSep({ run: c2.run, cfgOf: () => ({}), dir: base, env: env2 }))
    .separate(path.join(base, 'in.mp3'), work2, {});
  assert.equal(c2.calls.length, 1);
  assert.equal(c2.calls[0].opts.env.PATH, '/orig/bin', '显式 ffmpeg 不存在时不回退、不拼 PATH');
});

/* ------------------------------------------------------------------ */
/* T4 无共享 FFmpeg 且无系统 PATH ffmpeg 时不抛错                        */
/* ------------------------------------------------------------------ */
test('T4 无可用 FFmpeg 时 run 仍调用且 PATH 保持原值、不抛错', async () => {
  const base = tmp('t4');
  const emptyDeps = path.join(base, 'empty-deps');
  const emptyBin = path.join(base, 'empty-bin');
  fs.mkdirSync(emptyDeps, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  const work = path.join(base, 'work');
  const env = { ROOST_DEPS_DIR: emptyDeps, PATH: emptyBin };
  const { calls, run } = mkFakeRun(work);
  const sep = await makeSep({ run, cfgOf: () => ({}), dir: base, env });
  const out = await sep.separate(path.join(base, 'in.mp3'), work, {});
  assert.equal(calls.length, 1, 'run 仍被调用');
  assert.equal(calls[0].opts.env.PATH, emptyBin, 'PATH 保持原值');
  assert.ok(fs.existsSync(out.vocals) && fs.existsSync(out.inst));
});

/* ------------------------------------------------------------------ */
/* T5 命令选择：cfg > env > process.env > 默认                           */
/* ------------------------------------------------------------------ */
test('T5 exe 选择：c.separatorExe > env.SONG_COVER_SEPARATOR > process.env > audio-separator', async () => {
  const prev = process.env.SONG_COVER_SEPARATOR;
  delete process.env.SONG_COVER_SEPARATOR;
  try {
    const base = tmp('t5');
    const work = path.join(base, 'work');
    const env = { PATH: '/orig/bin', SONG_COVER_SEPARATOR: 'env-separator' };

    const a = mkFakeRun(work);
    await (await makeSep({ run: a.run, cfgOf: () => ({}), dir: base, env }))
      .separate(path.join(base, 'in.mp3'), work, { separatorExe: 'cfg-separator' });
    assert.equal(a.calls[0].cmd, 'cfg-separator', 'cfg.separatorExe 最高优先');

    const b = mkFakeRun(work);
    await (await makeSep({ run: b.run, cfgOf: () => ({}), dir: base, env }))
      .separate(path.join(base, 'in.mp3'), work, {});
    assert.equal(b.calls[0].cmd, 'env-separator', 'env.SONG_COVER_SEPARATOR 覆盖默认');

    process.env.SONG_COVER_SEPARATOR = 'proc-separator';
    const c = mkFakeRun(work);
    await (await makeSep({ run: c.run, cfgOf: () => ({}), dir: base, env: { PATH: '/orig/bin' } }))
      .separate(path.join(base, 'in.mp3'), work, {});
    assert.equal(c.calls[0].cmd, 'proc-separator', '注入 env 未设时回退 process.env');

    delete process.env.SONG_COVER_SEPARATOR;
    const d = mkFakeRun(work);
    await (await makeSep({ run: d.run, cfgOf: () => ({}), dir: base, env: { PATH: '/orig/bin' } }))
      .separate(path.join(base, 'in.mp3'), work, {});
    assert.equal(d.calls[0].cmd, 'audio-separator', '全未设时默认 audio-separator');
  } finally {
    if (prev === undefined) delete process.env.SONG_COVER_SEPARATOR;
    else process.env.SONG_COVER_SEPARATOR = prev;
  }
});

/* ------------------------------------------------------------------ */
/* T6 回归锁：干净 HEAD worktree build-index --check + ext-contract     */
/* ------------------------------------------------------------------ */
test('T6 回归锁：干净 HEAD worktree 的 build-index --check 绿、ext-contract 12/12 绿', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, `ext-contract 应 12/12 通过：\n${String(ext.stdout || '').slice(-800)}`);
});

/* ------------------------------------------------------------------ */
/* T7 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T7 真机声明 + 无 CRLF：真实 audio-separator 用例由主会话实测，本套件未做真机；plugins/song-cover 无 crlf', () => {
  assert.ok(true, '真实 audio-separator 用例由主会话实测，本执行方未重复真机，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  const bad = String(eol.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf 文件：\n${bad.join('\n')}`);
});
