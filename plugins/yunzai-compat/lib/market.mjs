/**
 * 插件市场：从社区索引取插件清单
 * ============================
 *
 * 索引源是 [Yunzai-Bot-plugins-index](https://github.com/yhArcadia/Yunzai-Bot-plugins-index)——
 * 社区维护的 Markdown 表格，按用途分成六个文件。它没有 API，只能拉原文自己解析，
 * 所以这里做三件事：
 *
 *   1. 取六个 md（走 `net.mjs`：直连 → 代理 → ghproxy 镜像）；
 *   2. 解表格，抽出「名称 / 作者 / 备注 / 仓库地址」，识别 GitHub 与 Gitee；
 *   3. 落盘缓存 6 小时，索引挂了还能用上次的清单（并如实标注「缓存」）。
 *
 * 为什么不在构建时把清单打包进插件：这份索引每天都有新条目，打包等于交付那天
 * 就过期了。宁可第一次打开慢几秒。
 *
 * 代理设置存在共享根的 `market.json` 里（面板可改），也认环境变量，见 `net.mjs`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { sharedRoot } from './paths.mjs';
import { fetchText, proxyOf } from './net.mjs';
import { installPlugin, installGiteePlugin, installJsFile } from './installer.mjs';

/** 索引仓库与分支 */
const INDEX_REPO = 'yhArcadia/Yunzai-Bot-plugins-index';
const INDEX_BRANCH = 'main';

/**
 * 六个分类文件。
 *
 * `kind`：
 *   plugin —— 一个仓库一个插件，可以整目录装
 *   js     —— 单文件插件，装到 `plugins/example/`
 *   none   —— 教程 / 一键部署脚本，不是插件，只给链接
 */
export const CATEGORIES = [
  { key: 'function', file: 'Function-Plugin.md', label: '功能类', kind: 'plugin' },
  { key: 'game', file: 'Game-Plugin.md', label: '游戏类', kind: 'plugin' },
  { key: 'wordgame', file: 'WordGame-Plugin.md', label: '文游类', kind: 'plugin' },
  { key: 'js', file: 'JS-Plugin.md', label: '单文件', kind: 'js' },
  { key: 'easy', file: 'Easy-Use.md', label: '部署脚本', kind: 'none' },
  { key: 'resource', file: 'Resource.md', label: '教程资源', kind: 'none' },
];

/** 缓存有效期 */
const TTL = 6 * 60 * 60 * 1000;

function cacheFile () {
  return path.join(sharedRoot(), 'market-cache.json');
}

function configFile () {
  return path.join(sharedRoot(), 'market.json');
}

/** 市场设置（目前只有代理与索引分支） */
export function readMarketConfig () {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch { /* 没配过 */ }
  return {
    proxy: saved.proxy ?? '',
    /** 只影响展示：告诉页面当前实际用的是哪个代理 */
    envProxy: proxyOf(),
    indexRepo: saved.indexRepo || INDEX_REPO,
    branch: saved.branch || INDEX_BRANCH,
  };
}

export function writeMarketConfig (patch = {}) {
  const cur = readMarketConfig();
  const next = {
    proxy: patch.proxy != null ? String(patch.proxy).trim() : cur.proxy,
    indexRepo: patch.indexRepo ? String(patch.indexRepo).trim() : cur.indexRepo,
    branch: patch.branch ? String(patch.branch).trim() : cur.branch,
  };
  fs.writeFileSync(configFile(), JSON.stringify(next, null, 2), 'utf8');
  /**
   * 面板改的代理要立刻生效：`net.mjs` 每次调用都会读 `process.env`，
   * 所以把它同步过去（空值就删掉，别留一个空字符串把环境变量顶掉）。
   */
  if (next.proxy) process.env.ROOST_YUNZAI_PROXY = next.proxy;
  else delete process.env.ROOST_YUNZAI_PROXY;
  return readMarketConfig();
}

/** 启动时把面板里存的代理灌进环境，`net.mjs` 才用得上 */
export function applySavedProxy () {
  try {
    const saved = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    if (saved.proxy) process.env.ROOST_YUNZAI_PROXY = String(saved.proxy);
  } catch { /* 没配过就走环境变量 */ }
}

/* ---------------- Markdown 表格解析 ---------------- */

/** 按未转义的 `|` 切表格行（`\|` 是内容里的竖线） */
function splitRow (line) {
  const cells = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  // 首尾空单元（行首行尾的竖线）
  if (cells.length && !cells[0].trim()) cells.shift();
  if (cells.length && !cells[cells.length - 1].trim()) cells.pop();
  return cells.map((c) => c.trim());
}

/** 表格里第一个 `[文字](地址)` */
function firstLink (cell) {
  const m = String(cell ?? '').match(/\[([^\]]*)\]\(([^)\s]+)\)/);
  if (!m) return null;
  return { text: m[1].trim(), url: m[2].trim() };
}

/** 去掉 markdown 标记，留可读文本 */
function plain (cell) {
  return String(cell ?? '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/~~|[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从链接里认出仓库。
 * 只认 GitHub / Gitee：其它站点（博客、文档站）没有归档地址，装不了。
 */
export function repoOf (url) {
  const m = String(url ?? '').match(/^https?:\/\/(?:www\.)?(github|gitee)\.com\/([^/?#]+)\/([^/?#]+)/i);
  if (!m) return null;
  const host = m[1].toLowerCase();
  const owner = m[2];
  const repo = m[3].replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!owner || !repo || ['search', 'topics', 'collections', 'explore'].includes(owner)) return null;
  return { host, owner, repo };
}

/**
 * 索引里有些条目把「名称」列链到了官网 / 文档站，而不是仓库，导致
 * `repoOf()` 认不出 → 标成装不了。这些插件**真实仓库是存在的**，只是
 * 索引没写。按「名字关键词 / 官网域名」补一张已知仓库表。
 *
 * 第一个就是典型：`TRSS 插件 (TRSS-Plugin)` 的 link 是 `https://Yunzai.TRSS.me`，
 * 但仓库是 `TimeRainStarSky/TRSS-Plugin`。它是 TRSS 生态的核心插件
 * （`Yunzai.TRSS.me` 依赖它的 `Apps/`，很多插件 import 它的能力），装不上影响面很大
 * （2026-11-30 审计发现）。
 *
 * 只补「确实不是 github/gitee 链接」的条目，命中 github/gitee 的仍以索引为准。
 */
const KNOWN_REPOS = [
  { test: /TRSS-Plugin|TRSS\s*插件|Yunzai\.TRSS\.me/i, host: 'github', owner: 'TimeRainStarSky', repo: 'TRSS-Plugin' },
];

/** 从「已知仓库表」兜底认仓库；认不出返回 null */
export function knownRepoOf (name, url) {
  const hay = `${name ?? ''} ${url ?? ''}`;
  for (const k of KNOWN_REPOS) {
    if (k.test.test(hay)) return { host: k.host, owner: k.owner, repo: k.repo };
  }
  return null;
}

/**
 * 对一批条目补全「已知仓库」。
 *
 * 为什么也要跑在**缓存**上：市场缓存 6 小时重建一次，而缓存里存的是
 * 已经算好的 `installable`（旧逻辑算的）。如果只在解析时补，用户升级插件后
 * 最多要等 6 小时才看到 TRSS-Plugin 变成可装。这里对读到的条目再过一遍，
 * 旧缓存也能立刻生效，且**幂等**（已经是 github/gitee 的原样返回）。
 */
export function applyKnownRepos (items) {
  if (!Array.isArray(items)) return items;
  for (const it of items) {
    if (!it || it.kind !== 'plugin' || it.installable) continue;
    const repo = knownRepoOf(it.name, it.link);
    if (!repo) continue;
    it.host = repo.host;
    it.owner = repo.owner;
    it.repo = repo.repo;
    it.id = repo.repo;
    it.installable = true;
    it.why = '';
  }
  return items;
}

/**
 * 把「给人看的源码页」换成「能直接下载的原文」。
 *
 * 索引里的源码列两种地址都有：`github.com/o/r/blob/…`（HTML 页面）、
 * `gitee.com/o/r/blob/…`（同样是页面）、以及已经是 raw 的直链。
 * 下载 HTML 只会拿到一坨网页，所以统一纠正：
 *   github.com/o/r/(blob|raw)/  → raw.githubusercontent.com/o/r/
 *   gitee.com/o/r/blob/         → gitee.com/o/r/raw/
 */
export function rawify (url) {
  const s = String(url ?? '').trim();
  if (!s) return '';
  if (/^https?:\/\/raw\.githubusercontent\.com\//i.test(s)) return s;
  const gh = s.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/i);
  if (gh) {
    const tail = gh[3].replace(/^refs\/heads\//i, '');
    return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${tail}`;
  }
  const ge = s.match(/^https?:\/\/(?:www\.)?gitee\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
  if (ge) return `https://gitee.com/${ge[1]}/${ge[2]}/raw/${ge[3]}`;
  return s;
}

/**
 * 解析一个分类文件。
 *
 * 表头不固定（`| 名称 | 作者 | 备注 |` 和 `| 名称 | 作者 | 源码 | 备注 |` 都有），
 * 所以先读表头定位列，再按位置取值；缺列时按 名称/作者/备注 兜底。
 */
export function parseCategory (md, category) {
  const lines = String(md ?? '').split(/\r?\n/);
  let cols = { name: 0, author: 1, src: -1, desc: 2 };

  let headerAt = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('|')) continue;
    const cells = splitRow(lines[i]);
    if (cells.some((c) => c.includes('名称'))) {
      headerAt = i;
      cells.forEach((c, idx) => {
        if (c.includes('名称')) cols.name = idx;
        else if (c.includes('作者')) cols.author = idx;
        else if (c.includes('源码')) cols.src = idx;
        else if (c.includes('备注')) cols.desc = idx;
      });
      break;
    }
  }
  if (headerAt < 0) return [];

  const items = [];
  for (let i = headerAt + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('|')) continue;
    /** 分隔行 `| --- | --- |` 跳过 */
    if (/^\|[\s:|-]+\|?$/.test(line)) continue;

    const cells = splitRow(line);
    if (!cells.length) continue;
    const nameCell = cells[cols.name] ?? '';
    const link = firstLink(nameCell);
    const authorCell = cells[cols.author] ?? '';
    const authorLink = firstLink(authorCell);
    const srcCell = cols.src >= 0 ? cells[cols.src] ?? '' : '';
    const srcLink = firstLink(srcCell);
    const desc = plain(cells[cols.desc] ?? cells[cells.length - 1] ?? '');

    const name = plain(nameCell) || (link ? link.text : '');
    if (!name) continue;

    const target = link ?? srcLink;
    /** 先按链接认；认不出再看是不是已知仓库（索引链到官网的那几个） */
    const repo = repoOf(target?.url) ?? knownRepoOf(name, target?.url);
    const item = {
      name,
      desc,
      author: plain(authorCell) || authorLink?.text || '',
      authorUrl: authorLink?.url ?? '',
      link: link?.url ?? '',
      category: category.key,
      categoryLabel: category.label,
      kind: category.kind,
      /** js 类：直链源码地址，安装时直接下载这个文件 */
      jsUrl: category.kind === 'js' ? rawify(srcLink?.url ?? '') : '',
      host: repo?.host ?? '',
      owner: repo?.owner ?? '',
      repo: repo?.repo ?? '',
      id: repo ? repo.repo : '',
      /** 能不能一键装：有仓库且是插件类；js 类要有源码直链 */
      installable: category.kind === 'none'
        ? false
        : (category.kind === 'js' ? Boolean(srcLink?.url) : Boolean(repo)),
      why: '',
    };
    if (!item.installable) {
      item.why = category.kind === 'none'
        ? '教程 / 脚本，不是插件'
        : (category.kind === 'js' ? '索引里没给源码直链' : '链接不是 GitHub / Gitee 仓库');
    }
    items.push(item);
  }
  return items;
}

/** 拉一个分类文件 */
async function fetchCategory (category, cfg) {
  const url = `https://raw.githubusercontent.com/${cfg.indexRepo}/${cfg.branch}/${category.file}`;
  const md = await fetchText(url, { mirrors: true, timeout: 20_000 });
  return parseCategory(md, category);
}

/**
 * 取完整清单。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.force] 忽略缓存
 * @returns {Promise<{ok:boolean, items:Array, at:number, cached:boolean, errors:Array, config:object}>}
 */
export async function getMarket ({ force = false } = {}) {
  const cfg = readMarketConfig();

  if (!force) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
      if (c?.at && Date.now() - c.at < TTL && Array.isArray(c.items)) {
        return { ok: true, items: applyKnownRepos(c.items), at: c.at, cached: true, errors: [], config: cfg };
      }
    } catch { /* 没缓存或坏了，往下走 */ }
  }

  const errors = [];
  const groups = await Promise.all(CATEGORIES.map(async (c) => {
    try {
      return { key: c.key, items: await fetchCategory(c, cfg) };
    } catch (e) {
      errors.push(`${c.label}：${e?.message ?? e}`);
      return { key: c.key, items: [] };
    }
  }));

  const items = [];
  const seen = new Set();
  for (const g of groups) {
    for (const it of g.items) {
      /**
       * 去重键：
       *   仓库类 —— `host/owner/repo`（同一个插件可能同时出现在功能类和游戏类）；
       *   单文件 —— 源码直链（**不能按仓库去重**：一个仓库里放十几个 js 很常见，
       *             按仓库去重会把同一仓库的其余插件全丢掉）。
       */
      const dedupe = it.kind === 'js'
        ? `js:${it.jsUrl}`.toLowerCase()
        : (it.id ? `${it.host}/${it.owner}/${it.id}`.toLowerCase() : '');
      if (dedupe) {
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
      }
      items.push(it);
    }
  }

  /** 全挂的时候别用空清单覆盖旧缓存 */
  if (items.length) {
    applyKnownRepos(items);
    try {
      fs.writeFileSync(cacheFile(), JSON.stringify({ at: Date.now(), items }), 'utf8');
    } catch { /* 写不进缓存不影响本次返回 */ }
    return { ok: true, items, at: Date.now(), cached: false, errors, config: cfg };
  }

  try {
    const c = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    if (Array.isArray(c?.items) && c.items.length) {
      return {
        ok: false,
        items: c.items,
        at: c.at,
        cached: true,
        errors: [...errors, '本次全部失败，下面是上次缓存'],
        config: cfg,
      };
    }
  } catch { /* 没有缓存 */ }

  return { ok: false, items: [], at: 0, cached: false, errors, config: cfg };
}

/**
 * 从市场装一个。
 *
 * @param {object} item `getMarket()` 里的一项（至少要 host/owner/repo 或 jsUrl/name）
 * @param {object} [opts]
 * @param {string} [opts.source] 用户选的源：auto/gitee/github。auto 时 Gitee 优先。
 */
export async function installFromMarket (item, { log, source = 'auto' } = {}) {
  const kind = String(item?.kind ?? 'plugin');
  if (!item?.installable) throw new Error(item?.why || '这一项不能直接安装');

  if (kind === 'js') {
    return installJsFile({ name: item.name, url: item.jsUrl }, { log });
  }
  if (!item.owner || !item.repo) throw new Error('链接不是 GitHub / Gitee 仓库，无法直接安装');

  /**
   * 统一交给 installPlugin 分流：它按 source 决定 Gitee/GitHub，auto 时 Gitee 优先
   * 失败回退。显式 gitee 即使索引写的是 GitHub 也能强制走 Gitee。
   */
  return installPlugin(`${item.owner}/${item.repo}`, { log, source });
}
