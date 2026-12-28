#!/usr/bin/env node
/**
 * S25 · Applio 3.7.2 新布局适配 + HSVC/HSPE 预检补齐测试（T1–T11）
 * ==================================================================
 * 背景：Applio 3.7.2 把权重从 rvc/models/ 迁到 models/（pretraineds/rvc/hifi-gan、pretraineds/rvc/refinegan、
 * pretraineds/hsvc、predictors、embedders/contentvec），预检脚本迁到 backend/lib/tools/；扩展旧清单仍认
 * rvc/models/ 导致重复下载 15 个文件。HSVC 训练（hsvc.cli prepare 默认 --f0-method hspe + ensure_pretrained('HSVC')）
 * 还需要 HSPE（IAHispano/HSPE）2 件与 HSVC/HSTTS 预训练 4 件，缺失时 hsvc 包直连 huggingface.co 超时
 * → 「Preparation failed for HSVC model 水月友希」。
 * S25 修复：清单路径按布局自动映射（新布局才启用 HSVC 扩展项）、按条目仓库拼 URL（HSPE 独立仓库）、
 * 更新时保留 models/、probe 与训练预检按布局取路径、兼容核验认 3.7.2 预检脚本位置。
 *
 * 离线 mock：不联网、不跑真实下载/训练；临时目录用 os.tmpdir()。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 从任意位置向上找到插件仓根（三件套同时存在才算）。 */
function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const ENGINES = path.join(EXT, 'lib', 'engines');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s25-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's25-snap-'));
  const snap = path.join(base, 'wt');
  const add = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', snap, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (add.status !== 0) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
    return { status: add.status, stdout: '', stderr: add.stderr || '' };
  }
  try { return fn(snap); } finally {
    spawnSync('git', ['worktree', 'remove', '--force', snap], { cwd: ROOT, encoding: 'utf8' });
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
  }
}
async function withoutPyOverride(fn) {
  const saved = process.env.SONG_COVER_PYTHON;
  delete process.env.SONG_COVER_PYTHON;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = saved;
  }
}

const HSPE_SHA = {
  'hspe_offline.onnx': 'a511f83dca662f88700ba397f3152290bf89dc0413fd5f90d9e0588f53e46ae3',
  'hspe_fast.onnx': 'a0866aeb352bee3cef26eb2de7935e1d9b6cfe4182fc91bc9d8d6eabe004f80d',
};
const HSVC_SHA = {
  'HSVC-Base-48k_v5_21M.pth': 'aa37d08b03a6e0ee31852fcae65314fe490428192ed435674ee5dceae5be3763',
  'HSVC-Base-48k_v5_21M_d.pth': 'c463d0f088550739a5851e3f36e841d3004d5f1d2e17d99daa5f0a7fc17c58ce',
  'HSVC-Base-48k_v5_21M_ref_encoder.pth': 'c53e15efa0726497f5c20a0d91e5bf066ef48d6c67976c4159ace5df518aa784',
  'HSTTS-Base-48k_v5_31M.pth': '8729537ebe118d9dc54bd09c43e40bb302cad5bf8deecce8b861e1076b9e9466',
};
const CFG_OFF = { pypiMirror: 'off', separatorModel: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt' };

/** 新布局根：<root>/Applio/models 存在 + 假 python。 */
function mkNewRoot(tag) {
  const root = tmp(tag);
  fs.mkdirSync(path.join(root, 'Applio', 'models'), { recursive: true });
  writeFile(path.join(root, 'env', 'Scripts', 'python.exe'), 'PY');
  writeFile(path.join(root, 'env', 'bin', 'python'), 'PY');
  return root;
}
/** 旧布局根（无 Applio/models）。 */
function mkLegacyRoot(tag) {
  const root = tmp(tag);
  writeFile(path.join(root, 'Applio', 'core.py'), '# fake core');
  writeFile(path.join(root, 'env', 'Scripts', 'python.exe'), 'PY');
  writeFile(path.join(root, 'env', 'bin', 'python'), 'PY');
  return root;
}
/** 按当前布局把清单全部写成非空文件。 */
function fillPrereqs(mod, root) {
  const layout = mod.prereqLayout(root);
  for (const [rel] of mod.prereqRows(root)) writeFile(path.join(root, 'Applio', mod.mapPrereqRel(rel, layout)), 'X');
}
const relsOf = (mod, rows) => rows.map((r) => r[0]);

/* ------------------------------------------------------------------ */
/* T1 prereqLayout / mapPrereqRel / prereqRows                          */
/* ------------------------------------------------------------------ */
test('T1 布局检测与路径映射：有 Applio/models 判新布局并按前缀映射 5 类路径，ffmpeg.exe 原样；无则旧布局原样；清单行新布局=PREREQS+HSVC_PREREQS', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  for (const fn of ['prereqLayout', 'mapPrereqRel', 'prereqRows', 'prereqUrls']) {
    assert.equal(typeof mod[fn], 'function', `应命名导出 ${fn}`);
  }
  const legacy = tmp('t1-legacy');
  assert.equal(mod.prereqLayout(legacy), 'legacy', '空目录应为旧布局');
  assert.equal(mod.mapPrereqRel('rvc/models/predictors/rmvpe.pt', 'legacy'), 'rvc/models/predictors/rmvpe.pt', '旧布局不映射');
  assert.equal(mod.mapPrereqRel('rvc/models/predictors/rmvpe.pt'), 'rvc/models/predictors/rmvpe.pt', '默认按旧布局不映射');
  const cases = [
    ['rvc/models/predictors/rmvpe.pt', 'models/predictors/rmvpe.pt'],
    ['rvc/models/embedders/contentvec/config.json', 'models/embedders/contentvec/config.json'],
    ['rvc/models/pretraineds/hifi-gan/f0G40k.pth', 'models/pretraineds/rvc/hifi-gan/f0G40k.pth'],
    ['rvc/models/pretraineds/refinegan/f0D24k.pth', 'models/pretraineds/rvc/refinegan/f0D24k.pth'],
    ['rvc/models/pretraineds/hsvc/HSVC-Base-48k_v5_21M.pth', 'models/pretraineds/hsvc/HSVC-Base-48k_v5_21M.pth'],
    ['ffmpeg.exe', 'ffmpeg.exe'],
    ['ffprobe.exe', 'ffprobe.exe'],
  ];
  for (const [from, to] of cases) assert.equal(mod.mapPrereqRel(from, 'models'), to, `${from} 应映射为 ${to}`);
  const newer = mkNewRoot('t1-new');
  assert.equal(mod.prereqLayout(newer), 'models', '有 Applio/models 目录应为新布局');
  const fake = tmp('t1-file');
  writeFile(path.join(fake, 'Applio', 'models'), 'not a dir');
  assert.equal(mod.prereqLayout(fake), 'legacy', '同名普通文件不算新布局');
  assert.deepEqual(mod.prereqRows(legacy), mod.PREREQS, '旧布局只含 PREREQS');
  assert.deepEqual(mod.prereqRows(newer), [...mod.PREREQS, ...mod.HSVC_PREREQS], '新布局 = PREREQS + HSVC_PREREQS');
  const total = mod.PREREQS.length + mod.HSVC_PREREQS.length;
  assert.equal(mod.PREREQS.length, process.platform === 'win32' ? 17 : 15, 'PREREQS 仍为 17(win)/15(非 win)');
  assert.equal(mod.HSVC_PREREQS.length, 8, 'HSVC_PREREQS 应 8 项（S26 追加 spin-v2 embedder 2 件）');
  assert.equal(total, process.platform === 'win32' ? 25 : 23, '新布局清单 25(win)/23(非 win)');
});

/* ------------------------------------------------------------------ */
/* T2 HSVC_PREREQS 内容与官方 sha256                                    */
/* ------------------------------------------------------------------ */
test('T2 HSVC_PREREQS：spin-v2 embedder 2 件 + HSPE 2 件（IAHispano/HSPE）+ HSVC/HSTTS 4 件（Applio Resources hsvc/），sha256 与官方值一致，不与 PREREQS 重复', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const rows = mod.HSVC_PREREQS;
  assert.equal(rows.length, 8);
  const rels = relsOf(mod, rows);
  assert.equal(new Set(rels).size, 8, 'rel 不应重复');
  for (const r of rels) assert.ok(!mod.PREREQS.some((p) => p[0] === r), `HSVC_PREREQS 不应混进 PREREQS：${r}`);
  for (const [fname, sha] of Object.entries(HSPE_SHA)) {
    const row = rows.find((r) => r[0] === `rvc/models/predictors/${fname}`);
    assert.ok(row, `应含 rvc/models/predictors/${fname}`);
    assert.equal(row[1], fname, 'HSPE 的 hfRel 应是仓库根下的文件名');
    assert.equal(row[2], sha, `${fname} sha256 应与官方一致`);
    assert.equal(row[3], 'IAHispano/HSPE', `${fname} 仓库应为 IAHispano/HSPE`);
  }
  for (const [fname, sha] of Object.entries(HSVC_SHA)) {
    const row = rows.find((r) => r[0] === `rvc/models/pretraineds/hsvc/${fname}`);
    assert.ok(row, `应含 rvc/models/pretraineds/hsvc/${fname}`);
    assert.equal(row[1], `hsvc/${fname}`, 'HSVC 预训练走 Applio Resources 的 hsvc/ 前缀');
    assert.equal(row[2], sha, `${fname} sha256 应与官方一致`);
    assert.ok(!row[3], 'HSVC 预训练仓库缺省（Applio Resources）');
  }
  // 旧布局清单不受影响：不含任何 hspe/hsvc 文件
  const legacyNames = relsOf(mod, mod.PREREQS);
  assert.ok(!legacyNames.some((r) => /hspe|hsvc|HSTTS/i.test(r)), 'PREREQS 不应含 HSVC/HSPE 项');
});

/* ------------------------------------------------------------------ */
/* T3 missingPrereqs 新/旧布局                                          */
/* ------------------------------------------------------------------ */
test('T3 missingPrereqs：新布局按 models/ 映射检查（含 HSVC 6 件，缺任一件都报缺，0 字节也算缺）；旧布局不要求 HSVC 文件', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const root = mkNewRoot('t3-new');
  const all = mod.prereqRows(root);
  assert.equal(mod.missingPrereqs(root).length, all.length, '空新布局应全部缺失');
  fillPrereqs(mod, root);
  assert.deepEqual(mod.missingPrereqs(root), [], '全部写好应返回 []');
  // 验证真的落在 models/ 而不是 rvc/models/
  assert.ok(fs.existsSync(path.join(root, 'Applio', 'models', 'predictors', 'rmvpe.pt')), 'rmvpe 应落 models/predictors');
  assert.ok(fs.existsSync(path.join(root, 'Applio', 'models', 'pretraineds', 'rvc', 'hifi-gan', 'f0G40k.pth')), 'hifi-gan 应落 models/pretraineds/rvc/hifi-gan');
  assert.ok(fs.existsSync(path.join(root, 'Applio', 'models', 'predictors', 'hspe_offline.onnx')), 'hspe 应落 models/predictors');
  assert.ok(fs.existsSync(path.join(root, 'Applio', 'models', 'pretraineds', 'hsvc', 'HSTTS-Base-48k_v5_31M.pth')), 'HSTTS 应落 models/pretraineds/hsvc');
  assert.ok(!fs.existsSync(path.join(root, 'Applio', 'rvc', 'models')), '新布局不应再写 rvc/models');

  const missCases = [
    'rvc/models/predictors/hspe_offline.onnx',
    'rvc/models/predictors/hspe_fast.onnx',
    'rvc/models/pretraineds/hsvc/HSVC-Base-48k_v5_21M.pth',
    'rvc/models/pretraineds/hsvc/HSVC-Base-48k_v5_21M_d.pth',
    'rvc/models/pretraineds/hsvc/HSVC-Base-48k_v5_21M_ref_encoder.pth',
    'rvc/models/pretraineds/hsvc/HSTTS-Base-48k_v5_31M.pth',
    'rvc/models/predictors/rmvpe.pt',
  ];
  for (const rel of missCases) {
    const r = mkNewRoot('t3-miss');
    fillPrereqs(mod, r);
    const mapped = path.join(r, 'Applio', mod.mapPrereqRel(rel, 'models'));
    fs.rmSync(mapped);
    let miss = mod.missingPrereqs(r);
    assert.equal(miss.length, 1, `缺 ${rel} 应只报 1 项：${JSON.stringify(relsOf(mod, miss))}`);
    assert.equal(miss[0][0], rel, `应报缺 ${rel}`);
    writeFile(mapped, ''); // 0 字节也算缺
    miss = mod.missingPrereqs(r);
    assert.equal(miss.length, 1, `0 字节 ${rel} 也应报缺`);
  }

  // 旧布局：只放 PREREQS 旧路径即齐（不要求 HSVC/HSPE）
  const old = mkLegacyRoot('t3-legacy');
  for (const [rel] of mod.PREREQS) writeFile(path.join(old, 'Applio', rel), 'X');
  assert.deepEqual(mod.missingPrereqs(old), [], '旧布局放齐 PREREQS 即不报缺');
});

/* ------------------------------------------------------------------ */
/* T4 prereqUrls                                                        */
/* ------------------------------------------------------------------ */
test('T4 prereqUrls：HSPE 走独立仓库根、HSVC 走 Applio Resources/hsvc、默认项走 Resources；cn 模式 hf-mirror 优先、off 模式 huggingface 优先', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const cnHspe = mod.prereqUrls('hspe_offline.onnx', 'IAHispano/HSPE', 'cn');
  assert.equal(cnHspe[0], 'https://hf-mirror.com/IAHispano/HSPE/resolve/main/hspe_offline.onnx', 'HSPE 不应拼 Resources');
  assert.ok(cnHspe.includes('https://huggingface.co/IAHispano/HSPE/resolve/main/hspe_offline.onnx'), '应保留 huggingface 备用');
  const offHspe = mod.prereqUrls('hspe_fast.onnx', 'IAHispano/HSPE', 'official');
  assert.equal(offHspe[0], 'https://huggingface.co/IAHispano/HSPE/resolve/main/hspe_fast.onnx', 'off 模式官方源优先');
  assert.equal(offHspe[offHspe.length - 1], 'https://hf-mirror.com/IAHispano/HSPE/resolve/main/hspe_fast.onnx');
  const cnHsvc = mod.prereqUrls('hsvc/HSVC-Base-48k_v5_21M.pth', '', 'cn');
  assert.equal(cnHsvc[0], 'https://hf-mirror.com/IAHispano/Applio/resolve/main/Resources/hsvc/HSVC-Base-48k_v5_21M.pth');
  const cnDefault = mod.prereqUrls('predictors/rmvpe.pt', undefined, 'cn');
  assert.equal(cnDefault[0], 'https://hf-mirror.com/IAHispano/Applio/resolve/main/Resources/predictors/rmvpe.pt', '默认仓库行为不变');
});

/* ------------------------------------------------------------------ */
/* T5 ensureUiPrereqs 新布局补齐                                        */
/* ------------------------------------------------------------------ */
test('T5 ensureUiPrereqs 新布局：23/21 项全补，落 models/…；HSPE 走独立仓库、HSVC 走 Resources/hsvc 且带 sha256；进度文案与已齐不重复下载', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const root = mkNewRoot('t5');
  const rows = mod.prereqRows(root);
  const N = rows.length;
  const fetches = [];
  const notes = [];
  const r = await mod.ensureUiPrereqs(root, { pypiMirror: 'cn' }, {
    env: {},
    fetchImpl: async (dest, urls, opts = {}) => {
      fetches.push({ dest, urls: urls.map(String), sha256: opts.sha256 || '' });
      writeFile(dest, 'X');
    },
    onProgress: (s) => notes.push(String(s)),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.downloaded, N);
  assert.equal(r.total, N);
  assert.equal(fetches.length, N, `应 fetch ${N} 次，实得 ${fetches.length}`);
  for (const [rel] of rows) {
    const dest = path.join(root, 'Applio', mod.mapPrereqRel(rel, 'models'));
    assert.ok(fetches.some((f) => f.dest === dest), `应下载到 ${dest}`);
    assert.ok(fs.existsSync(dest), `应落盘 ${dest}`);
  }
  const hspe = fetches.find((f) => f.dest.endsWith(path.join('models', 'predictors', 'hspe_offline.onnx')));
  assert.ok(hspe, '应下载 hspe_offline.onnx 到 models/predictors');
  assert.equal(hspe.urls[0], 'https://hf-mirror.com/IAHispano/HSPE/resolve/main/hspe_offline.onnx');
  assert.equal(hspe.sha256, HSPE_SHA['hspe_offline.onnx'], 'HSPE 应带官方 sha256');
  const hstts = fetches.find((f) => f.dest.endsWith(path.join('models', 'pretraineds', 'hsvc', 'HSTTS-Base-48k_v5_31M.pth')));
  assert.ok(hstts, '应下载 HSTTS 到 models/pretraineds/hsvc');
  assert.ok(hstts.urls[0].startsWith('https://hf-mirror.com/IAHispano/Applio/resolve/main/Resources/hsvc/'), `HSVC URL 不对：${hstts.urls[0]}`);
  assert.equal(hstts.sha256, HSVC_SHA['HSTTS-Base-48k_v5_31M.pth'], 'HSVC 预训练应带官方 sha256');
  assert.ok(notes.includes(`开始补齐 Applio 启动预检文件：缺 ${N} 个`), `应有开始提示：${notes[0]}`);
  assert.ok(notes.some((n) => n.includes(`补齐 Applio 启动预检文件 1/${N}：`)), `应有逐项进度：${notes.slice(0, 4).join(' | ')}`);
  assert.ok(notes.includes(`启动预检文件已补齐（${N} 个）`), '应有完成提示');

  const fetches2 = [];
  const r2 = await mod.ensureUiPrereqs(root, { pypiMirror: 'cn' }, {
    env: {}, fetchImpl: async (...a) => { fetches2.push(a); },
  });
  assert.deepEqual(r2, { ok: true, downloaded: 0, total: 0 }, '已齐应直接返回');
  assert.equal(fetches2.length, 0, '已齐不应再 fetch');
});

/* ------------------------------------------------------------------ */
/* T6 ensureUiPrereqs 失败路径 + 旧布局不补 HSVC                        */
/* ------------------------------------------------------------------ */
test('T6 ensureUiPrereqs：新布局某项失败返回中文消息与剩余项（含 HSVC 项）；旧布局只补 PREREQS 17/15 项、不碰 hspe/hsvc', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const root = mkNewRoot('t6-fail');
  const rows = mod.prereqRows(root);
  const r = await mod.ensureUiPrereqs(root, { pypiMirror: 'cn' }, {
    env: {},
    fetchImpl: async (dest, urls, opts = {}) => {
      if (dest.endsWith('hspe_offline.onnx')) throw new Error('HTTP 404');
      writeFile(dest, 'X');
    },
  });
  assert.equal(r.ok, false, '应失败');
  // S26：HSVC 扩展项顺序为 spin-v2(2) → HSPE(2) → HSVC/HSTTS(4)，hspe_offline 排在第 PREREQS.length+3 个
  const before = mod.PREREQS.length + 2;
  assert.equal(r.downloaded, before, '失败前应已补完 PREREQS 与 spin-v2 两项');
  assert.equal(r.missing.length, rows.length - before, '剩余项应从 hspe_offline.onnx 起算');
  assert.equal(r.missing[0][0], 'rvc/models/predictors/hspe_offline.onnx', '剩余第一项应是失败的 hspe_offline.onnx');
  assert.ok(r.message.includes('补齐 Applio 启动预检文件失败') && r.message.includes('下载源'), `消息应含补齐失败与下载源：${r.message}`);
  assert.ok(!/https?:|ENOENT|stack/i.test(r.message), `消息不应外泄路径/堆栈：${r.message}`);

  // 旧布局：空目录只补 PREREQS（17 win / 15 非 win），不请求 HSPE/HSVC
  const old = mkLegacyRoot('t6-legacy');
  const got = [];
  const r2 = await mod.ensureUiPrereqs(old, { pypiMirror: 'cn' }, {
    env: {},
    fetchImpl: async (dest, urls, opts = {}) => {
      got.push({ dest, urls: urls.map(String), sha256: opts.sha256 || '' });
      writeFile(dest, 'X');
    },
  });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(got.length, mod.PREREQS.length, '旧布局只应补 PREREQS');
  assert.ok(!got.some((g) => /hspe|hsvc|HSTTS/i.test(g.dest)), '旧布局不应下载 HSVC/HSPE 文件');
  assert.ok(got.every((g) => g.dest.startsWith(path.join(old, 'Applio', 'rvc', 'models')) || g.dest.endsWith('.exe')), '旧布局应落 rvc/models（exe 在根）');
  assert.equal(got[0].dest, path.join(old, 'Applio', 'rvc', 'models', 'predictors', 'rmvpe.pt'), '旧布局路径不变');
});

/* ------------------------------------------------------------------ */
/* T7 install only:['prereqs'] 新布局落盘                               */
/* ------------------------------------------------------------------ */
test("T7 分步安装 only:['prereqs'] 新布局：下载 PREREQS+HSVC_PREREQS 全量到 models/…，HSPE/HSVC 源与 sha 正确，不再写 rvc/models", async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  await withoutPyOverride(async () => {
    const root = mkNewRoot('t7');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake core');
    const rows = mod.prereqRows(root);
    const fetches = [];
    const runs = [];
    const r = await mod.default.install(root, CFG_OFF, () => {}, {
      only: ['prereqs'],
      separatorModelsDir: path.join(root, 'sep-out'),
      deps: {
        run: async (cmd, args) => { runs.push({ cmd: String(cmd), args: args.map(String) }); return ''; },
        fetch: async (dest, urls, opts = {}) => {
          fetches.push({ dest, urls: urls.map(String), sha256: opts.sha256 || '' });
          writeFile(dest, 'X');
          opts.onProgress?.(100, 100);
        },
        verifySha: () => true,
      },
    });
    assert.equal(r.ok, true, `prereqs 分步安装应成功：${JSON.stringify(r)}`);
    assert.equal(fetches.length, rows.length, `应下载 ${rows.length} 个文件，实得 ${fetches.length}`);
    for (const [rel] of rows) {
      const dest = path.join(root, 'Applio', mod.mapPrereqRel(rel, 'models'));
      assert.ok(fetches.some((f) => f.dest === dest), `应下载 ${dest}`);
      assert.ok(fs.existsSync(dest), `应落盘 ${dest}`);
    }
    assert.ok(!fs.existsSync(path.join(root, 'Applio', 'rvc', 'models')), '新布局不应再写 rvc/models');
    const hspe = fetches.find((f) => f.dest.endsWith('hspe_fast.onnx'));
    assert.ok(hspe && hspe.urls[0] === 'https://huggingface.co/IAHispano/HSPE/resolve/main/hspe_fast.onnx', `off 模式 HSPE 官方源优先：${hspe && hspe.urls[0]}`);
    assert.equal(hspe.sha256, HSPE_SHA['hspe_fast.onnx']);
    const hsvc = fetches.find((f) => f.dest.endsWith('HSVC-Base-48k_v5_21M.pth'));
    assert.ok(hsvc && hsvc.urls.includes('https://huggingface.co/IAHispano/Applio/resolve/main/Resources/hsvc/HSVC-Base-48k_v5_21M.pth'));
    assert.equal(hsvc.sha256, HSVC_SHA['HSVC-Base-48k_v5_21M.pth']);
    assert.equal(runs.length, 0, '不应执行 venv/pip 等子进程');
    assert.ok(!fs.existsSync(path.join(root, 'sep-out')), '不应下载分离模型');
  });
});

/* ------------------------------------------------------------------ */
/* T8 probe 新/旧布局                                                   */
/* ------------------------------------------------------------------ */
test('T8 probe 按布局取路径：新布局看 models/predictors+models/embedders；只有旧路径文件不算就绪；旧布局回归不变', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const newer = mkNewRoot('t8-new');
  writeFile(path.join(newer, 'Applio', 'core.py'), '# fake');
  // 只有旧路径文件 → 新布局不算就绪
  writeFile(path.join(newer, 'Applio', 'rvc', 'models', 'predictors', 'rmvpe.pt'), 'X');
  writeFile(path.join(newer, 'Applio', 'rvc', 'models', 'embedders', 'contentvec', 'pytorch_model.bin'), 'X');
  let p = mod.default.probe(newer);
  assert.equal(p.ready, false, '新布局只看 models/，旧路径文件不应算数');
  assert.equal(p.parts.rmvpe, false);
  assert.equal(p.parts.contentvec, false);
  writeFile(path.join(newer, 'Applio', 'models', 'predictors', 'rmvpe.pt'), 'X');
  writeFile(path.join(newer, 'Applio', 'models', 'embedders', 'contentvec', 'pytorch_model.bin'), 'X');
  p = mod.default.probe(newer);
  assert.equal(p.parts.rmvpe, true, '新布局应看 models/predictors/rmvpe.pt');
  assert.equal(p.parts.contentvec, true, '新布局应看 models/embedders/contentvec/pytorch_model.bin');
  assert.equal(p.ready, true, `新布局齐备应 ready：${JSON.stringify(p)}`);

  const old = mkLegacyRoot('t8-old');
  writeFile(path.join(old, 'Applio', 'rvc', 'models', 'predictors', 'rmvpe.pt'), 'X');
  writeFile(path.join(old, 'Applio', 'rvc', 'models', 'embedders', 'contentvec', 'pytorch_model.bin'), 'X');
  const pOld = mod.default.probe(old);
  assert.equal(pOld.ready, true, '旧布局回归：rvc/models 齐备应 ready');
});

/* ------------------------------------------------------------------ */
/* T9 updateApplio：3.7.2 预检脚本位置 + 保留 models/                    */
/* ------------------------------------------------------------------ */
test('T9 updateApplio：兼容核验认 backend/lib/tools/prerequisites_download.py；3.7.2 清单不误报新增；更新保留 models/ 与 rvc/models 用户数据', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const SHA = 'f3e49f56506e87b3045a140ae20e69c85c761dab';
  const pre372 = (extra = '') => [
    'url_base = "https://huggingface.co/IAHispano/Applio/resolve/main/Resources"',
    'pretraineds_hifigan_list = [("pretrained_v2/", ["f0D32k.pth", "f0D40k.pth", "f0D48k.pth", "f0G32k.pth", "f0G40k.pth", "f0G48k.pth"])]',
    'pretraineds_refinegan_list = [("refinegan/", ["f0D24k.pth", "f0G24k.pth", "f0D32k.pth", "f0G32k.pth"])]',
    'pretraineds_hsvc_list = [("hsvc/", ["HSVC-Base-48k_v5_21M.pth", "HSVC-Base-48k_v5_21M_d.pth", "HSVC-Base-48k_v5_21M_ref_encoder.pth", "HSTTS-Base-48k_v5_31M.pth"])]',
    'models_list = [("predictors/", ["rmvpe.pt", "fcpe.pt", "swift.onnx"])]',
    'embedders_list = [("embedders/contentvec/", ["pytorch_model.bin", "config.json"])]',
    'executables_list = [("", ["ffmpeg.exe", "ffprobe.exe"])]',
    'folder_mapping_list = {"pretrained_v2/": "models/pretraineds/rvc/hifi-gan/", "refinegan/": "models/pretraineds/rvc/refinegan/", "hsvc/": "models/pretraineds/hsvc/", "embedders/contentvec/": "models/embedders/contentvec/", "predictors/": "models/predictors/", "formant/": "models/formant/"}',
    extra,
  ].filter(Boolean).join('\n');
  const mk = (extra) => {
    const root = tmp('t9');
    writeFile(path.join(root, 'Applio', 'core.py'), '# old\n');
    writeFile(path.join(root, 'Applio', 'rvc', 'models', 'foo.pth'), 'OLD-MODEL');
    writeFile(path.join(root, 'Applio', 'models', 'pretraineds', 'hsvc', 'HSVC-Base-48k_v5_21M.pth'), 'OLD-HSVC');
    writeFile(path.join(root, 'Applio', 'logs', 'x'), 'LOG');
    const fetchImpl = async (dest, urls, opts = {}) => { writeFile(dest, 'ZIP'); opts.onProgress?.(1, 1); };
    const run = async (cmd, args) => {
      const dest = String(args[args.indexOf('-e') + 2]);
      const inner = path.join(dest, 'Applio-' + SHA);
      writeFile(path.join(inner, 'core.py'), '@click.command("preprocess")\n@click.command("extract")\n@click.command("train")\n@click.command("index")\n');
      writeFile(path.join(inner, 'requirements-engine.txt'), 'req\n');
      writeFile(path.join(inner, 'assets', 'config_template.json'), JSON.stringify({ version: '3.7.2' }));
      writeFile(path.join(inner, 'backend', 'lib', 'tools', 'prerequisites_download.py'), pre372(extra));
      writeFile(path.join(inner, 'models', '.gitkeep'), '');
      return '';
    };
    return mod.updateApplio(root, { pypiMirror: 'off' }, () => {}, {
      targetCommit: SHA, fetchImpl, run, fetchHead: async () => { throw new Error('offline'); }, now: () => 1700000000000,
    }).then((r) => ({ r, root }));
  };
  const ok = await mk('');
  assert.equal(ok.r.ok, true, `3.7.2 布局更新应成功：${JSON.stringify(ok.r)}`);
  assert.ok(!String(ok.r.message).includes('新版预检清单新增'), `3.7.2 清单（含 hsvc/）不应误报新增：${ok.r.message}`);
  assert.equal(readText(path.join(ok.root, 'Applio', 'rvc', 'models', 'foo.pth')), 'OLD-MODEL', '旧布局用户模型应保留');
  assert.equal(readText(path.join(ok.root, 'Applio', 'models', 'pretraineds', 'hsvc', 'HSVC-Base-48k_v5_21M.pth')), 'OLD-HSVC', '新布局 models/ 用户数据应保留');
  assert.ok(fs.existsSync(path.join(ok.root, 'Applio', 'models', '.gitkeep')), '新版自带 models 内容不应被覆盖丢失');

  const extra = await mk('mystery_list = [("mystery/", ["a.pth"])]');
  assert.equal(extra.r.ok, true, '未知清单只提示不阻断');
  assert.ok(String(extra.r.message).includes('新版预检清单新增 1 项'), `应提示新增 1 项：${extra.r.message}`);
});

/* ------------------------------------------------------------------ */
/* T10 回归锁                                                           */
/* ------------------------------------------------------------------ */
test('T10 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1200)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, 'ext-contract 应 12/12');
});

/* ------------------------------------------------------------------ */
/* T11 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T11 真机声明 + 无 CRLF：真实用扩展补齐 HSVC/HSPE 后重跑 HSVC 训练未做（替代：T1–T9 离线 mock + hf-mirror 实下 sha256 核对 + 源码走查）；plugins/song-cover 无 crlf', () => {
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
