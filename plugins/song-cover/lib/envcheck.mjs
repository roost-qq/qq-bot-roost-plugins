/**
 * 环境探测（S07 新增）
 * ====================
 * 纯函数 + 注入 env/root/platform，便于离线测试与跨平台（CI Linux）。
 * ffmpegOk / separatorOk / separatorModelOk / checkRoot / listDrives 的行为
 * 照 aurabot `studio/env/install.ts:292-350`（MIT）迁移，来源声明见 THIRD-PARTY.md。
 */
import { existsSync, readdirSync, statfsSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

export const DEFAULT_SEPARATOR_MODEL = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt';

/**
 * 宿主共享功能包里的 FFmpeg 路径（S10）：<depsDir>/node_modules/@ffmpeg-installer/<platform>-<arch>/ffmpeg(.exe)。
 * 只读探测，不创建目录；不存在或参数非法返回 ''，绝不抛错。
 */
export function sharedFfmpegPath(depsDir, platform = process.platform, arch = process.arch) {
  const base = String(depsDir || '').trim();
  if (!base) return '';
  const plat = platform === 'win32' || platform === 'darwin' || platform === 'linux' ? platform : '';
  if (!plat) return '';
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  const name = plat === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  try {
    const p = join(base, 'node_modules', '@ffmpeg-installer', `${plat}-${a}`, name);
    return existsSync(p) ? p : '';
  } catch {
    return '';
  }
}

/**
 * 解析 FFmpeg 来源（S10）：显式 env（设了但不存在不回退）→ 宿主共享功能包 → PATH → 无。
 * 返回 { ok, path, source: 'explicit' | 'shared' | 'path' | '' }。
 */
export function resolveFfmpeg(env = process.env, platform = process.platform, arch = process.arch) {
  const explicit = String((env && (env.SONG_COVER_FFMPEG || env.FFMPEG_PATH)) || '').trim();
  if (explicit) {
    try {
      if (existsSync(explicit)) return { ok: true, path: explicit, source: 'explicit' };
    } catch { /* 非法路径视为不可用 */ }
    return { ok: false, path: '', source: '' };
  }
  const shared = sharedFfmpegPath(env && env.ROOST_DEPS_DIR, platform, arch);
  if (shared) return { ok: true, path: shared, source: 'shared' };
  const pathVal = String((env && (env.PATH || env.Path || env.path)) || '');
  const dirs = pathVal.split(platform === 'win32' ? ';' : ':').map((s) => s.trim()).filter(Boolean);
  let names;
  if (platform === 'win32') {
    const exts = String((env && env.PATHEXT) || '.EXE;.CMD;.BAT;.COM')
      .split(';').map((s) => s.trim().toLowerCase()).filter(Boolean);
    names = [...new Set(['ffmpeg.exe', 'ffmpeg', ...exts.map((e) => `ffmpeg${e}`)])];
  } else {
    names = ['ffmpeg'];
  }
  for (const d of dirs) {
    for (const n of names) {
      try {
        const p = join(d, n);
        if (existsSync(p)) return { ok: true, path: p, source: 'path' };
      } catch { /* 非法路径跳过 */ }
    }
  }
  return { ok: false, path: '', source: '' };
}

/** ffmpeg 是否可用：显式 env 路径优先（不存在不回退）；否则宿主共享功能包，再否则 PATH。 */
export function ffmpegOk(env = process.env, platform = process.platform) {
  return resolveFfmpeg(env, platform).ok;
}

/** 人声分离是否可用：显式 env 路径优先；否则看 venv 里的 audio-separator / 包目录。 */
export function separatorOk(root, env = process.env, platform = process.platform) {
  const explicit = String((env && env.SONG_COVER_SEPARATOR) || '').trim();
  if (explicit) return existsSync(explicit);
  const base = String(root || '');
  if (!base) return false;
  try {
    if (platform === 'win32') {
      if (existsSync(join(base, 'env', 'Scripts', 'audio-separator.exe'))) return true;
      return existsSync(join(base, 'env', 'Lib', 'site-packages', 'audio_separator'));
    }
    if (existsSync(join(base, 'env', 'bin', 'audio-separator'))) return true;
    const libDir = join(base, 'env', 'lib');
    let entries = [];
    try { entries = readdirSync(libDir); } catch { entries = []; }
    for (const n of entries) {
      if (!/^python/i.test(n)) continue;
      if (existsSync(join(libDir, n, 'site-packages', 'audio_separator'))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** 分离模型文件是否就位：<dir>/separator-models/<model> 存在且非空。 */
export function separatorModelOk(dir, model = DEFAULT_SEPARATOR_MODEL) {
  const name = String(model || DEFAULT_SEPARATOR_MODEL).trim();
  if (!dir || !name) return false;
  try {
    const f = join(String(dir), 'separator-models', name);
    return existsSync(f) && statSync(f).size > 0;
  } catch {
    return false;
  }
}

/** 环境根目录合法性 / 中文空格警告 / 剩余空间（照 aurabot checkRoot）。 */
export function checkRoot(p, platform = process.platform) {
  const s = String(p || '').trim();
  if (!s) return { ok: true, path: '', message: '', warn: '', freeGB: null };
  const win = platform === 'win32';
  const valid = win
    ? win32.isAbsolute(s) && /^[A-Za-z]:\\/.test(s.replace(/\//g, '\\'))
    : posix.isAbsolute(s);
  if (!valid) {
    return {
      ok: false,
      path: s,
      message: win ? '要写完整路径，比如 D:\\Aurabot\\rvc' : '要写完整路径，比如 /home/ubuntu/Aurabot/rvc',
      warn: '',
      freeGB: null,
    };
  }
  const warn = /[^\x21-\x7e]/.test(s)
    ? '路径里有中文或空格，个别工具可能出问题，最好换成全英文、不带空格的路径'
    : '';
  let freeGB = null;
  try {
    const dirFn = win ? win32.dirname : posix.dirname;
    let probe = s;
    while (!existsSync(probe) && dirFn(probe) !== probe) probe = dirFn(probe);
    const st = statfsSync(probe);
    freeGB = Math.round(((Number(st.bavail) * Number(st.bsize)) / 1024 ** 3) * 10) / 10;
  } catch { /* 盘不存在或 statfs 不支持时留 null */ }
  return {
    ok: true,
    path: s,
    message: '',
    warn: warn || (freeGB !== null && freeGB < 10
      ? `这个盘只剩 ${freeGB} GB，装完要 8 GB 左右，安装时还要临时多占几 GB`
      : ''),
    freeGB,
  };
}

/** Windows 盘符列表（非 win32 返回空数组）；每项 { drive, root, freeGB, totalGB }。 */
export function listDrives(platform = process.platform) {
  if (platform !== 'win32') return [];
  const out = [];
  for (const L of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const d = `${L}:\\`;
    try {
      if (!existsSync(d)) continue;
      const st = statfsSync(d);
      if (!st.blocks) continue;
      const gb = (n) => Math.round(((Number(n) * Number(st.bsize)) / 1024 ** 3) * 10) / 10;
      out.push({ drive: `${L}:`, root: `${L}:\\Aurabot\\rvc`, freeGB: gb(st.bavail), totalGB: gb(st.blocks) });
    } catch { /* 单个盘不可读不影响其它盘 */ }
  }
  return out;
}
