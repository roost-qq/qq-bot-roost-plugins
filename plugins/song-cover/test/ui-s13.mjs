#!/usr/bin/env node
/**
 * S13 · 分步安装 / 本机文件复用 / 结构化进度与恢复 / 标签页界面重做 / 训练改走引擎界面测试（T1–T12）
 * ==================================================================================================
 * 跑法：node plugins/song-cover/test/ui-s13.mjs
 *
 * T1–T10 覆盖 S13 新行为；T11/T12 是回归锁（基线本来就绿，改后仍绿）：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 修前必红：把本文件单独放到基线 e7919c9 的独立 worktree（只放新测试）跑，
 *          T1–T10 应红（无 INSTALL_STEP_KEYS/only/onState/local/openApplioUi、
 *          actions-v5 无 step/local/ui/uiPoll/path 导入、pipeline 无 envRoot、
 *          旧面板无标签页/新训练卡/安装步骤/恢复轮询、文档缺 S13），T11/T12 应绿。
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
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s13-${tag}-`));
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

/** 造一个能过 RVC looksLikePth 的假 .pth（>1MB 且首字节 PK）。 */
function fakePth(size = 1024 * 1024 + 16) {
  const b = Buffer.alloc(size);
  b[0] = 0x50; b[1] = 0x4b;
  return b;
}

/** 平台默认的 venv python 路径（与 applio.pythonOf 一致）。 */
function pyPathOf(root) {
  return process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'python.exe')
    : path.join(root, 'env', 'bin', 'python');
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

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's13-snap-'));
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

/** 临时清掉 SONG_COVER_PYTHON（本机门禁可能为 audio-layer 设过），finally 还原。 */
async function withoutPyOverride(fn) {
  const saved = process.env.SONG_COVER_PYTHON;
  delete process.env.SONG_COVER_PYTHON;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = saved;
  }
}

const CFG_OFF = { pypiMirror: 'off', separatorModel: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt' };
const SEP_MODEL = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt';
const SEP_YAML = 'model_bs_roformer_ep_317_sdr_12.9755.yaml';

/* ------------------------------------------------------------------ */
/* T1 分步安装（applio）                                            */
/* ------------------------------------------------------------------ */
test('T1 分步安装（applio）：INSTALL_STEP_KEYS 对齐 6 步；only 只跑所选步骤；deps/prereqs/separator 前置校验；未知步骤拒绝', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;
  assert.deepEqual(mod.INSTALL_STEP_KEYS, ['python', 'applio', 'deps', 'ffmpeg', 'prereqs', 'separator'], 'INSTALL_STEP_KEYS 应为 6 个 key 且顺序固定');
  assert.equal(mod.INSTALL_STEP_KEYS.length, mod.INSTALL_STEPS.length, 'INSTALL_STEP_KEYS 与 INSTALL_STEPS 应对齐');
  assert.equal(mod.INSTALL_STEPS.length, 6, 'INSTALL_STEPS 仍 6 条');
  const weights = mod.INSTALL_STEP_WEIGHTS;
  assert.ok(weights && typeof weights === 'object', '应导出 INSTALL_STEP_WEIGHTS');
  assert.equal(Object.values(weights).reduce((a, b) => a + b, 0), 100, '步骤权重合计 100');

  await withoutPyOverride(async () => {
    // only:['prereqs'] 只下载 PREREQS 5 个文件
    const root = tmp('t1-pre');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake core');
    const fetches = [];
    const runs = [];
    const states = [];
    const fakeRun = async (cmd, args) => { runs.push({ cmd: String(cmd), args: args.map(String) }); return ''; };
    const fakeFetch = async (dest, urls, opts = {}) => {
      fetches.push({ dest, urls, hasPython: Boolean(opts.python), sha256: opts.sha256 || '' });
      writeFile(dest, 'X');
      opts.onProgress?.(100, 100);
    };
    const r = await applio.install(root, CFG_OFF, () => {}, {
      only: ['prereqs'],
      separatorModelsDir: path.join(root, 'sep-out'),
      deps: { run: fakeRun, fetch: fakeFetch, verifySha: () => true },
      onState: (p) => states.push(JSON.parse(JSON.stringify(p))),
    });
    assert.equal(r.ok, true, `分步安装 prereqs 应成功：${JSON.stringify(r)}`);
    assert.equal(fetches.length, mod.PREREQS.length, `只应下载 PREREQS ${mod.PREREQS.length} 个文件，实得 ${fetches.length}`);
    for (const [rel] of mod.PREREQS) {
      const dest = path.join(root, 'Applio', rel);
      assert.ok(fetches.some((f) => f.dest === dest), `应下载 ${rel}`);
      assert.ok(fs.existsSync(dest), `应落盘 ${rel}`);
    }
    assert.equal(runs.length, 0, '不应执行 venv/pip/zipfile 等子进程动作');
    assert.ok(!fs.existsSync(path.join(root, 'sep-out')), '不应下载分离模型');
    assert.ok(!fs.existsSync(path.join(root, 'separator-models')), '不应创建默认分离模型目录');
    const final = states[states.length - 1];
    assert.ok(final && Array.isArray(final.plan), '最终 onState 应带 plan');
    assert.equal(final.percent, 100, '最终 percent 应为 100');
    assert.equal(final.current, null, '最终 current 应为 null');
    assert.equal(final.detail, null, '最终 detail 应为 null');
    assert.equal(final.plan.length, 6, 'plan 应 6 项');
    const byKey = Object.fromEntries(final.plan.map((x) => [x.key, x.status]));
    assert.equal(byKey.prereqs, 'done', 'prereqs 应为 done');
    for (const k of ['python', 'applio', 'deps', 'ffmpeg', 'separator']) {
      assert.equal(byKey[k], 'skipped', `${k} 应为 skipped`);
    }

    // only:['deps'] 缺 python/applio → 请先安装
    const rDeps = await applio.install(tmp('t1-deps'), CFG_OFF, () => {}, {
      only: ['deps'], deps: { run: fakeRun, fetch: fakeFetch },
    });
    assert.equal(rDeps.ok, false, '缺 python/applio 时 deps 应失败');
    assert.match(rDeps.message, /请先安装/, `deps 前置校验提示应含「请先安装」：${rDeps.message}`);

    // only:['prereqs'] 缺 core.py → 请先安装
    const rPre = await applio.install(tmp('t1-nocore'), CFG_OFF, () => {}, {
      only: ['prereqs'], deps: { run: fakeRun, fetch: fakeFetch, verifySha: () => true },
    });
    assert.equal(rPre.ok, false, '缺 core.py 时 prereqs 应失败');
    assert.match(rPre.message, /请先安装/, `prereqs 前置校验提示应含「请先安装」：${rPre.message}`);

    // only:['separator'] 缺 python → 请先安装
    const rootSep = tmp('t1-nopy');
    writeFile(path.join(rootSep, 'Applio', 'core.py'), '# fake core');
    const rSep = await applio.install(rootSep, CFG_OFF, () => {}, {
      only: ['separator'], separatorModelsDir: path.join(rootSep, 'sep'), deps: { run: fakeRun, fetch: fakeFetch },
    });
    assert.equal(rSep.ok, false, '缺 python 时 separator 应失败');
    assert.match(rSep.message, /请先安装/, `separator 前置校验提示应含「请先安装」：${rSep.message}`);

    // 未知步骤
    const rBad = await applio.install(tmp('t1-bad'), CFG_OFF, () => {}, {
      only: ['nope'], deps: { run: fakeRun, fetch: fakeFetch },
    });
    assert.equal(rBad.ok, false, '未知步骤应失败');
    assert.match(rBad.message, /未知/, `未知步骤提示应含「未知」：${rBad.message}`);
  });
});

/* ------------------------------------------------------------------ */
/* T2 结构化进度事件                                                    */
/* ------------------------------------------------------------------ */
test('T2 结构化进度事件：detail 含 label/字节/percent/speedBps；最终 percent 100 且 detail null；进度字符串仍含 6 步/%/MB/s；onState 抛错不影响', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;

  await withoutPyOverride(async () => {
    const root = tmp('t2-root');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake core');
    const states = [];
    const fakeFetch = async (dest, urls, opts = {}) => {
      writeFile(dest, 'X');
      const name = path.basename(dest);
      if (name === 'rmvpe.pt') { opts.onProgress?.(50, 100); opts.onProgress?.(100, 100); }
      else opts.onProgress?.(100, 100);
    };
    const r = await applio.install(root, CFG_OFF, () => {}, {
      only: ['prereqs'],
      separatorModelsDir: path.join(root, 'sep'),
      deps: { run: async () => '', fetch: fakeFetch, verifySha: () => true },
      onState: (p) => states.push(JSON.parse(JSON.stringify(p))),
    });
    assert.equal(r.ok, true, `应成功：${JSON.stringify(r)}`);
    const hit = states.find((s) => s.detail && typeof s.detail === 'object' && String(s.detail.label || '').includes('rmvpe.pt') && s.detail.percent === 50);
    assert.ok(hit, `应收到 rmvpe.pt 50% 的 detail 事件：${JSON.stringify(states.filter((s) => s.detail).slice(0, 5))}`);
    assert.equal(hit.detail.doneBytes, 50, 'doneBytes 应为 50');
    assert.equal(hit.detail.totalBytes, 100, 'totalBytes 应为 100');
    assert.equal(hit.detail.percent, 50, 'detail.percent 应为 50');
    assert.equal(typeof hit.detail.speedBps, 'number', 'speedBps 应为数字');
    assert.ok(Number.isFinite(hit.detail.speedBps) && hit.detail.speedBps >= 0, 'speedBps 应有限且非负');
    const final = states[states.length - 1];
    assert.equal(final.percent, 100, '最终 percent 应为 100');
    assert.equal(final.detail, null, '最终 detail 应为 null');
    assert.equal(final.current, null, '最终 current 应为 null');

    // onState 抛错不影响成功
    const rootThrow = tmp('t2-throw');
    writeFile(path.join(rootThrow, 'Applio', 'core.py'), '# fake core');
    const r2 = await applio.install(rootThrow, CFG_OFF, () => {}, {
      only: ['prereqs'],
      separatorModelsDir: path.join(rootThrow, 'sep'),
      deps: { run: async () => '', fetch: fakeFetch, verifySha: () => true },
      onState: () => { throw new Error('boom'); },
    });
    assert.equal(r2.ok, true, `onState 抛错不应影响安装成功：${JSON.stringify(r2)}`);

    // 完整六步：onProgress 字符串仍含 6 个步骤名、%、MB/s
    const rootFull = tmp('t2-full');
    writeFile(pyPathOf(rootFull), 'PY');
    writeFile(path.join(rootFull, 'Applio', 'core.py'), '# fake core');
    const notes = [];
    const r3 = await applio.install(rootFull, CFG_OFF, (s) => notes.push(String(s)), {
      separatorModelsDir: path.join(rootFull, 'sep-out'),
      deps: { run: async () => '', fetch: fakeFetch, verifySha: () => true },
    });
    assert.equal(r3.ok, true, `完整安装应成功：${JSON.stringify(r3)}`);
    const joined = notes.join('\n');
    for (const name of mod.INSTALL_STEPS) assert.ok(joined.includes(name), `进度字符串应含步骤名「${name}」\n${joined}`);
    assert.ok(joined.includes('%'), '进度字符串应含 %');
    assert.match(joined, /MB\/s/, '进度字符串应含 MB/s');
  });
});

/* ------------------------------------------------------------------ */
/* T3 本机已有文件复用                                                  */
/* ------------------------------------------------------------------ */
test('T3 本机已有文件复用：prereqs 目录校验复用/失败回退；applio 目录或 zip 复用；separator 目录按名复用、缺的仍下载', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;
  const baseNames = mod.PREREQS.map(([rel]) => path.basename(rel));

  await withoutPyOverride(async () => {
    // ① prereqs 目录 5 个同名文件，verifySha true → 0 次 fetch
    {
      const root = tmp('t3-pre');
      writeFile(path.join(root, 'Applio', 'core.py'), '# fake');
      const localDir = tmp('t3-pre-local');
      const contents = new Map();
      baseNames.forEach((n, i) => {
        const rel = i < 2 ? path.join('sub', n) : i < 4 ? path.join('sub', 'deep', n) : path.join('sub', 'deep', 'deeper', n);
        const body = 'LOCAL-' + n;
        writeFile(path.join(localDir, rel), body);
        contents.set(n, body);
      });
      const fetches = [];
      const notes = [];
      const r = await applio.install(root, CFG_OFF, (s) => notes.push(String(s)), {
        only: ['prereqs'],
        local: { prereqs: localDir },
        separatorModelsDir: path.join(root, 'sep'),
        deps: {
          run: async () => '',
          fetch: async (dest) => { fetches.push(dest); writeFile(dest, 'X'); },
          verifySha: () => true,
        },
      });
      assert.equal(r.ok, true, `本机 prereqs 复用应成功：${JSON.stringify(r)}`);
      assert.equal(fetches.length, 0, `复用本机文件时不应 fetch，实得 ${fetches.length}`);
      for (const [rel] of mod.PREREQS) {
        const dest = path.join(root, 'Applio', rel);
        assert.ok(fs.existsSync(dest), `应复制到 ${rel}`);
        assert.equal(readText(dest), contents.get(path.basename(rel)), `复制内容应一致：${rel}`);
      }
      assert.ok(notes.some((n) => n.includes('本机')), `日志应含「本机」：\n${notes.join('\n')}`);
    }

    // ② verifySha false → 回退 fetch（5 次）
    {
      const root = tmp('t3-pre-badsha');
      writeFile(path.join(root, 'Applio', 'core.py'), '# fake');
      const localDir = tmp('t3-pre-local2');
      for (const n of baseNames) writeFile(path.join(localDir, n), 'LOCAL-' + n);
      const fetches = [];
      const r = await applio.install(root, CFG_OFF, () => {}, {
        only: ['prereqs'],
        local: { prereqs: localDir },
        separatorModelsDir: path.join(root, 'sep'),
        deps: {
          run: async () => '',
          fetch: async (dest) => { fetches.push(dest); writeFile(dest, 'X'); },
          verifySha: () => false,
        },
      });
      assert.equal(r.ok, true, `校验失败回退下载应成功：${JSON.stringify(r)}`);
      assert.equal(fetches.length, mod.PREREQS.length, `校验失败应回退下载全部 ${mod.PREREQS.length} 个文件，实得 ${fetches.length}`);
    }

    // ③ local.applio 目录（含 core.py）→ 复制、无下载
    {
      const root = tmp('t3-applio-dir');
      const src = tmp('t3-applio-src');
      writeFile(path.join(src, 'core.py'), '# local core');
      writeFile(path.join(src, 'extra.txt'), 'EXTRA');
      const fetches = [];
      const runs = [];
      const notes = [];
      const r = await applio.install(root, CFG_OFF, (s) => notes.push(String(s)), {
        only: ['applio'],
        local: { applio: src },
        separatorModelsDir: path.join(root, 'sep'),
        deps: {
          run: async (cmd, args) => { runs.push(args.map(String)); return ''; },
          fetch: async (dest) => { fetches.push(dest); writeFile(dest, 'X'); },
        },
      });
      assert.equal(r.ok, true, `本机 Applio 目录复用应成功：${JSON.stringify(r)}`);
      assert.equal(fetches.length, 0, '不应下载 applio.zip');
      assert.equal(runs.length, 0, '不应调用 zipfile 等子进程');
      assert.equal(readText(path.join(root, 'Applio', 'core.py')), '# local core');
      assert.equal(readText(path.join(root, 'Applio', 'extra.txt')), 'EXTRA');
      assert.ok(notes.some((n) => n.includes('本机')), `日志应含「本机」：\n${notes.join('\n')}`);
    }

    // ④ local.applio 为 .zip → zipfile 解压、不 fetch
    {
      const root = tmp('t3-applio-zip');
      const zipFile = path.join(tmp('t3-zip-src'), 'my-applio.zip');
      writeFile(zipFile, 'PK-dummy');
      const fetches = [];
      const runs = [];
      const r = await applio.install(root, CFG_OFF, () => {}, {
        only: ['applio'],
        local: { applio: zipFile },
        separatorModelsDir: path.join(root, 'sep'),
        deps: {
          run: async (cmd, args) => {
            const a = args.map(String);
            runs.push(a);
            if (a.includes('zipfile')) {
              const i = a.indexOf('-e');
              const outDir = a[i + 2];
              writeFile(path.join(outDir, 'Applio-main', 'core.py'), '# unzipped core');
            }
            return '';
          },
          fetch: async (dest) => { fetches.push(dest); writeFile(dest, 'X'); },
        },
      });
      assert.equal(r.ok, true, `本机 Applio zip 复用应成功：${JSON.stringify(r)}`);
      assert.equal(fetches.length, 0, '不应下载 applio.zip');
      assert.equal(runs.length, 1, '应只跑一次 zipfile 解压');
      assert.ok(runs[0].includes('zipfile') && runs[0].includes(zipFile), `应用 zipfile 解压本机 zip：${JSON.stringify(runs[0])}`);
      assert.equal(readText(path.join(root, 'Applio', 'core.py')), '# unzipped core');
    }

    // ⑤ local.separator 目录含 ckpt/yaml → 对应文件复制、不 fetch；缺的仍下载
    {
      const root = tmp('t3-sep');
      writeFile(pyPathOf(root), 'PY');
      const sepDir = path.join(root, 'sep-out');
      const localSep = tmp('t3-sep-local');
      writeFile(path.join(localSep, 'nested', SEP_MODEL), 'LOCAL-CKPT');
      writeFile(path.join(localSep, SEP_YAML), 'yaml: local');
      const fetches = [];
      const notes = [];
      const r = await applio.install(root, CFG_OFF, (s) => notes.push(String(s)), {
        only: ['separator'],
        local: { separator: localSep },
        separatorModelsDir: sepDir,
        deps: {
          run: async () => '',
          fetch: async (dest) => { fetches.push(path.basename(dest)); writeFile(dest, 'DL'); },
          verifySha: () => true,
        },
      });
      assert.equal(r.ok, true, `本机分离模型复用应成功：${JSON.stringify(r)}`);
      assert.equal(readText(path.join(sepDir, SEP_MODEL)), 'LOCAL-CKPT', 'ckpt 应从本机复制');
      assert.equal(readText(path.join(sepDir, SEP_YAML)), 'yaml: local', 'yaml 应从本机复制');
      assert.deepEqual(fetches, ['download_checks.json'], `只应下载缺失的 download_checks.json，实得 ${fetches.join(',')}`);
      assert.ok(fs.existsSync(path.join(sepDir, 'download_checks.json')), '缺失文件应被下载落盘');
      assert.ok(notes.some((n) => n.includes('本机')), `日志应含「本机」：\n${notes.join('\n')}`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* T4 actions-v5 install 动作（注入 fake engine）                       */
/* ------------------------------------------------------------------ */
test('T4 actions-v5 install 动作：step/local/onState 合并与终态、运行中提示、无文件 idle、未知步骤/非 applio 拒绝、旧格式原样返回', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  assert.equal(typeof mod.createActions, 'function');
  const KEYS = ['python', 'applio', 'deps', 'ffmpeg', 'prereqs', 'separator'];
  const mkFake = ({ hold = false } = {}) => {
    const calls = [];
    let release = null;
    const engine = {
      id: 'applio', engine: 'rvc',
      voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
      install: (root, cfg, onProgress, opts) => {
        calls.push({ root, cfg, opts });
        onProgress?.('▶ 测试日志');
        if (opts && typeof opts.onState === 'function') {
          opts.onState({
            plan: KEYS.map((k) => ({ key: k, label: k, status: k === 'prereqs' ? 'running' : 'skipped' })),
            current: { key: 'prereqs', label: 'prereqs' },
            percent: 30,
            detail: { label: 'x', doneBytes: 1, totalBytes: 2, percent: 50, speedBps: 10, indeterminate: false },
          });
        }
        if (hold) return new Promise((res) => { release = () => res({ ok: true, message: '装好了' }); });
        return Promise.resolve({ ok: true, message: '装好了' });
      },
    };
    return { engine, calls, release: () => { if (release) release(); } };
  };
  const mkActions = (fake, tag, extra = {}) => {
    const dataDir = tmp(`t4-${tag}`);
    const envRoot = tmp(`t4-env-${tag}`);
    const actions = mod.createActions({
      config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, ...(extra.config || {}) },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir, PATH: '', ...(extra.env || {}) },
      root: EXT,
      deps: { engines: { 'applio': fake.engine, ...(extra.engines || {}) } },
    });
    return { actions, dataDir, envRoot };
  };

  // a) 分步安装 step:'prereqs'
  {
    const fake = mkFake();
    const { actions, dataDir } = mkActions(fake, 'step');
    const s = await actions.install({ confirm: true, step: 'prereqs' });
    assert.equal(s.ok, true, `触发分步安装应 ok：${JSON.stringify(s)}`);
    assert.equal(s.data.started, true, 'started 应为 true');
    const done = await waitFor(async () => {
      const p = await actions.install({ poll: true });
      return p.ok && p.data && p.data.status === 'done' ? p.data : null;
    });
    assert.equal(done.status, 'done', '终态 status 应为 done');
    assert.equal(done.ok, true, '终态 ok 应为 true');
    assert.equal(done.mode, 'step', 'mode 应为 step');
    assert.equal(done.step, 'prereqs', 'step 应为 prereqs');
    assert.equal(done.percent, 100, '终态 percent 应为 100');
    assert.equal(done.detail, null, '终态 detail 应为 null');
    assert.equal(done.current, null, '终态 current 应为 null');
    assert.ok(Array.isArray(done.plan) && done.plan.length === 6, `plan 应 6 项：${JSON.stringify(done.plan)}`);
    for (const it of done.plan) {
      if (it.key !== 'prereqs') assert.equal(it.status, 'skipped', `非选中步骤 ${it.key} 应为 skipped`);
    }
    assert.ok(Array.isArray(done.steps) && done.steps.includes('▶ 测试日志'), `steps 应含进度日志：${JSON.stringify(done.steps)}`);
    assert.equal(fake.calls.length, 1, 'fakeEngine.install 应被调一次');
    assert.deepEqual(fake.calls[0].opts.only, ['prereqs'], 'opts.only 应为 ["prereqs"]');
    assert.equal(typeof fake.calls[0].opts.onState, 'function', 'opts.onState 应为函数');
    assert.equal(fake.calls[0].opts.separatorModelsDir, path.join(dataDir, 'separator-models'), '应传 separatorModelsDir');
    const disk = JSON.parse(readText(path.join(dataDir, 'install.json')));
    assert.equal(disk.status, 'done', 'install.json 应落盘 done');
    assert.equal(disk.mode, 'step');
  }

  // b) local 清洗：{applio:' /x ', prereqs:''} → opts.local {applio:'/x'}，mode all，step null
  {
    const fake = mkFake();
    const { actions } = mkActions(fake, 'local');
    const s = await actions.install({ confirm: true, local: { applio: ' /x ', prereqs: '' } });
    assert.equal(s.ok, true, `触发应 ok：${JSON.stringify(s)}`);
    const done = await waitFor(async () => {
      const p = await actions.install({ poll: true });
      return p.ok && p.data && p.data.status === 'done' ? p.data : null;
    });
    assert.equal(done.mode, 'all', 'mode 应为 all');
    assert.equal(done.step, null, 'step 应为 null');
    assert.equal(fake.calls[0].opts.only, undefined, '全量安装 opts.only 应为 undefined');
    assert.deepEqual(fake.calls[0].opts.local, { applio: '/x' }, 'opts.local 应只保留非空字符串并 trim');
  }

  // c) 运行中再次 confirm → 已在后台进行中
  {
    const fake = mkFake({ hold: true });
    const { actions } = mkActions(fake, 'hold');
    const first = await actions.install({ confirm: true });
    assert.equal(first.ok, true);
    const again = await actions.install({ confirm: true });
    assert.equal(again.ok, true, `运行中再次触发应 ok：${JSON.stringify(again)}`);
    assert.equal(again.data.started, true, 'started 应为 true');
    assert.match(again.data.message, /已在后台/, `应提示已在后台进行中：${again.data.message}`);
    fake.release();
    await waitFor(async () => {
      const p = await actions.install({ poll: true });
      return p.ok && p.data && p.data.status === 'done';
    });
  }

  // d) 无文件 poll → idle 形状
  {
    const fake = mkFake();
    const { actions } = mkActions(fake, 'idle');
    const p = await actions.install({ poll: true });
    assert.equal(p.ok, true);
    assert.equal(p.data.status, 'idle', '无文件应返回 idle');
    assert.deepEqual(p.data.plan, [], 'idle plan 应为空数组');
    assert.deepEqual(p.data.steps, [], 'idle steps 应为空数组');
    assert.equal(p.data.percent, 0, 'idle percent 应为 0');
  }

  // e) 未知步骤
  {
    const fake = mkFake();
    const { actions } = mkActions(fake, 'badstep');
    const r = await actions.install({ confirm: true, step: 'nope' });
    assert.equal(r.ok, false, '未知步骤应 ok:false');
    assert.match(r.message, /未知/, `未知步骤提示应含「未知」：${r.message}`);
  }

  // f) 非 applio 引擎带 step（S30 起唯一非 applio 引擎是云端：直接提示不需要本地安装，不启动安装）
  {
    const fakeCloud = { id: 'cloud', engine: 'cloud', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }), install: async () => ({ ok: true, message: 'ok' }) };
    const fake = mkFake();
    const { actions } = mkActions(fake, 'cloud', { config: { engine: 'cloud' }, engines: { cloud: fakeCloud } });
    const r = await actions.install({ confirm: true, step: 'prereqs' });
    assert.equal(r.ok, true, `云端 install 应直接返回提示：${JSON.stringify(r)}`);
    assert.equal(r.data.started, false, '云端不应启动本地安装');
    assert.match(r.data.message, /云端引擎不需要本地安装/, `云端应提示不需要本地安装：${r.data.message}`);
  }

  // g) 旧格式兼容：原样返回
  {
    const fake = mkFake();
    const { actions, dataDir } = mkActions(fake, 'legacy');
    const legacy = { status: 'running', steps: ['▶ 旧日志'], startedAt: 1, message: '旧' };
    fs.writeFileSync(path.join(dataDir, 'install.json'), JSON.stringify(legacy));
    const p = await actions.install({ poll: true });
    assert.equal(p.ok, true);
    assert.deepEqual(p.data, legacy, '旧格式 install.json 应原样返回');
  }
});

/* ------------------------------------------------------------------ */
/* T5 voices import 本机路径                                            */
/* ------------------------------------------------------------------ */
test('T5 voices import 本机路径：绝对路径导入落位并列出；相对路径/不存在/目录/空文件报中文错', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t5-data');
  const envRoot = tmp('t5-env');
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, PATH: '', SONG_COVER_PYTHON: '' },
    root: EXT,
  });
  const srcDir = tmp('t5-src');
  const good = path.join(srcDir, 'local-voice.pth');
  fs.writeFileSync(good, fakePth());

  const r = await actions.voices({ op: 'import', path: good });
  assert.equal(r.ok, true, `本机路径导入应成功：${JSON.stringify(r)}`);
  assert.ok(fs.existsSync(path.join(envRoot, 'models', 'local-voice.pth')), '应落到 <envRoot>/models/local-voice.pth');
  const list = await actions.voices({ op: 'list' });
  assert.equal(list.ok, true);
  assert.ok(Array.isArray(list.data) && list.data.some((v) => v.id === 'local-voice'), `list 应含 local-voice：${JSON.stringify(list.data)}`);

  const rel = await actions.voices({ op: 'import', path: 'relative/x.pth' });
  assert.equal(rel.ok, false, '相对路径应失败');
  assert.match(rel.message, /绝对路径/, `应提示绝对路径：${rel.message}`);

  const missing = await actions.voices({ op: 'import', path: path.join(srcDir, 'nope.pth') });
  assert.equal(missing.ok, false, '不存在应失败');
  assert.match(missing.message, /不存在|不是文件/, `应提示不存在/不是文件：${missing.message}`);

  const dirRes = await actions.voices({ op: 'import', path: srcDir });
  assert.equal(dirRes.ok, false, '目录应失败');
  assert.match(dirRes.message, /不存在|不是文件/, `目录应提示不存在/不是文件：${dirRes.message}`);

  const empty = path.join(srcDir, 'empty.pth');
  fs.writeFileSync(empty, '');
  const emptyRes = await actions.voices({ op: 'import', path: empty });
  assert.equal(emptyRes.ok, false, '空文件应失败');
  assert.match(emptyRes.message, /空的/, `空文件应提示空的：${emptyRes.message}`);
});

/* ------------------------------------------------------------------ */
/* T6 openApplioUi（applio 导出）                                   */
/* ------------------------------------------------------------------ */
test('T6 openApplioUi：成功启动（spawn 参数/cwd/端口/轮询）；gradio 探测失败补装（cn 镜像）；缺件/提前退出/超时', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  assert.equal(typeof mod.openApplioUi, 'function', 'applio.mjs 应命名导出 openApplioUi');
  const ENV = { PATH: '', SONG_COVER_PYTHON: '' };
  const mkRoot = ({ py = true, app = true } = {}) => {
    const root = tmp('t6-root');
    if (py) writeFile(pyPathOf(root), 'PY');
    if (app) writeFile(path.join(root, 'Applio', 'app.py'), '# fake app');
    return root;
  };

  // 成功：前两次探针抛错，第三次 200
  {
    const root = mkRoot();
    const runCalls = [];
    const spawnCalls = [];
    let probes = 0;
    const deps = {
      run: async (cmd, args, o) => { runCalls.push({ cmd: String(cmd), args: args.map(String), o }); return ''; },
      spawnDetached: (cmd, args, o) => { spawnCalls.push({ cmd: String(cmd), args: args.map(String), o }); return { pid: 123, onExit() {} }; },
      fetchProbe: async (url) => { probes += 1; if (probes < 3) throw new Error('not ready'); return { status: 200 }; },
      pickPort: async () => 6999,
      sleep: async () => {},
    };
    const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps });
    assert.equal(r.ok, true, `应成功：${JSON.stringify(r)}`);
    assert.equal(r.url, 'http://127.0.0.1:6999', 'url 应为 http://127.0.0.1:6999');
    assert.equal(r.port, 6999, 'port 应为 6999');
    assert.equal(r.pid, 123, 'pid 应为 123');
    assert.equal(spawnCalls.length, 1, '应 spawn 一次');
    assert.deepEqual(spawnCalls[0].args, ['app.py', '--port', '6999', '--server-name', '127.0.0.1'], 'spawn 参数应精确');
    assert.equal(spawnCalls[0].o.cwd, path.join(root, 'Applio'), 'cwd 应为 <root>/Applio');
    assert.equal(spawnCalls[0].o.env.PYTHONIOENCODING, 'utf-8');
    assert.equal(spawnCalls[0].o.env.PYTHONUTF8, '0', 'S26：显式关掉 UTF-8 模式（否则 sounddevice 解码 ASIO 设备名失败）');
    assert.equal(runCalls.length, 1, 'gradio 探测成功时不应补装');
    assert.ok(runCalls[0].args.includes('-c') && runCalls[0].args.some((a) => a.includes('gradio') && a.includes('pypresence')), '应先探测 import gradio, pypresence');
    assert.equal(probes, 3, '前两次失败后第三次成功');
  }

  // gradio 探测失败 → 补装（cn 带 -i 镜像）后再 spawn；非 cn 不带 -i
  {
    const root = mkRoot();
    const runCalls = [];
    const progress = [];
    const deps = {
      run: async (cmd, args, o) => {
        const a = args.map(String);
        runCalls.push({ args: a, o });
        if (a.includes('-c')) throw new Error('No module named gradio');
        return '';
      },
      spawnDetached: () => ({ pid: 55, onExit() {} }),
      fetchProbe: async () => ({ status: 200 }),
      pickPort: async () => 6999,
      sleep: async () => {},
    };
    const r = await mod.openApplioUi(root, { ...CFG_OFF, pypiMirror: 'cn' }, { env: ENV, deps, onProgress: (s) => progress.push(String(s)) });
    assert.equal(r.ok, true, `补装 gradio 后应成功：${JSON.stringify(r)}`);
    assert.equal(runCalls.length, 2, '应探测一次 + pip 安装一次');
    const pip = runCalls[1].args;
    assert.deepEqual(pip.slice(0, 5), ['-m', 'pip', 'install', 'gradio==6.20.0', 'pypresence==4.6.2'], `pip 参数前缀应精确：${pip.join(' ')}`);
    assert.ok(pip.includes('-i') && pip.some((a) => a.includes('mirrors.aliyun.com')), `cn 镜像应带 -i mirrors.aliyun.com：${pip.join(' ')}`);
    assert.ok(progress.some((s) => s.includes('gradio')), `onProgress 应提示安装界面依赖：${JSON.stringify(progress)}`);

    const runCalls2 = [];
    const r2 = await mod.openApplioUi(root, { ...CFG_OFF, pypiMirror: 'off' }, {
      env: ENV,
      deps: {
        ...deps,
        run: async (cmd, args) => { runCalls2.push(args.map(String)); if (args.includes('-c')) throw new Error('x'); return ''; },
      },
    });
    assert.equal(r2.ok, true);
    assert.ok(!runCalls2[1].includes('-i'), `非 cn 不应带 -i：${runCalls2[1].join(' ')}`);
  }

  // 缺 app.py / 缺 python
  {
    const r1 = await mod.openApplioUi(mkRoot({ py: false, app: true }), CFG_OFF, { env: ENV, deps: {} });
    assert.equal(r1.ok, false, '缺 python 应失败');
    assert.match(r1.message, /请先点/, `缺 python 应提示请先点一键安装：${r1.message}`);
    const r2 = await mod.openApplioUi(mkRoot({ py: true, app: false }), CFG_OFF, { env: ENV, deps: {} });
    assert.equal(r2.ok, false, '缺 app.py 应失败');
    assert.match(r2.message, /请先点/, `缺 app.py 应提示请先点一键安装：${r2.message}`);
  }

  // 提前退出
  {
    const root = mkRoot();
    let exitCb = null;
    const deps = {
      run: async () => '',
      spawnDetached: () => ({ pid: 7, onExit(cb) { exitCb = cb; } }),
      fetchProbe: async () => { if (exitCb) exitCb(1); throw new Error('down'); },
      pickPort: async () => 6999,
      sleep: async () => {},
    };
    const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps });
    assert.equal(r.ok, false, '提前退出应失败');
    assert.match(r.message, /启动失败/, `提前退出应提示启动失败：${r.message}`);
  }

  // 超时
  {
    const root = mkRoot();
    const deps = {
      run: async () => '',
      spawnDetached: () => ({ pid: 8, onExit() {} }),
      fetchProbe: async () => { throw new Error('down'); },
      pickPort: async () => 6999,
      sleep: async () => {},
      pollTimeoutMs: 0,
    };
    const r = await mod.openApplioUi(root, CFG_OFF, { env: ENV, deps });
    assert.equal(r.ok, false, '超时应失败');
    assert.match(r.message, /超时/, `超时应提示超时：${r.message}`);
  }
});

/* ------------------------------------------------------------------ */
/* T7 actions-v5 ui 启动与轮询                                          */
/* ------------------------------------------------------------------ */
test('T7 actions-v5 ui 启动与轮询：ui:true→running→ready 写 ui.json 并可在运行中复用；非 applio 拒绝；uiPoll 无文件 idle', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t7-data');
  const envRoot = tmp('t7-env');
  writeFile(pyPathOf(envRoot), 'PY');
  writeFile(path.join(envRoot, 'Applio', 'app.py'), '# fake app');
  const fakeApplio = {
    id: 'applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: async () => ({ ok: true, message: 'ok' }),
  };
  const env = { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' };
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
    secrets: {},
    env,
    root: EXT,
    deps: {
      engines: { 'applio': fakeApplio },
      uiDeps: {
        run: async () => '',
        spawnDetached: () => ({ pid: process.pid, onExit() {} }),
        fetchProbe: async () => ({ status: 200 }),
        pickPort: async () => 7001,
        sleep: async () => {},
      },
    },
  });

  // uiPoll 无文件 → idle
  const idle = await actions.install({ uiPoll: true });
  assert.equal(idle.ok, true, `uiPoll 无文件应 ok：${JSON.stringify(idle)}`);
  assert.equal(idle.data.status, 'idle', 'uiPoll 无文件应 idle');
  assert.equal(idle.data.url, '', 'uiPoll 无文件 url 应为空串');

  // 启动
  const started = await actions.install({ ui: true });
  assert.equal(started.ok, true, `ui:true 应 ok：${JSON.stringify(started)}`);
  assert.equal(started.data.started, true, 'started 应为 true');
  assert.equal(started.data.status, 'running', '首次触发应返回 running');

  const ready = await waitFor(async () => {
    const p = await actions.install({ uiPoll: true });
    return p.ok && p.data && p.data.status === 'ready' ? p.data : null;
  });
  assert.equal(ready.url, 'http://127.0.0.1:7001', `ready url 应为 http://127.0.0.1:7001：${JSON.stringify(ready)}`);
  assert.equal(ready.pid, process.pid, 'ready 应带 pid');
  const disk = JSON.parse(readText(path.join(dataDir, 'ui.json')));
  assert.equal(disk.status, 'ready', 'ui.json 应落盘 ready');
  assert.equal(disk.url, 'http://127.0.0.1:7001', 'ui.json url 应正确');
  assert.equal(disk.ok, true, 'ui.json ok 应为 true');

  // pid 存活时再次 ui:true → 已在运行
  const again = await actions.install({ ui: true });
  assert.equal(again.ok, true, `再次 ui:true 应 ok：${JSON.stringify(again)}`);
  assert.equal(again.data.status, 'ready', '已在运行应返回 ready');
  assert.match(again.data.message, /已在运行/, `应提示已在运行：${again.data.message}`);

  // 非 applio 引擎 → 只有 Applio 支持（S30 起唯一非 applio 引擎是云端）
  const fakeCloud = { id: 'cloud', engine: 'cloud', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }), install: async () => ({ ok: true, message: 'ok' }) };
  const cloudActions = mod.createActions({
    config: { engine: 'cloud', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: tmp('t7-data2'), SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: { engines: { cloud: fakeCloud } },
  });
  const no = await cloudActions.install({ ui: true });
  assert.equal(no.ok, false, '非 applio 应 ok:false');
  assert.match(no.message, /只有 RVC · Applio/, `非 applio 应提示只有 RVC · Applio：${no.message}`);
});

/* ------------------------------------------------------------------ */
/* T8 面板静态（新布局）                                                */
/* ------------------------------------------------------------------ */
function assertTabsRestored(html, js, tags) {
  const tabKeys = ['engine', 'voices', 'train', 'sound', 'source', 'test', 'tasks'];
  for (const k of tabKeys) {
    const t = tags.find((x) => attr(x, 'id') === `tab-${k}`);
    assert.ok(t, `应有 #tab-${k}`);
    assert.equal(attr(t, 'data-role'), 'panel-tab', `#tab-${k} 应 data-role="panel-tab"`);
    assert.equal(attr(t, 'data-tab'), k, `#tab-${k} 应 data-tab="${k}"`);
  }
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES 数组');
  assert.ok(rolesMatch[1].includes("'panel-tab'"), "ROLES 应含 'panel-tab'");
  assert.match(js, /function\s+showTab\s*\(/, '脚本应有 function showTab');
  for (const k of tabKeys) assert.ok(js.includes(`'${k}'`), `脚本应引用 tab key '${k}'`);
  const panels = [...html.matchAll(/\bdata-panel\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(panels, tabKeys, `data-panel 顺序应为 engine→voices→train→sound→source→test→tasks，实得 ${panels.join(',')}`);
  return rolesMatch;
}

function assertTrainCardAndInputs(html, tags) {
  const cardMatch = html.match(/<section\b[^>]*id="trainCard"[^>]*>[\s\S]*?<\/section>/);
  assert.ok(cardMatch, '应有 <section id="trainCard">');
  assert.match(cardMatch[0], /data-panel="train"/, 'trainCard 应 data-panel="train"');
  const openBtn = tags.find((t) => attr(t, 'id') === 'btn-open-ui');
  assert.ok(openBtn && attr(openBtn, 'data-role') === 'open-ui', '应有 #btn-open-ui（data-role="open-ui"）');
  const copyBtn = tags.find((t) => attr(t, 'id') === 'btn-copy-ui');
  assert.ok(copyBtn && attr(copyBtn, 'data-role') === 'copy-ui', '应有 #btn-copy-ui（data-role="copy-ui"）');
  assert.match(copyBtn, /\bdisabled\b/, '#btn-copy-ui 初始应 disabled');
  for (const id of ['trainTitle', 'trainHint', 'trainEngineHint', 'uiMsg']) assert.ok(html.includes(`id="${id}"`), `应有 #${id}`);
  assert.ok(!/data-act\s*=\s*"train"/.test(html), '不得出现 data-act="train"');
  for (const gone of ['train-preset', 'train-epochs', 'train-consent', 'train-start', 'train-cancel', 'trainBar', 'trainSteps']) {
    assert.ok(!html.includes(gone), `page.html 不应再出现旧训练控件「${gone}」`);
  }
  for (const [id, role] of [['voice-path', 'voice-path'], ['local-applio', 'local-applio'], ['local-prereqs', 'local-prereqs'], ['local-separator', 'local-separator']]) {
    const tag = tags.find((t) => attr(t, 'id') === id);
    assert.ok(tag && attr(tag, 'data-role') === role, `应有 #${id}（data-role="${role}"）`);
  }
  for (const id of ['envRootHint', 'installPercent', 'installDetail', 'installSteps']) assert.ok(html.includes(`id="${id}"`), `应有 #${id}`);
  assert.match(html, /<ol\b[^>]*id="installSteps"/, '#installSteps 应为 ol');
}

function assertControlBindings(html, js, tags, rolesMatch) {
  const ids = [];
  const roles = new Set();
  const cfgs = new Set();
  const acts = new Set();
  const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
  const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
  assert.ok(tags.length >= 18, `交互控件应 ≥18，实得 ${tags.length}`);
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定（data-cfg/data-act/data-role），实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') cfgs.add(attr(tag, 'data-cfg'));
    if (bind[0] === 'data-act') acts.add(attr(tag, 'data-act'));
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  for (const k of cfgs) assert.ok(CONFIG_KEYS.includes(k), `data-cfg="${k}" 不在配置清单里`);
  for (const a of acts) assert.ok(ACTION_IDS.includes(a), `data-act="${a}" 不在九动作里`);
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有带引号字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }
  for (const key of ['engine', 'voices', 'train', 'sound', 'source', 'test', 'tasks']) {
    const seg = html.split(`data-panel="${key}"`)[1]?.split('</section>')[0] || '';
    assert.ok(INTERACTIVE_RE.test(seg), `data-panel="${key}" 块内没有可操作控件`);
    INTERACTIVE_RE.lastIndex = 0;
  }
}

function assertPageKeywords(html) {
  // 关键词保留（S33 起去掉 SVC/WebUI/DDSP/so-vits，保留 Applio 的 RVC/HSVC）
  for (const kw of [
    '服务插件', '一键安装', 'HSVC', 'RVC（v1/v2）', 'Applio 训练产物',
    'GPT-SoVITS', '语音模块', '不能直接', '训练音色',
    '只训练你有权使用的声音（自己或已获明确授权）', '不得用于冒充他人或违法用途', '只支持 RVC · Applio',
    '音色模型从哪来', '复制来源清单', '功能包', '安装位置', 'Applio 界面', 'gradio',
  ]) {
    assert.ok(html.includes(kw), `page.html 应含关键词「${kw}」`);
  }
  for (const gone of ['准备 SVC 环境', 'DDSP-SVC', 'so-vits-svc', 'RVC-WebUI']) {
    assert.ok(!html.includes(gone), `S33 起 page.html 不应再含「${gone}」`);
  }
}

test('T8 面板静态（新布局）：6 标签页/新训练卡/本机路径与安装区/唯一 id 单绑定/主题 token/关键词', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  const rolesMatch = assertTabsRestored(html, js, tags);
  assertTrainCardAndInputs(html, tags);
  assertControlBindings(html, js, tags, rolesMatch);

  // 禁串与宿主主题 token
  for (const gone of ['appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance', 'value="self"', 'localStorage', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary']) {
    assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  }
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应把 --dsw-alias-label-primary 映射到 --sc-ink');
  assertPageKeywords(html);
});

/* ------------------------------------------------------------------ */
/* T9 面板恢复/进度/界面逻辑静态                                        */
/* ------------------------------------------------------------------ */
test('T9 面板逻辑静态：boot/visibility 恢复轮询、renderInstall 旧格式兜底、doInstall/doOpenUi 的 ui 动作', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const boot = js.match(/async function boot\s*\([\s\S]*?\n\s*\}/);
  assert.ok(boot, '应有 async function boot()');
  assert.ok(boot[0].includes('pollInstall('), 'boot() 应调 pollInstall 恢复安装状态');

  const visIdx = js.indexOf("document.addEventListener('visibilitychange'");
  assert.ok(visIdx >= 0, '应有 visibilitychange 监听');
  const vis = js.slice(visIdx);
  const activeBranch = vis.slice(vis.indexOf('if (active)'), vis.indexOf('else'));
  assert.ok(activeBranch.includes('pollInstall('), 'visibilitychange 激活分支应调 pollInstall');
  assert.ok(activeBranch.includes('loadStatus()'), 'visibilitychange 激活分支应调 loadStatus');

  for (const fn of ['function renderInstall', 'function pollInstall', 'function doInstall', 'function doOpenUi']) {
    assert.ok(js.includes(fn), `脚本应有 ${fn}`);
  }
  const di = js.indexOf('async function doInstall');
  const doInstallBlock = js.slice(di, js.indexOf('async function pollInstall', di) > di ? js.indexOf('async function pollInstall', di) : di + 2500);
  assert.match(doInstallBlock, /action\(\s*['"]install['"]\s*,\s*\{[^}]*confirm\s*:\s*true/, "doInstall 应含 action('install', { confirm: true, step ... })");
  assert.match(js, /action\(\s*['"]install['"]\s*,\s*\{[^}]*poll\s*:\s*true/, "应含 action('install', { poll: true })");
  assert.ok(js.includes("action('install', { ui: true })"), "应含 action('install', { ui: true })");
  assert.ok(js.includes("action('install', { uiPoll: true })"), "应含 action('install', { uiPoll: true })");
  assert.match(js, /setInterval\([\s\S]{0,160}?,\s*2000\)/, '安装 running 轮询应为 2000ms setInterval');

  const ri = js.indexOf('function renderInstall');
  const renderBlock = js.slice(ri, js.indexOf('function pollInstall', ri));
  assert.ok(/Array\.isArray/.test(renderBlock), 'renderInstall 应有数组兜底（Array.isArray）');
  assert.ok(/Number\(s\.percent\)/.test(renderBlock), 'renderInstall 应有 Number(s.percent) 兜底');
  assert.ok(/steps\.length/.test(renderBlock), 'renderInstall 应有 steps.length 旧格式兜底');

  const si = js.indexOf('function syncEngineUi');
  const syncBlock = js.slice(si, js.indexOf('function trainEngineOk', si));
  assert.ok(syncBlock.includes('installSteps'), 'syncEngineUi 应控制 #installSteps 显隐');
  assert.ok(syncBlock.includes('btn-install'), 'syncEngineUi 应控制 #btn-install 文案');
  assert.ok(js.includes('window.open'), 'doOpenUi 应用 window.open 预占窗口');
  assert.ok(js.includes("'install-step'"), "脚本应有动态步骤按钮 role 字面量 'install-step'");
});

/* ------------------------------------------------------------------ */
/* T10 文档 / 契约 / 清单                                               */
/* ------------------------------------------------------------------ */
test('T10 文档/契约：README 含 S13 关键词与既有必需字串；CONTRACT 含 S13 追加及关键约定；plugin.json 不变', () => {
  const readme = readText(path.join(EXT, 'README.md'));
  for (const must of [
    '分步', '进度', '恢复', '标签页', '安装位置', '功能包', '本机', 'Applio 界面', 'gradio',
    'test/ui-s13.mjs', 'lib/engines/applio.mjs',
    '训练自己的音色', '只训练你有权使用的声音', 'lib/train.mjs', 'test/train.mjs',
    'scikit-learn', 'f0G40k', 'f0D40k', '只支持 RVC · Applio',
    'DDSP-SVC', 'so-vits-svc', 'GPT-SoVITS', 'lib/envcheck.mjs', 'test/ui-s10.mjs',
  ]) {
    assert.ok(readme.includes(must), `README.md 应含「${must}」`);
  }
  assert.ok(readme.includes('ROOST_DEPS_DIR') || readme.includes('功能包'), 'README 应含 ROOST_DEPS_DIR 或 功能包');
  assert.ok(readme.includes('只跟随') || readme.includes('跟随面板'), 'README 应含「只跟随」或「跟随面板」');
  for (const stale of ['S02 骨架', '占位说明页', '不会真的翻唱']) {
    assert.ok(!readme.includes(stale), `README.md 不应含过时表述「${stale}」`);
  }

  const contract = readText(path.join(LIB, 'CONTRACT.md'));
  assert.ok(contract.includes('## S13 追加'), 'CONTRACT.md 应含「## S13 追加」');
  for (const must of ['INSTALL_STEP_KEYS', 'onState', 'only', 'local', 'openApplioUi', 'ui.json', 'envRoot', 'import']) {
    assert.ok(contract.includes(must), `CONTRACT S13 段应含「${must}」`);
  }
  for (const keep of ['## S09 追加', '## S10 追加', '## S12 追加']) {
    assert.ok(contract.includes(keep), `CONTRACT.md 应保留「${keep}」`);
  }

  const m = JSON.parse(readText(path.join(EXT, 'plugin.json')));
  assert.equal(m.version, '0.9.0', 'S37 发布版 0.9.0');
  assert.deepEqual(m.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write'], 'scopes 仍四项且顺序固定');
  assert.equal((m.ui && m.ui.actions || []).length, 9, 'ui.actions 仍 9 个');
  assert.equal(Object.keys(m.config || {}).length, 24, 'config 仍 24 键（S34 增 ownerOnly）');
});

/* ------------------------------------------------------------------ */
/* T11 回归锁：干净 HEAD worktree build-index --check + ext-contract    */
/* ------------------------------------------------------------------ */
test('T11 回归锁：干净 HEAD worktree 里 build-index --check 绿、ext-contract 绿（各自独立 worktree）', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
});

/* ------------------------------------------------------------------ */
/* T12 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T12 真机声明：真实浏览器目视/真实联网安装/真实 Applio WebUI 启动未做（替代：T1–T9 离线 mock + 源码走查）；插件无 CRLF', () => {
  // 真实浏览器目视、真实联网分步/一键安装、真实 Applio WebUI（gradio）启动需宿主运行态、网络与真机环境，
  // 本套件不跑真机；替代验证：T1–T9 的静态/单元断言 + 离线 mock + 源码走查（见 report.md §⑦）。
  assert.ok(true, '真实浏览器目视、真实联网安装与真实 Applio WebUI 启动未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
});

/* ------------------------------------------------------------------ */
/* T13 安装 Python 版本选择                                             */
/* ------------------------------------------------------------------ */
test('T13 安装 Python 版本选择：parse/isSupported 边界；findSystemPython 只选 3.9–3.12；不兼容已有 venv 自动重建；支持版本跳过', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;
  assert.equal(typeof mod.parsePythonVersion, 'function', '应命名导出 parsePythonVersion');
  assert.equal(typeof mod.isSupportedPython, 'function', '应命名导出 isSupportedPython');
  assert.equal(typeof mod.findSystemPython, 'function', '应命名导出 findSystemPython');

  assert.deepEqual(mod.parsePythonVersion('Python 3.15.0a8'), { major: 3, minor: 15 }, '应解析出 3.15');
  assert.equal(mod.parsePythonVersion(''), null, '空串解析应为 null');
  for (const ok of ['Python 3.12.7', 'Python 3.9.18']) {
    assert.equal(mod.isSupportedPython(ok), true, `${ok} 应受支持`);
  }
  for (const bad of ['Python 3.15.0a8', 'Python 3.13.14', '']) {
    assert.equal(mod.isSupportedPython(bad), false, `${bad || '(空串)'} 不应受支持`);
  }

  // findSystemPython(win32)：py -3.12 抛错、python 返回 3.12.7 → 选 python
  {
    const seen = [];
    const fakeRunner = async (cmd, args) => {
      seen.push({ cmd, args: args.map(String) });
      if (cmd === 'py') throw new Error('no py launcher');
      if (cmd === 'python' && args.includes('--version')) return 'Python 3.12.7';
      return '';
    };
    const picked = await mod.findSystemPython(fakeRunner, 'win32');
    assert.deepEqual(picked, { cmd: 'python', prefix: [] }, `应选中 python：${JSON.stringify(picked)}`);
    assert.ok(seen.some((c) => c.cmd === 'py' && c.args.includes('-3.12') && c.args.includes('--version')), '应先试 py -3.12 --version');
  }
  // 全部 3.15 → null
  {
    const fakeRunner = async () => 'Python 3.15.0a8';
    const none = await mod.findSystemPython(fakeRunner, 'win32');
    assert.equal(none, null, '全部候选都是 3.15 时应返回 null');
  }

  await withoutPyOverride(async () => {
    const savedUv = process.env.SONG_COVER_UV;
    delete process.env.SONG_COVER_UV;
    try {
      // 已有 3.15 坏 venv → 自动重建为 3.12
      {
        const root = tmp('t13-rebuild');
        writeFile(pyPathOf(root), 'PY');
        const notes = [];
        const runs = [];
        const fakeRun = async (cmd, args) => {
          const a = args.map(String);
          runs.push({ cmd: String(cmd), args: a });
          if (a.includes('--version')) {
            if (String(cmd) === pyPathOf(root)) return 'Python 3.15.0a8';
            if (String(cmd) === 'uv') return 'uv 0.13.5';
            return '';
          }
          return '';
        };
        const fakeFetch = async () => { throw new Error('不应联网下载'); };
        const r = await applio.install(root, {}, (s) => notes.push(String(s)), {
          only: ['python'],
          fetchHead: async () => { throw new Error('offline'); },
          deps: { run: fakeRun, fetch: fakeFetch },
        });
        assert.equal(r.ok, true, `重建应成功：${JSON.stringify(r)}`);
        assert.ok(notes.some((n) => n.includes('重建')), `notes 应含「重建」：\n${notes.join('\n')}`);
        const venvCall = runs.find((c) => c.args.includes('venv'));
        assert.ok(venvCall, `应调用 venv：${JSON.stringify(runs)}`);
        assert.ok(venvCall.args.includes('--python') && venvCall.args.includes('3.12'), `venv 参数应含 --python 3.12：${JSON.stringify(venvCall.args)}`);
      }
      // 已存在支持版本 3.12.7 → 跳过、不跑 venv
      {
        const root = tmp('t13-ok');
        writeFile(pyPathOf(root), 'PY');
        const notes = [];
        const runs = [];
        const fakeRun = async (cmd, args) => {
          const a = args.map(String);
          runs.push({ cmd: String(cmd), args: a });
          if (String(cmd) === pyPathOf(root) && a.includes('--version')) return 'Python 3.12.7';
          return '';
        };
        const fakeFetch = async () => { throw new Error('不应联网下载'); };
        const r = await applio.install(root, {}, (s) => notes.push(String(s)), {
          only: ['python'],
          fetchHead: async () => { throw new Error('offline'); },
          deps: { run: fakeRun, fetch: fakeFetch },
        });
        assert.equal(r.ok, true, `跳过应成功：${JSON.stringify(r)}`);
        assert.ok(notes.some((n) => n.includes('已经存在')), `notes 应含「已经存在」：\n${notes.join('\n')}`);
        assert.ok(!runs.some((c) => c.args.includes('venv')), `支持版本不应跑 venv：${JSON.stringify(runs)}`);
      }
    } finally {
      if (savedUv === undefined) delete process.env.SONG_COVER_UV; else process.env.SONG_COVER_UV = savedUv;
    }
  });
});
