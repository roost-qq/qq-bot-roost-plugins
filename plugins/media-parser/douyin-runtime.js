import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  DouyinDmStoreError, createDouyinDmStore, ensureDyConversation,
  isDecimalId, makeDyConversationKey, makeDyMessageKey, shortDyMessageId,
} from './douyin-dm-store.js';
import { createDouyinDmDelivery } from './douyin-dm-delivery.js';
import { douyinIdentityKeys, normalizeDouyinMessage } from './douyin-dm-content.js';
import { createDmAcceptanceLog } from './dm-acceptance.js';
import { createBiliDmGroupCatalog } from './bili-dm-groups.js';
import { resolveDouyinNodePath } from './douyin-node-path.js';
import { attachDouyinInteraction } from './douyin-interaction-integration.js';
import {
  DOUYIN_FAILURE_CODES, DOUYIN_RUNTIME_REASON_TEXT,
} from './private-message-providers.js';

export const DY_REQUEST_BUDGET = 6;
export const DY_DEFAULT_RECOVERY_SECONDS = 300;
export const DY_MIN_RECOVERY_SECONDS = 180;
export const DY_MAX_RECOVERY_SECONDS = 3600;
export const DY_CATCHUP_MIN_MS = 60_000;
export const DY_CATCHUP_JITTER_MS = 12_000;
export const DY_ROUND_DEADLINE_MS = 120_000;

const PROVIDER_ID = 'douyin';
const REASON_TEXT = Object.freeze({
  DY_DISABLED: '抖音私信提醒未开启。',
  DY_NO_LOGIN: '尚未登录抖音，请先在管理页扫码。',
  DY_NO_OWNER: '尚未绑定接收通知的主人。',
  DY_OWNER_REQUIRED: '当前用户不是机器人主人，已暂停通知。',
  DY_BINDING_REQUIRED: '尚未配置接收通知的目标。',
  DY_AUTH: '抖音登录状态已失效，请重新登录。',
  DY_CHALLENGE: '抖音要求安全验证，自动恢复已暂停。',
  DY_NETWORK: '暂时无法连接抖音，稍后会自动重试。',
  DY_RATE_LIMIT: '请求频率已达上限，稍后会自动重试。',
  DY_GAP: '历史边界不完整，仅处理可确认窗口内的新消息。',
  DY_WATCHING_LIMITED: '历史窗口有限，已保留缺口，不声称完整同步。',
  DY_NO_SERVER_TIME: '缺少可信服务器时间，未建立完整基线。',
  DY_MESSAGE_INVALID: '存在无法可靠识别的消息，已保留缺口。',
  DY_STATE_CORRUPT: '本地私信状态异常，需要检查状态文件。',
  DY_STATE_UNSUPPORTED: '本地私信状态版本过高，需要更新插件。',
  DY_STATE_READ_FAILED: '本地私信状态读取失败，需要检查文件权限。',
  DY_WRITE_FAILED: '本地私信状态写入失败，需要检查磁盘空间。',
  DY_CAPACITY: '待处理私信数量已达上限，已暂停继续接收。',
  DY_BUDGET: '本轮请求预算已用完，稍后继续。',
  DY_MODULE_UNAVAILABLE: '抖音客户端或接入进程不可用。',
  DY_POLICY_UNAVAILABLE: '请求调度状态不可用，已安全暂停。',
  DY_RUNTIME_UNSUPPORTED: '当前 Node 运行时不满足抖音接入要求。',
  DY_CATCHUP: '正在继续读取未完成的历史窗口。',
  DY_BASELINE: '正在建立首次历史基线。',
  DY_RECOVERED: '抖音私信读取已恢复。',
  DY_ERROR: '抖音私信处理发生错误。',
  DY_PAUSED: '抖音私信服务已暂停。',
  DY_LOGOUT: '已退出抖音登录。',
  DY_CONFIG: '抖音配置不合法。',
  DY_STALE: '抖音私信任务已失效。',
  DY_ACCOUNT_INVALID: '抖音账号身份不合法。',
  DY_MESSAGE_ID_INVALID: '消息缺少稳定标识。',
  DY_CONTENT_INVALID: '消息内容无法可靠识别。',
  DY_GROUP_INVALID: '所选群不存在或不可用。',
  DY_GROUP_UNAVAILABLE: '宿主不支持群信息。',
  DY_BINDING_INVALID: '通知目标格式不合法。',
  DY_NOT_FOUND: '未找到对应私信。',
  DY_PAGE_OUT_OF_RANGE: '页码超出范围。',
  DY_COOLDOWN: '请求仍在冷却，尚未允许访问平台。',
  DY_DEADLINE: '请求已超过允许时限，未发送。',
  DY_PAYLOAD_INVALID: '抖音接入请求参数不合法。',
  DY_WORKER_EXIT: '抖音接入进程已退出。',
});
const LOGIN_STATES = new Set([
  'idle', 'starting', 'waiting', 'scanned', 'success', 'valid', 'invalid',
  'missing', 'expired', 'error', 'cancelled', 'unavailable',
]);
const LOGIN_FIELDS = new Set([
  'state', 'expiresAt', 'pngDataUrl', 'errorCode', 'errorSummary', 'retryAfterMs',
  'sessionVersion', 'accountEpoch', 'accountLabel',
  'verificationKind', 'verificationAvailable',
]);
const VERIFICATION_KINDS = new Set(['qr-mfa', 'other']);
const VERIFICATION_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/\?token=([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const VERIFICATION_MAX_MS = 5 * 60_000;
const VERIFICATION_COMPLETION_MAX_MS = 60_000;
const WORKER_STATES = new Set(['online', 'offline', 'recovering', 'challenge', 'error']);
const PREFLIGHT_CODES = new Set([
  'DY_OK', 'DY_SDK_MISSING', 'DY_SDK_ENTRY_INVALID', 'DY_NODE_PATH_MISSING',
  'DY_NODE_PATH_INVALID', 'DY_NODE_VERSION_UNSUPPORTED', 'DY_SQLITE_UNAVAILABLE',
  'DY_SDK_IMPORT_FAILED', 'DY_TIMEOUT', 'DY_SPAWN_FAILED', 'DY_PROBE_FAILED',
  'DY_PROBE_INVALID_OUTPUT',
]);
const SAFE_CODES = new Set([
  ...Object.keys(REASON_TEXT),
  ...DOUYIN_FAILURE_CODES,
  'DY_GROUP_INVALID', 'DY_GROUP_UNAVAILABLE', 'DY_BINDING_INVALID',
  'DY_CONFIG', 'DY_STALE', 'DY_ACCOUNT_INVALID', 'DY_MESSAGE_ID_INVALID',
  'DY_STATE_NOT_READY', 'DY_CONTENT_INVALID', 'DY_RESPONSE', 'DY_TIMEOUT',
  'DY_HTTP', 'DY_API', 'DY_CANCELLED', 'DY_LOGOUT', 'DY_PAUSED',
  'DY_NOT_FOUND', 'DY_PAGE_OUT_OF_RANGE', 'DY_CHALLENGE', 'DY_QR',
  'DY_QR_CREDENTIAL', 'DY_STORAGE', 'DY_COOLDOWN', 'DY_ERROR',
  'DY_RUNTIME_UNSUPPORTED', 'DY_OK',
]);
const DOUYIN_CODE_SET = new Set(DOUYIN_FAILURE_CODES);
const CAPACITY_CODES = new Set([
  'DY_CAPACITY', 'DY_STORAGE_CAPACITY', 'DY_BRIDGE_CAPACITY',
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function safeCode(value) {
  const code = String(value ?? '');
  return SAFE_CODES.has(code) ? code : 'DY_ERROR';
}

function safeVerificationUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048
    || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const match = VERIFICATION_URL_RE.exec(value);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535
    || String(port) !== match[1]) return null;
  return value;
}

function safePreflightCode(value) {
  const code = String(value ?? '');
  return PREFLIGHT_CODES.has(code) ? code : 'DY_ERROR';
}

function numericSessionVersion(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : null;
}

function reasonText(code) {
  return REASON_TEXT[code] || DOUYIN_RUNTIME_REASON_TEXT[code]
    || '抖音私信状态已更新，请稍后在插件面板查看。';
}

function isCapacityCode(value) {
  return CAPACITY_CODES.has(String(value ?? ''));
}

function maskTarget(target) {
  const value = String(target || '');
  if (!value) return '';
  return value.length <= 4 ? '***' : `***${value.slice(-4)}`;
}

function opaqueHash(value, length = 32) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, length);
}

function clampRecovery(value) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return DY_DEFAULT_RECOVERY_SECONDS;
  return Math.min(DY_MAX_RECOVERY_SECONDS, Math.max(DY_MIN_RECOVERY_SECONDS, number));
}

function safeGap(value) {
  const code = String(value ?? '');
  return DOUYIN_CODE_SET.has(code) ? code : 'DY_GAP';
}

function decimalValue(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  }
  return typeof value === 'string' && /^\d{1,512}$/.test(value) ? value : '';
}

function sanitizeNodePath(value) {
  const text = String(value ?? '');
  if (!text) return '';
  if (text.length > 4096 || /[\u0000\r\n]/.test(text)) {
    throw new DouyinDmStoreError('DY_CONFIG', 'Node 路径不合法');
  }
  if (!path.isAbsolute(text)) {
    throw new DouyinDmStoreError('DY_CONFIG', 'Node 路径必须是绝对路径');
  }
  return text;
}

const RAW_LOGIN_STATES = Object.freeze({
  online: 'success',
  qr: 'waiting',
  pending: 'starting',
  recovering: 'starting',
  confirmed: 'scanned',
  offline: 'missing',
  challenge: 'error',
});
const LOGIN_PROGRESS_RANK = Object.freeze({
  idle: 0, starting: 1, waiting: 2, scanned: 3, success: 4, valid: 4,
});
const LOGIN_TERMINAL = new Set([
  'success', 'valid', 'cancelled', 'expired', 'missing', 'invalid', 'error',
]);

function canonicalLoginState(value) {
  const state = String(value ?? '');
  if (RAW_LOGIN_STATES[state]) return RAW_LOGIN_STATES[state];
  return LOGIN_STATES.has(state) ? state : 'idle';
}

function sanitizeLogin(source, includePng = false) {
  const value = isObject(source) ? source : {};
  const out = {};
  for (const [key, field] of Object.entries(value)) {
    if (!LOGIN_FIELDS.has(key)) continue;
    out[key] = field;
  }
  const rawState = String(out.state ?? '');
  out.state = canonicalLoginState(rawState);
  if (rawState === 'challenge' && !out.errorCode) out.errorCode = 'DY_CHALLENGE';
  if (out.expiresAt !== undefined) {
    const at = Number(out.expiresAt);
    out.expiresAt = Number.isFinite(at) && at > 0 ? Math.floor(at) : undefined;
    if (out.expiresAt === undefined) delete out.expiresAt;
  }
  if (out.retryAfterMs !== undefined) {
    const ms = Number(out.retryAfterMs);
    out.retryAfterMs = Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : undefined;
    if (out.retryAfterMs === undefined) delete out.retryAfterMs;
  }
  if (out.sessionVersion !== undefined
    && numericSessionVersion(out.sessionVersion) === null) {
    delete out.sessionVersion;
  }
  if (out.accountEpoch !== undefined) {
    out.accountEpoch = String(out.accountEpoch).replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  }
  if (out.accountLabel !== undefined) {
    out.accountLabel = String(out.accountLabel).replace(/[\u0000-\u001f]/g, '').slice(0, 64);
  }
  if (out.errorCode !== undefined) out.errorCode = safeCode(out.errorCode);
  if (!VERIFICATION_KINDS.has(out.verificationKind)) delete out.verificationKind;
  if (out.verificationAvailable !== undefined) {
    out.verificationAvailable = out.verificationAvailable === true
      && out.verificationKind === 'qr-mfa';
  }
  if (out.verificationKind === undefined) delete out.verificationAvailable;
  if (out.errorSummary !== undefined) {
    out.errorSummary = String(out.errorSummary)
      .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256);
  }
  if (out.pngDataUrl !== undefined) {
    const png = typeof out.pngDataUrl === 'string' ? out.pngDataUrl : '';
    const valid = png.startsWith('data:image/png;base64,') && png.length <= 4 * 1024 * 1024;
    if (!includePng || !valid) delete out.pngDataUrl;
  }
  return out;
}

function mergeLoginState(previous, incoming, nowMs) {
  const prev = isObject(previous) ? previous : {};
  const next = sanitizeLogin(incoming, true);
  const out = { ...prev, ...next };
  const prevRank = LOGIN_PROGRESS_RANK[prev.state] ?? -1;
  const nextRank = LOGIN_PROGRESS_RANK[next.state] ?? -1;
  if (!LOGIN_TERMINAL.has(next.state) && prevRank > nextRank) {
    out.state = prev.state;
    if (prev.errorCode && !next.errorCode) out.errorCode = prev.errorCode;
  }
  if (['starting', 'waiting', 'scanned'].includes(out.state)
    && !next.pngDataUrl && prev.pngDataUrl) {
    out.pngDataUrl = prev.pngDataUrl;
  }
  if (LOGIN_TERMINAL.has(out.state)) delete out.pngDataUrl;
  const expiresAt = Number(out.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= nowMs) {
    delete out.pngDataUrl;
    if (out.state === 'waiting') out.state = 'expired';
  }
  if (out.state === 'expired' && !out.errorCode) out.errorCode = 'DY_QR';
  if (['success', 'cancelled', 'expired', 'missing', 'invalid'].includes(out.state)) {
    delete out.verificationKind;
    delete out.verificationAvailable;
  }
  return out;
}

export function createDouyinRuntime({
  ctx, settings, requestPolicy = null, isActive = () => true, ownerBinding = null,
  reserveSend = null, rateInfo = null, initialBarrier = null, dataDir = '',
  robotKey = '', now = () => Date.now(), autoSchedule = true, workerFactory = null,
  resolveNodePath = resolveDouyinNodePath,
  acceptanceLog = null, createAcceptance = true,
  setTimeout: setTimeoutImpl = globalThis.setTimeout,
  clearTimeout: clearTimeoutImpl = globalThis.clearTimeout,
  random = Math.random,
  interactionSharedStore = null,
} = {}) {
  if (!ctx || typeof ctx.push !== 'function' || typeof ctx.isOwner !== 'function') {
    throw new TypeError('createDouyinRuntime requires the native host context');
  }
  if (!settings || (typeof settings.current !== 'function' && typeof settings.get !== 'function')) {
    throw new TypeError('createDouyinRuntime requires the shared settings API');
  }
  const directory = String(dataDir || ctx.dataDir || ctx.dataDirPath || '');
  if (!directory) {
    throw new TypeError('createDouyinRuntime requires dataDir');
  }
  const robot = String(robotKey || ctx.robotKey || ctx.botKey || 'local');
  const loginAccountKey = `douyin-login-${createHash('sha256')
    .update(`douyin-worker-login\u0000${path.resolve(directory)}`)
    .digest('hex').slice(0, 32)}`;
  const store = createDouyinDmStore({
    dataDir: directory, robotKey: robot, now, isActive, initialBarrier,
  });
  const delivery = createDouyinDmDelivery({
    store, ctx, reserveSend, rateInfo, now, isActive,
    onEvent: (event, fields) => log(event, fields),
  });
  const groupCatalog = createBiliDmGroupCatalog({ ctx, store: null, isActive });
  let acceptance = acceptanceLog;
  let acceptanceUnavailable = acceptanceLog === null && createAcceptance === false;
  if (!acceptance && createAcceptance !== false) {
    try {
      acceptance = createDmAcceptanceLog({
        dataDir: directory, isActive, initialBarrier, now,
      });
    } catch {
      acceptance = null;
      acceptanceUnavailable = true;
    }
  }

  let disposed = false;
  let interactionLoggedOut = false;
  let interactionRestore = null;
  let consumersManaged = false;
  function hasInteractionDemand() {
    const cfg = readSettingsConfig();
    return ['douyinLikeNotifyEnabled', 'douyinReplyNotifyEnabled', 'douyinFollowNotifyEnabled']
      .some((key) => cfg[key] === true);
  }
  let running = false;
  let generation = 0;
  let timer = null;
  let roundPromise = null;
  let activeRound = null;
  let worker = null;
  let workerPromise = null;
  let workerError = '';
  let workerGeneration = 0;
  let eventTail = Promise.resolve();
  let lastPreflight = null;
  let lastLoginStatus = { state: 'missing' };
  let lastWorkerStatus = null;
  let verifiedPartition = '';
  let stateName = 'disabled';
  let reasonCode = '';
  let nextRetryAt = 0;
  let catchupAt = 0;
  let lastCheckAt = 0;
  let lastSuccessAt = null;
  let backoffLevel = 0;
  let faultCycle = '';
  let recoverySeconds = DY_DEFAULT_RECOVERY_SECONDS;
  let policySnapshot = null;
  let lastDiscoveryGap = '';
  let lastLimited = false;
  let lastPruneAt = 0;
  let loginRevision = 0;
  let verificationGeneration = 0;
  let verificationOpenSeq = 0;
  let verificationUrl = null;
  let verificationUrlExpiresAt = 0;
  let verificationDeadlineAt = 0;
  let temporaryLogin = false;
  let temporarySeedSeen = false;
  let temporaryCloseTimer = null;
  let eventInFlight = false;
  let deliverySuppressed = false;
  let lastMessageAt = null;
  let lastRecoveryAt = null;

  const ready = (async () => {
    if (initialBarrier) await initialBarrier;
    if (settings.ready) await settings.ready;
    if (store.ready) await store.ready;
    if (acceptance?.ready) await acceptance.ready.catch(() => {});
    return api;
  })();
  ready.catch(() => {});

  function log(event, fields = {}) {
    if (!acceptance) return;
    try {
      const result = acceptance.record(event, { providerId: PROVIDER_ID, ...fields });
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch { /* diagnostics never break delivery */ }
  }

  function setState(name, code = '') {
    stateName = name;
    reasonCode = code ? safeCode(code) : '';
    if (name === 'watching') {
      lastSuccessAt = now();
      nextRetryAt = 0;
      backoffLevel = 0;
      if (faultCycle) {
        faultCycle = '';
        log('recovery', { phase: 'watching', action: 'accepted' });
      }
    }
    if (name !== 'catching_up') catchupAt = 0;
  }

  function isCurrent(run) {
    if (disposed || !running || !run) return false;
    if (generation !== run.generation) return false;
    if (isActive() === false) return false;
    return true;
  }

  function clearTimer() {
    if (timer === null) return;
    try { clearTimeoutImpl(timer); } catch { /* ignore */ }
    timer = null;
  }

  function clearTemporaryClose() {
    if (temporaryCloseTimer === null) return;
    try { clearTimeoutImpl(temporaryCloseTimer); } catch { /* ignore */ }
    temporaryCloseTimer = null;
  }

  function clearVerificationUrl() {
    verificationGeneration += 1;
    verificationUrl = null;
    verificationUrlExpiresAt = 0;
  }

  function resetVerificationDeadline() {
    verificationDeadlineAt = 0;
  }

  function pendingVerification() {
    const login = isObject(lastLoginStatus) ? lastLoginStatus : {};
    if (!VERIFICATION_KINDS.has(login.verificationKind)) return null;
    if (['success', 'cancelled', 'expired', 'missing', 'invalid'].includes(login.state)) {
      return null;
    }
    return {
      kind: login.verificationKind,
      available: login.verificationAvailable === true,
    };
  }

  function verificationHeld() {
    if (!verificationDeadlineAt || now() >= verificationDeadlineAt) return false;
    return stateName === 'waiting_verification' || pendingVerification() !== null;
  }

  function noteVerificationDeadline(value, maxMs = VERIFICATION_MAX_MS) {
    const at = now();
    const lifetime = Math.max(1, Math.floor(Number(maxMs) || VERIFICATION_MAX_MS));
    const incoming = Number(value);
    const candidate = Number.isFinite(incoming) && incoming > at
      ? Math.min(at + lifetime, Math.floor(incoming)) : at + lifetime;
    if (!verificationDeadlineAt || candidate < verificationDeadlineAt) {
      verificationDeadlineAt = candidate;
    }
    return verificationDeadlineAt;
  }

  function clearLoginVerification() {
    if (lastLoginStatus && typeof lastLoginStatus === 'object') {
      delete lastLoginStatus.verificationKind;
      delete lastLoginStatus.verificationAvailable;
    }
  }

  function scheduleTemporaryClose(delayMs = undefined) {
    if (!temporaryLogin || disposed) return;
    clearTemporaryClose();
    const requested = delayMs === undefined
      ? 1000 : Math.max(50, Math.floor(Number(delayMs) || 1000));
    const remaining = verificationHeld() ? verificationDeadlineAt - now() : 0;
    const wait = Math.max(50, Math.min(
      VERIFICATION_MAX_MS,
      remaining > 0 ? Math.max(requested, remaining) : requested,
    ));
    temporaryCloseTimer = setTimeoutImpl(() => {
      temporaryCloseTimer = null;
      if (!temporaryLogin || disposed) return;
      if (eventInFlight) {
        scheduleTemporaryClose(100);
        return;
      }
      const pending = verificationHeld() ? verificationDeadlineAt - now() : 0;
      if (pending > 0) {
        scheduleTemporaryClose(pending);
        return;
      }
      const config = readConfig();
      if (config.enabled && running || hasInteractionDemand() && !interactionLoggedOut) {
        temporaryLogin = false;
        return;
      }
      temporaryLogin = false;
      stopWorker().catch(() => {});
    }, wait);
    temporaryCloseTimer?.unref?.();
  }

  function canAutoDeliver() {
    if (disposed || deliverySuppressed || isActive() === false) return false;
    const config = readConfig();
    if (!config.enabled || !running) return false;
    const account = currentAccountRecord();
    return Boolean(account?.partition) && verifiedPartition === account.partition;
  }

  function schedule(delay) {
    if (!autoSchedule || disposed || !running) return;
    clearTimer();
    const wait = Math.max(1, Math.floor(Number(delay) || 1));
    timer = setTimeoutImpl(() => {
      timer = null;
      if (running && !disposed) runCheck(false).catch(() => {});
    }, wait);
    timer?.unref?.();
  }

  function effectiveRecoverySeconds() {
    const adaptive = Number(policySnapshot?.effectiveIntervalSeconds);
    return Math.max(recoverySeconds, Number.isFinite(adaptive) ? adaptive : 0);
  }

  function catchupDelay(at) {
    const jitter = Math.round(DY_CATCHUP_JITTER_MS * Math.max(0, Math.min(1, Number(random()) || 0)));
    const earliest = at + DY_CATCHUP_MIN_MS + jitter;
    const policyAt = Number.isFinite(policySnapshot?.nextAllowedAt) ? policySnapshot.nextAllowedAt : 0;
    const retryAt = nextRetryAt > at ? nextRetryAt : 0;
    catchupAt = Math.max(earliest, policyAt, retryAt);
    return Math.max(1, Math.round(catchupAt - at));
  }

  function scheduleNext() {
    if (!running || disposed) return;
    const at = now();
    if (stateName === 'catching_up' || stateName === 'watching_limited') {
      schedule(catchupDelay(at));
      return;
    }
    if (['waiting_login', 'waiting_owner', 'waiting_verification', 'disabled'].includes(stateName)) {
      clearTimer();
      return;
    }
    catchupAt = 0;
    const delay = nextRetryAt > at
      ? Math.max(1, nextRetryAt - at)
      : Math.round(effectiveRecoverySeconds() * 1000
        * (1 + Math.max(0, Math.min(1, Number(random()) || 0)) * 0.2));
    schedule(delay);
  }

  function readSettingsConfig() {
    try {
      if (typeof settings.current === 'function') {
        const value = settings.current();
        if (isObject(value)) return value;
      }
    } catch { /* fall through */ }
    try {
      if (typeof settings.get === 'function') {
        const value = settings.get();
        if (isObject(value)) return value;
      }
    } catch { /* keyed getters are handled below */ }
    return {};
  }

  function sharedSetting(name) {
    const all = readSettingsConfig();
    if (Object.prototype.hasOwnProperty.call(all, name)) return all[name];
    if (typeof settings.get === 'function') {
      try { return settings.get(name); } catch { return undefined; }
    }
    return undefined;
  }

  function storedConfig() {
    try { return store.config(); } catch { return null; }
  }

  function readConfig() {
    const stored = storedConfig() || {
      enabled: false,
      pollSeconds: DY_DEFAULT_RECOVERY_SECONDS,
      recoveryIntervalSeconds: DY_DEFAULT_RECOVERY_SECONDS,
      nodePath: '',
      targetKind: 'c2c',
      groupId: '',
    };
    const sharedEnabled = sharedSetting('douyinDmEnabled');
    const sharedRecovery = sharedSetting('douyinDmRecoveryIntervalSeconds');
    const sharedPoll = sharedSetting('douyinDmPollSeconds');
    const sharedNodePath = sharedSetting('douyinDmNodePath');
    return {
      enabled: typeof sharedEnabled === 'boolean' ? sharedEnabled : stored.enabled === true,
      pollSeconds: clampRecovery(
        typeof sharedPoll === 'number' ? sharedPoll : stored.pollSeconds,
      ),
      recoveryIntervalSeconds: clampRecovery(
        typeof sharedRecovery === 'number' ? sharedRecovery : stored.recoveryIntervalSeconds,
      ),
      nodePath: String(sharedNodePath ?? stored.nodePath ?? ''),
      targetKind: stored.targetKind === 'group' ? 'group' : 'c2c',
      groupId: String(stored.groupId ?? ''),
    };
  }

  async function persistSharedConfig(patch, guard) {
    try {
      if (typeof settings.saveConfig === 'function') {
        await settings.saveConfig(patch, { guard });
        return;
      }
      if (typeof settings.patch === 'function') {
        await settings.patch(patch, { guard });
        return;
      }
    } catch {
      throw new DouyinDmStoreError('DY_CONFIG', '共享配置保存失败');
    }
    throw new DouyinDmStoreError('DY_CONFIG', '共享配置接口不可用');
  }

  function currentAccountState() {
    try { return store.currentAccount(); } catch { return null; }
  }

  function currentAccountRecord() {
    try {
      return store.read((state) => (
        state.currentAccountKey ? state.accounts[state.currentAccountKey] : null
      ));
    } catch {
      return null;
    }
  }

  function policyScope() {
    const account = currentAccountRecord();
    if (!account?.accountKey) {
      return { providerId: PROVIDER_ID, accountKey: loginAccountKey };
    }
    const scope = { providerId: PROVIDER_ID, accountKey: account.accountKey };
    if (account.platformAccountId) {
      scope.credentialVersion = createHash('sha256')
        .update(`douyin-account:${account.platformAccountId}`)
        .digest('hex');
    }
    return scope;
  }

  async function refreshPolicy() {
    if (!requestPolicy || typeof requestPolicy.status !== 'function') {
      policySnapshot = null;
      return null;
    }
    const scope = policyScope();
    if (!scope) {
      policySnapshot = null;
      return null;
    }
    try {
      policySnapshot = await requestPolicy.status({
        ...scope,
        pollSeconds: readConfig().recoveryIntervalSeconds,
      });
      return policySnapshot;
    } catch {
      policySnapshot = null;
      return null;
    }
  }

  function ownerTarget() {
    if (typeof ownerBinding !== 'function') return '';
    try {
      const value = ownerBinding();
      if (typeof value === 'string') return value;
      if (isObject(value)) return String(value.ownerTarget ?? value.target ?? '');
    } catch { /* no binding */ }
    return '';
  }

  async function ownerOk(target) {
    try { return await Promise.resolve(ctx.isOwner(target)) === true; } catch { return false; }
  }

  async function verifyGroup(groupId) {
    const id = String(groupId || '');
    if (!id || id.length > 512 || /[\u0000-\u001f]/.test(id)) {
      throw new DouyinDmStoreError('DY_GROUP_INVALID', '群目标格式不合法');
    }
    if (typeof ctx.getGroup !== 'function') {
      throw new DouyinDmStoreError('DY_GROUP_UNAVAILABLE', '宿主不支持群信息');
    }
    let profile;
    try { profile = await Promise.resolve(ctx.getGroup(id)); } catch {
      throw new DouyinDmStoreError('DY_GROUP_INVALID', '所选群不存在或已停用');
    }
    if (!profile || typeof profile !== 'object' || profile.enabled === false) {
      throw new DouyinDmStoreError('DY_GROUP_INVALID', '所选群不存在或已停用');
    }
    const owned = profile.groupOpenid ?? profile.groupId ?? profile.chatId;
    if (String(owned ?? '') !== id) {
      throw new DouyinDmStoreError('DY_GROUP_INVALID', '群目标校验失败');
    }
    if (typeof ctx.gate?.check === 'function') {
      let allowed;
      try {
        allowed = await Promise.resolve(ctx.gate.check(id, { kind: 'group', target: id }));
      } catch {
        throw new DouyinDmStoreError('DY_GROUP_INVALID', '群权限校验失败');
      }
      if (allowed === false || (isObject(allowed) && allowed.allowed === false)) {
        throw new DouyinDmStoreError('DY_GROUP_INVALID', '群权限不允许发送');
      }
    }
    return {
      id,
      name: String(profile.name ?? profile.note ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')
        .slice(0, 128),
    };
  }

  async function ensureTarget(run, config) {
    const owner = ownerTarget();
    if (!owner) {
      setState('waiting_owner', 'DY_NO_OWNER');
      return false;
    }
    if (!(await ownerOk(owner))) {
      setState('waiting_owner', 'DY_OWNER_REQUIRED');
      return false;
    }
    await store.bindOwner(owner, { guard: () => isCurrent(run) });
    if (!isCurrent(run)) return false;
    if (config.targetKind === 'group') {
      if (!config.groupId) {
        setState('waiting_owner', 'DY_BINDING_REQUIRED');
        return false;
      }
      let group;
      try {
        group = await verifyGroup(config.groupId);
      } catch (error) {
        setState('error', error?.code || 'DY_GROUP_INVALID');
        return false;
      }
      if (!isCurrent(run)) return false;
      await store.setTarget({
        targetKind: 'group', target: group.id, groupName: group.name,
      }, { guard: () => isCurrent(run) });
    } else {
      await store.setTarget({ targetKind: 'c2c', target: owner }, { guard: () => isCurrent(run) });
    }
    return true;
  }

  async function defaultWorkerFactory() {
    const module = await import('./douyin-worker-client.js');
    if (typeof module.createDouyinWorkerClient !== 'function') {
      throw new DouyinDmStoreError('DY_MODULE_UNAVAILABLE', '抖音接入客户端不可用');
    }
    return module.createDouyinWorkerClient;
  }

  async function ensureWorker() {
    if (worker) return worker;
    if (workerError) throw new DouyinDmStoreError('DY_MODULE_UNAVAILABLE', workerError);
    if (workerPromise) return workerPromise;
    const config = readConfig();
    let nodeResolution;
    try {
      nodeResolution = resolveNodePath({
        configuredPath: String(config.nodePath || '').trim(),
      });
    } catch {
      nodeResolution = { ok: false, code: 'DY_NODE_PATH_INVALID' };
    }
    if (!nodeResolution || nodeResolution.ok !== true
      || typeof nodeResolution.nodePath !== 'string' || !nodeResolution.nodePath) {
      const code = nodeResolution?.code === 'DY_NODE_PATH_INVALID'
        ? 'DY_NODE_PATH_INVALID' : 'DY_NODE_PATH_MISSING';
      lastPreflight = { code, nodeVersion: null, sqliteAvailable: false };
      throw new DouyinDmStoreError(code, reasonText(code));
    }
    const effectiveNodePath = nodeResolution.nodePath;
    const sinkGeneration = workerGeneration + 1;
    workerPromise = (async () => {
      let instance = null;
      try {
        const factory = typeof workerFactory === 'function'
          ? workerFactory : await defaultWorkerFactory();
        instance = await factory({
          dataDir: directory,
          nodePath: effectiveNodePath,
          requestPolicy,
          isActive: () => !disposed && isActive() !== false,
          onEvent: (event) => handleEvent(event, sinkGeneration),
          now,
        });
        if (!instance || typeof instance.request !== 'function'
          || typeof instance.close !== 'function') {
          throw new DouyinDmStoreError('DY_MODULE_UNAVAILABLE', '抖音接入客户端接口不完整');
        }
        if (typeof instance.preflight === 'function') {
          const result = await instance.preflight();
          lastPreflight = isObject(result) ? {
            code: safePreflightCode(result.code || 'DY_ERROR'),
            nodeVersion: typeof result.nodeVersion === 'string'
              ? result.nodeVersion.replace(/[^0-9.]/g, '').slice(0, 32) : null,
            sqliteAvailable: result.sqliteAvailable === true,
          } : null;
          if (!isObject(result) || result.code !== 'DY_OK') {
            const code = isObject(result) && [
              'DY_NODE_VERSION_UNSUPPORTED', 'DY_SQLITE_UNAVAILABLE',
              'DY_SDK_IMPORT_FAILED', 'DY_RUNTIME_UNSUPPORTED',
            ].includes(result.code) ? 'DY_RUNTIME_UNSUPPORTED' : 'DY_MODULE_UNAVAILABLE';
            throw new DouyinDmStoreError(code, '抖音运行时不满足要求');
          }
        }
        if (disposed || isActive() === false) {
          try { await instance.close(); } catch { /* late worker */ }
          throw new DouyinDmStoreError('DY_STALE', '抖音私信任务已失效');
        }
        worker = instance;
        workerError = '';
        workerGeneration = sinkGeneration;
        if (hasInteractionDemand() && !readConfig().enabled) {
          consumersManaged = true;
          await instance.request('setConsumers', { dmEnabled: false });
        }
        return instance;
      } catch (error) {
        if (instance && instance !== worker) {
          try { await instance.close(); } catch { /* ignore */ }
        }
        workerError = String(error?.message || error || 'worker unavailable').slice(0, 256);
        throw error instanceof DouyinDmStoreError
          ? error : new DouyinDmStoreError('DY_MODULE_UNAVAILABLE', '抖音接入进程不可用');
      }
    })();
    workerPromise.catch(() => {});
    try {
      return await workerPromise;
    } finally {
      workerPromise = null;
    }
  }

  async function stopWorker() {
    clearVerificationUrl();
    resetVerificationDeadline();
    const current = worker;
    worker = null;
    workerPromise = null;
    workerError = '';
    workerGeneration += 1;
    lastPreflight = null;
    if (!current) return;
    try { await Promise.resolve(current.request('stop', {})); } catch { /* stop is best effort */ }
    try { await Promise.resolve(current.close()); } catch { /* close is best effort */ }
  }

  function handleEvent(event, eventGeneration) {
    if (disposed || isActive() === false) return Promise.resolve();
    if (eventGeneration !== workerGeneration) return Promise.resolve();
    const task = eventTail.then(async () => {
      if (disposed || isActive() === false) return;
      if (eventGeneration !== workerGeneration) return;
      if (deliverySuppressed && !temporaryLogin) return;
      eventInFlight = true;
      try {
        await processWorkerEvent(event);
      } finally {
        eventInFlight = false;
      }
    });
    eventTail = task.catch(() => {});
    return task;
  }

  async function processWorkerEvent(event) {
    if (!isObject(event)) return;
    if (event.type === 'login') await processLoginEvent(event);
    else if (event.type === 'status') await processStatusEvent(event);
    else if (event.type === 'baseline') await processBaselineEvent(event);
    else if (event.type === 'messages') await processMessagesEvent(event);
  }

  async function ensureAccountIdentity(accountId, imAccountId, { bumpSession = false } = {}) {
    if (!isDecimalId(accountId) || !isDecimalId(imAccountId)) {
      throw new DouyinDmStoreError('DY_ACCOUNT_INVALID', '抖音账号身份不合法');
    }
    const state = store.read((value) => value);
    const current = state.currentAccountKey ? state.accounts[state.currentAccountKey] : null;
    const same = current
      && current.platformAccountId === accountId
      && current.imAccountId === imAccountId;
    if (same && !bumpSession) {
      return {
        partition: current.partition,
        accountKey: current.accountKey,
        accountEpoch: current.accountEpoch,
        sessionVersion: current.sessionVersion,
        accountVersion: state.accountVersion,
      };
    }
    const accountKey = `douyin:${accountId}`;
    const accountEpoch = same && current?.accountEpoch
      ? current.accountEpoch : randomUUID();
    const sessionVersion = same
      ? Math.max(1, Math.floor(Number(current?.sessionVersion) || 0) + 1)
      : 1;
    const result = await store.setAccount({
      accountKey,
      accountEpoch,
      sessionVersion,
      platformAccountId: accountId,
      imAccountId,
    });
    return result;
  }

  async function processLoginEvent(event) {
    const source = isObject(event.login) ? event.login : event;
    const incoming = sanitizeLogin(source, true);
    const previous = isObject(lastLoginStatus) ? lastLoginStatus : {};
    const previousOnVerification = VERIFICATION_KINDS.has(previous.verificationKind)
      && !['success', 'cancelled', 'expired', 'missing', 'invalid']
        .includes(previous.state);
    const genuinelyPending = previousOnVerification
      && (previous.verificationAvailable === true || previous.verificationKind === 'other');
    const incomingOnVerification = VERIFICATION_KINDS.has(incoming.verificationKind);
    const incomingTerminal = ['success', 'cancelled', 'expired', 'missing', 'invalid']
      .includes(incoming.state);
    const continuationFailure = previousOnVerification && !incomingOnVerification
      && !incomingTerminal && incoming.state === 'error';
    if (previousOnVerification && !incomingOnVerification && !incomingTerminal) {
      if (genuinelyPending) {
        if (['starting', 'waiting', 'scanned', 'offline', 'error'].includes(incoming.state)) {
          return;
        }
      } else if (['starting', 'waiting', 'scanned', 'offline'].includes(incoming.state)) {
        return;
      }
    }
    loginRevision += 1;
    let login = mergeLoginState(lastLoginStatus, incoming, now());
    if (continuationFailure) {
      delete login.verificationKind;
      delete login.verificationAvailable;
      clearVerificationUrl();
      clearLoginVerification();
      resetVerificationDeadline();
    }
    if (incomingTerminal
      || ['success', 'cancelled', 'expired', 'missing', 'invalid'].includes(login.state)) {
      resetVerificationDeadline();
    }
    if (login.state === 'success') {
      clearVerificationUrl();
      const accountId = decimalValue(event.accountId ?? source.accountId);
      const imAccountId = decimalValue(event.imAccountId ?? source.imAccountId);
      if (!accountId || !imAccountId) {
        loginRevision += 1;
        lastLoginStatus = mergeLoginState(login, {
          state: 'error', errorCode: 'DY_AUTH',
        }, now());
        setState('waiting_login', 'DY_AUTH');
        faultCycle = 'DY_AUTH';
        log('auth', { phase: 'login', action: 'failed', errorCode: 'DY_AUTH' });
        return;
      }
      let account;
      try {
        account = await ensureAccountIdentity(accountId, imAccountId, { bumpSession: true });
      } catch (error) {
        lastLoginStatus = mergeLoginState(login, {
          state: 'error', errorCode: safeCode(error?.code),
        }, now());
        setState('error', error?.code || 'DY_ACCOUNT_INVALID');
        return;
      }
      verifiedPartition = account.partition;
      await refreshPolicy();
      lastLoginStatus = mergeLoginState(login, {
        state: 'success',
        sessionVersion: account.sessionVersion,
        accountEpoch: account.accountEpoch,
      }, now());
      lastLoginStatus.state = 'success';
      const config = readConfig();
      if (!config.enabled || !running) {
        setState('disabled', 'DY_DISABLED');
        if (temporaryLogin) {
          temporarySeedSeen = false;
          scheduleTemporaryClose(5000);
        }
      } else {
        const baseline = await readBaselineState();
        if (baseline.complete && !baseline.gap) setState('watching', '');
        else if (baseline.gap) setState('watching_limited', baseline.gap);
        else setState('initializing', 'DY_BASELINE');
      }
      log('auth', {
        phase: 'login',
        action: 'accepted',
        sessionVersion: account.sessionVersion,
      });
      scheduleNext();
      return;
    }
    lastLoginStatus = login;
    if (['cancelled', 'expired', 'missing', 'invalid'].includes(login.state)) {
      clearVerificationUrl();
    }
    if (login.state === 'error' && login.errorCode === 'DY_CHALLENGE'
      && !continuationFailure) {
      verifiedPartition = '';
      setState('waiting_verification', 'DY_CHALLENGE');
      noteVerificationDeadline(
        login.expiresAt,
        login.verificationKind === 'qr-mfa' && login.verificationAvailable === false
          ? VERIFICATION_COMPLETION_MAX_MS : VERIFICATION_MAX_MS,
      );
      if (login.verificationAvailable === false) clearVerificationUrl();
      faultCycle = 'DY_CHALLENGE';
      log('auth', { phase: 'login', action: 'failed', errorCode: 'DY_CHALLENGE' });
      if (temporaryLogin) scheduleTemporaryClose();
      return;
    }
    if (['invalid', 'expired', 'missing', 'error', 'unavailable'].includes(login.state)) {
      verifiedPartition = '';
      if (isCapacityCode(login.errorCode)) {
        setState('paused_capacity', login.errorCode);
        stopWorker().catch(() => {});
        return;
      }
      setState('waiting_login', login.errorCode || 'DY_AUTH');
      faultCycle = login.errorCode || 'DY_AUTH';
      log('auth', { phase: 'login', action: 'failed', errorCode: login.errorCode || 'DY_AUTH' });
      if (temporaryLogin) scheduleTemporaryClose();
    } else if (login.state === 'cancelled') {
      setState('waiting_login', 'DY_LOGOUT');
      log('auth', { phase: 'login', action: 'skipped' });
      if (temporaryLogin) scheduleTemporaryClose();
    } else if (login.state === 'scanned') {
      log('auth', { phase: 'login', action: 'confirmed' });
    } else if (login.state === 'valid') {
      log('auth', { phase: 'login', action: 'accepted' });
    }
  }

  async function processStatusEvent(event) {
    const workerState = String(event.state || '');
    if (!WORKER_STATES.has(workerState)) return;
    const code = event.reasonCode ? safeCode(event.reasonCode) : '';
    const at = now();
    const verificationLocked = VERIFICATION_KINDS.has(lastLoginStatus?.verificationKind)
      && !['success', 'cancelled', 'expired', 'missing', 'invalid']
        .includes(lastLoginStatus?.state);
    if (verificationLocked) {
      if (workerState === 'error') {
        if (lastLoginStatus?.verificationAvailable === true
          || lastLoginStatus?.verificationKind === 'other') return;
        clearVerificationUrl();
        clearLoginVerification();
        resetVerificationDeadline();
      } else if (workerState === 'offline' || workerState === 'recovering') {
        return;
      }
    }
    if (workerState === 'online') {
      clearVerificationUrl();
      resetVerificationDeadline();
    }
    const previousWorkerState = lastWorkerStatus?.state || '';
    nextRetryAt = Number.isFinite(Number(event.nextRetryAt)) && Number(event.nextRetryAt) > 0
      ? Math.floor(Number(event.nextRetryAt)) : 0;
    lastWorkerStatus = {
      state: workerState,
      reasonCode: code,
      nextRetryAt: nextRetryAt || null,
      at,
    };
    if (workerState === 'online') {
      lastSuccessAt = at;
      if (previousWorkerState !== 'online') lastRecoveryAt = at;
      nextRetryAt = 0;
      faultCycle = '';
      const config = readConfig();
      if (!config.enabled || !running) {
        setState('disabled', 'DY_DISABLED');
        if (temporaryLogin) scheduleTemporaryClose(5000);
        scheduleNext();
        return;
      }
      const baseline = await readBaselineState();
      if (baseline.complete && !baseline.gap) setState('watching', '');
      else if (baseline.gap) setState('watching_limited', baseline.gap);
      else setState('initializing', 'DY_BASELINE');
      log('sync', { phase: 'watching', action: 'completed', bools: { ok: true } });
      scheduleNext();
      return;
    }
    if (workerState === 'recovering') {
      setState('catching_up', code || 'DY_CATCHUP');
      log('recovery', { phase: 'catching_up', action: 'requested' });
      scheduleNext();
      return;
    }
    if (workerState === 'offline') {
      if (isCapacityCode(code)) {
        setState('paused_capacity', code);
        stopWorker().catch(() => {});
        return;
      }
      if (['DY_AUTH', 'DY_LOGOUT'].includes(code)) {
        verifiedPartition = '';
        setState('waiting_login', code);
      } else {
        backoffLevel += 1;
        if (!nextRetryAt) {
          nextRetryAt = at + Math.min(
            30 * 60_000, 60_000 * (2 ** Math.min(backoffLevel - 1, 6)),
          );
        }
        setState('backoff', code || 'DY_NETWORK');
      }
      scheduleNext();
      return;
    }
    if (workerState === 'challenge') {
      verifiedPartition = '';
      setState('waiting_verification', code || 'DY_CHALLENGE');
      noteVerificationDeadline(
        lastLoginStatus?.expiresAt,
        lastLoginStatus?.verificationKind === 'qr-mfa'
          && lastLoginStatus?.verificationAvailable === false
          ? VERIFICATION_COMPLETION_MAX_MS : VERIFICATION_MAX_MS,
      );
      if (lastLoginStatus?.verificationAvailable === false) clearVerificationUrl();
      log('auth', { phase: 'login', action: 'failed', errorCode: 'DY_CHALLENGE' });
      if (temporaryLogin) scheduleTemporaryClose();
      scheduleNext();
      return;
    }
    if (isCapacityCode(code)) {
      setState('paused_capacity', code);
      stopWorker().catch(() => {});
      return;
    }
    setState('error', code || 'DY_ERROR');
    faultCycle = code || 'DY_ERROR';
    log('error', { phase: 'check', action: 'failed', errorCode: code || 'DY_ERROR' });
    scheduleNext();
  }

  async function readBaselineState() {
    try {
      const state = store.read((value) => value);
      const account = state.currentAccountKey ? state.accounts[state.currentAccountKey] : null;
      if (account) {
        return {
          complete: account.discovery?.baselineComplete === true,
          gap: account.discovery?.gap?.code || '',
          phase: account.discovery?.phase || 'idle',
        };
      }
      return {
        complete: state.baseline?.complete === true,
        gap: state.baseline?.gap?.code || '',
        phase: state.baseline?.complete ? 'complete' : 'idle',
      };
    } catch {
      return { complete: false, gap: '', phase: 'error' };
    }
  }

  async function processBaselineEvent(event) {
    const gap = event.gap ? safeGap(event.gap) : '';
    const complete = event.complete === true && !gap;
    const at = now();
    try {
      await store.transaction((draft) => {
        const account = draft.currentAccountKey
          ? draft.accounts[draft.currentAccountKey] : null;
        draft.baseline = {
          complete,
          gap: complete ? null : { code: gap || 'DY_GAP', at },
          at,
          accountKey: draft.currentAccountKey,
        };
        if (account) {
          account.discovery.baselineComplete = complete;
          account.discovery.phase = complete ? 'complete' : 'baseline';
          account.discovery.gap = complete ? null : { code: gap || 'DY_GAP', at };
          account.discovery.lastScanAt = at;
          account.updatedAt = at;
        }
      }, { guard: () => !disposed && isActive() !== false });
    } catch { /* state error remains visible through getStatus */ }
    lastDiscoveryGap = complete ? '' : (gap || 'DY_GAP');
    lastLimited = !complete;
    if (complete) lastRecoveryAt = at;
    const config = readConfig();
    if (!config.enabled || !running) {
      setState('disabled', 'DY_DISABLED');
    } else if (complete) {
      const workerState = lastWorkerStatus?.state || '';
      if (workerState === 'online' || workerState === 'recovering') {
        setState('watching', '');
        log('baseline', {
          phase: 'baseline', action: 'completed', bools: { baselineComplete: true, limited: false },
        });
      } else {
        setState('initializing', 'DY_BASELINE');
      }
    } else {
      setState('watching_limited', gap || 'DY_GAP');
      log('baseline', {
        phase: 'baseline', action: 'failed', errorCode: gap || 'DY_GAP',
        bools: { baselineComplete: false, limited: true },
      });
    }
    scheduleNext();
  }

  async function processMessagesEvent(event) {
    if (!readConfig().enabled && hasInteractionDemand()) return;
    if (!Array.isArray(event.messages)) {
      setState('error', 'DY_RESPONSE');
      return;
    }
    if (!event.messages.length) return;
    if (deliverySuppressed) return;
    const account = confirmedMessageAccount();
    if (!account) {
      log('error', { phase: 'live', action: 'ignored', errorCode: 'DY_AUTH' });
      return;
    }
    const baselineOnly = event.baselineOnly === true;
    const groups = new Map();
    let unfilteredInvalid = 0;
    let identityMismatch = 0;
    for (const raw of event.messages) {
      if (!isObject(raw)) { unfilteredInvalid += 1; continue; }
      const accountId = decimalValue(raw.accountId);
      const imAccountId = decimalValue(raw.imAccountId);
      if (accountId !== account.platformAccountId || imAccountId !== account.imAccountId) {
        identityMismatch += 1;
        continue;
      }
      const entry = groups.get(account.partition) || {
        partition: account.partition,
        records: [],
        filteredRecords: [],
        seedRecords: [],
        filtered: 0,
        invalid: 0,
        bridgeIds: [],
      };
      if (baselineOnly) {
        const conversationId = rawConversationId(raw);
        const identities = rawIdentityKeys(raw);
        const bridgeId = typeof raw.bridgeId === 'string' ? raw.bridgeId : '';
        if (!conversationId || !identities.length) {
          entry.invalid += 1;
        } else {
          entry.seedRecords.push({ conversationId, identities });
          if (bridgeId) entry.bridgeIds.push(bridgeId);
        }
        groups.set(account.partition, entry);
        continue;
      }
      const normalized = normalizeDouyinMessage(raw, {
        accountId,
        imAccountId,
        robotKey: robot,
        accountScope: account.partition,
      });
      if (normalized.ok) {
        entry.records.push(normalized.record);
        if (normalized.bridgeId) entry.bridgeIds.push(normalized.bridgeId);
      } else if (normalized.filtered) {
        entry.filtered += 1;
        const conversationId = rawConversationId(raw);
        if (conversationId) {
          entry.filteredRecords.push({
            conversationId,
            identities: rawIdentityKeys(raw),
          });
        }
        if (normalized.bridgeId) entry.bridgeIds.push(normalized.bridgeId);
      } else {
        entry.invalid += 1;
      }
      groups.set(account.partition, entry);
    }
    const at = now();
    for (const group of groups.values()) {
      let result;
      try {
        result = await store.transaction((draft) => {
          const current = draft.accounts[group.partition];
          if (!current) throw new DouyinDmStoreError('DY_ACCOUNT_INVALID', '账号状态不存在');
          if (draft.currentAccountKey !== current.partition) {
            throw new DouyinDmStoreError('DY_STALE', '账号已变化');
          }
          let enqueued = 0;
          let duplicates = 0;
          let seeded = 0;
          for (const item of group.seedRecords) {
            const conversation = ensureDyConversation(current, {
              conversationId: item.conversationId,
              conversationType: 1,
              inboxType: 0,
              adopted: true,
              now: at,
            });
            for (const identity of item.identities) addSeen(conversation, identity);
            seeded += 1;
          }
          let lastMessageAt = 0;
          for (const record of group.records) {
            const conversation = ensureDyConversation(current, {
              conversationId: record.conversationId,
              conversationType: record.conversationType,
              inboxType: record.inboxType,
              peerName: record.senderName,
              adopted: current.discovery.baselineComplete === true,
              now: at,
            });
            const identities = douyinIdentityKeys(record);
            const seen = new Set(conversation.seenIds);
            if (identities.some((value) => seen.has(value))) {
              duplicates += 1;
              continue;
            }
            const key = makeDyMessageKey({
              robotKey: draft.robotKey,
              accountScope: current.partition,
              conversationId: record.conversationId,
              serverMessageId: record.serverMessageId,
              clientMessageId: record.clientMessageId,
              sequence: record.sequence,
            });
            if (current.messages[key]) {
              duplicates += 1;
              for (const identity of identities) addSeen(conversation, identity);
              continue;
            }
            const message = {
              key,
              shortId: shortDyMessageId(key),
              accountScope: current.partition,
              conversationKey: conversation.key,
              conversationId: record.conversationId,
              conversationType: record.conversationType,
              inboxType: record.inboxType,
              accountId: record.accountId,
              imAccountId: record.imAccountId,
              bridgeId: record.bridgeId,
              serverMessageId: record.serverMessageId,
              clientMessageId: record.clientMessageId,
              sequence: record.sequence,
              senderId: record.senderId,
              senderName: record.senderName,
              sentAt: record.sentAt,
              sentAtMs: record.sentAtMs,
              contentType: record.contentType,
              text: record.text,
              mediaReferences: record.mediaReferences,
              sourceStatus: record.sourceStatus,
              status: 'unfinished',
              deliveryState: 'queued',
              createdAt: at,
              completedAt: null,
            };
            current.messages[key] = message;
            for (const identity of identities) addSeen(conversation, identity);
            enqueued += 1;
            if (record.sentAtMs > lastMessageAt) lastMessageAt = record.sentAtMs;
            if (!conversation.lastMessageAt || record.sentAtMs > conversation.lastMessageAt) {
              conversation.lastMessageAt = record.sentAtMs;
            }
            if (!current.discovery.lastMessageAt
              || record.sentAtMs > current.discovery.lastMessageAt) {
              current.discovery.lastMessageAt = record.sentAtMs;
            }
          }
          for (const item of group.filteredRecords) {
            const key = makeDyConversationKey(item.conversationId);
            const conversation = current.conversations[key];
            if (!conversation) continue;
            for (const identity of item.identities) addSeen(conversation, identity);
          }
          if (group.invalid > 0) {
            current.discovery.gap = { code: 'DY_MESSAGE_INVALID', at };
            if (!current.discovery.baselineComplete) {
              draft.baseline.gap = { code: 'DY_MESSAGE_INVALID', at };
            }
          }
          current.updatedAt = at;
          return {
            enqueued, duplicates, seeded, invalid: group.invalid,
            filtered: group.filtered, lastMessageAt,
          };
        }, { guard: () => !disposed && isActive() !== false });
      } catch (error) {
        if (isCapacityCode(error?.code)) {
          setState('paused_capacity', error.code);
          log('error', { phase: 'check', action: 'failed', errorCode: safeCode(error.code) });
        } else {
          setState('error', error?.code || 'DY_WRITE_FAILED');
        }
        stopWorker().catch(() => {});
        continue;
      }
      if (result.enqueued > 0 && result.lastMessageAt > 0) {
        lastMessageAt = Math.max(Number(lastMessageAt) || 0, result.lastMessageAt);
      }
      if (result.seeded > 0) {
        log('persist', {
          phase: 'baseline', action: 'completed',
          counts: { messages: result.seeded },
          bools: { baselineOnly: true },
        });
      }
      if (result.enqueued > 0) {
        log('enqueue', {
          phase: 'live', action: 'enqueued',
          counts: { newMessages: result.enqueued, duplicates: result.duplicates },
          bools: { replay: event.replay === true, baselineOnly: false },
        });
      }
      if (result.duplicates > 0) {
        log('dedupe', {
          phase: 'live', action: 'deduped',
          counts: { duplicates: result.duplicates },
          bools: { deduped: true },
        });
      }
      const ackIds = group.bridgeIds.filter((value) => typeof value === 'string' && value);
      if (ackIds.length && worker) {
        try {
          await worker.request('ack', { ids: ackIds });
        } catch (error) {
          setState('error', error?.code === 'REQUEST_CANCELLED' ? 'DY_CANCELLED' : 'DY_NETWORK');
        }
      }
      if (stateName === 'paused_capacity') {
        try {
          const counters = store.statusCounters();
          if (counters.unfinished < store.limits.maxUnfinished) {
            setState('catching_up', 'DY_CATCHUP');
            schedule(1);
          }
        } catch { /* capacity remains visible */ }
      }
    }
    if (unfilteredInvalid > 0) {
      lastDiscoveryGap = 'DY_MESSAGE_INVALID';
      lastLimited = true;
    }
    if (identityMismatch > 0) {
      log('error', { phase: 'live', action: 'ignored', errorCode: 'DY_AUTH' });
    }
    if (temporaryLogin) {
      if (baselineOnly) temporarySeedSeen = true;
      scheduleTemporaryClose(baselineOnly ? 250 : 1000);
    }
    if (!baselineOnly && canAutoDeliver()) {
      try {
        await delivery.pump({ guard: () => canAutoDeliver() });
      } catch { /* delivery state remains visible */ }
    }
  }

  function addSeen(conversation, identity) {
    if (!identity || conversation.seenIds.includes(identity)) return;
    conversation.seenIds.push(identity);
    while (conversation.seenIds.length > 2000) conversation.seenIds.shift();
  }

  function rawConversationId(raw) {
    const value = raw?.conversationId ?? raw?.threadId;
    if (typeof value !== 'string' || !value || value.length > 512
      || /[\u0000-\u001f]/.test(value)) return '';
    return value;
  }

  function rawIdentityKeys(raw) {
    const keys = [];
    for (const [prefix, value] of [
      ['sid', raw?.serverMessageId],
      ['cid', raw?.clientMessageId],
      ['seq', raw?.sequence],
    ]) {
      const text = typeof value === 'number'
        ? (Number.isSafeInteger(value) && value >= 0 ? String(value) : '')
        : (typeof value === 'string' ? value : '');
      if (text && text !== '0' && text.length <= 512 && !/[\u0000-\u001f]/.test(text)) {
        keys.push(`${prefix}:${text}`);
      }
    }
    return keys;
  }

  function confirmedMessageAccount() {
    const account = currentAccountRecord();
    if (!account?.partition) return null;
    if (verifiedPartition !== account.partition) return null;
    if (!account.platformAccountId || !account.imAccountId) return null;
    return account;
  }

  async function handleFailure(run, error) {
    if (!isCurrent(run)) return;
    const rawCode = String(error?.code || '');
    if (rawCode === 'REQUEST_CANCELLED' || rawCode === 'REQUEST_STALE') return;
    const code = safeCode(rawCode);
    if (code === 'DY_CANCELLED' || code === 'DY_STALE') return;
    if (rawCode === 'REQUEST_BUDGET' || code === 'DY_BUDGET') {
      nextRetryAt = Number.isFinite(error?.nextAllowedAt) ? error.nextAllowedAt : nextRetryAt;
      setState('catching_up', 'DY_BUDGET');
      return;
    }
    if (rawCode === 'REQUEST_COOLDOWN') {
      nextRetryAt = Number.isFinite(error?.nextAllowedAt) ? error.nextAllowedAt : nextRetryAt;
      setState('backoff', 'DY_COOLDOWN');
      return;
    }
    if (code === 'DY_AUTH' || code === 'DY_NO_LOGIN') {
      verifiedPartition = '';
      setState('waiting_login', code);
      faultCycle = code;
      return;
    }
    if (code === 'DY_CHALLENGE') {
      verifiedPartition = '';
      setState('waiting_verification', code);
      noteVerificationDeadline(
        lastLoginStatus?.expiresAt,
        lastLoginStatus?.verificationAvailable === false
          ? VERIFICATION_COMPLETION_MAX_MS : VERIFICATION_MAX_MS,
      );
      faultCycle = code;
      if (temporaryLogin) scheduleTemporaryClose();
      return;
    }
    if (isCapacityCode(code)) {
      setState('paused_capacity', code);
      faultCycle = code;
      stopWorker().catch(() => {});
      return;
    }
    if (['DY_STATE_CORRUPT', 'DY_STATE_UNSUPPORTED', 'DY_STATE_READ_FAILED',
      'DY_WRITE_FAILED', 'DY_MODULE_UNAVAILABLE', 'DY_POLICY_UNAVAILABLE',
      'DY_RUNTIME_UNSUPPORTED'].includes(code)) {
      setState('error', code);
      faultCycle = code;
      return;
    }
    backoffLevel += 1;
    const exponential = Math.min(30 * 60_000, 60_000 * (2 ** Math.min(backoffLevel - 1, 6)));
    const retry = Number(error?.retryAfterMs) || 0;
    const nextAllowed = Number.isFinite(error?.nextAllowedAt) ? error.nextAllowedAt : 0;
    const policyDelay = nextAllowed > now() ? nextAllowed - now() : 0;
    nextRetryAt = now() + Math.max(60_000, exponential, retry, policyDelay);
    setState('backoff', code);
    faultCycle = code;
    log('error', { phase: 'check', action: 'failed', errorCode: code, attempts: backoffLevel });
  }

  async function runRound(run) {
    await ready;
    if (!isCurrent(run)) return;
    if (store.loadError?.()) {
      setState('error', store.loadError().code || 'DY_STATE_CORRUPT');
      return;
    }
    const config = readConfig();
    recoverySeconds = config.recoveryIntervalSeconds;
    lastCheckAt = now();
    log('request', { phase: 'check', action: 'requested', at: lastCheckAt });
    if (!config.enabled) {
      setState('disabled', 'DY_DISABLED');
      return;
    }
    if (verificationHeld()) {
      setState('waiting_verification', reasonCode || 'DY_CHALLENGE');
      return;
    }
    if (!(await ensureTarget(run, config))) {
      if (canAutoDeliver()) {
        await delivery.pump({ guard: () => isCurrent(run) && canAutoDeliver() }).catch(() => {});
      }
      return;
    }
    if (!isCurrent(run)) return;
    const pruneAt = now();
    if (lastPruneAt === 0 || pruneAt - lastPruneAt >= 60 * 60_000) {
      lastPruneAt = pruneAt;
      try {
        await store.prune(pruneAt, { guard: () => isCurrent(run) });
      } catch { /* capacity remains visible */ }
    }
    await refreshPolicy();
    if (!isCurrent(run)) return;
    if (policySnapshot && Number.isFinite(policySnapshot.nextAllowedAt)) {
      nextRetryAt = Math.max(nextRetryAt, Number(policySnapshot.nextAllowedAt) || 0);
    }
    if (policySnapshot?.paused) {
      setState('backoff', policySnapshot.cooldownReason === 'challenge'
        ? 'DY_CHALLENGE' : 'DY_COOLDOWN');
      return;
    }
    const instance = await ensureWorker();
    if (!isCurrent(run)) return;
    const account = currentAccountRecord();
    try {
      if (account?.platformAccountId) {
        setState('catching_up', 'DY_CATCHUP');
        await instance.request('recover', { accountId: account.platformAccountId });
      } else {
        setState('waiting_login', 'DY_NO_LOGIN');
      }
    } catch (error) {
      throw error;
    }
    if (run.manual && account?.platformAccountId) {
      try {
        await instance.request('check', {});
      } catch (error) {
        if (!isCurrent(run)) return;
        const code = safeCode(error?.code);
        if (!['DY_BUDGET', 'DY_COOLDOWN', 'DY_CATCHUP'].includes(code)) throw error;
      }
    }
    if (!isCurrent(run)) return;
    if (canAutoDeliver()) {
      await delivery.pump({ guard: () => isCurrent(run) && canAutoDeliver() }).catch(() => {});
    }
  }

  function runCheck(manual) {
    if (disposed) return Promise.resolve(getStatus());
    if (roundPromise) return roundPromise;
    running = true;
    const run = {
      generation,
      controller: new AbortController(),
      manual: manual === true,
    };
    activeRound = run;
    let promise;
    promise = (async () => {
      try {
        await runRound(run);
      } catch (error) {
        await handleFailure(run, error);
      } finally {
        await refreshPolicy();
        if (activeRound === run) activeRound = null;
        if (roundPromise === promise) roundPromise = null;
        if (running && !disposed) scheduleNext();
      }
      return getStatus();
    })();
    roundPromise = promise;
    return promise;
  }

  function check() {
    return runCheck(true);
  }

  function start() {
    if (disposed) return getStatus();
    running = true;
    deliverySuppressed = false;
    temporaryLogin = false;
    clearTemporaryClose();
    const config = readConfig();
    recoverySeconds = config.recoveryIntervalSeconds;
    if (!config.enabled) {
      setState('disabled', 'DY_DISABLED');
      clearTimer();
      return getStatus();
    }
    if (!ownerTarget()) setState('waiting_owner', 'DY_NO_OWNER');
    else setState('initializing', 'DY_BASELINE');
    refreshPolicy().catch(() => {});
    if (autoSchedule) schedule(1);
    return getStatus();
  }

  function pause(code = 'DY_PAUSED') {
    running = false;
    generation += 1;
    deliverySuppressed = !hasInteractionDemand();
    temporaryLogin = false;
    clearTemporaryClose();
    clearTimer();
    try { activeRound?.controller?.abort(); } catch { /* ignore */ }
    activeRound = null;
    setState('disabled', code);
    if (hasInteractionDemand()) worker?.request('setConsumers', { dmEnabled: false }).catch(() => {});
    else stopWorker().catch(() => {});
    return getStatus();
  }

  async function drainActiveRound() {
    const active = roundPromise;
    if (!active) return;
    try { await active; } catch { /* failures are reflected in state */ }
  }

  async function saveConfig(body = {}) {
    if (disposed) throw new DouyinDmStoreError('DY_STALE', '私信服务已停用');
    const request = isObject(body) ? body : {};
    const patch = {};
    if (request.enabled !== undefined) patch.enabled = request.enabled === true;
    let interval;
    if (request.recoveryIntervalSeconds !== undefined) {
      interval = Math.floor(Number(request.recoveryIntervalSeconds));
    } else if (request.pollSeconds !== undefined) {
      interval = Math.floor(Number(request.pollSeconds));
    }
    if (interval !== undefined) {
      if (!Number.isFinite(interval) || interval < DY_MIN_RECOVERY_SECONDS
        || interval > DY_MAX_RECOVERY_SECONDS) {
        throw new DouyinDmStoreError('DY_CONFIG', '恢复间隔需在 180-3600 秒之间');
      }
      patch.recoveryIntervalSeconds = interval;
      patch.pollSeconds = interval;
    }
    if (request.nodePath !== undefined) patch.nodePath = sanitizeNodePath(request.nodePath);
    if (request.nodePath !== undefined || request.enabled === true) workerError = '';
    const previous = readConfig();
    if (Object.keys(patch).length) {
      const sharedPatch = {};
      if (patch.enabled !== undefined) sharedPatch.douyinDmEnabled = patch.enabled;
      if (patch.recoveryIntervalSeconds !== undefined) {
        sharedPatch.douyinDmRecoveryIntervalSeconds = patch.recoveryIntervalSeconds;
      }
      if (patch.nodePath !== undefined) sharedPatch.douyinDmNodePath = patch.nodePath;
      if (Object.keys(sharedPatch).length) {
        await persistSharedConfig(sharedPatch, () => !disposed);
      }
      await store.setConfig(patch, { guard: () => !disposed });
    }
    log('config', { phase: 'target', action: 'saved', bools: { ok: true } });
    const next = readConfig();
    if (worker && consumersManaged) await worker.request('setConsumers', { dmEnabled: next.enabled });
    recoverySeconds = next.recoveryIntervalSeconds;
    const nodeChanged = next.nodePath !== previous.nodePath;
    if (nodeChanged && worker) await stopWorker();
    if (patch.enabled !== undefined) {
      if (next.enabled) {
        running = true;
        deliverySuppressed = false;
        temporaryLogin = false;
        clearTemporaryClose();
        if (!ownerTarget()) setState('waiting_owner', 'DY_NO_OWNER');
        else setState('initializing', 'DY_BASELINE');
        if (autoSchedule) schedule(1);
      } else {
        pause('DY_DISABLED');
        await drainActiveRound();
      }
    } else if (nodeChanged && next.enabled && running) {
      schedule(1);
    }
    await refreshPolicy();
    return { ok: true, config: readConfig(), dm: getStatus() };
  }

  async function applyTarget({ targetKind, groupId }) {
    const owner = ownerTarget();
    if (!owner) throw new DouyinDmStoreError('DY_NO_OWNER', '尚未绑定主人私聊');
    if (!(await ownerOk(owner))) {
      throw new DouyinDmStoreError('DY_OWNER_REQUIRED', '当前用户不是机器人主人');
    }
    const kind = targetKind === 'group' ? 'group' : 'c2c';
    let name = '';
    if (kind === 'group') {
      const group = await verifyGroup(groupId);
      name = group.name;
    }
    await store.bindOwner(owner, { guard: () => !disposed });
    await delivery.materializeBacklog({ guard: () => !disposed });
    return store.setTarget({
      targetKind: kind,
      target: kind === 'group' ? groupId : owner,
      groupName: name,
    }, { guard: () => !disposed });
  }

  async function setTarget(body = {}) {
    if (disposed) throw new DouyinDmStoreError('DY_STALE', '私信服务已停用');
    const request = isObject(body) ? body : {};
    const kind = request.targetKind === 'group' || request.kind === 'group'
      || request.sendToGroup === true ? 'group' : 'c2c';
    const groupId = request.groupId ?? request.target ?? '';
    const binding = await applyTarget({ targetKind: kind, groupId });
    await store.setConfig({ targetKind: kind, groupId: kind === 'group' ? groupId : '' }, {
      guard: () => !disposed,
    });
    log('config', { phase: 'target', action: 'saved', targetKind: kind, bools: { ok: true } });
    return {
      ok: true,
      targetKind: kind,
      sendToGroup: kind === 'group',
      groupId: kind === 'group' ? String(groupId || '') : '',
      version: binding.version,
      dm: getStatus(),
    };
  }

  async function groups() {
    let listed = { groups: [], selected: { sendToGroup: false, groupId: '' } };
    try {
      listed = await groupCatalog.list();
    } catch {
      listed = { groups: [], selected: { sendToGroup: false, groupId: '' } };
    }
    const normalized = (Array.isArray(listed.groups) ? listed.groups : []).map((row) => {
      if (!isObject(row)) return null;
      const id = String(row.id ?? row.groupOpenid ?? row.groupId ?? row.chatId ?? '');
      if (!id || id.length > 512) return null;
      return {
        id,
        name: String(row.name ?? row.note ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 128),
      };
    }).filter(Boolean).slice(0, 200);
    let binding = { targetKind: 'c2c', target: '', version: 0 };
    try { binding = store.binding(); } catch { /* no state */ }
    return {
      groups: normalized,
      selected: {
        sendToGroup: binding.targetKind === 'group',
        groupId: binding.targetKind === 'group' ? String(binding.target || '') : '',
      },
    };
  }

  async function clearRecovery() {
    if (!requestPolicy || typeof requestPolicy.clearManualRecovery !== 'function') {
      return { ok: false, errorCode: 'DY_POLICY_UNAVAILABLE' };
    }
    const scope = policyScope();
    if (!scope) return { ok: false, errorCode: 'DY_NO_LOGIN' };
    try {
      const result = await requestPolicy.clearManualRecovery({ ...scope });
      await refreshPolicy();
      return { ok: true, result };
    } catch {
      return { ok: false, errorCode: 'DY_POLICY_UNAVAILABLE' };
    }
  }

  function safeLoginStatus(includePng = false) {
    if (verificationDeadlineAt > 0 && now() >= verificationDeadlineAt
      && VERIFICATION_KINDS.has(lastLoginStatus?.verificationKind)) {
      clearVerificationUrl();
      clearLoginVerification();
      resetVerificationDeadline();
      lastLoginStatus = {
        ...lastLoginStatus, state: 'expired', errorCode: 'DY_CHALLENGE',
      };
      delete lastLoginStatus.pngDataUrl;
      setState('waiting_login', 'DY_CHALLENGE');
    }
    lastLoginStatus = mergeLoginState(lastLoginStatus, lastLoginStatus, now());
    const out = sanitizeLogin(lastLoginStatus, includePng);
    if (!includePng) delete out.pngDataUrl;
    return out;
  }

  async function loginStatus(includePng = false) {
    return safeLoginStatus(includePng);
  }

  async function loginStart() {
    if (disposed) throw new DouyinDmStoreError('DY_STALE', '私信服务已停用');
    api.interactionInvalidate?.();
    verifiedPartition = '';
    clearVerificationUrl();
    resetVerificationDeadline();
    clearLoginVerification();
    interactionLoggedOut = false;
    const config = readConfig();
    temporaryLogin = !(config.enabled && running || hasInteractionDemand());
    temporarySeedSeen = false;
    deliverySuppressed = false;
    clearTemporaryClose();
    const instance = await ensureWorker();
    log('auth', { phase: 'login', action: 'requested' });
    lastLoginStatus = ['success', 'valid'].includes(lastLoginStatus?.state)
      ? { state: 'starting' }
      : mergeLoginState(lastLoginStatus, { state: 'starting' }, now());
    const revisionBefore = loginRevision;
    const result = await instance.request('loginStart', {});
    await eventTail.catch(() => {});
    if (loginRevision === revisionBefore) {
      const login = isObject(result?.login) ? result.login : result;
      if (isObject(login)) {
        lastLoginStatus = mergeLoginState(lastLoginStatus, login, now());
      }
    }
    if (temporaryLogin && temporarySeedSeen) scheduleTemporaryClose(250);
    return safeLoginStatus(true);
  }

  async function loginCancel() {
    loginRevision += 1;
    clearVerificationUrl();
    resetVerificationDeadline();
    clearLoginVerification();
    if (!worker) {
      lastLoginStatus = mergeLoginState(lastLoginStatus, { state: 'cancelled' }, now());
      return safeLoginStatus(false);
    }
    const result = await worker.request('loginCancel', {});
    const login = isObject(result?.login) ? result.login : result;
    if (isObject(login)) {
      lastLoginStatus = mergeLoginState(lastLoginStatus, login, now());
    } else {
      lastLoginStatus = mergeLoginState(lastLoginStatus, { state: 'cancelled' }, now());
    }
    log('auth', { phase: 'login', action: 'skipped' });
    if (temporaryLogin) scheduleTemporaryClose();
    return safeLoginStatus(false);
  }

  async function loginInspect() {
    const instance = await ensureWorker();
    const revisionBefore = loginRevision;
    const value = await instance.request('loginInspect', {});
    await eventTail.catch(() => {});
    if (loginRevision === revisionBefore) {
      const login = isObject(value?.login) ? value.login : value;
      if (isObject(login)) {
        lastLoginStatus = mergeLoginState(lastLoginStatus, login, now());
        loginRevision += 1;
      }
    }
    log('auth', {
      phase: 'login',
      action: lastLoginStatus.state === 'valid' || lastLoginStatus.state === 'success'
        ? 'accepted' : 'failed',
      errorCode: lastLoginStatus.errorCode,
    });
    return safeLoginStatus(false);
  }

  function pendingQrVerificationOpen() {
    const login = isObject(lastLoginStatus) ? lastLoginStatus : {};
    return login.verificationKind === 'qr-mfa'
      && login.verificationAvailable === true
      && verificationDeadlineAt > now();
  }

  function verificationOpenStale(token, openSeq, instance) {
    return disposed || isActive() === false
      || token !== verificationGeneration
      || openSeq !== verificationOpenSeq
      || worker !== instance
      || !pendingQrVerificationOpen();
  }

  async function verificationOpen() {
    if (disposed) throw new DouyinDmStoreError('DY_STALE', '私信服务已停用');
    if (verificationUrl && verificationUrlExpiresAt <= now()) clearVerificationUrl();
    if (!pendingQrVerificationOpen()) {
      throw new DouyinDmStoreError('DY_CHALLENGE', '当前没有可用的扫码安全验证');
    }
    const token = verificationGeneration;
    const openSeq = ++verificationOpenSeq;
    const instance = await ensureWorker();
    if (verificationOpenStale(token, openSeq, instance)) {
      throw new DouyinDmStoreError('DY_STALE', '安全验证页请求已失效');
    }
    const result = await instance.request('verificationOpen', {});
    if (verificationOpenStale(token, openSeq, instance)) {
      throw new DouyinDmStoreError('DY_STALE', '安全验证页请求已失效');
    }
    const url = safeVerificationUrl(result?.url);
    if (!url || result?.verificationKind !== 'qr-mfa'
      || result?.verificationAvailable !== true) {
      if (verificationGeneration === token && openSeq === verificationOpenSeq) {
        clearVerificationUrl();
      }
      throw new DouyinDmStoreError('DY_CHALLENGE', '安全验证页暂不可用');
    }
    const at = now();
    const loginExpiry = Number(lastLoginStatus?.expiresAt);
    let expiresAt = Math.min(at + VERIFICATION_MAX_MS, verificationDeadlineAt);
    if (Number.isFinite(loginExpiry) && loginExpiry > at) {
      expiresAt = Math.min(expiresAt, Math.floor(loginExpiry));
    }
    if (!(expiresAt > at)) {
      throw new DouyinDmStoreError('DY_CHALLENGE', '安全验证页已过期');
    }
    verificationUrl = url;
    verificationUrlExpiresAt = expiresAt;
    return {
      ok: true,
      verificationKind: 'qr-mfa',
      verificationAvailable: true,
      url,
    };
  }

  async function loginManual() {
    throw new DouyinDmStoreError('DY_AUTH', '抖音暂不支持导入手动登录信息');
  }

  async function loginLogout() {
    interactionLoggedOut = true;
    api.interactionInvalidate?.();
    clearVerificationUrl();
    const instance = worker || await (async () => {
      try { return await ensureWorker(); } catch { return null; }
    })();
    if (instance) {
      try { await instance.request('loginLogout', {}); } catch { /* local logout still applies */ }
    }
    running = false;
    generation += 1;
    loginRevision += 1;
    temporaryLogin = false;
    clearTemporaryClose();
    deliverySuppressed = true;
    clearTimer();
    try { activeRound?.controller?.abort(); } catch { /* ignore */ }
    activeRound = null;
    await stopWorker();
    verifiedPartition = '';
    lastLoginStatus = { state: 'missing' };
    setState('waiting_login', 'DY_LOGOUT');
    log('auth', { phase: 'login', action: 'completed' });
    return { ok: true, login: safeLoginStatus(false), dm: getStatus() };
  }

  function getStatus() {
    const config = readConfig();
    let binding = { ownerTarget: null, target: null, targetKind: 'c2c', version: 0 };
    let discovery = null;
    let accountEpoch = null;
    let sessionVersion = null;
    let accountVersion = 0;
    let platformAccountId = '';
    let imAccountId = '';
    let counters = null;
    let accountLastMessageAt = null;
    try {
      const current = store.read((value) => value);
      binding = current.binding || binding;
      accountEpoch = current.accountEpoch ?? null;
      sessionVersion = numericSessionVersion(current.sessionVersion);
      accountVersion = Number(current.accountVersion) || 0;
      counters = store.statusCounters();
      const account = current.currentAccountKey
        ? current.accounts[current.currentAccountKey] : null;
      platformAccountId = account?.platformAccountId || '';
      imAccountId = account?.imAccountId || '';
      accountLastMessageAt = account?.discovery?.lastMessageAt ?? null;
      if (account) {
        discovery = {
          phase: account.discovery?.phase || 'idle',
          baselineComplete: account.discovery?.baselineComplete === true,
          gap: account.discovery?.gap?.code || null,
          limited: account.discovery?.baselineComplete !== true
            || !!(account.discovery?.gap),
          coverage: {
            knownWindow: account.discovery?.baselineComplete === true,
            missingHistory: account.discovery?.baselineComplete !== true
              || !!(account.discovery?.gap),
          },
        };
      } else {
        discovery = {
          phase: current.baseline?.complete ? 'complete' : 'idle',
          baselineComplete: current.baseline?.complete === true,
          gap: current.baseline?.gap?.code || null,
          limited: current.baseline?.complete !== true || !!(current.baseline?.gap),
          coverage: {
            knownWindow: current.baseline?.complete === true,
            missingHistory: current.baseline?.complete !== true || !!(current.baseline?.gap),
          },
        };
      }
    } catch {
      counters = null;
    }
    const queue = delivery.status();
    const login = safeLoginStatus(false);
    if (sessionVersion !== null) login.sessionVersion = sessionVersion;
    if (accountEpoch !== null) login.accountEpoch = accountEpoch;
    const verified = Boolean(platformAccountId)
      && verifiedPartition === (currentAccountRecord()?.partition || '');
    const connectionLastMessageAt = Math.max(
      Number(lastMessageAt) || 0, Number(accountLastMessageAt) || 0,
    ) || null;
    const connectionOnline = verified && lastWorkerStatus?.state === 'online';
    return {
      provider: { id: PROVIDER_ID, transport: 'stream' },
      config: {
        enabled: config.enabled,
        pollSeconds: config.pollSeconds,
        recoveryIntervalSeconds: config.recoveryIntervalSeconds,
        nodePath: config.nodePath,
        targetKind: config.targetKind,
      },
      login,
      state: stateName,
      reasonCode: reasonCode ? safeCode(reasonCode) : '',
      reasonText: reasonCode ? reasonText(reasonCode) : '',
      lastCheckAt: lastCheckAt || null,
      lastSuccessAt,
      nextRetryAt: ((stateName === 'catching_up' || stateName === 'watching_limited')
        && catchupAt ? catchupAt : nextRetryAt) || null,
      account: {
        loggedIn: Boolean(platformAccountId),
        verified,
        mask: maskTarget(platformAccountId),
        imMask: maskTarget(imAccountId),
        sessionVersion,
        accountEpoch,
        accountVersion,
      },
      binding: {
        bound: !!(binding.ownerTarget),
        mask: maskTarget(binding.ownerTarget),
        version: Number(binding.version) || 0,
      },
      destination: {
        kind: binding.targetKind === 'group' ? 'group' : 'c2c',
        label: binding.targetKind === 'group'
          ? (binding.groupName || '群聊') : '主人私聊',
      },
      discovery,
      queue: queue.queue || {},
      connection: {
        state: lastWorkerStatus?.state || (verified ? 'online' : 'offline'),
        online: connectionOnline,
        lastMessageAt: connectionLastMessageAt,
        lastRecoveryAt,
        nextReconnectAt: connectionOnline || !config.enabled || !running
          ? null : (nextRetryAt || null),
      },
      polling: {
        seconds: config.recoveryIntervalSeconds,
        effectiveSeconds: effectiveRecoverySeconds(),
        requestBudget: DY_REQUEST_BUDGET,
        paused: policySnapshot?.paused === true,
        pauseReason: policySnapshot?.pauseReason || null,
        cooldownReason: policySnapshot?.cooldownReason || null,
        nextAllowedAt: policySnapshot?.nextAllowedAt ?? null,
      },
      migration: { complete: true, providerId: PROVIDER_ID },
      dm: {
        state: queue.state,
        binding: queue.binding,
        destination: queue.destination,
        queue: queue.queue,
        rate: queue.rate,
      },
      accountEpoch,
      sessionVersion,
      accountVersion,
      worker: lastWorkerStatus,
      runtime: lastPreflight,
      diagnostic: {
        acceptanceAvailable: acceptance !== null && !acceptanceUnavailable
          && (typeof acceptance.diagnostic !== 'function' || acceptance.diagnostic() === 'ok'),
        limited: lastLimited || stateName === 'watching_limited',
        gap: lastDiscoveryGap || discovery?.gap || null,
      },
      requestPolicy: policySnapshot ? {
        paused: policySnapshot.paused === true,
        cooldownReason: policySnapshot.cooldownReason || null,
        nextAllowedAt: policySnapshot.nextAllowedAt ?? null,
        effectiveIntervalSeconds: policySnapshot.effectiveIntervalSeconds ?? null,
      } : null,
    };
  }

  async function acceptanceSnapshot({ limit = 200 } = {}) {
    if (!acceptance) {
      return {
        available: false,
        diagnostic: 'diagnostic_unavailable',
        events: [],
        count: 0,
      };
    }
    try {
      return acceptance.snapshot({ limit });
    } catch {
      return {
        available: false,
        diagnostic: 'diagnostic_unavailable',
        events: [],
        count: 0,
      };
    }
  }

  function observe(msg) {
    let observed = false;
    try { observed = groupCatalog.observe(msg) === true; } catch { observed = false; }
    return { ok: true, observed };
  }

  async function claim(msg, options = {}) {
    try {
      const result = await delivery.claim(msg, options);
      log('claim', {
        phase: 'send',
        action: result.sent > 0 ? 'sent' : 'skipped',
        targetKind: 'c2c',
        counts: { sent: Number(result.sent) || 0, pending: Number(result.blocked) || 0 },
      });
      return result;
    } catch (error) {
      log('claim', { phase: 'send', action: 'failed', errorCode: safeCode(error?.code), targetKind: 'c2c' });
      throw error;
    }
  }

  async function view(msg, options = {}) {
    const result = await delivery.view(msg, options);
    log('view', {
      phase: 'send',
      action: result.ok ? 'completed' : 'failed',
      counts: { sent: Number(result.sent) || 0 },
    });
    return result;
  }

  async function sendTest(msg) {
    try {
      const result = await delivery.sendTest(msg, { guard: () => !disposed });
      const action = result.state === 'sent' ? 'sent'
        : result.state === 'pending' ? 'pending'
          : result.state === 'unknown' ? 'unknown' : 'failed';
      log('delivery', {
        phase: 'send',
        action,
        bools: { ok: result.ok === true, hostSent: result.state === 'sent', userConfirmed: false },
        counts: { sent: Number(result.sent) || 0 },
      });
      return { ...result, dm: getStatus() };
    } catch (error) {
      log('delivery', { phase: 'send', action: 'failed', errorCode: safeCode(error?.code) });
      throw error;
    }
  }

  function pendingSummary(options = {}) {
    return delivery.pendingSummary(options);
  }

  async function deactivate() {
    if (disposed) return getStatus();
    disposed = true;
    api.interactionStop?.();
    running = false;
    generation += 1;
    temporaryLogin = false;
    deliverySuppressed = true;
    clearTemporaryClose();
    clearTimer();
    try { activeRound?.controller?.abort(); } catch { /* ignore */ }
    activeRound = null;
    try { delivery.deactivate?.(); } catch { /* ignore */ }
    await drainActiveRound();
    await stopWorker();
    setState('disabled', 'DY_PAUSED');
    log('reload', { phase: 'stop', action: 'drained' });
    try { await acceptance?.flush?.(); } catch { /* diagnostics are best effort */ }
    try { acceptance?.deactivate?.(); } catch { /* ignore */ }
    return getStatus();
  }

  async function flush() {
    await drainActiveRound();
    await Promise.allSettled([
      settings.flush?.(),
      store.flush?.(),
      delivery.flush?.(),
      acceptance?.flush?.(),
      requestPolicy?.flush?.(),
      api.interactionFlush?.(),
    ]);
  }

  const api = {
    ready,
    getStatus,
    loginStatus,
    loginStart,
    loginCancel,
    loginInspect,
    verificationOpen,
    loginManual,
    loginLogout,
    saveConfig,
    groups,
    setTarget,
    check,
    sendTest,
    clearRecovery,
    acceptance: acceptanceSnapshot,
    observe,
    pendingSummary,
    claim,
    view,
    deactivate,
    flush,
    start,
    pause,
    interactionSession,
    interactionSessionCurrent,
    interactionRelease: async () => {
      if (!readConfig().enabled && !hasInteractionDemand() && !temporaryLogin) await stopWorker();
    },
    _internal: {
      store,
      delivery,
      get worker() { return worker; },
      get acceptance() { return acceptance; },
    },
  };
  // A local account snapshot is deliberately separate from public redacted status.
  function interactionSessionCurrent(snapshot) {
    const current = currentAccountRecord();
    return !disposed && !interactionLoggedOut && isActive() !== false
      && worker === snapshot.worker && workerGeneration === snapshot.workerGeneration
      && current?.platformAccountId === snapshot.uid && current?.accountEpoch === snapshot.epoch
      && current?.sessionVersion === snapshot.sessionVersion
      && verifiedPartition === current?.partition;
  }
  async function interactionSession() {
    await ready;
    if (disposed || isActive() === false || interactionLoggedOut) throw Object.assign(new Error('DYI_AUTH'), { code: 'DYI_AUTH' });
    deliverySuppressed = false;
    clearTemporaryClose();
    temporaryLogin = false;
    const instance = await ensureWorker();
    const dmEnabled = readConfig().enabled;
    consumersManaged = true;
    await instance.request('setConsumers', { dmEnabled });
    let caps = await instance.request('interactionCapabilities', {});
    let current = currentAccountRecord();
    if (!caps.online) {
      if (!current?.platformAccountId) throw Object.assign(new Error('DYI_AUTH'), { code: 'DYI_AUTH' });
      if (!interactionRestore) {
        interactionRestore = instance.request('recover', { accountId: current.platformAccountId })
          .finally(() => { interactionRestore = null; });
      }
      await interactionRestore;
      await eventTail.catch(() => {});
      caps = await instance.request('interactionCapabilities', {});
    }
    current = currentAccountRecord();
    if (!caps.online || !current || caps.providerAccountId !== current.platformAccountId
      || verifiedPartition !== current.partition) throw Object.assign(new Error('DYI_AUTH'), { code: 'DYI_AUTH' });
    const snapshot = {
      uid: current.platformAccountId, epoch: current.accountEpoch, sessionVersion: current.sessionVersion,
      worker: instance, workerGeneration, workerEpoch: caps.accountEpoch,
    };
    snapshot.request = (action, payload) => instance.request(action, {
      ...payload, providerAccountId: snapshot.uid, accountEpoch: snapshot.workerEpoch,
    });
    if (!interactionSessionCurrent(snapshot)) throw Object.assign(new Error('DYI_STALE'), { code: 'DYI_STALE' });
    return snapshot;
  }
  attachDouyinInteraction({
    runtime: api, ctx, settings, sharedStore: interactionSharedStore, dmDelivery: delivery,
    groups: groupCatalog, dataDir: directory, robotKey: robot, isActive: () => !disposed && isActive() !== false,
    now, autoSchedule, initialBarrier, setTimeoutImpl, clearTimeoutImpl,
  });
  ready.then(() => {
    if (disposed || !autoSchedule) return;
    if (readConfig().enabled) start();
  }).catch(() => {});
  return api;
}

export { maskTarget, reasonText, safeCode };
