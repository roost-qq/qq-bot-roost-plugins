#!/usr/bin/env node
/**
 * S18 · Applio 界面启动修复测试（T1–T12）
 * ==========================================
 * 跑法：node plugins/song-cover/test/applio-ui.mjs
 *
 * T1–T10 覆盖 S18 新行为（PREREQS 扩展 / missingPrereqs / ensureUiPrereqs 下载源与进度 /
 * 无窗 pythonw 启动 / 日志落盘透传 / 超时与提前退出杀进程树 + logTail / actions ui·uiPoll /
 * prefetch 先补齐再启动 / 页面静态 / 回归兼容）；T11/T12 是回归锁：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 离线 mock：不联网、不起真实进程/端口、不跑真实安装；临时目录用 os.tmpdir()；
 * 跨平台（Windows / POSIX）按 process.platform 造 python 路径。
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
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s18-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const INTERACTIVE_RE = /<(input|select|textarea|button)\b[^>]*>/gi;
const tagsOf = (html) => [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]);
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function readText(p) {
  return fs.readFileSync(p, 'utf8');
}
function pyPathOf(root) {
  return process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'python.exe')
    : path.join(root, 'env', 'bin', 'python');
}

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's18-snap-'));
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

async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function withoutPyOverride(fn) {
  const saved = process.env.SONG_COVER_PYTHON;
  delete process.env.SONG_COVER_PYTHON;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = saved;
  }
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

const CFG_OFF = { pypiMirror: 'off', separatorModel: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt' };
const ENV = { PATH: '', SONG_COVER_PYTHON: '' };

const BASE_PREREQS = [
  ['rvc/models/predictors/rmvpe.pt', 'predictors/rmvpe.pt'],
  ['rvc/models/embedders/contentvec/config.json', 'embedders/contentvec/config.json'],
  ['rvc/models/embedders/contentvec/pytorch_model.bin', 'embedders/contentvec/pytorch_model.bin'],
  ['rvc/models/pretraineds/hifi-gan/f0G40k.pth', 'pretrained_v2/f0G40k.pth'],
  ['rvc/models/pretraineds/hifi-gan/f0D40k.pth', 'pretrained_v2/f0D40k.pth'],
  ['rvc/models/pretraineds/hifi-gan/f0D32k.pth', 'pretrained_v2/f0D32k.pth'],
  ['rvc/models/pretraineds/hifi-gan/f0G32k.pth', 'pretrained_v2/f0G32k.pth'],
  ['rvc/models/pretraineds/hifi-gan/f0D48k.pth', 'pretrained_v2/f0D48k.pth'],
  ['rvc/models/pretraineds/hifi-gan/f0G48k.pth', 'pretrained_v2/f0G48k.pth'],
  ['rvc/models/predictors/fcpe.pt', 'predictors/fcpe.pt'],
  ['rvc/models/predictors/swift.onnx', 'predictors/swift.onnx'],
  ['rvc/models/pretraineds/refinegan/f0D24k.pth', 'refinegan/f0D24k.pth'],
  ['rvc/models/pretraineds/refinegan/f0G24k.pth', 'refinegan/f0G24k.pth'],
  ['rvc/models/pretraineds/refinegan/f0D32k.pth', 'refinegan/f0D32k.pth'],
  ['rvc/models/pretraineds/refinegan/f0G32k.pth', 'refinegan/f0G32k.pth'],
];
const WIN_PREREQS = [
  ['ffmpeg.exe', 'ffmpeg.exe'],
  ['ffprobe.exe', 'ffprobe.exe'],
];
const EXPECTED_PREREQS = process.platform === 'win32' ? [...BASE_PREREQS, ...WIN_PREREQS] : BASE_PREREQS;

/* ------------------------------------------------------------------ */
/* T1 PREREQS 扩展                                                     */
/* ------------------------------------------------------------------ */
test('T1 PREREQS 扩展：前 5 项顺序不变；含启动预检文件；win32 才含 ffmpeg/ffprobe；形状与 rel↔hfRel 映射正确', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.ok(Array.isArray(mod.PREREQS), '应导出 PREREQS 数组');
  assert.equal(mod.PREREQS.length, EXPECTED_PREREQS.length, `PREREQS 应有 ${EXPECTED_PREREQS.length} 项，实得 ${mod.PREREQS.length}`);
  const first5 = [
    ['rvc/models/predictors/rmvpe.pt', 'predictors/rmvpe.pt'],
    ['rvc/models/embedders/contentvec/config.json', 'embedders/contentvec/config.json'],
    ['rvc/models/embedders/contentvec/pytorch_model.bin', 'embedders/contentvec/pytorch_model.bin'],
    ['rvc/models/pretraineds/hifi-gan/f0G40k.pth', 'pretrained_v2/f0G40k.pth'],
    ['rvc/models/pretraineds/hifi-gan/f0D40k.pth', 'pretrained_v2/f0D40k.pth'],
  ];
  for (let i = 0; i < first5.length; i++) {
    assert.equal(mod.PREREQS[i][0], first5[i][0], `第 ${i + 1} 项 rel 应保持原顺序`);
    assert.equal(mod.PREREQS[i][1], first5[i][1], `第 ${i + 1} 项 hfRel 应保持原顺序`);
    assert.ok(typeof mod.PREREQS[i][2] === 'string' && mod.PREREQS[i][2].length > 0, `前 5 项应保留 sha256：${mod.PREREQS[i][0]}`);
  }
  for (let i = 0; i < EXPECTED_PREREQS.length; i++) {
    const row = mod.PREREQS[i];
    assert.ok(Array.isArray(row) && row.length === 3, `PREREQS[${i}] 应为 [rel,hfRel,sha] 三元组`);
    assert.equal(row[0], EXPECTED_PREREQS[i][0], `PREREQS[${i}].rel 应为 ${EXPECTED_PREREQS[i][0]}`);
    assert.equal(row[1], EXPECTED_PREREQS[i][1], `PREREQS[${i}].hfRel 应为 ${EXPECTED_PREREQS[i][1]}`);
    assert.equal(typeof row[2], 'string', `PREREQS[${i}].sha 应为字符串`);
  }
  for (let i = 5; i < mod.PREREQS.length; i++) {
    assert.equal(mod.PREREQS[i][2], '', `新增项 sha 应为空串：${mod.PREREQS[i][0]}`);
  }
  const rels = mod.PREREQS.map((r) => r[0]);
  for (const need of [
    'rvc/models/pretraineds/hifi-gan/f0D32k.pth',
    'rvc/models/pretraineds/hifi-gan/f0G32k.pth',
    'rvc/models/pretraineds/hifi-gan/f0D48k.pth',
    'rvc/models/pretraineds/hifi-gan/f0G48k.pth',
    'rvc/models/predictors/fcpe.pt',
    'rvc/models/predictors/swift.onnx',
    'rvc/models/pretraineds/refinegan/f0D24k.pth',
    'rvc/models/pretraineds/refinegan/f0G24k.pth',
    'rvc/models/pretraineds/refinegan/f0D32k.pth',
    'rvc/models/pretraineds/refinegan/f0G32k.pth',
  ]) {
    assert.ok(rels.includes(need), `PREREQS 应含 ${need}`);
  }
  if (process.platform === 'win32') {
    assert.ok(rels.includes('ffmpeg.exe') && rels.includes('ffprobe.exe'), 'win32 应含 ffmpeg.exe/ffprobe.exe');
  } else {
    assert.ok(!rels.includes('ffmpeg.exe') && !rels.includes('ffprobe.exe'), '非 win 不应含 ffmpeg.exe/ffprobe.exe');
  }
});

/* ------------------------------------------------------------------ */
/* T2 missingPrereqs                                                   */
/* ------------------------------------------------------------------ */
test('T2 missingPrereqs(root)：只返回缺失或 0 字节项；全部存在返回 []', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.equal(typeof mod.missingPrereqs, 'function', '应命名导出 missingPrereqs');
  const root = tmp('t2');
  const all = mod.missingPrereqs(root);
  assert.equal(all.length, mod.PREREQS.length, '空目录应返回全部 PREREQS');

  const first = mod.PREREQS[0];
  writeFile(path.join(root, 'Applio', first[0]), 'X');
  const afterOne = mod.missingPrereqs(root);
  assert.equal(afterOne.length, mod.PREREQS.length - 1, '写好 1 个应少 1 个缺失');
  assert.ok(!afterOne.some((r) => r[0] === first[0]), '已存在且非空的项不应返回');

  const second = mod.PREREQS[1];
  writeFile(path.join(root, 'Applio', second[0]), '');
  const afterZero = mod.missingPrereqs(root);
  assert.ok(afterZero.some((r) => r[0] === second[0]), '0 字节文件应视为缺失');

  for (const [rel] of mod.PREREQS) writeFile(path.join(root, 'Applio', rel), 'X');
  assert.deepEqual(mod.missingPrereqs(root), [], '全部存在应返回 []');
});

/* ------------------------------------------------------------------ */
/* T3 ensureUiPrereqs                                                  */
/* ------------------------------------------------------------------ */
test('T3 ensureUiPrereqs：cn/auto 探测成功 hf-mirror 优先、off huggingface 优先；fetch 次数与进度；已存在 0 次 fetch；失败中文消息', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.equal(typeof mod.ensureUiPrereqs, 'function', '应命名导出 ensureUiPrereqs');
  await withoutPyOverride(async () => {
    const runCase = async (mode, tag, extra = {}) => {
      const root = tmp(`t3-${tag}`);
      const fetches = [];
      const progress = [];
      const fakeFetch = async (dest, urls, opts = {}) => {
        fetches.push({ dest, urls: urls.slice(), sha256: opts.sha256, python: opts.python, timeoutMs: opts.timeoutMs });
        writeFile(dest, 'X');
        opts.onProgress?.(100, 100);
      };
      const r = await mod.ensureUiPrereqs(root, { pypiMirror: mode }, {
        env: ENV,
        fetchImpl: fakeFetch,
        onProgress: (s) => progress.push(String(s)),
        ...extra,
      });
      return { root, r, fetches, progress };
    };

    // cn：首候选 hf-mirror；fetch 次数 = 缺失数；进度含「补齐 Applio 启动预检文件」
    {
      const { root, r, fetches, progress } = await runCase('cn', 'cn');
      assert.equal(r.ok, true, `cn 补齐应成功：${JSON.stringify(r)}`);
      assert.equal(r.downloaded, mod.PREREQS.length, 'downloaded 应等于缺失数');
      assert.equal(r.total, mod.PREREQS.length, 'total 应等于缺失数');
      assert.equal(fetches.length, mod.PREREQS.length, `缺失 N 个应 fetch N 次，实得 ${fetches.length}`);
      for (const f of fetches) {
        assert.ok(String(f.urls[0]).startsWith('https://hf-mirror.com/'), `cn 时首候选应为 hf-mirror：${f.urls[0]}`);
        assert.ok(f.urls[0].includes('/IAHispano/Applio/resolve/main/Resources/'), `URL 应为 Resources 路径：${f.urls[0]}`);
        assert.equal(f.timeoutMs, 60 * 60_000, 'timeoutMs 应为 60 分钟');
      }
      assert.ok(progress.some((s) => s.includes('补齐 Applio 启动预检文件')), `进度应含「补齐 Applio 启动预检文件」：${JSON.stringify(progress.slice(0, 3))}`);
      assert.ok(progress.some((s) => /补齐 Applio 启动预检文件 1\/\d+：/.test(s)), `进度应含 i/N 编号：${JSON.stringify(progress.slice(0, 3))}`);
      for (const [rel] of mod.PREREQS) assert.ok(fs.existsSync(path.join(root, 'Applio', rel)), `应落盘 ${rel}`);
    }

    // off：首候选 huggingface.co；新增项 sha256 为空串时为 undefined
    {
      const { r, fetches } = await runCase('off', 'off');
      assert.equal(r.ok, true, `off 补齐应成功：${JSON.stringify(r)}`);
      for (const f of fetches) {
        assert.ok(String(f.urls[0]).startsWith('https://huggingface.co/'), `off 时首候选应为 huggingface.co：${f.urls[0]}`);
      }
      assert.equal(fetches[0].sha256, mod.PREREQS[0][2], '前 5 项应带 sha256');
      assert.equal(fetches[5].sha256, undefined, '新增项 sha 为空串时应传 undefined');
    }

    // auto 探测成功 → hf-mirror 优先
    {
      const { r, fetches } = await runCase('auto', 'auto', { fetchHead: async () => ({ status: 200 }) });
      assert.equal(r.ok, true, `auto 补齐应成功：${JSON.stringify(r)}`);
      for (const f of fetches) {
        assert.ok(String(f.urls[0]).startsWith('https://hf-mirror.com/'), `auto 探测成功首候选应为 hf-mirror：${f.urls[0]}`);
      }
    }

    // 已全部存在 → 0 次 fetch、{ok:true,downloaded:0,total:0}
    {
      const root = tmp('t3-exists');
      for (const [rel] of mod.PREREQS) writeFile(path.join(root, 'Applio', rel), 'X');
      let calls = 0;
      const r = await mod.ensureUiPrereqs(root, { pypiMirror: 'cn' }, {
        env: ENV,
        fetchImpl: async () => { calls += 1; throw new Error('不应调用'); },
      });
      assert.deepEqual(r, { ok: true, downloaded: 0, total: 0 }, '全部存在应返回 downloaded 0 / total 0');
      assert.equal(calls, 0, '全部存在不应调用 fetch');
    }

    // 某次 fetch 抛错 → ok:false，中文消息含「补齐」「失败」「下载源」，不外泄英文错误
    {
      const root = tmp('t3-fail');
      let calls = 0;
      const r = await mod.ensureUiPrereqs(root, { pypiMirror: 'cn' }, {
        env: ENV,
        fetchImpl: async () => { calls += 1; throw new Error('connect ETIMEDOUT'); },
      });
      assert.equal(r.ok, false, 'fetch 抛错应 ok:false');
      assert.equal(calls, 1, '首个失败后应停止');
      assert.equal(r.downloaded, 0, 'downloaded 应为 0');
      assert.ok(Array.isArray(r.missing) && r.missing.length === mod.PREREQS.length, 'missing 应为剩余全部条目');
      for (const kw of ['补齐', '失败', '下载源']) {
        assert.ok(String(r.message).includes(kw), `失败消息应含「${kw}」：${r.message}`);
      }
      assert.ok(!String(r.message).includes('ETIMEDOUT'), `失败消息不应外泄英文堆栈：${r.message}`);
      assert.ok(!String(r.message).includes(root), `失败消息不应外泄路径：${r.message}`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* T4 启动无窗口（pythonw）                                            */
/* ------------------------------------------------------------------ */
test('T4 启动无窗口：resolveUiSpawnCmd win32 同目录有 pythonw.exe 才换用；非 win/缺 pythonw/非 python 原样；源码用 fd 重定向', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.equal(typeof mod.resolveUiSpawnCmd, 'function', '应命名导出 resolveUiSpawnCmd');
  const dir = tmp('t4');
  const py = path.join(dir, 'python.exe');
  const pyw = path.join(dir, 'pythonw.exe');
  writeFile(py, 'PY');
  writeFile(pyw, 'PYW');
  assert.equal(mod.resolveUiSpawnCmd(py, 'win32'), pyw, 'win32 且同目录有 pythonw.exe 应返回 pythonw.exe');
  assert.equal(mod.resolveUiSpawnCmd(py, 'linux'), py, '非 win 应原样返回');
  assert.equal(mod.resolveUiSpawnCmd(path.join(dir, 'py.exe'), 'win32'), path.join(dir, 'py.exe'), '非 python.exe 应原样返回');

  const dir2 = tmp('t4-nopyw');
  const py2 = path.join(dir2, 'python.exe');
  writeFile(py2, 'PY');
  assert.equal(mod.resolveUiSpawnCmd(py2, 'win32'), py2, 'win32 但同目录没有 pythonw.exe 应原样返回');

  const src = readText(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.match(src, /function\s+defaultSpawnDetached/, '应有 defaultSpawnDetached');
  assert.ok(src.includes("['ignore', fd, fd]"), "defaultSpawnDetached 应在 o.logFile 时用 stdio: ['ignore', fd, fd]");
  assert.ok(src.includes('resolveUiSpawnCmd(cmd, process.platform)'), 'defaultSpawnDetached 应经 resolveUiSpawnCmd 解析命令');
  assert.ok(src.includes('detached: true') && src.includes('windowsHide: true'), '应保留 detached + windowsHide');
  assert.ok(src.includes('o.logFile') && src.includes('openSync(') && src.includes('closeSync('), '应支持 o.logFile 的 open/close fd 重定向');
});

/* ------------------------------------------------------------------ */
/* T5 openApplioUi 日志透传                                            */
/* ------------------------------------------------------------------ */
test('T5 openApplioUi 日志透传：opts.logFile 进入 spawnDetached 的 o.logFile；成功返回 ok 且既有参数/cwd/env 不回归', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  await withoutPyOverride(async () => {
    const root = tmp('t5');
    writeFile(pyPathOf(root), 'PY');
    writeFile(path.join(root, 'Applio', 'app.py'), '# fake app');
    const logFile = path.join(tmp('t5-log'), 'applio-ui.log');
    const spawnCalls = [];
    const deps = {
      run: async () => '',
      spawnDetached: (cmd, args, o) => { spawnCalls.push({ cmd: String(cmd), args: args.map(String), o }); return { pid: 123, onExit() {} }; },
      fetchProbe: async () => ({ status: 200 }),
      pickPort: async () => 6999,
      sleep: async () => {},
    };
    const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps, logFile });
    assert.equal(r.ok, true, `应成功：${JSON.stringify(r)}`);
    assert.equal(spawnCalls.length, 1, '应 spawn 一次');
    assert.equal(spawnCalls[0].o.logFile, logFile, 'spawnDetached 的 opts 应带 logFile');
    assert.deepEqual(spawnCalls[0].args, ['app.py', '--port', '6999', '--server-name', '127.0.0.1'], 'spawn 参数应不回归');
    assert.equal(spawnCalls[0].o.cwd, path.join(root, 'Applio'), 'cwd 应为 <root>/Applio');
    assert.equal(spawnCalls[0].o.env.PYTHONIOENCODING, 'utf-8');
    assert.equal(spawnCalls[0].o.env.PYTHONUTF8, '0', 'S26：显式关掉 UTF-8 模式（否则 sounddevice 解码 ASIO 设备名失败）');
    assert.equal(r.logTail, '', '成功返回 logTail 应为空串');
  });
});

/* ------------------------------------------------------------------ */
/* T6 超时/提前退出：杀进程树 + logTail                                 */
/* ------------------------------------------------------------------ */
test('T6 超时/提前退出：killTree(pid) 被调用、message 含「超时」/「启动失败」、返回 logTail 含预写日志行', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  await withoutPyOverride(async () => {
    const mkRoot = (tag) => {
      const root = tmp(tag);
      writeFile(pyPathOf(root), 'PY');
      writeFile(path.join(root, 'Applio', 'app.py'), '# fake app');
      return root;
    };
    const LOG_LINES = [
      '[10:00:00] Applio booting',
      '[10:00:01] downloading prerequisites',
      '[10:00:02] still starting',
    ];

    // 超时
    {
      const root = mkRoot('t6-timeout');
      const logFile = path.join(tmp('t6-log'), 'applio-ui.log');
      writeFile(logFile, LOG_LINES.join('\n') + '\n');
      const kills = [];
      const deps = {
        run: async () => '',
        spawnDetached: () => ({ pid: 4321, onExit() {} }),
        fetchProbe: async () => { throw new Error('down'); },
        pickPort: async () => 6999,
        sleep: async () => {},
        pollTimeoutMs: 0,
        killTree: (pid) => kills.push(pid),
      };
      const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps, logFile });
      assert.equal(r.ok, false, '超时应 ok:false');
      assert.match(r.message, /超时/, `超时消息应含「超时」：${r.message}`);
      assert.deepEqual(kills, [4321], `超时应调用 killTree(4321)：${JSON.stringify(kills)}`);
      assert.ok(String(r.logTail).includes('downloading prerequisites'), `logTail 应含预写日志行：${r.logTail}`);
      assert.ok(String(r.logTail).includes('Applio booting'), 'logTail 应含全部预写日志');
    }

    // 提前退出
    {
      const root = mkRoot('t6-exit');
      const logFile = path.join(tmp('t6-log2'), 'applio-ui.log');
      writeFile(logFile, LOG_LINES.join('\n') + '\n');
      let exitCb = null;
      const kills = [];
      const deps = {
        run: async () => '',
        spawnDetached: () => ({ pid: 4322, onExit(cb) { exitCb = cb; } }),
        fetchProbe: async () => { if (exitCb) exitCb(1); throw new Error('down'); },
        pickPort: async () => 6999,
        sleep: async () => {},
        killTree: (pid) => kills.push(pid),
      };
      const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps, logFile });
      assert.equal(r.ok, false, '提前退出应 ok:false');
      assert.match(r.message, /启动失败/, `提前退出消息应含「启动失败」：${r.message}`);
      assert.deepEqual(kills, [4322], `提前退出应调用 killTree(4322)：${JSON.stringify(kills)}`);
      assert.ok(String(r.logTail).includes('still starting'), `logTail 应含预写日志行：${r.logTail}`);
    }

    // 注入 spawnDetached 且未注入 killTree：默认 killTree 不执行（不误杀测试 pid），仍返回 ok:false + logTail
    {
      const root = mkRoot('t6-nokill');
      const logFile = path.join(tmp('t6-log3'), 'applio-ui.log');
      writeFile(logFile, '[10:00:00] only line\n');
      const deps = {
        run: async () => '',
        spawnDetached: () => ({ pid: process.pid, onExit() {} }),
        fetchProbe: async () => { throw new Error('down'); },
        pickPort: async () => 6999,
        sleep: async () => {},
        pollTimeoutMs: 0,
      };
      const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps, logFile });
      assert.equal(r.ok, false, '未注入 killTree 时超时仍应 ok:false');
      assert.ok(String(r.logTail).includes('only line'), '未注入 killTree 时也应返回 logTail');
    }
  });
});

/* ------------------------------------------------------------------ */
/* T7 actions ui:true（无 prefetch）                                    */
/* ------------------------------------------------------------------ */
test('T7 actions ui:true（无 prefetch）：不触发下载；ui.json 带 logFile；uiPoll 返回 logTail（末尾 12 行）', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t7-data');
  const envRoot = tmp('t7-env');
  writeFile(pyPathOf(envRoot), 'PY');
  writeFile(path.join(envRoot, 'Applio', 'app.py'), '# fake app');
  let fetchCalls = 0;
  const spawnCalls = [];
  const fakeApplio = {
    id: 'rvc-applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: async () => ({ ok: true, message: 'ok' }),
  };
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'cn' },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: {
      engines: { 'rvc-applio': fakeApplio },
      uiDeps: {
        run: async () => '',
        spawnDetached: (cmd, args, o) => { spawnCalls.push(o); return { pid: process.pid, onExit() {} }; },
        fetchProbe: async () => ({ status: 200 }),
        pickPort: async () => 7001,
        sleep: async () => {},
        fetch: async () => { fetchCalls += 1; throw new Error('无 prefetch 不应下载'); },
      },
    },
  });

  // 预写 applio-ui.log（15 行 → uiPoll 应只返回末尾 12 行）
  const lines = [];
  for (let i = 0; i < 15; i++) lines.push(`[10:00:${String(i).padStart(2, '0')}] ui-line-${String(i).padStart(2, '0')}`);
  writeFile(path.join(dataDir, 'applio-ui.log'), lines.join('\n') + '\n');

  const started = await actions.install({ ui: true });
  assert.equal(started.ok, true, `ui:true 应 ok：${JSON.stringify(started)}`);
  assert.equal(started.data.started, true);
  assert.equal(started.data.status, 'running');

  const ready = await waitFor(async () => {
    const p = await actions.install({ uiPoll: true });
    return p.ok && p.data && p.data.status === 'ready' ? p.data : null;
  });
  assert.equal(ready.url, 'http://127.0.0.1:7001', `ready url 应正确：${JSON.stringify(ready)}`);
  assert.equal(fetchCalls, 0, `无 prefetch 不应触发 ensureUiPrereqs 下载，实得 ${fetchCalls}`);
  assert.equal(spawnCalls.length, 1, '应启动一次');
  assert.equal(spawnCalls[0].logFile, path.join(dataDir, 'applio-ui.log'), 'spawnDetached 应收到 <dataDir>/applio-ui.log');

  const disk = JSON.parse(readText(path.join(dataDir, 'ui.json')));
  assert.equal(disk.logFile, 'applio-ui.log', 'ui.json 应带 logFile');
  assert.equal(disk.status, 'ready');

  const poll = await actions.install({ uiPoll: true });
  assert.equal(poll.ok, true);
  assert.equal(typeof poll.data.logTail, 'string', 'uiPoll 应返回 logTail 字符串');
  assert.ok(poll.data.logTail.includes('ui-line-14'), `logTail 应含末尾行：${poll.data.logTail}`);
  assert.ok(poll.data.logTail.includes('ui-line-03'), 'logTail 应含倒数第 12 行');
  assert.ok(!poll.data.logTail.includes('ui-line-02'), 'logTail 不应含倒数第 13 行');
  assert.ok(!poll.data.logTail.includes('ui-line-00'), 'logTail 不应含最早行');

  // 新数据目录 uiPoll 无文件 → logTail ''
  const dataDir2 = tmp('t7-data2');
  const actions2 = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir2, SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: { engines: { 'rvc-applio': fakeApplio } },
  });
  const idle = await actions2.install({ uiPoll: true });
  assert.equal(idle.ok, true);
  assert.equal(idle.data.status, 'idle');
  assert.equal(idle.data.logTail, '', '无 applio-ui.log 时 logTail 应为空串');
});

/* ------------------------------------------------------------------ */
/* T8 actions ui:true, prefetch:true                                   */
/* ------------------------------------------------------------------ */
test('T8 actions ui:true, prefetch:true：先补齐再 spawn（顺序断言）、进度进 ui.json；失败不 spawn 且 error 消息含「补齐」「失败」', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const fakeApplio = {
    id: 'rvc-applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: async () => ({ ok: true, message: 'ok' }),
  };

  // 成功：fetch 全部完成后才 spawn
  {
    const dataDir = tmp('t8-data');
    const envRoot = tmp('t8-env');
    writeFile(pyPathOf(envRoot), 'PY');
    writeFile(path.join(envRoot, 'Applio', 'app.py'), '# fake app');
    const events = [];
    const seenMessages = [];
    const uiDeps = {
      run: async () => '',
      spawnDetached: () => { events.push({ type: 'spawn' }); return { pid: process.pid, onExit() {} }; },
      fetchProbe: async () => ({ status: 200 }),
      pickPort: async () => 7002,
      sleep: async () => {},
      fetch: async (dest, urls, opts = {}) => {
        events.push({ type: 'fetch', dest });
        try {
          const cur = JSON.parse(readText(path.join(dataDir, 'ui.json')));
          if (cur && cur.message) seenMessages.push(cur.message);
        } catch { /* 忽略 */ }
        writeFile(dest, 'X');
        opts.onProgress?.(100, 100);
      },
    };
    const actions = mod.createActions({
      config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'cn' },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
      root: EXT,
      deps: { engines: { 'rvc-applio': fakeApplio }, uiDeps },
    });
    const started = await actions.install({ ui: true, prefetch: true });
    assert.equal(started.ok, true, `prefetch 启动应 ok：${JSON.stringify(started)}`);
    assert.equal(started.data.status, 'running');
    const ready = await waitFor(async () => {
      const p = await actions.install({ uiPoll: true });
      return p.ok && p.data && p.data.status === 'ready' ? p.data : null;
    });
    assert.equal(ready.url, 'http://127.0.0.1:7002');
    const fetchEvents = events.filter((e) => e.type === 'fetch');
    const spawnIdx = events.findIndex((e) => e.type === 'spawn');
    assert.ok(spawnIdx >= 0, '应 spawn 一次');
    assert.equal(fetchEvents.length, EXPECTED_PREREQS.length, `应补齐全部缺失预检文件（${EXPECTED_PREREQS.length} 个），实得 ${fetchEvents.length}`);
    assert.ok(events.slice(0, spawnIdx).every((e) => e.type === 'fetch'), 'spawn 前应只有 fetch 事件');
    assert.ok(events.slice(spawnIdx + 1).every((e) => e.type !== 'fetch'), 'spawn 后不应再 fetch');
    assert.ok(seenMessages.some((s) => s.includes('补齐 Applio 启动预检文件')), `ui.json.message 过程中应出现「补齐 Applio 启动预检文件」：${JSON.stringify(seenMessages.slice(0, 3))}`);
    for (const [rel] of EXPECTED_PREREQS) {
      assert.ok(fs.existsSync(path.join(envRoot, 'Applio', rel)), `应落盘 ${rel}`);
    }
  }

  // 失败：fetch 抛错 → ui.json error，消息含「补齐」「失败」，不 spawn
  {
    const dataDir = tmp('t8-fail-data');
    const envRoot = tmp('t8-fail-env');
    writeFile(pyPathOf(envRoot), 'PY');
    writeFile(path.join(envRoot, 'Applio', 'app.py'), '# fake app');
    const spawnCalls = [];
    const uiDeps = {
      run: async () => '',
      spawnDetached: () => { spawnCalls.push(1); return { pid: process.pid, onExit() {} }; },
      fetchProbe: async () => ({ status: 200 }),
      pickPort: async () => 7003,
      sleep: async () => {},
      fetch: async () => { throw new Error('connect ECONNREFUSED'); },
    };
    const actions = mod.createActions({
      config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'cn' },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
      root: EXT,
      deps: { engines: { 'rvc-applio': fakeApplio }, uiDeps },
    });
    const started = await actions.install({ ui: true, prefetch: true });
    assert.equal(started.ok, true, `prefetch 失败场景触发应 ok：${JSON.stringify(started)}`);
    const err = await waitFor(async () => {
      const p = await actions.install({ uiPoll: true });
      return p.ok && p.data && p.data.status === 'error' ? p.data : null;
    });
    assert.equal(err.ok, false, 'error 终态 ok 应为 false');
    for (const kw of ['补齐', '失败']) {
      assert.ok(String(err.message).includes(kw), `失败消息应含「${kw}」：${err.message}`);
    }
    assert.equal(spawnCalls.length, 0, 'prefetch 失败不应 spawn');
  }
});

/* ------------------------------------------------------------------ */
/* T9 页面静态                                                         */
/* ------------------------------------------------------------------ */
test('T9 页面静态：uiLogTail 存在且 hidden；脚本含 prefetch/logTail/uiLogTail/超时与失败处理；既有静态约束全过', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);

  const logTag = html.match(/<pre\b[^>]*id="uiLogTail"[^>]*>/);
  assert.ok(logTag, '应有 <pre id="uiLogTail">');
  assert.ok(/\bhidden\b/.test(logTag[0]), '#uiLogTail 初始应 hidden');
  assert.ok(html.includes('class="uilog"'), '#uiLogTail 应带 uilog 样式类');
  assert.ok(html.includes('.uilog{'), '应有 .uilog 样式');
  assert.ok(html.includes('max-height:160px') && html.includes('overflow:auto'), '.uilog 应限制高度并滚动');
  for (const kw of ['prefetch: true', 'logTail', 'uiLogTail', 'Applio 界面启动超时', '启动失败']) {
    assert.ok(js.includes(kw), `脚本应含「${kw}」`);
  }

  // 既有静态约束：交互控件唯一 id + 单绑定 + data-role 字面量
  const ids = [];
  const roles = new Set();
  const cfgs = new Set();
  const acts = new Set();
  const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
  assert.ok(tags.length >= 18, `交互控件应 ≥18，实得 ${tags.length}`);
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定，实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') cfgs.add(attr(tag, 'data-cfg'));
    if (bind[0] === 'data-act') acts.add(attr(tag, 'data-act'));
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  assert.equal(CONFIG_KEYS.length, 23, 'plugin.json config 应仍 23 键');
  for (const k of cfgs) assert.ok(CONFIG_KEYS.includes(k), `data-cfg="${k}" 不在 23 键内`);
  for (const a of acts) assert.ok(ACTION_IDS.includes(a), `data-act="${a}" 不在九动作内`);
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES 数组');
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有带引号字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }
  for (const r of ['open-ui', 'copy-ui']) assert.ok(rolesMatch[1].includes(`'${r}'`), `ROLES 应含 '${r}'`);

  // 禁串与宿主主题 token
  for (const gone of FORBIDDEN) assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.ok(html.includes('--sc-own-base'), 'page.html 应含 --sc-own-base');
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应把 --dsw-alias-label-primary 映射到 --sc-ink');

  // 关键词保留
  for (const kw of [
    '打开 Applio 界面', 'Applio 界面', '训练音色', 'gradio', '只支持 RVC · Applio',
    '只训练你有权使用的声音（自己或已获明确授权）', '复制界面地址', '训练用引擎自带的图形界面',
  ]) {
    assert.ok(html.includes(kw), `page.html 应含关键词「${kw}」`);
  }
  assert.doesNotThrow(() => new Function(js), '页面脚本应通过 new Function 语法检查');
});

/* ------------------------------------------------------------------ */
/* T10 回归兼容（ui-s13 风格直接调用 openApplioUi）                      */
/* ------------------------------------------------------------------ */
test('T10 回归兼容：直接 openApplioUi（无 logFile、无 prefetch、root 只有 python+app.py 无预检文件）→ 成功且不触发任何 fetch', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  await withoutPyOverride(async () => {
    const root = tmp('t10');
    writeFile(pyPathOf(root), 'PY');
    writeFile(path.join(root, 'Applio', 'app.py'), '# fake app');
    let fetchCalls = 0;
    let runCalls = 0;
    const spawnCalls = [];
    const deps = {
      run: async () => { runCalls += 1; return ''; },
      spawnDetached: (cmd, args, o) => { spawnCalls.push({ cmd: String(cmd), args: args.map(String), o }); return { pid: 123, onExit() {} }; },
      fetchProbe: async () => ({ status: 200 }),
      pickPort: async () => 6999,
      sleep: async () => {},
      fetch: async () => { fetchCalls += 1; throw new Error('openApplioUi 不应下载预检文件'); },
    };
    const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps });
    assert.equal(r.ok, true, `应成功：${JSON.stringify(r)}`);
    assert.equal(fetchCalls, 0, 'openApplioUi 本身不应触发任何 fetch/预检下载');
    assert.equal(runCalls, 1, '应只探测一次 gradio/pypresence');
    assert.equal(spawnCalls.length, 1, '应 spawn 一次');
    assert.equal(spawnCalls[0].o.logFile, undefined, '未传 logFile 时不应带 logFile 键');
    assert.equal(mod.missingPrereqs(root).length, mod.PREREQS.length, 'root 无预检文件应全部缺失（openApplioUi 不补齐）');
  });
});

/* ------------------------------------------------------------------ */
/* T11 回归锁：干净 HEAD worktree build-index --check + ext-contract   */
/* ------------------------------------------------------------------ */
test('T11 回归锁：干净 HEAD worktree 的 build-index --check 绿、ext-contract 12/12 绿', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, `ext-contract 应 12/12 通过：\n${String(ext.stdout || '').slice(-800)}`);
});

/* ------------------------------------------------------------------ */
/* T12 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T12 真机声明 + 无 CRLF：真实弹窗目视/真实联网补齐预检/真实 Applio WebUI 启动未做（替代：T1–T10 离线 mock + 源码走查）；plugins/song-cover 无 crlf', () => {
  // 真实 Windows 桌面目视（pythonw 不弹终端窗口）、真实联网补齐启动预检文件、真实 Applio WebUI（gradio）启动
  // 需宿主运行态、网络与真机环境，本套件不跑真机；替代验证：T1–T10 的静态/单元断言 + 离线 mock + 源码走查（见 report.md §⑦）。
  assert.ok(true, '真实弹窗目视、真实联网补齐启动预检与真实 Applio WebUI 启动未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  const bad = String(eol.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf 文件：\n${bad.join('\n')}`);
});
