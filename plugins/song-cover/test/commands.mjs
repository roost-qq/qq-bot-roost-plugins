#!/usr/bin/env node
/**
 * S08 · 指令 / enabled 总开关 / 试唱目标 / 面板两种外观 / 文档分类 测试（T1–T12）
 * ==========================================================================
 * 跑法：node plugins/song-cover/test/commands.mjs
 *
 * T1–T10 覆盖 S08 新行为；T11/T12 是回归锁（基线本来就绿，改后仍绿）：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 修前必红：把本文件单独放到基线 7a932b2 的独立 worktree（只放新测试）跑，
 *          T1–T10 应红（缺 commands/enabled/sing-command/hoststate/新面板/新文档），
 *          T11/T12 应绿。原始输出见 handoff/S08-songcover-commands-panel/report.md §⑤。
 *
 * 跨平台（CI Ubuntu + Windows）：临时目录用 os.tmpdir()，网络与外部进程全部 mock，
 * 不重跑既有五套（align.mjs T13 / panel.mjs T8 已覆盖）。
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
const PAGE_FILE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s08-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const INTERACTIVE_RE = /<(input|select|textarea|button)\b[^>]*>/gi;
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};
const tagsOf = (html) => [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]);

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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's08-snap-'));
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
    convert: async () => {},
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

function pipelineDeps(extra = {}) {
  const dir = extra.dir || tmp('pipe');
  const queue = extra.queue || fakeQueue();
  const calls = extra.calls || {};
  return {
    dir,
    queue,
    deps: {
      getConfig: () => ({ ...baseConfig(), ...(extra.config || {}) }),
      dir,
      engines: fakeEngines({ ready: extra.ready !== false }),
      queue,
      separator: { separate: async () => ({ vocals: 'v', inst: 'i' }) },
      delivery: { sendVoice: async () => ({ ok: true, id: 'm1' }) },
      netease: {
        searchSongs: async () => [],
        songUrl: async () => ({ url: '', trial: false }),
        account: async () => ({ ok: true }),
      },
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') }),
      runProc: async () => '',
      log: () => {},
      now: () => Date.now(),
      ...(extra.overrides || {}),
    },
    queue,
    calls,
  };
}

/* ------------------------------------------------------------------ */
/* T1 清单：ui.commands 恰 1 条 + config.enabled 默认 true               */
/* ------------------------------------------------------------------ */
/** 取 ui.commands 唯一一条并校验数量。 */
function singCommandOf(ui) {
  const cmds = ui.commands;
  assert.ok(Array.isArray(cmds), 'plugin.json 应有 ui.commands 数组');
  assert.equal(cmds.length, 1, `ui.commands 应恰 1 条，实际 ${cmds.length}`);
  return cmds[0];
}

/** 校验 sing 命令声明本身（名称 / 别名 / action / 不带静态 ownerOnly 门）。 */
function assertSingCommand(c) {
  assert.equal(c.name, 'sing', '命令名应为 sing');
  assert.ok(/^[a-z][a-z0-9_-]{0,15}$/.test(c.name), 'name 应匹配宿主规则');
  assert.deepEqual(c.aliases, ['点歌', '唱', '翻唱'], 'aliases 应为 点歌 / 唱 / 翻唱');
  for (const a of c.aliases) assert.ok(/^[\p{L}\p{N}_-]{1,8}$/u.test(String(a).toLowerCase()), `别名 ${a} 不合法`);
  assert.equal(c.action, 'test', 'action 应复用 test');
  // S34：清单不再写死 ownerOnly 门（否则非主人根本到不了扩展，无法按等级/配置放行）；改由扩展内权限门判
  assert.notEqual(c.ownerOnly, true, 'S34 起清单不应再写死 ownerOnly: true');
}

test('T1 清单：ui.commands 恰 1 条 sing→test（权限由扩展按 config.ownerOnly 判）、九动作不变、scopes 四项、config.enabled/ownerOnly 默认 true', () => {
  const ui = MANIFEST.ui || {};
  const c = singCommandOf(ui);
  assertSingCommand(c);
  assert.equal(typeof c.desc, 'string');
  assert.ok(c.desc.trim().length > 0, 'desc 不能为空');
  assert.ok(c.desc.length <= 30, `desc UTF-16 长度应 ≤30，实际 ${c.desc.length}`);
  const actionIds = (ui.actions || []).map((a) => a.id);
  assert.ok(actionIds.includes(c.action), 'action 必须在 ui.actions 里');
  assert.equal(MANIFEST.config.ownerOnly?.type, 'boolean', 'config.ownerOnly 应为布尔开关');
  assert.equal(MANIFEST.config.ownerOnly?.default, true, 'config.ownerOnly 默认 true（限制点歌权限）');
  assert.equal(actionIds.length, 9, 'ui.actions 仍应恰 9 个');
  assert.deepEqual(actionIds, ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend'], '九动作 id 与顺序不动');
  assert.deepEqual(MANIFEST.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write'], 'scopes 扩为四项');
  assert.equal(MANIFEST.version, '0.9.2', '0.9.2 发布版 0.9.2');

  const en = MANIFEST.config && MANIFEST.config.enabled;
  assert.ok(en && typeof en === 'object', 'config 应有 enabled 键');
  assert.equal(en.type, 'boolean', 'enabled.type 应为 boolean');
  assert.equal(en.default, true, 'enabled.default 必须为 true');
  assert.ok(en.label && typeof en.label === 'string', 'enabled 应有 label');
});

/* ------------------------------------------------------------------ */
/* T2 parseSingCommand                                                  */
/* ------------------------------------------------------------------ */
test('T2 parseSingCommand：基本/选项/顺序无关/数组入参/各类中文错误/空串', async () => {
  const mod = await importFresh(path.join(LIB, 'sing-command.mjs'));
  assert.equal(typeof mod.parseSingCommand, 'function', 'sing-command.mjs 应导出 parseSingCommand');

  assert.deepEqual(mod.parseSingCommand('稻香'), { song: '稻香' });

  const full = mod.parseSingCommand('红日 李克勤 +12 开始=60 时长=30');
  assert.equal(full.song, '红日 李克勤');
  assert.equal(full.pitch, 12);
  assert.equal(full.startSec, 60);
  assert.equal(full.durationSec, 30);
  assert.equal(full.error, undefined);

  const arr = mod.parseSingCommand(['红日', '李克勤', '+12', '开始=60', '时长=30']);
  assert.equal(arr.song, '红日 李克勤');
  assert.equal(arr.pitch, 12);
  assert.equal(arr.startSec, 60);
  assert.equal(arr.durationSec, 30);

  const swapped = mod.parseSingCommand('红日 李克勤 时长=30 开始=60');
  assert.equal(swapped.song, '红日 李克勤');
  assert.equal(swapped.startSec, 60);
  assert.equal(swapped.durationSec, 30);

  assert.match(String(mod.parseSingCommand('红日 开始=60 开始=70').error || ''), /每项只写一次/, '重复开始= 应报错');
  assert.match(String(mod.parseSingCommand('红日 开始=abc').error || ''), /每项只写一次|整数秒数/, '开始=abc 应报错');
  assert.match(String(mod.parseSingCommand('红日 +12 +3').error || ''), /变调只写一次/, '重复变调应报错');
  assert.match(String(mod.parseSingCommand('红日 +25').error || ''), /变调范围是 -24 到 \+24/, '超范围变调应报错');
  assert.match(String(mod.parseSingCommand('红日 -25').error || ''), /变调范围是 -24 到 \+24/, '负向超范围变调应报错');
  assert.match(String(mod.parseSingCommand('开始=60 红日').error || ''), /放在歌名后面/, '参数在歌名前应报错');

  const empty = mod.parseSingCommand('');
  assert.equal(empty.song, '');
  assert.equal(empty.error, undefined);
});

/* ------------------------------------------------------------------ */
/* T3 chatIdFromMsg                                                     */
/* ------------------------------------------------------------------ */
test('T3 chatIdFromMsg：group→group:<id>、c2c→openid、guild/dm/null→空串', async () => {
  const mod = await importFresh(path.join(LIB, 'sing-command.mjs'));
  assert.equal(typeof mod.chatIdFromMsg, 'function', 'sing-command.mjs 应导出 chatIdFromMsg');
  assert.equal(mod.chatIdFromMsg({ chat: { kind: 'group', chatId: 'g1', groupId: 'g1' } }), 'group:g1');
  assert.equal(mod.chatIdFromMsg({ chat: { kind: 'group', chatId: 'g2' } }), 'group:g2');
  assert.equal(mod.chatIdFromMsg({ chat: { kind: 'c2c', chatId: 'u1' } }), 'u1');
  assert.equal(mod.chatIdFromMsg({ chat: { kind: 'guild', chatId: 'c1', groupId: 'c1' } }), '');
  assert.equal(mod.chatIdFromMsg({ chat: { kind: 'dm', chatId: 'd1' } }), '');
  assert.equal(mod.chatIdFromMsg(null), '');
  assert.equal(mod.chatIdFromMsg({}), '');
});

/* ------------------------------------------------------------------ */
/* T4 actions.test 命令分支                                             */
/* ------------------------------------------------------------------ */
/** 造一个带宿主权限 mock 的 actions 实例（T4/T4b 共用）。 */
function makeCommandActions(mod, config, extra = {}) {
  const queue = fakeQueue();
  const captured = extra.captured || {};
  const level = extra.level === undefined ? 0 : extra.level;
  const fail = extra.fail === true;
  const actions = mod.createActions({
    config,
    secrets: {},
    env: { SONG_COVER_DATA_DIR: tmp('actions'), ROOST_API_URL: 'http://host.test/v1', ROOST_API_TOKEN: 'tok' },
    deps: {
      fetch: async (url) => {
        if (String(url).endsWith('/roost.call')) {
          if (fail) return { status: 503, ok: false, json: async () => ({ ok: false }) };
          return { status: 200, ok: true, json: async () => ({ ok: true, data: { bucket: 'x', level } }) };
        }
        return { status: 200, ok: true, arrayBuffer: async () => Buffer.from('MP3'), json: async () => ({ ok: true }) };
      },
      pipelineDeps: {
        engines: fakeEngines(),
        queue,
        ...(extra.segment ? { segment: extra.segment } : {}),
        audio: {
          probeDuration: async () => 200,
          readPcm: async () => null,
          meanVolume: async () => -20,
          medianF0: () => 220,
          mixArgs: () => ['-y', 'mix.wav'],
          fadeArgs: () => 'afade=t=in',
          encodeSilk: async () => ({ silk: Buffer.from('SILK'), durationSec: 30 }),
        },
        separator: { separate: async (input, d) => ({ vocals: 'v.wav', inst: 'i.wav' }) },
        delivery: { sendVoice: async () => ({ ok: true, id: 'm1' }) },
        netease: {
          searchSongs: async () => [{ id: 'n1', name: '红日', artists: '李克勤', vip: false, durationSec: 200 }],
          songUrl: async () => ({ url: 'https://example.test/n1.mp3', trial: false }),
          account: async () => ({ ok: true }),
        },
        fetch: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, targets: [] }) }),
        fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') }),
        runProc: async () => '',
        now: () => Date.now(),
        log: () => {},
      },
    },
  });
  return { actions, queue, pushed: queue.pushed, captured };
}

test('T4 actions.test({command,msg})：顶层 {reply}、群/私聊接单、guild 拒绝、空参用法、错误参数、enabled:false', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  assert.equal(typeof mod.createActions, 'function');

  const mk = (config, extra = {}) => makeCommandActions(mod, config, extra);
  const groupMsg = { chat: { kind: 'group', chatId: 'g1', groupId: 'g1' }, sender: { openid: 'u1' } };
  const c2cMsg = { chat: { kind: 'c2c', chatId: 'u1' }, sender: { openid: 'u1' } };
  const guildMsg = { chat: { kind: 'guild', chatId: 'c1', groupId: 'c1' }, sender: { openid: 'u1' } };

  {
    const captured = { convert: null, clip: null };
    const realSegment = await importFresh(path.join(LIB, 'segment.mjs'));
    const segment = {
      ...realSegment,
      validateSongClip: (clip, max) => {
        captured.clip = clip;
        return realSegment.validateSongClip(clip, max);
      },
    };
    // 捕获引擎 convert 的 pitch：真实 pipeline 里 job.pitch 只传给引擎，queue.push 只收包装对象。
    const engines = fakeEngines();
    for (const k of Object.keys(engines)) {
      engines[k].convert = async (a) => { captured.convert = a; };
    }
    const dataDir = tmp('actions-run');
    const q2 = fakeQueue();
    const actions2 = mod.createActions({
      config: { enabled: true },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir, ROOST_API_URL: 'http://host.test/v1', ROOST_API_TOKEN: 'tok' },
      deps: {
        fetch: async (url) => (String(url).endsWith('/roost.call')
          ? { status: 200, ok: true, json: async () => ({ ok: true, data: { level: 0 } }) }
          : { status: 200, ok: true, arrayBuffer: async () => Buffer.from('MP3'), json: async () => ({ ok: true }) }),
        pipelineDeps: {
          engines, queue: q2, segment,
          audio: {
            probeDuration: async () => 200, readPcm: async () => null, meanVolume: async () => -20,
            medianF0: () => 220, mixArgs: () => ['-y', 'mix.wav'], fadeArgs: () => 'afade=t=in',
            encodeSilk: async () => ({ silk: Buffer.from('SILK'), durationSec: 30 }),
          },
          separator: { separate: async () => ({ vocals: 'v.wav', inst: 'i.wav' }) },
          delivery: { sendVoice: async () => ({ ok: true, id: 'm1' }) },
          netease: {
            searchSongs: async () => [{ id: 'n1', name: '红日', artists: '李克勤', vip: false, durationSec: 200 }],
            songUrl: async () => ({ url: 'https://example.test/n1.mp3', trial: false }),
            account: async () => ({ ok: true }),
          },
          fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') }),
          runProc: async () => '', now: () => Date.now(), log: () => {},
        },
      },
    });
    const r = await actions2.test({ command: { name: 'sing', args: ['红日', '李克勤', '+12', '开始=60', '时长=30'], content: '/sing 红日 李克勤 +12 开始=60 时长=30' }, msg: groupMsg });
    assert.equal(r && r.reply !== undefined, true, '命令分支应返回顶层 reply');
    assert.equal(Object.hasOwn(r, 'ok'), false, '命令分支不应被 wrap 包成 {ok,data}');
    assert.equal(Object.hasOwn(r, 'data'), false, '命令分支不应被 wrap 包成 {ok,data}');
    assert.match(String(r.reply), /已接下/, `reply 应含「已接下」：${r.reply}`);
    assert.equal(q2.pushed.length, 1, '应 push 一条任务');
    assert.equal(q2.pushed[0].chatId, 'group:g1', '群聊应接到 group:<群号>');
    assert.deepEqual(captured.clip, { startSec: 60, durationSec: 30 }, '片段参数应传进 pipeline 校验');
    const done = await q2.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, true, `任务应能跑完：${JSON.stringify(done)}`);
    assert.ok(captured.convert, '引擎 convert 应被调用');
    assert.equal(captured.convert.pitch, 12, 'pitch 应透传 12 到引擎');
  }
  {
    const { actions, queue } = mk({ enabled: true });
    const r = await actions.test({ command: { name: 'sing', args: ['稻香'], content: '/sing 稻香' }, msg: c2cMsg });
    assert.match(String(r.reply), /已接下/);
    assert.equal(queue.pushed.length, 1);
    assert.equal(queue.pushed[0].chatId, 'u1', '私聊应接到发送者 openid');
  }
  {
    const { actions, queue } = mk({ enabled: true });
    const r = await actions.test({ command: { name: 'sing', args: ['稻香'], content: '/sing 稻香' }, msg: guildMsg });
    assert.match(String(r.reply), /群聊或私聊/, `guild 应回拒绝文案：${r.reply}`);
    assert.equal(queue.pushed.length, 0, 'guild 不应 push');
  }
  {
    const { actions, queue } = mk({ enabled: true });
    const r = await actions.test({ command: { name: 'sing', args: [], content: '/sing' }, msg: groupMsg });
    assert.match(String(r.reply), /用法/, `空参数应回用法：${r.reply}`);
    assert.equal(queue.pushed.length, 0);
  }
  {
    const { actions, queue } = mk({ enabled: true });
    const r = await actions.test({ command: { name: 'sing', args: ['红日', '+25'], content: '/sing 红日 +25' }, msg: groupMsg });
    assert.match(String(r.reply), /变调范围/, `参数错误应回对应错误：${r.reply}`);
    assert.equal(queue.pushed.length, 0);
  }
  {
    const { actions, queue } = mk({ enabled: false });
    const r = await actions.test({ command: { name: 'sing', args: ['稻香'], content: '/sing 稻香' }, msg: groupMsg });
    assert.match(String(r.reply), /关闭/, `enabled:false 应回关闭提示：${r.reply}`);
    assert.equal(queue.pushed.length, 0, 'enabled:false 不应 push');
  }
  {
    // 无 command 时保持原试唱语义（wrap 成 {ok:false,message}）
    const { actions } = mk({ enabled: true });
    const r = await actions.test({});
    assert.equal(r.ok, false, '非命令分支应保持 wrap 形状');
    assert.equal(typeof r.message, 'string');
    assert.match(r.message, /试唱要给歌名/);
  }
});

/* ------------------------------------------------------------------ */
/* T4b S34 权限门：ownerOnly + 框架等级                                */
/* ------------------------------------------------------------------ */
test('T4b 命令权限门：ownerOnly 默认仅主人/管理员；关闭后助手及以上；普通成员与查档失败一律拒绝', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const payload = { command: { name: 'sing', args: ['稻香'], content: '/sing 稻香' }, msg: { chat: { kind: 'c2c', chatId: 'u1' }, sender: { openid: 'u1' } } };
  const ask = async (opts) => (await makeCommandActions(mod, opts.config, opts).actions.test(payload)).reply;

  const helperDenied = await ask({ config: { enabled: true }, level: 3 });
  assert.match(String(helperDenied), /仅限主人或管理员/, '默认 ownerOnly 下助手被拒');
  const adminOk = await ask({ config: { enabled: true }, level: 1 });
  assert.match(String(adminOk), /已接下/, '管理员应可点歌');
  const helperOk = await ask({ config: { enabled: true, ownerOnly: false }, level: 3 });
  assert.match(String(helperOk), /已接下/, '关闭限制后助手可点歌');
  const memberDenied = await ask({ config: { enabled: true, ownerOnly: false }, level: 9999 });
  assert.match(String(memberDenied), /助手及以上/, '普通成员始终被拒');
  const failDenied = await ask({ config: { enabled: true }, level: 0, fail: true });
  assert.match(String(failDenied), /查不到你的权限等级/, '权限查询失败应 fail-closed 拒绝');
  const denied = makeCommandActions(mod, { enabled: true }, { level: 3 });
  assert.match(String((await denied.actions.test(payload)).reply), /仅限主人或管理员/, '被拒文案');
  assert.equal(denied.pushed.length, 0, '被拒不应入队');
});

/* ------------------------------------------------------------------ */
/* T5 enabled 总开关                                                    */
/* ------------------------------------------------------------------ */
test('T5 enabled 门：request 拒绝且不排队；缺省=放行；status().enabled 与配置一致且不影响 ready', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const mk = (config) => {
    const d = pipelineDeps({ config });
    return { p: createPipeline(d.deps), queue: d.queue };
  };

  {
    const { p, queue } = mk({ enabled: false });
    const r = await p.request({ song: 'x', chatId: 'group:1' }, true);
    assert.equal(r.ok, false, 'enabled:false 应拒绝');
    assert.match(String(r.message), /关闭/, `拒绝文案应含「关闭」：${r.message}`);
    assert.equal(queue.pushed.length, 0, 'enabled:false 不应 push');
  }
  {
    const { p, queue } = mk({ enabled: true });
    const r = await p.request({ song: 'x', chatId: 'group:1' }, true);
    assert.equal(r.ok, true, `enabled:true 应接下：${r.message}`);
    assert.equal(queue.pushed.length, 1);
  }
  {
    const { p, queue } = mk({});
    assert.equal(Object.hasOwn(baseConfig(), 'enabled'), false);
    const r = await p.request({ song: 'x', chatId: 'group:1' }, true);
    assert.equal(r.ok, true, `不含 enabled 键应照常接下：${r.message}`);
    assert.equal(queue.pushed.length, 1);
  }
  {
    const { p: pOn } = mk({ enabled: true });
    const { p: pOff } = mk({ enabled: false });
    const { p: pMiss } = mk({});
    const sOn = pOn.status();
    const sOff = pOff.status();
    const sMiss = pMiss.status();
    assert.equal(sOn.enabled, true, 'enabled:true → status().enabled === true');
    assert.equal(sOff.enabled, false, 'enabled:false → status().enabled === false');
    assert.equal(sMiss.enabled, true, '缺省 enabled → status().enabled === true');
    assert.equal(typeof sOn.enabled, 'boolean');
    assert.equal(sOn.ready, sOff.ready, 'ready 仍只由环境决定，不随 enabled 变化');
    assert.equal(sOn.ready, sMiss.ready, 'ready 仍只由环境决定，不随 enabled 变化');
  }
});

/* ------------------------------------------------------------------ */
/* T6 fetchTargets                                                      */
/* ------------------------------------------------------------------ */
test('T6 fetchTargets：200 正常、401/非 JSON/抛错不抛、缺凭据不发请求、非法项过滤', async () => {
  const mod = await importFresh(path.join(LIB, 'hoststate.mjs'));
  assert.equal(typeof mod.fetchTargets, 'function', 'hoststate.mjs 应导出 fetchTargets');

  {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, opts });
      return { status: 200, ok: true, json: async () => ({ ok: true, targets: [{ label: '主人私聊', target: 'owner' }] }) };
    };
    const r = await mod.fetchTargets({ apiUrl: 'http://127.0.0.1:6807/v1', token: 'tok', fetchImpl });
    assert.equal(r.ok, true);
    assert.deepEqual(r.targets, [{ label: '主人私聊', target: 'owner' }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:6807/v1/state', '应拼 ${base}/state（ROOST_API_URL 已含 /v1）');
    assert.equal(calls[0].opts.headers.authorization, 'Bearer tok');
    assert.equal(calls[0].opts.method || 'GET', 'GET');
  }
  {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      return { status: 200, ok: true, json: async () => ({ ok: true, targets: [{ label: 'a', target: 'owner' }] }) };
    };
    const r = await mod.fetchTargets({ apiUrl: 'http://127.0.0.1:6807/v1///', token: 'tok', fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(calls[0], 'http://127.0.0.1:6807/v1/state', '末尾斜杠应去掉');
  }
  {
    const r401 = await mod.fetchTargets({
      apiUrl: 'http://x/v1', token: 't',
      fetchImpl: async () => ({ status: 401, ok: false, json: async () => ({ ok: false }) }),
    });
    assert.equal(r401.ok, false);
    assert.deepEqual(r401.targets, []);

    const rBadJson = await mod.fetchTargets({
      apiUrl: 'http://x/v1', token: 't',
      fetchImpl: async () => ({ status: 200, ok: true, json: async () => { throw new Error('bad json'); } }),
    });
    assert.equal(rBadJson.ok, false);
    assert.deepEqual(rBadJson.targets, []);

    const rThrow = await mod.fetchTargets({
      apiUrl: 'http://x/v1', token: 't',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.equal(rThrow.ok, false);
    assert.deepEqual(rThrow.targets, []);

    const rNotOk = await mod.fetchTargets({
      apiUrl: 'http://x/v1', token: 't',
      fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ ok: false, targets: [] }) }),
    });
    assert.equal(rNotOk.ok, false);
    assert.deepEqual(rNotOk.targets, []);
  }
  {
    let n = 0;
    const fetchImpl = async () => { n++; return { status: 200, ok: true, json: async () => ({ ok: true, targets: [] }) }; };
    const r1 = await mod.fetchTargets({ apiUrl: '', token: 't', fetchImpl });
    const r2 = await mod.fetchTargets({ apiUrl: 'http://x/v1', token: '', fetchImpl });
    const r3 = await mod.fetchTargets({ fetchImpl });
    for (const r of [r1, r2, r3]) {
      assert.equal(r.ok, false);
      assert.deepEqual(r.targets, []);
    }
    assert.equal(n, 0, '缺凭据时不应调用 fetch');
  }
  {
    const r = await mod.fetchTargets({
      apiUrl: 'http://x/v1', token: 't',
      fetchImpl: async () => ({
        status: 200, ok: true,
        json: async () => ({
          ok: true,
          targets: [
            { label: '主人私聊', target: 'owner' },
            null,
            'not-object',
            { label: '空目标', target: '   ' },
            { label: '超长', target: 'a'.repeat(300) },
            { label: '标'.repeat(61), target: 'owner2' },
            { label: '缺字段' },
            { label: '  好的  ', target: '  group:123  ' },
          ],
        }),
      }),
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.targets, [
      { label: '主人私聊', target: 'owner' },
      { label: '好的', target: 'group:123' },
    ]);
  }
});

/* ------------------------------------------------------------------ */
/* T7 actions.status({bootstrap:true}) 挂 targets                       */
/* ------------------------------------------------------------------ */
test('T7 actions.status(bootstrap) 带 targets：有凭据读 mock、无凭据 []、无参 status() 仍 ok:false', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));

  {
    let fetchCalls = 0;
    const targets = [{ label: '主人私聊', target: 'owner' }];
    const actions = mod.createActions({
      config: {},
      secrets: {},
      env: { SONG_COVER_DATA_DIR: tmp('st1'), ROOST_API_URL: 'http://127.0.0.1:6807/v1', ROOST_API_TOKEN: 'tok' },
      deps: {
        fetch: async (url, opts) => {
          fetchCalls++;
          assert.equal(url, 'http://127.0.0.1:6807/v1/state');
          assert.equal(opts.headers.authorization, 'Bearer tok');
          return { status: 200, ok: true, json: async () => ({ ok: true, targets }) };
        },
      },
    });
    const r = await actions.status({ bootstrap: true });
    assert.equal(r.ok, true, `bootstrap 应成功：${JSON.stringify(r)}`);
    assert.deepEqual(r.data.targets, targets, 'data.targets 应等于宿主 mock 列表');
    assert.equal(fetchCalls, 1);
  }
  {
    let fetchCalls = 0;
    const actions = mod.createActions({
      config: {},
      secrets: {},
      env: { SONG_COVER_DATA_DIR: tmp('st2') },
      deps: {
        fetch: async () => { fetchCalls++; return { status: 200, ok: true, json: async () => ({ ok: true, targets: [{ label: 'x', target: 'owner' }] }) }; },
      },
    });
    const r = await actions.status({ bootstrap: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.data.targets, [], '无凭据时 targets 应为 []');
    assert.equal(fetchCalls, 0, '无凭据时不应调 fetch');
  }
  {
    const actions = mod.createActions({
      config: {},
      secrets: {},
      env: { SONG_COVER_DATA_DIR: tmp('st3') },
    });
    const r = await actions.status();
    assert.equal(r.ok, false, '无参 status() 空环境应保持 {ok:false,message}');
    assert.equal(typeof r.message, 'string');
    assert.ok(r.message.length > 0);
  }
});

/* ------------------------------------------------------------------ */
/* T8 page.html 只跟随宿主主题                                          */
/* ------------------------------------------------------------------ */
test('T8 page.html 只跟随宿主主题：无外观切换 / 15 个宿主 token / 无失效 token', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  for (const gone of ['appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance', 'value="self"', 'localStorage']) {
    assert.ok(!html.includes(gone), `page.html 不应再含外观切换相关「${gone}」`);
  }
  assert.ok(!/html\[data-appearance/.test(html), 'CSS 不应再有 html[data-appearance] 选择器');
  assert.ok(!/addEventListener\(\s*['"]message['"]/.test(js), '脚本不应再监听 message 主题事件');

  for (const token of HOST_THEME_TOKENS) {
    assert.ok(html.includes(token), `page.html 应引用宿主主题 token ${token}`);
  }
  assert.ok(!html.includes('--dsw-alias-background-secondary'), '不应再出现不存在的 --dsw-alias-background-secondary');
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应直接把 --dsw-alias-label-primary 映射到 --sc-ink');
});

/* ------------------------------------------------------------------ */
/* T9 page.html 目标下拉与 enabled 开关静态检查                         */
/* ------------------------------------------------------------------ */
test('T9 page.html 目标下拉/chat-id 不写死 owner/enabled 复选框', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);

  const pick = tags.find((t) => attr(t, 'data-role') === 'target-pick');
  assert.ok(pick, '应有 data-role="target-pick" 的控件');
  assert.ok(/^<select\b/i.test(pick), 'target-pick 应是 <select>');
  assert.match(js, /['"]target-pick['"]/, "脚本应引用 'target-pick'");
  assert.ok(js.includes('targets'), '脚本应引用 targets');

  const chat = tags.find((t) => attr(t, 'id') === 'chat-id');
  assert.ok(chat, '应有 id="chat-id" 的输入框');
  assert.ok(!/\bvalue\s*=\s*"owner"/.test(chat), 'chat-id 输入框不应再写死 value="owner"');

  const en = tags.find((t) => attr(t, 'data-cfg') === 'enabled');
  assert.ok(en, '应有 data-cfg="enabled" 的控件');
  assert.equal(attr(en, 'type'), 'checkbox', 'enabled 应是 checkbox');
  assert.match(js, /['"]enabled['"]/, "脚本应引用 'enabled'");
});

/* ------------------------------------------------------------------ */
/* T10 文档与分类                                                       */
/* ------------------------------------------------------------------ */
test('T10 README 与现状一致 + categories.json 有 song-cover 分类', () => {
  const readme = fs.readFileSync(path.join(EXT, 'README.md'), 'utf8');
  for (const must of ['/sing', '开放点歌', '跟随面板', '外观', 'lib/sing-command.mjs', 'lib/hoststate.mjs']) {
    assert.ok(readme.includes(must), `README.md 应含「${must}」`);
  }
  for (const stale of ['S02 骨架', '占位说明页', '不会真的翻唱']) {
    assert.ok(!readme.includes(stale), `README.md 不应再含过时表述「${stale}」`);
  }
  const cats = JSON.parse(fs.readFileSync(path.join(ROOT, 'categories.json'), 'utf8'));
  assert.equal(cats['song-cover'], '媒体与内容', 'categories.json 应给 song-cover 归类「媒体与内容」');
});

/* ------------------------------------------------------------------ */
/* T11 回归锁：干净 HEAD worktree build-index --check + ext-contract     */
/* ------------------------------------------------------------------ */
test('T11 回归锁：干净 HEAD worktree 里 build-index --check 绿、ext-contract 绿', () => {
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
/* T12 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T12 真机声明：不做真机 QQ /sing 触发与宿主上报注册验证（替代：T1–T9 + 源码走查）；插件无 CRLF', () => {
  // 真机 QQ 触发 /sing、宿主上报注册结果、真实宿主主题下发均需框架 1.2.7 + 宿主运行态，
  // 本套件不跑真机；替代验证：T1–T9 的静态/单元断言 + 宿主源码走查（见 report.md §⑦）。
  assert.ok(true, '真机命令触发与主题下发未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
});
