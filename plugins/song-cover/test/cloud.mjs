#!/usr/bin/env node
/**
 * S14 · 云端引擎（自定义 HTTP 接口，cover/convert 自选）+ runtime.json 测试（T1–T13）
 * ==================================================================================
 * 跑法：node plugins/song-cover/test/cloud.mjs
 *
 * T1–T11 覆盖 S14 新行为；T12/T13 是回归锁（基线本来就绿，改后仍绿）：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 修前必红：把本文件单独放到基线 c001ac9 的独立 worktree（只放新测试）跑，
 *          T1–T11 应红（无 cloud.mjs / plugin.json 无 4 新键 / pipeline 无 cloud 分支与 testCloud /
 *          actions-v5 无 cloud 安装与 runtime.json / 面板无云端区块 / 文档缺 S14），T12/T13 应绿。
 *          原始输出见 handoff/S14-songcover-cloud-engine/red-before.txt。
 *
 * 离线 mock：不联网、不起真实 HTTP 服务/真实进程；临时目录用 os.tmpdir()；
 * 跨平台（Windows / POSIX）按 process.platform 造 python / audio-separator 路径。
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
const PAGE_FILE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s14-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const INTERACTIVE_RE = /<(input|select|textarea|button)\b[^>]*>/gi;
const tagsOf = (html) => [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]);
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};
/** S33：页面不应再出现已移除引擎（SVC / RVC-WebUI / DDSP-SVC / so-vits-svc）的文案。 */
function assertNoRemovedEngines(html) {
  for (const gone of ['准备 SVC 环境', 'DDSP-SVC', 'so-vits-svc', 'RVC-WebUI']) {
    assert.ok(!html.includes(gone), `S33 起 page.html 不应再含「${gone}」`);
  }
}
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function readText(p) {
  return fs.readFileSync(p, 'utf8');
}

const SEP_MODEL = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt';

/** 音频魔数样例（RIFF/WAVE、ID3/MP3、OggS、fLaC、ftyp）。 */
function wavBytes(tag = 'WAV') {
  return Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.from(tag)]);
}
function mp3Bytes(tag = 'MP3') {
  return Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0]), Buffer.from(tag)]);
}

function ffmpegFile() {
  const f = path.join(tmp('ffmpeg'), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  writeFile(f, 'FF');
  return f;
}
function pyPathOf(root) {
  return process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'python.exe')
    : path.join(root, 'env', 'bin', 'python');
}
function sepBinOf(root) {
  return process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'audio-separator.exe')
    : path.join(root, 'env', 'bin', 'audio-separator');
}

const HOST_THEME_TOKENS = [
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-l1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary',
  '--dsw-alias-state-danger',
  '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-fill-secondary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-markdown-code-block',
];

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's14-snap-'));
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

async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

/* ------------------------------------------------------------------ */
/* T1 清单                                                              */
/* ------------------------------------------------------------------ */
test('T1 清单：engine.options 含 cloud；新增 4 键默认值/secret/options 正确；既有 19 键顺序不变；9 actions/0.9.2/scopes 四项', () => {
  const m = MANIFEST;
  assert.deepEqual(m.config.engine.options, ['rvc', 'cloud'], 'S30 起 engine.options 应为 rvc/cloud（svc 已删）');
  assert.deepEqual(m.config.rvcBackend.options, ['applio'], 'S30 起 rvcBackend 只保留 applio');
  const keys = Object.keys(m.config || {});
  assert.equal(keys.length, 28, `config 应 28 键，实得 ${keys.length}`);
  assert.deepEqual(keys.slice(0, 19), [
    'enabled', 'engine', 'rvcBackend', 'svcBackend', 'envRoot', 'pypiMirror', 'rvcVoice', 'svcVoice',
    'pitch', 'autoPitch', 'selfVoice', 'maxVoiceSec', 'clipStart', 'vocalVolume', 'instVolume',
    'timeoutMin', 'keepWork', 'separatorModel', 'neteaseCookie',
  ], '既有 19 键顺序/内容不变');
  assert.deepEqual(keys.slice(19), ['cloudApiUrl', 'cloudApiKey', 'cloudModel', 'cloudMode', 'ownerOnly', 'indexRate', 'protect', 'f0Autotune', 'mixClean'], 'S14 新增 4 键 + S34 ownerOnly + S41 质量实验 4 键顺序固定');

  const url = m.config.cloudApiUrl;
  assert.equal(url.type, 'string');
  assert.equal(url.default, '');
  assert.equal(url.maxLength, 2048);
  assert.ok(url.label && typeof url.label === 'string');

  const key = m.config.cloudApiKey;
  assert.equal(key.type, 'string');
  assert.equal(key.secret, true, 'cloudApiKey 必须 secret:true');
  assert.ok(!Object.hasOwn(key, 'default'), 'secret 字段不许写 default');
  assert.equal(key.maxLength, 4096);

  const model = m.config.cloudModel;
  assert.equal(model.type, 'string');
  assert.equal(model.default, '');
  assert.equal(model.maxLength, 120);

  const mode = m.config.cloudMode;
  assert.equal(mode.type, 'select');
  assert.equal(mode.default, 'cover');
  assert.deepEqual(mode.options, ['cover', 'convert']);

  const actions = (m.ui && m.ui.actions) || [];
  assert.equal(actions.length, 9, 'ui.actions 仍 9 个');
  assert.deepEqual(actions.map((a) => a.id), ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend'], '九动作顺序不变');
  assert.equal(m.version, '0.9.2', '0.9.2 发布版 0.9.2');
  assert.deepEqual(m.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write'], 'scopes 四项不变');
});

/* ------------------------------------------------------------------ */
/* T2 cloud 纯函数                                                      */
/* ------------------------------------------------------------------ */
test('T2 cloud 纯函数：buildCloudPayload / parseCloudResponse / explainCloudError', async () => {
  const mod = await importFresh(path.join(ENGINES, 'cloud.mjs'));
  assert.equal(typeof mod.buildCloudPayload, 'function', '应命名导出 buildCloudPayload');
  assert.equal(typeof mod.parseCloudResponse, 'function', '应命名导出 parseCloudResponse');
  assert.equal(typeof mod.explainCloudError, 'function', '应命名导出 explainCloudError');
  assert.equal(mod.default.id, 'cloud');
  assert.equal(mod.default.engine, 'cloud');

  // buildCloudPayload：无 key 时无 Authorization
  const audio = wavBytes('INPUT');
  const p1 = mod.buildCloudPayload({ task: 'cover', model: 'm1', voice: '', pitch: 0, audioBuf: audio, filename: 'song.wav' });
  assert.equal(p1.headers['Content-Type'], 'application/json');
  assert.equal(p1.headers.Accept, 'application/json, audio/*');
  assert.equal(p1.headers['X-Song-Cover-Task'], 'cover');
  assert.ok(!Object.hasOwn(p1.headers, 'Authorization'), '无 key 时不应有 Authorization');
  const b1 = JSON.parse(p1.json);
  assert.equal(b1.task, 'cover');
  assert.equal(b1.model, 'm1');
  assert.equal(b1.voice, '');
  assert.equal(b1.pitch, 0);
  assert.equal(b1.format, 'wav');
  assert.equal(b1.filename, 'song.wav');
  assert.equal(b1.audioBase64, audio.toString('base64'));

  // 有 key / convert / pitch 夹取取整 / voice 默认空串
  const p2 = mod.buildCloudPayload({ task: 'convert', model: 'm2', voice: 'v9', pitch: 99.4, audioBuf: audio, apiKey: 'sk-abc' });
  assert.equal(p2.headers['X-Song-Cover-Task'], 'convert');
  assert.equal(p2.headers.Authorization, 'Bearer sk-abc');
  const b2 = JSON.parse(p2.json);
  assert.equal(b2.task, 'convert');
  assert.equal(b2.voice, 'v9');
  assert.equal(b2.pitch, 24, 'pitch 应夹到 24');
  const b3 = JSON.parse(mod.buildCloudPayload({ task: 'cover', model: 'm', pitch: -99, audioBuf: audio }).json);
  assert.equal(b3.pitch, -24, 'pitch 应夹到 -24');
  assert.equal(b3.voice, '', 'voice 默认空串');
  const b4 = JSON.parse(mod.buildCloudPayload({ task: 'cover', model: 'm', pitch: 3.6, audioBuf: audio }).json);
  assert.equal(b4.pitch, 4, 'pitch 应取整');

  // parseCloudResponse：JSON {audio}
  const wav = wavBytes('OUT');
  const r1 = mod.parseCloudResponse({ status: 200, contentType: 'application/json', buf: Buffer.from(JSON.stringify({ audio: wav.toString('base64') })) });
  assert.equal(r1.ok, true);
  assert.equal(r1.ext, 'wav');
  assert.ok(Buffer.isBuffer(r1.audio) && r1.audio.equals(wav));

  // JSON {audioBase64} + data URL 前缀
  const mp3 = mp3Bytes('OUT');
  const r2 = mod.parseCloudResponse({ status: 200, contentType: 'application/json', buf: Buffer.from(JSON.stringify({ audioBase64: mp3.toString('base64') })) });
  assert.equal(r2.ok, true);
  assert.equal(r2.ext, 'mp3');
  assert.ok(r2.audio.equals(mp3));
  const r2b = mod.parseCloudResponse({ status: 200, contentType: 'application/json', buf: Buffer.from(JSON.stringify({ audio: 'data:audio/wav;base64,' + wav.toString('base64') })) });
  assert.equal(r2b.ok, true);

  // raw binary：按魔数定 ext
  const r3 = mod.parseCloudResponse({ status: 200, contentType: 'audio/mpeg', buf: mp3 });
  assert.equal(r3.ok, true);
  assert.equal(r3.ext, 'mp3');
  const r4 = mod.parseCloudResponse({ status: 200, contentType: 'application/octet-stream', buf: Buffer.concat([Buffer.from('OggS'), Buffer.alloc(16)]) });
  assert.equal(r4.ok, true);
  assert.equal(r4.ext, 'ogg');
  const r5 = mod.parseCloudResponse({ status: 200, contentType: 'application/octet-stream', buf: Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(16)]) });
  assert.equal(r5.ok, true);
  assert.equal(r5.ext, 'flac');
  const r6 = mod.parseCloudResponse({ status: 200, contentType: 'audio/mpeg', buf: Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(16)]) });
  assert.equal(r6.ok, true);
  assert.equal(r6.ext, 'mp3');
  const r7 = mod.parseCloudResponse({ status: 200, contentType: 'audio/mp4', buf: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(8)]) });
  assert.equal(r7.ok, true);
  assert.equal(r7.ext, 'm4a');

  // 非法：空 / 坏 base64 / 非音频字节 → ok:false 中文
  const bad1 = mod.parseCloudResponse({ status: 200, contentType: 'application/json', buf: Buffer.from('{}') });
  assert.equal(bad1.ok, false);
  assert.equal(bad1.audio, null);
  assert.match(bad1.message, /不是有效音频/);
  const bad2 = mod.parseCloudResponse({ status: 200, contentType: 'application/json', buf: Buffer.from(JSON.stringify({ audio: '!!!not-base64!!!' })) });
  assert.equal(bad2.ok, false);
  assert.match(bad2.message, /不是有效音频/);
  const bad3 = mod.parseCloudResponse({ status: 200, contentType: 'application/json', buf: Buffer.from(JSON.stringify({ audio: Buffer.from('hello world').toString('base64') })) });
  assert.equal(bad3.ok, false);
  assert.match(bad3.message, /不是有效音频/);
  const bad4 = mod.parseCloudResponse({ status: 200, contentType: 'audio/mpeg', buf: Buffer.alloc(0) });
  assert.equal(bad4.ok, false);
  assert.match(bad4.message, /不是有效音频/);
  const bad5 = mod.parseCloudResponse({ status: 200, contentType: 'text/plain', buf: Buffer.from('plain text') });
  assert.equal(bad5.ok, false);
  assert.match(bad5.message, /不是有效音频/);

  // explainCloudError：状态映射中文关键词
  const cases = [
    [{ status: 400 }, /参数|请求不对/],
    [{ status: 401, hasKey: true }, /密钥无效|无权限/],
    [{ status: 403, hasKey: true }, /密钥无效|无权限/],
    [{ status: 404 }, /地址不对/],
    [{ status: 413 }, /音频太大/],
    [{ status: 429 }, /调用太频繁|额度不足/],
    [{ status: 500 }, /云端服务异常/],
    [{ status: 503 }, /云端服务异常/],
    [{ network: true }, /云端接口连不上/],
    [{ timeout: true }, /超时/],
  ];
  for (const [arg, re] of cases) {
    const msg = mod.explainCloudError(arg);
    assert.equal(typeof msg, 'string');
    assert.match(msg, re, `explainCloudError(${JSON.stringify(arg)}) 应含 ${re}，实得：${msg}`);
  }
  // body 里的 key 被抹掉、不含 key 原文
  const secret = 'sk-secret-leak-777';
  const m1 = mod.explainCloudError({ status: 401, hasKey: true, key: secret, bodyText: JSON.stringify({ error: `invalid key ${secret} at https://x.test/v1?key=${secret}` }) });
  assert.ok(!m1.includes(secret), `错误消息不应包含 key 原文：${m1}`);
  assert.match(m1, /密钥无效|无权限/);
  assert.ok(m1.includes('[已隐藏]') || !/sk-secret/.test(m1), `key 应被抹掉：${m1}`);
  const m2 = mod.explainCloudError({ status: 500, bodyText: `Authorization: Bearer ${secret}; path C:\\Users\\me\\secret\\a.py` });
  assert.ok(!m2.includes(secret), 'body 含 Bearer key 时应抹掉');
  assert.ok(!m2.includes('C:\\Users\\me'), 'body 里的路径应去掉');
});

/* ------------------------------------------------------------------ */
/* T3 pipeline cloud status                                            */
/* ------------------------------------------------------------------ */
test('T3 pipeline cloud status：cover 只需 cloud+ffmpeg；convert 还需 python+separator+separatorModel', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const ff = ffmpegFile();
  const mk = (cfg, env, dir, envRoot) => createPipeline({
    getConfig: () => ({
      engine: 'cloud', cloudApiUrl: '', cloudApiKey: '', cloudModel: 'm1', cloudMode: 'cover',
      envRoot: envRoot || '', maxVoiceSec: 120, clipStart: 'auto', vocalVolume: 1, instVolume: 0.8,
      autoPitch: false, pitch: 0, selfVoice: 'female', acapella: false,
      neteaseCookie: '', keepWork: true, timeoutMin: 20, separatorModel: SEP_MODEL,
      ...cfg,
    }),
    dir,
    env,
    log: () => {},
  });

  // cover：缺 url → ready false + 云端接口还没配置
  {
    const p = mk({ cloudApiUrl: '' }, { PATH: '', SONG_COVER_FFMPEG: ff }, tmp('t3-d1'), tmp('t3-e1'));
    const st = p.status();
    assert.equal(st.ready, false);
    assert.equal(st.engine, 'cloud');
    assert.equal(st.parts.cloud, false);
    assert.equal(st.parts.ffmpeg, true);
    assert.ok(!Object.hasOwn(st.parts, 'python'), 'cover parts 不应含 python');
    assert.ok(!Object.hasOwn(st.parts, 'separator'), 'cover parts 不应含 separator');
    assert.match(st.message, /云端接口还没配置/, `未配置提示应含「云端接口还没配置」：${st.message}`);
    assert.ok(Array.isArray(st.missing) && st.missing.includes('云端接口'));
    assert.deepEqual(st.voices, []);
  }
  // cover：url + ffmpeg → ready true（无需 python/separator/模型）
  {
    const p = mk({ cloudApiUrl: 'https://cloud.example.test/api/cover' }, { PATH: '', SONG_COVER_FFMPEG: ff }, tmp('t3-d2'), tmp('t3-e2'));
    const st = p.status();
    assert.equal(st.ready, true, `cover 配 url+ffmpeg 应 ready：${JSON.stringify(st)}`);
    assert.deepEqual(Object.keys(st.parts).sort(), ['cloud', 'ffmpeg']);
    assert.equal(st.parts.cloud, true);
    assert.equal(st.parts.ffmpeg, true);
    assert.match(st.message, /可以点歌了/);
  }
  // cover：缺 ffmpeg → ready false
  {
    const p = mk({ cloudApiUrl: 'https://cloud.example.test/api/cover' }, { PATH: '', SONG_COVER_FFMPEG: '' }, tmp('t3-d3'), tmp('t3-e3'));
    const st = p.status();
    assert.equal(st.ready, false);
    assert.equal(st.parts.ffmpeg, false);
    assert.ok(st.missing.includes('FFmpeg'));
    assert.match(st.message, /FFmpeg/);
  }
  // convert：缺 python/separator/separatorModel → ready false 且 missing 列出
  {
    const dataDir = tmp('t3-d4');
    const envRoot = tmp('t3-e4');
    const p = mk({ cloudApiUrl: 'https://cloud.example.test/api/convert', cloudMode: 'convert' }, { PATH: '', SONG_COVER_FFMPEG: ff }, dataDir, envRoot);
    const st = p.status();
    assert.equal(st.ready, false);
    assert.equal(st.parts.cloud, true);
    assert.equal(st.parts.ffmpeg, true);
    assert.equal(st.parts.python, false);
    assert.equal(st.parts.separator, false);
    assert.equal(st.parts.separatorModel, false);
    for (const name of ['Python 环境', '人声分离', '分离模型']) {
      assert.ok(st.missing.includes(name), `convert missing 应列出 ${name}：${JSON.stringify(st.missing)}`);
    }
    assert.match(st.message, /仅换声模式需要本地 Python 与人声分离环境/, `convert 缺件提示：${st.message}`);
    assert.match(st.message, /一键安装|整首翻唱/);
  }
  // convert：齐 → ready true
  {
    const dataDir = tmp('t3-d5');
    const envRoot = tmp('t3-e5');
    writeFile(pyPathOf(envRoot), 'PY');
    writeFile(sepBinOf(envRoot), 'SEP');
    writeFile(path.join(dataDir, 'separator-models', SEP_MODEL), 'CKPT');
    const p = mk({ cloudApiUrl: 'https://cloud.example.test/api/convert', cloudMode: 'convert' }, { PATH: '', SONG_COVER_FFMPEG: ff }, dataDir, envRoot);
    const st = p.status();
    assert.equal(st.ready, true, `convert 齐备应 ready：${JSON.stringify(st)}`);
    assert.equal(st.parts.python, true);
    assert.equal(st.parts.separator, true);
    assert.equal(st.parts.separatorModel, true);
    assert.deepEqual(st.missing, []);
  }
});

/* ------------------------------------------------------------------ */
/* 离线流水线工厂（T4 / T5）                                             */
/* ------------------------------------------------------------------ */
function fakeQueue() {
  const pushed = [];
  return {
    pushed,
    push(job) { pushed.push(job); return { ok: true, taskId: job.taskId }; },
    status: () => ({ current: null, queue: [], length: pushed.length }),
    length: () => pushed.length,
    drain: () => ({}),
    dispose() {},
  };
}

function mkCloudPipe({ config = {}, env = {}, engineOverrides = {}, dataDir = tmp('pipe-data'), envRoot = tmp('pipe-env') } = {}) {
  fs.mkdirSync(path.join(dataDir, 'jobs'), { recursive: true });
  const state = {
    cfg: {
      engine: 'cloud', cloudApiUrl: 'https://cloud.example.test/api/cover', cloudApiKey: 'sk-cover-secret',
      cloudModel: 'model-a', cloudMode: 'cover', envRoot,
      maxVoiceSec: 120, clipStart: 'auto', vocalVolume: 1, instVolume: 0.8,
      autoPitch: false, pitch: 0, selfVoice: 'female', acapella: false,
      neteaseCookie: '', keepWork: true, timeoutMin: 20, separatorModel: SEP_MODEL,
      ...config,
    },
  };
  const calls = { convert: [], separate: 0, meanVolume: 0, run: [], stages: [], encode: 0 };
  const queue = fakeQueue();
  const audio = {
    probeDuration: async () => 200,
    readPcm: async () => Buffer.alloc(64000, 7),
    meanVolume: async () => { calls.meanVolume += 1; return -20; },
    medianF0: () => 220,
    mixArgs: () => ['-y', '-i', 'vocals.wav', 'out.wav'],
    fadeArgs: () => 'afade=t=in',
    encodeSilk: async (buf) => { calls.encode += 1; calls.lastWav = buf; return { silk: Buffer.from('SILKDATA'), durationSec: 30, rms: 100 }; },
  };
  const pitch = { medianF0: () => 220, voiceKind: () => 'female', autoShift: () => 5 };
  const segment = {
    validateSongClip: () => ({ ok: true, clip: null }),
    clipWindow: (duration, max) => ({ start: 0, length: Math.min(duration, max) }),
    clipCacheParts: (clip, cfg) => [cfg.maxVoiceSec, cfg.clipStart],
    clipFade: () => '',
  };
  const separator = {
    separate: async (input, d) => {
      calls.separate += 1;
      const v = path.join(d, 'vocals.wav');
      const i = path.join(d, 'inst.wav');
      writeFile(v, 'VOCALS');
      writeFile(i, 'INST');
      return { vocals: v, inst: i };
    },
  };
  const fakeCloud = {
    id: 'cloud', engine: 'cloud',
    voices: () => [],
    importVoice: () => ({ ok: false, added: [], message: '云端引擎不需要导入本地音色；请在「云端接口」里填写模型/音色名' }),
    probe: () => ({ ready: true, parts: {}, message: '' }),
    explainError: (m) => String(m),
    convert: async (args) => {
      calls.convert.push({ ...args });
      writeFile(args.output, wavBytes('CLOUD'));
      return args.output;
    },
  };
  const p = createPipeline({
    getConfig: () => state.cfg,
    dir: dataDir,
    env: { PATH: '', ...env },
    engines: { cloud: fakeCloud, ...(engineOverrides || {}) },
    queue,
    audio, pitch, segment, separator,
    runProc: async (cmd, args) => {
      const a = args.map(String);
      calls.run.push(a);
      if (a.includes('-af')) {
        try { writeFile(a[a.length - 1], wavBytes('FADED')); } catch { /* 忽略 */ }
      }
      return '';
    },
    delivery: { sendVoice: async () => ({ ok: true, id: 'm1' }) },
    netease: { searchSongs: async () => [], songUrl: async () => ({ url: '', trial: false }), account: async () => ({ ok: true }) },
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => mp3Bytes() }),
    onNotice: () => {},
    log: () => {},
  });
  return { p, state, calls, queue, dataDir, envRoot };
}

async function runLocalJob(pipe, stages, extra = {}) {
  const songFile = path.join(tmp('song'), 'song.mp3');
  writeFile(songFile, 'MP3DATA');
  const before = pipe.queue.pushed.length;
  const r = await pipe.p.request({ file: songFile, chatId: 'group:1', song: '测试歌', ...extra });
  assert.equal(r.ok, true, `request 应接下：${JSON.stringify(r)}`);
  const job = pipe.queue.pushed[before];
  const res = await job.run({ setStage: (s) => stages.push(s) });
  let snap = null;
  try { snap = JSON.parse(readText(path.join(pipe.dataDir, 'jobs', `${job.taskId}.json`))); } catch { snap = null; }
  return { job, res, songFile, snap };
}

/* ------------------------------------------------------------------ */
/* T4 pipeline cloud cover 端到端                                       */
/* ------------------------------------------------------------------ */
test('T4 pipeline cloud cover 端到端：跳过分离/混音；convert 收到截段输入与 cfg；缓存写入；缺 model 报错；缓存键含 model/mode', async () => {
  const pipe = mkCloudPipe();
  const stages = [];
  const { res, snap } = await runLocalJob(pipe, stages);
  assert.equal(res.ok, true, `cover 制作应成功：${JSON.stringify(res)}`);
  assert.ok(snap && snap.file, `应落盘任务快照：${JSON.stringify(snap)}`);
  assert.equal(pipe.calls.separate, 0, 'cover 不应调用人声分离');
  assert.equal(pipe.calls.meanVolume, 0, 'cover 不应调用 meanVolume（无人声判定）');
  assert.ok(stages.some((s) => s.includes('云端')), `stage 应含「云端」：${JSON.stringify(stages)}`);
  assert.equal(pipe.calls.convert.length, 1, 'eng.convert 应调一次');
  const cArgs = pipe.calls.convert[0];
  assert.equal(path.basename(String(cArgs.input)), 'part.wav', 'convert 输入应是截段后的 part.wav');
  assert.ok(String(cArgs.input).includes(`${path.sep}w-`), `convert 输入应位于工作目录：${cArgs.input}`);
  assert.equal(cArgs.voice, null, 'cover 不传本地音色');
  assert.equal(cArgs.cfg.cloudApiUrl, 'https://cloud.example.test/api/cover', 'convert 应收到 cloud 配置');
  assert.equal(cArgs.cfg.cloudMode, 'cover');
  assert.equal(cArgs.cfg.cloudModel, 'model-a');
  assert.ok(String(cArgs.output).endsWith('cloud.wav'));
  assert.equal(cArgs.pitch, 0);

  // 输出经 encodeSilk 写缓存
  assert.equal(pipe.calls.encode, 1);
  const firstFile = snap.file;
  assert.ok(firstFile && fs.existsSync(firstFile), `缓存成品应存在：${firstFile}`);
  assert.match(firstFile, /cache[\\/].*\.silk$/);
  assert.equal(readText(firstFile), 'SILKDATA');
  const meta = JSON.parse(readText(firstFile + '.json'));
  assert.equal(meta.voice, 'model-a', '缓存 meta 的 voice 应写模型名');
  assert.equal(snap.voice, 'model-a');

  // 同配置第二次 → 命中缓存，不再调 convert
  const stages2 = [];
  const { res: res2, snap: snap2 } = await runLocalJob(pipe, stages2);
  assert.equal(res2.ok, true);
  assert.equal(snap2.file, firstFile, '同配置应命中同一缓存');
  assert.equal(pipe.calls.convert.length, 1, '缓存命中不应再调 convert');
  assert.ok(stages2.includes('命中缓存'));

  // 不同 cloudModel → 缓存键不同
  pipe.state.cfg.cloudModel = 'model-b';
  const stages3 = [];
  const { res: res3, snap: snap3 } = await runLocalJob(pipe, stages3);
  assert.equal(res3.ok, true);
  assert.notEqual(snap3.file, firstFile, '不同 cloudModel 缓存键应不同');
  assert.equal(pipe.calls.convert.length, 2);
  assert.equal(pipe.calls.convert[1].cfg.cloudModel, 'model-b');
  assert.equal(JSON.parse(readText(snap3.file + '.json')).voice, 'model-b');

  // 不同 cloudMode（convert）→ 缓存键不同，且走本地分离+混音
  pipe.state.cfg.cloudModel = 'model-a';
  pipe.state.cfg.cloudMode = 'convert';
  const stages4 = [];
  const { res: res4, snap: snap4 } = await runLocalJob(pipe, stages4);
  assert.equal(res4.ok, true, `convert 模式应成功：${JSON.stringify(res4)}`);
  assert.notEqual(snap4.file, firstFile, '不同 cloudMode 缓存键应不同');
  assert.ok(pipe.calls.separate >= 1, 'convert 模式应调用人声分离');
  const cArgs4 = pipe.calls.convert[pipe.calls.convert.length - 1];
  assert.equal(cArgs4.cfg.cloudMode, 'convert');
  assert.ok(String(cArgs4.input).includes(`${path.sep}sep${path.sep}`), `convert 输入应来自分离人声：${cArgs4.input}`);
  assert.ok(String(cArgs4.input).endsWith('vocals.wav'));
  assert.ok(stages4.includes('分离人声和伴奏') && stages4.includes('混音'));
  assert.ok(pipe.calls.run.some((a) => a.includes('vocals.wav') && a.includes('out.wav')), 'convert 模式应走混音命令');

  // cloudModel 为空 → 报错含「云端模型/音色名还没填」
  {
    const pipe2 = mkCloudPipe({ config: { cloudModel: '' } });
    const st = [];
    const { res: bad } = await runLocalJob(pipe2, st);
    assert.equal(bad.ok, false, '缺 cloudModel 应失败');
    assert.match(bad.message, /云端模型\/音色名还没填/, `报错应含「云端模型/音色名还没填」：${bad.message}`);
    assert.equal(pipe2.calls.convert.length, 0, '缺 model 不应调 convert');
  }
});

/* ------------------------------------------------------------------ */
/* T5 pipeline cloud convert 端到端 + convertVoice cloud                */
/* ------------------------------------------------------------------ */
test('T5 pipeline cloud convert 端到端：分离→自动变调→云端换声（vocals）→混音→编码；convertVoice 走 convert', async () => {
  const pipe = mkCloudPipe({ config: { cloudMode: 'convert', cloudModel: 'model-c', autoPitch: true } });
  const stages = [];
  const { res, snap } = await runLocalJob(pipe, stages);
  assert.equal(res.ok, true, `convert 模式应成功：${JSON.stringify(res)}`);
  assert.ok(snap && snap.file, `应落盘任务快照：${JSON.stringify(snap)}`);
  assert.equal(pipe.calls.separate, 1, '应调用人声分离');
  assert.equal(pipe.calls.meanVolume, 1);
  assert.equal(pipe.calls.convert.length, 1);
  const cArgs = pipe.calls.convert[0];
  assert.equal(cArgs.cfg.cloudMode, 'convert');
  assert.ok(String(cArgs.input).endsWith('vocals.wav'), `convert 输入应是分离后的人声：${cArgs.input}`);
  assert.ok(String(cArgs.input).includes(`${path.sep}sep${path.sep}`));
  assert.equal(cArgs.pitch, 5, '自动变调应生效（pitchLib.autoShift 返回 5）');
  assert.ok(cArgs.voice && cArgs.voice.id === 'model-c', 'voice 语义应为 { id: model }');
  assert.ok(stages.includes('分离人声和伴奏'));
  assert.ok(stages.includes('听原唱定变调'));
  assert.ok(stages.includes('换成她的声音'));
  assert.ok(stages.includes('混音'));
  assert.ok(stages.includes('编码语音条'));
  assert.ok(pipe.calls.run.some((a) => a.includes('vocals.wav') && a.includes('out.wav')), '应走本地混音');
  assert.ok(fs.existsSync(snap.file) && readText(snap.file) === 'SILKDATA');
  assert.equal(snap.pitch, 5, '任务快照应记录自动变调后的 pitch');
  const meta = JSON.parse(readText(snap.file + '.json'));
  assert.equal(meta.pitch, 5);
  assert.equal(meta.voice, 'model-c');
  assert.equal(meta.auto, true);

  // convertVoice：cloud 下用 cloud 引擎 convert（强制 task convert），不要求本地音色
  {
    const songFile = path.join(tmp('cv'), 'in.wav');
    writeFile(songFile, wavBytes('CV'));
    const r = await pipe.p.convertVoice({ input: songFile, pitch: 3 });
    assert.equal(r.ok, true, `cloud convertVoice 应成功：${JSON.stringify(r)}`);
    assert.ok(r.output && fs.existsSync(r.output), '应产出文件');
    assert.equal(r.voice, 'model-c');
    assert.equal(r.pitch, 3);
    const last = pipe.calls.convert[pipe.calls.convert.length - 1];
    assert.equal(last.cfg.cloudMode, 'convert', 'convertVoice 应强制 task=convert');
    assert.equal(last.voice.id, 'model-c');
    assert.equal(last.pitch, 3);
    // 即使配置是 cover，convertVoice 也走 convert
    pipe.state.cfg.cloudMode = 'cover';
    const r2 = await pipe.p.convertVoice({ input: songFile });
    assert.equal(r2.ok, true);
    const last2 = pipe.calls.convert[pipe.calls.convert.length - 1];
    assert.equal(last2.cfg.cloudMode, 'convert');
  }
  // convertVoice：缺 url / model 返回 { ok:false, message } 不抛错
  {
    const songFile = path.join(tmp('cv2'), 'in.wav');
    writeFile(songFile, wavBytes('CV'));
    const p1 = mkCloudPipe({ config: { cloudMode: 'convert', cloudApiUrl: '' } });
    const r1 = await p1.p.convertVoice({ input: songFile });
    assert.equal(r1.ok, false);
    assert.match(r1.message, /云端接口还没配置/);
    const p2 = mkCloudPipe({ config: { cloudMode: 'convert', cloudModel: '' } });
    const r2 = await p2.p.convertVoice({ input: songFile });
    assert.equal(r2.ok, false);
    assert.match(r2.message, /云端模型\/音色名还没填/);
  }
});

/* ------------------------------------------------------------------ */
/* T6 cloud 错误映射（真实 cloud.mjs + mock fetchImpl）                  */
/* ------------------------------------------------------------------ */
test('T6 cloud 错误映射：401/429/500/网络/超时→中文且不含 key；非音频→不是有效音频；成功 JSON/二进制写盘', async () => {
  const mod = await importFresh(path.join(ENGINES, 'cloud.mjs'));
  const eng = mod.default;
  const KEY = 'sk-super-secret-999';
  const input = path.join(tmp('t6-in'), 'song.wav');
  writeFile(input, wavBytes('IN'));
  const outDir = tmp('t6-out');
  const cfg = { cloudApiUrl: 'https://cloud.example.test/api/cover', cloudApiKey: KEY, cloudModel: 'm1', cloudMode: 'cover' };
  const logs = [];
  const log = (s) => logs.push(String(s));

  const jsonRes = (status, obj) => {
    const body = Buffer.from(JSON.stringify(obj));
    return {
      status,
      headers: { get: (n) => (String(n).toLowerCase() === 'content-type' ? 'application/json' : null) },
      arrayBuffer: async () => body,
      text: async () => body.toString('utf8'),
    };
  };

  // 401（body 含 key）→ 中文 + 不含 key + 日志不含 key
  await assert.rejects(
    () => eng.convert({ input, output: path.join(outDir, 'a.wav'), voice: null, pitch: 0, cfg, log, timeoutMin: 20, fetchImpl: async () => jsonRes(401, { error: `invalid key ${KEY}` }) }),
    (e) => {
      assert.match(e.message, /密钥无效|无权限/, `401 应提示密钥无效/无权限：${e.message}`);
      assert.ok(!e.message.includes(KEY), `错误消息不应包含 key：${e.message}`);
      return true;
    },
  );
  // 429 / 500
  await assert.rejects(
    () => eng.convert({ input, output: path.join(outDir, 'b.wav'), voice: null, pitch: 0, cfg, log, timeoutMin: 20, fetchImpl: async () => jsonRes(429, { message: 'rate limited' }) }),
    (e) => /调用太频繁|额度不足/.test(e.message),
  );
  await assert.rejects(
    () => eng.convert({ input, output: path.join(outDir, 'c.wav'), voice: null, pitch: 0, cfg, log, timeoutMin: 20, fetchImpl: async () => jsonRes(500, { error: 'boom' }) }),
    (e) => /云端服务异常/.test(e.message),
  );
  // 网络异常
  await assert.rejects(
    () => eng.convert({ input, output: path.join(outDir, 'd.wav'), voice: null, pitch: 0, cfg, log, timeoutMin: 20, fetchImpl: async () => { throw new Error(`connect ECONNREFUSED ${KEY}`); } }),
    (e) => {
      assert.match(e.message, /云端接口连不上/);
      assert.ok(!e.message.includes(KEY), '网络错误不应泄露 key');
      return true;
    },
  );
  // 超时（AbortSignal.timeout 触发 mock 的 abort 监听）
  await assert.rejects(
    () => eng.convert({
      input, output: path.join(outDir, 'e.wav'), voice: null, pitch: 0, cfg, log, timeoutMin: 0.00005,
      fetchImpl: (url, opts) => new Promise((_, reject) => {
        const mkErr = () => {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          return err;
        };
        const timer = setTimeout(() => reject(mkErr()), 200);
        const onAbort = () => { clearTimeout(timer); reject(mkErr()); };
        if (opts && opts.signal) {
          if (opts.signal.aborted) onAbort();
          else opts.signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    }),
    (e) => /超时/.test(e.message),
  );
  // 返回非音频（JSON base64 非音频字节）
  await assert.rejects(
    () => eng.convert({ input, output: path.join(outDir, 'f.wav'), voice: null, pitch: 0, cfg, log, timeoutMin: 20, fetchImpl: async () => jsonRes(200, { audio: Buffer.from('not audio at all').toString('base64') }) }),
    (e) => /不是有效音频/.test(e.message),
  );
  // 返回非音频（raw 文本）
  await assert.rejects(
    () => eng.convert({
      input, output: path.join(outDir, 'g.wav'), voice: null, pitch: 0, cfg, log, timeoutMin: 20,
      fetchImpl: async () => ({ status: 200, headers: { get: () => 'text/plain' }, arrayBuffer: async () => Buffer.from('hello'), text: async () => 'hello' }),
    }),
    (e) => /不是有效音频/.test(e.message),
  );
  for (const l of logs) assert.ok(!l.includes(KEY), `日志不应包含 key：${l}`);

  // 成功：JSON {audio: wav base64} → 写 cloud.wav，请求头/体符合契约
  const wav = wavBytes('RESULT');
  let seen = null;
  const ret = await eng.convert({
    input, output: path.join(outDir, 'cloud.wav'), voice: null, pitch: 2, cfg, log, timeoutMin: 20,
    fetchImpl: async (url, opts) => {
      seen = { url, opts };
      return jsonRes(200, { audio: wav.toString('base64') });
    },
  });
  assert.ok(String(ret).endsWith('.wav'), `JSON wav 应写 cloud.wav：${ret}`);
  assert.ok(fs.readFileSync(ret).equals(wav), '写盘内容应与返回音频一致');
  assert.equal(seen.url, cfg.cloudApiUrl);
  assert.equal(seen.opts.method, 'POST');
  assert.equal(seen.opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(seen.opts.headers['X-Song-Cover-Task'], 'cover');
  assert.equal(seen.opts.headers['Content-Type'], 'application/json');
  assert.equal(seen.opts.headers.Accept, 'application/json, audio/*');
  const sent = JSON.parse(seen.opts.body);
  assert.equal(sent.task, 'cover');
  assert.equal(sent.model, 'm1');
  assert.equal(sent.voice, '');
  assert.equal(sent.pitch, 2);
  assert.equal(sent.format, 'wav');
  assert.equal(sent.audioBase64, wavBytes('IN').toString('base64'));
  assert.ok(seen.opts.signal, '应传 AbortSignal');

  // 成功：raw binary（audio/mpeg，ID3）→ 按魔数写 cloud.mp3；无 key 时无 Authorization；convert 模式 task=convert
  const mp3 = mp3Bytes('RESULT');
  let seen2 = null;
  const cfg2 = { ...cfg, cloudApiKey: '', cloudMode: 'convert' };
  const ret2 = await eng.convert({
    input, output: path.join(outDir, 'cloud.wav'), voice: { id: 'v1' }, pitch: 0, cfg: cfg2, log, timeoutMin: 20,
    fetchImpl: async (url, opts) => {
      seen2 = { url, opts };
      return { status: 200, headers: { get: (n) => (String(n).toLowerCase() === 'content-type' ? 'audio/mpeg' : null) }, arrayBuffer: async () => mp3 };
    },
  });
  assert.ok(String(ret2).endsWith('.mp3'), `raw mp3 应按魔数写 .mp3：${ret2}`);
  assert.ok(fs.readFileSync(ret2).equals(mp3));
  assert.ok(!Object.hasOwn(seen2.opts.headers, 'Authorization'), '无 key 不应带 Authorization');
  assert.equal(seen2.opts.headers['X-Song-Cover-Task'], 'convert');
  const sent2 = JSON.parse(seen2.opts.body);
  assert.equal(sent2.task, 'convert');
  assert.equal(sent2.voice, 'v1');

  // 缺 url → 中文报错
  await assert.rejects(
    () => eng.convert({ input, output: path.join(outDir, 'x.wav'), voice: null, pitch: 0, cfg: { ...cfg, cloudApiUrl: '' }, timeoutMin: 20 }),
    (e) => /云端接口还没配置/.test(e.message),
  );
  // 引擎对象基础形状
  assert.deepEqual(eng.voices(), []);
  assert.equal(eng.probe().ready, true);
  const imp = eng.importVoice();
  assert.equal(imp.ok, false);
  assert.match(imp.message, /云端引擎不需要导入本地音色/);
  const inst = await eng.install();
  assert.equal(inst.ok, false);
  assert.match(inst.message, /云端引擎不需要本地安装/);
  assert.ok(Array.isArray(eng.installSteps) && eng.installSteps.length === 3);
});

/* ------------------------------------------------------------------ */
/* T7 testCloud / probe 动作                                            */
/* ------------------------------------------------------------------ */
test('T7 testCloud / probe 动作：空 url/非法 scheme/连不上/200/405/500；无参 probe 行为不变', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const ff = ffmpegFile();
  const KEY = 'sk-probe-secret';
  const mk = (cfg = {}, { fetchImpl, model = 'm1' } = {}) => {
    const dataDir = tmp('t7-data');
    const calls = [];
    const f = fetchImpl || (async () => ({ status: 200 }));
    const actions = mod.createActions({
      config: { engine: 'cloud', cloudApiUrl: 'https://cloud.example.test/api/cover', cloudModel: model, cloudMode: 'cover', ...cfg },
      secrets: { cloudApiKey: KEY },
      env: { SONG_COVER_DATA_DIR: dataDir, PATH: '', SONG_COVER_FFMPEG: ff },
      root: EXT,
      deps: {
        fetch: async (url, opts) => {
          if (opts && opts.method === 'HEAD') { calls.push({ url, opts }); return f(url, opts); }
          return { ok: true, status: 200, json: async () => ({ ok: true, targets: [] }) };
        },
      },
    });
    return { actions, calls, dataDir };
  };

  // 空 url
  {
    const { actions, calls } = mk({ cloudApiUrl: '' });
    const r = await actions.probe({ testCloud: true });
    assert.equal(r.ok, true, `probe(testCloud) 外层应 ok：${JSON.stringify(r)}`);
    assert.equal(r.data.ok, false);
    assert.match(r.data.message, /还没填云端接口地址/);
    assert.equal(calls.length, 0, '空 url 不应发请求');
  }
  // 非法 scheme
  {
    const { actions, calls } = mk({ cloudApiUrl: 'ftp://cloud.example.test/api' });
    const r = await actions.probe({ testCloud: true });
    assert.equal(r.data.ok, false);
    assert.match(r.data.message, /接口地址要以 http:\/\/ 或 https:\/\/ 开头/);
    assert.equal(calls.length, 0);
  }
  // 连不上（错误里带 key → 被抹掉）
  {
    const { actions, calls } = mk({}, { fetchImpl: async () => { throw new Error(`getaddrinfo ENOTFOUND cloud.example ${KEY}`); } });
    const r = await actions.probe({ testCloud: true });
    assert.equal(r.data.ok, false);
    assert.match(r.data.message, /连不上云端接口/);
    assert.ok(!r.data.message.includes(KEY), `testCloud 错误不应泄露 key：${r.data.message}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.method, 'HEAD', 'testCloud 应发 HEAD');
    assert.equal(calls[0].opts.headers.Authorization, `Bearer ${KEY}`);
  }
  // 可达 200（无模型提醒）
  {
    const { actions, calls } = mk({}, { model: '' });
    const r = await actions.probe({ testCloud: true });
    assert.equal(r.data.ok, true);
    assert.equal(r.data.status, 200);
    assert.match(r.data.message, /地址可达（HTTP 200）/);
    assert.match(r.data.message, /保存后点试唱验证实际调用/);
    assert.match(r.data.message, /别忘了填云端模型\/音色名/, 'cloudModel 为空应追加提醒');
    assert.equal(calls.length, 1);
  }
  // 405 也算可达（HEAD 不被支持）
  {
    const { actions } = mk({}, { fetchImpl: async () => ({ status: 405 }) });
    const r = await actions.probe({ testCloud: true });
    assert.equal(r.data.ok, true, '405 应算可达');
    assert.equal(r.data.status, 405);
    assert.match(r.data.message, /地址可达（HTTP 405）/);
  }
  // 500 → 云端服务异常
  {
    const { actions } = mk({}, { fetchImpl: async () => ({ status: 500 }) });
    const r = await actions.probe({ testCloud: true });
    assert.equal(r.data.ok, false);
    assert.equal(r.data.status, 500);
    assert.match(r.data.message, /云端接口返回 HTTP 500，请检查服务状态/);
  }
  // 无参 probe 行为不变（fake ready pipeline → 成功；未就绪 → 失败）
  {
    const { actions } = mk({}, {});
    const r = await actions.probe({});
    assert.equal(r.ok, true, `无参 probe 就绪应 ok：${JSON.stringify(r)}`);
    assert.equal(r.data.ready, true);
    assert.equal(r.data.engine, 'cloud');
    const r2 = await actions.probe();
    assert.equal(r2.ok, true, '无 payload 调 probe 仍按无参处理');
    assert.equal(r2.data.ready, true);
  }
  {
    const { actions } = mk({ cloudApiUrl: '' });
    const r = await actions.probe({});
    assert.equal(r.ok, false, '未就绪时无参 probe 应失败');
    assert.match(r.message, /云端接口还没配置/);
  }
});

/* ------------------------------------------------------------------ */
/* T8 actions cloud                                                    */
/* ------------------------------------------------------------------ */
test('T8 actions cloud：install 返回 started:false 不写 install.json；voices import 中文错 / list []；status engine cloud', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const ff = ffmpegFile();
  const dataDir = tmp('t8-data');
  const envRoot = tmp('t8-env');
  const actions = mod.createActions({
    config: {
      engine: 'cloud', cloudApiUrl: 'https://cloud.example.test/api/cover', cloudModel: 'm1', cloudMode: 'cover', envRoot,
    },
    secrets: { cloudApiKey: 'sk-actions-secret' },
    env: { SONG_COVER_DATA_DIR: dataDir, PATH: '', SONG_COVER_FFMPEG: ff, SONG_COVER_PYTHON: '' },
    root: EXT,
    deps: { fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, targets: [] }) }) },
  });

  // install 无 confirm → 仍被拦
  const noConfirm = await actions.install({});
  assert.equal(noConfirm.ok, false, '未 confirm 应被拦');
  assert.match(noConfirm.message, /确认/);

  // install confirm → started:false，不写 install.json
  const inst = await actions.install({ confirm: true });
  assert.equal(inst.ok, true, `install 应 ok：${JSON.stringify(inst)}`);
  assert.equal(inst.data.started, false, 'cloud install 应 started:false');
  assert.match(inst.data.message, /云端引擎不需要本地安装/);
  assert.match(inst.data.message, /测试连接/);
  assert.ok(!fs.existsSync(path.join(dataDir, 'install.json')), 'cloud install 不应写 install.json');

  // voices import → 中文错误
  const imp = await actions.voices({ op: 'import', filename: 'x.pth', data: Buffer.from('PK').toString('base64') });
  assert.equal(imp.ok, false, 'cloud 导入应失败');
  assert.match(imp.message, /云端引擎不需要导入本地音色/, `导入错误应中文：${imp.message}`);
  // list → []
  const list = await actions.voices({ op: 'list' });
  assert.equal(list.ok, true);
  assert.deepEqual(list.data, [], 'cloud 音色列表应为空数组');
  // 无 op 的 voices → 中文错误（没有音色）
  const plainVoices = await actions.voices({});
  assert.equal(plainVoices.ok, false);
  assert.match(plainVoices.message, /还没有音色/);

  // status bootstrap → engine cloud / parts 含 cloud / voices []
  const st = await actions.status({ bootstrap: true });
  assert.equal(st.ok, true, `status bootstrap 应 ok：${JSON.stringify(st)}`);
  assert.equal(st.data.engine, 'cloud');
  assert.equal(st.data.parts.cloud, true);
  assert.equal(st.data.parts.ffmpeg, true);
  assert.deepEqual(st.data.voices, []);
  assert.ok(Array.isArray(st.data.targets), 'bootstrap 仍带 targets');
  assert.equal(st.data.train, undefined, 'S30 起 bootstrap 不再带 train');
  assert.ok(st.data.ffmpegSource !== undefined, 'bootstrap 仍带 ffmpegSource');
  // runtime.json 也已写出（cloud）
  assert.ok(fs.existsSync(path.join(dataDir, 'runtime.json')), 'status bootstrap 应写 runtime.json');
});

/* ------------------------------------------------------------------ */
/* T9 runtime.json                                                     */
/* ------------------------------------------------------------------ */
test('T9 runtime.json：status bootstrap 写 label/dir/components/updatedAt；安装完成后更新；不含密钥；写失败吞掉', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const ff = ffmpegFile();
  const dataDir = tmp('t9-data');
  const envRoot = tmp('t9-env');
  writeFile(sepBinOf(envRoot), 'SEP');
  writeFile(path.join(dataDir, 'separator-models', SEP_MODEL), 'CKPT');
  let installed = false;
  const fakeApplio = {
    id: 'applio', engine: 'rvc',
    voices: () => (installed ? [{ id: 'v1', engine: 'rvc', backend: 'applio', hasIndex: false }] : []),
    probe: () => ({ ready: true, parts: installed ? { python: true, applio: true, rmvpe: true, contentvec: true } : { python: true }, message: 'ok' }),
    explainError: (m) => String(m),
    convert: async ({ output }) => { writeFile(output, 'X'); return output; },
    install: async () => { await new Promise((r) => setTimeout(r, 10)); installed = true; return { ok: true, message: '装好了' }; },
  };
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, PATH: '', SONG_COVER_FFMPEG: ff, SONG_COVER_SEPARATOR: '', SONG_COVER_PYTHON: '' },
    root: EXT,
    deps: { engines: { 'applio': fakeApplio } },
  });

  // status bootstrap → 写 runtime.json
  const st = await actions.status({ bootstrap: true });
  assert.equal(st.ok, true);
  const rtFile = path.join(dataDir, 'runtime.json');
  assert.ok(fs.existsSync(rtFile), 'status({bootstrap:true}) 应写 <dataDir>/runtime.json');
  const rt = JSON.parse(readText(rtFile));
  assert.equal(typeof rt.label, 'string');
  assert.match(rt.label, /翻唱引擎/);
  assert.equal(rt.dir, envRoot, 'dir 应等于 envRoot');
  assert.ok(Array.isArray(rt.components));
  assert.ok(rt.components.includes('Python 环境'), `应含 Python 环境：${JSON.stringify(rt.components)}`);
  assert.ok(rt.components.includes('人声分离模型'), `应含 人声分离模型：${JSON.stringify(rt.components)}`);
  assert.ok(!rt.components.includes('Applio 源码'), '未安装时不应含 Applio 源码');
  assert.equal(typeof rt.updatedAt, 'number');
  assert.ok(rt.updatedAt > 0);
  const rawText = readText(rtFile);
  for (const bad of ['cloudApiKey', 'neteaseCookie', 'sk-', 'secret']) {
    assert.ok(!rawText.includes(bad), `runtime.json 不应包含密钥相关字样「${bad}」：${rawText}`);
  }

  // 安装完成 → components 更新
  const started = await actions.install({ confirm: true });
  assert.equal(started.ok, true);
  assert.equal(started.data.started, true);
  await waitFor(async () => {
    const p = await actions.install({ poll: true });
    if (!p.ok || !p.data || p.data.status !== 'done') return false;
    try {
      const cur = JSON.parse(readText(rtFile));
      return Array.isArray(cur.components) && cur.components.includes('Applio 源码');
    } catch { return false; }
  });
  const rt2 = JSON.parse(readText(rtFile));
  for (const comp of ['Python 环境', 'Applio 源码', '预训练文件', '人声分离模型', '音色 × 1']) {
    assert.ok(rt2.components.includes(comp), `安装完成后 components 应含「${comp}」：${JSON.stringify(rt2.components)}`);
  }
  assert.ok(rt2.updatedAt >= rt.updatedAt);
  assert.equal(rt2.dir, envRoot);

  // 云端引擎：components 追加「云端接口（自定义 HTTP）」，且不写密钥
  {
    const cloudData = tmp('t9-cloud');
    const cloudActions = mod.createActions({
      config: { engine: 'cloud', cloudApiUrl: 'https://cloud.example.test/api/cover', cloudModel: 'm1', cloudMode: 'cover', envRoot },
      secrets: { cloudApiKey: 'sk-runtime-secret-123' },
      env: { SONG_COVER_DATA_DIR: cloudData, PATH: '', SONG_COVER_FFMPEG: ff },
      root: EXT,
      deps: { fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, targets: [] }) }) },
    });
    const r = await cloudActions.status({ bootstrap: true });
    assert.equal(r.ok, true);
    const f = path.join(cloudData, 'runtime.json');
    assert.ok(fs.existsSync(f));
    const text = readText(f);
    const obj = JSON.parse(text);
    assert.ok(obj.components.includes('云端接口（自定义 HTTP）'), `云端 components 应含云端接口：${JSON.stringify(obj.components)}`);
    assert.ok(!text.includes('sk-runtime-secret-123'), 'runtime.json 绝不能包含 cloudApiKey');
    assert.ok(!text.includes('cloudApiKey'), 'runtime.json 不应出现 cloudApiKey 字段名');
  }

  // 写入失败吞掉：把 runtime.json 占成目录，status 仍成功
  {
    const badData = tmp('t9-bad');
    fs.mkdirSync(path.join(badData, 'runtime.json'), { recursive: true });
    const a2 = mod.createActions({
      config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: badData, PATH: '', SONG_COVER_FFMPEG: ff },
      root: EXT,
      deps: { engines: { 'applio': fakeApplio } },
    });
    const r = await a2.status({ bootstrap: true });
    assert.equal(r.ok, true, 'runtime.json 写入失败不应影响 status');
    assert.equal(r.data.engine, 'applio');
  }
});

/* ------------------------------------------------------------------ */
/* T10 面板静态（云端）                                                 */
/* ------------------------------------------------------------------ */
test('T10 面板静态（云端）：engine/preset 含 cloud；cloudFields 控件/cloud-test/doCloudTest/LAMP_LABELS/syncEngineUi；唯一 id 单绑定；禁串与关键词', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
  const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);

  // #cfg-engine / #engine-preset 含 cloud
  assert.match(html, /<option\s+value="cloud"\s*>\s*云端/, '#cfg-engine 应有 value="cloud" 的云端 option');
  const presetBlock = html.match(/<select\b[^>]*id="engine-preset"[^>]*>[\s\S]*?<\/select>/);
  assert.ok(presetBlock, '应有 #engine-preset');
  const presetOpts = [...presetBlock[0].matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi)].map((x) => ({ value: x[1], text: x[2] }));
  const cloudPreset = presetOpts.find((o) => o.value === 'cloud');
  assert.ok(cloudPreset, '引擎预设应有 value="cloud"');
  assert.ok(cloudPreset.text.includes('云端') && cloudPreset.text.includes('自定义 HTTP'), `预设文案应含「云端」「自定义 HTTP」：${cloudPreset.text}`);

  // 云端区块与控件
  assert.match(html, /<div\b[^>]*id="cloudFields"[^>]*>/, '应有 #cloudFields');
  assert.match(html, /id="cloudFields"[^>]*\bhidden\b|<div[^>]*\bhidden\b[^>]*id="cloudFields"/, '#cloudFields 初始应 hidden');
  for (const [id, cfg] of [['cfg-cloudApiUrl', 'cloudApiUrl'], ['cfg-cloudApiKey', 'cloudApiKey'], ['cfg-cloudModel', 'cloudModel'], ['cfg-cloudMode', 'cloudMode']]) {
    const tag = tags.find((t) => attr(t, 'id') === id);
    assert.ok(tag, `应有 #${id}`);
    assert.equal(attr(tag, 'data-cfg'), cfg, `#${id} 应 data-cfg="${cfg}"`);
  }
  const keyTag = tags.find((t) => attr(t, 'id') === 'cfg-cloudApiKey');
  assert.equal(attr(keyTag, 'type'), 'password', '#cfg-cloudApiKey 应为 password');
  assert.equal(attr(keyTag, 'autocomplete'), 'off', '#cfg-cloudApiKey 应 autocomplete="off"');
  const modeTag = tags.find((t) => attr(t, 'id') === 'cfg-cloudMode');
  assert.match(modeTag, /^<select\b/i, '#cfg-cloudMode 应为 select');
  assert.ok(html.includes('整首翻唱（推荐，免本地 Python）') && html.includes('仅换声（需本地人声分离）'), '云端模式选项文案应齐全');
  const urlTag = tags.find((t) => attr(t, 'id') === 'cfg-cloudApiUrl');
  assert.ok(urlTag && (attr(urlTag, 'placeholder') || '').includes('/api/cover'), '#cfg-cloudApiUrl placeholder 应含 /api/cover');
  const testBtn = tags.find((t) => attr(t, 'id') === 'btn-cloud-test');
  assert.ok(testBtn && attr(testBtn, 'data-role') === 'cloud-test', '应有 #btn-cloud-test（data-role="cloud-test"）');
  assert.ok(html.includes('id="cloudTestMsg"'), '应有 #cloudTestMsg');
  assert.ok(html.includes('音频会发往你填的接口'), '应有隐私短说明');

  // 脚本：ROLES / doCloudTest / testCloud / LAMP_LABELS / PART_HINTS / syncEngineUi
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES 数组');
  assert.ok(rolesMatch[1].includes("'cloud-test'"), "ROLES 应含 'cloud-test'");
  assert.match(js, /function\s+doCloudTest\s*\(/, '脚本应有 function doCloudTest');
  assert.ok(js.includes("action('probe', { testCloud: true })"), "脚本应含 action('probe', { testCloud: true })");
  const lamp = js.match(/const\s+LAMP_LABELS\s*=\s*\{([\s\S]*?)\}/);
  assert.ok(lamp, '脚本应有 LAMP_LABELS 表');
  assert.match(lamp[1], /\bcloud\s*:/, 'LAMP_LABELS 应含 cloud');
  const ph = js.match(/const\s+PART_HINTS\s*=\s*\{([\s\S]*?)\}/);
  assert.ok(ph && /\bcloud\s*:/.test(ph[1]), 'PART_HINTS 应含 cloud');

  const si = js.indexOf('function syncEngineUi');
  assert.ok(si >= 0, '应有 syncEngineUi');
  const syncBlock = js.slice(si, js.indexOf('function trainEngineOk', si));
  for (const ref of ['cloudFields', 'cloudApiUrl', 'cloudMode', 'installSteps', 'btn-install']) {
    assert.ok(syncBlock.includes(ref), `syncEngineUi 应引用 ${ref}`);
  }
  assert.ok(js.includes('云端引擎不需要导入本地音色'), '音色区云端提示应保留');
  assert.ok(js.includes('云端引擎请到对应平台/自带界面训练'), '训练卡云端提示应保留');

  // 全页静态交互控件：唯一 id + 单一绑定 + data-cfg 在 23 键内 + 每个 data-role 在脚本/ROLES 里有字面量
  const ids = [];
  const roles = new Set();
  const cfgs = new Set();
  const acts = new Set();
  assert.ok(tags.length >= 22, `交互控件应 ≥22，实得 ${tags.length}`);
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定（data-cfg/data-act/data-role），实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') cfgs.add(attr(tag, 'data-cfg'));
    if (bind[0] === 'data-act') acts.add(attr(tag, 'data-act'));
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  assert.equal(CONFIG_KEYS.length, 28);
  for (const k of cfgs) assert.ok(CONFIG_KEYS.includes(k), `data-cfg="${k}" 不在 28 键配置清单里`);
  for (const a of acts) assert.ok(ACTION_IDS.includes(a), `data-act="${a}" 不在九动作里`);
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有带引号字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }
  for (const key of ['engine', 'voices', 'train', 'sound', 'source', 'test']) {
    const seg = html.split(`data-panel="${key}"`)[1]?.split('</section>')[0] || '';
    assert.ok(INTERACTIVE_RE.test(seg), `data-panel="${key}" 块内没有可操作控件`);
    INTERACTIVE_RE.lastIndex = 0;
  }

  // 禁串与宿主主题 token
  for (const gone of ['appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance', 'value="self"', 'localStorage', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary']) {
    assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  }
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应把 --dsw-alias-label-primary 映射到 --sc-ink');

  // 关键词保留（S13 列表 + 云端 / 自定义 HTTP；S33 起去掉 SVC/WebUI/DDSP/so-vits，保留 Applio 的 RVC/HSVC）
  for (const kw of [
    '服务插件', '一键安装', 'HSVC', 'RVC（v1/v2）', 'Applio 训练产物',
    'GPT-SoVITS', '语音模块', '不能直接', '训练音色',
    '只训练你有权使用的声音（自己或已获明确授权）', '不得用于冒充他人或违法用途', '只支持 RVC · Applio',
    '音色模型从哪来', '复制来源清单', '功能包', '安装位置', 'Applio 界面', 'gradio',
    '云端', '自定义 HTTP',
  ]) {
    assert.ok(html.includes(kw), `page.html 应含关键词「${kw}」`);
  }
  assertNoRemovedEngines(html);
});

/* ------------------------------------------------------------------ */
/* T11 文档 / 契约                                                     */
/* ------------------------------------------------------------------ */
test('T11 文档/契约：README 含云端关键词与接口契约并保留既有字串；CONTRACT 含 S14 追加及关键约定；保留 S09/S10/S12/S13', () => {
  const readme = readText(path.join(EXT, 'README.md'));
  for (const must of [
    '云端引擎', '自定义 HTTP', 'cloudApiUrl', 'cloudApiKey', 'cloudModel', 'cloudMode',
    'cover', 'convert', 'audioBase64', 'Authorization: Bearer', '/api/cover', '不是有效音频',
    'runtime.json', 'test/cloud.mjs', 'lib/engines/cloud.mjs', 'extRuntimes',
    '音频会上传到你填写的第三方接口', 'API Key 只存本机、不回显',
    // 既有必需字串
    '/sing', '开放点歌', '跟随面板', '外观', 'lib/sing-command.mjs', 'lib/hoststate.mjs',
    'DDSP-SVC', 'so-vits-svc', 'GPT-SoVITS', 'lib/envcheck.mjs', 'test/ui-s10.mjs',
    '训练自己的音色', '只训练你有权使用的声音', 'lib/train.mjs', 'test/train.mjs',
    'scikit-learn', 'f0G40k', 'f0D40k', '只支持 RVC · Applio',
    'mood/nudge', 'llm.text', 'lib/feedback.mjs', 'test/feedback.mjs', 'mood:write', 'agent:write', '心情', '失败',
    '分步', '进度', '恢复', '标签页', '安装位置', '本机', 'Applio 界面', 'gradio',
    'test/ui-s13.mjs', 'lib/engines/applio.mjs',
    '音色模型从哪来', '自己训练', 'Hugging Face', '引擎预设', 'huggingface.co', 'ddsp/voices', 'sovits/logs/44k', '合规',
    'test/model-guide.mjs',
  ]) {
    assert.ok(readme.includes(must), `README.md 应含「${must}」`);
  }
  assert.ok(readme.includes('ROOST_DEPS_DIR') || readme.includes('功能包'), 'README 应含 ROOST_DEPS_DIR 或 功能包');
  assert.ok(readme.includes('只跟随') || readme.includes('跟随面板'), 'README 应含「只跟随」或「跟随面板」');
  for (const stale of ['S02 骨架', '占位说明页', '不会真的翻唱']) {
    assert.ok(!readme.includes(stale), `README.md 不应含过时表述「${stale}」`);
  }

  const contract = readText(path.join(LIB, 'CONTRACT.md'));
  assert.ok(contract.includes('## S14 追加'), 'CONTRACT.md 应含「## S14 追加」');
  for (const must of [
    'buildCloudPayload', 'parseCloudResponse', 'explainCloudError', 'testCloud',
    'cloudApiUrl', 'cloudMode', 'runtime.json', 'extRuntimes',
    'X-Song-Cover-Task', '不是有效音频', '云端接口连不上', '云端接口超时',
  ]) {
    assert.ok(contract.includes(must), `CONTRACT S14 段应含「${must}」`);
  }
  for (const keep of ['## S09 追加', '## S10 追加', '## S12 追加', '## S13 追加']) {
    assert.ok(contract.includes(keep), `CONTRACT.md 应保留「${keep}」`);
  }
});

/* ------------------------------------------------------------------ */
/* T12 回归锁：干净 HEAD worktree build-index --check + ext-contract    */
/* ------------------------------------------------------------------ */
test('T12 回归锁：干净 HEAD worktree 里 build-index --check 绿、ext-contract 绿（各自独立 worktree）', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
});

/* ------------------------------------------------------------------ */
/* T13 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T13 真机声明：真实云端 HTTP 服务/真实浏览器目视/真实宿主功能包页联调未做（替代：T2–T10 mock + 源码走查 + 宿主 H1 测试）；插件无 CRLF', () => {
  // 真实云端 HTTP 服务、真实浏览器目视、真实宿主功能包页（extRuntimes）联调需网络/宿主运行态与真机环境，
  // 本套件不跑真机；替代验证：T2–T10 的静态/单元/离线 mock 断言 + 源码走查 + 宿主 H1（extRuntimes）测试（见 report.md §⑦）。
  assert.ok(true, '真实云端 HTTP 服务、真实浏览器目视与真实宿主功能包页联调未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
});
