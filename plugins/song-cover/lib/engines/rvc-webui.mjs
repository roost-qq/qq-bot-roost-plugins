/**
 * 引擎适配器 · RVC 官方 WebUI（S04 实现，可选第二后端）
 * ====================================================
 * 形状见 lib/CONTRACT.md §(a)。voice.files 形状：{ pth, index }。
 * 走 tools/infer_cli.py --f0up_key/--model_name/--index_path。
 * 安装只给手动步骤（提示用户按官方 README 部署，不自动装）。
 * 子进程 spawn 参数数组、禁 shell；stdout/stderr 逐行喂 log（不写 stdout）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { readZip } from '../zip.mjs';

const INSTALL_STEPS = [
  '准备 Python 3.10 + CUDA 环境（按 RVC-WebUI 官方 README）',
  '克隆 RVC-WebUI 仓库并安装 requirements.txt',
  '下载 weights/hubert_base 预训练',
  '下载 rmvpe 音高模型到 assets/rmvpe/',
  '下载 pretrained_v2 声码器到 assets/pretrained_v2/',
  '把音色 .pth / .index 放到 assets/weights 与 assets/indices',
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
function looksLikePth(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  return b.length > 1024 * 1024 && ((b[0] === 0x50 && b[1] === 0x4b) || b[0] === 0x80);
}
function explainError(msg) {
  const m = String(msg || '');
  if (/size mismatch|unexpected key|Missing key|state_dict|KeyError/i.test(m)) return '模型不兼容：请确认音色是 RVC-WebUI 格式的 .pth 与配套 .index';
  if (/CUDA out of memory|OutOfMemoryError|not enough memory|out of memory/i.test(m)) return '显卡显存不够，请关闭占用显存的程序后再试';
  if (/No module named|ModuleNotFoundError|环境不完整/i.test(m)) return '翻唱环境缺件，请按 RVC-WebUI 官方 README 补装依赖';
  if (/Permission denied|Errno 13|EACCES|EPERM|EBUSY/i.test(m)) return '有模型文件读不了，多半是杀毒软件正在扫描或拦截；请把翻唱目录加入信任区后重试';
  if (/没有人声|都没有人声|no vocal/i.test(m)) return '这段音频没有检测到人声，请换一个片段或换一版歌曲';
  if (/会员|版权|copyright|付费/i.test(m)) return '该歌曲版本受版权或会员限制，暂时下载不了，请换一个版本';
  if (/timeout|timed? out|超时|处理时间太长/i.test(m)) return '这次处理超时了，请缩短片段后再试';
  return '换声没有完成，详细原因请查看本机翻唱面板的日志';
}

export default {
  id: 'rvc-webui',
  engine: 'rvc',

  voices(root) {
    const webui = join(root, 'webui');
    const weights = join(webui, 'assets', 'weights');
    const indices = join(webui, 'assets', 'indices');
    let names = [];
    try { names = readdirSync(weights); } catch { return []; }
    let idxNames = [];
    try { idxNames = readdirSync(indices); } catch { /* 无 index 目录 */ }
    return names.filter((n) => n.toLowerCase().endsWith('.pth')).sort().map((n) => {
      const id = n.slice(0, -4);
      const idx = idxNames.find((m) => m.toLowerCase().endsWith('.index') && m.toLowerCase().includes(id.toLowerCase()));
      return {
        id,
        engine: 'rvc',
        backend: 'rvc-webui',
        files: { pth: join(weights, n), index: idx ? join(indices, idx) : '' },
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
      } catch { return { ok: false, added: [], message: '压缩包打不开或不是标准 zip' }; }
    } else if (lower.endsWith('.pth') || lower.endsWith('.index')) {
      files = [{ name, data: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '') }];
    } else {
      return { ok: false, added: [], message: '只支持 .zip、.pth、.index 文件' };
    }
    const pths = files.filter((f) => f.name.toLowerCase().endsWith('.pth'));
    const idxs = files.filter((f) => f.name.toLowerCase().endsWith('.index'));
    if (!pths.length && !idxs.length) return { ok: false, added: [], message: '压缩包里没有找到 .pth 模型' };
    const bad = pths.find((f) => !looksLikePth(f.data));
    if (bad) return { ok: false, added: [], message: `「${bad.name}」看起来不是有效的 RVC 模型` };
    try { mkdirSync(dir, { recursive: true }); } catch { return { ok: false, added: [], message: '目标目录不可写' }; }
    const solo = pths.length === 1 ? pths[0].name.slice(0, -4) : '';
    const added = [];
    for (const f of pths) { writeFileSync(join(dir, f.name), f.data); added.push(f.name.slice(0, -4)); }
    for (const f of idxs) writeFileSync(join(dir, solo && idxs.length === 1 ? `${solo}.index` : f.name), f.data);
    return { ok: true, added, message: added.length ? `导入了 ${added.length} 个音色：${added.join('、')}` : `导入了 ${idxs.length} 个索引` };
  },

  probe(root) {
    const webui = join(root, 'webui');
    const assets = join(webui, 'assets');
    const parts = {
      python: existsSync(pythonOf(root)),
      webui: existsSync(join(webui, 'webui.py')),
      hubert: existsSync(join(assets, 'hubert_base')),
      rmvpe: existsSync(join(assets, 'rmvpe', 'rmvpe.pt')),
      pretrained: existsSync(join(assets, 'pretrained_v2')),
    };
    const ready = Object.values(parts).every(Boolean);
    return { ready, parts, message: ready ? 'RVC-WebUI 环境齐备' : 'RVC-WebUI 未装好，请按官方 README 手动部署（本后端不支持自动安装）' };
  },

  async convert({ input, output, voice, pitch, root, log, timeoutMin }) {
    if (!voice?.files?.pth) throw new Error('没有可用的 RVC 音色模型');
    const webui = join(root, 'webui');
    const idx = voice.files.index || '';
    const timeoutMs = Math.max(1, Number(timeoutMin) || 20) * 60_000;
    await run(pythonOf(root), [
      'tools/infer_cli.py',
      '--input_path', input,
      '--opt_path', output,
      '--f0up_key', String(pitch),
      '--model_name', voice.files.pth,
      '--index_path', idx,
      '--f0method', 'rmvpe',
    ], { cwd: webui, log, env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, timeoutMs });
    if (!existsSync(output)) throw new Error('RVC 换声没有产出文件，请查看本机日志');
    return output;
  },

  explainError,

  installSteps: INSTALL_STEPS,

  async install(root, cfg, onProgress) {
    // 第二后端仅给手动步骤，不自动安装（避免与 Applio 抢同一 Python 环境）。
    for (const s of INSTALL_STEPS) onProgress?.(s);
    return { ok: true, message: 'RVC-WebUI 为可选后端，请按官方 README 手动部署后点「检查环境」；日常推荐使用默认的 Applio 后端' };
  },
};
