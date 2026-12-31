/**
 * S40 · 被动回复透传 + 发送失败仍保留任务快照
 * =============================================
 * - delivery.sendVoice 透传 msgId / receivedAt / eventId / passive；
 * - pipeline.makeRun：优先用触发消息 msgId 走被动；没带时传 passive:true 让宿主自动取最近入站；
 * - 发送前先写 jobs/<taskId>.json，发送失败也能在面板「重发」；
 * - /sing 命令把 msg.msgId / msg.at 传给 pipeline.request；失败提示也带 passive:true。
 *
 * 跑法：node test/ui-s40.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '..');
const LIB = path.join(EXT, 'lib');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s40-${tag}-`));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true;
    await delay(20);
  }
  return false;
}

function mkPipeDeps({ dir = tmp('pipe'), delivery } = {}) {
  const deliveryCalls = [];
  const engine = {
    id: 'applio', engine: 'rvc',
    probe: () => ({ ready: true, parts: { python: true }, message: 'ok' }),
    voices: () => [{ id: 'voice1', engine: 'rvc', backend: 'applio', architecture: 'hsvc', files: { pth: 'p.pth' }, hasIndex: false }],
    explainError: (m) => String(m),
    convert: async (a) => a.output,
  };
  const baseCfg = {
    engine: 'rvc', rvcBackend: 'applio', envRoot: '', maxVoiceSec: 120, clipStart: 'auto',
    autoPitch: false, pitch: 0, selfVoice: 'female', vocalVolume: 1, instVolume: 0.8,
    keepWork: true, timeoutMin: 20, neteaseCookie: '',
  };
  const deps = {
    getConfig: () => baseCfg,
    dir,
    engines: { applio: engine },
    netease: {
      searchSongs: async () => [{ id: 'n1', name: '测试歌', artists: '某歌手', vip: false, durationSec: 200 }],
      songUrl: async () => ({ url: 'https://example.test/n1.mp3', trial: false }),
      account: async () => ({ ok: true }),
    },
    audio: {
      probeDuration: async () => 200,
      readPcm: async () => Buffer.alloc(8000, 1),
      meanVolume: async () => -20,
      medianF0: () => 100,
      mixArgs: () => ['-y', 'mix.wav'],
      fadeArgs: () => 'afade=t=in',
      encodeSilk: async () => ({ silk: Buffer.from('SILK'), durationSec: 30 }),
    },
    pitch: { medianF0: () => 100, voiceKind: () => 'male', autoShift: () => 0 },
    segment: {
      validateSongClip: () => ({ ok: true, clip: null }),
      clipWindow: () => ({ start: 0, length: 120 }),
      clipCacheParts: () => ['s'],
      clipFade: () => '',
    },
    separator: { separate: async () => ({ vocals: 'vocals.wav', inst: 'inst.wav' }) },
    delivery: {
      sendVoice: async (a) => {
        deliveryCalls.push(a);
        if (delivery) return delivery(a);
        return { ok: true, id: 'm1' };
      },
    },
    runProc: async () => '',
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') }),
    onNotice: () => {}, log: () => {}, now: () => Date.now(),
  };
  return { deps, deliveryCalls };
}

/* ------------------------------------------------------------------ */
/* T1 delivery 透传被动字段                                            */
/* ------------------------------------------------------------------ */
test('T1 delivery.sendVoice 透传 msgId/receivedAt/passive；不传时 body 不带这些键', async () => {
  const { createDelivery } = await importFresh(path.join(LIB, 'delivery.mjs'));
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      got.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, voice: { ok: true, id: 'm1' } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const d = createDelivery({ apiUrl: `http://127.0.0.1:${srv.address().port}/v1`, token: 't', dataDir: tmp('d') });
    await d.sendVoice({ file: 'x.silk', scene: 'group', target: 'group:1', msgId: 'M1', receivedAt: 12345, passive: true });
    await d.sendVoice({ file: 'x.silk', scene: 'c2c', target: 'u1' });
    assert.equal(got[0].msgId, 'M1');
    assert.equal(got[0].receivedAt, 12345);
    assert.equal(got[0].passive, true);
    assert.equal('msgId' in got[1], false, '没传 msgId 时不应带键');
    assert.equal('receivedAt' in got[1], false, '没传 receivedAt 时不应带键');
    assert.equal('passive' in got[1], false, '没传 passive 时不应带键');
  } finally { srv.close(); }
});

/* ------------------------------------------------------------------ */
/* T2 发送前写快照：发送失败也能重发                                    */
/* ------------------------------------------------------------------ */
test('T2 发送失败仍写 jobs/<taskId>.json；resend 不再报「成品不在了」并能重发成功', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('snap');
  let fail = true;
  const { deps, deliveryCalls } = mkPipeDeps({
    dir,
    delivery: () => (fail ? { ok: false, message: '这个群没有 group_push 授权，主动消息发不出去' } : { ok: true, id: 'm2' }),
  });
  const p = createPipeline(deps);
  const r = await p.request({ song: '测试歌', chatId: 'group:G1' }, true);
  assert.equal(r.ok, true, `入队应成功：${JSON.stringify(r)}`);
  assert.equal(await waitFor(() => (p.status().history || []).some((h) => h.taskId === r.taskId && h.ok === false)), true, '应记录发送失败');
  const snapFile = path.join(dir, 'jobs', `${r.taskId}.json`);
  assert.equal(fs.existsSync(snapFile), true, '发送失败也必须留下任务快照');
  const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  assert.equal(snap.taskId, r.taskId);
  assert.equal(snap.scene, 'group');
  assert.equal(snap.target, 'group:G1');
  assert.equal(fs.existsSync(snap.file), true, '快照指向的成品应存在');
  assert.equal(deliveryCalls[0].passive, true, '没带 msgId 时应传 passive:true 让宿主自动取最近入站');

  fail = false;
  const res = await p.resend(r.taskId);
  assert.equal(res.ok, true, `重发应成功：${JSON.stringify(res)}`);
  assert.equal(deliveryCalls.length, 2);
  assert.equal(deliveryCalls[1].file, snap.file);
  assert.equal(deliveryCalls[1].passive, true, '重发也走 passive:true');
  p.dispose();
});

/* ------------------------------------------------------------------ */
/* T3 带 msgId 的任务：发送传 msgId+receivedAt                          */
/* ------------------------------------------------------------------ */
test('T3 带 msgId/receivedAt 的任务发送时原样传给 delivery；失败提示 /v1/send 带 passive:true', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('msg');
  const notices = [];
  const { deps, deliveryCalls } = mkPipeDeps({ dir });
  deps.onNotice = (chatId, text) => notices.push({ chatId, text });
  const p = createPipeline(deps);
  const r = await p.request({
    song: '测试歌', chatId: 'group:G1', msgId: 'ROBOT1.0_xyz', receivedAt: 1798641960116,
  }, true);
  assert.equal(r.ok, true);
  assert.equal(await waitFor(() => deliveryCalls.length > 0), true);
  assert.equal(deliveryCalls[0].msgId, 'ROBOT1.0_xyz');
  assert.equal(deliveryCalls[0].receivedAt, 1798641960116);
  assert.equal(deliveryCalls[0].passive, undefined, '带显式 msgId 时不再额外传 passive:true');

  // 失败提示 body 带 passive:true
  const notice = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir2 = tmp('notice');
  let body = null;
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      if (req.url.endsWith('/send')) body = JSON.parse(b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((x) => srv.listen(0, '127.0.0.1', x));
  try {
    const { deps: d2 } = mkPipeDeps({ dir: dir2 });
    const baseCfg = d2.getConfig();
    d2.getConfig = () => ({ ...baseCfg, enabled: true });
    d2.apiUrl = `http://127.0.0.1:${srv.address().port}/v1`;
    d2.token = 't';
    d2.audio = { ...d2.audio, meanVolume: async () => -60 };
    d2.onNotice = undefined;
    d2.fetchImpl = async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/send')) {
        body = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }), arrayBuffer: async () => Buffer.from('MP3') };
    };
    const p2 = notice.createPipeline(d2);
    const r2 = await p2.request({ song: '测试歌', chatId: 'group:G1' }, true);
    assert.equal(r2.ok, true);
    assert.equal(await waitFor(() => body !== null), true, '失败提示应发 /v1/send');
    assert.equal(body.passive, true, '失败提示应带 passive:true');
    assert.equal(body.scene, 'group');
    p2.dispose();
  } finally { srv.close(); }
  p.dispose();
});

/* ------------------------------------------------------------------ */
/* T4 /sing 命令把 msg.msgId/at 传给 pipeline.request                   */
/* ------------------------------------------------------------------ */
test('T4 /sing 命令带 msg.msgId/at：入队任务带 msgId/receivedAt；发送走显式被动参数', async () => {
  const { createActions } = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dir = tmp('cmd');
  const { deps, deliveryCalls } = mkPipeDeps({ dir });
  const queue = {
    pushed: [],
    push(job) { this.pushed.push(job); return { ok: true, taskId: job.taskId }; },
    status: () => ({ current: null, queue: [], length: this.pushed.length }),
    length() { return this.pushed.length; },
    drain: () => ({}),
    dispose() {},
  };
  const acts = createActions({
    config: { enabled: true, ownerOnly: false },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dir, ROOST_API_URL: 'http://host.test/v1', ROOST_API_TOKEN: 'tok' },
    root: EXT,
    deps: {
      fetch: async (url) => {
        if (String(url).endsWith('/roost.call')) {
          return { status: 200, ok: true, json: async () => ({ ok: true, data: { level: 0, bucket: 'owner' } }) };
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, targets: [] }) };
      },
      pipelineDeps: {
        ...deps,
        queue,
        fetch: async (url) => (String(url).endsWith('/roost.call')
          ? { status: 200, ok: true, json: async () => ({ ok: true, data: { level: 0, bucket: 'owner' } }) }
          : { status: 200, ok: true, arrayBuffer: async () => Buffer.from('MP3'), json: async () => ({ ok: true }) }),
      },
    },
  });
  const r = await acts.test({
    command: { name: 'sing', args: ['测试歌'], content: '/sing 测试歌' },
    msg: {
      chat: { kind: 'group', groupId: 'G1', chatId: 'G1' },
      sender: { openid: 'u1' },
      msgId: 'ROBOT1.0_cmd',
      at: 1798641960116,
    },
  });
  assert.match(String(r.reply), /已接下/, `命令应入队：${r.reply}`);
  assert.equal(queue.pushed.length, 1);
  const job = queue.pushed[0];
  await job.run({ setStage() {} });
  assert.equal(await waitFor(() => deliveryCalls.length > 0), true);
  assert.equal(deliveryCalls[0].msgId, 'ROBOT1.0_cmd');
  assert.equal(deliveryCalls[0].receivedAt, 1798641960116);
});
