#!/usr/bin/env node
/**
 * S12 · 训练音色（RVC · Applio 面板训练）+ 安装补齐训练依赖/预训练测试（T1–T11）
 * ================================================================================
 * 跑法：node plugins/song-cover/test/train.mjs
 *
 * T1–T10 覆盖 S12 新行为；T11 是回归锁（基线本来就绿，改后仍绿）：
 * 干净 HEAD worktree 的 build-index --check + ext-contract（各自独立 worktree）。
 *
 * 修前必红：把本文件单独放到基线 a429f9d 的独立 worktree（只放新测试）跑，
 *          T1–T10 应红（lib/train.mjs 不存在、page.html 无训练卡片、README/CONTRACT
 *          无 S12 内容），T11 应绿。原始输出见 handoff/S12-songcover-training/red-before.txt。
 *
 * 离线 mock：不跑真实 GPU 训练、不联网、不起真实 python；子进程/杀进程/磁盘/GPU/时长
 * 全部经 deps 注入 mock。跨平台（CI Ubuntu + Windows）：临时目录用 os.tmpdir()。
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
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s12-${tag}-`));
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

/** 造一个能过 RVC looksLikePth 的假 .pth（>1MB 且首字节 PK）。 */
function fakePth(size = 1024 * 1024 + 16) {
  const b = Buffer.alloc(size);
  b[0] = 0x50; b[1] = 0x4b;
  return b;
}

/** 极简 store 模式 zip 生成（照 model-guide.mjs / engines.mjs，跨平台不依赖外部命令）。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data));
    const body = raw;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0, 6); head.writeUInt16LE(0, 8);
    head.writeUInt32LE(0, 14); head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(name.length, 26);
    const l = Buffer.concat([head, name, body]); locals.push(l);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0, 8); c.writeUInt16LE(0, 10);
    c.writeUInt32LE(0, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([c, name]));
    offset += l.length;
  }
  const cd = Buffer.concat(centrals);
  const body = Buffer.concat([...locals, cd]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([body, eocd]);
}

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's12-snap-'));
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
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** 伪造齐备的 Applio 环境目录（python / core.py / rmvpe / contentvec / f0G40k / f0D40k）。 */
function makeFakeEnv(root) {
  const win = process.platform === 'win32';
  writeFile(path.join(root, 'env', win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python'), 'PY');
  const app = path.join(root, 'Applio');
  writeFile(path.join(app, 'core.py'), '# fake core.py');
  writeFile(path.join(app, 'rvc', 'models', 'predictors', 'rmvpe.pt'), 'RMVPE');
  writeFile(path.join(app, 'rvc', 'models', 'embedders', 'contentvec', 'pytorch_model.bin'), 'CV');
  writeFile(path.join(app, 'rvc', 'models', 'embedders', 'contentvec', 'config.json'), '{}');
  writeFile(path.join(app, 'rvc', 'models', 'pretraineds', 'hifi-gan', 'f0G40k.pth'), 'G40K');
  writeFile(path.join(app, 'rvc', 'models', 'pretraineds', 'hifi-gan', 'f0D40k.pth'), 'D40K');
  return root;
}

function makeDataset(tag, names = ['a.wav']) {
  const dir = tmp(tag);
  for (const n of names) writeFile(path.join(dir, n), 'RIFFxxxx');
  return dir;
}

/** 测试默认 deps（全部离线 mock）。 */
function baseDeps(over = {}) {
  return {
    probeDeps: async () => true,
    diskFree: async () => 50 * 1024 ** 3,
    gpuInfo: async () => ({ ok: true, name: 'RTX 4060 Laptop', memory: '8192 MiB' }),
    audio: { probeDuration: async () => 300 },
    spawnKill: () => {},
    isAlive: () => false,
    ...over,
  };
}

const ENV_OFFLINE = { PATH: '', SONG_COVER_PYTHON: '' };
const CFG_BASE = { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', keepWork: false };

/* ------------------------------------------------------------------ */
/* T1 数据集校验 / 扁平复制                                             */
/* ------------------------------------------------------------------ */
test('T1 数据集校验/扁平复制：错误分类、嵌套扁平化、不跟符号链接、限额、时长', async () => {
  const { collectDataset } = await importFresh(path.join(LIB, 'train.mjs'));
  const audio300 = { probeDuration: async () => 300 };
  const dest = () => path.join(tmp('dest'), 'dataset');

  // 不存在 / 相对路径 / 非目录 / 空目录 / 无音频 / 只有非白名单后缀
  await assert.rejects(() => collectDataset({ dir: path.join(tmp('none'), 'nope'), destDir: dest(), audio: audio300 }), /不存在/);
  await assert.rejects(() => collectDataset({ dir: 'relative/dir', destDir: dest(), audio: audio300 }), /绝对路径/);
  const fileAsDir = path.join(tmp('file'), 'a.wav');
  writeFile(fileAsDir, 'x');
  await assert.rejects(() => collectDataset({ dir: fileAsDir, destDir: dest(), audio: audio300 }), /不是文件夹/);
  await assert.rejects(() => collectDataset({ dir: tmp('empty'), destDir: dest(), audio: audio300 }), /没有找到音频/);
  const txtOnly = tmp('txt');
  writeFile(path.join(txtOnly, 'a.txt'), 'x');
  writeFile(path.join(txtOnly, 'b.json'), '{}');
  await assert.rejects(() => collectDataset({ dir: txtOnly, destDir: dest(), audio: audio300 }), /没有找到音频/);
  await assert.rejects(() => collectDataset({ dir: undefined, zipBuf: undefined, destDir: dest(), audio: audio300 }), /人声目录|压缩包/);

  // 合法嵌套：扁平 + 整数子目录 + 非整数中文子目录 + 更深子目录 + 非音频 + __MACOSX + 隐藏文件 + 符号链接
  const src = tmp('nested');
  writeFile(path.join(src, 'flat.wav'), 'AAAA');
  writeFile(path.join(src, '1', 'speaker.wav'), 'BBBB');
  writeFile(path.join(src, '歌手', 'deep.mp3'), 'CCCC');
  writeFile(path.join(src, '歌手', 'deeper', 'x.FLAC'), 'DDDD');
  writeFile(path.join(src, 'sub', 'note.txt'), 'ignore');
  writeFile(path.join(src, '__MACOSX', '._flat.wav'), 'ignore');
  writeFile(path.join(src, '.hidden.wav'), 'ignore');
  let linkMade = false;
  try {
    fs.symlinkSync(path.join(src, 'flat.wav'), path.join(src, 'link.wav'), 'file');
    linkMade = true;
  } catch { /* Windows 无权限时跳过符号链接断言 */ }
  const d1 = dest();
  const r1 = await collectDataset({ dir: src, destDir: d1, audio: audio300 });
  assert.equal(r1.files, 4, `应收齐 4 个音频，实得 ${r1.files}`);
  assert.equal(r1.bytes, 16);
  assert.equal(r1.estSec, 1200);
  assert.deepEqual(r1.warnings, []);
  const copied = fs.readdirSync(d1).sort();
  assert.equal(copied.length, 4, `扁平目录应恰 4 个文件：${copied.join(',')}`);
  assert.ok(copied.every((n) => /^\d{4}_.+\.(wav|mp3|flac)$/i.test(n)), `应扁平重命名为序号名：${copied.join(',')}`);
  assert.ok(copied.some((n) => n.endsWith('_flat.wav')), '应包含 flat.wav');
  assert.ok(copied.some((n) => n.endsWith('_deep.mp3')), '应包含深层 mp3');
  assert.ok(copied.some((n) => n.endsWith('_x.flac')), '应包含深层 flac');
  assert.ok(!copied.some((n) => n.includes('note') || n.includes('hidden')), '不应复制非音频/隐藏文件');
  if (linkMade) assert.ok(!copied.some((n) => n.includes('link')), '不应跟随符号链接');

  // 空文件跳过并警告
  const emptyMix = tmp('emptymix');
  writeFile(path.join(emptyMix, 'a.wav'), 'AAAA');
  writeFile(path.join(emptyMix, 'zero.wav'), '');
  const rEmpty = await collectDataset({ dir: emptyMix, destDir: dest(), audio: audio300 });
  assert.equal(rEmpty.files, 1);
  assert.ok(rEmpty.warnings.some((w) => w.includes('空文件')), '空文件应给 warning');

  // 时长：<60s 拒绝；<10min warning；≥10min 无 warning
  await assert.rejects(() => collectDataset({ dir: makeDataset('short'), destDir: dest(), audio: { probeDuration: async () => 30 } }), /人声太短|至少准备 1 分钟/);
  const rWarn = await collectDataset({ dir: makeDataset('mid'), destDir: dest(), audio: { probeDuration: async () => 120 } });
  assert.ok(rWarn.warnings.some((w) => w.includes('10 分钟') || w.includes('10–30')), '不足 10 分钟应给 warning');

  // 限额：数量 / 单文件 / 总字节（小阈值注入，不造大文件）
  const many = makeDataset('many', ['a.wav', 'b.wav', 'c.wav']);
  await assert.rejects(() => collectDataset({ dir: many, destDir: dest(), audio: audio300, limits: { maxFiles: 2 } }), /文件太多/);
  const big = tmp('big');
  writeFile(path.join(big, 'big.wav'), Buffer.alloc(200, 1));
  await assert.rejects(() => collectDataset({ dir: big, destDir: dest(), audio: audio300, limits: { maxFileBytes: 100 } }), /太大/);
  const two = tmp('two');
  writeFile(path.join(two, 'a.wav'), Buffer.alloc(100, 1));
  writeFile(path.join(two, 'b.wav'), Buffer.alloc(100, 1));
  await assert.rejects(() => collectDataset({ dir: two, destDir: dest(), audio: audio300, limits: { maxTotalBytes: 150 } }), /总大小/);
});

/* ------------------------------------------------------------------ */
/* T2 zip 与参数校验                                                    */
/* ------------------------------------------------------------------ */
test('T2 zip 与参数：只取音频/拒穿越/限额；safeVoiceId；normalizeTrainParams 夹取与 consent 硬门', async () => {
  const { collectDataset, safeVoiceId, normalizeTrainParams } = await importFresh(path.join(LIB, 'train.mjs'));
  const audio300 = { probeDuration: async () => 300 };
  const dest = () => path.join(tmp('zdest'), 'dataset');

  // 正常 zip：音频 + 非音频 + __MACOSX
  const okZip = makeZip([
    { name: 'good.wav', data: 'RIFF-1' },
    { name: 'sub/ok.mp3', data: 'MP3-22' },
    { name: 'note.txt', data: 'not audio' },
    { name: '__MACOSX/._good.wav', data: 'junk' },
  ]);
  const dz = dest();
  const r = await collectDataset({ zipBuf: okZip, destDir: dz, audio: audio300 });
  assert.equal(r.files, 2, `zip 只取 2 个音频，实得 ${r.files}`);
  assert.equal(r.bytes, 6 + 6);
  assert.equal(r.estSec, 600);
  const names = fs.readdirSync(dz).sort();
  assert.equal(names.length, 2, `应只落 2 个扁平文件：${names.join(',')}`);
  assert.ok(names.every((n) => /^\d{4}_.+\.(wav|mp3)$/i.test(n)), `应扁平重命名：${names.join(',')}`);
  assert.ok(names.some((n) => n.endsWith('_good.wav')));
  assert.ok(names.some((n) => n.endsWith('_ok.mp3')));

  // 路径穿越 / 绝对路径 / 只有非音频 / 坏 zip
  const evil = makeZip([{ name: '../evil.wav', data: 'x' }, { name: 'good.wav', data: 'y' }]);
  await assert.rejects(() => collectDataset({ zipBuf: evil, destDir: dest(), audio: audio300 }), /不安全的路径/);
  const abs = makeZip([{ name: '/abs.wav', data: 'x' }]);
  await assert.rejects(() => collectDataset({ zipBuf: abs, destDir: dest(), audio: audio300 }), /不安全的路径/);
  const nonAudio = makeZip([{ name: 'a.txt', data: 'x' }]);
  await assert.rejects(() => collectDataset({ zipBuf: nonAudio, destDir: dest(), audio: audio300 }), /没有找到音频/);
  await assert.rejects(() => collectDataset({ zipBuf: Buffer.from('not a zip'), destDir: dest(), audio: audio300 }), /打不开|zip/);

  // zip 限额：包体积 / 条目数 / 解压总字节
  await assert.rejects(() => collectDataset({ zipBuf: okZip, destDir: dest(), audio: audio300, limits: { zipMaxBytes: 10 } }), /太大/);
  const four = makeZip([
    { name: 'a.wav', data: '1' }, { name: 'b.wav', data: '2' }, { name: 'c.wav', data: '3' }, { name: 'd.wav', data: '4' },
  ]);
  await assert.rejects(() => collectDataset({ zipBuf: four, destDir: dest(), audio: audio300, limits: { zipMaxEntries: 3 } }), /太多/);
  const twoAudio = makeZip([{ name: 'a.wav', data: '123456' }, { name: 'b.wav', data: '123456' }]);
  await assert.rejects(() => collectDataset({ zipBuf: twoAudio, destDir: dest(), audio: audio300, limits: { zipMaxTotalBytes: 8 } }), /总大小/);

  // safeVoiceId
  assert.equal(safeVoiceId('  my-voice_01  '), 'my-voice_01');
  assert.equal(safeVoiceId('我的音色A1'), '我的音色A1');
  for (const bad of [
    '', '   ', '..', '.', '.hidden', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a<b', 'a>b', 'a"b', 'a|b',
    'CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9', 'a'.repeat(41),
  ]) {
    assert.throws(() => safeVoiceId(bad), /[\u4e00-\u9fff]/, `safeVoiceId 应拒绝「${bad}」`);
  }

  // normalizeTrainParams：consent 硬门
  assert.throws(() => normalizeTrainParams({ voiceName: 'v1' }), /只训练你有权使用的声音/);
  assert.throws(() => normalizeTrainParams({ consent: false, voiceName: 'v1' }), /只训练你有权使用的声音/);
  assert.throws(() => normalizeTrainParams({ consent: 'true', voiceName: 'v1' }), /只训练你有权使用的声音/);
  assert.throws(() => normalizeTrainParams({ consent: true, voiceName: '' }), /起个名字/);

  const base = normalizeTrainParams({ consent: true, voiceName: 'v1' }, { cpus: 8 });
  assert.deepEqual(base, { voiceId: 'v1', sampleRate: 40000, epochs: 200, batchSize: 4, saveEvery: 50, lowVram: false, cpuCores: 4, timeoutMin: 480 });
  const low = normalizeTrainParams({ consent: true, voiceName: 'v2', epochs: 5, batchSize: 0, lowVram: true, timeoutMin: 1 }, { cpus: 2 });
  assert.equal(low.epochs, 20);
  assert.equal(low.saveEvery, 20);
  assert.equal(low.batchSize, 1);
  assert.equal(low.lowVram, true);
  assert.equal(low.cpuCores, 2);
  assert.equal(low.timeoutMin, 30);
  const high = normalizeTrainParams({ consent: true, voiceName: 'v3', epochs: 9999, batchSize: 99, timeoutMin: 9999 }, { cpus: 16 });
  assert.equal(high.epochs, 1000);
  assert.equal(high.saveEvery, 50);
  assert.equal(high.batchSize, 16);
  assert.equal(high.cpuCores, 4);
  assert.equal(high.timeoutMin, 720);
  assert.equal(normalizeTrainParams({ consent: true, voiceName: 'v4', sampleRate: 40000 }).sampleRate, 40000);
  assert.equal(normalizeTrainParams({ consent: true, voiceName: 'v5', epochs: 33.6 }).epochs, 34);
  assert.throws(() => normalizeTrainParams({ consent: true, voiceName: 'v6', sampleRate: 32000 }), /40000/);
  assert.throws(() => normalizeTrainParams({ consent: true, voiceName: 'v7', sampleRate: 48000 }), /40000/);
});

/* ------------------------------------------------------------------ */
/* T3 preflight                                                         */
/* ------------------------------------------------------------------ */
test('T3 preflight：空环境逐项 false 且指路一键安装；齐备+mock ok；磁盘不足拒绝；无 GPU 仅 warning', async () => {
  const { createTrainer } = await importFresh(path.join(LIB, 'train.mjs'));
  const mk = (config, deps) => createTrainer({
    getConfig: () => ({ ...CFG_BASE, ...config }),
    dir: tmp('pf-data'),
    env: ENV_OFFLINE,
    log: () => {},
    deps,
  });

  // 空环境（配置引擎也不是 Applio，逐项 false）
  {
    const emptyRoot = tmp('pf-empty');
    const t = mk(
      { engine: 'svc', svcBackend: 'ddsp', envRoot: emptyRoot },
      baseDeps({ probeDeps: async () => false, diskFree: async () => 50 * 1024 ** 3, gpuInfo: async () => ({ ok: false }) }),
    );
    const r = await t.preflight({});
    assert.equal(r.ok, false);
    for (const k of ['engine', 'python', 'applio', 'rmvpe', 'contentvec', 'pretrainedG', 'pretrainedD', 'deps', 'gpu']) {
      assert.equal(r.checks[k], false, `空环境 checks.${k} 应为 false`);
    }
    assert.equal(r.checks.disk, true);
    assert.match(r.message, /一键安装/);
    assert.match(r.message, /训练依赖/);
    assert.ok(Array.isArray(r.warnings) && r.warnings.length >= 1, '无 GPU 应给 warning');
    t.dispose();
  }

  // 齐备
  {
    const root = makeFakeEnv(tmp('pf-full'));
    const t = mk({ envRoot: root }, baseDeps());
    const r = await t.preflight({});
    assert.equal(r.ok, true, `齐备应 ok：${JSON.stringify(r)}`);
    for (const k of ['engine', 'python', 'applio', 'rmvpe', 'contentvec', 'pretrainedG', 'pretrainedD', 'deps', 'disk', 'gpu']) {
      assert.equal(r.checks[k], true, `齐备 checks.${k} 应为 true`);
    }
    assert.deepEqual(r.warnings, []);
    assert.match(r.message, /就绪/);
    t.dispose();
  }

  // 磁盘不足
  {
    const root = makeFakeEnv(tmp('pf-disk'));
    const t = mk({ envRoot: root }, baseDeps({ diskFree: async () => 2 * 1024 ** 3 }));
    const r = await t.preflight({});
    assert.equal(r.ok, false);
    assert.equal(r.checks.disk, false);
    assert.match(r.message, /磁盘/);
    t.dispose();
  }

  // 无 GPU 仅 warning，不阻断
  {
    const root = makeFakeEnv(tmp('pf-gpu'));
    const t = mk({ envRoot: root }, baseDeps({ gpuInfo: async () => ({ ok: false }) }));
    const r = await t.preflight({});
    assert.equal(r.ok, true);
    assert.equal(r.checks.gpu, false);
    assert.ok(r.warnings.some((w) => /显卡|GPU|CPU/.test(w)), '无 GPU 应有 warning');
    t.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* T4 状态机 + 命令 + 产物落位                                          */
/* ------------------------------------------------------------------ */
test('T4 状态机+命令+产物落位：4 条命令 argv 精确、cwd/env/shell、train.json 推进 done、models 产物且 hasIndex、work 清理', async () => {
  const { createTrainer, buildCommands, normalizeTrainParams, parseEpoch, TRAIN_STEPS } = await importFresh(path.join(LIB, 'train.mjs'));
  const applioMod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));

  assert.deepEqual(parseEpoch('my-voice | epoch=42 | step=7 | time=0.1 | training_speed=00:01:00'), { epoch: 42, step: 7 });
  assert.equal(parseEpoch('no progress here'), null);
  assert.equal(parseEpoch(null), null);

  const dataDir = tmp('t4-data');
  const envRoot = makeFakeEnv(tmp('t4-env'));
  const dsDir = makeDataset('t4-ds', ['a.wav', 'b.wav']);
  const calls = [];
  const expOf = (opts) => path.join(opts.env.APPLIO_LOGS_DIR, 'my-voice');
  const runStep = async (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts });
    const sub = args[1];
    if (sub === 'preprocess') {
      writeFile(path.join(expOf(opts), 'sliced_audios', 'a.wav'), 'WAV');
      opts.onLine('preprocess finished');
      return { code: 0 };
    }
    if (sub === 'extract') {
      writeFile(path.join(expOf(opts), 'extracted', 'a.npy'), 'NPY');
      writeFile(path.join(expOf(opts), 'config.json'), '{}');
      writeFile(path.join(expOf(opts), 'filelist.txt'), 'a.wav');
      opts.onLine('extract finished');
      return { code: 0 };
    }
    if (sub === 'train') {
      opts.onLine('my-voice | epoch=1 | step=1 | time=0.1');
      opts.onLine('my-voice | epoch=200 | step=99 | time=10 | training_speed=00:05:00');
      writeFile(path.join(expOf(opts), 'my-voice_200e_99s.pth'), fakePth());
      return { code: 0 };
    }
    if (sub === 'index') {
      writeFile(path.join(expOf(opts), 'my-voice.index'), Buffer.from('INDEX-DATA'));
      opts.onLine('index finished');
      return { code: 0 };
    }
    return { code: 0 };
  };
  const trainer = createTrainer({
    getConfig: () => ({ ...CFG_BASE, envRoot }),
    dir: dataDir,
    env: ENV_OFFLINE,
    log: () => {},
    deps: baseDeps({ runStep, cpus: 2 }),
  });
  const payload = { consent: true, voiceName: 'my-voice', datasetDir: dsDir, sampleRate: 40000, epochs: 200, batchSize: 4, lowVram: false };
  const started = await trainer.start(payload);
  assert.equal(started.started, true);
  assert.match(started.id, /^tr-/);
  assert.equal(started.voiceId, 'my-voice');

  const st = await waitFor(async () => {
    const s = await trainer.status();
    return s.status === 'done' ? s : null;
  });
  assert.equal(st.status, 'done');
  assert.equal(st.voiceId, 'my-voice');
  assert.equal(st.backend, 'rvc-applio');
  assert.equal(st.progress.percent, 100);
  assert.equal(st.progress.epoch, 200);
  assert.equal(st.steps.length, TRAIN_STEPS.length);
  assert.ok(st.steps.every((s) => s.status === 'done'), `五步都应 done：${JSON.stringify(st.steps)}`);
  assert.ok(st.logTail.some((l) => /epoch=200/.test(l)), 'logTail 应含 epoch 进度行');
  assert.match(st.message, /训练好了/);
  assert.ok(st.artifacts.pth && fs.existsSync(st.artifacts.pth), 'artifacts.pth 应存在');
  assert.ok(st.artifacts.index && fs.existsSync(st.artifacts.index), 'artifacts.index 应存在');
  assert.equal(st.artifacts.pthBytes, fakePth().length);
  assert.ok(st.artifacts.indexBytes > 0);

  // 4 条命令 argv 精确
  assert.equal(calls.length, 4, `应执行 4 条命令，实得 ${calls.length}`);
  const logsDir = calls[0].opts.env.APPLIO_LOGS_DIR;
  const jobDir = path.dirname(logsDir);
  const params = normalizeTrainParams(payload, { cpus: 2 });
  const expected = buildCommands({
    python: applioMod.pythonOf(envRoot, ENV_OFFLINE),
    applioDir: path.join(envRoot, 'Applio'),
    jobDir,
    logsDir,
    params,
  });
  assert.deepEqual(expected.map((c) => c.step), ['preprocess', 'extract', 'train', 'index']);
  for (let i = 0; i < 4; i++) {
    assert.equal(calls[i].cmd, expected[i].cmd, `第 ${i + 1} 条 cmd`);
    assert.deepEqual(calls[i].args, expected[i].args, `第 ${i + 1} 条 argv 应精确一致`);
    assert.equal(calls[i].opts.cwd, path.join(envRoot, 'Applio'));
    assert.equal(calls[i].opts.cwd, expected[i].cwd);
    assert.equal(calls[i].opts.shell, false, 'shell 必须未启用');
    assert.equal(calls[i].opts.windowsHide, true);
    assert.equal(calls[i].opts.timeoutMs, expected[i].timeoutMs);
    for (const [k, v] of Object.entries(expected[i].env)) assert.equal(calls[i].opts.env[k], v, `env.${k}`);
    assert.ok(!('APPLIO_TERMINAL_LOG' in calls[i].opts.env), '不得设 APPLIO_TERMINAL_LOG');
  }
  assert.deepEqual(calls[0].args, [
    'core.py', 'preprocess', '--model-name', 'my-voice', '--dataset-path', path.join(jobDir, 'dataset'),
    '--sample-rate', '40000', '--cpu-cores', '2', '--cut-preprocess', 'Automatic', '--chunk-len', '3.0',
    '--overlap-len', '0.3', '--normalization-mode', 'post',
  ]);
  assert.deepEqual(calls[1].args, [
    'core.py', 'extract', '--model-name', 'my-voice', '--f0-method', 'rmvpe', '--cpu-cores', '2',
    '--gpu', '0', '--sample-rate', '40000', '--embedder-model', 'contentvec', '--include-mutes', '2',
  ]);
  assert.deepEqual(calls[2].args, [
    'core.py', 'train', '--model-name', 'my-voice', '--vocoder', 'HiFi-GAN', '--save-every-epoch', '50',
    '--total-epoch', '200', '--sample-rate', '40000', '--batch-size', '4', '--gpu', '0', '--pretrained',
    '--save-only-latest', '--index-algorithm', 'Auto',
  ]);
  assert.deepEqual(calls[3].args, ['core.py', 'index', '--model-name', 'my-voice', '--index-algorithm', 'Auto']);
  const lvCmd = buildCommands({
    python: 'py', applioDir: 'A', jobDir: 'J', logsDir: 'L',
    params: normalizeTrainParams({ ...payload, lowVram: true }, { cpus: 2 }),
  })[2];
  assert.ok(lvCmd.args.includes('--checkpointing'), 'lowVram 应追加 --checkpointing');

  // 产物落位 + 音色列表
  const modelsDir = path.join(envRoot, 'models');
  assert.ok(fs.existsSync(path.join(modelsDir, 'my-voice.pth')), '应落位 models/my-voice.pth');
  assert.ok(fs.existsSync(path.join(modelsDir, 'my-voice.index')), '应落位 models/my-voice.index');
  assert.equal(fs.readFileSync(path.join(modelsDir, 'my-voice.index'), 'utf8'), 'INDEX-DATA');
  const listed = applioMod.default.voices(envRoot);
  assert.ok(listed.some((v) => v.id === 'my-voice' && v.hasIndex === true), `voices 应列出且 hasIndex:true：${JSON.stringify(listed)}`);

  // work 清理、日志保留、train.json 落盘
  assert.equal(fs.existsSync(path.join(dataDir, 'train', 'work', started.id)), false, 'work 目录应清理');
  assert.ok(fs.existsSync(path.join(dataDir, 'train', `${started.id}.log`)), '日志文件应保留');
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'train.json'), 'utf8'));
  assert.equal(disk.status, 'done');
  assert.equal(disk.id, started.id);
  assert.equal(disk.dataset.files, 2);
  assert.equal(disk.params.sampleRate, 40000);
  assert.equal(disk.params.saveEvery, 50);
  assert.equal(disk.pid, 0);

  // 同名音色拒绝
  await assert.rejects(() => trainer.start(payload), /已有同名音色/);
  trainer.dispose();
});

/* ------------------------------------------------------------------ */
/* T5 core.py 吞错与失败回滚                                            */
/* ------------------------------------------------------------------ */
test('T5 core.py 吞错与失败回滚：失败标记/产物缺失判失败、OOM 中文提示、索引缺失仍交付 .pth', async () => {
  const { createTrainer } = await importFresh(path.join(LIB, 'train.mjs'));
  const applioMod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));

  const mkRunner = (mode) => async (cmd, args, opts) => {
    const sub = args[1];
    const exp = path.join(opts.env.APPLIO_LOGS_DIR, 'v1');
    if (sub === 'preprocess') { writeFile(path.join(exp, 'sliced_audios', 'a.wav'), 'W'); return { code: 0 }; }
    if (sub === 'extract') {
      writeFile(path.join(exp, 'extracted', 'a.npy'), 'N');
      writeFile(path.join(exp, 'config.json'), '{}');
      writeFile(path.join(exp, 'filelist.txt'), 'x');
      return { code: 0 };
    }
    if (sub === 'train') {
      if (mode === 'failmark') { opts.onLine('Training failed for model v1'); return { code: 0 }; }
      if (mode === 'failwithpth') {
        // 真实场景：Applio 每 save_every_epoch 先导出 .pth/.index，训练中途失败时产物已在，只有失败标记能拦住
        writeFile(path.join(exp, 'v1_200e_99s.pth'), fakePth());
        writeFile(path.join(exp, 'v1.index'), 'IDX');
        opts.onLine('Training failed for model v1');
        return { code: 0 };
      }
      if (mode === 'oom') { opts.onLine('RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB'); return { code: 0 }; }
      if (mode === 'nopth') return { code: 0 };
      writeFile(path.join(exp, 'v1_200e_99s.pth'), fakePth());
      return { code: 0 };
    }
    if (sub === 'index') {
      if (mode === 'noindex') return { code: 1 };
      writeFile(path.join(exp, 'v1.index'), 'IDX');
      return { code: 0 };
    }
    return { code: 0 };
  };
  const startOne = async (mode, over = {}) => {
    const dataDir = tmp(`t5-${mode}`);
    const envRoot = makeFakeEnv(tmp(`t5-env-${mode}`));
    const dsDir = makeDataset(`t5-ds-${mode}`, ['a.wav']);
    const trainer = createTrainer({
      getConfig: () => ({ ...CFG_BASE, envRoot }),
      dir: dataDir,
      env: ENV_OFFLINE,
      log: () => {},
      deps: baseDeps({ runStep: mkRunner(mode), ...over }),
    });
    await trainer.start({ consent: true, voiceName: 'v1', datasetDir: dsDir });
    const st = await waitFor(async () => {
      const s = await trainer.status();
      return (s.status === 'error' || s.status === 'done') ? s : null;
    });
    return { trainer, st, dataDir, envRoot };
  };

  // a) 退出码 0 但输出 Training failed 标记 → error，models 无残留
  {
    const { trainer, st, envRoot, dataDir } = await startOne('failmark');
    assert.equal(st.status, 'error');
    assert.match(st.message, /[\u4e00-\u9fff]/);
    const modelsDir = path.join(envRoot, 'models');
    assert.ok(!fs.existsSync(path.join(modelsDir, 'v1.pth')), '失败不应写 models/v1.pth');
    assert.ok(!fs.existsSync(path.join(modelsDir, 'v1.index')), '失败不应写 models/v1.index');
    assert.equal(fs.existsSync(path.join(dataDir, 'train', 'work', st.id)), false, '失败应清 work');
    assert.ok(fs.existsSync(path.join(dataDir, 'train', `${st.id}.log`)), '失败应保留日志');
    trainer.dispose();
  }

  // a2) 退出码 0 + 输出 Training failed + 已有中途产物（.pth/.index）→ 仍判 error，不把中途产物当成品交付
  {
    const { trainer, st, envRoot, dataDir } = await startOne('failwithpth');
    assert.equal(st.status, 'error');
    assert.match(st.message, /[\u4e00-\u9fff]/);
    const modelsDir = path.join(envRoot, 'models');
    assert.ok(!fs.existsSync(path.join(modelsDir, 'v1.pth')), '失败不应交付中途产物 models/v1.pth');
    assert.ok(!fs.existsSync(path.join(modelsDir, 'v1.index')), '失败不应交付中途产物 models/v1.index');
    assert.equal(fs.existsSync(path.join(dataDir, 'train', 'work', st.id)), false, '失败应清 work');
    assert.ok(fs.existsSync(path.join(dataDir, 'train', `${st.id}.log`)), '失败应保留日志');
    trainer.dispose();
  }

  // b) 退出码 0 但输出 CUDA out of memory（且无产物）→ 中文显存/批大小提示
  {
    const { trainer, st } = await startOne('oom');
    assert.equal(st.status, 'error');
    assert.match(st.message, /显存/);
    assert.match(st.message, /批大小/);
    trainer.dispose();
  }

  // c) preprocess 成功但无 sliced_audios → 判失败
  {
    const dataDir = tmp('t5-nosliced');
    const envRoot = makeFakeEnv(tmp('t5-env-nosliced'));
    const dsDir = makeDataset('t5-ds-nosliced', ['a.wav']);
    const runStep = async (cmd, args) => (args[1] === 'preprocess' ? { code: 0 } : { code: 0 });
    const trainer = createTrainer({
      getConfig: () => ({ ...CFG_BASE, envRoot }),
      dir: dataDir,
      env: ENV_OFFLINE,
      log: () => {},
      deps: baseDeps({ runStep }),
    });
    await trainer.start({ consent: true, voiceName: 'v1', datasetDir: dsDir });
    const st = await waitFor(async () => {
      const s = await trainer.status();
      return s.status === 'error' ? s : null;
    });
    assert.equal(st.status, 'error');
    assert.match(st.message, /切片|预处理/);
    assert.ok(!fs.existsSync(path.join(envRoot, 'models', 'v1.pth')), '失败不应交付 .pth');
    trainer.dispose();
  }

  // d) index 缺失且兜底 index 也失败 → 仍交付 .pth，warnings 含索引缺失，hasIndex:false
  {
    const { trainer, st, envRoot } = await startOne('noindex');
    assert.equal(st.status, 'done', `应仍 done：${JSON.stringify(st)}`);
    assert.ok(fs.existsSync(path.join(envRoot, 'models', 'v1.pth')), '应交付 .pth');
    assert.ok(!fs.existsSync(path.join(envRoot, 'models', 'v1.index')), '不应有 .index');
    assert.ok(st.warnings.some((w) => w.includes('索引未生成')), `warnings 应含索引未生成：${JSON.stringify(st.warnings)}`);
    assert.equal(st.artifacts.index, '');
    const listed = applioMod.default.voices(envRoot);
    const hit = listed.find((v) => v.id === 'v1');
    assert.ok(hit && hit.hasIndex === false, `hasIndex 应为 false：${JSON.stringify(listed)}`);
    trainer.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* T6 取消与并发                                                        */
/* ------------------------------------------------------------------ */
test('T6 取消与并发：第二次 start 不重复 spawn；cancel 杀进程树（win taskkill /T /F；posix 进程组）；cancelled、无半成品、work 清理', async () => {
  const { createTrainer } = await importFresh(path.join(LIB, 'train.mjs'));
  const mkHanging = (calls) => async (cmd, args, opts) => {
    const sub = args[1];
    const exp = path.join(opts.env.APPLIO_LOGS_DIR, 'hv');
    calls.push({ cmd, args: [...args], opts });
    if (sub === 'preprocess') { writeFile(path.join(exp, 'sliced_audios', 'a.wav'), 'W'); return { code: 0 }; }
    if (sub === 'extract') {
      writeFile(path.join(exp, 'extracted', 'a.npy'), 'N');
      writeFile(path.join(exp, 'config.json'), '{}');
      writeFile(path.join(exp, 'filelist.txt'), 'x');
      return { code: 0 };
    }
    if (sub === 'train') {
      opts.onSpawn?.({ pid: 4242 });
      opts.onLine('hv | epoch=1 | step=1 | time=0.1');
      return new Promise((resolve) => {
        if (opts.signal.aborted) { resolve({ code: null, signal: 'SIGTERM' }); return; }
        opts.signal.addEventListener('abort', () => resolve({ code: null, signal: 'SIGTERM' }), { once: true });
      });
    }
    return { code: 0 };
  };

  for (const platform of ['win32', 'linux']) {
    const dataDir = tmp(`t6-${platform}`);
    const envRoot = makeFakeEnv(tmp(`t6-env-${platform}`));
    const dsDir = makeDataset(`t6-ds-${platform}`, ['a.wav']);
    const calls = [];
    const kills = [];
    const trainer = createTrainer({
      getConfig: () => ({ ...CFG_BASE, envRoot }),
      dir: dataDir,
      env: ENV_OFFLINE,
      log: () => {},
      deps: baseDeps({
        runStep: mkHanging(calls),
        platform,
        spawnKill: (cmd, args, opts) => { kills.push({ cmd, args, opts }); },
        isAlive: () => false,
      }),
    });
    const payload = { consent: true, voiceName: 'hv', datasetDir: dsDir };
    const first = await trainer.start(payload);
    assert.equal(first.started, true);
    await waitFor(async () => {
      const s = await trainer.status();
      return s.status === 'running' && s.step === 'train' && s.pid === 4242;
    });
    const nBefore = calls.length;
    assert.equal(nBefore, 3, '应已跑到 train（preprocess/extract/train）');
    const second = await trainer.start(payload);
    assert.equal(second.started, true);
    assert.match(second.message, /已有训练任务|进行中/);
    assert.equal(second.id, first.id);
    assert.equal(calls.length, nBefore, '第二次 start 不得重复 spawn');

    const c = await trainer.cancel();
    assert.equal(c.ok, true, `cancel 应成功：${JSON.stringify(c)}`);
    if (platform === 'win32') {
      const hit = kills.find((k) => k.cmd === 'taskkill');
      assert.ok(hit, `win32 应调 taskkill：${JSON.stringify(kills)}`);
      assert.deepEqual(hit.args, ['/PID', '4242', '/T', '/F']);
      assert.equal(hit.opts.shell, false);
    } else {
      const hit = kills.find((k) => k.cmd === 'kill');
      assert.ok(hit, `posix 应调 kill：${JSON.stringify(kills)}`);
      assert.ok(hit.args.includes('-4242'), `posix 应杀进程组 -4242：${JSON.stringify(hit.args)}`);
    }
    const st = await trainer.status();
    assert.equal(st.status, 'cancelled');
    assert.match(st.message, /取消/);
    assert.ok(!fs.existsSync(path.join(envRoot, 'models', 'hv.pth')), '取消不应写半成品 .pth');
    assert.ok(!fs.existsSync(path.join(envRoot, 'models', 'hv.index')), '取消不应写半成品 .index');
    assert.ok(!fs.existsSync(path.join(dataDir, 'train', 'work', first.id)), '取消应清 work');
    assert.ok(fs.existsSync(path.join(dataDir, 'train', `${first.id}.log`)), '取消应保留日志');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await trainer.status()).status, 'cancelled', '后台收尾不得覆盖 cancelled');
    const again = await trainer.cancel();
    assert.equal(again.ok, false);
    assert.match(again.message, /当前没有进行中的训练/);
    trainer.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* T7 崩溃恢复                                                          */
/* ------------------------------------------------------------------ */
test('T7 崩溃恢复：pid 不存在 → error 并清 work；pid 存活但无句柄 → 保持 running 并提示；无记录 → idle', async () => {
  const { createTrainer, TRAIN_STEPS } = await importFresh(path.join(LIB, 'train.mjs'));
  const mkState = (id, pid) => ({
    id,
    status: 'running',
    voiceId: 'v',
    backend: 'rvc-applio',
    params: { sampleRate: 40000, epochs: 200, batchSize: 4, saveEvery: 50, lowVram: false, cpuCores: 4 },
    dataset: { source: 'dir', files: 1, bytes: 4, estSec: 300, warnings: [] },
    step: 'preprocess',
    steps: TRAIN_STEPS.map((s, i) => ({
      key: s.key, label: s.label, status: i === 0 ? 'done' : i === 1 ? 'running' : 'pending', startedAt: 0, finishedAt: 0,
    })),
    progress: { epoch: 0, totalEpoch: 200, percent: 5 },
    pid,
    logTail: [],
    warnings: [],
    startedAt: 1, updatedAt: 1, finishedAt: 0, error: '',
    artifacts: { pth: '', index: '', pthBytes: 0, indexBytes: 0 },
    message: '训练中',
  });

  // ① pid 不存在
  {
    const dataDir = tmp('t7-dead');
    const envRoot = makeFakeEnv(tmp('t7-env-dead'));
    writeFile(path.join(dataDir, 'train.json'), JSON.stringify(mkState('tr-dead', 999999)));
    const work = path.join(dataDir, 'train', 'work', 'tr-dead');
    writeFile(path.join(work, 'partial.bin'), 'x');
    const trainer = createTrainer({
      getConfig: () => ({ ...CFG_BASE, envRoot }),
      dir: dataDir,
      env: ENV_OFFLINE,
      log: () => {},
      deps: baseDeps({ isAlive: () => false }),
    });
    const st = trainer.status();
    assert.equal(st.status, 'error');
    assert.match(st.message, /不在|中断|重新开始/);
    assert.ok(!fs.existsSync(work), '应清 work');
    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'train.json'), 'utf8'));
    assert.equal(disk.status, 'error');
    trainer.dispose();
  }

  // ② pid 存活但无句柄 → 保持 running 并提示
  {
    const dataDir = tmp('t7-alive');
    const envRoot = makeFakeEnv(tmp('t7-env-alive'));
    writeFile(path.join(dataDir, 'train.json'), JSON.stringify(mkState('tr-alive', 4321)));
    const work = path.join(dataDir, 'train', 'work', 'tr-alive');
    writeFile(path.join(work, 'partial.bin'), 'x');
    const trainer = createTrainer({
      getConfig: () => ({ ...CFG_BASE, envRoot }),
      dir: dataDir,
      env: ENV_OFFLINE,
      log: () => {},
      deps: baseDeps({ isAlive: () => true }),
    });
    const st = trainer.status();
    assert.equal(st.status, 'running');
    assert.match(st.message, /后台运行|等待|取消/);
    assert.ok(fs.existsSync(work), '进程存活时不应清 work');
    trainer.dispose();
  }

  // ③ 无 train.json → idle
  {
    const dataDir = tmp('t7-idle');
    const trainer = createTrainer({
      getConfig: () => ({ ...CFG_BASE, envRoot: tmp('t7-env-idle') }),
      dir: dataDir,
      env: ENV_OFFLINE,
      log: () => {},
      deps: baseDeps(),
    });
    const st = trainer.status();
    assert.equal(st.status, 'idle');
    assert.deepEqual(st.steps, []);
    assert.deepEqual(st.logTail, []);
    trainer.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* T8 actions-v5 集成                                                   */
/* ------------------------------------------------------------------ */
test('T8 actions-v5 集成：voices 的 train-* op + status(bootstrap).train；既有 voices 行为不变', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const { TRAIN_STEPS } = await importFresh(path.join(LIB, 'train.mjs'));

  // A. 空环境：既有行为不变 + idle train
  {
    const dataDir = tmp('t8-empty-data');
    const envRoot = tmp('t8-empty-env');
    const actions = mod.createActions({
      config: { engine: 'rvc', rvcBackend: 'applio', envRoot },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir, PATH: '' },
      root: EXT,
    });
    const none = await actions.voices();
    assert.equal(none.ok, false, 'voices() 无参空环境仍应 ok:false');
    assert.match(none.message, /还没有音色/);
    const list = await actions.voices({ op: 'list' });
    assert.equal(list.ok, true);
    assert.deepEqual(list.data, []);
    const boot = await actions.status({ bootstrap: true });
    assert.equal(boot.ok, true);
    assert.equal(boot.data.train.status, 'idle');
    assert.ok(Array.isArray(boot.data.voices));
    const cancel = await actions.voices({ op: 'train-cancel' });
    assert.equal(cancel.ok, false);
    assert.match(cancel.message, /当前没有进行中的训练/);
  }

  // B. 齐备环境：preflight → start → poll → done → list；import/delete 不变
  {
    const dataDir = tmp('t8-data');
    const envRoot = makeFakeEnv(tmp('t8-env'));
    const dsDir = makeDataset('t8-ds', ['a.wav']);
    const expOf = (opts) => path.join(opts.env.APPLIO_LOGS_DIR, 'act-voice');
    const runStep = async (cmd, args, opts) => {
      const sub = args[1];
      if (sub === 'preprocess') { writeFile(path.join(expOf(opts), 'sliced_audios', 'a.wav'), 'W'); return { code: 0 }; }
      if (sub === 'extract') {
        writeFile(path.join(expOf(opts), 'extracted', 'a.npy'), 'N');
        writeFile(path.join(expOf(opts), 'config.json'), '{}');
        writeFile(path.join(expOf(opts), 'filelist.txt'), 'x');
        return { code: 0 };
      }
      if (sub === 'train') {
        opts.onLine('act-voice | epoch=20 | step=9 | time=1');
        writeFile(path.join(expOf(opts), 'act-voice_20e_9s.pth'), fakePth());
        return { code: 0 };
      }
      if (sub === 'index') { writeFile(path.join(expOf(opts), 'act-voice.index'), 'IDX'); return { code: 0 }; }
      return { code: 0 };
    };
    const actions = mod.createActions({
      config: { engine: 'rvc', rvcBackend: 'applio', envRoot },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir, PATH: '', SONG_COVER_PYTHON: '' },
      root: EXT,
      deps: { trainDeps: baseDeps({ runStep, audio: { probeDuration: async () => 300 } }) },
    });

    const pre = await actions.voices({ op: 'train-preflight', voiceName: 'act-voice', datasetDir: dsDir });
    assert.equal(pre.ok, true, `preflight 应 ok：${JSON.stringify(pre)}`);
    assert.equal(pre.data.ok, true);
    assert.equal(pre.data.checks.deps, true);

    const noConsent = await actions.voices({ op: 'train-start', voiceName: 'act-voice', datasetDir: dsDir });
    assert.equal(noConsent.ok, false);
    assert.match(noConsent.message, /只训练你有权使用的声音/);

    const started = await actions.voices({
      op: 'train-start', consent: true, voiceName: 'act-voice', datasetDir: dsDir,
      sampleRate: 40000, epochs: 20, batchSize: 4, lowVram: false,
    });
    assert.equal(started.ok, true, `train-start 应 ok：${JSON.stringify(started)}`);
    assert.equal(started.data.started, true);
    assert.equal(started.data.voiceId, 'act-voice');
    assert.match(started.data.id, /^tr-/);

    const done = await waitFor(async () => {
      const p = await actions.voices({ op: 'train-poll' });
      return p.ok && p.data && p.data.status === 'done' ? p.data : null;
    });
    assert.equal(done.status, 'done');
    assert.equal(done.steps.length, TRAIN_STEPS.length);
    assert.ok(done.steps.every((s) => s.status === 'done'));
    assert.ok(fs.existsSync(path.join(envRoot, 'models', 'act-voice.pth')));
    assert.ok(fs.existsSync(path.join(envRoot, 'models', 'act-voice.index')));

    const boot = await actions.status({ bootstrap: true });
    assert.equal(boot.ok, true);
    assert.equal(boot.data.train.status, 'done');
    assert.ok(boot.data.voices.some((v) => v.id === 'act-voice' && v.hasIndex === true), `bootstrap.voices 应含新音色：${JSON.stringify(boot.data.voices)}`);

    const list = await actions.voices({ op: 'list' });
    assert.equal(list.ok, true);
    assert.ok(list.data.some((v) => v.id === 'act-voice' && v.backend === 'rvc-applio' && v.hasIndex === true));

    const dup = await actions.voices({ op: 'train-start', consent: true, voiceName: 'act-voice', datasetDir: dsDir });
    assert.equal(dup.ok, false);
    assert.match(dup.message, /已有同名音色/);

    // 既有 import / delete 不变
    const imp = await actions.voices({ op: 'import', filename: 'imp-voice.pth', data: fakePth().toString('base64') });
    assert.equal(imp.ok, true, `import 应 ok：${JSON.stringify(imp)}`);
    assert.ok(fs.existsSync(path.join(envRoot, 'models', 'imp-voice.pth')));
    const del = await actions.voices({ op: 'delete', id: 'imp-voice' });
    assert.equal(del.ok, true, `delete 应 ok：${JSON.stringify(del)}`);
    assert.ok(!fs.existsSync(path.join(envRoot, 'models', 'imp-voice.pth')));
    const list2 = await actions.voices({ op: 'list' });
    assert.ok(list2.data.some((v) => v.id === 'act-voice'), '删除 imp-voice 不应影响训练出的 act-voice');
  }
});

/* ------------------------------------------------------------------ */
/* T9 面板静态                                                          */
/* ------------------------------------------------------------------ */
test('T9 面板静态：#trainCard/data-panel=train、训练控件唯一 id+仅 data-role、ROLES 与脚本引用、合规文案、无外观/存储/失效 token、plugin.json 不变', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  const cardMatch = html.match(/<section\b[^>]*id="trainCard"[^>]*>[\s\S]*?<\/section>/);
  assert.ok(cardMatch, '应有 <section id="trainCard">');
  assert.match(cardMatch[0], /data-panel="train"/, 'trainCard 应 data-panel="train"');
  assert.ok(html.indexOf('id="trainCard"') > html.indexOf('data-panel="voices"'), 'trainCard 应在音色卡片之后');
  assert.ok(html.indexOf('id="trainCard"') < html.indexOf('data-panel="sound"'), 'trainCard 应在声音卡片之前');

  const trainTags = tagsOf(cardMatch[0]);
  const roles = new Set();
  const trainIds = [];
  for (const tag of trainTags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `训练控件缺 id：${tag}`);
    trainIds.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `训练控件 ${id} 必须且只能有一种绑定，实际 ${bind.join(',') || '无'}`);
    assert.equal(bind[0], 'data-role', `训练控件 ${id} 应只用 data-role 绑定`);
    roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(trainIds).size, trainIds.length, '训练控件 id 不许重复');
  const allIds = tags.map((t) => attr(t, 'id')).filter(Boolean);
  assert.equal(new Set(allIds).size, allIds.length, '全页控件 id 不许重复');

  for (const need of [
    'train-preset', 'train-name', 'train-dataset', 'train-zip', 'train-sr', 'train-epochs',
    'train-batch', 'train-lowvram', 'train-consent', 'train-start', 'train-cancel', 'train-copy-error',
  ]) {
    assert.ok(roles.has(need), `训练卡片缺少 data-role="${need}" 控件`);
  }
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES 数组');
  for (const r of roles) {
    assert.ok(rolesMatch[1].includes(`'${r}'`) || rolesMatch[1].includes(`"${r}"`), `ROLES 应含 ${r}`);
    assert.match(js, new RegExp(`['"]${r}['"]`), `脚本应引用 ${r}`);
  }
  assert.ok(!/data-act\s*=\s*"train"/.test(html), '不得出现 data-act="train"（路线 B′）');

  for (const id of ['trainTitle', 'trainEngineHint', 'trainHint', 'trainBar', 'trainSteps', 'trainMsg', 'trainLogTail']) {
    assert.ok(html.includes(`id="${id}"`), `应有 #${id}`);
  }
  assert.match(cardMatch[0], /<progress\b[^>]*id="trainBar"/, '#trainBar 应为 progress');
  assert.match(cardMatch[0], /<ol\b[^>]*id="trainSteps"/, '#trainSteps 应为 ol');

  for (const kw of [
    '训练音色', '只训练你有权使用的声音（自己或已获明确授权）', '不得用于冒充他人或违法用途',
    '只支持 RVC · Applio', '10–30 分钟', '1–6 小时', '不要关机/睡眠', '训练期间请勿',
  ]) {
    assert.ok(html.includes(kw), `page.html 应含关键词「${kw}」`);
  }
  assert.ok(js.includes('当前引擎/后端不是 RVC · Applio'), '脚本应含训练引擎不匹配提示');

  const presetBlock = cardMatch[0].match(/<select\b[^>]*id="train-preset"[^>]*>[\s\S]*?<\/select>/);
  assert.ok(presetBlock, '应有 #train-preset select');
  const presetOpts = [...presetBlock[0].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)].map((m) => ({ attrs: m[1], text: m[2] }));
  const appOpt = presetOpts.find((o) => /value="rvc-applio"/.test(o.attrs));
  assert.ok(appOpt && !/\bdisabled\b/.test(appOpt.attrs) && /\bselected\b/.test(appOpt.attrs), 'rvc-applio 选项应可选且默认选中');
  for (const v of ['rvc-webui', 'ddsp', 'sovits']) {
    const o = presetOpts.find((x) => new RegExp(`value="${v}"`).test(x.attrs));
    assert.ok(o && /\bdisabled\b/.test(o.attrs), `${v} 选项应 disabled`);
  }
  const srBlock = cardMatch[0].match(/<select\b[^>]*id="train-sr"[^>]*>[\s\S]*?<\/select>/);
  assert.ok(srBlock, '应有 #train-sr select');
  const srOpts = [...srBlock[0].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)].map((m) => ({ attrs: m[1], text: m[2] }));
  const enabledSr = srOpts.filter((o) => !/\bdisabled\b/.test(o.attrs));
  assert.equal(enabledSr.length, 1, 'train-sr 只应有一个可选采样率');
  assert.match(enabledSr[0].attrs, /value="40000"/, '唯一可选采样率应为 40000');

  assert.match(js, /action\(\s*'voices'\s*,\s*\{\s*op:\s*'train-poll'\s*\}/, "脚本应轮询 action('voices', { op: 'train-poll' })");
  assert.ok(js.includes("'train-preflight'") && js.includes("'train-start'") && js.includes("'train-cancel'"), '脚本应调用 train-preflight/start/cancel');
  assert.match(js, /setInterval\([\s\S]{0,200}?,\s*2000\)/, '训练轮询应为 2000ms setInterval');
  assert.match(js, /async function boot\s*\([\s\S]*?pollTrain\(/, 'boot() 应调 pollTrain');

  for (const gone of ['localStorage', 'appearance-pick', 'data-appearance', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary', 'value="self"']) {
    assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  }
  for (const keep of [
    'GPT-SoVITS', '语音模块', '不能直接', 'DDSP-SVC', 'so-vits-svc', 'G_*.pth', 'config.json',
    '准备 SVC 环境', '一键安装', '服务插件', 'syncEngineUi', 'disabledBanner', 'ffmpegHint',
    'modelGuide', 'engine-preset', 'voiceImportHint', 'copy-sources',
  ]) {
    assert.ok(html.includes(keep), `page.html 应保留既有字串「${keep}」`);
  }
  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
  assert.equal((m.ui.actions || []).length, 9, 'plugin.json 仍 9 actions');
  assert.equal(Object.keys(m.config || {}).length, 19, 'plugin.json 仍 19 config 键');
  assert.equal(m.version, '0.1.0');
  assert.deepEqual(m.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write']);
});

/* ------------------------------------------------------------------ */
/* T10 文档 / 契约 / 无 CRLF / 真机声明                                  */
/* ------------------------------------------------------------------ */
test('T10 文档/契约/无 CRLF/真机声明：README 含训练小节与依赖/预训练；CONTRACT 含 S12 追加；不跑真实 GPU 训练', () => {
  const readme = fs.readFileSync(path.join(EXT, 'README.md'), 'utf8');
  for (const must of ['训练自己的音色', '只训练你有权使用的声音', 'lib/train.mjs', 'test/train.mjs', 'scikit-learn', 'f0G40k', 'f0D40k', '只支持 RVC · Applio']) {
    assert.ok(readme.includes(must), `README.md 应含「${must}」`);
  }
  const contract = fs.readFileSync(path.join(LIB, 'CONTRACT.md'), 'utf8');
  assert.ok(contract.includes('## S12 追加'), 'CONTRACT.md 应含「## S12 追加」');
  for (const must of ['TRAIN_STEPS', 'train-preflight', 'train-start', 'train-poll', 'train-cancel', 'voiceDirOf', 'trainFile', 'scikit-learn', 'f0G40k']) {
    assert.ok(contract.includes(must), `CONTRACT S12 段应含「${must}」`);
  }
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
  // 真机声明：真实 GPU 训练 / OOM / 取消释放显存 / 旧环境重跑一键安装补齐 需真机与网络，本套件不跑；
  // 替代验证：T1–T9 离线 mock + 源码走查（见 handoff/S12-songcover-training/report.md §⑥/§⑦）。
  assert.ok(true, '真实 GPU 训练未做，如实声明');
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
