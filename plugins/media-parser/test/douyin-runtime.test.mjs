import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createDouyinRuntime } from '../douyin-runtime.js';

const T = 1_700_000_000_000;
const ACCOUNT = '1234567890';
const IM_ACCOUNT = '987654321';

function settingsFake() {
  let config = {
    douyinDmEnabled: false,
    douyinDmRecoveryIntervalSeconds: 300,
    douyinDmNodePath: '',
  };
  return {
    ready: Promise.resolve(),
    current: () => ({ ...config }),
    get: (key) => (key === undefined ? { ...config } : config[key]),
    async saveConfig(patch) { config = { ...config, ...patch }; return { ...config }; },
    async flush() {},
    snapshot: () => ({ ...config }),
  };
}

function ctxFake() {
  const pushes = [];
  return {
    pushes,
    isOwner: async (id) => id === 'owner-1',
    reach: { canC2C: async () => 'yes', canGroupPush: async () => 'yes' },
    quotaLeft: async () => 10,
    getGroup: async (id) => ({ groupId: id, groupOpenid: id, name: '群', enabled: true }),
    gate: { check: async () => ({ allowed: true }) },
    push: async (target, text, options) => {
      pushes.push({ target, text, options });
      return { id: `sent-${pushes.length}` };
    },
    delivery: { get: () => null },
  };
}

function workerFake() {
  const state = {
    calls: [],
    responses: {},
    client: null,
    factoryCalls: 0,
    closed: 0,
    onAck: null,
    preflight: null,
  };
  const factory = async (options) => {
    state.factoryCalls += 1;
    state.options = options;
    const client = {
      async preflight() {
        return state.preflight || { code: 'DY_OK', nodeVersion: '22.0.0', sqliteAvailable: true };
      },
      async request(action, payload = {}) {
        state.calls.push({ action, payload });
        if (action === 'ack' && typeof state.onAck === 'function') state.onAck(payload);
        const responder = state.responses[action];
        return responder ? responder(payload) : { ok: true };
      },
      async close() { state.closed += 1; },
      async emit(event) { return options.onEvent(event); },
    };
    state.client = client;
    return client;
  };
  return { factory, state };
}

function loginEvent(accountId = ACCOUNT, imAccountId = IM_ACCOUNT) {
  return {
    type: 'login',
    login: { state: 'success', sessionVersion: 1 },
    accountId,
    imAccountId,
  };
}

function messageEvent(serverMessageId, overrides = {}) {
  return {
    bridgeId: `bridge-${serverMessageId}`,
    accountId: ACCOUNT,
    imAccountId: IM_ACCOUNT,
    conversationId: '0:1:1234567890:200',
    conversationType: 1,
    inboxType: 0,
    serverMessageId,
    clientMessageId: `client-${serverMessageId}`,
    sequence: '1',
    senderId: '200',
    senderName: '对方',
    sentAt: T + 1000,
    contentType: 'text',
    text: `正文-${serverMessageId}`,
    mediaReferences: [],
    sourceStatus: 'normal',
    ...overrides,
  };
}

async function harness({
  worker = workerFake(), settings = settingsFake(), ctx = ctxFake(), dir,
  requestPolicy = null, resolveNodePath,
} = {}) {
  const dataDir = dir || await fs.mkdtemp(path.join(process.cwd(), '.tmp-dy-runtime-'));
  const runtime = createDouyinRuntime({
    ctx,
    settings,
    requestPolicy,
    dataDir,
    robotKey: 'bot-1',
    ownerBinding: () => 'owner-1',
    reserveSend: async () => ({ ok: true }),
    rateInfo: () => ({ used: 0, remaining: 2, nextAt: null }),
    workerFactory: worker.factory,
    resolveNodePath,
    autoSchedule: false,
    now: () => T,
    createAcceptance: false,
  });
  await runtime.ready;
  return {
    runtime,
    settings,
    ctx,
    worker,
    dir: dataDir,
    async cleanup() {
      await runtime.flush().catch(() => {});
      await runtime.deactivate().catch(() => {});
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

test('interaction demand keeps a single worker when DM is disabled and suppresses DM bridge delivery', async () => {
  const settings = settingsFake();
  await settings.saveConfig({ douyinLikeNotifyEnabled: true });
  const h = await harness({ settings });
  try {
    await h.runtime.loginStart();
    assert.deepEqual(h.worker.state.calls[0], { action: 'setConsumers', payload: { dmEnabled: false } });
    await h.worker.state.client.emit(loginEvent());
    await h.runtime.saveConfig({ enabled: true });
    await h.runtime.saveConfig({ enabled: false });
    assert.equal(h.worker.state.closed, 0);
    assert.equal(h.worker.state.factoryCalls, 1);
    await h.worker.state.client.emit({ type: 'messages', messages: [messageEvent('7001')] });
    assert.equal(h.runtime._internal.store.statusCounters().unfinished, 0);
    assert.equal(h.ctx.pushes.length, 0);
    await settings.saveConfig({ douyinLikeNotifyEnabled: false });
    await h.runtime.interactionRelease();
    assert.equal(h.worker.state.closed, 1);
  } finally { await h.cleanup(); }
});

test('logout blocks automatic interaction restoration until an explicit login and status is local', async () => {
  const settings = settingsFake();
  await settings.saveConfig({ douyinReplyNotifyEnabled: true });
  const h = await harness({ settings });
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.runtime.loginLogout();
    const count = h.worker.state.factoryCalls;
    await assert.rejects(h.runtime.interactionSession(), { code: 'DYI_AUTH' });
    h.runtime.interactionStatus();
    assert.equal(h.worker.state.factoryCalls, count);
    await h.runtime.loginStart();
    assert.equal(h.worker.state.factoryCalls, count + 1);
  } finally { await h.cleanup(); }
});

test('dy disabled default performs no worker work and reports disabled', async () => {
  const h = await harness();
  try {
    h.runtime.start();
    await h.runtime.check();
    const status = h.runtime.getStatus();
    assert.equal(status.state, 'disabled');
    assert.equal(status.reasonCode, 'DY_DISABLED');
    assert.equal(h.worker.state.factoryCalls, 0);
  } finally {
    await h.cleanup();
  }
});

test('dy login returns QR only on login result and status exposes only masked account', async () => {
  const h = await harness();
  try {
    h.worker.state.responses.loginStart = () => ({
      login: {
        state: 'waiting',
        pngDataUrl: 'data:image/png;base64,AAAA',
        expiresAt: T + 60_000,
        errorCode: 'DY_QR',
      },
    });
    const login = await h.runtime.loginStart();
    assert.equal(login.state, 'waiting');
    assert.equal(login.pngDataUrl, 'data:image/png;base64,AAAA');
    assert.equal(h.worker.state.factoryCalls, 1);

    await h.worker.state.client.emit(loginEvent());
    const status = h.runtime.getStatus();
    assert.equal(status.account.loggedIn, true);
    assert.equal(status.account.verified, true);
    assert.equal(status.account.mask, '***7890');
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes(ACCOUNT), false);
    assert.equal(serialized.includes('data:image/png'), false);
  } finally {
    await h.cleanup();
  }
});

test('dy messages are durably committed before ack and stable ids dedupe', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    let seenAtAck = null;
    h.worker.state.onAck = () => {
      const account = h.runtime._internal.store.currentAccount();
      seenAtAck = Object.values(account.messages).map((item) => item.serverMessageId);
    };
    await h.worker.state.client.emit({
      type: 'messages',
      replay: false,
      messages: [messageEvent('900719925474099312345')],
    });
    assert.deepEqual(seenAtAck, ['900719925474099312345']);
    let account = h.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 1);
    assert.equal(account.messages[Object.keys(account.messages)[0]].text,
      '正文-900719925474099312345');

    await h.worker.state.client.emit({
      type: 'messages',
      replay: false,
      messages: [
        messageEvent('900719925474099312345'),
        messageEvent('900719925474099399999', { sequence: '2' }),
      ],
    });
    account = h.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 2);
    const acks = h.worker.state.calls.filter((item) => item.action === 'ack');
    assert.equal(acks.length, 2);
    assert.deepEqual(acks[0].payload.ids, ['bridge-900719925474099312345']);
  } finally {
    await h.cleanup();
  }
});

test('dy filtered self/group/system/deleted messages are acked without enqueue or body leak', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.worker.state.client.emit({
      type: 'messages',
      replay: false,
      messages: [
        messageEvent('self-1', { senderId: ACCOUNT, text: '自己的消息' }),
        messageEvent('group-1', { conversationType: 2, text: '群消息' }),
        messageEvent('system-1', { contentType: 'system', text: '系统消息' }),
        messageEvent('deleted-1', { sourceStatus: 'recalled', text: '撤回正文' }),
      ],
    });
    const account = h.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 0);
    const acks = h.worker.state.calls.filter((item) => item.action === 'ack');
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].payload.ids,
      ['bridge-self-1', 'bridge-group-1', 'bridge-system-1', 'bridge-deleted-1']);
    const status = JSON.stringify(h.runtime.getStatus());
    assert.equal(status.includes('撤回正文'), false);
  } finally {
    await h.cleanup();
  }
});

test('dy baseline gap stays limited and a complete baseline with online status watches', async () => {
  const h = await harness();
  try {
    await h.runtime.saveConfig({ enabled: true });
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.worker.state.client.emit({
      type: 'baseline', complete: false, gap: 'DY_WATCHING_LIMITED',
    });
    let status = h.runtime.getStatus();
    assert.equal(status.state, 'watching_limited');
    assert.equal(status.reasonCode, 'DY_WATCHING_LIMITED');
    assert.equal(status.discovery.baselineComplete, false);
    assert.equal(status.discovery.gap, 'DY_WATCHING_LIMITED');

    await h.worker.state.client.emit({ type: 'baseline', complete: true });
    await h.worker.state.client.emit({ type: 'status', state: 'online' });
    status = h.runtime.getStatus();
    assert.equal(status.state, 'watching');
    assert.equal(status.discovery.baselineComplete, true);
    assert.equal(status.discovery.gap, null);
  } finally {
    await h.cleanup();
  }
});

test('dy capacity failure does not acknowledge the uncommitted batch', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    const messages = Array.from({ length: 1001 }, (_, index) => (
      messageEvent(`capacity-${index}`, { sequence: String(index) })
    ));
    await h.worker.state.client.emit({ type: 'messages', replay: false, messages });
    const acks = h.worker.state.calls.filter((item) => item.action === 'ack');
    assert.equal(acks.length, 0);
    assert.equal(h.runtime.getStatus().state, 'paused_capacity');
    assert.equal(h.runtime.getStatus().reasonCode, 'DY_CAPACITY');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.worker.state.closed >= 1, true);
  } finally {
    await h.cleanup();
  }
});

test('dy account switch freezes the old queue and preserves same-account progress across restart', async () => {
  const h = await harness();
  const dir = h.dir;
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.worker.state.client.emit({
      type: 'messages', replay: false, messages: [messageEvent('old-account')],
    });
    const oldPartition = h.runtime._internal.store.currentAccount().partition;
    await h.worker.state.client.emit(loginEvent('3000000000', '3000000001'));
    await h.worker.state.client.emit({
      type: 'messages',
      replay: false,
      messages: [messageEvent('new-account', {
        accountId: '3000000000',
        imAccountId: '3000000001',
        conversationId: '0:1:3000000000:400',
        senderId: '400',
      })],
    });
    const state = h.runtime._internal.store.current();
    assert.equal(Object.keys(state.accounts).length, 2);
    assert.equal(state.accountVersion, 2);
    assert.equal(Object.keys(state.accounts[oldPartition].messages).length, 1);
    assert.equal(h.runtime.getStatus().account.accountVersion, 2);
  } finally {
    await h.runtime.flush().catch(() => {});
    await h.runtime.deactivate().catch(() => {});
  }

  const restarted = await harness({ dir });
  try {
    await restarted.runtime.loginStart();
    await restarted.worker.state.client.emit(loginEvent('3000000000', '3000000001'));
    const state = restarted.runtime._internal.store.current();
    assert.equal(state.accountVersion, 2);
    assert.equal(Object.keys(state.accounts).length, 2);
    await restarted.worker.state.client.emit(loginEvent('3000000000', '3000000001'));
    assert.equal(restarted.runtime._internal.store.current().accountVersion, 2);
  } finally {
    await restarted.cleanup();
  }
});

test('dy saveConfig persists shared flat keys, validates node path and rejects manual login', async () => {
  const h = await harness();
  try {
    const saved = await h.runtime.saveConfig({
      enabled: true, pollSeconds: 180, recoveryIntervalSeconds: 300, nodePath: '',
    });
    assert.equal(saved.ok, true);
    assert.equal(h.settings.snapshot().douyinDmEnabled, true);
    assert.equal(h.settings.snapshot().douyinDmRecoveryIntervalSeconds, 300);
    assert.equal(h.runtime.getStatus().config.recoveryIntervalSeconds, 300);
    await assert.rejects(
      h.runtime.saveConfig({ nodePath: 'relative/node.exe' }),
      { code: 'DY_CONFIG' },
    );
    await assert.rejects(h.runtime.loginManual({ cookie: 'x' }), { code: 'DY_AUTH' });
  } finally {
    await h.cleanup();
  }
});

test('dy target, groups and status keep only safe shaped state', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    const target = await h.runtime.setTarget({ targetKind: 'group', groupId: 'group-1' });
    assert.equal(target.ok, true);
    assert.equal(target.targetKind, 'group');
    assert.equal(target.version >= 1, true);
    const groups = await h.runtime.groups();
    assert.equal(Array.isArray(groups.groups), true);
    assert.equal(groups.selected.sendToGroup, true);
    const status = h.runtime.getStatus();
    assert.equal(status.destination.kind, 'group');
    assert.equal(Object.prototype.hasOwnProperty.call(status, 'cookie'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(status, 'accountId'), false);
  } finally {
    await h.cleanup();
  }
});

test('dy raw login states normalize and QR survives updates until terminal or expiry', async () => {
  const h = await harness();
  try {
    let call = 0;
    h.worker.state.responses.loginStart = async () => {
      call += 1;
      if (call === 1) {
        await h.worker.state.client.emit({
          type: 'login',
          login: {
            state: 'qr',
            pngDataUrl: 'data:image/png;base64,AAAA',
            expiresAt: T + 60_000,
          },
        });
      } else {
        await h.worker.state.client.emit({
          type: 'login',
          login: { state: 'confirmed' },
        });
      }
      return {
        login: {
          state: 'qr',
          pngDataUrl: 'data:image/png;base64,BBBB',
          expiresAt: T + 30_000,
        },
      };
    };
    await h.runtime.loginStart();
    let login = await h.runtime.loginStatus(true);
    assert.equal(login.state, 'waiting');
    assert.equal(login.pngDataUrl, 'data:image/png;base64,AAAA');

    await h.worker.state.client.emit({ type: 'status', state: 'online' });
    login = await h.runtime.loginStatus(true);
    assert.equal(login.state, 'waiting');
    assert.equal(login.pngDataUrl, 'data:image/png;base64,AAAA');

    await h.runtime.loginStart();
    login = await h.runtime.loginStatus(true);
    assert.equal(login.state, 'scanned');
    assert.equal(login.pngDataUrl, 'data:image/png;base64,AAAA');

    await h.worker.state.client.emit({
      type: 'login', login: { state: 'pending' },
    });
    login = await h.runtime.loginStatus(true);
    assert.equal(login.state, 'scanned');

    await h.worker.state.client.emit({
      type: 'login', login: { state: 'challenge' },
    });
    login = await h.runtime.loginStatus(true);
    assert.equal(login.state, 'error');
    assert.equal(login.errorCode, 'DY_CHALLENGE');
    assert.equal(h.runtime.getStatus().state, 'waiting_verification');
    assert.equal(Object.prototype.hasOwnProperty.call(login, 'pngDataUrl'), false);
  } finally {
    await h.cleanup();
  }

  const expired = await harness();
  try {
    await expired.runtime.loginStart();
    await expired.worker.state.client.emit({
      type: 'login',
      login: {
        state: 'qr',
        pngDataUrl: 'data:image/png;base64,AAAA',
        expiresAt: T - 1,
      },
    });
    const login = await expired.runtime.loginStatus(true);
    assert.equal(login.state, 'expired');
    assert.equal(Object.prototype.hasOwnProperty.call(login, 'pngDataUrl'), false);
  } finally {
    await expired.cleanup();
  }
});

test('dy online login requires verified identity and offline maps to missing', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit({ type: 'login', login: { state: 'online' } });
    assert.equal(h.runtime.getStatus().state, 'waiting_login');
    assert.equal(h.runtime._internal.store.currentAccount(), null);
    await h.worker.state.client.emit({
      type: 'login', login: { state: 'online' },
      accountId: ACCOUNT, imAccountId: IM_ACCOUNT,
    });
    let login = await h.runtime.loginStatus(false);
    assert.equal(login.state, 'success');
    assert.equal(h.runtime.getStatus().account.verified, true);
    await h.worker.state.client.emit({ type: 'login', login: { state: 'offline' } });
    login = await h.runtime.loginStatus(false);
    assert.equal(login.state, 'missing');
  } finally {
    await h.cleanup();
  }
});

test('dy baselineOnly seeds stable ids, acks after commit and never enqueues or sends', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.runtime.setTarget({ targetKind: 'c2c' });
    let seenAtAck = null;
    h.worker.state.onAck = () => {
      const account = h.runtime._internal.store.currentAccount();
      const conversation = Object.values(account.conversations)[0];
      seenAtAck = conversation ? [...conversation.seenIds] : [];
    };
    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: true,
      replay: true,
      messages: [messageEvent('hist-1'), messageEvent('hist-2', { sequence: '2' })],
    });
    let account = h.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 0);
    assert.deepEqual(seenAtAck.sort(), [
      'cid:client-hist-1',
      'cid:client-hist-2',
      'seq:1',
      'seq:2',
      'sid:hist-1',
      'sid:hist-2',
    ]);
    assert.equal(h.ctx.pushes.length, 0);
    const acks = h.worker.state.calls.filter((item) => item.action === 'ack');
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].payload.ids, ['bridge-hist-1', 'bridge-hist-2']);

    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('hist-1')],
    });
    account = h.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 0);

    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('init-live', { sequence: '3' })],
    });
    account = h.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 1);
    assert.equal(h.ctx.pushes.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('dy restart replay of seeded cache is deduped while a new live record enqueues', async () => {
  const h = await harness();
  const dir = h.dir;
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: true,
      replay: true,
      messages: [messageEvent('restart-cache')],
    });
  } finally {
    await h.runtime.flush().catch(() => {});
    await h.runtime.deactivate().catch(() => {});
  }

  const restarted = await harness({ dir });
  try {
    await restarted.runtime.loginStart();
    await restarted.worker.state.client.emit(loginEvent());
    await restarted.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('restart-cache')],
    });
    let account = restarted.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 0);
    await restarted.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('restart-live', { sequence: '9' })],
    });
    account = restarted.runtime._internal.store.currentAccount();
    assert.equal(Object.keys(account.messages).length, 1);
  } finally {
    await restarted.cleanup();
  }
});

test('dy disabled messages never auto-send and mismatched account payload cannot switch identity', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.runtime.setTarget({ targetKind: 'c2c' });
    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('live-disabled')],
    });
    assert.equal(h.ctx.pushes.length, 0);
    assert.equal(h.runtime.getStatus().state, 'disabled');
    const before = h.runtime._internal.store.current();
    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('other-account', {
        accountId: '9999999999',
        imAccountId: '9999999998',
        conversationId: '0:1:9999999999:200',
      })],
    });
    const after = h.runtime._internal.store.current();
    assert.equal(after.currentAccountKey, before.currentAccountKey);
    assert.equal(after.accountVersion, before.accountVersion);
    assert.equal(Object.keys(after.accounts).length, 1);
  } finally {
    await h.cleanup();
  }
});

test('dy pause suppresses queued stale events and later delivery', async () => {
  const h = await harness();
  try {
    await h.runtime.saveConfig({ enabled: true });
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.runtime.setTarget({ targetKind: 'c2c' });
    const pending = h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('paused-live')],
    });
    h.runtime.pause('DY_DISABLED');
    await pending;
    assert.equal(h.ctx.pushes.length, 0);
    assert.equal(h.runtime.getStatus().state, 'disabled');
    const stale = await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('paused-later')],
    }).catch(() => null);
    assert.equal(stale, undefined);
    assert.equal(h.ctx.pushes.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('dy limited baseline still permits new live notification without claiming complete recovery', async () => {
  const h = await harness();
  try {
    await h.runtime.saveConfig({ enabled: true });
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.runtime.setTarget({ targetKind: 'c2c' });
    await h.worker.state.client.emit({
      type: 'baseline', complete: false, gap: 'DY_WATCHING_LIMITED',
    });
    assert.equal(h.runtime.getStatus().state, 'watching_limited');
    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('limited-live', { sequence: '4' })],
    });
    const status = h.runtime.getStatus();
    assert.equal(h.ctx.pushes.length, 1);
    assert.equal(status.state, 'watching_limited');
    assert.equal(status.discovery.baselineComplete, false);
    assert.equal(status.discovery.gap, 'DY_WATCHING_LIMITED');
  } finally {
    await h.cleanup();
  }
});

test('dy status exposes stream connection, safe preflight and policy pause fields', async () => {
  const policy = {
    async status() {
      return {
        paused: true,
        pauseReason: 'network',
        cooldownReason: 'network',
        nextAllowedAt: T + 60_000,
        effectiveIntervalSeconds: 600,
      };
    },
    async flush() {},
  };
  const h = await harness({ requestPolicy: policy });
  try {
    await h.runtime.saveConfig({ enabled: true });
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.worker.state.client.emit({ type: 'status', state: 'online' });
    await h.worker.state.client.emit({ type: 'baseline', complete: true });
    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('status-live')],
    });
    const status = h.runtime.getStatus();
    assert.equal(status.connection.state, 'online');
    assert.equal(status.connection.online, true);
    assert.equal(status.connection.lastMessageAt >= T + 1000, true);
    assert.equal(typeof status.connection.lastRecoveryAt, 'number');
    assert.equal(status.runtime.code, 'DY_OK');
    assert.equal(status.runtime.nodeVersion, '22.0.0');
    assert.equal(status.runtime.sqliteAvailable, true);
    assert.equal(status.polling.paused, true);
    assert.equal(status.polling.cooldownReason, 'network');
    assert.equal(status.polling.nextAllowedAt, T + 60_000);
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes('C:\\'), false);
    assert.equal(serialized.includes('dataDir'), false);
  } finally {
    await h.cleanup();
  }
});

test('dy scanned login is not closed by the temporary timer before online identity', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit({
      type: 'login',
      login: { state: 'qr', pngDataUrl: 'data:image/png;base64,AAAA', expiresAt: T + 60_000 },
    });
    await h.worker.state.client.emit({ type: 'login', login: { state: 'confirmed' } });
    assert.equal((await h.runtime.loginStatus(true)).state, 'scanned');
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(h.worker.state.closed, 0);
    assert.equal((await h.runtime.loginStatus(true)).state, 'scanned');

    await h.worker.state.client.emit({
      type: 'login',
      login: { state: 'online' },
      accountId: ACCOUNT,
      imAccountId: IM_ACCOUNT,
    });
    const status = h.runtime.getStatus();
    assert.equal(status.login.state, 'success');
    assert.equal(status.account.verified, true);
    assert.equal(status.state, 'disabled');
    await h.runtime.setTarget({ targetKind: 'c2c' });
    await h.worker.state.client.emit({
      type: 'messages',
      baselineOnly: false,
      replay: true,
      messages: [messageEvent('scanned-live')],
    });
    assert.equal(h.ctx.pushes.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('dy late loginStart reply cannot overwrite a verified success event', async () => {
  const h = await harness();
  try {
    h.worker.state.responses.loginStart = async () => {
      await h.worker.state.client.emit({
        type: 'login',
        login: { state: 'online' },
        accountId: ACCOUNT,
        imAccountId: IM_ACCOUNT,
      });
      return {
        login: {
          state: 'qr',
          pngDataUrl: 'data:image/png;base64,AAAA',
          expiresAt: T + 60_000,
        },
      };
    };
    await h.runtime.loginStart();
    const login = await h.runtime.loginStatus(true);
    assert.equal(login.state, 'success');
    assert.equal(Object.prototype.hasOwnProperty.call(login, 'pngDataUrl'), false);
    assert.equal(h.runtime.getStatus().account.verified, true);
  } finally {
    await h.cleanup();
  }
});

test('dy lastRecoveryAt updates only on transition to online', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit({ type: 'status', state: 'recovering' });
    await h.worker.state.client.emit({ type: 'status', state: 'online' });
    assert.equal(h.runtime.getStatus().connection.lastRecoveryAt, T);
  } finally {
    await h.cleanup();
  }
});

test('dy blank nodePath resolves to the real local executable before factory', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    assert.equal(h.worker.state.options.nodePath, process.execPath);
    assert.equal(h.runtime.getStatus().config.nodePath, '');
  } finally {
    await h.cleanup();
  }

  const bad = await harness();
  try {
    bad.worker.state.preflight = {
      code: 'DY_NODE_VERSION_UNSUPPORTED',
      nodeVersion: '20.0.0',
      sqliteAvailable: false,
    };
    await assert.rejects(bad.runtime.loginStart(), { code: 'DY_RUNTIME_UNSUPPORTED' });
    const status = bad.runtime.getStatus();
    assert.equal(status.runtime.code, 'DY_NODE_VERSION_UNSUPPORTED');
    assert.equal(status.runtime.nodeVersion, '20.0.0');
    assert.equal(status.runtime.sqliteAvailable, false);
  } finally {
    await bad.cleanup();
  }
});

test('dy runtime forwards the resolved PATH node executable to the worker factory', async () => {
  const resolved = path.join('C:\\', 'Program Files', 'nodejs', 'node.exe');
  const h = await harness({
    resolveNodePath: ({ configuredPath }) => {
      assert.equal(configuredPath, '');
      return { ok: true, nodePath: resolved, source: 'path' };
    },
  });
  try {
    await h.runtime.loginStart();
    assert.equal(h.worker.state.options.nodePath, resolved);
    assert.equal(h.runtime.getStatus().config.nodePath, '');
  } finally {
    await h.cleanup();
  }
});

test('dy runtime reports missing Node without spawning the Electron executable', async () => {
  const h = await harness({
    resolveNodePath: () => ({ ok: false, code: 'DY_NODE_PATH_MISSING' }),
  });
  try {
    await assert.rejects(h.runtime.loginStart(), { code: 'DY_NODE_PATH_MISSING' });
    assert.equal(h.worker.state.factoryCalls, 0);
    const status = h.runtime.getStatus();
    assert.equal(status.runtime.code, 'DY_NODE_PATH_MISSING');
    assert.equal(status.config.nodePath, '');
  } finally {
    await h.cleanup();
  }
});

test('dy retains finite worker reason codes and capacity codes pause reception', async () => {
  const h = await harness();
  try {
    await h.runtime.loginStart();
    await h.worker.state.client.emit(loginEvent());
    await h.worker.state.client.emit({
      type: 'status', state: 'error', reasonCode: 'DY_GAP_CACHE',
    });
    let status = h.runtime.getStatus();
    assert.equal(status.reasonCode, 'DY_GAP_CACHE');
    assert.equal(typeof status.reasonText, 'string');
    assert.equal(status.reasonText.length > 0, true);

    await h.worker.state.client.emit({
      type: 'status', state: 'error', reasonCode: 'DY_NOT_REAL',
    });
    status = h.runtime.getStatus();
    assert.equal(status.reasonCode, 'DY_ERROR');

    await h.worker.state.client.emit({
      type: 'status', state: 'error', reasonCode: 'DY_STORAGE_CAPACITY',
    });
    status = h.runtime.getStatus();
    assert.equal(status.state, 'paused_capacity');
    assert.equal(status.reasonCode, 'DY_STORAGE_CAPACITY');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.worker.state.closed >= 1, true);
  } finally {
    await h.cleanup();
  }
});
