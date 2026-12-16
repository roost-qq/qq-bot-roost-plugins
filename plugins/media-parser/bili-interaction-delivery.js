import { createHash, randomUUID } from 'node:crypto';
import { renderInteraction, safeInteractionLink } from './bili-interaction-content.js';
import { plainTextOf, resolveSubscriptionCenter } from './subscription-center.js';

export const BI_DELIVERY_TEXT_LIMIT = 1500;
export const BI_DELIVERY_VIEW_PAGE_SIZE = 1;
export const BI_DELIVERY_MAX_SUMMARIES = 10;
export const BI_CLAIM_LIMIT = 4;
export const BI_FAILED_BACKOFF_MS = 60_000;

const CATEGORIES = Object.freeze(['like', 'reply', 'follow']);
const CATEGORY_SET = new Set(CATEGORIES);
const BLOCKING_SEGMENT_STATES = new Set(['sending', 'pending', 'unknown']);
const UNSENT_SEGMENT_STATES = new Set(['planned', 'failed']);
const SHORT_ID_RE = /^(?:BI-)?([0-9A-F]{12})$/i;
const SAFE_CODE_RE = /^(?:BI|DM|XHH|DY)_[A-Z0-9_]{2,64}$/;
const PASSIVE_WINDOW_MS = 60 * 60 * 1000;
const passiveUsed = new WeakMap();

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function markerCode(code, fallback = 'BI_DELIVERY_ERROR') {
  return SAFE_CODE_RE.test(String(code || '')) ? String(code) : fallback;
}

export class BiliInteractionDeliveryError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'BiliInteractionDeliveryError';
    this.code = markerCode(code);
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

function fail(code, message, options) {
  throw new BiliInteractionDeliveryError(code, message, options);
}

function stableHash(parts, length = 40) {
  return createHash('sha256').update(parts.map(String).join('\0')).digest('hex').slice(0, length);
}

function defaultMakeRequestId({
  purpose = 'BI', robotKey, accountUid = '', accountEpoch = '', category = '',
  targetVersion = 0, segment = 0, batchKey = '',
  namespace = 'bi-interaction',
}) {
  return `${namespace}:${stableHash([
    purpose, robotKey, accountUid, accountEpoch, category, targetVersion, batchKey, segment,
  ])}`;
}

function safeText(value, max = 4000) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .slice(0, max);
}

function safeGroupId(value) {
  const text = String(value ?? '');
  if (!text || text.length > 512 || /[\u0000-\u001f]/.test(text)) return '';
  return text;
}

function safeGroupName(value) {
  return safeText(value, 128).replace(/\s+/g, ' ').trim();
}

function normalizeCategory(value) {
  const category = String(value ?? '').toLowerCase();
  return CATEGORY_SET.has(category) ? category : '';
}

function categorySet(account, value) {
  if (value !== undefined && value !== null) {
    if (Array.isArray(value) || value instanceof Set) {
      return new Set([...value].map(normalizeCategory).filter(Boolean));
    }
    if (typeof value === 'string') {
      const category = normalizeCategory(value);
      return new Set(category ? [category] : []);
    }
    if (isObject(value)) {
      return new Set(CATEGORIES.filter((category) => value[category] === true));
    }
    return new Set();
  }
  return new Set(CATEGORIES.filter((category) => account?.categories?.[category]?.enabled === true));
}

function normalizeReach(value) {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value === 'string') {
    const text = value.toLowerCase();
    if (['yes', 'ok', 'true', 'reachable', 'available', 'allowed'].includes(text)) return true;
    if (['no', 'false', 'blocked', 'unreachable', 'forbidden', 'denied'].includes(text)) return false;
    return null;
  }
  if (isObject(value)) {
    return normalizeReach(value.verdict ?? value.state ?? value.status ?? value.reachable
      ?? value.canC2C ?? value.allowed ?? value.ok);
  }
  return null;
}

function normalizeQuota(value) {
  if (value === true) return null;
  if (value === false) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Math.max(0, Math.floor(Number(value)));
  }
  if (isObject(value)) {
    const candidate = value.left ?? value.remaining ?? value.quota ?? value.value ?? value.count;
    return candidate === undefined ? null : normalizeQuota(candidate);
  }
  return null;
}

function gateAllows(value) {
  if (value === undefined || value === null) return true;
  if (value === false) return false;
  if (typeof value === 'string') {
    return !['no', 'false', 'blocked', 'denied', 'forbidden', 'disabled']
      .includes(value.toLowerCase());
  }
  return !(isObject(value) && (value.ok === false || value.allowed === false
    || value.enabled === false));
}

function ledgerState(row) {
  if (typeof row === 'string') {
    const state = row.toLowerCase();
    if (state === 'success') return 'sent';
    if (['sent', 'pending', 'unknown', 'failed', 'fail'].includes(state)) {
      return state === 'fail' ? 'failed' : state;
    }
    return '';
  }
  if (!isObject(row)) return '';
  const state = String(row.state ?? row.status ?? '').toLowerCase();
  if (state === 'sent' || state === 'success' || state === 'succeeded') return 'sent';
  if (state === 'pending' || state === 'audited' || state === 'audit') return 'pending';
  if (state === 'unknown') return 'unknown';
  if (state === 'failed' || state === 'fail') return 'failed';
  if (row.sent === true) return 'sent';
  return '';
}

async function readLedger(ctx, requestId) {
  const lookup = async (source) => {
    if (!source) return null;
    try {
      if (typeof source.get === 'function') {
        return await Promise.resolve(source.get(requestId));
      }
      if (typeof source.find === 'function') {
        return await Promise.resolve(source.find(requestId));
      }
    } catch {
      return null;
    }
    return null;
  };
  return (await lookup(ctx?.delivery)) ?? (await lookup(ctx?.ledger));
}

function classifyReturned(returned) {
  if (typeof returned === 'string' && returned.trim()) return 'sent';
  if (typeof returned === 'number' && Number.isFinite(returned)) return 'sent';
  if (!isObject(returned)) return 'unknown';
  if (returned.dry === true) return 'failed';
  if (returned.pending === true) return 'pending';
  if (returned.ok === false || returned.success === false) return 'failed';
  const state = String(returned.state ?? returned.status ?? '').toLowerCase();
  if (state === 'sent' || state === 'success' || state === 'succeeded') return 'sent';
  if (state === 'pending' || state === 'audited' || state === 'audit') return 'pending';
  if (state === 'unknown') return 'unknown';
  if (state === 'failed' || state === 'fail') return 'failed';
  const id = returned.id ?? returned.msgId ?? returned.messageId;
  if ((typeof id === 'string' && id.trim())
    || (typeof id === 'number' && Number.isFinite(id))
    || returned.ok === true || returned.success === true) return 'sent';
  return 'unknown';
}

function classifyError(error) {
  if (!error) return 'unknown';
  const text = `${String(error.code || error.name || '')} ${String(error.message || '')}`
    .toLowerCase();
  if (/(pending|audited|audit|review)/.test(text)) return 'pending';
  if (/^(?:dm_|bi_)?(?:dry|offline|expired|quota|limit|rate|reach|unreachable|blocked|permission|forbidden|denied|cancel)/.test(
    String(error.code || '').toLowerCase(),
  )) {
    return 'failed';
  }
  return 'unknown';
}

async function classify(ctx, requestId, returned, error) {
  const fromLedger = ledgerState(await readLedger(ctx, requestId));
  if (fromLedger) return fromLedger;
  return error ? classifyError(error) : classifyReturned(returned);
}

async function dispatchViaCenter(ctx, center, { feature, body, requestId, destination, singleSegment }) {
  const hub = resolveSubscriptionCenter(center, ctx);
  if (!hub || !hub.wantsPublish({ body, singleSegment })) return null;
  const result = await hub.publish({
    feature,
    key: requestId,
    text: plainTextOf(body),
    source: {
      type: destination.kind === 'group' ? 'group' : 'private',
      id: destination.target,
    },
  });
  const ok = result?.ok === true;
  return { state: ok ? 'sent' : 'failed', returned: { ok } };
}

function retryAt(attempts, at) {
  const level = Math.max(0, Math.min(5, Number(attempts) - 1));
  return at + Math.min(30 * 60_000, BI_FAILED_BACKOFF_MS * (2 ** level));
}

function clipText(text, limit = BI_DELIVERY_TEXT_LIMIT) {
  const value = String(text ?? '');
  const max = Math.max(1, Math.floor(Number(limit) || BI_DELIVERY_TEXT_LIMIT));
  if (value.length <= max) return value;
  let end = max;
  const before = value.charCodeAt(end - 1);
  const after = value.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
  return `${value.slice(0, Math.max(1, end - 2)).trimEnd()}\n…`;
}

function splitLongText(text, limit = BI_DELIVERY_TEXT_LIMIT) {
  const value = String(text ?? '');
  const size = Math.max(1, Math.floor(Number(limit) || BI_DELIVERY_TEXT_LIMIT));
  if (!value) return [''];
  const parts = [];
  let rest = value;
  while (rest.length > size) {
    let end = size;
    const before = rest.charCodeAt(end - 1);
    const after = rest.charCodeAt(end);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest) parts.push(rest);
  return parts;
}

async function defaultRenderEvent(event, { summary = true, profile = {} } = {}) {
  const render = profile.render || renderInteraction;
  const link = profile.safeLink || safeInteractionLink;
  const rendered = render({ ...event, link: link(event?.link) }, { summary });
  if (typeof rendered !== 'string' || !rendered) fail('BI_CONTENT', '互动内容无法安全渲染');
  if (!summary || rendered.length <= BI_DELIVERY_TEXT_LIMIT) return rendered;
  const prefix = profile.shortPrefix || 'BI';
  const short = new RegExp(`^(?:${prefix}-)?([0-9A-F]{12})$`, 'i').exec(String(event.shortId || ''));
  const suffix = short ? `\n编号：${prefix}-${short[1].toUpperCase()}\n主人可用「/解析 通知 ${profile.label || 'B站'} 查看 ${prefix}-${short[1].toUpperCase()}」查看全文。` : '';
  return clipText(rendered, BI_DELIVERY_TEXT_LIMIT - suffix.length) + suffix;
}

function targetSnapshot(state, ownerTarget) {
  const target = state?.target || {};
  const kind = target.kind === 'group' ? 'group' : 'c2c';
  const groupId = kind === 'group' ? safeGroupId(target.groupId) : '';
  return {
    ownerTarget: String(ownerTarget || ''),
    kind,
    target: kind === 'group' ? groupId : String(ownerTarget || ''),
    groupId,
    version: Math.max(0, Math.floor(Number(target.version) || 0)),
  };
}

function sameDestination(left, right) {
  return Boolean(left && right)
    && left.ownerTarget === right.ownerTarget
    && left.kind === right.kind
    && left.target === right.target
    && Number(left.version) === Number(right.version);
}

function batchDestination(batch) {
  return {
    ownerTarget: String(batch?.ownerTarget || ''),
    kind: batch?.targetKind === 'group' ? 'group' : 'c2c',
    target: String(batch?.target || ''),
    version: Math.max(0, Math.floor(Number(batch?.targetVersion) || 0)),
  };
}

function segmentState(batch) {
  const states = new Set((batch?.segments || []).map((segment) => segment?.state));
  if (!states.size) return 'planned';
  if (states.has('unknown')) return 'unknown';
  if (states.has('pending')) return 'pending';
  if (states.has('sending')) return 'sending';
  if (states.has('failed')) return 'failed';
  if ([...states].every((state) => state === 'sent')) return 'sent';
  if (states.has('planned')) return 'planned';
  return 'unknown';
}

function recomputeBatchAndEvents(batch, at) {
  batch.state = segmentState(batch);
  batch.updatedAt = at;
}

function markSentEvents(account, batch, at) {
  for (const key of batch.eventKeys || []) {
    const event = account.events?.[key];
    if (!event) continue;
    event.state = 'sent';
    event.updatedAt = at;
    const observation = account.categories?.[event.category]?.observations?.[event.identity];
    if (observation) {
      observation.notifiedRevision = event.sourceRevision;
      observation.updatedAt = at;
    }
  }
}

function syncEventBatchState(account, batch, at) {
  for (const key of batch.eventKeys || []) {
    const event = account.events?.[key];
    if (!event || event.state === 'sent') continue;
    event.state = ['pending', 'unknown'].includes(batch.state) ? batch.state : 'batched';
    event.updatedAt = at;
  }
}

function errorReason(error) {
  return markerCode(error?.code || error?.name, 'BI_DELIVERY_ERROR');
}

export function createBiliInteractionDelivery({
  store,
  sharedStore,
  ctx,
  groups,
  isActive = () => true,
  now = () => Date.now(),
  profile = {},
  center = null,
} = {}) {
  const SHORT_ID_RE = new RegExp(`^(?:${profile.shortPrefix || 'BI'}-)?([0-9A-F]{12})$`, 'i');
  const makeRequestId = (input) => defaultMakeRequestId({ ...input, namespace: profile.namespace || 'bi-interaction' });
  const renderEvent = (event, options = {}) => defaultRenderEvent(event, { ...options, profile });
  if (!store || typeof store.transaction !== 'function' || typeof store.read !== 'function') {
    throw new TypeError('createBiliInteractionDelivery requires an interaction store');
  }
  if (!sharedStore || typeof sharedStore.binding !== 'function'
    || typeof sharedStore.reserveSendCall !== 'function') {
    throw new TypeError('createBiliInteractionDelivery requires the shared Bili store');
  }
  if (!ctx || typeof ctx.push !== 'function' || typeof ctx.isOwner !== 'function') {
    throw new TypeError('createBiliInteractionDelivery requires the native host context');
  }

  let tail = Promise.resolve();
  let disposed = false;
  let categoryRotation = 0;
  const boundReady = Promise.resolve(store.ready);

  function withLock(fn) {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  }

  function active() {
    if (disposed) return false;
    try {
      return isActive() !== false;
    } catch {
      return false;
    }
  }

  function guardOk(guard) {
    if (!active()) return false;
    if (guard === undefined) return true;
    try {
      return typeof guard === 'function' && guard() === true;
    } catch {
      return false;
    }
  }

  async function ownerTarget() {
    let binding;
    try {
      binding = await Promise.resolve(sharedStore.binding());
    } catch {
      return '';
    }
    return String(binding?.target ?? binding?.ownerTarget ?? '').trim();
  }

  async function ownerOk(target) {
    if (!target) return false;
    try {
      return await Promise.resolve(ctx.isOwner(target)) === true;
    } catch {
      return false;
    }
  }

  function readState() {
    if (typeof store.current === 'function') return clone(store.current());
    return clone(store.read((state) => state));
  }

  async function stateSnapshot() {
    await boundReady;
    return readState();
  }

  async function groupReady(groupId, { gate = true } = {}) {
    const id = safeGroupId(groupId);
    if (!id) return null;
    let profile = null;
    try {
      if (typeof groups?.resolve === 'function') {
        profile = await Promise.resolve(groups.resolve(id));
      } else if (typeof ctx.getGroup === 'function') {
        profile = await Promise.resolve(ctx.getGroup(id));
      }
    } catch {
      return null;
    }
    if (!isObject(profile) || profile.enabled === false) return null;
    if (profile.errCode !== undefined && Number(profile.errCode) !== 0) return null;
    const actual = profile.groupId ?? profile.groupOpenid ?? profile.chatId ?? profile.id;
    if (actual !== undefined && safeGroupId(actual) !== id) return null;
    if (gate && typeof ctx.gate?.check === 'function') {
      let allowed;
      try {
        allowed = await Promise.resolve(ctx.gate.check(id, { kind: 'group', target: id }));
      } catch {
        return null;
      }
      if (!gateAllows(allowed)) return null;
    }
    return { id, name: safeGroupName(profile.name ?? profile.note ?? '') };
  }

  async function accessReady(destination) {
    if (!destination?.ownerTarget || !destination?.target) {
      return { ok: false, reasonCode: 'BI_OWNER_REQUIRED' };
    }
    if (!(await ownerOk(destination.ownerTarget))) {
      return { ok: false, reasonCode: 'BI_OWNER_REQUIRED' };
    }
    if (destination.kind === 'group') {
      if (!(await groupReady(destination.target))) {
        return { ok: false, reasonCode: 'BI_GROUP_UNAVAILABLE' };
      }
      if (typeof ctx.reach?.canGroupPush !== 'function') {
        return { ok: false, reasonCode: 'BI_DELIVERY_UNAVAILABLE' };
      }
      const reach = normalizeReach(await Promise.resolve(
        ctx.reach.canGroupPush(destination.target),
      ).catch(() => null));
      if (reach === false) return { ok: false, reasonCode: 'BI_UNREACHABLE' };
      let quota;
      try {
        quota = normalizeQuota(await Promise.resolve(
          ctx.quotaLeft?.(destination.target, 'group'),
        ));
      } catch {
        quota = null;
      }
      if (quota === 0) return { ok: false, reasonCode: 'BI_BUDGET' };
      return { ok: true };
    }
    const reach = normalizeReach(await Promise.resolve(
      ctx.reach?.canC2C?.(destination.target),
    ).catch(() => null));
    if (reach === false) return { ok: false, reasonCode: 'BI_UNREACHABLE' };
    let quota;
    try {
      quota = normalizeQuota(await Promise.resolve(
        ctx.quotaLeft?.(destination.target, 'c2c'),
      ));
    } catch {
      quota = null;
    }
    if (quota === 0) return { ok: false, reasonCode: 'BI_BUDGET' };
    return { ok: true };
  }

  async function fenceReady({ guard, uid, epoch, destination } = {}) {
    if (!guardOk(guard) || !destination) return false;
    let state;
    try {
      state = await stateSnapshot();
    } catch {
      return false;
    }
    if (state.currentUid !== uid || (state.accounts?.[uid]?.accountEpoch || '') !== epoch) return false;
    const currentOwner = await ownerTarget();
    if (currentOwner !== destination.ownerTarget) return false;
    const currentTarget = targetSnapshot(state, currentOwner);
    if (!sameDestination(currentTarget, destination)) return false;
    if (!(await ownerOk(destination.ownerTarget)) || !guardOk(guard)) return false;
    if (destination.kind === 'group' && !(await groupReady(destination.target))) return false;
    const final = readState();
    return guardOk(guard) && final.currentUid === uid &&
      (final.accounts?.[uid]?.accountEpoch || '') === epoch &&
      sameDestination(targetSnapshot(final, String(sharedStore.binding()?.target || '')), destination);
  }

  async function claimFence({ guard, uid, epoch, targetVersion } = {}) {
    if (!guardOk(guard) || !uid || !epoch) return false;
    let state;
    try {
      state = await stateSnapshot();
    } catch {
      return false;
    }
    if (state.currentUid !== uid || state.accounts?.[uid]?.accountEpoch !== epoch) return false;
    const owner = await ownerTarget();
    if (!owner || !(await ownerOk(owner))) return false;
    const target = targetSnapshot(state, owner);
    if (Number(target.version) !== Number(targetVersion) || !guardOk(guard)) return false;
    const final = readState();
    return guardOk(guard) && final.currentUid === uid &&
      final.accounts?.[uid]?.accountEpoch === epoch &&
      String(sharedStore.binding()?.target || '') === owner &&
      Number(final.target.version) === Number(targetVersion);
  }

  async function reserveShared({ guard }) {
    let result;
    try {
      result = await Promise.resolve(sharedStore.reserveSendCall({ guard, at: now() }));
    } catch (error) {
      if (['DM_RATE_LIMIT', 'XHH_RATE_LIMIT', 'DY_RATE_LIMIT'].includes(error?.code)) {
        fail('BI_RATE_LIMIT', 'B站互动通知发送频率已达上限', {
          cause: error, retryAfterMs: error.retryAfterMs,
        });
      }
      if (['DM_BUDGET', 'XHH_BUDGET', 'DY_BUDGET'].includes(error?.code)) {
        fail('BI_BUDGET', 'B站共享发送预算不可用', {
          cause: error, retryAfterMs: error.retryAfterMs,
        });
      }
      throw error;
    }
    if (result === false || result?.ok === false || result?.unavailable === true) {
      fail('BI_BUDGET', 'B站共享发送预算不可用');
    }
    return result;
  }

  function eventEntries(account) {
    return Object.entries(account?.events || {})
      .map(([key, event]) => ({ key, event }))
      .filter(({ event }) => isObject(event) && (!profile.freezeQueuedTarget
        || !event.unavailable && event.accountEpoch === account.accountEpoch
          && event.targetVersion === readState().target.version));
  }

  function sortEntries(left, right) {
    const at = Number(left.event.observedAt ?? left.event.createdAt) || 0;
    const bt = Number(right.event.observedAt ?? right.event.createdAt) || 0;
    return at - bt || left.key.localeCompare(right.key);
  }

  function batchSegments(batch) {
    return [...(batch?.segments || [])].sort((left, right) => (
      (Number(left?.index) || 0) - (Number(right?.index) || 0)
    ));
  }

  function recoverableBatches(account, destination, category, at) {
    return Object.values(account?.batches || {})
      .filter((batch) => isObject(batch)
        && (!profile.freezeQueuedTarget || batch.accountEpoch === account.accountEpoch)
        && (!category || batch.category === category)
        && sameDestination(batchDestination(batch), destination)
        && ['planned', 'failed'].includes(batch.state))
      .filter((batch) => batch.state !== 'failed'
        || batchSegments(batch).every((segment) => Number(segment.nextRetryAt) <= at))
      .sort((left, right) => (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0));
  }

  async function packEvents(account, category, at) {
    const candidates = eventEntries(account)
      .filter(({ event }) => event.category === category
        && event.state === 'queued'
        && !event.batchKey)
      .sort(sortEntries);
    const chosen = [];
    let body = '';
    for (const item of candidates) {
      if (chosen.length >= BI_DELIVERY_MAX_SUMMARIES) break;
      let rendered;
      try {
        rendered = await renderEvent(item.event, { summary: true });
      } catch {
        continue;
      }
      if (!rendered) continue;
      rendered = rendered.trim();
      const candidate = body ? `${body}\n\n${rendered}` : rendered;
      if (candidate.length > BI_DELIVERY_TEXT_LIMIT && chosen.length) break;
      if (candidate.length > BI_DELIVERY_TEXT_LIMIT) {
        chosen.push({ ...item, rendered: clipText(rendered) });
        body = chosen[0].rendered;
        break;
      }
      chosen.push({ ...item, rendered });
      body = candidate;
    }
    return { candidates: chosen, body };
  }

  async function createBatch({
    guard,
    uid,
    epoch,
    category,
    destination,
    candidates,
    body,
    claim = false,
  }) {
    const at = now();
    return store.transaction((draft) => {
      const account = draft.accounts?.[uid];
      if (!account || account.accountEpoch !== epoch || draft.currentUid !== uid) {
        fail('BI_STALE', 'B站账号代次已变化');
      }
      const currentTarget = targetSnapshot(draft, destination.ownerTarget);
      if (claim
        ? Number(currentTarget.version) !== Number(destination.version)
        : !sameDestination(currentTarget, destination)) {
        fail('BI_STALE', '互动通知目标已变化');
      }
      if (pendingBatchBlocked(account, category)) {
        return { skipped: true, reasonCode: 'BI_QUEUE_BLOCKED' };
      }
      for (const item of candidates) {
        const event = account.events?.[item.key];
        if (!event || event.state !== 'queued' || event.batchKey
          || event.sourceRevision !== item.event.sourceRevision) {
          fail('BI_STALE', '待发送互动事件已变化');
        }
      }
      if (!candidates.length || !body) return { skipped: true, reasonCode: 'BI_EMPTY' };
      const eventKeys = candidates.map((item) => item.key);
      const batchKey = `bi-batch:${stableHash([
        draft.robotKey, uid, epoch, category, destination.kind, destination.target,
        destination.version, eventKeys.join(','),
      ])}`;
      if (account.batches?.[batchKey]) {
        return { key: batchKey, created: false };
      }
      const requestId = makeRequestId({
        purpose: 'BI',
        robotKey: draft.robotKey,
        accountUid: uid,
        accountEpoch: epoch,
        category,
        targetVersion: destination.version,
        batchKey,
        segment: 0,
      });
      const segment = {
        index: 0,
        body,
        requestId,
        state: 'planned',
        attempts: 0,
        nextRetryAt: 0,
        sentAt: null,
      };
      const batch = {
        ...(profile.freezeQueuedTarget ? { accountEpoch: epoch } : {}),
        key: batchKey,
        category,
        eventKeys,
        state: 'planned',
        body,
        requestId,
        ownerTarget: destination.ownerTarget,
        target: destination.target,
        targetKind: destination.kind,
        targetVersion: destination.version,
        segments: [segment],
        createdAt: at,
        updatedAt: at,
      };
      account.batches ||= {};
      account.batches[batchKey] = batch;
      for (const key of eventKeys) {
        account.events[key].state = 'batched';
        account.events[key].batchKey = batchKey;
        account.events[key].updatedAt = at;
      }
      return { key: batchKey, created: true };
    }, { guard });
  }

  function pendingBatchBlocked(account, category) {
    return Object.values(account?.batches || {}).some((batch) => (
      batch && (!profile.freezeQueuedTarget || batch.accountEpoch === account.accountEpoch)
      && batch.category === category && BLOCKING_SEGMENT_STATES.has(batch.state)
    ));
  }

  async function readBatch(uid, batchKey) {
    const state = await stateSnapshot();
    const account = state.accounts?.[uid];
    const batch = account?.batches?.[batchKey];
    return { state, account, batch: batch ? clone(batch) : null };
  }

  async function revertUnsent(uid, batchKey, segmentIndex, at) {
    try {
      await store.transaction((draft) => {
        const batch = draft.accounts?.[uid]?.batches?.[batchKey];
        const segment = batch?.segments?.[segmentIndex];
        if (!segment || segment.state !== 'sending') return false;
        segment.state = 'planned';
        segment.attempts = Math.max(0, Number(segment.attempts) - 1);
        segment.nextRetryAt = 0;
        segment.updatedAt = at;
        recomputeBatchAndEvents(batch, at);
        syncEventBatchState(draft.accounts[uid], batch, at);
        return true;
      });
      return true;
    } catch {
      return false;
    }
  }

  async function commitBatchSegment({
    uid,
    batchKey,
    segmentIndex,
    state,
    at,
  }) {
    try {
      return await store.transaction((draft) => {
        const account = draft.accounts?.[uid];
        const batch = account?.batches?.[batchKey];
        const segment = batch?.segments?.[segmentIndex];
        if (!segment || segment.state !== 'sending') return false;
        segment.state = state;
        segment.updatedAt = at;
        if (state === 'sent') segment.sentAt = at;
        if (state === 'failed') segment.nextRetryAt = retryAt(segment.attempts, at);
        recomputeBatchAndEvents(batch, at);
        if (batch.state === 'sent') markSentEvents(account, batch, at);
        else syncEventBatchState(account, batch, at);
        return true;
      });
    } catch {
      return false;
    }
  }

  async function reconcileBatch(account, batch, uid, epoch) {
    if (!batch || batch.state === 'sent') return false;
    let changed = false;
    const at = now();
    for (const segment of batchSegments(batch)) {
      if (!['sending', 'pending', 'unknown'].includes(segment.state)) continue;
      let state = ledgerState(await readLedger(ctx, segment.requestId));
      if (!state && segment.state === 'sending') state = 'unknown';
      if (!state || state === segment.state) continue;
      await store.transaction((draft) => {
        const expectedAccount = draft.accounts?.[uid];
        const expectedBatch = expectedAccount?.batches?.[batch.key];
        const expectedSegment = expectedBatch?.segments?.[segment.index];
        if (!expectedBatch || !expectedSegment
          || expectedAccount.accountEpoch !== epoch
          || expectedSegment.state !== segment.state) return;
        expectedSegment.state = state;
        expectedSegment.updatedAt = at;
        if (state === 'sent') expectedSegment.sentAt = at;
        if (state === 'failed') {
          expectedSegment.nextRetryAt = retryAt(expectedSegment.attempts, at);
        }
        recomputeBatchAndEvents(expectedBatch, at);
        if (expectedBatch.state === 'sent') markSentEvents(expectedAccount, expectedBatch, at);
        else syncEventBatchState(expectedAccount, expectedBatch, at);
      });
      changed = true;
    }
    return changed;
  }

  async function reconcileUnlocked() {
    const state = await stateSnapshot();
    const uid = state.currentUid;
    const account = state.accounts?.[uid];
    if (!account) return { reconciled: 0 };
    let reconciled = 0;
    for (const batch of Object.values(account.batches || {})) {
      if (profile.freezeQueuedTarget && batch.accountEpoch !== account.accountEpoch) continue;
      if (await reconcileBatch(
        account,
        clone(batch),
        uid,
        account.accountEpoch,
      )) reconciled += 1;
    }
    return { reconciled };
  }

  async function sendActiveSegment({
    guard,
    uid,
    epoch,
    destination,
    batchKey,
    segment,
  }) {
    if (!(await fenceReady({ guard, uid, epoch, destination }))) {
      return { state: 'stale', reasonCode: 'BI_STALE' };
    }
    const access = await accessReady(destination);
    if (!access.ok) return { state: 'blocked', reasonCode: access.reasonCode };
    if (!(await fenceReady({ guard, uid, epoch, destination }))) {
      return { state: 'stale', reasonCode: 'BI_STALE' };
    }
    try {
      await reserveShared({ guard });
    } catch (error) {
      return { state: 'blocked', reasonCode: errorReason(error) };
    }
    const at = now();
    let prepared;
    try {
      prepared = await store.transaction((draft) => {
        const account = draft.accounts?.[uid];
        const batch = account?.batches?.[batchKey];
        const currentSegment = batch?.segments?.[segment.index];
        if (draft.currentUid !== uid || account?.accountEpoch !== epoch
          || !batch || !currentSegment || currentSegment.state !== segment.state
          || !sameDestination(targetSnapshot(draft, destination.ownerTarget), destination)) {
          fail('BI_STALE', '投递分段状态已变化');
        }
        currentSegment.state = 'sending';
        currentSegment.attempts = Number(currentSegment.attempts || 0) + 1;
        currentSegment.updatedAt = at;
        recomputeBatchAndEvents(batch, at);
        syncEventBatchState(account, batch, at);
        return {
          body: currentSegment.body,
          requestId: currentSegment.requestId,
          singleSegment: batchSegments(batch).length <= 1,
        };
      }, { guard });
    } catch (error) {
      return { state: 'stale', reasonCode: errorReason(error) };
    }
    if (!prepared
      || !(await fenceReady({ guard, uid, epoch, destination }))) {
      await revertUnsent(uid, batchKey, segment.index, at);
      return { state: 'stale', reasonCode: 'BI_STALE' };
    }
    let returned;
    let error = null;
    let state;
    const viaCenter = await dispatchViaCenter(ctx, center, {
      feature: 'bili_interaction',
      body: prepared.body,
      requestId: prepared.requestId,
      destination,
      singleSegment: prepared.singleSegment === true,
    });
    if (viaCenter) {
      returned = viaCenter.returned;
      state = viaCenter.state;
    } else {
      try {
        returned = await ctx.push(destination.target, prepared.body, {
          kind: destination.kind,
          requestId: prepared.requestId,
        });
      } catch (value) {
        error = value;
      }
      state = await classify(ctx, prepared.requestId, returned, error);
    }
    await commitBatchSegment({
      uid,
      batchKey,
      segmentIndex: segment.index,
      state,
      at: now(),
    });
    return { state, reasonCode: state === 'sent' ? '' : `BI_${state.toUpperCase()}` };
  }

  async function sendActiveBatch({
    guard,
    uid,
    epoch,
    batch,
  }) {
    const destination = batchDestination(batch);
    let sent = 0;
    let attempted = 0;
    for (const segment of batchSegments(batch)) {
      const state = segment.state === 'failed'
        && Number(segment.nextRetryAt) > now()
        ? 'backoff' : segment.state;
      if (!UNSENT_SEGMENT_STATES.has(state)) {
        if (BLOCKING_SEGMENT_STATES.has(state)) break;
        continue;
      }
      const result = await sendActiveSegment({
        guard,
        uid,
        epoch,
        destination,
        batchKey: batch.key,
        segment: { ...segment, state },
      });
      if (['sent', 'pending', 'unknown', 'failed'].includes(result.state)) attempted += 1;
      if (result.state === 'sent') {
        sent += 1;
        continue;
      }
      return { sent, attempted, state: result.state, reasonCode: result.reasonCode };
    }
    return { sent, attempted, state: sent ? 'sent' : 'waiting' };
  }

  async function chooseAndCreateBatch({
    guard,
    uid,
    epoch,
    account,
    categories,
    destination,
  }) {
    for (const category of CATEGORIES.map((_, index) => CATEGORIES[(categoryRotation + index) % CATEGORIES.length])) {
      if (!categories.has(category)) continue;
      const packed = await packEvents(account, category, now());
      if (!packed.candidates.length) continue;
      const created = await createBatch({
        guard,
        uid,
        epoch,
        category,
        destination,
        candidates: packed.candidates,
        body: packed.body,
      });
      if (created?.key && !created.skipped) {
        const { batch } = await readBatch(uid, created.key);
        return batch;
      }
    }
    return null;
  }

  async function pump({ guard, enabledCategories, accountUid } = {}) {
    return withLock(async () => {
      if (!guardOk(guard)) return { sent: 0, batches: 0, reasonCode: 'BI_STALE' };
      await reconcileUnlocked();
      if (!guardOk(guard)) return { sent: 0, batches: 0, reasonCode: 'BI_STALE' };
      const state = await stateSnapshot();
      const uid = String(accountUid || state.currentUid || '');
      if (!uid || state.currentUid !== uid) {
        return { sent: 0, batches: 0, reasonCode: 'BI_ACCOUNT_INVALID' };
      }
      const account = state.accounts?.[uid];
      if (!account) return { sent: 0, batches: 0, reasonCode: 'BI_ACCOUNT_INVALID' };
      const owner = await ownerTarget();
      if (!owner || !(await ownerOk(owner))) {
        return { sent: 0, batches: 0, reasonCode: 'BI_OWNER_REQUIRED' };
      }
      const destination = targetSnapshot(state, owner);
      if (!destination.target) return { sent: 0, batches: 0, reasonCode: 'BI_TARGET_INVALID' };
      const categories = categorySet(account, enabledCategories);
      if (!categories.size) return { sent: 0, batches: 0, reasonCode: 'BI_DISABLED' };

      let batch = null;
      for (const category of CATEGORIES.map((_, index) => CATEGORIES[(categoryRotation + index) % CATEGORIES.length])) {
        if (!categories.has(category)) continue;
        batch = recoverableBatches(account, destination, category, now())[0] || null;
        if (batch) break;
      }
      if (!batch) {
        batch = await chooseAndCreateBatch({
          guard,
          uid,
          epoch: account.accountEpoch,
          account,
          categories,
          destination,
        });
      }
      if (!batch) return { sent: 0, batches: 0, reasonCode: 'BI_EMPTY' };
      if (!(await fenceReady({
        guard, uid, epoch: account.accountEpoch, destination: batchDestination(batch),
      }))) {
        return { sent: 0, batches: 0, reasonCode: 'BI_STALE' };
      }
      const result = await sendActiveBatch({
        guard, uid, epoch: account.accountEpoch, batch,
      });
      if (result.attempted > 0) categoryRotation = (CATEGORIES.indexOf(batch.category) + 1) % CATEGORIES.length;
      return {
        sent: result.sent,
        attempted: result.attempted,
        batches: result.sent ? 1 : 0,
        state: result.state,
        reasonCode: result.reasonCode || '',
      };
    });
  }

  function validOwnerMessage(msg, owner) {
    if (!msg || msg.kind !== 'c2c') return false;
    const user = String(msg.userId || '');
    if (!user || user !== owner) return false;
    return !msg.chatId || String(msg.chatId) === user;
  }

  async function configureTarget({ kind = 'c2c', groupId = '' } = {}, { guard } = {}) {
    return withLock(async () => {
      if (!guardOk(guard)) fail('BI_STALE', '互动通知服务已停用');
      const normalizedKind = kind === 'group' ? 'group' : (kind === 'c2c' ? 'c2c' : '');
      if (!normalizedKind) fail('BI_TARGET_INVALID', '互动通知目标类型不合法');
      const owner = await ownerTarget();
      if (!owner) fail('BI_OWNER_REQUIRED', '尚未绑定接收通知的主人');
      if (!(await ownerOk(owner))) fail('BI_OWNER_REQUIRED', '当前账号不是机器人主人');
      const id = normalizedKind === 'group' ? safeGroupId(groupId) : '';
      if (normalizedKind === 'group' && !id) {
        fail('BI_TARGET_INVALID', '群目标格式不合法');
      }
      if (normalizedKind === 'group' && !(await groupReady(id))) {
        fail('BI_GROUP_UNAVAILABLE', '所选群不存在或当前不可用');
      }
      if (!guardOk(guard) || (await ownerTarget()) !== owner) {
        fail('BI_STALE', '互动通知目标校验已失效');
      }
      let outcome;
      try {
        outcome = await store.transaction((draft) => {
          if (!draft.target) draft.target = { kind: 'c2c', groupId: '', version: 0 };
          const current = targetSnapshot(draft, owner);
          if (current.kind === normalizedKind
            && (normalizedKind === 'c2c'
              || current.groupId === id)) {
            return { changed: false, version: current.version, kind: normalizedKind };
          }
          draft.target.kind = normalizedKind;
          draft.target.groupId = normalizedKind === 'group' ? id : '';
          draft.target.version = Math.max(0, Number(draft.target.version) || 0) + 1;
          draft.target.updatedAt = now();
          return {
            changed: true,
            version: draft.target.version,
            kind: normalizedKind,
          };
        }, { guard });
      } catch (error) {
        if (error instanceof BiliInteractionDeliveryError) throw error;
        fail('BI_WRITE_FAILED', '互动通知目标写入失败', { cause: error });
      }
      if (!guardOk(guard) || (await ownerTarget()) !== owner
        || (normalizedKind === 'group' && !(await groupReady(id)))) {
        fail('BI_STALE', '互动通知目标校验已失效');
      }
      return {
        ok: true,
        changed: outcome.changed,
        kind: normalizedKind,
        version: outcome.version,
        ...(normalizedKind === 'group' ? { groupId: id } : {}),
      };
    });
  }

  function passiveBudget(msg, limit = BI_CLAIM_LIMIT, at = now()) {
    const receivedAt = Number(msg?.receivedAt);
    const expired = Number.isFinite(receivedAt) && receivedAt > 0
      && (at < receivedAt || at - receivedAt > PASSIVE_WINDOW_MS);
    const observed = Number(msg?.kind === 'c2c'
      ? msg?.api?.seqMap?.get?.(msg?.id) : 0) || 0;
    const external = Number(msg?.ctx?.api?.seqMap?.get?.(msg?.id)) || 0;
    const host = Number(ctx?.api?.seqMap?.get?.(msg?.id)) || 0;
    const tracked = passiveUsed.get(msg) || 0;
    const used = Math.max(observed, external, host, tracked);
    return { limit, used, remaining: expired ? 0 : Math.max(0, limit - used), expired };
  }

  function reservePassive(msg) {
    passiveUsed.set(msg, (passiveUsed.get(msg) || 0) + 1);
  }

  async function claimFenceChunk({ uid, epoch, batch, guard }) {
    return await claimFence({ uid, epoch, targetVersion: batch.targetVersion, guard }) &&
      (await ownerTarget()) === batch.ownerTarget &&
      await claimFence({ uid, epoch, targetVersion: batch.targetVersion, guard });
  }

  async function sendClaimSegment({ msg, uid, epoch, batch, segment, guard }) {
    if (!(await claimFenceChunk({ uid, epoch, batch, guard }))) return 'stale';
    const prior = ledgerState(await readLedger(ctx, segment.requestId));
    if (prior === 'sent') {
      await commitReconciledFromLedger({ uid, epoch, batchKey: batch.key, segment, state: 'sent' });
      return 'sent';
    }
    if (prior === 'pending' || prior === 'unknown') {
      await commitReconciledFromLedger({ uid, epoch, batchKey: batch.key, segment, state: prior });
      return prior;
    }
    if (passiveBudget(msg).remaining <= 0) return 'stale';
    try {
      await reserveShared({ guard });
    } catch {
      return 'blocked';
    }
    if (!(await claimFenceChunk({ uid, epoch, batch, guard }))) return 'stale';
    const at = now();
    try {
      await store.transaction((draft) => {
        const account = draft.accounts?.[uid];
        const currentBatch = account?.batches?.[batch.key];
        const currentSegment = currentBatch?.segments?.[segment.index];
        if (!account || account.accountEpoch !== epoch || draft.currentUid !== uid
          || !currentBatch || !currentSegment || currentSegment.state !== segment.state) {
          fail('BI_STALE', '领取分段状态已变化');
        }
        currentSegment.state = 'sending';
        currentSegment.attempts = Number(currentSegment.attempts || 0) + 1;
        currentSegment.updatedAt = at;
        recomputeBatchAndEvents(currentBatch, at);
        syncEventBatchState(account, currentBatch, at);
      }, { guard });
    } catch {
      return 'stale';
    }
    if (!(await claimFenceChunk({ uid, epoch, batch, guard }))) {
      await revertUnsent(uid, batch.key, segment.index, at);
      return 'stale';
    }
    if (typeof msg.replyNow !== 'function') {
      await revertUnsent(uid, batch.key, segment.index, at);
      return 'stale';
    }
    let returned;
    let error = null;
    try {
      reservePassive(msg);
      returned = await msg.replyNow(segment.body, {
        requestId: segment.requestId,
        onError: (value) => { error = value; },
      });
    } catch (value) {
      error = value;
    }
    const state = await classify(ctx, segment.requestId, returned, error);
    await commitBatchSegment({
      uid,
      batchKey: batch.key,
      segmentIndex: segment.index,
      state,
      at: now(),
    });
    return state;
  }

  async function commitReconciledFromLedger({
    uid, epoch, batchKey, segment, state,
  }) {
    const at = now();
    await store.transaction((draft) => {
      const account = draft.accounts?.[uid];
      const batch = account?.batches?.[batchKey];
      const current = batch?.segments?.[segment.index];
      if (!account || account.accountEpoch !== epoch || !batch || !current) return;
      if (!['sending', 'pending', 'unknown', 'failed', segment.state].includes(current.state)) return;
      current.state = state;
      current.updatedAt = at;
      if (state === 'sent') current.sentAt = at;
      if (state === 'failed') current.nextRetryAt = retryAt(current.attempts, at);
      recomputeBatchAndEvents(batch, at);
      if (batch.state === 'sent') markSentEvents(account, batch, at);
      else syncEventBatchState(account, batch, at);
    });
  }

  async function claim(msg, { category, guard } = {}) {
    return withLock(async () => {
      if (!guardOk(guard)) return { sent: 0, remaining: 0, reasonCode: 'BI_STALE' };
      await reconcileUnlocked();
      const state = await stateSnapshot();
      const uid = state.currentUid;
      const account = state.accounts?.[uid];
      const owner = await ownerTarget();
      if (!validOwnerMessage(msg, owner) || !(await ownerOk(owner))) {
        fail('BI_OWNER_REQUIRED', '请在主人 QQ 私聊中领取互动通知');
      }
      if (!uid || !account) {
        return { sent: 0, remaining: 0, reasonCode: 'BI_ACCOUNT_INVALID' };
      }
      const requestedCategory = category === undefined ? '' : normalizeCategory(category);
      if (category !== undefined && !requestedCategory) {
        fail('BI_CATEGORY_INVALID', '互动通知类别不合法');
      }
      const target = targetSnapshot(state, owner);
      const claimDestination = {
        ownerTarget: owner,
        kind: 'c2c',
        target: owner,
        version: target.version,
      };
      const budget = passiveBudget(msg);
      if (budget.remaining <= 0) {
        return { sent: 0, remaining: 0, expired: budget.expired, reasonCode: 'BI_PASSIVE_BUDGET' };
      }

      let sent = 0;
      let stopped = false;
      const categories = requestedCategory ? [requestedCategory] : CATEGORIES;
      for (const currentCategory of categories) {
        for (const batch of recoverableBatches(
          account,
          claimDestination,
          currentCategory,
          now(),
        )) {
          for (const segment of batchSegments(batch)) {
            if (passiveBudget(msg).remaining <= 0) {
              stopped = true;
              break;
            }
            if (!UNSENT_SEGMENT_STATES.has(segment.state)) continue;
            const result = await sendClaimSegment({
              msg, uid, epoch: account.accountEpoch, batch, segment, guard,
            });
            if (result === 'sent') sent += 1;
            else if (['stale', 'pending', 'unknown'].includes(result)) {
              stopped = true;
              break;
            }
          }
          if (stopped || passiveBudget(msg).remaining <= 0) break;
        }
        if (stopped || passiveBudget(msg).remaining <= 0) break;
      }

      if (!stopped && passiveBudget(msg).remaining > 0) {
        for (const currentCategory of categories) {
          if (passiveBudget(msg).remaining <= 0) break;
          const fresh = await stateSnapshot();
          const currentAccount = fresh.accounts?.[uid];
          if (!currentAccount || fresh.currentUid !== uid
            || currentAccount.accountEpoch !== account.accountEpoch) break;
          const packed = await packEvents(currentAccount, currentCategory, now());
          if (!packed.candidates.length) continue;
          const created = await createBatch({
            guard,
            uid,
            epoch: account.accountEpoch,
            category: currentCategory,
            destination: claimDestination,
            candidates: packed.candidates,
            body: packed.body,
            claim: true,
          });
          if (!created?.key || created.skipped) continue;
          const { batch } = await readBatch(uid, created.key);
          if (!batch) continue;
          for (const segment of batchSegments(batch)) {
            if (passiveBudget(msg).remaining <= 0) break;
            const result = await sendClaimSegment({
              msg, uid, epoch: account.accountEpoch, batch, segment, guard,
            });
            if (result === 'sent') sent += 1;
            else if (['stale', 'pending', 'unknown'].includes(result)) {
              stopped = true;
              break;
            }
          }
          if (stopped) break;
        }
      }

      const final = await stateSnapshot();
      const events = Object.values(final.accounts?.[uid]?.events || {});
      const remaining = events.filter((event) => (requestedCategory
        ? event.category === requestedCategory : true)
        && event.state !== 'sent').length;
      return {
        sent,
        remaining,
        passiveRemaining: passiveBudget(msg).remaining,
        expired: budget.expired,
      };
    });
  }

  async function view(msg, { shortId, page = 1, guard } = {}) {
    return withLock(async () => {
      if (!guardOk(guard)) fail('BI_STALE', '互动通知服务已停用');
      const owner = await ownerTarget();
      if (!validOwnerMessage(msg, owner) || !(await ownerOk(owner))) {
        fail('BI_OWNER_REQUIRED', '请在主人 QQ 私聊中查看互动通知');
      }
      const match = SHORT_ID_RE.exec(String(shortId || '').trim());
      if (!match) return { ok: false, reasonCode: 'BI_NOT_FOUND', sent: 0, remaining: 0 };
      const lookup = match[1].toUpperCase();
      const state = await stateSnapshot();
      const uid = state.currentUid;
      const account = state.accounts?.[uid];
      const destination = targetSnapshot(state, owner);
      const found = eventEntries(account).find(({ event }) => {
        const short = SHORT_ID_RE.exec(String(event.shortId || ''));
        return short && short[1].toUpperCase() === lookup;
      });
      if (!found) return { ok: false, reasonCode: 'BI_NOT_FOUND', sent: 0, remaining: 0 };
      const body = await renderEvent(found.event, { summary: false });
      const rawParts = splitLongText(body, BI_DELIVERY_TEXT_LIMIT - 20);
      const totalPages = Math.max(1, rawParts.length);
      const pageNumber = Math.max(1, Math.floor(Number(page) || 1));
      if (pageNumber > totalPages) {
        return {
          ok: false, reasonCode: 'BI_PAGE_OUT_OF_RANGE',
          sent: 0, remaining: rawParts.length,
          page: pageNumber, totalPages,
        };
      }
      const index = pageNumber - 1;
      const prefix = totalPages > 1 ? `[${pageNumber}/${totalPages}]\n` : '';
      const selected = `${prefix}${rawParts[index]}`;
      const requestId = makeRequestId({
        purpose: 'BI-view',
        robotKey: state.robotKey,
        accountUid: uid,
        accountEpoch: account.accountEpoch,
        category: found.event.category,
        targetVersion: targetSnapshot(state, owner).version,
        batchKey: `${found.event.sourceRevision}:${String(msg.id || '')}`,
        segment: index,
      });
      if (!msg.id || passiveBudget(msg).remaining <= 0) return { sent: 0, reasonCode: 'BI_PASSIVE_BUDGET' };
      let prior = ledgerState(await readLedger(ctx, requestId));
      const saved = readState().viewNotifications?.[requestId];
      prior ||= ['sending', 'pending', 'unknown'].includes(saved?.state) ? 'unknown' : saved?.state || '';
      if (prior === 'sent') {
        return {
          ok: true, sent: 0, remaining: Math.max(0, rawParts.length - pageNumber),
          page: pageNumber, totalPages, shortId: lookup, deduplicated: true,
        };
      }
      if (prior && prior !== 'failed') {
        return {
          ok: false, reasonCode: `BI_${prior.toUpperCase()}`,
          sent: 0, remaining: Math.max(0, rawParts.length - pageNumber),
          page: pageNumber, totalPages, shortId: lookup,
        };
      }
      if (typeof msg.replyNow !== 'function') {
        fail('BI_DELIVERY_UNAVAILABLE', '当前私聊不支持回复');
      }
      const fence = () => fenceReady({ guard, uid, epoch: account.accountEpoch, destination });
      if (!(await fence())) {
        fail('BI_STALE', '互动通知查看已失效');
      }
      await reserveShared({ guard });
      if (!(await fence()) || passiveBudget(msg).remaining <= 0) fail('BI_STALE', '互动通知查看已失效');
      await saveAux('viewNotifications', requestId, {
        requestId, state: 'sending', createdAt: now(),
      }, guard);
      if (!(await fence())) fail('BI_STALE', '互动通知查看已失效');
      let returned;
      let error = null;
      try {
        reservePassive(msg);
        returned = await msg.replyNow(selected, {
          requestId,
          onError: (value) => { error = value; },
        });
      } catch (value) {
        error = value;
      }
      const resultState = await classify(ctx, requestId, returned, error);
      await saveAux('viewNotifications', requestId, {
        requestId, state: resultState, createdAt: now(),
      }, guard).catch(() => {});
      const sent = resultState === 'sent' ? 1 : 0;
      return {
        ok: sent === 1,
        sent,
        remaining: Math.max(0, rawParts.length - pageNumber),
        page: pageNumber,
        totalPages,
        shortId: lookup,
        reasonCode: resultState === 'sent' ? '' : `BI_${resultState.toUpperCase()}`,
      };
    });
  }

  async function saveAux(table, key, value, guard) {
    return store.transaction((draft) => {
      draft[table] ||= {};
      const rows = draft[table];
      if (!rows[key] && Object.keys(rows).length >= 100) {
        const removable = Object.keys(rows).filter((id) => ['sent', 'failed'].includes(rows[id]?.state))
          .sort((left, right) => rows[left].createdAt - rows[right].createdAt);
        while (Object.keys(rows).length >= 100 && removable.length) delete rows[removable.shift()];
        if (Object.keys(rows).length >= 100) fail('BI_CAPACITY', '待核对的互动投递已达上限');
      }
      rows[key] = clone(value);
      return rows[key];
    }, { guard });
  }

  async function sendTest(msg, { guard } = {}) {
    return withLock(async () => {
      if (!guardOk(guard)) fail('BI_STALE', '互动通知服务已停用');
      const owner = await ownerTarget();
      if (!owner || !(await ownerOk(owner))) {
        fail('BI_OWNER_REQUIRED', '尚未绑定接收通知的主人');
      }
      if (msg !== undefined && msg !== null && !validOwnerMessage(msg, owner)) {
        fail('BI_OWNER_REQUIRED', '请在主人 QQ 私聊中发送测试');
      }
      const state = await stateSnapshot();
      const uid = String(state.currentUid || '');
      const account = state.accounts?.[uid];
      const destination = targetSnapshot(state, owner);
      if (!destination.target) fail('BI_TARGET_INVALID', '尚未配置互动通知目标');
      const access = await accessReady(destination);
      if (!access.ok) {
        return { ok: false, sent: 0, state: access.reasonCode };
      }
      if (!guardOk(guard) || (await ownerTarget()) !== owner
        || !sameDestination(targetSnapshot(await stateSnapshot(), owner), destination)
        || (destination.kind === 'group' && !(await groupReady(destination.target)))) {
        fail('BI_STALE', '互动通知目标已变化');
      }
      const testKey = stableHash([uid, account?.accountEpoch || '', owner, destination.kind, destination.target, destination.version]);
      const saved = readState().testNotifications?.[testKey];
      let requestId = saved?.requestId || makeRequestId({
        purpose: 'BI-test',
        robotKey: state.robotKey,
        accountUid: uid,
        accountEpoch: account?.accountEpoch || '',
        category: 'test',
        targetVersion: destination.version,
        batchKey: `${destination.kind}:${destination.target}:${randomUUID()}`,
        segment: 0,
      });
      let prior = ledgerState(await readLedger(ctx, requestId));
      if (!prior && ['sending', 'pending', 'unknown'].includes(saved?.state)) prior = 'unknown';
      if (['pending', 'unknown'].includes(prior)) return { ok: false, sent: 0, state: prior };
      if (prior === 'sent' || saved?.state === 'sent') requestId = makeRequestId({
        purpose: 'BI-test', robotKey: state.robotKey, accountUid: uid,
        accountEpoch: account?.accountEpoch || '', category: 'test', targetVersion: destination.version,
        batchKey: `${destination.kind}:${destination.target}:${randomUUID()}`, segment: 0,
      });
      const fence = () => fenceReady({
        guard, uid, epoch: account?.accountEpoch || '', destination,
      });
      if (!(await fence())) fail('BI_STALE', '互动通知目标已变化');
      await saveAux('testNotifications', testKey, { requestId, state: 'planned', createdAt: now() }, guard);
      try {
        await reserveShared({ guard });
      } catch (error) {
        return { ok: false, sent: 0, state: errorReason(error) };
      }
      if (!(await fence())) fail('BI_STALE', '互动通知目标已变化');
      await saveAux('testNotifications', testKey, { requestId, state: 'sending', createdAt: now() }, guard);
      if (!(await fence())) fail('BI_STALE', '互动通知目标已变化');
      const body = `【${profile.label || 'B站'} · 互动通知测试】\n`
        + '主人通知通道测试成功。\n'
        + '这是明确标注的示例，不对应任何真实点赞、回复或关注。\n'
        + `编号：${profile.shortPrefix || 'BI'}-TEST-${stableHash([requestId], 12).toUpperCase()}`;
      let returned;
      let error = null;
      let resultState;
      const viaCenter = await dispatchViaCenter(ctx, center, {
        feature: 'bili_interaction',
        body,
        requestId,
        destination,
        singleSegment: true,
      });
      if (viaCenter) {
        returned = viaCenter.returned;
        resultState = viaCenter.state;
      } else {
        try {
          returned = await ctx.push(destination.target, body, {
            kind: destination.kind,
            requestId,
          });
        } catch (value) {
          error = value;
        }
        resultState = await classify(ctx, requestId, returned, error);
      }
      await saveAux('testNotifications', testKey, { requestId, state: resultState, createdAt: now() }, guard).catch(() => {});
      return {
        ok: resultState === 'sent',
        sent: resultState === 'sent' ? 1 : 0,
        state: resultState,
      };
    });
  }

  function pendingSummary({ limit = 20 } = {}) {
    try {
      if (!active()) return { ok: false, reasonCode: 'BI_STALE', count: 0, messages: [] };
      const state = readState();
      const uid = state.currentUid;
      const account = state.accounts?.[uid];
      const max = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
      const events = eventEntries(account)
        .filter(({ event }) => event.state !== 'sent')
        .sort(sortEntries);
      const unfinished = events.length;
      const pending = events.filter(({ event }) => event.state === 'pending').length;
      const unknown = events.filter(({ event }) => event.state === 'unknown').length;
      return {
        ok: true,
        count: unfinished,
        unfinished,
        pending,
        unknown,
        messages: events.slice(0, max).map(({ event }) => ({
          shortId: event.shortId,
          category: event.category,
          state: event.state,
          at: Number(event.createdAt || event.observedAt) || null,
        })),
        targetKind: targetSnapshot(state, 'owner').kind,
      };
    } catch (error) {
      return {
        ok: false,
        reasonCode: errorReason(error),
        count: 0,
        messages: [],
      };
    }
  }

  function status() {
    if (!active()) {
      return {
        available: false,
        state: 'disabled',
        reasonCode: 'BI_STALE',
        queue: {},
      };
    }
    try {
      const state = readState();
      const uid = state.currentUid;
      const account = state.accounts?.[uid];
      const owner = String(sharedStore.binding()?.target || '');
      const target = targetSnapshot(state, owner);
      const events = Object.values(account?.events || {});
      const batches = Object.values(account?.batches || {});
      const segments = batches.flatMap((batch) => batch?.segments || []);
      const count = (list, states) => list.filter((item) => states.includes(item?.state)).length;
      let rate = null;
      if (typeof sharedStore.rateInfo === 'function') {
        try { rate = sharedStore.rateInfo(); } catch { rate = null; }
      }
      return {
        available: true,
        state: uid ? 'active' : 'inactive',
        queue: {
          unfinished: events.filter((event) => event.state !== 'sent').length,
          queued: count(events, ['queued']),
          batched: count(events, ['batched']),
          pending: count(events, ['pending']),
          unknown: count(events, ['unknown']),
          sent: count(events, ['sent']),
          batches: batches.filter((batch) => batch?.state !== 'sent').length,
          segments: segments.length,
          sendingSegments: count(segments, ['sending']),
          failedSegments: count(segments, ['failed']),
        },
        target: {
          kind: target.kind,
          ...(target.kind === 'group' && target.groupId ? { groupId: target.groupId } : {}),
          version: target.version,
        },
        rate: rate ? {
          used: Number(rate.used) || 0,
          remaining: Number(rate.remaining) || 0,
          nextAt: rate.nextAt ?? null,
        } : null,
      };
    } catch (error) {
      return {
        available: false,
        state: 'error',
        reasonCode: errorReason(error),
        queue: {},
      };
    }
  }

  function deactivate() {
    disposed = true;
    return {
      available: false,
      state: 'disabled',
      reasonCode: 'BI_STALE',
      queue: {},
    };
  }

  return {
    pump,
    claim,
    view,
    sendTest,
    configureTarget,
    pendingSummary,
    status,
    deactivate,
    flush: () => Promise.all([
      Promise.resolve(store.flush?.()),
      tail,
    ]),
  };
}

export {
  classifyError,
  classifyReturned,
  clipText,
  normalizeQuota,
  normalizeReach,
  readLedger,
  splitLongText,
};
