/**
 * 设置项读写（父进程侧）
 * ====================
 *
 * 两条路，按插件能力自动选：
 *
 *   1. **有锅巴适配**（`guoba.support.js`）：向子进程要 `schemas` + 当前值，
 *      页面按 schema 渲染表单；保存走 `setConfigData()` —— 和 `#喵喵设置`
 *      同一条代码路径，写内存 + 重新生成 `config/cfg.js`，**实时生效**，
 *      不用重载运行时。
 *   2. **没有锅巴适配**：退回读 `config/*.yaml` 原文，给一个原样文本框。
 *      这条路不解析 YAML（不想为它引依赖），改的是文件本身，保存后要
 *      「重新加载」才生效 —— 页面上如实写清楚。
 *
 * 为什么读配置要绕一次子进程：见 `manager.mjs` 的 `callWorker()`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { zyunzaiPluginsDir, runtimeDir } from './paths.mjs';
import { callWorker } from './manager.mjs';

/**
 * 「TRSS 核心配置」的伪 id。
 *
 * 原生 TRSS 的全局配置在 `runtime/config/config/*.yaml`（bot / group / redis /
 * server / db / renderer / other / satori / milky），不隶属任何插件。设置页下拉
 * 原先只列已装插件，用户改群冷却、Redis、端口只能手工开文件（2026-11-30 审计）。
 * 用一个不会和真实插件重名的 id（`__` 开头，插件 id 只允许 `[\w.-]+` 但不会这么起）
 * 映射到那个目录。
 */
export const CORE_CONFIG_ID = '__core__';
export const CORE_CONFIG_LABEL = 'TRSS 核心配置';

/** 是不是「核心配置」伪 id */
export function isCoreId (id) {
  return String(id ?? '') === CORE_CONFIG_ID;
}

/** 核心配置目录 */
function coreConfigDir () {
  return path.join(runtimeDir(), 'config', 'config');
}

/** 插件目录，带名字合法性检查（防止 `..` 跳出 plugins/） */
export function pluginDir (id) {
  const base = zyunzaiPluginsDir();
  const name = String(id ?? '');
  if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new Error('非法的插件名');
  return path.join(base, name);
}

/** 某个 id 对应的 config 目录（核心配置或插件各自） */
function configDirOf (id) {
  return isCoreId(id) ? coreConfigDir() : path.join(pluginDir(id), 'config');
}

/** 这个插件有没有锅巴适配（只看文件在不在，真正能不能加载由子进程说了算） */
export function hasGuoba (id) {
  /** 核心配置没有锅巴适配，只能走 YAML 原文 */
  if (isCoreId(id)) return false;
  const dir = pluginDir(id);
  return ['guoba.support.js', 'guoba.support.mjs'].some((f) => fs.existsSync(path.join(dir, f)));
}

/** `config/` 下的 YAML 文件清单 */
export function yamlFiles (id) {
  const dir = configDirOf(id);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f));
  } catch {
    return [];
  }
  return names.map((name) => {
    const file = path.join(dir, name);
    let text = '';
    let mtime = 0;
    try {
      text = fs.readFileSync(file, 'utf8');
      mtime = fs.statSync(file).mtimeMs;
    } catch { /* 读不到就按空文件展示 */ }
    return { name, text, mtime };
  });
}

/**
 * 读设置项。
 *
 * @returns {Promise<{ok:boolean, guoba:boolean, error?:string, files?:Array}>}
 *   有锅巴 → `{ok, guoba:true, info, schemas, data, canSave}`
 *   没锅巴 → `{ok, guoba:false, files:[{name,text,mtime}]}`
 */
export async function readSettings (id) {
  /** 核心配置：没有锅巴适配，直接给 YAML 原文；额外带上人读标签 */
  if (isCoreId(id)) {
    return { ok: true, guoba: false, core: true, label: CORE_CONFIG_LABEL, files: yamlFiles(id), reloadRequired: true };
  }
  if (!hasGuoba(id)) {
    return { ok: true, guoba: false, files: yamlFiles(id), reloadRequired: true };
  }
  const r = await callWorker('config.list', { id });
  if (!r?.ok) return { ok: false, guoba: true, error: r?.error ?? '读取失败' };
  if (!r.data?.guoba) {
    /** 文件在但导不出 `supportGuoba()`：当作没有适配，退回 YAML */
    return { ok: true, guoba: false, files: yamlFiles(id), reloadRequired: true };
  }
  return { ok: true, guoba: true, ...r.data };
}

/**
 * 按表单保存（锅巴路径）。
 * 返回 `{ok, msg}`；失败带 `error`。
 */
export async function saveSettings (id, data) {
  const r = await callWorker('config.save', { id, data }, 60_000);
  if (!r?.ok) return { ok: false, error: r?.error ?? '保存失败' };
  if (r.data?.status === 'fail') return { ok: false, error: r.data.msg || '保存失败' };
  return { ok: true, msg: r.data?.msg || '已保存' };
}

/** 写回一个 YAML 文件（只允许 `config/` 下已存在的 .yml/.yaml） */
export function writeYaml (id, name, text) {
  const dir = configDirOf(id);
  const file = path.join(dir, String(name ?? ''));
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('非法的文件名');
  if (!/\.ya?ml$/i.test(rel)) throw new Error('只允许写 YAML 文件');
  if (!fs.existsSync(file)) throw new Error(`文件不存在：${name}`);
  fs.writeFileSync(file, String(text ?? ''), 'utf8');
  return { ok: true, reloadRequired: true };
}
