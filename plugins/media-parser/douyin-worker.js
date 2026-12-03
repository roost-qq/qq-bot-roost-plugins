/**
 * Isolated Douyin IM worker.
 *
 * The worker owns one vendored SDK account, the private SDK data directories
 * and a small durable bridge journal. It never owns a request coordinator:
 * every actual HTTP/WebSocket dispatch is handed to douyin-network-gate.js,
 * which asks the parent process for a policy slot before touching the network.
 *
 * Public replies are deliberately enum/boolean/reference-only. Full account
 * identifiers and message bodies appear only in trusted IPC events.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DOUYIN_GATE_CODES,
  DouyinRequestError,
  createDouyinNetworkGate,
  safeGateErrorCode,
} from './douyin-network-gate.js';

import { NOTICE_PROFILE, validateInteractionPayload, noticeError } from './douyin-interaction-contract.js';
import { readNoticePage, readNoticeCounts } from './douyin-notice-client.js';

export const DY_ACTIONS = Object.freeze([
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
]);

export function isNetworkWorkflowAction(action) {
  return action === 'interactionPage' || action === 'interactionCounts'
    || action === 'loginStart' || action === 'loginCancel'
    || action === 'loginLogout' || action === 'verificationOpen'
    || action === 'recover' || action === 'check';
}

export const BRIDGE_VERSION = 2;
export const BRIDGE_LIMITS = Object.freeze({
  maxPending: 500,
  maxSeen: 2000,
  maxConversations: 200,
  maxFileBytes: 2 * 1024 * 1024,
  maxCacheMessages: 100,
  maxReplayBatch: 50,
  maxDbBytes: 64 * 1024 * 1024,
  maxDbMessages: 20_000,
  maxHistoryConversations: 3,
  maxHistoryRequests: 4,
  maxHistoryPageSize: 20,
  maxHistoryPagesPerConversation: 2,
  maxStrangerConversations: 5,
});
export const WORKER_CODES = Object.freeze(new Set([
  'DYI_RESPONSE', 'DYI_STALE', 'DYI_API',
  'DY_OK',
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
  'DY_CHALLENGE',
  'DY_OFFLINE',
  'DY_DISCONNECT',
  'DY_CANCELLED',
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
]));

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_VENDOR_DIR = path.join(PLUGIN_DIR, 'vendor', 'douyin');
const DIGITS_RE = /^[1-9]\d{0,31}$/;
const ACCOUNT_ID_RE = /^\d{1,32}$/;
const HASH_RE = /^[a-f0-9]{16}$/;
const REASON_RE = /^(?:DY|DYI)_[A-Z0-9_]{1,64}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const URL_MAX = 2048;
const TEXT_LIMIT = 128 * 1024;
const QR_LIMIT = 3 * 1024 * 1024;
const VERIFICATION_MAX_MS = 5 * 60_000;
const VERIFICATION_KIND_QR_MFA = 'qr-mfa';
const VERIFICATION_KIND_OTHER = 'other';
const VERIFICATION_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeVerificationUrl(value) {
  if (typeof value !== 'string' || value.length > URL_MAX
    || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/\?token=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1'
    || parsed.username || parsed.password || parsed.hash
    || parsed.pathname !== '/') return null;
  const port = Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535
    || String(port) !== parsed.port) return null;
  if ([...parsed.searchParams.keys()].length !== 1
    || parsed.searchParams.keys().next().value !== 'token') return null;
  const token = parsed.searchParams.get('token');
  if (!VERIFICATION_TOKEN_RE.test(String(token || ''))) return null;
  return parsed.href;
}

function isSupportedQrMfaVerification(verification) {
  if (!verification || typeof verification !== 'object') return false;
  if (verification.source !== 'qr-connect' || verification.operation !== 'qr-connect') {
    return false;
  }
  const decision = verification.decision;
  if (!decision || typeof decision !== 'object' || decision.verify_from !== 'qr_connect_mfa') {
    return false;
  }
  return Array.isArray(verification.methods) && verification.methods.includes('mobile-sms');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function hashIdentity(value) {
  if (value === undefined || value === null || value === '') return null;
  return sha256(String(value)).slice(0, 16);
}

const AUTH_COOKIE_RE = /^(?:sessionid|sessionid_ss|sid_tt|sid_guard|uid_tt|uid_tt_ss|passport_csrf_token|passport_csrf_token_default|d_ticket)$/i;

function stableCookieValues(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return [];
  const values = new Map();
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim().toLowerCase();
    const value = part.slice(index + 1).trim();
    if (!AUTH_COOKIE_RE.test(name) || !value) continue;
    values.set(name, value);
  }
  return [...values.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => [name, value]);
}

function stableTicketGuardMaterial(guard) {
  if (!isObject(guard)) return null;
  return {
    version: Number.isSafeInteger(guard.version) ? guard.version : 0,
    privateKey: typeof guard.privateKey === 'string' ? guard.privateKey : '',
    clientCert: typeof guard.clientCert === 'string' ? guard.clientCert : '',
    serverCert: typeof guard.serverCert === 'string' ? guard.serverCert : '',
    serverSn: typeof guard.serverSn === 'string' ? guard.serverSn : '',
  };
}

export function credentialFingerprintFromAccount(account) {
  if (!isObject(account) || !isObject(account.session)) return null;
  const cookies = stableCookieValues(account.session.cookies);
  const ticketGuard = stableTicketGuardMaterial(account.session.desktopTicketGuard);
  if (cookies.length === 0 && (!ticketGuard || (!ticketGuard.privateKey
    && !ticketGuard.clientCert && !ticketGuard.serverCert && !ticketGuard.serverSn))) {
    return null;
  }
  return sha256(JSON.stringify({ cookies, ticketGuard }));
}

export function stableIdString(value) {
  if (typeof value === 'string') {
    return value && value.length <= 1024 ? value : null;
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  }
  if (typeof value === 'bigint') {
    const text = value.toString();
    return value >= 0n && text.length <= 1024 ? text : null;
  }
  return null;
}

function boundedText(value, limit = TEXT_LIMIT) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function safeName(value) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 256) : '';
}

export function normalizeSentAt(value) {
  let numeric;
  if (typeof value === 'number') {
    numeric = Number.isFinite(value) ? value : 0;
  } else if (typeof value === 'string' && /^\d{1,17}$/.test(value.trim())) {
    numeric = Number(value.trim());
  } else {
    return 0;
  }
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  if (numeric < 100_000_000_000) numeric *= 1000;
  if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 8_640_000_000_000_000) return 0;
  return Math.floor(numeric);
}

function safeUrl(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > URL_MAX || /[\u0000-\u001f\u007f]/.test(text)) return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  if (parsed.username || parsed.password) return '';
  return parsed.href;
}

function addUrlReference(out, type, value, extra = {}) {
  const url = safeUrl(value);
  if (!url) return;
  if (out.some((entry) => entry.type === type && entry.url === url)) return;
  out.push(Object.freeze({ type, url, ...extra }));
}

function addStringListReferences(out, type, values) {
  if (!Array.isArray(values)) return;
  for (const value of values.slice(0, 4)) addUrlReference(out, type, value);
}

export function extractMediaReferences(content) {
  if (!isObject(content)) return Object.freeze([]);
  const out = [];
  switch (content.kind) {
    case 'image': {
      const image = isObject(content.image) ? content.image : {};
      addStringListReferences(out, 'image', image.originUrls);
      addStringListReferences(out, 'image', image.largeUrls);
      addStringListReferences(out, 'image', image.mediumUrls);
      addStringListReferences(out, 'image', image.thumbUrls);
      break;
    }
    case 'video': {
      const video = isObject(content.video) ? content.video : {};
      addStringListReferences(out, 'video', isObject(video.poster) ? video.poster.originUrls : []);
      addStringListReferences(out, 'video', isObject(video.poster) ? video.poster.thumbUrls : []);
      break;
    }
    case 'emoji':
    case 'audio':
      addUrlReference(out, content.kind, content.url);
      if (isObject(content.audio)) addStringListReferences(out, 'audio', content.audio.urls);
      break;
    case 'link': {
      const link = isObject(content.link) ? content.link : {};
      addUrlReference(out, 'link', link.url, { title: boundedText(link.title, 256) });
      break;
    }
    case 'file': {
      const file = isObject(content.file) ? content.file : {};
      out.push(Object.freeze({
        type: 'file',
        url: '',
        name: boundedText(file.name, 256),
      }));
      break;
    }
    case 'share': {
      const share = isObject(content.share) ? content.share : {};
      out.push(Object.freeze({
        type: 'share',
        url: '',
        title: boundedText(share.title, 512),
        itemId: boundedText(share.itemId, 128),
      }));
      break;
    }
    case 'comment': {
      const comment = isObject(content.comment) ? content.comment : {};
      addUrlReference(out, 'comment-cover', comment.coverUrl, {
        workId: boundedText(comment.workId, 128),
        commentId: boundedText(comment.commentId, 128),
      });
      break;
    }
    case 'user': {
      const user = isObject(content.user) ? content.user : {};
      addUrlReference(out, 'user-avatar', user.avatarUrl, {
        uid: boundedText(user.uid, 128),
        name: boundedText(user.name, 256),
      });
      break;
    }
    default:
      break;
  }
  return Object.freeze(out.slice(0, 16));
}

function parseContentFallback(rawContent, messageType) {
  if (typeof rawContent !== 'string') return { kind: 'text', text: '' };
  try {
    const value = JSON.parse(rawContent);
    if (!isObject(value)) return { kind: 'text', text: rawContent };
    const text = typeof value.text === 'string' ? value.text
      : typeof value.content === 'string' ? value.content : '';
    if (Number(messageType) === 16 || Number(messageType) === 75 || Number(messageType) === 105) {
      return {
        kind: 'comment',
        text: typeof value.comment === 'string' ? value.comment : text,
        comment: {
          workId: stableIdString(value.itemId ?? value.aweme_id) || '',
          commentId: stableIdString(value.comment_id) || '',
          authorName: boundedText(value.comment_user_name, 256),
          coverUrl: Array.isArray(value.cover_url?.url_list) ? value.cover_url.url_list[0] : '',
        },
      };
    }
    if (Number(messageType) === 8 || Number(messageType) === 77) {
      return {
        kind: 'share',
        text: text || boundedText(value.content_title, 512),
        share: {
          itemId: stableIdString(value.itemId) || '',
          title: boundedText(value.content_title, 512),
        },
      };
    }
    if (Number(messageType) === 26) {
      return {
        kind: 'link',
        text: boundedText(value.title, 512),
        link: {
          url: value.link_url || '',
          title: value.title || '',
        },
      };
    }
    if (Array.isArray(value.origin_url_list) || Array.isArray(value.large_url_list)) {
      return {
        kind: 'image',
        text,
        image: {
          originUrls: value.origin_url_list || [],
          largeUrls: value.large_url_list || [],
          mediumUrls: value.medium_url_list || [],
          thumbUrls: value.thumb_url_list || [],
        },
      };
    }
    if (isObject(value.url)) {
      return {
        kind: 'emoji',
        text,
        url: value.url.uri || (Array.isArray(value.url.url_list) ? value.url.url_list[0] : ''),
      };
    }
    return { kind: 'text', text: text || rawContent };
  } catch {
    return { kind: 'text', text: rawContent };
  }
}

function contentTypeOf(content, messageType) {
  if (isObject(content) && typeof content.kind === 'string' && content.kind) {
    return content.kind.slice(0, 32);
  }
  const type = Number(messageType);
  return Number.isSafeInteger(type) && type >= 0 ? `type-${type}` : 'unknown';
}

function makeBridgeId(accountId, conversationId, stableMessageId) {
  return `DY-${sha256(`${accountId}\u0000${conversationId}\u0000${stableMessageId}`).slice(0, 24)}`;
}

export function normalizeInboundMessage(event, identity, {
  sourceStatus = 'live',
  parseContent = null,
} = {}) {
  if (!isObject(event) || !isObject(identity)) return null;
  if (event.isGroup === true || event.chatType === 'group'
    || Number(event.conversationType) === 2) return null;
  if (event.conversationType !== undefined) {
    if (Number(event.conversationType) !== 1) return null;
  } else if (event.type !== 'message.private' && event.type !== 'message.stranger') {
    return null;
  }
  if (event.postType !== undefined && event.postType !== 'message') return null;
  if (typeof event.type === 'string'
    && event.type !== 'message.private' && event.type !== 'message.stranger') return null;

  const senderId = stableIdString(event.senderUid);
  if (senderId === null || senderId === '') return null;
  const accountId = stableIdString(identity.accountId);
  const imAccountId = stableIdString(identity.imAccountId);
  if (accountId === null || imAccountId === null) return null;
  if (senderId === accountId || senderId === imAccountId) return null;

  const conversationId = stableIdString(event.threadId ?? event.conversationId);
  if (conversationId === null || conversationId === '') return null;
  const serverMessageId = stableIdString(event.serverMessageId ?? event.messageId) || '';
  const clientMessageId = stableIdString(event.clientMessageId) || '';
  const stableMessageId = serverMessageId || (clientMessageId ? `client:${clientMessageId}` : '');
  if (!stableMessageId) return null;

  const sequence = stableIdString(
    event.indexInConversationV2
      ?? event.indexInConversation
      ?? event.orderInConversation
      ?? event.sequence,
  ) || '';
  const content = isObject(event.content)
    ? event.content
    : typeof parseContent === 'function'
      ? parseContent(event.rawContent, event.messageType)
      : parseContentFallback(event.rawContent, event.messageType);
  const text = boundedText(
    typeof content.text === 'string' && content.text
      ? content.text
      : typeof event.text === 'string' ? event.text : '',
  );
  const senderName = safeName(
    event.friend?.nickname
      ?? event.stranger?.nickname
      ?? event.contact?.nickname
      ?? event.senderName,
  );
  const conversationType = Number(event.conversationType) === 1 ? 1 : 1;
  const inboxValue = Number(event.inboxType);
  const inboxType = Number.isSafeInteger(inboxValue) && inboxValue >= 0 ? inboxValue : 0;

  return Object.freeze({
    bridgeId: makeBridgeId(accountId, conversationId, stableMessageId),
    accountId,
    imAccountId,
    conversationId,
    conversationShortId: stableIdString(event.conversationShortId) || '',
    conversationType,
    inboxType,
    strangerVersion: stableIdString(event.strangerVersion) || '',
    serverMessageId,
    clientMessageId,
    sequence,
    senderId,
    senderName,
    sentAt: normalizeSentAt(event.createTime ?? event.time),
    contentType: contentTypeOf(content, event.messageType),
    text,
    mediaReferences: extractMediaReferences(content),
    sourceStatus: sourceStatus === 'cache' || sourceStatus === 'replay' ? sourceStatus : 'live',
  });
}

function normalizeBridgeRecord(value) {
  if (!isObject(value)) throw new Error('invalid bridge record');
  const bridgeId = typeof value.bridgeId === 'string' && /^DY-[a-f0-9]{24}$/.test(value.bridgeId)
    ? value.bridgeId : null;
  const accountId = stableIdString(value.accountId);
  const imAccountId = stableIdString(value.imAccountId);
  const conversationId = stableIdString(value.conversationId);
  const serverMessageId = stableIdString(value.serverMessageId) || '';
  const clientMessageId = stableIdString(value.clientMessageId) || '';
  if (Number(value.conversationType) !== 1) {
    throw new Error('invalid bridge conversation type');
  }
  if (!bridgeId || accountId === null || imAccountId === null || conversationId === null
    || (!serverMessageId && !clientMessageId)) {
    throw new Error('invalid bridge identity');
  }
  return Object.freeze({
    bridgeId,
    accountId,
    imAccountId,
    conversationId,
    conversationShortId: stableIdString(value.conversationShortId) || '',
    conversationType: Number(value.conversationType) === 1 ? 1 : 1,
    inboxType: Number.isSafeInteger(Number(value.inboxType)) ? Number(value.inboxType) : 0,
    strangerVersion: stableIdString(value.strangerVersion) || '',
    serverMessageId,
    clientMessageId,
    sequence: stableIdString(value.sequence) || '',
    senderId: stableIdString(value.senderId) || '',
    senderName: safeName(value.senderName),
    sentAt: Number.isFinite(value.sentAt) ? Math.max(0, Math.floor(value.sentAt)) : 0,
    contentType: boundedText(value.contentType, 32) || 'unknown',
    text: boundedText(value.text),
    mediaReferences: Array.isArray(value.mediaReferences)
      ? Object.freeze(value.mediaReferences.slice(0, 16).filter(isObject).map((entry) => Object.freeze({
        type: boundedText(entry.type, 32),
        url: safeUrl(entry.url),
        title: boundedText(entry.title, 512),
        name: boundedText(entry.name, 256),
        itemId: boundedText(entry.itemId, 128),
        workId: boundedText(entry.workId, 128),
        commentId: boundedText(entry.commentId, 128),
        uid: boundedText(entry.uid, 128),
      })))
      : Object.freeze([]),
    sourceStatus: ['live', 'cache', 'replay'].includes(value.sourceStatus)
      ? value.sourceStatus : 'replay',
  });
}

function emptyAccountBridge(imAccountId = '') {
  return {
    imAccountId,
    baseline: null,
    recovery: null,
    conversations: {},
    seen: [],
    strangerCursors: { latest: '0', earliest: '0' },
    strangerInitialized: false,
  };
}

function emptyBridgeState() {
  return {
    schemaVersion: BRIDGE_VERSION,
    activeAccountId: '',
    accounts: {},
    pending: {},
  };
}

function normalizeWatermark(value) {
  if (!isObject(value)) return null;
  return Object.freeze({
    sentAt: Number.isFinite(value.sentAt) ? Math.max(0, Math.floor(value.sentAt)) : 0,
    sequence: stableIdString(value.sequence) || '',
    serverMessageId: stableIdString(value.serverMessageId) || '',
    bridgeId: typeof value.bridgeId === 'string' && /^DY-[a-f0-9]{24}$/.test(value.bridgeId)
      ? value.bridgeId : '',
  });
}

function normalizeBaseline(value) {
  if (!isObject(value)) return null;
  return Object.freeze({
    initialized: value.initialized === true || value.initialized === undefined,
    complete: value.complete === true,
    gap: typeof value.gap === 'string' && REASON_RE.test(value.gap) ? value.gap : undefined,
    at: Number.isFinite(value.at) ? Math.floor(value.at) : 0,
    watermark: normalizeWatermark(value.watermark),
  });
}

function normalizeRecovery(value) {
  if (!isObject(value)) return null;
  return Object.freeze({
    complete: value.complete === true,
    gap: typeof value.gap === 'string' && REASON_RE.test(value.gap) ? value.gap : undefined,
    at: Number.isFinite(value.at) ? Math.floor(value.at) : 0,
    requests: Number.isSafeInteger(value.requests) ? Math.max(0, value.requests) : 0,
    historyCount: Number.isSafeInteger(value.historyCount) ? Math.max(0, value.historyCount) : 0,
    strangerCount: Number.isSafeInteger(value.strangerCount) ? Math.max(0, value.strangerCount) : 0,
  });
}

function normalizeConversation(value, fallbackId = '') {
  if (!isObject(value)) return null;
  const conversationId = stableIdString(value.conversationId) || fallbackId;
  if (!conversationId) return null;
  return Object.freeze({
    conversationId,
    conversationShortId: stableIdString(value.conversationShortId) || '',
    inboxType: Number.isSafeInteger(Number(value.inboxType)) ? Number(value.inboxType) : 0,
    updatedAt: Number.isFinite(value.updatedAt) ? Math.floor(value.updatedAt) : 0,
    cursor: stableIdString(value.cursor) || '',
    strangerVersion: stableIdString(value.strangerVersion) || '',
    watermark: normalizeWatermark(value.watermark),
  });
}

function normalizeAccountBridge(value) {
  if (!isObject(value)) throw new Error('invalid account bridge');
  const imAccountId = stableIdString(value.imAccountId) || '';
  const conversations = {};
  const source = isObject(value.conversations) ? value.conversations : {};
  for (const [key, entry] of Object.entries(source)) {
    if (Object.keys(conversations).length >= BRIDGE_LIMITS.maxConversations) break;
    const normalized = normalizeConversation(entry, key);
    if (normalized) conversations[normalized.conversationId] = normalized;
  }
  const seen = Array.isArray(value.seen)
    ? value.seen.filter((id) => typeof id === 'string' && /^DY-[a-f0-9]{24}$/.test(id))
      .slice(-BRIDGE_LIMITS.maxSeen)
    : [];
  const cursors = isObject(value.strangerCursors) ? value.strangerCursors : {};
  const latest = stableIdString(cursors.latest) || '0';
  const earliest = stableIdString(cursors.earliest) || '0';
  return {
    imAccountId,
    baseline: normalizeBaseline(value.baseline),
    recovery: normalizeRecovery(value.recovery),
    conversations,
    seen,
    strangerCursors: { latest, earliest },
    strangerInitialized: value.strangerInitialized === true,
  };
}

function normalizeBridgeState(value) {
  if (!isObject(value) || (value.schemaVersion !== 1 && value.schemaVersion !== BRIDGE_VERSION)) {
    throw new Error('unsupported bridge state');
  }
  const pending = {};
  if (value.pending !== undefined && !isObject(value.pending)) throw new Error('invalid pending');
  for (const [key, record] of Object.entries(value.pending || {})) {
    if (Object.keys(pending).length >= BRIDGE_LIMITS.maxPending) break;
    const normalized = normalizeBridgeRecord(record);
    if (normalized.bridgeId !== key) throw new Error('bridge key mismatch');
    pending[key] = normalized;
  }
  const accounts = {};
  if (value.schemaVersion === 1) {
    const accountId = stableIdString(value.accountId) || '';
    if (accountId) {
      const account = emptyAccountBridge(stableIdString(value.imAccountId) || '');
      account.baseline = normalizeBaseline(value.baseline);
      account.seen = Array.isArray(value.seen)
        ? value.seen.filter((id) => typeof id === 'string' && /^DY-[a-f0-9]{24}$/.test(id))
          .slice(-BRIDGE_LIMITS.maxSeen)
        : [];
      if (Array.isArray(value.conversations)) {
        for (const id of value.conversations.slice(-BRIDGE_LIMITS.maxConversations)) {
          const conversationId = stableIdString(id);
          if (conversationId) {
            account.conversations[conversationId] = Object.freeze({
              conversationId,
              conversationShortId: '',
              inboxType: 0,
              updatedAt: 0,
              cursor: '',
              strangerVersion: '',
              watermark: null,
            });
          }
        }
      }
      accounts[accountId] = account;
    }
  } else {
    if (value.accounts !== undefined && !isObject(value.accounts)) throw new Error('invalid accounts');
    for (const [accountId, entry] of Object.entries(value.accounts || {})) {
      if (!ACCOUNT_ID_RE.test(accountId)) throw new Error('invalid bridge account');
      if (Object.keys(accounts).length >= 8) break;
      accounts[accountId] = normalizeAccountBridge(entry);
    }
  }
  return {
    schemaVersion: BRIDGE_VERSION,
    activeAccountId: stableIdString(value.activeAccountId) || '',
    accounts,
    pending,
  };
}

function cursorValue(record) {
  return {
    sentAt: Number.isFinite(record?.sentAt) ? Math.max(0, Math.floor(record.sentAt)) : 0,
    sequence: stableIdString(record?.sequence) || '',
    serverMessageId: stableIdString(record?.serverMessageId) || '',
    bridgeId: record?.bridgeId,
  };
}

function compareCursor(left, right) {
  const a = left || {};
  const b = right || {};
  if ((a.sentAt || 0) !== (b.sentAt || 0)) return (a.sentAt || 0) - (b.sentAt || 0);
  const as = String(a.sequence || '');
  const bs = String(b.sequence || '');
  if (/^\d+$/.test(as) && /^\d+$/.test(bs)) {
    const av = BigInt(as);
    const bv = BigInt(bs);
    if (av !== bv) return av < bv ? -1 : 1;
  } else if (as !== bs) {
    return as < bs ? -1 : 1;
  }
  const am = String(a.serverMessageId || '');
  const bm = String(b.serverMessageId || '');
  if (am !== bm) return am < bm ? -1 : 1;
  return 0;
}

function compareMessagesOldestFirst(left, right) {
  return compareCursor(cursorValue(left), cursorValue(right));
}

function positiveDecimal(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  try {
    return BigInt(value) > 0n ? value : null;
  } catch {
    return null;
  }
}

function compareConversationWatermarks(left, right) {
  const a = positiveDecimal(left?.sequence);
  const b = positiveDecimal(right?.sequence);
  if (a !== null && b !== null) {
    const av = BigInt(a);
    const bv = BigInt(b);
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  if (a !== null) return 1;
  if (b !== null) return -1;
  return compareCursor(left, right);
}

function compareDecimal(left, right) {
  const a = positiveDecimal(left);
  const b = positiveDecimal(right);
  if (a === null || b === null) return null;
  const av = BigInt(a);
  const bv = BigInt(b);
  return av === bv ? 0 : av < bv ? -1 : 1;
}

export class DouyinBridgeStore {
  constructor({
    filePath,
    now = Date.now,
    limits = BRIDGE_LIMITS,
    fsModule = fs,
  } = {}) {
    if (typeof filePath !== 'string' || !filePath) throw new TypeError('filePath is required');
    this.filePath = path.resolve(filePath);
    this.now = now;
    this.limits = { ...BRIDGE_LIMITS, ...(limits || {}) };
    this.fs = fsModule;
    this.state = emptyBridgeState();
    this.tail = Promise.resolve();
    this.loaded = false;
    this.seenSets = new Map();
  }

  run(task) {
    const result = this.tail.then(task);
    this.tail = result.catch(() => {});
    return result;
  }

  async load() {
    if (this.loaded) return this.state;
    let text;
    try {
      text = await this.fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.loaded = true;
        return this.state;
      }
      throw Object.assign(new Error('bridge read failed'), { code: 'DY_BRIDGE_CORRUPT' });
    }
    if (Buffer.byteLength(text, 'utf8') > this.limits.maxFileBytes) {
      throw Object.assign(new Error('bridge file too large'), { code: 'DY_BRIDGE_CORRUPT' });
    }
    try {
      this.state = normalizeBridgeState(JSON.parse(text));
    } catch {
      throw Object.assign(new Error('bridge file is corrupt'), { code: 'DY_BRIDGE_CORRUPT' });
    }
    this.seenSets = new Map(Object.entries(this.state.accounts)
      .map(([accountId, account]) => [accountId, new Set(account.seen)]));
    this.loaded = true;
    return this.state;
  }

  async persistUnlocked() {
    const dir = path.dirname(this.filePath);
    const temp = `${this.filePath}.${process.pid}.tmp`;
    const text = `${JSON.stringify(this.state, null, 2)}\n`;
    if (Buffer.byteLength(text, 'utf8') > this.limits.maxFileBytes) {
      throw Object.assign(new Error('bridge file capacity exceeded'), { code: 'DY_BRIDGE_CAPACITY' });
    }
    try {
      await this.fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await this.fs.writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
      await this.fs.rename(temp, this.filePath);
    } catch (error) {
      await this.fs.rm(temp, { force: true }).catch(() => {});
      if (error?.code === 'DY_BRIDGE_CAPACITY') throw error;
      throw Object.assign(new Error('bridge write failed'), { code: 'DY_BRIDGE_WRITE' });
    }
  }

  ensureAccountUnlocked(accountId, imAccountId = '') {
    if (!this.state.accounts[accountId]) {
      this.state.accounts[accountId] = emptyAccountBridge(imAccountId);
      this.seenSets.set(accountId, new Set());
    } else if (imAccountId && !this.state.accounts[accountId].imAccountId) {
      this.state.accounts[accountId].imAccountId = imAccountId;
    }
    return this.state.accounts[accountId];
  }

  account(accountId) {
    return this.state.accounts[accountId] || null;
  }

  async setIdentity(accountId, imAccountId) {
    await this.load();
    if (!ACCOUNT_ID_RE.test(String(accountId)) || !ACCOUNT_ID_RE.test(String(imAccountId))) {
      throw Object.assign(new Error('invalid identity'), { code: 'DY_IDENTITY_MISSING' });
    }
    return this.run(async () => {
      const existed = Boolean(this.state.accounts[accountId]);
      const account = this.ensureAccountUnlocked(accountId, imAccountId);
      const changed = !existed || this.state.activeAccountId !== accountId
        || account.imAccountId !== imAccountId;
      this.state.activeAccountId = accountId;
      account.imAccountId = imAccountId;
      if (changed) await this.persistUnlocked();
      return changed;
    });
  }

  async markBaseline(accountId, {
    complete = false,
    gap = undefined,
    watermark = null,
    seenIds = [],
  } = {}) {
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      account.baseline = Object.freeze({
        initialized: true,
        complete: complete === true,
        ...(gap ? { gap } : {}),
        at: Math.floor(this.now()),
        watermark: normalizeWatermark(watermark),
      });
      const seen = this.seenSets.get(accountId) || new Set();
      for (const id of seenIds) {
        if (typeof id !== 'string' || !/^DY-[a-f0-9]{24}$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        account.seen.push(id);
      }
      if (account.seen.length > this.limits.maxSeen) {
        const removed = account.seen.splice(0, account.seen.length - this.limits.maxSeen);
        for (const seenId of removed) seen.delete(seenId);
      }
      this.seenSets.set(accountId, seen);
      await this.persistUnlocked();
      return account.baseline;
    });
  }

  async rememberConversation(accountId, record) {
    const normalized = normalizeBridgeRecord(record);
    if (normalized.accountId !== accountId) throw new Error('conversation account mismatch');
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId, normalized.imAccountId);
      const stored = this.updateConversationUnlocked(account, normalized);
      if (stored) await this.persistUnlocked();
      return stored;
    });
  }

  async rememberConversations(accountId, records) {
    if (!Array.isArray(records) || records.length === 0) return 0;
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      let stored = 0;
      for (const record of records) {
        const normalized = normalizeBridgeRecord(record);
        if (normalized.accountId !== accountId) continue;
        if (this.updateConversationUnlocked(account, normalized)) stored += 1;
      }
      if (stored > 0) await this.persistUnlocked();
      return stored;
    });
  }

  async seedSeen(accountId, ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      const seen = this.seenSets.get(accountId) || new Set();
      let added = 0;
      for (const id of ids) {
        if (typeof id !== 'string' || !/^DY-[a-f0-9]{24}$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        account.seen.push(id);
        added += 1;
      }
      if (account.seen.length > this.limits.maxSeen) {
        const removed = account.seen.splice(0, account.seen.length - this.limits.maxSeen);
        for (const seenId of removed) seen.delete(seenId);
      }
      this.seenSets.set(accountId, seen);
      if (added > 0) await this.persistUnlocked();
      return added;
    });
  }

  strangerInitialized(accountId) {
    return this.state.accounts[accountId]?.strangerInitialized === true;
  }

  async markStrangerInitialized(accountId) {
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      if (account.strangerInitialized) return false;
      account.strangerInitialized = true;
      await this.persistUnlocked();
      return true;
    });
  }

  async rememberConversationMeta(accountId, {
    conversationId,
    conversationShortId = '',
    inboxType = 0,
    strangerVersion = '',
    watermark = null,
  } = {}) {
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      const id = stableIdString(conversationId);
      if (!id) return false;
      const current = account.conversations[id];
      if (!current) {
        if (Object.keys(account.conversations).length >= this.limits.maxConversations) {
          return false;
        }
        account.conversations[id] = Object.freeze({
          conversationId: id,
          conversationShortId: stableIdString(conversationShortId) || '',
          inboxType: Number.isSafeInteger(inboxType) ? inboxType : 0,
          updatedAt: Math.floor(this.now()),
          cursor: '',
          strangerVersion: stableIdString(strangerVersion) || '',
          watermark: normalizeWatermark(watermark),
        });
      } else {
        const nextWatermark = current.watermark && watermark
          && compareConversationWatermarks(watermark, current.watermark) < 0
          ? current.watermark : (normalizeWatermark(watermark) || current.watermark);
        account.conversations[id] = Object.freeze({
          ...current,
          conversationShortId: stableIdString(conversationShortId) || current.conversationShortId,
          inboxType: Number.isSafeInteger(inboxType) ? inboxType : current.inboxType,
          updatedAt: Math.floor(this.now()),
          strangerVersion: stableIdString(strangerVersion) || current.strangerVersion,
          watermark: nextWatermark,
        });
      }
      await this.persistUnlocked();
      return true;
    });
  }

  async setConversationCursor(accountId, conversationId, cursor) {
    await this.load();
    const value = stableIdString(cursor);
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      const current = account.conversations[conversationId];
      if (!current || !value || current.cursor === value) return false;
      account.conversations[conversationId] = Object.freeze({ ...current, cursor: value });
      await this.persistUnlocked();
      return true;
    });
  }

  async markRecovery(accountId, { complete = false, gap = undefined, requests = 0, historyCount = 0, strangerCount = 0 } = {}) {
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      account.recovery = Object.freeze({
        complete: complete === true,
        ...(gap ? { gap } : {}),
        at: Math.floor(this.now()),
        requests: Math.max(0, Math.floor(requests) || 0),
        historyCount: Math.max(0, Math.floor(historyCount) || 0),
        strangerCount: Math.max(0, Math.floor(strangerCount) || 0),
      });
      await this.persistUnlocked();
      return account.recovery;
    });
  }

  async setRecoveryGap(accountId, gap, requests = 0) {
    return this.markRecovery(accountId, { complete: false, gap, requests });
  }

  async setStrangerCursors(accountId, { latest, earliest } = {}) {
    await this.load();
    return this.run(async () => {
      const account = this.ensureAccountUnlocked(accountId);
      account.strangerCursors = {
        latest: stableIdString(latest) || account.strangerCursors.latest || '0',
        earliest: stableIdString(earliest) || account.strangerCursors.earliest || '0',
      };
      await this.persistUnlocked();
      return account.strangerCursors;
    });
  }

  contains(bridgeId, accountId = null) {
    if (this.state.pending[bridgeId]) return true;
    if (accountId !== null) {
      return Boolean(this.seenSets.get(accountId)?.has(bridgeId));
    }
    for (const set of this.seenSets.values()) {
      if (set.has(bridgeId)) return true;
    }
    return false;
  }

  pendingRecords(accountId = null) {
    return Object.values(this.state.pending)
      .filter((record) => accountId === null || record.accountId === accountId);
  }

  knownConversations(accountId, limit = BRIDGE_LIMITS.maxHistoryConversations) {
    const account = this.state.accounts[accountId];
    if (!account) return [];
    return Object.values(account.conversations)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, Math.max(0, limit));
  }

  strangerCursors(accountId) {
    return this.state.accounts[accountId]?.strangerCursors || { latest: '0', earliest: '0' };
  }

  updateConversationUnlocked(account, record) {
    const current = account.conversations[record.conversationId];
    const cursor = cursorValue(record);
    if (!current) {
      if (Object.keys(account.conversations).length >= this.limits.maxConversations) {
        return false;
      }
      account.conversations[record.conversationId] = Object.freeze({
        conversationId: record.conversationId,
        conversationShortId: record.conversationShortId || '',
        inboxType: record.inboxType,
        updatedAt: Math.floor(this.now()),
        cursor: '',
        strangerVersion: record.strangerVersion || '',
        watermark: normalizeWatermark(cursor),
      });
      return true;
    }
    const nextWatermark = current.watermark && compareConversationWatermarks(cursor, current.watermark) < 0
      ? current.watermark : normalizeWatermark(cursor);
    account.conversations[record.conversationId] = Object.freeze({
      ...current,
      conversationShortId: record.conversationShortId || current.conversationShortId,
      inboxType: Number.isSafeInteger(record.inboxType) ? record.inboxType : current.inboxType,
      updatedAt: Math.floor(this.now()),
      strangerVersion: record.strangerVersion || current.strangerVersion,
      watermark: nextWatermark,
    });
    return true;
  }

  async addInbound(record) {
    const normalized = normalizeBridgeRecord(record);
    await this.load();
    if (this.contains(normalized.bridgeId, normalized.accountId)) {
      return { duplicate: true, stored: false };
    }
    return this.run(async () => {
      if (this.contains(normalized.bridgeId, normalized.accountId)) {
        return { duplicate: true, stored: false };
      }
      if (Object.keys(this.state.pending).length >= this.limits.maxPending) {
        return { capacity: true, stored: false };
      }
      const account = this.ensureAccountUnlocked(normalized.accountId, normalized.imAccountId);
      if (!this.updateConversationUnlocked(account, normalized)) {
        return { capacity: true, stored: false };
      }
      this.state.pending[normalized.bridgeId] = normalized;
      try {
        await this.persistUnlocked();
      } catch (error) {
        delete this.state.pending[normalized.bridgeId];
        throw error;
      }
      return { duplicate: false, stored: true, record: normalized };
    });
  }

  async ack(ids) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > this.limits.maxPending) {
      throw Object.assign(new Error('invalid ack ids'), { code: 'DY_PAYLOAD_INVALID' });
    }
    const unique = [...new Set(ids.map((id) => String(id)))];
    if (unique.some((id) => !/^DY-[a-f0-9]{24}$/.test(id))) {
      throw Object.assign(new Error('invalid ack id'), { code: 'DY_PAYLOAD_INVALID' });
    }
    await this.load();
    return this.run(async () => {
      let acked = 0;
      for (const id of unique) {
        const record = this.state.pending[id];
        if (!record) continue;
        const account = this.ensureAccountUnlocked(record.accountId, record.imAccountId);
        delete this.state.pending[id];
        const seen = this.seenSets.get(record.accountId) || new Set();
        if (!seen.has(id)) {
          account.seen.push(id);
          seen.add(id);
          acked += 1;
        }
        if (account.seen.length > this.limits.maxSeen) {
          const removed = account.seen.splice(0, account.seen.length - this.limits.maxSeen);
          for (const seenId of removed) seen.delete(seenId);
        }
        this.seenSets.set(record.accountId, seen);
      }
      if (acked > 0) await this.persistUnlocked();
      return {
        acked,
        pending: Object.keys(this.state.pending).length,
      };
    });
  }

  status(accountId = null) {
    const account = accountId ? this.state.accounts[accountId] : null;
    return Object.freeze({
      pending: Object.keys(this.state.pending).length,
      accountPending: accountId
        ? this.pendingRecords(accountId).length
        : Object.keys(this.state.pending).length,
      conversations: account ? Object.keys(account.conversations).length : 0,
      seen: account ? account.seen.length : 0,
      baseline: account?.baseline || null,
      recovery: account?.recovery || null,
    });
  }
}

function safeReasonCode(value, fallback = null) {
  if (typeof value !== 'string' || !REASON_RE.test(value)) return fallback;
  return WORKER_CODES.has(value) || DOUYIN_GATE_CODES.has(value) ? value : fallback;
}

function workerError(code, message = '') {
  return Object.assign(new Error(message || code), {
    code: WORKER_CODES.has(code) || code.startsWith('DY_') ? code : 'DY_RESPONSE',
  });
}

function qrPayload(info) {
  let value = typeof info?.qrcodeBase64 === 'string' ? info.qrcodeBase64.trim() : '';
  if (!value || value.length > QR_LIMIT) return null;
  if (value.startsWith('data:')) {
    if (!value.toLowerCase().startsWith('data:image/png;base64,')) return null;
    const base64 = value.slice('data:image/png;base64,'.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
    let bytes;
    try {
      bytes = Buffer.from(base64, 'base64');
    } catch {
      return null;
    }
    if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    return value;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  let bytes;
  try {
    bytes = Buffer.from(value, 'base64');
  } catch {
    return null;
  }
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  return `data:image/png;base64,${value}`;
}

function qrExpiry(info, now) {
  const raw = Number(info?.expireTime);
  if (!Number.isFinite(raw) || raw <= 0) return now() + 180_000;
  return raw > 10_000_000_000 ? Math.floor(raw) : Math.floor(raw * 1000);
}

function mapQrState(status) {
  switch (String(status || '').toLowerCase()) {
    case 'new':
      return 'qr';
    case 'scanned':
    case 'verifying':
      return 'scanned';
    case 'confirmed':
    case 'verified':
      return 'confirmed';
    case 'expired':
    case 'refused':
      return 'expired';
    default:
      return 'pending';
  }
}

async function defaultCacheReader(imStatePath, { limit = BRIDGE_LIMITS.maxCacheMessages } = {}) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return { status: 'unavailable', messages: [] };
  }
  let database;
  try {
    database = new DatabaseSync(imStatePath, { readOnly: true });
  } catch (error) {
    return {
      status: error?.code === 'ENOENT' ? 'missing' : 'unavailable',
      messages: [],
    };
  }
  try {
    const hasMessages = Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'",
    ).get());
    if (!hasMessages) return { status: 'missing-schema', messages: [], stats: { messages: 0, conversations: 0 } };
    const rows = database.prepare(
      'SELECT conversation_id, message_key, create_time, payload FROM messages '
      + 'ORDER BY create_time DESC, message_key DESC LIMIT ?',
    ).all(Math.max(1, Math.min(Number(limit) || BRIDGE_LIMITS.maxCacheMessages, BRIDGE_LIMITS.maxCacheMessages)));
    const messages = [];
    for (const row of rows) {
      if (typeof row?.payload !== 'string') continue;
      try {
        const parsed = JSON.parse(row.payload);
        if (isObject(parsed)) messages.push(parsed);
      } catch {
        // Ignore one malformed cached row, keep the rest bounded.
      }
    }
    messages.sort(compareMessagesOldestFirst);
    let totalMessages = 0;
    let totalConversations = 0;
    try {
      totalMessages = Number(database.prepare('SELECT COUNT(*) AS count FROM messages').get()?.count) || 0;
      totalConversations = Number(database.prepare('SELECT COUNT(DISTINCT conversation_id) AS count FROM messages').get()?.count) || 0;
    } catch {
      // Counts are advisory; the bounded page remains usable.
    }
    return {
      status: 'ok',
      messages,
      stats: { messages: totalMessages, conversations: totalConversations },
    };
  } catch {
    return { status: 'unavailable', messages: [], stats: { messages: 0, conversations: 0 } };
  } finally {
    try {
      database.close();
    } catch {
      // A closed or busy cache is already reported by its status.
    }
  }
}

function cachedRecord(raw, identity, parseContent) {
  const event = {
    senderUid: raw?.senderUid,
    threadId: raw?.threadId,
    conversationShortId: raw?.conversationShortId,
    serverMessageId: raw?.msgId,
    clientMessageId: raw?.clientMessageId,
    conversationType: raw?.conversationType,
    inboxType: raw?.inboxType ?? 0,
    indexInConversation: raw?.indexInConversation,
    indexInConversationV2: raw?.indexInConversationV2,
    orderInConversation: raw?.orderInConversation,
    createTime: raw?.createTime,
    messageType: raw?.msgType,
    text: typeof raw?.text === 'string' ? raw.text : '',
    rawContent: raw?.content,
  };
  if (typeof parseContent === 'function') {
    event.content = parseContent(raw?.content, raw?.msgType);
  }
  return normalizeInboundMessage(event, identity, {
    sourceStatus: 'cache',
    parseContent,
  });
}

export function createDouyinWorkerRuntime({
  dataDir,
  emit = () => {},
  coordinate = null,
  now = Date.now,
  vendorDir = DEFAULT_VENDOR_DIR,
  sdkLoader = null,
  networkLoader = null,
  vendorLoader = null,
  networkInstaller = null,
  bridge = null,
  cacheReader = null,
  storageProbe = null,
  storageLimits: storageLimitOverrides = null,
  fetchImpl = globalThis.fetch,
  autoRecover = true,
} = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new TypeError('dataDir must be an absolute path');
  }
  const root = path.resolve(dataDir);
  const douyinDir = path.join(root, 'douyin');
  const sessionDir = path.join(douyinDir, 'session');
  const imStateDir = path.join(douyinDir, 'im-state');
  const bridgePath = path.join(douyinDir, 'worker-bridge.json');

  function accountImStateDir(platformUid) {
    const uid = positiveDecimal(stableIdString(platformUid));
    if (uid === null) throw workerError('DY_IDENTITY_MISSING');
    return path.join(imStateDir, uid);
  }

  function accountImStatePath(platformUid) {
    return path.join(accountImStateDir(platformUid), 'im-state.sqlite');
  }

  const clock = () => {
    const value = Number(now());
    return Number.isFinite(value) ? Math.floor(value) : Date.now();
  };

  const bridgeStore = bridge || new DouyinBridgeStore({ filePath: bridgePath, now: clock });
  const readCache = cacheReader || ((file, options) => defaultCacheReader(file, options));
  const loadSdk = sdkLoader || (() => import(pathToFileURL(path.join(vendorDir, 'index.js')).href));
  const loadNetwork = networkLoader || (() => (
    import(pathToFileURL(path.join(vendorDir, 'roost-network.mjs')).href)
  ));
  const loadVendor = vendorLoader || ((relative) => (
    import(pathToFileURL(path.join(vendorDir, relative)).href)
  ));
  const installNetwork = networkInstaller;

  let sdk = null;
  let networkModule = null;
  let uninstallNetwork = null;
  let client = null;
  let account = null;
  let loginTask = null;
  let identities = { accountId: null, imAccountId: null };
  let credentialVersion = null;
  let workflowId = null;
  let loginState = 'idle';
  let reasonCode = null;
  let nextRetryAt = null;
  let baselineInitialized = false;
  let baselineComplete = false;
  let baselineGap = null;
  let baselineWatermark = null;
  let recoveryStatus = null;
  let preBaseline = [];
  let messageTail = Promise.resolve();
  let dmConsumerEnabled = true;
  let dmConsumerGeneration = 0;
  let capacitySuspended = false;
  let capacityCode = null;
  let storageStats = { bytes: 0, messages: 0, conversations: 0 };
  let closing = false;
  let stopped = false;
  let challenge = false;
  let pendingVerification = null;
  let pendingVerificationExpiresAt = 0;
  let pendingVerificationTimer = null;
  let verificationKind = null;
  let verificationCompleted = false;
  let verificationPermission = null;
  let verificationPageUrl = null;
  let verificationPageExpiresAt = 0;
  let verificationPageId = null;
  let requestedAccountId = null;
  let restoreRequested = false;
  let qrActive = false;
  let qrSeen = false;
  let recoveryAttempt = 0;
  let recoveryTimer = null;
  let initialized = false;
  let sessionGeneration = 0;
  let explicitRecovery = false;
  let codec = null;
  let frame = null;
  let cursors = null;
  let gateDepsLoaded = false;
  const continuationTasks = new Set();
  const storageLimits = {
    maxDbBytes: BRIDGE_LIMITS.maxDbBytes,
    maxDbMessages: BRIDGE_LIMITS.maxDbMessages,
    maxDbConversations: 500,
    ...(storageLimitOverrides || {}),
  };
  const measureStorage = storageProbe || (async () => {
    const accountId = positiveDecimal(stableIdString(identities.accountId));
    if (accountId === null) {
      return { bytes: 0, messages: 0, conversations: 0 };
    }
    const imStatePath = accountImStatePath(accountId);
    let bytes = 0;
    for (const file of [imStatePath, `${imStatePath}-wal`, `${imStatePath}-shm`]) {
      try {
        const stats = await fs.stat(file);
        if (stats.isFile()) bytes += stats.size;
      } catch {
        // Missing WAL/SHM files are normal when the database is closed.
      }
    }
    return {
      bytes,
      messages: storageStats.messages,
      conversations: storageStats.conversations,
    };
  });

  function safeStatus(state, code = null, retryAt = null) {
    reasonCode = safeReasonCode(code, null);
    nextRetryAt = Number.isFinite(retryAt) ? Math.floor(retryAt) : null;
    const login = { state: loginState, ...verificationStatusFields() };
    if (reasonCode) login.errorCode = reasonCode;
    emit({ type: 'login', login });
    emit({
      type: 'status',
      state,
      ...(reasonCode ? { reasonCode } : {}),
      ...(nextRetryAt === null ? {} : { nextRetryAt }),
    });
  }

  function emitMessages(records, replay, baselineOnly = false) {
    if (!Array.isArray(records) || records.length === 0) return;
    for (let index = 0; index < records.length; index += BRIDGE_LIMITS.maxReplayBatch) {
      emit({
        type: 'messages',
        messages: records.slice(index, index + BRIDGE_LIMITS.maxReplayBatch),
        replay: replay === true,
        baselineOnly: baselineOnly === true,
      });
    }
  }

  function applyBaseline(accountId) {
    const baseline = accountId ? bridgeStore.account(accountId)?.baseline : null;
    baselineInitialized = baseline?.initialized === true;
    baselineComplete = baselineInitialized && baseline?.complete === true;
    baselineGap = baseline?.gap || null;
    baselineWatermark = baseline?.watermark || null;
    const recovery = accountId ? bridgeStore.account(accountId)?.recovery : null;
    recoveryStatus = recovery
      ? {
        complete: recovery.complete === true,
        ...(recovery.gap ? { gap: recovery.gap } : {}),
        at: recovery.at,
        requests: recovery.requests,
      }
      : null;
  }

  function storageOverLimit(stats) {
    return (Number(stats?.bytes) || 0) > storageLimits.maxDbBytes
      || (Number(stats?.messages) || 0) > storageLimits.maxDbMessages
      || (Number(stats?.conversations) || 0) > storageLimits.maxDbConversations;
  }

  function clearRecoveryTimer() {
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
  }

  function clearVerificationTimer() {
    if (pendingVerificationTimer) {
      clearTimeout(pendingVerificationTimer);
      pendingVerificationTimer = null;
    }
  }

  function verificationStatusFields() {
    if (verificationKind === null) return {};
    return {
      verificationKind,
      verificationAvailable: verificationKind === VERIFICATION_KIND_QR_MFA
        && pendingVerification !== null && pendingVerification.settled !== true
        && pendingVerificationExpiresAt > clock(),
      ...(pendingVerificationExpiresAt > 0 ? { expiresAt: pendingVerificationExpiresAt } : {}),
    };
  }

  function verificationNetworkAllowed() {
    if (!verificationPermission || !pendingVerification) return false;
    if (verificationPermission.verificationId !== pendingVerification.id) return false;
    if (pendingVerification.settled === true) return false;
    return verificationPermission.expiresAt > clock();
  }

  function clearVerificationPermission() {
    verificationPermission = null;
  }

  function clearPendingVerification({ cancel = false, reason = '', keepChallenge = false } = {}) {
    const verification = pendingVerification;
    clearVerificationTimer();
    clearVerificationPermission();
    pendingVerification = null;
    pendingVerificationExpiresAt = 0;
    verificationPageUrl = null;
    verificationPageExpiresAt = 0;
    verificationPageId = null;
    if (!keepChallenge) {
      verificationKind = null;
      verificationCompleted = false;
    }
    if (verification && cancel && verification.settled !== true) {
      try {
        verification.cancel(reason || '安全验证已结束');
      } catch {
        // The SDK may already have settled the verification.
      }
    }
  }

  function startVerificationLifetime(verification) {
    const generation = sessionGeneration;
    pendingVerificationExpiresAt = clock() + VERIFICATION_MAX_MS;
    const originalDeadline = pendingVerificationExpiresAt;
    clearVerificationTimer();
    pendingVerificationTimer = setTimeout(() => {
      pendingVerificationTimer = null;
      if (closing || stopped || generation !== sessionGeneration) return;
      if (pendingVerification !== verification) return;
      sessionGeneration += 1;
      clearPendingVerification({ cancel: true, reason: '安全验证等待超时' });
      challenge = false;
      loginState = 'expired';
      safeStatus('error', 'DY_CHALLENGE');
    }, VERIFICATION_MAX_MS);
    pendingVerificationTimer.unref?.();
    try {
      verification.signal?.addEventListener?.('abort', () => {
        if (closing || stopped || generation !== sessionGeneration) return;
        if (pendingVerification !== verification) return;
        const cancelled = verification.signal?.reason != null;
        clearPendingVerification({ cancel: false, keepChallenge: !cancelled });
        if (cancelled) {
          sessionGeneration += 1;
          challenge = false;
          if (loginState !== 'online') {
            loginState = 'cancelled';
            safeStatus('error', 'DY_CHALLENGE');
          }
        } else {
          verificationCompleted = true;
          challenge = true;
          loginState = 'challenge';
          pendingVerificationExpiresAt = Math.min(originalDeadline, clock() + 60_000);
          pendingVerificationTimer = setTimeout(() => {
            if (closing || stopped || generation !== sessionGeneration
              || !verificationCompleted || loginState === 'online') return;
            sessionGeneration += 1;
            clearPendingVerification();
            challenge = false;
            try { account?.cancelLogin?.(); } catch {}
            loginState = 'error';
            safeStatus('error', 'DY_LOGIN_ERROR');
          }, Math.max(1, pendingVerificationExpiresAt - clock()));
          pendingVerificationTimer.unref?.();
          safeStatus('challenge', 'DY_CHALLENGE');
        }
      }, { once: true });
    } catch {
      // A non-event SDK verification still expires via the fixed timer.
    }
  }

  function acceptVerification(verification) {
    if (verification === pendingVerification && verification !== null) return;
    if (!verification || typeof verification !== 'object') {
      verificationKind = VERIFICATION_KIND_OTHER;
      verificationCompleted = false;
      return;
    }
    const previous = pendingVerification;
    if (previous && previous !== verification) {
      clearPendingVerification({ cancel: true, reason: '安全验证已被替换' });
    }
    pendingVerification = verification;
    verificationKind = isSupportedQrMfaVerification(verification)
      ? VERIFICATION_KIND_QR_MFA : VERIFICATION_KIND_OTHER;
    verificationCompleted = false;
    clearVerificationPermission();
    startVerificationLifetime(verification);
  }

  function safeStatusSnapshot() {
    const online = Boolean(identities.accountId && loginState === 'online');
    const storeStatus = bridgeStore.status(identities.accountId);
    const recovery = recoveryStatus || storeStatus.recovery || null;
    return Object.freeze({
      providerId: 'douyin',
      worker: stopped ? 'stopped' : closing ? 'closing' : online ? 'online' : loginState,
      state: online ? 'online' : loginState,
      login: {
        state: loginState,
        ...verificationStatusFields(),
        ...(reasonCode ? { errorCode: reasonCode } : {}),
      },
      accountRef: hashIdentity(identities.accountId),
      imAccountRef: hashIdentity(identities.imAccountId),
      baseline: Object.freeze({
        initialized: baselineInitialized === true,
        complete: baselineInitialized === true && baselineComplete === true,
        ...(baselineGap ? { gap: baselineGap } : {}),
        ...(baselineWatermark ? { watermarkAt: baselineWatermark.sentAt } : {}),
      }),
      recovery: recovery
        ? Object.freeze({
          complete: recovery.complete === true,
          ...(recovery.gap ? { gap: recovery.gap } : {}),
          at: Number.isFinite(recovery.at) ? recovery.at : 0,
          requests: Number.isSafeInteger(recovery.requests) ? recovery.requests : 0,
        })
        : Object.freeze({ complete: false, gap: 'DY_RECOVERY_INCOMPLETE' }),
      pendingCount: storeStatus.accountPending,
      totalPendingCount: storeStatus.pending,
      conversations: storeStatus.conversations,
      seen: storeStatus.seen,
      storage: Object.freeze({
        bytes: storageStats.bytes,
        messages: storageStats.messages,
        conversations: storageStats.conversations,
      }),
      capacitySuspended,
      ...(capacityCode ? { capacityCode } : {}),
      ...(reasonCode ? { reasonCode } : {}),
      ...(nextRetryAt === null ? {} : { nextRetryAt }),
    });
  }

  async function loadGateDependencies() {
    if (gateDepsLoaded) return;
    try {
      codec = await loadVendor('services/im/codec.js');
      frame = await loadVendor('services/im/frame.js');
      cursors = await loadVendor('services/im/frontier-cursors.js');
    } catch {
      // The gate fails closed for IM POST/WS guards if a helper is unavailable.
    }
    gateDepsLoaded = true;
  }

  async function ensureSdk() {
    if (sdk) {
      await loadGateDependencies();
      return;
    }
    try {
      sdk = await loadSdk();
      if (!sdk || typeof sdk.createClient !== 'function') {
        throw workerError('DY_SDK_MISSING');
      }
      networkModule = await loadNetwork();
    } catch (error) {
      sdk = null;
      throw workerError(
        error?.code === 'DY_SDK_MISSING' ? 'DY_SDK_MISSING' : 'DY_SDK_IMPORT_FAILED',
      );
    }
    try {
      sdk.configureLogger?.({ level: sdk.LogLevel?.SILENT ?? 'silent' });
    } catch {
      // Logging configuration must never expose SDK internals.
    }
    await loadGateDependencies();
  }

  async function installNetworkGate() {
    if (!coordinate) return null;
    if (typeof uninstallNetwork === 'function') {
      try {
        uninstallNetwork();
      } catch {
        // The previous gate is already isolated in its own lifecycle.
      }
      uninstallNetwork = null;
    }
    const gate = createDouyinNetworkGate({
      coordinate,
      codec,
      frame,
      cursors,
      fetchImpl,
      now: clock,
      restoreOnly: restoreRequested === true,
      getCredentialVersion: () => credentialVersion,
      getWorkflowId: () => workflowId,
      getVerificationAllowed: () => verificationNetworkAllowed(),
    });
    const install = installNetwork || networkModule?.installRoostNetworkGate;
    if (typeof install !== 'function') throw workerError('DY_GATE_NOT_INSTALLED');
    uninstallNetwork = install(gate);
    return gate;
  }

  async function selectedStoredAccount(accountId) {
    if (!DIGITS_RE.test(String(accountId))) return null;
    try {
      if (client?.store && typeof client.store.load === 'function') {
        const loaded = client.store.load(String(accountId));
        if (isObject(loaded)) return loaded;
      }
    } catch {
      // Fall back to the fixed account.json path for the selected account only.
    }
    try {
      const file = path.join(sessionDir, 'accounts', String(accountId), 'account.json');
      const text = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(text);
      return isObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function loadCredentialFingerprint(accountId) {
    const stored = await selectedStoredAccount(accountId);
    return credentialFingerprintFromAccount(stored);
  }

  async function loadBridge() {
    try {
      await bridgeStore.load();
    } catch (error) {
      safeStatus('error', safeReasonCode(error?.code, 'DY_BRIDGE_CORRUPT'));
      throw error;
    }
    applyBaseline(bridgeStore.state.activeAccountId || null);
  }

  function trackContinuation(task, generation) {
    const tracked = Promise.resolve(task).catch((error) => {
      if (closing || stopped || generation !== sessionGeneration) return;
      if ((challenge && !verificationCompleted) || pendingVerification) return;
      if (restoreRequested) {
        loginState = 'error';
        safeStatus('error', 'DY_RESTORE_QR');
        return;
      }
      const code = safeGateErrorCode(error);
      if (code === 'DY_CANCELLED') return;
      if (loginState !== 'online') sessionGeneration += 1;
      clearPendingVerification();
      challenge = false;
      loginState = 'error';
      safeStatus('error', code === 'DY_RESPONSE' ? 'DY_LOGIN_ERROR' : code);
    }).finally(() => {
      continuationTasks.delete(tracked);
    });
    continuationTasks.add(tracked);
    return tracked;
  }

  async function settleContinuations(timeoutMs = 5_000) {
    const tasks = [...continuationTasks];
    if (tasks.length === 0) return;
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
  }

  function attachClientEvents() {
    const attachedClient = client;
    const attachedGeneration = sessionGeneration;
    const listen = (name, handler) => attachedClient.on(name, (...args) => {
      if (closing || stopped || attachedGeneration !== sessionGeneration
        || attachedClient !== client) return;
      handler(...args);
    });
    listen('system.login.qrcode', (payload) => {
      const generation = sessionGeneration;
      if (closing || stopped || generation !== sessionGeneration) return;
      if (challenge || pendingVerification || loginState === 'online') return;
      if (restoreRequested) {
        qrActive = false;
        qrSeen = false;
        loginState = 'error';
        safeStatus('error', 'DY_RESTORE_QR');
        try {
          account?.cancelLogin?.();
        } catch {
          // The restore path already failed closed.
        }
        return;
      }
      const pngDataUrl = qrPayload(payload);
      if (!pngDataUrl) return;
      qrActive = true;
      qrSeen = true;
      loginState = 'qr';
      emit({
        type: 'login',
        login: { state: 'qr', pngDataUrl, expiresAt: qrExpiry(payload, clock) },
      });
      if (typeof account?.continueLogin === 'function') {
        trackContinuation(Promise.resolve().then(() => {
          if (generation !== sessionGeneration || !qrActive) return undefined;
          return account.continueLogin();
        }), generation);
      }
    });
    listen('system.login.qrcode.status', (payload) => {
      if (closing || stopped || loginState === 'online' || loginState === 'cancelled') return;
      const state = mapQrState(payload?.status);
      if (state === 'qr' && !qrSeen) return;
      if (state === 'expired' || state === 'cancelled') {
        sessionGeneration += 1;
        qrActive = false;
        qrSeen = false;
        clearPendingVerification({
          cancel: true,
          reason: state === 'expired' ? '二维码已过期' : '扫码登录已取消',
        });
        challenge = false;
        loginState = state;
        emit({ type: 'login', login: { state } });
        if (state === 'expired') {
          try {
            account?.cancelLogin?.();
          } catch {
            // An already-expired login has nothing left to cancel.
          }
        }
        return;
      }
      if (challenge || pendingVerification) return;
      loginState = state;
      emit({ type: 'login', login: { state } });
    });
    const onChallenge = (payload) => {
      if (closing || stopped || loginState === 'cancelled') return;
      acceptVerification(payload?.verification);
      challenge = true;
      qrActive = false;
      clearRecoveryTimer();
      loginState = 'challenge';
      safeStatus('challenge', 'DY_CHALLENGE');
    };
    listen('system.login.verification', onChallenge);
    listen('system.action.verification', onChallenge);
    listen('system.login.error', (payload) => {
      if (closing || stopped) return;
      if ((challenge && !verificationCompleted) || pendingVerification) return;
      let code = safeGateErrorCode(payload?.error);
      if (restoreRequested && code === 'DY_PATH_REJECTED') code = 'DY_RESTORE_QR';
      qrActive = false;
      if (loginState !== 'online') sessionGeneration += 1;
      clearPendingVerification();
      challenge = false;
      loginState = 'error';
      safeStatus('error', code === 'DY_RESPONSE' ? 'DY_LOGIN_ERROR' : code);
    });
    listen('system.online', (payload) => {
      const generation = sessionGeneration;
      void handleOnline(payload, generation).catch((error) => {
        if (closing || stopped || generation !== sessionGeneration) return;
        loginState = 'error';
        safeStatus('error', safeReasonCode(error?.code, 'DY_BRIDGE_WRITE'));
      });
    });
    listen('system.reconnecting', () => {
      if (closing || stopped || challenge) return;
      scheduleRecovery('DY_DISCONNECT');
    });
    listen('system.offline', () => {
      if (closing || stopped || challenge || pendingVerification) return;
      clearRecoveryTimer();
      loginState = identities.accountId ? 'offline' : loginState;
      safeStatus('offline', 'DY_OFFLINE');
    });
    listen('message.private', (event) => enqueueLive(event));
    listen('message.stranger', (event) => enqueueLive(event));
  }

  function cacheRecordsOf(cache, identity = identities) {
    const records = [];
    for (const raw of cache.messages || []) {
      const record = cachedRecord(raw, identity, null);
      if (!record) continue;
      records.push(record);
      if (records.length >= BRIDGE_LIMITS.maxCacheMessages) break;
    }
    records.sort(compareMessagesOldestFirst);
    return records;
  }

  function updateStorageFromCache(cache) {
    if (isObject(cache?.stats)) {
      storageStats = {
        ...storageStats,
        messages: Number(cache.stats.messages) || 0,
        conversations: Number(cache.stats.conversations) || 0,
      };
    }
  }

  async function readCachePage() {
    const accountId = positiveDecimal(stableIdString(identities.accountId));
    if (accountId === null) {
      storageStats = { bytes: 0, messages: 0, conversations: 0 };
      return { status: 'missing', messages: [], stats: null };
    }
    let cache = { status: 'unavailable', messages: [], stats: null };
    try {
      cache = await readCache(accountImStatePath(accountId), {
        limit: BRIDGE_LIMITS.maxCacheMessages,
      });
    } catch {
      cache = { status: 'unavailable', messages: [], stats: null };
    }
    updateStorageFromCache(cache);
    return cache;
  }

  async function establishBaseline(accountId, generation = sessionGeneration) {
    if (!dmConsumerEnabled) return;
    const consumerGeneration = dmConsumerGeneration;
    const identity = { ...identities };
    const cache = await readCachePage();
    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) return;
    if (storageOverLimit(storageStats)) {
      await suspendForCapacity('DY_STORAGE_CAPACITY');
      return;
    }
    let complete = cache.status === 'ok' || cache.status === 'missing';
    let gap;
    if (cache.status === 'missing-schema') {
      gap = 'DY_GAP_SCHEMA';
    } else if (cache.status === 'unavailable') {
      gap = 'DY_GAP_CACHE';
    }
    if (!complete && gap === undefined) gap = 'DY_GAP_CACHE';
    const allCacheRecords = cacheRecordsOf(cache, identity);
    await messageTail.catch(() => {});
    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) return;
    const pendingIds = new Set(bridgeStore.pendingRecords(accountId)
      .map((record) => record.bridgeId));
    const cacheRecords = allCacheRecords
      .filter((record) => !pendingIds.has(record.bridgeId));
    const watermark = allCacheRecords.length > 0
      ? cursorValue(allCacheRecords[allCacheRecords.length - 1]) : null;
    await bridgeStore.rememberConversations(accountId, allCacheRecords);
    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) return;
    await bridgeStore.markBaseline(accountId, {
      complete,
      gap,
      watermark,
      seenIds: cacheRecords.map((record) => record.bridgeId),
    });
    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) return;
    applyBaseline(accountId);
    emit({
      type: 'baseline',
      complete: baselineComplete,
      ...(gap ? { gap } : {}),
    });
    emitMessages(cacheRecords, true, true);

    const queued = preBaseline;
    preBaseline = [];
    const queuedIds = new Set(queued.map((record) => record.bridgeId));
    const replayPending = bridgeStore.pendingRecords(accountId)
      .filter((record) => !queuedIds.has(record.bridgeId));
    emitMessages(replayPending.map((record) => Object.freeze({
      ...record,
      sourceStatus: 'replay',
    })), true, false);
    emitMessages(queued.map((record) => Object.freeze({
      ...record,
      sourceStatus: 'replay',
    })), true, false);
  }

  async function ensureStorageAvailable() {
    const bridgePending = bridgeStore.status(identities.accountId).pending;
    if (bridgePending >= BRIDGE_LIMITS.maxPending) {
      await suspendForCapacity('DY_CAPACITY');
      return false;
    }
    let bridgeBytes = 0;
    try {
      const fileStats = await fs.stat(bridgeStore.filePath);
      bridgeBytes = fileStats.isFile() ? fileStats.size : 0;
    } catch {
      // A missing bridge file is initialized on the next durable record.
    }
    if (bridgeBytes >= BRIDGE_LIMITS.maxFileBytes) {
      await suspendForCapacity('DY_CAPACITY');
      return false;
    }
    let stats;
    try {
      stats = await measureStorage();
    } catch {
      return true;
    }
    storageStats = {
      ...storageStats,
      bytes: Number(stats?.bytes) || 0,
      ...(Number.isFinite(stats?.messages) ? { messages: Number(stats.messages) } : {}),
      ...(Number.isFinite(stats?.conversations) ? { conversations: Number(stats.conversations) } : {}),
    };
    if (!storageOverLimit(storageStats)) return true;
    await suspendForCapacity('DY_STORAGE_CAPACITY');
    return false;
  }

  async function suspendForCapacity(code) {
    if (capacitySuspended) return;
    capacitySuspended = true;
    capacityCode = code;
    clearRecoveryTimer();
    loginState = 'error';
    safeStatus('error', code);
    if (identities.accountId) {
      try {
        await bridgeStore.setRecoveryGap(identities.accountId, code);
      } catch {
        // Existing bridge bytes and pending records are retained on disk.
      }
    }
    await stopAccount({ clearSession: false, settle: true });
  }

  async function replayPendingAndCache(accountId, generation = sessionGeneration) {
    const consumerGeneration = dmConsumerGeneration;
    if (!dmConsumerEnabled) return { pending: 0, cache: 0, gap: 'DY_CANCELLED', stopped: true };
    const identity = { ...identities };
    let pendingCount = 0;
    const pending = bridgeStore.pendingRecords(accountId);
    if (pending.length > 0) {
      pendingCount = pending.length;
      emitMessages(pending.map((record) => Object.freeze({
        ...record,
        sourceStatus: 'replay',
      })), true, false);
    }
    const cache = await readCachePage();
    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
      return { pending: pendingCount, cache: 0, gap: 'DY_CANCELLED', stopped: true };
    }
    if (storageOverLimit(storageStats)) {
      await suspendForCapacity('DY_STORAGE_CAPACITY');
      return { pending: pendingCount, cache: 0, gap: 'DY_STORAGE_CAPACITY', stopped: true };
    }
    let cacheCount = 0;
    let gap = cache.status === 'unavailable' ? 'DY_GAP_CACHE'
      : cache.status === 'missing-schema' ? 'DY_GAP_SCHEMA' : null;
    const anchors = new Map();
    for (const conversation of Object.values(bridgeStore.account(accountId)?.conversations || {})) {
      anchors.set(conversation.conversationId, positiveDecimal(conversation.watermark?.sequence));
    }
    const seedRecords = [];
    const seedIds = new Set();
    const queueSeed = (record) => {
      if (seedIds.has(record.bridgeId)) return;
      seedIds.add(record.bridgeId);
      seedRecords.push(record);
    };
    for (const record of cacheRecordsOf(cache, identity)) {
      if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
        return { pending: pendingCount, cache: cacheCount, gap: 'DY_CANCELLED', stopped: true };
      }
      if (bridgeStore.contains(record.bridgeId, accountId)) continue;
      const sequence = positiveDecimal(record.sequence);
      const anchor = anchors.has(record.conversationId)
        ? anchors.get(record.conversationId) : null;
      if (anchor === null || sequence === null) {
        gap = gap || 'DY_GAP_HISTORY';
        queueSeed(record);
        continue;
      }
      if (BigInt(sequence) <= BigInt(anchor)) {
        queueSeed(record);
        continue;
      }
      let added;
      try {
        added = await bridgeStore.addInbound(record);
      } catch (error) {
        await suspendForCapacity(safeReasonCode(error?.code, 'DY_BRIDGE_WRITE'));
        return { pending: pendingCount, cache: cacheCount, gap: 'DY_CAPACITY', stopped: true };
      }
      if (added.capacity) {
        await suspendForCapacity('DY_CAPACITY');
        return { pending: pendingCount, cache: cacheCount, gap: 'DY_CAPACITY', stopped: true };
      }
      if (added.stored) {
        cacheCount += 1;
        emitMessages([added.record], true, false);
      }
    }
    if (seedRecords.length > 0) {
      if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
        return { pending: pendingCount, cache: cacheCount, gap: 'DY_CANCELLED', stopped: true };
      }
      try {
        await bridgeStore.rememberConversations(accountId, seedRecords);
        await bridgeStore.seedSeen(accountId, [...seedIds]);
      } catch (error) {
        await suspendForCapacity(safeReasonCode(error?.code, 'DY_BRIDGE_WRITE'));
        return { pending: pendingCount, cache: cacheCount, gap: 'DY_CAPACITY', stopped: true };
      }
      if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
        return { pending: pendingCount, cache: cacheCount, gap: 'DY_CANCELLED', stopped: true };
      }
      emitMessages(seedRecords, true, true);
    }
    return { pending: pendingCount, cache: cacheCount, gap };
  }

  function serverRecord(raw, conversation, identity = identities) {
    const event = {
      senderUid: raw?.senderUid,
      threadId: stableIdString(raw?.threadId) || conversation.conversationId,
      conversationShortId: stableIdString(raw?.conversationShortId) || conversation.conversationShortId,
      conversationType: 1,
      inboxType: Number.isSafeInteger(Number(raw?.inboxType))
        ? Number(raw.inboxType) : conversation.inboxType,
      strangerVersion: conversation.strangerVersion,
      serverMessageId: raw?.msgId ?? raw?.serverMessageId,
      clientMessageId: raw?.clientMessageId,
      indexInConversation: raw?.indexInConversation,
      indexInConversationV2: raw?.indexInConversationV2,
      orderInConversation: raw?.orderInConversation,
      createTime: raw?.createTime,
      messageType: raw?.msgType,
      text: typeof raw?.text === 'string' ? raw.text : '',
      rawContent: raw?.content,
    };
    return normalizeInboundMessage(event, identity, { sourceStatus: 'replay' });
  }

  async function addRecoveredRecord(record, accountId) {
    if (!record || bridgeStore.contains(record.bridgeId, accountId)) return false;
    let added;
    try {
      added = await bridgeStore.addInbound(record);
    } catch (error) {
      await suspendForCapacity(safeReasonCode(error?.code, 'DY_BRIDGE_WRITE'));
      return false;
    }
    if (added.capacity) {
      await suspendForCapacity('DY_CAPACITY');
      return false;
    }
    if (!added.stored) return false;
    emitMessages([added.record], true, false);
    return true;
  }

  async function recoverFromServer(accountId, generation = sessionGeneration) {
    const consumerGeneration = dmConsumerGeneration;
    const identity = { ...identities };
    const result = {
      complete: false,
      gap: 'DY_RECOVERY_INCOMPLETE',
      requests: 0,
      historyCount: 0,
      strangerCount: 0,
    };
    if (!dmConsumerEnabled) { result.gap = 'DY_CANCELLED'; return result; }
    if (capacitySuspended) {
      result.gap = capacityCode || 'DY_CAPACITY';
      return result;
    }
    if (!(await ensureStorageAvailable())) {
      result.gap = capacityCode || 'DY_STORAGE_CAPACITY';
      return result;
    }
    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
      result.gap = 'DY_CANCELLED';
      return result;
    }
    if (!account?.im || typeof account.im.getMessages !== 'function') {
      try {
        await bridgeStore.markRecovery(accountId, result);
      } catch {
        // A write failure is already handled by the capacity path.
      }
      return result;
    }
    const gaps = [];
    const addGap = (value) => {
      if (value && !gaps.includes(value)) gaps.push(value);
    };
    const maxRequests = BRIDGE_LIMITS.maxHistoryRequests;
    let stoppedEarly = false;
    const accountBridge = bridgeStore.account(accountId);
    const allConversations = accountBridge ? Object.values(accountBridge.conversations) : [];
    const known = bridgeStore.knownConversations(accountId, 10_000);
    if (known.length === 0) addGap('DY_GAP_HISTORY');
    if (known.length > BRIDGE_LIMITS.maxHistoryConversations) addGap('DY_GAP_CONVERSATION');
    if (allConversations.some((conversation) => !conversation.conversationShortId)) {
      addGap('DY_GAP_CONVERSATION');
    }

    for (const conversation of known.slice(0, BRIDGE_LIMITS.maxHistoryConversations)) {
      const anchor = positiveDecimal(conversation.watermark?.sequence);
      const seedOnly = anchor === null || !conversation.conversationShortId;
      let cursor = seedOnly ? null : anchor;
      for (let page = 0; page < BRIDGE_LIMITS.maxHistoryPagesPerConversation; page += 1) {
        if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
          addGap('DY_CANCELLED');
          stoppedEarly = true;
          break;
        }
        if (result.requests >= maxRequests) {
          addGap('DY_GAP_HISTORY');
          stoppedEarly = true;
          break;
        }
        result.requests += 1;
        let response;
        try {
          response = await account.im.getMessages({
            threadId: conversation.conversationId,
            ...(conversation.conversationShortId
              ? { conversationShortId: conversation.conversationShortId } : {}),
            conversationType: 1,
            inboxType: conversation.inboxType,
            count: BRIDGE_LIMITS.maxHistoryPageSize,
            direction: 'newer',
            ...(cursor ? { cursor } : {}),
          });
        } catch (error) {
          addGap(safeGateErrorCode(error) === 'DY_CANCELLED' ? 'DY_CANCELLED' : 'DY_GAP_HISTORY');
          stoppedEarly = true;
          break;
        }
        if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
          addGap('DY_CANCELLED');
          stoppedEarly = true;
          break;
        }
        if (!response || response.statusCode !== 0 || !Array.isArray(response.messages)) {
          addGap('DY_GAP_HISTORY');
          stoppedEarly = true;
          break;
        }
        const records = response.messages
          .slice(0, BRIDGE_LIMITS.maxHistoryPageSize)
          .map((raw) => serverRecord(raw, conversation, identity))
          .filter(Boolean);
        if (seedOnly) {
          try {
            await bridgeStore.rememberConversations(accountId, records);
            await bridgeStore.seedSeen(accountId, records.map((record) => record.bridgeId));
          } catch {
            addGap('DY_BRIDGE_WRITE');
            await suspendForCapacity('DY_BRIDGE_WRITE');
            stoppedEarly = true;
            break;
          }
          emitMessages(records, true, true);
          addGap('DY_GAP_HISTORY');
          if (response.hasMore === true) addGap('DY_GAP_CONVERSATION');
          break;
        }
        const anchorDecimal = BigInt(anchor);
        for (const record of records) {
          const sequence = positiveDecimal(record.sequence);
          if (sequence === null) {
            addGap('DY_GAP_HISTORY');
            continue;
          }
          if (BigInt(sequence) <= anchorDecimal) continue;
          if (bridgeStore.contains(record.bridgeId, accountId)) continue;
          if (!(await addRecoveredRecord(record, accountId))) {
            stoppedEarly = true;
            break;
          }
          result.historyCount += 1;
        }
        if (stoppedEarly) break;
        const nextCursor = positiveDecimal(stableIdString(response.cursor) || '');
        if (nextCursor !== null) {
          const advance = cursor === null ? null : compareDecimal(nextCursor, cursor);
          if (advance !== null && advance <= 0) {
            addGap('DY_GAP_CONVERSATION');
            break;
          }
          try {
            await bridgeStore.setConversationCursor(
              accountId, conversation.conversationId, nextCursor,
            );
          } catch {
            // Cursor persistence failure is a capacity condition, not a silent advance.
            addGap('DY_BRIDGE_WRITE');
            await suspendForCapacity('DY_BRIDGE_WRITE');
            stoppedEarly = true;
            break;
          }
        }
        if (response.hasMore !== true) break;
        if (nextCursor === null) {
          addGap('DY_GAP_CONVERSATION');
          break;
        }
        if (page + 1 >= BRIDGE_LIMITS.maxHistoryPagesPerConversation) {
          addGap('DY_GAP_CONVERSATION');
          break;
        }
        cursor = nextCursor;
      }
      if (stoppedEarly) break;
    }

    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
      addGap('DY_CANCELLED');
      stoppedEarly = true;
    }
    if (!stoppedEarly && typeof account.im.getRecentStrangerMessages === 'function'
      && result.requests < maxRequests) {
      result.requests += 1;
      const firstStrangerDiscovery = !bridgeStore.strangerInitialized(accountId);
      const cursorsValue = bridgeStore.strangerCursors(accountId);
      try {
        const response = await account.im.getRecentStrangerMessages({
          latestStrangerVersion: cursorsValue.latest,
          earliestStrangerVersion: cursorsValue.earliest,
          inboxType: 1,
        });
        if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
          addGap('DY_CANCELLED');
          stoppedEarly = true;
        }
        const status = Number(response?.statusCode);
        if (!stoppedEarly && (status === 0 || status === 200)) {
          const conversations = Array.isArray(response?.messages) ? response.messages : [];
          addGap('DY_GAP_STRANGER');
          if (conversations.length > BRIDGE_LIMITS.maxStrangerConversations) {
            addGap('DY_GAP_STRANGER');
          }
          if (response?.hasMore === true) addGap('DY_GAP_STRANGER');
          for (const conversation of conversations.slice(0, BRIDGE_LIMITS.maxStrangerConversations)) {
            const conversationId = stableIdString(conversation?.conversationId);
            const conversationShortId = stableIdString(conversation?.conversationShortId);
            const version = stableIdString(conversation?.version) || '';
            if (!conversationId || !conversationShortId) {
              addGap('DY_GAP_STRANGER');
              continue;
            }
            const meta = {
              conversationId,
              conversationShortId,
              inboxType: 1,
              strangerVersion: version,
            };
            const existing = bridgeStore.account(accountId)?.conversations[conversationId];
            const existingAnchor = positiveDecimal(existing?.watermark?.sequence);
            const seedConversation = firstStrangerDiscovery || existingAnchor === null;
            if (seedConversation && !firstStrangerDiscovery) addGap('DY_GAP_STRANGER');
            const seedRecords = [];
            for (const raw of Array.isArray(conversation.messages) ? conversation.messages : []) {
              const record = serverRecord(raw, meta, identity);
              if (!record) continue;
              if (bridgeStore.contains(record.bridgeId, accountId)) continue;
              if (seedConversation) {
                seedRecords.push(record);
                continue;
              }
              const sequence = positiveDecimal(record.sequence);
              if (sequence === null) {
                addGap('DY_GAP_STRANGER');
                continue;
              }
              if (BigInt(sequence) <= BigInt(existingAnchor)) continue;
              if (!(await addRecoveredRecord(record, accountId))) {
                stoppedEarly = true;
                break;
              }
              result.strangerCount += 1;
            }
            if (stoppedEarly) break;
            if (seedRecords.length > 0) {
              const highest = seedRecords.reduce((best, record) => (
                compareConversationWatermarks(cursorValue(record), cursorValue(best)) > 0 ? record : best
              ), seedRecords[0]);
              try {
                await bridgeStore.rememberConversations(accountId, seedRecords);
                await bridgeStore.seedSeen(
                  accountId, seedRecords.map((record) => record.bridgeId),
                );
              } catch {
                addGap('DY_BRIDGE_WRITE');
                await suspendForCapacity('DY_BRIDGE_WRITE');
                stoppedEarly = true;
                break;
              }
              emitMessages(seedRecords, true, true);
              meta.watermark = cursorValue(highest);
            }
            try {
              await bridgeStore.rememberConversationMeta(accountId, meta);
            } catch {
              addGap('DY_BRIDGE_WRITE');
              await suspendForCapacity('DY_BRIDGE_WRITE');
              stoppedEarly = true;
              break;
            }
          }
          if (!stoppedEarly) {
            const nextLatest = stableIdString(response?.nextStrangerVersion)
              || cursorsValue.latest;
            const versions = conversations
              .map((conversation) => stableIdString(conversation?.version))
              .filter(Boolean)
              .sort((left, right) => {
                const compared = compareDecimal(left, right);
                return compared === null ? (left < right ? -1 : left > right ? 1 : 0) : compared;
              });
            const nextEarliest = versions[0] || cursorsValue.earliest || '0';
            await bridgeStore.setStrangerCursors(accountId, {
              latest: nextLatest,
              earliest: nextEarliest,
            });
            await bridgeStore.markStrangerInitialized(accountId);
          }
        } else {
          addGap('DY_GAP_STRANGER');
        }
      } catch (error) {
        addGap(safeGateErrorCode(error) === 'DY_CANCELLED' ? 'DY_CANCELLED' : 'DY_GAP_STRANGER');
      }
    } else if (typeof account.im.getRecentStrangerMessages !== 'function') {
      addGap('DY_GAP_STRANGER');
    }

    if (capacitySuspended) addGap(capacityCode || 'DY_CAPACITY');
    result.complete = gaps.length === 0 && !stoppedEarly;
    result.gap = result.complete ? undefined : (gaps[0] || 'DY_RECOVERY_INCOMPLETE');
    if (generation !== sessionGeneration || !dmConsumerEnabled || consumerGeneration !== dmConsumerGeneration) {
      result.complete = false;
      result.gap = 'DY_CANCELLED';
      return result;
    }
    try {
      await bridgeStore.markRecovery(accountId, result);
    } catch {
      // A failed recovery watermark is reported as a capacity/gap condition.
    }
    applyBaseline(accountId);
    return result;
  }

  async function handleOnline(payload, generation = sessionGeneration) {
    if (closing || stopped || generation !== sessionGeneration) return;
    const rawPlatform = stableIdString(account?.uid ?? payload?.platformUid);
    const rawIm = stableIdString(account?.imUid);
    if (!rawPlatform || !rawIm || account?.state !== 'online') {
      sessionGeneration += 1;
      clearPendingVerification({ cancel: true, reason: '登录身份校验未通过' });
      challenge = false;
      loginState = 'error';
      safeStatus('error', 'DY_IDENTITY_MISSING');
      return;
    }
    if (restoreRequested && requestedAccountId && rawPlatform !== requestedAccountId) {
      sessionGeneration += 1;
      clearPendingVerification({ cancel: true, reason: '登录身份不匹配' });
      challenge = false;
      loginState = 'error';
      safeStatus('error', 'DY_IDENTITY_MISMATCH');
      try {
        await account?.logout?.();
      } catch {
        // Identity mismatch must not leave an unverified account running.
      }
      return;
    }
    identities = { accountId: rawPlatform, imAccountId: rawIm };
    try {
      await bridgeStore.setIdentity(rawPlatform, rawIm);
    } catch (error) {
      if (generation !== sessionGeneration) return;
      sessionGeneration += 1;
      clearPendingVerification({ cancel: true, reason: '登录状态未能保存' });
      challenge = false;
      loginState = 'error';
      safeStatus('error', safeReasonCode(error?.code, 'DY_BRIDGE_WRITE'));
      return;
    }
    if (generation !== sessionGeneration) return;
    applyBaseline(rawPlatform);
    const fingerprint = await loadCredentialFingerprint(rawPlatform);
    if (closing || stopped || generation !== sessionGeneration) return;
    credentialVersion = fingerprint
      || (restoreRequested && requestedAccountId === rawPlatform ? credentialVersion : null);
    clearPendingVerification({ cancel: false });
    challenge = false;
    qrActive = false;
    recoveryAttempt = 0;
    loginState = 'online';
    emit({
      type: 'login',
      login: { state: 'online' },
      accountId: rawPlatform,
      imAccountId: rawIm,
      ...(credentialVersion ? { credentialVersion } : {}),
    });
    emit({ type: 'status', state: 'online' });
    if (!dmConsumerEnabled) return;
    if (!baselineInitialized) {
      await establishBaseline(rawPlatform);
      if (explicitRecovery && generation === sessionGeneration) {
        explicitRecovery = false;
        await recoverFromServer(rawPlatform);
      }
      return;
    }
    if (generation !== sessionGeneration) return;
    await replayPendingAndCache(rawPlatform);
    if ((restoreRequested || explicitRecovery) && generation === sessionGeneration) {
      explicitRecovery = false;
      await recoverFromServer(rawPlatform);
    }
  }

  function enqueueLive(event) {
    if (!dmConsumerEnabled) return;
    const generation = sessionGeneration;
    const record = normalizeInboundMessage(event, identities, { sourceStatus: 'live' });
    if (!record) return;
    messageTail = messageTail.then(async () => {
      if (closing || stopped || generation !== sessionGeneration || capacitySuspended || !dmConsumerEnabled) return;
      if (!(await ensureStorageAvailable())) return;
      if (generation !== sessionGeneration) return;
      let result;
      try {
        result = await bridgeStore.addInbound(record);
      } catch (error) {
        await suspendForCapacity(safeReasonCode(error?.code, 'DY_BRIDGE_WRITE'));
        return;
      }
      if (generation !== sessionGeneration) return;
      if (result.capacity) {
        await suspendForCapacity('DY_CAPACITY');
        return;
      }
      if (result.duplicate) return;
      if (!baselineInitialized) {
        if (preBaseline.length >= BRIDGE_LIMITS.maxPending) {
          await suspendForCapacity('DY_CAPACITY');
          return;
        }
        preBaseline.push(result.record);
        return;
      }
      emitMessages([result.record], false, false);
    }).catch(async () => {
      await suspendForCapacity('DY_BRIDGE_WRITE');
    });
  }

  async function stopAccount({ clearSession = false, settle = true } = {}) {
    clearRecoveryTimer();
    clearPendingVerification({ cancel: true, reason: '登录会话已结束' });
    challenge = false;
    sessionGeneration += 1;
    qrActive = false;
    credentialVersion = null;
    preBaseline = [];
    const oldAccount = account;
    const oldClient = client;
    account = null;
    client = null;
    if (oldClient?.removeAllListeners) oldClient.removeAllListeners();
    if (oldAccount?.removeAllListeners) oldAccount.removeAllListeners();
    try {
      await oldAccount?.cancelLogin?.();
    } catch {
      // Cancellation of an idle login is harmless.
    }
    if (settle) await settleContinuations();
    try {
      await oldAccount?.logout?.();
    } catch {
      // The worker is shutting down; the process owns the remaining lifecycle.
    }
    if (typeof uninstallNetwork === 'function') {
      try {
        uninstallNetwork();
      } catch {
        // A missing gate is already fail-closed.
      }
    }
    uninstallNetwork = null;
    continuationTasks.clear();
    if (clearSession && identities.accountId && DIGITS_RE.test(identities.accountId)) {
      const accountSessionDir = path.join(sessionDir, 'accounts', identities.accountId);
      const relative = path.relative(sessionDir, accountSessionDir);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        await fs.rm(accountSessionDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function startAccount({ accountId = null, restore = false } = {}) {
    restoreRequested = restore === true;
    requestedAccountId = accountId;
    if (!restore) explicitRecovery = false;
    credentialVersion = restore && accountId
      ? await loadCredentialFingerprint(accountId)
      : null;
    await ensureSdk();
    await installNetworkGate();
    const generation = ++sessionGeneration;
    qrActive = false;
    qrSeen = false;
    challenge = false;
    clearPendingVerification({ cancel: false });
    loginState = restore ? 'recovering' : 'pending';
    reasonCode = null;
    nextRetryAt = null;
    emit({ type: 'login', login: { state: loginState } });
    await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(imStateDir, { recursive: true, mode: 0o700 });

    const selectedAccount = { account: null };
    const localState = {
      backend: 'sqlite',
      get accountDir() {
        return accountImStateDir(selectedAccount.account?.uid);
      },
      maxMessagesPerConversation: 200,
    };
    client = sdk.createClient({
      dataDir: sessionDir,
      autoLoad: false,
      localState,
    });
    account = client.createAccount({
      ...(accountId ? { accountId } : {}),
      skipVerify: false,
      login: { method: 'qr' },
    });
    selectedAccount.account = account;
    attachClientEvents();
    const task = Promise.resolve().then(() => account.login());
    loginTask = task;
    task.catch((error) => {
      if (closing || stopped || generation !== sessionGeneration) return;
      if ((challenge && !verificationCompleted) || pendingVerification) return;
      let code = safeGateErrorCode(error);
      if (restoreRequested && code === 'DY_PATH_REJECTED') code = 'DY_RESTORE_QR';
      qrActive = false;
      if (loginState !== 'online') sessionGeneration += 1;
      clearPendingVerification();
      challenge = false;
      loginState = 'error';
      safeStatus('error', code === 'DY_RESPONSE' ? 'DY_LOGIN_ERROR' : code);
    }).finally(() => {
      if (loginTask === task) loginTask = null;
    });
  }

  function recoveryDelay() {
    const base = Math.min(15 * 60_000, 30_000 * (2 ** Math.min(recoveryAttempt, 5)));
    const jitter = Math.floor(Math.random() * Math.min(30_000, Math.max(1, base / 4)));
    return base + jitter;
  }

  function scheduleRecovery(code) {
    if (capacitySuspended) {
      loginState = 'error';
      safeStatus('error', capacityCode || 'DY_CAPACITY');
      return;
    }
    if (!autoRecover || closing || stopped || challenge) {
      loginState = identities.accountId ? 'offline' : loginState;
      safeStatus('offline', code);
      return;
    }
    if (recoveryTimer || !identities.accountId) {
      if (!identities.accountId) safeStatus('offline', code);
      return;
    }
    recoveryAttempt += 1;
    const at = clock() + recoveryDelay();
    loginState = 'recovering';
    safeStatus('recovering', code, at);
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      void attemptRecovery();
    }, Math.max(0, at - clock()));
    recoveryTimer.unref?.();
  }

  async function attemptRecovery() {
    if (closing || stopped || challenge || !identities.accountId) return;
    const accountId = identities.accountId;
    try {
      await stopAccount({ clearSession: false });
      loginState = 'recovering';
      await startAccount({ accountId, restore: true });
    } catch (error) {
      const code = safeReasonCode(error?.code, 'DY_LOGIN_ERROR');
      loginState = 'offline';
      scheduleRecovery(code);
    }
  }

  async function init() {
    if (initialized) return safeStatusSnapshot();
    await fs.mkdir(douyinDir, { recursive: true, mode: 0o700 });
    await loadBridge();
    initialized = true;
    return safeStatusSnapshot();
  }

  async function handleRequest(action, payload = {}) {
    if (!DY_ACTIONS.includes(action)) throw workerError('DY_ACTION_INVALID');
    if (closing && action !== 'stop') throw workerError('DY_CLOSED');
    await init();

    switch (action) {
      case 'setConsumers': {
        const input = validateInteractionPayload(action, payload);
        if (dmConsumerEnabled !== input.dmEnabled) dmConsumerGeneration++;
        dmConsumerEnabled = input.dmEnabled;
        // An already queued bridge write must settle before acknowledging disable.
        await messageTail.catch(() => {});
        preBaseline = [];
        return { dmEnabled: dmConsumerEnabled };
      }
      case 'interactionCapabilities':
        validateInteractionPayload(action, payload);
        return { sourceProfile: NOTICE_PROFILE, accountEpoch: sessionGeneration,
          providerAccountId: identities.accountId || '', online: loginState === 'online' };
      case 'interactionPage':
      case 'interactionCounts': {
        const input = validateInteractionPayload(action, payload);
        const selected = account;
        const epoch = sessionGeneration;
        const current = () => !closing && !stopped && account === selected
          && sessionGeneration === epoch && loginState === 'online'
          && identities.accountId === input.providerAccountId && input.accountEpoch === epoch;
        if (!current()) throw noticeError('DY_AUTH');
        const read = action === 'interactionPage' ? readNoticePage : readNoticeCounts;
        try { return await read({ account: selected, payload: input, loadVendor, now: clock, current }); }
        catch (error) {
          const code = error?.code;
          if (code?.startsWith('DYI_')) throw workerError(code);
          throw error;
        }
      }
      case 'loginStart': {
        if (capacitySuspended) {
          const available = await ensureStorageAvailable();
          if (!available) {
            return { started: false, state: 'error', reasonCode: capacityCode };
          }
          capacitySuspended = false;
          capacityCode = null;
        }
        clearRecoveryTimer();
        recoveryAttempt = 0;
        await stopAccount({ clearSession: false });
        await startAccount({ accountId: null, restore: false });
        return { started: true, state: 'starting' };
      }
      case 'loginCancel': {
        if (loginState !== 'online') sessionGeneration += 1;
        qrActive = false;
        qrSeen = false;
        clearPendingVerification({ cancel: true, reason: '用户取消登录' });
        challenge = false;
        try {
          await account?.cancelLogin?.();
        } catch {
          // A completed login has nothing to cancel.
        }
        await settleContinuations();
        if (loginState !== 'online') {
          loginState = 'cancelled';
          safeStatus('offline', 'DY_CANCELLED');
        }
        return { cancelled: true, state: loginState };
      }
      case 'loginInspect':
        return safeStatusSnapshot();
      case 'loginLogout': {
        await stopAccount({ clearSession: true });
        identities = { accountId: null, imAccountId: null };
        credentialVersion = null;
        baselineInitialized = false;
        baselineComplete = false;
        baselineGap = null;
        baselineWatermark = null;
        recoveryStatus = null;
        loginState = 'offline';
        safeStatus('offline');
        return { loggedOut: true, state: 'offline' };
      }
      case 'verificationOpen': {
        const verification = pendingVerification;
        const generation = sessionGeneration;
        if (!verification || verificationKind !== VERIFICATION_KIND_QR_MFA
          || verification.settled === true || closing || stopped) {
          throw workerError('DY_CHALLENGE');
        }
        const remaining = Math.min(VERIFICATION_MAX_MS, pendingVerificationExpiresAt - clock());
        if (!Number.isSafeInteger(remaining) || remaining <= 0) {
          sessionGeneration += 1;
          clearPendingVerification({ cancel: true, reason: '安全验证等待超时' });
          challenge = false;
          loginState = 'expired';
          safeStatus('error', 'DY_CHALLENGE');
          throw workerError('DY_CHALLENGE');
        }
        let safeUrl = verificationPageId === verification.id
          && verificationPageExpiresAt > clock() ? verificationPageUrl : null;
        if (!safeUrl) {
          let url;
          try {
            url = await verification.openUrl({
              openBrowser: false,
              timeoutMs: Math.max(1, remaining),
            });
          } catch {
            if (generation !== sessionGeneration || pendingVerification !== verification) {
              throw workerError('DY_CANCELLED');
            }
            sessionGeneration += 1;
            clearPendingVerification({ cancel: true, reason: '无法打开安全验证页' });
            challenge = false;
            loginState = 'cancelled';
            safeStatus('error', 'DY_CHALLENGE');
            throw workerError('DY_CHALLENGE');
          }
          if (generation !== sessionGeneration || pendingVerification !== verification) {
            try { verification.cancel('安全验证会话已失效'); } catch {}
            throw workerError('DY_CANCELLED');
          }
          safeUrl = safeVerificationUrl(url);
          if (!safeUrl || verification.settled === true
            || pendingVerificationExpiresAt <= clock()) {
            sessionGeneration += 1;
            clearPendingVerification({ cancel: true, reason: '安全验证页地址无效' });
            challenge = false;
            loginState = 'cancelled';
            safeStatus('error', 'DY_CHALLENGE');
            throw workerError('DY_CHALLENGE');
          }
          verificationPageUrl = safeUrl;
          verificationPageExpiresAt = pendingVerificationExpiresAt;
          verificationPageId = verification.id;
        }
        verificationPermission = Object.freeze({
          verificationId: verification.id,
          expiresAt: Math.min(pendingVerificationExpiresAt, clock() + remaining),
        });
        return {
          verificationKind: VERIFICATION_KIND_QR_MFA,
          verificationAvailable: true,
          url: safeUrl,
        };
      }
      case 'recover': {
        if (typeof payload?.accountId !== 'string' || !DIGITS_RE.test(payload.accountId)) {
          throw workerError('DY_PAYLOAD_INVALID');
        }
        if (capacitySuspended) {
          const available = await ensureStorageAvailable();
          if (!available) {
            return {
              started: false,
              state: 'error',
              reasonCode: capacityCode || 'DY_STORAGE_CAPACITY',
            };
          }
          capacitySuspended = false;
          capacityCode = null;
        }
        if (loginState === 'online' && identities.accountId === payload.accountId) {
          if (!dmConsumerEnabled) return { started: true, state: 'online' };
          if (!baselineInitialized) {
            await establishBaseline(payload.accountId);
            return { started: true, state: 'online', baselineInitialized };
          }
          const replay = await replayPendingAndCache(payload.accountId);
          const recovery = await recoverFromServer(payload.accountId);
          return {
            started: true,
            state: 'online',
            replayed: true,
            replay,
            recovery,
          };
        }
        clearRecoveryTimer();
        explicitRecovery = dmConsumerEnabled;
        await stopAccount({ clearSession: false });
        await startAccount({ accountId: payload.accountId, restore: true });
        return { started: true, state: 'recovering' };
      }
      case 'check': {
        await messageTail.catch(() => {});
        if (capacitySuspended) {
          const available = await ensureStorageAvailable();
          if (!available) {
            return {
              status: safeStatusSnapshot(),
              replay: { pending: 0, cache: 0, history: 0, stranger: 0, complete: false, gap: capacityCode },
            };
          }
          capacitySuspended = false;
          capacityCode = null;
        }
        let replay = { pending: 0, cache: 0, history: 0, stranger: 0, complete: false, gap: 'DY_GAP_HISTORY' };
        if (dmConsumerEnabled && loginState === 'online' && identities.accountId) {
          const cached = await replayPendingAndCache(identities.accountId);
          const recovery = await recoverFromServer(identities.accountId);
          replay = {
            pending: cached.pending,
            cache: cached.cache,
            history: recovery.historyCount,
            stranger: recovery.strangerCount,
            complete: recovery.complete === true,
            ...(recovery.gap ? { gap: recovery.gap } : {}),
          };
        }
        return {
          status: safeStatusSnapshot(),
          replay,
        };
      }
      case 'ack': {
        await messageTail.catch(() => {});
        return bridgeStore.ack(payload?.ids);
      }
      case 'stop': {
        stopped = true;
        clearRecoveryTimer();
        await stopAccount({ clearSession: false });
        loginState = 'offline';
        safeStatus('offline');
        return { stopped: true, state: 'offline' };
      }
      default:
        throw workerError('DY_ACTION_INVALID');
    }
  }

  async function close() {
    if (closing) return;
    closing = true;
    clearRecoveryTimer();
    await stopAccount({ clearSession: false });
    await messageTail.catch(() => {});
    await bridgeStore.tail.catch(() => {});
  }

  function setWorkflowId(value) {
    workflowId = typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
      ? value : null;
  }

  return {
    init,
    handleRequest,
    close,
    setWorkflowId,
    status: safeStatusSnapshot,
    get bridge() { return bridgeStore; },
  };
}

function combineRunError(error) {
  if (error instanceof DouyinRequestError) return error;
  const code = safeGateErrorCode(error);
  return new DouyinRequestError(code);
}

export function createWorkerIpcCoordinator({ send, now = Date.now, timeoutMs = 45_000 } = {}) {
  if (typeof send !== 'function') throw new TypeError('send is required');
  const pending = new Map();
  let sequence = 0;

  function settle(entry, ok, value) {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    pending.delete(entry.id);
    if (ok) entry.resolve(value);
    else entry.reject(value);
  }

  function startTask(entry) {
    if (entry.started) return;
    entry.started = true;
    entry.controller = new AbortController();
    Promise.resolve().then(() => entry.task(entry.controller.signal)).then((result) => {
      entry.taskValue = result?.value;
      entry.outcome = result?.outcome || { status: 0, retryAfterMs: 0, serverTime: null };
      send({
        type: 'gate:outcome',
        runId: entry.id,
        ok: true,
        ...entry.outcome,
      });
    }, (error) => {
      const mapped = combineRunError(error);
      entry.taskError = mapped;
      send({
        type: 'gate:outcome',
        runId: entry.id,
        ok: false,
        errorCode: mapped.code,
        status: mapped.status,
        retryAfterMs: mapped.retryAfterMs,
      });
    });
  }

  function run(descriptor, task) {
    if (typeof task !== 'function') {
      return Promise.reject(new DouyinRequestError('DY_GATE_CONFIG'));
    }
    const id = `gate-${++sequence}`;
    return new Promise((resolve, reject) => {
      const entry = {
        id,
        task,
        resolve,
        reject,
        settled: false,
        started: false,
        controller: null,
        taskValue: undefined,
        taskError: null,
        outcome: null,
        final: null,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        if (!entry.settled) {
          try {
            entry.controller?.abort(new DouyinRequestError('DY_TIMEOUT'));
          } catch {
            // The owned task may already be settling.
          }
          settle(entry, false, new DouyinRequestError('DY_TIMEOUT'));
        }
      }, Math.max(1, timeoutMs));
      entry.timer.unref?.();
      pending.set(id, entry);
      send({ type: 'gate:run', runId: id, request: descriptor });
    });
  }

  function handle(message) {
    if (!isObject(message)) return false;
    const entry = pending.get(message.runId);
    if (!entry) return false;
    if (message.type === 'gate:permit') {
      startTask(entry);
      return true;
    }
    if (message.type === 'gate:deny') {
      const code = typeof message.errorCode === 'string' ? message.errorCode : 'DY_POLICY_UNAVAILABLE';
      settle(entry, false, new DouyinRequestError(code));
      return true;
    }
    if (message.type === 'gate:abort') {
      const code = typeof message.errorCode === 'string' ? message.errorCode : 'DY_CANCELLED';
      entry.final = { ok: false, errorCode: code };
      if (entry.controller && !entry.controller.signal.aborted) {
        entry.controller.abort(new DouyinRequestError(code));
      } else if (!entry.started) {
        settle(entry, false, new DouyinRequestError(code));
      }
      return true;
    }
    if (message.type === 'gate:result') {
      entry.final = message;
      if (!entry.started) {
        settle(entry, false, new DouyinRequestError(
          typeof message.errorCode === 'string' ? message.errorCode : 'DY_POLICY_UNAVAILABLE',
        ));
        return true;
      }
      if (message.ok === true) {
        settle(entry, true, entry.taskValue);
      } else {
        settle(entry, false, entry.taskError || new DouyinRequestError(
          typeof message.errorCode === 'string' ? message.errorCode : 'DY_RESPONSE',
        ));
      }
      return true;
    }
    return false;
  }

  function abortAll(code = 'DY_CANCELLED') {
    const error = new DouyinRequestError(code);
    for (const entry of [...pending.values()]) {
      try {
        entry.controller?.abort(error);
      } catch {
        // Ignore a task that already completed.
      }
      settle(entry, false, error);
    }
  }

  return { run, handle, abortAll, pendingCount: () => pending.size };
}

function defaultVendorDirForTests() {
  return DEFAULT_VENDOR_DIR;
}

export { defaultVendorDirForTests as DEFAULT_VENDOR_DIR };

async function main() {
  if (typeof process.send !== 'function') return;
  let runtime = null;
  const coordinator = createWorkerIpcCoordinator({
    send: (message) => {
      try {
        process.send(message);
      } catch {
        // The parent is gone; the process will exit with it.
      }
    },
  });

  const reply = (message) => {
    try {
      process.send(message);
    } catch {
      // Parent IPC has already closed.
    }
  };

  process.on('message', (message) => {
    void (async () => {
      if (!isObject(message)) return;
      if (message.type === 'gate:permit' || message.type === 'gate:deny'
        || message.type === 'gate:abort' || message.type === 'gate:result') {
        coordinator.handle(message);
        return;
      }
      if (message.type === 'init') {
        try {
          runtime = createDouyinWorkerRuntime({
            dataDir: message.dataDir,
            emit: (event) => reply({ type: 'event', event }),
            coordinate: coordinator,
          });
          await runtime.init();
          reply({ type: 'ready' });
        } catch (error) {
          reply({
            type: 'ready',
            ok: false,
            errorCode: safeReasonCode(error?.code, 'DY_RUNTIME_UNSUPPORTED'),
          });
        }
        return;
      }
      if (message.type === 'request' && runtime) {
        if (isNetworkWorkflowAction(message.action)) {
          runtime.setWorkflowId(message.workflowId);
        }
        try {
          const value = await runtime.handleRequest(message.action, message.payload || {});
          reply({ type: 'reply', id: message.id, ok: true, value });
        } catch (error) {
          reply({
            type: 'reply',
            id: message.id,
            ok: false,
            error: { code: safeReasonCode(error?.code, 'DY_RESPONSE') },
          });
        }
        return;
      }
      if (message.type === 'shutdown') {
        coordinator.abortAll('DY_CLOSED');
        try {
          await runtime?.close?.();
        } catch {
          // Shutdown is best effort over a fixed, owned process.
        }
        reply({ type: 'shutdown:done' });
        setImmediate(() => process.exit(0));
      }
    })();
  });

  process.on('disconnect', () => {
    coordinator.abortAll('DY_WORKER_EXIT');
    void runtime?.close?.().finally(() => process.exit(0));
  });
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invoked) {
  main().catch(() => {
    process.exitCode = 1;
  });
}
