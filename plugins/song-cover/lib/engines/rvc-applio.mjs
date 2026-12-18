/**
 * 引擎适配器 · RVC / Applio（S04 实现，S07 一键安装真装）
 * ========================================================
 * 形状见 lib/CONTRACT.md §(a)。voice.files 形状：{ pth, index }（index 可空串）。
 * 安装与推理照 aurabot src/song/studio.js（MIT，固定 commit c817f1f8…）与
 * packages/modules/song/studio/env/install.ts、packages/modules/python/{index,uv}.ts
 * 的行为迁移，来源声明见 THIRD-PARTY.md。
 *
 * 约定：
 * - root 是环境根目录（绝对路径），引擎自己拼子目录：root/Applio、root/models、root/env。
 * - 子进程一律 spawn(cmd, argsArray, { cwd, env, windowsHide:true })，禁 shell；
 *   stdout/stderr 逐行喂 log（log 只写日志/回调，绝不 console.log 到 stdout）。
 * - 超时由调用方（S05）包；这里每个 spawn 有 timeoutMs 兜底防挂死。
 */
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { readZip } from '../zip.mjs';
import { fetchFile } from '../downloader.mjs';
import { resolveFfmpeg } from '../envcheck.mjs';

/** Applio 固定 commit（aurabot 已验证的可用版本）。 */
const APPLIO_COMMIT = 'c817f1f83f689ef72e0dfeb1c17ae990b9248506';
const APPLIO_ZIP_URLS = [
  `https://github.com/IAHispano/Applio/archive/${APPLIO_COMMIT}.zip`,
  `https://codeload.github.com/IAHispano/Applio/zip/${APPLIO_COMMIT}`,
];

/** 镜像 / 索引常量（照 aurabot studio/env/install.ts:25-30 迁入）。 */
export const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128';
export const TORCH_CPU_INDEX = 'https://download.pytorch.org/whl/cpu';
export const CN_PYPI = 'https://mirrors.aliyun.com/pypi/simple';
export const CN_TORCH = 'https://mirrors.aliyun.com/pytorch-wheels/cu128/';
export const CN_PYTHON = 'https://registry.npmmirror.com/-/binary/python-build-standalone';

/** RVC 预训练文件：[Applio 内相对路径, HuggingFace 相对路径, sha256]。 */
export const PREREQS = [
  ['rvc/models/predictors/rmvpe.pt', 'predictors/rmvpe.pt', '6d62215f4306e3ca278246188607209f09af3dc77ed4232efdd069798c4ec193'],
  ['rvc/models/embedders/contentvec/config.json', 'embedders/contentvec/config.json', '2ddde063b795d38d9051a7215a092fecf4cfe148b54251e38de51d88d356898b'],
  ['rvc/models/embedders/contentvec/pytorch_model.bin', 'embedders/contentvec/pytorch_model.bin', 'd8dd400e054ddf4e6be75dab5a2549db748cc99e756a097c496c099f65a4854e'],
  // S12：训练预训练（40k 采样率固定；Applio ensure_pretrained 要求 hifi-gan/f0G40k.pth + f0D40k.pth）
  ['rvc/models/pretraineds/hifi-gan/f0G40k.pth', 'pretrained_v2/f0G40k.pth', '3b2c44035e782c4b14ddc0bede9e2f4a724d025cd073f736d4f43708453adfcb'],
  ['rvc/models/pretraineds/hifi-gan/f0D40k.pth', 'pretrained_v2/f0D40k.pth', '6b6ab091e70801b28e3f41f335f2fc5f3f35c75b39ae2628d419644ec2b0fa09'],
];
const HF_HOSTS = ['https://hf-mirror.com', 'https://huggingface.co'];

/** 人声分离模型下载表（照 aurabot SEPARATOR_FILES / SEPARATOR_LIST 迁入）。 */
const GH_UVR = 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models';
const GH_AS = 'https://github.com/nomadkaraoke/python-audio-separator/releases/download/model-configs';
const HF_SEP = [
  'Politrees/UVR_resources/resolve/main/models/Roformer/BandSplit',
  'datasets/SayanoAI/RVC-Studio/resolve/main/UVR',
];
const BS_ROFORMER = 'model_bs_roformer_ep_317_sdr_12.9755';
export const SEPARATOR_FILES = {
  [`${BS_ROFORMER}.ckpt`]: [
    [
      `${BS_ROFORMER}.ckpt`,
      [
        ...HF_SEP.map((p) => `https://hf-mirror.com/${p}/${BS_ROFORMER}.ckpt`),
        `${GH_UVR}/${BS_ROFORMER}.ckpt`,
        `https://huggingface.co/${HF_SEP[0]}/${BS_ROFORMER}.ckpt`,
        `${GH_AS}/${BS_ROFORMER}.ckpt`,
      ],
      '5b84f37e8d444c8cb30c79d77f613a41c05868ff9c9ac6c7049c00aefae115aa',
    ],
    [
      `${BS_ROFORMER}.yaml`,
      [`${GH_AS}/${BS_ROFORMER}.yaml`],
      '2bfdd16c656bd9519aba757cc4f8834b7ede675eb1e00ec4772d74ae1c41af7f',
    ],
  ],
};
const SEPARATOR_LIST_PATH = 'TRvlvr/application_data/main/filelists/download_checks.json';
const SEPARATOR_LIST = [
  'download_checks.json',
  [
    `https://fastly.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
    `https://gcore.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
    `https://testingcf.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
    `https://ghfast.top/https://raw.githubusercontent.com/${SEPARATOR_LIST_PATH}`,
    `https://raw.githubusercontent.com/${SEPARATOR_LIST_PATH}`,
    `https://cdn.jsdelivr.net/gh/TRvlvr/application_data@main/filelists/download_checks.json`,
  ],
];

/** uv 0.13.5 各平台 wheel（照 aurabot python/uv.ts + uv-sources.ts 迁入）。 */
const UV_WHEELS = {
  x64: {
    path: 'packages/3a/ad/3c2a81d66d1839063662e5b6c0002ec31f8ee987dbc5295747627ca6160a/uv-0.13.5-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
    sha256: 'fa8d26e08e34c29c0c4e820cf3181757086d547240b4f4d31ff1d8bd810ca946',
  },
  arm64: {
    path: 'packages/e8/2e/5bf9acf9d11fb790420e258a875e13bba36bc890858350642aca185efe0e/uv-0.13.5-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.musllinux_1_1_aarch64.whl',
    sha256: '2386c2dc9b59fc1d39b1c500e4319d71d3268232eb3b38e29cd6775d6269e8d4',
  },
};
const UV_WHEEL_WIN =
  'packages/32/ea/771744a784b16aa21d195cb5d5d5a2878d72fa00fc26f11ea3f9646994fe/uv-0.13.5-py3-none-win_amd64.whl';
const UV_SHA_WIN = '1fb29fc46ba12033e2ef95a95ac79d649e71bbb1358419bbbcbd19d86026ef2f';
const UV_ENTRY_DIR = 'uv-0.13.5.data/scripts';

function uvSources(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') {
    return [
      { url: `https://mirrors.aliyun.com/pypi/${UV_WHEEL_WIN}`, sha256: UV_SHA_WIN },
      { url: `https://files.pythonhosted.org/${UV_WHEEL_WIN}`, sha256: UV_SHA_WIN },
      { url: 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip' },
    ];
  }
  if (platform === 'linux' && UV_WHEELS[arch]) {
    const w = UV_WHEELS[arch];
    return [
      { url: `https://mirrors.aliyun.com/pypi/${w.path}`, sha256: w.sha256 },
      { url: `https://files.pythonhosted.org/${w.path}`, sha256: w.sha256 },
    ];
  }
  return [];
}

/** 安装步骤（照 aurabot INSTALL_STEPS 六步，面板据此画步骤条）。 */
export const INSTALL_STEPS = [
  '创建 Python 环境',
  '下载 Applio（RVC 推理引擎）',
  '安装 PyTorch、RVC 和人声分离与训练依赖（最大的一步）',
  '准备 ffmpeg',
  '下载 RVC 需要的预训练文件（音高、音色特征、训练预训练）',
  '下载人声分离模型',
];

/**
 * 是否用国内镜像（照 aurabot shouldUseCnMirror 迁入）：
 * 'cn' → true；'off' → false；其余（auto）探 aliyun pypi / torch 索引（2.5 秒超时），失败 false。
 */
export async function shouldUseCnMirror(mode, fetchImpl = fetch) {
  if (mode === 'cn') return true;
  if (mode === 'off') return false;
  const probe = async (url) => {
    try {
      const r = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(2500) });
      return Boolean(r) && Number(r.status) < 500;
    } catch {
      return false;
    }
  };
  const results = await Promise.all([probe(`${CN_PYPI}/pip/`), probe(`${CN_TORCH}torch/`)]);
  return results.some(Boolean);
}

/**
 * 依赖安装命令参数（纯数组，便于跨平台断言）：
 * - win 用 audio-separator[gpu]，其它平台用 audio-separator[cpu]；
 * - 含 -r <requirements>、audio-separator[...]、imageio-ffmpeg、镜像/索引参数；
 * - useUv 时前置 ['pip','install','--python',python] 且带 --index-strategy unsafe-best-match。
 */
export function pipInstallArgs({
  cn = false, platform = process.platform, python = '', requirementsPath = '', useUv = false,
} = {}) {
  const separator = platform === 'win32' ? 'audio-separator[gpu]' : 'audio-separator[cpu]';
  const torch = platform === 'win32'
    ? (cn ? ['--find-links', CN_TORCH] : ['--extra-index-url', TORCH_INDEX])
    : ['--extra-index-url', TORCH_CPU_INDEX];
  const mirror = cn ? (useUv ? ['--default-index', CN_PYPI] : ['-i', CN_PYPI]) : [];
  // S12：训练建索引需要 scikit-learn（requirements-engine.txt 未含），随一键安装幂等补齐
  const pkgs = ['-r', String(requirementsPath), separator, 'imageio-ffmpeg', 'scikit-learn>=1.5'];
  if (useUv) {
    return ['pip', 'install', '--python', String(python), ...pkgs, ...mirror, ...torch, '--index-strategy', 'unsafe-best-match'];
  }
  return ['-m', 'pip', 'install', ...pkgs, ...mirror, ...torch];
}

/** Python 解释器：允许 SONG_COVER_PYTHON 覆盖（同 downloader.mjs 约定）；否则按平台默认。 */
export function pythonOf(root, env = process.env) {
  const override = env && env.SONG_COVER_PYTHON;
  if (override) return override;
  return process.platform === 'win32' ? join(root, 'env', 'Scripts', 'python.exe') : join(root, 'env', 'bin', 'python');
}

/** 文件名安全化：basename + 非法字符替换，防目录穿越。 */
function safeName(name) {
  const clean = String(name ?? '').replace(/\\/g, '/');
  return basename(clean).replace(/[<>:"|?*\x00-\x1f]/g, '_').trim();
}

/**
 * 子进程运行器：参数数组、禁 shell、stdout/stderr 逐行喂 log；超时 kill 后 reject。
 * @returns {Promise<string>} 末尾输出（仅用于错误诊断，不外泄给聊天）
 */
function run(cmd, args, { cwd, log, env, timeoutMs = 20 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, windowsHide: true });
    } catch (e) { reject(e); return; }
    let tail = '';
    const feed = (buf) => {
      const s = String(buf);
      tail = (tail + s).slice(-4000);
      for (const line of s.split(/\r?\n|\r/)) if (line.trim()) log?.(line.trim());
    };
    child.stdout?.on('data', feed);
    child.stderr?.on('data', feed);
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(tail);
      else reject(new Error(`引擎子进程退出码 ${code}：${tail.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300)}`));
    });
  });
}

/** 像不像 RVC 模型：>1MB 且 PK（新 torch zip）或 0x80（老 pickle）开头。 */
export function looksLikePth(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  return b.length > 1024 * 1024 && ((b[0] === 0x50 && b[1] === 0x4b) || b[0] === 0x80);
}

/** 把原始报错翻成人话：不回显英文原文、不外泄路径（CONTRACT §(a) / task §3.2(e)）。 */
function explainError(msg) {
  const m = String(msg || '');
  if (/size mismatch|unexpected key|Missing key|state_dict|KeyError/i.test(m)) return '模型不兼容：可能把 so-vits-svc 之类训练的模型喂给了 RVC，请换用 RVC 格式的 .pth 模型';
  if (/CUDA out of memory|OutOfMemoryError|not enough memory|out of memory/i.test(m)) return '显卡显存不够，请先关闭占用显存的程序（游戏、其它 AI）后再试';
  if (/No module named|ModuleNotFoundError|环境不完整/i.test(m)) return '翻唱环境缺件，请在面板点「检查环境」后重新安装对应引擎';
  if (/Permission denied|Errno 13|EACCES|EPERM|EBUSY/i.test(m)) return '有模型文件读不了，多半是杀毒软件正在扫描或拦截；请把翻唱目录加入信任区后重试，仍不行就重新下载该文件';
  if (/没有人声|都没有人声|no vocal/i.test(m)) return '这段音频没有检测到人声，请换一个片段或换一版歌曲';
  if (/会员|版权|copyright|付费/i.test(m)) return '该歌曲版本受版权或会员限制，暂时下载不了，请换一个版本或检查音乐账号设置';
  if (/timeout|timed? out|超时|处理时间太长/i.test(m)) return '这次处理超时了，请缩短片段后再试';
  return '换声没有完成，详细原因请查看本机翻唱面板的日志';
}

/** 安装/下载报错翻中文人话（照 aurabot explainInstallError 精简迁入）。 */
function explainInstallError(msg) {
  const m = String(msg || '');
  if (/ENOENT/.test(m)) return '找不到需要的程序，请点「检查环境」后重新安装';
  if (/ENOSPC|No space|磁盘空间|not enough space/i.test(m)) return '磁盘空间不够了，换一个空间大的盘再试';
  if (/timed? ?out|超时|operation timed/i.test(m)) return '网络太慢或处理超时了，换国内镜像或开着代理再试（已下好的不会重下）';
  if (/CERTIFICATE_VERIFY_FAILED|unable to get local issuer certificate|self[- ]signed certificate|certificate verify failed/i.test(m)) {
    return 'HTTPS 证书校验没通过，通常是代理或安全软件换了证书：先关掉它们再试';
  }
  if (/connection|connect|reset|TLS|SSL|dns|resolve|Failed to fetch|Failed to download|无法连接|网络/i.test(m)) {
    return '网络连接断了，换国内镜像或开着代理再试（已下好的不会重下）';
  }
  if (/sha256|校验不通过|checksum/i.test(m)) return '下载的文件校验不通过（可能下坏了），请重试';
  return m.slice(0, 200) || '未知错误';
}

/** 目录体积（字节），统计失败静默跳过。 */
function dirSizeOf(d) {
  let total = 0;
  const stack = [d];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else { try { total += statSync(full).size; } catch { /* 文件可能刚被清理 */ } }
    }
  }
  return total;
}

/** 找可用 uv：SONG_COVER_UV / root/bin / PATH / ~/.local/bin / ~/.cargo/bin，用 --version 校验。 */
async function findUv(runner, root, platform = process.platform) {
  const win = platform === 'win32';
  const candidates = [
    process.env.SONG_COVER_UV,
    join(root, 'bin', win ? 'uv.exe' : 'uv'),
    'uv',
    join(homedir(), '.local', 'bin', 'uv'),
    join(homedir(), '.cargo', 'bin', 'uv'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const out = await runner(file, ['--version'], { timeoutMs: 5000 });
      if (/^uv\s+\d/m.test(String(out || ''))) return file;
    } catch { /* 试下一个 */ }
  }
  return null;
}

/** 找系统 Python 3（win 依次 py -3 / python / python3，posix python3 / python），--version 2.5s 校验。 */
async function findSystemPython(runner, platform = process.platform) {
  const list = platform === 'win32'
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [cmd, prefix] of list) {
    try {
      const out = await runner(cmd, [...prefix, '--version'], { timeoutMs: 2500 });
      if (/^Python 3/m.test(String(out || ''))) return { cmd, prefix };
    } catch { /* 试下一个 */ }
  }
  return null;
}

/** 下 uv：按 aliyun / pythonhosted / github 源依次试，有 sha 的校验；readZip 取 scripts/uv(.exe)。 */
async function downloadUv(fetchImpl, root, py, platform, note) {
  const win = platform === 'win32';
  const sources = uvSources(platform, process.arch);
  if (!sources.length) throw new Error('此平台请先安装 uv 或指定 SONG_COVER_UV');
  const dest = join(root, 'bin', win ? 'uv.exe' : 'uv');
  mkdirSync(dirname(dest), { recursive: true });
  let lastErr = null;
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    const tmp = join(root, 'bin', `uv-download-${i}.whl`);
    try {
      rmSync(tmp, { force: true });
      note(`下载 uv（第 ${i + 1} 个源）…`);
      await fetchImpl(tmp, [src.url], { sha256: src.sha256, python: py, timeoutMs: 10 * 60_000 });
      const entries = readZip(readFileSync(tmp));
      const exact = `${UV_ENTRY_DIR}/${win ? 'uv.exe' : 'uv'}`;
      const picked = entries.find((f) => f.name.replace(/\\/g, '/') === exact)
        || entries.find((f) => f.name.replace(/\\/g, '/').endsWith(`/${win ? 'uv.exe' : 'uv'}`));
      if (!picked) throw new Error('安装包里找不到 uv');
      writeFileSync(dest, picked.data, { mode: 0o755 });
      try { rmSync(tmp, { force: true }); } catch { /* 尽力 */ }
      return dest;
    } catch (e) {
      lastErr = e;
      try { rmSync(tmp, { force: true }); } catch { /* 尽力 */ }
    }
  }
  throw new Error(`uv 下载失败：${(lastErr && lastErr.message) || '未知原因'}`);
}

export default {
  id: 'rvc-applio',
  engine: 'rvc',

  voices(root) {
    const modelsDir = join(root, 'models');
    let names = [];
    try { names = readdirSync(modelsDir); } catch { return []; }
    return names.filter((n) => n.toLowerCase().endsWith('.pth')).sort().map((n) => {
      const id = n.slice(0, -4);
      const idx = names.find((m) => m.toLowerCase().endsWith('.index') && m.toLowerCase().includes(id.toLowerCase()));
      return {
        id,
        engine: 'rvc',
        backend: 'rvc-applio',
        files: { pth: join(modelsDir, n), index: idx ? join(modelsDir, idx) : '' },
        hasIndex: Boolean(idx),
      };
    });
  },

  importVoice(dir, filename, buffer) {
    const name = safeName(filename);
    const lower = name.toLowerCase();
    let files;
    if (lower.endsWith('.zip')) {
      try {
        files = readZip(buffer, (n) => /\.(pth|index)$/i.test(n) && !n.includes('__MACOSX'))
          .map((f) => ({ name: safeName(f.name), data: f.data }));
      } catch { return { ok: false, added: [], message: '压缩包打不开或不是标准 zip，请重新打包' }; }
    } else if (lower.endsWith('.pth') || lower.endsWith('.index')) {
      files = [{ name, data: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '') }];
    } else {
      return { ok: false, added: [], message: '只支持 .zip、.pth、.index 文件' };
    }
    const pths = files.filter((f) => f.name.toLowerCase().endsWith('.pth'));
    const idxs = files.filter((f) => f.name.toLowerCase().endsWith('.index'));
    if (!pths.length && !idxs.length) return { ok: false, added: [], message: '压缩包里没有找到 .pth 模型' };
    const bad = pths.find((f) => !looksLikePth(f.data));
    if (bad) return { ok: false, added: [], message: `「${bad.name}」看起来不是有效的 RVC 模型（文件过小或格式不对）` };
    try { mkdirSync(dir, { recursive: true }); } catch { return { ok: false, added: [], message: '目标目录不可写' }; }
    const solo = pths.length === 1 ? pths[0].name.slice(0, -4) : '';
    const added = [];
    for (const f of pths) { writeFileSync(join(dir, f.name), f.data); added.push(f.name.slice(0, -4)); }
    for (const f of idxs) writeFileSync(join(dir, solo && idxs.length === 1 ? `${solo}.index` : f.name), f.data);
    return {
      ok: true,
      added,
      message: added.length
        ? `导入了 ${added.length} 个音色：${added.join('、')}${idxs.length ? `（含 ${idxs.length} 个索引）` : ''}`
        : `导入了 ${idxs.length} 个索引`,
    };
  },

  probe(root) {
    const py = pythonOf(root);
    const applio = join(root, 'Applio');
    const parts = {
      python: existsSync(py),
      applio: existsSync(join(applio, 'core.py')),
      rmvpe: existsSync(join(applio, 'rvc', 'models', 'predictors', 'rmvpe.pt')),
      contentvec: existsSync(join(applio, 'rvc', 'models', 'embedders', 'contentvec', 'pytorch_model.bin')),
    };
    const ready = Object.values(parts).every(Boolean);
    return { ready, parts, message: ready ? 'Applio 环境齐备' : 'Applio 环境未装好，请在面板点「一键安装」' };
  },

  async convert({ input, output, voice, pitch, root, log, timeoutMin }) {
    if (!voice?.files?.pth) throw new Error('没有可用的 RVC 音色模型');
    const py = pythonOf(root);
    const applio = join(root, 'Applio');
    const idx = voice.files.index || '';
    const timeoutMs = Math.max(1, Number(timeoutMin) || 20) * 60_000;
    await run(py, [
      'core.py', 'infer',
      '--input-path', input,
      '--output-path', output,
      '--pth-path', voice.files.pth,
      '--index-path', idx,
      '--pitch', String(pitch),
      '--index-rate', idx ? '0.5' : '0',
      '--protect', '0.33',
      '--f0-method', 'rmvpe',
      '--export-format', 'WAV',
    ], { cwd: applio, log, env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeoutMs });
    if (!existsSync(output)) throw new Error('RVC 换声没有产出文件，请查看本机日志');
    return output;
  },

  explainError,

  installSteps: INSTALL_STEPS,

  async install(root, cfg, onProgress, opts = {}) {
    const note = (s) => { try { onProgress?.(String(s)); } catch { /* 回调失败不影响安装 */ } };
    const step = (name) => { note(`▶ ${name}`); };
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const deps = opts.deps || {};
    const runner = deps.run || run;
    const fetchImpl = deps.fetch || fetchFile;
    const platform = process.platform;
    const win = platform === 'win32';
    const applio = join(root, 'Applio');
    const py = pythonOf(root);
    const sepDir = opts.separatorModelsDir || join(root, 'separator-models');
    const model = String(c.separatorModel || `${BS_ROFORMER}.ckpt`);
    const startedAll = Date.now();
    const cacheDir = join(root, 'uv-cache');
    const lastPct = new Map();

    /** 下载进度：百分比每 10% 一行 + 实时速度（人话短行，不灌原始日志）。 */
    const progressOf = (label) => {
      let lastAt = 0;
      let lastDone = 0;
      return (done, total) => {
        const d = Math.max(0, Number(done) || 0);
        const t = Math.max(0, Number(total) || 0);
        const nowT = Date.now();
        const speed = lastAt ? Math.max(0, d - lastDone) / Math.max(0.001, (nowT - lastAt) / 1000) / (1024 * 1024) : 0;
        lastAt = nowT;
        lastDone = d;
        const pct = t > 0 ? Math.floor((d / t) * 100) : 0;
        const bucket = Math.floor(pct / 10) * 10;
        const prev = lastPct.get(label);
        if (prev === bucket && pct < 100) return;
        lastPct.set(label, bucket);
        note(`下载 ${label}：${pct}%（${speed.toFixed(1)} MB/s）`);
      };
    };

    try {
      mkdirSync(root, { recursive: true });
      mkdirSync(join(root, 'models'), { recursive: true });
      let cn = false;
      try { cn = await shouldUseCnMirror(c.pypiMirror, opts.fetchHead || fetch); } catch { cn = false; }
      const uvEnv = {
        UV_CACHE_DIR: cacheDir,
        UV_HTTP_TIMEOUT: '300',
        UV_HTTP_RETRIES: '6',
        UV_PYTHON_INSTALL_DIR: join(root, 'python'),
        ...(cn ? { UV_PYTHON_INSTALL_MIRROR: CN_PYTHON } : {}),
      };
      let uv = null;

      /* 第 1 步：创建 Python 环境 */
      step(INSTALL_STEPS[0]);
      try {
        if (existsSync(py)) {
          note('Python 环境已经存在，跳过');
        } else {
          uv = await findUv(runner, root, platform);
          if (uv) {
            await runner(uv, ['venv', '--allow-existing', join(root, 'env'), '--python', '3.12'], { env: uvEnv, timeoutMs: 30 * 60_000 });
            note('Python 环境已建好（uv venv）');
          } else {
            const sysPy = await findSystemPython(runner, platform);
            if (sysPy) {
              await runner(sysPy.cmd, [...sysPy.prefix, '-m', 'venv', join(root, 'env')], { timeoutMs: 30 * 60_000 });
              note('Python 环境已建好（venv）');
            } else {
              uv = await downloadUv(fetchImpl, root, py, platform, note);
              await runner(uv, ['venv', '--allow-existing', join(root, 'env'), '--python', '3.12'], { env: uvEnv, timeoutMs: 30 * 60_000 });
              note('Python 环境已建好（uv venv）');
            }
          }
        }
      } catch (e) {
        const why = explainInstallError(e && e.message);
        note(`创建 Python 环境失败：${why}`);
        return { ok: false, message: `创建 Python 环境失败：${why}` };
      }

      /* 第 2 步：下载并解压 Applio 固定 commit */
      step(INSTALL_STEPS[1]);
      try {
        if (existsSync(join(applio, 'core.py'))) {
          note('Applio 源码已经存在，跳过');
        } else {
          const downloads = join(root, 'downloads');
          mkdirSync(downloads, { recursive: true });
          const zip = join(downloads, 'applio.zip');
          const tmp = join(downloads, 'applio-src');
          try {
            await fetchImpl(zip, APPLIO_ZIP_URLS, { python: py, onProgress: progressOf('Applio'), timeoutMs: 30 * 60_000 });
          } catch (e) {
            return { ok: false, message: `下载 Applio 源码失败：${explainInstallError(e && e.message)}` };
          }
          rmSync(tmp, { recursive: true, force: true });
          mkdirSync(tmp, { recursive: true });
          try {
            await runner(py, ['-m', 'zipfile', '-e', zip, tmp], { timeoutMs: 10 * 60_000 });
          } catch (e) {
            rmSync(tmp, { recursive: true, force: true });
            // 坏包直接失败，不在坏 zip 上重试真下载
            return { ok: false, message: `下载或解压 Applio 失败：${explainInstallError(e && e.message)}` };
          }
          let inner = '';
          try { inner = readdirSync(tmp).find((n) => existsSync(join(tmp, n, 'core.py'))) || ''; } catch { inner = ''; }
          if (!inner) {
            rmSync(tmp, { recursive: true, force: true });
            return { ok: false, message: '下载或解压 Applio 失败：压缩包里找不到 core.py，请稍后重试' };
          }
          rmSync(applio, { recursive: true, force: true });
          renameSync(join(tmp, inner), applio);
          rmSync(downloads, { recursive: true, force: true });
          note('Applio 源码解压好了');
        }
      } catch (e) {
        return { ok: false, message: `下载或解压 Applio 失败：${explainInstallError(e && e.message)}` };
      }

      /* 第 3 步：安装依赖（torch / RVC / audio-separator / imageio-ffmpeg） */
      step(INSTALL_STEPS[2]);
      try {
        if (cn) note(c.pypiMirror === 'cn' ? '用国内镜像下载依赖' : '官方源连得慢，自动改用国内镜像下载依赖');
        else note('用官方源下载依赖');
        if (!uv) uv = await findUv(runner, root, platform);
        const reqPath = join(applio, 'requirements-engine.txt');
        const args = pipInstallArgs({ cn, platform, python: py, requirementsPath: reqPath, useUv: Boolean(uv) });
        const watchDir = uv ? cacheDir : (win ? join(root, 'env', 'Lib', 'site-packages') : join(root, 'env', 'lib'));
        const started = Date.now();
        let lastAt = Date.now();
        let baseBytes = dirSizeOf(watchDir);
        let lastBytes = baseBytes;
        let emitted = false;
        const timer = setInterval(() => {
          try {
            const bytes = dirSizeOf(watchDir);
            const nowT = Date.now();
            const dt = Math.max(0.001, (nowT - lastAt) / 1000);
            const delta = Math.max(0, bytes - lastBytes);
            const speed = delta / dt / (1024 * 1024);
            lastAt = nowT;
            lastBytes = bytes;
            if (delta > 0) {
              emitted = true;
              note(`下载依赖：已下载 ${(Math.max(0, bytes - baseBytes) / (1024 * 1024)).toFixed(1)} MB（${speed.toFixed(1)} MB/s）`);
            }
          } catch { /* 统计失败不影响安装 */ }
        }, 1000);
        timer.unref?.();
        try {
          if (uv) await runner(uv, args, { cwd: applio, env: uvEnv, timeoutMs: 120 * 60_000 });
          else await runner(py, args, { cwd: applio, timeoutMs: 120 * 60_000 });
        } finally {
          clearInterval(timer);
        }
        if (!emitted) {
          const total = Math.max(0, dirSizeOf(watchDir) - baseBytes);
          const elapsed = Math.max(0.1, (Date.now() - started) / 1000);
          note(`下载依赖：已下载 ${(total / (1024 * 1024)).toFixed(1)} MB（${(total / elapsed / (1024 * 1024)).toFixed(1)} MB/s）`);
        }
        note('推理与训练依赖（含 scikit-learn）已就位');
      } catch (e) {
        return { ok: false, message: `安装依赖失败：${explainInstallError(e && e.message)}（详见面板日志）` };
      }

      /* 第 4 步：确认 ffmpeg（不单独失败，缺件由 status()/probe 如实亮红灯） */
      step(INSTALL_STEPS[3]);
      try {
        const ff = resolveFfmpeg(opts?.env || process.env);
        if (ff.ok) {
          const src = ff.source === 'shared' ? '宿主功能包' : ff.source === 'path' ? '系统 PATH' : '自定义路径';
          note('ffmpeg 可用（' + src + '）');
        } else {
          note('没检测到 ffmpeg：imageio-ffmpeg 已随依赖安装，也可以把 ffmpeg 加到 PATH 后重试');
        }
      } catch { /* 探测失败不单独失败 */ }

      /* 第 5 步：预训练文件（sha256 校验） */
      step(INSTALL_STEPS[4]);
      for (const [rel, hfRel, sha] of PREREQS) {
        const dest = join(applio, rel);
        const urls = HF_HOSTS.map((h) => `${h}/IAHispano/Applio/resolve/main/Resources/${hfRel}`);
        try {
          await fetchImpl(dest, urls, { sha256: sha, python: py, onProgress: progressOf(basename(rel)), timeoutMs: 60 * 60_000 });
        } catch (e) {
          note(`预训练文件 ${basename(rel)} 未就绪`);
          return { ok: false, message: `预训练文件 ${basename(rel)} 下载失败：${explainInstallError(e && e.message)}` };
        }
      }
      note('推理预训练与训练预训练（f0G40k/f0D40k）一并就位');

      /* 第 6 步：人声分离模型（ckpt + yaml + download_checks.json） */
      step(INSTALL_STEPS[5]);
      try {
        mkdirSync(sepDir, { recursive: true });
        if (!SEPARATOR_FILES[model]) {
          note(`没找到内置分离模型 ${model} 的下载表，只补 download_checks.json（模型请手动导入）`);
        }
        const files = [...(SEPARATOR_FILES[model] || []), SEPARATOR_LIST];
        for (const [name, urls, sha] of files) {
          const dest = join(sepDir, name);
          await fetchImpl(dest, urls, { sha256: sha || undefined, python: py, onProgress: progressOf(name), timeoutMs: 60 * 60_000 });
        }
        note('人声分离模型已就位');
      } catch (e) {
        return { ok: false, message: `下载人声分离模型失败：${explainInstallError(e && e.message)}` };
      }

      try { rmSync(cacheDir, { recursive: true, force: true }); } catch { /* 清理缓存失败不影响安装 */ }
      const minutes = Math.max(1, Math.round((Date.now() - startedAll) / 60000));
      return { ok: true, message: `装好了（用时约 ${minutes} 分钟）；点「检查环境」确认各项绿灯` };
    } catch (e) {
      return { ok: false, message: `安装中断：${explainInstallError(e && e.message)}` };
    }
  },
};
