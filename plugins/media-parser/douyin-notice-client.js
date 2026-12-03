import {
  NOTICE_PROFILE, NOTICE_PATH, NOTICE_COUNT_PATH, NOTICE_GROUPS, NOTICE_MAX_BYTES,
  decimal, noticeError, validateInteractionPayload, validateInteractionResponse,
} from './douyin-interaction-contract.js';
import { normalizeNotice } from './douyin-interaction-content.js';

// Uses the already bound Desktop connection. It owns neither cookies nor Session writes.
export async function readNoticePage({ account, payload, loadVendor, now = Date.now, current }) {
  const input = validateInteractionPayload('interactionPage', payload);
  const { ImFriendApi } = await loadVendor('services/im/friends.js');
  const { parseJsonResponse } = await loadVendor('http/response.js');
  const client = account.runtime.bound.client;
  const params = new ImFriendApi(client).commonParams();
  for (const [key, value] of Object.entries({
    address_book_access: '1', appTheme: 'light', count: '20', gps_access: '0',
    is_mark_read: '0', is_new_notice: '1', max_time: input.cursor.maxTime, min_time: input.cursor.minTime,
    notice_group: NOTICE_GROUPS[input.category], top_group: '0', user_avatar_shrink: '144_144', video_cover_shrink: '192_192',
  })) params.set(key, value);
  const url = `https://imdesktop.douyin.com${NOTICE_PATH}?${params}`;
  const response = await client.requestRaw(url, { method: 'GET',
    headers: { Accept: 'application/json, text/plain, */*', Referer: 'https://imdesktop.douyin.com',
      'User-Agent': client.getUserAgent() }, signal: AbortSignal.timeout(15000) }, false);
  if (!current()) throw noticeError('DYI_STALE');
  if (Buffer.byteLength(response.rawText || '') > NOTICE_MAX_BYTES) throw noticeError();
  const body = parseJsonResponse(response, url, { preserveLargeIntegers: true });
  if (body.status_code !== 0) throw noticeError(body.status_code === 8 ? 'DY_AUTH' : 'DYI_API');
  if (!Array.isArray(body.notice_list_v2) || body.notice_list_v2.length > 20 || ![0, 1, '0', '1'].includes(body.has_more)) throw noticeError();
  const normalizedNotices = [];
  let filtered = 0, quarantined = 0;
  for (const raw of body.notice_list_v2) {
    const item = normalizeNotice(raw, input.category);
    if (item.filtered) filtered++;
    else if (item.quarantined) quarantined++;
    else normalizedNotices.push(item);
  }
  const hasMore = body.has_more === 1 || body.has_more === '1';
  const nextCursor = hasMore ? { maxTime: decimal(body.max_time), minTime: decimal(body.min_time) } : null;
  return validateInteractionResponse('interactionPage', {
    sourceProfile: NOTICE_PROFILE, accountEpoch: input.accountEpoch, providerAccountId: input.providerAccountId,
    category: input.category, normalizedNotices, nextCursor, hasMore, observedAt: now(), filtered, quarantined,
    coverage: { limited: true, reason: quarantined ? 'DYI_SCHEMA_GAP' : 'DYI_VISIBLE_WINDOW' },
    finiteReasonCode: quarantined ? 'DYI_SCHEMA_GAP' : '',
  }, input);
}
export async function readNoticeCounts({ account, payload, loadVendor, now = Date.now, current }) {
  const input = validateInteractionPayload('interactionCounts', payload);
  const { ImFriendApi } = await loadVendor('services/im/friends.js');
  const { parseJsonResponse } = await loadVendor('http/response.js');
  const client = account.runtime.bound.client;
  const params = new ImFriendApi(client).commonParams();
  params.set('is_new_notice', '1'); params.set('need_social_count', '1');
  const url = `https://imdesktop.douyin.com${NOTICE_COUNT_PATH}?${params}`;
  const response = await client.requestRaw(url, { method: 'GET', headers: { Accept: 'application/json',
    Referer: 'https://imdesktop.douyin.com', 'User-Agent': client.getUserAgent() },
    signal: AbortSignal.timeout(15000) }, false);
  if (!current()) throw noticeError('DYI_STALE');
  if (Buffer.byteLength(response.rawText || '') > NOTICE_MAX_BYTES) throw noticeError();
  const body = parseJsonResponse(response, url, { preserveLargeIntegers: true });
  if (body.status_code !== 0 || !Array.isArray(body.notice_count)) throw noticeError('DYI_API');
  const counts = {};
  for (const row of body.notice_count) {
    const category = Object.keys(NOTICE_GROUPS).find((key) => NOTICE_GROUPS[key] === String(row.group));
    if (!category) continue;
    if (!Number.isSafeInteger(row.count) || row.count < 0) throw noticeError();
    counts[category] = row.count;
  }
  return validateInteractionResponse('interactionCounts', {
    ...input, sourceProfile: NOTICE_PROFILE, observedAt: now(), counts,
  }, input);
}
