#!/usr/bin/env node
/**
 * S15 · 翻唱面板安装体验修复测试（T1–T9）
 * ==========================================
 * 跑法：node plugins/song-cover/test/fix-s15.mjs
 *
 * T1–T7 覆盖 S15 三块修复（面板背景/步骤状态合并/单步自动重建 Python/依赖探测/单步完成文案）；
 * T8/T9 是回归锁（干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF）。
 *
 * 修前必红：把本文件单独放到基线 0da2963 的独立 worktree（只放新测试）跑，
 *          T1–T7 应红，T8/T9 应绿；原始输出见 handoff/S15-songcover-install-ux-fix/red-before.txt。
 *
 * 离线 mock：不联网、不起真实进程；临时目录用 os.tmpdir()；跨平台按 process.platform 造 python 路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 从任意位置向上找到插件仓根（三件套同时存在才算，位置无关）。 */
function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根（index.json / scripts/build-index.mjs / test/ext-contract.mjs 三件套不齐）');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const LIB = path.join(EXT, 'lib');
const ENGINES = path.join(LIB, 'engines');
const PAGE_FILE = path.join(EXT, 'page.html');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s15-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}

const HOST_THEME_TOKENS = [
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-l1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary',
  '--dsw-alias-state-danger',
  '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-fill-secondary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-markdown-code-block',
];
const FORBIDDEN = [
  'appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance',
  'value="self"', 'localStorage', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary',
];

/** 平台默认的 venv python 路径（与 rvc-applio.pythonOf 一致）。 */
function pyPathOf(root) {
  return process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'python.exe')
    : path.join(root, 'env', 'bin', 'python');
}

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's15-snap-'));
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

/** 保存/清空 SONG_COVER_PYTHON 与 SONG_COVER_UV，跑完恢复（隔离本机覆盖）。 */
async function withoutPyEnv(fn) {
  const savedPy = process.env.SONG_COVER_PYTHON;
  const savedUv = process.env.SONG_COVER_UV;
  delete process.env.SONG_COVER_PYTHON;
  delete process.env.SONG_COVER_UV;
  try { return await fn(); } finally {
    if (savedPy === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = savedPy;
    if (savedUv === undefined) delete process.env.SONG_COVER_UV; else process.env.SONG_COVER_UV = savedUv;
  }
}

/* ------------------------------------------------------------------ */
/* T1 背景兜底                                                          */
/* ------------------------------------------------------------------ */
test('T1 背景兜底：浅色 --sc-own-base:#fff、深色 #16181c、不再有 #f5f6fa；宿主 token/映射/禁串不变', () => {
  const html = page();
  assert.ok(html.includes('--sc-own-base:#fff'), '浅色应自带 --sc-own-base:#fff');
  assert.match(html, /@media\(prefers-color-scheme:dark\)[\s\S]*?--sc-own-base:#16181c/, '深色块应含 --sc-own-base:#16181c');
  assert.ok(!html.includes('--sc-own-base:#f5f6fa'), '不应残留偏蓝灰的 --sc-own-base:#f5f6fa');
  assert.ok(html.includes('--sc-own-field:#f1f3f8'), '输入框/浅底 --sc-own-field 应保留');
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应把 --dsw-alias-label-primary 映射到 --sc-ink');
  for (const gone of FORBIDDEN) assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
});

/* ------------------------------------------------------------------ */
/* T2 步骤状态静态                                                      */
/* ------------------------------------------------------------------ */
test('T2 步骤状态静态：lastPlan + parts 合并 / skipped 按就绪推断 / 运行中禁点 / error 也 loadStatus / 单步确认文案', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  assert.ok(js.includes('lastPlan'), '脚本应含 lastPlan');
  assert.match(js, /STEP_PARTS\s*=\s*\{[^}]*deps:\s*\['deps'\]/, "STEP_PARTS.deps 应为 ['deps']");
  for (const [k, v] of [['python', "['python']"], ['applio', "['applio']"], ['ffmpeg', "['ffmpeg']"], ['prereqs', "['rmvpe', 'contentvec']"], ['separator', "['separator', 'separatorModel']"]]) {
    assert.ok(js.includes(`${k}: ${v}`), `STEP_PARTS.${k} 应为 ${v}`);
  }
  assert.ok(js.includes("st === 'skipped'"), "renderStepList 应对 'skipped' 走就绪推断");
  assert.ok(!html.includes('已跳过'), '页面不应再出现「已跳过」文案');
  assert.ok(js.includes('已就绪') && js.includes('待安装'), '应保留 已就绪/待安装 文案');

  const rsIdx = js.indexOf('function renderStepList');
  const rsBlock = js.slice(rsIdx, js.indexOf('function renderTargets', rsIdx));
  assert.ok(rsBlock.includes('Array.isArray(lastPlan)'), 'renderStepList 应回退到 lastPlan');
  assert.ok(rsBlock.includes("lastInstallStatus !== 'running'"), '运行中不渲染步骤按钮（条件应含 lastInstallStatus !== running）');
  assert.match(rsBlock, /modeKey === 'rvc-applio' && lastInstallStatus !== 'running' && st !== 'running'/, '步骤按钮条件应排除运行中');
  assert.ok(rsBlock.includes('Boolean(parts[k])'), '应按 parts 就绪项推断步骤状态');

  const riIdx = js.indexOf('function renderInstall');
  const riBlock = js.slice(riIdx, js.indexOf('async function doInstall', riIdx));
  assert.ok(riBlock.includes('lastPlan = s.plan.map'), 'renderInstall 应记录 lastPlan');
  assert.ok(riBlock.includes("status === 'done' || status === 'error'"), 'renderInstall 终态应覆盖 done/error');
  assert.ok(riBlock.includes('loadStatus()'), 'renderInstall 终态应调 loadStatus()');
  assert.ok(riBlock.includes("$('btn-install').disabled = true"), 'running 时 btn-install 应禁用');
  assert.ok(riBlock.includes("$('btn-install').disabled = false"), '终态/idle 时 btn-install 应恢复可点');

  const diIdx = js.indexOf('async function doInstall');
  const diBlock = js.slice(diIdx, js.indexOf('async function pollInstall', diIdx));
  assert.ok(diBlock.includes('只安装'), '单步确认文案应含「只安装」');
  assert.ok(diBlock.includes('不会运行'), '单步确认文案应含「不会运行」');
  assert.ok(diBlock.includes('保持不变'), '单步确认文案应含「保持不变」');
});

/* ------------------------------------------------------------------ */
/* T3 依赖单步自动重建 Python                                           */
/* ------------------------------------------------------------------ */
test('T3 依赖单步自动重建 Python：旧 venv 3.15 → 删旧重建 3.12（venv 在 pip 之前）', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const applio = mod.default;
  await withoutPyEnv(async () => {
    const root = tmp('t3');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake core');
    const py = pyPathOf(root);
    writeFile(py, 'PY');
    const notes = [];
    const calls = [];
    const fakeRun = async (cmd, args) => {
      const a = args.map(String);
      calls.push({ cmd: String(cmd), args: a });
      if (a.includes('--version')) {
        if (String(cmd).toLowerCase().includes('uv')) return 'uv 0.13.5';
        return 'Python 3.15.0a8';
      }
      return '';
    };
    const r = await applio.install(root, { pypiMirror: 'off' }, (s) => notes.push(String(s)), {
      only: ['deps'],
      deps: { run: fakeRun, fetch: async () => {}, verifySha: () => true },
    });
    assert.equal(r.ok, true, `单点依赖应成功：${JSON.stringify(r)}`);
    const joined = notes.join('\n');
    assert.ok(joined.includes('不兼容'), `日志应提示版本不兼容：\n${joined}`);
    assert.ok(joined.includes('重建'), `日志应提示重建：\n${joined}`);
    const venvIdx = calls.findIndex((c) => c.args.includes('venv'));
    assert.ok(venvIdx >= 0, `应调用 venv 重建：${JSON.stringify(calls)}`);
    const venvCall = calls[venvIdx];
    const pi = venvCall.args.indexOf('--python');
    assert.ok(pi >= 0 && venvCall.args[pi + 1] === '3.12', `venv 应带 --python 3.12：${venvCall.args.join(' ')}`);
    const pipIdx = calls.findIndex((c) => c.args.includes('install') && c.args.some((x) => x.includes('requirements-engine')));
    assert.ok(pipIdx >= 0, `应执行 pip install：${JSON.stringify(calls)}`);
    assert.ok(venvIdx < pipIdx, 'venv 重建应在 pip install 之前');
  });
});

/* ------------------------------------------------------------------ */
/* T4 支持版本不重建                                                    */
/* ------------------------------------------------------------------ */
test('T4 支持版本不重建：Python 3.12.7 → 不调用 venv，直接 pip', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const applio = mod.default;
  await withoutPyEnv(async () => {
    const root = tmp('t4');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake core');
    const py = pyPathOf(root);
    writeFile(py, 'PY');
    const calls = [];
    const fakeRun = async (cmd, args) => {
      const a = args.map(String);
      calls.push({ cmd: String(cmd), args: a });
      if (a.includes('--version')) {
        if (String(cmd).toLowerCase().includes('uv')) return 'uv 0.13.5';
        return 'Python 3.12.7';
      }
      return '';
    };
    const r = await applio.install(root, { pypiMirror: 'off' }, () => {}, {
      only: ['deps'],
      deps: { run: fakeRun, fetch: async () => {}, verifySha: () => true },
    });
    assert.equal(r.ok, true, `依赖单步应成功：${JSON.stringify(r)}`);
    assert.ok(calls.some((c) => c.cmd === py && c.args.includes('--version')), 'deps 步骤应先探测 Python 版本');
    assert.ok(!calls.some((c) => c.args.includes('venv')), `3.12 不应重建 venv：${JSON.stringify(calls)}`);
    assert.ok(calls.some((c) => c.args.includes('install') && c.args.some((x) => x.includes('requirements-engine'))), '应直接 pip install');
  });
});

/* ------------------------------------------------------------------ */
/* T5 explainInstallError / explainError                               */
/* ------------------------------------------------------------------ */
test('T5 explainInstallError：numpy/wheel/No matching distribution → 含 3.12 与 重建；explainError 既有七类不回归', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const applio = mod.default;
  await withoutPyEnv(async () => {
    for (const raw of [
      "Failed to build 'numpy' when getting requirements to build wheel",
      'No matching distribution found for numpy',
    ]) {
      const root = tmp('t5');
      writeFile(path.join(root, 'Applio', 'core.py'), '# fake core');
      writeFile(pyPathOf(root), 'PY');
      const fakeRun = async (cmd, args) => {
        const a = args.map(String);
        if (a.includes('--version')) return String(cmd).toLowerCase().includes('uv') ? 'uv 0.13.5' : 'Python 3.12.7';
        if (a.includes('install')) throw new Error(raw);
        return '';
      };
      const r = await applio.install(root, { pypiMirror: 'off' }, () => {}, {
        only: ['deps'],
        deps: { run: fakeRun, fetch: async () => {}, verifySha: () => true },
      });
      assert.equal(r.ok, false, `pip 报错应失败：${raw}`);
      assert.ok(r.message.includes('3.12'), `错误提示应含 3.12：${r.message}`);
      assert.ok(r.message.includes('重建'), `错误提示应含 重建：${r.message}`);
    }
  });
  const cases = [
    ['size mismatch when loading state_dict', '模型不兼容'],
    ['CUDA out of memory. Tried to allocate', '显存'],
    ['No module named torch', '环境'],
    ["Permission denied: 'C:\\models\\voice.pth'", '杀毒'],
    ['没有人声检测到', '人声'],
    ['会员限制，版权保护', '版权'],
    ['Request timed out', '超时'],
  ];
  for (const [raw, kw] of cases) {
    const out = applio.explainError(raw);
    assert.ok(out.includes(kw), `「${raw}」应含关键词「${kw}」，实得「${out}」`);
  }
});

/* ------------------------------------------------------------------ */
/* T6 pipeline parts.deps                                              */
/* ------------------------------------------------------------------ */
test('T6 pipeline parts.deps：仅信息位不参与 ready；三包齐才 true；cloud parts 仍严格 [cloud, ffmpeg]', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const SEP_MODEL = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt';
  const ff = path.join(tmp('t6-ff'), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  writeFile(ff, 'FF');
  const fakeEngine = {
    id: 'rvc-applio',
    engine: 'rvc',
    probe: () => ({ ready: true, parts: { python: true, applio: true, rmvpe: true, contentvec: true }, message: 'ok' }),
    voices: () => [],
    explainError: (m) => String(m),
  };
  const envRoot = tmp('t6-root');
  const dataDir = tmp('t6-data');
  // 让 separator 与 separatorModel 都就绪，验证 ready 只受它们与 probe 影响
  writeFile(process.platform === 'win32'
    ? path.join(envRoot, 'env', 'Scripts', 'audio-separator.exe')
    : path.join(envRoot, 'env', 'bin', 'audio-separator'), 'SEP');
  writeFile(path.join(dataDir, 'separator-models', SEP_MODEL), 'CKPT');
  const mk = (cfg, engines) => createPipeline({
    getConfig: () => ({
      engine: 'rvc', rvcBackend: 'applio', envRoot, maxVoiceSec: 120, clipStart: 'auto',
      vocalVolume: 1, instVolume: 0.8, autoPitch: false, pitch: 0, selfVoice: 'female',
      acapella: false, neteaseCookie: '', keepWork: true, timeoutMin: 20, separatorModel: SEP_MODEL,
      ...cfg,
    }),
    dir: dataDir,
    env: { PATH: '', SONG_COVER_FFMPEG: ff },
    engines,
    log: () => {},
  });

  const p = mk({}, { 'rvc-applio': fakeEngine });
  const s0 = p.status();
  assert.equal(s0.parts.deps, false, '没有 site-packages 时 parts.deps 应为 false');
  assert.equal(s0.ready, true, 'deps 不参与 ready：probe+三件齐应仍 ready true');

  const sp = process.platform === 'win32'
    ? path.join(envRoot, 'env', 'Lib', 'site-packages')
    : path.join(envRoot, 'env', 'lib', 'python3.12', 'site-packages');
  for (const pkg of ['torch', 'audio_separator', 'sklearn']) fs.mkdirSync(path.join(sp, pkg), { recursive: true });
  const s1 = p.status();
  assert.equal(s1.parts.deps, true, 'torch/audio_separator/sklearn 齐时 parts.deps 应为 true');
  assert.equal(s1.ready, true, 'deps true 不应改变 ready');

  const cloud = mk({ engine: 'cloud', cloudApiUrl: 'https://cloud.example.test/api/cover', cloudMode: 'cover' }, { 'rvc-applio': fakeEngine });
  const sc = cloud.status();
  assert.deepEqual(Object.keys(sc.parts).sort(), ['cloud', 'ffmpeg'], 'cloud parts 仍严格为 [cloud, ffmpeg]');
});

/* ------------------------------------------------------------------ */
/* T7 单步完成文案                                                      */
/* ------------------------------------------------------------------ */
test('T7 单步完成文案：only:[\'ffmpeg\'] 成功消息含「准备 ffmpeg」与「已完成」', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const applio = mod.default;
  await withoutPyEnv(async () => {
    const root = tmp('t7');
    const r = await applio.install(root, { pypiMirror: 'off' }, () => {}, {
      only: ['ffmpeg'],
      deps: { run: async () => '', fetch: async () => {} },
    });
    assert.equal(r.ok, true, `only ffmpeg 应成功：${JSON.stringify(r)}`);
    assert.ok(r.message.includes('准备 ffmpeg'), `单步成功消息应含步骤名：${r.message}`);
    assert.ok(r.message.includes('已完成'), `单步成功消息应含「已完成」：${r.message}`);
  });
});

/* ------------------------------------------------------------------ */
/* T8 回归锁                                                            */
/* ------------------------------------------------------------------ */
test('T8 回归锁：干净 HEAD worktree 的 build-index --check 与 ext-contract 全绿', () => {
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
});

/* ------------------------------------------------------------------ */
/* T9 真机声明 + 无 CRLF                                                */
/* ------------------------------------------------------------------ */
test('T9 真机声明 + 无 CRLF：真实浏览器目视/真实联网重建未做（替代：T1–T7 离线 mock + 源码走查）；plugins/song-cover 无 crlf', () => {
  // 真机未做，如实声明；替代验证见 T1–T7 与 report.md。
  assert.ok(true, '真机目视与真实联网重建未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf 文件：\n${bad.join('\n')}`);
});
