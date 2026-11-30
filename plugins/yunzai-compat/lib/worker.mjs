/**
 * Yunzai 运行时子进程（worker）。
 *
 * 由 `manager.mjs` 用 `child_process.fork()` 拉起，**`cwd` 就是 runtime 目录**。
 * 这是整套方案的关键：Yunzai 生态大量使用 `./data/...`、`./plugins/...` 这类
 * 相对 cwd 的路径，只要进程的 cwd 永远等于 Yunzai 根，插件在**任何**时刻
 * （加载期、定时器里、await 之后）读相对路径都是对的，不需要 chdir 技巧。
 *
 * 与宿主的边界只有三样：
 *   · 收：`{type:'event'}` → 构造 oicq 事件 → `PluginsLoader.deal()`
 *   · 发：`e.reply(...)` → 编码成段数组 → `{type:'reply'}`
 *   · 查：启动完成上报插件清单与规则表
 *
 * 进程隔离顺带解决两件事：插件崩溃不拖死宿主；重载 = 真重启，不靠清模块缓存。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodeSegments } from './ipc-codec.mjs';
import { contactMap, mergeHostGroups } from './chat-map.mjs';

const RT = process.cwd();
const trssModule = (rel) => import(pathToFileURL(path.join(RT, rel)).href);

let log = (...args) => console.log('[yunzai-compat:worker]', ...args);

/**
 * 把一条诊断日志送回父进程，由它写进宿主日志（`data/logs/bot.log`）。
 *
 * 子进程的 `console.log` 只到启动它的那个控制台：宿主是后台进程时没人看得见，
 * 出了问题只能靠猜（2026-11-30 「锅巴帮助没发出来」就是这样，日志里只有一句
 * `[完成2]`）。关键路径（回复上抛 / 上抛失败 / 事件派发）一律走这条。
 */
function toHost (level, text) {
  send({ type: 'log', level, text: String(text) });
}

/** 一句话描述「插件到底给了什么」，专供「回复为空」时排查 */
function describeMsg (msg) {
  if (msg === null) return 'null';
  if (msg === undefined) return 'undefined';
  if (typeof msg !== 'object') return `${typeof msg} ${String(msg).slice(0, 40)}`;
  if (Array.isArray(msg)) {
    const items = msg.slice(0, 6).map((i) => (typeof i === 'string' ? 'string' : (i?.type ?? typeof i)));
    return `数组 ${msg.length} 项 [${items.join(',')}]`;
  }
  return `对象 keys=${Object.keys(msg).slice(0, 6).join('/') || '空'}`;
}

/** worker 侧等待回复完成的表 */
const pendingReplies = new Map();
let replySeq = 0;

/** 父进程侧等待 api 结果的表 */
const pendingApis = new Map();
let apiSeq = 0;

const REPLY_TIMEOUT = 15_000;
const API_TIMEOUT = 15_000;

function send (msg) {
  try {
    process.send?.(msg);
  } catch (err) {
    log('IPC 发送失败', err?.message ?? err);
  }
}

function getSelfId () {
  return String(process.env.ROOST_YUNZAI_SELF_ID || '10000');
}

/**
 * 官方机器人 appId，父进程从宿主配置读出来传进来的。
 * 只用于占位 bot 的 `info.appid` —— 锅巴用它拼 openid 头像地址。
 */
function getAppId () {
  return String(process.env.ROOST_YUNZAI_APPID || '').trim();
}

/**
 * 补齐 TRSS LocalRedis 相对真 Redis 缺的方法。
 *
 * 缺一个补一个地挤牙膏已经踩了两次：
 *   - 锅巴 StatusService 用 mGet 批量读消息统计 → 首页数字全 0；
 *   - genshin 的 DailyCache 用 zRangeByScore / zCount / zRemRangeByScore
 *     查米游社 CK 缓存 → `TypeError: redis.zRangeByScore is not a function`，
 *     `#角色` 这类要 CK 的命令就静默无回复。
 * 所以这里一次把插件实际用到的缺口全补齐。只用公开方法（get / zRangeWithScores /
 * zRem）实现，不碰 LocalRedis 的私有字段；真 Redis 已有这些方法时不覆盖。
 *
 * @param {object} redis globalThis.redis（init() 之后才有）
 * @returns {object} 同一个对象，便于链式/测试
 */
export function ensureRedisCompat (redis) {
  if (!redis || typeof redis.get !== 'function') return redis;

  /** 批量读：锅巴 StatusService.getMsgStat */
  if (typeof redis.mGet !== 'function') {
    redis.mGet = async (keys) => Promise.all((Array.isArray(keys) ? keys : [keys]).map((k) => redis.get(k)));
  }

  /** 从已有 zset 读全部 [{value, score}]，按 score 区间过滤（min/max 支持 -inf/+inf/数字） */
  const byScore = async (key, min, max, withScores = false) => {
    if (typeof redis.zRangeWithScores !== 'function') return [];
    const lo = min === '-inf' ? -Infinity : Number(min);
    const hi = max === '+inf' ? Infinity : Number(max);
    const all = await redis.zRangeWithScores(key, 0, -1);
    const pick = (all ?? []).filter((i) => {
      const s = Number(i?.score);
      return s >= (Number.isNaN(lo) ? -Infinity : lo) && s <= (Number.isNaN(hi) ? Infinity : hi);
    });
    /** LocalRedis 返回 {value,score}，ioredis 返回 {member,score}，两种都认 */
    const memberOf = (i) => i?.value ?? i?.member;
    return withScores
      ? pick.map((i) => ({ value: memberOf(i), score: Number(i.score) }))
      : pick.map(memberOf);
  };

  /** zRangeByScore(key, min, max, offset?, count?) —— DailyCache.zList / zMinKey */
  if (typeof redis.zRangeByScore !== 'function') {
    redis.zRangeByScore = async (key, min, max, offset, count) => {
      let list = await byScore(key, min, max, false);
      if (offset != null || count != null) {
        const s = Math.max(0, Number(offset) || 0);
        list = Number(count) > 0 ? list.slice(s, s + Number(count)) : list.slice(s);
      }
      return list;
    };
  }
  /** zRangeByScoreWithScores(key, min, max) —— DailyCache.zGetDisableKey */
  if (typeof redis.zRangeByScoreWithScores !== 'function') {
    redis.zRangeByScoreWithScores = async (key, min, max) => byScore(key, min, max, true);
  }
  /** zCount(key, min, max) —— DailyCache.zCount */
  if (typeof redis.zCount !== 'function') {
    redis.zCount = async (key, min, max) => (await byScore(key, min, max, false)).length;
  }
  /** zRemRangeByScore(key, min, max) —— DailyCache.zDel */
  if (typeof redis.zRemRangeByScore !== 'function' && typeof redis.zRem === 'function') {
    redis.zRemRangeByScore = async (key, min, max) => {
      const victims = await byScore(key, min, max, false);
      return victims.length ? redis.zRem(key, victims) : 0;
    };
  }

  return redis;
}

/** 旧名保留，兼容已有测试与调用方 */
export const ensureRedisMGet = (redis) => {
  if (!redis || typeof redis.get !== 'function') return redis;
  if (typeof redis.mGet !== 'function') {
    redis.mGet = async (keys) => Promise.all((Array.isArray(keys) ? keys : [keys]).map((k) => redis.get(k)));
  }
  return redis;
};

/* ---------------- 锅巴的数据源（好友 / 群 / 消息统计 / 主人） ---------------- */

/**
 * 为什么 worker 直接读父进程写的文件
 * ------------------------------
 * 锅巴首页那三个数字（好友、群聊、消息）在 TRSS 里都来自 adapter：
 * `Bot.getFriendMap()` / `getGroupMap()` / 收发时写 `Yz:count:*`。而 roost 这条
 * 链路没有 adapter（日志里那句「加载适配器[0个]」），三个数字就永远是 0。
 *
 * 数据其实是有的，只是存在兼容层自己的 `chat-map.json` 里。父子进程之间传
 * 一份 Map 要加一套「推送 + 失效」的机制，不如让 worker 直接读那个文件 ——
 * 它是磁盘上的事实，读一次几十微秒，加 1 秒缓存就当免费。
 */
const SHARED_ROOT = process.env.ROOST_YUNZAI_SHARED || '';

function sharedFile (name) {
  return SHARED_ROOT ? path.join(SHARED_ROOT, name) : '';
}

/** chat-map 缓存：锅巴首页一次刷新会连问好几次，1 秒内不必重复读盘 */
let chatMapCache = { at: 0, data: null };

function chatMap () {
  const now = Date.now();
  if (chatMapCache.data && now - chatMapCache.at < 1000) return chatMapCache.data;
  let data = { groups: {}, users: {}, seen: {} };
  const file = sharedFile('chat-map.json');
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      data = {
        groups: raw?.groups && typeof raw.groups === 'object' ? raw.groups : {},
        users: raw?.users && typeof raw.users === 'object' ? raw.users : {},
        seen: raw?.seen && typeof raw.seen === 'object' ? raw.seen : {},
      };
    } catch { /* 文件还没生成 / 正在写，按空处理 */ }
  }
  chatMapCache = { at: now, data };
  return data;
}

/** 主人 QQ 号（面板里填的，用于锅巴的验证码与安全通知） */
function readMasterUin () {
  const file = sharedFile('guoba-master.json');
  if (!file) return '';
  try {
    return String(JSON.parse(fs.readFileSync(file, 'utf8'))?.uin ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 主人的 openid。TRSS 的 `isMaster` 判的是 `cfg.master[self_id].includes(e.user_id)`，
 * 而官方接口给的事件里 user_id 就是 openid —— 只写 QQ 号会让主人自己发命令时
 * 收到「暂无权限，只有主人才能操作」（2026-11-30 实测）。
 */
function readMasterOpenid () {
  const file = sharedFile('guoba-master.json');
  if (!file) return '';
  try {
    return String(JSON.parse(fs.readFileSync(file, 'utf8'))?.openid ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 消息计数：写 TRSS 统计用的那套 redis key。
 *
 * 锅巴 `StatusService.getMsgStat()` 读的是
 * `Yz:count:receive:msg:total:YYYY:MM:DD`，括号里那个 `msg` 不能省。
 * 每个 scope（当天 / 当月 / 当年 / 总计）都要写，只写一个的话它的
 * 「今日 / 本月 / 总计」会三个数字对不上。
 *
 * 失败一律静默：统计是附属品，不能因为 redis 抽风把消息吞掉。
 */
function incrMsg (type, { selfId, userId, groupId } = {}) {
  const r = globalThis.redis;
  if (!r || typeof r.multi !== 'function') return;
  try {
    const p2 = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const day = `${now.getFullYear()}:${p2(now.getMonth() + 1)}:${p2(now.getDate())}`;
    const month = `${now.getFullYear()}:${p2(now.getMonth() + 1)}`;
    const year = String(now.getFullYear());
    const multi = r.multi();
    for (const scope of [day, month, year, 'total']) {
      multi.incrBy(`Yz:count:${type}:total:${scope}`, 1);
      if (selfId) multi.incrBy(`Yz:count:${type}:bot:${selfId}:${scope}`, 1);
      if (userId) multi.incrBy(`Yz:count:${type}:user:${userId}:${scope}`, 1);
      if (groupId) multi.incrBy(`Yz:count:${type}:group:${groupId}:${scope}`, 1);
    }
    /** LocalRedis 的 exec 可能返回 Promise，也可能什么都不返回 */
    Promise.resolve(multi.exec?.()).catch(() => {});
  } catch { /* 忽略 */ }
}

/* ---------------- 渲染后端：首次运行写本机浏览器路径 ---------------- */

const BROWSER_CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

function ensureRendererConfig () {
  const dir = path.join(RT, 'renderers', 'puppeteer');
  const file = path.join(dir, 'config.yaml');
  if (fs.existsSync(file)) return;

  const found = BROWSER_CANDIDATES.find((p) => p && fs.existsSync(p));
  if (!found) {
    log('未找到本机 Chrome / Edge，出图会失败；可在 renderers/puppeteer/config.yaml 手动指定 chromiumPath');
    return;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `# 由 yunzai-compat 首次启动时自动生成，可手工修改\nchromiumPath: "${found}"\n`);
    log('使用本机浏览器', found);
  } catch (err) {
    log('写入渲染器配置失败', err?.message ?? err);
  }
}

/* ---------------- Bot 占位与发送代理 ---------------- */

/**
 * 宿主群档案（`host-groups.json`，父进程在 boot 前 / 节流写入）。
 *
 * 为什么还要它：`chat-map` 只记「聊过天」的群，机器人加过但一直静默的群不在里面，
 * 而锅巴群列表要看的是「机器人所在的全部群」。读不到就当空数组，不影响启动。
 *
 * 5 秒缓存：群消息密集时 `fillContacts` 会被频繁调用，没必要每次都读盘。
 */
let hostGroupsCache = { at: 0, rows: [] };
function hostGroups () {
  if (!SHARED_ROOT) return [];
  if (Date.now() - hostGroupsCache.at < 5_000) return hostGroupsCache.rows;
  let rows = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(SHARED_ROOT, 'host-groups.json'), 'utf8'));
    if (Array.isArray(parsed)) rows = parsed;
  } catch {
    // 文件不存在 / 写了一半：都用空数组，下一次再试
  }
  hostGroupsCache = { at: Date.now(), rows };
  return rows;
}

/**
 * 把会话表灌进 `bot.gl` / `bot.fl`。
 *
 * **这是关键一步，不能只给 `getGroupMap()` 方法。** TRSS 全局的 `Bot.getGroupMap()`
 * 其实是遍历 `bots[id].gl` 拼出来的（`lib/bot.js:491`），锅巴的 `ensureContacts()`
 * 也只在 `bot.gl` 非空时才认「已经拉到列表」。以前两者都空，于是面板的群列表 /
 * 好友列表永远是空白 —— 明明 chat-map 里已经有会话（2026-11-30 实测）。
 *
 * 口径：`contactMap()` 给聊过天的（带号码的优先），再并上宿主群档案 ——
 * 后者才是「机器人所在的全部群」。
 */
function fillContacts (bot, kind) {
  const map = contactMap(kind, chatMap());
  if (kind === 'group') mergeHostGroups(map, hostGroups());

  const target = kind === 'group' ? bot.gl : bot.fl;
  if (target instanceof Map) {
    target.clear();
    for (const [id, info] of map) target.set(id, info);
  }
  return map;
}

/**
 * 注册「假机器人」。TRSS 的 prepareEvent 第一步就查 `Bot.bots[self_id]`，
 * 没有就直接返回。真正的收发由 `data.reply` 和下面的 api 代理承担。
 */
export function registerBot (selfId, selfName) {
  /*
   * TRSS 的全局 `Bot.pickFriend/pickUser/pickGroup/getFriendMap` 全部遍历
   * `Bot.uin`，而 Yunzai 构造出来时它是空数组。只塞 `Bot.bots[id]` 不够：
   * 锅巴的聊天登录、OicqService 走全局 pickUser 时会在空 uin 上崩。
   * `Bot.uin` 是那支带 toJSON/includes 的特殊数组，push 进去才能保留语义。
   */
  if (global.Bot?.uin && !global.Bot.uin.includes(selfId)) {
    global.Bot.uin.push(selfId);
  }

  const member = (userId, name) => ({
    user_id: Number(userId) || userId,
    nickname: name || String(userId),
    card: '',
    is_owner: false,
    is_admin: false,
    getInfo: async () => member(userId, name),
  });

  /*
   * 这几个 picker **必须同步返回对象**。
   *
   * TRSS 生态里 `Bot.pickFriend(uin).sendMsg(...)` 是同步取对象、再 await 发送；
   * 锅巴的 replyPrivate 也是这么写的（2026-11-30 实测：登录验证码发不出去，
   * 报 `friend.sendMsg is not a function`）。以前这里写成了 async，锅巴拿到的
   * 是 Promise，上面根本没有 sendMsg。await 一个普通对象仍然能用，所以同步化
   * 对老调用方无害。
   */
  const peer = (extra) => ({
    ...extra,
    /** 锅巴的 MiaoConfigUtils 读 `Bot.pickGroup(id).info.group_name` */
    info: extra,
    getInfo: async () => extra,
    pickMember: (userId) => member(userId),
    recallMsg: async () => ({ message_id: '' }),
    getMsg: async () => ({}),
    getMemberMap: async () => new Map(),
    /** 历史消息（账本回放），锅巴「消息记录」页据此判断能不能往上翻 */
    getChatHistory: chatHistory(extra),
    sendFile: async (file, name) => callApi('sendFile', {
      ...extra,
      contents: encodeSegments([{ type: 'file', file, name }]),
    }, extra),
    /**
     * 主动发消息。**必须在这里编码**再走 IPC：默认 JSON 序列化会把 Buffer
     * 变成 `{type:'Buffer',data:[...]}`，相对路径也会在父进程（cwd 是宿主根）
     * 解析成错的绝对路径。`encodeSegments` 正好做这两件事。
     */
    sendMsg: async (msg) => callApi('sendMsg', { ...extra, contents: encodeSegments(msg) }, extra),
  });

  /*
   * 锅巴前后端判定「是不是 QQ 官方机器人」分别看两个字段：
   *   - 后端 `isQQBot(bot)` 读 `adapter.id ?? adapter.name`（qqRedisStore.js:33）；
   *   - 前端 `chatBotAdapter(botId)` 读 bot 列表的 `adapter.name`（bots.js:322）。
   *
   * 所以这里**分开设**：`id` 保持 `roost`，后端就不走我们没接的 SDK / Redis 那套
   * （`getGroupInfo`、黑名单镜像、`#sendWithSource` 全都没实现）；`name` 设成
   * `QQBot`，前端才认它是官方机器人，面板上才会出现「查看 rawMsg / rawEvent」
   * 和 markdown 输入那些 QQBot 档才有的 UI。raw 两档的数据由下面事件里的
   * `raw` 字段喂进去（见 `toDispatchContext`），显示的是 roost 自己的原文。
   *
   * 为什么不整串冒充：把 id 也改成 qqbot 会让后端把历史导向没接的 Redis，
   * 还会调 `bot.sdk.getGroupInfo()` —— 这些都没有，面板反而更残。
   */
  /** 锅巴调用形如 `send.call(bot.adapter, data, msg, source)` */
  const adapterSend = (type) => async (data, msg, source) => {
    const target = type === 'group'
      ? { group_id: data?.group_id }
      : { user_id: data?.user_id };
    return callApi('sendMsg', { ...target, contents: encodeSegments(msg) }, target);
  };
  const adapter = {
    /** 后端身份：保持 roost，避开 SDK / Redis 分支 */
    id: 'roost',
    /** 前端身份：QQBot，才能显示 rawMsg / rawEvent 等 QQBot 档 UI */
    name: 'QQBot',
    sep: ':',
    get sendGroupMsg () { return adapterSend('group'); },
    get sendFriendMsg () { return adapterSend('private'); },
  };

  const bot = {
    uin: selfId,
    self_id: selfId,
    nickname: selfName || 'Roost',
    /**
     * 官方机器人 appId：锅巴 `model/avatar.js` 的 `botAppId()` 读
     * `Bot.bots[id].info.appid ?? bot.appid`，再按 openid 拼头像地址。
     * 以前这里没有，openid 用户 / 群在面板上全只剩首字兜底。
     */
    appid: getAppId(),
    info: { appid: getAppId() },
    adapter,
    fl: new Map(),
    gl: new Map(),
    gml: new Map(),
    pickFriend: (userId) => peer({ user_id: userId }),
    /** 锅巴 OicqService / 聊天登录直接调 pickUser，TRSS 原版就是 pickFriend 的别名 */
    pickUser: (userId) => peer({ user_id: userId }),
    pickGroup: (groupId) => peer({ group_id: groupId }),
    pickMember: (groupId, userId) => member(userId),
    /**
     * 好友 / 群列表：把会话表灌进 `fl` / `gl` 后再返回。
     *
     * `getFriendMap` 必须是**同步**函数 —— 锅巴的 `getFriendCount()` 是
     * `(Bot.getFriendMap?.() || Bot.getFriendList()).size`，直接取 `.size`；
     * 返回 Promise 的话拿到 `undefined`，首页那个数字会变成 NaN。
     * `getFriendList` 才允许 async（锅巴外面包了 `toPairsMap`，两种都吃）。
     */
    getFriendMap: () => fillContacts(bot, 'user'),
    getGroupMap: () => fillContacts(bot, 'group'),
    getFriendList: async () => [...fillContacts(bot, 'user').values()],
    getGroupList: async () => [...fillContacts(bot, 'group').values()],
    sendGroupMsg: async (groupId, msg) => callApi('sendMsg', {
      group_id: groupId,
      contents: encodeSegments(msg),
    }, { group_id: groupId }),
    sendPrivateMsg: async (userId, msg) => callApi('sendMsg', {
      user_id: userId,
      contents: encodeSegments(msg),
    }, { user_id: userId }),
  };

  global.Bot.bots[selfId] = bot;
  return bot;
}

/** 向父进程要一个能力（目前只用于主动发消息），失败返回 null 而不是抛错 */
function callApi (action, params = {}, meta = null) {
  const reqId = `a${++apiSeq}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingApis.delete(reqId);
      log(`api ${action} 超时`);
      resolve(null);
    }, API_TIMEOUT);
    /** `meta` 只给统计用（记下这条发给了谁），不参与 IPC */
    pendingApis.set(reqId, { resolve, timer, meta });
    send({ type: 'api', reqId, action, params });
  });
}

/**
 * 历史消息：QQ 官方没有这个接口，宿主账本里有，走 IPC 问父进程要。
 *
 * 锅巴的「消息记录」页靠 `target.getChatHistory(messageSeq, count)` 判断能不能翻历史；
 * 没有这个方法它就提示「当前适配器不支持拉取历史消息」。返回值是 oicq 段数组
 * （旧 → 新），`message_seq` 用账本的 `seq`，翻页时原样传回来当游标。
 *
 * **必须放在模块级**：`registerBot()`（`Bot.pickGroup()` 那条路）和
 * `handleEvent()`（`e.group` 那条路）都要用，写在 `registerBot` 里会
 * `ReferenceError: chatHistory is not defined`（2026-11-30 真踩过）。
 *
 * 失败一律返回空数组而不是抛：锅巴那边会退化成「只看面板运行期间的消息」，
 * 比弹一个红错误好。
 */
const chatHistory = (extra) => async (messageSeq, count) => {
  const seq = Number(messageSeq) || 0;
  const n = Number(count) || 20;
  const r = await callApi('history', { ...extra, seq, count: n }, extra);
  return Array.isArray(r) ? r : [];
};

/* ---------------- 设置项：借原版插件的锅巴适配 ---------------- */

/**
 * 锅巴（Guoba）适配文件。原版插件把「有哪些配置项、每项用什么控件、怎么读写」
 * 全写在里面，正是我们需要的表单描述 —— 复用它就不用为每个插件手写一套界面，
 * 也保证「面板上改的」和「`#喵喵设置` 改的」是同一份代码路径。
 */
const GUOBA_FILES = ['guoba.support.js', 'guoba.support.mjs'];

/**
 * 锅巴的 `Result` 垫片。
 *
 * 原版 `setConfigData(data, { Result })` 里会调 `Result.ok(data, msg)`；
 * 锅巴本体是个完整的类，我们只要这两个方法。少了它插件会抛
 * `Cannot read properties of undefined (reading 'ok')`。
 */
const Result = {
  ok: (data, msg) => ({ status: 'ok', data: data ?? null, msg: msg || '保存成功' }),
  fail: (msg, data) => ({ status: 'fail', msg: msg || '保存失败', data: data ?? null }),
};

/** 只留能过 JSON 的部分：schema 里偶尔混进函数（自定义校验器），传不过 IPC */
function jsonSafe (v) {
  try {
    return JSON.parse(JSON.stringify(v, (k, val) => (typeof val === 'function' ? undefined : val)));
  } catch {
    return null;
  }
}

/**
 * 载入某插件的锅巴适配。
 *
 * 必须在**子进程**里 import：`guoba.support.js` 普遍写 `import { Cfg } from '#miao'`，
 * 那是个 `package.json.imports` 别名，只有从 runtime 的模块图里解析才成立；
 * 而且 `Cfg.set()` 改的是本进程内的内存配置，父进程另读一份没有意义。
 */
async function loadGuoba (id) {
  const dir = path.join(RT, 'plugins', id);
  for (const f of GUOBA_FILES) {
    const file = path.join(dir, f);
    if (!fs.existsSync(file)) continue;
    const mod = await import(pathToFileURL(file).href);
    const support = typeof mod.supportGuoba === 'function'
      ? mod.supportGuoba
      : (typeof mod.default === 'function' ? mod.default : null);
    if (!support) continue;
    return { file, support };
  }
  return null;
}

function assertPluginId (id) {
  const s = String(id ?? '');
  if (!/^[\w.-]+$/.test(s) || s === '.' || s === '..') throw new Error('非法的插件名');
  return s;
}

async function configList (params) {
  const id = assertPluginId(params.id);
  const g = await loadGuoba(id);
  if (!g) return { guoba: false };

  const info = (await g.support()) ?? {};
  const ci = info.configInfo ?? {};
  const data = typeof ci.getConfigData === 'function' ? await ci.getConfigData() : {};
  return {
    guoba: true,
    /** 锅巴里声明的插件展示信息：标题 / 作者 / 主页，页面直接用 */
    info: jsonSafe(info.pluginInfo ?? {}),
    schemas: jsonSafe(ci.schemas ?? []) ?? [],
    data: jsonSafe(data) ?? {},
    /** 有锅巴但没表单项时，页面要提示「这个插件没有可调项」而不是报错 */
    canSave: typeof ci.setConfigData === 'function',
  };
}

async function configSave (params) {
  const id = assertPluginId(params.id);
  const g = await loadGuoba(id);
  if (!g) throw new Error('该插件没有锅巴适配，无法按表单保存');

  const info = (await g.support()) ?? {};
  const ci = info.configInfo ?? {};
  if (typeof ci.setConfigData !== 'function') throw new Error('该插件的锅巴适配没有提供 setConfigData');

  const r = await ci.setConfigData(params.data ?? {}, { Result });
  /** 锅巴的返回值可能是 Result，也可能插件自己返回一句话，两种都兜住 */
  if (typeof r === 'string') return { status: 'ok', msg: r };
  return { status: r?.status === 'fail' ? 'fail' : 'ok', msg: r?.msg || '保存成功' };
}

/* ---------------- 父进程发来的调用（面板专用） ---------------- */

async function handleCall (msg) {
  const { reqId, action, params } = msg;
  try {
    let data;
    if (action === 'config.list') data = await configList(params ?? {});
    else if (action === 'config.save') data = await configSave(params ?? {});
    else throw new Error(`不支持的能力：${action}`);
    send({ type: 'call_result', reqId, ok: true, data: jsonSafe(data) });
  } catch (err) {
    send({ type: 'call_result', reqId, ok: false, error: err?.message ?? String(err) });
  }
}

/* ---------------- 回复：编码后上抛，等父进程回执 ---------------- */

function makeReply (eventId, ctx = null) {
  return async function reply (msg) {
    const contents = encodeSegments(msg);
    if (!contents.length) {
      /**
       * 一定要留痕：以前这里静默 `return null`，插件的回复被吞掉之后，
       * 日志里只剩一句 `[完成925]`，根本看不出「消息其实没发」
       * （2026-11-30 锅巴登录就是这样，真实原因是合并转发段没被识别）。
       */
      const why = `回复内容为空，已跳过（event ${eventId}）：${describeMsg(msg)}`;
      log(why);
      toHost('warn', why);
      return null;
    }
    toHost('debug', `回复上抛（event ${eventId}）：${contents.length} 段 `
      + `[${contents.map((c) => c.type).join(',')}]`);

    const replyId = `r${++replySeq}`;
    const result = new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingReplies.delete(replyId);
        log(`回复超时（event ${eventId}）`);
        resolve(null);
      }, REPLY_TIMEOUT);
      /**
       * 带上会话信息：`reply_result` 回来时要落一条发送统计，
       * 而那条 IPC 消息里只有 replyId，没有群号 / 用户号。
       */
      pendingReplies.set(replyId, { resolve, timer, ctx, raw: msg });
    });
    send({ type: 'reply', id: eventId, replyId, contents });
    return result;
  };
}

/* ---------------- 事件派发 ---------------- */

/** 锅巴把它的消息监听器挂在这个符号键上（`ChatService.attach()` 的 HMR 约定） */
const GUOBA_LISTENER = Symbol.for('guoba.chatService.listener');

/** 把插件返回的东西摊成锅巴认的 oicq 段（给 `#onMessage` 用） */
function toGuobaSegments (msg) {
  const out = [];
  const walk = (m) => {
    if (m === null || m === undefined || m === false) return;
    if (typeof m === 'string') {
      if (m) out.push({ type: 'text', text: m });
      return;
    }
    if (Buffer.isBuffer(m)) {
      out.push({ type: 'image', file: `base64://${m.toString('base64')}` });
      return;
    }
    if (Array.isArray(m)) {
      for (const i of m) walk(i);
      return;
    }
    if (typeof m !== 'object') return;
    const type = m.type ?? (m.file ? 'image' : '');
    if (type === 'text') {
      if (m.text) out.push({ type: 'text', text: String(m.text) });
      return;
    }
    if (type === 'at') {
      out.push({ type: 'at', qq: String(m.qq ?? m.id ?? ''), name: m.name ?? '' });
      return;
    }
    if (type === 'reply') {
      const id = String(m.id ?? '').trim();
      if (id) out.push({ type: 'reply', id });
      return;
    }
    if (type === 'image' || type === 'record' || type === 'video' || type === 'file') {
      let file = m.file;
      if (Buffer.isBuffer(file)) file = `base64://${file.toString('base64')}`;
      if (file) out.push({ type, file, name: m.name });
    }
  };
  walk(msg);
  return out;
}

/**
 * 把「我们刚发出去的那条」喂给锅巴的实时缓冲。
 *
 * roost 不会为**出站**消息 emit `message`，锅巴的 `#onMessage` 就永远收不到机器人
 * 自己说的话 —— 面板得重新加载才看得见，这就是用户说的「消息更新不及时」
 * （2026-11-30）。
 *
 * **只调锅巴挂在 `process[Symbol.for('guoba.chatService.listener')]` 上的那个回调，
 * 不 emit 事件**：emit 会让 TRSS 的 `lib/events/message.js` 对同一条再 `deal()` 一次，
 * 回声 / AI 类插件会把自己的回复当成新消息处理，直接自问自答。
 *
 * 喂不进去只影响面板实时性，不影响消息本身，所以整段包在 try 里。
 */
function feedGuobaSent (ctx, rawMsg, messageId) {
  try {
    /**
     * 没有官方 msg_id 就别喂。锅巴 `#push` 对空 id 不去重，面板会同时留着
     * 这条和随后拉到的历史那份（同一条显示两遍），而且点它复读时前端会
     * 因为「没有 id」直接忽略（2026-11-30 用户报）。宁可晚一拍等刷新。
     */
    const mid = String(messageId ?? '').trim();
    if (!mid || mid === 'sent' || mid === 'ok') return;
    const listener = process[GUOBA_LISTENER];
    if (typeof listener !== 'function' || !ctx) return;
    const selfId = String(ctx.selfId ?? getSelfId());
    const isGroup = ctx.type === 'group';
    const peerId = String(isGroup ? (ctx.groupId ?? '') : (ctx.userId ?? ''));
    if (!peerId) return;
    const segments = toGuobaSegments(rawMsg);
    if (!segments.length) return;

    const event = {
      post_type: 'message',
      message_type: isGroup ? 'group' : 'private',
      sub_type: isGroup ? 'normal' : 'friend',
      self_id: Number(selfId) || selfId,
      /** 自己发的：`#onMessage` 用 `user_id === self_id` 判 self */
      user_id: Number(selfId) || selfId,
      ...(isGroup ? { group_id: peerId } : { target_id: peerId }),
      message: segments,
      raw_message: '',
      time: Math.floor(Date.now() / 1000),
      /** 官方 msg_id：和历史那份用同一个 id，锅巴的 `#index` 才能去重 */
      message_id: mid,
      sender: { user_id: Number(selfId) || selfId, nickname: '' },
    };
    Promise.resolve().then(() => listener(event)).catch(() => { /* 锅巴内部出问题不影响发送 */ });
  } catch { /* 同上 */ }
}

async function handleEvent (msg) {
  const { id, ctx } = msg;
  const { selfId, userId, groupId } = ctx;
  const self = String(selfId);
  const isGroup = ctx.type === 'group';

  const member = {
    user_id: Number(userId) || userId,
    nickname: ctx.nickname || String(userId),
    card: '',
    is_owner: false,
    is_admin: false,
  };

  const reply = makeReply(id, ctx);
  /**
   * 每来一条消息就刷新一次 `gl` / `fl`：新群、新私聊的人这时候才出现在
   * chat-map 里，不刷的话面板要等下一次重启才看得到。
   */
  const selfBot = global.Bot?.bots?.[selfId] ?? global.Bot?.bots?.[self];
  if (selfBot) {
    try {
      fillContacts(selfBot, isGroup ? 'group' : 'user');
    } catch { /* 会话表读失败不该影响这条消息的处理 */ }
  }
  /** 收到一条消息就记一笔（锅巴首页的「今日收到」靠它） */
  incrMsg('receive:msg', ctx);

  /**
   * 事件里的 e.group / e.friend 与 registerBot 的 picker 同一套同步契约。
   *
   * `pickMember` 必须是「同步返回成员对象」的函数：TRSS 的 `prepareEvent()` 一看到
   * `data.group` 就调 `data.group.pickMember(data.user_id)` 来生成 `e.member`
   * （`lib/bot.js:422`）。这里以前写成 `(id) => member(id)` —— `member` 是上面那个
   * **对象**，于是每次群消息都在进插件之前抛 `TypeError: member is not a function`，
   * 宿主对外显示「消息处理失败」（2026-11-30 用户报，私聊不受影响）。
   */
  const memberOf = (id) => (String(id) === String(userId)
    ? member
    : { user_id: Number(id) || id, nickname: String(id), card: '', is_owner: false, is_admin: false });

  const peerInfo = isGroup
    ? { group_id: Number(groupId) || groupId, group_name: ctx.groupName || String(groupId) }
    : { user_id: Number(userId) || userId, nickname: ctx.nickname || String(userId) };

  const peer = {
    ...peerInfo,
    name: isGroup ? peerInfo.group_name : peerInfo.nickname,
    info: peerInfo,
    sendMsg: reply,
    sendFile: (file, name) => reply([{ type: 'file', file, name }]),
    pickMember: memberOf,
    /** 与 `pickGroup()` 那套一致：锅巴从 `e.group` 上也能要历史 */
    getChatHistory: chatHistory(peerInfo),
    getMemberMap: async () => new Map(),
    getMsg: async () => ({}),
    recallMsg: async () => ({ message_id: '' }),
    getInfo: async () => peerInfo,
  };

  const data = {
    post_type: 'message',
    message_type: ctx.type,
    sub_type: 'normal',
    time: Math.floor(Date.now() / 1000),
    self_id: Number(selfId) || selfId,
    message_id: ctx.messageId ?? `roost-${Date.now()}`,
    user_id: Number(userId) || userId,
    message: ctx.message,
    /**
     * roost 原文：锅巴 QQBot 档的 `#parseUpload` 会 JSON.parse 这个字段当上报原文，
     * 前端「查看 rawMsg / rawEvent」就显示它（见 `toDispatchContext` 里那份精简对象）。
     */
    ...(ctx.raw ? { raw: ctx.raw } : {}),
    raw_message: ctx.message
      .map((i) => (i.type === 'text' ? i.text : `[${i.type}]`))
      .join(''),
    sender: { user_id: Number(userId) || userId, nickname: ctx.nickname || String(userId) },
    /** 原生消息已经由 roost 投递，群里必须放行，否则 onlyReplyAt 会把命令挡掉 */
    atBot: ctx.atBot ?? true,
    reply,
    ...(isGroup
      ? { group_id: Number(groupId) || groupId, group_name: ctx.groupName, group: peer }
      : { friend: peer }),
  };

  // 补全 friend / member / group_name / sendFile 等
  global.Bot.prepareEvent(data);
  // prepareEvent 可能覆写 reply，这里再钉一次，确保走 IPC 而不是 TRSS 自己的发送栈
  data.reply = reply;

  /**
   * 锅巴把 `e.platform` 有值当成「这个平台发不了消息」，只往后台 `console.log`
   * 打印地址就返回（`apps/helper.js:69`、`apps/login.js:231`）—— 那是给官方
   * 无推送通道的沙盒平台准备的。我们不是，必须显式置空，否则指令「完成」了但
   * 一条消息都没有（2026-11-30 实测 `#锅巴帮助`）。
   */
  data.platform = undefined;

  toHost('debug', `派发 ${isGroup ? 'message.group.normal' : 'message.private'} `
    + `(event ${id})：reply 绑定=${data.reply === reply}，platform=${String(data.platform)}`);

  /*
   * 走原生事件链，不再自己 deal()。
   *
   * 原生 TRSS 的适配器收一条消息 = `Bot.em('message.group.normal', data)`，逐级
   * 冒泡到 `message`；挂在这个事件上有两个互不知情的消费者：
   *   1. lib/events/message.js → PluginsLoader.deal(e)（黑白名单→规则→执行）
   *   2. 锅巴 ChatService      → 规范化落库（「消息记录」页的数据源）
   * 以前我们直接 `await deal()` 绕过了事件，锅巴那条腿永远收不到，页面才空。
   * 改成 emit 后 deal 由 TRSS 自己的监听器触发一次，锅巴同时落库——这就是
   * 原生形状，也不会二次 deal（二次 deal 会在 loader.js:274 重定义 isSr 报错）。
   *
   * deal 变成 fire-and-forget 与原生一致：它内部对插件异常有 try/catch，
   * worker 顶层还有 unhandledRejection 兜底；而 dispatch 的返回值没人消费
   * （index.js 里 `await dispatch()` 后无条件 `return true`），所以 replied
   * 回执的时机不再重要。
   */
  const eventName = isGroup ? 'message.group.normal' : 'message.private';
  global.Bot.em(eventName, data);

  send({ type: 'done', id, replied: Boolean(data.logFnc) });
  return Boolean(data.logFnc);
}

/* ---------------- 启动 ---------------- */

let PluginsLoader = null;

function collectPlugins () {
  if (!PluginsLoader) return [];
  const map = new Map();
  for (const i of PluginsLoader.priority ?? []) {
    const key = i.key ?? i.name;
    if (!map.has(key)) map.set(key, { id: key, name: i.name, rules: 0, tasks: 0 });
    map.get(key).rules += i.plugin?.rule?.length ?? 0;
  }
  for (const i of PluginsLoader.task ?? []) {
    const key = i.key ?? i.name;
    if (map.has(key)) map.get(key).tasks++;
  }
  return [...map.values()];
}

function collectRules () {
  if (!PluginsLoader) return [];
  const out = [];
  for (const i of PluginsLoader.priority ?? []) {
    for (const r of i.plugin?.rule ?? []) {
      out.push({
        plugin: i.name ?? i.key,
        event: r.event ?? 'message',
        reg: String(r.reg?.source ?? r.reg),
        fnc: r.fnc,
        permission: r.permission ?? '',
      });
    }
  }
  return out;
}

/**
 * 把面板里填的主人 QQ 号写进 TRSS 的配置。
 *
 * 锅巴的 `getRealMasterList()` 读 `lib/config/config.js` 的 `config.master`
 * （形如 `{ botId: [uin] }`）。TRSS 出厂值是 `master: ["stdin:stdin"]` ——
 * 一个收不到私聊的假账号，于是「登录验证码」「改密码通知」「冻结通知」全都
 * 静默失败，只在 error.log 里留一句「安全通知未能送达主人」（2026-11-30 实测）。
 *
 * **不能直接 `cfg.master = ...`**：那是 Cfg 类上的 getter，赋值会抛
 * 「Cannot set property master of #<Cfg> which has only a getter」。
 * 它内部的逻辑是「先看 `other.masters` 缓存，没有才从 `other.master` 数组解析」，
 * 所以写入点是 `cfg.config['config.other'].masters` —— 那个 object 没有 getter。
 *
 * 只改内存不写 yaml：`other.yaml` 是用户的地盘，我们不该偷偷改；
 * worker 每次重载都会重新执行这段，效果等同持久化。
 */
async function applyMaster () {
  const uin = readMasterUin();
  const openid = readMasterOpenid();
  const masterId = openid || uin;
  if (!masterId) return;
  try {
    const { default: cfg } = await trssModule('lib/config/config.js');
    /**
     * 写入点必须是 `cfg.getYaml('config','other')` 返回的那个**引用**。
     *
     * `cfg.getAllCfg('other')` 是 `{...defSet, ...config}` 摊平出来的**新对象**，
     * 改它不落盘也没人看得见；`cfg.config['config.other']` 在第一次加载前是
     * undefined。`getYaml` 正好会「读文件 → 缓存到 this.config → 返回同一个引用」。
     */
    const other = cfg.getYaml?.('config', 'other');
    if (!other) throw new Error('读不到 config/other.yaml');
    const selfId = getSelfId();
    /**
     * masters 里写 openid：TRSS 的 `e.isMaster` 用 `e.user_id` 比对，
     * 官方接口只有 openid；QQ 号留给 masterQQs 兼容老插件。
     * 反查不到 openid（用户手填号）时才退回 QQ 号。
     */
    other.masters = { [selfId]: [masterId] };
    other.masterQQs = uin ? [asId(uin)] : [];
    log(`主人账号已设为 ${masterId}${uin && openid ? `（QQ ${uin}）` : ''}（锅巴的验证码与安全通知会发给它）`);
  } catch (err) {
    log(`写入主人账号失败：${err?.message ?? err}`);
  }
}

/** QQ 号能转数字就转数字：TRSS 内部比较时两种都有 */
function asId (v) {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : String(v);
}

async function boot () {
  ensureRendererConfig();

  // 1) 造出 Bot 实例。构造函数会建 express / http server，但不 listen 就不占端口。
  const { default: Yunzai } = await trssModule('lib/bot.js');
  global.Bot = new Yunzai();

  // 2) 配置 + 本地 KV + 退出钩子（init.js 顶层已顺带设好 logger）
  const { default: init } = await trssModule('lib/config/init.js');
  await init();
  /**
   * TRSS 的 LocalRedis（lib/config/redis.js）有 get/set/incrBy/multi，却漏了 mGet。
   * 锅巴 StatusService.getMsgStat() 用 `redis.mGet(keys)` 批量读消息统计，
   * 缺了会一直刷「读取消息统计失败：redis.mGet is not a function」，首页数字全是 0。
   * 用已有的 get() 补一个，语义等价；不改 TRSS 源码。
   */
  ensureRedisCompat(globalThis.redis);
  /**
   * TRSS 的 init.js 会把 process.title 改成「TRSS Yunzai v3.1.3 © 2023 - 2026…」，
   * 那是它自己的进程名，不该盖掉 roost 的 worker 名（任务栏/窗口标题会跟着变）。
   * 顶层那次改名在 init() 之前，会被它覆盖，所以这里再钉一次。
   */
  process.title = 'yunzai-compat-worker';

  // 3) 占位机器人，供 prepareEvent 通过
  const selfId = getSelfId();
  const selfBot = registerBot(selfId, process.env.ROOST_YUNZAI_SELF_NAME || 'Roost');
  /**
   * 一开始就把会话表灌进 `gl` / `fl`：锅巴的面板在机器人上线后立刻就会读
   * `Bot.getGroupMap()`，等它调 `getGroupMap()` 才填已经晚了（首屏是空的）。
   */
  try {
    fillContacts(selfBot, 'group');
    fillContacts(selfBot, 'user');
    log(`联系人已载入：${selfBot.gl.size} 个群 / ${selfBot.fl.size} 个好友`);
  } catch (err) {
    log('载入联系人失败', err?.message ?? err);
  }

  // 3.5) 把「主人」告诉 TRSS：锅巴的登录验证码与安全通知靠它发私聊
  await applyMaster();

  // 4) 扫 plugins 目录、收 rule、注册定时任务
  const { default: loader } = await trssModule('lib/plugins/loader.js');
  PluginsLoader = loader;
  await loader.load();

  /**
   * 5) 把 TRSS 的 HTTP 服务真正监听起来（默认 `cfg.server.port`）。
   *
   * **为什么必须有这一步**：锅巴这类插件启动时判断
   * `isTRSS && cfg.server.helloTRSS && Bot.express`，成立就走「共享端口」——
   * 把自己的路由挂到宿主的 `Bot.express`，**自己不 listen**，等宿主去开。
   * 兼容层以前从没调过 `serverLoad()`，于是锅巴打印了
   * `http://ip:2536/guoba` 却**没有任何进程监听 2536**，浏览器直接连不上
   * （2026-11-30 用户报「锅巴网页端打不开」）。
   *
   * 顺序照抄 TRSS 的 `Bot.run()`：init → serverLoad → 加载插件。
   * 这里因为要先让插件注册路由，所以放在 `loader.load()` 之后——
   * express 支持运行时追加路由，先监听后挂载同样有效。
   *
   * 起不来只记日志：端口被占不该把整个兼容层带崩。
   */
  try {
    const server = global.Bot?.server;
    if (server && !server.listening && typeof global.Bot.serverLoad === 'function') {
      await global.Bot.serverLoad();
      const addr = server.address();
      log(`TRSS HTTP 服务已监听 ${addr?.address ?? '?'}:${addr?.port ?? '?'}（锅巴等插件共用）`);
    }
    /**
     * **必须把 `stat.online` 抬到 2**，否则 HTTP 请求全部挂起。
     *
     * TRSS 的 `serverAuth` 第一行就是
     * `if (this.stat.online !== 2) return this.once('online', ...)` ——
     * 端口开了、请求进来了，但中间件在等一个永远不来的 `online` 事件，
     * 浏览器看到的就是「一直转圈 / 超时」（2026-11-30 实测：
     * netstat 显示 2536 LISTENING，curl 却 timeout）。
     *
     * TRSS 里这个值在 `run()` 末尾和 `emit('online')` 一起设。兼容层不跑
     * `Bot.run()`（它会把整个机器人循环拉起来），所以手动补这一步。
     *
     * 不补 `emit('online')`：那会让 TRSS 的 listener 走「上线通知」之类的
     * 真实业务，而这里的机器人是宿主 roost 在管，轮不到它发。
     */
    if (global.Bot?.stat) global.Bot.stat.online = 2;
  } catch (err) {
    log('TRSS HTTP 服务启动失败，锅巴等网页端会打不开', err?.message ?? String(err));
  }

  // 5) 事件监听（把 Bot.emit 接到 deal）。我们不 emit，但一起跑保证行为一致。
  try {
    const { default: ListenerLoader } = await trssModule('lib/listener/loader.js');
    await ListenerLoader.load();
  } catch (err) {
    log('事件监听加载失败（不影响命令）', err?.message ?? err);
  }

  const plugins = collectPlugins();
  const rules = collectRules();
  send({
    type: 'ready',
    cwd: RT,
    plugins,
    rules,
    normalizers: {
      sr: String(PluginsLoader.srReg ?? ''),
      zzz: String(PluginsLoader.zzzReg ?? ''),
    },
  });
}

/* ---------------- 进程级接线 ---------------- */

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'event') {
    handleEvent(msg).catch((err) => {
      log(`事件处理失败：${err?.stack ?? err}`);
      send({ type: 'fault', id: msg.id, message: err?.message ?? String(err) });
    });
    return;
  }

  if (msg.type === 'call') {
    handleCall(msg).catch((err) => {
      send({ type: 'call_result', reqId: msg.reqId, ok: false, error: err?.message ?? String(err) });
    });
    return;
  }

  if (msg.type === 'reply_result') {
    const p = pendingReplies.get(msg.replyId);
    if (!p) return;
    clearTimeout(p.timer);
    pendingReplies.delete(msg.replyId);
    /** 只有真的发出去了才算发送统计 */
    if (msg.ok) {
      incrMsg('send:msg', p.ctx || {});
      feedGuobaSent(p.ctx, p.raw, msg.messageId);
    }
    else toHost('warn', `回复回执失败（replyId ${msg.replyId}）：宿主没发出去`);
    p.resolve(msg.ok ? (msg.messageId ?? 'ok') : null);
    return;
  }

  if (msg.type === 'api_response') {
    const p = pendingApis.get(msg.reqId);
    if (!p) return;
    clearTimeout(p.timer);
    pendingApis.delete(msg.reqId);
    /** 主动发送（sendMsg / sendFile）成功时同样计入发送量 */
    if (msg.ok && p.meta) {
      incrMsg('send:msg', {
        selfId: getSelfId(),
        groupId: p.meta.group_id,
        userId: p.meta.user_id,
      });
    }
    p.resolve(msg.ok ? msg.data : null);
    return;
  }

  if (msg.type === 'shutdown') {
    process.exit(0);
  }
});

/** 父进程没了就跟着退，避免变成孤儿进程 */
process.on('disconnect', () => process.exit(0));

/**
 * 插件的异步异常不能把 worker 打死 —— 打死了宿主只看到一次重启，
 * 用户看到的是「命令突然没反应」。记日志后继续跑。
 */
process.on('uncaughtException', (err) => {
  log(`未捕获的异步异常（继续运行）：${err?.stack ?? err}`);
});
process.on('unhandledRejection', (err) => {
  log(`未处理的 Promise 拒绝（继续运行）：${err?.stack ?? err}`);
});

process.title = 'yunzai-compat-worker';

/** 只有被 `fork()` 拉起（带 IPC 通道）时才启动；被普通 import 时什么都不做 */
if (typeof process.send === 'function') {
  boot().catch((err) => {
    log(`启动失败：${err?.stack ?? err}`);
    send({ type: 'boot_error', message: err?.message ?? String(err), stack: String(err?.stack ?? '') });
    process.exit(1);
  });
}
