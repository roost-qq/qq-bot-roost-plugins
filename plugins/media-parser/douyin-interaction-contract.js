// Plugin-owned transport contract. Never import the SDK into the host process.
export const NOTICE_PROFILE = 'desktop-notice-v1';
export const NOTICE_PATH = '/aweme/v1/web/notice/';
export const NOTICE_COUNT_PATH = '/aweme/v1/web/notice/count/';
export const NOTICE_GROUPS = Object.freeze({ like: '3', reply: '2', follow: '401' });
export const NOTICE_PAGE_SIZE = 20;
export const NOTICE_MAX_BYTES = 512 * 1024;
export const noticeError = (code = 'DYI_RESPONSE') => Object.assign(new Error(code), { code });
export const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export function decimal(value, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw noticeError();
  const text = String(value ?? '');
  if (!/^(0|[1-9]\d{0,39})$/.test(text)) throw noticeError();
  return text;
}
function exact(value, keys) {
  if (!object(value) || Object.keys(value).some((key) => !keys.includes(key))) throw noticeError('DY_PAYLOAD_INVALID');
}
export function validateInteractionPayload(action, value = {}) {
  if (action === 'setConsumers') {
    exact(value, ['dmEnabled']);
    if (typeof value.dmEnabled !== 'boolean') throw noticeError('DY_PAYLOAD_INVALID');
    return { dmEnabled: value.dmEnabled };
  }
  if (action === 'interactionCapabilities') {
    exact(value, []);
    return {};
  }
  exact(value, action === 'interactionPage'
    ? ['category', 'cursor', 'count', 'accountEpoch', 'providerAccountId']
    : ['accountEpoch', 'providerAccountId']);
  if (!Number.isSafeInteger(value.accountEpoch) || value.accountEpoch < 1) throw noticeError('DY_PAYLOAD_INVALID');
  const providerAccountId = decimal(value.providerAccountId);
  if (providerAccountId === '0') throw noticeError('DY_PAYLOAD_INVALID');
  const base = { providerAccountId, accountEpoch: value.accountEpoch };
  if (action === 'interactionCounts') return base;
  if (!Object.hasOwn(NOTICE_GROUPS, value.category) || value.count !== NOTICE_PAGE_SIZE) throw noticeError('DY_PAYLOAD_INVALID');
  const cursor = value.cursor ?? { maxTime: '0', minTime: '1' };
  exact(cursor, ['maxTime', 'minTime']);
  return { ...base, category: value.category, count: NOTICE_PAGE_SIZE,
    cursor: { maxTime: decimal(cursor.maxTime), minTime: decimal(cursor.minTime) } };
}
export function validateNoticeQuery(pathname, value) {
  if (!object(value)) throw noticeError('DY_BUSINESS_BLOCKED');
  const count = pathname === NOTICE_COUNT_PATH;
  const keys = count ? ['isNewNotice', 'needSocialCount']
    : ['category', 'group', 'count', 'maxTime', 'minTime', 'markRead', 'isNewNotice', 'topGroup'];
  if (Object.keys(value).length !== keys.length || Object.keys(value).some((key) => !keys.includes(key))) throw noticeError('DY_BUSINESS_BLOCKED');
  if (value.isNewNotice !== '1') throw noticeError('DY_BUSINESS_BLOCKED');
  if (count) {
    if (value.needSocialCount !== '1') throw noticeError('DY_BUSINESS_BLOCKED');
  } else if (!Object.hasOwn(NOTICE_GROUPS, value.category) || NOTICE_GROUPS[value.category] !== value.group
    || value.count !== '20' || value.markRead !== '0' || value.topGroup !== '0') throw noticeError('DY_BUSINESS_BLOCKED');
  if (!count) { decimal(value.maxTime); decimal(value.minTime); }
  return Object.freeze({ ...value });
}
export function noticeQueryFromUrl(target) {
  const query = target.searchParams;
  const allowed = new Set([
    'aid', 'version_name', 'version_code', 'device_platform', 'os_version', 'screen_width', 'screen_height',
    'browser_language', 'browser_platform', 'browser_name', 'browser_version', 'browser_online', 'cookie_enabled',
    'device_id', 'did', 'iid', 'awemeim_guid', 'channel', 'address_book_access', 'appTheme', 'count', 'gps_access',
    'is_mark_read', 'is_new_notice', 'max_time', 'min_time', 'notice_group', 'top_group',
    'user_avatar_shrink', 'video_cover_shrink', 'need_social_count',
  ]);
  for (const key of query.keys()) if (!allowed.has(key)) throw noticeError('DY_BUSINESS_BLOCKED');
  for (const key of query.keys()) if (query.getAll(key).length !== 1) throw noticeError('DY_BUSINESS_BLOCKED');
  if (target.pathname === NOTICE_COUNT_PATH) {
    if (['is_mark_read', 'notice_group', 'max_time', 'min_time', 'count'].some((key) => query.has(key))) throw noticeError('DY_BUSINESS_BLOCKED');
    return validateNoticeQuery(target.pathname, { isNewNotice: query.get('is_new_notice'), needSocialCount: query.get('need_social_count') });
  }
  const group = query.get('notice_group');
  return validateNoticeQuery(target.pathname, {
    category: Object.keys(NOTICE_GROUPS).find((key) => NOTICE_GROUPS[key] === group),
    group, count: query.get('count'), maxTime: query.get('max_time'), minTime: query.get('min_time'),
    markRead: query.get('is_mark_read'), isNewNotice: query.get('is_new_notice'), topGroup: query.get('top_group'),
  });
}
export function validateInteractionResponse(action, value, payload = {}) {
  if (!object(value) || Buffer.byteLength(JSON.stringify(value)) > NOTICE_MAX_BYTES) throw noticeError();
  if (action === 'setConsumers') {
    if (typeof value.dmEnabled !== 'boolean') throw noticeError();
    return { dmEnabled: value.dmEnabled };
  }
  if (action === 'interactionCapabilities') {
    if (value.sourceProfile !== NOTICE_PROFILE || !Number.isSafeInteger(value.accountEpoch)) throw noticeError();
    return { sourceProfile: NOTICE_PROFILE, accountEpoch: value.accountEpoch,
      providerAccountId: decimal(value.providerAccountId, true), online: value.online === true,
      categories: Object.fromEntries(Object.keys(NOTICE_GROUPS).map((key) =>
        [key, { supported: true, verified: true, state: 'available' }])) };
  }
  if (value.providerAccountId !== payload.providerAccountId || value.accountEpoch !== payload.accountEpoch
    || value.sourceProfile !== NOTICE_PROFILE || !Number.isSafeInteger(value.observedAt) || value.observedAt < 0) throw noticeError('DYI_STALE');
  if (action === 'interactionCounts') {
    if (!object(value.counts) || Object.entries(value.counts).some(([key, count]) =>
      !Object.hasOwn(NOTICE_GROUPS, key) || !Number.isSafeInteger(count) || count < 0)) throw noticeError();
    return { providerAccountId: value.providerAccountId, accountEpoch: value.accountEpoch,
      sourceProfile: NOTICE_PROFILE, observedAt: value.observedAt, counts: { ...value.counts } };
  }
  if (value.category !== payload.category || typeof value.hasMore !== 'boolean'
    || !Array.isArray(value.normalizedNotices) || value.normalizedNotices.length > NOTICE_PAGE_SIZE
    || !Number.isSafeInteger(value.filtered) || value.filtered < 0 || value.filtered > NOTICE_PAGE_SIZE
    || !Number.isSafeInteger(value.quarantined) || value.quarantined < 0 || value.quarantined > NOTICE_PAGE_SIZE
    || value.filtered + value.quarantined + value.normalizedNotices.length > NOTICE_PAGE_SIZE) throw noticeError();
  const normalizedNotices = [];
  for (const item of value.normalizedNotices) {
    if (!object(item) || item.category !== payload.category || typeof item.identity !== 'string' || !/^(like|reply|follow):\d{1,40}$/.test(item.identity)
      || typeof item.sourceRevision !== 'string' || item.sourceRevision.length > 128
      || !Array.isArray(item.actorNames) || item.actorNames.length > 100
      || !Array.isArray(item.actorUids) || item.actorUids.length > 100
      || item.actorNames.some((v) => typeof v !== 'string' || !v || v.length > 200)
      || item.actorUids.some((v) => !/^\d{1,40}$/.test(v))
      || !Number.isSafeInteger(item.count) || item.count < 0
      || !(item.sourceAt === null || Number.isSafeInteger(item.sourceAt) && item.sourceAt > 0)
      || typeof item.aggregate !== 'boolean' || typeof item.unavailable !== 'boolean') throw noticeError();
    for (const key of ['objectId', 'type', 'business', 'title', 'body', 'targetContent', 'rootContent', 'link'])
      if (typeof item[key] !== 'string' || item[key].length > 32000) throw noticeError();
    if (decimal(item.sourceNoticeId) !== item.identity.split(':')[1]
      || !({ like: ['work_like'], reply: ['comment_reply', 'work_comment'], follow: ['new_follow'] }[payload.category].includes(item.type))
      || !['notice:1', `count:${item.count}`].includes(item.sourceRevision)) throw noticeError();
    const picked = Object.fromEntries([
      'category', 'identity', 'sourceNoticeId', 'sourceRevision', 'sourceAt', 'count', 'aggregate', 'unavailable',
      'actorNames', 'actorUids', 'objectId', 'type', 'business', 'title', 'body', 'targetContent', 'rootContent', 'link',
    ].map((key) => [key, item[key]]));
    picked.commentId = decimal(item.commentId, true);
    picked.parentCommentId = decimal(item.parentCommentId, true);
    picked.noticeType = { like: '41', reply: '31', follow: '33' }[payload.category];
    picked.actorSecUid = typeof item.actorSecUid === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(item.actorSecUid) ? item.actorSecUid : '';
    picked.completeness = item.completeness === 'partial_actors' ? 'partial_actors' : 'visible_notice';
    normalizedNotices.push(picked);
  }
  const nextCursor = value.nextCursor === null ? null : {
    maxTime: decimal(value.nextCursor?.maxTime), minTime: decimal(value.nextCursor?.minTime),
  };
  if (value.hasMore && !nextCursor) throw noticeError();
  return {
    providerAccountId: value.providerAccountId, accountEpoch: value.accountEpoch, sourceProfile: NOTICE_PROFILE,
    observedAt: value.observedAt, category: payload.category, hasMore: value.hasMore, nextCursor, normalizedNotices,
    filtered: value.filtered, quarantined: value.quarantined,
    coverage: { limited: true, reason: value.quarantined ? 'DYI_SCHEMA_GAP' : 'DYI_VISIBLE_WINDOW' },
    finiteReasonCode: value.quarantined ? 'DYI_SCHEMA_GAP' : '',
  };
}
