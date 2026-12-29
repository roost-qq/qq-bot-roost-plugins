#!/usr/bin/env node
/**
 * S07 · 扩展侧功能对齐 aurabot v2 测试（T1–T14）
 * =================================================
 * 跑法：node plugins/song-cover/test/align.mjs
 * 修前必红：把本文件放到基线 f3570f2 独立 worktree 的 test/align.mjs 跑，
 *          T1–T11 应红（缺 convertVoice / 分离模型导入 / 真装 / rank / envcheck /
 *          no-vocals / pruneCache / timeoutMin），T12 声明项与 T13/T14 回归锁应绿。
 *
 * 跨平台（CI Ubuntu + 本机 Windows）：临时文件放 os.tmpdir()，平台相关纯函数
 * 一律用参数传 platform，外部进程与网络全部 mock。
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
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const LIB = path.join(EXT, 'lib');
const ENGINES = path.join(LIB, 'engines');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s07-${tag}-`));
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

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's07-snap-'));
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

/* --------------------------- mock deps 工厂 --------------------------- */

/**
 * 离线 mock：真实编排逻辑 + mock 外部世界。
 * extra.config 覆盖配置；extra.probe 覆盖引擎 probe；extra.deps 覆盖单个依赖。
 */
function mkDeps(extra = {}) {
  const config = {
    engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot: '',
    maxVoiceSec: 120, clipStart: 'auto', vocalVolume: 1, instVolume: 0.8,
    autoPitch: false, pitch: 0, selfVoice: 'female', acapella: false,
    neteaseCookie: 'MUSIC_U=fake', keepWork: true, timeoutMin: 20,
    separatorModel: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt',
    ...(extra.config || {}),
  };
  const dir = extra.dir || tmp('pipe');
  const o = extra.deps || {};
  const calls = o.calls || {};
  const makeEngine = (id, engineKind) => ({
    id, engine: engineKind,
    probe: () => (extra.probe
      ? extra.probe()
      : { ready: true, parts: { python: true, engine: true }, message: 'ok' }),
    voices: () => (o.voices ? o.voices(engineKind) : [
      { id: engineKind === 'svc' ? 'svcvoice1' : 'voice1', engine: engineKind, backend: id, files: {}, hasIndex: false },
    ]),
    explainError: (m) => String(m),
    convert: o.engineConvert || (async (a) => {
      calls.convert = (calls.convert || 0) + 1;
      calls.lastConvert = a;
      writeFile(a.output, 'FAKE-WAV-DATA');
      return a.output;
    }),
  });
  const rvcEngine = makeEngine('applio', 'rvc');
  const svcEngine = makeEngine('svc-ddsp', 'svc');
  const netease = {
    searchSongs: o.neteaseSearch || (async () => [
      { id: 'n1', name: '测试歌', artists: '某歌手', vip: false, durationSec: 200 },
    ]),
    songUrl: o.songUrl || (async (id) => ({ url: `https://example.test/${id}.mp3`, trial: false })),
    account: async () => ({ ok: true, nickname: 'tester', vip: false }),
  };
  const audio = {
    probeDuration: o.probeDuration || (async () => 200),
    readPcm: o.readPcm || (async () => Buffer.alloc(64000, 7)),
    meanVolume: o.meanVolume || (async () => -20),
    medianF0: () => 220,
    mixArgs: () => ['-y', '-i', 'vocals.wav', 'out.wav'],
    fadeArgs: () => 'afade=t=in',
    encodeSilk: async () => ({ silk: Buffer.from('SILKDATA'), durationSec: 30, rms: 100 }),
  };
  const pitch = { medianF0: () => 220, voiceKind: () => 'female', autoShift: () => 0 };
  const segment = {
    validateSongClip: (clip) => ({ ok: true, clip: clip && (clip.startSec !== undefined || clip.durationSec !== undefined) ? clip : null }),
    clipWindow: (duration, max) => ({ start: 0, length: Math.min(duration, max) }),
    clipCacheParts: (clip, cfg) => (clip ? ['seg', clip.startSec, clip.durationSec] : [cfg.maxVoiceSec, cfg.clipStart]),
    clipFade: () => '',
  };
  const delivery = {
    sendVoice: o.deliverySend || (async () => {
      calls.send = (calls.send || 0) + 1;
      return { ok: true, id: `m${calls.send}` };
    }),
  };
  const separator = {
    separate: o.separate || (async (input, d, cfg) => {
      calls.separateCfg = cfg;
      const v = path.join(d, 'vocals.wav');
      const i = path.join(d, 'inst.wav');
      writeFile(v, 'VOCALS');
      writeFile(i, 'INST');
      return { vocals: v, inst: i };
    }),
  };
  const runCalls = [];
  const runProc = o.runProc || (async (cmd, args, opts) => {
    runCalls.push({ cmd, args, opts });
    return '';
  });
  const fetchCalls = [];
  const fetchImpl = o.fetchImpl || (async (url) => {
    fetchCalls.push(String(url));
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3DATA') };
  });
  return {
    getConfig: () => config,
    dir,
    engines: { 'applio': rvcEngine, 'rvc-webui': rvcEngine, 'svc-ddsp': svcEngine, sovits: svcEngine },
    netease, audio, pitch, segment, delivery, separator, runProc, fetchImpl,
    onNotice: o.onNotice || (() => {}),
    log: o.log || (() => {}),
    now: o.now || (() => Date.now()),
    queue: o.queue,
    calls, runCalls, fetchCalls,
  };
}

/* ------------------------------------------------------------------ */
/* T1 voice_convert 真接线（缺 input 中文报错 + 无 S04 文案）            */
/* ------------------------------------------------------------------ */
test('T1 server.mjs voice_convert 缺 input 返回 isError 且含 input；源码无「S04 实现中」', async () => {
  const src = fs.readFileSync(path.join(EXT, 'server.mjs'), 'utf8');
  assert.ok(!src.includes('S04 实现中'), 'server.mjs 不应再含「S04 实现中」');
  const mod = await importFresh(path.join(EXT, 'server.mjs'));
  const handle = mod.createHandler();
  const res = await handle({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'voice_convert', arguments: {} },
  });
  assert.ok(res && res.result, '应返回 result');
  assert.equal(res.result.isError, true, '缺 input 应 isError:true');
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.match(String(payload.message || ''), /input/i, `提示应点明 input，实得：${payload.message}`);
  // 参数不是对象也要中文报错
  const bad = await handle({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'voice_convert', arguments: 'oops' },
  });
  assert.equal(bad.result.isError, true);
});

/* ------------------------------------------------------------------ */
/* T2 pipeline.convertVoice                                             */
/* ------------------------------------------------------------------ */
test('T2 pipeline.convertVoice 成功/输入不存在/音色不存在/engine=rvc 分支', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('conv');
  const deps = mkDeps({ dir });
  const p = createPipeline(deps);
  assert.equal(typeof p.convertVoice, 'function', 'pipeline 应新增 convertVoice 方法');
  const input = path.join(dir, 'in.wav');
  writeFile(input, 'RIFF-fake');

  const r1 = await p.convertVoice({ input, voice: 'voice1', pitch: 5 });
  assert.equal(r1.ok, true, `应成功：${r1.message}`);
  assert.ok(r1.output && fs.existsSync(r1.output), '输出 wav 应存在');
  assert.equal(path.dirname(r1.output), path.join(dir, 'cache'), '输出应在缓存目录');
  assert.equal(r1.voice, 'voice1');
  assert.equal(r1.pitch, 5);
  assert.equal(deps.calls.lastConvert.voice.id, 'voice1');
  assert.equal(deps.calls.lastConvert.pitch, 5);

  const r2 = await p.convertVoice({ input: path.join(dir, 'nope.wav') });
  assert.equal(r2.ok, false);
  assert.match(String(r2.message || ''), /不存在|文件/, `缺文件提示应中文：${r2.message}`);

  const r3 = await p.convertVoice({ input, voice: 'no-such-voice' });
  assert.equal(r3.ok, false);
  assert.match(String(r3.message || ''), /没有这个音色|音色/, `音色不存在提示：${r3.message}`);

  // S30：svc 引擎已删，显式 engine=rvc 仍走 Applio，pitch 夹到 24
  const r4 = await p.convertVoice({ input, voice: 'voice1', engine: 'rvc', pitch: 99 });
  assert.equal(r4.ok, true, `engine=rvc 应选到 Applio 引擎：${r4.message}`);
  assert.equal(r4.pitch, 24, 'pitch 应夹到 24');
  assert.equal(deps.calls.lastConvert.voice.id, 'voice1');
});

/* ------------------------------------------------------------------ */
/* T3 importModels 分离模型                                             */
/* ------------------------------------------------------------------ */
test('T3 importModels 支持 .ckpt/.onnx/.yaml 落 separator-models，拒绝小文件与 .exe，防穿越', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const base = tmp('imp');
  const dir = path.join(base, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const p = createPipeline({
    getConfig: () => ({ engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp' }),
    dir,
  });
  const big = () => Buffer.alloc(1024 * 1024 + 1, 1);
  const sepDir = path.join(dir, 'separator-models');

  const r1 = p.importModels('x.ckpt', big());
  assert.equal(r1.ok, true, `ckpt 应导入成功：${JSON.stringify(r1)}`);
  assert.ok(fs.existsSync(path.join(sepDir, 'x.ckpt')), 'ckpt 应落在 separator-models');
  assert.ok(Array.isArray(r1.added) && r1.added.includes('x.ckpt'));

  const r2 = p.importModels('y.onnx', big());
  assert.equal(r2.ok, true, `onnx 应导入成功：${JSON.stringify(r2)}`);
  assert.ok(fs.existsSync(path.join(sepDir, 'y.onnx')));

  const r3 = p.importModels('z.yaml', Buffer.from('model: test\n'));
  assert.equal(r3.ok, true, `yaml 小文件可导：${JSON.stringify(r3)}`);
  assert.ok(fs.existsSync(path.join(sepDir, 'z.yaml')));

  const r4 = p.importModels('small.ckpt', Buffer.alloc(1000));
  assert.equal(r4.ok, false, '小 ckpt 应拒绝');
  assert.ok(!fs.existsSync(path.join(sepDir, 'small.ckpt')), '小 ckpt 不应落盘');
  assert.match(String(r4.message || ''), /太小|有效/, `小文件提示：${r4.message}`);

  const r5 = p.importModels('bad.exe', Buffer.from('MZ'));
  assert.equal(r5.ok, false, '.exe 应拒绝');
  assert.ok(!fs.existsSync(path.join(sepDir, 'bad.exe')));

  const r6 = p.importModels('../evil.ckpt', big());
  assert.equal(r6.ok, true);
  assert.ok(fs.existsSync(path.join(sepDir, 'evil.ckpt')), '穿越名应安全化后落在 separator-models');
  assert.ok(!fs.existsSync(path.join(base, 'evil.ckpt')), '不得越界写到 dataDir 之外');
});

/* ------------------------------------------------------------------ */
/* T4 separatorModel 配置 + status 三灯                                 */
/* ------------------------------------------------------------------ */
test('T4 plugin.json 有 separatorModel；status().parts 含三布尔且 ready/message 如实', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
  const f = manifest.config && manifest.config.separatorModel;
  assert.ok(f, 'plugin.json 应有 separatorModel 配置键');
  assert.equal(f.type, 'select');
  const model = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt';
  assert.equal(f.default, model);
  assert.ok(Array.isArray(f.options) && f.options.includes(model));

  const dir = tmp('status');
  const savedF = process.env.SONG_COVER_FFMPEG;
  const savedS = process.env.SONG_COVER_SEPARATOR;
  delete process.env.SONG_COVER_FFMPEG;
  delete process.env.SONG_COVER_SEPARATOR;
  try {
    const notReady = mkDeps({
      dir,
      config: { separatorModel: model },
      probe: () => ({ ready: false, parts: { python: false, applio: false }, message: 'Applio 环境未装好' }),
    });
    const p0 = createPipeline(notReady);
    const s0 = p0.status();
    for (const k of ['ffmpeg', 'separator', 'separatorModel']) {
      assert.equal(typeof s0.parts[k], 'boolean', `status().parts.${k} 应是布尔`);
    }
    assert.equal(s0.parts.separatorModel, false, '没模型文件时 separatorModel:false');
    assert.equal(s0.ready, false);
    assert.ok(s0.rootCheck && typeof s0.rootCheck === 'object', 'status 应带 rootCheck');
    assert.ok(Array.isArray(s0.drives), 'status 应带 drives');

    writeFile(path.join(dir, 'separator-models', model), 'CKPT');
    const s1 = p0.status();
    assert.equal(s1.parts.separatorModel, true, '写入模型后 separatorModel:true');

    const fakeFfmpeg = path.join(dir, 'ffmpeg-fake');
    const fakeSep = path.join(dir, 'audio-separator-fake');
    writeFile(fakeFfmpeg, 'bin');
    writeFile(fakeSep, 'bin');
    process.env.SONG_COVER_FFMPEG = fakeFfmpeg;
    process.env.SONG_COVER_SEPARATOR = fakeSep;
    const readyDeps = mkDeps({ dir, config: { separatorModel: model } });
    const s2 = createPipeline(readyDeps).status();
    assert.equal(s2.parts.ffmpeg, true);
    assert.equal(s2.parts.separator, true);
    assert.equal(s2.parts.separatorModel, true);
    assert.equal(s2.ready, true, `三件齐 + probe ready 应 ready:true：${JSON.stringify(s2.parts)}`);
    assert.match(String(s2.message || ''), /可以点歌/, `message 应含「可以点歌」：${s2.message}`);
  } finally {
    if (savedF === undefined) delete process.env.SONG_COVER_FFMPEG; else process.env.SONG_COVER_FFMPEG = savedF;
    if (savedS === undefined) delete process.env.SONG_COVER_SEPARATOR; else process.env.SONG_COVER_SEPARATOR = savedS;
  }
});

/* ------------------------------------------------------------------ */
/* T5 envcheck 纯函数                                                   */
/* ------------------------------------------------------------------ */
test('T5 envcheck：ffmpegOk / separatorOk / checkRoot / listDrives 跨平台参数化', async () => {
  const ec = await importFresh(path.join(LIB, 'envcheck.mjs'));
  const base = tmp('envcheck');

  // ffmpegOk
  const ff = path.join(base, 'ffmpeg'); writeFile(ff, 'x');
  assert.equal(ec.ffmpegOk({ SONG_COVER_FFMPEG: ff }), true);
  assert.equal(ec.ffmpegOk({ SONG_COVER_FFMPEG: path.join(base, 'nope') }), false);
  const posixBin = path.join(base, 'posix-bin'); writeFile(path.join(posixBin, 'ffmpeg'), 'x');
  assert.equal(ec.ffmpegOk({ PATH: posixBin }, 'linux'), true);
  assert.equal(ec.ffmpegOk({ PATH: path.join(base, 'empty-bin') }, 'linux'), false);
  const winBin = path.join(base, 'win-bin'); writeFile(path.join(winBin, 'ffmpeg.exe'), 'x');
  assert.equal(ec.ffmpegOk({ PATH: winBin, PATHEXT: '.EXE' }, 'win32'), true);

  // separatorOk
  const rWin = path.join(base, 'root-win');
  fs.mkdirSync(path.join(rWin, 'env', 'Lib', 'site-packages', 'audio_separator'), { recursive: true });
  assert.equal(ec.separatorOk(rWin, {}, 'win32'), true);
  assert.equal(ec.separatorOk(rWin, {}, 'linux'), false);
  const rLinux = path.join(base, 'root-linux');
  fs.mkdirSync(path.join(rLinux, 'env', 'lib', 'python3.12', 'site-packages', 'audio_separator'), { recursive: true });
  assert.equal(ec.separatorOk(rLinux, {}, 'linux'), true);
  assert.equal(ec.separatorOk(rLinux, {}, 'win32'), false);
  assert.equal(ec.separatorOk(path.join(base, 'empty-root'), {}, 'linux'), false);
  const sepExe = path.join(base, 'audio-separator'); writeFile(sepExe, 'x');
  assert.equal(ec.separatorOk(path.join(base, 'empty-root'), { SONG_COVER_SEPARATOR: sepExe }, 'linux'), true);

  // separatorModelOk
  const dataDir = path.join(base, 'data');
  assert.equal(ec.separatorModelOk(dataDir, 'm.ckpt'), false);
  writeFile(path.join(dataDir, 'separator-models', 'm.ckpt'), 'CKPT');
  assert.equal(ec.separatorModelOk(dataDir, 'm.ckpt'), true);

  // checkRoot
  assert.deepEqual(ec.checkRoot('', 'win32'), { ok: true, path: '', message: '', warn: '', freeGB: null });
  const relWin = ec.checkRoot('relative\\path', 'win32');
  assert.equal(relWin.ok, false);
  assert.match(relWin.message, /完整路径/);
  const absWin = ec.checkRoot('D:\\Aurabot\\rvc', 'win32');
  assert.equal(absWin.ok, true);
  assert.match(absWin.message, /^$/);
  const relLinux = ec.checkRoot('relative/path', 'linux');
  assert.equal(relLinux.ok, false);
  assert.match(relLinux.message, /完整路径/);
  const absLinux = ec.checkRoot('/home/ubuntu/Aurabot/rvc', 'linux');
  assert.equal(absLinux.ok, true);
  assert.equal(ec.checkRoot('/home/ubuntu/Aurabot/rvc', 'win32').ok, false);
  assert.equal(ec.checkRoot('C:/Users/me/rvc', 'win32').ok, true);
  const cn = ec.checkRoot('/home/ubuntu/翻唱 rvc', 'linux');
  assert.equal(cn.ok, true);
  assert.ok(cn.warn && /中文|空格/.test(cn.warn), `含中文/空格应给 warn，实得：${cn.warn}`);
  assert.ok(ec.checkRoot('/home/ubuntu/rvc', 'linux').warn === '' || /GB/.test(ec.checkRoot('/home/ubuntu/rvc', 'linux').warn));

  // listDrives
  assert.deepEqual(ec.listDrives('linux'), []);
  const drives = ec.listDrives('win32');
  assert.ok(Array.isArray(drives));
  for (const d of drives) {
    assert.match(d.drive, /^[A-Z]:$/);
    assert.equal(typeof d.root, 'string');
    assert.ok(d.root.startsWith(d.drive));
    assert.equal(typeof d.freeGB, 'number');
    assert.equal(typeof d.totalGB, 'number');
  }
});

/* ------------------------------------------------------------------ */
/* T6 rankCandidates                                                    */
/* ------------------------------------------------------------------ */
test('T6 rankCandidates 非伴奏查询把伴奏版排最后；查询带伴奏词保持原序', async () => {
  const { rankCandidates } = await importFresh(path.join(LIB, 'rank.mjs'));
  const list = [
    { id: 'a', name: '晴天（伴奏版）', alias: '' },
    { id: 'b', name: '晴天', alias: '' },
    { id: 'c', name: '晴天 纯音乐', alias: '' },
    { id: 'd', name: '晴天 - 周杰伦', alias: '原版' },
  ];
  const r1 = rankCandidates(list, '晴天');
  assert.deepEqual(r1.map((x) => x.id), ['b', 'd', 'a', 'c'], '非伴奏类查询：伴奏/纯音乐版排最后且保持相对顺序');
  const r2 = rankCandidates(list, '晴天 伴奏');
  assert.deepEqual(r2.map((x) => x.id), ['a', 'b', 'c', 'd'], '查询带伴奏词时不打乱');
  assert.deepEqual(rankCandidates([], ''), []);
  const aliasHit = rankCandidates([{ id: 'x', name: '歌', alias: 'instrumental' }, { id: 'y', name: '歌', alias: '' }], '歌');
  assert.deepEqual(aliasHit.map((x) => x.id), ['y', 'x'], '别名命中正则也要后移');
});

/* ------------------------------------------------------------------ */
/* T7 流水线挑歌排序                                                    */
/* ------------------------------------------------------------------ */
test('T7 流水线挑歌：搜索返回 [伴奏版, 原版] 时先下载/尝试原版', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('rank-pipe');
  const deps = mkDeps({
    dir,
    config: { autoPitch: false },
    deps: {
      neteaseSearch: async () => [
        { id: 'inst', name: '测试歌（伴奏）', artists: '', vip: false, durationSec: 200 },
        { id: 'orig', name: '测试歌', artists: '', vip: false, durationSec: 200 },
      ],
    },
  });
  const p = createPipeline(deps);
  const r = await p.request({ song: '测试歌', chatId: 'group:1' }, true);
  assert.equal(r.ok, true, `request 应接下：${r.message}`);
  assert.equal(await waitFor(() => (p.status().history || []).length > 0 && deps.fetchCalls.length > 0), true, '流水线应跑起来');
  assert.ok(deps.fetchCalls[0].includes('/orig.mp3'), `首次下载应是原版，实得 ${deps.fetchCalls[0]}`);
});

/* ------------------------------------------------------------------ */
/* T8 无人声记忆                                                        */
/* ------------------------------------------------------------------ */
test('T8 无人声版本写入 no-vocals.json；第二轮全部已知时给「都是没有人声的版本」', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('novocal');
  let searched = 0;
  const deps = mkDeps({
    dir,
    config: { autoPitch: false },
    deps: {
      neteaseSearch: async () => {
        searched++;
        return [{ id: 'nv1', name: '纯音乐歌', artists: '', vip: false, durationSec: 200 }];
      },
      meanVolume: async () => -60,
    },
  });
  const p = createPipeline(deps);
  const r1 = await p.request({ song: '纯音乐歌', chatId: 'group:nv' }, true);
  assert.equal(r1.ok, true);
  assert.equal(await waitFor(() => (p.status().history || []).length >= 1), true, '第一轮应跑完');
  assert.equal(p.status().history[0].ok, false);
  const nvFile = path.join(dir, 'no-vocals.json');
  assert.ok(fs.existsSync(nvFile), '应写出 no-vocals.json');
  const ids = JSON.parse(fs.readFileSync(nvFile, 'utf8'));
  assert.ok(Array.isArray(ids) && ids.includes('nv1'), `no-vocals.json 应含 nv1：${JSON.stringify(ids)}`);

  const before = searched;
  const r2 = await p.request({ song: '纯音乐歌', chatId: 'group:nv' }, true);
  assert.equal(r2.ok, true);
  assert.equal(await waitFor(() => (p.status().history || []).length >= 2), true, '第二轮应跑完');
  assert.match(String(p.status().history[0].message || ''), /都是没有人声的版本|没有人声/, `第二轮应提示都是没有人声：${p.status().history[0].message}`);
  assert.ok(searched > before, '第二轮仍会搜索，但候选被已知无人声过滤');

  const r3 = await p.request({ song: '纯音乐歌', songId: 'nv1', chatId: 'group:nv' }, true);
  assert.equal(r3.ok, true);
  assert.equal(await waitFor(() => (p.status().history || []).length >= 3), true, '第三轮应跑完');
  assert.match(String(p.status().history[0].message || ''), /没有人声/, '已知无人声的 songId 直接提示');
});

/* ------------------------------------------------------------------ */
/* T9 缓存上限                                                          */
/* ------------------------------------------------------------------ */
test('T9 pruneCache 保留最新 40 份并删配对 json；w-* 不碰；出歌后自动触发', async () => {
  const pm = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const { pruneCache, createPipeline } = pm;
  assert.equal(typeof pruneCache, 'function', 'pipeline.mjs 应命名导出 pruneCache');
  const cacheDir = tmp('cache');
  const base = Date.now() - 200_000;
  for (let i = 0; i < 45; i++) {
    const silk = path.join(cacheDir, `k${i}.silk`);
    fs.writeFileSync(silk, 'S');
    fs.writeFileSync(`${silk}.json`, '{}');
    const t = new Date(base + i * 1000);
    fs.utimesSync(silk, t, t);
    fs.utimesSync(`${silk}.json`, t, t);
  }
  fs.mkdirSync(path.join(cacheDir, 'w-keep'), { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'w-keep', 'tmp.bin'), 'x');
  fs.writeFileSync(path.join(cacheDir, 'notes.txt'), 'keep');
  pruneCache(cacheDir, 40);
  const left = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.silk')).sort();
  assert.equal(left.length, 40, `应剩 40 份 silk，实得 ${left.length}`);
  for (let i = 0; i < 5; i++) {
    assert.ok(!fs.existsSync(path.join(cacheDir, `k${i}.silk`)), `最旧 k${i}.silk 应被删`);
    assert.ok(!fs.existsSync(path.join(cacheDir, `k${i}.silk.json`)), `最旧 k${i}.silk.json 应被删`);
  }
  for (let i = 5; i < 45; i++) {
    assert.ok(fs.existsSync(path.join(cacheDir, `k${i}.silk`)), `较新 k${i}.silk 应保留`);
  }
  assert.ok(fs.existsSync(path.join(cacheDir, 'w-keep', 'tmp.bin')), 'w-* 工作目录不碰');
  assert.ok(fs.existsSync(path.join(cacheDir, 'notes.txt')), '其它文件不碰');
  assert.equal(pruneCache(path.join(cacheDir, 'not-exist'), 40), 0, '目录不存在静默返回');

  // 流水线成功出歌后自动触发
  const dir = tmp('cache-auto');
  const autoCache = path.join(dir, 'cache');
  fs.mkdirSync(autoCache, { recursive: true });
  const old = Date.now() - 100_000;
  for (let i = 0; i < 41; i++) {
    const f = path.join(autoCache, `old${i}.silk`);
    fs.writeFileSync(f, 'S');
    fs.writeFileSync(`${f}.json`, '{}');
    const t = new Date(old + i * 100);
    fs.utimesSync(f, t, t);
  }
  const p = createPipeline(mkDeps({ dir, config: { autoPitch: false } }));
  const r = await p.request({ song: '缓存歌', chatId: 'group:1' }, true);
  assert.equal(r.ok, true);
  assert.equal(await waitFor(() => (p.status().history || []).length > 0 && p.status().history[0].ok === true), true, '应成功出歌');
  const after = fs.readdirSync(autoCache).filter((n) => n.endsWith('.silk'));
  assert.ok(after.length <= 40, `出歌后 cache/*.silk 应 ≤40，实得 ${after.length}`);
});

/* ------------------------------------------------------------------ */
/* T10 timeoutMin 生效                                                  */
/* ------------------------------------------------------------------ */
test('T10 timeoutMin:7 传到 ffmpeg 子进程、separator cfg 与引擎 convert', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('timeout');
  const deps = mkDeps({ dir, config: { timeoutMin: 7, autoPitch: false } });
  const p = createPipeline(deps);
  const r = await p.request({ song: '超时歌', chatId: 'group:1' }, true);
  assert.equal(r.ok, true);
  assert.equal(await waitFor(() => (p.status().history || []).length > 0 && p.status().history[0].ok === true), true, '应成功出歌');
  assert.ok(deps.runCalls.length >= 1, '应有 ffmpeg 调用');
  for (const c of deps.runCalls) {
    assert.equal(c.opts && c.opts.timeoutMs, 420000, `ffmpeg 调用超时应为 420000ms，实得 ${c.opts && c.opts.timeoutMs}`);
  }
  assert.equal(deps.calls.separateCfg && deps.calls.separateCfg.timeoutMin, 7, 'separator 应收到 cfg.timeoutMin=7');
  assert.equal(deps.calls.lastConvert && deps.calls.lastConvert.timeoutMin, 7, '引擎 convert 应收到 timeoutMin=7');
});

/* ------------------------------------------------------------------ */
/* T11 安装编排（离线）                                                 */
/* ------------------------------------------------------------------ */
test('T11 applio 安装编排离线：六步进度/依赖命令/分离模型/坏 zip 快速失败/纯函数导出', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;
  assert.equal(typeof mod.shouldUseCnMirror, 'function', '应导出 shouldUseCnMirror');
  assert.equal(typeof mod.pipInstallArgs, 'function', '应导出 pipInstallArgs');
  assert.ok(Array.isArray(mod.INSTALL_STEPS) && mod.INSTALL_STEPS.length === 6, '应导出 6 条 INSTALL_STEPS');
  assert.ok(Array.isArray(mod.PREREQS) && mod.PREREQS.length >= 3, '应导出 PREREQS');
  assert.ok(mod.SEPARATOR_FILES && typeof mod.SEPARATOR_FILES === 'object', '应导出 SEPARATOR_FILES');
  const src = fs.readFileSync(path.join(ENGINES, 'applio.mjs'), 'utf8');
  assert.ok(!src.includes('留 S06'), '不应残留「留 S06」');
  assert.ok(!src.includes('手动下载到 separator-models'), '不应残留「手动下载到 separator-models」');

  assert.equal(await mod.shouldUseCnMirror('cn'), true);
  assert.equal(await mod.shouldUseCnMirror('off'), false);
  assert.equal(await mod.shouldUseCnMirror('auto', async () => { throw new Error('offline'); }), false);

  const winArgs = mod.pipInstallArgs({
    cn: true, platform: 'win32', python: 'C:/env/Scripts/python.exe',
    requirementsPath: 'C:/Applio/requirements-engine.txt', useUv: true,
  });
  assert.ok(Array.isArray(winArgs));
  const winStr = winArgs.join(' ');
  for (const need of ['pip', 'install', '--python', 'requirements-engine.txt', 'audio-separator[gpu]', 'imageio-ffmpeg',
    'mirrors.aliyun.com/pypi/simple', 'mirrors.aliyun.com/pytorch-wheels/cu128', '--index-strategy', 'unsafe-best-match']) {
    assert.ok(winStr.includes(need), `win uv 参数应含 ${need}：${winStr}`);
  }
  assert.deepEqual(winArgs.slice(0, 3), ['pip', 'install', '--python'], 'useUv 前置 [pip,install,--python]');
  const linuxArgs = mod.pipInstallArgs({
    cn: false, platform: 'linux', python: '/env/bin/python',
    requirementsPath: '/Applio/requirements-engine.txt', useUv: false,
  });
  const linuxStr = linuxArgs.join(' ');
  assert.ok(linuxStr.includes('audio-separator[cpu]'), `linux 应装 cpu 版：${linuxStr}`);
  assert.ok(!linuxStr.includes('audio-separator[gpu]'));
  assert.ok(linuxStr.includes('imageio-ffmpeg'));
  assert.ok(linuxStr.includes('download.pytorch.org/whl/cpu'));

  const savedPy = process.env.SONG_COVER_PYTHON;
  const savedUv = process.env.SONG_COVER_UV;
  const fakePy = path.join(tmp('fakepy'), process.platform === 'win32' ? 'python.exe' : 'python');
  writeFile(fakePy, '#!/bin/sh\nexit 0\n');
  process.env.SONG_COVER_PYTHON = fakePy;
  delete process.env.SONG_COVER_UV;
  try {
    const root = tmp('inst');
    const sepDir = path.join(tmp('sep-out'), 'separator-models');
    const model = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt';
    const progress = [];
    const runCalls = [];
    const fetchCalls = [];
    const downloads = [];
    const fakeRun = async (cmd, args, opts = {}) => {
      runCalls.push({ cmd: String(cmd), args: args.map(String), opts });
      const a = args.map(String);
      if (a.includes('zipfile')) {
        const i = a.indexOf('-e');
        const outDir = a[i + 2];
        fs.mkdirSync(path.join(outDir, 'Applio-main'), { recursive: true });
        fs.writeFileSync(path.join(outDir, 'Applio-main', 'core.py'), '# fake core');
      }
      return '';
    };
    const fakeFetch = async (dest, urls, opts = {}) => {
      fetchCalls.push({ dest, urls, sha256: opts.sha256 || '', hasPython: Boolean(opts.python) });
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return;
      downloads.push(dest);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const name = path.basename(dest);
      if (name === 'applio.zip') fs.writeFileSync(dest, Buffer.from('PK-fake-applio'));
      else if (name.endsWith('.ckpt')) { opts.onProgress?.(50, 100); fs.writeFileSync(dest, 'CKPT'); }
      else if (name.endsWith('.yaml')) { opts.onProgress?.(100, 100); fs.writeFileSync(dest, 'yaml: 1'); }
      else if (name === 'download_checks.json') fs.writeFileSync(dest, '{}');
      else { opts.onProgress?.(100, 100); fs.writeFileSync(dest, 'X'); }
    };
    const r = await applio.install(root, { pypiMirror: 'cn', separatorModel: model }, (s) => progress.push(String(s)), {
      separatorModelsDir: sepDir,
      deps: { run: fakeRun, fetch: fakeFetch },
    });
    assert.equal(r.ok, true, `离线安装编排应成功：${JSON.stringify(r)}`);
    assert.equal(typeof r.message, 'string');
    const joined = progress.join('\n');
    for (const name of mod.INSTALL_STEPS) {
      assert.ok(joined.includes(name), `进度应含步骤名「${name}」\n${joined}`);
    }
    const pipCall = runCalls.find((c) => c.args.includes('install') && c.args.some((a) => a.includes('requirements-engine')));
    assert.ok(pipCall, '应真实执行依赖安装命令（含 requirements-engine.txt）');
    const pipStr = pipCall.args.join(' ');
    for (const need of ['requirements-engine.txt', 'audio-separator[', 'imageio-ffmpeg', 'mirrors.aliyun.com']) {
      assert.ok(pipStr.includes(need), `依赖命令应含 ${need}：${pipStr}`);
    }
    assert.ok(joined.includes('%') && /MB\/s/.test(joined), `进度应含下载百分比与速度：\n${joined}`);
    assert.ok(fetchCalls.every((c) => c.hasPython), '下载应传 venv 的 python');
    for (const n of [model, 'model_bs_roformer_ep_317_sdr_12.9755.yaml', 'download_checks.json']) {
      const f = path.join(sepDir, n);
      assert.ok(fs.existsSync(f), `分离模型目录应有 ${n}`);
    }
    assert.ok(fs.existsSync(path.join(root, 'Applio', 'core.py')), 'Applio 应解压到 root/Applio');

    // 坏 zip：快速失败且不重下
    const root2 = tmp('inst-bad');
    const zip2 = path.join(root2, 'downloads', 'applio.zip');
    writeFile(zip2, 'PK-preplaced');
    const downloads2 = [];
    const fakeFetch2 = async (dest, urls, opts = {}) => {
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return;
      downloads2.push(dest);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'X');
    };
    const fakeRunBad = async (cmd, args) => {
      if (args.map(String).includes('zipfile')) throw new Error('压缩包损坏（退出码 1）');
      return '';
    };
    const t0 = Date.now();
    const r2 = await applio.install(root2, { pypiMirror: 'cn' }, () => {}, {
      separatorModelsDir: path.join(root2, 'separator-models'),
      deps: { run: fakeRunBad, fetch: fakeFetch2 },
    });
    assert.equal(r2.ok, false, '坏 zip 应返回 ok:false');
    assert.equal(typeof r2.message, 'string');
    assert.equal(downloads2.filter((d) => d.endsWith('applio.zip')).length, 0, '坏 zip 不得重新下载');
    assert.equal(downloads2.length, 0, '坏 zip 后不应继续下载其它文件');
    assert.ok(Date.now() - t0 < 5000, '坏 zip 应快速失败');
  } finally {
    if (savedPy === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = savedPy;
    if (savedUv === undefined) delete process.env.SONG_COVER_UV; else process.env.SONG_COVER_UV = savedUv;
  }
});

/* ------------------------------------------------------------------ */
/* T12 真机声明（如实「未做」+ 替代验证）                                */
/* ------------------------------------------------------------------ */
test('T12 真机安装声明：本套件不做真实联网安装（替代：T11 mock 编排 + 源码走查）', () => {
  // 本机未装 uv / 未下模型，真实联网安装（数 GB）不在自动化测试里跑；
  // 替代验证：T11 用注入 deps 跑完整六步编排，源码走查见 report.md §⑦。
  assert.ok(true, '真机安装未做，如实声明');
});

/* ------------------------------------------------------------------ */
/* T13 回归锁：既有五套 + ext-contract 全绿                              */
/* ------------------------------------------------------------------ */
test('T13 回归锁：既有五套（contract/audio-layer/engines/pipeline/panel）+ ext-contract 全绿', () => {
  const suites = ['contract.mjs', 'audio-layer.mjs', 'engines.mjs', 'pipeline.mjs', 'panel.mjs'];
  for (const f of suites) {
    const env = { ...process.env };
    delete env.SONG_COVER_PYTHON;
    if (f === 'audio-layer.mjs' && process.platform === 'win32' && fs.existsSync('C:/Windows/py.exe')) {
      env.SONG_COVER_PYTHON = 'C:/Windows/py.exe';
    }
    const r = spawnSync(process.execPath, [path.join(EXT, 'test', f)], {
      cwd: ROOT, encoding: 'utf8', timeout: 480000, env,
    });
    assert.equal(r.status, 0, `${f} 退出码 ${r.status}\nSTDOUT:\n${(r.stdout || '').slice(-3000)}\nSTDERR:\n${(r.stderr || '').slice(-3000)}`);
  }
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
});

/* ------------------------------------------------------------------ */
/* T14 回归锁：干净 HEAD worktree build-index --check + 无 CRLF          */
/* ------------------------------------------------------------------ */
test('T14 回归锁：干净 HEAD worktree 里 build-index --check 绿、插件目录无 CRLF', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
});
