#!/usr/bin/env node
/**
 * S03 · 音源与音频层测试（T1–T14）
 * ================================
 * 跑法：node plugins/song-cover/test/audio-layer.mjs
 * 修前必红：把本文件单独放到基线 31284df 的独立 worktree 根下跑（位置无关），
 *          T1–T13 应红（六个桩抛「S03 实现中」），T14 应绿（回归锁）。
 *
 * 所有测试数据都放 os.tmpdir()；不依赖框架夹具、不改既有断言。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 从任意位置向上找到插件仓根（三件套同时存在才算）。 */
function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit = fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const LIB = path.join(ROOT, 'plugins', 'song-cover', 'lib');
const importFresh = async (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const lib = (name) => importFresh(path.join(LIB, name));
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s03-${tag}-`));

/* --------------------------- 测试辅助 --------------------------- */

/** 合成单声道 16-bit WAV；sampleRate 可故意设成 SILK 静音坑的 11025/22050。 */
function makeWav(sampleRate, seconds, freq, amplitude) {
  const n = Math.round(sampleRate * seconds);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF'); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = freq ? Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude) : 0;
    b.writeInt16LE(v, 44 + i * 2);
  }
  return b;
}

/** 造一个最小 zip：nameBytes 允许直接给 GBK 字节，flags 可置加密位。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data));
    const body = e.method === 8 ? deflateRawSync(raw) : raw;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4);
    head.writeUInt16LE(e.flags || 0, 6); head.writeUInt16LE(e.method || 0, 8);
    head.writeUInt32LE(0, 14); head.writeUInt32LE(body.length, 18); head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(name.length, 26);
    const l = Buffer.concat([head, name, body]);
    locals.push(l);

    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6);
    c.writeUInt16LE(e.flags || 0, 8); c.writeUInt16LE(e.method || 0, 10);
    c.writeUInt32LE(0, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([c, name]));
    offset += l.length;
  }
  const cd = Buffer.concat(centrals);
  const body = Buffer.concat([...locals, cd]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([body, eocd]);
}

/** 本地 HTTP 服务：支持 HEAD 与 Range，用于下载器真跑 Python 子进程。 */
function serveBytes(routes) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const body = routes[u.pathname];
      seen.push({ path: u.pathname, method: req.method, range: req.headers.range || '' });
      if (!body) { res.writeHead(404); res.end(); return; }
      const total = body.length;
      const m = /^bytes=(\d+)-/.exec(req.headers.range || '');
      const start = m ? Math.min(Number(m[1]), total) : 0;
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Length': String(total), 'Accept-Ranges': 'bytes' });
        res.end();
        return;
      }
      if (start > 0) {
        res.writeHead(206, {
          'Content-Length': String(total - start),
          'Content-Range': `bytes ${start}-${total - 1}/${total}`,
          'Accept-Ranges': 'bytes',
        });
        res.end(body.subarray(start));
      } else {
        res.writeHead(200, { 'Content-Length': String(total), 'Accept-Ranges': 'bytes' });
        res.end(body);
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}
/** 在 HEAD 的干净 worktree 里跑门禁，避免 live 目录的运行期文件造成假红。 */
function withCleanWorktree(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's03-idx-'));
  const snap = path.join(tmp, 'wt');
  const add = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', snap, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (add.status !== 0) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
    return { status: add.status, stdout: '', stderr: add.stderr || '' };
  }
  try { return fn(snap); } finally {
    spawnSync('git', ['worktree', 'remove', '--force', snap], { cwd: ROOT, encoding: 'utf8' });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
  }
}

/* ------------------------------------------------------------------ */

test('T1 musicU 从整段 Cookie / 裸值提取，含 = 的乱串拒绝', async () => {
  const { musicU } = await lib('netease.mjs');
  assert.equal(musicU('os=pc; MUSIC_U=abcDEF123; MUSIC_R_T=xyz'), 'abcDEF123');
  assert.equal(musicU('  abcDEF123  '), 'abcDEF123');
  assert.equal(musicU('MUSIC_U=x=y; other=1'), 'x=y');
  assert.equal(musicU('foo=bar'), '');
  assert.equal(musicU(''), '');
});

test('T2 weapi 返回 {params, encSecKey}，params 是 base64、encSecKey 长度 256', async () => {
  const { weapi } = await lib('netease.mjs');
  const r = weapi({ s: '红日', type: 1 });
  assert.ok(r && typeof r === 'object');
  assert.match(r.params, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(typeof r.encSecKey, 'string');
  assert.equal(r.encSecKey.length, 256);
  assert.notEqual(r.params, weapi({ s: '红日', type: 1 }).params, 'secKey 随机，密文不应固定');
});

test('T3 searchSongs/songUrl/account 用 mock fetch 验证路径、header 与返回形状', async () => {
  const netease = await lib('netease.mjs');
  const saved = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    let body = {};
    if (/cloudsearch\/pc$/.test(url)) {
      body = { code: 200, result: { songs: [{ id: 7, name: '红日', alia: ['别名'], ar: [{ name: '李克勤' }, { name: 'A' }], dt: 251000, fee: 4 }] } };
    } else if (/song\/enhance\/player\/url\/v1$/.test(url)) {
      body = { code: 200, data: [{ url: 'https://x/7.mp3', freeTrialInfo: { start: 0 } }] };
    } else if (/nuser\/account\/get$/.test(url)) {
      body = { code: 200, profile: { nickname: '测试用户' }, account: { vipType: 5 } };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const songs = await netease.searchSongs('红日', { cookie: 'os=pc; MUSIC_U=TOKEN; MUSIC_R_T=NOPE', limit: 3 });
    assert.deepEqual(songs, [{ id: 7, name: '红日', alias: '别名', artists: '李克勤 / A', durationSec: 251, vip: true }]);
    assert.ok(calls[0].url.endsWith('/weapi/cloudsearch/pc'));
    assert.equal(calls[0].init.method, 'POST');
    assert.match(calls[0].init.headers.cookie, /MUSIC_U=TOKEN/);
    assert.doesNotMatch(calls[0].init.headers.cookie, /MUSIC_R_T/);
    assert.match(calls[0].init.body, /params=.+&encSecKey=.+/);

    const u = await netease.songUrl(7, { cookie: 'TOKEN' });
    assert.deepEqual(u, { url: 'https://x/7.mp3', trial: true, type: 'mp3' });
    assert.ok(calls[1].url.endsWith('/weapi/song/enhance/player/url/v1'));

    const a = await netease.account('MUSIC_U=TOKEN');
    assert.deepEqual(a, { ok: true, nickname: '测试用户', vip: true });
    assert.ok(calls[2].url.endsWith('/weapi/w/nuser/account/get'));
    assert.deepEqual(await netease.account(''), { ok: false, message: '没填 Cookie' });
  } finally {
    globalThis.fetch = saved;
  }
});

test('T4 readZip 解 deflate zip（GBK 中文名），want 过滤生效', async () => {
  const { readZip } = await lib('zip.mjs');
  const gbkName = Buffer.from('d2f4c9ab2e707468', 'hex'); // 音色.pth
  const z = makeZip([
    { name: Buffer.from('__MACOSX/._x'), data: 'junk', method: 0 },
    { name: gbkName, data: 'MODEL-DATA', method: 8 },
    { name: 'notes.txt', data: 'hello', method: 0 },
  ]);
  const all = readZip(z);
  assert.equal(all.length, 2, '__MACOSX 应跳过');
  assert.ok(all.some((x) => x.name === '音色.pth' && x.data.toString() === 'MODEL-DATA'));
  const only = readZip(z, (n) => n.endsWith('.pth'));
  assert.deepEqual(only.map((x) => x.name), ['音色.pth']);
});

test('T5 readZip 密码包/损坏包抛中文错', async () => {
  const { readZip } = await lib('zip.mjs');
  assert.throws(() => readZip(Buffer.from('this is not a zip')), /zip|损坏/);
  const locked = makeZip([{ name: 'secret.pth', data: 'x', flags: 1, method: 0 }]);
  assert.throws(() => readZip(locked), /密码/);
});

test('T6 medianF0 对 220 Hz 正弦估在 ±5 Hz 内；静音返回 null', async () => {
  const pitch = await lib('pitch.mjs');
  const audio = await lib('audio.mjs');
  const rate = 16000;
  const s = new Float32Array(rate);
  for (let i = 0; i < s.length; i++) s[i] = Math.sin((2 * Math.PI * 220 * i) / rate) * 0.5;
  const f = pitch.medianF0(s, rate);
  assert.ok(Math.abs(f - 220) <= 5, `pitch.medianF0 估出 ${f}`);
  const pcm16 = Buffer.alloc(s.length * 2);
  for (let i = 0; i < s.length; i++) pcm16.writeInt16LE(Math.round(s[i] * 32767), i * 2);
  const af = audio.medianF0(pcm16, rate);
  assert.ok(Math.abs(af - 220) <= 5, `audio.medianF0 估出 ${af}`);
  assert.equal(pitch.medianF0(new Float32Array(rate), rate), null);
});

test('T7 voiceKind / autoShift 四分支', async () => {
  const { voiceKind, autoShift } = await lib('pitch.mjs');
  assert.equal(voiceKind(120), 'male');
  assert.equal(voiceKind(220), 'female');
  assert.equal(voiceKind(0), '');
  assert.equal(autoShift(120, 'female'), 12);
  assert.equal(autoShift(220, 'female'), 0);
  assert.equal(autoShift(220, 'male'), -12);
  assert.equal(autoShift(null, 'female'), null);
});

test('T8 validateSongClip 边界', async () => {
  const { validateSongClip } = await lib('segment.mjs');
  assert.deepEqual(validateSongClip({}, 60), { ok: true, clip: null });
  assert.equal(validateSongClip({ startSec: -1 }, 60).ok, false);
  assert.equal(validateSongClip({ durationSec: 61 }, 60).ok, false);
  assert.equal(validateSongClip({ startSec: 1.5 }, 60).ok, false);
  assert.deepEqual(validateSongClip({ startSec: 3, durationSec: 10 }, 60), { ok: true, clip: { startSec: 3, durationSec: 10 } });
  assert.deepEqual(validateSongClip({ durationSec: 10 }, 60).clip, { startSec: 0, durationSec: 10 });
});

test('T9 clipWindow 四个分支', async () => {
  const { clipWindow } = await lib('segment.mjs');
  assert.deepEqual(clipWindow(90, 120), { start: 0, length: 90 });
  assert.deepEqual(clipWindow(264, 120), { start: 79, length: 120 });
  assert.deepEqual(clipWindow(264, 120, 'head'), { start: 0, length: 120 });
  assert.deepEqual(clipWindow(264, 120, 'auto', 60), { start: 60, length: 120 });
  assert.deepEqual(clipWindow(264, 120, 'auto', 999), { start: 144, length: 120 });
  assert.deepEqual(clipWindow(130, 120), { start: 10, length: 120 });
});

test('T10 clipCacheParts / clipFade 文案与边界', async () => {
  const { clipCacheParts, clipFade } = await lib('segment.mjs');
  assert.deepEqual(clipCacheParts({ startSec: 60, durationSec: 30 }, { maxVoiceSec: 60, clipStart: 'head' }), ['segment-v1', 60, 30]);
  assert.deepEqual(clipCacheParts(null, { maxVoiceSec: 60, clipStart: 'head' }), [60, 'head']);
  assert.equal(clipFade(60), 'afade=t=in:d=1.5,afade=t=out:st=57:d=3');
  assert.equal(clipFade(4), 'afade=t=in:d=1,afade=t=out:st=3:d=1');
});

test('T11 mixArgs 含/不含 inst 两分支', async () => {
  const { mixArgs, fadeArgs } = await lib('audio.mjs');
  const withInst = mixArgs({ vocals: 'v.wav', inst: 'i.wav', vol: 1.2, iv: 0.8, out: 'o.m4a' });
  assert.deepEqual(withInst.slice(0, 8), ['-y', '-hide_banner', '-loglevel', 'error', '-i', 'v.wav', '-i', 'i.wav']);
  const fc = withInst[withInst.indexOf('-filter_complex') + 1];
  assert.match(fc, /amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0\.95/);
  assert.deepEqual(withInst.slice(-7), ['-ac', '2', '-ar', '44100', '-b:a', '192k', 'o.m4a']);
  const noInst = mixArgs({ vocals: 'v.wav', inst: '', vol: 1, iv: 0.5, out: 'o.m4a' });
  assert.ok(noInst.includes('volume=1,alimiter=limit=0.95'));
  assert.ok(!noInst.some((x) => String(x).includes('amix')));
  assert.equal(fadeArgs(60), 'afade=t=in:d=1.5,afade=t=out:st=57:d=3');
});

test('T12 encodeSilk：静音抛错、正弦返回 silk 且自解码 rms>1、11025/22050 拒绝', async () => {
  const { encodeSilk } = await lib('audio.mjs');
  await assert.rejects(() => encodeSilk(makeWav(16000, 1, 0, 0)), /静音/);
  for (const rate of [11025, 22050]) {
    await assert.rejects(() => encodeSilk(makeWav(rate, 1, 220, 12000)), /11025|22050|采样率/);
  }
  const r = await encodeSilk(makeWav(16000, 1, 220, 12000));
  assert.ok(Buffer.isBuffer(r.silk) && r.silk.length > 0);
  assert.equal(r.silk.subarray(0, 2).toString('ascii'), '\x02#');
  assert.equal(r.durationSec, 1);
  assert.ok(r.rms > 1, `rms=${r.rms}`);
});

test('T13 fetchFile：已有文件跳过、sha256 失败换源、.download 续传', async () => {
  const { fetchFile } = await lib('downloader.mjs');
  const dir = tmp('dl');
  const savedNoProxy = process.env.NO_PROXY;
  const savedNoProxyLower = process.env.no_proxy;
  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.no_proxy = '127.0.0.1,localhost';

  try {
    // (1) 已有文件：给一个必然连不上的地址，仍应原样返回
    const skipped = path.join(dir, 'exists.bin');
    fs.writeFileSync(skipped, 'OLD');
    await fetchFile(skipped, ['http://127.0.0.1:1/nope'], {});
    assert.equal(fs.readFileSync(skipped, 'utf8'), 'OLD');

    const good = Buffer.from('GOOD-PAYLOAD-FROM-SECOND-SOURCE');
    const bad = Buffer.from('BAD--PAYLOAD-FROM-FIRST--SOURCE');
    const hash = createHash('sha256').update(good).digest('hex');

    // (2) 第一源内容错误 → sha256 不符 → 换第二源
    {
      const s = await serveBytes({ '/bad': bad, '/good': good });
      try {
        const dest = path.join(dir, 'sha.bin');
        await fetchFile(dest, [`http://127.0.0.1:${s.port}/bad`, `http://127.0.0.1:${s.port}/good`], { sha256: hash });
        assert.equal(fs.readFileSync(dest).toString(), good.toString());
        assert.ok(s.seen.some((x) => x.path === '/bad' && x.method === 'GET'));
        assert.ok(s.seen.some((x) => x.path === '/good' && x.method === 'GET'));
      } finally { s.server.close(); }
    }

    // (3) 上一次留下 .download 前缀 → 发 Range 续传
    {
      const s = await serveBytes({ '/full': good });
      try {
        const dest = path.join(dir, 'resume.bin');
        fs.writeFileSync(dest + '.download', good.subarray(0, 8));
        await fetchFile(dest, [`http://127.0.0.1:${s.port}/full`], {});
        assert.equal(fs.readFileSync(dest).toString(), good.toString());
        assert.ok(s.seen.some((x) => x.range === 'bytes=8-'), '应发出 Range: bytes=8-');
      } finally { s.server.close(); }
    }
  } finally {
    if (savedNoProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = savedNoProxy;
    if (savedNoProxyLower === undefined) delete process.env.no_proxy; else process.env.no_proxy = savedNoProxyLower;
  }
});

test('T14 全仓 ext-contract 与 build-index --check（各自独立干净检出）', () => {
  // ext-contract 会写出运行期文件（novel-writer/.novel-data 等），
  // 必须和索引校验用不同的 HEAD worktree，否则第二个门禁会被前一个的副作用污染。
  const ext = withCleanWorktree((snap) =>
    spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
      cwd: snap, encoding: 'utf8', timeout: 180000,
    }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);

  const idx = withCleanWorktree((snap) =>
    spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
      cwd: snap, encoding: 'utf8', timeout: 120000,
    }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
});
