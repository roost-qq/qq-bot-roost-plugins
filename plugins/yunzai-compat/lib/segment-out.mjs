/**
 * oicq 风格的消息段 → roost 回复。
 *
 * Yunzai 插件返回的是 `segment.text/image/at/...` 数组，roost 的回复接口按类型分开
 * （reply / replyMarkdown / replyImage / replyImageBuffer / replyFile）。这里做一次翻译：
 * 文本合并成一条，媒体按顺序单独发；**含 at 时改走 markdown**，那是唯一能真 @ 的通道。
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { atOpenid, atTag, shortId } from './at-openid.mjs';
import { userOpenidOf } from './chat-map.mjs';

/** oicq 的 image.file 可能是 Buffer、base64、dataURL、http URL 或本地路径 */
function resolveImage(file) {
  if (Buffer.isBuffer(file)) return { buffer: file };
  if (file instanceof Uint8Array) return { buffer: Buffer.from(file) };
  if (typeof file !== 'string' || !file) return null;

  if (file.startsWith('base64://')) {
    return { buffer: Buffer.from(file.slice('base64://'.length), 'base64') };
  }
  if (file.startsWith('data:')) {
    const comma = file.indexOf(',');
    return comma === -1 ? null : { buffer: Buffer.from(file.slice(comma + 1), 'base64') };
  }
  if (file.startsWith('file://')) {
    try {
      return { path: fileURLToPath(file) };
    } catch {
      return null;
    }
  }
  if (/^https?:\/\//i.test(file)) return { url: file };
  if (fs.existsSync(file)) return { path: file };
  // 认不出的一律当 URL 交给框架，最多发不出去，不会崩
  return { url: file };
}

/** 把插件返回的东西摊平成 segment 数组（合并转发在这里就地展开） */
export function normalizeSegments(msg) {
  if (msg === null || msg === undefined || msg === false) return [];
  if (typeof msg === 'string') return [{ type: 'text', text: msg }];
  if (Buffer.isBuffer(msg)) return [{ type: 'image', file: msg }];
  const list = Array.isArray(msg) ? msg.flat(3) : [msg];
  const out = [];
  for (const raw of list) {
    const seg = typeof raw === 'string' ? { type: 'text', text: raw } : raw;
    if (!seg || typeof seg !== 'object') continue;

    /**
     * 合并转发：`makeForwardMsg()` 给的是 `{ type: 'node', data: [{ nickname, message }] }`。
     * 官方接口没有这个结构，只能摊成普通消息，节点前补一行 `[昵称]`。
     * 和 `ipc-codec.mjs` 里的 `pushOne` 同一口径 —— 两条发送路径都得认，
     * 少一边就会出现「子进程发送正常、主进程直发静默丢」。
     */
    if (seg.type === 'node' || seg.type === 'forward') {
      const nodes = Array.isArray(seg.data)
        ? seg.data
        : (seg.data ? [seg.data] : (Array.isArray(seg.message) ? seg.message : []));
      for (const n of nodes) {
        const inner = normalizeSegments(n?.message ?? n);
        if (!inner.length) continue;
        const nick = String(n?.nickname ?? n?.name ?? '').trim();
        if (nick) {
          const head = inner.find((i) => i.type === 'text');
          if (head) head.text = `[${nick}]\n${head.text}`;
          else inner.unshift({ type: 'text', text: `[${nick}]` });
        }
        out.push(...inner);
      }
      continue;
    }

    out.push(seg);
  }
  return out;
}

/**
 * 把一条插件回复发到聊里。
 * @returns {Promise<boolean>} 是否至少发出去一样东西
 */
export async function sendToRoost(m, msg, { log } = {}) {
  const segments = normalizeSegments(msg);
  if (!segments.length) return false;

  let text = '';
  /** 与 text 并行的一份 markdown 正文：at 在 markdown 里是标签，纯文本里只能是字 */
  let mdText = '';
  let hasAt = false;
  /** 引用回复要引的那条消息 id（oicq 的 `{type:'reply', id}`） */
  let quoteId = '';
  const media = [];

  for (const seg of segments) {
    switch (seg.type) {
      case 'text':
        text += seg.text ?? '';
        mdText += seg.text ?? '';
        break;
      case 'at': {
        /**
         * **能真 @ 就走 markdown**。QQ 官方只有 markdown 消息支持
         * `<qqbot-at-user id="…" />`，纯文本没有 at 结构（详见 `at-openid.mjs`）。
         *
         * 换不出 openid 时降级成 `@昵称` 或 `@前8位` —— 以前这里直接拼
         * `seg.qq`，于是聊天里出现整串 openid（2026-11-30 用户报的）。
         */
        const openid = atOpenid(seg.qq, {
          openidOf: userOpenidOf,
          selfOpenid: m.userOpenid || (m.kind === 'c2c' ? m.userId : ''),
          selfUin: m.uin,
        });
        const label = seg.name || shortId(seg.qq);
        text += `@${label} `;
        if (openid) {
          mdText += atTag(openid);
          hasAt = true;
        } else {
          mdText += `@${label}`;
        }
        break;
      }
      case 'image':
        media.push({ kind: 'image', src: seg.file, name: seg.name });
        break;
      case 'record':
        media.push({ kind: 'voice', src: seg.file });
        break;
      case 'video':
        media.push({ kind: 'video', src: seg.file });
        break;
      case 'file':
        media.push({ kind: 'file', src: seg.file, name: seg.name });
        break;
      case 'reply':
        /**
         * 引用回复：把这个 id 交给宿主的 `replyQuote()`。
         *
         * 以前这里和 `face` / `poke` 一起被 `break` 掉，插件的 `e.reply(msg, true)`
         * 于是变成普通消息 —— 面板上看着像引用了，实际没挂上（2026-11-30 用户报）。
         */
        if (seg.id) quoteId = String(seg.id);
        break;
      case 'face':
      case 'poke':
        break;
      case 'markdown':
      case 'button':
      case 'xml':
      case 'json':
        // 富文本结构没法直接转，取其中的纯文本部分，没有就跳过
        if (typeof seg.data === 'string') text += seg.data;
        else if (seg.data?.content) text += String(seg.data.content);
        break;
      default:
        break;
    }
  }

  let sent = false;
  /** 发出去的官方消息 id：回执要带回去，兼容层拿它喂锅巴的实时缓冲（否则面板要刷新才见） */
  let sentId = '';

  /**
   * 用 `replyNow` 而不是 `reply`。
   *
   * 宿主的 `msg.reply()` **不发消息**，只把内容压进 `replyBuf`，等「这一轮消息处理
   * 结束」由 `flushReplies()` 统一发（`src/message.js:716`）。而兼容层的事件是
   * fire-and-forget：worker 里 `deal()` 不被 await，`done` 立刻上抛 → 父进程
   * `dispatch` resolve → 框架执行 flush。插件慢一点（锅巴 getHelp 200ms+）才回的内容
   * 就进了**已经 flush 过**的缓冲区，永远发不出去 —— 现象就是「指令显示完成、
   * 一条消息都没有」（2026-11-30 实测，`[worker] 回复上抛` 之后没有任何 `[outbound]`）。
   *
   * `replyNow()` 是直接 `send`，不参与合并。兼容层本来就一条回复一条消息，
   * 不需要和其它插件拼在一起。
   */
  const sendText = typeof m.replyNow === 'function'
    ? (text) => m.replyNow(text)
    : (text) => m.reply(text);

  /**
   * 带引用发。宿主的 `replyQuote(text, { refIdx })` 会拼成官方的
   * `message_reference: { message_id }` —— 这是 QQ 官方唯一能挂引用的字段。
   * 老宿主没有这个方法时退回普通发送，至少消息不丢。
   */
  const sendQuoted = (quoteRef) => (body) => (typeof m.replyQuote === 'function'
    ? m.replyQuote(body, { refIdx: quoteRef })
    : sendText(body));

  const body = text.trim();
  /**
   * 有 at 就走 markdown —— 这是唯一能让 @ 真正生效的通道。
   *
   * `replyMarkdown` 自己会在「服务端 4xx」时降级成纯文本，所以这里不用再
   * 兜一层；只在 markdown 这条路整个不可用（老宿主没有这个方法）时才退回 `m.reply`。
   */
  if (hasAt && typeof m.replyMarkdown === 'function') {
    try {
      const r = await m.replyMarkdown({ content: mdText.trim() });
      sent = r !== null && r !== undefined;
      /**
       * markdown 也是官方消息，同样有 msg_id。以前这里只判「发出去了」不取 id，
       * 于是带 @ 的回复回执写死 `'sent'` —— 喂给锅巴的那条没有 messageId，
       * 面板上就和历史那份对不上号（同一条显示两遍），点它还提示没法复读。
       */
      if (sent) sentId = r?.id ?? (typeof r === 'string' ? r : '');
    } catch (err) {
      log?.warn?.(`[yunzai-compat] markdown 发送失败，退纯文本：${err?.message ?? err}`);
    }
  }
  if (!sent && body) {
    try {
      const r = await (quoteId ? sendQuoted(quoteId) : sendText)(body);
      sent = true;
      sentId = r?.id ?? (typeof r === 'string' ? r : '');
      /** `reply()` 会自动置位，`replyNow()` 不会 —— 补上，内核据此判断「有人管这条消息」 */
      m.replied = true;
    } catch (err) {
      log?.warn?.(`[yunzai-compat] 文本发送失败：${err?.message ?? err}`);
    }
  }

  for (const item of media) {
    try {
      let r = null;
      if (item.kind === 'image') {
        const src = resolveImage(item.src);
        if (!src) continue;
        if (src.buffer && typeof m.replyImageBuffer === 'function') {
          r = await m.replyImageBuffer(src.buffer);
        } else if (src.path && typeof m.replyImage === 'function') {
          r = await m.replyImage(src.path, { local: true });
        } else if (src.url && typeof m.replyImage === 'function') {
          r = await m.replyImage(src.url);
        } else {
          continue;
        }
      } else if (item.kind === 'voice' && typeof m.replyVoice === 'function') {
        const src = resolveImage(item.src);
        if (src?.path) r = await m.replyVoice(src.path, { local: true });
        else if (src?.url) r = await m.replyVoice(src.url);
        else continue;
      } else if (item.kind === 'video' && typeof m.replyVideo === 'function') {
        const src = resolveImage(item.src);
        if (src?.path) r = await m.replyVideo(src.path, { local: true });
        else if (src?.url) r = await m.replyVideo(src.url);
        else continue;
      } else if (item.kind === 'file' && typeof m.replyFile === 'function') {
        const src = resolveImage(item.src);
        if (src?.path) r = await m.replyFile(src.path, { local: true });
        else if (src?.url) r = await m.replyFile(src.url);
        else continue;
      } else {
        continue;
      }
      sent = true;
      if (!sentId && r?.id) sentId = String(r.id);
    } catch (err) {
      log?.warn?.(`[yunzai-compat] ${item.kind} 发送失败：${err?.message ?? err}`);
    }
  }

  /**
   * 返回官方消息 id（拿不到时给 `'sent'`），失败返回空串。
   *
   * 上层不只拿它判真假，还要把它回传给 worker：兼容层用这个 id 伪造一条
   * 「自己发的」消息喂给锅巴的实时缓冲，不然面板要刷新才看得到机器人的回复。
   */
  return sent ? (sentId || 'sent') : '';
}

/** roost 的消息对象 → bridge.dispatch 需要的上下文 */
export function toDispatchContext(m) {
  const isGroup = m.kind === 'group' || m.kind === 'guild';
  return {
    /**
     * roost 原始消息（精简成可 JSON 序列化的一份）。
     *
     * 锅巴 QQBot 档的「查看 rawMsg / rawEvent」从事件的 `raw` 字段取原文：
     * `#parseUpload` 会 JSON.parse 它，`#rawText` 再美化输出。我们以前不带这个字段，
     * 菜单点开只能看到化简后的事件对象 —— 那不是 roost 的原文。带上之后这两档
     * 显示的就是 roost 自己收到 / 发出的那条消息（2026-11-30 主人要求）。
     */
    raw: JSON.stringify({
      id: m.id ?? '',
      traceId: m.traceId ?? '',
      source: m.source ?? '',
      kind: m.kind ?? '',
      event: m.event ?? '',
      chatId: m.chatId ?? '',
      groupId: m.groupId ?? '',
      userId: m.userId ?? '',
      userOpenid: m.userOpenid ?? '',
      userName: m.userName ?? '',
      userCard: m.userCard ?? '',
      mentioned: Boolean(m.mentioned || m.addressed),
      content: String(m.content ?? ''),
    }),
    type: isGroup ? 'group' : 'private',
    selfId: String(m.selfId ?? m.botId ?? '10000'),
    userId: String(m.userId ?? ''),
    groupId: isGroup ? String(m.groupId ?? m.chatId ?? '') : undefined,
    groupName: m.groupName ?? undefined,
    nickname: m.userName || String(m.userId ?? ''),
    messageId: String(m.id ?? ''),
    atBot: m.mentioned ?? m.addressed ?? true,
    message: [{ type: 'text', text: String(m.content ?? '') }],
    /**
     * QQ号 / 群号（面板绑过才有）。主动推送要的是 openid，靠这两个值
     * 才能把 Yunzai 手里的 `group_id: 123456` 换算过去；顺手也让
     * `chat-map.mjs` 记一份「见过的会话」。
     */
    uin: String(m.uin ?? ''),
    groupUin: String(m.groupUin ?? ''),
    userOpenid: String(m.userOpenid ?? ''),
  };
}
