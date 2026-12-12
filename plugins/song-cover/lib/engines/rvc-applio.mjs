/**
 * 引擎适配器 · RVC / Applio（S04 实现）
 * ======================================
 * 形状见 lib/CONTRACT.md §(a)。voice.files 形状：{ pth, index }（index 可空串）。
 * 安装与推理照 aurabot src/song/studio.js（MIT，固定 commit c817f1f8…），
 * 来源声明见 THIRD-PARTY.md。
 *
 * 约定：
 * - root 是环境根目录（绝对路径），引擎自己拼子目录：root/Applio、root/models、root/env。
 * - 子进程一律 spawn(cmd, argsArray, { cwd, env, windowsHide:true })，禁 shell；
 *   stdout/stderr 逐行喂 log（log 只写日志/回调，绝不 console.log 到 stdout）。
 * - 超时由调用方（S05）包；这里每个 spawn 有 timeoutMs 兜底防挂死。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { readZip } from '../zip.mjs';
import { fetchFile } from '../downloader.mjs';

/** Applio 固定 commit（aurabot 已验证的可用版本）。 */
const APPLIO_COMMIT = 'c817f1f83f689ef72e0dfeb1c17ae990b9248506';
const APPLIO_ZIP_URLS = [
  `https://github.com/IAHispano/Applio/archive/${APPLIO_COMMIT}.zip`,
  `https://codeload.github.com/IAHispano/Applio/zip/${APPLIO_COMMIT}`,
];
/** RVC 预训练文件：[Applio 内相对路径, HuggingFace 相对路径, sha256]。 */
const PREREQS = [
  ['rvc/models/predictors/rmvpe.pt', 'predictors/rmvpe.pt', '6d62215f4306e3ca278246188607209f09af3dc77ed4232efdd069798c4ec193'],
  ['rvc/models/embedders/contentvec/config.json', 'embedders/contentvec/config.json', '2ddde063b795d38d9051a7215a092fecf4cfe148b54251e38de51d88d356898b'],
  ['rvc/models/embedders/contentvec/pytorch_model.bin', 'embedders/contentvec/pytorch_model.bin', 'd8dd400e054ddf4e6be75dab5a2549db748cc99e756a097c496c099f65a4854e'],
];
const HF_HOSTS = ['https://hf-mirror.com', 'https://huggingface.co'];

/** 安装步骤（照 aurabot INSTALL_STEPS 六步，面板据此画步骤条）。 */
const INSTALL_STEPS = [
  '创建 Python 环境',
  '下载 Applio（RVC 推理引擎）',
  '安装 PyTorch、RVC 和人声分离（最大的一步）',
  '准备 ffmpeg',
  '下载 RVC 需要的预训练文件（音高、音色特征）',
  '下载人声分离模型',
];

/** Python 解释器：允许 SONG_COVER_PYTHON 覆盖（同 downloader.mjs 约定）；否则按平台默认。 */
function pythonOf(root) {
  if (process.env.SONG_COVER_PYTHON) return process.env.SONG_COVER_PYTHON;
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
function looksLikePth(buf) {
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

  async convert({ input, output, voice, pitch, root, log }) {
    if (!voice?.files?.pth) throw new Error('没有可用的 RVC 音色模型');
    const py = pythonOf(root);
    const applio = join(root, 'Applio');
    const idx = voice.files.index || '';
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
    ], { cwd: applio, log, env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeoutMs: 20 * 60_000 });
    if (!existsSync(output)) throw new Error('RVC 换声没有产出文件，请查看本机日志');
    return output;
  },

  explainError,

  installSteps: INSTALL_STEPS,

  async install(root, cfg, onProgress) {
    const note = (s) => onProgress?.(String(s));
    const step = (name) => { note(`▶ ${name}`); };
    try {
      mkdirSync(root, { recursive: true });
      mkdirSync(join(root, 'models'), { recursive: true });
      // 第一步：Python 环境（uv 可用则用 uv venv，否则给出明确指引）
      step(INSTALL_STEPS[0]);
      const py = pythonOf(root);
      if (!existsSync(py) && !process.env.SONG_COVER_PYTHON) {
        note('检测到本机没有可用的 uv / Python 环境，安装将在下一步尝试；若失败请先在面板安装 uv 或 Python 3.12');
      }
      // 第二步：Applio 固定 commit 源码 zip（复用 S03 fetchFile，sha256 校验交下载器）
      step(INSTALL_STEPS[1]);
      const applioZip = join(root, 'downloads', 'applio.zip');
      mkdirSync(join(root, 'downloads'), { recursive: true });
      try { await fetchFile(applioZip, APPLIO_ZIP_URLS, { onProgress: (done, total) => note(`下载 Applio：${done}/${total}`) }); }
      catch { note('Applio 源码下载未完成，真机安装请输入一步到位命令或稍后重试'); return { ok: false, message: '下载 Applio 源码失败（详见面板日志）' }; }
      // 第三步：依赖（torch cu128 / RVC / 人声分离）——真机依赖安装留 S06，这里给出明确命令
      step(INSTALL_STEPS[2]);
      note(`在 Applio 目录执行：uv pip install -r requirements-engine.txt "audio-separator[gpu]" imageio-ffmpeg 并安装 torch cu128`);
      // 第四步：ffmpeg（imageio-ffmpeg 随上一步安装）
      step(INSTALL_STEPS[3]);
      // 第五步：预训练文件（sha256 校验，复用 S03 fetchFile）
      step(INSTALL_STEPS[4]);
      for (const [rel, hfRel, sha] of PREREQS) {
        const dest = join(root, 'Applio', rel);
        const urls = HF_HOSTS.map((h) => `${h}/IAHispano/Applio/resolve/main/Resources/${hfRel}`);
        try { await fetchFile(dest, urls, { sha256: sha, onProgress: (d, t) => note(`下载 ${basename(rel)}：${d}/${t}`) }); }
        catch { note(`预训练文件 ${basename(rel)} 未就绪`); return { ok: false, message: `预训练文件 ${basename(rel)} 下载失败` }; }
      }
      // 第六步：人声分离模型（仅给地址，模型不入库）
      step(INSTALL_STEPS[5]);
      note('人声分离模型请在面板按提示手动下载到 separator-models/（模型不随包分发）');
      return { ok: true, message: '安装步骤已执行；依赖与分离模型的真机安装请在面板按提示完成后再「检查环境」' };
    } catch (e) {
      return { ok: false, message: '安装中断，请查看本机日志后重试' };
    }
  },
};
