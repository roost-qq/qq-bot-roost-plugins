import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlugin, VERSION } from '../index.js';
import {
  PRIVATE_MESSAGE_PROVIDER_IDS, getPrivateMessageProvider,
  resolvePrivateMessageProvider, publicProviderCapabilities,
  DOUYIN_FAILURE_CODES, DOUYIN_RUNTIME_REASON_TEXT,
} from '../private-message-providers.js';
import { DEFAULTS, readConfig, validateConfig } from '../settings.js';
import { classifyRequestFailure } from '../private-message-request-policy.js';
import { createDmAcceptanceLog } from '../dm-acceptance.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pagePath = path.join(testDir, '..', 'page.html');
const PNG = 'data:image/png;base64,' + Buffer.from('douyin-candidate-qr').toString('base64');
const TOKEN = '123e4567-e89b-12d3-a456-426614174000'; // placeholder

function createFakeDouyinRuntime({ ctx }) {
  let enabled = ctx.config.douyinDmEnabled === true;
  let recoveryIntervalSeconds = Number(ctx.config.douyinDmRecoveryIntervalSeconds) || 300;
  let nodePath = String(ctx.config.douyinDmNodePath || '');
  let state = enabled ? 'watching' : 'disabled';
  let login = { state: enabled ? 'valid' : 'idle', sessionVersion: 7 };
  let target = { sendToGroup: false, groupId: '' };
  const calls = { start: 0, pause: 0, observe: [] };
  let observed = false;

  const status = () => ({
    provider: { id: 'douyin', label: '抖音' },
    config: {
      enabled,
      pollSeconds: recoveryIntervalSeconds,
      recoveryIntervalSeconds,
      nodePath,
    },
    login: { ...login },
    state,
    reasonCode: enabled ? 'DY_RECOVERED' : 'DY_DISABLED',
    reasonText: 'RAW_REASON_SHOULD_NOT_LEAK',
    account: { loggedIn: login.state === 'valid', verified: login.state === 'valid', version: 7 },
    binding: { bound: true, mask: '***1234', version: 1 },
    destination: {
      kind: target.sendToGroup ? 'group' : 'c2c',
      label: target.sendToGroup ? '抖音测试群' : '主人私聊',
    },
    discovery: { phase: 'baseline', baselineComplete: false, pages: 1, sessionCount: 2, gap: false },
    queue: { unfinished: 2, pending: 1, unknown: 0, failed: 0, sent: 3 },
    polling: { seconds: recoveryIntervalSeconds, effectiveSeconds: recoveryIntervalSeconds, requestBudget: 6 },
    connection: {
      state: 'online', online: true, lastMessageAt: 1_760_000_000_000,
      lastRecoveryAt: 1_760_000_000_100, nextReconnectAt: 1_760_000_030_000,
    },
    preflight: {
      code: 'DY_OK', nodeVersion: 'v22.5.0', sqlite: true, sdk: true,
      checkedAt: 1_760_000_000_200, nodePath: 'SHOULD_NOT_LEAK',
    },
    accountEpoch: 'abcdef12-abcd-abcd-abcd-abcdefabcdef',
    sessionVersion: 7,
    accountVersion: 9,
    noticePending: false,
  });

  return {
    calls,
    ready: Promise.resolve(),
    getStatus: status,
    async loginStatus(includePng) {
      return {
        login: {
          ...login,
          ...(includePng && login.pngDataUrl ? { pngDataUrl: login.pngDataUrl } : {}),
        },
        sessionVersion: 7,
      };
    },
    async loginStart() {
      login = { state: 'waiting', pngDataUrl: PNG, expiresAt: Date.now() + 180_000, sessionVersion: 7 };
      return { login: { ...login } };
    },
    async loginCancel() {
      login = { state: 'cancelled', sessionVersion: 7 };
      return { login: { ...login } };
    },
    async loginInspect() {
      login = { state: 'valid', sessionVersion: 7 };
      return { login: { ...login } };
    },
    async verificationOpen() {
      return {
        ok: true,
        verificationKind: 'qr-mfa',
        verificationAvailable: true,
        url: `http://127.0.0.1:54321/?token=${TOKEN}`,
      };
    },
    async loginLogout() {
      enabled = false;
      state = 'disabled';
      login = { state: 'missing', sessionVersion: 8, accountEpoch: '22345678-1234-1234-1234-123456789abc' };
      ctx.config.douyinDmEnabled = false;
      return { ok: true, login: { ...login } };
    },
    async saveConfig(body = {}) {
      if (body.enabled !== undefined) enabled = body.enabled === true;
      if (body.recoveryIntervalSeconds !== undefined) {
        recoveryIntervalSeconds = Math.floor(Number(body.recoveryIntervalSeconds));
      }
      if (body.pollSeconds !== undefined && body.recoveryIntervalSeconds === undefined) {
        recoveryIntervalSeconds = Math.floor(Number(body.pollSeconds));
      }
      if (body.nodePath !== undefined) nodePath = String(body.nodePath);
      ctx.config.douyinDmEnabled = enabled;
      ctx.config.douyinDmRecoveryIntervalSeconds = recoveryIntervalSeconds;
      ctx.config.douyinDmNodePath = nodePath;
      state = enabled ? 'watching' : 'disabled';
      return { ok: true, config: status().config, dm: status() };
    },
    start() { state = 'watching'; calls.start += 1; return status(); },
    pause() { state = 'disabled'; calls.pause += 1; return status(); },
    async groups() {
      return {
        groups: [{ id: 'dy-group-1', name: '抖音测试群' }],
        selected: { sendToGroup: target.sendToGroup, groupId: target.groupId },
      };
    },
    async setTarget(body = {}) {
      const sendToGroup = body.targetKind === 'group' || body.sendToGroup === true;
      target = { sendToGroup, groupId: sendToGroup ? String(body.groupId || '') : '' };
      return { ok: true, sendToGroup, groupId: target.groupId, version: 2, dm: status() };
    },
    async check() { return status(); },
    async sendTest() { return { ok: true, sent: 1, dm: status() }; },
    async clearRecovery() { return { ok: true, result: { cleared: true }, dm: status() }; },
    async acceptance() {
      return {
        available: true,
        diagnostic: 'ok',
        events: [{
          event: 'auth',
          providerId: 'douyin',
          phase: 'login',
          action: 'confirmed',
          errorCode: 'DY_CHALLENGE',
          at: Date.now(),
          counts: { messages: 1 },
        }],
        count: 1,
      };
    },
    observe(msg) { observed = true; calls.observe.push(String(msg?.chatId || '')); return { ok: true, observed }; },
    pendingSummary() { return { pending: 1, unfinished: 2, unknown: 0 }; },
    async claim() { return { handled: true, sent: 1 }; },
    async view() { return { ok: true, sent: 1 }; },
    async deactivate() { state = 'disabled'; },
    async flush() {},
  };
}

function createFakeXhhRuntime() {
  return {
    ready: Promise.resolve(),
    getStatus: () => ({
      config: { enabled: false, pollSeconds: 300 },
      login: { state: 'idle' },
      state: 'disabled',
      queue: {},
    }),
    async deactivate() {},
    async flush() {},
  };
}

async function fixture(t, { douyinFactory = null, xhhFactory = null } = {}) {
  const dir = await fs.mkdtemp(path.join(testDir, '.dy-c-'));
  const routes = new Map();
  const ctx = {
    id: 'media-parser', name: '流媒体聚合解析', version: '0.7.0', prefix: '/',
    dataDir: dir, state: {},
    config: { ...DEFAULTS },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    storage: {
      async get(key, fallback) { return this.map?.get(key) ?? fallback; },
      async set(key, value) { (this.map ??= new Map()).set(key, structuredClone(value)); },
      async update(key, fn, fallback) {
        const value = await fn((this.map ??= new Map()).get(key) ?? fallback);
        this.map.set(key, value);
        return value;
      },
      async delete(key) { this.map?.delete(key); },
      async all() { return Object.fromEntries(this.map ?? new Map()); },
      async flush() {},
    },
    api: { appId: 'test-bot' },
    delivery: { get: async () => null, fail: async () => {} },
    gate: { check: () => ({ ok: true }) },
    reach: { canC2C: async () => 'yes', canGroupPush: async () => 'yes' },
    quotaLeft: async () => 10,
    async getGroup(id) { return { groupId: id, groupOpenid: id, name: '测试群', enabled: true }; },
    async isGroupAdmin() { return false; },
    async can() { return false; },
    async isOwner() { return true; },
    async push() { return { id: 'not-sent-in-test' }; },
    async setConfig(patch) { Object.assign(ctx.config, patch); return ctx.config; },
    command() {},
    on() {},
    menu() {},
    registerPage() { return 'media-parser:manage'; },
    registerRoute(method, url, fn) { routes.set(`${method} ${url}`, fn); },
    setDashboard() {},
    onTeardown() {},
    schedule() {},
  };
  const store = {
    ready: Promise.resolve(),
    binding: () => ({ target: 'owner-openid', notifyKind: 'c2c' }),
    reserveSendCall: () => ({ remaining: 1 }),
    rateInfo: () => ({ used: 0, remaining: 2, nextAt: null }),
    flush: async () => {},
  };
  const plugin = createPlugin({
    engineFactory: () => ({
      status: () => ({ state: 'ready', ready: true }),
      async ensure() { return true; },
      async stop() { return true; },
      async restart() { return true; },
      async clean() { return { removed: 0 }; },
    }),
    delivery: async () => ({ claimed: false }),
    dmModules: {
      createBiliDmStore: () => store,
      createBiliDmDelivery: () => ({
        bind: async () => ({ mask: '***1234' }),
        sendTest: async () => ({ sent: 1 }),
      }),
      createBiliDmService: () => ({
        ready: Promise.resolve(), status: () => ({ state: 'disabled' }),
        start() {}, pause() {}, async check() {}, deactivate() {}, configChanged() {},
      }),
    },
    biliClientFactory: () => ({ request: async () => ({}) }),
    biliLoginFactory: () => ({
      status: () => ({ state: 'valid' }),
      async start() { return { state: 'waiting' }; },
      cancel() { return { state: 'cancelled' }; },
      async inspect() { return { state: 'valid' }; },
      async manual() { return { ok: true, state: 'valid' }; },
      async logout() { return { ok: true, state: 'idle' }; },
      deactivate() {},
    }),
    xhhRuntimeFactory: xhhFactory || (() => createFakeXhhRuntime()),
    douyinRuntimeFactory: douyinFactory || ((options) => createFakeDouyinRuntime(options)),
  });
  plugin.setup(ctx);
  const runtime = ctx.state.runtime;
  await runtime.ready;
  await runtime.dmReady.catch(() => {});
  await runtime.xhhReady;
  await runtime.douyinReady;
  const route = async (method, url, { body = null, params = {}, query = {} } = {}) => {
    const fn = routes.get(`${method} ${url}`);
    if (!fn) throw new Error(`missing route ${method} ${url}`);
    const out = await fn({ body, params, query, method, json: (code, data) => ({ __response: { code, data } }) });
    return out?.__response ?? { code: 200, data: out };
  };
  t.after(async () => {
    try { await runtime.deactivate('test cleanup'); } catch {}
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try { await fs.rm(dir, { recursive: true, force: true }); break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
    }
  });
  return { runtime, route, ctx };
}

test('Douyin is registered as a verified stream provider alongside prior providers', () => {
  assert.equal(VERSION, '0.7.0');
  assert.deepEqual([...PRIVATE_MESSAGE_PROVIDER_IDS], ['bilibili', 'xiaoheihe', 'douyin']);
  for (const alias of ['douyin', 'dy', '抖音']) {
    assert.equal(resolvePrivateMessageProvider(alias).id, 'douyin');
  }
  assert.equal(getPrivateMessageProvider('douyin').label, '抖音');
  const caps = publicProviderCapabilities('douyin');
  assert.equal(caps.supportsQrLogin, true);
  assert.equal(caps.supportsManualLogin, false);
  assert.equal(caps.transport, 'stream');
  assert.equal(caps.experimental, undefined);
  assert.equal(caps.verified, true);
  assert.equal(publicProviderCapabilities('bilibili').verified, true);
  assert.equal(publicProviderCapabilities('xiaoheihe').verified, true);
  assert.equal(publicProviderCapabilities('xiaoheihe').experimental, undefined);
  assert.equal(DEFAULTS.douyinDmEnabled, false);
  assert.equal(DEFAULTS.douyinDmRecoveryIntervalSeconds, 300);
  assert.equal(DEFAULTS.douyinDmNodePath, '');
  assert.equal(validateConfig({ douyinDmEnabled: true }).douyinDmEnabled, true);
  assert.equal(validateConfig({ douyinDmRecoveryIntervalSeconds: 480 }).douyinDmRecoveryIntervalSeconds, 480);
  assert.throws(() => validateConfig({ douyinDmRecoveryIntervalSeconds: 60 }), /范围/);
  assert.throws(() => validateConfig({ douyinDmNodePath: 'bad\npath' }), /格式/);
  const cfg = readConfig({ config: { douyinDmEnabled: true, douyinDmNodePath: 'C:\\nodejs\\node.exe' } });
  assert.equal(cfg.douyinDmEnabled, true);
  assert.equal(cfg.douyinDmNodePath, 'C:\\nodejs\\node.exe');
});

test('Douyin status, QR-only login and safe local responses stay isolated', async (t) => {
  const env = await fixture(t);
  const providers = await env.route('GET', '/dm/providers');
  assert.deepEqual(providers.data.providers.map((item) => item.id), ['bilibili', 'xiaoheihe', 'douyin']);
  const douyin = providers.data.providers.find((item) => item.id === 'douyin');
  assert.equal(douyin.capabilities.verified, true);
  assert.equal(douyin.capabilities.experimental, undefined);
  assert.equal(douyin.capabilities.available, true);

  const status = await env.route('GET', '/dm/providers/:provider/status', { params: { provider: 'douyin' } });
  assert.equal(status.code, 200, JSON.stringify(status.data));
  assert.equal(status.data.provider.id, 'douyin');
  assert.equal(status.data.config.enabled, false);
  assert.equal(status.data.config.transport, 'stream');
  assert.equal(status.data.config.candidate, undefined);
  assert.equal(status.data.config.verified, undefined);
  assert.equal(status.data.config.recoveryIntervalSeconds, 300);
  assert.equal(status.data.config.nodePath, '');
  assert.equal(status.data.available, true);
  assert.equal(status.data.sessionVersion, 7);
  assert.equal(status.data.accountVersion, 9);
  assert.equal(status.data.account.version, 9);
  assert.equal(status.data.reasonCode, 'DY_DISABLED');
  assert.equal(status.data.reasonText, '抖音私信提醒未开启。');
  assert.deepEqual(status.data.connection, {
    state: 'online', online: true, lastMessageAt: 1_760_000_000_000,
    lastRecoveryAt: 1_760_000_000_100, nextReconnectAt: 1_760_000_030_000,
  });
  assert.equal(status.data.preflight.code, 'DY_OK');
  assert.equal(status.data.preflight.nodeVersion, 'v22.5.0');
  assert.equal(status.data.preflight.sqlite, true);
  assert.equal(JSON.stringify(status.data).includes('RAW_REASON_SHOULD_NOT_LEAK'), false);
  assert.equal(JSON.stringify(status.data).includes('SHOULD_NOT_LEAK'), false);

  const started = await env.route('POST', '/dm/providers/:provider/login/start', { params: { provider: 'douyin' } });
  assert.equal(started.code, 200, JSON.stringify(started.data));
  assert.equal(started.data.state, 'waiting');
  assert.equal(started.data.pngDataUrl, PNG);

  const loginStatus = await env.route('GET', '/dm/providers/:provider/login/status', { params: { provider: 'douyin' } });
  assert.equal(loginStatus.code, 200);
  assert.equal(loginStatus.data.pngDataUrl, PNG);

  const verification = await env.route('POST', '/dm/providers/:provider/verification/open', {
    params: { provider: 'douyin' },
  });
  assert.equal(verification.code, 200, JSON.stringify(verification.data));
  assert.equal(verification.data.verificationKind, 'qr-mfa');
  assert.equal(verification.data.verificationAvailable, true);
  assert.equal(verification.data.url, `http://127.0.0.1:54321/?token=${TOKEN}`);
  const otherVerification = await env.route('POST', '/dm/providers/:provider/verification/open', {
    params: { provider: 'bilibili' },
  });
  assert.equal(otherVerification.code, 400);
  assert.equal(JSON.stringify(otherVerification.data).includes('127.0.0.1'), false);

  const ordinary = await env.route('GET', '/dm/providers/:provider/status', { params: { provider: 'douyin' } });
  assert.equal(JSON.stringify(ordinary.data).includes(PNG), false);
  assert.equal(JSON.stringify(ordinary.data).includes('12345678'), false);

  const inspect = await env.route('POST', '/dm/providers/:provider/login/inspect', { params: { provider: 'douyin' } });
  assert.equal(inspect.code, 200);
  assert.equal(inspect.data.state, 'valid');

  const manual = await env.route('POST', '/dm/providers/:provider/login/manual', {
    params: { provider: 'douyin' }, body: { cookie: 'must-not-be-accepted' },
  });
  assert.equal(manual.code, 400);
  assert.match(manual.data.error, /不支持/);
  assert.equal(JSON.stringify(manual.data).includes('must-not-be-accepted'), false);

  const replies = [];
  const msg = {
    kind: 'c2c', userId: 'owner-openid', chatId: 'owner-openid', content: '',
    async reply(text) { replies.push(text); return true; },
  };
  await env.runtime.dmCommand(msg, ['抖音', '状态']);
  assert.match(replies.at(-1), /抖音：私信提醒/);
  await env.runtime.dmCommand(msg, ['dy', '检查']);
  assert.match(replies.at(-1), /抖音：私信提醒/);

  const after = await env.route('GET', '/dm/providers/:provider/status', { params: { provider: 'douyin' } });
  assert.equal(after.data.provider.id, 'douyin');
});

test('Douyin config, groups, target, check, test, recovery and acceptance use explicit branches', async (t) => {
  const env = await fixture(t);
  const saved = await env.route('PUT', '/dm/providers/:provider/config', {
    params: { provider: 'douyin' },
    body: { config: { enabled: true, recoveryIntervalSeconds: 480, nodePath: 'C:\\nodejs\\node.exe' } },
  });
  assert.equal(saved.code, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.dm.config.enabled, true);
  assert.equal(saved.data.dm.config.recoveryIntervalSeconds, 480);
  assert.equal(saved.data.dm.config.nodePath, 'C:\\nodejs\\node.exe');
  assert.equal(env.ctx.config.douyinDmEnabled, true);
  assert.equal(env.ctx.config.douyinDmRecoveryIntervalSeconds, 480);
  assert.equal(env.ctx.config.douyinDmNodePath, 'C:\\nodejs\\node.exe');
  assert.equal(env.ctx.config.xiaoheiheDmEnabled, false);
  assert.equal(env.ctx.config.biliDmEnabled, false);

  const groups = await env.route('GET', '/dm/providers/:provider/groups', { params: { provider: 'douyin' } });
  assert.equal(groups.code, 200);
  assert.deepEqual(groups.data.groups.map((item) => item.id), ['dy-group-1']);

  const target = await env.route('PUT', '/dm/providers/:provider/target', {
    params: { provider: 'douyin' }, body: { sendToGroup: true, groupId: 'dy-group-1' },
  });
  assert.equal(target.code, 200, JSON.stringify(target.data));
  assert.equal(target.data.sendToGroup, true);
  assert.equal(target.data.groupId, 'dy-group-1');

  const checked = await env.route('POST', '/dm/providers/:provider/check', { params: { provider: 'douyin' } });
  assert.equal(checked.code, 200);
  assert.equal(checked.data.dm.provider.id, 'douyin');
  assert.equal(checked.data.dm.destination.kind, 'group');

  const tested = await env.route('POST', '/dm/providers/:provider/test', { params: { provider: 'douyin' } });
  assert.equal(tested.code, 200);
  assert.equal(tested.data.sent, 1);
  assert.equal(tested.data.dm.provider.id, 'douyin');

  const recovery = await env.route('POST', '/dm/providers/:provider/recovery', { params: { provider: 'douyin' } });
  assert.equal(recovery.code, 200);
  assert.equal(recovery.data.cleared, true);

  const acceptance = await env.route('GET', '/dm/providers/:provider/acceptance', {
    params: { provider: 'douyin' }, query: { limit: '50' },
  });
  assert.equal(acceptance.code, 200, JSON.stringify(acceptance.data));
  assert.equal(acceptance.data.providerId, 'douyin');
  assert.equal(acceptance.data.events.some((event) => event.errorCode === 'DY_CHALLENGE'), true);
  assert.equal(JSON.stringify(acceptance.data).includes('must-not-be-accepted'), false);

  const logout = await env.route('POST', '/dm/providers/:provider/login/logout', { params: { provider: 'douyin' } });
  assert.equal(logout.code, 200);
  assert.equal(logout.data.ok, true);
  assert.match(logout.data.warning, /抖音/);
});

test('missing Douyin runtime becomes a safe local status and still allows Node path saving', async (t) => {
  const env = await fixture(t, {
    douyinFactory: async () => { throw new Error('offline: douyin runtime missing'); },
  });
  assert.equal(env.runtime.douyin, null);
  assert.equal(env.runtime.douyinLoadError, 'DM_PROVIDER_UNAVAILABLE');

  const status = await env.route('GET', '/dm/providers/:provider/status', { params: { provider: 'douyin' } });
  assert.equal(status.code, 200, JSON.stringify(status.data));
  assert.equal(status.data.provider.id, 'douyin');
  assert.equal(status.data.available, false);
  assert.equal(status.data.provider.capabilities.available, false);
  assert.match(status.data.moduleError, /不可用|运行时/);
  assert.equal(status.data.config.enabled, false);

  const saved = await env.route('PUT', '/dm/providers/:provider/config', {
    params: { provider: 'douyin' },
    body: { config: { enabled: false, recoveryIntervalSeconds: 420, nodePath: 'C:\\nodejs\\node.exe' } },
  });
  assert.equal(saved.code, 200, JSON.stringify(saved.data));
  assert.equal(env.ctx.config.douyinDmRecoveryIntervalSeconds, 420);
  assert.equal(env.ctx.config.douyinDmNodePath, 'C:\\nodejs\\node.exe');
  assert.equal(saved.data.dm.config.nodePath, 'C:\\nodejs\\node.exe');

  const enable = await env.route('PUT', '/dm/providers/:provider/config', {
    params: { provider: 'douyin' }, body: { config: { enabled: true } },
  });
  assert.equal(enable.code, 400);
  assert.match(enable.data.error, /不可用/);

  const login = await env.route('POST', '/dm/providers/:provider/login/start', {
    params: { provider: 'douyin' },
  });
  assert.equal(login.code, 400);
  assert.match(login.data.error, /不可用/);

  const replies = [];
  const msg = {
    kind: 'c2c', userId: 'owner-openid', chatId: 'owner-openid', content: '',
    async reply(text) { replies.push(text); return true; },
  };
  await env.runtime.dmCommand(msg, ['抖音', '开']);
  assert.match(replies.at(-1), /私信操作失败/);
  assert.match(replies.at(-1), /不可用/);
  assert.doesNotMatch(replies.at(-1), /B 站|哔哩|扫码并确认/);

  const bili = await env.route('GET', '/dm/providers/:provider/status', { params: { provider: 'bilibili' } });
  assert.equal(bili.code, 200);
  assert.equal(bili.data.provider.id, 'bilibili');
});

test('Douyin request-policy and acceptance vocabularies are finite and platform scoped', async (t) => {
  assert.equal(classifyRequestFailure({ code: 'DY_RATE_LIMIT' }).kind, 'rate_limit');
  assert.equal(classifyRequestFailure({ code: 'DY_AUTH' }).kind, 'auth');
  assert.equal(classifyRequestFailure({ code: 'DY_CHALLENGE' }).kind, 'challenge');
  assert.equal(classifyRequestFailure({ code: 'DY_TIMEOUT' }).kind, 'timeout');
  assert.equal(classifyRequestFailure({ code: 'DY_DEADLINE' }).kind, 'timeout');
  assert.equal(classifyRequestFailure({ code: 'DY_NETWORK' }).kind, 'network');
  assert.equal(classifyRequestFailure({ code: 'DY_HTTP', status: 503 }).kind, 'transient');
  assert.equal(classifyRequestFailure({ code: 'DY_RESPONSE' }).kind, 'response');
  assert.equal(classifyRequestFailure({ code: 'DY_API' }).kind, 'api');
  assert.equal(classifyRequestFailure({ code: 'DY_CANCELLED' }).kind, 'cancelled');

  const dir = await fs.mkdtemp(path.join(testDir, '.dy-accept-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });
  const log = createDmAcceptanceLog({ dataDir: dir, isActive: () => true });
  await log.ready;
  assert.equal((await log.record('error', {
    providerId: 'douyin', phase: 'login', action: 'failed', errorCode: 'DY_AUTH', at: 1,
  })).accepted, true);
  assert.equal((await log.record('error', {
    providerId: 'douyin', phase: 'login', action: 'failed', errorCode: 'DY_NOT_REAL', at: 2,
  })).accepted, false);
  assert.equal((await log.record('error', {
    providerId: 'weibo', phase: 'login', action: 'failed', errorCode: 'DY_AUTH', at: 3,
  })).accepted, false);
  const snapshot = log.snapshot({ limit: 10 });
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.events.length, 1);
  assert.equal(snapshot.events[0].providerId, 'douyin');
  assert.equal(snapshot.events[0].errorCode, 'DY_AUTH');
  await log.deactivate();
});

test('new finite DY reason codes keep safe public text and reject unknown or raw status text', async (t) => {
  const newCodes = [
    'DY_ACTION_INVALID', 'DY_BRIDGE_CAPACITY', 'DY_BRIDGE_CORRUPT', 'DY_BRIDGE_WRITE',
    'DY_CACHE_UNAVAILABLE', 'DY_CLOSED', 'DY_GAP_CACHE', 'DY_GAP_CONVERSATION',
    'DY_GAP_HISTORY', 'DY_GAP_SCHEMA', 'DY_GAP_STRANGER', 'DY_IDENTITY_MISMATCH',
    'DY_NO_LOGIN', 'DY_PAYLOAD_INVALID', 'DY_POLICY_PAUSED', 'DY_RECOVERY_INCOMPLETE',
    'DY_RESTORE_QR', 'DY_RUNTIME_UNSUPPORTED', 'DY_STORAGE_CAPACITY', 'DY_WORKER_EXIT',
  ];
  for (const code of newCodes) {
    assert.equal(Object.prototype.hasOwnProperty.call(DOUYIN_RUNTIME_REASON_TEXT, code), true, code);
    assert.equal(DOUYIN_FAILURE_CODES.includes(code), true, code);
    const text = DOUYIN_RUNTIME_REASON_TEXT[code];
    assert.match(text, /[\u4e00-\u9fff]/, code);
    assert.ok(text.length >= 4 && text.length <= 80, code);
    assert.doesNotMatch(text, /https?:|cookie|token|session|secret|authorization|raw/i, code);
  }
  assert.equal(DOUYIN_FAILURE_CODES.includes('DY_NOT_REAL'), false);

  const dir = await fs.mkdtemp(path.join(testDir, '.dy-reason-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });
  const log = createDmAcceptanceLog({ dataDir: dir, isActive: () => true });
  await log.ready;
  for (let index = 0; index < newCodes.length; index += 1) {
    const result = await log.record('error', {
      providerId: 'douyin', phase: 'login', action: 'failed',
      errorCode: newCodes[index], at: index + 1,
    });
    assert.equal(result.accepted, true, newCodes[index]);
  }
  assert.equal((await log.record('error', {
    providerId: 'douyin', phase: 'login', action: 'failed', errorCode: 'DY_NOT_REAL', at: 100,
  })).accepted, false);
  const snapshot = log.snapshot({ limit: 100 });
  assert.equal(snapshot.events.length, newCodes.length);
  assert.equal(snapshot.events.every((event) => event.providerId === 'douyin'), true);
  assert.equal(snapshot.events.every((event) => newCodes.includes(event.errorCode)), true);
  await log.deactivate();

  const env = await fixture(t);
  env.runtime.douyin.getStatus = () => ({
    config: { enabled: true, recoveryIntervalSeconds: 300, nodePath: '' },
    login: { state: 'valid', sessionVersion: 7 },
    state: 'watching_limited',
    reasonCode: 'DY_GAP_HISTORY',
    reasonText: 'RAW_SOURCE_REASON_MUST_NOT_ESCAPE',
    account: { loggedIn: true, verified: true, version: 9 },
    queue: {},
    polling: {},
    connection: { state: 'online', online: true },
  });
  const status = await env.route('GET', '/dm/providers/:provider/status', { params: { provider: 'douyin' } });
  assert.equal(status.code, 200, JSON.stringify(status.data));
  assert.equal(status.data.reasonCode, 'DY_GAP_HISTORY');
  assert.equal(status.data.reasonText, DOUYIN_RUNTIME_REASON_TEXT.DY_GAP_HISTORY);
  assert.equal(JSON.stringify(status.data).includes('RAW_SOURCE_REASON_MUST_NOT_ESCAPE'), false);
  assert.match(status.data.reasonText, /历史范围有限/);
  assert.doesNotMatch(status.data.reasonText, /未登录|登录失效|认证/);
});

test('page exposes the third provider, QR-only login and advanced Node path without loading upstream', async () => {
  const html = await fs.readFile(pagePath, 'utf8');
  assert.match(html, /v0\.7\.0/);
  assert.match(html, /登录后可设置私信、互动提醒和接收目标/);
  assert.match(html, /'bilibili', 'xiaoheihe', 'douyin'/);
  assert.match(html, /supportsManualLogin: false, verified: true, available: false, transport: 'stream'/);
  assert.match(html, /id="dm-douyin-advanced" hidden/);
  assert.match(html, /id="dm-node-path"/);
  assert.match(html, /id="dm-node-save"/);
  assert.match(html, /恢复检查间隔秒（180–3600）/);
  assert.doesNotMatch(html, /待实号验收|尚未完成本次真实账号验收|候选/);
  assert.match(html, /私信提醒可用/);
  assert.match(html, /manualForm\.hidden = providerId === 'douyin'/);
  assert.match(html, /config\.recoveryIntervalSeconds = values\.pollSeconds/);
  assert.match(html, /setActionDisabled\(\$\('dm-node-save'\), selectedProviderId !== 'douyin'\)/);
  assert.match(html, /syncDouyinFields\(selectedProviderId\)/);
  assert.match(html, /selectedProviderId === 'xiaoheihe' \|\| selectedProviderId === 'douyin'/);
  assert.match(html, /provider !== 'xiaoheihe' && provider !== 'douyin'/);
  assert.equal(html.includes("dm-login-start').click()"), false);
});

test('page consumes host semantic theme tokens without redefining or double-mixing them', async () => {
  const html = await fs.readFile(pagePath, 'utf8');
  const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((match) => match[1]);
  assert.ok(styleBlocks.length >= 1, 'expected at least one style block');
  const css = styleBlocks.join('\n');
  const declarations = [...css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;{}]+)(?=;|})/gi)]
    .map((match) => ({ name: match[1].toLowerCase(), value: match[2].trim() }));
  assert.ok(declarations.length > 0, 'expected custom property declarations');

  const hostProperty = /^--(?:ok|err|warn-soft|warn-border|primary(?:-.+)?|panel(?:-.+)?|text|border|muted|seed(?:-.+)?|ink-light)$/;
  for (const declaration of declarations) {
    assert.equal(hostProperty.test(declaration.name), false,
      `must not redeclare host semantic property ${declaration.name}`);
    const escaped = declaration.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.doesNotMatch(declaration.value, new RegExp(`var\\(\\s*${escaped}\\s*[,)]`),
      `self-referential alias ${declaration.name}`);
  }

  for (const token of [
    '--primary-text', '--primary-soft', '--primary-fill', '--primary-fill-hover',
    '--primary-hover', '--primary-ink', '--ok', '--warn-soft', '--warn-border',
  ]) {
    assert.ok(css.includes(`var(${token}`), `missing semantic token ${token}`);
  }
  assert.match(css, /--accent-ink:var\(--primary-text,var\(--primary,/);
  assert.match(css, /--accent-fill:var\(--primary-fill,var\(--primary,/);
  assert.match(css, /--accent-fill-hover:var\(--primary-fill-hover,var\(--primary-hover,var\(--primary,/);
  assert.match(css, /--accent-on-fill:var\(--primary-ink,#fff\)/);
  assert.match(css, /--success-ink:var\(--ok,#2f7a3f\)/);
  assert.match(css, /--notice-bg:var\(--warn-soft,var\(--panel-2,#f6f2ed\)\)/);
  assert.match(css, /--notice-border:var\(--warn-border,var\(--border,#e2dbd4\)\)/);
  assert.match(css, /button\.primary\{background:var\(--accent-fill\);color:var\(--accent-on-fill\)/);
  assert.match(css, /button\.primary:hover:not\(:disabled\)\{background:var\(--accent-fill-hover\);color:var\(--accent-on-fill\)/);
  assert.match(css, /\.success\{color:var\(--success-ink\)\}/);
  assert.match(css, /background:var\(--notice-bg\)/);
  assert.match(css, /border-left:3px solid var\(--notice-border\)/);
  assert.match(css, /html,body\{background:transparent\}/);
  assert.equal(css.includes('color-mix('), false);
  assert.equal(css.includes('@supports(background:color-mix'), false);

  const hostFixture = {
    '--panel': '#101820', '--panel-2': '#18242e', '--text': '#f2f5f7',
    '--border': '#3a4a56', '--primary-text': '#ffd166', '--primary-soft': '#403718',
    '--primary-fill': '#ffb703', '--primary-fill-hover': '#ffc733',
    '--primary-hover': '#f5a700', '--primary-ink': '#1a1300',
    '--ok': '#5fd68a', '--err': '#ff8a80',
    '--warn-soft': '#3a2f14', '--warn-border': '#b28704',
  };
  assert.equal(Object.keys(hostFixture).every((key) => css.includes(`var(${key}`)), true);
  assert.match(html, /长连接：' \+ connectionLabel/);
  assert.match(html, /connectionStateLabels\[connection\.state\]/);
  assert.match(html, /登录状态来自二维码\/会话检查；长连接状态单独显示/);
  assert.match(html, /safeCode = \/\^DY_\[A-Z0-9_\]\{1,40\}\$\//);
});
