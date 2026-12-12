#!/usr/bin/env node
/**
 * S04 · 引擎适配器测试（T1–T10）
 * ==============================
 * 跑法：node plugins/song-cover/test/engines.mjs
 * 修前必红：把本文件单独放到基线 ff59490 的独立 worktree 根下（改名 _s04_preflight.mjs）跑，
 *          T1–T9 应红（四个桩方法体抛「S04 实现中」），T10 应绿（回归锁）。
 *
 * 测试不依赖框架夹具、不改既有断言；所有临时文件放 os.tmpdir()。
 * convert 的 spawn 用 SONG_COVER_PYTHON=process.execPath + CJS 探针脚本做纯黑盒拦截：
 * 探针把 argv / cwd 写进 JSON，stdout/stderr 各打一个标记，借此断言 argv 顺序、cwd、
 * 禁 shell（含空格参数不被拆）、stderr 喂给 log。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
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
const ENGINES = path.join(ROOT, 'plugins', 'song-cover', 'lib', 'engines');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const engine = (id) => importFresh(path.join(ENGINES, `${id}.mjs`)).then((m) => m.default);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s04-${tag}-`));

const IDS = ['rvc-applio', 'rvc-webui', 'svc-ddsp', 'sovits'];
const EXPECT_ENGINE = { 'rvc-applio': 'rvc', 'rvc-webui': 'rvc', 'svc-ddsp': 'svc', sovits: 'svc' };

/* --------------------------- 测试辅助 --------------------------- */

/** 造一个最小 zip（store/deflate 均可），供 importVoice 的 zip 分支测试。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data));
    const body = e.method === 8 ? deflateRawSync(raw) : raw;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0, 6); head.writeUInt16LE(e.method || 0, 8);
    head.writeUInt32LE(0, 14); head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(name.length, 26);
    const l = Buffer.concat([head, name, body]); locals.push(l);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0, 8); c.writeUInt16LE(e.method || 0, 10);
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

/** 伪 .pth：>1MB 且 PK 开头（PyTorch zip 魔数）。 */
function fakePth(fill = 0) {
  const b = Buffer.alloc(1024 * 1024 + 32, fill);
  b[0] = 0x50; b[1] = 0x4b;
  return b;
}

/** 探针脚本（CJS）：记录 argv/cwd 到 PROBE_RECORD，stdout/stderr 各打一个标记。 */
const PROBE = [
  "const fs = require('node:fs');",
  "fs.writeFileSync(process.env.PROBE_RECORD, JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd() }));",
  "process.stdout.write('STDOUT_MARK\\n');",
  "process.stderr.write('STDERR_MARK\\n');",
].join('\n');

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const snap = path.join(os.tmpdir(), `s04-snap-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const add = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', snap, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (add.status !== 0) {
    try { fs.rmSync(snap, { recursive: true, force: true }); } catch { /* 尽力 */ }
    return { status: add.status, stdout: '', stderr: add.stderr || '' };
  }
  try { return fn(snap); } finally {
    spawnSync('git', ['worktree', 'remove', '--force', snap], { cwd: ROOT, encoding: 'utf8' });
    try { fs.rmSync(snap, { recursive: true, force: true }); } catch { /* 尽力 */ }
  }
}

/* ------------------------------------------------------------------ */

test('T1 四模块默认导出形状齐全，且无桩残留', async () => {
  for (const id of IDS) {
    const mod = await engine(id);
    assert.equal(typeof mod, 'object', `${id} 默认导出应是对象`);
    assert.equal(typeof mod.id, 'string', `${id}.id`);
    assert.equal(typeof mod.engine, 'string', `${id}.engine`);
    for (const m of ['voices', 'importVoice', 'probe', 'convert', 'explainError', 'install']) {
      assert.equal(typeof mod[m], 'function', `${id}.${m} 应是函数`);
    }
    assert.ok(Array.isArray(mod.installSteps), `${id}.installSteps 应是数组`);
    const src = fs.readFileSync(path.join(ENGINES, `${id}.mjs`), 'utf8');
    assert.ok(!src.includes('S04 实现中'), `${id} 文件仍残留桩标记`);
  }
});

test('T2 id / engine 值正确（rvc-applio+rvc-webui→rvc，svc-ddsp+sovits→svc）', async () => {
  for (const id of IDS) {
    const mod = await engine(id);
    assert.equal(mod.id, id, `${id}.id 值`);
    assert.equal(mod.engine, EXPECT_ENGINE[id], `${id}.engine 值`);
  }
});

test('T3 voices() 对临时目录假模型列出正确形状（含 index 配对 / 无 index）', async () => {
  // rvc-applio: root/models 下 .pth + 同名 .index 配对
  {
    const root = tmp('voices-applio');
    const models = path.join(root, 'models'); fs.mkdirSync(models, { recursive: true });
    fs.writeFileSync(path.join(models, 'a.pth'), 'x');
    fs.writeFileSync(path.join(models, 'a.index'), 'x');
    fs.writeFileSync(path.join(models, 'b.pth'), 'x');
    const list = await (await engine('rvc-applio')).voices(root);
    assert.equal(list.length, 2);
    const a = list.find((v) => v.id === 'a');
    const b = list.find((v) => v.id === 'b');
    assert.equal(a.engine, 'rvc'); assert.equal(a.backend, 'rvc-applio');
    assert.equal(a.hasIndex, true); assert.ok(path.isAbsolute(a.files.pth)); assert.ok(a.files.index);
    assert.equal(b.hasIndex, false); assert.equal(b.files.index, '');
  }
  // svc-ddsp: root/ddsp/voices/<id>/{model.pt,config.yaml}
  {
    const root = tmp('voices-ddsp');
    const v = path.join(root, 'ddsp', 'voices', 'singer'); fs.mkdirSync(v, { recursive: true });
    fs.writeFileSync(path.join(v, 'model.pt'), 'x');
    fs.writeFileSync(path.join(v, 'config.yaml'), 'x');
    const list = await (await engine('svc-ddsp')).voices(root);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'singer');
    assert.equal(list[0].engine, 'svc'); assert.equal(list[0].backend, 'svc-ddsp');
    assert.equal(list[0].hasIndex, false);
    assert.ok(path.isAbsolute(list[0].files.pt)); assert.ok(list[0].files.yaml);
  }
});

test('T4 importVoice 导入 .pth（魔数）/ zip（Node 生成）/ 非法文件名穿越被拒', async () => {
  const applio = await engine('rvc-applio');
  const dir = tmp('import-applio'); fs.mkdirSync(dir, { recursive: true });
  // 裸 .pth（PK 魔数、>1MB）
  const pth = fakePth();
  assert.equal(applio.importVoice(dir, 'voice_one.pth', pth).ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'voice_one.pth')));
  // zip（单音色 + index，自动改名配对）
  const zip = makeZip([
    { name: 'pack/model.pth', data: fakePth(7) },
    { name: 'pack/model.index', data: Buffer.from('idx') },
  ]);
  assert.equal(applio.importVoice(dir, 'pack.zip', zip).ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'model.pth')));
  assert.ok(fs.existsSync(path.join(dir, 'model.index')));
  // 非法文件名穿越：不得写出 dir 之外
  const outside = path.join(path.dirname(dir), 'evil_escape.pth');
  try { fs.unlinkSync(outside); } catch { /* 本就不存在 */ }
  applio.importVoice(dir, '../../evil_escape.pth', fakePth());
  assert.equal(fs.existsSync(outside), false, '穿越文件名不得写到 dir 之外');
});

test('T5 probe()：空目录 ready:false 且 parts 逐项；伪造齐备目录 ready:true', async () => {
  const applio = await engine('rvc-applio');
  const empty = tmp('probe-empty');
  const r0 = applio.probe(empty);
  assert.equal(r0.ready, false);
  assert.ok(r0.parts && typeof r0.parts === 'object');
  const keys = Object.keys(r0.parts);
  assert.ok(keys.length >= 3, 'parts 应逐项列出');
  assert.ok(keys.every((k) => r0.parts[k] === false), '空目录各项应为 false');
  assert.equal(typeof r0.message, 'string');

  // 伪造齐备目录（probe 查 python / core.py / rmvpe.pt / contentvec pytorch_model.bin）
  const full = tmp('probe-full');
  fs.mkdirSync(path.join(full, 'env', 'Scripts'), { recursive: true });
  fs.writeFileSync(path.join(full, 'env', 'Scripts', 'python.exe'), 'x');
  fs.mkdirSync(path.join(full, 'Applio', 'rvc', 'models', 'predictors'), { recursive: true });
  fs.writeFileSync(path.join(full, 'Applio', 'core.py'), 'x');
  fs.writeFileSync(path.join(full, 'Applio', 'rvc', 'models', 'predictors', 'rmvpe.pt'), 'x');
  fs.mkdirSync(path.join(full, 'Applio', 'rvc', 'models', 'embedders', 'contentvec'), { recursive: true });
  fs.writeFileSync(path.join(full, 'Applio', 'rvc', 'models', 'embedders', 'contentvec', 'pytorch_model.bin'), 'x');
  const r1 = applio.probe(full);
  assert.equal(r1.ready, true, JSON.stringify(r1.parts));
  assert.ok(Object.values(r1.parts).every(Boolean));
});

test('T6 convert()：spawn 参数数组 / 禁 shell / argv 顺序 / cwd / stderr 喂 log', async () => {
  const cases = [
    {
      id: 'rvc-applio', project: 'Applio', script: 'core.py',
      voice: { id: 'v', files: { pth: 'C:\\path with space\\v.pth', index: 'C:\\idx\\v.index' } },
      want: (inOut) => [inOut.script, 'infer', '--input-path', inOut.input, '--output-path', inOut.output,
        '--pth-path', 'C:\\path with space\\v.pth', '--index-path', 'C:\\idx\\v.index',
        '--pitch', '3', '--index-rate', '0.5', '--protect', '0.33', '--f0-method', 'rmvpe', '--export-format', 'WAV'],
    },
    {
      id: 'rvc-webui', project: 'webui', script: 'tools/infer_cli.py',
      voice: { id: 'v', files: { pth: 'C:\\m\\w.pth', index: 'C:\\idx\\w.index' } },
      want: (inOut) => [inOut.script, '--input_path', inOut.input, '--opt_path', inOut.output,
        '--f0up_key', '3', '--model_name', 'C:\\m\\w.pth', '--index_path', 'C:\\idx\\w.index', '--f0method', 'rmvpe'],
    },
    {
      id: 'svc-ddsp', project: 'ddsp', script: 'main_reflow.py',
      voice: { id: 'v', files: { pt: 'C:\\m\\v.pt', yaml: 'C:\\m\\v.yaml' } },
      want: (inOut) => [inOut.script, '-i', inOut.input, '-m', 'C:\\m\\v.pt', '-o', inOut.output,
        '-k', '3', '-id', '0', '-step', '30', '-method', 'rk4', '-ts', '0.0'],
    },
    {
      id: 'sovits', project: 'sovits', script: 'inference_main.py',
      voice: { id: 'v', files: { pth: 'C:\\m\\G_44k.pth', config: 'C:\\m\\config.json' } },
      want: (inOut) => [inOut.script, '-m', 'C:\\m\\G_44k.pth', '-c', 'C:\\m\\config.json',
        '-n', 'in.wav', '-t', '3', '-s', '0'],
    },
  ];
  const savedPy = process.env.SONG_COVER_PYTHON;
  process.env.SONG_COVER_PYTHON = process.execPath;
  try {
    for (const c of cases) {
      const mod = await engine(c.id);
      const root = tmp(`conv-${c.id}`);
      const proj = path.join(root, c.project);
      fs.mkdirSync(proj, { recursive: true });
      fs.mkdirSync(path.join(proj, path.dirname(c.script)), { recursive: true });
      fs.writeFileSync(path.join(proj, c.script), PROBE);
      const record = path.join(root, 'record.json');
      const input = path.join(root, 'in.wav');
      const output = path.join(root, 'out.wav');
      fs.writeFileSync(input, 'RIFF');
      fs.writeFileSync(output, 'RIFF'); // convert 会确认 output 存在
      process.env.PROBE_RECORD = record;

      const lines = [];
      const ret = await mod.convert({
        input, output, voice: c.voice, pitch: 3, root,
        log: (line) => lines.push(String(line)),
      });
      assert.equal(ret, output, `${c.id} convert 应返回 output`);
      const rec = JSON.parse(fs.readFileSync(record, 'utf8'));
      // node 把相对脚本路径解析成绝对路径写入 process.argv[1]
      assert.deepEqual(rec.argv, c.want({ script: path.join(proj, c.script), input, output }), `${c.id} argv 顺序`);
      assert.equal(rec.cwd, proj, `${c.id} cwd（禁 shell 由空格参数不拆分间接证明）`);
      assert.ok(lines.includes('STDERR_MARK'), `${c.id} stderr 行应喂给 log`);
    }
    // 四个引擎源码不得有 console.log（stdout 是 MCP 协议通道）
    for (const id of IDS) {
      const src = fs.readFileSync(path.join(ENGINES, `${id}.mjs`), 'utf8');
      assert.ok(!src.includes('console.log('), `${id} 不得 console.log 污染 stdout`);
    }
  } finally {
    if (savedPy === undefined) delete process.env.SONG_COVER_PYTHON; else process.env.SONG_COVER_PYTHON = savedPy;
    delete process.env.PROBE_RECORD;
  }
});

test('T7 installSteps 非空且每步是字符串；install() 调 onProgress 且返回 {ok,message}', async () => {
  for (const id of IDS) {
    const mod = await engine(id);
    assert.ok(mod.installSteps.length >= 1, `${id} installSteps 非空`);
    for (const s of mod.installSteps) assert.equal(typeof s, 'string', `${id} installSteps 元素是字符串`);
  }
  const applio = await engine('rvc-applio');
  const root = tmp('install');
  // 利用 fetchFile「目标已存在且非空就跳过」的契约预置文件，避免真下载（mock fetch）。
  const downloads = path.join(root, 'downloads'); fs.mkdirSync(downloads, { recursive: true });
  fs.writeFileSync(path.join(downloads, 'applio.zip'), 'PK-preplaced');
  for (const rel of [
    'rvc/models/predictors/rmvpe.pt',
    'rvc/models/embedders/contentvec/config.json',
    'rvc/models/embedders/contentvec/pytorch_model.bin',
  ]) {
    const f = path.join(root, 'Applio', rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'preplaced');
  }
  let calls = 0;
  const result = await applio.install(root, {}, () => { calls += 1; });
  assert.ok(calls >= 1, 'install 至少报一次进度');
  assert.equal(typeof result.ok, 'boolean');
  assert.equal(typeof result.message, 'string');
});

test('T8 explainError 七类原始报错映射到中文，不含路径/英文原文', async () => {
  const applio = await engine('rvc-applio');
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
    assert.equal(typeof out, 'string');
    assert.ok(out.includes(kw), `「${raw}」应含关键词「${kw}」，实得「${out}」`);
    assert.ok(!/C:\\|C:\//.test(out), `「${raw}」不得外泄路径`);
    assert.ok(!out.includes(raw), `「${raw}」不得回显英文原文`);
  }
});

test('T9 SVC 导入 .pth 被拒并中文提示（不能拿 RVC 模型喂 SVC）', async () => {
  const ddsp = await engine('svc-ddsp');
  const dir = tmp('import-svc'); fs.mkdirSync(dir, { recursive: true });
  const r = ddsp.importVoice(dir, 'rvc_model.pth', fakePth());
  assert.equal(r.ok, false, '裸 .pth 必须被拒');
  assert.equal(typeof r.message, 'string');
  assert.ok(/[一-龥]/.test(r.message), '拒绝提示须含中文');
  assert.ok(/pth|RVC|rvc|\.pt/.test(r.message), '提示应点明需要 .pt/.yaml');
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.pth')).length, 0, '不应写入 .pth');
});

test('T10 全仓 ext-contract 与 build-index --check（各自独立干净检出，回归锁）', () => {
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
});
