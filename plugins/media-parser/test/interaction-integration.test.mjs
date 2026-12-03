import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { biliFixture, tick } from './bili-integration-support.mjs';
import { readConfig, validateConfig } from '../settings.js';

const ROUTE = '/dm/providers/:provider/notifications/';
const interactionConfig = {
  biliLikeNotifyEnabled: true,
  biliReplyNotifyEnabled: false,
  biliFollowNotifyEnabled: false,
  biliInteractionPollSeconds: 180,
  biliFollowerPollSeconds: 600,
};

test('new defaults migrate off and validate intervals without changing private-message meaning', () => {
  const current = readConfig({ config: { biliDmEnabled: true, biliDmIncludeSystem: true } });
  assert.equal(current.biliLikeNotifyEnabled, false);
  assert.equal(current.biliReplyNotifyEnabled, false);
  assert.equal(current.biliFollowNotifyEnabled, false);
  assert.equal(current.biliDmEnabled, true);
  assert.equal(current.biliDmIncludeSystem, true);
  assert.equal(current.biliInteractionPollSeconds, 300);
  assert.equal(current.biliFollowerPollSeconds, 600);
  assert.throws(() => validateConfig({ biliFollowerPollSeconds: 180 }));
  assert.throws(() => validateConfig({ biliInteractionPollSeconds: 120 }));
  assert.deepEqual(validateConfig(interactionConfig), interactionConfig);
});

test('notifications reject non-owner and group management and GET never reads account network', async (t) => {
  let upstream = 0;
  const env = await biliFixture(t, {
    interactionNative: true,
    biliClientOverrides: {
      async nav() { upstream += 1; return { mid: '123', serverTime: Date.now() }; },
      async interactionLikes() { upstream += 1; return { items: [], isEnd: true, cursor: null, serverTime: Date.now() }; },
    },
  });
  await env.runtime.interactionReady;
  const result = await env.route('GET', ROUTE + 'status', { params: { provider: 'bilibili' } });
  assert.equal(result.code, 200);
  assert.equal(result.data.available, true);
  assert.equal(upstream, 0);
  assert.equal(JSON.stringify(result.data).includes('actorNames'), false);
  for (const options of [
    { kind: 'group', chatId: 'group-1', userId: 'owner-1' },
    { kind: 'c2c', chatId: 'stranger', userId: 'stranger' },
    { kind: 'c2c', chatId: 'other-chat', userId: 'owner-1' },
  ]) {
    const message = await env.run(['通知', 'B站', '开'], options);
    assert.match(message.replies.join(), /主人.*私聊/);
    assert.equal(env.ctx.config.biliLikeNotifyEnabled, false);
  }
  const wrong = await env.route('POST', ROUTE + 'check', { params: { provider: 'xiaoheihe' } });
  assert.equal(wrong.code, 400);
  assert.equal(upstream, 0);
});

test('interaction target is independent of DM group and test sends a marked synthetic notification', async (t) => {
  const env = await biliFixture(t, {
    interactionNative: true, groups: { 'group-1': { name: '合成群' } },
    biliClientOverrides: { async interactionLikes() { return { items: [], cursor: null, isEnd: true, serverTime: Date.now() }; } },
  });
  await env.runtime.interactionReady;
  await env.runtime.settings.setBiliCookie('SESSDATA=synthetic-ABC; DedeUserID=123');
  await env.runtime.interactionSaveConfig(interactionConfig);
  await env.runtime.interactionCheck();
  await env.dmDelivery.configureTarget({ kind: 'group', target: 'group-1' });
  const snapshot = env.runtime.interactionStatus();
  assert.equal(snapshot.target.kind, 'c2c');
  const testResult = await env.runtime.interactionTest();
  assert.equal(testResult.sent, 1);
  assert.equal(env.calls.interactionPush[0].target, 'owner-1');
  assert.match(env.calls.interactionPush[0].text, /示例|测试/);
  assert.equal(env.ctx.config.biliDmEnabled, false);
  const selected = await env.runtime.interactionSetTarget({ kind: 'group', groupId: 'group-1' });
  assert.equal(selected.status.target.kind, 'group');
  const denied = await env.route('PUT', ROUTE + 'target', {
    params: { provider: 'bilibili' }, body: { kind: 'group', groupId: 'foreign-group', owner: true },
  });
  assert.equal(denied.code, 400);
  assert.equal(env.runtime.interactionStatus().target.groupId, 'group-1');
});

test('DM disabled can initialize and forward new Bili likes through the real store/content/delivery stack', async (t) => {
  const serverTime = Date.now();
  let response = { items: [], isEnd: true, cursor: null, serverTime };
  const env = await biliFixture(t, {
    interactionNative: true,
    biliClientOverrides: { async interactionLikes() { return response; } },
  });
  await env.runtime.interactionReady;
  await env.runtime.settings.setBiliCookie('SESSDATA=synthetic-ABC; DedeUserID=123');
  await env.runtime.interactionSaveConfig(interactionConfig);
  await env.runtime.interactionCheck();
  assert.equal(env.ctx.config.biliDmEnabled, false);
  assert.equal(env.calls.interactionPush.length, 0);
  response = {
    items: [{
      id: '9007199254740993', counts: 1, like_time: Math.floor(serverTime / 1000) + 5,
      users: [{ mid: '456', nickname: '合成点赞者' }],
      item: { item_id: '789', type: 'reply', business: '评论', title: '合成作品', desc: '合成正文', uri: 'https://www.bilibili.com/video/BV1xx411c7mD' },
    }],
    isEnd: true, cursor: null, serverTime: serverTime + 10_000,
  };
  await env.runtime.interactionCheck();
  assert.equal(env.calls.interactionPush.length, 1);
  assert.match(env.calls.interactionPush[0].text, /合成点赞者/);
  const result = await env.route('GET', ROUTE + 'status', { params: { provider: 'bilibili' } });
  const json = JSON.stringify(result.data);
  for (const secret of ['合成正文', '合成点赞者', '9007199254740993', 'synthetic-ABC']) assert.equal(json.includes(secret), false);
  await env.runtime.interactionCheck();
  assert.equal(env.calls.interactionPush.length, 1, 'repeat check deduplicates the real delivery stack');
  const state = JSON.parse(await fs.readFile(path.join(env.dir, 'bili-interaction-state.json'), 'utf8'));
  assert.equal(state.currentUid, '123');
  await env.runtime.deactivate('interaction integration teardown');
  await tick();
});

test('disabled queues remain owner-viewable but logout and account changes cannot reveal the old body', async (t) => {
  const at = Date.now();
  let uid = '123';
  let items = [];
  const env = await biliFixture(t, {
    interactionNative: true,
    biliClientOverrides: {
      async nav() { return { mid: uid, serverTime: at }; },
      async interactionLikes() { return { items, isEnd: true, cursor: null, serverTime: at }; },
    },
  });
  await env.runtime.interactionReady;
  await env.runtime.settings.setBiliCookie('SESSDATA=synthetic-a; DedeUserID=123');
  await env.runtime.interactionSaveConfig(interactionConfig);
  await env.runtime.interactionCheck();
  env.ctx.reach.canC2C = () => 'no';
  items = [{
    id: '8001', counts: 1, like_time: Math.floor(at / 1000) + 5,
    users: [{ mid: '456', nickname: '虚构用户' }],
    item: { item_id: '789', type: 'reply', business: '评论', desc: '仅属于账号甲的合成正文' },
  }];
  await env.runtime.interactionCheck();
  const persisted = JSON.parse(await fs.readFile(path.join(env.dir, 'bili-interaction-state.json'), 'utf8'));
  const event = Object.values(persisted.accounts['123'].events)[0];
  assert.ok(event);
  await env.runtime.interactionSaveConfig({ biliLikeNotifyEnabled: false });
  const viewed = await env.run(['通知', 'B站', '查看', event.shortId]);
  assert.match(viewed.sent.map((row) => row.text).join(), /仅属于账号甲的合成正文/);
  await env.runtime.settings.setBiliCookie('');
  const loggedOut = await env.run(['通知', 'B站', '查看', event.shortId]);
  assert.equal(loggedOut.sent.length, 0);
  assert.match(loggedOut.replies.join(), /登录/);
  uid = '124';
  await env.runtime.settings.setBiliCookie('SESSDATA=synthetic-b; DedeUserID=124');
  const switched = await env.run(['通知', 'B站', '查看', event.shortId]);
  assert.equal(switched.sent.length, 0);
  assert.doesNotMatch(switched.replies.join(), /仅属于账号甲的合成正文/);
});
