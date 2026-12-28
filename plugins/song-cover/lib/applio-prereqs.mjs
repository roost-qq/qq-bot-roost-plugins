/**
 * Applio 预检文件清单 · 布局映射 · 下载源重排（S18 迁入 / S19 扩充 / S25 适配 3.7.2 布局与 HSVC）
 * ==========================================================================================
 * 纯函数 + 文件存在性检查（不联网、不起进程）。rvc-applio.mjs 原样再导出本模块的公开名字，
 * 既有调用方（引擎/训练/测试）无需改导入路径。
 *
 * 布局：
 * - legacy（Applio 3.7.0）：权重在 <root>/Applio/rvc/models/…；
 * - models（Applio 3.7.2+）：存在 <root>/Applio/models 目录，权重迁到 models/…（pretraineds/rvc/hifi-gan、
 *   pretraineds/rvc/refinegan、pretraineds/hsvc、predictors、embedders/contentvec；ffmpeg.exe 仍在 Applio 根）。
 * 清单统一写旧布局路径，按布局用 mapPrereqRel 映射；HSVC/HSPE 扩展项只在新布局启用。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * RVC 预训练文件：[Applio 内相对路径(旧布局 rvc/models/…), HuggingFace 路径, sha256, 仓库(可选，默认 IAHispano/Applio Resources)]。
 * S25：新布局由 mapPrereqRel 自动映射，清单仍写旧布局路径。
 */
export const PREREQS = [
  ['rvc/models/predictors/rmvpe.pt', 'predictors/rmvpe.pt', '6d62215f4306e3ca278246188607209f09af3dc77ed4232efdd069798c4ec193'],
  ['rvc/models/embedders/contentvec/config.json', 'embedders/contentvec/config.json', '2ddde063b795d38d9051a7215a092fecf4cfe148b54251e38de51d88d356898b'],
  ['rvc/models/embedders/contentvec/pytorch_model.bin', 'embedders/contentvec/pytorch_model.bin', 'd8dd400e054ddf4e6be75dab5a2549db748cc99e756a097c496c099f65a4854e'],
  // S12：训练预训练（40k 采样率固定；Applio ensure_pretrained 要求 hifi-gan/f0G40k.pth + f0D40k.pth）
  ['rvc/models/pretraineds/hifi-gan/f0G40k.pth', 'pretrained_v2/f0G40k.pth', '3b2c44035e782c4b14ddc0bede9e2f4a724d025cd073f736d4f43708453adfcb'],
  ['rvc/models/pretraineds/hifi-gan/f0D40k.pth', 'pretrained_v2/f0D40k.pth', '6b6ab091e70801b28e3f41f335f2fc5f3f35c75b39ae2628d419644ec2b0fa09'],
  // S18：Applio app.py 启动预检（prerequisites_download.py）会无条件检查/下载的文件；sha 为空表示只校验落盘存在
  ['rvc/models/pretraineds/hifi-gan/f0D32k.pth', 'pretrained_v2/f0D32k.pth', ''],
  ['rvc/models/pretraineds/hifi-gan/f0G32k.pth', 'pretrained_v2/f0G32k.pth', ''],
  ['rvc/models/pretraineds/hifi-gan/f0D48k.pth', 'pretrained_v2/f0D48k.pth', ''],
  ['rvc/models/pretraineds/hifi-gan/f0G48k.pth', 'pretrained_v2/f0G48k.pth', ''],
  ['rvc/models/predictors/fcpe.pt', 'predictors/fcpe.pt', ''],
  ['rvc/models/predictors/swift.onnx', 'predictors/swift.onnx', ''],
  ['rvc/models/pretraineds/refinegan/f0D24k.pth', 'refinegan/f0D24k.pth', ''],
  ['rvc/models/pretraineds/refinegan/f0G24k.pth', 'refinegan/f0G24k.pth', ''],
  // S19：prerequisites_download.py 的 pretraineds_refinegan_list 共 4 个（补 f0D32k/f0G32k）
  ['rvc/models/pretraineds/refinegan/f0D32k.pth', 'refinegan/f0D32k.pth', ''],
  ['rvc/models/pretraineds/refinegan/f0G32k.pth', 'refinegan/f0G32k.pth', ''],
  // Applio 只在 Windows（os.name == 'nt'）下载 exe；folder_mapping_list 无 "" 键 → 落到 Applio/ffmpeg.exe、Applio/ffprobe.exe
  ...(process.platform === 'win32' ? [
    ['ffmpeg.exe', 'ffmpeg.exe', ''],
    ['ffprobe.exe', 'ffprobe.exe', ''],
  ] : []),
];

/**
 * S25/S26：HSVC（Applio 3.7.2+ 新布局）额外预检文件：[旧布局相对路径, HuggingFace 路径, sha256, 仓库(可选)]。
 * - spin-v2 embedder（HSVC prepare/train 默认 embedder，core.py 见 models/embedders/spin-v2/pytorch_model.bin 就直接用本地目录）：
 *   来自 IAHispano/Applio Resources/embedders/spin-v2/，落 models/embedders/spin-v2/；
 * - HSPE 音高/清浊预测器（hsvc.cli prepare 默认 --f0-method hspe 需要）：来自 IAHispano/HSPE，落 models/predictors/；
 * - HSVC/HSTTS 预训练（ensure_pretrained('HSVC') 与原生 HSVC TTS 需要）：来自 IAHispano/Applio Resources/hsvc/，落 models/pretraineds/hsvc/。
 * 仅新布局启用；sha256 与 hsvc 包 hub.py 官方值 / hf-mirror 实下核对一致。
 */
export const HSVC_PREREQS = [
  ['rvc/models/embedders/spin-v2/pytorch_model.bin', 'embedders/spin-v2/pytorch_model.bin', '9a9ac0be326057b17607a988be497793817f8274e987cf691a1b61192510f823'],
  ['rvc/models/embedders/spin-v2/config.json', 'embedders/spin-v2/config.json', '8d3fbf68edffae2afafaa9083002fdb53a8ccc5fe1c0b6af5f0db1bd9f7fad61'],
  ['rvc/models/predictors/hspe_offline.onnx', 'hspe_offline.onnx', 'a511f83dca662f88700ba397f3152290bf89dc0413fd5f90d9e0588f53e46ae3', 'IAHispano/HSPE'],
  ['rvc/models/predictors/hspe_fast.onnx', 'hspe_fast.onnx', 'a0866aeb352bee3cef26eb2de7935e1d9b6cfe4182fc91bc9d8d6eabe004f80d', 'IAHispano/HSPE'],
  ['rvc/models/pretraineds/hsvc/HSVC-Base-48k_v5_21M.pth', 'hsvc/HSVC-Base-48k_v5_21M.pth', 'aa37d08b03a6e0ee31852fcae65314fe490428192ed435674ee5dceae5be3763'],
  ['rvc/models/pretraineds/hsvc/HSVC-Base-48k_v5_21M_d.pth', 'hsvc/HSVC-Base-48k_v5_21M_d.pth', 'c463d0f088550739a5851e3f36e841d3004d5f1d2e17d99daa5f0a7fc17c58ce'],
  ['rvc/models/pretraineds/hsvc/HSVC-Base-48k_v5_21M_ref_encoder.pth', 'hsvc/HSVC-Base-48k_v5_21M_ref_encoder.pth', 'c53e15efa0726497f5c20a0d91e5bf066ef48d6c67976c4159ace5df518aa784'],
  ['rvc/models/pretraineds/hsvc/HSTTS-Base-48k_v5_31M.pth', 'hsvc/HSTTS-Base-48k_v5_31M.pth', '8729537ebe118d9dc54bd09c43e40bb302cad5bf8deecce8b861e1076b9e9466'],
];

export const HF_HOSTS = ['https://hf-mirror.com', 'https://huggingface.co'];
const HF_RES = 'IAHispano/Applio/resolve/main/Resources';
/** S25：旧布局相对路径 → Applio 3.7.2+ 新布局相对路径（按前缀映射；ffmpeg.exe 等根目录文件不匹配，原样保留）。 */
const PREREQ_LAYOUT_MAP = [
  ['rvc/models/predictors/', 'models/predictors/'],
  ['rvc/models/embedders/', 'models/embedders/'],
  ['rvc/models/pretraineds/hifi-gan/', 'models/pretraineds/rvc/hifi-gan/'],
  ['rvc/models/pretraineds/refinegan/', 'models/pretraineds/rvc/refinegan/'],
  ['rvc/models/pretraineds/hsvc/', 'models/pretraineds/hsvc/'],
];

const MIRROR_HOST_RE = /(?:^|[/.@])(?:mirrors\.aliyun\.com|hf-mirror\.com|registry\.npmmirror\.com|ghfast\.top)|jsdelivr/i;

function isMirrorUrl(url) {
  try { return MIRROR_HOST_RE.test(String(url || '')); } catch { return false; }
}

/** S13：按下载源重排 URL：'official' 非镜像排前；'cn' 镜像排前；其它返回原顺序副本。 */
export function sourceUrls(urls, mode) {
  const list = Array.isArray(urls) ? urls.slice() : [];
  if (mode !== 'official' && mode !== 'cn') return list;
  const mirrors = [];
  const rest = [];
  for (const u of list) {
    if (isMirrorUrl(u)) mirrors.push(u);
    else rest.push(u);
  }
  return mode === 'official' ? [...rest, ...mirrors] : [...mirrors, ...rest];
}

/** S25：检测 Applio 布局：存在 <root>/Applio/models 目录 → 'models'（3.7.2+）；否则 'legacy'（3.7.0 的 rvc/models）。 */
export function prereqLayout(root) {
  try {
    if (statSync(join(root, 'Applio', 'models')).isDirectory()) return 'models';
  } catch { /* 目录不存在按旧布局 */ }
  return 'legacy';
}

/** S25：把清单里的旧布局相对路径映射到指定布局（'models' 才映射，其它原样返回）。 */
export function mapPrereqRel(rel, layout = 'legacy') {
  const r = String(rel || '');
  if (layout !== 'models') return r;
  for (const [from, to] of PREREQ_LAYOUT_MAP) {
    if (r.startsWith(from)) return to + r.slice(from.length);
  }
  return r;
}

/** S25：某条预检文件的候选 URL（repo 为空 → Applio Resources；如 'IAHispano/HSPE' → 独立仓库根）；按下载源重排。 */
export function prereqUrls(hfRel, repo, mode) {
  const path = repo ? `${repo}/resolve/main/${hfRel}` : `${HF_RES}/${hfRel}`;
  return sourceUrls(HF_HOSTS.map((h) => `${h}/${path}`), mode);
}

/** S25：当前布局下生效的清单行（HSVC 扩展项仅新布局启用）。 */
export function prereqRows(root) {
  return prereqLayout(root) === 'models' ? [...PREREQS, ...HSVC_PREREQS] : PREREQS;
}

/** S18/S25：返回当前布局下 `<root>/Applio/<映射后相对路径>` 不存在或 0 字节的清单行。 */
export function missingPrereqs(root) {
  const applio = join(root, 'Applio');
  const layout = prereqLayout(root);
  return prereqRows(root).filter(([rel]) => {
    const f = join(applio, mapPrereqRel(rel, layout));
    try {
      return !existsSync(f) || statSync(f).size === 0;
    } catch {
      return true;
    }
  });
}

/** S25：解析预检脚本里真正列出的远端目录键（`("predictors/", [` 这类）；没有则回退解析 folder_mapping_list。 */
function prereqListKeys(txt) {
  const used = [...txt.matchAll(/\(\s*["']([^"'\n]*)["']\s*,\s*\[/g)].map((m) => m[1]).filter(Boolean);
  if (used.length) return [...new Set(used)];
  const i = txt.indexOf('folder_mapping_list');
  if (i < 0) return [];
  return [...new Set([...txt.slice(i, i + 6000).matchAll(/["']([^"'\n]+)["']\s*:/g)].map((m) => m[1]))];
}

/** S20/S25：对比新版预检清单与内置清单，返回提示文案（差异仅提示不阻断）；预检脚本两处位置都认。 */
export function prereqCompatNote(dir) {
  const pre = ['rvc/lib/tools/prerequisites_download.py', 'backend/lib/tools/prerequisites_download.py']
    .map((p) => join(dir, p)).find((p) => existsSync(p));
  if (!pre) return '';
  try {
    const known = [...PREREQS, ...HSVC_PREREQS].map(([, hfRel]) => String(hfRel || ''));
    const extra = prereqListKeys(readFileSync(pre, 'utf8')).filter((k) => !known.some((hf) => hf.startsWith(k)));
    return extra.length ? `；新版预检清单新增 ${extra.length} 项，更新后请点「一键安装」补齐` : '';
  } catch { return ''; /* 提示失败不阻断 */ }
}
