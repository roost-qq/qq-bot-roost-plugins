#!/usr/bin/env node
/**
 * S16 · 安装实时日志 / 依赖细粒度进度 / 取消安装 / 下载源切换 / 手动下载指南测试（T1–T15）
 * ==================================================================================
 * 跑法：node plugins/song-cover/test/install-log.mjs
 *
 * T1–T12 覆盖五块新能力（日志写入/轮转/增量读、pip/uv 行解析、deps 细粒度 detail、引擎与 actions 取消、
 * 页面静态：日志控制台/取消按钮/手动指南/下载源/进度展示、下载源切换、旧格式兼容）；
 * T13/T14 是回归锁（干净 HEAD worktree 的 build-index --check + ext-contract 12/12、真机声明与无 CRLF）。
 *
 * 修前必红：把本文件单独放到基线 5c25854 的独立 detached worktree 跑，T1–T12 应红、T13/T14 应绿。
 * 离线 mock：不联网、不起真实子进程；临时目录用 os.tmpdir()；跨平台按 process.platform 造 python 路径。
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
const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s16-${tag}-`));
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
function pyPathOf(root) {
  return process.platform === 'win32'
    ? path.join(root, 'env', 'Scripts', 'python.exe')
    : path.join(root, 'env', 'bin', 'python');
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
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's16-snap-'));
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

/* ------------------------------------------------------------------ */
/* T1 install-log.mjs 写入器                                           */
/* ------------------------------------------------------------------ */
test('T1 写入器：行格式 [HH:MM:SS]、ANSI 清洗、空行跳过、单行截断 500、节流 flush、close 落盘、异常吞掉', async () => {
  const mod = await importFresh(path.join(LIB, 'install-log.mjs'));
  assert.equal(typeof mod.createLogWriter, 'function', '应导出 createLogWriter');
  assert.equal(typeof mod.readLogDelta, 'function', '应导出 readLogDelta');

  const file = path.join(tmp('t1'), 'install.log');
  const fixed = new Date(2026, 11, 26, 9, 5, 7).getTime();
  const writer = mod.createLogWriter({ file, now: () => fixed, flushMs: 60000, flushLines: 3 });
  writer.push('\x1b[32mhello\x1b[0m');
  writer.push('   ');
  writer.push('');
  const longLine = 'x'.repeat(700);
  writer.push(longLine);
  // 3 条非空行 → 达到 flushLines 立即写盘
  writer.push('line3');
  assert.ok(fs.existsSync(file), '达到 flushLines 应立即落盘');
  const text = fs.readFileSync(file, 'utf8');
  const rows = text.split('\n').filter((l) => l.length > 0);
  assert.equal(rows.length, 3, `空行应跳过，只写 3 行：\n${text}`);
  assert.match(rows[0], /^\[\d{2}:\d{2}:\d{2}\] hello$/, `行格式应为 [HH:MM:SS] 文本：${rows[0]}`);
  assert.ok(!text.includes('\x1b'), 'ANSI 转义应被清掉');
  assert.equal(rows[1].slice(11).length, 500, `单行应截断 500 字符，实际 ${rows[1].slice(11).length}`);
  assert.equal(rows[2].slice(11), 'line3');
  const expected = [9, 5, 7].map((n) => String(n).padStart(2, '0')).join(':');
  assert.ok(rows[0].startsWith(`[${expected}]`), `时间戳应为本地时间 ${expected}：${rows[0]}`);

  // 节流：未达 flushLines 且未到 flushMs 不写盘；close 强制落盘
  const file2 = path.join(tmp('t1b'), 'install.log');
  const w2 = mod.createLogWriter({ file: file2, now: () => fixed, flushMs: 60000, flushLines: 8 });
  w2.push('only-one');
  assert.equal(fs.existsSync(file2) ? fs.readFileSync(file2, 'utf8') : '', '', '节流期间不应落盘');
  w2.close();
  assert.match(fs.readFileSync(file2, 'utf8'), /\] only-one\n$/, 'close 应强制 flush 落盘');

  // 写盘异常吞掉（把目录当文件路径）
  const asDir = path.join(tmp('t1c'), 'not-a-file');
  fs.mkdirSync(asDir, { recursive: true });
  const w3 = mod.createLogWriter({ file: asDir, now: () => fixed, flushMs: 1, flushLines: 1 });
  assert.doesNotThrow(() => { w3.push('x'); w3.flush(); w3.close(); }, '写盘异常不应抛出');
});

/* ------------------------------------------------------------------ */
/* T2 轮转                                                             */
/* ------------------------------------------------------------------ */
test('T2 轮转：小 maxBytes 连续 push 后文件不无限增长、保留最后若干行、按行对齐', async () => {
  const mod = await importFresh(path.join(LIB, 'install-log.mjs'));
  const file = path.join(tmp('t2'), 'install.log');
  let t = new Date(2026, 11, 26, 10, 0, 0).getTime();
  const writer = mod.createLogWriter({ file, maxBytes: 200, now: () => { t += 1000; return t; }, flushMs: 1, flushLines: 1 });
  for (let i = 0; i < 30; i++) writer.push(`line-${String(i).padStart(2, '0')}-payload-abcdef`);
  writer.close();
  const text = fs.readFileSync(file, 'utf8');
  const size = fs.statSync(file).size;
  assert.ok(size <= 200, `轮转后文件应不超过 maxBytes 附近（实际 ${size}）`);
  const rows = text.split('\n').filter((l) => l.length > 0);
  assert.ok(rows.length >= 2, `应保留最后若干行：${text}`);
  for (const r of rows) assert.match(r, /^\[\d{2}:\d{2}:\d{2}\] line-\d{2}-payload-abcdef$/, `应按行对齐：${r}`);
  assert.ok(rows[rows.length - 1].includes('line-29'), '最后一行应是最后 push 的内容');
  assert.ok(!rows.some((r) => r.includes('line-00')), '最早的行应已被轮转丢弃');
});

/* ------------------------------------------------------------------ */
/* T3 readLogDelta                                                     */
/* ------------------------------------------------------------------ */
test('T3 readLogDelta：首次返回末尾 N 行 + reset；增量只返完整新行；半行不返；offset>size 重置；文件不存在返回空', async () => {
  const mod = await importFresh(path.join(LIB, 'install-log.mjs'));
  const dir = tmp('t3');
  const file = path.join(dir, 'install.log');
  assert.deepEqual(mod.readLogDelta(file, null), { lines: [], offset: 0, size: 0, reset: true }, '文件不存在应返回空 + reset');

  let body = '';
  for (let i = 0; i < 10; i++) body += `[10:00:0${i}] line-${i}\n`;
  fs.writeFileSync(file, body);
  const size0 = fs.statSync(file).size;

  const first = mod.readLogDelta(file, null, { tailLines: 3 });
  assert.equal(first.reset, true, '首次应 reset:true');
  assert.equal(first.offset, size0, '首次 offset 应等于 size');
  assert.equal(first.size, size0);
  assert.deepEqual(first.lines, ['[10:00:07] line-7', '[10:00:08] line-8', '[10:00:09] line-9'], '应返回最后 3 行（原样含时间戳）');
  assert.equal(mod.readLogDelta(file, undefined, { tailLines: 2 }).lines.length, 2, 'undefined 同 null');
  assert.equal(mod.readLogDelta(file, -1).reset, true, '负数应重置');
  assert.equal(mod.readLogDelta(file, size0 + 99).reset, true, 'offset>size 应重置');
  assert.equal(mod.readLogDelta(file, size0 + 99).offset, size0, '重置 offset 应为 size');

  // 从 0 增量读
  const all = mod.readLogDelta(file, 0);
  assert.equal(all.reset, false, '有效 offset 应 reset:false');
  assert.equal(all.lines.length, 10, '从 0 应读到 10 行');
  assert.equal(all.offset, size0);
  assert.equal(mod.readLogDelta(file, size0).lines.length, 0, 'offset=size 无新增');

  // 追加两条完整行 + 一条半行
  const half = '[10:00:20] half-line';
  fs.appendFileSync(file, '[10:00:10] new-1\n[10:00:11] new-2\n' + half);
  const delta = mod.readLogDelta(file, all.offset);
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.lines, ['[10:00:10] new-1', '[10:00:11] new-2'], '只应返回完整新行，半行不返回');
  const sizeAfter = fs.statSync(file).size;
  assert.equal(delta.size, sizeAfter);
  assert.equal(delta.offset, sizeAfter - Buffer.byteLength(half), 'offset 应停在半行开头');

  // 补上换行后，半行成为完整行
  fs.appendFileSync(file, '\n');
  const delta2 = mod.readLogDelta(file, delta.offset);
  assert.deepEqual(delta2.lines, [half], '半行补换行后应返回');
  assert.equal(delta2.offset, fs.statSync(file).size);

  // 纯半行（无换行）不推进 offset
  fs.appendFileSync(file, 'partial-no-newline');
  const delta3 = mod.readLogDelta(file, delta2.offset);
  assert.deepEqual(delta3.lines, []);
  assert.equal(delta3.offset, delta2.offset, '无完整行时 offset 不推进');

  // UTF-8 容错（含中文与截断的多字节尾巴）
  const uf = path.join(dir, 'utf8.log');
  const buf = Buffer.concat([Buffer.from('[10:00:00] 中文日志\n', 'utf8'), Buffer.from([0xe4, 0xb8])]);
  fs.writeFileSync(uf, buf);
  assert.deepEqual(mod.readLogDelta(uf, 0).lines, ['[10:00:00] 中文日志'], 'UTF-8 应正常解码且不因半字符抛错');
});

/* ------------------------------------------------------------------ */
/* T4 parseInstallLine                                                 */
/* ------------------------------------------------------------------ */
test('T4 parseInstallLine：pip/uv 各类行（Collecting/Downloading kB/MB/GB/Installing/Successfully/Resolved/Downloaded/Prepared/Installed/Resolving）与无法识别返回 null', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  assert.equal(typeof mod.parseInstallLine, 'function', '应命名导出 parseInstallLine');
  const p = mod.parseInstallLine;

  assert.equal(p('Resolving dependencies...').kind, 'resolve');
  assert.deepEqual(p('Resolved 42 packages in 1.2s'), { kind: 'resolve', count: 42 });
  assert.equal(p('Resolved 1 package').count, 1);

  const col = p('Collecting torch==2.7.1...');
  assert.equal(col.kind, 'collect');
  assert.equal(col.pkg, 'torch==2.7.1');

  const d1 = p('Downloading torch-2.7.1-cp312-cp312-win_amd64.whl (2.8 GB)');
  assert.equal(d1.kind, 'download');
  assert.ok(d1.pkg.includes('torch-2.7.1'), `pkg 应含 torch-2.7.1：${d1.pkg}`);
  assert.equal(d1.bytes, Math.round(2.8 * 1024 ** 3), 'GB 应换算为字节');
  const d2 = p('Downloading numpy (12.3 MB)');
  assert.equal(d2.kind, 'download');
  assert.equal(d2.pkg, 'numpy');
  assert.equal(d2.bytes, Math.round(12.3 * 1024 ** 2), 'MB 应换算为字节');
  const d3 = p('Downloading tiny-1.0-py3-none-any.whl (512 kB)');
  assert.equal(d3.bytes, 512 * 1024, 'kB 应换算为字节');
  assert.deepEqual(p('Downloaded 42 packages in 5s'), { kind: 'download', count: 42 });

  assert.equal(p('Installing collected packages: torch, numpy').kind, 'install');
  assert.deepEqual(p('Prepared 42 packages in 3s'), { kind: 'install', count: 42 });
  assert.deepEqual(p('Installed 42 packages in 10s'), { kind: 'install', count: 42 });
  assert.equal(p('Successfully installed torch-2.7.1 audio-separator-0.30.0').kind, 'done');

  // 大小写不敏感
  assert.equal(p('RESOLVING DEPENDENCIES').kind, 'resolve');
  assert.equal(p('successfully installed x').kind, 'done');

  for (const bad of ['hello world', '', '   ', 'error: something', null, undefined]) {
    assert.equal(p(bad), null, `无法识别应返回 null：${String(bad)}`);
  }
});

/* ------------------------------------------------------------------ */
/* T5 deps 步骤细粒度 detail                                            */
/* ------------------------------------------------------------------ */
test('T5 deps 细粒度 detail：phase 解析依赖→下载安装包→安装到环境→完成、current、pkgIndex/pkgTotal、indeterminate、label 仍「依赖包」、onLog 收原始行与 note、onLog 抛错不影响成功', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;
  await withoutPyEnv(async () => {
    const root = tmp('t5');
    writeFile(pyPathOf(root), 'PY');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake');
    const states = [];
    const detailRefs = [];
    const logs = [];
    const fakeRun = async (cmd, args, opts = {}) => {
      const a = args.map(String);
      if (a.includes('--version')) {
        if (String(cmd).toLowerCase().includes('uv')) throw new Error('no uv');
        return 'Python 3.12.7';
      }
      if (a.includes('install') && a.some((x) => x.includes('requirements-engine'))) {
        const emit = (l) => { try { opts.onLine?.(l); } catch { /* 忽略 */ } };
        emit('Resolving dependencies...');
        emit('Resolved 123 packages in 2.1s');
        emit('Downloading torch-2.7.1+cu128 (2.8 GB)');
        emit('Downloading audio-separator-0.30.0 (1.2 MB)');
        emit('Collecting numpy==2.1.0...');
        emit('Installing collected packages...');
        emit('Successfully installed torch-2.7.1');
        return '';
      }
      return '';
    };
    const r = await applio.install(root, { pypiMirror: 'off' }, (s) => logs.push('NOTE:' + s), {
      only: ['deps'],
      deps: { run: fakeRun, fetch: async () => {}, verifySha: () => true },
      onLog: (line) => logs.push('LOG:' + line),
      onState: (p) => {
        if (p && p.detail) detailRefs.push(p.detail);
        states.push(JSON.parse(JSON.stringify(p)));
      },
    });
    assert.equal(r.ok, true, `deps 应成功：${JSON.stringify(r)}`);
    const details = states.filter((s) => s.detail).map((s) => s.detail);
    assert.ok(details.length >= 4, `应捕获多个 detail 事件：${JSON.stringify(details)}`);
    const phases = details.map((d) => d.phase);
    for (const ph of ['解析依赖', '下载安装包', '安装到环境', '完成']) {
      assert.ok(phases.includes(ph), `detail.phase 应覆盖「${ph}」，实际 ${phases.join(',')}`);
    }
    for (const d of details) assert.equal(d.label, '依赖包', 'detail.label 仍应为「依赖包」');
    const parse = details.find((d) => d.phase === '解析依赖');
    assert.equal(parse.indeterminate, true, '解析阶段 indeterminate 应为 true');
    assert.equal(parse.totalBytes, 0, '解析阶段 totalBytes 应为 0');
    assert.equal(typeof parse.percent, 'number');
    const dl = details.find((d) => d.phase === '下载安装包' && d.pkgTotal === 123 && Number(d.pkgIndex) >= 1);
    assert.ok(dl, `下载阶段应带 pkgIndex/pkgTotal：${JSON.stringify(details.filter((d) => d.phase === '下载安装包'))}`);
    assert.equal(dl.indeterminate, true, '下载阶段（totalBytes<=0）indeterminate 应为 true');
    assert.ok(details.some((d) => d.phase === '下载安装包' && typeof d.current === 'string' && d.current.includes('torch-2.7.1')), '下载阶段 current 应含 torch-2.7.1');
    const inst = details.find((d) => d.phase === '安装到环境');
    assert.ok(inst, '应有安装到环境阶段');
    assert.equal(inst.percent, 100, '安装阶段 percent 应视为 100');
    assert.equal(inst.indeterminate, false, '安装阶段 indeterminate 应为 false');
    const done = details.find((d) => d.phase === '完成');
    assert.equal(done.percent, 100, '完成阶段 percent 应为 100');
    assert.equal(new Set(detailRefs).size, detailRefs.length, '每次 emit 的 detail 应是新对象');

    // onLog 收到子进程原始行与 note 摘要行
    assert.ok(logs.some((l) => l.startsWith('LOG:') && l.includes('Resolving dependencies')), `onLog 应收到子进程原始行：${logs.join('\n')}`);
    assert.ok(logs.some((l) => l.startsWith('LOG:') && (l.includes('▶') || l.includes('依赖') || l.includes('下载源'))), `onLog 应收到 note 摘要：${logs.join('\n')}`);

    // onLog 抛错不影响安装成功
    const root2 = tmp('t5-throw');
    writeFile(pyPathOf(root2), 'PY');
    writeFile(path.join(root2, 'Applio', 'core.py'), '# fake');
    const r2 = await applio.install(root2, { pypiMirror: 'off' }, () => {}, {
      only: ['deps'],
      deps: { run: fakeRun, fetch: async () => {}, verifySha: () => true },
      onLog: () => { throw new Error('log boom'); },
    });
    assert.equal(r2.ok, true, `onLog 抛错不应影响安装成功：${JSON.stringify(r2)}`);
  });
});

/* ------------------------------------------------------------------ */
/* T6 取消（引擎）                                                      */
/* ------------------------------------------------------------------ */
test('T6 取消（引擎）：isCancelled 在第一步后变 true → 后续步骤不执行、返回 {ok:false,cancelled:true}；onSpawn 被调用', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;
  await withoutPyEnv(async () => {
    const root = tmp('t6');
    writeFile(pyPathOf(root), 'PY');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake');
    let cancelled = false;
    const calls = [];
    const spawned = [];
    let fetchCalls = 0;
    const fakeRun = async (cmd, args, opts = {}) => {
      const a = args.map(String);
      calls.push(a.join(' '));
      if (a.includes('--version')) {
        if (opts.onSpawn) opts.onSpawn({ pid: 4242 });
        spawned.push(4242);
        cancelled = true;
        return 'Python 3.12.7';
      }
      return '';
    };
    const r = await applio.install(root, { pypiMirror: 'off' }, () => {}, {
      deps: {
        run: fakeRun,
        fetch: async () => { fetchCalls += 1; },
        verifySha: () => true,
      },
      onSpawn: (child) => { if (child && child.pid) spawned.push(child.pid); },
      isCancelled: () => cancelled,
    });
    assert.equal(r.ok, false, '取消应 ok:false');
    assert.equal(r.cancelled, true, '取消应 cancelled:true');
    assert.ok(String(r.message || '').includes('取消'), `取消消息应含「取消」：${r.message}`);
    assert.ok(spawned.includes(4242), `onSpawn 应被调用：${JSON.stringify(spawned)}`);
    assert.equal(calls.length, 1, `取消后后续步骤不应执行：${JSON.stringify(calls)}`);
    assert.equal(fetchCalls, 0, '取消后不应继续下载');

    // 一开始就已取消 → 不执行任何步骤
    const calls2 = [];
    const r2 = await applio.install(tmp('t6b'), { pypiMirror: 'off' }, () => {}, {
      deps: { run: async (cmd, args) => { calls2.push(args.join(' ')); return ''; }, fetch: async () => {} },
      isCancelled: () => true,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.cancelled, true);
    assert.equal(calls2.length, 0, '已取消时不应执行任何子进程');
  });
});

/* ------------------------------------------------------------------ */
/* T7 actions install 写 install.log + poll logFrom                    */
/* ------------------------------------------------------------------ */
test('T7 actions install 写 install.log 且 install.json.steps 保留；poll 带 logFrom 返回 log 增量，不带无 log 键', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t7-data');
  const envRoot = tmp('t7-env');
  const fakeApplio = {
    id: 'applio', engine: 'rvc',
    voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: async (root, cfg, onProgress, opts = {}) => {
      try { opts.onSpawn?.({ pid: 111 }); } catch { /* 忽略 */ }
      try { onProgress?.('▶ 测试步骤'); } catch { /* 忽略 */ }
      try { opts.onLog?.('▶ 测试步骤'); } catch { /* 忽略 */ }
      try { opts.onLog?.('Resolving dependencies...'); } catch { /* 忽略 */ }
      try { opts.onState?.({ detail: { label: '依赖包', doneBytes: 10, totalBytes: 0, percent: 5, speedBps: 0, indeterminate: true, phase: '解析依赖' }, percent: 10 }); } catch { /* 忽略 */ }
      return { ok: true, message: '装好了' };
    },
  };
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, PATH: '' },
    root: EXT,
    deps: { engines: { 'applio': fakeApplio } },
  });

  const started = await actions.install({ confirm: true });
  assert.equal(started.ok, true, `install 应成功触发：${JSON.stringify(started)}`);
  assert.equal(started.data.started, true);
  const done = await waitFor(async () => {
    const p = await actions.install({ poll: true });
    return p.ok && p.data && p.data.status === 'done' ? p.data : null;
  });
  assert.ok(Array.isArray(done.steps) && done.steps.includes('▶ 测试步骤'), `install.json.steps 应保留：${JSON.stringify(done.steps)}`);
  assert.equal(done.logFile, 'install.log', 'install.json 应带 logFile');
  assert.equal(done.pid, 111, 'onSpawn 应把 pid 写入 install.json');

  const logFile = path.join(dataDir, 'install.log');
  assert.ok(fs.existsSync(logFile), '应写入 <dataDir>/install.log');
  const logText = fs.readFileSync(logFile, 'utf8');
  assert.match(logText, /\[\d{2}:\d{2}:\d{2}\] 开始安装：一键安装/, `首行应为开始安装：\n${logText}`);
  assert.ok(logText.includes('Resolving dependencies...'), `日志应含子进程原始行：\n${logText}`);
  assert.ok(logText.includes('▶ 测试步骤'), `日志应含 note 摘要行：\n${logText}`);

  const p1 = await actions.install({ poll: true, logFrom: 0 });
  assert.equal(p1.ok, true);
  assert.ok(p1.data.log && typeof p1.data.log === 'object', '带 logFrom 应返回 log');
  assert.equal(p1.data.log.reset, false, 'logFrom=0 是有效偏移应 reset:false');
  assert.ok(p1.data.log.lines.some((l) => l.includes('开始安装：一键安装')), 'logFrom=0 应返回首行');
  assert.ok(p1.data.log.lines.some((l) => l.includes('Resolving dependencies')), '应返回原始行');
  assert.equal(p1.data.log.size, fs.statSync(logFile).size);
  assert.ok(p1.data.log.offset > 0);

  const p2 = await actions.install({ poll: true, logFrom: p1.data.log.offset });
  assert.equal(p2.ok, true);
  assert.deepEqual(p2.data.log.lines, [], '无新增应返回空 lines');
  assert.equal(p2.data.log.reset, false);

  const p3 = await actions.install({ poll: true });
  assert.equal(p3.ok, true);
  assert.ok(!Object.prototype.hasOwnProperty.call(p3.data, 'log'), '不带 logFrom/log 时响应不应有 log 键（旧形状）');

  const p4 = await actions.install({ poll: true, log: true });
  assert.equal(p4.ok, true);
  assert.ok(p4.data.log && p4.data.log.reset === true, '带 log:true 无 logFrom 应返回末尾 + reset:true');
  assert.ok(p4.data.log.lines.length >= 2);
});

/* ------------------------------------------------------------------ */
/* T8 actions cancel                                                   */
/* ------------------------------------------------------------------ */
test('T8 actions cancel：killTree(4242) 被调用；install.json 变 cancelled/true/含「已取消」；无安装时 cancel 返回 ok:false', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t8-data');
  const envRoot = tmp('t8-env');
  const kills = [];
  let spawned = false;
  const fakeApplio = {
    id: 'applio', engine: 'rvc',
    voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: (root, cfg, onProgress, opts = {}) => new Promise(() => {
      try { opts.onLog?.('working'); } catch { /* 忽略 */ }
      try { opts.onSpawn?.({ pid: 4242 }); } catch { /* 忽略 */ }
      spawned = true;
    }),
  };
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, PATH: '' },
    root: EXT,
    deps: { engines: { 'applio': fakeApplio }, killTree: (pid) => kills.push(pid) },
  });

  // 无安装时 cancel → ok:false
  const none = await actions.install({ cancel: true });
  assert.equal(none.ok, false, '无运行中安装时 cancel 应 ok:false');
  assert.match(none.message || '', /没有正在进行/, `应提示没有正在进行的安装：${none.message}`);

  const started = await actions.install({ confirm: true });
  assert.equal(started.ok, true);
  assert.equal(started.data.started, true);
  await waitFor(() => spawned);

  const c = await actions.install({ cancel: true });
  assert.equal(c.ok, true, `cancel 应 ok：${JSON.stringify(c)}`);
  assert.equal(c.data.cancelled, true, 'cancel 应返回 cancelled:true');
  assert.deepEqual(kills, [4242], `应调用注入的 killTree(4242)：${JSON.stringify(kills)}`);

  const state = await waitFor(() => {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dataDir, 'install.json'), 'utf8'));
      return o && o.status === 'cancelled' ? o : null;
    } catch { return null; }
  });
  assert.equal(state.status, 'cancelled', 'install.json status 应为 cancelled');
  assert.equal(state.cancelled, true, 'cancelled 应为 true');
  assert.equal(state.ok, false, 'ok 应为 false');
  assert.match(String(state.message || ''), /已取消/, `message 应含「已取消」：${state.message}`);
  assert.equal(state.detail, null, 'detail 应为 null');
  assert.equal(state.current, null, 'current 应为 null');
  assert.equal(typeof state.finishedAt, 'number', 'finishedAt 应为数字');

  // 取消后再次 cancel → 无运行中安装
  const again = await actions.install({ cancel: true });
  assert.equal(again.ok, false, '已取消后再 cancel 应 ok:false');
});

/* ------------------------------------------------------------------ */
/* T9 页面静态（日志区 + 取消 + 手动指南）                               */
/* ------------------------------------------------------------------ */
/** S33：校验控件唯一 id / 单一绑定 / data-role 字面量；返回 tags 与 rolesMatch。 */
function checkInstallBindings(html, js) {
  const tags = tagsOf(html);
  const ids = [];
  const roles = new Set();
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES');
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定，实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') assert.ok(CONFIG_KEYS.includes(attr(tag, 'data-cfg')), `data-cfg="${attr(tag, 'data-cfg')}" 不在 23 键内`);
    if (bind[0] === 'data-act') assert.ok(ACTION_IDS.includes(attr(tag, 'data-act')), `data-act="${attr(tag, 'data-act')}" 不在九动作内`);
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有带引号字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }
  for (const r of ['log-copy', 'log-toggle', 'install-cancel', 'copy-manual']) {
    assert.ok(rolesMatch[1].includes(`'${r}'`), `ROLES 应追加 '${r}'`);
  }
  return { tags, rolesMatch };
}

/** S33：手动指南区块（关键词 / 外链安全属性 / 复制按钮）。 */
function checkManualGuide(html, tags) {
  const mg = html.match(/<details\b[^>]*id="manualGuide"[^>]*>[\s\S]*?<\/details>/);
  assert.ok(mg, '应有 <details id="manualGuide">');
  assert.ok(mg[0].includes('网络不好？手动下载 / 离线安装'), 'summary 文案应含「网络不好？手动下载 / 离线安装」');
  for (const kw of [
    'requirements-engine.txt', '--no-index', 'pip download', 'f0G40k.pth', 'f0D40k.pth', 'rmvpe.pt',
    'contentvec', 'hf-mirror.com', 'separator-models', 'SONG_COVER_PYTHON', 'SONG_COVER_FFMPEG', 'Applio',
  ]) {
    assert.ok(html.includes(kw), `page.html 应含关键词「${kw}」`);
  }
  const anchors = [...mg[0].matchAll(/<a\b[^>]*>/gi)].map((x) => x[0]);
  assert.ok(anchors.length >= 6, `手动指南应有多个外链，实际 ${anchors.length}`);
  for (const a of anchors) {
    assert.match(a, /href="https:\/\//, `手动指南外链应 https://：${a}`);
    assert.match(a, /\btarget="_blank"/, `外链应 target="_blank"：${a}`);
    assert.match(a, /\brel="noopener noreferrer"/, `外链应 rel="noopener noreferrer"：${a}`);
  }
  const copyBtns = tagsOf(mg[0]).filter((t) => attr(t, 'data-role') === 'copy-manual');
  assert.ok(copyBtns.length >= 5, `手动指南应有多个复制按钮，实际 ${copyBtns.length}`);
  for (const b of copyBtns) assert.ok(attr(b, 'data-copy'), `复制按钮应有 data-copy：${b}`);
}

test('T9 页面静态：日志区/取消/手动指南控件齐全；唯一 id 单绑定；#cfg-pypiMirror 在 engine 且唯一；指南外链 https+target+rel；关键词/无禁串/15 token；脚本可解析', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  for (const id of ['installLogLive', 'installLogBox', 'btn-log-copy', 'btn-log-toggle', 'btn-install-cancel', 'manualGuide']) {
    assert.ok(html.includes(`id="${id}"`), `页面应有 #${id}`);
  }
  // 保留既有 id
  for (const id of ['installLogs', 'installLogTail', 'installDetail', 'installMsg', 'installSteps', 'btn-copy-error', 'envRootHint']) {
    assert.ok(html.includes(`id="${id}"`), `应保留 #${id}`);
  }
  const { tags } = checkInstallBindings(html, js);
  // 下载源控件：移到 engine 卡片，全页唯一
  const pypiCount = (html.match(/data-cfg="pypiMirror"/g) || []).length;
  assert.equal(pypiCount, 1, `全页应只有一个 data-cfg="pypiMirror"，实际 ${pypiCount}`);
  const engSeg = html.split('data-panel="engine"')[1]?.split('</section>')[0] || '';
  assert.ok(engSeg.includes('data-cfg="pypiMirror"'), '#cfg-pypiMirror 应在 data-panel="engine" 段内');
  assert.ok(engSeg.includes('id="cfg-pypiMirror"'), '应有 #cfg-pypiMirror');

  checkManualGuide(html, tags);

  // 禁串与 15 token
  for (const gone of FORBIDDEN) assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应把 --dsw-alias-label-primary 映射到 --sc-ink');

  // 脚本语法与字面量
  assert.doesNotThrow(() => new Function(js), '页面脚本应通过 new Function 语法检查');
  assert.ok(js.includes("'cancelled'") || js.includes('"cancelled"'), "脚本应含 'cancelled' 字面量");
  assert.ok(js.includes('logFrom'), '脚本应含 logFrom 字面量');
});

/* ------------------------------------------------------------------ */
/* T10 下载源切换                                                      */
/* ------------------------------------------------------------------ */
test('T10 下载源：sourceMode/sourceUrls 纯函数；pypiMirror=off 时 uvEnv 无 UV_PYTHON_INSTALL_MIRROR 且预训练首候选 huggingface.co；cn 时 hf-mirror.com 优先', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = mod.default;
  assert.equal(typeof mod.sourceMode, 'function', '应命名导出 sourceMode');
  assert.equal(typeof mod.sourceUrls, 'function', '应命名导出 sourceUrls');

  assert.equal(await mod.sourceMode('cn'), 'cn');
  assert.equal(await mod.sourceMode('off'), 'official');
  assert.equal(await mod.sourceMode('auto', async () => ({ status: 200 })), 'cn', 'auto 探测成功应 cn');
  assert.equal(await mod.sourceMode('auto', async () => { throw new Error('offline'); }), 'official', 'auto 探测失败应 official');

  const urls = [
    'https://hf-mirror.com/a',
    'https://huggingface.co/a',
    'https://mirrors.aliyun.com/pypi/x',
    'https://files.pythonhosted.org/x',
    'https://github.com/a',
    'https://ghfast.top/raw/x',
    'https://cdn.jsdelivr.net/x',
  ];
  const off = mod.sourceUrls(urls, 'official');
  assert.deepEqual(off.slice(0, 3), ['https://huggingface.co/a', 'https://files.pythonhosted.org/x', 'https://github.com/a'], 'official 应把非镜像排前且保持相对顺序');
  assert.deepEqual(off.slice(3), ['https://hf-mirror.com/a', 'https://mirrors.aliyun.com/pypi/x', 'https://ghfast.top/raw/x', 'https://cdn.jsdelivr.net/x'], 'official 镜像排后');
  const cn = mod.sourceUrls(urls, 'cn');
  assert.deepEqual(cn.slice(0, 4), ['https://hf-mirror.com/a', 'https://mirrors.aliyun.com/pypi/x', 'https://ghfast.top/raw/x', 'https://cdn.jsdelivr.net/x'], 'cn 应把镜像排前且保持相对顺序');
  assert.deepEqual(cn.slice(4), ['https://huggingface.co/a', 'https://files.pythonhosted.org/x', 'https://github.com/a']);
  const auto = mod.sourceUrls(urls, 'auto');
  assert.deepEqual(auto, urls, 'auto 应返回原顺序');
  assert.notStrictEqual(auto, urls, 'auto 应返回副本');
  assert.deepEqual(urls, [
    'https://hf-mirror.com/a', 'https://huggingface.co/a', 'https://mirrors.aliyun.com/pypi/x',
    'https://files.pythonhosted.org/x', 'https://github.com/a', 'https://ghfast.top/raw/x', 'https://cdn.jsdelivr.net/x',
  ], 'sourceUrls 不应修改入参');

  await withoutPyEnv(async () => {
    const runWithUv = async (mode) => {
      const root = tmp(`t10-${mode}`);
      writeFile(pyPathOf(root), 'PY');
      writeFile(path.join(root, 'Applio', 'core.py'), '# fake');
      const envs = [];
      const notes = [];
      const fakeRun = async (cmd, args, opts = {}) => {
        const a = args.map(String);
        if (a.includes('--version')) return String(cmd).toLowerCase().includes('uv') ? 'uv 0.13.5' : 'Python 3.12.7';
        if (a.includes('install')) { envs.push(opts.env || {}); return ''; }
        return '';
      };
      const r = await applio.install(root, { pypiMirror: mode }, (s) => notes.push(String(s)), {
        only: ['deps'],
        deps: { run: fakeRun, fetch: async () => {}, verifySha: () => true },
      });
      assert.equal(r.ok, true, `deps(${mode}) 应成功：${JSON.stringify(r)}`);
      return { envs, notes };
    };
    const offRun = await runWithUv('off');
    const envOff = offRun.envs.find((e) => e && e.UV_CACHE_DIR) || offRun.envs[0] || {};
    assert.ok(envOff.UV_CACHE_DIR, `应捕获 uvEnv：${JSON.stringify(offRun.envs)}`);
    assert.ok(!Object.prototype.hasOwnProperty.call(envOff, 'UV_PYTHON_INSTALL_MIRROR'), `off 时 uvEnv 不应有 UV_PYTHON_INSTALL_MIRROR：${JSON.stringify(envOff)}`);
    assert.ok(offRun.notes.join('\n').includes('下载源：官方源'), `应 note 下载源：官方源：\n${offRun.notes.join('\n')}`);

    const cnRun = await runWithUv('cn');
    const envCn = cnRun.envs.find((e) => e && e.UV_CACHE_DIR) || cnRun.envs[0] || {};
    assert.equal(envCn.UV_PYTHON_INSTALL_MIRROR, mod.CN_PYTHON, `cn 时 uvEnv 应设 UV_PYTHON_INSTALL_MIRROR：${JSON.stringify(envCn)}`);
    assert.ok(cnRun.notes.join('\n').includes('下载源：国内镜像'), `应 note 下载源：国内镜像：\n${cnRun.notes.join('\n')}`);

    const prereqFirst = async (mode) => {
      const root = tmp(`t10-pre-${mode}`);
      writeFile(path.join(root, 'Applio', 'core.py'), '# fake');
      const fetches = [];
      const fakeFetch = async (dest, list, opts = {}) => {
        fetches.push({ dest, urls: list.slice() });
        writeFile(dest, 'X');
        opts.onProgress?.(100, 100);
      };
      const r = await applio.install(root, { pypiMirror: mode }, () => {}, {
        only: ['prereqs'],
        separatorModelsDir: path.join(root, 'sep'),
        deps: { run: async () => '', fetch: fakeFetch, verifySha: () => true },
      });
      assert.equal(r.ok, true, `prereqs(${mode}) 应成功：${JSON.stringify(r)}`);
      assert.equal(fetches.length, mod.PREREQS.length);
      return fetches;
    };
    const fOff = await prereqFirst('off');
    for (const f of fOff) {
      assert.ok(String(f.urls[0]).startsWith('https://huggingface.co/'), `off 时预训练首候选应为 huggingface.co：${f.urls[0]}`);
    }
    const fCn = await prereqFirst('cn');
    for (const f of fCn) {
      assert.ok(String(f.urls[0]).startsWith('https://hf-mirror.com/'), `cn 时预训练首候选应为 hf-mirror.com：${f.urls[0]}`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* T11 页面静态（进度展示）                                             */
/* ------------------------------------------------------------------ */
test('T11 页面静态（进度展示）：已用时/indeterminate/回到最新/logOffset/logFrom/已下载/MB/s；renderInstall 处理 cancelled', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  for (const kw of ['已用时', 'indeterminate', '回到最新', '已下载', 'MB/s']) {
    assert.ok(js.includes(kw), `脚本应含「${kw}」`);
  }
  assert.ok(js.includes('logOffset') || js.includes('logFrom'), '脚本应含 logOffset/logFrom');
  assert.ok(js.includes('logOffset') && js.includes('logFrom'), '脚本应同时含 logOffset 与 logFrom');
  const riIdx = js.indexOf('function renderInstall');
  assert.ok(riIdx >= 0, '应有 renderInstall');
  const riBlock = js.slice(riIdx, js.indexOf('async function doInstall', riIdx));
  assert.match(riBlock, /status\s*===\s*'cancelled'/, "renderInstall 应有 status === 'cancelled' 分支");
  const pollIdx = js.indexOf('async function pollInstall');
  assert.ok(pollIdx >= 0, '应有 pollInstall');
  assert.match(js.slice(pollIdx, pollIdx + 600), /logFrom/, 'pollInstall 应带 logFrom');
  assert.ok(html.includes('id="btn-install-cancel"') && html.includes('id="installLogLive"'), '应有取消按钮与实时日志区');
  // 去掉重复文案
  assert.ok(!js.includes("'当前：'"), '脚本不应再拼「当前：…」重复文案');
  assert.ok(!/msgEl\.textContent\s*=\s*s\.message\s*\|\|\s*'正在安装/.test(riBlock), 'running 时 installMsg 不应再显示「正在安装：…」');
});

/* ------------------------------------------------------------------ */
/* T12 旧格式兼容                                                      */
/* ------------------------------------------------------------------ */
test('T12 旧格式兼容：install.json 无 logFile/plan 时 poll 不抛错、无 log 键；带 logFrom 返回空 log；renderInstall 保留 legacy 分支', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t12-data');
  writeFile(path.join(dataDir, 'install.json'), JSON.stringify({
    status: 'done', steps: ['旧日志一', '旧日志二'], message: '装好了',
  }));
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot: tmp('t12-env') },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, PATH: '' },
    root: EXT,
    deps: { engines: { 'applio': { id: 'applio', engine: 'rvc', voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }), install: async () => ({ ok: true, message: 'ok' }) } } },
  });
  const p = await actions.install({ poll: true });
  assert.equal(p.ok, true, `旧格式 poll 不应抛错：${JSON.stringify(p)}`);
  assert.equal(p.data.status, 'done');
  assert.deepEqual(p.data.steps, ['旧日志一', '旧日志二']);
  assert.ok(!Object.prototype.hasOwnProperty.call(p.data, 'log'), '不带 logFrom 不应有 log 键');
  const p2 = await actions.install({ poll: true, logFrom: 0 });
  assert.equal(p2.ok, true);
  assert.deepEqual(p2.data.log, { lines: [], offset: 0, size: 0, reset: true }, '无日志文件时 logFrom 应返回空 + reset');

  const html = page();
  const js = SCRIPTS_OF(html);
  const riIdx = js.indexOf('function renderInstall');
  const riBlock = js.slice(riIdx, js.indexOf('async function doInstall', riIdx));
  assert.ok(riBlock.includes('legacy'), 'renderInstall 应保留 legacy 分支');
  assert.ok(riBlock.includes('旧版安装进度'), '应保留旧版安装进度提示');
});

/* ------------------------------------------------------------------ */
/* T13 回归锁：干净 HEAD worktree build-index --check + ext-contract   */
/* ------------------------------------------------------------------ */
test('T13 回归锁：干净 HEAD worktree 的 build-index --check 绿、ext-contract 12/12 绿', () => {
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
/* T14 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T14 真机声明 + 无 CRLF：真实 pip 十多分钟日志滚动/真实取消释放进程/指南链接可达未做（替代：T1–T12 离线 mock + 源码走查）；plugins/song-cover 无 crlf', () => {
  // 真机未做，如实声明；替代验证见 T1–T12 与 report.md。
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf 文件：\n${bad.join('\n')}`);
});

/* ------------------------------------------------------------------ */
/* T15 取消补丁                                                        */
/* ------------------------------------------------------------------ */
test('T15 取消补丁：取消后重装不被旧任务覆盖；下载 opts 透传 onSpawn/isCancelled 且取消立即返回 cancelled；fetchFile 已取消时不 spawn', async () => {
  /* (a) actions：取消后旧任务回调与结算不得覆盖新任务 */
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t15-data');
  const envRoot = tmp('t15-env');
  const runOpts = [];
  const kills = [];
  let oldResolve = null;
  let firstSpawned = false;
  let calls = 0;
  const fakeApplio = {
    id: 'applio', engine: 'rvc',
    voices: () => [], probe: () => ({ ready: false, parts: {}, message: '' }),
    install: (root, cfg, onProgress, opts = {}) => {
      calls += 1;
      runOpts.push(opts);
      if (calls === 1) {
        return new Promise((resolve) => {
          oldResolve = resolve;
          try { opts.onSpawn?.({ pid: 5151 }); } catch { /* 忽略 */ }
          firstSpawned = true;
        });
      }
      return Promise.resolve({ ok: true, message: '新装好了' });
    },
  };
  const actions = mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, PATH: '' },
    root: EXT,
    deps: { engines: { 'applio': fakeApplio }, killTree: (pid) => kills.push(pid) },
  });

  const s1 = await actions.install({ confirm: true });
  assert.equal(s1.ok, true, `第一次 install 应触发：${JSON.stringify(s1)}`);
  assert.equal(s1.data.started, true);
  await waitFor(() => firstSpawned);
  const c = await actions.install({ cancel: true });
  assert.equal(c.ok, true, `cancel 应 ok：${JSON.stringify(c)}`);
  assert.equal(c.data.cancelled, true);
  assert.deepEqual(kills, [5151], `应杀旧任务 pid：${JSON.stringify(kills)}`);

  // 取消后立即重装
  const s2 = await actions.install({ confirm: true });
  assert.equal(s2.ok, true, `取消后应允许立即重装：${JSON.stringify(s2)}`);
  assert.equal(s2.data.started, true, `第二次 install 应真正启动：${JSON.stringify(s2.data)}`);
  const done = await waitFor(async () => {
    const p = await actions.install({ poll: true });
    return p.ok && p.data && p.data.status === 'done' ? p.data : null;
  });
  assert.equal(done.message, '新装好了');
  assert.equal(runOpts.length, 2, '应记录到两次 run 的 opts');
  const oldOpts = runOpts[0];
  const newOpts = runOpts[1];
  assert.equal(oldOpts.isCancelled(), true, '旧 run 的 isCancelled 应保持 true（不被新任务重置）');
  assert.equal(newOpts.isCancelled(), false, '新 run 的 isCancelled 应为 false');

  // 旧任务迟到回调 + 结算
  oldOpts.onState({ percent: 99 });
  oldOpts.onLog('旧日志行');
  oldResolve({ ok: true, message: '旧完成' });
  await new Promise((r) => setTimeout(r, 80));
  const after = (await actions.install({ poll: true })).data;
  assert.equal(after.status, 'done', `旧任务 resolve 后新任务状态应仍为 done：${JSON.stringify(after)}`);
  assert.equal(after.message, '新装好了', `message 不应被旧任务覆盖：${after.message}`);
  assert.equal(after.percent, 100, `percent 不应被旧 onState 改成 99：${after.percent}`);
  const logText = fs.readFileSync(path.join(dataDir, 'install.log'), 'utf8');
  assert.ok(!logText.includes('旧日志行'), `install.log 不应含旧任务迟到日志：\n${logText}`);

  /* (b) 引擎：fetch opts 透传 onSpawn/isCancelled，取消后立即返回 cancelled 且不再下载 */
  const emod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const applio = emod.default;
  await withoutPyEnv(async () => {
    const root = tmp('t15-eng');
    writeFile(path.join(root, 'Applio', 'core.py'), '# fake');
    let flag = false;
    const spawned = [];
    const fetchOpts = [];
    const fakeFetch = async (dest, urls, opts = {}) => {
      fetchOpts.push(opts);
      if (typeof opts.onSpawn === 'function') opts.onSpawn({ pid: 777 });
      if (fetchOpts.length === 1) flag = true;
      if (typeof opts.isCancelled === 'function' && opts.isCancelled()) throw new Error('已取消安装');
      writeFile(dest, 'X');
    };
    const r = await applio.install(root, { pypiMirror: 'off' }, () => {}, {
      only: ['prereqs'],
      separatorModelsDir: path.join(root, 'sep'),
      isCancelled: () => flag,
      onSpawn: (child) => { if (child && child.pid) spawned.push(child.pid); },
      deps: { run: async () => '', fetch: fakeFetch, verifySha: () => true },
    });
    assert.equal(r.ok, false, `取消应 ok:false：${JSON.stringify(r)}`);
    assert.equal(r.cancelled, true, '取消应 cancelled:true');
    assert.ok(String(r.message || '').includes('取消'), `取消消息应含「取消」：${r.message}`);
    assert.ok(spawned.includes(777), `onSpawn 应收到下载子进程 pid：${JSON.stringify(spawned)}`);
    assert.equal(fetchOpts.length, 1, `取消后不应再发起后续 fetch：${fetchOpts.length}`);
    assert.equal(typeof fetchOpts[0].onSpawn, 'function', 'fetch opts 应透传 onSpawn');
    assert.equal(typeof fetchOpts[0].isCancelled, 'function', 'fetch opts 应透传 isCancelled');
    assert.equal(fetchOpts[0].isCancelled(), true, 'fetch opts.isCancelled 应反映取消');
  });

  /* (c) fetchFile：已取消时立即 reject 且不 spawn 下载子进程 */
  const dl = await importFresh(path.join(LIB, 'downloader.mjs'));
  const dlDir = tmp('t15-dl');
  const dest = path.join(dlDir, 'x.bin');
  const t0 = Date.now();
  await assert.rejects(
    () => dl.fetchFile(dest, ['https://example.invalid/x'], { isCancelled: () => true }),
    (e) => {
      assert.match(String((e && e.message) || ''), /取消/, `错误信息应含「取消」：${e && e.message}`);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 5000, '已取消应立即 reject，不等待下载/超时');
  assert.deepEqual(fs.readdirSync(dlDir), [], '已取消不应 spawn 下载子进程（目录不应出现目标/临时文件）');
});
