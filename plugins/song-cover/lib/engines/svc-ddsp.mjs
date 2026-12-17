/**
 * 引擎适配器 · DDSP-SVC 6.3（S04 实现）
 * =====================================
 * 形状见 lib/CONTRACT.md §(a)。voice.files 形状：{ pt, yaml, speaker?, inferStep? }。
 * 推理照 DDSP-SVC 6.3 main_reflow.py：-i 输入 -m 模型 -o 输出 -k 变调 -id 说话人
 * -step 步数 -method rk4；环境要求 Python 3.11 + CUDA 13 + torch 2.9.1，
 * 安装步骤按官方 README，不自动降级、不假装支持无显卡。
 *
 * 子进程 spawn 参数数组、禁 shell；stdout/stderr 逐行喂 log（不写 stdout）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { readZip } from '../zip.mjs';
import { fetchFile } from '../downloader.mjs';

const DEFAULT_SPEAKER = 0;
const DEFAULT_STEP = 30;
const INSTALL_STEPS = [
  '安装 Python 3.11 与 CUDA 13 环境',
  '安装 torch 2.9.1 及对应 CUDA 依赖（无显卡不支持，请勿降级伪装）',
  '克隆 DDSP-SVC 6.3 并安装 requirements',
  '下载 ContentVec 预训练（contentvec768l12）',
  '下载 NSF-HiFiGAN 声码器预训练',
  '下载 RMVPE 音高提取模型',
];
const PRETRAINS = [
  ['contentvec768l12', 'https://huggingface.co/facebook/hubert-base-ls036/resolve/main/pytorch_model.bin'],
  ['nsf_hifigan/model', 'https://github.com/yxlllc/DDSP-SVC/releases/download/v6.3/model'],
  ['rmvpe.pt', 'https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/rmvpe.pt'],
];

function pythonOf(root) {
  if (process.env.SONG_COVER_PYTHON) return process.env.SONG_COVER_PYTHON;
  return process.platform === 'win32' ? join(root, 'env', 'Scripts', 'python.exe') : join(root, 'env', 'bin', 'python');
}
function safeName(name) {
  const clean = String(name ?? '').replace(/\\/g, '/');
  return basename(clean).replace(/[<>:"|?*\x00-\x1f]/g, '_').trim();
}
function run(cmd, args, { cwd, log, env, timeoutMs = 20 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, windowsHide: true }); }
    catch (e) { reject(e); return; }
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
function explainError(msg) {
  const m = String(msg || '');
  if (/size mismatch|unexpected key|Missing key|state_dict|KeyError/i.test(m)) return '模型不兼容：请把 so-vits-svc / RVC 模型换成 DDSP-SVC 的 .pt 模型与配套 .yaml';
  if (/CUDA out of memory|OutOfMemoryError|not enough memory|out of memory/i.test(m)) return '显卡显存不够，请关闭占用显存的程序或缩短片段后再试（DDSP-SVC 需要 CUDA 显卡，不支持纯 CPU 伪装）';
  if (/No module named|ModuleNotFoundError|环境不完整/i.test(m)) return '翻唱环境缺件，请确认已按 README 安装 Python 3.11 + torch 2.9.1 及依赖';
  if (/Permission denied|Errno 13|EACCES|EPERM|EBUSY/i.test(m)) return '有模型文件读不了，多半是杀毒软件正在扫描或拦截；请把翻唱目录加入信任区后重试';
  if (/没有人声|都没有人声|no vocal/i.test(m)) return '这段音频没有检测到人声，请换一个片段或换一版歌曲';
  if (/会员|版权|copyright|付费/i.test(m)) return '该歌曲版本受版权或会员限制，暂时下载不了，请换一个版本';
  if (/timeout|timed? out|超时|处理时间太长/i.test(m)) return '这次处理超时了，请缩短片段后再试';
  return '换声没有完成，详细原因请查看本机翻唱面板的日志';
}

export default {
  id: 'svc-ddsp',
  engine: 'svc',

  voices(root) {
    const base = join(root, 'ddsp', 'voices');
    let ids = [];
    try { ids = readdirSync(base); } catch { return []; }
    const out = [];
    for (const id of ids.sort()) {
      const dir = join(base, id);
      const pt = join(dir, 'model.pt');
      const yaml = join(dir, 'config.yaml');
      if (!existsSync(pt)) continue;
      out.push({
        id,
        engine: 'svc',
        backend: 'svc-ddsp',
        files: { pt, yaml: existsSync(yaml) ? yaml : '', speaker: DEFAULT_SPEAKER, inferStep: DEFAULT_STEP },
        hasIndex: false,
      });
    }
    return out;
  },

  importVoice(dir, filename, buffer) {
    const name = safeName(filename);
    const lower = name.toLowerCase();
    // T9：裸 .pth 是 RVC 模型，拒绝并给中文提示
    if (lower.endsWith('.pth')) return { ok: false, added: [], message: '这是 RVC 的 .pth 模型，不能喂给 SVC；DDSP-SVC 需要 .pt 模型与配套 .yaml' };
    let entries;
    if (lower.endsWith('.zip')) {
      try {
        entries = readZip(buffer, (n) => /\.(pt|yaml|yml)$/i.test(n) && !n.includes('__MACOSX'))
          .map((f) => ({ name: safeName(f.name), data: f.data }));
      } catch { return { ok: false, added: [], message: '压缩包打不开或不是标准 zip' }; }
    } else if (lower.endsWith('.pt') || lower.endsWith('.yaml') || lower.endsWith('.yml')) {
      entries = [{ name, data: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '') }];
    } else {
      return { ok: false, added: [], message: '只支持 .zip、.pt、.yaml 文件；RVC 的 .pth 不能用于 SVC' };
    }
    const pts = entries.filter((f) => f.name.toLowerCase().endsWith('.pt'));
    const yamls = entries.filter((f) => /\.(yaml|yml)$/i.test(f.name));
    if (!pts.length) return { ok: false, added: [], message: '没有找到 DDSP-SVC 的 .pt 模型文件' };
    try {
      mkdirSync(dir, { recursive: true });
      const added = [];
      for (const f of pts) {
        const id = f.name.slice(0, -3);
        const voiceDir = join(dir, id);
        mkdirSync(voiceDir, { recursive: true });
        writeFileSync(join(voiceDir, 'model.pt'), f.data);
        const y = yamls.find((x) => x.name.slice(0, -x.name.split('.').pop().length - 1).toLowerCase().includes(id.toLowerCase())) || yamls[0];
        if (y) writeFileSync(join(voiceDir, 'config.yaml'), y.data);
        added.push(id);
      }
      return { ok: true, added, message: `导入了 ${added.length} 个 SVC 音色：${added.join('、')}` };
    } catch { return { ok: false, added: [], message: '目标目录不可写' }; }
  },

  probe(root) {
    const ddsp = join(root, 'ddsp');
    const parts = {
      python: existsSync(pythonOf(root)),
      main: existsSync(join(ddsp, 'main_reflow.py')),
      contentvec: existsSync(join(ddsp, 'pretrain', 'contentvec', 'pytorch_model.bin')),
      nsfHifigan: existsSync(join(ddsp, 'pretrain', 'nsf_hifigan', 'model')),
      rmvpe: existsSync(join(ddsp, 'pretrain', 'rmvpe.pt')),
    };
    const ready = Object.values(parts).every(Boolean);
    return { ready, parts, message: ready ? 'DDSP-SVC 环境齐备' : 'DDSP-SVC 环境未装好，请按 README 安装 Python 3.11 + CUDA 13 + torch 2.9.1 及预训练' };
  },

  async convert({ input, output, voice, pitch, root, log, timeoutMin }) {
    if (!voice?.files?.pt) throw new Error('没有可用的 SVC 音色模型（需要 .pt 文件，不能用 RVC 的 .pth）');
    const ddsp = join(root, 'ddsp');
    const speaker = voice.files.speaker ?? DEFAULT_SPEAKER;
    const step = voice.files.inferStep ?? DEFAULT_STEP;
    const timeoutMs = Math.max(1, Number(timeoutMin) || 20) * 60_000;
    await run(pythonOf(root), [
      'main_reflow.py',
      '-i', input,
      '-m', voice.files.pt,
      '-o', output,
      '-k', String(pitch),
      '-id', String(speaker),
      '-step', String(step),
      '-method', 'rk4',
      '-ts', '0.0',
    ], { cwd: ddsp, log, env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeoutMs });
    if (!existsSync(output)) throw new Error('SVC 换声没有产出文件，请查看本机日志');
    return output;
  },

  explainError,

  installSteps: INSTALL_STEPS,

  async install(root, cfg, onProgress) {
    const note = (s) => onProgress?.(String(s));
    try {
      mkdirSync(join(root, 'ddsp'), { recursive: true });
      note('▶ ' + INSTALL_STEPS[0]);
      note('DDSP-SVC 6.3 要求 Python 3.11 + CUDA 13 + torch 2.9.1；无 NVIDIA 显卡不支持，请勿降级伪装');
      note('▶ ' + INSTALL_STEPS[1]);
      note('按官方 README 安装 torch 2.9.1 对应 CUDA 13 的 wheels；本机 GPU 驱动不满足时请停止安装');
      note('▶ ' + INSTALL_STEPS[2]);
      note('在 ddsp/ 目录克隆 DDSP-SVC 6.3 并执行 pip install -r requirements.txt');
      note('▶ ' + INSTALL_STEPS[3]);
      note('▶ ' + INSTALL_STEPS[4]);
      note('▶ ' + INSTALL_STEPS[5]);
      // 预训练文件：给出官方地址，复用 S03 fetchFile；二进制不入库
      for (const [rel, url] of PRETRAINS) {
        const dest = join(root, 'ddsp', 'pretrain', rel);
        try { await fetchFile(dest, [url], { onProgress: (d, t) => note(`下载 ${basename(rel)}：${d}/${t}`) }); }
        catch { note(`${rel} 未就绪，请按 README 手动下载到 pretrain/`); }
      }
      return { ok: true, message: '安装步骤已给出；DDSP-SVC 需 Python 3.11 + CUDA 13 + torch 2.9.1，真机安装请在面板按 README 完成后「检查环境」' };
    } catch { return { ok: false, message: '安装中断，请查看本机日志后重试' }; }
  },
};
