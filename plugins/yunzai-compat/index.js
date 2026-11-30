/**
 * yunzai-compat：在 roost 里跑原版 Yunzai 插件
 * ==========================================
 *
 * 定位：不是「一个游戏查询插件」，而是 **Yunzai 运行时 + 插件管理器**。
 * 底座直接 vendor 了 TRSS-Yunzai 3.1.3 的 `runtime/` 目录（GPL-3.0，见 LICENSE），
 * 原版 miao-plugin / ZZZ-Plugin 原封不动放进去就能跑，代码一行不改。
 *
 * 为什么是 TRSS 而不是原版 Yunzai-Bot：TRSS 基于 Miao-Yunzai，命令前缀里
 * 原生带原神 / 星铁 / 绝区零三套（`srReg` / `zzzReg`），并且把协议端做成了
 * 可插拔的 WebSocket 适配器 —— 正好让 roost 顶替协议层。
 *
 * 为什么做成内建插件：外部插件协议 v2 的 ready 帧只认 commands / menus / levels，
 * 没有 pages，拿不到 `ctx.registerPage` 和 `ctx.registerRoute`，而管理页面需要它们。
 *
 * 代价：原版插件是第三方代码，跑在主进程里等于完全信任它，没有沙盒。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  startCompat,
  dispatch,
  reload as reloadRuntime,
  stopRuntime,
  shutdown as shutdownRuntime,
  isReady,
  status as runtimeStatus,
  listPlugins as runtimePlugins,
  pushToTarget,
} from './lib/bridge.mjs';
import { initPaths, pathsState, runtimeDir, zyunzaiPluginsDir } from './lib/paths.mjs';
import { sendToRoost, toDispatchContext } from './lib/segment-out.mjs';
import {
  listPlugins,
  installPlugin,
  installGiteePlugin,
  uninstallPlugin,
  linkPlugin,
  checkUpdate,
  sourceOf,
  allSources,
  verifyPluginAssets,
} from './lib/installer.mjs';
import { readSettings, saveSettings, writeYaml, CORE_CONFIG_ID, CORE_CONFIG_LABEL } from './lib/settings.mjs';
import { depsReport, installMissing } from './lib/deps.mjs';
import {
  getMarket,
  installFromMarket,
  readMarketConfig,
  writeMarketConfig,
  applySavedProxy,
} from './lib/market.mjs';
import {
  recordChat, recordSeen, chatMapStats, listChats, listSeen,
  bindManual, unbindManual, userOpenidOf, groupOpenidOf, pairsByOpenid,
} from './lib/chat-map.mjs';
import {
  guobaStatus,
  installGuoba,
  setCredentials,
  readCredential,
  readMaster,
  readMasterOpenid,
  readMasterSource,
  writeMaster,
  syntheticUin,
  ensureGuobaConfig,
} from './lib/guoba.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = path.join(here, 'page');

/** Yunzai 的命令前缀：# 及其全角写法、* 注音 */
const YUNZAI_PREFIX = /^\s*[#＃井*＊※]/;

export default {
  id: 'yunzai-compat',
  name: 'Yunzai 兼容层',
  version: '0.4.0',
  description: '直接运行原版 Yunzai 插件（miao-plugin / ZZZ-Plugin 等），带插件管理页面',
  author: 'roost-qq',

  async setup (ctx) {
    const log = ctx.logger;
    /**
     * 启动模式：默认 manual（不自启），auto 才随 roost 启动。
     * 配置落在 config/bots/<id>/plugins/yunzai-compat.json，面板/命令都能改。
     */
    const startupMode = () => {
      const v = String(ctx.config?.startup ?? '').toLowerCase();
      return v === 'auto' ? 'auto' : 'manual';
    };
    const state = { loadedAt: 0, lastError: '', startup: startupMode() };

    /*
     * 目录先定下来。共享根取 `ctx.sharedDir`（框架 1.2.3+ 的一等能力，
     * 形如 `<HOME>/data/shared/yunzai-compat`）；老框架没有这个字段，
     * `initPaths` 会退回从 `ctx.dataDir` 反推 `<HOME>/data/yunzai-compat`。
     *
     * 插件代码目录里只放代码，不放 188MB 运行时——市场升级会覆盖整个目录。
     */
    const sharedDir = ctx.sharedDir ?? null;
    initPaths({ dataDir: ctx.dataDir ?? null, sharedDir });
    /** 面板里存过的代理先灌进环境，市场与安装下载才走得上 */
    applySavedProxy();
    const selfId = String(ctx.botId ?? ctx.config?.selfId ?? pathsState().botId ?? '10000');

    /**
     * 把 roost 的主人同步给锅巴。
     *
     * roost 的 owners 是 openid（官方接口不给 QQ 号），锅巴要的是 QQ 号；
     * `ctx.identity.uinOf()` 是面板绑定表的只读反查口，也是唯一正规路径。
     *
     * 三条腿：
     *   1. 绑了真 QQ 号 → 写真号 + openid；
     *   2. 没绑 → 写 onebot 兼容层同款**合成号**（13 位 9 开头，稳定不撞真号）
     *      + openid。锅巴的 isMaster 用 openid 判、验证码也发给 openid，
     *      所以权限和通知都正常；合成号只是给面板那栏一个能显示的数字。
     *   3. 用户手动设了号 → manual 优先，不被自动同步覆盖。
     *
     * 用户后来在面板绑了真号，「从 roost 同步」会把虚拟号升级成真号。
     * 必须在 boot() 之前写：worker 启动时才会把主人灌进 TRSS 的 cfg.master。
     */
    const roostMaster = () => {
      const owners = Array.isArray(ctx.owners) ? ctx.owners.filter(Boolean) : [];
      const openid = String(owners[0] ?? '');
      const uin = openid && ctx.identity?.uinOf
        ? String(ctx.identity.uinOf(openid) ?? '').trim()
        : '';
      return { openid, uin, bound: Boolean(uin) };
    };
    const syncMasterFromRoost = ({ force = false } = {}) => {
      const info = roostMaster();
      if (!info.openid) return { ok: false, reason: 'roost 没配主人', ...info };

      /*
       * 虚拟号是「自动同步」写的，真号绑上之后要能升级；用户手填的
       * manual 值永远优先，只有面板点「从 roost 同步」才 force 覆盖。
       */
      const existing = readMasterSource();
      const canUpgrade = existing === 'roost-virtual' && info.uin;
      /*
       * 老格式升级：早期版本写入的 guoba-master.json 只有 {uin}，没有 openid/source。
       * 那类文件 readMasterSource() 返回 ''、readMaster() 非空，会被下面的「已有主人」
       * 挡住，导致 other.yaml 的 master 永远是出厂的 stdin:stdin —— 主人自己发
       * `#锅巴帮助` 这类带 permission:master 的命令会被判成非主人。
       * 这里认「老格式 = 有 uin 但既没 openid 也没 source」，自动补 openid，
       * uin 保留不覆盖（那可能是主人手填的真号）。
       */
      const legacy = Boolean(readMaster()) && !existing && !readMasterOpenid();
      if (!force && readMaster() && !canUpgrade && !legacy) {
        return { ok: false, reason: '已有主人，未覆盖', ...info };
      }

      const virtual = !info.uin;
      /** 老格式升级保留原 uin（可能是主人手填的真号），只补 openid/source */
      const uin = legacy && !force ? readMaster() : (virtual ? String(syntheticUin(info.openid)) : info.uin);
      writeMaster(uin, virtual ? 'roost-virtual' : 'roost', info.openid);
      return {
        ok: true,
        uin,
        virtual,
        upgraded: legacy,
        reason: virtual ? '主人未绑 QQ 号，已用虚拟号占位（权限与通知仍走 openid）'
          : legacy ? '老格式主人号已补 openid（权限判定生效）' : '',
        ...info,
      };
    };
    /**
     * 这里在 setup() 顶层，异常会让整个插件加载失败（命令、菜单、33 条路由全不注册）。
     * 主人同步只是锦上添花，写坏了也该让插件照常起来，所以单独兜住。
     */
    try {
      const synced = syncMasterFromRoost();
      if (!synced.ok) {
        log.warn(`[yunzai-compat] 锅巴主人未自动设置：${synced.reason}${synced.openid ? `（roost 主人 ${synced.openid.slice(0, 10)}…）` : ''}`);
      } else if (synced.virtual) {
        log.info(`[yunzai-compat] 锅巴主人先用虚拟号 ${synced.uin} 占位；绑了 QQ 号后点「从 roost 同步」升级`);
      }
    } catch (err) {
      log.warn(`[yunzai-compat] 锅巴主人自动同步异常，已忽略：${err?.message ?? err}`);
    }

    /**
     * 把宿主群档案落一份给 worker（`host-groups.json`）。
     *
     * 锅巴的群列表只认 `Bot.gl`，而 `chat-map.json` 里只有**聊过天**的群；
     * 机器人加过但一直没人说话的群躺在宿主 `groups.json` 里，不看它就显示不全
     * （2026-11-30 用户报「群列表也没有」）。
     *
     * 走文件不走 IPC：worker 是独立进程，`registerBot()` 是同步的，
     * 而且这份数据本来就是磁盘事实，读文件比加一套推送/缓存简单。
     */
    const hostGroupsFile = path.join(path.dirname(runtimeDir()), 'host-groups.json');
    let groupsSyncedAt = 0;
    const syncHostGroups = async (force = false) => {
      if (typeof ctx.listGroups !== 'function') return;
      if (!force && Date.now() - groupsSyncedAt < 15_000) return;
      groupsSyncedAt = Date.now();
      try {
        const list = await ctx.listGroups();
        const rows = (Array.isArray(list) ? list : [])
          .filter((g) => g?.groupOpenid)
          .map((g) => ({
            groupOpenid: String(g.groupOpenid),
            name: String(g.name ?? ''),
            memberNum: Number(g.memberNum) || 0,
            lastActiveAt: Number(g.lastActiveAt) || 0,
          }));
        fs.writeFileSync(hostGroupsFile, JSON.stringify(rows));
      } catch (e) {
        log.warn(`[yunzai-compat] 群档案同步失败：${e?.message ?? e}`);
      }
    };

    // 先把运行时拉起来。失败不要炸整个宿主，只标记状态。
    const boot = async () => {
      try {
        // worker 启动时就会读一次群档案，所以必须先落盘
        await syncHostGroups(true);
        await startCompat({
          logger: (...a) => log.info(a.join(' ')),
          selfId,
          dataDir: ctx.dataDir ?? null,
          sharedDir,
          /**
           * 把宿主的两个能力交下去：
           *   push     —— 主动投递（本轮起支持段数组，能发图/文件）
           *   identity —— QQ号/群号 ↔ openid 绑定，让「没聊过天的群」也能推
           */
          push: typeof ctx.push === 'function' ? ctx.push.bind(ctx) : null,
          /**
           * 原始接口：面板「引用回复」要带 `messageReference`，ctx.push 不支持，
           * 只有 ctx.api.sendGroup/sendC2C 能发（见 manager.handleApi 的引用分支）。
           */
          api: ctx.api ?? null,
          identity: ctx.identity ?? null,
          /**
           * 账本（只读）：锅巴的「消息记录」页要 `getChatHistory`，官方没有历史接口，
           * 只能拿账本里的事件回放。`ctx.ledger.history()` 连 `payload` 一起给，
           * 图片/语音才还原得出来（只读 `content` 会全变成纯文字）。
           */
          ledger: ctx.ledger ?? null,
        });
        state.loadedAt = Date.now();
        state.lastError = '';
      } catch (e) {
        state.lastError = e?.message ?? String(e);
        log.error(`[yunzai-compat] 运行时启动失败：${e?.stack ?? e}`);
      }
    };
    /**
     * 手动模式下 setup 只注册命令/路由，不拉起运行时。
     * 用户从面板「启动运行时」或 `/yunzai start` 显式启动；auto 模式保持旧行为。
     */
    if (state.startup === 'auto') await boot();
    else log.info('[yunzai-compat] 手动启动模式：运行时未启动，用面板「启动运行时」或 /yunzai start 启动');

    const reload = async () => {
      try {
        await reloadRuntime();
        state.loadedAt = Date.now();
        state.lastError = '';
      } catch (e) {
        state.lastError = e?.message ?? String(e);
        log.error(`[yunzai-compat] 重载失败：${e?.stack ?? e}`);
      }
      return state;
    };

    /**
     * 消息入口。
     *
     * `ctx.on('message')` 收到的是**非命令消息**——roost 的命令前缀是 `/`，
     * 而 yunzai 生态用 `#`，所以 `#面板 刻晴` 正好落在这里。
     *
     * 两种放行条件：
     *   1. 以 yunzai 前缀开头（# / ＃ / * …），直接交给插件；
     *   2. 没带前缀，但 @ 了机器人或在免 @ 窗口内，交给插件按自定义规则匹配。
     * 其余闲聊一律不碰，避免 miao 那些宽正则抢走别人的消息。
     */
    ctx.on('message', async (m) => {
      /**
       * 先记「这个群/这个人对应的 openid」，再决定要不要交给原版插件。
       *
       * 顺序很重要：记录不能依赖前缀 —— 群里正常聊天（不带 `#`）也要记下来，
       * 否则「定时推送到别的群」永远换不到 openid。
       *
       * 两条都调：`recordChat` 只在**已经绑定过**时才有号码可写；
       * `recordSeen` 记的是裸 openid，没号码也能落下来供面板配对。
       */
      recordChat(m);
      recordSeen(m);
      /** 群档案节流刷新：新进群、改群名之后不重启也能在面板看到 */
      syncHostGroups().catch(() => {});
      if (!isReady()) return false;
      const text = String(m.content ?? '');
      if (!text) return false;

      const hasPrefix = YUNZAI_PREFIX.test(text);
      const addressed = Boolean(m.mentioned || m.addressed);
      if (!hasPrefix && !addressed) return false;

      const base = toDispatchContext(m);
      try {
        await dispatch({
          ...base,
          selfId,
          atBot: hasPrefix ? true : addressed,
          reply: (msg) => sendToRoost(m, msg, { log }),
        });
        return true;
      } catch (e) {
        log.error(`[yunzai-compat] 处理消息失败：${e?.stack ?? e}`);
        return false;
      }
    });

    ctx.menu('Yunzai 兼容层', [
      { text: '#帮助', desc: '原版插件自己的帮助（由插件决定）' },
      { text: '/yunzai', desc: '查看兼容层状态与已加载插件' },
      { text: '/yunzai start', desc: '启动运行时（手动模式用）' },
      { text: '/yunzai reload', desc: '重新加载原版插件' },
      { text: '/yunzai startup auto|manual', desc: '设置随 roost 自启或手动启动' },
      { text: '/yunzai install <仓库> [gitee|github]', desc: '安装原版插件，默认 Gitee 优先' },
      { text: '面板 → 插件市场', desc: '从社区索引里挑插件，可选 Gitee / GitHub 源' },
      { text: '面板 → 设置项', desc: '图形界面调插件配置，保存即生效' },
    ]);

    ctx.command('yunzai', { desc: 'Yunzai 兼容层状态', usage: '/yunzai [start|reload|startup|install|list]' }, async (m) => {
      const [, sub, arg, arg2] = String(m.content ?? '').split(/\s+/);
      if (sub === 'start') {
        if (isReady()) return m.reply('运行时已在运行');
        await m.reply('正在启动 Yunzai 运行时…');
        await boot();
        return m.reply(state.lastError ? `启动失败：${state.lastError}` : '运行时已启动');
      }
      if (sub === 'startup') {
        const v = String(arg ?? '').toLowerCase();
        if (v !== 'auto' && v !== 'manual') {
          return m.reply(`用法：/yunzai startup auto|manual（当前 ${state.startup}）`);
        }
        state.startup = v;
        await ctx.setConfig?.({ startup: v });
        return m.reply(v === 'auto'
          ? '已设为自启动：下次重启 roost 会自动拉起运行时'
          : '已设为手动启动：下次重启 roost 不再自动拉起，用 /yunzai start 启动');
      }
      if (sub === 'reload') {
        if (!isReady()) return m.reply('运行时未启动，请先 /yunzai start');
        await reload();
        return m.reply(state.lastError ? `重载失败：${state.lastError}` : '已重新加载原版插件');
      }
      if (sub === 'install') {
        if (!arg) {
          return m.reply('用法：/yunzai install <author/repo> [gitee|github]');
        }
        const source = String(arg2 ?? '').toLowerCase();
        if (source && source !== 'gitee' && source !== 'github') {
          return m.reply('源只能是 gitee 或 github');
        }
        await m.reply(`开始安装 ${arg}（${source || '自动'}），首次要下载依赖，可能要几分钟`);
        try {
          const r = await installPlugin(arg, { log, source });
          if (isReady()) await reload();
          const hint = state.lastError ? `；重载失败：${state.lastError}` : (isReady() ? '，已重新加载' : '；运行时未启动，启动后再用 /yunzai reload');
          await m.reply(`安装完成：${r.id}（${r.version || '未知版本'}，${r.host ?? source ?? 'auto'}）${hint}`);
        } catch (e) {
          await m.reply(`安装失败：${e.message}`);
        }
        return undefined;
      }

      const loaded = runtimePlugins();
      const dirs = pathsState();
      const lines = [
        `Yunzai 兼容层 v${this.version}（底座 TRSS-Yunzai 3.1.3）`,
        `插件目录：${zyunzaiPluginsDir()}（所有机器人共用）`,
        `共享根：${dirs.sharedRoot}（来源：${dirs.sharedSource}）`,
        `机器人目录：${dirs.dataDir ?? '（未提供）'}`,
        `启动模式：${state.startup === 'auto' ? '随 roost 自启' : '手动（/yunzai start）'} · 运行时：${isReady() ? '已启动' : '未启动'}`,
        `已加载 ${loaded.length} 个插件 / ${loaded.reduce((n, i) => n + i.rules, 0)} 条命令规则`,
        '',
        ...loaded.map((i) => `· ${i.id}：${i.rules} 条规则`),
      ];
      if (state.lastError) lines.push('', `最近错误：${state.lastError}`);
      return m.reply(lines.join('\n'));
    });

    /* ---------------- 面板页面 ---------------- */

    try {
      const html = fs.readFileSync(path.join(PAGE_DIR, 'manager.html'), 'utf8');
      ctx.registerPage({ key: 'manager', label: 'Yunzai 插件', html });
    } catch (e) {
      log.warn(`[yunzai-compat] 管理页读取失败：${e.message}`);
    }

    /**
     * 路由统一包一层。
     *
     * 不包的话插件抛错会被宿主转成 `500 {error}`，页面只能看到
     * 「HTTP 500」；而这里选择回 `{ok:false,error}` + 200，前端就能把
     * 「运行时没起来」「网络失败」「插件没有适配」分开提示。
     */
    const guard = (fn) => async (req) => {
      try {
        return await fn(req ?? {});
      } catch (e) {
        log.warn(`[yunzai-compat] 路由出错：${e?.stack ?? e}`);
        return { ok: false, error: e?.message ?? String(e) };
      }
    };

    ctx.registerRoute('GET', '/plugins', guard(async () => {
      const installed = listPlugins();
      const loaded = runtimePlugins();
      const loadMap = new Map(loaded.map((i) => [i.id, i]));
      const rules = installed.map((p) =>
        loadMap.has(p.id)
          ? { id: p.id, ok: true, rules: loadMap.get(p.id).rules }
          : { id: p.id, ok: false, rules: 0, error: '未加载' },
      );
      return {
        ok: true,
        version: this.version,
        dir: zyunzaiPluginsDir(),
        dataDir: pathsState().dataDir,
        sharedRoot: pathsState().sharedRoot,
        sharedSource: pathsState().sharedSource,
        loaded: loaded.length,
        failed: rules.filter((r) => !r.ok).length,
        loadedAt: state.loadedAt,
        lastError: state.lastError,
        /** 子进程是否在跑：页面据此区分「实例没启动」与「接口坏了」 */
        running: isReady(),
        plugins: installed.map((p) => ({ ...p, source: sourceOf(p.id) })),
        rules,
      };
    }));

    ctx.registerRoute('POST', '/plugins/install', guard(async ({ body }) => {
      const repo = String(body?.repo ?? '').trim();
      if (!repo) return { ok: false, error: '缺少 repo' };
      const r = await installPlugin(repo, { log, source: body?.source });
      const check = verifyPluginAssets(r?.id, { log });
      if (!check.ok) return {
        ok: false,
        ...r,
        assetCheck: check,
        /** 不自动回滚是产品决策，但得说清磁盘事实：文件已经装好，只是没重载 */
        downloaded: true,
        reloaded: false,
        error: `${check.error}（文件已落盘但未生效，未重新加载；请重新安装一次覆盖）`,
      };
      if (isReady()) await reload();
      return {
        ok: !state.lastError,
        ...r,
        assetCheck: check,
        reloaded: isReady() && !state.lastError,
        error: state.lastError || undefined,
        startHint: isReady() ? undefined : '运行时未启动，插件将在启动后生效',
      };
    }));

    ctx.registerRoute('POST', '/plugins/uninstall', guard(async ({ body }) => {
      const id = String(body?.id ?? '').trim();
      if (!id) return { ok: false, error: '缺少 id' };
      await uninstallPlugin(id, { log });
      await reload();
      return { ok: true };
    }));

    /** 本地目录链接安装：不下载、不复制，改源码立即生效 */
    ctx.registerRoute('POST', '/plugins/link', guard(async ({ body }) => {
      const dir = String(body?.dir ?? '').trim();
      if (!dir) return { ok: false, error: '缺少目录' };
      const r = await linkPlugin(dir, { log });
      await reload();
      return { ok: true, ...r };
    }));

    ctx.registerRoute('GET', '/settings', guard(async ({ query }) => {
      const id = String(query?.id ?? '').trim();
      if (!id) return { ok: false, error: '缺少 id' };
      return await readSettings(id);
    }));

    ctx.registerRoute('POST', '/settings', guard(async ({ body }) => {
      const id = String(body?.id ?? '').trim();
      if (!id) return { ok: false, error: '缺少 id' };
      /** 有锅巴：按表单存；没有：整份 YAML 存 */
      if (body?.name != null) return writeYaml(id, body.name, body.text ?? '');
      return await saveSettings(id, body?.data ?? {});
    }));

    /* ---------------- 插件市场 ---------------- */

    /** 已装的仓库名（小写），市场列表用它标「已安装」 */
    const installedIds = () => new Set(listPlugins().map((p) => String(p.id).toLowerCase()));

    /** 已装的单文件插件：来源档案里记着 js 地址的 */
    const installedJs = () => {
      const set = new Set();
      for (const rec of Object.values(allSources())) {
        if (rec?.js) set.add(String(rec.js).toLowerCase());
      }
      return set;
    };

    ctx.registerRoute('GET', '/market', guard(async ({ query }) => {
      const force = String(query?.refresh ?? '') === '1';
      const m = await getMarket({ force });
      const ids = installedIds();
      const js = installedJs();
      const items = m.items.map((i) => ({
        ...i,
        installed: i.kind === 'js'
          ? js.has(String(i.jsUrl).toLowerCase())
          : ids.has(String(i.id).toLowerCase()),
      }));
      return {
        ok: m.ok,
        items,
        at: m.at,
        cached: m.cached,
        errors: m.errors,
        config: m.config,
        categories: [...new Set(items.map((i) => i.categoryLabel))],
      };
    }));

    ctx.registerRoute('POST', '/market/install', guard(async ({ body }) => {
      const item = body?.item;
      if (!item || typeof item !== 'object') return { ok: false, error: '缺少 item' };
      const r = await installFromMarket(item, { log, source: body?.source });
      /** 装完自检关键资源：miao 这类大仓库可能只装了代码、丢了图片 */
      const check = verifyPluginAssets(r?.id, { log });
      if (!check.ok) return {
        ok: false,
        ...r,
        assetCheck: check,
        /** 同上：磁盘已落盘但未重载，返回得说清，别让人以为没装 */
        downloaded: true,
        reloaded: false,
        error: `${check.error}（文件已落盘但未生效，未重新加载；请重新安装一次覆盖）`,
      };
      if (isReady()) await reload();
      return {
        ok: !state.lastError,
        ...r,
        assetCheck: check,
        reloaded: isReady() && !state.lastError,
        error: state.lastError || undefined,
        startHint: isReady() ? undefined : '运行时未启动，插件将在启动后生效',
      };
    }));

    ctx.registerRoute('GET', '/market/config', guard(async () => ({ ok: true, ...readMarketConfig() })));

    ctx.registerRoute('POST', '/market/config', guard(async ({ body }) => {
      const cfg = writeMarketConfig({ proxy: body?.proxy ?? undefined });
      return { ok: true, ...cfg };
    }));

    /**
     * 可主动推送的会话。
     *
     * `bound` 是能直接推的（号码 → openid 已配好），`seen` 是见过但还没配号码的
     * —— 官方接口只给 openid，不给号码，所以新会话一定先出现在 `seen` 里。
     */
    ctx.registerRoute('GET', '/chats', guard(async () => ({
      ok: true,
      bound: listChats(50),
      seen: listSeen(50),
      stats: chatMapStats(),
      /** 面板「身份」里绑过的号码也能直接推，这里只报能力是否接上 */
      identity: Boolean(ctx.identity),
      push: typeof ctx.push === 'function',
    })));

    /** 手动配对：把面板上看到的 openid 和群号 / QQ号绑成一対 */
    ctx.registerRoute('POST', '/chats/bind', guard(async ({ body }) => {
      const kind = body?.kind === 'c2c' ? 'c2c' : 'group';
      return { ok: true, ...bindManual(kind, body?.uin, body?.openid) };
    }));

    ctx.registerRoute('POST', '/chats/unbind', guard(async ({ body }) => {
      const kind = body?.kind === 'c2c' ? 'c2c' : 'group';
      const removed = unbindManual(kind, body?.uin);
      return { ok: true, removed };
    }));

    /** 推送测试：给某个群 / QQ 发一句话，验证「换得到 openid 且发得出去」 */
    ctx.registerRoute('POST', '/push', guard(async ({ body }) => {
      const target = String(body?.target ?? '').trim();
      if (!target) return { ok: false, error: '缺少 target（群号 / QQ号 / openid）' };
      let kind = body?.kind === 'c2c' ? 'c2c' : 'group';
      let autoKind = '';

      /*
       * 面板的下拉默认是「群号」，但用户常把主人 / 自己的 QQ 号填进去
       * （2026-11-30 实测：2014433751 被当成群号，报「群还没配 openid」）。
       * 号是不是群，不能信下拉：已绑定的身份表 / 主动推送表里查得到用户、
       * 又查不到群，就按私聊发，并在返回里说明，免得用户以为我们乱猜。
       */
      if (/^\d{5,12}$/.test(target)) {
        const asUser = Boolean(ctx.identity?.openidOf?.(target)) || Boolean(userOpenidOf(target));
        const asGroup = Boolean(ctx.identity?.groupOpenidOf?.(target)) || Boolean(groupOpenidOf(target));
        if (asUser && !asGroup && kind !== 'c2c') {
          kind = 'c2c';
          autoKind = `${target} 是已绑定的 QQ 号，已按私聊发送（下拉选「群号」时会自动纠正）`;
        }
      }

      const text = String(body?.text ?? '').trim() || '这是一条来自 Yunzai 兼容层的测试消息。';
      const r = await pushToTarget(target, text, { kind });
      return autoKind ? { ...r, autoKind } : r;
    }));

    /* ---------------- 联系人：好友 / 群 / 成员 / 信息卡 ---------------- */

    /**
     * 这些是宿主 1.2.3-beta.5 起才有的能力（`ctx.people` / `ctx.listGroups`）。
     * 老宿主上不抛错、也不假装空表，而是明确说缺什么——面板据此显示升级提示，
     * 比给用户一片空白让人以为「没人说过话」要好。
     */
    const hostHas = (k) => typeof ctx?.[k] === 'function';

    /**
     * 好友表：绑定表 + 最近说过话的人 + 账本兜底（口径与宿主面板完全一致）。
     *
     * **不是好友全集**：官方没有查好友列表的接口，接入之前就存在的关系永远是未知的。
     * 这里给的是「跟机器人互动过的人」，所以面板上必须把这句话显出来。
     */
    ctx.registerRoute('GET', '/contacts', guard(async ({ query }) => {
      if (!hostHas('people')) {
        return {
          ok: false,
          unsupported: true,
          error: '当前 roost 版本不支持读取人物档案，请升级到 1.2.3-beta.5 及以上',
        };
      }
      const q = String(query?.q ?? '').trim();
      const limit = Math.min(Math.max(Number(query?.limit) || 200, 1), 500);
      /**
       * `total` 用 `ctx.people` 给的**过滤后、截断前**的数量；
       * 拿 `items.length` 会把它变成「这一页有多少」，面板上的「共 N 位」就错了。
       */
      const { items, total } = await ctx.people({ q, limit });
      const pairs = pairsByOpenid();

      const rows = items.map((p) => {
        const hit = pairs.get(String(p.openid));
        return {
          ...p,
          /** 兼容层自己配的号码（宿主 identity 没有时用它兜底） */
          pairedUin: hit?.uin ?? '',
          /** 配过对 = 现在就能直接推 */
          paired: Boolean(hit),
        };
      });

      return {
        ok: true,
        q,
        total,
        note: '这是跟机器人互动过的人，不是好友全集（官方没有好友列表接口）',
        items: rows,
      };
    }));

    /** 群列表：群档案（落盘，重启不丢）+ 每个群在账本里的消息数 */
    ctx.registerRoute('GET', '/contacts/groups', guard(async () => {
      if (!hostHas('listGroups')) {
        return {
          ok: false,
          unsupported: true,
          error: '当前 roost 版本不支持读取群档案，请升级到 1.2.3-beta.5 及以上',
        };
      }
      const list = await ctx.listGroups();
      const pairs = pairsByOpenid();
      const items = [];

      for (const g of Array.isArray(list) ? list : []) {
        const chatId = String(g?.groupOpenid ?? '').trim();
        if (!chatId) continue;
        let messages = 0;
        try {
          messages = Number(await ctx.ledger?.countOf?.({ chatId })) || 0;
        } catch { /* 账本关着就当 0，不影响群本身的信息 */ }
        const hit = pairs.get(chatId);
        items.push({
          chatId,
          name: String(g?.name ?? ''),
          memberNum: Number(g?.memberNum) || 0,
          note: String(g?.note ?? ''),
          fingerMemo: String(g?.fingerMemo ?? ''),
          lastActiveAt: Number(g?.lastActiveAt) || 0,
          enabled: g?.enabled !== false,
          messages,
          /** 群号：宿主绑定表优先，其次兼容层配对表 */
          uin: String(ctx.identity?.groupUinOf?.(chatId) || hit?.uin || ''),
        });
      }

      items.sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0) || b.messages - a.messages);
      return {
        ok: true,
        total: items.length,
        note: '人数是群里显示的数字；官方没有查群成员的接口，成员列表只包含在账本里说过话的人',
        items,
      };
    }));

    /** 群成员：从账本里聚合「在这个群说过话的人」（按发言数排） */
    ctx.registerRoute('GET', '/contacts/members', guard(async ({ query }) => {
      const chatId = String(query?.chatId ?? '').trim();
      if (!chatId) return { ok: false, error: '缺少 chatId（群的 group_openid）' };
      if (!ctx.ledger?.search) {
        return {
          ok: false,
          unsupported: true,
          error: '当前 roost 版本不支持账本检索，请升级到 1.2.3-beta.5 及以上',
        };
      }

      /**
       * 账本 `search` 的 limit 上限就是 **200**（`src/ledger.js` 里写死的），
       * 传更大不会报错，只会被静默截断——比报错更难查，所以这里直接对齐上限。
       */
      const limit = Math.min(Math.max(Number(query?.limit) || 200, 1), 200);
      const rows = await ctx.ledger.search({ chatId, limit, withPeople: true });

      const map = new Map();
      for (const r of rows) {
        const id = String(r?.userId ?? '').trim();
        if (!id) continue;
        const cur = map.get(id) ?? {
          openid: id, name: '', card: '', nickname: '', avatar: '',
          messages: 0, firstAt: 0, lastAt: 0,
        };
        cur.messages += 1;
        const at = Number(r?.at) || 0;
        if (at) {
          cur.firstAt = cur.firstAt ? Math.min(cur.firstAt, at) : at;
          cur.lastAt = Math.max(cur.lastAt, at);
        }
        /**
         * `search` 是 **最新在前**（`ORDER BY seq DESC`，不 reverse），
         * 所以这里用「先到先得」：第一眼看到的就是最新的昵称/头像。
         * 以前写「后来覆盖」是反的——那会取到这个人最旧的一条记录。
         */
        cur.name ||= String(r?.userName ?? '');
        cur.card ||= String(r?.card ?? '');
        cur.nickname ||= String(r?.nickname ?? '');
        cur.avatar ||= String(r?.avatar ?? '');
        map.set(id, cur);
      }

      const pairs = pairsByOpenid();
      const items = [...map.values()]
        .map((p) => {
          const hit = pairs.get(p.openid);
          return {
            ...p,
            pairedUin: hit?.uin ?? '',
            uin: String(ctx.identity?.uinOf?.(p.openid) || hit?.uin || ''),
          };
        })
        .sort((a, b) => b.messages - a.messages || b.lastAt - a.lastAt);

      return {
        ok: true,
        chatId,
        total: items.length,
        /**
         * 「N 条」是**在这 200 条样本里**的条数，不是这个人的全量发言——
         * 不写清楚会被当成总消息数。
         */
        note: '只包含账本最近 200 条里在本群说过话的人，不是成员名册；「N 条」是这 200 条里的条数',
        items,
      };
    }));

    /** 信息卡：一个人已知的全部信息（档案 + 最近发言 + 在哪些群 + 能不能私聊） */
    ctx.registerRoute('GET', '/contacts/card', guard(async ({ query }) => {
      const openid = String(query?.openid ?? '').trim();
      const rawUin = String(query?.uin ?? '').trim();
      if (!openid && !rawUin) return { ok: false, error: '需要 openid 或 uin' };
      if (!hostHas('people')) {
        return {
          ok: false,
          unsupported: true,
          error: '当前 roost 版本不支持读取人物档案，请升级到 1.2.3-beta.5 及以上',
        };
      }

      /* 号码 → openid：宿主绑定表优先，其次兼容层自己的配对表 */
      let id = openid;
      if (!id && rawUin) {
        id = String(ctx.identity?.openidOf?.(rawUin) || userOpenidOf(rawUin) || '');
      }
      if (!id) {
        return {
          ok: false,
          error: `${rawUin} 还没绑定过 openid：先让这个号给机器人发一条消息，或在「主动推送对象」里配一次`,
        };
      }

      const { items } = await ctx.people({ limit: 500 });
      let me = items.find((p) => String(p.openid) === id) ?? null;

      /**
       * 不在前 500 里（重启后 `recentPeople` 清空了、这人只在 7 天前说过话），
       * 就从账本捞一条带作者信息的记录补档案——否则信息卡上只剩一串 openid，
       * 跟「读账本」的初衷正好相反。
       */
      if (!me) {
        try {
          const rows = (await ctx.ledger?.search?.({ openids: [id], limit: 1, withPeople: true })) ?? [];
          const r = rows[0];
          if (r) {
            me = {
              openid: id,
              uin: '',
              name: String(r.userName ?? ''),
              card: String(r.card ?? ''),
              nickname: String(r.nickname ?? ''),
              note: '',
              avatar: String(r.avatar ?? ''),
              bound: false,
              sources: ['ledger'],
            };
          }
        } catch { /* 账本关着就真的没有档案 */ }
      }

      let recent = [];
      try {
        recent = (await ctx.ledger?.byUser?.({ userId: id, limit: 20 })) ?? [];
      } catch { /* 账本关着就只给档案 */ }

      /* 出现在哪些会话里：按 chatId 聚合，群名从群档案补 */
      const chats = new Map();
      for (const r of recent) {
        const cid = String(r?.chatId ?? '').trim();
        if (!cid) continue;
        const cur = chats.get(cid) ?? {
          chatId: cid, kind: String(r?.kind ?? ''), messages: 0, lastAt: 0, name: '',
        };
        cur.messages += 1;
        cur.lastAt = Math.max(cur.lastAt, Number(r?.at) || 0);
        chats.set(cid, cur);
      }
      try {
        const groups = await ctx.listGroups();
        const byId = new Map((Array.isArray(groups) ? groups : []).map((g) => [String(g?.groupOpenid ?? ''), g]));
        for (const c of chats.values()) {
          const g = byId.get(c.chatId);
          if (g?.name) c.name = String(g.name);
        }
      } catch { /* 老宿主没有 listGroups，群名就空着显示 openid */ }

      const pairs = pairsByOpenid();
      const hit = pairs.get(id);

      /**
       * 能不能主动私聊。`canC2C` 是 **async**（要读 reach.json），漏了 await
       * 会把 Promise 直接塞进响应，JSON 序列化后变成 `{}`，面板永远显示不出三态。
       *
       * `unknown` 原样透传，**别在服务端折成 false**——未知是「不知道」，
       * 不是「不行」，让面板自己决定怎么提示。
       */
      let c2c = null;
      try {
        c2c = (await ctx.reach?.canC2C?.(id)) ?? null;
      } catch { /* 没启用 reach */ }

      return {
        ok: true,
        openid: id,
        uin: String(me?.uin || hit?.uin || ctx.identity?.uinOf?.(id) || rawUin || ''),
        person: me,
        paired: Boolean(hit),
        reach: c2c,
        chats: [...chats.values()].sort((a, b) => b.lastAt - a.lastAt),
        recent: recent.map((r) => ({
          id: r?.id,
          at: r?.at,
          chatId: r?.chatId,
          kind: r?.kind,
          content: String(r?.content ?? '').slice(0, 200),
        })),
        note: '最近发言与「出现在哪些会话」都基于最近 20 条，且只覆盖账本保留期（默认 7 天）',
      };
    }));

    ctx.registerRoute('GET', '/deps', guard(async () => depsReport()));
    ctx.registerRoute('POST', '/deps/install', guard(async ({ body }) => {
      const report = depsReport();
      /** 不指定就装全部缺的；指定时只装这些包名 */
      const want = Array.isArray(body?.names) && body.names.length
        ? report.missing.filter((m) => body.names.includes(m.name))
        : report.missing;
      const r = await installMissing(want, { log });
      return { ...r, total: want.length };
    }));

    ctx.registerRoute('GET', '/update', guard(async () => {
      const installed = listPlugins().filter((p) => p.hasIndex);
      const results = [];
      for (const p of installed) {
        try {
          results.push(await checkUpdate(p.id));
        } catch (e) {
          results.push({ ok: false, id: p.id, local: p.version, error: e?.message ?? String(e) });
        }
      }
      return {
        ok: true,
        plugins: results,
        outdated: results.filter((r) => r.ok && r.behind).length,
      };
    }));

    ctx.registerRoute('POST', '/update/apply', guard(async ({ body }) => {
      const id = String(body?.id ?? '').trim();
      if (!id) return { ok: false, error: '缺少 id' };
      const src = sourceOf(id);
      if (!src?.owner || !src?.repo) {
        return { ok: false, error: '来源未知：这个插件不是通过面板装的，重新安装一次即可记录来源' };
      }
      const tag = String(body?.tag ?? '').trim();
      /** Gitee 仓库走 Gitee 归档；没有 tag 参数就是重装默认分支 */
      const r = src.host === 'gitee'
        ? await installGiteePlugin(src.owner, src.repo, { log, tag })
        /** 按记录的来源更新，别让 auto 的「Gitee 优先」误装同名仓库 */
        : await installPlugin(`${src.owner}/${src.repo}`, { log, tag, source: 'github' });
      await reload();
      return { ok: true, ...r };
    }));

    ctx.registerRoute('POST', '/runtime/start', guard(async () => {
      if (isReady()) return { ok: true, already: true, status: { ...state, running: true } };
      await boot();
      return { ok: !state.lastError, error: state.lastError || undefined, status: { ...state, running: isReady() } };
    }));

    ctx.registerRoute('POST', '/runtime/stop', guard(async () => {
      if (!isReady()) return { ok: true, already: true, status: { ...state, running: false } };
      await stopRuntime();
      return { ok: true, status: { ...state, running: false } };
    }));

    ctx.registerRoute('POST', '/runtime/startup', guard(async ({ body }) => {
      const v = String(body?.mode ?? '').toLowerCase();
      if (v !== 'auto' && v !== 'manual') return { ok: false, error: 'mode 只能是 auto 或 manual' };
      state.startup = v;
      await ctx.setConfig?.({ startup: v });
      return { ok: true, startup: v };
    }));

    ctx.registerRoute('POST', '/reload', guard(async () => {
      if (!isReady()) return { ok: false, error: '运行时未启动，请先启动' };
      await reload();
      const loaded = runtimePlugins();
      /** 和 GET /plugins 同一个口径：磁盘上装了但没进运行时快照的算失败 */
      const loadIds = new Set(loaded.map((i) => i.id));
      const failed = listPlugins().filter((p) => !loadIds.has(p.id)).length;
      return { ok: !state.lastError, loaded: loaded.length, failed, error: state.lastError || undefined };
    }));

    /* ---------------- 锅巴面板（接入器） ---------------- */

    /**
     * 刚 reload 完锅巴不一定立刻 listen：worker 要先加载插件、再 `serverLoad()`。
     * 探活几次再回答，省得用户看到「装好了但显示未启动」。
     */
    const waitGuoba = async (tries = 5, gap = 600) => {
      let st = await guobaStatus();
      for (let i = 0; i < tries && st.installed && !st.listening; i++) {
        await new Promise((r) => setTimeout(r, gap));
        st = await guobaStatus();
      }
      return { ...st, roostMaster: roostMaster() };
    };

    ctx.registerRoute('GET', '/guoba/status', guard(async () => ({
      ok: true,
      ...(await guobaStatus()),
      /** 面板据此提示「主人还没绑 QQ 号」，而不是让用户对着空输入框猜 */
      roostMaster: roostMaster(),
    })));

    /**
     * 一键安装。
     *
     * 装完立刻给账号密码 —— 这是「一键」该有的样子：用户点一下，拿到地址和
     * 密码就能登录，不用再去找「哪里设密码」。
     */
    ctx.registerRoute('POST', '/guoba/install', guard(async () => {
      const r = await installGuoba({ log });
      await reload();
      const st = await waitGuoba();

      let credential = null;
      if (st.installed && !st.hasPassword) {
        try {
          const c = setCredentials({ force: false, log });
          credential = { username: c.username, password: c.password, changed: c.changed };
        } catch (e) {
          log.warn(`[yunzai-compat] 自动设置锅巴密码失败（可稍后手动重试）：${e?.message ?? e}`);
        }
      }
      return { ok: true, ...r, status: await waitGuoba(), credential };
    }));

    /** 查看密码：只返回我们自己生成过的那份明文 */
    ctx.registerRoute('GET', '/guoba/credential', guard(async () => {
      const rec = readCredential();
      const st = await guobaStatus();
      return {
        ok: true,
        username: st.username || rec?.username || '',
        password: rec?.password ?? '',
        /** 用户在锅巴里自己设过密码时，这里拿不到明文，只能提示重置 */
        saved: Boolean(rec?.password),
        hasPassword: st.hasPassword,
        createdAt: rec?.createdAt ?? 0,
      };
    }));

    /**
     * 生成 / 重置密码。
     *
     * 改完**必须重载**：锅巴的 cfg 是内存缓存，光写 yaml 它读不到，
     * 用户会遇到「新密码登不上、旧密码还能用」。
     */
    ctx.registerRoute('POST', '/guoba/credential', guard(async ({ body }) => {
      const r = setCredentials({
        force: body?.force === true,
        username: typeof body?.username === 'string' ? body.username : '',
        log,
      });
      await reload();
      return { ok: true, ...r, status: await waitGuoba() };
    }));

    ctx.registerRoute('POST', '/guoba/restart', guard(async () => {
      ensureGuobaConfig({ log });
      await reload();
      return { ok: true, status: await waitGuoba() };
    }));

    /** 主人 QQ 号：锅巴的登录验证码与安全通知要发私聊给它 */
    ctx.registerRoute('POST', '/guoba/master', guard(async ({ body }) => {
      let uin;
      if (body?.fromRoost === true) {
        const r = syncMasterFromRoost({ force: true });
        if (!r.ok) {
          return { ok: false, error: r.reason, masterUin: readMaster(), roostMaster: r, status: { ...(await guobaStatus()), roostMaster: roostMaster() } };
        }
        uin = r.uin;
      } else {
        const manual = String(body?.uin ?? '').trim();
        /** 手填的号如果就是 roost 主人，把 openid 一起记下来，否则锅巴仍判不了主人 */
        const info = roostMaster();
        const openid = info.uin === manual ? info.openid : '';
        uin = writeMaster(manual, 'manual', openid);
      }
      /** 主人变了要重载，worker 启动时才会写进 TRSS 的 cfg.master */
      if (uin) await reload();
      return { ok: true, masterUin: uin, status: await waitGuoba() };
    }));

    ctx.registerRoute('GET', '/status', guard(async () => ({
      ok: !state.lastError,
      version: this.version,
      runtime: runtimeDir(),
      sharedRoot: pathsState().sharedRoot,
      sharedSource: pathsState().sharedSource,
      dataDir: pathsState().dataDir,
      loadedAt: state.loadedAt,
      lastError: state.lastError,
      running: isReady(),
      startup: state.startup,
      /** 主动投递的两条腿：push（发得出去）与 identity（换得到 openid） */
      push: typeof ctx.push === 'function',
      identity: Boolean(ctx.identity),
      chats: chatMapStats(),
      loaded: runtimePlugins(),
      /** 子进程侧的实时状态：pid、重启次数、规则数 */
      worker: runtimeStatus(),
      /** 设置页下拉要往里塞一个「TRSS 核心配置」伪条目（改 bot/group/redis… 全局 YAML） */
      coreConfig: { id: CORE_CONFIG_ID, label: CORE_CONFIG_LABEL },
    })));

    const loaded = runtimePlugins();
    log.info(`[yunzai-compat] 就绪：${loaded.length} 个原版插件 / ${loaded.reduce((n, i) => n + i.rules, 0)} 条规则`);

    /**
     * 宿主重载/卸载插件时收掉子进程。
     * 不返回任何东西：宿主没有这个钩子时它不会被调用，也不影响功能。
     */
    this.teardown = async () => {
      await shutdownRuntime();
    };
  },
};
