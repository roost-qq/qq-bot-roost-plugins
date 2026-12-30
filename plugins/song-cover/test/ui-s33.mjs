#!/usr/bin/env node
/**
 * S33 · 恢复多标签页 + RVC 训练产物发现/导入 + HSVC/RVC 架构区分 + 试唱质量对齐（T1–T7）
 * ==========================================================================================
 * 背景：
 *  - 试唱效果差：cutSong 把片段降成 16 kHz 单声道；`--f0-method rmvpe` 跳过 HSVC 的 SwiftF0 音高复核；
 *    HSVC 应按官方文档用 auto + index-rate 0.30、按模型记录传 embedder；
 *  - 训练页被 S31 删掉，RVC 训练导出（logs/<名>/<名>_<N>e_<M>s.pth）不被 discoverVoices 识别；
 *  - 音色页把 HSVC 模型一律显示成 RVC。
 * 覆盖：
 *  T1 lib/pth-meta.mjs 读 .pth 元数据（HSVC / RVC v1,v2 / 训练检查点 / 损坏 / deflate）
 *  T2 discoverVoices：HSVC 主模型 + RVC 训练导出取最新、排除 G_/D_、architecture/imported
 *  T3 applio.convert argv：HSVC→auto+0.3+spin-v2；RVC→auto+0.5+contentvec；内嵌索引开 index-rate
 *  T4 pipeline.cutSong：44.1 kHz 保留声道、-ss/-t 在 -i 前；缓存键升 v2
 *  T5 page.html：6 标签页 + 训练卡 + 手动指南恢复；HSVC/RVC 分组与下拉标签；无 SVC/WebUI/DDSP/so-vits
 *  T6 actions-v5 voices：list/discover/import-discovered 带 architecture，导入后 imported 变 true
 *  T7 回归锁：干净 HEAD worktree build-index --check + ext-contract；无 CRLF
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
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
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s33-${tag}-`));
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's33-snap-'));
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

/* ------------------------- 构造假 .pth（zip + data.pkl） ------------------------- */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data));
    const body = e.method === 8 ? deflateRawSync(raw) : raw;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0, 6); head.writeUInt16LE(e.method || 0, 8);
    head.writeUInt32LE(0, 14); head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(name.length, 26);
    const l = Buffer.concat([head, name, body]); locals.push(l);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0, 8); c.writeUInt16LE(e.method || 0, 10);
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

/** 模拟 protocol-2 pickle 的 SHORT_BINUNICODE 键值对序列（Applio 元数据就是这种结构）。 */
function pklOf(pairs) {
  const parts = [Buffer.from([0x80, 0x02, 0x7d])];
  for (const [k, v] of pairs) {
    const kb = Buffer.from(k, 'utf8');
    const vb = Buffer.from(String(v), 'utf8');
    parts.push(Buffer.from([0x8c, kb.length]), kb, Buffer.from([0x8c, vb.length]), vb);
  }
  parts.push(Buffer.from([0x2e]));
  return Buffer.concat(parts);
}

/** 造 .pth：data.pkl 放元数据；big=true 时多放 1MB 权重占位让文件 >1MB。 */
function pthBuf(pairs, { method = 0, big = false } = {}) {
  const entries = [{ name: 'archive/data.pkl', data: pklOf(pairs), method }];
  if (big) entries.push({ name: 'archive/data/0', data: Buffer.alloc(1024 * 1024 + 64, 0), method: 0 });
  return makeZip(entries);
}
const HSVC_PAIRS = [
  ['architecture', 'hsvc'], ['version', 'v1'], ['f0', '1'], ['sr', '40k'],
  ['embedder_model', 'spin-v2'], ['feature_index', 'idx'], ['weight', 'w'],
];
const RVC_PAIRS = [
  ['weight', 'w'], ['config', 'c'], ['sr', '48000'], ['version', 'v2'],
  ['embedder_model', 'contentvec'], ['vocoder', 'HiFi-GAN'],
];
const G_PAIRS = [['model', 'm'], ['iteration', '200'], ['optimizer', 'o']];

/* ------------------------------------------------------------------ */
/* T1 readPthMeta                                                      */
/* ------------------------------------------------------------------ */
test('T1 readPthMeta：HSVC/RVC v1,v2/训练检查点/损坏文件/deflate 均能识别且不抛错', async () => {
  const mod = await importFresh(path.join(LIB, 'pth-meta.mjs'));
  const dir = tmp('t1');
  const hsvc = path.join(dir, 'hsvc.pth');
  writeFile(hsvc, pthBuf(HSVC_PAIRS));
  assert.deepEqual(mod.readPthMeta(hsvc), { architecture: 'hsvc', version: 'v1', embedderModel: 'spin-v2', embeddedIndex: true });

  const hsvcDeflate = path.join(dir, 'hsvc-deflate.pth');
  writeFile(hsvcDeflate, pthBuf(HSVC_PAIRS, { method: 8 }));
  assert.equal(mod.readPthMeta(hsvcDeflate).architecture, 'hsvc', 'deflate 压缩的 data.pkl 也应读出');

  const rvc = path.join(dir, 'rvc.pth');
  writeFile(rvc, pthBuf(RVC_PAIRS));
  assert.deepEqual(mod.readPthMeta(rvc), { architecture: 'rvc', version: 'v2', embedderModel: 'contentvec', embeddedIndex: false });

  const rvcV1 = path.join(dir, 'rvc1.pth');
  writeFile(rvcV1, pthBuf([['weight', 'w'], ['version', 'v1'], ['embedder_model', 'spin']]));
  assert.deepEqual(mod.readPthMeta(rvcV1), { architecture: 'rvc', version: 'v1', embedderModel: 'spin', embeddedIndex: false });

  const rvcEmbedded = path.join(dir, 'rvc-emb.pth');
  writeFile(rvcEmbedded, pthBuf([...RVC_PAIRS, ['feature_index', 'x']]));
  assert.equal(mod.readPthMeta(rvcEmbedded).embeddedIndex, true, 'RVC 内嵌 feature_index 应识别');

  const g = path.join(dir, 'G_1.pth');
  writeFile(g, pthBuf(G_PAIRS));
  assert.equal(mod.readPthMeta(g).architecture, '', '训练检查点不是推理模型，架构为空');

  const junk = path.join(dir, 'junk.pth');
  writeFile(junk, Buffer.from('not a zip'));
  assert.equal(mod.readPthMeta(junk).architecture, '', '损坏/非 zip 文件应静默返回空');
  assert.equal(mod.readPthMeta(path.join(dir, 'missing.pth')).architecture, '', '不存在的文件应静默返回空');
  assert.equal(mod.archOfFile(hsvc), 'hsvc');
});

/* ------------------------------------------------------------------ */
/* T2 discoverVoices                                                   */
/* ------------------------------------------------------------------ */
test('T2 discoverVoices：HSVC 主模型 + RVC 训练导出取最新权重；排除 G_/D_ 与未导出目录；带 architecture/imported', async () => {
  const { discoverVoices } = await importFresh(path.join(LIB, 'applio-discovered.mjs'));
  const root = tmp('t2');
  const logs = path.join(root, 'Applio', 'logs');
  writeFile(path.join(logs, 'HSVC语音', 'HSVC语音.pth'), pthBuf(HSVC_PAIRS, { big: true }));
  writeFile(path.join(logs, 'HSVC语音', 'HSVC语音.index'), 'IDX');
  writeFile(path.join(logs, 'RVC语音', 'RVC语音_10e_1130s.pth'), pthBuf(RVC_PAIRS, { big: true }));
  writeFile(path.join(logs, 'RVC语音', 'RVC语音_200e_22600s.pth'), pthBuf(RVC_PAIRS, { big: true }));
  writeFile(path.join(logs, 'RVC语音', 'G_2333333.pth'), pthBuf(G_PAIRS, { big: true }));
  writeFile(path.join(logs, 'RVC语音', 'D_2333333.pth'), pthBuf(G_PAIRS, { big: true }));
  writeFile(path.join(logs, 'RVC语音', 'RVC语音.index'), 'IDX');
  writeFile(path.join(logs, '未导出', 'G_1.pth'), pthBuf(G_PAIRS, { big: true }));
  writeFile(path.join(root, 'models', 'HSVC语音.pth'), pthBuf(HSVC_PAIRS, { big: true }));

  const list = discoverVoices(root);
  assert.equal(list.length, 2, `应发现 2 个可导入模型，实得：${JSON.stringify(list.map((x) => x.id))}`);
  const byId = new Map(list.map((x) => [x.id, x]));
  const rvc = byId.get('RVC语音');
  assert.ok(rvc, '应发现 RVC 训练导出 水月rvc 这类目录');
  assert.ok(rvc.pth.endsWith('RVC语音_200e_22600s.pth'), `RVC 应取 epoch/step 最大的导出权重：${rvc.pth}`);
  assert.equal(rvc.architecture, 'rvc');
  assert.equal(rvc.hasIndex, true);
  assert.equal(rvc.imported, false);
  assert.ok(rvc.size > 1024 * 1024);

  const hsvc = byId.get('HSVC语音');
  assert.ok(hsvc, '应发现 HSVC 主模型');
  assert.ok(hsvc.pth.endsWith('HSVC语音.pth'));
  assert.equal(hsvc.architecture, 'hsvc');
  assert.equal(hsvc.imported, true, 'models/ 已有同名 pth 应标 imported');
  assert.equal(byId.has('未导出'), false, '只有 G_/D_ 的目录不应被发现');
});

/* ------------------------------------------------------------------ */
/* T3 applio.convert argv                                              */
/* ------------------------------------------------------------------ */
test('T3 applio.convert argv：HSVC 用 auto+index-rate 0.3+spin-v2；RVC 用 auto+0.5+contentvec；内嵌索引也开 index-rate', async () => {
  const applio = (await importFresh(path.join(LIB, 'engines', 'applio.mjs'))).default;
  const PROBE = [
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.env.PROBE_RECORD, JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd() }));",
  ].join('\n');
  const savedPy = process.env.SONG_COVER_PYTHON;
  process.env.SONG_COVER_PYTHON = process.execPath;
  try {
    const runCase = async (tag, pairs, { index = true, embedded = false } = {}) => {
      const root = tmp(`t3-${tag}`);
      const proj = path.join(root, 'Applio');
      writeFile(path.join(proj, 'core.py'), PROBE);
      const pth = path.join(root, 'v.pth');
      const p = embedded ? [...pairs, ['feature_index', 'x']] : pairs;
      writeFile(pth, pthBuf(p));
      const idx = index ? path.join(root, 'v.index') : '';
      if (idx) writeFile(idx, 'IDX');
      const input = path.join(root, 'in.wav');
      const output = path.join(root, 'out.wav');
      writeFile(input, 'RIFF');
      writeFile(output, 'RIFF');
      const rec = path.join(root, 'record.json');
      process.env.PROBE_RECORD = rec;
      await applio.convert({
        input, output, root, pitch: 2, log: () => {},
        voice: { id: 'v', files: { pth, index: idx } },
      });
      const argv = JSON.parse(readText(rec)).argv;
      const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
      return { argv, flag };
    };

    const hsvc = await runCase('hsvc', HSVC_PAIRS);
    assert.equal(hsvc.flag('--f0-method'), 'auto', 'HSVC 应用 auto（RMVPE + SwiftF0 复核）');
    assert.equal(hsvc.flag('--index-rate'), '0.3', 'HSVC 官方推荐 index-rate 0.30');
    assert.equal(hsvc.flag('--embedder-model'), 'spin-v2', 'HSVC 应传模型记录的 embedder');
    assert.ok(hsvc.argv[hsvc.argv.indexOf('--index-path') + 1].endsWith('v.index'), '有外部 index 时传路径');
    assert.equal(hsvc.flag('--protect'), '0.33');

    const rvc = await runCase('rvc', RVC_PAIRS);
    assert.equal(rvc.flag('--f0-method'), 'auto');
    assert.equal(rvc.flag('--index-rate'), '0.5', 'RVC 保持 index-rate 0.5');
    assert.equal(rvc.flag('--embedder-model'), 'contentvec', 'RVC 传模型记录的 embedder');
    assert.ok(rvc.argv[rvc.argv.indexOf('--index-path') + 1].endsWith('v.index'));

    const rvcEmb = await runCase('rvc-emb', RVC_PAIRS, { index: false, embedded: true });
    assert.equal(rvcEmb.flag('--index-path'), '', '无外部 index 时 index-path 传空');
    assert.equal(rvcEmb.flag('--index-rate'), '0.5', '内嵌 feature_index 也要开 index-rate 才生效');

    const rvcNoIdx = await runCase('rvc-noidx', RVC_PAIRS, { index: false });
    assert.equal(rvcNoIdx.flag('--index-rate'), '0', '既无外部也无内嵌索引时 index-rate=0');
    assert.equal(rvcNoIdx.flag('--embedder-model'), 'contentvec');

    const plain = await runCase('plain', G_PAIRS, { index: true });
    assert.equal(plain.argv.includes('--embedder-model'), false, '读不到 embedder 时不传该参数');
    assert.equal(plain.flag('--index-rate'), '0.5');
  } finally {
    if (savedPy === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = savedPy;
    delete process.env.PROBE_RECORD;
  }
});

/* ------------------------------------------------------------------ */
/* T4 pipeline.cutSong 质量参数 + 缓存键 v2                             */
/* ------------------------------------------------------------------ */
test('T4 cutSong：44.1 kHz 保留声道、-ss/-t 在 -i 前（不再降成 16k 单声道）；缓存键前缀 v2', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('t4');
  const ffCalls = [];
  const engine = {
    id: 'applio', engine: 'rvc',
    probe: () => ({ ready: true, parts: { python: true }, message: 'ok' }),
    voices: () => [{ id: 'voice1', engine: 'rvc', backend: 'applio', architecture: 'hsvc', files: { pth: 'p.pth' }, hasIndex: false }],
    explainError: (m) => String(m),
    convert: async () => 'converted.wav',
  };
  const netease = {
    searchSongs: async () => [{ id: 'n1', name: '测试歌', artists: '某歌手', vip: false, durationSec: 200 }],
    songUrl: async () => ({ url: 'https://example.test/song.mp3', trial: false }),
    account: async () => ({ ok: true }),
  };
  const audio = {
    probeDuration: async () => 200,
    readPcm: async () => null,
    meanVolume: async () => -20,
    medianF0: () => 220,
    mixArgs: () => ['-y', 'mix.wav'],
    fadeArgs: () => 'afade=t=in:d=1',
    encodeSilk: async () => ({ silk: Buffer.from('SILK') }),
  };
  const pitch = { medianF0: () => 220, voiceKind: () => 'female', autoShift: () => 0 };
  const segment = {
    validateSongClip: () => ({ ok: true, clip: null }),
    clipWindow: (d, max) => ({ start: 60, length: Math.min(d, max) }),
    clipCacheParts: () => ['seg'],
    clipFade: () => '',
  };
  const separator = {
    separate: async () => ({ vocals: 'vocals.wav', inst: 'inst.wav' }),
  };
  const runProc = async (bin, args) => { ffCalls.push([bin, ...args]); return ''; };
  const pipeline = createPipeline({
    getConfig: () => ({
      engine: 'rvc', rvcBackend: 'applio', envRoot: '', maxVoiceSec: 120, clipStart: 'auto',
      autoPitch: false, pitch: 0, selfVoice: 'female', keepWork: true, timeoutMin: 20, neteaseCookie: '',
    }),
    dir,
    engines: { applio: engine },
    netease, audio, pitch, segment, separator, runProc,
    delivery: { sendVoice: async () => ({ ok: true }) },
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3DATA') }),
    onNotice: () => {}, log: () => {},
  });
  const req = await pipeline.request({ song: '测试歌', chatId: 'group:1' }, true);
  assert.equal(req.ok, true, `request 应入队：${JSON.stringify(req)}`);
  const histFile = path.join(dir, 'history.json');
  assert.equal(await waitFor(() => fs.existsSync(histFile)), true, '完成后应写 history.json');
  const hist = JSON.parse(readText(histFile));
  assert.equal(hist[0].ok, true, `任务应成功：${JSON.stringify(hist[0])}`);

  const cut = ffCalls.find((c) => c.some((x) => String(x).endsWith('part.wav')));
  assert.ok(cut, `应调用 ffmpeg 截取 part.wav：${JSON.stringify(ffCalls)}`);
  const args = cut.slice(1).map(String);
  assert.ok(args.includes('-ar') && args[args.indexOf('-ar') + 1] === '44100', `截取应输出 44.1 kHz：${args.join(' ')}`);
  assert.ok(!args.includes('16000'), `不应再降成 16 kHz：${args.join(' ')}`);
  assert.ok(!(args.includes('-ac') && args[args.indexOf('-ac') + 1] === '1'), `不应强制单声道：${args.join(' ')}`);
  const ss = args.indexOf('-ss');
  const inputIdx = args.indexOf('-i');
  assert.ok(ss >= 0 && inputIdx >= 0 && ss < inputIdx, `-ss 应在 -i 之前（快速定位）：${args.join(' ')}`);
  pipeline.dispose();

  // 缓存键前缀已升（S33 v2 → S35 v3）：同参数不同缓存键（旧缓存失效）
  const src = readText(path.join(LIB, 'pipeline.mjs'));
  assert.ok(src.includes("'v3', eng.id, eng.engine || eng.id"), 'cacheKey 版本应升到 v3');
  assert.ok(src.includes('architecture: v.architecture || \'\''), 'status().voices 应带 architecture');
});

/* ------------------------------------------------------------------ */
/* T5 page.html 静态                                                   */
/* ------------------------------------------------------------------ */
test('T5 page.html：6 标签页/训练卡/手动指南恢复；HSVC/RVC 分组与下拉标签；无 SVC/WebUI/DDSP/so-vits', () => {
  const html = readText(PAGE);
  const js = (html.match(/<script>([\s\S]*)<\/script>/) || [])[1] || '';
  assert.doesNotThrow(() => new Function(js), '页面脚本应通过语法检查');

  // 多标签页恢复
  assert.ok(/<nav class="tabs"/.test(html), '应恢复 <nav class="tabs"> 标签栏');
  for (const key of ['engine', 'voices', 'train', 'sound', 'source', 'test']) {
    assert.ok(html.includes(`data-tab="${key}"`), `应有 data-tab="${key}" 标签`);
    assert.ok(html.includes(`data-panel="${key}"`), `应有 data-panel="${key}" 面板`);
  }
  assert.ok(html.includes('id="trainCard"') && html.includes('id="btn-open-ui"') && html.includes('id="uiLogTail"'), '训练卡与 Applio 界面按钮应恢复');
  assert.ok(html.includes('id="manualGuide"'), '手动下载指南应恢复');
  assert.ok(html.includes('function showTab(') && html.includes('section[data-panel]'), 'showTab 应切回按 data-panel 切换');

  // S30 精简保留：无 SVC/WebUI/DDSP/so-vits
  for (const gone of ['准备 SVC 环境', 'DDSP-SVC', 'so-vits-svc', 'RVC-WebUI', 'value="svc"', 'id="engineCardSvc"', 'id="cfg-svcBackend"', 'id="cfg-svcVoice"']) {
    assert.ok(!html.includes(gone), `S33 页面不应再含「${gone}」`);
  }

  // HSVC / RVC 区分
  assert.ok(js.includes('function archLabel('), '应有 archLabel 按 architecture 标注');
  assert.ok(js.includes("if (v && v.architecture === 'hsvc') return 'HSVC'"), 'archLabel 应把 hsvc 标成 HSVC');
  assert.ok(js.includes("if (v && v.architecture === 'rvc') return 'RVC'"), 'archLabel 应把 rvc 标成 RVC');
  assert.match(js, /opt\.textContent\s*=\s*archLabel\(v\)\s*\+\s*' · '\s*\+\s*v\.id/, '音色下拉应按架构显示「HSVC · 名称」');
  assert.ok(!js.includes("(v.engine || '') + ' / ' + v.id"), '不应再显示「rvc / 名称」');
  assert.match(js, /const VOICE_GROUPS = \{\s*hsvc: 'HSVC 音色',\s*rvc: 'RVC 音色'/, 'VOICE_GROUPS 应区分 HSVC / RVC');
  assert.ok(js.includes("for (const key of ['hsvc', 'rvc', 'other'])"), '音色列表应按 hsvc/rvc/other 分组');
  assert.match(js, /span\.textContent = archLabel\(v\) \+ ' · ' \+ String\(v\.id/, '训练产物列表也应显示架构标签');

  // S32 历史 stage/detail 保留
  assert.ok(html.includes("'[' + (row.stage || '—') + '] '"), 'S32 的 renderHistory stage/detail 应保留');
});

/* ------------------------------------------------------------------ */
/* T6 actions-v5：voices list/discover/import 带 architecture            */
/* ------------------------------------------------------------------ */
test('T6 actions-v5：voices list/discover 带 architecture；import-discovered 复制最新权重并刷新 imported', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t6-data');
  const envRoot = tmp('t6-env');
  const logs = path.join(envRoot, 'Applio', 'logs');
  writeFile(path.join(logs, 'RVC语音', 'RVC语音_10e_1130s.pth'), pthBuf(RVC_PAIRS, { big: true }));
  writeFile(path.join(logs, 'RVC语音', 'RVC语音_200e_22600s.pth'), pthBuf(RVC_PAIRS, { big: true }));
  writeFile(path.join(logs, 'RVC语音', 'G_2333333.pth'), pthBuf(G_PAIRS, { big: true }));
  writeFile(path.join(logs, 'RVC语音', 'RVC语音.index'), 'IDX');
  writeFile(path.join(logs, 'HSVC语音', 'HSVC语音.pth'), pthBuf(HSVC_PAIRS, { big: true }));
  writeFile(path.join(envRoot, 'models', 'HSVC语音.pth'), pthBuf(HSVC_PAIRS, { big: true }));
  writeFile(path.join(envRoot, 'models', 'HSVC语音.index'), 'IDX');

  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir },
    root: EXT,
  });

  const list = await actions.voices({ op: 'list' });
  assert.equal(list.ok, true, `list 应成功：${JSON.stringify(list)}`);
  assert.deepEqual(list.data.map((v) => [v.id, v.architecture]), [['HSVC语音', 'hsvc']], '音色列表应带 architecture');

  const found = await actions.voices({ op: 'discover' });
  assert.equal(found.ok, true, `discover 应成功：${JSON.stringify(found)}`);
  const byId = new Map(found.data.map((v) => [v.id, v]));
  assert.equal(byId.get('RVC语音').architecture, 'rvc');
  assert.equal(byId.get('RVC语音').imported, false);
  assert.equal(byId.get('HSVC语音').architecture, 'hsvc');
  assert.equal(byId.get('HSVC语音').imported, true);

  const imp = await actions.voices({ op: 'import-discovered', ids: ['RVC语音'] });
  assert.equal(imp.ok, true, `import-discovered 应成功：${JSON.stringify(imp)}`);
  assert.ok(imp.data.added.includes('RVC语音'), `added 应含 RVC语音：${JSON.stringify(imp.data)}`);
  assert.ok(fs.existsSync(path.join(envRoot, 'models', 'RVC语音.pth')), '应复制到 models/RVC语音.pth');
  assert.ok(fs.existsSync(path.join(envRoot, 'models', 'RVC语音.index')), '应同时复制 index');

  const list2 = await actions.voices({ op: 'list' });
  const rvc = list2.data.find((v) => v.id === 'RVC语音');
  assert.ok(rvc && rvc.architecture === 'rvc', `导入后列表应显示 rvc：${JSON.stringify(list2.data)}`);
  const found2 = await actions.voices({ op: 'discover' });
  assert.equal(found2.data.find((v) => v.id === 'RVC语音').imported, true, '导入后 imported 应变 true');
});

/* ------------------------------------------------------------------ */
/* T7 回归锁 + 无 CRLF                                                 */
/* ------------------------------------------------------------------ */
test('T7 回归锁：干净 HEAD worktree build-index --check 退出 0、ext-contract 12/12；无 crlf', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1200)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, 'ext-contract 应 12/12');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
