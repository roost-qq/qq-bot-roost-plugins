#!/usr/bin/env node
/**
 * S02 · 翻唱扩展骨架契约测试（T1–T10）
 * =====================================
 *
 * 本文件同时是「修前必红」的证据来源：在基线 c458864 的独立 worktree 里
 * 只放这一份测试，T1–T8 应红（骨架文件还不存在），T9/T10 应绿（回归锁）。
 *
 * 跑法：
 *   node plugins/song-cover/test/contract.mjs        # 最终目录
 *   node _s02_preflight.mjs                          # 基线 worktree（改名放到根）
 *
 * 为什么 ROOT 用「向上找 index.json + scripts/build-index.mjs + test/ext-contract.mjs」：
 * 基线 worktree 不能建 plugins/song-cover/（空目录会让 build-index 读不出元信息而红），
 * 所以测试要被搬到仓库根跑。位置无关才能保证「同一份测试」两处都成立。
 *
 * 用例编号严格对齐 task.md §④：
 *   T1 清单合法 · T2 握手+版本 · T3 tools/list · T4 song_cover 桩返回
 *   T5 桩模块形状 · T6 config 默认/secret · T7 dataDir · T8 createActions
 *   T9 全仓 ext-contract · T10 build-index --check（后两条是回归锁，基线与改后都应绿）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 从任意位置向上找到插件仓根（三件套同时存在才算）。 */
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
const MANIFEST = path.join(EXT, 'plugin.json');
const SERVER = path.join(EXT, 'server.mjs');

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
/** 按 Unicode 码点计数：中文一个字算 1，不是 UTF-16 码元。 */
const cpLen = (s) => Array.from(String(s ?? '')).length;

/** S36：每次 MCP 会话的临时沙箱（数据目录 / launcher / 共享依赖），避免碰本机真实数据目录。 */
function sandboxEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-contract-'));
  return {
    dir,
    env: {
      ROOST_LAUNCHER_DIR: dir,
      SONG_COVER_DATA_DIR: path.join(dir, 'data'),
      ROOST_DEPS_DIR: path.join(dir, 'deps'),
    },
  };
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
}

/** 拉起 server.mjs 做一个最小 MCP 会话；进程提前退出立刻让所有等待失败（不干等超时）。 */
function rpcSession(t, env = {}, timeoutMs = 8000) {
  const sb = sandboxEnv();
  t?.after(() => cleanupDir(sb.dir));
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, ...sb.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let serial = 0;
  let stderr = '';
  const waits = new Map();
  const failAll = (err) => { for (const w of waits.values()) w.reject(err); waits.clear(); };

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
      let msg;
      try { msg = JSON.parse(line); } catch { failAll(new Error('stdout 出现非 JSON（协议通道被污染）：' + line.slice(0, 200))); return; }
      const w = waits.get(msg.id);
      if (w) { waits.delete(msg.id); w.resolve(msg); }
    }
  });
  child.on('error', (e) => failAll(new Error('起不来：' + e.message)));
  child.on('exit', (code) => failAll(new Error(`进程提前退出（code ${code}）${stderr ? '；stderr：' + stderr.slice(-400) : ''}`)));
  t?.after(() => { try { child.stdin.end(); child.kill(); } catch { /* 已退出 */ } });

  function rpc(method, params) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waits.delete(id);
        reject(new Error(`${method} 超时；stderr：${stderr.slice(-400)}`));
      }, timeoutMs);
      waits.set(id, {
        resolve: (m) => { clearTimeout(timer); resolve(m); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  return { rpc, child };
}

/** tools/call 后把 content[0].text 解析回对象（兼容传整条消息或只传 .result）。 */
function payloadOf(message) {
  const res = message && message.result ? message.result : message;
  assert.ok(res && Array.isArray(res.content) && res.content[0], 'tools/call 没有返回 content');
  assert.equal(typeof res.content[0].text, 'string', 'content[0].text 应为字符串');
  return JSON.parse(res.content[0].text);
}

const importFresh = async (file) => import(pathToFileURL(file).href + `?t=${Date.now()}_${Math.random()}`);

/* ------------------------------------------------------------------ */
/* T1 清单合法                                                          */
/* ------------------------------------------------------------------ */
test('T1 plugin.json 清单合法：scopes 恰四项 / secret 无 default / label ≤12 / usage ≤200', () => {
  assert.ok(fs.existsSync(MANIFEST), 'plugins/song-cover/plugin.json 不存在');
  const m = readJson(MANIFEST);

  assert.equal(m.api, 1, 'api 应为 1');
  assert.equal(m.kind, 'dsh-extension', 'kind 应为 dsh-extension');
  assert.equal(m.id, 'song-cover', 'id 应为 song-cover');
  assert.equal(m.transport, 'stdio', 'transport 应为 stdio');
  assert.equal(m.command, 'node', 'command 应为 node');
  assert.deepEqual(m.args, ['server.mjs'], "args 应为 ['server.mjs']");
  assert.deepEqual(m.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write'], "scopes 必须恰为 ['state:read','message:write','mood:write','agent:write']");

  // config：secret 不许写 default，且不许嵌 object
  const cfg = m.config ?? {};
  assert.ok(Object.keys(cfg).length > 0, 'config 不能为空');
  for (const [k, f] of Object.entries(cfg)) {
    assert.ok(f && typeof f === 'object', `config.${k} 应是对象`);
    assert.ok(typeof f.type === 'string', `config.${k}.type 应有`);
    if (f.secret) {
      assert.ok(!Object.hasOwn(f, 'default'), `secret 字段 ${k} 不许写 default（会明文下发面板）`);
      assert.equal(f.type, 'string', `secret 字段 ${k} 应为 string（不许嵌 object）`);
    }
  }
  // §9 要求的关键配置项都在
  for (const k of ['engine', 'rvcBackend', 'svcBackend', 'envRoot', 'pypiMirror', 'rvcVoice', 'svcVoice',
    'pitch', 'autoPitch', 'selfVoice', 'maxVoiceSec', 'clipStart', 'vocalVolume', 'instVolume',
    'timeoutMin', 'keepWork', 'neteaseCookie']) {
    assert.ok(Object.hasOwn(cfg, k), `config 缺少 §9 要求的字段 ${k}`);
  }
  assert.equal(cfg.neteaseCookie.secret, true, 'neteaseCookie 应为 secret');

  // ui
  assert.ok(m.ui && typeof m.ui === 'object', 'ui 应有');
  assert.equal(m.ui.page, 'page.html', 'ui.page 应为 page.html');
  assert.equal(m.ui.runtime, 'inprocess', 'ui.runtime 应为 inprocess');
  assert.equal(m.ui.entry, 'actions-v5.mjs', 'ui.entry 应为 actions-v5.mjs');
  assert.equal(m.ui.nav?.label, '翻唱', 'ui.nav.label 应为 翻唱');
  assert.ok(cpLen(m.ui.nav.label) <= 12, `ui.nav.label ≤12 字（实际 ${cpLen(m.ui.nav.label)}）`);

  const acts = m.ui.actions;
  assert.ok(Array.isArray(acts) && acts.length >= 1, 'ui.actions 必须非空数组');
  for (const a of acts) {
    assert.ok(a && typeof a.id === 'string' && a.id, 'action 必须有 id');
    assert.ok(typeof a.label === 'string' && a.label, `action ${a.id} 必须有 label`);
    assert.ok(cpLen(a.label) <= 12, `action ${a.id} 的 label ≤12 字（实际 ${cpLen(a.label)}：${a.label}）`);
  }
  const ids = acts.map((a) => a.id);
  for (const need of ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend']) {
    assert.ok(ids.includes(need), `ui.actions 缺少 ${need}`);
  }
  assert.equal(new Set(ids).size, ids.length, 'ui.actions 的 id 不许重复');

  // usage ≤200 码点，且是字符串
  assert.ok(typeof m.usage === 'string' && m.usage.trim(), 'usage 必填');
  assert.ok(cpLen(m.usage) <= 200, `usage ≤200 码点（实际 ${cpLen(m.usage)}）`);

  // 版本以清单为唯一真相，必须是非空字面量
  assert.ok(String(m.version || '').trim(), 'version 必须是非空字面量');
});

/* ------------------------------------------------------------------ */
/* T2 无宿主变量时能握手 + 版本一致                                      */
/* ------------------------------------------------------------------ */
test('T2 server.mjs 无宿主变量能 MCP 握手，serverInfo.version == 清单', async (t) => {
  assert.ok(fs.existsSync(SERVER), 'plugins/song-cover/server.mjs 不存在');
  const m = readJson(MANIFEST);
  const s = rpcSession(t, { ROOST_API_URL: '', ROOST_API_TOKEN: '' });

  const init = await s.rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'contract', version: '0' },
  });
  const si = init?.result?.serverInfo ?? {};
  assert.equal(si.name, m.id, 'serverInfo.name == 清单 id');
  assert.equal(String(si.version), String(m.version), 'serverInfo.version == 清单 version（不许在代码里写死版本号）');
  assert.ok(init.result.capabilities && typeof init.result.capabilities === 'object', 'capabilities 应为对象');

  const ping = await s.rpc('ping', {});
  assert.ok(ping.result && typeof ping.result === 'object', 'ping 回对象');
});

/* ------------------------------------------------------------------ */
/* T3 tools/list                                                        */
/* ------------------------------------------------------------------ */
test('T3 tools/list 返回 3 个工具，song_cover 的 song/chatId 必填', async (t) => {
  assert.ok(fs.existsSync(SERVER), 'server.mjs 不存在');
  const s = rpcSession(t, { ROOST_API_URL: '', ROOST_API_TOKEN: '' });
  const list = await s.rpc('tools/list', {});
  const tools = list?.result?.tools;
  assert.ok(Array.isArray(tools), 'tools/list 应返回数组');
  assert.equal(tools.length, 3, `tools/list 应恰好 3 个工具（实际 ${tools.length}）`);
  assert.deepEqual(tools.map((x) => x.name).sort(), ['song_cover', 'song_status', 'voice_convert'], '工具名应为 song_cover / song_status / voice_convert');

  const sc = tools.find((x) => x.name === 'song_cover');
  assert.ok(sc, '缺少 song_cover');
  const props = sc.inputSchema?.properties ?? {};
  assert.ok(props.song, 'song_cover 应有 song 参数');
  assert.ok(props.chatId, 'song_cover 应有 chatId 参数');
  assert.equal(sc.inputSchema.additionalProperties, false, 'song_cover 应 additionalProperties:false');
  assert.deepEqual([...sc.inputSchema.required].sort(), ['chatId', 'song'].sort(), 'song 与 chatId 必填');
});

/* ------------------------------------------------------------------ */
/* T4 song_cover 桩状态不崩、不空                                        */
/* ------------------------------------------------------------------ */
test('T4 song_cover 在桩状态返回 {ok:false,message}，不崩不空', async (t) => {
  assert.ok(fs.existsSync(SERVER), 'server.mjs 不存在');
  const s = rpcSession(t, { ROOST_API_URL: '', ROOST_API_TOKEN: '' });

  const res = await s.rpc('tools/call', { name: 'song_cover', arguments: { song: '测试歌', chatId: 'group:1' } });
  assert.ok(!res?.error, 'song_cover 不应返回 JSON-RPC error（应该走 result）');
  const p = payloadOf(res);
  assert.equal(p.ok, false, '桩状态 ok 应为 false');
  assert.ok(typeof p.message === 'string' && p.message.trim(), 'message 必须是非空字符串');

  // 漏传 chatId：给明确中文原因，不当成「主人」也不崩
  const bad = await s.rpc('tools/call', { name: 'song_cover', arguments: { song: '测试歌' } });
  assert.ok(!bad?.error, '漏 chatId 也不应返回 JSON-RPC error');
  const bp = payloadOf(bad);
  assert.equal(bp.ok, false, '漏 chatId 时 ok 应为 false');
  assert.ok(typeof bp.message === 'string' && /chatId/i.test(bp.message), '漏 chatId 时 message 应点明 chatId');
});

/* ------------------------------------------------------------------ */
/* T5 桩模块导出形状                                                    */
/* ------------------------------------------------------------------ */
test('T5 每个桩模块导出的函数/对象形状与 CONTRACT.md 一致', async () => {
  const lib = (f) => path.join(EXT, 'lib', f);

  const fnTable = {
    'netease.mjs': ['weapi', 'musicU', 'searchSongs', 'songUrl', 'account'],
    'zip.mjs': ['readZip'],
    'audio.mjs': ['probeDuration', 'readPcm', 'meanVolume', 'medianF0', 'mixArgs', 'fadeArgs', 'encodeSilk'],
    'pitch.mjs': ['medianF0', 'voiceKind', 'autoShift'],
    'segment.mjs': ['validateSongClip', 'clipWindow', 'clipCacheParts', 'clipFade'],
    'downloader.mjs': ['fetchFile'],
  };
  for (const [file, names] of Object.entries(fnTable)) {
    assert.ok(fs.existsSync(lib(file)), `lib/${file} 不存在`);
    const m = await importFresh(lib(file));
    for (const n of names) assert.equal(typeof m[n], 'function', `lib/${file} 应导出函数 ${n}`);
  }

  // 引擎默认对象：id/engine + 五方法 + installSteps/install
  // S30：只保留 Applio（云端在 cloud.mjs，单独由 cloud 套件测）
  const engines = {
    'applio.mjs': { id: 'applio', engine: 'rvc' },
  };
  for (const [file, { id, engine }] of Object.entries(engines)) {
    const p = lib(path.join('engines', file));
    assert.ok(fs.existsSync(p), `lib/engines/${file} 不存在`);
    const m = await importFresh(p);
    const e = m.default;
    assert.ok(e && typeof e === 'object', `lib/engines/${file} 默认导出应为对象`);
    assert.equal(e.id, id, `${file} 的 id 应为 ${id}`);
    assert.equal(e.engine, engine, `${file} 的 engine 应为 ${engine}`);
    for (const n of ['voices', 'importVoice', 'probe', 'convert', 'explainError', 'install']) {
      assert.equal(typeof e[n], 'function', `${file} 的方法 ${n} 应为函数`);
    }
    assert.ok(Array.isArray(e.installSteps), `${file} 的 installSteps 应为 string[]`);
  }

  // pipeline 工厂
  const pm = await importFresh(lib('pipeline.mjs'));
  assert.equal(typeof pm.createPipeline, 'function', 'pipeline.mjs 应导出 createPipeline');
  const pl = pm.createPipeline({});
  assert.ok(pl && typeof pl === 'object', 'createPipeline 应返回对象');
  for (const n of ['status', 'refreshStatus', 'request', 'voices', 'importModels', 'deleteVoice', 'search', 'account', 'resend', 'dispose']) {
    assert.equal(typeof pl[n], 'function', `pipeline 方法 ${n} 应为函数`);
  }

  // delivery 工厂
  const dm = await importFresh(lib('delivery.mjs'));
  assert.equal(typeof dm.createDelivery, 'function', 'delivery.mjs 应导出 createDelivery');
  const dl = dm.createDelivery({ apiUrl: '', token: '', dataDir: '' });
  assert.equal(typeof dl.sendVoice, 'function', 'delivery 应有 sendVoice');

  // queue 工厂
  const qm = await importFresh(lib('queue.mjs'));
  assert.equal(typeof qm.createQueue, 'function', 'queue.mjs 应导出 createQueue');
  const q = qm.createQueue({});
  for (const n of ['push', 'status', 'length', 'drain', 'dispose']) {
    assert.equal(typeof q[n], 'function', `queue 方法 ${n} 应为函数`);
  }
});

/* ------------------------------------------------------------------ */
/* T6 config 默认值 / secret                                            */
/* ------------------------------------------------------------------ */
test('T6 config.mjs 空配置回清单 default，secret 不入 default', async () => {
  const cfgPath = path.join(EXT, 'lib', 'config.mjs');
  assert.ok(fs.existsSync(cfgPath), 'lib/config.mjs 不存在');
  const cfg = await importFresh(cfgPath);
  const m = readJson(MANIFEST);

  assert.ok(cfg.DEFAULTS && typeof cfg.DEFAULTS === 'object', '应导出 DEFAULTS');
  assert.equal(typeof cfg.normalizeConfig, 'function', '应导出 normalizeConfig');
  assert.equal(typeof cfg.currentConfig, 'function', '应导出 currentConfig');

  const secretKeys = Object.entries(m.config).filter(([, f]) => f?.secret).map(([k]) => k);
  assert.ok(secretKeys.length >= 1, '至少应有一个 secret 字段（neteaseCookie）');
  for (const k of secretKeys) assert.ok(!Object.hasOwn(cfg.DEFAULTS, k), `secret ${k} 不许进 DEFAULTS`);

  const c = cfg.normalizeConfig({}, { neteaseCookie: '' });
  for (const [k, f] of Object.entries(m.config)) {
    if (f?.secret) continue;
    assert.deepEqual(c[k], f.default, `非 secret 字段 ${k} 应回清单 default`);
  }
  assert.equal(c.neteaseCookie, '', 'secret 从 secrets 合入，空时为空串');

  // currentConfig 空环境（无 config.json）不崩，且回清单默认
  const cc = cfg.currentConfig({
    config: {},
    secrets: {},
    env: { SONG_COVER_DATA_DIR: path.join(ROOT, '.s02-tmp-config') },
    root: EXT,
  });
  assert.equal(cc.engine, m.config.engine.default, 'currentConfig 空环境应回清单默认 engine');
  assert.deepEqual(cc.scopes ?? null, null, 'currentConfig 不应把 manifest 的其他字段混进配置');
});

/* ------------------------------------------------------------------ */
/* T7 dataDir 名字必须是 song-cover                                      */
/* ------------------------------------------------------------------ */
test('T7 dataDir 指向 extension-data/song-cover（与 S01 校验目录同名）', async () => {
  const cfgPath = path.join(EXT, 'lib', 'config.mjs');
  assert.ok(fs.existsSync(cfgPath), 'lib/config.mjs 不存在');
  const cfg = await importFresh(cfgPath);

  const norm = (p) => String(p).replace(/\\/g, '/');
  const d = cfg.dataDir({ ROOST_LAUNCHER_DIR: '/tmp/s02-launcher' });
  assert.ok(norm(d).endsWith('/extension-data/song-cover'), `dataDir 应以 extension-data/song-cover 结尾（实际 ${d}）`);
  assert.ok(cfg.launcherDir({ ROOST_LAUNCHER_DIR: '/tmp/s02-launcher' }) !== undefined, '应导出 launcherDir');

  const overridden = cfg.dataDir({ SONG_COVER_DATA_DIR: '/tmp/s02-custom' });
  assert.ok(norm(overridden).endsWith('/tmp/s02-custom'), 'SONG_COVER_DATA_DIR 应覆盖数据目录');

  // store.mjs 是完整实现，不是桩：应导出原子读写与路径拼装
  const storePath = path.join(EXT, 'lib', 'store.mjs');
  assert.ok(fs.existsSync(storePath), 'lib/store.mjs 不存在');
  const store = await importFresh(storePath);
  for (const n of ['ensureDir', 'atomicJson', 'readJson', 'pathsOf']) {
    assert.equal(typeof store[n], 'function', `store.mjs 应导出 ${n}`);
  }
  const paths = store.pathsOf('/tmp/s02-data');
  assert.ok(norm(paths.dataDir).endsWith('/tmp/s02-data'), 'pathsOf.dataDir');
  assert.ok(norm(paths.envDir).endsWith('/tmp/s02-data/env'), 'pathsOf.envDir');
  assert.ok(norm(paths.rvcVoicesDir).endsWith('/tmp/s02-data/voices/rvc'), 'pathsOf.rvcVoicesDir');
  assert.ok(norm(paths.svcVoicesDir).endsWith('/tmp/s02-data/voices/svc'), 'pathsOf.svcVoicesDir');
  assert.ok(norm(paths.cacheDir).endsWith('/tmp/s02-data/cache'), 'pathsOf.cacheDir');
  assert.ok(norm(paths.jobsDir).endsWith('/tmp/s02-data/jobs'), 'pathsOf.jobsDir');
  assert.ok(norm(paths.historyFile).endsWith('/tmp/s02-data/history.json'), 'pathsOf.historyFile');
  assert.ok(norm(paths.installFile).endsWith('/tmp/s02-data/install.json'), 'pathsOf.installFile');
});

/* ------------------------------------------------------------------ */
/* T8 createActions                                                     */
/* ------------------------------------------------------------------ */
test('T8 createActions 每个 action 都是函数、返回 promise 且 {ok:false}', async () => {
  const p = path.join(EXT, 'actions-v5.mjs');
  assert.ok(fs.existsSync(p), 'actions-v5.mjs 不存在');
  const mod = await importFresh(p);
  assert.equal(typeof mod.createActions, 'function', 'actions-v5.mjs 应导出 createActions');

  const acts = mod.createActions({
    config: {},
    secrets: {},
    env: { SONG_COVER_DATA_DIR: path.join(ROOT, '.s02-tmp-actions') },
    root: EXT,
  });
  const ids = ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend'];
  for (const id of ids) {
    assert.equal(typeof acts[id], 'function', `action ${id} 必须是函数（不许 undefined）`);
  }
  for (const id of ids) {
    const ret = acts[id]();
    assert.ok(ret && typeof ret.then === 'function', `action ${id} 返回的应是 promise`);
    const v = await ret;
    assert.ok(v && typeof v === 'object', `action ${id} 应 resolve 对象`);
    assert.equal(v.ok, false, `桩 action ${id} 应 ok:false`);
    assert.ok(typeof v.message === 'string' && v.message.trim(), `桩 action ${id} 应有非空 message`);
  }
});

/* ------------------------------------------------------------------ */
/* T9 全仓 ext-contract（回归锁：基线应绿，改后仍绿）                     */
/* ------------------------------------------------------------------ */
test('T9 全仓 node test/ext-contract.mjs 通过（含新扩展握手）', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'ext-contract.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180000,
    env: { ...process.env },
  });
  assert.equal(
    r.status,
    0,
    `ext-contract 退出码 ${r.status}\nSTDOUT:\n${(r.stdout || '').slice(-2000)}\nSTDERR:\n${(r.stderr || '').slice(-2000)}`,
  );
});

/* ------------------------------------------------------------------ */
/* T10 build-index --check（回归锁：基线应绿，改后仍绿）                  */
/* ------------------------------------------------------------------ */
/*
 * 为什么要用 HEAD 的干净快照，而不是原地跑：
 *   运行期会往插件目录里写不参与 git 的临时文件（如 novel-writer 的
 *   `.novel-data/`、其测试漏删的 `test/.tmp-panel-*`）。hashdir 会把它们算进
 *   sha256，于是一个先跑过其它插件测试的 live tree 会被 build-index 判成
 *   「索引和目录对不上」——那是测试顺序造成的假红，不是索引真的坏了。
 *   建一个 HEAD 的干净 worktree 再查，等于只比「已提交的 index ↔ 已提交的目录」，
 *   CI 里无论前面跑过谁的测试都稳定。
 */
test('T10 node scripts/build-index.mjs --check 通过（对 HEAD 干净快照）', () => {
  const runCheck = (cwd) =>
    spawnSync(process.execPath, [path.join(cwd, 'scripts', 'build-index.mjs'), '--check'], {
      cwd,
      encoding: 'utf8',
      timeout: 120000,
    });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's02-idx-'));
  const snap = path.join(tmpRoot, 'wt');
  const add = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', snap, 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  });

  let r;
  if (add.status === 0) {
    try {
      r = runCheck(snap);
    } finally {
      spawnSync('git', ['worktree', 'remove', '--force', snap], { cwd: ROOT, encoding: 'utf8' });
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
    }
  } else {
    // 非 git 环境（打包分发）退回原地检查
    r = runCheck(ROOT);
  }

  assert.equal(
    r.status,
    0,
    `build-index --check 退出码 ${r.status}\nSTDOUT:\n${r.stdout || ''}\nSTDERR:\n${r.stderr || ''}`,
  );
});
