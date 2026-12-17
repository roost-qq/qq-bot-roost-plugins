/**
 * 引擎适配器 · so-vits-svc（S04 实现，兼容接口）
 * ================================================
 * 形状见 lib/CONTRACT.md §(a)。voice.files 形状：{ pth, config, speaker? }。
 * so-vits-svc 已归档，仅兼容用户自有模型；不自动安装，explainError 明确提示。
 *
 * 推理：python inference_main.py -m G.pth -c config.json -n 文件名 -t 变调 -s 说话人
 * -n 只收 raw/ 目录里的文件名，故 convert 内先把 input copy 到 raw/。
 * whisper-ppg 编码器需 --clip 25 -lg 1（见下方注释）。
 * 子进程 spawn 参数数组、禁 shell；stdout/stderr 逐行喂 log（不写 stdout）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, basename } from 'node:path';

const DEFAULT_SPEAKER = 0;
const INSTALL_STEPS = [
  'so-vits-svc 已归档：请自行按项目 README 部署（仅兼容自有模型）',
  '准备 Python 3.8–3.10 与 torch 环境',
  '把自有模型的 G_*.pth 与 config.json 放到 logs/44k/',
  '下载 pretrain 的 checkpoint_best_legacy_500.pt 与 rmvpe.pt',
  '如用 whisper-ppg 编码器，追加 --clip 25 -lg 1',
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
  if (/size mismatch|unexpected key|Missing key|state_dict|KeyError/i.test(m)) return '模型不兼容：so-vits-svc 已归档，仅供兼容自有模型；不能把 so-vits 模型喂给 RVC 或 DDSP-SVC';
  if (/CUDA out of memory|OutOfMemoryError|not enough memory|out of memory/i.test(m)) return '显卡显存不够，请关闭占用显存的程序或缩短片段后再试';
  if (/No module named|ModuleNotFoundError|环境不完整/i.test(m)) return 'so-vits-svc 环境缺件，请按项目归档文档补装依赖；本项目已归档，仅兼容自有模型';
  if (/Permission denied|Errno 13|EACCES|EPERM|EBUSY/i.test(m)) return '有模型文件读不了，多半是杀毒软件正在扫描或拦截；请把翻唱目录加入信任区后重试';
  if (/没有人声|都没有人声|no vocal/i.test(m)) return '这段音频没有检测到人声，请换一个片段或换一版歌曲';
  if (/会员|版权|copyright|付费/i.test(m)) return '该歌曲版本受版权或会员限制，暂时下载不了，请换一个版本';
  if (/timeout|timed? out|超时|处理时间太长/i.test(m)) return '这次处理超时了，请缩短片段后再试';
  return 'so-vits-svc 已归档，仅供兼容自有模型；换声未完成，详细原因请查看本机日志';
}

export default {
  id: 'sovits',
  engine: 'svc',

  voices(root) {
    const base = join(root, 'sovits', 'logs', '44k');
    let names = [];
    try { names = readdirSync(base); } catch { return []; }
    const configExists = existsSync(join(base, 'config.json'));
    return names.filter((n) => /^G_.*\.pth$/i.test(n)).sort().map((n) => ({
      id: n.slice(0, -4),
      engine: 'svc',
      backend: 'sovits',
      files: { pth: join(base, n), config: configExists ? join(base, 'config.json') : '' },
      hasIndex: false,
    }));
  },

  importVoice(dir, filename, buffer) {
    return { ok: false, added: [], message: 'so-vits-svc 已归档，仅兼容自有模型：请按归档文档手动放置 G_*.pth 与 config.json 到 logs/44k/' };
  },

  probe(root) {
    const sovits = join(root, 'sovits');
    const parts = {
      python: existsSync(pythonOf(root)),
      inference: existsSync(join(sovits, 'inference_main.py')),
      checkpoint: existsSync(join(sovits, 'pretrain', 'checkpoint_best_legacy_500.pt')),
      rmvpe: existsSync(join(sovits, 'pretrain', 'rmvpe.pt')),
    };
    const ready = Object.values(parts).every(Boolean);
    return { ready, parts, message: ready ? 'so-vits-svc 环境齐备（已归档项目，仅兼容自有模型）' : 'so-vits-svc 未装好（已归档项目，请按归档文档手动部署）' };
  },

  async convert({ input, output, voice, pitch, root, log, timeoutMin }) {
    if (!voice?.files?.pth) throw new Error('没有可用的 so-vits-svc 模型（已归档项目，仅兼容自有模型）');
    const sovits = join(root, 'sovits');
    const raw = join(sovits, 'raw');
    mkdirSync(raw, { recursive: true });
    // -n 只收 raw/ 目录里的文件名，先把输入拷过去
    const name = basename(input);
    try { copyFileSync(input, join(raw, name)); } catch { throw new Error('无法把输入音频放入 raw/ 目录'); }
    const config = voice.files.config || join(sovits, 'logs', '44k', 'config.json');
    const speaker = voice.files.speaker ?? DEFAULT_SPEAKER;
    // 注：whisper-ppg 编码器需追加 --clip 25 -lg 1；本项目默认使用 rmvpe，故此处不追加。
    const timeoutMs = Math.max(1, Number(timeoutMin) || 20) * 60_000;
    await run(pythonOf(root), [
      'inference_main.py',
      '-m', voice.files.pth,
      '-c', config,
      '-n', name,
      '-t', String(pitch),
      '-s', String(speaker),
    ], { cwd: sovits, log, env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeoutMs });
    if (!existsSync(output)) throw new Error('so-vits-svc 换声没有产出文件，请查看本机日志');
    return output;
  },

  explainError,

  installSteps: INSTALL_STEPS,

  async install(root, cfg, onProgress) {
    // 已归档项目，只给手动指引；不下载、不自动装。
    for (const s of INSTALL_STEPS) onProgress?.(s);
    return { ok: true, message: 'so-vits-svc 已归档，仅兼容自有模型：请按项目归档文档手动部署，本项目不自动安装' };
  },
};
