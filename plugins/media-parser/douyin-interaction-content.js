import { createHash } from 'node:crypto';
import { decimal, object, noticeError } from './douyin-interaction-contract.js';

const text = (value, size = 32000) => typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').slice(0, size) : '';
const id = (value) => { try { const v = decimal(value, true); return v === '0' ? '' : v; } catch { return ''; } };
export function safeInteractionLink(value) {
  if (typeof value !== 'string' || value.length > 2048) return '';
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.hostname !== 'www.douyin.com' || u.port || u.username || u.password || u.hash) return '';
    if (/^\/(video|note)\/[1-9]\d{0,39}$/.test(u.pathname) && !u.search) return u.href;
    if (/^\/user\/[A-Za-z0-9_-]{8,200}$/.test(u.pathname) && !u.search) return u.href;
  } catch {}
  return '';
}
function time(value) {
  const seconds = typeof value === 'string' && /^\d{10}$/.test(value) ? Number(value) : value;
  // Fixed source seconds contract; never guess milliseconds/microseconds.
  return Number.isSafeInteger(seconds) && seconds >= 946684800 && seconds <= 7258118400 ? seconds * 1000 : null;
}
export function normalizeNotice(raw, category) {
  if (!object(raw)) throw noticeError();
  const nid = id(raw.nid_str ?? raw.nid);
  if (!nid) return { quarantined: true, reasonCode: 'DYI_IDENTITY' };
  const type = String(raw.type ?? '');
  if (raw.at || raw.mention || raw.interactive_notice || raw.message?.reaction || ['45', '98', '9009', '9002', '514', '9067'].includes(type)) return { filtered: true };
  const expected = { like: ['41', 'digg'], reply: ['31', 'comment'], follow: ['33', 'follow'] }[category];
  if (!expected || type !== expected[0] || !object(raw[expected[1]])) return { quarantined: true, reasonCode: 'DYI_TYPE' };
  const data = raw[expected[1]];
  const comment = category === 'reply' ? data.comment : null;
  // Comment likes have no verified Desktop field contract yet. Preserve the gap.
  if (category === 'like' && (data.comment || id(data.comment_id) || id(data.cid))) return { quarantined: true, reasonCode: 'DYI_COMMENT_LIKE' };
  if (category === 'reply' && !object(comment)) return { quarantined: true, reasonCode: 'DYI_CONTENT' };
  const users = category === 'like' ? data.from_user : [category === 'reply' ? comment.user : data.from_user];
  if (!Array.isArray(users) || users.length > 100 || users.some((u) => !object(u) || !id(u.uid) || !text(u.nickname, 200))) return { quarantined: true, reasonCode: 'DYI_ACTOR' };
  if (!users.length) return { quarantined: true, reasonCode: 'DYI_ACTOR' };
  const aweme = object(data.aweme) ? data.aweme : {};
  const objectId = id(aweme.aweme_id ?? comment?.aweme_id ?? raw.aweme_id);
  const commentId = id(comment?.cid);
  const parent = id(comment?.reply_id) || id(data.level1_comment?.cid) || id(data.parent_id);
  const parentId = parent !== objectId && parent !== commentId ? parent : '';
  if (category !== 'follow' && !objectId) return { quarantined: true, reasonCode: 'DYI_CONTENT' };
  if (category === 'reply' && (!commentId || typeof comment.text !== 'string')) return { quarantined: true, reasonCode: 'DYI_CONTENT' };
  const countRaw = data.merge_count ?? (category === 'like' ? users.length : 1);
  const count = Number(countRaw);
  if (!Number.isSafeInteger(count) || count < 1) return { quarantined: true, reasonCode: 'DYI_CONTENT' };
  const sec = text(users[0].sec_uid, 200);
  const link = category === 'follow'
    ? safeInteractionLink(sec ? `https://www.douyin.com/user/${sec}` : '')
    : safeInteractionLink(`https://www.douyin.com/${aweme.aweme_type === 68 ? 'note' : 'video'}/${objectId}`);
  return {
    category, identity: `${category}:${nid}`, sourceNoticeId: nid, noticeType: type,
    sourceRevision: category === 'like' && data.merge_count !== undefined ? `count:${count}` : 'notice:1',
    sourceAt: time(raw.create_time), objectId, commentId, parentCommentId: parentId,
    type: category === 'reply' ? (parentId ? 'comment_reply' : 'work_comment') : category === 'like' ? 'work_like' : 'new_follow',
    business: category === 'reply' ? `comment:${commentId}` : category,
    actorNames: users.map((u) => text(u.nickname, 200)), actorUids: users.map((u) => id(u.uid)),
    actorSecUid: sec, title: text(aweme.desc, 4000),
    body: category === 'reply' ? text(comment.text) : text(data.content, 4000),
    // This field is only the explicit replied-to comment, never the work title.
    targetContent: category === 'reply' && object(data.reply_comment) ? text(data.reply_comment.text) : '',
    rootContent: category === 'reply' && object(data.level1_comment) ? text(data.level1_comment.text) : '',
    link, count, aggregate: category === 'like' && count > 1,
    unavailable: data.is_deleted === true || comment?.is_deleted === true,
    completeness: category === 'like' && count > users.length ? 'partial_actors' : 'visible_notice',
  };
}
export function eventKey(uid, item, revision = item.sourceRevision) {
  return createHash('sha256').update(`${uid}\0${item.identity}\0${revision}`).digest('hex');
}
export function renderInteraction(event, { summary = true } = {}) {
  const label = { like: '收到的赞', reply: '评论与回复', follow: '新增关注' }[event.category];
  if (!label) throw noticeError('DYI_CONTENT');
  const limit = summary ? 400 : 32000;
  const lines = [`【抖音 · ${label}】`];
  const names = (event.actorNames || []).slice(0, summary ? 3 : 100).map((v) => text(v, 200)).join('、') || '用户';
  lines.push(event.category === 'follow' ? `${names}关注了你`
    : event.category === 'like' ? `${names}赞了你的作品`
      : `${names}${event.type === 'comment_reply' ? '回复了评论' : '评论了作品'}`);
  if (event.category === 'like' && event.aggregate) lines.push(`该条点赞通知有更新；当前显示 ${event.count} 人（名单可能不完整）`);
  if (event.body) lines.push(`${event.category === 'reply' ? '正文' : '说明'}：${text(event.body, limit)}`);
  if (event.targetContent) lines.push(`回复对象：${text(event.targetContent, limit)}`);
  if (event.title) lines.push(`作品：${text(event.title, summary ? 120 : 4000)}`);
  const at = event.sourceAt ?? event.observedAt;
  if (at) lines.push(`${event.sourceAt ? '时间' : '发现时间'}：${new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`);
  const link = safeInteractionLink(event.link);
  if (link) lines.push(`来源：${link}`);
  if (event.shortId) lines.push(`编号：${text(event.shortId, 64)}`);
  return lines.join('\n');
}
