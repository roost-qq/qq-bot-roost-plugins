/**
 * 进程内动作（`ui.runtime: "inprocess"`）
 * ======================================
 *
 * 这个文件由**宿主进程** `import()`，不是 MCP server 的一部分。宿主调
 * `createActions()`，拿到一组函数直接绑到面板按钮上 —— 点一下就是一次普通
 * 函数调用，没有队列、没有轮询，返回值立刻回到页面。
 *
 * ## 为什么要有这个文件
 *
 * 扩展是 stdio MCP server，管道两端是「子进程 stdin/stdout」和 DSH 的
 * `dsh-mcp-client`。我们在 DSH 里是插件，**拿不到子进程句柄**：`mcpManager`
 * 只给了 `restart()`，没有 `callTool`。所以面板按钮此前只能「入队 + 子进程
 * 长轮询取走」，回执永远是宿主那句「已交给扩展，几秒后刷新看结果」。
 *
 * B 站扩展（`extensions/bili`）早就换成了这条路：`ui.runtime: "inprocess"`
 * + `ui/main.mjs`，面板按钮全在宿主进程里实现。宿主那边也写明了：
 * 「MCP 子进程拿不到同步回执」。所以这里照同一套做。
 *
 * ## 两个必须遵守的约束
 *
 * 1. **页面里的 fetch 垫片有 20 秒硬超时**（`ext-page-shim.js`），而宿主给
 *    面板动作的 `runInProcessAction` 放宽到了 150 秒。两者不一致 —— 跑模型
 *    的「刷一轮」要一两分钟，页面会先断。所以：**短动作同步返回，长动作
 *    立刻返回「已开始」**，真实结果写 `lastAction`，前端 `followAction()`
 *    每 1.2 秒读一次面板数据就能拿到（与之前走队列时同一套显示逻辑）。
 *
 * 2. **`config` / `secrets` 是活引用**，宿主每次点击前原地更新
 *    （`ext-inprocess.js` 的 `ctxOf`）。所以读配置一律写 `config.xxx`，
 *    不要在 `createActions()` 里把值抠出来存成局部变量 —— 那样面板上改了
 *    设置，按钮用的还是旧值。
 *
 * ## 与子进程的分工
 *
 *   · 子进程：定时刷、MCP 工具、写 `lastAction` 之外的业务状态；
 *   · 本文件：面板按钮，尤其是「点一下就该有反应」的那些。
 *
 * 两边各有一份 `duty` 实例，`busy` 变量互不可见，所以动浏览器的长动作都
 * 套 `work-lock.mjs` 的跨进程文件锁，避免两个进程同时操作同一个标签页。
 */

import process from 'node:process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLogger, resolveDataDir } from '../lib/paths.mjs';
import { setDataDir } from '../lib/host-shim.mjs';
import { readConfig } from '../lib/config.mjs';
import { createHostBridge } from '../lib/host-bridge.mjs';
import { createDouyin } from '../lib/duty.mjs';
import { createUiData } from '../lib/ui-data.mjs';
import { createLoginMeta } from '../lib/login-meta.mjs';
import { createWorkLock } from '../lib/work-lock.mjs';
import { createOwnerStore } from '../lib/owner-store.mjs';

/** `ui/main.mjs` 的上一级就是扩展根目录（`ui/` 的父目录） */
const HERE = fileURLToPath(new URL('..', import.meta.url));
/** 模块加载时刻：写进面板，用来判断「这次到底加载的是新代码还是旧的」 */
const BOOT_AT = Date.now();

/** 从动作返回里取一句能给主人看的话（字符串 / {message} / {why} 三种都认）。 */
function messageOf(r) {
  if (typeof r === 'string') return r.slice(0, 200);
  if (r && typeof r === 'object') return String(r.message || r.why || '').slice(0, 200);
  return '';
}

/**
 * @param {{
 *   config?: object, secrets?: object, env?: object, log?: Function,
 *   id?: string, systemTurn?: Function,
 * }} ctx
 * @returns {Record<string, (payload?: object) => Promise<object>>}
 */
export function createActions({
  config = {}, secrets = {}, env = {}, log = () => {}, id = 'douyin', systemTurn = null,
} = {}) {
  /**
   * 数据目录与子进程必须是同一个：浏览器 profile、`douyin.json`、日志都在
   * 里面。宿主不给 `ROOST_LAUNCHER_DIR`，只能按装在
   * `<数据目录>/extensions/<id>` 这条结构往上推（见 `lib/paths.mjs`）。
   */
  const DATA_DIR = resolveDataDir(HERE);
  /**
   * 把数据目录交给 `duty.mjs` / `host-shim.mjs` 的 `dataDir()`。
   *
   * **只能显式注入，绝不能写 `process.env`**：这个文件跑在宿主进程里，
   * 写环境变量等于改 DSH 主进程的全局状态。同进程的 aurabot 插件读的
   * 正是 `AURABOT_DATA_DIR`，会跟着把数据写进我们的目录 ——
   * 2026-11-29 就是这样把 `usage.json` 写成了 aurabot 格式，
   * 面板 `/status` 整页 500。
   */
  setDataDir(DATA_DIR);

  const fileLog = createLogger({ file: join(DATA_DIR, 'douyin.log'), echo: false });
  /** 同时落文件与宿主日志：图形界面里 stderr 看不到，文件是唯一可靠的现场 */
  const logTo = (m) => {
    const text = String(m ?? '');
    fileLog(text);
    try { log(`[面板] ${text}`); } catch { /* 宿主日志写不进去不影响动作 */ }
  };

  const owner = createOwnerStore({
    dir: DATA_DIR,
    log: logTo,
    onChange: (v) => {
      try {
        ui.setMeta({ owner: { nickname: v.nickname || '', input: v.confirmedInput || v.input || '' } });
      } catch { /* 面板数据写失败不影响写入 */ }
    },
  });

  /**
   * 配置：宿主把扁平 values 放在 `config` 这个活引用里。
   *
   * `duty` 里 `getConfig()` 一轮要调几十次，所以按 JSON 串做记忆 —— 面板改
   * 一个值，串变了，下一次调用就读到新值；没改就直接复用上次解析结果。
   */
  let cfgKey = '\u0000';
  let cfgValue = null;
  const cfgOf = () => {
    const key = JSON.stringify(config || {});
    if (key !== cfgKey) {
      cfgKey = key;
      cfgValue = readConfig({ ROOST_EXT_CONFIG: key });
    }
    /** 主人的抖音号在另一侧可能刚被核对过，每次都取最新的 */
    cfgValue.douyin.owner = owner.get();
    return cfgValue;
  };

  const ui = createUiData({ dir: HERE, log: logTo });
  const bridge = createHostBridge(env || process.env, { log: logTo });
  const lock = createWorkLock({ dir: DATA_DIR, log: logTo });
  const loginMeta = createLoginMeta();

  /**
   * 刷一轮用哪个会话。
   *
   * 宿主给进程内动作注入的 `systemTurn` 走 `agentFor()` + `turns.run()`：
   * 会话是 `system:douyin`，带名字（「QQ · 刷抖音」）与 `kind: 'system'`，
   * 侧栏显示正常，重启后还能接着用。
   *
   * 默认的 HTTP 那条（`/v1/agent.new` → prompt → close）不写 sessions.json，
   * 侧栏里就留下一个「未分组 / 未命名」的空壳，点开报
   * `session "douyin-duty-xxx" not found`（2026-11-29 真机看到的就是它）。
   * 子进程拿不到 `systemTurn`，定时刷仍走 HTTP。
   */
  const hub = typeof systemTurn === 'function'
    ? {
      ...bridge.hub,
      runSystemTurn: (name, windowName, body, opts = {}) => systemTurn(name, body, {
        timeoutMs: opts.timeoutMs || 180_000,
        windowName,
      }),
    }
    : bridge.hub;

  const dy = createDouyin({
    getConfig: cfgOf,
    getSettings: cfgOf,
    setOwner: (next) => owner.save(next),
    hub,
    memory: bridge.memory,
    proactive: bridge.proactive,
    log: {
      info: logTo,
      /** duty 里是 `log.warn('…', error.message)` 两参形态，这里拼成一行 */
      warn: (...a) => logTo(`警告：${a.filter(Boolean).join(' ')}`),
      debug: () => {},
    },
  });

  /**
   * 面板状态快照。
   *
   * `busy` 要合并跨进程锁：子进程正在刷时，这边的 `duty` 认为自己是闲的，
   * 直接用它写出来的值会让面板显示「空闲」，主人再点一次就撞锁。
   */
  const snapshot = () => {
    const st = dy.state();
    const work = lock.peek();
    return {
      ...st,
      busy: Boolean(st.busy) || Boolean(work),
      busyBy: work?.name || '',
      startedAt: BOOT_AT,
      pid: process.pid,
    };
  };

  /**
   * 动作结果写进面板：`state` 让「浏览器运行中 / 已有登录」立刻刷新，
   * `lastAction` 让前端 `followAction()` 拿到这个动作的真实回话。
   */
  function record(name, ok, message, t0) {
    const lastAction = {
      name,
      ok,
      message: String(message || '').slice(0, 200),
      at: Date.now(),
      ms: Date.now() - t0,
    };
    try {
      ui.setMeta({ state: snapshot(), lastAction });
    } catch (e) {
      logTo(`写面板数据失败：${e?.message ?? e}`);
    }
    return lastAction;
  }

  /** 正在跑的长动作：同名连点不叠加（刷一轮点三下不该刷三轮）。 */
  const running = new Set();

  /**
   * 短动作：等结果再返回。
   *
   * 上限是页面垫片的 20 秒，所以只放「查登录态 / 开关窗口 / 读状态」这类。
   */
  async function direct(name, fn) {
    const t0 = Date.now();
    try {
      const r = await fn();
      record(name, r?.ok !== false, messageOf(r), t0);
      return r && typeof r === 'object' ? r : { ok: true, message: messageOf(r) };
    } catch (e) {
      record(name, false, e?.message ?? e, t0);
      throw e;
    }
  }

  /**
   * 长动作：立刻返回，跑完把结果写回 `lastAction`。
   *
   * 不能同步等：页面垫片 20 秒就断，而刷一轮要跑模型（常见 60~180 秒）。
   * 断了之后动作其实还在跑，前端只会看到「面板没有响应」——那正是之前
   * 「点了没反应」的观感来源。
   */
  function background(name, label, fn) {
    if (running.has(name)) {
      return { ok: true, pending: true, message: `「${label}」还在跑，跑完会显示结果` };
    }
    running.add(name);
    const t0 = Date.now();
    logTo(`后台动作开始：${name}`);
    Promise.resolve()
      .then(fn)
      .then((r) => {
        const msg = messageOf(r);
        record(name, r?.ok !== false, msg, t0);
        logTo(`后台动作结束：${name}（${Date.now() - t0}ms）${msg ? `：${msg}` : ''}`);
      })
      .catch((e) => {
        const msg = String(e?.message ?? e).slice(0, 200);
        record(name, false, msg, t0);
        logTo(`后台动作异常：${name}（${Date.now() - t0}ms）：${msg}`);
      })
      .finally(() => { running.delete(name); });
    return { ok: true, pending: true, message: `已开始${label}，结果会显示在面板顶部` };
  }

  /** 二维码截图写 `ui/qr.png`，面板按 `/ext-pages` 取。 */
  const keepQr = (r) => {
    if (r?.shot) ui.saveQr(r.shot);
    return r;
  };

  return {
    /** 刷新状态：纯读文件，不碰浏览器 */
    async state() {
      const snap = snapshot();
      try { ui.setMeta({ state: snap }); } catch { /* 写不进去也不影响返回值 */ }
      return { ok: true, message: '状态已刷新', data: snap };
    },

    async account() {
      /**
       * 有人在动浏览器时不硬查：`account(true)` 会 `ensure()` 页面并调接口，
       * 与「正在刷一轮」并发时两边会把页面导航到不同地方。这种情况回缓存里的
       * 登录态（`account(false)` 只读文件），并说明原因。
       */
      if (running.has('login') || lock.peek()) {
        const cached = dy.account(false);
        return { ...cached, message: '正在忙，这是上次记下的登录态' };
      }
      return direct('account', async () => {
        const r = await dy.account(true);
        try { ui.setMeta({ account: r }); } catch { /* 面板数据写失败不影响动作 */ }
        return r;
      });
    },

    async login_status() {
      /** 登录动作还在准备二维码时不要跟着截图：两个 CDP 命令会抢同一个页面 */
      if (running.has('login')) return { ok: true, message: '正在准备登录，稍等' };
      return direct('login_status', async () => {
        const r = keepQr(await dy.loginStep(false));
        const meta = loginMeta(r);
        try { ui.setMeta({ login: meta }); } catch { /* 同上 */ }
        return meta;
      });
    },

    async window(payload) {
      return direct('window', () => dy.showWindow(payload?.visible !== false));
    },

    /**
     * 登录：先把二维码备好、把窗口挪到屏幕上，再返回。
     *
     * 开窗 + 等二维码要十几秒，超过页面垫片的 20 秒就会断，所以放后台。
     * 前端 `startLogin()` 本来就会进入轮询（`login_status`），断不断都能接上。
     */
    async login(payload) {
      const visible = Boolean(payload?.visible);
      return background('login', '登录', () => lock.withLock('登录', async () => {
        const r = keepQr(await dy.loginStep(true));
        if (visible) {
          try { await dy.showWindow(true); } catch (e) { logTo(`登录窗口没能挪到屏幕上：${e?.message ?? e}`); }
        }
        const meta = loginMeta(r, visible);
        try { ui.setMeta({ login: meta }); } catch { /* 面板数据写失败不影响动作 */ }
        return {
          ...meta,
          message: visible && !r?.loggedIn ? '浏览器窗口已打开，请在窗口里登录' : meta.message,
        };
      }));
    },

    /** 刷一轮：跑模型，最长可能要三分钟 */
    async run() {
      return background('run', '刷一轮', () => lock.withLock('刷抖音', () => dy.browse({ ownerAsked: true })));
    },

    async dms() {
      return background('dms', '看私信', () => lock.withLock('看私信', () => dy.checkOwnerDms('主人要求')));
    },

    async comment_replies() {
      return background('comment_replies', '看评论回复', () => lock.withLock('看评论回复', () => dy.checkCommentReplies('主人要求')));
    },

    /**
     * 发张卡片试试（B 站面板「现在分享」同款）。
     *
     * 只走「拼卡片 → msg.send」，不刷、不占分享额度、不经过模型，所以能同步
     * 返回：秒回才叫测试。封面用历史里记的那份，一般一两秒。
     */
    async test_share() {
      return direct('test_share', () => dy.testShare({}));
    },

    async confirm_owner(payload) {
      const input = String(payload?.input ?? cfgOf().douyin.owner.input ?? '');
      return background('confirm_owner', '核对主人号', () => lock.withLock('核对主人号', async () => {
        const r = await dy.confirmOwner(input);
        if (r?.ok && owner.get().nickname !== r.owner?.nickname) {
          /* 万一 `setOwner` 没被调到（duty 换了实现），这里兜一次，别让面板显示旧昵称 */
          owner.save({ nickname: r.owner?.nickname || '' });
        }
        return r;
      }));
    },
  };
}
