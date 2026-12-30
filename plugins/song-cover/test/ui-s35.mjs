#!/usr/bin/env node
/**
 * S35 · AI 翻唱进度与按次参数（A/B/C：进度估算 + 按次覆盖 + waitSec 等待）
 * ========================================================================
 * A. 进度：lib/progress.mjs（stageProgress / progressOf / queueWithPos）；queue 记 stageStartedAt 与排队 taskId/pos；
 *    pipeline.status() 带 current.progress / elapsedMs / stageElapsedMs / queuePos，并回退读落盘 jobs/state.json
 *    （/sing 在另一进程跑时 MCP 的 song_status 也能看到）；history 行带 voice/pitch/cached。
 * B. 按次参数：request 接受 selfVoice / maxVoiceSec / clipStart / vocalVolume / instVolume（只影响本次任务，
 *    不改全局配置），非法值中文拒绝；覆盖参与截取/定调/混音/缓存键（缓存键前缀升 v3）。
 * C. 等待：server.mjs 的 song_status 支持 taskId（task.state=queued/running/done/unknown）与 waitSec（0–60 秒），
 *    song_cover 支持 waitSec（入队后等结果）；导出 statusFor / waitForTask 便于离线测试。
 * 覆盖：T1 progress 纯函数；T2 queue 状态落盘；T3 pipeline.status 进度+跨进程回退；T4 按次覆盖；
 *      T5 history 字段；T6 server 工具 schema 与等待；T7 文档 + 回归锁 + 无 CRLF。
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
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s35-${tag}-`));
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's35-snap-'));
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

/** 造一个可控的 pipeline 依赖集（离线 mock；convert 可注入自定义实现）。 */
function mkPipeDeps({ config = {}, dir = tmp('pipe'), convert, gate } = {}) {
  const calls = { convert: [], mix: [], ff: [] };
  const engine = {
    id: 'applio', engine: 'rvc',
    probe: () => ({ ready: true, parts: { python: true }, message: 'ok' }),
    voices: () => [{ id: 'voice1', engine: 'rvc', backend: 'applio', architecture: 'hsvc', files: { pth: 'p.pth' }, hasIndex: false }],
    explainError: (m) => String(m),
    convert: async (a) => {
      calls.convert.push(a);
      if (gate) await gate;
      if (convert) return convert(a);
      return a.output;
    },
  };
  const baseCfg = {
    engine: 'rvc', rvcBackend: 'applio', envRoot: '', maxVoiceSec: 120, clipStart: 'auto',
    autoPitch: false, pitch: 0, selfVoice: 'female', vocalVolume: 1, instVolume: 0.8,
    keepWork: true, timeoutMin: 20, neteaseCookie: '',
  };
  const audio = {
    probeDuration: async () => 200,
    readPcm: async () => Buffer.alloc(8000, 1),
    meanVolume: async () => -20,
    medianF0: () => 100,
    mixArgs: (opts) => { calls.mix.push(opts); return ['-y', 'mix.wav']; },
    fadeArgs: () => 'afade=t=in',
    encodeSilk: async () => ({ silk: Buffer.from('SILK'), durationSec: 30 }),
  };
  const pitch = { medianF0: () => 100, voiceKind: () => 'male', autoShift: (f0, self) => (self === 'female' ? 12 : 0) };
  const segment = {
    validateSongClip: (clip, max) => {
      if (clip && clip.durationSec > max) return { ok: false, message: `这次最多唱 ${max} 秒` };
      return { ok: true, clip: null };
    },
    clipWindow: (d, max, start) => ({ start: start === 'head' ? 0 : 60, length: max }),
    clipCacheParts: (clip, c) => [c.maxVoiceSec, c.clipStart],
    clipFade: () => '',
  };
  const netease = {
    searchSongs: async () => [{ id: 'n1', name: '测试歌', artists: '某歌手', vip: false, durationSec: 200 }],
    songUrl: async () => ({ url: 'https://example.test/n1.mp3', trial: false }),
    account: async () => ({ ok: true }),
  };
  const deps = {
    getConfig: () => ({ ...baseCfg, ...config }),
    dir,
    engines: { applio: engine },
    netease, audio, pitch, segment,
    separator: { separate: async () => ({ vocals: 'vocals.wav', inst: 'inst.wav' }) },
    delivery: { sendVoice: async () => ({ ok: true, id: 'm1' }) },
    runProc: async (bin, args) => { calls.ff.push([bin, ...args]); return ''; },
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3DATA') }),
    onNotice: () => {}, log: () => {}, now: () => Date.now(),
  };
  return { deps, calls };
}

/* ------------------------------------------------------------------ */
/* T1 progress 纯函数                                                  */
/* ------------------------------------------------------------------ */
test('T1 progress：阶段权重单调递增、progressOf 带 progress/queuePos/elapsedMs/stageElapsedMs、未知阶段 0', async () => {
  const mod = await importFresh(path.join(LIB, 'progress.mjs'));
  const stages = ['排队', '下载歌曲', '截取要唱的那一段', '分离人声和伴奏', '听原唱定变调', '换成她的声音', '混音', '淡入淡出', '编码语音条', '发送', '完成'];
  let prev = -1;
  for (const s of stages) {
    const p = mod.stageProgress(s);
    assert.ok(p >= prev, `阶段进度应单调：${s}=${p} 小于上一阶段 ${prev}`);
    assert.ok(p >= 0 && p <= 100, `${s} 进度应在 0..100`);
    prev = p;
  }
  assert.equal(mod.stageProgress('完成'), 100);
  assert.equal(mod.stageProgress('未知阶段'), 0);
  assert.equal(mod.progressOf(null), null);
  const cur = { taskId: 't1', title: '歌', stage: '换成她的声音', startedAt: 1000, stageStartedAt: 4000 };
  const v = mod.progressOf(cur, 6500);
  assert.equal(v.progress, 62);
  assert.equal(v.queuePos, 0);
  assert.equal(v.elapsedMs, 5500);
  assert.equal(v.stageElapsedMs, 2500);
  assert.equal(v.taskId, 't1');
  assert.deepEqual(mod.queueWithPos([{ taskId: 'a' }, { taskId: 'b' }]).map((q) => [q.taskId, q.pos]), [['a', 1], ['b', 2]]);
});

/* ------------------------------------------------------------------ */
/* T2 queue 落盘含 stageStartedAt 与排队 taskId/pos                     */
/* ------------------------------------------------------------------ */
test('T2 queue：current 记 stageStartedAt 并随 setStage 更新；queue 项带 taskId/pos 且写入 state.json', async () => {
  const { createQueue } = await importFresh(path.join(LIB, 'queue.mjs'));
  const dataDir = tmp('q');
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = createQueue({ max: 5, dataDir, workDir: tmp('qw'), log() {}, onDone() {} });
  let seenStage = null;
  q.push({
    taskId: 't1', title: '一', chatId: 'group:1',
    run: async (ctx) => { await delay(30); ctx.setStage('换成她的声音'); seenStage = ctx; await gate; return { ok: true }; },
  });
  q.push({ taskId: 't2', title: '二', chatId: 'group:2', run: async () => ({ ok: true }) });
  assert.equal(await waitFor(() => q.status().current && q.status().current.taskId === 't1' && q.status().current.stage === '换成她的声音'), true, '应进入换声阶段');
  const s = q.status();
  assert.equal(typeof s.current.stageStartedAt, 'number', 'current 应有 stageStartedAt');
  assert.ok(s.current.stageStartedAt - s.current.startedAt >= 20, 'setStage 后 stageStartedAt 应刷新（晚于 startedAt）');
  assert.deepEqual(s.queue.map((x) => [x.taskId, x.pos, x.query]), [['t2', 1, '二']], '排队项应带 taskId/pos');
  const disk = JSON.parse(readText(path.join(dataDir, 'jobs', 'state.json')));
  assert.equal(disk.current.stageStartedAt, s.current.stageStartedAt, 'state.json 应含 stageStartedAt');
  assert.equal(disk.queue[0].taskId, 't2', 'state.json 排队项应带 taskId');
  assert.equal(disk.queue[0].pos, 1);
  release();
  q.dispose();
});

/* ------------------------------------------------------------------ */
/* T3 pipeline.status 进度 + 跨进程回退读 state.json                    */
/* ------------------------------------------------------------------ */
test('T3 pipeline.status：current 带 progress/elapsedMs/queuePos；另一实例（模拟 MCP 进程）无内存队列时回退读落盘状态', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('t3');
  let release;
  const gate = new Promise((r) => { release = r; });
  const a = mkPipeDeps({ dir, gate });
  const pa = createPipeline(a.deps);
  const req = await pa.request({ song: '测试歌', chatId: 'group:1' }, true);
  assert.equal(req.ok, true, `应入队：${JSON.stringify(req)}`);
  assert.equal(await waitFor(() => {
    const c = pa.status().current;
    return c && c.taskId === req.taskId && c.stage === '换成她的声音';
  }), true, '应进入换声阶段');
  const st = pa.status();
  assert.equal(st.current.progress, 62, '换声阶段进度 62');
  assert.equal(st.current.queuePos, 0);
  assert.ok(st.current.elapsedMs >= 0 && st.current.stageElapsedMs >= 0, '应带耗时');
  assert.equal(typeof st.current.stageStartedAt, 'number');

  // 另一实例：自己的内存队列为空，应回退读 <dir>/jobs/state.json 看到同一任务与进度
  const b = mkPipeDeps({ dir });
  const pb = createPipeline(b.deps);
  const stb = pb.status();
  assert.ok(stb.current && stb.current.taskId === req.taskId, '第二实例应回退读到落盘 current');
  assert.equal(stb.current.progress, 62, '回退视图也带进度');
  release();
  assert.equal(await waitFor(() => (pa.status().history || []).some((h) => h.taskId === req.taskId && h.ok === true)), true, '任务应完成');
  pa.dispose();
  pb.dispose();
});

/* ------------------------------------------------------------------ */
/* T4 按次覆盖参数                                                     */
/* ------------------------------------------------------------------ */
test('T4 按次覆盖：selfVoice/maxVoiceSec/clipStart/vocalVolume/instVolume 生效且不改全局配置；非法值拒绝；缓存键区分音量', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('t4');
  const cfgObj = { autoPitch: true, maxVoiceSec: 120, selfVoice: 'female', vocalVolume: 1, instVolume: 0.8 };
  const m = mkPipeDeps({ dir, config: cfgObj });
  const p = createPipeline(m.deps);

  // 非法值中文拒绝
  const bad1 = await p.request({ song: '测试歌', chatId: 'group:1', maxVoiceSec: 10 }, true);
  assert.equal(bad1.ok, false);
  assert.match(String(bad1.message), /30～300/, `maxVoiceSec 越界应中文提示：${bad1.message}`);
  const bad2 = await p.request({ song: '测试歌', chatId: 'group:1', selfVoice: 'robot' }, true);
  assert.match(String(bad2.message), /female/, `selfVoice 非法应提示：${bad2.message}`);
  const bad3 = await p.request({ song: '测试歌', chatId: 'group:1', vocalVolume: 9 }, true);
  assert.match(String(bad3.message), /0\.2～2/, `vocalVolume 越界应提示：${bad3.message}`);
  const bad4 = await p.request({ song: '测试歌', chatId: 'group:1', durationSec: 150, maxVoiceSec: 120 }, true);
  assert.equal(bad4.ok, false, '时长超过按次 maxVoiceSec 应被拒');

  // 覆盖生效：maxVoiceSec=150 放行 150s；selfVoice=male 让 autoShift 变 0；音量进 mixArgs；clipStart=head 从 0 截
  const r = await p.request({
    song: '测试歌', chatId: 'group:1', durationSec: 150, maxVoiceSec: 150,
    selfVoice: 'male', clipStart: 'head', vocalVolume: 1.2, instVolume: 0.5,
  }, true);
  assert.equal(r.ok, true, `按次覆盖请求应入队：${JSON.stringify(r)}`);
  assert.equal(await waitFor(() => (p.status().history || []).some((h) => h.taskId === r.taskId && h.ok === true)), true, '任务应成功');
  const row1 = p.status().history.find((h) => h.taskId === r.taskId);
  assert.equal(row1.chatId, 'group:1', '成功历史应带来源会话');
  const art = p.listArtifacts();
  assert.equal(art.count, 1, '成功后应生成一个产物');
  assert.ok(String(art.items[0].title).includes('测试歌'), `产物标题应来自任务：${art.items[0].title}`);
  assert.equal(art.items[0].chatId, 'group:1', '产物应带来源会话');
  assert.equal(art.items[0].voice, 'voice1');
  assert.equal(art.items[0].durationSec, 30, '产物元数据应记录时长');
  assert.equal(m.calls.convert[0].pitch, 0, 'selfVoice=male + 男声原唱 → 自动变调 0');
  assert.equal(m.calls.mix[0].vol, 1.2, '人声音量覆盖生效');
  assert.equal(m.calls.mix[0].iv, 0.5, '伴奏音量覆盖生效');
  const cut = m.calls.ff.find((c) => c.some((x) => String(x).endsWith('part.wav')));
  assert.ok(cut && cut.includes('150'), `应按 maxVoiceSec=150 截取：${cut && cut.join(' ')}`);
  assert.equal(m.calls.convert[0].voice.id, 'voice1');

  // 全局配置未被改写
  assert.equal(cfgObj.selfVoice, 'female', '按次覆盖不应写回配置');
  assert.equal(cfgObj.vocalVolume, 1);
  assert.equal(cfgObj.maxVoiceSec, 120);

  // 第二次不带覆盖：用配置默认（female → 男声原唱 +12）
  const r2 = await p.request({ song: '测试歌', chatId: 'group:2' }, true);
  assert.equal(r2.ok, true);
  assert.equal(await waitFor(() => (p.status().history || []).some((h) => h.taskId === r2.taskId && h.ok === true)), true);
  assert.equal(m.calls.convert[1].pitch, 12, '不带覆盖时按配置 selfVoice=female → +12');
  assert.equal(m.calls.mix[1].vol, 1, '不带覆盖时按配置音量');

  // 缓存键区分音量：同歌同音色同 pitch，不同 vocalVolume 不能命中同一缓存
  const before = m.calls.convert.length;
  const r3 = await p.request({ song: '测试歌', chatId: 'group:3', vocalVolume: 0.6, instVolume: 0.8 }, true);
  assert.equal(r3.ok, true);
  assert.equal(await waitFor(() => (p.status().history || []).some((h) => h.taskId === r3.taskId && h.ok === true)), true);
  assert.equal(m.calls.convert.length, before + 1, '不同音量应重新制作（缓存键不同）');
  p.dispose();
});

/* ------------------------------------------------------------------ */
/* T5 history 行字段                                                   */
/* ------------------------------------------------------------------ */
test('T5 history：成功行带 voice/pitch/cached；失败行带 stage/detail 且 cached:false、voice/pitch 有值或 null', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('t5');
  const okM = mkPipeDeps({ dir });
  const pOk = createPipeline(okM.deps);
  const r = await pOk.request({ song: '测试歌', chatId: 'group:1' }, true);
  assert.equal(await waitFor(() => (pOk.status().history || []).some((h) => h.taskId === r.taskId)), true);
  const row = pOk.status().history.find((h) => h.taskId === r.taskId);
  assert.equal(row.ok, true);
  assert.equal(row.chatId, 'group:1', '成功行应带来源会话');
  assert.equal(row.voice, 'voice1');
  assert.equal(typeof row.pitch, 'number');
  assert.equal(typeof row.cached, 'boolean');
  pOk.dispose();

  const dir2 = tmp('t5b');
  const failM = mkPipeDeps({ dir: dir2, convert: async () => { throw new Error('CUDA out of memory'); } });
  const pFail = createPipeline(failM.deps);
  const rf = await pFail.request({ song: '测试歌', chatId: 'group:1', pitch: 3 }, true);
  assert.equal(rf.ok, true);
  assert.equal(await waitFor(() => (pFail.status().history || []).some((h) => h.taskId === rf.taskId)), true);
  const rowF = pFail.status().history.find((h) => h.taskId === rf.taskId);
  assert.equal(rowF.ok, false);
  assert.equal(rowF.chatId, 'group:1', '失败行也应带来源会话');
  assert.equal(rowF.stage, '换成她的声音');
  assert.ok(String(rowF.detail).includes('CUDA out of memory'));
  assert.equal(rowF.cached, false);
  assert.equal(rowF.voice, 'voice1', '失败行应带尝试的音色');
  assert.equal(rowF.pitch, 3, '失败行应带尝试的变调');
  pFail.dispose();
});

/* ------------------------------------------------------------------ */
/* T6 server 工具 schema + ai-status 最小就绪视图（S38 精简后）          */
/* ------------------------------------------------------------------ */
test('T6 server：S38 起不再暴露音色/进度/等待；aiStatus 只给 ready/enabled/engine/missing/message', async () => {
  const srv = await importFresh(path.join(EXT, 'server.mjs'));
  const ai = await importFresh(path.join(LIB, 'ai-status.mjs'));
  const sc = srv.TOOLS.find((t) => t.name === 'song_cover');
  for (const k of ['selfVoice', 'maxVoiceSec', 'clipStart', 'vocalVolume', 'instVolume']) {
    assert.ok(sc.inputSchema.properties[k], `song_cover 应保留按次参数 ${k}`);
  }
  assert.equal(sc.inputSchema.properties.voice, undefined, 'song_cover 不应再有 voice 参数');
  assert.equal(sc.inputSchema.properties.waitSec, undefined, 'song_cover 不应再有 waitSec');
  assert.ok(sc.description.includes('group:'), 'song_cover 描述应写明群聊 group: 前缀');
  const ss = srv.TOOLS.find((t) => t.name === 'song_status');
  assert.deepEqual(Object.keys(ss.inputSchema.properties), [], 'song_status 不应再有 taskId/waitSec 参数');
  const vc = srv.TOOLS.find((t) => t.name === 'voice_convert');
  assert.equal(vc.inputSchema.properties.voice, undefined, 'voice_convert 不应再有 voice 参数');

  const st = ai.aiStatus({
    ready: true, enabled: true, engine: 'applio', missing: [], message: '可以点歌了',
    voices: [{ id: 'v' }], current: { progress: 50 }, history: [{ voice: 'x' }],
    ffmpegPath: 'C:/x', envRoot: 'C:/y', queue: [{ taskId: 't' }],
  });
  assert.deepEqual(Object.keys(st).sort(), ['enabled', 'engine', 'message', 'missing', 'ready'], 'aiStatus 只保留 5 个字段');
  for (const hidden of ['voices', 'current', 'history', 'ffmpegPath', 'envRoot', 'queue']) {
    assert.equal(st[hidden], undefined, `aiStatus 不应返回 ${hidden}`);
  }
  const out = ai.statusTool({ status: () => ({ ready: false, enabled: false, engine: 'cloud', missing: ['FFmpeg'], message: '还差 FFmpeg', voices: [{ id: 'v' }] }) });
  assert.equal(out.ready, false);
  assert.deepEqual(out.missing, ['FFmpeg']);
  assert.equal(out.message, '还差 FFmpeg');
  assert.equal(out.enabled, false);
});

/* ------------------------------------------------------------------ */
/* T7 文档 + 回归锁 + 无 CRLF                                          */
/* ------------------------------------------------------------------ */
test('T7 文档与回归锁：README/CONTRACT 含 S35；干净 HEAD worktree build-index --check + ext-contract；无 crlf', () => {
  const readme = readText(path.join(EXT, 'README.md'));
  const contract = readText(path.join(EXT, 'lib', 'CONTRACT.md'));
  for (const kw of ['progress', 'waitSec', 'taskId', 'selfVoice', 'maxVoiceSec']) {
    assert.ok(readme.includes(kw), `README 应含 ${kw}`);
    assert.ok(contract.includes(kw), `CONTRACT 应含 ${kw}`);
  }
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1200)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}`);
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
