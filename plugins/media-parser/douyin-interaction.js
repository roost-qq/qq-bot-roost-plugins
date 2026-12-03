import { randomUUID } from 'node:crypto';
import { createInteractionAccount, createCategoryState } from './douyin-interaction-store.js';
import { eventKey } from './douyin-interaction-content.js';
import { NOTICE_PAGE_SIZE, validateInteractionResponse, noticeError } from './douyin-interaction-contract.js';

export const CATEGORY_KEYS = Object.freeze({
  like: 'douyinLikeNotifyEnabled', reply: 'douyinReplyNotifyEnabled', follow: 'douyinFollowNotifyEnabled',
});
export const CONFIG_KEYS = Object.freeze([...Object.values(CATEGORY_KEYS),
  'douyinInteractionPollSeconds', 'douyinFollowerPollSeconds']);
const categories = Object.keys(CATEGORY_KEYS);
const safeCode = (error) => /^(DYI|DY|BI|REQUEST)_[A-Z0-9_]{1,64}$/.test(error?.code || '') ? error.code : 'DYI_RESPONSE';
export function createDouyinInteractionService({
  store, runtime, settings, delivery, isActive = () => true, now = Date.now,
  autoSchedule = true, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
}) {
  let disposed = false, generation = 0, timer = null, round = null, rotation = 0;
  let session = null, reasonCode = '', nextRetryAt = 0, backoff = 0;
  let configTail = Promise.resolve();
  const config = () => Object.fromEntries(CONFIG_KEYS.map((key) => [key, settings.current()[key]]));
  const enabled = () => categories.filter((key) => config()[CATEGORY_KEYS[key]] === true);
  const active = () => !disposed && isActive() !== false;
  const current = (token, snapshot) => active() && token === generation
    && (!snapshot || runtime.interactionSessionCurrent(snapshot));
  const interval = (category) => (Number(config()[category === 'follow' ? 'douyinFollowerPollSeconds' : 'douyinInteractionPollSeconds'])
    || (category === 'follow' ? 600 : 300)) * 1000;
  const ready = store.ready;
  function clear() { if (timer) clearTimeoutImpl(timer); timer = null; }
  function schedule() {
    clear();
    if (!autoSchedule || !active() || !enabled().length) return;
    let due = now() + 60000;
    try {
      const state = store.current(), account = state.accounts[state.currentUid];
      if (account) due = Math.min(...enabled().map((key) => account.categories[key].nextDueAt || now()));
    } catch {}
    // Continuations stay low frequency; no timer loops on a schema failure.
    const wait = Math.max(60000, due - now(), nextRetryAt - now());
    timer = setTimeoutImpl(() => { timer = null; check().catch(() => {}); }, wait);
    timer?.unref?.();
  }
  function begin(row, at) {
    const fresh = createCategoryState();
    Object.assign(row, fresh, { observations: row.observations || {}, enabled: true,
      enabledEpoch: randomUUID(), baseline: { phase: 'pending', startedAt: at, completedAt: null,
        boundary: null, limited: true }, reasonCode: 'DYI_BASELINE', nextDueAt: 0 });
  }
  async function configChanged() {
    const token = ++generation;
    clear();
    const captured = config();
    const task = configTail.then(async () => {
      await ready;
      if (!current(token)) return;
      await store.transaction((draft) => {
        draft.enabledWindows ||= {};
        for (const key of categories) {
          const on = captured[CATEGORY_KEYS[key]] === true;
          const prior = draft.enabledWindows[key];
          if (!prior || prior.enabled !== on) draft.enabledWindows[key] = { enabled: on, at: now() };
          for (const account of Object.values(draft.accounts)) {
            const row = account.categories[key];
            if (on && !row.enabled) begin(row, draft.enabledWindows[key].at);
            else if (!on) { row.enabled = false; row.reasonCode = 'DYI_DISABLED'; }
          }
        }
      }, { guard: () => current(token) });
      if (!enabled().length) await runtime.interactionRelease?.();
      if (current(token)) schedule();
    });
    configTail = task.catch(() => {});
    return task;
  }
  async function verifyAccount() {
    await ready;
    const token = generation;
    const candidate = await runtime.interactionSession();
    if (!current(token, candidate)) throw noticeError('DYI_STALE');
    await store.transaction((draft) => {
      draft.currentUid = candidate.uid;
      let account = draft.accounts[candidate.uid];
      if (!account) account = draft.accounts[candidate.uid] = createInteractionAccount(candidate.epoch);
      if (account.accountEpoch !== candidate.epoch) {
        // Events and fixed batches retain their original epoch; delivery filters them.
        account.accountEpoch = candidate.epoch;
        for (const key of categories) account.categories[key] = createCategoryState();
      }
      for (const key of categories) {
        const row = account.categories[key];
        if (config()[CATEGORY_KEYS[key]] && !row.enabled) begin(row, draft.enabledWindows?.[key]?.at || now());
        else if (!config()[CATEGORY_KEYS[key]]) { row.enabled = false; row.reasonCode = 'DYI_DISABLED'; }
      }
    }, { guard: () => current(token, candidate) });
    session = candidate;
    return candidate;
  }
  async function commitPage(snapshot, category, page, inputCursor, isHead, token) {
    const at = now();
    return store.transaction((draft) => {
      if (draft.currentUid !== snapshot.uid || draft.accounts[snapshot.uid]?.accountEpoch !== snapshot.epoch) throw noticeError('DYI_STALE');
      const account = draft.accounts[snapshot.uid], row = account.categories[category];
      if (!row.enabled) throw noticeError('DYI_STALE');
      const wasComplete = row.baseline.phase === 'complete';
      let allKnown = page.normalizedNotices.length > 0, gap = page.quarantined > 0;
      for (const item of page.normalizedNotices) {
        const old = row.observations[item.identity];
        const sameWindow = old?.enabledEpoch === row.enabledEpoch;
        if (!old) allKnown = false;
        const previousCount = Number(old?.count) || 0;
        const reliableCount = category === 'like' && item.sourceRevision.startsWith('count:');
        const oldReliableCount = old?.sourceRevision?.startsWith('count:') === true;
        const highCount = reliableCount && oldReliableCount ? Math.max(previousCount, item.count) : item.count;
        const sourceRevision = reliableCount ? `count:${highCount}` : oldReliableCount ? old.sourceRevision : item.sourceRevision;
        const higher = reliableCount && oldReliableCount && sameWindow && item.count > previousCount;
        const newInWindow = !old && (item.sourceAt !== null && item.sourceAt > row.baseline.startedAt
          || wasComplete && item.sourceAt === null);
        const shouldQueue = !item.unavailable && (higher || newInWindow)
          && !(old?.queuedRevision === sourceRevision || old?.notifiedRevision === sourceRevision);
        if (!old && !wasComplete && item.sourceAt === null) gap = true;
        if (!old && !wasComplete && (item.sourceAt === null
          || Math.abs(item.sourceAt - row.baseline.startedAt) < 1000)) {
          row.transitionCandidates ||= {};
          if (Object.keys(row.transitionCandidates).length < 100) row.transitionCandidates[item.identity] = {
            sourceRevision, observedAt: at, reasonCode: 'DYI_AMBIGUOUS_TIME',
          };
          gap = true;
        }
        // A late lower-count page cannot roll back an aggregate high-water mark.
        const observation = row.observations[item.identity] = {
          ...old, identity: item.identity, category, sourceRevision,
          count: oldReliableCount && !reliableCount ? previousCount : highCount,
          observedAt: old?.observedAt || at, updatedAt: at, sourceAt: item.sourceAt,
          enabledEpoch: row.enabledEpoch, unavailable: item.unavailable,
        };
        if (item.unavailable) {
          for (const event of Object.values(account.events)) {
            if (event.identity !== item.identity || event.state === 'sent') continue;
            event.unavailable = true; event.updatedAt = at;
            const batch = account.batches[event.batchKey];
            if (!batch && event.state === 'queued') event.state = 'recovery';
            else if (batch && batch.segments.every((segment) => ['planned', 'failed'].includes(segment.state))) {
              batch.state = 'recovery'; batch.updatedAt = at; event.state = 'recovery';
            }
          }
        }
        if (!shouldQueue) continue;
        const key = eventKey(snapshot.uid, item, sourceRevision);
        if (!account.events[key]) {
          account.events[key] = {
            ...item, key, sourceRevision, providerId: 'douyin', accountUid: snapshot.uid,
            accountEpoch: snapshot.epoch, shortId: `DYI-${key.slice(0, 12).toUpperCase()}`,
            sourceProfile: page.sourceProfile, state: 'queued', batchKey: '',
            observedAt: at, createdAt: at, updatedAt: at, targetVersion: draft.target.version,
          };
        }
        observation.queuedRevision = sourceRevision; observation.queuedAt = at;
      }
      row.lastCheckAt = row.lastSuccessAt = at;
      row.coverage.pages++;
      row.coverage.limited = true;
      row.coverage.gap ||= gap;
      row.coverage.reason = row.coverage.gap ? 'DYI_SCHEMA_GAP' : 'DYI_VISIBLE_WINDOW';
      row.reasonCode = row.coverage.reason;
      row.sourceObserved = (Number(row.sourceObserved) || 0) + page.normalizedNotices.length;
      row.filtered = (Number(row.filtered) || 0) + page.filtered;
      row.quarantined = (Number(row.quarantined) || 0) + page.quarantined;
      if (page.quarantined) {
        // Keep the source position replayable until an explicit mapping supports it.
        row.scanCursor ||= inputCursor;
        row.scanInProgress = true;
        row.nextDueAt = at + interval(category);
        return;
      }
      const cursorStalled = page.hasMore && inputCursor
        && page.nextCursor.maxTime === inputCursor.maxTime && page.nextCursor.minTime === inputCursor.minTime;
      if (cursorStalled || page.hasMore && !page.normalizedNotices.length && !page.filtered && !page.quarantined) {
        row.coverage.gap = true; row.reasonCode = cursorStalled ? 'DYI_CURSOR_STALL' : 'DYI_EMPTY_PAGE';
        row.nextDueAt = at + interval(category);
        return;
      }
      const caughtUp = !page.hasMore || wasComplete && allKnown;
      if (isHead && row.scanInProgress && !caughtUp) {
        // Keep the durable tail while refreshing the head.
      } else if (!isHead || !row.scanInProgress) {
        row.scanCursor = caughtUp ? null : page.nextCursor;
        row.scanInProgress = !caughtUp;
      }
      if (caughtUp && !row.scanInProgress) {
        row.baseline.phase = 'complete';
        row.baseline.completedAt ||= at;
        // This is only a source-derived visible boundary, never local current time.
        const sourceTimes = page.normalizedNotices.map((item) => item.sourceAt).filter(Number.isFinite);
        if (sourceTimes.length) row.committedBoundary = Math.max(row.committedBoundary || 0, ...sourceTimes);
      }
      row.nextDueAt = at + (row.scanInProgress ? 60000 : interval(category));
    }, { guard: () => current(token, snapshot) && enabled().includes(category) });
  }
  async function readPage(snapshot, category, cursor, head, token) {
    const payload = { category, count: NOTICE_PAGE_SIZE, cursor,
      providerAccountId: snapshot.uid, accountEpoch: snapshot.workerEpoch };
    const raw = await snapshot.request('interactionPage', payload);
    if (!current(token, snapshot)) throw noticeError('DYI_STALE');
    const page = validateInteractionResponse('interactionPage', raw, payload);
    await commitPage(snapshot, category, page, cursor, head, token);
  }
  async function check({ manual = false } = {}) {
    if (round) return round;
    const token = generation;
    round = (async () => {
      await configTail; await ready;
      if (!current(token) || !enabled().length) return status();
      if (now() < nextRetryAt) return status();
      try {
        const snapshot = await verifyAccount();
        if (!current(token, snapshot)) return status();
        const order = categories.map((_, index) => categories[(rotation + index) % categories.length]);
        const due = order.filter((key) => enabled().includes(key)
          && (manual || (store.current().accounts[snapshot.uid].categories[key].nextDueAt || 0) <= now()));
        // First screens have priority over any long category's tail.
        for (const key of due) {
          if (!current(token, snapshot)) break;
          try { await readPage(snapshot, key, { maxTime: '0', minTime: '1' }, true, token); }
          catch (error) {
            if (['DY_AUTH', 'DY_CHALLENGE', 'DY_COOLDOWN', 'DY_BUDGET', 'REQUEST_COOLDOWN', 'REQUEST_BUDGET'].includes(error?.code)) throw error;
            await recordCategoryFailure(snapshot, key, error, token);
          }
        }
        let remaining = 3;
        for (const key of due) {
          if (!current(token, snapshot) || remaining-- <= 0) break;
          const row = store.current().accounts[snapshot.uid].categories[key];
          if (!row.scanInProgress || !row.scanCursor || ['DYI_CURSOR_STALL', 'DYI_SCHEMA_GAP', 'DYI_EMPTY_PAGE'].includes(row.reasonCode)) continue;
          try { await readPage(snapshot, key, row.scanCursor, false, token); }
          catch (error) { await recordCategoryFailure(snapshot, key, error, token); }
        }
        rotation = (rotation + 1) % categories.length;
        if (current(token, snapshot)) {
          reasonCode = ''; nextRetryAt = 0; backoff = 0;
          await delivery.pump({ guard: () => current(token, snapshot), enabledCategories: enabled() });
          await store.prune(now(), { guard: () => current(token, snapshot) });
        }
      } catch (error) {
        reasonCode = safeCode(error);
        if (!['DYI_STALE', 'DY_CANCELLED'].includes(reasonCode)) {
          backoff = Math.min(backoff + 1, 6);
          nextRetryAt = Math.max(now() + 60000 * 2 ** (backoff - 1), Number(error.nextAllowedAt) || 0);
        }
      }
      return status();
    })().finally(() => { round = null; schedule(); });
    return round;
  }
  async function recordCategoryFailure(snapshot, category, error, token) {
    if (!current(token, snapshot)) return;
    await store.transaction((draft) => {
      const row = draft.accounts[snapshot.uid].categories[category];
      row.lastCheckAt = now(); row.reasonCode = safeCode(error);
      row.nextDueAt = now() + interval(category);
      row.coverage.gap = true; row.coverage.reason = row.reasonCode;
    }, { guard: () => current(token, snapshot) });
  }
  function status() {
    let state;
    try { state = store.current(); } catch (error) { return { available: false, state: 'unavailable', reasonCode: safeCode(error), config: config() }; }
    const account = state.accounts[state.currentUid];
    const verified = !!session && runtime.interactionSessionCurrent(session);
    const queue = delivery.status().queue || {};
    return {
      available: true, provider: { id: 'douyin', transport: 'poll' },
      state: !enabled().length ? 'disabled' : reasonCode ? 'backoff' : verified ? 'watching_limited' : 'waiting_login',
      reasonCode, nextRetryAt: nextRetryAt || null, config: config(),
      account: { verified }, target: { ...state.target }, queue,
      capabilities: Object.fromEntries(categories.map((key) => [key, {
        supported: true, verified: true, state: 'available', sourceProfile: 'desktop-notice-v1',
        observed: (account?.categories[key]?.sourceObserved || 0) > 0,
      }])),
      categories: Object.fromEntries(categories.map((key) => {
        const row = account?.categories[key];
        const on = config()[CATEGORY_KEYS[key]] === true;
        return [key, { enabled: on, state: !on ? 'disabled' : !verified ? 'waiting_login'
          : row?.baseline.phase !== 'complete' ? 'initializing' : 'watching_limited',
        reasonCode: row?.reasonCode || '', lastCheckAt: row?.lastCheckAt || null,
        lastSuccessAt: row?.lastSuccessAt || null, nextDueAt: row?.nextDueAt || null,
        baseline: row?.baseline || null, coverage: row?.coverage || { limited: true, gap: false },
        observed: Number(row?.sourceObserved) || 0, quarantined: Number(row?.quarantined) || 0,
        unfinished: Object.values(account?.events || {}).filter((event) => event.category === key && event.state !== 'sent').length }];
      })),
    };
  }
  function invalidate() { generation++; session = null; clear(); schedule(); }
  function deactivate() { disposed = true; generation++; session = null; clear(); }
  return { ready, status, enabled, check, verifyAccount, configChanged, invalidate, deactivate,
    flush: async () => { await configTail; await round; await store.flush(); },
    start: async () => { await configChanged(); schedule(); },
  };
}
