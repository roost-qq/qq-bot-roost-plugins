#!/usr/bin/env node
/**
 * 刷抖音（标准 MCP server，stdio，零 npm 依赖）
 * ==============================================
 *
 * 协议只有 initialize / tools/list / tools/call / ping 四件事。日志全走 stderr，
 * stdout 是 JSON-RPC 通道——往里打一行中文就会把整条连接搞坏。
 *
 * 与原 aurabot 内置模块的差别：宿主 API 那一层换成 roost 的 /v1 通道
 * （host-bridge.mjs），业务规则（duty.mjs）、浏览器 CDP（browser.mjs）、
 * 抖音站点解析（site.mjs）一行没动。
 *
 * 手动联调：
 *   node server.mjs --list
 *   node server.mjs --call recent '{}'
 *   node server.mjs --call watch '{"link":"https://www.douyin.com/video/7675..."}'
 */

import process from 'node:process';
import { readFileSync, writeFileSync, mkdirSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readConfig } from './lib/config.mjs';
import { createLiveConfig } from './lib/live-config.mjs';
import { createHostBridge } from './lib/host-bridge.mjs';
import { createDouyin } from './lib/duty.mjs';
import { createToolbox, DouyinError } from './lib/tools.mjs';
import { createUiActions } from './lib/ui-actions.mjs';
import { createUiData } from './lib/ui-data.mjs';
import { createLogger, resolveDataDir } from './lib/paths.mjs';
import { setDataDir } from './lib/host-shim.mjs';
import { createLoginMeta } from './lib/login-meta.mjs';
import { createOwnerStore } from './lib/owner-store.mjs';
import { createWorkLock } from './lib/work-lock.mjs';
import { createCenterRunner } from './lib/subscription.mjs';

/** 版本以 plugin.json 为唯一真相（避免两处漂移）。 */
const MANIFEST = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));
  } catch { return {}; }
})();
const SERVER = { name: MANIFEST.id || 'douyin', version: String(MANIFEST.version || '0') };

const HERE = fileURLToPath(new URL('.', import.meta.url));

/**
 * 宿主数据目录（`~/.dsh/dsh-roost` 这种），运行时文件全落这里。
 *
 * 推断规则只写在 `lib/paths.mjs` 一份：面板按钮走进程内动作（`ui/main.mjs`），
 * 两种形态必须落到同一个目录，否则浏览器 profile 与 `douyin.json` 会各有一份。
 *
 * 记住「不能只读 `ROOST_LAUNCHER_DIR`」这条：宿主启动扩展子进程时并没有把
 * 它传下来（`ext-launcher.mjs` 只注入 token / API 地址 / 扩展 id 和一张系统
 * 变量白名单）。回退成「扩展目录」的后果是 528MB 的浏览器 profile 写进
 * `extensions/douyin/`，插件哈希被污染、日志也落不下来（2026-11-28 真机踩过）。
 */
const DATA_DIR = resolveDataDir(HERE);
/**
 * 子进程里写 `process.env.AURABOT_DATA_DIR` 本来只影响自己，但两边共用
 * `host-shim.mjs`，统一走 `setDataDir()` 就不必记「哪个形态可以写环境」。
 * 见 `lib/host-shim.mjs` 顶部那段事故记录。
 */
setDataDir(DATA_DIR);

/**
 * 日志：同时写 stderr 与数据目录下的 douyin.log。
 *
 * 宿主的扩展子进程用 `stdio: inherit`，图形界面启动时 stderr 没有地方去，
 * 出了问题只能靠猜。落一份到数据目录（不在扩展目录，不污染插件哈希）。
 */
const log = createLogger({ file: join(DATA_DIR, 'douyin.log'), echo: true });
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

/**
 * 单实例锁（独占创建，抢不到的待命）。
 * ==================================
 *
 * 宿主保存设置后会 `mcpManager.restart(id)`；几次保存挤在一起时，会同时拉起
 * 两个同样的进程。后果不是「多花点内存」——两边各开一个浏览器（占着同一份
 * 资料目录）、各写一份状态快照，面板就在「浏览器运行中 / 未启动」「有历史 /
 * 还没刷过」之间乱跳，动作还会随机落到没浏览器的那一份上。
 *
 * 规矩：抢到锁的负责定时刷、面板动作、状态快照与浏览器；抢不到的不碰这些，
 * 只应答协议，锁空出来再接手（重启时旧进程退出，新进程几秒内就能上位）。
 */
const LOCK_FILE = join(DATA_DIR, 'douyin.instance');
/** 心跳比判定阈值短一截：进程卡住不心跳才会被判过期。 */
const LOCK_STALE_MS = 150_000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function acquireInstance() {
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(LOCK_FILE, payload, { flag: 'wx' });
      return true;
    } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      let info = null;
      try { info = JSON.parse(readFileSync(LOCK_FILE, 'utf8')); } catch { info = null; }
      if (!info || typeof info !== 'object') {
        /**
         * 读不出内容不代表锁过期：另一个进程可能刚用 `wx` 创建、还没写完。
         * 以前这里一律当过期，于是两边同时抢到锁、各起一个浏览器 —— 正是
         * 「双实例」的真正来路。按文件时间判断，年轻的一律让。
         */
        let age = 0;
        try { age = Date.now() - statSync(LOCK_FILE).mtimeMs; } catch { age = LOCK_STALE_MS + 1; }
        if (age < 10_000) return false;
      } else if (pidAlive(Number(info.pid)) && Date.now() - Number(info.at || 0) <= LOCK_STALE_MS) {
        return false;
      }
      try { rmSync(LOCK_FILE, { force: true }); } catch { /* 下一轮再试 */ }
    }
  }
  return false;
}

function releaseInstance() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const info = JSON.parse(readFileSync(LOCK_FILE, 'utf8'));
    if (Number(info?.pid) === process.pid) rmSync(LOCK_FILE, { force: true });
  } catch { /* 锁已经不在了，或不是自己的 */ }
}

function refreshInstance() {
  try { writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch { /* 写不进去不影响干活 */ }
}

/** 本进程启动时刻：写进面板，用来判断「新代码到底生效了没」。 */
const STARTED_AT = Date.now();

/** 面板状态快照：duty 的状态 + 这一份进程的启动时刻。 */
const stateSnapshot = () => ({ ...dy.state(), startedAt: STARTED_AT, pid: process.pid });

/** 本进程是否在干活。待命进程只应答协议，不碰浏览器、不写快照。 */
let leader = false;
let heartbeat = null;
let standbyTimer = null;

/** 配置：面板改设置后由 live-config 热读覆盖，不重启子进程。 */
let cfg = readConfig(process.env);

/** 宿主通道：人格决策 / 主动推送 / 扩展记忆 / 直发消息。 */
const bridge = createHostBridge(process.env, { log });

/**
 * 订阅中心状态机：启动与配置热读后自检并注册来源。
 * 开关默认关（useSubscriptionCenter=false）时不发任何网络请求；状态变化才 warn 一次。
 */
const centerRunner = createCenterRunner({ getConfig: () => cfg, center: bridge.subscription, log });

/**
 * 主人的抖音号：核对结果写进宿主数据目录（不进扩展目录，避免污染插件哈希）。
 *
 * 读写逻辑在 `lib/owner-store.mjs`：面板按钮（进程内动作）也会核对主人号，
 * 两边必须看同一份文件，并且能立刻读到对方刚写的值。
 */
const ownerStore = createOwnerStore({ dir: DATA_DIR, log });
cfg.douyin.owner = ownerStore.get();

const setOwner = (next) => {
  const v = ownerStore.save(next);
  cfg.douyin.owner = v;
  try {
    ui?.setMeta({ owner: { nickname: v.nickname || '', input: v.confirmedInput || v.input || '' } });
  } catch { /* 面板数据不可用时忽略 */ }
};

/** 业务核心：规则一行没改，只换注入的依赖。 */
const dy = createDouyin({
  getConfig: () => cfg,
  getSettings: () => cfg,
  setOwner,
  hub: bridge.hub,
  memory: bridge.memory,
  proactive: bridge.proactive,
  center: {
    state: () => centerRunner.state(),
    publishShare: (x) => centerRunner.publishShare(x),
    reRegister: () => centerRunner.reRegister(),
  },
  log: { info: log, warn: (...a) => log(`警告：${a.join(' ')}`), debug: () => {} },
});

const box = createToolbox({ dy, getConfig: () => cfg, log });
const ui = createUiData({ dir: HERE, log });
/**
 * 跨进程工作锁：面板按钮走进程内动作（`ui/main.mjs`）时也有自己的一份 `dy`，
 * 它内部的 `busy` 与这里互不可见。谁要动浏览器（刷一轮、看私信、登录…）都
 * 得先抢这把锁，否则两个进程会同时操作同一个标签页、各写一份 `douyin.json`。
 */
const workLock = createWorkLock({ dir: DATA_DIR, log });
let uiActions = null;

/**
 * 扫码状态落面板：只写标量与标记，截图本身落 ui/qr.png。
 * 截图是 base64 data URL（几十万字符），写进 ui-data.json 会把面板数据撑爆。
 *
 * 版本号去抖在 `lib/login-meta.mjs`：面板按钮现在走进程内动作
 * （`ui/main.mjs`），两边都要生成这份元数据。复制一份必然漂移 ——
 * 一边改了去抖、另一边继续闪，正是之前二维码一直闪的原因。
 */
const loginMeta = createLoginMeta();

/** 面板动作（原 index.mjs 的 9 条 route）：全部落到 dy 的方法上。 */
const PANEL_ACTIONS = {
  state: async () => ui.setMeta({ state: stateSnapshot() }),
  account: async () => {
    const r = await dy.account(true);
    ui.setMeta({ account: r });
    return r;
  },
  /**
   * 扫码 / 窗口登录。
   * `payload.visible = true`：把浏览器窗口挪到屏幕上，主人在窗口里直接登录
   * （扫码、手机号、验证码都在真窗口里做）。二维码先就绪再挪窗，一抬头就能扫。
   */
  login: async (it) => {
    const visible = Boolean(it?.payload?.visible);
    const r = await dy.loginStep(true);
    if (r?.shot) ui.saveQr(r.shot);
    if (visible) {
      try { await dy.showWindow(true); } catch (e) { log(`登录窗口没能挪到屏幕上：${e?.message ?? e}`); }
    }
    const meta = loginMeta(r, visible);
    ui.setMeta({ login: meta });
    return { ...meta, message: visible && !r?.loggedIn ? '浏览器窗口已打开，请在窗口里登录' : meta.message };
  },
  login_status: async () => {
    const r = await dy.loginStep(false);
    if (r?.shot) ui.saveQr(r.shot);
    const meta = loginMeta(r);
    ui.setMeta({ login: meta });
    return meta;
  },
  /**
   * 窗口显隐。
   * 参数在 `payload.visible` 里（不是顶层 visible）——之前读错一层，
   * 收起永远被当成「显示」，表现就是点「收起窗口」毫无反应。
   */
  window: async (it) => dy.showWindow(it?.payload?.visible !== false),
  run: async () => dy.browse({ ownerAsked: true }),
  dms: async () => dy.checkOwnerDms('主人要求'),
  comment_replies: async () => dy.checkCommentReplies('主人要求'),
  /** 发张卡片试试：不占分享额度、不发站内，只验证卡片链路（与 ui/main.mjs 同实现） */
  test_share: async () => dy.testShare({}),
  confirm_owner: async (it) => {
    const r = await dy.confirmOwner(String(it?.input ?? cfg.douyin.owner.input ?? ''));
    ui.setMeta({
      owner: r.ok
        ? { nickname: r.owner?.nickname || '', input: r.owner?.confirmedInput || it?.input || '' }
        : { nickname: cfg.douyin.owner.nickname || '', input: cfg.douyin.owner.input || '' },
    });
    return r;
  },
};

/** 动作返回里取一句能给主人看的话（字符串 / {message} / {why} 三种都认）。 */
function resultMessage(r) {
  if (typeof r === 'string') return r.slice(0, 200);
  if (r && typeof r === 'object') return String(r.message || r.why || '').slice(0, 200);
  return '';
}

/**
 * 每个动作进出都落一行日志，并把**真实结果**写进面板数据。
 *
 * 宿主的 `extensions.ui.action` 是「投递即返回」，只回一句「已交给扩展，
 * 几秒后刷新看结果」——结果本身没回来，于是「点刷一轮没反应」：扩展当场
 * 就回了「抖音没打开」，只是没送到界面上。这里把结果落到 `lastAction`，
 * 面板循着它把原话显示出来。
 */
/**
 * 要动浏览器页面的动作：必须抢跨进程工作锁。
 *
 * 不加锁的话，「面板点刷一轮」（进程内动作）与「定时刷」（本进程）会同时
 * 跑：两个 CDP 连接操作同一个标签页、两条链路各写一份 `douyin.json`。
 * 值不是锁名，是抢不到时给人看的「正在…」。
 *
 * `state` / `account` / `login_status` / `window` 不进这张表：它们只读状态、
 * 查登录态、显隐窗口，与刷视频并发不会互相破坏；加锁反而会让「收起窗口」
 * 在刷一轮期间点不动。
 */
const HEAVY_ACTIONS = {
  login: '登录',
  run: '刷抖音',
  dms: '看私信',
  comment_replies: '看评论回复',
  confirm_owner: '核对主人号',
};

const ACTIONS = Object.fromEntries(Object.entries(PANEL_ACTIONS).map(([name, fn]) => [name, async (it) => {
  const t0 = Date.now();
  log(`动作开始：${name}`);
  /**
   * 动作结束后重写一次状态快照。
   * 否则面板上的「浏览器运行中 / 已有登录」会停在几分钟前：浏览器明明连着，
   * 界面却显示「未启动」（`browserOpen` 只在算 state 的那一刻取值）。
   */
  const snapshot = (lastAction) => {
    try { ui?.setMeta({ state: stateSnapshot(), lastAction }); } catch { /* 面板数据写失败不影响动作 */ }
  };
  try {
    const busyName = HEAVY_ACTIONS[name];
    const r = busyName ? await workLock.withLock(busyName, () => fn(it)) : await fn(it);
    const message = resultMessage(r);
    snapshot({ name, ok: r?.ok !== false, message, at: Date.now(), ms: Date.now() - t0 });
    log(`动作结束：${name}（${Date.now() - t0}ms）${message ? `：${message}` : ''}`);
    return r;
  } catch (e) {
    const message = String(e?.message ?? e).slice(0, 200);
    snapshot({ name, ok: false, message, at: Date.now(), ms: Date.now() - t0 });
    log(`动作异常：${name}（${Date.now() - t0}ms）：${message}`);
    throw e;
  }
}]));

/** 配置热读：宿主写 config.json 后，下一次工具调用与定时器都能看到。 */
let wasEnabled = null;
const refreshConfig = createLiveConfig({
  /**
   * 必须传**自己算出来的**数据目录。宿主没有把 `ROOST_LAUNCHER_DIR` 传下来，
   * 原来这里写 `process.env.ROOST_LAUNCHER_DIR` 等于空值，`createLiveConfig`
   * 直接返回一个恒 false 的空函数 —— 面板改了设置永远读不到，只能等重启。
   */
  dataDir: DATA_DIR,
  id: MANIFEST.id || 'douyin',
  apply(values) {
    const env = { ...process.env, ROOST_EXT_CONFIG: JSON.stringify(values || {}) };
    cfg = readConfig(env);
    /** 主人号可能刚被面板动作（另一侧）核对过，重读同一份文件 */
    cfg.douyin.owner = ownerStore.get();
    /** 总开关从开变关时把浏览器收掉；从关变开不动它（可能正等着登录） */
    const enabled = Boolean(cfg.douyin.enabled);
    if (wasEnabled === true && !enabled) dy.dispose();
    wasEnabled = enabled;
    /** 开关改了，定时器跟着启停 */
    syncTimer();
    /** 开关 / 分享目标 / 试运行变了都重查订阅中心；签名没变时 runner 自己跳过重复注册 */
    void centerRunner.selfCheck().catch((e) => log(`订阅中心自检出错：${e?.message ?? e}`));
    try { ui.setMeta({ state: stateSnapshot() }); } catch { /* 面板数据写失败不影响动作 */ }
  },
});

/** 每分钟一跳：原 api.every(60_000, dy.tick)。 */
let timer = null;
function syncTimer() {
  const on = Boolean(cfg.douyin.enabled);
  if (on && !timer) {
    timer = setInterval(() => {
      refreshConfig();
      /**
       * 抢不到锁说明面板那边正在刷（进程内动作）。这一分钟跳过就好：
       * 硬跑会和对方同时操作同一个标签页，还各写一份 `douyin.json`。
       */
      workLock.withLock('定时刷', () => dy.tick())
        .then((r) => { if (r && r.ok === false && r.message) log(`定时刷跳过：${r.message}`); })
        .catch((e) => log(`定时刷出错：${e?.message ?? e}`));
    }, 60_000);
    timer.unref?.();
    log('定时刷已启动（每分钟检查一次）');
  } else if (!on && timer) {
    clearInterval(timer);
    timer = null;
    log('定时刷已停止');
  }
}

function ok(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg ?? {};
  if (id === undefined || id === null) {
    if (method && !String(method).startsWith('notifications/')) log(`忽略通知 ${method}`);
    return;
  }
  if (method === 'initialize') {
    return ok(id, {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: SERVER,
    });
  }
  if (method === 'ping') return ok(id, {});
  if (method === 'tools/list') return ok(id, { tools: box.tools });
  if (method === 'tools/call') {
    /** 待命进程不执行工具：它没有浏览器，跑了只会两头打架 */
    if (!leader) {
      return ok(id, {
        content: [{ type: 'text', text: '抖音扩展有另一个实例在运行，这个进程在待命。稍等几秒再试，或重启 DSH。' }],
        isError: true,
      });
    }
    refreshConfig();
    const name = String(params?.name ?? '');
    try {
      const text = await box.call(name, params?.arguments ?? {});
      return ok(id, { content: [{ type: 'text', text: String(text) }] });
    } catch (e) {
      const message = e instanceof DouyinError
        ? `${e.message}${e.hint ? `（${e.hint}）` : ''}`
        : `扩展出错了：${e?.message ?? e}`;
      log(`工具 ${name} 失败：${message}`);
      return ok(id, { content: [{ type: 'text', text: message }], isError: true });
    }
  }
  return fail(id, -32601, `没有方法 ${method}`);
}

async function cli(argv) {
  if (argv.includes('--list')) {
    for (const t of box.tools) console.log(`${t.name}\t${t.description.slice(0, 60)}…`);
    return;
  }
  const i = argv.indexOf('--call');
  if (i < 0) {
    console.error('用法：node server.mjs [--list | --call <tool> <json>]');
    process.exitCode = 2;
    return;
  }
  const name = argv[i + 1];
  let args = {};
  try { args = JSON.parse(argv[i + 2] ?? '{}'); } catch {
    console.error('参数不是合法 JSON');
    process.exitCode = 2;
    return;
  }
  try {
    const text = await box.call(name, args);
    console.log(text);
    console.error(`\n[${Buffer.byteLength(String(text), 'utf8')} 字节]`);
  } catch (e) {
    console.error(`失败：${e?.message ?? e}`);
    process.exitCode = 1;
  }
}

function serve() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch {
        log('收到一行不是 JSON 的输入，已忽略');
        continue;
      }
      handle(msg).catch((e) => {
        log(`处理 ${msg?.method} 出错：${e?.message ?? e}`);
        if (msg?.id !== undefined) fail(msg.id, -32603, `内部错误：${e?.message ?? e}`);
      });
    }
  });
  const bye = () => {
    /* 只断开 CDP，窗口留着：宿主因为改设置重启扩展时，不该把主人的浏览器也带走 */
    dy.dispose({ keepWindow: true });
    bridge.close();
    releaseInstance();
    process.exit(0);
  };
  process.stdin.on('end', bye);
  process.on('exit', () => { if (leader) releaseInstance(); });
  process.stdout.on('error', () => process.exit(0));

  log(`数据目录：${DATA_DIR}`);
  leader = acquireInstance();
  if (leader) {
    startWork();
    return;
  }
  log(`另一个实例正在运行（${LOCK_FILE}），本进程待命：不起定时刷、不碰浏览器、不写面板状态`);
  standbyTimer = setInterval(() => {
    if (!acquireInstance()) return;
    clearInterval(standbyTimer);
    standbyTimer = null;
    log('前一个实例已退出，本进程接手');
    startWork();
  }, 8000);
  standbyTimer.unref?.();
}

/** 真正开始干活：热读配置、起定时刷、接面板动作、写首份状态快照。 */
function startWork() {
  leader = true;
  refreshInstance();
  heartbeat = setInterval(refreshInstance, 20_000);
  heartbeat.unref?.();

  refreshConfig();
  syncTimer();
  /** 启动时自检一次（refreshConfig 只在文件变了才 apply；这里保证开局也有一次状态） */
  void centerRunner.selfCheck().catch((e) => log(`订阅中心自检出错：${e?.message ?? e}`));
  uiActions = createUiActions({
    env: process.env,
    handlers: ACTIONS,
    log,
  });
  const started = uiActions.start();
  log(started
    ? '面板动作通道已接上'
    : `面板动作通道未就绪：API 地址${process.env.ROOST_API_URL ? '有' : '缺'}，令牌${process.env.ROOST_API_TOKEN ? '有' : '缺'}（面板按钮会一直排队到过期）`);
  ui.setMeta({ state: stateSnapshot() });
  log(`就绪（${box.tools.length} 个工具，定时刷${timer ? '开启' : '关闭'}，浏览器后端 ${cfg.browser.useDshSidebar ? '侧边共享' : '专用'}）`);

  /**
   * 上一次可能是「改设置 → 宿主重启扩展」，窗口没关。这里悄悄接回来，
   * 面板才不会在浏览器明明开着时显示「未启动」。
   */
  void dy.reconnect?.().then((back) => {
    if (!back) return;
    try { ui.setMeta({ state: stateSnapshot() }); } catch { /* 快照写失败不影响干活 */ }
    log('已接回上次开着的浏览器窗口');
  }).catch(() => { /* 接不回就等下一次动作自己启动 */ });
}

const argv = process.argv.slice(2);
if (argv.length) cli(argv).catch((e) => { console.error(e); process.exitCode = 1; });
else serve();
