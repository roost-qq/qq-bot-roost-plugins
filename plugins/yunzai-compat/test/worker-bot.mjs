/**
 * worker 里那个「假 Bot」的接口契约
 * =================================
 *
 * 锁住一件 2026-11-30 真机踩过的事：TRSS 生态（含锅巴）都是
 * `Bot.pickFriend(uin).sendMsg(...)` —— **同步取对象，再 await 发送**。
 * 以前 picker 写成 async，锅巴拿到 Promise，报
 * `friend.sendMsg is not a function`，主人验证码/安全通知全发不出去。
 *
 * 另外全局 `Bot.uin` 出厂是空数组，TRSS 的全局 pickXxx 全靠它找账号；
 * 只塞 `Bot.bots[id]` 不够，必须把 id push 进 uin。
 *
 * 跑法：node --test test/worker-bot.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { registerBot } from '../lib/worker.mjs';

function freshBot () {
  const uin = [];
  uin.includes = (v) => Array.prototype.includes.call(uin, v);
  global.Bot = { bots: {}, uin };
  return registerBot('main', '天道酬勤');
}

test('picker 同步返回对象，且带 sendMsg（锅巴不会 await）', () => {
  const bot = freshBot();

  for (const pick of [
    () => bot.pickFriend('2014433751'),
    () => bot.pickUser('2014433751'),
    () => bot.pickGroup('1130901545'),
  ]) {
    const peer = pick();
    assert.ok(peer, 'picker 不能返回 undefined');
    assert.equal(typeof peer.then, 'undefined', 'picker 必须是同步的，不能是 Promise');
    assert.equal(typeof peer.sendMsg, 'function');
    assert.equal(typeof peer.sendFile, 'function');
  }
});

test('peer.info 给锅巴读群名 / 昵称', () => {
  const bot = freshBot();
  assert.equal(bot.pickGroup('1130901545').info.group_id, '1130901545');
  assert.equal(bot.pickFriend('2014433751').info.user_id, '2014433751');
  assert.equal(typeof bot.pickGroup('1130901545').getInfo, 'function');
});

test('全局 Bot.uin 登记这只鸟，重复注册不重复塞', () => {
  const bot = freshBot();
  assert.deepEqual([...global.Bot.uin], ['main']);
  assert.equal(global.Bot.bots.main, bot);
  registerBot('main', '天道酬勤');
  assert.deepEqual([...global.Bot.uin], ['main']);
});

test('adapter 身份保持 roost：冒充 qqbot 会丢表情 + 误导去读 Redis', () => {
  const bot = freshBot();
  // qqRedisStore.js:33 的 isQQBot 拿 id/name 转小写看有没有 qqbot。
  // 我们**不能**命中它：#msgOpts 会 dropFace=true 丢表情，历史消息还会导向没接的 Redis。
  const tag = String(bot.adapter.id ?? bot.adapter.name ?? '').toLowerCase();
  assert.ok(!tag.includes('qqbot'), `adapter 标签不能含 qqbot，实际 ${tag}`);
  assert.equal(bot.adapter.sep, ':');
});

test('adapter.sendGroupMsg / sendFriendMsg 存在，锅巴判定放宽时也有兜底', () => {
  const bot = freshBot();
  // ChatService.js:2086 `const send = group ? bot.adapter?.sendGroupMsg : bot.adapter?.sendFriendMsg`
  for (const key of ['sendGroupMsg', 'sendFriendMsg']) {
    assert.equal(typeof bot.adapter[key], 'function', `adapter.${key} 必须是函数`);
  }
});
