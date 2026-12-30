/**
 * 配置读取与归一化（完整实现，非桩）
 * =====================================
 * 照 voice-reply/lib/config.mjs 的模式：
 *   - 每次请求读盘，清空配置不会留旧值；
 *   - 清单 default 是唯一来源；
 *   - secret 字段不进 DEFAULTS，由宿主 secrets / 环境变量单独合入。
 *
 * 数据目录名固定为 `song-cover`：S01 的 checkExtDataFile 校验 base 是
 * `<dataDir>/extension-data/<id>/`，id 来自令牌绑定的扩展 id。名字不一致，
 * S05 发语音会被拒。
 */
import { readFileSync, existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));

/** 非 secret 字段的清单默认值；secret 永不进这里（否则会明文下发面板）。 */
export const DEFAULTS = Object.fromEntries(
  Object.entries(MANIFEST.config)
    .filter(([, v]) => !v.secret)
    .map(([k, v]) => [k, v.default]),
);

/** 数据目录的根：安装后在宿主的 extension-data 下，未安装时在默认 launcher 目录下。 */
export function launcherDir(env = process.env, root = ROOT) {
  if (basename(dirname(root)) === 'extensions') return dirname(dirname(root));
  return env.ROOST_LAUNCHER_DIR || join(homedir(), '.dsh', 'dsh-roost');
}

/** 本扩展的数据目录：`launcherDir/extension-data/song-cover`（名字必须与扩展 id 一致）。 */
export function dataDir(env = process.env) {
  return resolve(env.SONG_COVER_DATA_DIR || join(launcherDir(env), 'extension-data', 'song-cover'));
}

/**
 * 宿主共享依赖目录（S36）：优先 ROOST_DEPS_DIR；宿主 launcher 拉起 MCP 子进程时会剥掉该变量，
 * 按安装布局回退 `<launcher>/deps`（与宿主 ext-patch 受管块默认值一致），否则 ffmpeg 探测不到。
 */
export function sharedDepsDir(env = process.env, root = ROOT) {
  const explicit = String((env && env.ROOST_DEPS_DIR) || '').trim();
  if (explicit) return explicit;
  return join(launcherDir(env, root), 'deps');
}

function readObject(file) {
  const v = JSON.parse(readFileSync(file, 'utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('配置文件需要 JSON 对象');
  return v;
}

/**
 * 归一化配置：逐字段按清单校验类型 / 范围 / 选项，secret 从第二个参数合入。
 * @param {object} input  非 secret 值（面板或 env 传来的原始值）
 * @param {object} secret secret 值（如 { neteaseCookie }）
 */
export function normalizeConfig(input = {}, secret = {}) {
  const c = {};
  for (const [k, f] of Object.entries(MANIFEST.config)) {
    if (f.secret) continue;
    const v = Object.hasOwn(input, k) ? input[k] : f.default;
    if (f.type === 'boolean') {
      if (typeof v !== 'boolean') throw new Error(`${f.label}需要布尔值`);
    } else if (f.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < f.min || v > f.max || (f.integer && !Number.isInteger(v))) {
        throw new Error(`${f.label}超出允许范围`);
      }
    } else if (f.type === 'array') {
      if (!Array.isArray(v) || v.length > f.maxItems || v.some((x) => typeof x !== 'string' || x.length > 1000)) {
        throw new Error(`${f.label}格式有误`);
      }
    } else {
      if (typeof v !== 'string' || (f.maxLength && v.length > f.maxLength) || (f.options && !f.options.includes(v))) {
        throw new Error(`${f.label}格式有误`);
      }
    }
    c[k] = typeof v === 'string' ? v.trim() : structuredClone(v);
  }
  c.neteaseCookie = String(secret?.neteaseCookie ?? '');
  return c;
}

/**
 * MCP 与进程内面板共用同一份原生配置；每次请求读盘，清空配置不会留下旧值。
 * secret 从宿主的 secrets 文件（安装后）或传入的 secrets / 环境变量（开发时）合入。
 */
export function currentConfig({ config, secrets, env = process.env, root = ROOT } = {}) {
  const installed = basename(dirname(root)) === 'extensions';
  const disk = join(root, 'config.json');
  const values = existsSync(disk) ? readObject(disk) : installed ? {} : config ?? JSON.parse(env.ROOST_EXT_CONFIG || '{}');
  const secretFile = join(launcherDir(env, root), 'secrets', 'song-cover.config.json');
  const secret = installed
    ? existsSync(secretFile)
      ? readObject(secretFile)
      : {}
    : secrets ?? { neteaseCookie: env.ROOST_EXT_SECRET_NETEASECOOKIE || '' };
  return normalizeConfig(values, secret);
}
