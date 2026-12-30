/**
 * S36 回归测试：残留任务状态过滤 + MCP 子进程 ffmpeg 兜底 + 契约测试数据隔离
 * ====================================================================
 * 跑法：node plugins/song-cover/test/ui-s36.mjs
 *
 * 背景：
 *  - 本机 AI 的 song_status 一直显示「测试歌 排队中」：test/contract.mjs T4 之前没隔离数据目录，
 *    在本机已装扩展时会往真实 extension-data 入队，进程被杀后 jobs/state.json 的 current 永久残留；
 *  - 同时 song_status 报 ffmpeg 未装好：宿主 ext-launcher 只透传白名单 env，MCP 子进程拿不到
 *    ROOST_DEPS_DIR，resolveFfmpeg 探测失败（面板 inprocess 路径有注入所以显示正常）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '..');
const LIB = path.join(EXT, 'lib');
const SERVER = path.join(EXT, 'server.mjs');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s36-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(readText(p));
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* T1 残留判定：活进程 / 死进程 / 旧格式超时                            */
/* ------------------------------------------------------------------ */
test('T1 snapshotStale：活 pid 有效、死 pid 残留、无 pid 旧快照按 2 小时超时；pidAlive 自身进程为真', async () => {
  const q = await importFresh(path.join(LIB, 'queue.mjs'));
  assert.equal(q.pidAlive(process.pid), true, '当前进程应判活');
  assert.equal(q.snapshotStale({ pid: process.pid, current: { taskId: 't1' } }), false, '活 pid 快照应有效');
  assert.equal(q.snapshotStale({ pid: 424242, current: { taskId: 't2' } }, { isAlive: () => false }), true, '死 pid 应判残留');
  const now = Date.now();
  assert.equal(q.snapshotStale({ current: { taskId: 't3', startedAt: now - 3 * 3600_000 } }, { now: () => now }), true, '无 pid 且 3 小时前的旧快照应判残留');
  assert.equal(q.snapshotStale({ current: { taskId: 't4', startedAt: now - 60_000 } }, { now: () => now }), false, '无 pid 但 1 分钟前仍有效（兼容旧格式）');
  assert.equal(q.snapshotStale(null), true, '空快照算残留');
  assert.equal(q.snapshotStale({ current: null, queue: [], length: 0 }), true, '没有任何时间戳的空快照算残留');
});

/* ------------------------------------------------------------------ */
/* T2 readQueueState：缺失 / 损坏 / 残留 → 空；有效 → 原样返回           */
/* ------------------------------------------------------------------ */
test('T2 readQueueState：文件缺失或损坏不抛错返回空队列；残留快照返回空；有效快照带 current/queue', async () => {
  const q = await importFresh(path.join(LIB, 'queue.mjs'));
  const dir = tmp('read');
  const file = path.join(dir, 'jobs', 'state.json');
  assert.deepEqual(q.readQueueState(file), { current: null, queue: [], length: 0 }, '缺失文件应返回空队列');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{bad json', 'utf8');
  assert.deepEqual(q.readQueueState(file), { current: null, queue: [], length: 0 }, '损坏 JSON 不应抛错');
  writeJson(file, { current: { taskId: 'ghost', title: '测试歌', stage: '排队', startedAt: 1 }, queue: [], length: 0 });
  assert.equal(q.readQueueState(file).current, null, '旧的无 pid 残留应被忽略');
  writeJson(file, { pid: 424242, current: { taskId: 'ghost2' }, queue: [], length: 0 });
  assert.equal(q.readQueueState(file, { isAlive: () => false }).current, null, '死 pid 快照应被忽略');
  writeJson(file, { pid: process.pid, updatedAt: Date.now(), current: { taskId: 'live', title: '在跑' }, queue: [{ taskId: 'q1', pos: 1 }], length: 1 });
  const live = q.readQueueState(file);
  assert.equal(live.current.taskId, 'live', '活 pid 快照应返回');
  assert.equal(live.queue.length, 1, '排队项应保留');
});

/* ------------------------------------------------------------------ */
/* T3 队列落盘带 pid/updatedAt；pipeline / actions-v5 忽略残留状态        */
/* ------------------------------------------------------------------ */
test('T3 落盘带 pid/updatedAt；pipeline.status 与 actions status/job 忽略残留 state.json，有效时正常返回', async () => {
  const { createQueue } = await importFresh(path.join(LIB, 'queue.mjs'));
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const { createActions } = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dir = tmp('stale');
  const stateFile = path.join(dir, 'jobs', 'state.json');

  // 队列落盘形状
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = createQueue({ max: 5, dataDir: dir, workDir: tmp('stale-w'), log() {}, onDone() {} });
  q.push({ taskId: 't1', title: '歌', chatId: 'group:1', run: async () => { await gate; return { ok: true }; } });
  await delay(80);
  const snap = readJson(stateFile);
  assert.equal(snap.pid, process.pid, 'state.json 应记录写入进程 pid');
  assert.equal(typeof snap.updatedAt, 'number', 'state.json 应记录 updatedAt');
  release();
  await delay(80);
  q.dispose();

  // 写一份残留：无 pid、8 小时前（模拟之前 contract T4 留下的测试歌）
  writeJson(stateFile, {
    current: { taskId: 'ghost', title: '测试歌', chatId: 'group:1', stage: '排队', startedAt: Date.now() - 8 * 3600_000, stageStartedAt: Date.now() - 8 * 3600_000 },
    queue: [], length: 0,
  });
  const mkDeps = () => ({
    getConfig: () => ({ engine: 'cloud', cloudApiUrl: '', enabled: true, maxVoiceSec: 120 }),
    dir, log: () => {}, now: () => Date.now(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
  });
  const p = createPipeline(mkDeps());
  const st = p.status();
  assert.equal(st.current, null, '残留状态不应显示成当前任务');
  assert.deepEqual(st.queue, [], '残留队列应为空');

  const acts = createActions({ config: { engine: 'cloud', cloudApiUrl: '' }, secrets: {}, env: { SONG_COVER_DATA_DIR: dir }, root: EXT });
  const s1 = await acts.status({});
  assert.equal(s1.ok, false, '没有真实任务时 status 应返回 ok:false');
  assert.match(String(s1.message), /还没有任务/, '应提示还没有任务而不是残留的测试歌');
  const j1 = await acts.job({});
  assert.equal(j1.ok, false, 'job 不应返回残留任务');

  // 有效快照（活 pid）应正常显示
  writeJson(stateFile, {
    pid: process.pid, updatedAt: Date.now(),
    current: { taskId: 'live1', title: '在唱', chatId: 'group:1', stage: '混音', startedAt: Date.now(), stageStartedAt: Date.now() },
    queue: [], length: 0,
  });
  const st2 = p.status();
  assert.equal(st2.current.taskId, 'live1', '活快照应显示当前任务');
  const s2 = await acts.status({});
  assert.equal(s2.ok, true, `活快照 status 应成功：${JSON.stringify(s2)}`);
  assert.equal(s2.data.current.taskId, 'live1');
  const j2 = await acts.job({ taskId: 'live1' });
  assert.equal(j2.ok, true, '活快照 job 应成功');
  p.dispose();
});

/* ------------------------------------------------------------------ */
/* T4 sharedDepsDir + MCP 子进程 ffmpeg 兜底                            */
/* ------------------------------------------------------------------ */
function fakeLauncher() {
  const launcher = tmp('launcher');
  const plat = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const ff = path.join(launcher, 'deps', 'node_modules', '@ffmpeg-installer', `${plat}-${arch}`, name);
  fs.mkdirSync(path.dirname(ff), { recursive: true });
  fs.writeFileSync(ff, 'stub');
  return { launcher, ff };
}

function mcpSongStatus(env) {
  const child = spawn(process.execPath, [SERVER], { cwd: EXT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let stderr = '';
  let serial = 0;
  const waits = new Map();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waits.get(msg.id);
      if (w) { waits.delete(msg.id); w(msg); }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => reject(new Error(`超时；stderr=${stderr.slice(-300)}`)), 8000);
    waits.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const finish = () => { try { child.stdin.end(); child.kill(); } catch { /* 已退出 */ } };
  return rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 's36', version: '0' } })
    .then(() => rpc('tools/call', { name: 'song_status', arguments: {} }))
    .then((res) => JSON.parse(res.result.content[0].text))
    .finally(finish);
}

test('T4 sharedDepsDir 优先显式 env、否则回退 <launcher>/deps；无 ROOST_DEPS_DIR 的 MCP 子进程仍能探到 ffmpeg', async () => {
  const cfg = await importFresh(path.join(LIB, 'config.mjs'));
  assert.equal(cfg.sharedDepsDir({ ROOST_DEPS_DIR: 'D:/x/deps', ROOST_LAUNCHER_DIR: 'D:/y' }, 'C:/y/extensions/song-cover'), 'D:/x/deps', '显式 ROOST_DEPS_DIR 优先');
  assert.equal(cfg.sharedDepsDir({}, 'C:/y/extensions/song-cover'), path.join('C:/y', 'deps'), '已安装布局按扩展所在 launcher 目录拼 deps');
  assert.equal(cfg.sharedDepsDir({ ROOST_LAUNCHER_DIR: 'D:/y' }, 'C:/repo/plugins/song-cover'), path.join('D:/y', 'deps'), '非安装布局（开发仓）回退 ROOST_LAUNCHER_DIR');

  const { launcher, ff } = fakeLauncher();
  const env = {
    PATH: '',
    SystemRoot: process.env.SystemRoot || '',
    ROOST_LAUNCHER_DIR: launcher,
    SONG_COVER_DATA_DIR: tmp('data'),
    ROOST_API_URL: '',
    ROOST_API_TOKEN: '',
    ROOST_EXT_CONFIG: JSON.stringify({ engine: 'cloud', cloudApiUrl: 'http://127.0.0.1:9/none' }),
  };
  const out = await mcpSongStatus(env);
  // S38 起 song_status 只返回最小就绪视图；云端 cover 模式 ready=true 需要 ffmpeg 探测成功
  assert.equal(out.ready, true, `MCP 子进程应能通过回退目录探到 ffmpeg 并就绪：${JSON.stringify(out)}`);
  assert.equal(out.missing.includes('FFmpeg'), false, 'missing 不应再包含 FFmpeg');
  assert.ok(String(out.message).includes('可以点歌了'), `就绪提示应正常：${out.message}`);
});

/* ------------------------------------------------------------------ */
/* T5 contract 测试隔离：rpcSession 带临时数据目录，不碰真实数据目录        */
/* ------------------------------------------------------------------ */
test('T5 contract.mjs rpcSession 注入 SONG_COVER_DATA_DIR / ROOST_LAUNCHER_DIR / ROOST_DEPS_DIR 沙箱', () => {
  const src = readText(path.join(HERE, 'contract.mjs'));
  const start = src.indexOf('function sandboxEnv');
  assert.ok(start >= 0, 'contract.mjs 应有 sandboxEnv');
  const end = src.indexOf('function cleanupDir', start);
  const block = src.slice(start, end > start ? end : start + 1200);
  assert.match(block, /mkdtempSync/, 'sandboxEnv 应为每次会话建临时沙箱');
  for (const key of ['SONG_COVER_DATA_DIR', 'ROOST_LAUNCHER_DIR', 'ROOST_DEPS_DIR']) {
    assert.ok(block.includes(`${key}:`), `sandboxEnv 应设置 ${key}`);
  }
  const rs = src.indexOf('function rpcSession');
  assert.ok(rs > start && src.slice(rs, rs + 400).includes('sandboxEnv()'), 'rpcSession 应使用 sandboxEnv()');
});
