import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createSubscriptionCenter, plainTextOf, FEATURES, SOURCE_ID,
  bindSubscriptionCenter, resolveSubscriptionCenter, describeSubscriptionCenter,
} from '../subscription-center.js';
import { fixture } from './plugin-support.mjs';
import { DEFAULTS, readConfig, validateConfig } from '../settings.js';
import { createPlugin } from '../index.js';
import { createBiliDmDelivery } from '../bili-dm-delivery.js';
import { createBiliDmStore, makeMessageKey } from '../bili-dm-store.js';
import {
  createBiliInteractionDelivery, BiliInteractionDeliveryError,
} from '../bili-interaction-delivery.js';

const FEATURE_IDS = FEATURES.map((feature) => feature.id);

function fakeExt({
  available = true,
  replies = {},
  throwOn = null,
} = {}) {
  const calls = [];
  const state = { available };
  const ext = {
    get available() { return state.available; },
    async call(extId, action, payload) {
      calls.push({ extId, action, payload });
      if (typeof throwOn === 'function' && throwOn(action, extId, payload)) {
        throw new Error(`simulated ${action} failure`);
      }
      const handler = replies[action];
      if (typeof handler === 'function') return handler(payload);
      if (handler !== undefined) return handler;
      if (action === 'subscriptions.register') {
        return { ok: true, result: { ok: true, id: payload?.body?.id } };
      }
      if (action === 'subscriptions.publish') {
        return { ok: true, result: { ok: true, receipts: [] } };
      }
      return { ok: true, result: { ok: true } };
    },
  };
  return { ctx: { ext }, calls, state };
}

function activeCenter(options = {}) {
  const ext = fakeExt(options);
  const logs = [];
  const center = createSubscriptionCenter({
    ctx: ext.ctx,
    log: (message) => logs.push(message),
  });
  return { center, ext, logs };
}

// ---------- 设置与 schema ----------

test('settings: useSubscriptionCenter 默认 false 且 schema 暴露为 boolean', () => {
  assert.equal(DEFAULTS.useSubscriptionCenter, false);
  assert.equal(readConfig({ config: {} }).useSubscriptionCenter, false);
  assert.equal(readConfig({ config: { useSubscriptionCenter: true } }).useSubscriptionCenter, true);
  assert.equal(validateConfig({ useSubscriptionCenter: true }).useSubscriptionCenter, true);
  assert.throws(() => validateConfig({ useSubscriptionCenter: 'yes' }), /布尔/);
  const plugin = createPlugin();
  assert.equal(plugin.config.useSubscriptionCenter.type, 'boolean');
  assert.equal(plugin.config.useSubscriptionCenter.default, false);
});

// ---------- 单测：状态机 ----------

test('开关关 → off 且零 ext.call', async () => {
  const ext = fakeExt();
  const center = createSubscriptionCenter({ ctx: ext.ctx });
  assert.equal(center.status, 'off');
  await center.configure(false);
  assert.equal(center.status, 'off');
  assert.equal(ext.calls.length, 0);
});

test('available=false → unavailable 且零 ext.call，不抛', async () => {
  const ext = fakeExt({ available: false });
  const center = createSubscriptionCenter({ ctx: ext.ctx });
  await center.configure(true);
  assert.equal(center.status, 'unavailable');
  assert.equal(ext.calls.length, 0);
});

test('ctx.ext 缺失 → unavailable，不抛，publish 安全返回 attempted=false', async () => {
  const center = createSubscriptionCenter({ ctx: {} });
  await center.configure(true);
  assert.equal(center.status, 'unavailable');
  const result = await center.publish({
    feature: 'bili_dm', key: 'k', text: 't', source: { type: 'private', id: 'u' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempted, false);
});

test('开关开 + 可用 → register 一次，payload 形状合法且无 callbacks，状态 active', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  assert.equal(center.status, 'active');
  assert.equal(ext.calls.length, 1);
  const call = ext.calls[0];
  assert.equal(call.extId, 'dsh');
  assert.equal(call.action, 'subscriptions.register');
  assert.equal(call.payload.pluginId, 'media-parser');
  assert.equal(call.payload.body.id, 'media-parser');
  assert.equal(typeof call.payload.body.name, 'string');
  assert.ok(call.payload.body.name.length > 0 && call.payload.body.name.length <= 80);
  assert.ok(Array.isArray(call.payload.body.features));
  assert.equal(call.payload.body.features.length, 4);
  assert.deepEqual(call.payload.body.features.map((f) => f.id).sort(), [...FEATURE_IDS].sort());
  for (const feature of call.payload.body.features) {
    assert.match(feature.id, /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
    assert.ok(feature.name && feature.name.length <= 80);
    assert.deepEqual(feature.origins, [{ type: 'private', id: 'owner' }]);
  }
  assert.equal('callbacks' in call.payload, false);
  assert.equal('callbacks' in call.payload.body, false);
  assert.equal(call.payload.body.features.some((f) => 'callbacks' in f), false);
});

test('register 抛错 → unavailable、不抛、只记一次日志', async () => {
  const ext = fakeExt({ throwOn: (action) => action === 'subscriptions.register' });
  const logs = [];
  const center = createSubscriptionCenter({ ctx: ext.ctx, log: (m) => logs.push(m) });
  await center.configure(true);
  assert.equal(center.status, 'unavailable');
  assert.equal(ext.calls.length, 1);
  assert.equal(logs.length, 1);
  await center.configure(true);
  assert.equal(center.status, 'unavailable');
  assert.equal(ext.calls.length, 1);
  assert.equal(logs.length, 1);
});

test('register 回 ok:false → unavailable、不抛、只记一次日志', async () => {
  const ext = fakeExt({
    replies: { 'subscriptions.register': { ok: false, error: '没有装扩展 dsh' } },
  });
  const logs = [];
  const center = createSubscriptionCenter({ ctx: ext.ctx, log: (m) => logs.push(m) });
  await center.configure(true);
  assert.equal(center.status, 'unavailable');
  assert.equal(logs.length, 1);
  await center.configure(true);
  assert.equal(logs.length, 1);
});

test('publish 体形状正确且 ok:true 返回 { ok:true, attempted:true }', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  const result = await center.publish({
    feature: 'bili_dm',
    key: 'req-1',
    text: '【B站私信】正文',
    source: { type: 'private', id: 'owner-1' },
  });
  assert.deepEqual(result, { ok: true, attempted: true });
  const call = ext.calls[1];
  assert.equal(call.extId, 'dsh');
  assert.equal(call.action, 'subscriptions.publish');
  assert.deepEqual(call.payload, {
    pluginId: 'media-parser',
    body: {
      source: 'media-parser',
      notice: {
        feature: 'bili_dm',
        key: 'req-1',
        content: { text: '【B站私信】正文' },
        source: { type: 'private', id: 'owner-1' },
      },
    },
  });
});

test('publish 回 ok:false → { ok:false, attempted:true }，不抛', async () => {
  const { center, ext } = activeCenter({
    replies: { 'subscriptions.publish': { ok: false, error: 'forbidden' } },
  });
  await center.configure(true);
  const result = await center.publish({
    feature: 'douyin_dm', key: 'k', text: 't', source: { type: 'group', id: 'g1' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempted, true);
  assert.equal(typeof result.error, 'string');
  assert.equal(ext.calls.length, 2);
});

test('publish 抛错 / 403 / unsupported → 不抛，返回 attempted:true 失败', async () => {
  for (const replies of [
    { 'subscriptions.publish': { ok: false, error: 'unsupported' } },
    { 'subscriptions.publish': { ok: false, error: 'HTTP 403' } },
  ]) {
    const { center } = activeCenter({ replies });
    await center.configure(true);
    const result = await center.publish({
      feature: 'xiaoheihe_dm', key: 'k', text: 't', source: { type: 'private', id: 'u' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.attempted, true);
  }
  const { center } = activeCenter({
    throwOn: (action) => action === 'subscriptions.publish',
  });
  await center.configure(true);
  const result = await center.publish({
    feature: 'bili_interaction', key: 'k', text: 't', source: { type: 'private', id: 'u' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempted, true);
});

test('publish 入参校验失败 → attempted:false 且不调用 ext.call', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  const cases = [
    { feature: 'unknown', key: 'k', text: 't', source: { type: 'private', id: 'u' } },
    { feature: 'bili_dm', key: '', text: 't', source: { type: 'private', id: 'u' } },
    { feature: 'bili_dm', key: 'k', text: '   ', source: { type: 'private', id: 'u' } },
    { feature: 'bili_dm', key: 'k', text: 't', source: { type: 'unknown', id: 'u' } },
    { feature: 'bili_dm', key: 'k', text: 't', source: { type: 'private', id: '' } },
  ];
  for (const args of cases) {
    const result = await center.publish(args);
    assert.equal(result.ok, false);
    assert.equal(result.attempted, false);
  }
  assert.equal(ext.calls.length, 1);
});

// ---------- 纯函数 ----------

test('plainTextOf 只接受字符串或单文本字段对象', () => {
  assert.equal(plainTextOf('  原文  '), '原文');
  assert.equal(plainTextOf({ text: 'x' }), 'x');
  assert.equal(plainTextOf({ type: 'text', text: 'x' }), 'x');
  assert.equal(plainTextOf(''), null);
  assert.equal(plainTextOf('   '), null);
  assert.equal(plainTextOf({ text: '' }), null);
  assert.equal(plainTextOf({ text: '   ' }), null);
  assert.equal(plainTextOf({ text: 'x', image: 'a.png' }), null);
  assert.equal(plainTextOf({ text: 'x', type: 'image' }), null);
  assert.equal(plainTextOf([{ type: 'text', text: 'x' }]), null);
  assert.equal(plainTextOf({ segments: [{ text: 'x' }] }), null);
  assert.equal(plainTextOf({ card: {}, text: 'x' }), null);
  assert.equal(plainTextOf(null), null);
  assert.equal(plainTextOf(undefined), null);
});

test('wantsPublish：仅 active + 单段纯文本为 true', async () => {
  const off = createSubscriptionCenter({ ctx: fakeExt().ctx });
  assert.equal(off.wantsPublish({ body: 'x', singleSegment: true }), false);

  const unavailable = createSubscriptionCenter({ ctx: fakeExt({ available: false }).ctx });
  await unavailable.configure(true);
  assert.equal(unavailable.wantsPublish({ body: 'x', singleSegment: true }), false);

  const { center } = activeCenter();
  await center.configure(true);
  assert.equal(center.wantsPublish({ body: 'x', singleSegment: true }), true);
  assert.equal(center.wantsPublish({ body: 'x', singleSegment: false }), false);
  assert.equal(center.wantsPublish({ body: { text: 'x' }, singleSegment: true }), true);
  assert.equal(center.wantsPublish({ body: { text: 'x', image: 'a' }, singleSegment: true }), false);
  assert.equal(center.wantsPublish({ body: [{ text: 'x' }], singleSegment: true }), false);
  assert.equal(center.wantsPublish({ body: '', singleSegment: true }), false);
});

// ---------- 注销 / 开关切换 ----------

test('dispose 尽力 unregister 且状态回 off', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  await center.dispose();
  assert.equal(center.status, 'off');
  assert.equal(ext.calls.length, 2);
  assert.equal(ext.calls[1].action, 'subscriptions.unregister');
  assert.deepEqual(ext.calls[1].payload, {
    pluginId: 'media-parser',
    body: { id: 'media-parser' },
  });
  const idle = activeCenter();
  await idle.center.dispose();
  assert.equal(idle.ext.calls.length, 0);
});

test('开关关 → unregister；关后再开能重新注册', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  await center.configure(false);
  assert.equal(center.status, 'off');
  assert.equal(ext.calls[1].action, 'subscriptions.unregister');
  await center.configure(true);
  assert.equal(center.status, 'active');
  assert.equal(ext.calls.filter((c) => c.action === 'subscriptions.register').length, 2);
});

test('bindSubscriptionCenter 按 ctx 解析且不污染未绑定 ctx', () => {
  const ctx = {};
  assert.equal(resolveSubscriptionCenter(null, ctx), null);
  const center = createSubscriptionCenter({ ctx });
  bindSubscriptionCenter(ctx, center);
  assert.equal(resolveSubscriptionCenter(null, ctx), center);
  assert.equal(resolveSubscriptionCenter(center, {}), center);
  assert.equal(resolveSubscriptionCenter(null, {}), null);
});

// ---------- 接线：源码切片 ----------

test('4 个 delivery 文件均接入中心分支且 8 处调用带对应 feature', () => {
  const root = new URL('../', import.meta.url);
  const expectations = [
    ['bili-dm-delivery.js', 'bili_dm', 2],
    ['douyin-dm-delivery.js', 'douyin_dm', 2],
    ['xiaoheihe-dm-delivery.js', 'xiaoheihe_dm', 2],
    ['bili-interaction-delivery.js', 'bili_interaction', 2],
  ];
  for (const [file, feature, count] of expectations) {
    const source = fs.readFileSync(new URL(file, root), 'utf8');
    assert.match(source, /resolveSubscriptionCenter/, `${file} resolveSubscriptionCenter`);
    assert.match(source, /wantsPublish/, `${file} wantsPublish`);
    assert.match(source, /plainTextOf/, `${file} plainTextOf`);
    assert.match(source, /center = null/, `${file} center 可选依赖`);
    const hits = source.split(`feature: '${feature}'`).length - 1;
    assert.equal(hits, count, `${file} feature ${feature} 接线数`);
    assert.match(source, /subscriptions\.publish|dispatchViaCenter/, `${file} publish 分支`);
  }
});

// ---------- 行为：bili-dm-delivery ----------

function memoryFs() {
  const files = new Map();
  return {
    async readFile(file) {
      if (!files.has(file)) {
        const error = new Error('ENOENT');
        error.code = 'ENOENT';
        throw error;
      }
      return files.get(file);
    },
    async writeFile(file, data) { files.set(file, String(data)); },
    async rename(from, to) {
      if (!files.has(from)) throw new Error('missing temporary file');
      files.set(to, files.get(from));
      files.delete(from);
    },
    async unlink(file) { files.delete(file); },
    async mkdir() {},
  };
}

async function biliDmSetup() {
  let clock = 1_700_000_000_000;
  const store = createBiliDmStore({
    dataDir: '/data', robotKey: 'bot-1', fs: memoryFs(), now: () => clock,
  });
  await store.ready;
  await store.setCurrentUid('9007199254740993');
  await store.bind('owner-1');
  const addMessage = async (text, seq = 1) => {
    const msgKey = `9007199254740993${seq}`;
    const key = makeMessageKey({
      robotKey: 'bot-1', accountUid: '9007199254740993', sessionType: 1, talkerId: '42',
      msgKey, seqno: String(seq),
    });
    await store.transaction((draft) => {
      draft.accounts['9007199254740993'].messages[key] = {
        key,
        accountUid: '9007199254740993',
        sessionType: 1,
        talkerId: '42',
        conversationKey: '1:42',
        msgKey,
        seqno: String(seq),
        messageId: msgKey,
        senderUid: '555',
        senderName: '',
        sentAt: 1_700_000_000,
        type: 'text',
        rawType: 1,
        text,
        imageUrls: [],
        shareUrls: [],
        sourceStatus: 'ok',
        status: 'unfinished',
        deliveryState: 'queued',
        createdAt: clock,
        completedAt: null,
      };
    });
    return key;
  };
  const advance = (ms) => { clock += ms; };
  return { store, addMessage, advance };
}

function biliDmHost() {
  const calls = [];
  const ledger = new Map();
  const ctx = {
    isOwner: (id) => id === 'owner-1',
    reach: { canC2C: async () => 'yes' },
    quotaLeft: async () => 10,
    push: async (target, text, options) => {
      calls.push({ target, text, options });
      ledger.set(options.requestId, { state: 'sent' });
      return { id: `msg-${calls.length}` };
    },
    delivery: { get: (requestId) => ledger.get(requestId) || null },
    api: { seqMap: new Map() },
  };
  return { ctx, calls, ledger };
}

function dmSegments(store, key) {
  return Object.values(store.current().accounts['9007199254740993'].segments)
    .filter((segment) => segment.messageKey === key)
    .sort((left, right) => left.index - right.index);
}

test('行为：bili-dm active + 单段纯文本 → 只 publish，ctx.push 0 次，记账 sent', async () => {
  const { store, addMessage } = await biliDmSetup();
  const h = biliDmHost();
  const { center, ext } = activeCenter();
  await center.configure(true);
  bindSubscriptionCenter(h.ctx, center);
  const delivery = createBiliDmDelivery({ store, ctx: h.ctx });
  const key = await addMessage('单段纯文本提醒');
  await delivery.pump();
  assert.equal(h.calls.length, 0);
  assert.equal(ext.calls.length, 2);
  const publish = ext.calls[1];
  assert.equal(publish.action, 'subscriptions.publish');
  assert.equal(publish.payload.body.notice.feature, 'bili_dm');
  const segment = dmSegments(store, key)[0];
  assert.equal(publish.payload.body.notice.key, segment.requestId);
  assert.equal(publish.payload.body.notice.content.text, segment.body.trim());
  assert.deepEqual(publish.payload.body.notice.source, { type: 'private', id: 'owner-1' });
  assert.equal(segment.state, 'sent');
});

test('行为：bili-dm publish 失败 → 记账 failed 且不回落 ctx.push', async () => {
  const { store, addMessage, advance } = await biliDmSetup();
  const h = biliDmHost();
  const { center, ext } = activeCenter({
    replies: { 'subscriptions.publish': { ok: false, error: 'forbidden' } },
  });
  await center.configure(true);
  const delivery = createBiliDmDelivery({ store, ctx: h.ctx, center, now: () => 1_700_000_000_000 });
  const key = await addMessage('失败不回落');
  await delivery.pump();
  assert.equal(h.calls.length, 0);
  assert.equal(ext.calls.length, 2);
  const segment = dmSegments(store, key)[0];
  assert.equal(segment.state, 'failed');
  // 退避后再次尝试仍走中心，不回落 push
  advance(120_000);
  await createBiliDmDelivery({ store, ctx: h.ctx, center, now: () => 1_700_000_120_000 }).pump();
  assert.equal(h.calls.length, 0);
  assert.equal(ext.calls.filter((c) => c.action === 'subscriptions.publish').length, 2);
});

test('行为：bili-dm 多段消息整条走旧路（publish 0 次，push 1 次）', async () => {
  const { store, addMessage } = await biliDmSetup();
  const h = biliDmHost();
  const { center, ext } = activeCenter();
  await center.configure(true);
  const delivery = createBiliDmDelivery({ store, ctx: h.ctx, center });
  const key = await addMessage('多段内容'.repeat(500));
  await delivery.pump();
  const segs = dmSegments(store, key);
  assert.ok(segs.length > 1);
  assert.equal(ext.calls.length, 1);
  assert.equal(h.calls.length, segs.length);
  assert.match(h.calls[0].text, /【B站私信】/);
  assert.ok(segs.every((segment) => segment.state === 'sent'));
});

test('行为：bili-dm 开关关 / available:false → 走旧路且无 publish', async () => {
  for (const mode of ['off', 'unavailable']) {
    const { store, addMessage } = await biliDmSetup();
    const h = biliDmHost();
    const { center, ext } = activeCenter({ available: mode !== 'unavailable' });
    await center.configure(mode === 'off' ? false : true);
    const delivery = createBiliDmDelivery({ store, ctx: h.ctx, center });
    await addMessage(`旧路-${mode}`);
    await delivery.pump();
    assert.equal(ext.calls.filter((c) => c.action === 'subscriptions.publish').length, 0);
    assert.equal(h.calls.length, 1);
  }
});

// ---------- 行为：bili-interaction-delivery ----------

const T = 1_700_000_000_000;
const UID = '9007199254740993';
const ROBOT = 'robot-1';
const EPOCH = 'epoch-1';

function sampleEvent(category = 'like', index = 1) {
  const shortId = String(index).padStart(12, 'A');
  return {
    category,
    identity: `${category}-${index}`,
    sourceRevision: `${category}-${index}-r1`,
    sourceAt: 1_699_999_990,
    observedAt: T + index,
    count: 1,
    aggregate: false,
    unavailable: false,
    actorNames: [`用户${index}`],
    actorUids: [String(500 + index)],
    objectId: String(700 + index),
    type: category,
    business: '',
    title: `来源 ${index}`,
    body: category === 'reply' ? `正文 ${index}` : '',
    targetContent: `被回复内容 ${index}`,
    rootContent: '',
    link: `https://space.bilibili.com/${5000 + index}`,
    key: `${category}:${index}`,
    shortId: `BI-${shortId}`,
    state: 'queued',
    createdAt: T + index,
    updatedAt: T + index,
    batchKey: '',
  };
}

function interactionSetup() {
  let state = {
    schemaVersion: 1,
    robotKey: ROBOT,
    currentUid: UID,
    target: { kind: 'c2c', groupId: '', version: 0 },
    accounts: {
      [UID]: {
        accountEpoch: EPOCH,
        categories: {
          like: { enabled: true, observations: { 'like-1': { sourceRevision: 'like-1-r1' } } },
          reply: { enabled: false, observations: {} },
          follow: { enabled: true, observations: {} },
        },
        events: {},
        batches: {},
      },
    },
  };
  const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const store = {
    ready: Promise.resolve(),
    current() { return clone(state); },
    read(fn) { return fn(state); },
    async flush() {},
    bindOwner(owner) {
      if (!state.target) state.target = { kind: 'c2c', groupId: '', version: 0 };
      state.owner = owner;
    },
    settings: { owner: '' },
    transaction(mutator) {
      const draft = clone(state);
      const result = mutator(draft);
      state = draft;
      return Promise.resolve(clone(result));
    },
    snapshot() { return clone(state); },
  };
  const pushes = [];
  const ledger = new Map();
  const ctx = {
    isOwner: async (target) => target === 'owner-1',
    reach: { canC2C: async () => true, canGroupPush: async () => true },
    quotaLeft: async () => 10,
    getGroup: async (id) => ({ groupId: id, groupOpenid: id, name: '测试群', enabled: true }),
    gate: { check: async () => ({ allowed: true }) },
    ledger: {
      get: (requestId) => ledger.get(requestId) || null,
      set: (requestId, value) => ledger.set(requestId, value),
    },
    api: { seqMap: new Map() },
    async push(target, text, options) {
      pushes.push({ target, text, options });
      ledger.set(options.requestId, { state: 'sent' });
      return { id: `push-${pushes.length}` };
    },
  };
  let clock = T;
  const sharedStore = {
    binding() { return { target: 'owner-1', version: 1 }; },
    async reserveSendCall() {
      const recent = sharedStore.calls.filter((value) => clock - value < 60_000);
      if (recent.length >= 2) {
        throw new BiliInteractionDeliveryError('DM_RATE_LIMIT', 'rate limited');
      }
      sharedStore.calls.push(clock);
      return { used: recent.length + 1, remaining: 1 - recent.length };
    },
    rateInfo() { return { used: 0, remaining: 2 }; },
    calls: [],
  };
  const groups = { resolve: async (id) => ({ id, name: '测试群', enabled: true }) };
  const addEvent = (event) => store.transaction((draft) => {
    draft.accounts[UID].events[event.key] = event;
  });
  return { store, sharedStore, ctx, groups, pushes, addEvent, now: () => clock };
}

test('行为：bili-interaction active + 单段纯文本 → 只 publish，push 0 次，批次 sent', async () => {
  const f = interactionSetup();
  const { center, ext } = activeCenter();
  await center.configure(true);
  const delivery = createBiliInteractionDelivery({
    store: f.store, sharedStore: f.sharedStore, ctx: f.ctx, groups: f.groups, now: f.now, center,
  });
  await f.addEvent(sampleEvent('like', 1));
  const result = await delivery.pump({ accountUid: UID, enabledCategories: ['like'], guard: () => true });
  assert.equal(result.sent, 1);
  assert.equal(f.pushes.length, 0);
  assert.equal(ext.calls.length, 2);
  const publish = ext.calls[1];
  assert.equal(publish.action, 'subscriptions.publish');
  assert.equal(publish.payload.body.notice.feature, 'bili_interaction');
  assert.deepEqual(publish.payload.body.notice.source, { type: 'private', id: 'owner-1' });
  const batch = Object.values(f.store.snapshot().accounts[UID].batches)[0];
  assert.equal(batch.state, 'sent');
  assert.equal(publish.payload.body.notice.key, batch.segments[0].requestId);
});

test('行为：bili-interaction publish 失败 → 批次 failed 且不回落 push', async () => {
  const f = interactionSetup();
  const { center, ext } = activeCenter({
    replies: { 'subscriptions.publish': { ok: false, error: 'unsupported' } },
  });
  await center.configure(true);
  const delivery = createBiliInteractionDelivery({
    store: f.store, sharedStore: f.sharedStore, ctx: f.ctx, groups: f.groups, now: f.now, center,
  });
  await f.addEvent(sampleEvent('like', 1));
  const result = await delivery.pump({ accountUid: UID, enabledCategories: ['like'], guard: () => true });
  assert.equal(f.pushes.length, 0);
  assert.equal(ext.calls.filter((c) => c.action === 'subscriptions.publish').length, 1);
  assert.equal(result.state, 'failed');
  const batch = Object.values(f.store.snapshot().accounts[UID].batches)[0];
  assert.equal(batch.state, 'failed');
});

test('行为：bili-interaction 开关关 → 走旧路且无 publish', async () => {
  const f = interactionSetup();
  const { center, ext } = activeCenter();
  await center.configure(false);
  const delivery = createBiliInteractionDelivery({
    store: f.store, sharedStore: f.sharedStore, ctx: f.ctx, groups: f.groups, now: f.now, center,
  });
  await f.addEvent(sampleEvent('like', 1));
  const result = await delivery.pump({ accountUid: UID, enabledCategories: ['like'], guard: () => true });
  assert.equal(result.sent, 1);
  assert.equal(ext.calls.length, 0);
  assert.equal(f.pushes.length, 1);
  assert.equal(SOURCE_ID, 'media-parser');
});

// ---------- subscriptions.list 查询与状态展示 ----------

test('list active 成功：参数 {pluginId, query}、白名单提取且不泄漏未知键', async () => {
  const { center, ext } = activeCenter({
    replies: {
      'subscriptions.list': {
        ok: true,
        result: {
          ok: true,
          room: 'secret-room',
          sources: [{
            id: 'media-parser',
            name: '媒体解析通知',
            features: [{ id: 'bili_dm', name: 'B站私信提醒', identity: 'secret-feature', description: 'secret-desc' }],
            targets: ['room-a', 'room-b'],
            reports: [{ at: 1, body: 'private message body' }],
            token: 'secret-token',
          }],
          unknown: 'must-not-leak',
        },
      },
    },
  });
  await center.configure(true);
  const result = await center.list({ source: 'media-parser' });
  const listCall = ext.calls.find((call) => call.action === 'subscriptions.list');
  assert.deepEqual(listCall.payload, { pluginId: 'media-parser', query: { source: 'media-parser' } });
  assert.deepEqual(result, {
    ok: true,
    attempted: true,
    data: {
      rows: [{
        id: 'media-parser',
        name: '媒体解析通知',
        features: [{ id: 'bili_dm', name: 'B站私信提醒' }],
        targetCount: 2,
      }],
      total: 1,
    },
  });
  const serialized = JSON.stringify(result);
  for (const secret of ['secret-room', 'secret-feature', 'secret-desc', 'private message body', 'secret-token', 'room-a', 'must-not-leak']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  const defaults = await center.list();
  assert.deepEqual(ext.calls.at(-1).payload, { pluginId: 'media-parser', query: {} });
  assert.equal(defaults.ok, true);
});

test('list 白名单兼容 rows/items/count 形状并跳过无效行', async () => {
  const { center, ext } = activeCenter({
    replies: {
      'subscriptions.list': {
        ok: true,
        result: {
          ok: true,
          items: [
            { id: 'media-parser', name: 'A', features: 'bad', targets: [1, 't1', 't2'], secret: 'x' },
            { id: '' },
            null,
          ],
          count: 4,
        },
      },
    },
  });
  await center.configure(true);
  const result = await center.list();
  assert.deepEqual(result, {
    ok: true,
    attempted: true,
    data: {
      rows: [{ id: 'media-parser', name: 'A', features: [], targetCount: 2 }],
      total: 4,
    },
  });
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(ext.calls.filter((call) => call.action === 'subscriptions.list').length, 1);
});

test('list query 非 plain object → bad-params 且零调用', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  assert.equal(ext.calls.length, 1);
  for (const bad of [null, [], ['a'], 'x', 1, true]) {
    const result = await center.list(bad);
    assert.deepEqual(result, { ok: false, attempted: false, error: 'bad-params' });
  }
  assert.equal(ext.calls.length, 1);
  assert.equal(center.status, 'active');
});

test('list 在 off / unavailable 状态零调用', async () => {
  const off = activeCenter();
  const offResult = await off.center.list();
  assert.deepEqual(offResult, { ok: false, attempted: false, error: 'inactive' });
  assert.equal(off.ext.calls.length, 0);

  const unavailable = activeCenter({ available: false });
  await unavailable.center.configure(true);
  assert.equal(unavailable.center.status, 'unavailable');
  const unavailableResult = await unavailable.center.list({ room: 'x' });
  assert.deepEqual(unavailableResult, { ok: false, attempted: false, error: 'unavailable' });
  assert.equal(unavailable.ext.calls.length, 0);
});

test('list 在 active 后 available=false 的旧宿主降级为 unavailable 且零新增调用', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  assert.equal(ext.calls.length, 1);
  ext.state.available = false;
  const result = await center.list();
  assert.deepEqual(result, { ok: false, attempted: false, error: 'unavailable' });
  assert.equal(ext.calls.length, 1);
  assert.equal(center.status, 'active');
});

test('list 回执 ok:false → 截断 ≤200、去换行/遮罩密钥、不抛且只记一次日志', async () => {
  const raw = `boom\nAuthorization: Bearer abc123 token=supersecret ${'x'.repeat(400)}`;
  const { center, ext, logs } = activeCenter({
    replies: { 'subscriptions.list': { ok: false, error: raw } },
  });
  await center.configure(true);
  const first = await center.list();
  const second = await center.list();
  assert.equal(first.ok, false);
  assert.equal(first.attempted, true);
  assert.ok(first.error.length <= 200);
  assert.equal(/[\r\n]/.test(first.error), false);
  assert.equal(first.error.includes('supersecret'), false);
  assert.equal(first.error.includes('abc123'), false);
  assert.match(first.error, /\[redacted\]/);
  assert.deepEqual(second, first);
  assert.equal(center.status, 'active');
  assert.equal(ext.calls.filter((call) => call.action === 'subscriptions.list').length, 2);
  assert.equal(logs.filter((message) => message.includes('明细')).length, 1);
});

test('list 调用抛错 → 不抛、失败截断且只记一次日志', async () => {
  const { center, ext, logs } = activeCenter({
    throwOn: (action) => action === 'subscriptions.list',
  });
  await center.configure(true);
  const first = await center.list();
  const second = await center.list();
  assert.equal(first.ok, false);
  assert.equal(first.attempted, true);
  assert.ok(first.error.length > 0 && first.error.length <= 200);
  assert.deepEqual(second, first);
  assert.equal(center.status, 'active');
  assert.equal(ext.calls.filter((call) => call.action === 'subscriptions.list').length, 2);
  assert.equal(logs.filter((message) => message.includes('明细')).length, 1);
});

test('list 不改状态机、不触发注册/注销、不写盘', async () => {
  const { center, ext } = activeCenter();
  await center.configure(true);
  const baseline = ext.calls.length;
  const snapshot = center.status;
  await center.list();
  await center.list();
  assert.equal(center.status, snapshot);
  assert.deepEqual(ext.calls.slice(baseline).map((call) => call.action), ['subscriptions.list', 'subscriptions.list']);
  await center.configure(true);
  assert.equal(center.status, 'active');
  assert.equal(ext.calls.filter((call) => call.action === 'subscriptions.register').length, 1);
  assert.equal(ext.calls.filter((call) => call.action === 'subscriptions.unregister').length, 0);
  await center.dispose();
  assert.equal(center.status, 'off');
  assert.equal(ext.calls.filter((call) => call.action === 'subscriptions.unregister').length, 1);
});

test('摘要文案：off/unavailable/active 成功计数/失败降级', async () => {
  const off = createSubscriptionCenter({ ctx: fakeExt().ctx });
  assert.deepEqual(await describeSubscriptionCenter(off), { ok: true, status: 'off', label: '未启用' });

  const unavailable = createSubscriptionCenter({ ctx: fakeExt({ available: false }).ctx });
  await unavailable.configure(true);
  assert.deepEqual(await describeSubscriptionCenter(unavailable), { ok: true, status: 'unavailable', label: '宿主不支持' });

  const active = activeCenter({
    replies: {
      'subscriptions.list': {
        ok: true,
        result: { ok: true, sources: [{ id: 'media-parser', name: '媒体解析通知', features: [{ id: 'bili_dm', name: 'B站私信提醒' }], targets: [] }] },
      },
    },
  });
  await active.center.configure(true);
  assert.deepEqual(await describeSubscriptionCenter(active.center), {
    ok: true, status: 'active', label: '已接入 1 项', total: 1,
  });

  const degraded = activeCenter({ replies: { 'subscriptions.list': { ok: false, error: 'nope' } } });
  await degraded.center.configure(true);
  assert.deepEqual(await describeSubscriptionCenter(degraded.center), {
    ok: true, status: 'active', label: '已接入（明细不可用）',
  });
});

test('管理页状态路由、配置保存刷新与页面只读状态区接线', async (t) => {
  const env = await fixture(t, { config: { useSubscriptionCenter: true } });
  const ext = fakeExt({
    replies: {
      'subscriptions.list': {
        ok: true,
        result: {
          ok: true,
          sources: [{ id: 'media-parser', name: '媒体解析通知', features: [{ id: 'bili_dm', name: 'B站私信提醒' }], targets: ['room-1'] }],
        },
      },
    },
  });
  env.ctx.ext = ext.ctx.ext;
  await env.runtime.applySubscriptionCenter();
  assert.equal(env.runtime.subscriptionCenter.status, 'active');
  assert.equal(env.logs.filter((entry) => entry.level === 'info' && entry.text.includes('订阅中心已接入')).length, 1);
  await env.runtime.applySubscriptionCenter();
  assert.equal(env.logs.filter((entry) => entry.level === 'info' && entry.text.includes('订阅中心已接入')).length, 1);

  const active = await env.route('GET', '/subscription/status');
  assert.equal(active.code, 200);
  assert.deepEqual(active.data, { ok: true, status: 'active', label: '已接入 1 项', total: 1 });

  const put = await env.route('PUT', '/config', { body: { config: { useSubscriptionCenter: false } } });
  assert.equal(put.code, 200);
  const after = await env.route('GET', '/subscription/status');
  assert.equal(after.code, 200);
  assert.deepEqual(after.data, { ok: true, status: 'off', label: '未启用' });
  assert.equal(env.runtime.subscriptionCenter.status, 'off');

  const html = fs.readFileSync(new URL('../page.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  assert.match(html, /id="subscription-status"/);
  assert.match(html, /订阅中心：/);
  assert.match(script, /\/subscription\/status/);
  assert.match(html, /v0\.8\.1/);
  assert.equal(html.includes('v0.7.0'), false);
});
