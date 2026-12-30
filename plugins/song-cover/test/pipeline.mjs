#!/usr/bin/env node
/**
 * S05 · 流水线 + 队列 + 语音条回传测试（T1–T12）
 * ==============================================
 * 跑法：node plugins/song-cover/test/pipeline.mjs
 * 修前必红：把本文件单独放到基线 f77181e 的独立 worktree 根下（改名 _s05_preflight.mjs）跑，
 *          T1–T11 应红（三个模块是 {ok:false,message:'S05 实现中'} 桩）、T12 应绿（回归锁）。
 *
 * 测试不依赖框架夹具、不改既有断言；所有临时文件放 os.tmpdir()。
 * 通过 createPipeline 的可注入 deps 用 mock 替换引擎/音源/音频/分离/delivery/进程/fetch，
 * 让真实编排逻辑离线跑完（task.md §④ T7 明确要求 mock 走完整条流水线）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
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
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s05-${tag}-`));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 6000) {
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's05-snap-'));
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
 * 构造一套完整的可注入 deps（真实编排逻辑 + mock 外部世界）。
 * extra.config 覆盖配置；extra.ready===false 让 probe 返回未就绪；
 * extra.deps 覆盖某个依赖（engineConvert / deliverySend / onNotice / meanVolume / now / queue / …）。
 */
function mkDeps(extra = {}) {
  const config = {
    engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot: '',
    maxVoiceSec: 120, clipStart: 'auto', vocalVolume: 1, instVolume: 0.8,
    autoPitch: false, pitch: 0, selfVoice: 'female', acapella: false,
    neteaseCookie: 'MUSIC_U=fake', keepWork: true, timeoutMin: 20,
    ...(extra.config || {}),
  };
  const dir = extra.dir || tmp('pipe');
  const o = extra.deps || {};
  const calls = o.calls || {};
  const engine = {
    id: 'applio', engine: 'rvc',
    probe: () => ({ ready: extra.ready !== false, parts: { python: true, engine: true }, message: extra.readyMsg || 'ok' }),
    voices: () => [{ id: 'voice1', engine: 'rvc', backend: 'applio', files: { pth: 'p.pth' }, hasIndex: false }],
    explainError: (m) => String(m),
    convert: o.engineConvert || (async ({ output }) => {
      calls.convert = (calls.convert || 0) + 1;
      writeFile(output, 'FAKE-WAV-DATA');
      return output;
    }),
  };
  const netease = {
    searchSongs: o.neteaseSearch || (async () => [
      { id: 'n1', name: '测试歌', artists: '某歌手', vip: false, durationSec: 200 },
    ]),
    songUrl: o.songUrl || (async () => ({ url: 'https://example.test/song.mp3', trial: false })),
    account: async () => ({ ok: true, nickname: 'tester', vip: false }),
  };
  const audio = {
    probeDuration: o.probeDuration || (async () => 200),
    readPcm: o.readPcm || (async () => Buffer.alloc(64000, 7)),
    meanVolume: o.meanVolume || (async () => -20),
    medianF0: o.medianF0 || (() => 220),
    mixArgs: () => ['-y', '-i', 'vocals.wav', 'out.wav'],
    fadeArgs: () => 'afade=t=in',
    encodeSilk: o.encodeSilk || (async () => ({ silk: Buffer.from('SILKDATA'), durationSec: 30, rms: 100 })),
  };
  const pitch = {
    medianF0: o.medianF0 || (() => 220),
    voiceKind: (f) => (Number(f) < 165 ? 'male' : 'female'),
    autoShift: () => 0,
  };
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
    separate: o.separate || (async (input, d) => {
      const v = path.join(d, 'vocals.wav'), i = path.join(d, 'inst.wav');
      writeFile(v, 'VOCALS'); writeFile(i, 'INST');
      return { vocals: v, inst: i };
    }),
  };
  const runProc = o.runProc || (async (cmd, args, opts) => { opts?.onLine?.('done'); return ''; });
  const fetchImpl = o.fetchImpl || (async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3DATA') }));
  return {
    getConfig: () => config,
    dir,
    engines: { 'applio': engine, 'rvc-webui': engine, 'svc-ddsp': engine, sovits: engine },
    netease, audio, pitch, segment, delivery, separator, runProc, fetchImpl,
    onNotice: o.onNotice || (() => {}),
    log: o.log || (() => {}),
    now: o.now || (() => Date.now()),
    queue: o.queue,
    calls,
  };
}

/* ------------------------------------------------------------------ */

test('T1 createQueue 串行：push 按序完成；队满拒绝', async () => {
  const { createQueue } = await importFresh(path.join(LIB, 'queue.mjs'));
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = createQueue({ max: 5, workDir: tmp('q1'), keepWork: true, log() {}, onDone() {} });
  const mk = (i, g) => ({ taskId: 't' + i, title: '歌' + i, chatId: 'group:1', run: async () => { if (g) await g; order.push(i); return { ok: true }; } });
  assert.equal(q.push(mk(0, gate)).ok, true, 'push 第 1 个应成功');
  assert.equal(q.push(mk(1)).ok, true, 'push 第 2 个应成功');
  assert.equal(q.push(mk(2)).ok, true, 'push 第 3 个应成功');
  await delay(60);
  assert.deepEqual(order, [], '第 1 个没放行前不应有任务完成（串行）');
  release();
  assert.equal(await waitFor(() => order.length === 3), true, '3 个任务应全部完成');
  assert.deepEqual(order, [0, 1, 2], '应按 push 顺序串行完成');

  const q2 = createQueue({ max: 2, workDir: tmp('q1b'), log() {}, onDone() {} });
  let rel2;
  const hold = new Promise((r) => { rel2 = r; });
  q2.push({ taskId: 'a', title: 'a', chatId: 'g', run: () => hold });
  q2.push({ taskId: 'b', title: 'b', chatId: 'g', run: () => hold });
  const full = q2.push({ taskId: 'c', title: 'c', chatId: 'g', run: () => hold });
  assert.equal(full.ok, false, '队满应拒绝');
  assert.ok(/太多|满|排队/.test(full.message || ''), `队满提示应中文且点明原因，实得：${full.message}`);
  rel2();
  q.dispose(); q2.dispose();
});

test('T2 queue.status() 形状 + 状态落盘 jobs/state.json 可读', async () => {
  const { createQueue } = await importFresh(path.join(LIB, 'queue.mjs'));
  const dataDir = tmp('qstate');
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = createQueue({ max: 5, dataDir, workDir: tmp('qw'), log() {}, onDone() {} });
  q.push({ taskId: 't1', title: '测试歌', chatId: 'group:9', run: async () => { await gate; return { ok: true }; } });
  assert.equal(await waitFor(() => q.status().current && q.status().current.taskId === 't1'), true, 'current 应反映正在跑的任务');
  const s = q.status();
  assert.ok('current' in s && 'queue' in s && 'length' in s, 'status 形状应含 current/queue/length');
  assert.equal(s.current.chatId, 'group:9');
  assert.equal(typeof s.length, 'number');
  assert.ok(Array.isArray(s.queue));
  const stateFile = path.join(dataDir, 'jobs', 'state.json');
  assert.equal(await waitFor(() => fs.existsSync(stateFile)), true, '状态应落盘到 jobs/state.json');
  const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(disk.current.taskId, 't1', '落盘内容应与 status 一致');
  release();
  q.dispose();
});

test('T3 delivery.sendVoice 用本地 HTTP server 断言 POST /send、body 含 voice+target、header 带 token', async () => {
  const { createDelivery } = await importFresh(path.join(LIB, 'delivery.mjs'));
  let got = null;
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      got = { method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(b) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, voice: { ok: true, id: 'm1' } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const d = createDelivery({ apiUrl: `http://127.0.0.1:${srv.address().port}/v1`, token: 'tok123', dataDir: tmp('del3') });
    const silkPath = path.join(tmp('silk3'), 'a.silk');
    writeFile(silkPath, Buffer.from('SILK-DATA'));
    const r = await d.sendVoice({ file: silkPath, scene: 'group', target: 'group:123' });
    assert.equal(r.ok, true, `发送应成功：${r.message}`);
    assert.ok(got, '服务端应收到请求');
    assert.equal(got.method, 'POST');
    assert.ok(/\/send$/.test(got.url), `应 POST 到 .../send，实得 ${got.url}`);
    assert.equal(got.auth, 'Bearer tok123', 'header 应带 Bearer token');
    assert.equal(got.body.voice, silkPath, 'body.voice 应是 SILK 绝对路径');
    assert.equal(got.body.target, 'group:123', 'body 应用 target 字段');
    assert.equal(got.body.scene, 'group');
  } finally { srv.close(); }
});

test('T4 delivery 无凭据返回 {ok:false,message} 不抛；dryRun 透传', async () => {
  const { createDelivery } = await importFresh(path.join(LIB, 'delivery.mjs'));
  const d0 = createDelivery({ apiUrl: '', token: '', dataDir: tmp('del4a') });
  const r0 = await d0.sendVoice({ file: path.join(tmp('f4'), 'x.silk'), scene: 'group', target: 'group:1' });
  assert.equal(r0.ok, false, '无凭据应 ok:false');
  assert.ok(/凭据|手动|没配|token/i.test(r0.message || ''), `无凭据提示应点明原因，实得：${r0.message}`);

  let body = null;
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      body = JSON.parse(b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, dryRun: true, voice: { ok: true, id: '' } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const d = createDelivery({ apiUrl: `http://127.0.0.1:${srv.address().port}/v1`, token: 't', dataDir: tmp('del4b') });
    const r = await d.sendVoice({ file: path.join(tmp('f4b'), 'x.silk'), scene: 'c2c', target: 'openid1' });
    assert.ok(r.dryRun === true, `dryRun 应透传，实得：${JSON.stringify(r)}`);
    assert.ok(body, '服务端应收到请求');
  } finally { srv.close(); }
});

test('T5 scene/target 规范化表驱动：qq:group / group / qq:c2c / 裸 openid', async () => {
  const { normalizeTarget } = await importFresh(path.join(LIB, 'delivery.mjs'));
  assert.equal(typeof normalizeTarget, 'function', 'delivery.mjs 应导出 normalizeTarget 纯函数');
  const cases = [
    ['qq:group:1', 'group', 'group:1'],
    ['group:22', 'group', 'group:22'],
    ['qq:c2c:openidA', 'c2c', 'openidA'],
    ['openidB', 'c2c', 'openidB'],
    ['qq:group:abc_def', 'group', 'group:abc_def'],
  ];
  for (const [input, scene, target] of cases) {
    assert.deepEqual(normalizeTarget(input), { scene, target }, `规范化 ${input}`);
  }
});

test('T6 pipeline.request 缺 chatId / 无权限 / 环境未就绪 / 队满 四类拒绝各给中文', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  {
    const p = createPipeline(mkDeps());
    const r = await p.request({ song: '测试' }, true);
    assert.equal(r.ok, false);
    assert.ok(/chatId|会话/.test(r.message || ''), `缺 chatId 提示：${r.message}`);
  }
  {
    const p = createPipeline(mkDeps());
    const r = await p.request({ song: '测试', chatId: 'group:1' }, () => false);
    assert.equal(r.ok, false);
    assert.ok(/权限|不许|不允许/.test(r.message || ''), `无权限提示：${r.message}`);
  }
  {
    const p = createPipeline(mkDeps({ ready: false, readyMsg: 'Python 没装' }));
    const r = await p.request({ song: '测试', chatId: 'group:1' }, true);
    assert.equal(r.ok, false);
    assert.ok(/环境|装好|没装|组件/.test(r.message || ''), `未就绪提示：${r.message}`);
  }
  {
    const fakeQueue = {
      push: () => ({ ok: true, taskId: 'x' }), status: () => ({}), length: () => 5,
      drain: () => ({}), dispose() {},
    };
    const p = createPipeline(mkDeps({ deps: { queue: fakeQueue } }));
    const r = await p.request({ song: '测试', chatId: 'group:1' }, true);
    assert.equal(r.ok, false);
    assert.ok(/太多|排队|满/.test(r.message || ''), `队满提示：${r.message}`);
  }
});

test('T7 pipeline.request 正常：立即返回 taskId，mock 走完整条流水线并调 delivery.sendVoice', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dataDir = tmp('p7');
  const { calls, ...deps } = mkDeps({
    dir: dataDir,
    deps: {
      calls: {},
      deliverySend: async (a) => {
        calls.send = (calls.send || 0) + 1;
        assert.equal(a.target, 'group:77', 'chatId 应先规范化再交给 delivery');
        return { ok: true, id: `m${calls.send}` };
      },
    },
  });
  const p = createPipeline(deps);
  const t0 = Date.now();
  const r = await p.request({ song: '测试歌', chatId: 'qq:group:77' }, true);
  assert.equal(r.ok, true, `request 应接下任务：${r.message}`);
  assert.ok(r.taskId, '应立即返回 taskId');
  assert.ok(Date.now() - t0 < 1000, 'request 应立即返回，不等流水线跑完');
  assert.equal(await waitFor(() => calls.send > 0), true, '流水线应跑完并调用 delivery.sendVoice');
  assert.ok(calls.convert >= 1, '应调用引擎 convert');
  assert.equal(await waitFor(() => (p.status().history || [])[0]?.ok === true), true, 'history 应记录成功');
});

test('T8 缓存命中：同 key 第二次不调 engine.convert', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dataDir = tmp('p8');
  const calls = {};
  const mk = () => {
    const { calls: _c, ...deps } = mkDeps({
      dir: dataDir,
      deps: { calls, engineConvert: async ({ output }) => { calls.convert = (calls.convert || 0) + 1; writeFile(output, 'FAKE-WAV'); return output; } },
    });
    return createPipeline(deps);
  };
  const p1 = mk();
  const r1 = await p1.request({ song: '同一首', chatId: 'group:1' }, true);
  assert.equal(r1.ok, true);
  assert.equal(await waitFor(() => calls.convert >= 1), true);
  assert.equal(calls.convert, 1);
  const p2 = mk();
  const r2 = await p2.request({ song: '同一首', chatId: 'group:1' }, true);
  assert.equal(r2.ok, true);
  assert.equal(await waitFor(() => (p2.status().history || []).length > 0), true);
  assert.equal(calls.convert, 1, '第二次同 key 应命中缓存，不再 convert');
});

test('T9 无人声：meanVolume 低 → 换下一版；3 版都无人声 → 中文失败', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const notices = [];
  let searched = 0;
  const { calls: _c, ...deps } = mkDeps({
    deps: {
      calls: {},
      neteaseSearch: async () => {
        searched++;
        return [1, 2, 3].map((i) => ({ id: `s${i}`, name: `第${i}版`, artists: '', vip: false, durationSec: 200 }));
      },
      meanVolume: async () => -60,
      onNotice: (chatId, text) => notices.push({ chatId, text }),
    },
  });
  const p = createPipeline(deps);
  const r = await p.request({ song: '纯音乐', chatId: 'group:vocal' }, true);
  assert.equal(r.ok, true, 'request 本身应接下任务');
  assert.equal(await waitFor(() => notices.length > 0), true, '失败应发中文提示，不一声不吭');
  assert.ok(/没有人声|纯音乐|伴奏|换/.test(notices.map((n) => n.text).join(' ')), `失败提示应中文可读：${JSON.stringify(notices)}`);
  assert.ok(searched >= 1, '应尝试下载多个候选版本');
  const hist = p.status().history || [];
  assert.ok(hist.length > 0 && hist[0].ok === false, 'history 应记录失败');
});

test('T10 失败限频：同 chatId 60 s 内只提示一次', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  let now = 1000;
  const notices = [];
  const { calls: _c, ...deps } = mkDeps({
    deps: {
      calls: {},
      now: () => now,
      meanVolume: async () => -60,
      onNotice: (chatId, text) => notices.push({ chatId, text, at: now }),
    },
  });
  const p = createPipeline(deps);
  assert.equal((await p.request({ song: 'A', chatId: 'group:same' }, true)).ok, true);
  assert.equal(await waitFor(() => notices.length >= 1), true);
  assert.equal((await p.request({ song: 'B', chatId: 'group:same' }, true)).ok, true);
  await delay(120);
  assert.equal(notices.length, 1, `同 chatId 60s 内只提示一次，实得 ${notices.length}`);
  now += 61000;
  assert.equal((await p.request({ song: 'C', chatId: 'group:same' }, true)).ok, true);
  assert.equal(await waitFor(() => notices.length >= 2), true, '超过 60s 应再提示一次');
  assert.equal(notices.length, 2);
});

test('T11 actions-v5 九动作都是函数、返回 promise；status/job 读落盘状态', async () => {
  const { createActions } = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('p11');
  writeFile(path.join(dataDir, 'jobs', 'state.json'), JSON.stringify({
    pid: process.pid, updatedAt: Date.now(),
    current: { taskId: 'tk1', title: '歌', stage: '换声', chatId: 'group:1', startedAt: 1 },
    queue: [], length: 0,
  }));
  const acts = createActions({ config: {}, secrets: {}, env: { SONG_COVER_DATA_DIR: dataDir }, root: EXT });
  const ids = ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend'];
  for (const id of ids) assert.equal(typeof acts[id], 'function', `action ${id} 必须是函数（不许 undefined）`);
  for (const id of ids) {
    const ret = acts[id]();
    assert.ok(ret && typeof ret.then === 'function', `action ${id} 应返回 promise`);
  }
  const st = await acts.status();
  assert.equal(st.ok, true, `status 应读到落盘状态：${JSON.stringify(st)}`);
  assert.equal(st.data.current.taskId, 'tk1', 'status 应返回落盘的 current');
  const jb = await acts.job({ taskId: 'tk1' });
  assert.equal(jb.ok, true, `job 应读到落盘状态：${JSON.stringify(jb)}`);
  assert.equal(jb.data.current.taskId, 'tk1');
});

test('T12 全仓 ext-contract + 干净检出 build-index --check（回归锁：改前改后都绿）', () => {
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
});
