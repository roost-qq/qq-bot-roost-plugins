/**
 * Parent-side client for the isolated Douyin worker.
 *
 * The client is lazy: constructing it performs no SDK import, spawn or network
 * activity. Each fixed action is forwarded over a private, argument-free IPC
 * channel. HTTP and WebSocket dispatch permits are coordinated here through the
 * shared request policy, so the worker's SDK cannot make an uncontrolled
 * request. Public request results and events are bounded and safe-shaped.
 */

import fs from 'node:fs';
import { validateInteractionPayload, validateInteractionResponse } from './douyin-interaction-contract.js';
import path from 'node:path';
import { spawn as defaultSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DOUYIN_GATE_CODES,
  DouyinRequestError,
  safeGateErrorCode,
  validateDouyinGateRequest,
} from './douyin-network-gate.js';
import {
  NODE_RESOLVE_CODES,
  resolveDouyinNodePath,
} from './douyin-node-path.js';
import {
  PREFLIGHT_CODES,
  runDouyinRuntimePreflight,
} from './douyin-runtime-preflight.js';

export const DY_WORKER_ACTIONS = Object.freeze(new Set([
  'setConsumers', 'interactionCapabilities', 'interactionPage', 'interactionCounts',
  'loginStart',
  'loginCancel',
  'loginInspect',
  'loginLogout',
  'verificationOpen',
  'recover',
  'check',
  'ack',
  'stop',
]));

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKER_PATH = path.join(PLUGIN_DIR, 'douyin-worker.js');
const DEFAULT_SDK_ENTRY = path.join(PLUGIN_DIR, 'vendor', 'douyin', 'index.js');
const START_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 5_000;
const STATUS_STATES = new Set(['online', 'offline', 'recovering', 'challenge', 'error']);
const LOGIN_STATES = new Set([
  'idle', 'pending', 'starting', 'qr', 'scanned', 'confirmed', 'online',
  'expired', 'cancelled', 'offline', 'recovering', 'challenge', 'error',
]);
const SOURCE_STATES = new Set(['live', 'cache', 'replay']);
const REASON_RE = /^(?:DY|DYI)_[A-Z0-9_]{1,64}$/;
const PUBLIC_REASON_CODES = new Set([
  'DYI_RESPONSE', 'DYI_STALE', 'DYI_API',
  ...DOUYIN_GATE_CODES,
  'DY_ACTION_INVALID',
  'DY_PAYLOAD_INVALID',
  'DY_BRIDGE_CORRUPT',
  'DY_BRIDGE_WRITE',
  'DY_BRIDGE_CAPACITY',
  'DY_CAPACITY',
  'DY_STORAGE_CAPACITY',
  'DY_IDENTITY_MISSING',
  'DY_IDENTITY_MISMATCH',
  'DY_RESTORE_QR',
  'DY_LOGIN_ERROR',
  'DY_OFFLINE',
  'DY_DISCONNECT',
  'DY_CLOSED',
  'DY_SDK_MISSING',
  'DY_SDK_IMPORT_FAILED',
  'DY_RUNTIME_UNSUPPORTED',
  'DY_CACHE_UNAVAILABLE',
  'DY_WORKER_EXIT',
  'DY_GAP_CACHE',
  'DY_GAP_SCHEMA',
  'DY_GAP_HISTORY',
  'DY_GAP_STRANGER',
  'DY_GAP_CONVERSATION',
  'DY_RECOVERY_INCOMPLETE',
]);
const ACCOUNT_RE = /^\d{1,32}$/;
const BRIDGE_RE = /^DY-[a-f0-9]{24}$/;
const VERIFICATION_KINDS = new Set(['qr-mfa', 'other']);
const VERIFICATION_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERIFICATION_PERMISSION_MS = 5 * 60_000;
const SDK_EXPORT_KEYS = Object.freeze(['createClient', 'Client', 'Account', 'MessageEvent']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptySdkExports() {
  return Object.freeze(Object.fromEntries(SDK_EXPORT_KEYS.map((key) => [key, false])));
}

function safePreflightResult(code, nodeVersion = null) {
  return Object.freeze({
    code,
    nodeVersion,
    sqliteAvailable: false,
    sdkExports: emptySdkExports(),
  });
}

function safeReason(value) {
  return typeof value === 'string' && REASON_RE.test(value)
    && PUBLIC_REASON_CODES.has(value) ? value : null;
}

function safeString(value, limit = 1024) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function safeInteger(value, min = 0) {
  return Number.isSafeInteger(value) && value >= min ? value : null;
}

function safeTimestamp(value) {
  return Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000
    ? Math.floor(value) : 0;
}

function safePngDataUrl(value) {
  if (typeof value !== 'string' || value.length > 3 * 1024 * 1024) return null;
  return /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/i.test(value) ? value : null;
}

function safeVerificationUrl(value) {
  if (typeof value !== 'string' || value.length > 2048
    || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/\?token=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1'
    || parsed.username || parsed.password || parsed.hash || parsed.pathname !== '/') {
    return null;
  }
  const port = Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535
    || String(port) !== parsed.port) return null;
  const keys = [...parsed.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'token') return null;
  if (!VERIFICATION_TOKEN_RE.test(String(parsed.searchParams.get('token') || ''))) {
    return null;
  }
  return parsed.href;
}

function sanitizeVerificationResult(value) {
  if (!isObject(value)) return null;
  const kind = VERIFICATION_KINDS.has(value.verificationKind)
    ? value.verificationKind : null;
  if (kind !== 'qr-mfa' || value.verificationAvailable !== true) return null;
  const url = safeVerificationUrl(value.url);
  if (!url) return null;
  return Object.freeze({
    verificationKind: kind,
    verificationAvailable: true,
    url,
  });
}

function safeMediaReferences(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 16).filter(isObject).map((entry) => Object.freeze({
    type: safeString(entry.type, 32),
    url: safeString(entry.url, 2048),
    title: safeString(entry.title, 512),
    name: safeString(entry.name, 256),
    itemId: safeString(entry.itemId, 128),
    workId: safeString(entry.workId, 128),
    commentId: safeString(entry.commentId, 128),
    uid: safeString(entry.uid, 128),
  }));
}

function sanitizeMessage(value) {
  if (!isObject(value)) return null;
  const bridgeId = safeString(value.bridgeId, 64);
  if (!BRIDGE_RE.test(bridgeId)) return null;
  const accountId = safeString(value.accountId, 32);
  const imAccountId = safeString(value.imAccountId, 32);
  if (!ACCOUNT_RE.test(accountId) || !ACCOUNT_RE.test(imAccountId)) return null;
  const conversationId = safeString(value.conversationId, 1024);
  const serverMessageId = safeString(value.serverMessageId, 1024);
  const clientMessageId = safeString(value.clientMessageId, 1024);
  if (!conversationId || (!serverMessageId && !clientMessageId)) return null;
  if (Number(value.conversationType) !== 1) return null;
  return Object.freeze({
    bridgeId,
    accountId,
    imAccountId,
    conversationId,
    conversationType: 1,
    inboxType: safeInteger(value.inboxType) ?? 0,
    serverMessageId,
    clientMessageId,
    sequence: safeString(value.sequence, 1024),
    senderId: safeString(value.senderId, 1024),
    senderName: safeString(value.senderName, 256),
    sentAt: safeTimestamp(value.sentAt),
    contentType: safeString(value.contentType, 32) || 'unknown',
    text: safeString(value.text, 128 * 1024),
    mediaReferences: safeMediaReferences(value.mediaReferences),
    sourceStatus: SOURCE_STATES.has(value.sourceStatus) ? value.sourceStatus : 'live',
  });
}

export function sanitizeWorkerEvent(value) {
  if (!isObject(value)) return null;
  if (value.type === 'login') {
    const login = isObject(value.login) ? value.login : {};
    const state = safeString(login.state, 32);
    if (!LOGIN_STATES.has(state)) return null;
    const event = {
      type: 'login',
      login: { state },
    };
    const expiresAt = safeTimestamp(login.expiresAt);
    if (expiresAt > 0) event.login.expiresAt = expiresAt;
    const pngDataUrl = safePngDataUrl(login.pngDataUrl);
    if (pngDataUrl) event.login.pngDataUrl = pngDataUrl;
    const errorCode = safeReason(login.errorCode);
    if (errorCode) event.login.errorCode = errorCode;
    if (VERIFICATION_KINDS.has(login.verificationKind)) {
      event.login.verificationKind = login.verificationKind;
      event.login.verificationAvailable = login.verificationAvailable === true;
    }
    const accountId = safeString(value.accountId, 32);
    const imAccountId = safeString(value.imAccountId, 32);
    if (ACCOUNT_RE.test(accountId)) event.accountId = accountId;
    if (ACCOUNT_RE.test(imAccountId)) event.imAccountId = imAccountId;
    return Object.freeze(event);
  }
  if (value.type === 'status') {
    const state = safeString(value.state, 16);
    if (!STATUS_STATES.has(state)) return null;
    const event = { type: 'status', state };
    const reasonCode = safeReason(value.reasonCode);
    if (reasonCode) event.reasonCode = reasonCode;
    const nextRetryAt = safeTimestamp(value.nextRetryAt);
    if (nextRetryAt > 0) event.nextRetryAt = nextRetryAt;
    return Object.freeze(event);
  }
  if (value.type === 'messages') {
    if (!Array.isArray(value.messages) || value.messages.length > 1000) return null;
    const messages = [];
    for (const item of value.messages) {
      const message = sanitizeMessage(item);
      if (message) messages.push(message);
    }
    if (messages.length === 0) return null;
    return Object.freeze({
      type: 'messages',
      messages: Object.freeze(messages),
      replay: value.replay === true,
      baselineOnly: value.baselineOnly === true,
    });
  }
  if (value.type === 'baseline') {
    const gap = safeReason(value.gap);
    return Object.freeze({
      type: 'baseline',
      complete: value.complete === true,
      ...(gap ? { gap } : {}),
    });
  }
  return null;
}

function clonePayload(action, payload) {
  if (action === 'setConsumers' || action.startsWith('interaction')) return validateInteractionPayload(action, payload);
  if (action === 'recover') {
    if (!isObject(payload) || !ACCOUNT_RE.test(String(payload.accountId || ''))) {
      throw Object.assign(new Error('invalid recover payload'), { code: 'DY_PAYLOAD_INVALID' });
    }
    return { accountId: String(payload.accountId) };
  }
  if (action === 'ack') {
    if (!isObject(payload) || !Array.isArray(payload.ids)
      || payload.ids.length === 0 || payload.ids.length > 500) {
      throw Object.assign(new Error('invalid ack payload'), { code: 'DY_PAYLOAD_INVALID' });
    }
    const ids = [...new Set(payload.ids.map((id) => String(id)))];
    if (ids.some((id) => !BRIDGE_RE.test(id))) {
      throw Object.assign(new Error('invalid ack payload'), { code: 'DY_PAYLOAD_INVALID' });
    }
    return { ids };
  }
  return {};
}

function mapPolicyError(error) {
  const code = String(error?.code || '');
  if (code === 'REQUEST_COOLDOWN') return 'DY_COOLDOWN';
  if (code === 'REQUEST_BUDGET') return 'DY_BUDGET';
  if (code === 'REQUEST_CANCELLED' || error?.name === 'AbortError') return 'DY_CANCELLED';
  if (code === 'REQUEST_DEADLINE') return 'DY_DEADLINE';
  if (code === 'REQUEST_POLICY_CLOSED' || code === 'REQUEST_POLICY_UNAVAILABLE') {
    return 'DY_POLICY_UNAVAILABLE';
  }
  const safe = safeGateErrorCode(error);
  return safe === 'DY_RESPONSE' && code ? 'DY_POLICY_UNAVAILABLE' : safe;
}

function requestError(code) {
  return Object.assign(new Error(code), { code });
}

export function createDouyinWorkerClient({
  dataDir,
  nodePath = '',
  nodePathResolver = resolveDouyinNodePath,
  requestPolicy,
  isActive = () => true,
  onEvent = () => {},
  now = Date.now,
  workerPath = DEFAULT_WORKER_PATH,
  sdkEntry = DEFAULT_SDK_ENTRY,
  spawnImpl = defaultSpawn,
  preflightRunner = runDouyinRuntimePreflight,
  existsSync = fs.existsSync,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  startTimeoutMs = START_TIMEOUT_MS,
  closeTimeoutMs = CLOSE_TIMEOUT_MS,
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir || !path.isAbsolute(dataDir)) {
    throw new TypeError('dataDir must be an absolute path');
  }
  if (typeof nodePath !== 'string') throw new TypeError('nodePath must be a string');
  let nodeResolution;
  try {
    nodeResolution = nodePathResolver({ configuredPath: nodePath.trim() });
  } catch {
    nodeResolution = { ok: false, code: NODE_RESOLVE_CODES.invalid };
  }
  if (!nodeResolution || nodeResolution.ok !== true
    || typeof nodeResolution.nodePath !== 'string' || !nodeResolution.nodePath) {
    nodeResolution = {
      ok: false,
      code: nodeResolution?.code === NODE_RESOLVE_CODES.invalid
        ? NODE_RESOLVE_CODES.invalid : NODE_RESOLVE_CODES.missing,
    };
  }
  const runtimeNodePath = nodeResolution.ok ? nodeResolution.nodePath : '';
  if (!requestPolicy || typeof requestPolicy.run !== 'function'
    || typeof requestPolicy.recordFailure !== 'function'
    || typeof requestPolicy.status !== 'function') {
    throw new TypeError('requestPolicy must expose run/recordFailure/status');
  }
  if (typeof spawnImpl !== 'function') throw new TypeError('spawnImpl must be a function');
  if (!path.isAbsolute(workerPath)) throw new TypeError('workerPath must be absolute');

  const clock = () => {
    const value = Number(now());
    return Number.isFinite(value) ? Math.floor(value) : Date.now();
  };
  const loginScope = `douyin-login-${createHash('sha256')
    .update(`douyin-worker-login\u0000${path.resolve(dataDir)}`)
    .digest('hex')
    .slice(0, 32)}`;
  let accountScope = null;
  let loginMode = 'login';
  let credentialVersion = null;
  let verificationPermission = null;
  let verificationAvailability = null;
  let child = null;
  let starting = null;
  let closing = false;
  let closed = false;
  let requestSequence = 0;
  const requests = new Map();
  const gateRuns = new Map();

  function currentAccountKey() {
    return accountScope || loginScope;
  }

  function active() {
    try {
      return isActive() === true;
    } catch {
      return false;
    }
  }

  function emitEvent(event) {
    if (!active()) return;
    try {
      onEvent(event);
    } catch {
      // A consumer callback must not break the worker transport.
    }
  }

  function clearVerificationPermission() {
    verificationPermission = null;
    verificationAvailability = null;
    for (const [id, entry] of [...requests]) {
      if (entry.action === 'verificationOpen') clearRequest(id, requestError('DY_CANCELLED'));
    }
    abortGateRuns('DY_CANCELLED', true);
  }

  function verificationPermissionActive() {
    if (!verificationPermission) return false;
    if (verificationPermission.expiresAt <= clock()) {
      clearVerificationPermission();
      return false;
    }
    return verificationPermission.kind === 'qr-mfa';
  }

  function grantVerificationPermission(scope) {
    if (!scope || scope !== verificationAvailability || scope.child !== child
      || scope.expiresAt <= clock() || loginMode !== 'login') return false;
    if (verificationPermission?.scope === scope) return true;
    verificationPermission = Object.freeze({
      kind: 'qr-mfa',
      scope,
      expiresAt: scope.expiresAt,
    });
    return true;
  }

  function send(message) {
    if (!child || typeof child.send !== 'function') return false;
    try {
      child.send(message);
      return true;
    } catch {
      return false;
    }
  }

  function clearRequest(id, error) {
    const entry = requests.get(id);
    if (!entry) return;
    requests.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (error) entry.reject(error);
  }

  function finishGate(runId) {
    const entry = gateRuns.get(runId);
    if (!entry) return;
    gateRuns.delete(runId);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.policySignal && entry.onPolicyAbort) {
      entry.policySignal.removeEventListener('abort', entry.onPolicyAbort);
    }
  }

  function deliverGateOutcome(entry, message) {
    if (!entry.rejectOutcome) {
      entry.pendingOutcome = message;
      return;
    }
    const rejectOutcome = entry.rejectOutcome;
    entry.rejectOutcome = null;
    entry.resolveOutcome = null;
    if (message.ok === true) {
      rejectOutcome.resolve({
        status: safeInteger(message.status) ?? 0,
        retryAfterMs: safeInteger(message.retryAfterMs) ?? 0,
      });
    } else {
      rejectOutcome.reject(new DouyinRequestError(
        typeof message.errorCode === 'string' ? message.errorCode : 'DY_RESPONSE',
        {
          status: safeInteger(message.status) ?? 0,
          retryAfterMs: safeInteger(message.retryAfterMs) ?? 0,
        },
      ));
    }
  }

  function abortGateRuns(code = 'DY_CANCELLED', verificationOnly = false) {
    const error = new DouyinRequestError(code);
    for (const entry of [...gateRuns.values()]) {
      if (verificationOnly && !entry.verificationPermission) continue;
      try {
        entry.controller.abort(error);
      } catch {
        // A task that already settled is safe to ignore.
      }
      if (entry.permitSent) {
        send({ type: 'gate:abort', runId: entry.runId, errorCode: code });
      }
      if (entry.rejectOutcome) {
        const reject = entry.rejectOutcome.reject;
        entry.rejectOutcome = null;
        entry.resolveOutcome = null;
        reject(error);
      }
      finishGate(entry.runId);
    }
  }

  function handleGateRun(message) {
    const runId = safeString(message.runId, 64);
    if (!runId || gateRuns.has(runId)) {
      if (runId) send({ type: 'gate:deny', runId, errorCode: 'DY_GATE_CONFIG' });
      return;
    }
    if (!active() || closing || closed) {
      send({ type: 'gate:deny', runId, errorCode: 'DY_CANCELLED' });
      return;
    }
    let descriptor;
    try {
      descriptor = validateDouyinGateRequest(message.request, {
        now: clock,
        restoreOnly: loginMode === 'restore',
        verificationAllowed: verificationPermissionActive(),
      });
    } catch (error) {
      const code = safeGateErrorCode(error);
      send({ type: 'gate:deny', runId, errorCode: code });
      return;
    }

    const entry = {
      runId,
      verificationPermission: descriptor.verification ? verificationPermission : null,
      controller: new AbortController(),
      permitSent: false,
      rejectOutcome: null,
      resolveOutcome: null,
      pendingOutcome: null,
      policySignal: null,
      onPolicyAbort: null,
      timer: null,
    };
    gateRuns.set(runId, entry);
    entry.timer = setTimeout(() => {
      if (!gateRuns.has(runId)) return;
      send({ type: 'gate:abort', runId, errorCode: 'DY_DEADLINE' });
      try {
        entry.controller.abort(new DouyinRequestError('DY_DEADLINE'));
      } catch {
        // The policy slot is already closing.
      }
      if (entry.rejectOutcome) {
        const reject = entry.rejectOutcome.reject;
        entry.rejectOutcome = null;
        entry.resolveOutcome = null;
        reject(new DouyinRequestError('DY_DEADLINE'));
      }
      finishGate(runId);
    }, Math.max(1, descriptor.expiresAt - clock() + 5_000));
    entry.timer.unref?.();

    const input = {
      providerId: 'douyin',
      accountKey: currentAccountKey(),
      requestKey: descriptor.requestKey,
      kind: descriptor.kind,
      signal: entry.controller.signal,
      expiresAt: descriptor.verification
        ? Math.min(descriptor.expiresAt, entry.verificationPermission.expiresAt)
        : descriptor.expiresAt,
    };
    const descriptorCredential = loginMode === 'restore' && descriptor.credentialVersion
      ? descriptor.credentialVersion : null;
    const effectiveCredential = descriptorCredential || credentialVersion;
    if (effectiveCredential) input.credentialVersion = effectiveCredential;
    if (descriptor.workflowId) input.workflowId = descriptor.workflowId;

    requestPolicy.run(input, async (policySignal) => {
      if (entry.controller.signal.aborted) throw new DouyinRequestError('DY_CANCELLED');
      if (descriptor.verification && (!verificationPermissionActive()
        || entry.verificationPermission !== verificationPermission || loginMode !== 'login')) {
        throw new DouyinRequestError('DY_CANCELLED');
      }
      entry.permitSent = true;
      entry.policySignal = policySignal;
      if (!send({ type: 'gate:permit', runId })) {
        throw new DouyinRequestError('DY_WORKER_EXIT');
      }
      const outcome = await new Promise((resolve, reject) => {
        entry.resolveOutcome = resolve;
        entry.rejectOutcome = { resolve, reject };
        entry.onPolicyAbort = () => {
          const error = new DouyinRequestError('DY_CANCELLED');
          send({ type: 'gate:abort', runId, errorCode: error.code });
          reject(error);
        };
        if (policySignal?.aborted) {
          entry.onPolicyAbort();
        } else {
          policySignal?.addEventListener('abort', entry.onPolicyAbort, { once: true });
        }
        if (entry.pendingOutcome) {
          const pending = entry.pendingOutcome;
          entry.pendingOutcome = null;
          deliverGateOutcome(entry, pending);
        }
      });
      return outcome;
    }).then((value) => {
      send({
        type: 'gate:result',
        runId,
        ok: true,
        status: safeInteger(value?.status) ?? 0,
      });
      finishGate(runId);
    }).catch((error) => {
      const code = mapPolicyError(error);
      const message = entry.permitSent
        ? { type: 'gate:result', runId, ok: false, errorCode: code }
        : { type: 'gate:deny', runId, errorCode: code };
      send(message);
      finishGate(runId);
    });
  }

  function handleGateOutcome(message) {
    const entry = gateRuns.get(message.runId);
    if (!entry) return;
    deliverGateOutcome(entry, message);
  }

  function onChildMessage(message) {
    if (!isObject(message)) return;
    if (message.type === 'ready') {
      const pending = starting;
      if (!pending) return;
      if (message.ok === false) {
        pending.reject(requestError(safeReason(message.errorCode) || 'DY_RUNTIME_UNSUPPORTED'));
      } else {
        pending.resolve();
      }
      return;
    }
    if (message.type === 'event') {
      const rawEvent = isObject(message.event) ? message.event : null;
      const event = sanitizeWorkerEvent(rawEvent);
      if (!event) return;
      if (event.type === 'login') {
        const terminal = ['online', 'success', 'valid', 'cancelled', 'expired',
          'missing', 'invalid'].includes(event.login.state);
        if (terminal) {
          clearVerificationPermission();
        } else if (event.login.verificationKind === 'qr-mfa') {
          if (event.login.verificationAvailable === true) {
            if (!verificationAvailability && loginMode === 'login') {
              const expiresAt = safeTimestamp(event.login.expiresAt)
                || clock() + VERIFICATION_PERMISSION_MS;
              verificationAvailability = Object.freeze({
                child,
                expiresAt: Math.min(expiresAt, clock() + VERIFICATION_PERMISSION_MS),
              });
            }
          } else {
            clearVerificationPermission();
          }
        } else if (event.login.verificationKind === 'other') {
          clearVerificationPermission();
        } else if (event.login.state === 'error'
          && event.login.errorCode === 'DY_CHALLENGE') {
          clearVerificationPermission();
        }
      }
      if (event.type === 'login' && event.login.state === 'online'
        && ACCOUNT_RE.test(event.accountId || '')) {
        accountScope = `douyin:${event.accountId}`;
        const trusted = typeof rawEvent?.credentialVersion === 'string'
          && /^[a-f0-9]{64}$/i.test(rawEvent.credentialVersion)
          ? rawEvent.credentialVersion.toLowerCase()
          : null;
        credentialVersion = trusted;
      }
      emitEvent(event);
      return;
    }
    if (message.type === 'gate:run') {
      handleGateRun(message);
      return;
    }
    if (message.type === 'gate:permit' || message.type === 'gate:deny'
      || message.type === 'gate:abort' || message.type === 'gate:result') {
      // These are worker-bound; ignore accidental echoes on the parent side.
      return;
    }
    if (message.type === 'gate:outcome') {
      handleGateOutcome(message);
      return;
    }
    if (message.type === 'reply') {
      const id = safeString(message.id, 64);
      const entry = requests.get(id);
      if (!entry) return;
      requests.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.action === 'verificationOpen') {
        if (entry.verificationScope !== verificationAvailability
          || !verificationAvailability || verificationAvailability.expiresAt <= clock()
          || closing || closed || !active()) {
          entry.reject(requestError('DY_CANCELLED'));
          return;
        }
        if (message.ok !== true) {
          clearVerificationPermission();
          entry.reject(requestError(safeReason(message.error?.code) || 'DY_CHALLENGE'));
          return;
        }
        const verification = sanitizeVerificationResult(message.value);
        if (!verification || !grantVerificationPermission(entry.verificationScope)) {
          clearVerificationPermission();
          entry.reject(requestError('DY_CHALLENGE'));
          return;
        }
        entry.resolve(verification);
        return;
      }
      if (message.ok === true && isObject(message.value)) {
        if (entry.action === 'setConsumers' || entry.action.startsWith('interaction')) {
          try {
            if (entry.action !== 'interactionCapabilities' && entry.action !== 'setConsumers'
              && (entry.accountKey !== currentAccountKey() || entry.credentialVersion !== credentialVersion)) throw requestError('DY_CANCELLED');
            entry.resolve(validateInteractionResponse(entry.action, message.value, entry.payload));
          } catch (error) { entry.reject(requestError(error?.code === 'DYI_STALE' ? 'DY_CANCELLED' : 'DY_RESPONSE')); }
          return;
        }
        const complete = message.value.recovery?.complete === true
          || message.value.replay?.complete === true;
        if (complete && (entry.action === 'recover' || entry.action === 'check')
          && typeof requestPolicy.recordSyncSuccess === 'function') {
          Promise.resolve().then(() => requestPolicy.recordSyncSuccess({
            providerId: 'douyin',
            accountKey: entry.accountKey,
            ...(entry.credentialVersion ? { credentialVersion: entry.credentialVersion } : {}),
            workflowId: entry.workflowId,
          })).catch(() => {});
        }
        entry.resolve(message.value);
      } else {
        entry.reject(requestError(safeReason(message.error?.code) || 'DY_RESPONSE'));
      }
      return;
    }
    if (message.type === 'shutdown:done') {
      // close() observes child exit; this acknowledgement is informational.
    }
  }

  function onChildExit(code) {
    const old = child;
    child = null;
    clearVerificationPermission();
    if (starting) {
      const pending = starting;
      starting = null;
      pending.reject(requestError('DY_WORKER_EXIT'));
    }
    for (const id of [...requests.keys()]) clearRequest(id, requestError('DY_WORKER_EXIT'));
    abortGateRuns('DY_WORKER_EXIT');
    if (!closing && !closed && old) {
      emitEvent({ type: 'status', state: 'offline', reasonCode: 'DY_WORKER_EXIT' });
    }
    void code;
  }

  function ensureWorker() {
    if (child) return Promise.resolve();
    if (starting) return starting.promise;
    if (closing || closed) return Promise.reject(requestError('DY_CLOSED'));
    if (!runtimeNodePath) return Promise.reject(requestError(nodeResolution.code));
    let resolveStart;
    let rejectStart;
    const promise = new Promise((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    const state = { promise, resolve: resolveStart, reject: rejectStart, timer: null };
    starting = state;
    state.timer = setTimeout(() => {
      if (starting !== state) return;
      starting = null;
      try {
        child?.kill?.();
      } catch {
        // It is still the worker we own.
      }
      state.reject(requestError('DY_TIMEOUT'));
    }, Math.max(1, startTimeoutMs));
    state.timer.unref?.();

    let spawned;
    try {
      spawned = spawnImpl(runtimeNodePath, [workerPath], {
        cwd: PLUGIN_DIR,
        windowsHide: true,
        shell: false,
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: {
          PATH: process.env.PATH,
          PATHEXT: process.env.PATHEXT,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
        },
      });
    } catch {
      starting = null;
      clearTimeout(state.timer);
      state.reject(requestError('DY_SPAWN_FAILED'));
      return promise;
    }
    child = spawned;
    if (child?.stdout?.resume) child.stdout.resume();
    if (child?.stderr?.resume) child.stderr.resume();
    child?.on?.('message', onChildMessage);
    child?.on?.('exit', onChildExit);
    child?.on?.('error', () => onChildExit(1));
    const initialized = send({ type: 'init', dataDir });
    if (!initialized) {
      starting = null;
      clearTimeout(state.timer);
      state.reject(requestError('DY_WORKER_EXIT'));
      return promise;
    }
    promise.finally(() => {
      if (starting === state) starting = null;
      clearTimeout(state.timer);
    }).catch(() => {});
    return promise;
  }

  async function preflight() {
    if (!runtimeNodePath) {
      return safePreflightResult(
        nodeResolution.code === NODE_RESOLVE_CODES.invalid
          ? PREFLIGHT_CODES.nodePathInvalid : PREFLIGHT_CODES.nodePathMissing,
        null,
      );
    }
    if (!existsSync(sdkEntry)) {
      return safePreflightResult(PREFLIGHT_CODES.sdkMissing, null);
    }
    return preflightRunner({ sdkEntry, nodePath: runtimeNodePath });
  }

  async function request(action, payload = {}) {
    if (!DY_WORKER_ACTIONS.has(action)) {
      throw requestError('DY_ACTION_INVALID');
    }
    if (closing || closed) throw requestError('DY_CLOSED');
    const safePayload = clonePayload(action, payload);
    const verificationScope = action === 'verificationOpen' ? verificationAvailability : null;
    if (action === 'verificationOpen' && (!verificationScope
      || verificationScope.expiresAt <= clock() || loginMode !== 'login')) {
      throw requestError('DY_CHALLENGE');
    }
    if (action === 'loginStart') {
      accountScope = null;
      credentialVersion = null;
      loginMode = 'login';
      clearVerificationPermission();
    } else if (action === 'recover') {
      accountScope = `douyin:${safePayload.accountId}`;
      credentialVersion = null;
      loginMode = 'restore';
      clearVerificationPermission();
    } else if (action === 'loginLogout') {
      accountScope = null;
      credentialVersion = null;
      loginMode = 'login';
      clearVerificationPermission();
    } else if (action === 'stop') {
      accountScope = null;
      credentialVersion = null;
      loginMode = 'login';
      clearVerificationPermission();
    } else if (action === 'loginCancel') {
      clearVerificationPermission();
    }
    if (action === 'loginStart' || action === 'recover' || action === 'loginCancel'
      || action === 'stop' || action === 'loginLogout') {
      abortGateRuns('DY_CANCELLED');
    }
    await ensureWorker();
    if (!child) throw requestError('DY_WORKER_EXIT');
    if (action === 'verificationOpen' && (verificationScope !== verificationAvailability
      || verificationScope.child !== child || verificationScope.expiresAt <= clock())) {
      throw requestError('DY_CANCELLED');
    }
    const id = `req-${++requestSequence}`;
    const workflowId = `dy-wf-${randomUUID()}`;
    const requestAccountKey = currentAccountKey();
    const requestCredentialVersion = credentialVersion;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(id);
        reject(requestError('DY_TIMEOUT'));
      }, Math.max(1, requestTimeoutMs));
      timer.unref?.();
      requests.set(id, {
        payload: safePayload,
        resolve,
        reject,
        timer,
        action,
        verificationScope,
        workflowId,
        accountKey: requestAccountKey,
        credentialVersion: requestCredentialVersion,
      });
      if (!send({ type: 'request', id, action, payload: safePayload, workflowId })) {
        clearRequest(id, requestError('DY_WORKER_EXIT'));
      }
    });
  }

  async function close() {
    if (closed) return;
    closing = true;
    clearVerificationPermission();
    abortGateRuns('DY_CLOSED');
    for (const id of [...requests.keys()]) clearRequest(id, requestError('DY_CLOSED'));
    if (starting) {
      const pending = starting;
      starting = null;
      pending.reject(requestError('DY_CLOSED'));
    }
    const target = child;
    if (!target) {
      closed = true;
      closing = false;
      return;
    }
    send({ type: 'shutdown' });
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          target.kill?.();
        } catch {
          // Only the owned worker is signalled.
        }
        finish();
      }, Math.max(1, closeTimeoutMs));
      timer.unref?.();
      target.once?.('exit', finish);
      target.once?.('close', finish);
      if (!target.once) finish();
    });
    if (child === target) child = null;
    closed = true;
    closing = false;
  }

  return Object.freeze({
    preflight,
    request,
    close,
    get accountRef() {
      return currentAccountKey();
    },
  });
}

export default createDouyinWorkerClient;
