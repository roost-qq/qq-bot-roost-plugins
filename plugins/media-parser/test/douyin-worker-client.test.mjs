import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createDouyinWorkerClient, sanitizeWorkerEvent } from '../douyin-worker-client.js';
import { PREFLIGHT_CODES } from '../douyin-runtime-preflight.js';

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for condition');
}

function temporaryDir(prefix = 'dy-client-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.messages = [];
    this.killed = false;
    this.stdout = { resume() {} };
    this.stderr = { resume() {} };
  }

  send(message) {
    this.messages.push(message);
    return true;
  }

  kill() {
    this.killed = true;
    this.emit('exit', 0, null);
    return true;
  }
}

function fakePolicy() {
  return {
    runs: [],
    failures: [],
    syncs: [],
    run(input, task) {
      this.runs.push(input);
      return task(new AbortController().signal);
    },
    async recordFailure(input) {
      this.failures.push(input);
    },
    async recordSyncSuccess(input) {
      this.syncs.push(input);
    },
    async status() {
      return { paused: false };
    },
  };
}

async function createClient({
  policy = fakePolicy(),
  preflightRunner = async () => ({
    code: PREFLIGHT_CODES.ok,
    nodeVersion: '22.11.0',
    sqliteAvailable: true,
    sdkExports: { createClient: true, Client: true, Account: true, MessageEvent: true },
  }),
  existsSync = () => true,
  onEvent = () => {},
  dataDir = null,
  workerPath = null,
} = {}) {
  const directory = dataDir || await temporaryDir();
  const children = [];
  const spawnCalls = [];
  const client = createDouyinWorkerClient({
    dataDir: directory,
    nodePath: process.execPath,
    requestPolicy: policy,
    onEvent,
    existsSync,
    preflightRunner,
    workerPath: workerPath || path.join(directory, 'douyin-worker.js'),
    spawnImpl(file, args, options) {
      const child = new FakeChild();
      children.push(child);
      spawnCalls.push({ file, args, options });
      return child;
    },
    closeTimeoutMs: 20,
  });
  return { client, directory, children, spawnCalls, policy };
}

async function startWorker(client, children) {
  const promise = client.request('loginInspect');
  await tick();
  const child = children[0];
  assert.ok(child);
  child.emit('message', { type: 'ready' });
  await tick();
  const request = child.messages.find((message) => message.type === 'request');
  assert.ok(request);
  child.emit('message', {
    type: 'reply',
    id: request.id,
    ok: true,
    value: { state: 'idle', login: { state: 'idle' } },
  });
  return { child, value: await promise };
}

test('interaction IPC validates arguments before spawn and rejects mismatched account page replies', async () => {
  const { client, children } = await createClient();
  try {
    await assert.rejects(client.request('interactionPage', {
      category: 'like', count: 200, accountEpoch: 1, providerAccountId: '1001',
      cursor: { maxTime: '0', minTime: '1' }, url: 'https://evil.test',
    }));
    assert.equal(children.length, 0);
    const { child } = await startWorker(client, children);
    child.emit('message', { type: 'event', event: { type: 'login', login: { state: 'online' },
      accountId: '1001', imAccountId: '2002', credentialVersion: 'a'.repeat(64) } });
    const pending = client.request('interactionPage', {
      category: 'like', count: 20, accountEpoch: 3, providerAccountId: '1001',
      cursor: { maxTime: '0', minTime: '1' },
    });
    await waitFor(() => child.messages.some((message) => message.action === 'interactionPage'));
    const request = child.messages.find((message) => message.action === 'interactionPage');
    child.emit('message', { type: 'reply', id: request.id, ok: true, value: {
      sourceProfile: 'desktop-notice-v1', providerAccountId: '1001', accountEpoch: 2,
      category: 'like', normalizedNotices: [], hasMore: false, nextCursor: null,
      observedAt: Date.now(), filtered: 0, quarantined: 0,
    } });
    await assert.rejects(pending, { code: 'DY_CANCELLED' });
  } finally {
    const closing = client.close(); await tick(); children[0]?.emit('exit', 0, null); await closing;
  }
});

test('preflight resolves the vendored entry without spawning the worker', async () => {
  const { client, children, spawnCalls } = await createClient({ existsSync: () => false });
  try {
    const result = await client.preflight();
    assert.equal(result.code, PREFLIGHT_CODES.sdkMissing);
    assert.equal(spawnCalls.length, 0);
    assert.equal(children.length, 0);
  } finally {
    await client.close();
  }
});

test('invalid actions and payloads never spawn or send an arbitrary method', async () => {
  const { client, children, spawnCalls } = await createClient();
  try {
    await assert.rejects(() => client.request('execute'), (error) => (
      error.code === 'DY_ACTION_INVALID'
    ));
    await assert.rejects(() => client.request('recover', { accountId: '../1001' }), (error) => (
      error.code === 'DY_PAYLOAD_INVALID'
    ));
    await assert.rejects(() => client.request('ack', { ids: ['not-a-bridge-id'] }), (error) => (
      error.code === 'DY_PAYLOAD_INVALID'
    ));
    assert.equal(spawnCalls.length, 0);
    assert.equal(children.length, 0);
  } finally {
    await client.close();
  }
});

test('request lazily starts one hidden worker and exchanges fixed actions', async () => {
  const { client, children, spawnCalls } = await createClient();
  try {
    const { child, value } = await startWorker(client, children);
    assert.equal(value.state, 'idle');
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].options.windowsHide, true);
    assert.equal(spawnCalls[0].options.shell, false);
    assert.deepEqual(spawnCalls[0].options.stdio, ['ignore', 'pipe', 'pipe', 'ipc']);
    assert.ok(child.messages.some((message) => message.type === 'init'));
    const request = child.messages.find((message) => message.type === 'request');
    assert.equal(request.action, 'loginInspect');
    assert.deepEqual(request.payload, {});
    assert.match(request.workflowId, /^dy-wf-/);
  } finally {
    const closing = client.close();
    await tick();
    children[0]?.emit('exit', 0, null);
    await closing;
  }
});

test('complete bounded recovery records sync with the request workflow only', async () => {
  const policy = fakePolicy();
  const { client, children } = await createClient({ policy });
  try {
    const { child } = await startWorker(client, children);
    const pending = client.request('check');
    await waitFor(() => child.messages.some((message) => (
      message.type === 'request' && message.action === 'check'
    )));
    const request = child.messages.find((message) => (
      message.type === 'request' && message.action === 'check'
    ));
    child.emit('message', {
      type: 'reply',
      id: request.id,
      ok: true,
      value: { replay: { pending: 0, cache: 0, history: 0, stranger: 0, complete: true } },
    });
    await pending;
    await waitFor(() => policy.syncs.length === 1);
    assert.equal(policy.syncs[0].providerId, 'douyin');
    assert.equal(policy.syncs[0].workflowId, request.workflowId);
    assert.match(policy.syncs[0].accountKey, /^douyin-login-/);

    await tick();
    assert.equal(policy.syncs.length, 1);
  } finally {
    const closing = client.close();
    await tick();
    children[0]?.emit('exit', 0, null);
    await closing;
  }
});

test('parent coordinates each gate request through policy.run before permit', async () => {
  const policy = fakePolicy();
  const { client, children, spawnCalls } = await createClient({ policy });
  try {
    const { child } = await startWorker(client, children);
    const runId = 'gate-1';
    child.emit('message', {
      type: 'gate:run',
      runId,
      request: {
        transport: 'http',
        protocol: 'https:',
        host: 'imdesktop.douyin.com',
        pathname: '/passport/token/beat/web/',
        port: '',
        method: 'POST',
        requestKey: 'dy-1-abcdefabcdefabcdefabcdef',
        expiresAt: Date.now() + 20_000,
      },
    });
    await waitFor(() => child.messages.some((message) => (
      message.type === 'gate:permit' && message.runId === runId
    )));
    assert.equal(policy.runs.length, 1);
    assert.equal(policy.runs[0].providerId, 'douyin');
    assert.equal(policy.runs[0].kind, 'control');
    assert.equal(policy.runs[0].requestKey, 'dy-1-abcdefabcdefabcdefabcdef');

    child.emit('message', {
      type: 'gate:outcome',
      runId,
      ok: true,
      status: 200,
      retryAfterMs: 0,
    });
    await waitFor(() => child.messages.some((message) => (
      message.type === 'gate:result' && message.runId === runId && message.ok === true
    )));

    child.emit('message', {
      type: 'gate:run',
      runId: 'gate-2',
      request: {
        transport: 'http',
        protocol: 'https:',
        host: 'imdesktop.douyin.com',
        pathname: '/arbitrary/path',
        port: '',
        method: 'GET',
        requestKey: 'dy-2-abcdef',
        expiresAt: Date.now() + 20_000,
      },
    });
    await waitFor(() => child.messages.some((message) => (
      message.type === 'gate:deny' && message.runId === 'gate-2'
    )));
    assert.equal(policy.runs.length, 1);
    assert.equal(spawnCalls.length, 1);
  } finally {
    const closing = client.close();
    await tick();
    children[0]?.emit('exit', 0, null);
    await closing;
  }
});

test('parent rejects QR dispatch while recover mode is active and uses account policy scope', async () => {
  const policy = fakePolicy();
  const { client, children } = await createClient({ policy });
  try {
    const { child } = await startWorker(client, children);
    const recover = client.request('recover', { accountId: '1001' });
    await waitFor(() => child.messages.some((message) => (
      message.type === 'request' && message.action === 'recover'
    )));
    child.emit('message', {
      type: 'gate:run',
      runId: 'gate-restore-qr',
      request: {
        transport: 'http',
        protocol: 'https:',
        host: 'imdesktop.douyin.com',
        pathname: '/passport/web/get_qrcode/',
        port: '',
        method: 'GET',
        requestKey: 'dy-test-restore-qr',
        expiresAt: Date.now() + 20_000,
      },
    });
    await waitFor(() => child.messages.some((message) => (
      message.type === 'gate:deny' && message.runId === 'gate-restore-qr'
    )));
    assert.equal(policy.runs.length, 0);

    const recoverRequest = child.messages.find((message) => (
      message.type === 'request' && message.action === 'recover'
    ));
    child.emit('message', {
      type: 'reply',
      id: recoverRequest.id,
      ok: true,
      value: { started: true, state: 'recovering' },
    });
    await recover;

    child.emit('message', {
      type: 'gate:run',
      runId: 'gate-recover-history',
      request: {
        transport: 'http',
        protocol: 'https:',
        host: 'imapi3-normal.zijieapi.com',
        pathname: '/v1/message/get_by_conversation',
        port: '',
        method: 'POST',
        binary: true,
        meta: { cmd: 301, endpoint: '/v1/message/get_by_conversation' },
        credentialVersion: 'a'.repeat(64),
        requestKey: 'dy-test-recover-history',
        expiresAt: Date.now() + 20_000,
      },
    });
    await waitFor(() => child.messages.some((message) => (
      message.type === 'gate:permit' && message.runId === 'gate-recover-history'
    )));
    assert.equal(policy.runs.length, 1);
    assert.equal(policy.runs[0].accountKey, 'douyin:1001');
    assert.equal(policy.runs[0].credentialVersion, 'a'.repeat(64));
  } finally {
    const closing = client.close();
    await tick();
    children[0]?.emit('exit', 0, null);
    await closing;
  }
});

test('login policy scope depends only on dataDir, not reload worker path', async () => {
  const directory = await temporaryDir();
  const firstPolicy = fakePolicy();
  const secondPolicy = fakePolicy();
  const first = await createClient({
    policy: firstPolicy,
    dataDir: directory,
    workerPath: path.join(directory, 'worker-a.js'),
  });
  const second = await createClient({
    policy: secondPolicy,
    dataDir: directory,
    workerPath: path.join(directory, 'worker-b.js'),
  });
  try {
    await startWorker(first.client, first.children);
    await startWorker(second.client, second.children);
    for (const [entry, runId, key] of [
      [first, 'gate-login-a', 'dy-test-login-a'],
      [second, 'gate-login-b', 'dy-test-login-b'],
    ]) {
      const child = entry.children[0];
      child.emit('message', {
        type: 'gate:run',
        runId,
        request: {
          transport: 'http',
          protocol: 'https:',
          host: 'imdesktop.douyin.com',
          pathname: '/passport/token/beat/web/',
          port: '',
          method: 'POST',
          requestKey: key,
          expiresAt: Date.now() + 20_000,
        },
      });
      await waitFor(() => child.messages.some((message) => (
        message.type === 'gate:permit' && message.runId === runId
      )));
      child.emit('message', {
        type: 'gate:outcome',
        runId,
        ok: true,
        status: 200,
        retryAfterMs: 0,
      });
      await waitFor(() => child.messages.some((message) => (
        message.type === 'gate:result' && message.runId === runId
      )));
    }
    assert.equal(firstPolicy.runs[0].accountKey, secondPolicy.runs[0].accountKey);
    assert.match(firstPolicy.runs[0].accountKey, /^douyin-login-[a-f0-9]{32}$/);
  } finally {
    for (const entry of [first, second]) {
      const closing = entry.client.close();
      await tick();
      entry.children[0]?.emit('exit', 0, null);
      await closing;
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('safe event whitelist forwards only the fixed public event shapes', async () => {
  const events = [];
  const { client, children } = await createClient({ onEvent: (event) => events.push(event) });
  try {
    const { child } = await startWorker(client, children);
    child.emit('message', {
      type: 'event',
      event: {
        type: 'messages',
        replay: false,
        messages: [{
          bridgeId: `DY-${'a'.repeat(24)}`,
          accountId: '1001',
          imAccountId: '2002',
          conversationId: 'thread',
          conversationType: 1,
          inboxType: 0,
          serverMessageId: '1',
          clientMessageId: 'c',
          sequence: '2',
          senderId: '3',
          senderName: 'Alice',
          sentAt: 1_700_000_000_000,
          contentType: 'text',
          text: 'hello',
          mediaReferences: [],
          sourceStatus: 'live',
          secret: 'must-not-leak',
        }],
        secret: 'must-not-leak',
      },
    });
    child.emit('message', {
      type: 'event',
      event: { type: 'status', state: 'not-a-real-state' },
    });
    await waitFor(() => events.length === 1);
    assert.equal(events[0].type, 'messages');
    assert.equal(events[0].messages[0].text, 'hello');
    assert.equal(events[0].baselineOnly, false);
    assert.equal(Object.hasOwn(events[0], 'secret'), false);
    assert.equal(Object.hasOwn(events[0].messages[0], 'secret'), false);
    assert.equal(sanitizeWorkerEvent({ type: 'status', state: 'online' }).state, 'online');
    assert.equal(sanitizeWorkerEvent({ type: 'status', state: 'bogus' }), null);
    const seeded = sanitizeWorkerEvent({
      type: 'messages',
      baselineOnly: true,
      replay: true,
      messages: [{
        bridgeId: `DY-${'b'.repeat(24)}`,
        accountId: '1001',
        imAccountId: '2002',
        conversationId: 'thread',
        conversationType: 1,
        inboxType: 0,
        serverMessageId: '2',
        clientMessageId: '',
        sequence: '3',
        senderId: '4',
        senderName: '',
        sentAt: 1_700_000_000_000,
        contentType: 'text',
        text: 'seed',
        mediaReferences: [],
        sourceStatus: 'cache',
      }],
    });
    assert.equal(seeded.baselineOnly, true);
    const rejectedGroup = sanitizeWorkerEvent({
      type: 'messages',
      messages: [{ ...seeded.messages[0], conversationType: 2 }],
    });
    assert.equal(rejectedGroup, null);
    const missingType = { ...seeded.messages[0] };
    delete missingType.conversationType;
    assert.equal(sanitizeWorkerEvent({ type: 'messages', messages: [missingType] }), null);
  } finally {
    const closing = client.close();
    await tick();
    children[0]?.emit('exit', 0, null);
    await closing;
  }
});
