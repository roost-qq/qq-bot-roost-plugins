import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { readConfig, validateConfig } from '../settings.js';
import { createDouyinRuntime } from '../douyin-runtime.js';
import { createDouyinWorkerRuntime } from '../douyin-worker.js';
import { createDouyinNetworkGate, validateDouyinGateRequest } from '../douyin-network-gate.js';
import { createDouyinInteractionStore } from '../douyin-interaction-store.js';
import { createDouyinInteractionService } from '../douyin-interaction.js';
import { createDouyinInteractionDelivery } from '../douyin-interaction-delivery.js';
import { registerPanel } from '../panel.js';
import { normalizeNotice, safeInteractionLink } from '../douyin-interaction-content.js';
import { readNoticePage } from '../douyin-notice-client.js';
import { NOTICE_PROFILE, NOTICE_PATH, NOTICE_COUNT_PATH, validateInteractionPayload,
  validateInteractionResponse } from '../douyin-interaction-contract.js';

const T = 1800000000000, UID = '9007199254740993123';
const actor = { uid: '9007199254740993999', sec_uid: 'MS4wLjABAAAAAAAAabcdef', nickname: '用户甲😀' };
function raw(category = 'like', nid = '9999999999999999999', at = T - 100000, extra = {}) {
  const user = structuredClone(actor);
  return { nid_str: nid, type: { like: 41, reply: 31, follow: 33 }[category],
    create_time: Math.floor(at / 1000),
    ...{ like: { digg: { from_user: [user], merge_count: 1, content: '说明',
      aweme: { aweme_id: '8888888888888888888', desc: '作品标题' } } },
    reply: { comment: { comment: { cid: '7777777777777777777', user, text: '新的评论😀\n第二行', reply_id: '0' },
      aweme: { aweme_id: '8888888888888888888', desc: '作品标题' } } },
    follow: { follow: { from_user: user, content: '关注了你' } } }[category], ...extra };
}
function page(category, items = [], more = false, cursor = null) {
  return { providerAccountId: UID, accountEpoch: 2, sourceProfile: NOTICE_PROFILE, category,
    observedAt: T, normalizedNotices: items, nextCursor: cursor, hasMore: more,
    filtered: 0, quarantined: 0, coverage: { limited: true }, finiteReasonCode: '' };
}
async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'roost-dyi-'));
  let clock = T, config = { ...readConfig({ config: {} }), douyinLikeNotifyEnabled: true, ...options.config };
  let currentEpoch = 'epoch-1', currentUid = UID, generation = 1;
  const calls = [], pushes = [], ledger = new Map();
  let response = (category) => page(category, []);
  const settings = { current: () => ({ ...config }), async saveConfig(patch) { config = { ...config, ...validateConfig(patch) }; } };
  const runtime = {
    async interactionSession() {
      const uid = currentUid, epoch = currentEpoch, token = generation;
      return { uid, epoch, token, workerEpoch: 2,
        request: async (action, input) => { calls.push({ action, input }); return response(input.category, input); } };
    },
    interactionSessionCurrent: (snapshot) => snapshot.uid === currentUid && snapshot.epoch === currentEpoch && snapshot.token === generation,
    async interactionRelease() {},
  };
  const store = createDouyinInteractionStore({ dataDir: dir, robotKey: 'robot', now: () => clock, ...options.store });
  await store.ready;
  const sharedStore = { binding: () => ({ target: 'owner', version: 1 }),
    reserveSendCall: async ({ guard } = {}) => { if (guard && !guard()) throw Object.assign(new Error(), { code: 'DM_STALE' }); return { remaining: 1 }; },
    rateInfo: () => ({ used: 0, remaining: 2 }) };
  const ctx = { isOwner: async (id) => id === 'owner', quotaLeft: () => 20,
    push: async (target, text, input) => { pushes.push({ target, text, input }); return options.pushResult ?? { id: 'sent' }; },
    delivery: { get: (key) => ledger.get(key) }, reach: { canC2C: () => true, canGroupPush: () => true },
    getGroup: (id) => ({ id, name: '测试群', enabled: true }), gate: { check: () => true } };
  const nativeDelivery = createDouyinInteractionDelivery({ store, sharedStore, ctx, now: () => clock,
    groups: { resolve: (id) => ({ id, enabled: true, name: '群' }) } });
  const delivery = options.native ? nativeDelivery : { status: () => ({ queue: {} }), async pump() {} };
  const service = createDouyinInteractionService({ store, runtime, settings, delivery, now: () => clock, autoSchedule: false });
  await service.start();
  t.after(async () => { service.deactivate(); nativeDelivery.deactivate(); await service.flush(); await fs.rm(dir, { recursive: true, force: true }); });
  return { dir, store, settings, service, sharedStore, delivery: nativeDelivery, calls, pushes, ledger, runtime, ctx,
    clock: (value) => { clock = value; }, config: async (patch) => { await settings.saveConfig(patch); await service.configChanged(); },
    source: (fn) => { response = fn; }, switchAccount: (uid = UID, epoch = 'epoch-2') => { currentUid = uid; currentEpoch = epoch; generation++; } };
}
const events = (env) => Object.values(env.store.current().accounts[env.store.current().currentUid]?.events || {});

test('v0.7 flags default off with separate validated poll windows', () => {
  const c = readConfig({ config: { douyinDmEnabled: true } });
  for (const key of ['Like', 'Reply', 'Follow']) assert.equal(c[`douyin${key}NotifyEnabled`], false);
  assert.equal(c.douyinInteractionPollSeconds, 300); assert.equal(c.douyinFollowerPollSeconds, 600);
  assert.equal(c.douyinDmEnabled, true);
  assert.throws(() => validateConfig({ douyinInteractionPollSeconds: 120 }));
  assert.throws(() => validateConfig({ douyinFollowerPollSeconds: 299 }));
});

test('notice mapping keeps integers, distinct identities and Chinese content without UID dedup', () => {
  const a = normalizeNotice(raw('reply'), 'reply');
  const b = normalizeNotice(raw('reply', '9999999999999999998'), 'reply');
  assert.notEqual(a.identity, b.identity);
  assert.equal(a.actorUids[0], actor.uid);
  assert.equal(a.objectId, '8888888888888888888');
  assert.equal(a.body, '新的评论😀\n第二行');
  assert.equal(a.targetContent, '');
  assert.equal(normalizeNotice(raw('follow'), 'follow').type, 'new_follow');
  assert.equal(normalizeNotice(raw('like', '1', T, { nid_str: undefined, nid: Number.MAX_SAFE_INTEGER + 1 }), 'like').quarantined, true);
});

test('reaction, mentions, recommendations and follow requests cannot become work interactions', () => {
  assert.equal(normalizeNotice(raw('like', '1', T, { message: { reaction: {} } }), 'like').filtered, true);
  for (const type of [45, 98, 9009]) assert.equal(normalizeNotice(raw('follow', '2', T, { type }), 'follow').filtered, true);
  assert.equal(normalizeNotice(raw('like', '3', T, { type: 123 }), 'like').quarantined, true);
  const commentLike = raw('like'); commentLike.digg.comment_id = '123';
  assert.equal(normalizeNotice(commentLike, 'like').reasonCode, 'DYI_COMMENT_LIKE');
});

test('reply target comes from explicit reply_comment, never work description or parent aweme ID', () => {
  const r = raw('reply');
  r.comment.reply_comment = { text: '被回复的评论' }; r.comment.parent_id = '8888888888888888888';
  let n = normalizeNotice(r, 'reply');
  assert.equal(n.type, 'work_comment'); assert.equal(n.targetContent, '被回复的评论');
  r.comment.parent_id = '123456';
  n = normalizeNotice(r, 'reply'); assert.equal(n.type, 'comment_reply'); assert.equal(n.parentCommentId, '123456');
});

test('only fixed official HTTPS work/secure-user links survive', () => {
  for (const u of ['http://www.douyin.com/video/123', 'https://www.douyin.com.evil/video/123',
    'https://www.douyin.com/user/12345', 'https://www.douyin.com/video/123?cookie=secret',
    'https://u:p@www.douyin.com/video/123']) assert.equal(safeInteractionLink(u), '');
  assert.equal(safeInteractionLink('https://www.douyin.com/video/123'), 'https://www.douyin.com/video/123');
  const r = raw('follow'); delete r.follow.from_user.sec_uid;
  assert.equal(normalizeNotice(r, 'follow').link, '');
});

test('IPC rejects arbitrary network options, wrong page size, unsafe cursor and old response epoch', () => {
  const input = { category: 'like', cursor: { maxTime: '0', minTime: '1' }, count: 20, providerAccountId: UID, accountEpoch: 2 };
  assert.equal(validateInteractionPayload('interactionPage', input).count, 20);
  for (const patch of [{ url: 'https://evil.test' }, { is_mark_read: 1 }, { count: 200 }, { category: 'all' },
    { accountEpoch: '2' }, { cursor: { maxTime: '1e5', minTime: '0' } }]) assert.throws(() => validateInteractionPayload('interactionPage', { ...input, ...patch }));
  assert.throws(() => validateInteractionResponse('interactionPage', { ...page('like'), accountEpoch: 1 }, input));
  assert.throws(() => validateInteractionResponse('interactionPage', page('reply'), input));
  assert.throws(() => validateInteractionResponse('interactionPage', { ...page('like'), junk: 'x'.repeat(600000) }, input));
});

test('both gate ends enforce readonly notice semantics and charge data, including count', async () => {
  const descriptors = [];
  const gate = createDouyinNetworkGate({ now: () => T, coordinate: { run: async (descriptor, task) => {
    const safe = validateDouyinGateRequest(descriptor, { now: T });
    descriptors.push(safe);
    return (await task(new AbortController().signal)).value;
  } }, fetchImpl: async () => new Response('{}', { status: 200 }) });
  const url = 'https://imdesktop.douyin.com' + NOTICE_PATH + '?is_mark_read=0&is_new_notice=1&notice_group=3&count=20&max_time=0&min_time=1&top_group=0';
  await gate.fetch(url);
  assert.equal(descriptors[0].kind, 'data');
  await gate.fetch('https://imdesktop.douyin.com' + NOTICE_COUNT_PATH + '?is_new_notice=1&need_social_count=1');
  assert.equal(descriptors[1].kind, 'data');
  for (const invalid of [url.replace('is_mark_read=0', 'is_mark_read=1'), url + '&is_mark_read=0', url + '&mark_as_read=1',
    url.replace('notice_group=3', 'notice_group=700'), url.replace('imdesktop.douyin.com', 'www.douyin.com')])
    await assert.rejects(gate.fetch(invalid));
  await assert.rejects(gate.fetch(url, { method: 'POST' }));
  assert.throws(() => validateDouyinGateRequest({ ...descriptors[0], protocol: 'https:',
    notice: { ...descriptors[0].notice, markRead: '1' } }, { now: T }));
});

test('plugin adapter reuses bound Desktop connection, keeps raw IDs and never calls high-level followers', async () => {
  let request;
  const account = { runtime: { bound: { client: {
    getUserAgent: () => 'test', getDeviceId: () => '1', getInstallId: () => '0',
    requestRaw: async (url, init) => {
      request = { url: new URL(url), init };
      return { ok: true, status: 200, headers: new Headers(), rawText: JSON.stringify({
        status_code: 0, notice_list_v2: [raw('follow')], has_more: 1, max_time: '9999999999999999999', min_time: '1' }) };
    },
  } } } };
  const payload = { category: 'follow', count: 20, accountEpoch: 2, providerAccountId: UID, cursor: { maxTime: '0', minTime: '1' } };
  const result = await readNoticePage({ account, payload, now: () => T, current: () => true,
    loadVendor: (name) => import(new URL('../vendor/douyin/' + name, import.meta.url)) });
  assert.equal(request.url.hostname, 'imdesktop.douyin.com');
  assert.equal(request.url.searchParams.get('is_mark_read'), '0');
  assert.equal(request.url.searchParams.get('notice_group'), '401');
  assert.equal(result.normalizedNotices[0].identity, 'follow:9999999999999999999');
  assert.equal(result.nextCursor.maxTime, '9999999999999999999');
});

test('baseline suppresses old events, new events are atomic and repeated scans dedup', async (t) => {
  const env = await fixture(t);
  env.source((c) => page(c, [normalizeNotice(raw(c), c)]));
  await env.service.check({ manual: true });
  assert.equal(events(env).length, 0);
  assert.equal(env.service.status().categories.like.baseline.phase, 'complete');
  env.clock(T + 10000);
  env.source((c) => page(c, [normalizeNotice(raw(c, '9999999999999999998', T + 10000), c)]));
  await env.service.check({ manual: true }); await env.service.check({ manual: true });
  assert.equal(events(env).length, 1);
  const saved = JSON.parse(await fs.readFile(env.store.filePath, 'utf8'));
  assert.equal(Object.keys(saved.accounts[UID].events).length, 1);
  assert.equal(saved.accounts[UID].categories.like.observations['like:9999999999999999998'].queuedRevision, 'count:1');
});

test('events arriving during a long initial scan are retained with head rechecks and durable tail', async (t) => {
  const env = await fixture(t);
  let newer = false, breakTail = true;
  env.source((c, input) => {
    if (input.cursor.maxTime === '0') return page(c, [normalizeNotice(raw(c, newer ? '11' : '10', newer ? T + 10000 : T - 10000), c)], true, { maxTime: '100', minTime: '1' });
    if (breakTail) throw Object.assign(new Error(), { code: 'DY_NETWORK' });
    return page(c, [normalizeNotice(raw(c, '9', T - 20000), c)]);
  });
  await env.service.check({ manual: true });
  assert.deepEqual(env.store.current().accounts[UID].categories.like.scanCursor, { maxTime: '100', minTime: '1' });
  newer = true; breakTail = false; env.clock(T + 10000);
  await env.service.check({ manual: true });
  assert.equal(events(env).length, 1); assert.equal(events(env)[0].sourceNoticeId, '11');
});

test('aggregate only increases on reliable count changes; rename/order/decrease do not create activity', async (t) => {
  const env = await fixture(t); const r = raw('like');
  env.source((c) => page(c, [normalizeNotice(r, c)]));
  await env.service.check({ manual: true });
  r.digg.merge_count = 3; await env.service.check({ manual: true });
  assert.equal(events(env).length, 1);
  r.digg.from_user[0] = { ...actor, nickname: '改名' }; r.digg.merge_count = 2;
  await env.service.check({ manual: true });
  assert.equal(events(env).length, 1);
  r.digg.merge_count = 4; await env.service.check({ manual: true });
  assert.equal(events(env).length, 2);
});

test('an expanding partial actor list without merge_count never becomes an aggregate revision', async (t) => {
  const env = await fixture(t); const r = raw('like'); delete r.digg.merge_count;
  env.source((c) => page(c, [normalizeNotice(r, c)]));
  await env.service.check({ manual: true });
  r.digg.from_user.push({ ...actor, uid: '44444', nickname: '用户乙' });
  await env.service.check({ manual: true });
  assert.equal(events(env).length, 0);
});

test('disable preserves queue and reenable does not backfill disabled count increases', async (t) => {
  const env = await fixture(t); const r = raw('like');
  env.source((c) => page(c, [normalizeNotice(r, c)])); await env.service.check({ manual: true });
  r.digg.merge_count = 2; await env.service.check({ manual: true });
  await env.config({ douyinLikeNotifyEnabled: false });
  const count = env.calls.length; await env.service.check({ manual: true }); assert.equal(env.calls.length, count);
  r.digg.merge_count = 5; await env.config({ douyinLikeNotifyEnabled: true }); await env.service.check({ manual: true });
  assert.equal(events(env).length, 1);
  r.digg.merge_count = 6; await env.service.check({ manual: true }); assert.equal(events(env).length, 2);
});

test('unknown or identityless page keeps replayable cursor and cannot silently complete baseline', async (t) => {
  const env = await fixture(t);
  env.source((c) => ({ ...page(c, [], true, { maxTime: '100', minTime: '1' }), quarantined: 1 }));
  await env.service.check({ manual: true });
  const row = env.store.current().accounts[UID].categories.like;
  assert.equal(row.baseline.phase, 'pending'); assert.equal(row.scanInProgress, true);
  assert.deepEqual(row.scanCursor, { maxTime: '0', minTime: '1' });
  assert.equal(row.coverage.gap, true);
});

test('capacity rollback leaves event identities and scan cursor uncommitted', async (t) => {
  const env = await fixture(t, { store: { maxUnfinished: 1 } });
  await env.service.check({ manual: true });
  env.source((c) => page(c, [normalizeNotice(raw(c, '11', T + 10000), c), normalizeNotice(raw(c, '12', T + 10000), c)]));
  await env.service.check({ manual: true });
  assert.equal(events(env).length, 0);
  assert.equal(env.store.current().accounts[UID].categories.like.observations['like:11'], undefined);
});

test('write failure does not commit notices or cursor', async (t) => {
  let failWrite = false;
  const env = await fixture(t, { store: { io: { rename: (...args) => {
    if (failWrite) throw Object.assign(new Error('simulated disk failure'), { code: 'EIO' });
    return fs.rename(...args);
  } } } });
  await env.service.check({ manual: true }); failWrite = true;
  env.source((c) => page(c, [normalizeNotice(raw(c, '13', T + 10000), c)]));
  await env.service.check({ manual: true });
  assert.equal(events(env).length, 0);
  assert.equal(env.store.current().accounts[UID].categories.like.observations['like:13'], undefined);
});

test('late response from an old account cannot write into the next account', async (t) => {
  const env = await fixture(t); let complete;
  env.source(() => new Promise((resolve) => { complete = resolve; }));
  const pending = env.service.check({ manual: true });
  for (let i = 0; i < 200 && !complete; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(typeof complete, 'function');
  env.switchAccount('22222', 'other-epoch');
  complete(page('like', [normalizeNotice(raw('like', '14', T + 10000), 'like')]));
  await pending; assert.equal(events(env).length, 0);
});

test('unknown delivery is fixed and checked against ledger before any resend', async (t) => {
  const env = await fixture(t, { native: true, pushResult: {} });
  await env.service.check({ manual: true });
  env.source((c) => page(c, [normalizeNotice(raw(c, '15', T + 10000), c)]));
  await env.service.check({ manual: true }); await env.service.check({ manual: true });
  assert.equal(env.pushes.length, 1);
  assert.match(env.pushes[0].input.requestId, /^douyin-interaction:/);
  assert.match(env.pushes[0].text, /【抖音 · 收到的赞】/);
  const id = env.pushes[0].input.requestId;
  env.ledger.set(id, { state: 'sent' });
  await env.delivery.pump();
  assert.equal(events(env)[0].state, 'sent'); assert.equal(env.pushes.length, 1);
});

test('target changes freeze old queued events rather than moving them to a new group', async (t) => {
  const env = await fixture(t);
  await env.service.check({ manual: true });
  env.source((c) => page(c, [normalizeNotice(raw(c, '16', T + 10000), c)]));
  await env.service.check({ manual: true });
  await env.delivery.configureTarget({ kind: 'group', groupId: 'group-1' });
  await env.delivery.pump();
  assert.equal(env.pushes.length, 0); assert.equal(events(env)[0].state, 'queued');
});

test('local status returns finite summaries without event text or actor identity', async (t) => {
  const env = await fixture(t);
  env.source((c) => page(c, [normalizeNotice(raw(c), c)])); await env.service.check({ manual: true });
  const count = env.calls.length, serialized = JSON.stringify(env.service.status());
  for (const sensitive of ['用户甲', actor.uid, '作品标题', '9999999999999999999', UID]) assert.equal(serialized.includes(sensitive), false);
  assert.equal(env.service.status().capabilities.like.verified, true);
  assert.equal(env.calls.length, count);
});

test('one worker can serve interaction-only mode without building or accumulating the DM bridge', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'roost-dyi-worker-'));
  let account, client, caches = 0; const emitted = [];
  const worker = createDouyinWorkerRuntime({ dataDir: dir, autoRecover: false,
    emit: (value) => emitted.push(value),
    cacheReader: async () => { caches++; return { status: 'ok', messages: [] }; },
    sdkLoader: async () => ({ configureLogger() {}, createClient() {
      client = new EventEmitter();
      client.createAccount = () => {
        account = new EventEmitter(); account.state = 'idle';
        account.login = async () => {}; account.cancelLogin = () => {};
        account.logout = async () => { account.state = 'offline'; };
        return account;
      }; return client;
    } }),
    networkLoader: async () => ({ installRoostNetworkGate: () => () => {} }),
    vendorLoader: async () => ({}), networkInstaller: () => () => {},
  });
  t.after(async () => { await worker.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await worker.handleRequest('setConsumers', { dmEnabled: false });
  await worker.handleRequest('recover', { accountId: '1001' });
  account.state = 'online'; account.uid = '1001'; account.imUid = '2002';
  client.emit('system.online', { platformUid: '1001' });
  for (let i = 0; i < 200 && !emitted.some((e) => e.type === 'login' && e.accountId); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  client.emit('message.private', { type: 'message.private', senderUid: '3333', threadId: 'thread-1', conversationType: 1,
    serverMessageId: '4444', messageType: 7, text: 'DM disabled', createTime: '1800000000' });
  await worker.handleRequest('check');
  assert.equal(caches, 0);
  assert.equal(emitted.some((e) => e.type === 'baseline' || e.type === 'messages'), false);
  const caps = await worker.handleRequest('interactionCapabilities', {});
  assert.equal(caps.providerAccountId, '1001');
  assert.equal(caps.online, true);
  await assert.rejects(worker.handleRequest('interactionPage', { category: 'like', count: 20,
    accountEpoch: caps.accountEpoch - 1, providerAccountId: '1001', cursor: { maxTime: '0', minTime: '1' } }));
  await worker.handleRequest('setConsumers', { dmEnabled: true });
  await worker.handleRequest('recover', { accountId: '1001' });
  assert.equal(caches, 1);
  assert.equal(emitted.some((e) => e.type === 'baseline'), true);
});

test('native integration exposes local status and owner commands without private-message enablement', async (t) => {
  const env = await fixture(t);
  env.service.deactivate();
  const workerCalls = [];
  let online = false;
  const runtime = createDouyinRuntime({
    dataDir: env.dir, robotKey: 'robot', ctx: env.ctx, settings: env.settings,
    interactionSharedStore: env.sharedStore, ownerBinding: env.sharedStore.binding,
    reserveSend: env.sharedStore.reserveSendCall, rateInfo: env.sharedStore.rateInfo,
    now: () => T, autoSchedule: false, createAcceptance: false,
    workerFactory: async (options) => ({
      preflight: async () => ({ code: 'DY_OK' }), close: async () => {},
      request: async (action, payload) => {
        workerCalls.push({ action, payload });
        if (action === 'loginStart' || action === 'recover') {
          online = true;
          await options.onEvent({ type: 'login', login: { state: 'success' }, accountId: UID, imAccountId: '2002' });
          await options.onEvent({ type: 'status', state: 'online' });
          return { started: true };
        }
        if (action === 'interactionCapabilities') return { online, sourceProfile: NOTICE_PROFILE, accountEpoch: 2, providerAccountId: online ? UID : '' };
        if (action === 'interactionPage') return page(payload.category);
        if (action === 'stop') online = false;
        return { ok: true };
      },
    }),
  });
  t.after(async () => { await runtime.deactivate(); await runtime.flush(); });
  await runtime.interactionReady;
  runtime.interactionStatus();
  assert.equal(workerCalls.length, 0);
  await runtime.loginStart();
  await runtime.interactionCheck();
  assert.equal(runtime.getStatus().config.enabled, false);
  assert.equal(runtime.interactionStatus().account.verified, true);
  assert.equal(workerCalls.filter((call) => call.action === 'interactionPage').length, 1);
  assert.equal(workerCalls.some((call) => call.action === 'check'), false);
  assert.equal(env.pushes.length, 0);
  const replies = [];
  const msg = { kind: 'c2c', userId: 'owner', chatId: 'owner', reply: (text) => replies.push(text) };
  await runtime.interactionCommand(msg, ['dy', '回复', '开']);
  assert.equal(env.settings.current().douyinReplyNotifyEnabled, true);
  await runtime.interactionCommand({ ...msg, kind: 'group' }, ['dy', '关']);
  assert.equal(env.settings.current().douyinReplyNotifyEnabled, true);
  assert.match(replies.at(-1), /主人.*私聊/);
});

test('notification routes explicitly choose a platform and keep safe source-specific errors', async () => {
  const handlers = new Map(), calls = [];
  const runtime = { ready: Promise.resolve(), isActive: () => true,
    settings: { sanitize: (value) => value },
    interactionReady: Promise.resolve(), douyinReady: Promise.resolve(),
    interactionStatus: () => { calls.push('bilibili'); return { source: 'bilibili' }; },
    interactionErrorText: () => 'B站安全错误',
    douyin: { interactionReady: Promise.resolve(),
      interactionStatus: () => { calls.push('douyin'); return { source: 'douyin' }; },
      interactionCheck: () => { throw Object.assign(new Error('secret raw SDK exception'), { code: 'DYI_API' }); },
      interactionErrorText: () => '抖音安全错误',
    } };
  registerPanel({ registerRoute: (method, url, fn) => handlers.set(method + ' ' + url, fn) }, runtime);
  const route = (method, suffix, provider) => handlers.get(`${method} /dm/providers/:provider/notifications/${suffix}`)({
    params: { provider }, json: (code, data) => ({ code, data }),
  });
  assert.equal((await route('GET', 'status', 'bilibili')).source, 'bilibili');
  assert.equal((await route('GET', 'status', 'douyin')).source, 'douyin');
  assert.deepEqual(calls, ['bilibili', 'douyin']);
  const error = await route('POST', 'check', 'douyin');
  assert.equal(error.data.error, '抖音安全错误');
  for (const provider of ['xiaoheihe', 'unknown']) {
    const result = await route('GET', 'status', provider);
    assert.equal(result.code, 400); assert.match(result.data.error, /该平台不支持/);
  }
  assert.deepEqual(calls, ['bilibili', 'douyin']);
});
