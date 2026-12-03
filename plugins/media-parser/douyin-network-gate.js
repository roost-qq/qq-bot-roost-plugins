/**
 * Fixed-purpose network gate for the isolated Douyin worker.
 *
 * The worker never owns a request coordinator. Every HTTP dispatch and
 * WebSocket handshake is described to the parent process, which validates the
 * fixed host/path/method and holds the shared request-policy slot for the real
 * dispatch. WebSocket business writes are guarded locally and only heartbeat,
 * inbound acknowledgement and protocol cursor control frames are allowed.
 *
 * This module deliberately has no static dependency on the vendored SDK so the
 * main plugin can import the validators on Node 20 without loading vendor code.
 */

import { createHash } from 'node:crypto';
import { NOTICE_PATH, NOTICE_COUNT_PATH, noticeQueryFromUrl, validateNoticeQuery } from './douyin-interaction-contract.js';

export const DY_PROVIDER_ID = 'douyin';
export const DY_HTTP_TIMEOUT_MS = 30_000;
export const DY_MAX_HTTP_BYTES = 8 * 1024 * 1024;
export const DY_MAX_WS_SEND_BYTES = 2 * 1024 * 1024;
export const DY_WS_HOST = 'frontier100-normal.zijieapi.com';
export const DY_WS_PATH = '/ws/v2';

const DESKTOP_PATHS = Object.freeze(new Set([
  NOTICE_PATH,
  NOTICE_COUNT_PATH,
  '/ttwid/check/',
  '/passport/web/get_qrcode/',
  '/passport/web/check_qrconnect/',
  '/passport/safe/pack_verify_ways_data/',
  '/passport/ticket_guard/get_client_cert/',
  '/passport/account/info/v2/',
  '/passport/token/beat/web/',
  '/aweme/v1/web/user/profile/self/',
  '/service/settings/v3/',
  '/service/2/desktop/device_register/',
  '/service/2/app_alert/',
]));

export const DY_VERIFICATION_PATHS = Object.freeze(new Set([
  '/passport/web/send_code/',
  '/passport/web/validate_code/',
]));

const IM_PATHS = Object.freeze(new Set([
  '/v1/conversation/list',
  '/v2/message/get_by_user_init',
  '/v1/message/get_by_conversation',
  '/v1/message/get_recent_stranger_message',
  '/v1/stranger/get_messages',
  '/v1/stranger/get_unread_count',
  '/v1/conversation/get_info',
  '/v2/conversation/get_info',
  '/v1/conversation/participants_list',
  '/v1/conversation/get_audit_list',
  '/v1/conversation/get_audit_unread',
  '/v1/conversation/batch_get_conversation_participants_readindex',
  '/v3/conversation/get_read_index',
  '/v3/conversation/get_min_index',
]));

export const DY_HTTP_HOSTS = Object.freeze(new Map([
  ['imdesktop.douyin.com', DESKTOP_PATHS],
  ['imapi3-normal.zijieapi.com', IM_PATHS],
]));

export const DY_READ_OPERATIONS = Object.freeze(new Map([
  [203, ['/v2/message/get_by_user_init', 'messagesPerUserInitV2Body']],
  [301, ['/v1/message/get_by_conversation', 'messagesInConversationBody']],
  [605, ['/v1/conversation/participants_list', 'conversationParticipantsBody']],
  [608, ['/v2/conversation/get_info', 'getConversationInfoV2Body']],
  [1002, ['/v1/stranger/get_messages', 'getStrangerMessagesBody']],
  [1008, ['/v1/stranger/get_unread_count', 'getStrangerUnreadCountBody']],
  [2000, ['/v3/conversation/get_read_index', 'participantsReadIndexBody']],
  [2001, ['/v3/conversation/get_min_index', 'participantsMinIndexBody']],
  [2006, ['/v1/conversation/list', 'getConversationListBody']],
  [2027, ['/v1/conversation/get_audit_list', 'getConversationAuditListBody']],
  [2028, ['/v1/conversation/get_audit_unread', 'getConversationAuditUnreadBody']],
  [2038, ['/v1/conversation/batch_get_conversation_participants_readindex', 'batchGetConversationParticipantsReadindex']],
  [2047, ['/v1/message/get_recent_stranger_message', 'getRecentStrangerMessage']],
]));

export const DY_RESTORE_DENIED_PATHS = Object.freeze(new Set([
  '/passport/web/get_qrcode/',
  '/passport/web/check_qrconnect/',
]));

export const DOUYIN_GATE_CODES = Object.freeze(new Set([
  'DY_GATE_NOT_INSTALLED',
  'DY_GATE_CONFIG',
  'DY_URL_REJECTED',
  'DY_HOST_REJECTED',
  'DY_PATH_REJECTED',
  'DY_METHOD_REJECTED',
  'DY_BUSINESS_BLOCKED',
  'DY_WS_URL_REJECTED',
  'DY_WS_SEND_BLOCKED',
  'DY_POLICY_PAUSED',
  'DY_POLICY_UNAVAILABLE',
  'DY_COOLDOWN',
  'DY_BUDGET',
  'DY_DEADLINE',
  'DY_CANCELLED',
  'DY_RATE_LIMIT',
  'DY_AUTH',
  'DY_CHALLENGE',
  'DY_TIMEOUT',
  'DY_NETWORK',
  'DY_HTTP',
  'DY_RESPONSE',
]));

const SAFE_TEXT = Object.freeze({
  DY_GATE_NOT_INSTALLED: '抖音安全网关尚未安装，请求已停止。',
  DY_GATE_CONFIG: '抖音安全网关配置无效。',
  DY_URL_REJECTED: '请求地址不是允许的 HTTPS 地址，已停止。',
  DY_HOST_REJECTED: '请求主机不在固定允许列表内，已停止。',
  DY_PATH_REJECTED: '请求路径不在固定允许列表内，已停止。',
  DY_METHOD_REJECTED: '请求方法不在允许列表内，已停止。',
  DY_BUSINESS_BLOCKED: '检测到未授权的业务写命令，已停止。',
  DY_WS_URL_REJECTED: 'WebSocket 建连地址不在固定允许列表内，已停止。',
  DY_WS_SEND_BLOCKED: 'WebSocket 发送不在白名单内，已停止。',
  DY_POLICY_PAUSED: '请求调度处于暂停状态，已停止。',
  DY_POLICY_UNAVAILABLE: '请求调度状态不可用，已安全暂停。',
  DY_COOLDOWN: '请求仍在冷却，尚未访问平台。',
  DY_BUDGET: '本轮请求预算已用完，稍后继续。',
  DY_DEADLINE: '请求已超过允许时限，未发送。',
  DY_CANCELLED: '请求已被取消。',
  DY_RATE_LIMIT: '平台限流，已记录冷却。',
  DY_AUTH: '认证被拒绝，已暂停账号范围。',
  DY_CHALLENGE: '平台要求安全验证，已暂停。',
  DY_TIMEOUT: '请求超时，已记录。',
  DY_NETWORK: '请求网络失败，已记录。',
  DY_HTTP: '平台 HTTP 失败，已记录。',
  DY_RESPONSE: '平台响应被拒绝，已记录。',
});

export class DouyinRequestError extends Error {
  constructor(code, options = {}) {
    const safe = DOUYIN_GATE_CODES.has(code) ? code : 'DY_RESPONSE';
    super(SAFE_TEXT[safe]);
    this.name = 'DouyinRequestError';
    this.code = safe;
    this.status = Number.isFinite(options.status) ? options.status : 0;
    this.retryAfterMs = Number.isFinite(options.retryAfterMs)
      ? Math.max(0, options.retryAfterMs) : 0;
  }
}

export function safeGateErrorCode(error) {
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const code = String(current?.code || '');
    if (DOUYIN_GATE_CODES.has(code)) return code;
    if (current?.name === 'TimeoutError') return 'DY_TIMEOUT';
    if (current?.name === 'AbortError') return 'DY_CANCELLED';
    current = current?.cause;
  }
  return 'DY_RESPONSE';
}

function asUrl(input) {
  if (input instanceof URL) return new URL(input.toString());
  if (typeof input === 'string') return new URL(input);
  if (input && typeof input === 'object' && typeof input.url === 'string') {
    return new URL(input.url);
  }
  throw new DouyinRequestError('DY_URL_REJECTED');
}

function assertHttpTarget(input, { restoreOnly = false, verificationAllowed = false } = {}) {
  let target;
  try {
    target = asUrl(input);
  } catch (error) {
    if (error instanceof DouyinRequestError) throw error;
    throw new DouyinRequestError('DY_URL_REJECTED');
  }
  if (target.protocol !== 'https:' || target.username || target.password) {
    throw new DouyinRequestError('DY_URL_REJECTED');
  }
  if (target.port && target.port !== '443') {
    throw new DouyinRequestError('DY_URL_REJECTED');
  }
  const paths = DY_HTTP_HOSTS.get(target.hostname);
  if (!paths) throw new DouyinRequestError('DY_HOST_REJECTED');
  const verificationPath = DY_VERIFICATION_PATHS.has(target.pathname);
  if (verificationPath) {
    if (target.hostname !== 'imdesktop.douyin.com' || !verificationAllowed || restoreOnly) {
      throw new DouyinRequestError('DY_PATH_REJECTED');
    }
  } else if (!paths.has(target.pathname)) {
    throw new DouyinRequestError('DY_PATH_REJECTED');
  }
  if (restoreOnly && DY_RESTORE_DENIED_PATHS.has(target.pathname)) {
    throw new DouyinRequestError('DY_PATH_REJECTED');
  }
  return target;
}

function assertWsTarget(input) {
  let target;
  try {
    target = asUrl(input);
  } catch (error) {
    if (error instanceof DouyinRequestError) throw error;
    throw new DouyinRequestError('DY_WS_URL_REJECTED');
  }
  if (target.protocol !== 'wss:' || target.username || target.password
    || target.hostname !== DY_WS_HOST || target.pathname !== DY_WS_PATH
    || (target.port && target.port !== '443')) {
    throw new DouyinRequestError('DY_WS_URL_REJECTED');
  }
  return target;
}

function isBinarySend(data) {
  return (Buffer.isBuffer(data) || data instanceof Uint8Array)
    && data.byteLength > 0 && data.byteLength <= DY_MAX_WS_SEND_BYTES;
}

async function assertHttpOptions(target, init, meta, codec) {
  const method = String(init?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new DouyinRequestError('DY_METHOD_REJECTED');
  }
  if ([NOTICE_PATH, NOTICE_COUNT_PATH].includes(target.pathname)) {
    if (method !== 'GET' || init.body !== undefined && init.body !== null) throw new DouyinRequestError('DY_METHOD_REJECTED');
    try { noticeQueryFromUrl(target); } catch { throw new DouyinRequestError('DY_BUSINESS_BLOCKED'); }
  }
  if (DY_VERIFICATION_PATHS.has(target.pathname) && method !== 'POST') {
    throw new DouyinRequestError('DY_METHOD_REJECTED');
  }
  if (target.hostname === 'imapi3-normal.zijieapi.com') {
    const operation = DY_READ_OPERATIONS.get(meta?.cmd);
    if (method !== 'POST' || !operation || operation[0] !== target.pathname
      || meta.endpoint !== target.pathname || !isBinarySend(init.body)) {
      throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
    }
    if (!codec || typeof codec.decodeRequestRaw !== 'function') {
      throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
    }
    let decoded;
    try {
      decoded = await codec.decodeRequestRaw(init.body);
    } catch {
      throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
    }
    const body = decoded?.body;
    if (decoded?.cmd !== meta.cmd || !body || Object.keys(body).length !== 1
      || !Object.hasOwn(body, operation[1])
      || body[operation[1]]?.resetUnreadCount === true) {
      throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
    }
  } else if (meta?.cmd !== undefined) {
    throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
  }
  return method;
}

function requestKind(hostname, pathname) {
  return hostname === 'imapi3-normal.zijieapi.com'
    || [NOTICE_PATH, NOTICE_COUNT_PATH].includes(pathname) ? 'data' : 'control';
}

function requestHash(method, host, pathname) {
  return createHash('sha256')
    .update(`${method}\n${host}\n${pathname}`)
    .digest('hex')
    .slice(0, 24);
}

function parseRetryAfterMs(headers) {
  const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : '';
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : 0;
  }
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function comboSignal(...signals) {
  const active = signals.filter(Boolean);
  if (active.length === 0) return new AbortController().signal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(active);
  const controller = new AbortController();
  const abort = () => controller.abort(active.find((signal) => signal.aborted)?.reason);
  for (const signal of active) {
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

async function abortable(promise, signal) {
  signal.throwIfAborted();
  let onAbort;
  const cancelled = new Promise((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function readBody(response, signal) {
  if (!response?.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const result = await abortable(reader.read(), signal);
      if (result.done) break;
      length += result.value.byteLength;
      if (length > DY_MAX_HTTP_BYTES) throw new DouyinRequestError('DY_RESPONSE');
      chunks.push(result.value);
    }
    return Buffer.concat(chunks, length);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function hexRef(value) {
  return typeof value === 'string' && /^[a-f0-9]{32,64}$/i.test(value) ? value : null;
}

/**
 * Validate an IPC request descriptor before the parent hands it to policy.run.
 * Query strings, bodies, credentials and arbitrary URLs are never accepted.
 */
export function validateDouyinGateRequest(descriptor, {
  now = Date.now,
  restoreOnly = false,
  verificationAllowed = false,
} = {}) {
  if (!isObject(descriptor)) throw new DouyinRequestError('DY_GATE_CONFIG');
  const requestKey = typeof descriptor.requestKey === 'string' ? descriptor.requestKey : '';
  if (!/^dy-(?:ws-)?[a-z0-9-]{1,96}$/.test(requestKey)) {
    throw new DouyinRequestError('DY_GATE_CONFIG');
  }
  const expiresAt = Number(descriptor.expiresAt);
  const current = Number(typeof now === 'function' ? now() : now);
  if (!Number.isFinite(expiresAt) || expiresAt <= current || expiresAt > current + 120_000) {
    throw new DouyinRequestError('DY_DEADLINE');
  }
  const credentialVersion = descriptor.credentialVersion === undefined
    ? null : hexRef(descriptor.credentialVersion);
  if (descriptor.credentialVersion !== undefined && credentialVersion === null) {
    throw new DouyinRequestError('DY_GATE_CONFIG');
  }
  const workflowId = descriptor.workflowId === undefined || descriptor.workflowId === null
    ? null : String(descriptor.workflowId);
  if (workflowId !== null && !/^[A-Za-z0-9._:-]{1,128}$/.test(workflowId)) {
    throw new DouyinRequestError('DY_GATE_CONFIG');
  }

  if (descriptor.transport === 'ws') {
    if (descriptor.protocol !== 'wss:' || descriptor.host !== DY_WS_HOST
      || descriptor.pathname !== DY_WS_PATH
      || (descriptor.port && descriptor.port !== '443')) {
      throw new DouyinRequestError('DY_WS_URL_REJECTED');
    }
    return Object.freeze({
      transport: 'ws',
      kind: 'control',
      host: DY_WS_HOST,
      pathname: DY_WS_PATH,
      method: 'GET',
      requestKey,
      expiresAt: Math.floor(expiresAt),
      credentialVersion,
      workflowId,
    });
  }

  if (descriptor.transport !== 'http' || descriptor.protocol !== 'https:') {
    throw new DouyinRequestError('DY_URL_REJECTED');
  }
  const host = String(descriptor.host || '');
  const pathname = String(descriptor.pathname || '');
  const paths = DY_HTTP_HOSTS.get(host);
  if (!paths) throw new DouyinRequestError('DY_HOST_REJECTED');
  const verification = DY_VERIFICATION_PATHS.has(pathname);
  if (verification) {
    if (host !== 'imdesktop.douyin.com' || !verificationAllowed
      || restoreOnly || descriptor.verification !== true) {
      throw new DouyinRequestError('DY_PATH_REJECTED');
    }
  } else if (!paths.has(pathname)) {
    throw new DouyinRequestError('DY_PATH_REJECTED');
  } else if (descriptor.verification === true) {
    throw new DouyinRequestError('DY_PATH_REJECTED');
  }
  if (restoreOnly && DY_RESTORE_DENIED_PATHS.has(pathname)) {
    throw new DouyinRequestError('DY_PATH_REJECTED');
  }
  const method = String(descriptor.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new DouyinRequestError('DY_METHOD_REJECTED');
  }
  const isNotice = [NOTICE_PATH, NOTICE_COUNT_PATH].includes(pathname);
  if (isNotice) {
    if (host !== 'imdesktop.douyin.com' || method !== 'GET' || descriptor.binary === true) throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
    try { validateNoticeQuery(pathname, descriptor.notice); } catch { throw new DouyinRequestError('DY_BUSINESS_BLOCKED'); }
  } else if (descriptor.notice !== undefined) throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
  if (verification && method !== 'POST') {
    throw new DouyinRequestError('DY_METHOD_REJECTED');
  }
  if (descriptor.port && descriptor.port !== '443') {
    throw new DouyinRequestError('DY_URL_REJECTED');
  }
  const meta = descriptor.meta === undefined || descriptor.meta === null ? null : descriptor.meta;
  if (host === 'imapi3-normal.zijieapi.com') {
    const operation = meta && DY_READ_OPERATIONS.get(meta.cmd);
    if (method !== 'POST' || !operation || operation[0] !== pathname
      || meta.endpoint !== pathname || descriptor.binary !== true) {
      throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
    }
  } else if (meta !== null) {
    throw new DouyinRequestError('DY_BUSINESS_BLOCKED');
  }
  return Object.freeze({
    transport: 'http',
    kind: requestKind(host, pathname),
    host,
    pathname,
    method,
    cmd: meta ? meta.cmd : null,
    endpoint: meta ? meta.endpoint : null,
    binary: descriptor.binary === true,
    verification,
    requestKey,
    expiresAt: Math.floor(expiresAt),
    credentialVersion,
    workflowId,
    ...(isNotice ? { notice: descriptor.notice } : {}),
  });
}

/**
 * Create the worker-side gate. `coordinate.run(descriptor, task)` must span the
 * real dispatch through the parent request policy and resolve with task.value.
 */
export function createDouyinNetworkGate({
  coordinate,
  codec = null,
  frame = null,
  cursors = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = DY_HTTP_TIMEOUT_MS,
  restoreOnly = false,
  getCredentialVersion = () => null,
  getWorkflowId = () => null,
  getVerificationAllowed = () => false,
  signal: stopSignal = null,
} = {}) {
  if (!coordinate || typeof coordinate.run !== 'function') {
    throw new DouyinRequestError('DY_GATE_CONFIG');
  }
  if (typeof fetchImpl !== 'function') throw new DouyinRequestError('DY_GATE_CONFIG');
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(Math.floor(timeoutMs), 60_000) : DY_HTTP_TIMEOUT_MS;
  let sequence = 0;

  function descriptorBase(target, method, requestKey) {
    return {
      protocol: target.protocol,
      port: target.port || '',
      method,
      requestKey,
      expiresAt: Math.floor(now()) + budget,
      credentialVersion: getCredentialVersion() || undefined,
      workflowId: getWorkflowId() || undefined,
    };
  }

  async function fetchGated(input, init = {}, meta = {}) {
    let target;
    let method;
    try {
      const verificationAllowed = getVerificationAllowed() === true;
      target = assertHttpTarget(input, { restoreOnly, verificationAllowed });
      method = await assertHttpOptions(target, init, meta, codec);
    } catch (error) {
      throw error instanceof DouyinRequestError ? error : new DouyinRequestError('DY_RESPONSE');
    }
    const descriptor = Object.freeze({
      ...descriptorBase(target, method, `dy-${++sequence}-${requestHash(method, target.hostname, target.pathname
        + ([NOTICE_PATH, NOTICE_COUNT_PATH].includes(target.pathname) ? JSON.stringify(noticeQueryFromUrl(target)) : ''))}`),
      transport: 'http',
      host: target.hostname,
      pathname: target.pathname,
      ...(DY_VERIFICATION_PATHS.has(target.pathname) ? { verification: true } : {}),
      meta: meta?.cmd === undefined ? undefined : { cmd: meta.cmd, endpoint: meta.endpoint },
      binary: isBinarySend(init.body),
      ...([NOTICE_PATH, NOTICE_COUNT_PATH].includes(target.pathname) ? { notice: noticeQueryFromUrl(target) } : {}),
    });

    return coordinate.run(descriptor, async (policySignal) => {
      // A queued slot may outlive the explicit verification authorization.
      if (descriptor.verification === true && getVerificationAllowed() !== true) {
        throw new DouyinRequestError('DY_CANCELLED');
      }
      const callerSignal = init.signal;
      const signal = comboSignal(callerSignal, stopSignal, policySignal);
      const dispatchSignal = comboSignal(signal, AbortSignal.timeout(budget));
      try {
        dispatchSignal.throwIfAborted();
        const result = await abortable(fetchImpl(target, {
          ...init,
          method,
          redirect: 'error',
          signal: dispatchSignal,
        }), dispatchSignal);
        const status = Number(result?.status) || 0;
        if (status < 200 || status >= 300) {
          void result?.body?.cancel?.().catch(() => {});
          if (status === 429) {
            throw new DouyinRequestError('DY_RATE_LIMIT', {
              status, retryAfterMs: parseRetryAfterMs(result.headers),
            });
          }
          if (status === 401 || status === 403) {
            throw new DouyinRequestError('DY_AUTH', { status });
          }
          throw new DouyinRequestError(status >= 500 ? 'DY_HTTP' : 'DY_RESPONSE', { status });
        }
        const bytes = await readBody(result, dispatchSignal);
        return {
          value: new Response(status === 204 || status === 205 ? null : bytes, {
            status, headers: result.headers,
          }),
          outcome: Object.freeze({ status, retryAfterMs: 0, serverTime: null }),
        };
      } catch (error) {
        if (error instanceof DouyinRequestError) throw error;
        if (dispatchSignal?.aborted) {
          const reason = dispatchSignal.reason;
          if (reason?.name === 'TimeoutError' || error?.name === 'TimeoutError') {
            throw new DouyinRequestError('DY_TIMEOUT');
          }
          throw new DouyinRequestError('DY_CANCELLED');
        }
        throw new DouyinRequestError('DY_NETWORK');
      }
    });
  }

  async function connect(input = {}, connectImpl) {
    if (typeof connectImpl !== 'function') throw new DouyinRequestError('DY_GATE_CONFIG');
    let target;
    try {
      target = assertWsTarget(input.url);
    } catch (error) {
      throw error instanceof DouyinRequestError ? error : new DouyinRequestError('DY_WS_URL_REJECTED');
    }
    const descriptor = Object.freeze({
      ...descriptorBase(target, 'GET', `dy-ws-${++sequence}`),
      transport: 'ws',
      host: target.hostname,
      pathname: target.pathname,
    });
    return coordinate.run(descriptor, async (policySignal) => {
      const signal = comboSignal(stopSignal, policySignal, AbortSignal.timeout(budget));
      try {
        signal.throwIfAborted();
        const value = await abortable(Promise.resolve().then(() => (
          connectImpl(signal, target)
        )), signal);
        return { value, outcome: Object.freeze({ status: 0, retryAfterMs: 0, serverTime: null }) };
      } catch (error) {
        if (signal.aborted) {
          throw new DouyinRequestError(
            signal.reason?.name === 'TimeoutError' ? 'DY_TIMEOUT' : 'DY_CANCELLED',
          );
        }
        if (error instanceof DouyinRequestError) throw error;
        throw new DouyinRequestError('DY_NETWORK');
      }
    });
  }

  async function guardWsSend(data, kind) {
    if (stopSignal?.aborted) return false;
    if (kind === 'heartbeat') return data === 'hi';
    if ((kind !== 'ack' && kind !== 'control') || !isBinarySend(data)) return false;
    if (!frame || typeof frame.decodeFrame !== 'function'
      || typeof frame.encodeFrame !== 'function') return false;
    try {
      const decoded = await frame.decodeFrame(data);
      if (decoded.payloadEncoding || decoded.payloadType || decoded.msgId || decoded.serverTiming) {
        return false;
      }
      const expected = kind === 'ack'
        ? ['is_ack', 'ack_id', 'ack_code']
        : ['cursor_file_name'];
      if (decoded.headers.length !== expected.length
        || decoded.headers.some((entry, index) => entry.key !== expected[index])) {
        return false;
      }
      if (kind === 'ack') {
        if (decoded.payload.length || decoded.frameType || decoded.headers[0].value !== '1'
          || decoded.headers[2].value !== '0' || data.byteLength > 4096) return false;
      } else {
        if (decoded.service !== 9000 || decoded.method !== 5 || decoded.frameType !== 32
          || data.byteLength > 65536 || !decoded.headers[0].value
          || decoded.headers[0].value.length > 512) return false;
        if (!cursors || typeof cursors.decodeCursors !== 'function') return false;
        const values = cursors.decodeCursors(decoded.payload);
        if (values.length > 1000
          || (decoded.headers[0].value === 'FILE_NOT_EXIST' && values.length)) return false;
      }
      const canonical = await frame.encodeFrame({
        ...decoded,
        seqid: decoded.seqidString,
        logid: decoded.logidString,
        payloadType: '',
        payloadEncoding: '',
      });
      return Buffer.from(canonical).equals(Buffer.from(data));
    } catch {
      return false;
    }
  }

  return {
    fetch: fetchGated,
    connect,
    guardWsSend,
    providerId: DY_PROVIDER_ID,
  };
}
