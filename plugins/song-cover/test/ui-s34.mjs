#!/usr/bin/env node
/**
 * S34 · 点歌权限分级（限制点歌权限）+ 声音页文案/控件对齐 aurabot（T1–T6）
 * =========================================================================
 * 背景：
 *  - aurabot「声音」页有 自动定变调/她的声线/默认变调/语音条最长/截哪一段/人声音量/伴奏音量/限制点歌权限；
 *    我们缺「限制点歌权限」且控件/文案不一致。
 *  - 本仓框架有权限等级（lib/levels.ts：0 主人 / 1 管理员 / 2 群管 / 3 助手 / ≥4 普通成员），
 *    扩展可用 message:write 调宿主 POST /v1/roost.call → 框架 roles.resolve 查发送者档位。
 *  - 清单不再写死 ownerOnly: true（否则非主人到不了扩展），改由扩展按 config.ownerOnly + 发送者等级判定：
 *    开启（默认）仅主人/管理员（level ≤ 1）；关闭后助手及以上（level ≤ 3）；查不到一律拒绝。
 * 覆盖：
 *  T1 plugin.json：ownerOnly 配置项（默认 true）+ 命令去掉静态 ownerOnly 门 + 别名含 翻唱
 *  T2 lib/sing-perm.mjs：singAllowed 矩阵与拒绝文案
 *  T3 lib/hoststate.mjs resolveSender：/v1/roost.call → roles.resolve 请求形状、解析、失败 fail-closed
 *  T4 actions-v5：命令分支按 ownerOnly + 等级放行/拒绝；权限查询失败拒绝；enabled:false 仍先拒
 *  T5 page.html：声音页文案/控件对齐（滑杆+读数、音色下拉、截哪一段文案、限制点歌权限开关、读值/回填逻辑）
 *  T6 回归锁：干净 HEAD worktree build-index --check + ext-contract；无 CRLF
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
const PAGE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s34-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's34-snap-'));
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

/* ------------------------------------------------------------------ */
/* T1 plugin.json                                                      */
/* ------------------------------------------------------------------ */
test('T1 plugin.json：config.ownerOnly（默认 true / 限制点歌权限）；命令不再写死 ownerOnly 门；别名含 翻唱', () => {
  const cfg = MANIFEST.config.ownerOnly;
  assert.ok(cfg, 'config 应有 ownerOnly');
  assert.equal(cfg.type, 'boolean');
  assert.equal(cfg.default, true, '默认限制点歌权限');
  assert.equal(cfg.label, '限制点歌权限');
  assert.match(String(cfg.hint || ''), /助手及以上/, 'hint 应写明等级要求');
  assert.match(String(cfg.hint || ''), /主人、管理员/, 'hint 应写明开启限制后的范围');

  const cmds = (MANIFEST.ui && MANIFEST.ui.commands) || [];
  assert.equal(cmds.length, 1, 'ui.commands 仍恰 1 条');
  const c = cmds[0];
  assert.equal(c.name, 'sing');
  assert.notEqual(c.ownerOnly, true, '清单不应写死 ownerOnly: true（否则非主人无法被扩展按等级放行）');
  assert.deepEqual(c.aliases, ['点歌', '唱', '翻唱'], '别名对齐 aurabot（含 翻唱）');
  assert.equal(c.action, 'test');
  assert.ok(c.desc.length <= 30, `desc 长度应 ≤30：${c.desc.length}`);
});

/* ------------------------------------------------------------------ */
/* T2 singAllowed 判定矩阵                                             */
/* ------------------------------------------------------------------ */
test('T2 singAllowed：ownerOnly=true 仅 level≤1；false 允许 level≤3；非法/查不到拒绝且文案区分', async () => {
  const mod = await importFresh(path.join(LIB, 'sing-perm.mjs'));
  const ok = (ownerOnly, level) => mod.singAllowed({ ownerOnly, who: { ok: true, level } });

  assert.equal(ok(true, 0).ok, true, 'ownerOnly 开启：主人(0) 放行');
  assert.equal(ok(true, 1).ok, true, 'ownerOnly 开启：管理员(1) 放行');
  for (const lv of [2, 3, 4, 9999]) {
    const r = ok(true, lv);
    assert.equal(r.ok, false, `ownerOnly 开启：level ${lv} 应拒绝`);
    assert.equal(r.reply, mod.SING_DENY_OWNER_ONLY, `level ${lv} 文案应是仅限主人/管理员`);
  }
  for (const lv of [0, 1, 2, 3]) assert.equal(ok(false, lv).ok, true, `ownerOnly 关闭：level ${lv} 放行`);
  for (const lv of [4, 10, 9999]) {
    const r = ok(false, lv);
    assert.equal(r.ok, false, `ownerOnly 关闭：level ${lv} 应拒绝`);
    assert.equal(r.reply, mod.SING_DENY_LEVEL, `level ${lv} 文案应是需要助手及以上`);
  }
  for (const who of [{ ok: false, why: 'no creds' }, { ok: true, level: null }, { ok: true, level: 'x' }, { ok: true, level: -1 }, null]) {
    const r = mod.singAllowed({ ownerOnly: false, who });
    assert.equal(r.ok, false, `非法/失败档位应拒绝：${JSON.stringify(who)}`);
    assert.equal(r.reply, mod.SING_DENY_UNKNOWN);
  }
});

/* ------------------------------------------------------------------ */
/* T3 resolveSender                                                    */
/* ------------------------------------------------------------------ */
test('T3 resolveSender：POST /v1/roost.call {method:roles.resolve, params}；解析 bucket/level/role；失败 fail-closed', async () => {
  const mod = await importFresh(path.join(LIB, 'sender-role.mjs'));
  assert.equal(typeof mod.resolveSender, 'function', 'sender-role 应导出 resolveSender');
  const msg = {
    chat: { kind: 'group', chatId: 'g1', groupId: 'g1', guildId: '', channelId: '' },
    sender: { openid: 'openid-1' },
  };
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { status: 200, ok: true, json: async () => ({ ok: true, method: 'roles.resolve', data: { bucket: 'manager', level: 2, role: '群管' } }) };
  };
  const r = await mod.resolveSender({ apiUrl: 'http://127.0.0.1:6807/v1/', token: 'tok', msg, fetchImpl });
  assert.equal(r.ok, true);
  assert.deepEqual({ bucket: r.bucket, level: r.level, role: r.role }, { bucket: 'manager', level: 2, role: '群管' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:6807/v1/roost.call', '应拼 ${base}/roost.call');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer tok');
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.method, 'roles.resolve');
  assert.deepEqual(body.params, { userId: 'openid-1', kind: 'group', chatId: 'g1', groupId: 'g1', guildId: '', channelId: '' });

  const noCreds = await mod.resolveSender({ apiUrl: '', token: '', msg, fetchImpl });
  assert.equal(noCreds.ok, false, '缺凭据应失败');
  const noSender = await mod.resolveSender({ apiUrl: 'http://x/v1', token: 't', msg: { chat: { kind: 'c2c' } }, fetchImpl });
  assert.equal(noSender.ok, false, '消息无 sender 应失败');
  const badStatus = await mod.resolveSender({
    apiUrl: 'http://x/v1', token: 't', msg,
    fetchImpl: async () => ({ status: 403, ok: false, json: async () => ({ ok: false }) }),
  });
  assert.equal(badStatus.ok, false, '非 200 应失败');
  const badBody = await mod.resolveSender({
    apiUrl: 'http://x/v1', token: 't', msg,
    fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, data: null }) }),
  });
  assert.equal(badBody.ok, false, '缺 data 应失败');
});

/* ------------------------------------------------------------------ */
/* T4 actions-v5 命令分支权限门                                         */
/* ------------------------------------------------------------------ */
test('T4 actions-v5 命令分支：ownerOnly+等级放行/拒绝；权限查询失败拒绝；guild/空参/参数错仍先回对应提示', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const mk = ({ config, level, fail = false }) => {
    const pushed = [];
    const queue = {
      push(job) { pushed.push(job); return { ok: true, taskId: job.taskId }; },
      status: () => ({ current: null, queue: [], length: pushed.length }),
      length: () => pushed.length,
      drain: () => ({}),
      dispose() {},
    };
    const engine = {
      id: 'applio', engine: 'rvc',
      probe: () => ({ ready: true, parts: { python: true }, message: 'ok' }),
      voices: () => [{ id: 'v1', engine: 'rvc', backend: 'applio', files: { pth: 'p.pth' }, hasIndex: false }],
      explainError: (m) => String(m),
      convert: async () => {},
    };
    const actions = mod.createActions({
      config,
      secrets: {},
      env: { SONG_COVER_DATA_DIR: tmp('t4'), ROOST_API_URL: 'http://host.test/v1', ROOST_API_TOKEN: 'tok' },
      deps: {
        fetch: async () => (fail
          ? { status: 503, ok: false, json: async () => ({ ok: false }) }
          : { status: 200, ok: true, json: async () => ({ ok: true, data: { bucket: 'x', level } }) }),
        pipelineDeps: {
          engines: { applio: engine, cloud: engine },
          queue,
          separator: { separate: async () => ({ vocals: 'v', inst: 'i' }) },
          delivery: { sendVoice: async () => ({ ok: true }) },
          netease: { searchSongs: async () => [], songUrl: async () => ({ url: '', trial: false }), account: async () => ({ ok: true }) },
          fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') }),
          runProc: async () => '', log: () => {}, now: () => Date.now(),
        },
      },
    });
    return { actions, pushed };
  };
  const cmd = (args, msg) => ({ command: { name: 'sing', args, content: '/sing ' + args.join(' ') }, msg });
  const c2c = { chat: { kind: 'c2c', chatId: 'u1' }, sender: { openid: 'u1' } };

  const owner = mk({ config: { enabled: true }, level: 0 });
  assert.match((await owner.actions.test(cmd(['稻香'], c2c))).reply, /已接下/, '主人应接单');
  assert.equal(owner.pushed.length, 1);

  const helperDenied = mk({ config: { enabled: true }, level: 3 });
  const r1 = await helperDenied.actions.test(cmd(['稻香'], c2c));
  assert.match(String(r1.reply), /仅限主人或管理员/, '默认 ownerOnly 下助手被拒');
  assert.equal(helperDenied.pushed.length, 0, '被拒不应入队');

  const helperOk = mk({ config: { enabled: true, ownerOnly: false }, level: 3 });
  assert.match((await helperOk.actions.test(cmd(['稻香'], c2c))).reply, /已接下/, '关闭限制后助手可点歌');
  assert.equal(helperOk.pushed.length, 1);

  const failGate = mk({ config: { enabled: true }, level: 0, fail: true });
  const rFail = await failGate.actions.test(cmd(['稻香'], c2c));
  assert.match(String(rFail.reply), /查不到你的权限等级/, '权限查询失败应 fail-closed 拒绝');
  assert.equal(failGate.pushed.length, 0);

  const guild = await owner.actions.test(cmd(['稻香'], { chat: { kind: 'guild', chatId: 'c1' }, sender: { openid: 'u1' } }));
  assert.match(String(guild.reply), /群聊或私聊/, 'guild 仍先回不支持提示');
  const usage = await owner.actions.test(cmd([], c2c));
  assert.match(String(usage.reply), /用法/, '空参仍回用法');
  const badPitch = await owner.actions.test(cmd(['红日', '+25'], c2c));
  assert.match(String(badPitch.reply), /变调范围/, '参数错误仍先回错误');
  const off = mk({ config: { enabled: false }, level: 0 });
  assert.match(String((await off.actions.test(cmd(['稻香'], c2c))).reply), /关闭/, 'enabled:false 仍回关闭提示');
});

/* ------------------------------------------------------------------ */
/* T5 page.html 声音页对齐                                             */
/* ------------------------------------------------------------------ */
function checkSoundLabels(html) {
  for (const kw of [
    '自动定变调', '她的声线', '默认变调', '语音条最长', '截哪一段', '副歌附近', '从头开始',
    '人声音量', '伴奏音量', '限制点歌权限', '还没有模型', '自动分析音量和重复段找副歌入口',
    '只升降整八度，不和伴奏跑调', '当前音色是女声还是男声，自动定变调按这个算',
    '歌比这个长就截一段', '翻唱需要助手及以上；开启后仅限主人、管理员或单独授权的用户。',
  ]) {
    assert.ok(html.includes(kw), `page.html 应含「${kw}」`);
  }
}

function checkSoundControls(html) {
  const sound = html.split('data-panel="sound"')[1].split('</section>')[0];
  for (const id of ['cfg-rvcVoice', 'cfg-selfVoice', 'cfg-pitch', 'cfg-maxVoiceSec', 'cfg-clipStart', 'cfg-vocalVolume', 'cfg-instVolume', 'cfg-ownerOnly']) {
    assert.ok(sound.includes(`id="${id}"`), `声音页应有 #${id}`);
  }
  assert.match(sound, /<select\b[^>]*id="cfg-rvcVoice"[^>]*data-cfg="rvcVoice"/, '音色应为下拉（data-cfg=rvcVoice）');
  for (const [id, min, max] of [['cfg-pitch', '-24', '24'], ['cfg-maxVoiceSec', '30', '300'], ['cfg-vocalVolume', '0.2', '2'], ['cfg-instVolume', '0.1', '2']]) {
    const re = new RegExp(`<input\\b[^>]*id="${id}"[^>]*type="range"[^>]*min="${min}"[^>]*max="${max}"`);
    assert.match(sound, re, `#${id} 应为 range 滑杆（${min}..${max}）`);
    assert.ok(sound.includes(`id="out-${id.replace('cfg-', '')}"`), `应有 #out-${id.replace('cfg-', '')} 读数`);
  }
  assert.match(sound, /<option value="auto">副歌附近<\/option><option value="head">从头开始<\/option>/, '截哪一段选项文案对齐');
  assert.match(sound, /<input\b[^>]*id="cfg-ownerOnly"[^>]*type="checkbox"[^>]*class="switch"[^>]*data-cfg="ownerOnly"/, '限制点歌权限应为开关');
  assert.match(sound, /<input\b[^>]*id="cfg-autoPitch"[^>]*type="checkbox"[^>]*class="switch"[^>]*data-cfg="autoPitch"/, '自动定变调应为开关');
}

function checkSoundScript(js) {
  assert.ok(js.includes('const RANGE_FMT'), '脚本应有 RANGE_FMT 读数格式');
  assert.ok(js.includes("pitch: (v) => (v > 0 ? '+' : '') + v + ' 半音'"), '默认变调读数应带正负号与 半音');
  assert.ok(js.includes('maxVoiceSec: (v) => v + \' 秒\''), '语音条最长读数应为 秒');
  assert.ok(js.includes("Math.round(v * 100) + '%'"), '音量读数应为百分比');
  assert.ok(js.includes('function syncRangeOutputs()'), '应有 syncRangeOutputs');
  assert.match(js, /el\.type === 'number' \|\| el\.type === 'range'/, 'readCfgValue 应把 range 读成数字');
  assert.ok(js.includes('function fillDefaultVoiceSelect('), '应有 fillDefaultVoiceSelect');
  assert.ok(js.includes("none.textContent = '还没有模型'"), '空音色列表应显示还没有模型');
  assert.ok(js.includes('fillDefaultVoiceSelect(rows)'), 'renderVoices 应同步刷新默认音色下拉');
  assert.match(js, /if \(el\.type === 'range'\) syncRangeOutput\(el\)/, '滑杆 input/change 应刷新读数');
  assert.ok(js.includes('syncRangeOutputs();'), 'loadConfig 后应刷新全部读数');
}

test('T5 page.html：声音页文案/控件对齐（滑杆+读数、音色下拉、截哪一段、限制点歌权限）且脚本可解析', () => {
  const html = readText(PAGE);
  const js = (html.match(/<script>([\s\S]*)<\/script>/) || [])[1] || '';
  assert.doesNotThrow(() => new Function(js), '页面脚本应通过语法检查');
  checkSoundLabels(html);
  checkSoundControls(html);
  checkSoundScript(js);
  assert.ok(!html.includes('默认音色 id'), '旧的「默认音色 id」文本输入应被下拉替换');
});

/* ------------------------------------------------------------------ */
/* T6 回归锁 + 无 CRLF                                                 */
/* ------------------------------------------------------------------ */
test('T6 回归锁：干净 HEAD worktree build-index --check 退出 0、ext-contract 12/12；无 crlf', () => {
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
