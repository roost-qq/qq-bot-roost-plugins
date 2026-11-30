/**
 * 主动推送的目标换算（QQ号/群号 → openid）
 * ======================================
 *
 * 原版插件手里只有号码（`Bot.sendGroupMsg(123456, ...)`），roost 的 `ctx.push`
 * 要的是 openid。这一批把「换得到」的两条路都接上了：
 *
 *   ① 面板里的身份绑定（`ctx.identity`）—— 没聊过天的群也能推；
 *   ② 见过的会话（`chat-map.json`）—— 它给本机器人发过消息，openid 必然有效。
 *
 * 这里锁住：两条路各自生效、绑定优先、换不到时报错**说清楚下一步怎么做**，
 * 以及段转换（文本合并、at 降级、Buffer 还原）。
 *
 * 跑法：node --test test/push-target.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initPaths, pathsState } from '../lib/paths.mjs';
import {
  recordChat,
  recordGroup,
  recordUser,
  recordSeen,
  groupOpenidOf,
  userOpenidOf,
  listChats,
  listSeen,
  contactMap,
  mergeHostGroups,
  bindManual,
  unbindManual,
  chatMapStats,
  flushChatMap,
  _resetChatMap,
  pairsByOpenid,
} from '../lib/chat-map.mjs';
import { resolveTarget, toPushSegments, historyToOicq, pushQuoteOf, resolveQuoteRef, messageIdOf } from '../lib/manager.mjs';
import { atOpenid, atTag, looksLikeOpenid, shortId } from '../lib/at-openid.mjs';

/** 每个用例一个干净的共享根，避免互相污染 */
function freshRoot() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-chatmap-'));
  initPaths({ home });
  _resetChatMap();
  return { home, root: pathsState().sharedRoot };
}

test('见过的会话：群号 → group_openid，QQ号 → user_openid', () => {
  freshRoot();
  recordGroup('763366431', 'G-OPENID-1');
  recordUser('10001', 'U-OPENID-1');

  assert.equal(groupOpenidOf('763366431'), 'G-OPENID-1');
  assert.equal(userOpenidOf('10001'), 'U-OPENID-1');
  assert.equal(groupOpenidOf('999'), '');
  assert.deepEqual(chatMapStats(), { groups: 1, users: 1, seen: 0 });
});

test('recordChat 从消息里同时记两个方向，私聊优先 userOpenid', () => {
  freshRoot();
  recordChat({ kind: 'group', groupUin: '111', groupId: 'G1', uin: '222', userOpenid: 'U2', userId: 'MEMBER2' });
  assert.equal(groupOpenidOf('111'), 'G1');
  /** 群里 userId 是 member_openid，不能拿去主动私聊 */
  assert.equal(userOpenidOf('222'), 'U2');

  recordChat({ kind: 'c2c', groupUin: '', uin: '333', userOpenid: '', userId: 'U3' });
  assert.equal(userOpenidOf('333'), 'U3');
});

test('缓存会落盘，重启（重置内存）后仍然命中', () => {
  const { root } = freshRoot();
  recordGroup('555', 'G5');
  flushChatMap();

  const file = path.join(root, 'chat-map.json');
  assert.equal(fs.existsSync(file), true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.groups['555'].openid, 'G5');

  _resetChatMap();
  assert.equal(groupOpenidOf('555'), 'G5');
});

test('listChats 把 openid 打码，按时间倒序', async () => {
  freshRoot();
  recordGroup('111', 'AAAABBBBCCCCDDDD');
  await new Promise((r) => setTimeout(r, 5));
  recordUser('222', 'EEEEFFFFGGGGHHHH');

  const rows = listChats(10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].uin, '222');
  assert.match(rows[0].openid, /^EEEEFF…HHHH$/);
  assert.equal(rows[1].kind, 'group');
});

test('resolveTarget：绑定优先于「见过的」', () => {
  freshRoot();
  recordGroup('123456', 'SEEN-OPENID');
  const identity = { groupOpenidOf: (uin) => (uin === '123456' ? 'BOUND-OPENID' : '') };

  const r = resolveTarget({ group_id: '123456' }, { identity });
  assert.deepEqual(r, { kind: 'group', openid: 'BOUND-OPENID' });
});

test('resolveTarget：没绑定时退回见过的会话', () => {
  freshRoot();
  recordGroup('123456', 'SEEN-OPENID');
  const r = resolveTarget({ group_id: 123456 }, { identity: { groupOpenidOf: () => '' } });
  assert.deepEqual(r, { kind: 'group', openid: 'SEEN-OPENID' });
});

test('resolveTarget：两样都没有 → 报错并给出下一步', () => {
  freshRoot();
  const g = resolveTarget({ group_id: '888888' }, { identity: null });
  assert.match(g.error, /888888/);
  /** 指向面板的「主动推送对象」，不是笼统的一句「绑定」 */
  assert.match(g.error, /主动推送对象/);

  const u = resolveTarget({ user_id: '999999' }, { identity: null });
  assert.match(u.error, /私聊/);

  assert.match(resolveTarget({}, {}).error, /缺少目标/);
});

test('recordSeen：没绑定也要把 openid 记下来（官方接口不给号码）', () => {
  freshRoot();
  /** 注意 uin / groupUin 都是空串 —— 真实场景里没绑定时就是这个样子 */
  recordSeen({ kind: 'group', groupUin: '', groupId: 'G-SEEN-1', groupName: '测试群' });
  recordSeen({ kind: 'c2c', uin: '', userOpenid: 'U-SEEN-1', userName: '小明' });
  /** 群消息里的 member_openid 不能当私聊目标，不该被记进 users */
  recordSeen({ kind: 'group', groupId: 'G-SEEN-2', userId: 'MEMBER-X' });

  const seen = listSeen(10);
  /** 三条：两个群 + 一个私聊；群里那个 member_openid 不该单独成条 */
  assert.equal(seen.length, 3);
  assert.equal(seen.some((c) => c.openid === 'MEMBER-X'), false);
  const g = seen.find((c) => c.openid === 'G-SEEN-1');
  assert.equal(g.kind, 'group');
  assert.equal(g.name, '测试群');
  assert.equal(g.bound, false);
  /** 太短的 openid 原样返回，长的才打码（见 listChats 用例） */
  assert.equal(g.openidMasked, 'G-SEEN-1');
});

test('bindManual：补上号码就能推，listSeen 标成已绑定', () => {
  freshRoot();
  recordSeen({ kind: 'group', groupId: 'G-SEEN-9', groupName: '九群' });
  assert.equal(resolveTarget({ group_id: '20001' }, { identity: null }).error !== undefined, true);

  bindManual('group', '20001', 'G-SEEN-9');
  assert.deepEqual(resolveTarget({ group_id: '20001' }, { identity: null }), { kind: 'group', openid: 'G-SEEN-9' });
  assert.equal(listSeen(10)[0].bound, true);

  /** 号码必须是纯数字，填错要明确报错而不是静默存进去 */
  assert.throws(() => bindManual('group', 'not-a-number', 'G-X'), /数字/);
  assert.throws(() => bindManual('group', '', 'G-X'), /没填/);
});

test('unbindManual：解绑后立刻推不出去，但 seen 里还在（可以重新配对）', () => {
  freshRoot();
  recordSeen({ kind: 'group', groupId: 'G-SEEN-7' });
  bindManual('group', '30001', 'G-SEEN-7');
  assert.equal(unbindManual('group', '30001'), true);
  assert.match(resolveTarget({ group_id: '30001' }, { identity: null }).error, /30001/);
  assert.equal(listSeen(10)[0].bound, false);
  assert.equal(unbindManual('group', '30001'), false);
});

test('resolveTarget：看起来像 openid 的长串直接透传', () => {
  freshRoot();
  const openid = 'A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6';
  assert.deepEqual(resolveTarget({ group_id: openid }, {}), { kind: 'group', openid });
  assert.deepEqual(resolveTarget({ user_id: openid }, {}), { kind: 'c2c', openid });
});

test('段转换：文本合并、at 降级成文本、base64 还原成 Buffer', () => {
  const segs = toPushSegments([
    { type: 'text', text: '你好，' },
    { type: 'at', qq: '10001', name: '小明' },
    { type: 'text', text: '看图' },
    { type: 'image', file: { b64: Buffer.from('PNG').toString('base64') } },
    { type: 'record', file: { path: '/tmp/a.silk' } },
    { type: 'markdown', text: '' },
  ]);

    /** at 后面留一个空格：@名字 和后面的字粘在一起会分不清 */
  assert.equal(segs[0], '你好，@小明 看图');
  assert.equal(segs[1].type, 'image');
  assert.equal(Buffer.isBuffer(segs[1].file), true);
  assert.equal(segs[1].file.toString(), 'PNG');
  /** record 统一成 voice（ctx.push 的段类型口径） */
  assert.equal(segs[2].type, 'voice');
  assert.equal(segs[2].file, '/tmp/a.silk');
  assert.equal(segs.length, 3);
});

test('段转换：空输入返回空数组（让调用方回「没有可发送的内容」）', () => {
  assert.deepEqual(toPushSegments([]), []);
  assert.deepEqual(toPushSegments(null), []);
  assert.deepEqual(toPushSegments([{ type: 'text', text: '' }]), []);
});

test('at 目标识别：openid 直接用，号码查表，查不到留空', () => {
  const openid = 'A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6';
  assert.equal(atOpenid(openid), openid);
  assert.equal(atOpenid('123456', { openidOf: (u) => (u === '123456' ? 'MAPPED-OID' : '') }), 'MAPPED-OID');
  assert.equal(atOpenid('999999', { openidOf: () => '' }), '');
  assert.equal(atOpenid(''), '');
  /** 纯数字永远不当 openid，否则 @ 一个 QQ 号会发出去一个不存在的 openid */
  assert.equal(looksLikeOpenid('123456'), false);
  assert.equal(looksLikeOpenid(openid), true);
});

test('toPushSegments：含 at 时整段变 markdown，用官方 at 标签', () => {
  freshRoot();
  const openid = 'A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6';
  const segs = toPushSegments([
    { type: 'text', text: '请 ' },
    { type: 'at', qq: openid, name: '' },
    { type: 'text', text: ' 先绑定' },
  ]);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].type, 'markdown');
  assert.equal(segs[0].text, `请 <qqbot-at-user id="${openid}" /> 先绑定`);
});

test('toPushSegments：at 换不出 openid → 降级成号码文本，不发 markdown', () => {
  freshRoot();
  const segs = toPushSegments([
    { type: 'at', qq: '123456', name: '' },
    { type: 'text', text: '你好' },
  ]);
  /** 没有一条能真 @，就别为了它把整条切到 markdown */
  assert.equal(typeof segs[0], 'string');
  assert.match(segs[0], /^@123456\s+你好$/);
});

test('toPushSegments：有 at 也有图 → markdown 在前，图在后', () => {
  freshRoot();
  const openid = 'A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6';
  const segs = toPushSegments([
    { type: 'at', qq: openid, name: '' },
    { type: 'text', text: '看图' },
    { type: 'image', file: { b64: Buffer.from('PNG').toString('base64') } },
  ]);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].type, 'markdown');
  assert.equal(segs[1].type, 'image');
});

test('contactMap：号码桶 + 见过的会话都进表，键统一是 openid', () => {
  freshRoot();
  recordGroup('111', 'G-OPENID');
  recordUser('222', 'U-OPENID');
  /**
   * `seen` 的 key 本来就是 openid，够发消息，所以**要**算进列表。
   * 以前不算，导致「在群里说过话但没在面板绑群号」的群在锅巴里完全看不到。
   */
  recordSeen({ kind: 'group', groupId: 'G-ONLY-SEEN', groupName: '只见过' });

  const g = contactMap('group');
  const u = contactMap('user');
  assert.equal(g.size, 2);
  assert.equal(u.size, 1);
  assert.equal(g.get('G-OPENID').group_name, '111');
  assert.equal(g.get('G-OPENID').uin, '111', '绑定过的要带上号码');
  assert.equal(g.get('G-ONLY-SEEN').group_name, '只见过', '名字从 seen 补齐');
  assert.equal(g.get('G-ONLY-SEEN').uin, '');
  assert.equal(u.get('U-OPENID').nickname, '222');
});

test('contactMap：可以指定数据来源（worker 读文件后传进来）', () => {
  const fake = { groups: { 999: { openid: 'G9', name: '测试群' } }, users: {}, seen: {} };
  const g = contactMap('group', fake);
  assert.equal(g.size, 1);
  assert.deepEqual(g.get('G9'), { group_id: 'G9', group_name: '测试群', name: '测试群', uin: '999' });
});

test('mergeHostGroups：补上「加过但没聊过」的群，并覆盖占位名', () => {
  freshRoot();
  recordGroup('111', 'G-CHATTED');
  recordSeen({ kind: 'group', groupId: 'G-SEEN-ONLY', groupName: '' });

  const g = contactMap('group');
  mergeHostGroups(g, [
    { groupOpenid: 'G-CHATTED', name: '聊过的群', memberNum: 24 },
    { groupOpenid: 'G-SEEN-ONLY', name: '只见过没名字的群', memberNum: 103 },
    { groupOpenid: 'G-NEVER-CHATTED', name: '没聊过的群', memberNum: 7 },
    { groupOpenid: 'mock-group', name: 'mock群' },
  ]);

  assert.equal(g.size, 3, '占位群不进来');
  /** 只有号码当名字时，真群名更好读，该覆盖 */
  assert.equal(g.get('G-CHATTED').group_name, '聊过的群');
  assert.equal(g.get('G-CHATTED').memberNum, 24);
  assert.equal(g.get('G-SEEN-ONLY').group_name, '只见过没名字的群', '空名字用真群名');
  assert.equal(g.get('G-NEVER-CHATTED').group_name, '没聊过的群');
  assert.equal(g.get('G-NEVER-CHATTED').uin, '');
  assert.equal(g.has('mock-group'), false);
});

test('pairsByOpenid：号码表反过来，给面板「联系人」做匹配', () => {
  freshRoot();
  recordGroup('763366431', 'G-OPENID-A');
  recordUser('10001', 'U-OPENID-A');
  recordUser('10002', 'U-OPENID-B');

  const m = pairsByOpenid();
  assert.deepEqual(m.get('G-OPENID-A'), { kind: 'group', uin: '763366431' });
  assert.deepEqual(m.get('U-OPENID-A'), { kind: 'user', uin: '10001' });
  assert.equal(m.size, 3);
  assert.equal(m.get('NOT-EXIST'), undefined, '没配过的不出现在表里');

  /** 解绑后反向表也要跟着干净，否则面板会显示「已配对」但推不出去 */
  unbindManual('c2c', '10002');
  assert.equal(pairsByOpenid().get('U-OPENID-B'), undefined);
});

test('pairsByOpenid：空表也能调（面板刚装、还没人说话）', () => {
  freshRoot();
  const m = pairsByOpenid();
  assert.equal(m.size, 0);
  assert.equal(typeof m.get, 'function');
});

/**
 * 回复必须走 `replyNow()`，不能走 `reply()`。
 *
 * 宿主的 `msg.reply()` 只把内容压进 `replyBuf`，等「这一轮消息处理结束」才 flush
 * （`src/message.js:716`）。兼容层的事件是 fire-and-forget：worker 里 `deal()` 不被
 * await，`done` 立刻上抛，父进程 dispatch 随即 resolve，框架就 flush 完了 ——
 * 插件慢 200ms 回的内容会进一个**已经 flush 过**的缓冲区，永远发不出去。
 * 现象：`[worker] 回复上抛` 之后没有任何 `[outbound]`（2026-11-30 实测）。
 */
test('sendToRoost 用 replyNow 直接发，不参与宿主的合并缓冲', async () => {
  const { sendToRoost } = await import('../lib/segment-out.mjs');
  const calls = [];
  const m = {
    reply: async (t) => { calls.push(['reply', t]); },
    /** 宿主返回 `{id}`，兼容层要把这个 id 回传给 worker 喂锅巴的实时缓冲 */
    replyNow: async (t) => { calls.push(['replyNow', t]); return { id: 'MSG-1' }; },
  };
  const ok = await sendToRoost(m, [{ type: 'text', text: '锅巴帮助' }]);
  assert.equal(ok, 'MSG-1', '要返回官方消息 id');
  assert.deepEqual(calls, [['replyNow', '锅巴帮助']]);
  assert.equal(m.replied, true, 'replyNow 不置位，得手动补');
});

test('没有 replyNow 时退回 reply，别把老宿主弄坏', async () => {
  const { sendToRoost } = await import('../lib/segment-out.mjs');
  const calls = [];
  const m = { reply: async (t) => { calls.push(t); } };
  const ok = await sendToRoost(m, '老宿主');
  assert.equal(ok, 'sent', '拿不到 id 时给 sent 占位');
  assert.deepEqual(calls, ['老宿主']);
});

/**
 * 引用回复：`{type:'reply', id}` 段必须传到宿主的 `replyQuote()`。
 * 以前这个段被 `break` 掉，插件的 `e.reply(msg, true)` 变成普通消息。
 */
test('带 reply 段时走 replyQuote，引用才挂得上', async () => {
  const { sendToRoost } = await import('../lib/segment-out.mjs');
  const calls = [];
  const m = {
    replyNow: async (t) => { calls.push(['replyNow', t]); return { id: 'X' }; },
    replyQuote: async (t, o) => { calls.push(['replyQuote', t, o]); return { id: 'Q1' }; },
  };
  const ok = await sendToRoost(m, [
    { type: 'reply', id: 'SRC-MSG' },
    { type: 'text', text: '收到' },
  ]);
  assert.equal(ok, 'Q1');
  assert.deepEqual(calls, [['replyQuote', '收到', { refIdx: 'SRC-MSG' }]]);
});

/**
 * 账本行 → `getChatHistory()` 的返回形状。
 *
 * 锅巴「消息记录」页靠 `target.getChatHistory` 是否存在来判断能不能翻历史；
 * 我们把它接到宿主账本上（QQ 官方没有历史接口）。两个容易错的点：
 * 出站行没有 `user_id`（要补成机器人自己，否则显示成对方说的）、
 * 图片只在 `payload.attachments` 里（只看 `content` 就全变纯文字）。
 */
test('historyToOicq：出站行补 self，图片从 attachments 还原', () => {
  const rows = [
    { seq: 10, id: 'a', chatId: 'G1', userId: 'U1', userName: '倦飞', at: 1796017243000, content: '#帮助', payload: { author: { username: '倦飞', member_nickname: '名片' } } },
    { seq: 11, id: 'b', chatId: 'G1', userId: null, userName: null, at: 1796017245000, content: '回复', payload: {} },
    { seq: 12, id: 'c', chatId: 'G1', userId: 'U2', userName: '某人', at: 1796017249000, content: '', payload: { attachments: [{ content_type: 'image/png', url: 'https://i/1.png' }] } },
  ];
  const out = historyToOicq(rows, 'group', 'SELF');

  assert.equal(out.length, 3);
  assert.equal(out[0].message_seq, 10);
  assert.equal(out[0].sender.nickname, '倦飞');
  assert.equal(out[0].sender.card, '名片');
  assert.deepEqual(out[0].message, [{ type: 'text', text: '#帮助' }]);

  assert.equal(out[1].user_id, 'SELF', '出站行要归到机器人自己名下');
  assert.equal(out[2].message[0].type, 'image');
  assert.equal(out[2].message[0].file, 'https://i/1.png');
  assert.equal(out[1].time, Math.floor(1796017245000 / 1000));
});

/**
 * 历史里的 @：清洗后的 `content` 已经把 `<@openid>` 摘掉了，但 `payload.content`
 * 还留着标记 —— 只有它能还原「@ 了谁、在什么位置」。同时验证引用段填的是
 * **被引用那条的 msg_id**（前端 `msgReply(id)` 拿 messageId 在当前列表里找，
 * 填 `REFIDX_...` 只会显示成「引用」两个字）。
 */
test('historyToOicq：@ 从 payload.content 还原，引用用被引用那条的 msg_id', () => {
  const rows = [
    {
      seq: 1, id: 'a', msgId: 'MID-A', msgIdx: 'IDX-A', chatId: 'G', userId: 'U1', userName: '玖玥', at: 1,
      content: '小萝莉 ，别天天想着媚了',
      payload: {
        content: '小萝莉<@600E919B105C1BF86224B78CC17CEEE4> ，别天天想着媚了',
        mentions: [{ id: '600E919B105C1BF86224B78CC17CEEE4', member_nickname: 'Gemini喵' }],
      },
    },
    {
      seq: 2, id: 'b', msgId: 'MID-B', chatId: 'G', userId: 'U2', userName: '某人', at: 2,
      content: '引用一下', refMsgIdx: 'IDX-A', payload: { content: '引用一下' },
    },
  ];
  const out = historyToOicq(rows, 'group', 'SELF');

  assert.deepEqual(out[0].message, [
    { type: 'text', text: '小萝莉' },
    { type: 'at', qq: '600E919B105C1BF86224B78CC17CEEE4', name: 'Gemini喵' },
    { type: 'text', text: ' ，别天天想着媚了' },
  ]);
  assert.deepEqual(out[1].message[0], { type: 'reply', id: 'MID-A' });
  assert.equal(out[1].message[1].text, '引用一下');
});

/**
 * 带 @ 的回复走 markdown。它也是一条官方消息，必须把 msg_id 带回来：
 * 以前只判「发出去了」不取 id，回执写死 'sent'，锅巴那条本地回显就没有
 * messageId —— 面板和历史那份显示成两条，点它复读还提示没法复读。
 */
test('markdown 回复也返回官方 msg_id', async () => {
  const { sendToRoost } = await import('../lib/segment-out.mjs');
  const calls = [];
  const m = {
    replyMarkdown: async (o) => { calls.push(['md', o]); return { id: 'MID-MD' }; },
    replyNow: async () => { throw new Error('有 at 不该再走纯文本'); },
  };
  const id = await sendToRoost(m, [
    { type: 'at', qq: '600E919B105C1BF86224B78CC17CEEE4', name: 'Gemini喵' },
    { type: 'text', text: '你好' },
  ]);
  assert.equal(id, 'MID-MD');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'md');
});

/**
 * 面板「引用回复」：reply 段不能进 ctx.push 的段数组（它没有 messageReference），
 * 要单独摘出来走 ctx.api。2026-11-30 16:50 实测日志：
 * `主动推送丢弃不支持的段：reply` —— 引用就是在这一步丢的。
 */
test('pushQuoteOf 摘出 reply 段，且不污染 toPushSegments 的正文', () => {
  const contents = [
    { type: 'reply', id: 'MID-123' },
    { type: 'text', text: '收到' },
  ];
  assert.equal(pushQuoteOf(contents), 'MID-123');
  assert.deepEqual(toPushSegments(contents), ['收到']);
  assert.equal(pushQuoteOf([{ type: 'text', text: '没引用' }]), '');
});

test('resolveQuoteRef：msg_id 换成 REFIDX，已是 REFIDX 的原样返回', () => {
  const rows = [
    { msgId: 'MID-A', msgIdx: 'REFIDX_A' },
    { msgId: 'MID-B', msgIdx: 'REFIDX_B' },
  ];
  assert.equal(resolveQuoteRef('MID-B', rows), 'REFIDX_B');
  assert.equal(resolveQuoteRef('REFIDX_A', rows), 'REFIDX_A');
  assert.equal(resolveQuoteRef('未知', rows), '未知');
});

/**
 * 锅巴 `#sendMsg` 读 `res.message_id` 当本地回显的 id（ChatService.js:2046）。
 * 回裸字符串的话它拿到 undefined，回显那条没 id，和账本回放那条对不上 → 显示两遍。
 */
test('messageIdOf 回锅巴要的 message_id 形状', () => {
  assert.deepEqual(messageIdOf({ id: 'MID-1' }), { message_id: 'MID-1' });
  assert.deepEqual(messageIdOf({ msgId: 'MID-2' }), { message_id: 'MID-2' });
  assert.deepEqual(messageIdOf('裸字符串'), { message_id: '' });
});

/**
 * 别人发的消息引用的那条，经常不在当前返回的 20 条历史里
 * （实测最近 20 条引用有 9 条反查不到），要能问账本全库。
 */
test('historyToOicq：引用不在本批时走 lookupMsgIdx 全库反查', () => {
  const rows = [{
    seq: 2, id: 'b', msgId: 'MID-B', chatId: 'G', userId: 'U2', userName: '某人', at: 2,
    content: '收到', refMsgIdx: 'REFIDX_OLD', payload: { content: '收到' },
  }];
  const seen = [];
  const out = historyToOicq(rows, 'group', 'SELF', (idx) => {
    seen.push(idx);
    return idx === 'REFIDX_OLD' ? 'MID-OLD' : '';
  });
  assert.deepEqual(seen, ['REFIDX_OLD']);
  assert.deepEqual(out[0].message[0], { type: 'reply', id: 'MID-OLD' });
});
