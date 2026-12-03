import fsDefault from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 1;
export const STATE_FILE = 'bili-interaction-state.json';
export const MAX_UNFINISHED = 1000;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const UID_RE = /^(0|[1-9]\d{0,39})$/;
const CATEGORIES = new Set(['like', 'reply', 'follow']);
const EVENT_STATES = new Set([
  'queued', 'planned', 'batched', 'sending', 'pending', 'unknown', 'failed', 'sent', 'recovery',
]);
const BATCH_STATES = new Set([
  'queued', 'planned', 'sending', 'pending', 'unknown', 'failed', 'sent', 'partial', 'recovery',
]);
const SEGMENT_STATES = new Set([
  'queued', 'planned', 'sending', 'pending', 'unknown', 'failed', 'sent',
]);
const TARGET_KINDS = new Set(['c2c', 'group']);
const NOTIFICATION_STATES = new Set([
  'planned', 'sending', 'sent', 'failed', 'pending', 'unknown',
]);
const SYNC_CYCLE_KEY_RE = /^[a-f0-9]{64}$/;

export class BiliInteractionStoreError extends Error {
  constructor(code = 'BI_STATE_INVALID', message = code, options = {}) {
    super(message);
    this.name = 'BiliInteractionStoreError';
    this.code = code;
    this.cause = options.cause;
  }
}

function fail(code, message = code, options) {
  throw new BiliInteractionStoreError(code, message, options);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function safeText(value, name, max = 2048) {
  const text = String(value ?? '');
  if (!text || text.length > max || /[\u0000-\u001f]/.test(text)) {
    fail('BI_STATE_INVALID', `${name} 格式不合法`);
  }
  return text;
}

function safeUid(value, { optional = false } = {}) {
  if (optional && (value === '' || value === null || value === undefined)) return '';
  const text = String(value ?? '');
  if (!UID_RE.test(text) || text === '0') fail('BI_STATE_INVALID', '账号 UID 格式不合法');
  return text;
}

function finiteTime(value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail('BI_STATE_INVALID', '时间格式不合法');
  }
  return value;
}

function nullableTime(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function requiredTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function safeStringArray(value, name, maxItems, maxChars) {
  if (!Array.isArray(value) || value.length > maxItems) {
    fail('BI_STATE_CORRUPT', `${name} 格式不合法`);
  }
  for (const item of value) safeText(item, name, maxChars);
}

function validateNotificationList(value, name) {
  if (value === undefined) return;
  if (!isObject(value) || Object.keys(value).length > 100) {
    fail('BI_STATE_CORRUPT', `${name} 格式或数量不合法`);
  }
  for (const [key, item] of Object.entries(value)) {
    safeText(key, `${name} 索引`, 512);
    if (!isObject(item)
      || Object.keys(item).sort().join(',') !== 'createdAt,requestId,state'
      || typeof item.requestId !== 'string'
      || !NOTIFICATION_STATES.has(item.state)
      || !requiredTime(item.createdAt)) {
      fail('BI_STATE_CORRUPT', `${name} 记录不合法`);
    }
    safeText(item.requestId, `${name} 请求标识`, 512);
  }
}

function nonNegativeInt(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function assertSafeTree(value, depth = 0, count = { value: 0 }) {
  if (depth > 64 || ++count.value > 200000) fail('BI_STATE_CORRUPT', '互动状态结构超过安全上限');
  if (Array.isArray(value)) {
    for (const item of value) assertSafeTree(item, depth + 1, count);
    return;
  }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(key)) fail('BI_STATE_CORRUPT', '互动状态包含不允许的键');
    assertSafeTree(child, depth + 1, count);
  }
}

export function createCategoryState() {
  return {
    enabled: false,
    enabledEpoch: '',
    baseline: {
      phase: 'idle',
      startedAt: null,
      completedAt: null,
      boundary: null,
      limited: false,
    },
    coverage: { limited: false, gap: false, reason: '', pages: 0 },
    scanCursor: null,
    scanFloor: null,
    scanUpper: null,
    committedBoundary: null,
    scanInProgress: false,
    lastCheckAt: null,
    lastSuccessAt: null,
    reasonCode: 'BI_DISABLED',
    nextDueAt: 0,
    observations: {},
  };
}

export function createInteractionAccount(accountEpoch = '') {
  return {
    accountEpoch: String(accountEpoch || ''),
    categories: {
      like: createCategoryState(),
      reply: createCategoryState(),
      follow: createCategoryState(),
    },
    events: {},
    batches: {},
  };
}

export function createEmptyState(robotKey, now = Date.now()) {
  const robot = safeText(robotKey, '机器人标识', 512);
  return {
    schemaVersion: SCHEMA_VERSION,
    robotKey: robot,
    updatedAt: finiteTime(now),
    currentUid: '',
    target: { kind: 'c2c', groupId: '', version: 0 },
    accounts: {},
  };
}

export function countUnfinished(state) {
  let count = 0;
  for (const account of Object.values(state?.accounts || {})) {
    for (const event of Object.values(account?.events || {})) {
      if (event && event.state !== 'sent') count += 1;
    }
  }
  return count;
}

function validateCategory(value, name) {
  if (!isObject(value)) fail('BI_STATE_CORRUPT', `互动类别 ${name} 状态不合法`);
  if (typeof value.enabled !== 'boolean' || typeof value.scanInProgress !== 'boolean') {
    fail('BI_STATE_CORRUPT', '互动类别开关状态不合法');
  }
  if (value.enabledEpoch !== '' && typeof value.enabledEpoch !== 'string') {
    fail('BI_STATE_CORRUPT', '互动类别代次不合法');
  }
  if (!isObject(value.baseline) || !['idle', 'pending', 'complete'].includes(value.baseline.phase)
    || !nullableTime(value.baseline.startedAt) || !nullableTime(value.baseline.completedAt)
    || !nullableTime(value.baseline.boundary) || typeof value.baseline.limited !== 'boolean') {
    fail('BI_STATE_CORRUPT', '互动基线状态不合法');
  }
  if (!isObject(value.coverage) || typeof value.coverage.limited !== 'boolean'
    || typeof value.coverage.gap !== 'boolean' || typeof value.coverage.reason !== 'string') {
    fail('BI_STATE_CORRUPT', '互动覆盖状态不合法');
  }
  nonNegativeInt(value.coverage.pages, -1);
  if (!Number.isSafeInteger(value.coverage.pages) || value.coverage.pages < 0) {
    fail('BI_STATE_CORRUPT', '互动覆盖页数不合法');
  }
  if (!nullableTime(value.committedBoundary) || !nullableTime(value.lastCheckAt)
    || !nullableTime(value.lastSuccessAt) || !nullableTime(value.nextDueAt)) {
    fail('BI_STATE_CORRUPT', '互动类别时间状态不合法');
  }
  if (value.scanCursor !== null && !isObject(value.scanCursor)) {
    fail('BI_STATE_CORRUPT', '互动分页游标不合法');
  }
  if (!nullableTime(value.scanFloor) || !nullableTime(value.scanUpper)
    || (Number.isFinite(value.scanFloor) && Number.isFinite(value.scanUpper)
      && value.scanUpper < value.scanFloor)) {
    fail('BI_STATE_CORRUPT', '互动扫描边界不合法');
  }
  if (typeof value.reasonCode !== 'string' || !isObject(value.observations)) {
    fail('BI_STATE_CORRUPT', '互动观察状态不合法');
  }
  for (const [identity, observation] of Object.entries(value.observations)) {
    if (!identity || identity.length > 4096 || !isObject(observation)) {
      fail('BI_STATE_CORRUPT', '互动观察记录不合法');
    }
    if (observation.sourceRevision !== undefined && typeof observation.sourceRevision !== 'string') {
      fail('BI_STATE_CORRUPT', '互动观察版本不合法');
    }
    if (observation.sourceAt !== undefined && !nullableTime(observation.sourceAt)) {
      fail('BI_STATE_CORRUPT', '互动观察时间不合法');
    }
    if (observation.count !== undefined
      && (!Number.isSafeInteger(observation.count) || observation.count < 0)) {
      fail('BI_STATE_CORRUPT', '互动观察计数不合法');
    }
    for (const key of ['observedAt', 'updatedAt', 'queuedAt', 'notifiedAt']) {
      if (observation[key] !== undefined && !nullableTime(observation[key])) {
        fail('BI_STATE_CORRUPT', '互动观察元数据时间不合法');
      }
    }
    for (const key of [
      'identity', 'category', 'queuedRevision', 'notifiedRevision', 'objectId', 'type', 'business',
    ]) {
      if (observation[key] !== undefined && typeof observation[key] !== 'string') {
        fail('BI_STATE_CORRUPT', '互动观察元数据不合法');
      }
    }
    for (const key of ['aggregate', 'unavailable']) {
      if (observation[key] !== undefined && typeof observation[key] !== 'boolean') {
        fail('BI_STATE_CORRUPT', '互动观察标记不合法');
      }
    }
  }
}

function validateEvent(key, event, shortPrefix = 'BI-') {
  if (!isObject(event) || event.key !== key || !EVENT_STATES.has(event.state)) {
    fail('BI_STATE_CORRUPT', '互动事件状态不合法');
  }
  if (!CATEGORIES.has(event.category) || typeof event.identity !== 'string'
    || typeof event.sourceRevision !== 'string' || typeof event.shortId !== 'string') {
    fail('BI_STATE_CORRUPT', '互动事件字段不合法');
  }
  if (!event.shortId.startsWith(shortPrefix) || event.shortId.length > 64) {
    fail('BI_STATE_CORRUPT', '互动事件编号不合法');
  }
  safeText(key, '互动事件键', 4096);
  safeText(event.identity, '互动事件身份', 4096);
  safeText(event.sourceRevision, '互动事件版本', 4096);
  if (!nullableTime(event.sourceAt) || !requiredTime(event.observedAt)
    || !requiredTime(event.createdAt) || !requiredTime(event.updatedAt)) {
    fail('BI_STATE_CORRUPT', '互动事件时间不合法');
  }
  for (const key of [
    'objectId', 'type', 'business', 'title', 'body', 'targetContent', 'rootContent', 'link', 'batchKey',
  ]) {
    if (typeof event[key] !== 'string') fail('BI_STATE_CORRUPT', '互动事件文本字段不合法');
  }
  safeStringArray(event.actorNames, '互动事件用户名', 100, 200);
  safeStringArray(event.actorUids, '互动事件用户 UID', 100, 40);
  if (!Number.isSafeInteger(event.count) || event.count < 0
    || typeof event.aggregate !== 'boolean' || typeof event.unavailable !== 'boolean') {
    fail('BI_STATE_CORRUPT', '互动事件计数或标记不合法');
  }
}

function validateBatch(key, batch) {
  if (!isObject(batch) || batch.key !== key || !CATEGORIES.has(batch.category)
    || !BATCH_STATES.has(batch.state) || !Array.isArray(batch.eventKeys)
    || !Array.isArray(batch.segments)) {
    fail('BI_STATE_CORRUPT', '互动批次状态不合法');
  }
  if (!TARGET_KINDS.has(batch.targetKind) || typeof batch.requestId !== 'string') {
    fail('BI_STATE_CORRUPT', '互动批次投递身份不合法');
  }
  if (!requiredTime(batch.createdAt) || !requiredTime(batch.updatedAt)) {
    fail('BI_STATE_CORRUPT', '互动批次时间不合法');
  }
  for (const field of ['body', 'ownerTarget', 'target', 'requestId']) {
    if (typeof batch[field] !== 'string') fail('BI_STATE_CORRUPT', '互动批次文本字段不合法');
  }
  if (!Number.isSafeInteger(batch.targetVersion) || batch.targetVersion < 0) {
    fail('BI_STATE_CORRUPT', '互动批次目标版本不合法');
  }
  if (batch.eventKeys.length > 10) fail('BI_STATE_CORRUPT', '互动批次事件数量不合法');
  const eventKeys = new Set();
  for (const eventKey of batch.eventKeys) {
    safeText(eventKey, '互动批次事件键', 4096);
    if (eventKeys.has(eventKey)) fail('BI_STATE_CORRUPT', '互动批次事件键重复');
    eventKeys.add(eventKey);
  }
  if (batch.segments.length < 1 || batch.segments.length > 100) {
    fail('BI_STATE_CORRUPT', '互动批次分段数量不合法');
  }
  const segmentIndexes = new Set();
  for (const segment of batch.segments) {
    if (!isObject(segment) || !Number.isSafeInteger(segment.index) || segment.index < 0
      || typeof segment.body !== 'string' || typeof segment.requestId !== 'string'
      || !SEGMENT_STATES.has(segment.state)
      || !Number.isSafeInteger(segment.attempts) || segment.attempts < 0
      || !nullableTime(segment.nextRetryAt) || !nullableTime(segment.sentAt)) {
      fail('BI_STATE_CORRUPT', '互动批次分段不合法');
    }
    if (segmentIndexes.has(segment.index)) fail('BI_STATE_CORRUPT', '互动批次分段索引重复');
    segmentIndexes.add(segment.index);
  }
}

function validateState(state, shortPrefix = 'BI-') {
  assertSafeTree(state);
  if (!isObject(state) || state.schemaVersion !== SCHEMA_VERSION) {
    fail('BI_STATE_UNSUPPORTED', '互动状态版本不受支持');
  }
  if (Object.hasOwn(state, 'events') || Object.hasOwn(state, 'batches')) {
    fail('BI_STATE_CORRUPT', '互动状态包含旧版根级队列');
  }
  safeText(state.robotKey, '机器人标识', 512);
  if (!requiredTime(state.updatedAt)) fail('BI_STATE_CORRUPT', '互动状态更新时间不合法');
  safeUid(state.currentUid, { optional: true });
  validateNotificationList(state.testNotifications, '示例通知记录');
  validateNotificationList(state.viewNotifications, '查看通知记录');
  if (state.syncCycles !== undefined) {
    if (!isObject(state.syncCycles) || Object.keys(state.syncCycles).length > 8) {
      fail('BI_STATE_CORRUPT', '互动同步周期不合法');
    }
    for (const [key, value] of Object.entries(state.syncCycles)) {
      if (!SYNC_CYCLE_KEY_RE.test(key) || !isObject(value)
        || Object.keys(value).some((field) => !['createdAt', 'workflowId', 'completed'].includes(field))
        || typeof value.workflowId !== 'string'
        || !value.workflowId
        || value.workflowId.length > 256
        || !requiredTime(value.createdAt)) {
        fail('BI_STATE_CORRUPT', '互动同步周期记录不合法');
      }
      if (value.completed !== undefined && (!isObject(value.completed)
        || Object.entries(value.completed).some(([category, done]) => !CATEGORIES.has(category)
          || typeof done !== 'boolean'))) {
        fail('BI_STATE_CORRUPT', '互动同步周期完成状态不合法');
      }
    }
  }
  if (!isObject(state.target) || !TARGET_KINDS.has(state.target.kind)
    || typeof state.target.groupId !== 'string'
    || !Number.isSafeInteger(state.target.version) || state.target.version < 0) {
    fail('BI_STATE_CORRUPT', '互动通知目标不合法');
  }
  if (!isObject(state.accounts)) {
    fail('BI_STATE_CORRUPT', '互动状态分区不合法');
  }
  if (state.currentUid && !state.accounts[state.currentUid]) {
    fail('BI_STATE_CORRUPT', '互动当前账号分区不存在');
  }
  for (const [uid, account] of Object.entries(state.accounts)) {
    safeUid(uid);
    if (!isObject(account) || typeof account.accountEpoch !== 'string' || !isObject(account.categories)) {
      fail('BI_STATE_CORRUPT', '互动账号状态不合法');
    }
    for (const category of CATEGORIES) validateCategory(account.categories[category], category);
    if (account.events !== undefined && !isObject(account.events)) {
      fail('BI_STATE_CORRUPT', '互动账号事件分区不合法');
    }
    for (const [key, event] of Object.entries(account.events || {})) validateEvent(key, event, shortPrefix);
    if (account.batches !== undefined && !isObject(account.batches)) {
      fail('BI_STATE_CORRUPT', '互动账号批次分区不合法');
    }
    for (const [key, batch] of Object.entries(account.batches || {})) validateBatch(key, batch);
  }
}

function defaultIo(io) {
  const custom = isObject(io) && Object.keys(io).length > 0;
  return {
    readFile: io?.readFile?.bind(io) || fsDefault.readFile,
    writeFile: io?.writeFile?.bind(io) || fsDefault.writeFile,
    rename: io?.rename?.bind(io) || fsDefault.rename,
    unlink: io?.unlink?.bind(io) || fsDefault.unlink,
    mkdir: io?.mkdir?.bind(io) || fsDefault.mkdir,
    stat: io?.stat?.bind(io) || (custom ? null : fsDefault.stat),
  };
}

export function createBiliInteractionStore({
  dataDir,
  robotKey,
  now = () => Date.now(),
  io = {},
  isActive = () => true,
  file = STATE_FILE,
  maxUnfinished = MAX_UNFINISHED,
  maxFileBytes = MAX_FILE_BYTES,
  completedRetentionMs = COMPLETED_RETENTION_MS,
  initialBarrier = Promise.resolve(),
  shortPrefix = 'BI-',
} = {}) {
  if (!dataDir) throw new TypeError('createBiliInteractionStore requires dataDir');
  const robot = safeText(robotKey, '机器人标识', 512);
  const filePath = path.join(dataDir, file);
  const hostIo = defaultIo(io);
  const limitUnfinished = Math.max(1, Math.floor(Number(maxUnfinished) || MAX_UNFINISHED));
  const limitBytes = Math.max(1024, Math.floor(Number(maxFileBytes) || MAX_FILE_BYTES));
  const retention = Math.max(0, Number(completedRetentionMs) || COMPLETED_RETENTION_MS);

  let state = null;
  let storedError = null;
  let tail = Promise.resolve();
  let tempSeq = 0;

  function assertGuard(guard) {
    if (isActive() === false) fail('BI_STALE', '互动任务已失效');
    if (guard !== undefined) {
      let valid = false;
      try { valid = typeof guard === 'function' && guard() === true; } catch { valid = false; }
      if (!valid) fail('BI_STALE', '互动状态写入已失效');
    }
  }

  function enqueue(work) {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  }

  function checkCapacity(value) {
    if (countUnfinished(value) > limitUnfinished) {
      fail('BI_CAPACITY', '待投递互动数量已达上限');
    }
    let serialized;
    try { serialized = `${JSON.stringify(value)}\n`; } catch (error) {
      fail('BI_STATE_CORRUPT', '互动状态无法序列化', { cause: error });
    }
    if (Buffer.byteLength(serialized, 'utf8') > limitBytes) {
      fail('BI_CAPACITY', '互动状态文件已达上限');
    }
    return serialized;
  }

  async function persist(draft, guard) {
    const text = checkCapacity(draft);
    assertGuard(guard);
    let temp = '';
    try {
      await hostIo.mkdir(path.dirname(filePath), { recursive: true });
      temp = `${filePath}.${process.pid}.${now()}.${tempSeq += 1}.${randomUUID()}.tmp`;
      await hostIo.writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
      assertGuard(guard);
      await hostIo.rename(temp, filePath);
      temp = '';
    } catch (error) {
      if (error instanceof BiliInteractionStoreError) throw error;
      fail('BI_WRITE_FAILED', '互动状态写入失败', { cause: error });
    } finally {
      if (temp) {
        try { await hostIo.unlink(temp); } catch {}
      }
    }
  }

  const ready = (async () => {
    await initialBarrier;
    assertGuard();
    let text;
    try {
      if (hostIo.stat) {
        let info = null;
        try { info = await hostIo.stat(filePath); } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        if (info && Number.isFinite(info.size) && info.size > limitBytes) {
          fail('BI_STATE_CORRUPT', '互动状态文件超过安全上限，已保留原文件');
        }
      }
      const raw = await hostIo.readFile(filePath, 'utf8');
      text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        state = createEmptyState(robot, now());
        return api;
      }
      if (error instanceof BiliInteractionStoreError) {
        storedError = error;
        throw error;
      }
      fail('BI_STATE_READ_FAILED', '互动状态读取失败', { cause: error });
    }
    if (Buffer.byteLength(text, 'utf8') > limitBytes) {
      fail('BI_STATE_CORRUPT', '互动状态文件超过安全上限，已保留原文件');
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      storedError = new BiliInteractionStoreError(
        'BI_STATE_CORRUPT', '互动状态文件损坏，已保留原文件', { cause: error },
      );
      throw storedError;
    }
    try {
      validateState(parsed, shortPrefix);
      if (parsed.robotKey !== robot) fail('BI_STATE_CORRUPT', '互动状态不属于当前机器人');
      checkCapacity(parsed);
      state = parsed;
    } catch (error) {
      storedError = error instanceof BiliInteractionStoreError
        ? error : new BiliInteractionStoreError('BI_STATE_CORRUPT', '互动状态文件损坏', { cause: error });
      throw storedError;
    }
    return api;
  })().catch((error) => {
    storedError = error instanceof BiliInteractionStoreError
      ? error : new BiliInteractionStoreError('BI_STATE_READ_FAILED', '互动状态读取失败', { cause: error });
    throw storedError;
  });
  ready.catch(() => {});

  function transaction(mutator, { guard } = {}) {
    if (typeof mutator !== 'function') throw new TypeError('transaction requires a mutator');
    return enqueue(async () => {
      await ready;
      assertGuard(guard);
      const draft = clone(state);
      draft.robotKey = robot;
      const result = mutator(draft);
      if (result && typeof result.then === 'function') {
        fail('BI_STATE_INVALID', '互动状态修改器必须同步完成');
      }
      assertGuard(guard);
      draft.schemaVersion = SCHEMA_VERSION;
      draft.updatedAt = finiteTime(now());
      validateState(draft, shortPrefix);
      await persist(draft, guard);
      state = draft;
      return clone(result);
    });
  }

  function read(fn = (value) => value) {
    if (!state) {
      if (storedError) throw storedError;
      fail('BI_STATE_NOT_READY', '互动状态尚未加载');
    }
    return clone(fn(clone(state)));
  }

  function prune(at = now(), options = {}) {
    if (isObject(at)) {
      options = at;
      at = now();
    }
    const cutoff = Number(at) - retention;
    return transaction((draft) => {
      let removedEvents = 0;
      let removedBatches = 0;
      for (const account of Object.values(draft.accounts)) {
        for (const [key, event] of Object.entries(account.events || {})) {
          if (event.state === 'sent' && Number(event.updatedAt) <= cutoff) {
            delete account.events[key];
            removedEvents += 1;
          }
        }
      }
      for (const account of Object.values(draft.accounts)) {
        for (const [key, batch] of Object.entries(account.batches || {})) {
          if (batch.state === 'sent' && Number(batch.updatedAt) <= cutoff) {
            delete account.batches[key];
            removedBatches += 1;
          }
        }
      }
      return { removedEvents, removedBatches };
    }, options);
  }

  const api = {
    ready,
    filePath,
    read,
    current: () => read((value) => value),
    transaction,
    flush: () => tail,
    loadError: () => storedError,
    prune,
    limits: { maxUnfinished: limitUnfinished, maxFileBytes: limitBytes },
  };
  return api;
}
