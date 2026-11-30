/**
 * 父子进程之间的消息段编解码。
 *
 * 子进程（worker）里 cwd 就是 runtime，所以插件给的相对路径在那里解析是对的；
 * 一旦跨过 IPC 到父进程，父进程的 cwd 是宿主根，同一个相对路径就指向别处了。
 * 所以编码阶段就把相对路径拍成绝对路径 —— 这是「进程隔离」相对 chdir 的核心收益。
 *
 * 传输用默认的 JSON 序列化（`child_process.fork` 不带 `serialization: 'advanced'`），
 * 所以 Buffer 必须转 base64，不能指望结构化克隆。
 *
 * 段形状沿用 oicq：`{ type, file|text|qq|name }`，解码后可以直接喂给
 * `segment-out.mjs` 的 `sendToRoost()`，那边不用改。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 编码后的文件引用：三选一 */
// { b64: string } | { path: string } | { url: string }

function encodeFile(file) {
  if (Buffer.isBuffer(file)) return { b64: file.toString('base64') };
  if (file instanceof Uint8Array) return { b64: Buffer.from(file).toString('base64') };
  if (typeof file !== 'string' || !file) return null;

  if (file.startsWith('base64://')) return { b64: file.slice('base64://'.length) };
  if (file.startsWith('data:')) {
    const comma = file.indexOf(',');
    return comma === -1 ? null : { b64: file.slice(comma + 1) };
  }
  if (file.startsWith('file://')) {
    try {
      return { path: path.resolve(fileURLToPath(file)) };
    }
    catch {
      return null;
    }
  }
  if (/^https?:\/\//i.test(file)) return { url: file };
  // 相对路径按 worker 的 cwd（runtime 根）解析，这正是要固定下来的那一步
  return { path: path.resolve(file) };
}

function encodeOne(seg) {
  const out = [];
  pushOne(seg, out);
  return out;
}

/**
 * 把一个段推进 `out`，末尾返回 `out`。
 *
 * 之所以不是一个段对一个段：合并转发（`type: 'node'`）里可能包着任意多条消息，
 * 摊平之后条数就变了。以前这里只认单体段，锅巴的 `#锅巴登陆` 回复是
 * `makeForwardMsg()` 生成的 node，整条被丢空 → 用户看到「指令完成了但没消息」
 * （2026-11-30 实测，日志停在 `[完成925]`）。
 */
function pushOne(seg, out) {
  if (seg === null || seg === undefined || seg === false) return out;
  /** 节点里的 `message` 也可能是段数组，`pushOne` 自己就得会展开 */
  if (Array.isArray(seg)) {
    for (const item of seg.flat(3)) pushOne(item, out);
    return out;
  }
  if (typeof seg === 'string') {
    if (seg) out.push({ type: 'text', text: seg });
    return out;
  }
  if (Buffer.isBuffer(seg)) {
    out.push({ type: 'image', file: encodeFile(seg) });
    return out;
  }
  if (typeof seg !== 'object') {
    out.push({ type: 'text', text: String(seg) });
    return out;
  }

  switch (seg.type) {
    case 'text':
      if (seg.text !== undefined && seg.text !== null && seg.text !== '') {
        out.push({ type: 'text', text: String(seg.text) });
      }
      return out;
    case 'at':
      out.push({ type: 'at', qq: String(seg.qq ?? ''), name: seg.name ?? '' });
      return out;
    /**
     * 引用回复。**不能丢**：以前落进 default 分支被静默吃掉，插件的
     * `e.reply(msg, true)` 就变成了普通消息（2026-11-30 用户报「引用没有挂上」）。
     * 只带消息 id，文本/图片照常跟在后面发。
     */
    case 'reply': {
      const id = String(seg.id ?? seg.message_id ?? seg.msgId ?? '').trim();
      if (id) out.push({ type: 'reply', id });
      return out;
    }
    case 'image':
    case 'record':
    case 'video':
    case 'file': {
      const file = encodeFile(seg.file);
      if (file) out.push({ type: seg.type, file, name: seg.name ?? '' });
      return out;
    }
    /**
     * 合并转发：roost 的官方接口没有这个结构，只能摊成普通消息。
     *
     * 节点形状是 `{ user_id, nickname, message }`，`message` 本身可能是字符串、
     * 段数组甚至另一个 node（TRSS 的 `makeForwardArray` 会嵌套）。所以递归下去，
     * 每个节点前补一行 `[昵称]` —— 多段转发里最要紧的就是「谁说的」。
     */
    case 'node':
    case 'forward': {
      const nodes = Array.isArray(seg.data)
        ? seg.data
        : (seg.data ? [seg.data] : (Array.isArray(seg.message) ? seg.message : []));
      for (const n of nodes) {
        const inner = [];
        pushOne(n?.message ?? n, inner);
        if (!inner.length) continue;
        /**
         * 每个节点都标昵称：转发摊成一条消息后，段与段之间只靠这个前缀区分
         * 「谁说的」。重复几次 `[昵称]` 换来的是能读，值。
         */
        const nick = String(n?.nickname ?? n?.name ?? '').trim();
        if (nick) {
          const head = inner.find((i) => i.type === 'text');
          if (head) head.text = `[${nick}]\n${head.text}`;
          else inner.unshift({ type: 'text', text: `[${nick}]` });
        }
        out.push(...inner);
      }
      return out;
    }
    default:
      /*
       * markdown / button / json / xml / share / poke 等结构段没法逐字段搬运，
       * 把纯文本部分摘出来就够（和 `segment-out.mjs` 原来的降级口径一致）。
       */
      if (typeof seg.data === 'string') out.push({ type: 'text', text: seg.data });
      else if (seg.data?.content) out.push({ type: 'text', text: String(seg.data.content) });
      return out;
  }
}

/**
 * 插件回复 → 可 JSON 传输的段数组。
 *
 * 入参和 `e.reply()` 收到的东西一致：字符串、Buffer、段对象、或者嵌套数组。
 */
export function encodeSegments(msg) {
  if (msg === null || msg === undefined || msg === false) return [];
  if (typeof msg === 'string') return msg ? [{ type: 'text', text: msg }] : [];
  if (Buffer.isBuffer(msg)) return [{ type: 'image', file: encodeFile(msg) }];

  const list = Array.isArray(msg) ? msg.flat(3) : [msg];
  const out = [];
  for (const item of list) pushOne(item, out);
  return out;
}

/** 解码回 oicq 段，给父进程的 `sendToRoost()` 用 */
export function decodeSegments(contents) {
  if (!Array.isArray(contents)) return [];
  const out = [];
  for (const c of contents) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text') {
      if (c.text) out.push({ type: 'text', text: String(c.text) });
      continue;
    }
    if (c.type === 'at') {
      out.push({ type: 'at', qq: c.qq, name: c.name });
      continue;
    }
    if (c.type === 'reply') {
      if (c.id) out.push({ type: 'reply', id: String(c.id) });
      continue;
    }
    if (!c.file) continue;
    let file;
    if (c.file.b64 !== undefined) file = Buffer.from(c.file.b64, 'base64');
    else if (c.file.path) file = c.file.path;
    else if (c.file.url) file = c.file.url;
    else continue;
    out.push({ type: c.type, file, name: c.name });
  }
  return out;
}
