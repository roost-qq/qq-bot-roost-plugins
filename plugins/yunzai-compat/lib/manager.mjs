/**
 * Yunzai 子进程管理器（父进程侧）。
 *
 * 宿主是 roost，cwd 是宿主根；Yunzai 插件要求 cwd 是 Yunzai 根。两者不可能同时成立，
 * 所以把 Yunzai 整个搬到 `fork()` 出来的子进程里 —— **子进程的 cwd 直接设成 runtime**，
 * 插件无论什么时候读相对路径都是对的（这是 `alemonjs-load-yunzai` 验证过的路子）。
 *
 * 父进程只做四件事：
 *   1. 目录准备（迁移 / 修 file: 链接），必须在 fork 之前；
 *   2. 把一条 roost 消息编码成事件下发，串行执行（TRSS 共享一个 Puppeteer，不适合并发）；
 *   3. 把子进程上抛的段数组交给 `sendToRoost()` 真正发出去；
 *   4. 缓存插件清单 / 规则表 / 状态，供管理页同步读取。
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_ROOT,
  initPaths,
  pathsState,
  runtimeDir,
  sharedRoot,
  kvFile,
  migrateLegacyRuntime,
  migrateLegacyShared,
  repairModuleLinks,
  ensureCorePlugins,
} from './paths.mjs';
import { decodeSegments } from './ipc-codec.mjs';
import { recordGroup, recordUser, groupOpenidOf, userOpenidOf } from './chat-map.mjs';
import { atOpenid, atTag, shortId } from './at-openid.mjs';

export { PLUGIN_ROOT, initPaths, pathsState, runtimeDir };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(HERE, 'worker.mjs');

/** 单条事件的处理上限：插件出图慢，给足时间，但不要永远挂着 */
const EVENT_TIMEOUT = 90_000;
/** 崩溃后自动重启的次数与间隔 */
const MAX_RESTARTS = 3;
const RESTART_DELAY = 2_000;

let log = (...args) => console.log('[yunzai-compat]', ...args);

/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
/** @type {Promise<boolean> | null} */
let starting = null;
let ready = false;
let stopping = false;
let restarts = 0;
let lastError = '';
let readyAt = 0;

/** 首次启动的目录参数，reload 沿用 */
let lastOptions = {};

/** 子进程上报的快照 */
let snapshot = {
  cwd: '',
  plugins: [],
  rules: [],
  normalizers: { sr: null, zzz: null },
};

/** 在途事件：id → { ctx, resolve, timer } */
const pendingEvents = new Map();
let eventSeq = 0;

/**
 * 父进程 → 子进程的调用表（面板读配置 / 写配置）。
 *
 * 反方向的 `api` 通道是「子进程要宿主做事」，这里这条是「宿主问子进程要数据」：
 * 锅巴表单必须**在子进程里**读 —— `guoba.support.js` 用 `#miao` 这个
 * `package.json.imports` 别名，只有从 runtime 的模块图里 import 才解析得到；
 * 而且 `Cfg.set()` 写的是子进程里的内存配置，父进程读一份没有意义。
 */
const pendingCalls = new Map();
let callSeq = 0;

/** 串行队列：一条事件处理完再下一条 */
let queue = Promise.resolve();

/* ---------------- 子进程生命周期 ---------------- */

function resetSnapshot () {
  snapshot = { cwd: '', plugins: [], rules: [], normalizers: { sr: null, zzz: null } };
}

function toRegex (v) {
  if (!v) return null;
  if (v instanceof RegExp) return v;
  if (typeof v === 'string') {
    const m = /^\/([\s\S]*)\/([a-z]*)$/.exec(v);
    if (m) {
      try {
        return new RegExp(m[1], m[2]);
      }
      catch {
        return null;
      }
    }
    try {
      return new RegExp(v);
    }
    catch {
      return null;
    }
  }
  if (v.pattern) {
    try {
      return new RegExp(v.pattern, v.flags ?? '');
    }
    catch {
      return null;
    }
  }
  return null;
}

function handleMessage (msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ready') {
    ready = true;
    readyAt = Date.now();
    lastError = '';
    restarts = 0;
    snapshot = {
      cwd: msg.cwd ?? runtimeDir(),
      plugins: Array.isArray(msg.plugins) ? msg.plugins : [],
      rules: Array.isArray(msg.rules) ? msg.rules : [],
      normalizers: {
        sr: toRegex(msg.normalizers?.sr),
        zzz: toRegex(msg.normalizers?.zzz),
      },
    };
    log(`TRSS 运行时就绪：${snapshot.plugins.length} 个插件 / ${snapshot.rules.length} 条规则`);
    return;
  }

  if (msg.type === 'reply') {
    const ev = pendingEvents.get(msg.id);
    const segments = decodeSegments(msg.contents);
    let ok = false;
    /** 官方消息 id：回执带给 worker，它要拿这个 id 伪造「自己发的」那条喂给锅巴 */
    let sentId = '';
    (async () => {
      try {
        if (!ev?.ctx?.reply) {
          log(`收到无主回复（事件 ${msg.id} 已结束），丢弃 ${segments.length} 段`);
          return;
        }
        const r = await ev.ctx.reply(segments);
        ok = Boolean(r);
        sentId = typeof r === 'string' ? r : '';
        /**
         * `sendToRoost` 拿不到官方 id 时会回 `'sent'` 占位，这里归一成空再回传。
         * 让它流到 worker 喂锅巴，面板会留下一条没有 id 的消息 —— 和历史那份
         * 去重不掉（显示两遍），点它还提示没法复读。worker 侧另有一道过滤兜底，
         * 两层都留着：这里管「正常链路不带占位」，那边管「别处泄漏也不落库」。
         */
        if (sentId === 'sent' || sentId === 'ok') sentId = '';
        /**
         * `false` 说明宿主那边没发出去（没有发送通道、网关拒收…）。以前这种失败
         * 只体现在子进程的 `replied: false` 上，控制台一片安静，用户只能看到
         * 「指令完成了但没消息」。把原因写出来，排查才有起点。
         */
        if (!ok) log(`回复未发出（事件 ${msg.id}，${segments.length} 段）`);
      } catch (err) {
        log(`回复转发失败：${err?.message ?? err}`);
      } finally {
        /** 回执只带官方 id；'sent' 占位已在上面归一成空，拿不到就留空 */
        child?.send({ type: 'reply_result', replyId: msg.replyId, ok, messageId: ok ? sentId : '' });
      }
    })();
    return;
  }

  if (msg.type === 'done') {
    const ev = pendingEvents.get(msg.id);
    if (!ev || ev.finished) return;
    clearTimeout(ev.timer);
    ev.finished = true;
    ev.resolve(msg.replied);
    /*
     * 回复可能晚于 `deal()` 返回：扫码登录、定时提醒这类插件会先返回再发消息。
     * 立刻删掉上下文的话，后续 reply 会被当成「无主回复」丢弃，所以保留一段时间
     * （60 秒足够覆盖常见长尾，又不会让 pendingEvents 无限增长）。
     */
    ev.timer = setTimeout(() => pendingEvents.delete(msg.id), 60_000);
    return;
  }

  if (msg.type === 'fault') {
    lastError = msg.message ?? '插件执行异常';
    log(`插件执行异常：${lastError}`);
    const ev = pendingEvents.get(msg.id);
    if (ev && !ev.finished) {
      clearTimeout(ev.timer);
      ev.finished = true;
      /*
       * worker 已经明确报失败了，必须立刻放行串行队列 —— 否则这条要等
       * EVENT_TIMEOUT（90s）自然超时，期间所有机器人的所有消息全排队。
       * 但事件上下文不立刻删：抛错前可能已经 e.reply 过，那些 reply 帧排在
       * fault 前面、异步转发还没落地，删早了会被当成无主回复丢掉。
       * 和 done 一样留 60s 收尾。
       */
      ev.resolve(false);
      ev.timer = setTimeout(() => pendingEvents.delete(msg.id), 60_000);
    }
    return;
  }

  /**
   * 子进程主动送上来的诊断日志。
   *
   * 子进程的 `console.log` 只到启动它的控制台，宿主在后台跑时等于没有 ——
   * 「回复被吞」「指令完成但没消息」这类问题必须能从 `bot.log` 里翻到。
   */
  if (msg.type === 'log') {
    log(`[worker] ${msg.text}`);
    return;
  }

  if (msg.type === 'api') {
    handleApi(msg.reqId, msg.action, msg.params ?? {});
    return;
  }

  if (msg.type === 'call_result') {
    const p = pendingCalls.get(msg.reqId);
    if (!p) return;
    clearTimeout(p.timer);
    pendingCalls.delete(msg.reqId);
    p.resolve(msg.ok ? { ok: true, data: msg.data ?? null } : { ok: false, error: msg.error || '子进程未返回结果' });
    return;
  }

  if (msg.type === 'boot_error') {
    lastError = msg.message ?? '启动失败';
    log(`子进程启动失败：${msg.message}`);
  }
}

/** 宿主注入的主动推送（`ctx.push`）与身份换算（`ctx.identity`） */
let pushFn = null;
/** 宿主 `ctx.api`：引用发送走它（`api.sendGroup/sendC2C` 支持 messageReference） */
let apiRef = null;
let identityRef = null;
/** 宿主账本（只读）：`history()` 用于回放历史消息 */
let ledgerRef = null;

/** 看起来是 openid 而不是 QQ 号：数字短号才是号码 */
function looksLikeUin (v) {
  return /^\d{4,14}$/.test(String(v ?? ''));
}

/**
 * 把 Yunzai 给的目标（QQ号 / 群号）换成 roost 要的 openid。
 *
 * 三级，按「确定性」排序：
 *   ① **面板里的绑定**（`ctx.identity`）—— 用户显式指过「这个群号就是那个 openid」，
 *      连没聊过天的群也能推，这是它存在的意义；
 *   ② **见过的会话**（`chat-map.json`）—— 它给本机器人发过消息，openid 一定有效；
 *   ③ 都不是 → **明说原因**。定时推送失败时用户最想知道的就是「为什么这个群发不出去」。
 */
export function resolveTarget (params, deps = {}) {
  const { group_id: groupId, user_id: userId } = params ?? {};
  const idStore = deps.identity ?? identityRef;
  const gLookup = deps.groupOpenidOf ?? groupOpenidOf;
  const uLookup = deps.userOpenidOf ?? userOpenidOf;

  if (groupId != null && String(groupId).trim() !== '') {
    const key = String(groupId).trim();
    if (!looksLikeUin(key)) return { kind: 'group', openid: key };
    const openid = idStore?.groupOpenidOf?.(key) || gLookup(key) || '';
    if (openid) return { kind: 'group', openid };
    return {
      /**
       * 措辞要给出**下一步**，不能只说「没有」。
       *
       * 以前这里写「让它发一条消息」，是错的：官方接口只给 openid 不给群号，
       * 消息发一万条也换不出号码（2026-11-30 真机验证）。正确路径是
       * 「群先发过消息 → 面板出现这个 openid → 填群号绑定」。
       */
      error: `群 ${key} 还没配 openid。先让这个群发一条消息，再到面板「Yunzai 插件 → 主动推送对象」里给它填上群号 ${key} 完成配对`,
    };
  }
  if (userId != null && String(userId).trim() !== '') {
    const key = String(userId).trim();
    if (!looksLikeUin(key)) return { kind: 'c2c', openid: key };
    const openid = idStore?.openidOf?.(key) || uLookup(key) || '';
    if (openid) return { kind: 'c2c', openid };
    return {
      error: `QQ ${key} 还没配 openid。先让它私聊一句本机器人（消息里带 openid），再到面板「Yunzai 插件 → 主动推送对象」里填上号码 ${key} 完成配对`,
    };
  }
  return { error: '缺少目标：group_id（群）或 user_id（好友）' };
}

/**
 * 子进程要的「主动发消息」能力。
 *
 * 以前这里只放行「目标就是当前事件会话」的情况，其余直接失败 —— 因为当时以为
 * roost 没有主动投递入口。实际宿主**早就有** `ctx.push(chatId, ...)`，
 * 缺的只是「QQ号/群号 → openid」这一步换算，以及富媒体的发送能力（`ctx.push`
 * 现已支持段数组）。所以现在是真的发出去。
 */
function handleApi (reqId, action, params) {
  const finish = (ok, data, error) => {
    try {
      child?.send({ type: 'api_response', reqId, ok, data, error });
    } catch { /* 子进程已经没了，回执发不出去也没关系 */ }
  };

  if (action !== 'sendMsg' && action !== 'sendFile' && action !== 'history') {
    return finish(false, null, `不支持的能力：${action}`);
  }

  /**
   * 历史消息：给锅巴「消息记录」页用。
   *
   * QQ 官方**没有拉历史消息的接口**，锅巴看到适配器没 `getChatHistory` 就会提示
   * 「不支持拉取历史消息」。宿主账本里其实有——`ctx.ledger.history()` 连 `payload`
   * 一起给，图片/语音都能还原（和 OneBot 兼容层用的是同一份能力）。
   */
  if (action === 'history') {
    const target = resolveTarget(params ?? {});
    if (target.error) return finish(false, null, target.error);
    if (typeof ledgerRef?.history !== 'function') {
      return finish(false, null, '宿主账本未开启：面板 → 设置里打开「消息记录」后才有历史');
    }
    try {
      const rows = ledgerRef.history({
        chatId: target.openid,
        limit: Number(params?.count) || 20,
        ...(Number(params?.seq) > 0 ? { beforeSeq: Number(params.seq) } : {}),
      });
      return finish(true, historyToOicq(rows, target.kind, lastOptions.selfId, (idx) => {
        try {
          return String(ledgerRef?.byMsgIdx?.(idx)?.msgId ?? '').trim();
        } catch { return ''; }
      }), null);
    } catch (err) {
      return finish(false, null, `读账本失败：${err?.message ?? err}`);
    }
  }

  if (typeof pushFn !== 'function') {
    return finish(false, null, '宿主没有提供主动发送能力（ctx.push）');
  }

  const target = resolveTarget(params ?? {});
  if (target.error) return finish(false, null, target.error);

  const segments = toPushSegments(params?.contents);
  if (!segments.length) return finish(false, null, '没有可发送的内容');

  /**
   * 引用回复：`ctx.push` 不带 messageReference，只能走 `ctx.api.sendGroup/sendC2C`。
   * 这是和「指令回复」（sendToRoost → replyQuote）完全不同的另一条路——
   * 锅巴面板点「回复」发出来的消息走这里（2026-11-30 16:50 实测 reply 段被丢）。
   */
  const quoted = pushQuoteOf(params?.contents);
  const sendApi = quoted && apiRef
    ? (target.kind === 'c2c' ? apiRef.sendC2C : apiRef.sendGroup)
    : null;
  if (sendApi && typeof sendApi === 'function') {
    (async () => {
      try {
        let ref = quoted;
        if (typeof ledgerRef?.history === 'function') {
          try {
            const rows = ledgerRef.history({ chatId: target.openid, limit: 100 });
            ref = resolveQuoteRef(quoted, rows);
          } catch { /* 查不到就原样发，总比不发强 */ }
        }
        /** 文本 / markdown 都在段数组的第一个；媒体段 api 这条路不收，退回 push */
        const head = segments[0];
        if (typeof head !== 'string' && head?.type !== 'markdown' && head?.type !== 'text') {
          return finish(false, null, '引用的消息带媒体段，暂不支持');
        }
        const content = typeof head === 'string' ? head : String(head.text ?? '');
        const r = await sendApi.call(apiRef, target.openid, {
          content,
          messageReference: { message_id: ref },
        });
        finish(true, messageIdOf(r));
      } catch (err) {
        finish(false, null, err?.message ?? String(err));
      }
    })();
    return;
  }

  (async () => {
    try {
      const r = await pushFn(target.openid, segments, { kind: target.kind });
      const first = Array.isArray(r) ? r[0] : r;
      finish(true, messageIdOf(first));
    } catch (err) {
      finish(false, null, err?.message ?? String(err));
    }
  })();
}

/**
 * 账本行 → oicq 风格的消息数组（`getChatHistory` 的返回形状）。
 *
 * 和 OneBot 兼容层的 `historyOf()` 同一份口径，只是这里输出 oicq 段
 * （`{type:'text', text}`）而不是 OneBot 的 `{type, data}` —— 锅巴拿到之后交给
 * TRSS 的 `normalizeMsg()` 处理，它吃 oicq 段。
 *
 * 四个坑（都是 2026-11-30 用户报出来才补的）：
 *   · **`message_id` 要用官方 msg_id**。锅巴拿它去重（`#index`），给账本 UUID 会
 *     和实时那份对不上号，同一条显示两遍；
 *   · **出站行没有 `user_id`**（是我们发的），要补成机器人自己，否则显示成对方说的；
 *   · **@ 不在 `content` 里**。清洗后的 `content` 已经把 `<@openid>` 摘掉了，但
 *     `payload.content` 还留着原始标记 —— 用它才能把 at 段放回正确位置；
 *   · **引用要靠 reply 段**。前端 `msgReply(id)` 是拿 `messageId` 在当前列表里找，
 *     所以 id 必须是**被引用那条的 msg_id**（`replyTo`，或按 `refMsgIdx` ↔ `msgIdx`
 *     在这一批里反查），给 `REFIDX_...` 只会显示成「引用」两个字。
 */
export function historyToOicq (rows, kind = 'group', selfId = '', lookupMsgIdx = null) {
  const list = Array.isArray(rows) ? rows : [];
  const self = String(selfId ?? '');

  /** `msg_idx` → 官方 msg_id：引用段要填被引用那条的 msg_id，前端才找得到 */
  const idByMsgIdx = new Map();
  for (const r of list) {
    const idx = String(r?.msgIdx ?? '').trim();
    const mid = String(r?.msgId ?? '').trim();
    if (idx && mid) idByMsgIdx.set(idx, mid);
  }

  return list.map((r) => {
    const p = r?.payload && typeof r.payload === 'object' ? r.payload : {};
    const segs = [];

    /** ① 引用段：位置在正文之前，和真实消息的段顺序一致 */
    const refIdx = String(r?.refMsgIdx ?? '').trim();
    /** 当前批次没命中就问账本全库 —— 被引用的那条经常更早（实测 20 条里 9 条） */
    const replyId = String(
      r?.replyTo || idByMsgIdx.get(refIdx)
      || (refIdx && typeof lookupMsgIdx === 'function' ? lookupMsgIdx(refIdx) : '') || '',
    ).trim();
    if (replyId) segs.push({ type: 'reply', id: replyId });

    /** ② 正文 + @。`payload.content` 里是 `<@openid>` 标记，位置是准的 */
    const mentions = Array.isArray(p.mentions) ? p.mentions : [];
    const nameOf = (openid) => {
      const hit = mentions.find((x) => String(x?.id ?? x?.member_openid ?? '') === openid);
      return String(hit?.member_nickname || hit?.username || '').trim();
    };
    const raw = typeof p.content === 'string' ? p.content : '';
    const hasAtMark = /<@[^>\s]{8,64}>/.test(raw);
    const src = (hasAtMark ? raw : '') || String(r?.content ?? '');
    if (hasAtMark) {
      const re = /<@([^>\s]{8,64})>/g;
      let last = 0;
      let m = re.exec(src);
      while (m) {
        const before = src.slice(last, m.index);
        if (before) segs.push({ type: 'text', text: before });
        segs.push({ type: 'at', qq: m[1], name: nameOf(m[1]) });
        last = m.index + m[0].length;
        m = re.exec(src);
      }
      const tail = src.slice(last);
      if (tail) segs.push({ type: 'text', text: tail });
    } else if (src) {
      segs.push({ type: 'text', text: src });
    }

    /** ③ 图片 / 语音 / 视频 / 文件 */
    for (const a of Array.isArray(p.attachments) ? p.attachments : []) {
      const ct = String(a?.content_type ?? '');
      if (ct.startsWith('image/')) segs.push({ type: 'image', file: a.url, url: a.url });
      else if (ct === 'voice') segs.push({ type: 'record', file: a.voice_wav_url || a.url });
      else if (ct.startsWith('video/')) segs.push({ type: 'video', file: a.url });
      else if (ct === 'file') segs.push({ type: 'file', file: a.url, name: a.filename });
    }

    const author = p.author && typeof p.author === 'object' ? p.author : null;
    const nick = String(author?.username ?? '').trim();
    /** 老账本没有 `member_nickname`，那时 `user_name` 存的就是显示名，别一律当空名片 */
    const hasMemberNick = Boolean(author) && Object.hasOwn(author, 'member_nickname');
    const card = hasMemberNick
      ? String(author.member_nickname ?? '').trim()
      : String(r?.userName ?? '').trim();

    const userId = String(r?.userId ?? '').trim() || self;
    return {
      /**
       * **优先用官方 msg_id**：锅巴的消息页拿 `messageId` 去重（`#index`），
       * 历史给账本 UUID 的话，同一条会跟实时那份对不上号，页面显示两遍
       * （2026-11-30 用户报）。老账本没有 msg_id 时才退回 UUID。
       */
      message_id: String(r?.msgId || r?.id || ''),
      message_seq: r?.seq,
      time: Math.floor((Number(r?.at) || Date.now()) / 1000),
      user_id: userId,
      ...(kind === 'group' ? { group_id: String(r?.chatId ?? '') } : {}),
      sender: {
        user_id: userId,
        nickname: nick || card || String(r?.userName ?? ''),
        card,
      },
      message: segs,
      raw_message: r?.content ?? '',
    };
  });
}

/**
 * IPC 里带过来的段（已经由 worker 编码：Buffer → base64、相对路径 → 绝对）
 * → `ctx.push` 的段数组。
 *
 * **at 走 markdown**：官方纯文本没有 at 结构，只有 markdown 里有
 * `<qqbot-at-user id="…" />`。所以只要消息含 at，文本部分就整段变成
 * `{ type: 'markdown', text }`（`push-rich` 会按 `msg_type=2` 发）。
 * 换不出 openid 的 at 降级成 `@昵称` / `@前8位`，不甩整串 openid。
 */
export function toPushSegments (contents) {
  if (!Array.isArray(contents) || !contents.length) return [];
  const decoded = decodeSegments(contents);
  const out = [];
  let text = '';
  let mdText = '';
  let hasAt = false;
  for (const seg of decoded) {
    if (seg.type === 'text') {
      text += seg.text ?? '';
      mdText += seg.text ?? '';
      continue;
    }
    if (seg.type === 'at') {
      const openid = atOpenid(seg.qq, { openidOf: userOpenidOf });
      const label = seg.name || shortId(seg.qq);
      text += `@${label} `;
      if (openid) {
        mdText += atTag(openid);
        hasAt = true;
      } else {
        mdText += `@${label}`;
      }
      continue;
    }
    /**
     * 引用段不进 `ctx.push` 的段数组——它要变成 `messageReference` 走 api。
     * 由 `pushQuoteOf()` 单独摘出来（见下），这里只跳过，不再打「丢弃」日志
     * （16:50 那条 `主动推送丢弃不支持的段：reply` 就是它，看着像 bug 其实有分支处理）。
     */
    if (seg.type === 'reply') continue;
    const type = seg.type === 'record' ? 'voice' : seg.type;
    if (!['image', 'video', 'voice', 'file'].includes(type)) {
      log(`主动推送丢弃不支持的段：${seg.type}`);
      continue;
    }
    out.push({ type, file: seg.file, name: seg.name });
  }
  /** markdown 与纯文本互斥，有 at 就整段走 markdown（见函数头注释） */
  if (hasAt) out.unshift({ type: 'markdown', text: mdText.trim() });
  else if (text) out.unshift(text);
  return out;
}

/**
 * 发送结果 → 锅巴要的形状。
 *
 * 锅巴 `#sendMsg` 读 `res.message_id` 当本地回显的 id（`ChatService.js:2046`）；
 * 我们以前回的是裸字符串，锅巴拿到 `undefined` → 回显那条没有 messageId，
 * 而后来的账本回放那条有官方 msg_id，两者对不上号 → **同一条显示两遍**
 * （2026-11-30 主人实测）。这里统一成 `{message_id}`，其余调用方只把结果当
 * 成功/失败用，不受影响。
 */
export function messageIdOf (r) {
  const id = String(r?.id ?? r?.msgId ?? r?.message_id ?? '').trim();
  return id ? { message_id: id } : { message_id: '' };
}

/**
 * 从 IPC 段里摘出引用 id（锅巴面板「回复」勾的那条）。
 *
 * 官方引用的 `message_id` 要的是 `REFIDX_xxx`（`msg_idx`），而锅巴传过来的
 * 是它自己的 messageId（官方 msg_id）。发送前用账本把 msg_id → msg_idx 反查
 * （见 `resolveQuoteRef`），所以这里先原样带出来。
 */
export function pushQuoteOf (contents) {
  if (!Array.isArray(contents)) return '';
  for (const seg of decodeSegments(contents)) {
    if (seg?.type === 'reply') {
      const id = String(seg.id ?? '').trim();
      if (id) return id;
    }
  }
  return '';
}

/**
 * 把锅巴的 messageId（官方 msg_id）换成官方引用要的 `msg_idx`。
 *
 * 账本 `history()` 里每条都带 `msgId` / `msgIdx`，面板引用的也是这个会话里
 * 最近的消息，翻最近一批就够。找不到时把原 id 交回去——锅巴自己有时塞的就是
 * REFIDX（历史回放那条），那种直接用。
 */
export function resolveQuoteRef (quotedId, rows = []) {
  const id = String(quotedId ?? '').trim();
  if (!id) return '';
  if (id.startsWith('REFIDX_')) return id;
  for (const r of rows) {
    if (String(r?.msgId ?? '') === id) {
      const ref = String(r?.msgIdx ?? '').trim();
      if (ref) return ref;
    }
  }
  return id;
}

/**
 * 机器人 appId —— 锅巴拼 openid 头像要用（`model/avatar.js` 的 `botAppId()`）。
 *
 * QQ 官方机器人的用户 / 群 id 是 openid，`q1.qlogo.cn` 那套按 QQ 号拼的地址取不到人，
 * 只能走 `https://q.qlogo.cn/qqapp/{appid}/{openid}/0`。兼容层的占位 bot 以前没带
 * appid，锅巴算出来是空串，前端就只显示首字兜底 —— 看起来像「头像不显示」。
 *
 * 配置在宿主根的 `config/bots/<botId>.json`（当前实例是 main.json），
 * 找不到就退回 `main.json`。读不到不报错：老框架 / 非官方机器人本来就没有 appid。
 */
function readAppId () {
  try {
    const home = pathsState().home;
    if (!home) return '';
    const files = [
      path.join(home, 'config', 'bots', `${lastOptions.selfId ?? 'main'}.json`),
      path.join(home, 'config', 'bots', 'main.json'),
      path.join(home, 'config', 'bot.json'),
    ];
    for (const f of files) {
      try {
        const o = JSON.parse(fs.readFileSync(f, 'utf8'));
        const v = String(o?.appId ?? o?.appid ?? '').trim();
        if (v) return v;
      } catch { /* 下一个 */ }
    }
  } catch { /* 宿主没有配置文件时算了 */ }
  return '';
}

function spawnWorker () {
  const opts = {
    cwd: runtimeDir(),
    env: {
      ...process.env,
      ROOST_YUNZAI_SELF_ID: String(lastOptions.selfId ?? '10000'),
      ROOST_YUNZAI_SELF_NAME: String(lastOptions.selfName ?? 'Roost'),
      ROOST_YUNZAI_APPID: readAppId(),
      ROOST_YUNZAI_KV: kvFile(),
      /**
       * 共享根：worker 要直接读 `chat-map.json`（好友/群数量）和
       * `guoba-master.json`（锅巴的主人 QQ 号）。
       *
       * 为什么不走 IPC 要：这两份数据都是**磁盘上的事实**，读文件比加一套
       * 「父进程推送 + 子进程缓存」简单得多，且不会因为父进程忙而滞后。
       */
      ROOST_YUNZAI_SHARED: sharedRoot(),
    },
    // `--inspect` 之类带端口的参数不能继承，否则子进程调试端口冲突
    execArgv: process.execArgv.filter((a) => !/^--inspect/.test(a)),
    silent: false,
  };

  const cp = fork(WORKER_PATH, [], opts);
  cp.on('message', handleMessage);
  cp.on('error', (err) => {
    lastError = err?.message ?? String(err);
    log(`子进程错误：${lastError}`);
  });
  cp.on('exit', (code, signal) => {
    const wasReady = ready;
    ready = false;
    // 在途事件全部放行，避免宿主一直等
    for (const [id, ev] of pendingEvents) {
      clearTimeout(ev.timer);
      ev.resolve(false);
      pendingEvents.delete(id);
    }
    // 面板的调用也一样：子进程没了就立刻回「运行时已停止」，别让页面转圈 30 秒
    for (const [id, p] of pendingCalls) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: '运行时已停止（子进程退出）' });
      pendingCalls.delete(id);
    }
    // 主动停掉的那个进程退出不算崩溃，别触发自动重启
    if (stopping || cp.__ycStopping) return;

    lastError = `子进程退出（code=${code}, signal=${signal}）`;
    log(lastError);
    if (!wasReady && restarts === 0) return;

    if (restarts < MAX_RESTARTS) {
      restarts++;
      log(`${RESTART_DELAY} ms 后第 ${restarts} 次重启`);
      setTimeout(() => {
        if (stopping) return;
        try {
          child = spawnWorker();
        } catch (err) {
          lastError = err?.message ?? String(err);
          log(`重启失败：${lastError}`);
        }
      }, RESTART_DELAY);
    } else {
      log(`已连续重启 ${MAX_RESTARTS} 次，停止自动重启；请检查 /status 的 lastError`);
    }
  });

  return cp;
}

function stopWorker (timeout = 3000) {
  return new Promise((resolve) => {
    if (!child) return resolve();
    const cp = child;
    child = null;
    ready = false;
    cp.__ycStopping = true;

    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    cp.once('exit', done);
    try {
      cp.send({ type: 'shutdown' });
    } catch {
      /* 已经断了，直接 kill */
    }
    setTimeout(() => {
      try {
        if (cp.exitCode === null) cp.kill();
      } catch {
        /* 已退出 */
      }
      done();
    }, timeout);
  });
}

/* ---------------- 对外接口 ---------------- */

/**
 * 按「群号 / QQ号 / openid」发一条消息（面板「推送测试」与将来的命令用）。
 *
 * 不抛异常：换算失败、额度用完、离线都折成 `{ok:false, error}`，
 * 面板要的是能显示出来的原因，而不是一个 500。
 *
 * @param {string} target 群号 / QQ号 / openid
 * @param {any} content 文本或段数组
 * @param {{kind?:'group'|'c2c'}} [opts]
 */
export async function pushToTarget (target, content, { kind = 'group' } = {}) {
  if (typeof pushFn !== 'function') return { ok: false, error: '宿主没有提供主动发送能力（ctx.push）' };
  const hit = resolveTarget(kind === 'c2c' ? { user_id: target } : { group_id: target });
  if (hit.error) return { ok: false, error: hit.error };
  try {
    await pushFn(hit.openid, content, { kind: hit.kind });
    return { ok: true, kind: hit.kind, openid: hit.openid };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

export function isReady () {
  return ready;
}

/**
 * 启动运行时。可重复调用，只会真正初始化一次。
 *
 * @param {object} opts
 * @param {(…a:any[]) => void} [opts.logger]
 * @param {string|number} [opts.selfId]
 * @param {string} [opts.selfName]
 * @param {string} [opts.dataDir]   宿主 ctx.dataDir，按机器人的目录
 * @param {string} [opts.sharedDir] 宿主 ctx.sharedDir（框架 1.2.3+），共享运行时放这里
 * @param {string} [opts.home]      显式宿主根目录（测试用）
 * @param {Function} [opts.push]    宿主 `ctx.push.bind(ctx)`：主动投递（含富媒体）
 * @param {object} [opts.api]       宿主 `ctx.api`：引用回复走它（sendGroup/sendC2C 带 messageReference）
 * @param {object} [opts.identity]  宿主 `ctx.identity`：QQ号/群号 → openid 绑定
 * @param {object} [opts.ledger]    宿主 `ctx.ledger`（只读）：回放历史消息用
 */
export function startCompat ({ logger, selfId = '10000', selfName = 'Roost', dataDir = null, sharedDir = null, home = null, push = null, api = null, identity = null, ledger = null } = {}) {
  if (logger) log = logger;
  /**
   * 这三个要**在早退之前**存下来：`startCompat` 是幂等的，第二次调用会
   * 直接 `return starting`，但宿主热重载后传给我们的 push 是新闭包。
   */
  if (typeof push === 'function') pushFn = push;
  if (api && typeof api === 'object') apiRef = api;
  if (identity && typeof identity === 'object') identityRef = identity;
  if (ledger && typeof ledger === 'object') ledgerRef = ledger;

  if (starting) return starting;

  lastOptions = { ...lastOptions, selfId, selfName };
  if (dataDir) lastOptions.dataDir = dataDir;
  if (sharedDir) lastOptions.sharedDir = sharedDir;
  if (home) lastOptions.home = home;

  /*
   * 目录准备必须在 fork 之前：worker 的 cwd 就是 runtimeDir()，
   * 目录还没搬过来就 fork，子进程会直接 ENOENT 退出。
   */
  initPaths({ dataDir, sharedDir, home });
  const shared = migrateLegacyShared();
  if (shared.moved) log(`共享目录已迁移：${shared.from} → ${shared.to}`);
  else if (shared.reason.startsWith('failed')) log(`共享目录迁移失败，继续使用旧位置：${shared.reason}`);

  const moved = migrateLegacyRuntime();
  if (moved.moved) log(`运行时已迁移到共享目录：${moved.to}`);

  const relinked = repairModuleLinks();
  if (relinked) log(`修复运行时依赖链接 ${relinked} 条`);

  /** 补齐 TRSS 核心自带的 other/system（缺了会让 import 它们的一批插件直接加载失败） */
  const core = ensureCorePlugins();
  if (core.copied.length) log(`已补齐 TRSS 核心插件：${core.copied.join(' / ')}`);
  for (const f of core.failed) log.warn?.(`补齐核心插件失败 ${f}`);

  if (!fs.existsSync(path.join(runtimeDir(), 'lib', 'bot.js'))) {
    const err = new Error(`运行时不存在或不完整：${runtimeDir()}`);
    lastError = err.message;
    return Promise.reject(err);
  }

  stopping = false;
  resetSnapshot();

  starting = new Promise((resolve, reject) => {
    const t0 = Date.now();
    let settled = false;

    const onReady = () => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timeout);
      resolve(true);
    };
    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timeout);
      reject(new Error(message));
    };

    // ready 由 handleMessage 打标，这里轮询一下，避免再维护一套 promise 表
    const poll = setInterval(() => {
      if (ready) onReady();
      else if (child?.exitCode != null) fail(lastError || '子进程已退出');
    }, 100);

    const timeout = setTimeout(() => {
      fail(lastError || `运行时启动超时（${Date.now() - t0} ms）`);
    }, 120_000);

    try {
      child = spawnWorker();
    } catch (err) {
      fail(err?.message ?? String(err));
    }
  }).catch((err) => {
    starting = null;
    throw err;
  });

  return starting;
}

/**
 * 派发一条消息。
 *
 * @param {object} ctx
 * @param {'group'|'private'} ctx.type
 * @param {string|number} ctx.selfId    机器人
 * @param {string|number} ctx.userId    发送者
 * @param {string|number} [ctx.groupId]
 * @param {string} [ctx.groupName]
 * @param {string} [ctx.nickname]
 * @param {Array<{type:string}>} ctx.message  oicq 风格的消息段
 * @param {(msg:any, quote?:boolean, data?:object) => any} ctx.reply  真正往外发
 * @returns {Promise<boolean>} 是否被某个插件处理
 */
export function dispatch (ctx) {
  if (!ready || !child) return Promise.resolve(false);
  if (!ctx?.message?.length) return Promise.resolve(false);

  /**
   * 顺手记一份「QQ号/群号 → openid」：这条消息本身就是最权威的对应关系。
   * 记在这里而不是 index.js，是因为事件里一定带着 `groupUin` / `uin`
   * （开头的 `toDispatchContext` 已经把字段搬过来了）。
   */
  if (ctx.groupUin && ctx.groupId) recordGroup(ctx.groupUin, ctx.groupId);
  const userOpenid = ctx.userOpenid || (ctx.type === 'private' ? ctx.userId : '');
  if (ctx.uin && userOpenid) recordUser(ctx.uin, userOpenid);

  const job = () => new Promise((resolve) => {
    const id = `e${++eventSeq}`;
    const timer = setTimeout(() => {
      pendingEvents.delete(id);
      log(`事件处理超时：${id}`);
      resolve(false);
    }, EVENT_TIMEOUT);
    pendingEvents.set(id, { ctx, resolve, timer });

    const { reply, ...payload } = ctx;
    try {
      child.send({ type: 'event', id, ctx: payload });
    } catch (err) {
      clearTimeout(timer);
      pendingEvents.delete(id);
      log(`下发事件失败：${err?.message ?? err}`);
      resolve(false);
    }
  });

  // 串行：TRSS 共享一份 Puppeteer / 全局 Bot 状态，并发容易互相打断
  const task = queue.then(job, job);
  queue = task.then(() => {}, () => {});
  return task;
}

/** 全部插件，给管理页用（读子进程上报的快照） */
export function listPlugins () {
  return snapshot.plugins.map((i) => ({ ...i }));
}

/**
 * 问子进程要数据（面板设置项专用）。
 *
 * 返回 `{ok:true, data}` 或 `{ok:false, error}`，**永远不抛**：面板要把
 * 「运行时没起来」和「插件没有锅巴适配」区分开提示，抛异常会被路由层
 * 统一变成 500，前端就只剩一句 `Failed to fetch`。
 *
 * 超时给到 30 秒：第一次 import 锅巴适配要连带加载插件本体（miao 会拉起
 * 一整套 models），冷启动几秒钟很正常。
 *
 * @param {string} action
 * @param {object} [params]
 * @param {number} [timeout]
 */
export function callWorker (action, params = {}, timeout = 30_000) {
  const cp = child;
  if (!cp || !ready) return Promise.resolve({ ok: false, error: '运行时未就绪' });

  const reqId = `c${++callSeq}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(reqId);
      log(`子进程调用超时：${action}`);
      resolve({ ok: false, error: `子进程调用超时（${action}）` });
    }, timeout);
    pendingCalls.set(reqId, { resolve, timer });
    try {
      cp.send({ type: 'call', reqId, action, params });
    } catch (err) {
      clearTimeout(timer);
      pendingCalls.delete(reqId);
      resolve({ ok: false, error: err?.message ?? String(err) });
    }
  });
}

/** 全部命令规则，给管理页和自检用 */
export function listRules () {
  return snapshot.rules.map((i) => ({ ...i }));
}

/** TRSS 内置的星铁 / 绝区零命令前缀 */
export function normalizers () {
  return { sr: snapshot.normalizers.sr, zzz: snapshot.normalizers.zzz };
}

/** 运行状态快照，给 /status 用 */
export function status () {
  return {
    ready,
    pid: child?.pid ?? null,
    cwd: snapshot.cwd || runtimeDir(),
    loadedAt: readyAt,
    lastError,
    restarts,
    plugins: snapshot.plugins.length,
    rules: snapshot.rules.length,
  };
}

/** 重启兼容层：杀掉子进程重新拉起（比清模块缓存干净） */
export async function reload () {
  starting = null;
  stopping = true;
  await stopWorker();
  stopping = false;
  restarts = 0;
  lastError = '';
  return startCompat({ ...lastOptions, logger: log });
}

/**
 * 只停运行时、不重新拉起（管理页顶部的启停开关用）。
 *
 * 和 `reload()` 同一套「设 stopping → stopWorker → 复位」顺序：
 * `stopping` 不复位的话，下次 `startCompat` 会在 fork 回调里直接 return，
 * 开关就再也打不开了（manager.mjs:680/690）。
 */
export async function stopRuntime () {
  starting = null;
  stopping = true;
  await stopWorker();
  stopping = false;
  restarts = 0;
  return { running: false };
}

/** 宿主卸载插件时调用 */
export async function shutdown () {
  stopping = true;
  starting = null;
  await stopWorker();
}

// 宿主进程退出时顺手收掉子进程，避免 Windows 上留下孤儿
process.on('exit', () => {
  try {
    if (child && child.exitCode === null) child.kill();
  } catch {
    /* 已退出 */
  }
});

export default {
  startCompat,
  dispatch,
  reload,
  stopRuntime,
  shutdown,
  isReady,
  callWorker,
  pushToTarget,
  listPlugins,
  listRules,
  normalizers,
  status,
  initPaths,
  pathsState,
  PLUGIN_ROOT,
  runtimeDir,
};
