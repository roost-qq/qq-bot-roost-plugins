/**
 * 会话缓存：QQ号 / 群号 → openid
 * ============================
 *
 * Yunzai 插件手里只有 QQ 号和群号（`Bot.sendGroupMsg(123456, ...)`），
 * 而 roost 的主动推送要的是 **openid**（`ctx.push(chatId, ...)`，每只鸟、
 * 每个开发者应用都不一样）。两者之间必须有一次换算。三个桶，按可用程度分：
 *
 *   1. `groups` / `users`：号码 → openid。命中就能直接推，**这是唯一能用的形状**；
 *   2. `seen`：只见到 openid、还不知道号码。官方接口只给 openid 不给号码，
 *      所以新会话都先落到这里，等人在面板补上号码（`bindManual`）才升进上面两个桶。
 *
 * 进桶的途径：
 *
 *   - **绑定过**：面板里绑过（`ctx.identity`），消息来时 `m.groupUin` / `m.uin`
 *     有值，`recordChat` 顺手缓存一份；
 *   - **手动配对**：面板「主动推送对象」里把 `seen` 的 openid 填上号码。
 *
 * 缓存落盘到共享根 `chat-map.json`：重启之后「上周说过话的群」还在，
 * 不用等到它再发一条消息。条目有上限，按最后活跃时间淘汰。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathsState } from './paths.mjs';

/** 每个方向最多留多少条，防止长期跑下来无限涨 */
const MAX_ENTRIES = 5000;
/** 落盘防抖：群里刷屏时不要每条消息都写一次盘 */
const SAVE_DELAY = 1500;

let state = null;
let saveTimer = null;

function file () {
  const root = pathsState().sharedRoot;
  return root ? path.join(root, 'chat-map.json') : '';
}

function emptyState () {
  return { groups: {}, users: {}, seen: {} };
}

function ensure () {
  if (state) return state;
  state = emptyState();
  try {
    const f = file();
    if (f && fs.existsSync(f)) {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const obj = (v) => (v && typeof v === 'object' ? v : {});
      state = { groups: obj(raw?.groups), users: obj(raw?.users), seen: obj(raw?.seen) };
    }
  } catch {
    /** 文件坏了就当空表，别因为缓存解析失败把兼容层卡死 */
    state = emptyState();
  }
  return state;
}

/** 超过上限时砍掉最旧的一半（简单、够用，不需要精确 LRU） */
function trim (bucket) {
  const keys = Object.keys(bucket);
  if (keys.length <= MAX_ENTRIES) return;
  keys
    .sort((a, b) => (bucket[a].at ?? 0) - (bucket[b].at ?? 0))
    .slice(0, keys.length - MAX_ENTRIES)
    .forEach((k) => delete bucket[k]);
}

function scheduleSave () {
  const f = file();
  if (!f || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(state), 'utf8');
    } catch { /* 写不进去只影响下次启动的命中率 */ }
  }, SAVE_DELAY);
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

function put (bucket, uin, openid) {
  const u = String(uin ?? '').trim();
  const o = String(openid ?? '').trim();
  if (!u || !o || u === o) return false;
  const cur = bucket[u];
  if (cur && cur.openid === o) {
    cur.at = Date.now();
    return false;
  }
  bucket[u] = { openid: o, at: Date.now() };
  trim(bucket);
  scheduleSave();
  return true;
}

/** 记一条「群号 → 群 openid」 */
export function recordGroup (groupUin, groupOpenid) {
  return put(ensure().groups, groupUin, groupOpenid);
}

/** 记一条「QQ号 → 用户 openid」 */
export function recordUser (uin, userOpenid) {
  return put(ensure().users, uin, userOpenid);
}

/**
 * 从一条 roost 消息里顺手记两个方向的映射。
 *
 * 群消息里 `userId` 是 **member_openid**（群里才有效），主动私聊必须用
 * `userOpenid`，所以优先取后者。
 *
 * @param {object} m roost 消息对象
 * @returns {boolean} 有没有新记录
 */
export function recordChat (m) {
  if (!m) return false;
  let changed = false;
  if (m.groupUin && m.groupId) changed = recordGroup(m.groupUin, m.groupId) || changed;
  const userOpenid = m.userOpenid || (m.kind === 'c2c' ? m.userId : '');
  if (m.uin && userOpenid) changed = recordUser(m.uin, userOpenid) || changed;
  return changed;
}

/**
 * 记下「见过的会话 openid」，不带号码。
 *
 * 为什么要单独记：官方接口**只给 openid，不给群号 / QQ号**。所以上面
 * `recordChat` 里那条「号码 → openid」，在没绑定过的时候根本无从下手 ——
 * `m.uin` / `m.groupUin` 本身就是「拿 openid 去查绑定」查出来的，没绑定就是空串。
 * 结果就是「让它发一条消息就有了」这句提示永远不成立（2026-11-30 真机验出来的）。
 *
 * 所以顺序反过来：先把 openid 记下来 → 面板上出现一条「未绑定」→ 用户填号码 →
 * 写进 `groups` / `users` 桶 → 之后 `resolveTarget` 就查得到了。
 */
export function recordSeen (m) {
  if (!m) return false;
  const isGroup = m.kind === 'group' || m.kind === 'guild';
  /** 群消息里的 `userId` 是 member_openid，不能拿去私聊，所以只认 groupId / userOpenid */
  const openid = String((isGroup ? m.groupId : m.userOpenid) ?? '').trim();
  if (!openid) return false;
  const kind = isGroup ? 'group' : 'c2c';
  const name = String((isGroup ? m.groupName : m.userName) ?? '').trim();
  const s = ensure();
  const cur = s.seen[openid];
  if (cur && cur.kind === kind && cur.name === name) {
    cur.at = Date.now();
    return false;
  }
  s.seen[openid] = { kind, name, at: Date.now() };
  trim(s.seen);
  scheduleSave();
  return true;
}

/** 群号 → 群 openid（没记过返回空串） */
export function groupOpenidOf (groupUin) {
  const hit = ensure().groups[String(groupUin ?? '').trim()];
  return hit?.openid ?? '';
}

/** QQ号 → 用户 openid（没记过返回空串） */
export function userOpenidOf (uin) {
  const hit = ensure().users[String(uin ?? '').trim()];
  return hit?.openid ?? '';
}

/**
 * openid → `{ kind, uin }` 的反向索引。
 *
 * 宿主给的是一串 openid，兼容层配的是号码；面板要做「联系人」就得把两边
 * 对上。没有这层，界面上只能是两个互不相认的列表。
 *
 * 只在面板请求时建一次，不进消息热路径（每来一条消息都建一遍纯属浪费）。
 */
export function pairsByOpenid () {
  const s = ensure();
  const out = new Map();
  for (const [uin, v] of Object.entries(s.groups)) {
    if (v?.openid) out.set(String(v.openid), { kind: 'group', uin });
  }
  for (const [uin, v] of Object.entries(s.users)) {
    if (v?.openid) out.set(String(v.openid), { kind: 'user', uin });
  }
  return out;
}

/** 缓存规模，给状态页用 */
export function chatMapStats () {
  const s = ensure();
  return {
    groups: Object.keys(s.groups).length,
    users: Object.keys(s.users).length,
    seen: Object.keys(s.seen).length,
  };
}

/** openid 只给头尾几位：面板是给人看的，不需要为了排查把整串抄出来 */
function mask (o) {
  const s = String(o ?? '');
  return s.length <= 12 ? s : `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/**
 * 已经能直接推的会话（号码 → openid 的映射）。
 *
 * openid 打码返回；要绑定时前端用 `listSeen()` 里的完整值。
 */
export function listChats (limit = 30) {
  const s = ensure();
  const pick = (bucket, kind) => Object.entries(bucket)
    .map(([uin, v]) => ({ kind, uin, openid: mask(v.openid), at: v.at ?? 0 }))
    .sort((a, b) => b.at - a.at)
    .slice(0, limit);
  return [...pick(s.groups, 'group'), ...pick(s.users, 'user')].sort((a, b) => b.at - a.at).slice(0, limit);
}

/**
 * 见过、但还不知道号码的会话 —— 面板「主动推送对象」里让人补号码的那一堆。
 *
 * `openid` 给的是完整值（绑定要用），`openidMasked` 给展示用。
 */
export function listSeen (limit = 50) {
  const s = ensure();
  const bound = new Set([
    ...Object.values(s.groups).map((v) => String(v.openid ?? '')),
    ...Object.values(s.users).map((v) => String(v.openid ?? '')),
  ]);
  return Object.entries(s.seen)
    .map(([openid, v]) => ({
      kind: v.kind === 'c2c' ? 'c2c' : 'group',
      name: v.name ?? '',
      openid,
      openidMasked: mask(openid),
      bound: bound.has(openid),
      at: v.at ?? 0,
    }))
    .sort((a, b) => b.at - a.at)
    .slice(0, limit);
}

/**
 * 手动绑定：把号码和 openid 配成一对。
 *
 * 面板填的号码就是这个插件自己的映射，**不写框架的 identity** ——
 * 插件侧 `ctx.identity` 是只读的，而且用户想改的只是「这个群怎么推」，
 * 没必要动全局绑定。
 */
export function bindManual (kind, uin, openid) {
  const u = String(uin ?? '').trim();
  const o = String(openid ?? '').trim();
  if (!u) throw new Error('号码没填');
  if (!o) throw new Error('openid 没填');
  /** QQ号 5-11 位、群号 5-12 位都是纯数字；纯数字也当不了 openid，能挡掉填错位 */
  if (!/^\d{5,12}$/.test(u)) throw new Error(`号码应该是一串数字：${u}`);
  const s = ensure();
  if (kind === 'c2c') recordUser(u, o);
  else recordGroup(u, o);
  /** 顺手补一条 seen，面板刷新后这条就显示「已绑定」而不是消失 */
  if (!s.seen[o]) {
    s.seen[o] = { kind: kind === 'c2c' ? 'c2c' : 'group', name: '', at: Date.now() };
    scheduleSave();
  } else {
    s.seen[o].at = Date.now();
    scheduleSave();
  }
  return { kind: kind === 'c2c' ? 'c2c' : 'group', uin: u, openid: o };
}

/** 解绑：只删映射，不动 seen（列表里会回到「未绑定」） */
export function unbindManual (kind, uin) {
  const u = String(uin ?? '').trim();
  if (!u) throw new Error('缺少号码');
  const s = ensure();
  const bucket = kind === 'c2c' ? s.users : s.groups;
  if (!bucket[u]) return false;
  delete bucket[u];
  scheduleSave();
  return true;
}

/** 立刻落盘（测试与关停时用） */
export function flushChatMap () {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const f = file();
  if (!f || !state) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(state), 'utf8');
  } catch { /* 同上 */ }
}

/**
 * 会话表 → oicq 风格的 Map（**openid → 资料**）。
 *
 * 给锅巴首页的好友数 / 群聊数、以及它的「好友 / 群聊」列表用：那条链路读的是
 * `Bot.bots[id].gl` / `.fl`，而 roost 没有 adapter，这两份 Map 本来是空的
 * （2026-11-30 实测：面板里群列表一片空白）。所以 worker 会把这里的结果
 * 同步进 `gl` / `fl`。
 *
 * 三个约定：
 *   - key 用 **openid** 不是号码：TRSS 侧所有收发接口都吃 openid，号码进去必失败；
 *   - 两个来源都算：`groups` / `users` 是「号码 ↔ openid」的显式绑定，`seen` 是
 *     见过的会话（**它的 key 本来就是 openid**）。以前只算前者，于是「在群里说过话
 *     但没在面板绑群号」的群一个都看不到 —— 而官方接口根本不给我们群号，
 *     绑不绑是用户的选择，不该决定群在不在列表里；
 *   - 名字三级兜底：绑定表里的名字 → `seen` 里的名字 → 号码 / openid 前 8 位。
 *
 * `source` 让调用方决定数据从哪来：主进程用内存里的表（默认），
 * worker 传自己读到的文件内容 —— 两个进程各有各的缓存，不能混着用。
 */
export function contactMap (kind, source = null) {
  const s = source ?? ensure();
  const isGroup = kind === 'group';
  const map = new Map();

  /**
   * 早期自测留下的占位会话（`MOCKGROUP0001`、`mock-group`、名字叫「mock群」的
   * 截断 openid）。它们是当初验证「有没有同步」时手工造的，留在面板上只会让人
   * 以为群列表是乱的 —— 真群一个不少，占位的直接不列。
   */
  const isPlaceholder = (id, name) => /^mock[-_]?group/i.test(id) || /^mock群/i.test(String(name ?? ''));

  const fallback = (openid, primary, extra) => {
    const seenName = String(s.seen?.[openid]?.name ?? '').trim();
    return String(primary ?? '').trim() || seenName || String(extra ?? '').trim() || openid.slice(0, 8);
  };

  const put = (openid, name, uin) => {
    if (!openid) return;
    const label = String(name ?? '').trim() || openid.slice(0, 8);
    if (isPlaceholder(openid, label)) return;
    /** 后写的只补号码，不覆盖先写好的资料：绑定表比 `seen` 更可信 */
    const cur = map.get(openid);
    if (cur) {
      if (!cur.uin && uin) cur.uin = String(uin);
      if (!cur.name && label) {
        cur.name = label;
        if (isGroup) cur.group_name = label;
        else cur.nickname = label;
      }
      return;
    }
    map.set(openid, isGroup
      ? { group_id: openid, group_name: label, name: label, uin: uin ? String(uin) : '' }
      : { user_id: openid, nickname: label, name: label, uin: uin ? String(uin) : '' });
  };

  /** ① 显式绑定（号码 → openid），带号码 */
  for (const [uin, v] of Object.entries((isGroup ? s.groups : s.users) ?? {})) {
    const openid = String(v?.openid ?? '').trim();
    if (!openid) continue;
    put(openid, fallback(openid, v?.name, uin), uin);
  }

  /** ② 见过的会话（key 就是 openid）：没绑号码也能发，列表里必须有 */
  for (const [openid, v] of Object.entries(s.seen ?? {})) {
    const id = String(openid).trim();
    if (!id) continue;
    if (isGroup ? v?.kind !== 'group' : v?.kind !== 'c2c') continue;
    put(id, v?.name, '');
  }

  return map;
}

/**
 * 把宿主群档案（`host-groups.json` 的 list）并进 `contactMap` 的结果。
 *
 * `contactMap` 只认「聊过天」的会话；机器人加过但一直静默的群不在里面，
 * 而锅巴群列表要看的是「机器人所在的全部群」。这里补上后者，顺带带人数。
 *
 * 纯函数：worker 只负责读文件，合并规则留在这里便于单测。
 */
export function mergeHostGroups (map, rows) {
  for (const g of Array.isArray(rows) ? rows : []) {
    const id = String(g?.groupOpenid ?? '').trim();
    if (!id) continue;
    const name = String(g?.name ?? '').trim();
    /** 自测残留的占位群，口径同 `contactMap` 里的 `isPlaceholder` */
    if (/^mock[-_]?group/i.test(id) || /^mock群/i.test(name)) continue;

    const cur = map.get(id);
    if (cur) {
      /**
       * `contactMap` 在没记过名字时拿号码 / 截断 openid 充数，这里换成真实群名；
       * 已经有真名字的（`seen` 里记过）保持不动。
       */
      const placeholder = !cur.group_name || cur.group_name === cur.uin || cur.group_name === id.slice(0, 8);
      if (name && placeholder) {
        cur.group_name = name;
        cur.name = name;
      }
      if (Number(g?.memberNum)) cur.memberNum = Number(g.memberNum);
      continue;
    }

    const label = name || id.slice(0, 8);
    map.set(id, {
      group_id: id,
      group_name: label,
      name: label,
      uin: '',
      memberNum: Number(g?.memberNum) || 0,
    });
  }
  return map;
}


/** 只给测试：清掉内存里的表 */
export function _resetChatMap () {
  state = null;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}
