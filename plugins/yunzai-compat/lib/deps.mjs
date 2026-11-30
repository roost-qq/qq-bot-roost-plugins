/**
 * 依赖管理
 * ========
 *
 * 解决两个具体的坑：
 *
 * 1. **装的时候全量装是空转**。`installer.mjs` 早先是 `npm install --omit=dev`
 *    直接跑在插件目录里，实测 miao 声明的 `cheerio` / `image-size` 在 runtime
 *    的 26 个依赖里本来就有 —— 一次安装白等几十秒，还可能因为网络失败把
 *    「装好了」变成「装了一半」。
 * 2. **缺了也看不出来**。TRSS 的依赖有三处来源（`runtime/node_modules`、
 *    `runtime/lib/modules`（vendor 进仓库的）、插件自己的 `node_modules`），
 *    任何一处命中就算有；只看一个地方会误报，全都不看就只能靠报错猜。
 *
 * 所以这里做的是「先算清楚缺什么，再只装缺的」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runtimeDir, zyunzaiPluginsDir } from './paths.mjs';

const run = promisify(execFile);

/** 依赖可能出现的三处位置，按 TRSS 的解析顺序排 */
function searchDirs (id) {
  const rt = runtimeDir();
  return [
    path.join(rt, 'node_modules'),
    path.join(rt, 'lib', 'modules'),
    path.join(zyunzaiPluginsDir(), id, 'node_modules'),
  ];
}

/** 读 package.json，读不到返回 null */
function readPkg (file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 在某个目录里找包，返回 { ok, where, version } */
function locate (id, name) {
  for (const dir of searchDirs(id)) {
    const pkg = readPkg(path.join(dir, name, 'package.json'));
    if (pkg) return { ok: true, where: path.relative(runtimeDir(), path.join(dir, name)) || '.', version: pkg.version ?? '' };
  }
  return { ok: false, where: '', version: '' };
}

/** 已装插件目录里能读到的插件（只认有 package.json 的） */
function pluginIds () {
  try {
    return fs.readdirSync(zyunzaiPluginsDir(), { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * 依赖总览。
 *
 * @returns {{ok:boolean, runtime:string, plugins:Array, missing:Array<{plugin:string,name:string,range:string}>}}
 */
export function depsReport () {
  const plugins = [];
  const missing = [];

  for (const id of pluginIds()) {
    const pkg = readPkg(path.join(zyunzaiPluginsDir(), id, 'package.json'));
    if (!pkg) {
      plugins.push({ id, declared: 0, ok: 0, missing: [], deps: [], note: '没有 package.json，无依赖声明' });
      continue;
    }
    const deps = Object.entries(pkg.dependencies ?? {}).map(([name, range]) => {
      const hit = locate(id, name);
      if (!hit.ok) missing.push({ plugin: id, name, range: String(range) });
      return { name, range: String(range), ...hit };
    });
    plugins.push({
      id,
      declared: deps.length,
      ok: deps.filter((d) => d.ok).length,
      missing: deps.filter((d) => !d.ok).map((d) => d.name),
      deps,
    });
  }

  return { ok: true, runtime: runtimeDir(), plugins, missing };
}

/**
 * 只装缺的依赖，装到 runtime 根（所有插件共用）。
 *
 * 装到 runtime 而不是插件目录：TRSS 的解析顺序是 `runtime/node_modules` 优先，
 * 而且多个插件依赖同一个包时只该有一份。插件自带的 `node_modules` 不动。
 *
 * @param {Array<{name:string, range:string}>} list
 * @param {{log?:object}} [opts]
 */
export async function installMissing (list, { log } = {}) {
  /** 同一个包被多个插件声明时只装一次；版本号取第一个（够用，冲突少见） */
  const spec = new Map();
  for (const i of list ?? []) {
    const name = String(i?.name ?? '').trim();
    if (!name) continue;
    if (!spec.has(name)) spec.set(name, i?.range ? `${name}@${i.range}` : name);
  }
  if (!spec.size) return { ok: true, installed: [], skipped: true };

  const args = ['install', '--omit=dev', '--no-audit', '--no-fund', ...spec.values()];
  log?.info?.(`[yunzai-compat] 安装缺失依赖 ${spec.size} 个：${[...spec.keys()].join(', ')}`);
  try {
    const { stdout, stderr } = await run('npm', args, {
      cwd: runtimeDir(),
      timeout: 300_000,
      shell: process.platform === 'win32',
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, installed: [...spec.keys()], output: `${stdout ?? ''}${stderr ?? ''}`.slice(-2000) };
  } catch (e) {
    return {
      ok: false,
      installed: [],
      error: e?.message ?? String(e),
      output: `${e?.stdout ?? ''}${e?.stderr ?? ''}`.slice(-2000),
    };
  }
}
