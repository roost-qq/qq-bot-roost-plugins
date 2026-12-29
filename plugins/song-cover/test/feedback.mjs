#!/usr/bin/env node
/**
 * S09 · 唱完调心情（POST /v1/mood/nudge）+ 翻唱失败话术（POST /v1/llm.text）测试（T1–T14）
 * ======================================================================================
 * 跑法：node plugins/song-cover/test/feedback.mjs
 *
 * T1–T12 覆盖 S09 新行为；T13/T14 是回归锁（基线本来就绿，改后仍绿）：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 修前必红：把本文件单独放到基线 942a143 的独立 worktree（只放新测试）跑，
 *          T1–T12 应红（缺 feedback.mjs / nudgeMood / llmText / pipeline 接线 / 清单文档），
 *          T13/T14 应绿。原始输出见 handoff/S09-songcover-mood-llm/report.md §⑤。
 *
 * 跨平台（CI Ubuntu + Windows）：临时目录用 os.tmpdir()，网络全部 mock（注入 fetchImpl），
 * 不起真实 HTTP 服务；不重跑既有套件（align.mjs T13 / commands.mjs T11 已覆盖）。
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
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s09-${tag}-`));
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's09-snap-'));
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

/* --------------------------- 离线 mock 工厂 --------------------------- */

function fakeEngines({ ready = true } = {}) {
  const mk = (id, engine) => ({
    id, engine,
    probe: () => ({ ready, parts: { python: ready, engine: ready }, message: ready ? 'ok' : '环境未装好' }),
    voices: () => [{ id: engine === 'svc' ? 'svc1' : 'voice1', engine, backend: id, hasIndex: false }],
    explainError: (m) => String(m),
    convert: async ({ output }) => { writeFile(output, 'FAKE-WAV-DATA'); return output; },
  });
  const rvc = mk('applio', 'rvc');
  const svc = mk('svc-ddsp', 'svc');
  return { 'applio': rvc, 'rvc-webui': rvc, 'svc-ddsp': svc, sovits: svc };
}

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

const baseConfig = () => ({
  engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot: '',
  maxVoiceSec: 120, clipStart: 'auto', vocalVolume: 1, instVolume: 0.8,
  autoPitch: false, pitch: 0, selfVoice: 'female', acapella: false,
  neteaseCookie: '', keepWork: true, timeoutMin: 20,
  separatorModel: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt',
});

/**
 * 自建完整可注入 deps：真实 pipeline 编排 + 假引擎/队列/delivery/netease/audio/separator。
 * fetchImpl 记录每次调用：/mood/nudge、/llm.text 由 extra.moodFetch / extra.llmFetch 决定，
 * 其余（歌曲下载）返回 MP3 字节。
 */
function pipeHarness(extra = {}) {
  const dir = extra.dir || tmp('pipe');
  const queue = extra.queue || fakeQueue();
  const fetches = [];
  const notices = [];
  const logs = [];
  const fetchImpl = async (url, opts) => {
    const u = String(url);
    fetches.push({ url: u, opts });
    if (u.endsWith('/mood/nudge')) {
      if (extra.moodFetch) return extra.moodFetch(u, opts);
      return { status: 200, ok: true, json: async () => ({ ok: true, applied: true }) };
    }
    if (u.endsWith('/llm.text')) {
      if (extra.llmFetch) return extra.llmFetch(u, opts);
      return { status: 200, ok: true, json: async () => ({ ok: true, text: '好呀', model: 'm', ms: 1 }) };
    }
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') };
  };
  const deps = {
    getConfig: () => ({ ...baseConfig(), ...(extra.config || {}) }),
    dir,
    engines: fakeEngines({ ready: extra.ready !== false }),
    queue,
    separator: {
      separate: async (input, d) => {
        const v = path.join(d || dir, 'vocals.wav');
        const i = path.join(d || dir, 'inst.wav');
        writeFile(v, 'VOCALS');
        writeFile(i, 'INST');
        return { vocals: v, inst: i };
      },
    },
    delivery: { sendVoice: extra.deliverySend || (async () => ({ ok: true, id: 'm1' })) },
    netease: {
      searchSongs: extra.searchSongs || (async (q) => [{ id: 'n1', name: String(q || '测试歌'), artists: '', vip: false, durationSec: 200 }]),
      songUrl: extra.songUrl || (async () => ({ url: 'https://example.test/song.mp3', trial: false })),
      account: async () => ({ ok: true }),
    },
    audio: {
      probeDuration: extra.probeDuration || (async () => 60),
      readPcm: extra.readPcm || (async () => null),
      meanVolume: extra.meanVolume || (async () => -20),
      medianF0: () => 220,
      mixArgs: () => ['-y', '-i', 'vocals.wav', 'out.wav'],
      fadeArgs: () => 'afade=t=in',
      encodeSilk: async () => ({ silk: Buffer.from('SILK'), durationMs: 1000, durationSec: 30, rms: 100 }),
    },
    segment: {
      validateSongClip: () => ({ ok: true, clip: null }),
      clipWindow: (duration, max) => ({ start: 0, length: Math.min(duration, max) }),
      clipCacheParts: (clip, cfg) => [cfg.maxVoiceSec, cfg.clipStart],
      clipFade: () => '',
    },
    fetchImpl,
    runProc: async () => '',
    log: (m) => logs.push(String(m)),
    now: extra.now || (() => Date.now()),
    // 显式给空串，避免宿主环境变量渗进测试；需要凭据的用例显式传 apiUrl/token
    apiUrl: extra.apiUrl ?? '',
    token: extra.token ?? '',
    onNotice: extra.onNotice || ((chatId, text) => { notices.push({ chatId, text }); }),
  };
  return {
    p: extra.createPipeline(deps),
    dir, queue, fetches, notices, logs,
    hostCalls: () => fetches.filter((f) => /\/mood\/nudge$|\/llm\.text$/.test(String(f.url))),
    llmCalls: () => fetches.filter((f) => String(f.url).endsWith('/llm.text')),
    nudgeCalls: () => fetches.filter((f) => String(f.url).endsWith('/mood/nudge')),
  };
}

const NO_VOCAL_WHY = '搜到的几版都没有人声（像纯音乐或伴奏），换个说法试试（比如带上歌手名）';

/* ------------------------------------------------------------------ */
/* T1 cleanFailLine                                                    */
/* ------------------------------------------------------------------ */
test('T1 cleanFailLine：代码块/前导符/昵称/引号/空白/SILENT/LEAK/路径/截断', async () => {
  const { cleanFailLine } = await importFresh(path.join(LIB, 'feedback.mjs'));
  assert.equal(typeof cleanFailLine, 'function', 'lib/feedback.mjs 应导出 cleanFailLine');

  // 普通一句 ≤60 字原样返回
  assert.equal(cleanFailLine('好呀，这次没唱成，回头再给你唱～'), '好呀，这次没唱成，回头再给你唱～');
  // 去代码块，取首条非空行
  assert.equal(cleanFailLine('```js\nconsole.log(1)\n```\n好呀，没问题'), '好呀，没问题');
  assert.equal(cleanFailLine('第一句\n第二句'), '第一句');
  // 去 > / - / # / * 前导
  for (const s of ['> 好呀', '- 好呀', '# 好呀', '* 好呀', '  >  -  # 好呀']) {
    assert.equal(cleanFailLine(s), '好呀', `前导符应去掉：${s}`);
  }
  // 去昵称前缀
  for (const s of ['大肥鱼：好呀', '小鲸鱼: 好呀', '鲸鱼娘 ：好呀', '我: 好呀', '我：好呀']) {
    assert.equal(cleanFailLine(s), '好呀', `昵称前缀应去掉：${s}`);
  }
  // 去首尾引号与 **
  for (const s of ['「好呀」', '"好呀"', "'好呀'", '『好呀』', '**好呀**', '「**好呀**」', '“好呀”']) {
    assert.equal(cleanFailLine(s), '好呀', `引号/加粗应去掉：${s}`);
  }
  // 空白折叠
  assert.equal(cleanFailLine('好呀\t\t这次   没唱成'), '好呀 这次 没唱成');

  // 沉默 / 空
  for (const s of ['[沉默]', '【沉默】', '(沉默)', '（沉默）', '[ 沉默 ]']) {
    assert.equal(cleanFailLine(s), '', `沉默标记应返回空串：${s}`);
  }
  for (const s of ['', null, undefined, '   \n\t  ']) {
    assert.equal(cleanFailLine(s), '', `空输入应返回空串：${String(s)}`);
  }

  // LEAK 各词
  for (const w of ['error', 'ENOENT', 'traceback', 'http://x', 'https://x', 'api_key', 'api-key', 'token', '额度', '字节', '12 MB', '3GB']) {
    assert.equal(cleanFailLine(`这次出了 ${w} 问题`), '', `泄露词应返回空串：${w}`);
  }
  // 路径
  for (const p of [String.raw`C:\x`, 'C:/x', String.raw`\\srv\share`, '/usr/local/bin/']) {
    assert.equal(cleanFailLine(`文件在 ${p} 里`), '', `路径应返回空串：${p}`);
  }

  // >60 字含句末标点（位置 ≥4）截到该标点（含）
  for (const mark of ['。', '！', '？', '!', '?', '~', '～']) {
    const s = `前面四个字${mark}${'啊'.repeat(60)}`;
    assert.equal(cleanFailLine(s), `前面四个字${mark}`, `应在 ${mark} 处截断`);
  }
  // >60 字无句末标点截到 60 字
  const longPlain = '啊'.repeat(80);
  assert.equal(cleanFailLine(longPlain), '啊'.repeat(60));
  assert.equal(cleanFailLine(longPlain).length, 60);
  // 句末标点在第 1–3 字时仍截 60 字
  const early1 = `好！${'啊'.repeat(80)}`;
  assert.equal(cleanFailLine(early1), `好！${'啊'.repeat(58)}`);
  assert.equal(cleanFailLine(early1).length, 60);
  const early3 = `好呀啊？${'啊'.repeat(80)}`;
  assert.equal(cleanFailLine(early3), `好呀啊？${'啊'.repeat(56)}`);
  assert.equal(cleanFailLine(early3).length, 60);
});

/* ------------------------------------------------------------------ */
/* T2 failPrompt                                                       */
/* ------------------------------------------------------------------ */
test('T2 failPrompt：含《title》、内部原因与 why；why 空用「没说清」；多行与全部约束', async () => {
  const { failPrompt } = await importFresh(path.join(LIB, 'feedback.mjs'));
  assert.equal(typeof failPrompt, 'function', 'lib/feedback.mjs 应导出 failPrompt');

  const why = '搜到的几版都没有人声（像纯音乐或伴奏）';
  const p = failPrompt('红日', why);
  assert.equal(typeof p, 'string');
  assert.ok(p.includes('《红日》'), '应含《title》');
  assert.ok(p.includes('内部原因'), '应含「内部原因」');
  assert.ok(p.includes(why), '应含 why 原文');
  assert.ok(!p.includes('没说清'), 'why 非空时不应出现兜底「没说清」');
  for (const must of ['一句话', '口语', '不要出现路径', '只输出这一句话', '[沉默]']) {
    assert.ok(p.includes(must), `prompt 应含「${must}」`);
  }
  assert.ok(p.includes('\n'), '应返回多行字符串');

  assert.ok(failPrompt('红日', '').includes('没说清'), 'why 为空串应含「没说清」');
  assert.ok(failPrompt('红日').includes('没说清'), 'why 为 undefined 应含「没说清」');
  assert.ok(failPrompt('红日', undefined).includes('《红日》'));
});

/* ------------------------------------------------------------------ */
/* T3 nudgeMood 请求与成功                                             */
/* ------------------------------------------------------------------ */
test('T3 nudgeMood 请求与成功：URL/method/头/body 与 200 响应', async () => {
  const mod = await importFresh(path.join(LIB, 'hoststate.mjs'));
  assert.equal(typeof mod.nudgeMood, 'function', 'hoststate.mjs 应导出 nudgeMood');

  const calls = [];
  const r = await mod.nudgeMood({
    apiUrl: 'http://127.0.0.1:1234/v1',
    token: 'tok',
    delta: 0.2,
    reason: '唱完了「红日」',
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      return { status: 200, ok: true, json: async () => ({ ok: true, applied: true, valence: 0.2 }) };
    },
  });
  assert.deepEqual(r, { ok: true, applied: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:1234/v1/mood/nudge', '应拼 ${base}/mood/nudge（ROOST_API_URL 已含 /v1）');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer tok');
  assert.equal(calls[0].opts.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { delta: 0.2, reason: '唱完了「红日」' });
  assert.ok(calls[0].opts.signal, '应带超时 signal');

  // 末尾斜杠去掉
  const calls2 = [];
  const r2 = await mod.nudgeMood({
    apiUrl: 'http://127.0.0.1:1234/v1///', token: 'tok', delta: -0.1,
    fetchImpl: async (url, opts) => {
      calls2.push({ url, opts });
      return { status: 200, json: async () => ({ ok: true, applied: true }) };
    },
  });
  assert.equal(r2.ok, true);
  assert.equal(calls2[0].url, 'http://127.0.0.1:1234/v1/mood/nudge', '末尾斜杠应去掉');

  // applied 明确为 false 时如实返回
  const r3 = await mod.nudgeMood({
    apiUrl: 'http://127.0.0.1:1234/v1', token: 'tok', delta: 0.2,
    fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, applied: false }) }),
  });
  assert.deepEqual(r3, { ok: true, applied: false });
});

/* ------------------------------------------------------------------ */
/* T4 nudgeMood 守卫与失败                                             */
/* ------------------------------------------------------------------ */
test('T4 nudgeMood 守卫与失败：缺凭据/非法 delta 不发请求；reason 截 60；401/500/ok:false/非 JSON/抛错不抛', async () => {
  const mod = await importFresh(path.join(LIB, 'hoststate.mjs'));

  {
    let n = 0;
    const fetchImpl = async () => { n++; return { status: 200, json: async () => ({ ok: true, applied: true }) }; };
    const noCred = [
      await mod.nudgeMood({ apiUrl: '', token: 't', delta: 0.2, fetchImpl }),
      await mod.nudgeMood({ apiUrl: 'http://x/v1', token: '', delta: 0.2, fetchImpl }),
      await mod.nudgeMood({ token: 't', delta: 0.2, fetchImpl }),
      await mod.nudgeMood({ apiUrl: 'http://x/v1', delta: 0.2, fetchImpl }),
      await mod.nudgeMood({ fetchImpl }),
    ];
    for (const r of noCred) {
      assert.equal(r.ok, false, '缺凭据应 ok:false');
      assert.equal(r.applied, false);
      assert.equal(r.why, '没有宿主凭据');
    }
    for (const d of [0, NaN, Infinity, -Infinity, '0.2', undefined, null]) {
      const r = await mod.nudgeMood({ apiUrl: 'http://x/v1', token: 't', delta: d, fetchImpl });
      assert.equal(r.ok, false, `delta=${String(d)} 应失败`);
      assert.equal(r.applied, false);
      assert.equal(r.why, 'delta 必须是非零有限数字');
    }
    assert.equal(n, 0, '缺凭据或非法 delta 不应调用 fetch');
  }

  // reason 超 60 字被截到 60
  {
    const calls = [];
    const r = await mod.nudgeMood({
      apiUrl: 'http://x/v1', token: 't', delta: 0.2, reason: '长'.repeat(80),
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return { status: 200, json: async () => ({ ok: true, applied: true }) };
      },
    });
    assert.equal(r.ok, true);
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.reason.length, 60);
    assert.equal(body.reason, '长'.repeat(60));
  }
  // 空 reason 不出现在 body
  {
    const calls = [];
    const r = await mod.nudgeMood({
      apiUrl: 'http://x/v1', token: 't', delta: -0.3, reason: '   ',
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return { status: 200, json: async () => ({ ok: true, applied: true }) };
      },
    });
    assert.equal(r.ok, true);
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(Object.hasOwn(body, 'reason'), false, '空 reason 不应出现在 body');
    assert.equal(body.delta, -0.3);
  }

  // 失败响应
  const mk = (resp) => mod.nudgeMood({
    apiUrl: 'http://x/v1', token: 't', delta: 0.2,
    fetchImpl: async () => resp,
  });
  const cases = [
    ['401', await mk({ status: 401, json: async () => ({ ok: false, message: '没权限' }) })],
    ['500', await mk({ status: 500, json: async () => ({ ok: false }) })],
    ['200 ok:false', await mk({ status: 200, json: async () => ({ ok: false, message: '未配置' }) })],
    ['501 not_configured', await mk({ status: 501, json: async () => ({ ok: false, message: 'not_configured' }) })],
    ['non-json', await mk({ status: 200, json: async () => { throw new Error('bad json'); } })],
  ];
  for (const [label, r] of cases) {
    assert.equal(r.ok, false, `${label} 应 ok:false`);
    assert.equal(r.applied, false, `${label} 应 applied:false`);
    assert.equal(typeof r.why, 'string', `${label} 应有 why`);
    assert.ok(r.why.length > 0, `${label} why 不应为空`);
  }
  const rThrow = await mod.nudgeMood({
    apiUrl: 'http://x/v1', token: 't', delta: 0.2,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(rThrow.ok, false);
  assert.equal(rThrow.applied, false);
  assert.ok(/ECONNREFUSED/.test(rThrow.why), `抛错 why 应含原因：${rThrow.why}`);
});

/* ------------------------------------------------------------------ */
/* T5 llmText 请求与成功                                               */
/* ------------------------------------------------------------------ */
test('T5 llmText 请求与成功：URL/头/body 裁剪与夹取、无 extId、200 响应形状', async () => {
  const mod = await importFresh(path.join(LIB, 'hoststate.mjs'));
  assert.equal(typeof mod.llmText, 'function', 'hoststate.mjs 应导出 llmText');

  {
    const calls = [];
    const r = await mod.llmText({
      apiUrl: 'http://127.0.0.1:1234/v1',
      token: 'tok',
      prompt: '  说句话  ',
      maxTokens: 999,
      temperature: 2,
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return { status: 200, ok: true, json: async () => ({ ok: true, text: '好呀', model: 'm1', ms: 12 }) };
      },
    });
    assert.deepEqual(r, { ok: true, text: '好呀', model: 'm1', ms: 12 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:1234/v1/llm.text');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers.authorization, 'Bearer tok');
    assert.equal(calls[0].opts.headers['content-type'], 'application/json');
    assert.ok(calls[0].opts.signal, '应带超时 signal');
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.prompt, '说句话', 'prompt 应 trim');
    assert.equal(body.maxTokens, 400, 'maxTokens=999 应夹到 400');
    assert.equal(body.temperature, 1, 'temperature=2 应夹到 1');
    assert.equal(Object.hasOwn(body, 'system'), false, '未传 system 不应出现');
    assert.equal(Object.hasOwn(body, 'extId'), false, '不应自报 extId');
    assert.equal(Object.hasOwn(body, 'sel'), false, '不应传 sel');
  }
  {
    const calls = [];
    const r = await mod.llmText({
      apiUrl: 'http://127.0.0.1:1234/v1',
      token: 'tok',
      prompt: '长'.repeat(2100),
      system: '系'.repeat(1200),
      maxTokens: 1,
      temperature: -1,
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return { status: 200, json: async () => ({ ok: true, text: '好' }) };
      },
    });
    assert.equal(r.ok, true);
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.prompt.length, 2000, 'prompt 应截到 2000 字');
    assert.equal(body.system.length, 1000, 'system 应截到 1000 字');
    assert.equal(body.maxTokens, 16, 'maxTokens=1 应夹到 16');
    assert.equal(body.temperature, 0, 'temperature=-1 应夹到 0');
    assert.equal(r.model, '', '缺 model 时回空串');
    assert.equal(r.ms, 0, '缺 ms 时回 0');
  }
  {
    const calls = [];
    const r = await mod.llmText({
      apiUrl: 'http://127.0.0.1:1234/v1', token: 'tok', prompt: '嗨',
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return { status: 200, json: async () => ({ ok: true, text: '嗯' }) };
      },
    });
    assert.equal(r.ok, true);
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(Object.hasOwn(body, 'maxTokens'), false, '未传 maxTokens 不应出现该键');
    assert.equal(Object.hasOwn(body, 'temperature'), false, '未传 temperature 不应出现该键');
    assert.deepEqual(body, { prompt: '嗨' });
  }
});

/* ------------------------------------------------------------------ */
/* T6 llmText 守卫与失败                                               */
/* ------------------------------------------------------------------ */
test('T6 llmText 守卫与失败：缺凭据/空 prompt 不发请求；400/非 JSON/抛错/超时/text 非字符串均 ok:false 不抛', async () => {
  const mod = await importFresh(path.join(LIB, 'hoststate.mjs'));

  {
    let n = 0;
    const fetchImpl = async () => { n++; return { status: 200, json: async () => ({ ok: true, text: 'x' }) }; };
    const bads = [
      await mod.llmText({ apiUrl: '', token: 't', prompt: '嗨', fetchImpl }),
      await mod.llmText({ apiUrl: 'http://x/v1', token: '', prompt: '嗨', fetchImpl }),
      await mod.llmText({ apiUrl: 'http://x/v1', token: 't', prompt: '', fetchImpl }),
      await mod.llmText({ apiUrl: 'http://x/v1', token: 't', prompt: '   \n\t  ', fetchImpl }),
      await mod.llmText({ apiUrl: 'http://x/v1', token: 't', fetchImpl }),
      await mod.llmText({ fetchImpl }),
    ];
    for (const r of bads) {
      assert.equal(r.ok, false);
      assert.equal(typeof r.why, 'string');
    }
    assert.equal(n, 0, '缺凭据或空 prompt 不应调用 fetch');
  }

  {
    const r400 = await mod.llmText({
      apiUrl: 'http://x/v1', token: 't', prompt: '嗨',
      fetchImpl: async () => ({ status: 400, json: async () => ({ ok: false, message: '缺 prompt' }) }),
    });
    assert.equal(r400.ok, false);
    assert.ok(String(r400.why).includes('缺 prompt'), `why 应含「缺 prompt」：${r400.why}`);

    const rBadJson = await mod.llmText({
      apiUrl: 'http://x/v1', token: 't', prompt: '嗨',
      fetchImpl: async () => ({ status: 200, json: async () => { throw new Error('bad json'); } }),
    });
    assert.equal(rBadJson.ok, false);

    const rThrow = await mod.llmText({
      apiUrl: 'http://x/v1', token: 't', prompt: '嗨',
      fetchImpl: async () => { throw new Error('ETIMEDOUT timeout'); },
    });
    assert.equal(rThrow.ok, false);
    assert.ok(/timeout/i.test(String(rThrow.why)), `抛错 why 应含原因：${rThrow.why}`);

    const rAbort = await mod.llmText({
      apiUrl: 'http://x/v1', token: 't', prompt: '嗨',
      fetchImpl: async () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; },
    });
    assert.equal(rAbort.ok, false);

    const rNotStr = await mod.llmText({
      apiUrl: 'http://x/v1', token: 't', prompt: '嗨',
      fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, text: 123 }) }),
    });
    assert.equal(rNotStr.ok, false, '200 但 text 非字符串应 ok:false');

    const rOkFalse = await mod.llmText({
      apiUrl: 'http://x/v1', token: 't', prompt: '嗨',
      fetchImpl: async () => ({ status: 200, json: async () => ({ ok: false, message: '模型报错：x' }) }),
    });
    assert.equal(rOkFalse.ok, false);
  }
});

/* ------------------------------------------------------------------ */
/* T7 pipeline 成功出歌调心情                                          */
/* ------------------------------------------------------------------ */
test('T7 pipeline 成功出歌调心情：恰一次 /mood/nudge、delta=0.2、reason 唱完了「测试歌」；宿主失败不影响出歌', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));

  {
    const h = pipeHarness({ createPipeline, apiUrl: 'http://127.0.0.1:9/v1', token: 't' });
    const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true, `request 应接下：${r.message}`);
    assert.equal(h.queue.pushed.length, 1);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, true, `任务应成功：${JSON.stringify(done)}`);
    const nudges = h.nudgeCalls();
    assert.equal(nudges.length, 1, '应恰调一次 /mood/nudge');
    assert.equal(nudges[0].url, 'http://127.0.0.1:9/v1/mood/nudge');
    assert.equal(nudges[0].opts.method, 'POST');
    assert.equal(nudges[0].opts.headers.authorization, 'Bearer t');
    assert.equal(nudges[0].opts.headers['content-type'], 'application/json');
    const body = JSON.parse(nudges[0].opts.body);
    assert.equal(body.delta, 0.2, 'delta 应恰为 0.2');
    assert.ok(body.delta > 0 && body.delta <= 0.5, 'delta 应在 (0, 0.5]');
    assert.equal(body.reason, '唱完了「测试歌」');
    assert.ok(body.reason.length <= 60);
    const hist = h.p.status().history || [];
    assert.equal(hist[0]?.ok, true, 'history 首条应 ok:true');
  }

  // 宿主 500：只写日志，不影响出歌
  {
    const h = pipeHarness({
      createPipeline, apiUrl: 'http://127.0.0.1:9/v1', token: 't',
      moodFetch: async () => ({ status: 500, json: async () => ({ ok: false, message: '写心情失败' }) }),
    });
    const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, true, '心情接口 500 不应影响出歌');
    assert.equal(h.nudgeCalls().length, 1);
    assert.equal((h.p.status().history || [])[0]?.ok, true);
    assert.ok(h.logs.some((l) => l.includes('唱完没调成心情')), '失败应写日志');
  }

  // 宿主请求抛错：只写日志，不影响出歌
  {
    const h = pipeHarness({
      createPipeline, apiUrl: 'http://127.0.0.1:9/v1', token: 't',
      moodFetch: async () => { throw new Error('ECONNREFUSED'); },
    });
    const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, true, '心情接口抛错不应影响出歌');
    assert.equal(h.nudgeCalls().length, 1);
    assert.equal((h.p.status().history || [])[0]?.ok, true);
    assert.ok(h.logs.some((l) => l.includes('唱完没调成心情')), '失败应写日志');
  }
});

/* ------------------------------------------------------------------ */
/* T8 pipeline dryRun / 发送失败不调心情                               */
/* ------------------------------------------------------------------ */
test('T8 pipeline dryRun / 发送失败不调心情', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));

  {
    const h = pipeHarness({
      createPipeline, apiUrl: 'http://127.0.0.1:9/v1', token: 't',
      deliverySend: async () => ({ dryRun: true }),
    });
    const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, false);
    assert.equal(done.dryRun, true);
    assert.equal(h.nudgeCalls().length, 0, 'dryRun 不应调 /mood/nudge');
  }
  {
    const h = pipeHarness({
      createPipeline, apiUrl: 'http://127.0.0.1:9/v1', token: 't',
      deliverySend: async () => ({ ok: false, message: '发送失败' }),
    });
    const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, false);
    assert.equal(done.message, '发送失败');
    assert.equal(h.nudgeCalls().length, 0, '发送失败不应调 /mood/nudge');
    assert.equal(await waitFor(() => h.notices.length > 0), true, '发送失败仍应走失败提示');
  }
  // 阳性对照：同一套 harness 真实送达时应调 /mood/nudge，证明上面「不调」的观测不是空真
  {
    const h = pipeHarness({ createPipeline, apiUrl: 'http://127.0.0.1:9/v1', token: 't' });
    const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, true);
    assert.equal(h.nudgeCalls().length, 1, '阳性对照：真实送达应恰调一次 /mood/nudge');
  }
});

/* ------------------------------------------------------------------ */
/* T9 pipeline 失败话术走 llm.text                                     */
/* ------------------------------------------------------------------ */
test('T9 pipeline 失败话术走 llm.text：清洗后一句替换默认文案、prompt 含《测试歌》与 why', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const line = '哎呀这次没唱成，回头再给你唱好不好～';
  const h = pipeHarness({
    createPipeline,
    apiUrl: 'http://127.0.0.1:9/v1',
    token: 't',
    meanVolume: async () => -60,
    llmFetch: async () => ({ status: 200, json: async () => ({ ok: true, text: line, model: 'm', ms: 5 }) }),
  });
  const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
  assert.equal(r.ok, true);
  const done = await h.queue.pushed[0].run({ setStage() {} });
  assert.equal(done.ok, false);
  assert.equal(await waitFor(() => h.notices.length > 0), true, '失败应发提示');
  assert.equal(h.notices[0].chatId, 'group:1');
  assert.equal(h.notices[0].text, line, 'onNotice 应收到清洗后的模型一句');
  assert.notEqual(h.notices[0].text, `「测试歌」：${done.message}`, '不应是默认拼接文案');
  assert.ok(h.notices[0].text !== '好呀', '不应落到 harness 默认 mock 文案');

  const llm = h.llmCalls();
  assert.equal(llm.length, 1, '应恰调一次 /llm.text');
  assert.equal(llm[0].url, 'http://127.0.0.1:9/v1/llm.text');
  assert.equal(llm[0].opts.method, 'POST');
  assert.equal(llm[0].opts.headers.authorization, 'Bearer t');
  assert.equal(llm[0].opts.headers['content-type'], 'application/json');
  const body = JSON.parse(llm[0].opts.body);
  assert.ok(body.prompt.includes('《测试歌》'), 'prompt 应含《测试歌》');
  assert.ok(body.prompt.includes('没有人声'), 'prompt 应含失败 why 关键字「没有人声」');
  assert.equal(body.maxTokens, 120);
  assert.equal(body.temperature, 0.7);
  assert.equal(Object.hasOwn(body, 'extId'), false);
  assert.equal((h.p.status().history || [])[0]?.ok, false, 'history 应记录失败');
});

/* ------------------------------------------------------------------ */
/* T10 失败话术回退                                                    */
/* ------------------------------------------------------------------ */
test('T10 失败话术回退：无凭据不调模型；[沉默]/泄露/500/ok:false/抛错/非 JSON 均回退默认「测试歌」：why', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));

  const runFail = async (extra = {}) => {
    const h = pipeHarness({ createPipeline, meanVolume: async () => -60, ...extra });
    const r = await h.p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, false);
    assert.equal(await waitFor(() => h.notices.length > 0), true, '回退也要发默认提示，不静默');
    assert.equal(h.notices.length, 1);
    return { h, done };
  };

  // (a) 无 apiUrl/token：不调宿主接口，默认文案恰为「测试歌」：why
  {
    const { h, done } = await runFail({});
    assert.equal(done.message, NO_VOCAL_WHY);
    assert.equal(h.notices[0].text, `「测试歌」：${NO_VOCAL_WHY}`);
    assert.equal(h.hostCalls().length, 0, '无凭据时不应调用 /llm.text 或 /mood/nudge');
  }

  // (b) 200 但文本为 [沉默]
  {
    const { h } = await runFail({
      apiUrl: 'http://127.0.0.1:9/v1', token: 't',
      llmFetch: async () => ({ status: 200, json: async () => ({ ok: true, text: '[沉默]', model: 'm', ms: 1 }) }),
    });
    assert.equal(h.llmCalls().length, 1);
    assert.equal(h.notices[0].text, `「测试歌」：${NO_VOCAL_WHY}`);
  }

  // (c) 泄露文本（报错/路径）
  {
    const { h } = await runFail({
      apiUrl: 'http://127.0.0.1:9/v1', token: 't',
      llmFetch: async () => ({ status: 200, json: async () => ({ ok: true, text: String.raw`error: ENOENT C:\tmp\x`, model: 'm', ms: 1 }) }),
    });
    assert.equal(h.llmCalls().length, 1);
    assert.equal(h.notices[0].text, `「测试歌」：${NO_VOCAL_WHY}`);
  }

  // (d) 500 / ok:false / fetch 抛错 / 非 JSON
  const cases = [
    ['500', async () => ({ status: 500, json: async () => ({ ok: false, message: '内部错误' }) })],
    ['ok:false', async () => ({ status: 200, json: async () => ({ ok: false, message: '模型报错：x' }) })],
    ['throw', async () => { throw new Error('ECONNREFUSED'); }],
    ['non-json', async () => ({ status: 200, json: async () => { throw new Error('bad json'); } })],
  ];
  for (const [label, llmFetch] of cases) {
    const { h } = await runFail({ apiUrl: 'http://127.0.0.1:9/v1', token: 't', llmFetch });
    assert.equal(h.llmCalls().length, 1, `${label} 应尝试过 /llm.text`);
    assert.equal(h.notices[0].text, `「测试歌」：${NO_VOCAL_WHY}`, `${label} 应回退默认文案`);
  }
});

/* ------------------------------------------------------------------ */
/* T11 失败限频在模型之前                                              */
/* ------------------------------------------------------------------ */
test('T11 失败限频仍在模型之前：同 chatId 60 秒内只提示一次且只调一次模型；超 60 秒才再次调用', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  let now = 1_000_000;
  const h = pipeHarness({
    createPipeline,
    apiUrl: 'http://127.0.0.1:9/v1',
    token: 't',
    meanVolume: async () => -60,
    now: () => now,
    llmFetch: async () => ({ status: 200, json: async () => ({ ok: true, text: '这次没唱成，回头再试', model: 'm', ms: 1 }) }),
  });
  const runOne = async (song) => {
    const r = await h.p.request({ song, chatId: 'group:same' }, true);
    assert.equal(r.ok, true);
    return h.queue.pushed[h.queue.pushed.length - 1].run({ setStage() {} });
  };

  await runOne('第一首');
  assert.equal(await waitFor(() => h.notices.length === 1), true, '第一次失败应提示');
  assert.equal(h.llmCalls().length, 1, '第一次失败应调一次模型');

  await runOne('第二首');
  await delay(100);
  assert.equal(h.notices.length, 1, '60 秒内不应重复提示');
  assert.equal(h.llmCalls().length, 1, '60 秒内不应重复调模型（限频在调模型之前）');

  now += 61_000;
  await runOne('第三首');
  assert.equal(await waitFor(() => h.notices.length === 2), true, '超过 60 秒应再次提示');
  assert.equal(h.llmCalls().length, 2, '超过 60 秒才再次调模型');
});

/* ------------------------------------------------------------------ */
/* T12 清单 / 文档 / 契约                                              */
/* ------------------------------------------------------------------ */
test('T12 清单/文档/契约：scopes 四项、版本/动作/config 不变；README/CONTRACT/THIRD-PARTY/feedback.mjs', () => {
  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
  assert.deepEqual(m.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write'], 'scopes 应恰为四项且顺序固定');
  assert.equal(m.version, '0.1.0', 'version 不 bump');
  const actions = (m.ui && m.ui.actions) || [];
  assert.equal(actions.length, 9, 'ui.actions 仍应恰 9 个');
  assert.deepEqual(actions.map((a) => a.id), ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend'], '九动作 id 与顺序不动');
  assert.deepEqual(Object.keys(m.config || {}), [
    'enabled', 'engine', 'rvcBackend', 'svcBackend', 'envRoot', 'pypiMirror', 'rvcVoice', 'svcVoice',
    'pitch', 'autoPitch', 'selfVoice', 'maxVoiceSec', 'clipStart', 'vocalVolume', 'instVolume',
    'timeoutMin', 'keepWork', 'separatorModel', 'neteaseCookie',
    'cloudApiUrl', 'cloudApiKey', 'cloudModel', 'cloudMode', 'ownerOnly',
  ], 'config 键集合固定（S34 新增 ownerOnly）');

  const readme = fs.readFileSync(path.join(EXT, 'README.md'), 'utf8');
  for (const must of ['mood/nudge', 'llm.text', 'lib/feedback.mjs', 'test/feedback.mjs', 'mood:write', 'agent:write', '心情', '失败']) {
    assert.ok(readme.includes(must), `README.md 应含「${must}」`);
  }
  for (const stale of ['S02 骨架', '占位说明页', '不会真的翻唱']) {
    assert.ok(!readme.includes(stale), `README.md 不应含过时表述「${stale}」`);
  }
  const contract = fs.readFileSync(path.join(LIB, 'CONTRACT.md'), 'utf8');
  assert.ok(contract.includes('## S09 追加'), 'CONTRACT.md 应含「## S09 追加」');
  const tp = fs.readFileSync(path.join(EXT, 'THIRD-PARTY.md'), 'utf8');
  assert.ok(tp.includes('feedback.ts'), 'THIRD-PARTY.md 应含 feedback.ts');
  assert.ok(tp.includes('nudgeMoodAfterSong'), 'THIRD-PARTY.md 应含 nudgeMoodAfterSong');
  assert.equal(fs.existsSync(path.join(LIB, 'feedback.mjs')), true, 'lib/feedback.mjs 应存在');
});

/* ------------------------------------------------------------------ */
/* T13 回归锁：干净 HEAD worktree build-index --check + ext-contract   */
/* ------------------------------------------------------------------ */
test('T13 回归锁：干净 HEAD worktree 里 build-index --check 绿、ext-contract 绿', () => {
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
/* T14 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T14 真机声明：不做真实宿主 mood/nudge 与 llm.text 调用（替代：T3–T11 mock + 宿主源码走查）；插件无 CRLF', () => {
  // 真实宿主 /v1/mood/nudge 与 /v1/llm.text 需宿主运行态（moodSetOf 注入）与模型额度，
  // 本套件不跑真机；替代验证：T3–T11 的 mock 请求形状/回退/限频断言 + 宿主 origin/main 源码走查（见 report.md §⑦）。
  assert.ok(true, '真实宿主心情写入与模型话术生成未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
});
