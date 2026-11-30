/**
 * 目录规划。
 *
 * 一句话：**重的东西按进程共享，轻的东西按机器人分。**
 *
 * 为什么不能全按机器人分：TRSS 运行时（`node_modules` 125 MB + 插件 48 MB +
 * Chromium）按机器人复制一份是不可接受的；而且 yunzai 插件在进程里是单例
 * （`PluginsLoader` 是静态类），本来也只能起一份。
 *
 * 为什么 KV 也不按机器人分：yunzai 插件的键是**用户维度**而不是机器人维度
 * （`miao:cookie:<QQ号>`、`miao:uid:<QQ号>`）。同一个用户问哪只鸟都是同一份
 * cookie，拆开反而要绑两次。真正跟机器人走的只有 miao 的 enable / bots 配置。
 *
 * 目录布局（框架 1.2.3 起，共享根由宿主给定）：
 *
 *   <HOME>/data/shared/<插件id>/          共享（ctx.sharedDir，一个实例一份）
 *     runtime/                            TRSS 官方代码 + 依赖
 *     runtime/plugins/                    下载的 yunzai 插件
 *     kv.json                             插件状态（cookie / uid 绑定，用户维度）
 *     res-cache/                          渲染资源缓存（CSS / 字体 / 立绘）
 *     downloads/                          安装用的临时包
 *
 *   <HOME>/data/bots/<botId>/plugins/yunzai-compat/   按机器人（宿主给的 ctx.dataDir）
 *     log/                                该机器人的兼容层日志
 *
 * 共享根的取值顺序（`initPaths`）：
 *
 *   1. `ROOST_YUNZAI_SHARED`          人工覆盖，同一台机器跑多个实例时让它们共用一份运行时
 *   2. `ctx.sharedDir`                框架 1.2.3+ 的一等能力，本插件的主路径
 *   3. `<HOME>/data/yunzai-compat`    老框架的回退：从 `ctx.dataDir` 反推 HOME
 *   4. `<插件目录>/.data`             脱离宿主单跑（调试）
 *
 * 第 3 条只为「插件比框架先升级」这个窗口存在。市场里的插件版本会早于框架上架，
 * 用户还在老核心上时必须能跑起来，所以这条回退**不能删**。
 *
 * 注意：共享目录一律在插件**代码目录之外**。放在 `plugins/yunzai-compat/runtime`
 * 会被市场升级（覆盖目录）带走，183 MB 每升级一次就得重下。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** yunzai-compat/ */
export const PLUGIN_ROOT = path.resolve(HERE, '..');
export const PLUGIN_ID = 'yunzai-compat';

/** 兼容层的状态，由 initPaths 写入 */
const state = {
  /** 宿主给的 per-bot 目录：<HOME>/data/bots/<botId>/plugins/yunzai-compat */
  dataDir: null,
  botId: null,
  /** 共享根：优先 <HOME>/data/shared/<插件id>，老框架回退到 <HOME>/data/<插件id> */
  sharedRoot: null,
  /** 共享根是谁定的：env / ctx / legacy / local，排查用 */
  sharedSource: null,
  /** 老框架的共享根，迁移用；没有就是 null */
  legacyRoot: null,
  home: null,
};

/**
 * 从 per-bot 目录反推 <HOME>。
 * `<HOME>/data/bots/<botId>/plugins/<pluginId>` → 上溯 4 层到 `<HOME>/data`。
 */
function homeFromDataDir(dataDir) {
  const parts = path.resolve(dataDir).split(path.sep);
  const i = parts.lastIndexOf('bots');
  // 至少要留有 `末尾/data/bots`，否则不是我们认识的布局
  if (i < 2) return null;
  return parts.slice(0, i - 1).join(path.sep) || path.sep;
}

function botIdFromDataDir(dataDir) {
  const parts = path.resolve(dataDir).split(path.sep);
  // .../bots/<botId>/plugins/<pluginId>
  const i = parts.lastIndexOf('plugins');
  if (i < 1) return null;
  return parts[i - 1] || null;
}

/**
 * 初始化目录。必须在 startCompat 之前调用。
 *
 * @param {object} opts
 * @param {string} [opts.dataDir]    宿主 ctx.dataDir（内建插件独有），按机器人
 * @param {string} [opts.sharedDir]  宿主 ctx.sharedDir（框架 1.2.3+），跨机器人
 * @param {string} [opts.home]       显式指定宿主根目录（测试用）
 * @param {string} [opts.botId]
 */
export function initPaths({ dataDir = null, sharedDir = null, home = null, botId = null } = {}) {
  let resolvedHome = home ? path.resolve(home) : null;
  if (!resolvedHome && dataDir) resolvedHome = homeFromDataDir(dataDir);
  if (!resolvedHome && process.env.ROOST_HOME) resolvedHome = path.resolve(process.env.ROOST_HOME);

  /*
   * 显式指定共享目录。用途：同一台机器上跑多个实例（开发实例 + 运行副本）时，
   * 让它们共用同一份 183MB 运行时，而不是各下一份。
   */
  const sharedOverride = process.env.ROOST_YUNZAI_SHARED
    ? path.resolve(process.env.ROOST_YUNZAI_SHARED)
    : null;

  /*
   * 老框架的共享根：`<HOME>/data/<插件id>`。
   * 只在能反推出 HOME 时才有值；它同时是「要不要迁移」的判据。
   */
  const legacyRoot = resolvedHome ? path.join(resolvedHome, 'data', PLUGIN_ID) : null;

  let sharedRoot;
  let sharedSource;
  if (sharedOverride) {
    sharedRoot = sharedOverride;
    sharedSource = 'env';
  }
  else if (sharedDir) {
    // 框架给的一等路径：跟实例走，不跟机器人走
    sharedRoot = path.resolve(sharedDir);
    sharedSource = 'ctx';
  }
  else if (legacyRoot) {
    sharedRoot = legacyRoot;
    sharedSource = 'legacy';
  }
  else {
    // 全都没有（脱离宿主单跑）时放在插件仓的 .data 下，方便调试又不会污染仓库
    sharedRoot = path.join(PLUGIN_ROOT, '.data');
    sharedSource = 'local';
  }

  state.dataDir = dataDir ? path.resolve(dataDir) : null;
  state.botId = botId ?? (dataDir ? botIdFromDataDir(dataDir) : null);
  state.sharedRoot = sharedRoot;
  state.sharedSource = sharedSource;
  state.legacyRoot = legacyRoot && legacyRoot !== sharedRoot ? legacyRoot : null;
  state.home = resolvedHome;

  return { ...state };
}

export function pathsState() {
  return { ...state };
}

/** 共享根（不存在就建） */
export function sharedRoot() {
  if (!state.sharedRoot) initPaths();
  fs.mkdirSync(state.sharedRoot, { recursive: true });
  return state.sharedRoot;
}

/** TRSS 根目录（冒充 yunzai 的安装目录） */
export function runtimeDir() {
  return path.join(sharedRoot(), 'runtime');
}

/** 下载的 yunzai 插件放这里，所有机器人共用 */
export function zyunzaiPluginsDir() {
  return path.join(runtimeDir(), 'plugins');
}

/** 渲染资源缓存：CSS / 字体 / 立绘，从 CDN 回源一次就不再走网 */
export function resCacheDir() {
  return path.join(sharedRoot(), 'res-cache');
}

/** 安装用的临时包目录 */
export function downloadDir() {
  return path.join(sharedRoot(), 'downloads');
}

/**
 * 该机器人的专属目录。
 * 目前只放日志 / 临时产物**不放运行时**，原因在文件头：运行时是进程内单例。
 */
export function botDataDir(botId = state.botId) {
  if (state.dataDir) {
    fs.mkdirSync(state.dataDir, { recursive: true });
    return state.dataDir;
  }
  const dir = path.join(sharedRoot(), 'bots', botId || '_default');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * KV 落盘文件（**共用一份**）。
 *
 * 为什么不是 `botDataDir()/kv.json`：TRSS 的 `PluginsLoader` 是静态单例、
 * `global.Bot` 也只有一个实例，一个进程里只能跑一份运行时。按机器人分文件
 * 也只是「先 setup 的那只鸟抢到文件名」，反而更难排查。
 *
 * 共用也不会串台：yunzai 插件的键是用户维度（`miao:cookie:<QQ号>`），
 * 同一个人问哪只鸟都该是同一份 cookie。
 */
export function kvFile() {
  return path.join(sharedRoot(), 'kv.json');
}

/**
 * 修复 `node_modules` 里的 `file:` 符号链接。
 *
 * TRSS 把 lodash / md5 / moment / node-fetch / oicq 放在 `lib/modules/` 下，
 * 再用 `"lodash": "file:./lib/modules/lodash"` 声明。npm 在 Windows 上会建
 * **绝对路径**的 junction —— 整个 runtime 目录一搬，链接就全部指向旧地址，
 * 表现是 `Cannot find package 'node-fetch'`。
 *
 * 还有第二种坏法：目录是**复制**过来的（`fs.cpSync` / 资源管理器 / 压缩包解压），
 * junction 会被解引用成真实目录。这时链接本身不「断」，但 `lodash/index.js` 里那句
 * `import "../../../node_modules/es-toolkit/..."` 是从**真实路径**算的：
 * 走 junction 时 `../../../` 落在 `runtime/`（正确），变成真实目录后落在
 * `sharedRoot/`（找不到 es-toolkit）。
 *
 * 所以这里以 `lib/modules/` 为准逐个核对，三种情况都修：
 *   缺链接 → 建；链接断了 → 重建；本应是链接却是同版本的真实目录 → 换成链接。
 *
 * 版本不一致的真实目录不动（那是用户自己 npm install 的新版本，替换会降级）。
 *
 * @returns {number} 修好的条数
 */
export function repairModuleLinks() {
  const rt = runtimeDir();
  const nm = path.join(rt, 'node_modules');
  const modulesDir = path.join(rt, 'lib', 'modules');
  if (!fs.existsSync(nm) || !fs.existsSync(modulesDir)) return 0;

  /**
   * 两边是不是同一个包（判「这是 file: 依赖的复制副本」用）。
   *
   * 不能只看 version：TRSS 的 `lib/modules/*` 是内联模块，package.json 里
   * **没有 version 字段**，只有 name。所以判据是 name 相同，且版本要么都缺、
   * 要么相等；一边有版本一边没有，说明 node_modules 里是另一份真正的发布包，
   * 不能换成链接（会把用户的版本降级成内联源码）。
   */
  const samePackage = (a, b) => {
    try {
      const ja = JSON.parse(fs.readFileSync(path.join(a, 'package.json'), 'utf8'));
      const jb = JSON.parse(fs.readFileSync(path.join(b, 'package.json'), 'utf8'));
      if (!ja.name || ja.name !== jb.name) return false;
      if (ja.version || jb.version) return ja.version === jb.version;
      return true;
    }
    catch {
      return false;
    }
  };

  let fixed = 0;
  for (const name of fs.readdirSync(modulesDir)) {
    const target = path.join(modulesDir, name);
    const linkPath = path.join(nm, name);
    try {
      if (!fs.statSync(target).isDirectory()) continue;
    }
    catch {
      continue;
    }

    let stat = null;
    try {
      stat = fs.lstatSync(linkPath);
    }
    catch {
      stat = null;
    }

    // 1) 压根没有：补一个
    if (!stat) {
      try {
        fs.symlinkSync(target, linkPath, 'junction');
        fixed++;
      }
      catch {
        /* 没有权限就留给 npm install */
      }
      continue;
    }

    if (stat.isSymbolicLink()) {
      // 2) 链接还在且目标有效：不用管
      try {
        if (fs.existsSync(fs.realpathSync(linkPath))) continue;
      }
      catch {
        /* 断了，往下重建 */
      }
      try {
        fs.unlinkSync(linkPath);
        fs.symlinkSync(target, linkPath, 'junction');
        fixed++;
      }
      catch {
        /* 没有权限 */
      }
      continue;
    }

    // 3) 真实目录：同版本就说明是 file: 依赖被复制出来的副本，换回链接
    if (stat.isDirectory() && samePackage(linkPath, target)) {
      try {
        fs.rmSync(linkPath, { recursive: true, force: true });
        fs.symlinkSync(target, linkPath, 'junction');
        fixed++;
      }
      catch {
        /* 删不掉就保持原样，最多是多占一份磁盘 */
      }
    }
  }
  return fixed;
}

/**
 * 把旧布局（runtime 在插件代码目录里）搬到共享目录。
 * 只搬一次：目标已存在就跳过。搬完顺手修一次符号链接。
 *
 * @returns {{moved:boolean, from:string, to:string}}
 */
export function migrateLegacyRuntime() {
  const from = path.join(PLUGIN_ROOT, 'runtime');
  const to = runtimeDir();
  if (!fs.existsSync(from)) return { moved: false, from, to };
  if (fs.existsSync(to) && fs.readdirSync(to).length) return { moved: false, from, to };

  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch {
    // 跨盘会 EPERM / EXDEV，退回逐项复制
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
  repairModuleLinks();
  return { moved: true, from, to };
}

/**
 * 把老框架的共享根（`<HOME>/data/<插件id>`）搬到 `ctx.sharedDir`（`data/shared/<插件id>`）。
 *
 * 只在新位置**空着**时搬——新位置有内容说明已经迁过，或者框架侧写过东西，
 * 这时候再搬只会覆盖更新的运行时。
 *
 * 搬不动（另一个实例正占着这些文件、权限不足）时**退回旧位置继续用**：
 * 路径旧一点没关系，把 `state.sharedRoot` 停在新位置会让 188MB 运行时凭空消失，
 * 下次启动就得整份重下。
 *
 * @returns {{moved:boolean, from:string|null, to:string, reason:string}}
 */
export function migrateLegacyShared() {
  const from = state.legacyRoot;
  const to = state.sharedRoot;
  if (!from || !to || from === to) return { moved: false, from, to, reason: 'none' };
  if (!fs.existsSync(from)) return { moved: false, from, to, reason: 'absent' };

  try {
    if (fs.existsSync(to) && fs.readdirSync(to).length) {
      return { moved: false, from, to, reason: 'target-not-empty' };
    }
  }
  catch {
    /* 读不到就当它是空的，让下面的写入自己报错 */
  }

  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  }
  catch {
    // 跨盘 EXDEV / 文件被占用：退回逐项复制
    try {
      fs.cpSync(from, to, { recursive: true });
    }
    catch (e) {
      state.sharedRoot = from;
      state.sharedSource = 'legacy';
      state.legacyRoot = null;
      return { moved: false, from, to: from, reason: `failed: ${e?.message ?? e}` };
    }
    try {
      fs.rmSync(from, { recursive: true, force: true });
    }
    catch {
      /* 复制已完成，旧目录删不掉就留着 */
    }
  }

  repairModuleLinks();
  state.legacyRoot = null;
  return { moved: true, from, to, reason: 'ok' };
}

/**
 * 补齐 TRSS **核心自带**的 `plugins/other` 与 `plugins/system`。
 *
 * 为什么必须有：我们 vendor 运行时只搬了 `lib/`，漏了这两个内置插件目录。
 * 后果不是「少两个命令」这么轻——**很多原版插件直接 import 它们**：
 * liangshi-calc 的 `apps/liangshiStart.js` 就 `import { Restart } from
 * '../../../plugins/other/restart.js'`，文件不在 → 整个 app 加载失败
 * （2026-11-30 实测，error.log 里 26 次 `Cannot find module`）。`Yunzai.TRSS.me`
 * 也读 `plugins/TRSS-Plugin/Apps`（那个属于 TRSS-Plugin，另一条线）。
 *
 * 做法：把这两个目录作为**插件内置资源**（`vendor/trss-core/`）随插件分发，
 * 启动时「缺哪个补哪个」，**已存在的绝不覆盖**——用户可能自己更新过 TRSS
 * 内置插件，或者换过版本，以运行时里的为准。
 *
 * @returns {{copied:string[], skipped:string[], failed:string[]}}
 */
export function ensureCorePlugins () {
  const src = path.join(PLUGIN_ROOT, 'vendor', 'trss-core');
  const dest = zyunzaiPluginsDir();
  const out = { copied: [], skipped: [], failed: [] };
  if (!fs.existsSync(src)) return out;

  let entries = [];
  try {
    entries = fs.readdirSync(src, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }

  for (const ent of entries) {
    const name = ent.name;
    const from = path.join(src, name);
    const to = path.join(dest, name);
    /** 运行时里已经有同名目录（哪怕空）就当用户/官方版本，不覆盖 */
    if (fs.existsSync(to)) {
      out.skipped.push(name);
      continue;
    }
    try {
      fs.mkdirSync(dest, { recursive: true });
      fs.cpSync(from, to, { recursive: true });
      out.copied.push(name);
    } catch (e) {
      out.failed.push(`${name}: ${e?.message ?? e}`);
    }
  }
  return out;
}
