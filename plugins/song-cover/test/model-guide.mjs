#!/usr/bin/env node
/**
 * S11 · 音色模型获取指引 / 引擎预设 / 动态导入格式 / 音色目录一致性测试（T1–T10）
 * ==================================================================================
 * 跑法：node plugins/song-cover/test/model-guide.mjs
 *
 * T1–T4 静态断言 page.html 的指引 / 目录格式 / 引擎预设 / 动态 accept 与复制来源；
 * T5 真实引擎适配器目录对照；T6 真引擎 createPipeline 四引擎「导入→列表→删除」集成；
 * T7 actions-v5 音色导入/列表/删除（含当前引擎与目标音色后端不一致的删除）；
 * T8 文档 / 契约 / 清单；T9/T10 回归锁（干净 HEAD worktree index --check + ext-contract、
 * 真机声明 + 无 CRLF，基线本来就绿，改后仍绿）。
 *
 * 修前必红：把本文件单独放到基线 75b9d89 的独立 worktree（只放新测试）跑，
 *          T1–T4、T6–T8 应红（旧页面无指引/预设/动态格式、importModels/deleteVoice 落
 *          dataDir/voices/{rvc,svc} 与引擎读取目录不一致、actions-v5 不按后端定位、
 *          文档缺 S11 内容），T5/T9/T10 应绿。原始输出见
 *          handoff/S11-songcover-model-guide/red-before.txt。
 *
 * 跨平台（CI Ubuntu + Windows）：临时目录用 os.tmpdir()，不起真实 HTTP；
 * 不重跑既有套件（align.mjs / panel.mjs 已覆盖）。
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
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s11-${tag}-`));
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

/** 极简 store 模式 zip 生成（照 engines.mjs 的 makeZip，跨平台不依赖外部命令）。 */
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's11-snap-'));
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

/* ------------------------------------------------------------------ */
/* T1 指引区静态                                                        */
/* ------------------------------------------------------------------ */
test('T1 音色模型从哪来指引：details#modelGuide、关键词、Hugging Face/GitHub 外链与安全属性', () => {
  const html = page();
  const m = html.match(/<details\b[^>]*id="modelGuide"[^>]*>[\s\S]*?<\/details>/);
  assert.ok(m, 'page.html 应有 <details id="modelGuide"> 指引区');
  const block = m[0];
  const summary = block.match(/<summary>([\s\S]*?)<\/summary>/);
  assert.ok(summary && summary[1].includes('音色模型从哪来'), '<summary> 应含「音色模型从哪来」');

  for (const kw of ['自己训练', '社区', 'Hugging Face', 'GitHub', 'Applio', 'RVC-WebUI', 'DDSP-SVC', 'so-vits-svc', 'GPT-SoVITS', '不能直接', '授权', '合规', 'RTX 4060', '显存']) {
    assert.ok(block.includes(kw), `指引区应含关键词「${kw}」`);
  }
  assert.ok(block.includes('不得使用未经授权') || block.includes('合规'), '指引区应写明合规红线');
  for (const url of [
    'huggingface.co/models?search=rvc',
    'huggingface.co/models?search=so-vits-svc',
    'huggingface.co/models?search=ddsp-svc',
    'github.com/IAHispano/Applio',
    'github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI',
    'github.com/yxlllc/DDSP-SVC',
    'github.com/svc-develop-team/so-vits-svc',
  ]) {
    assert.ok(block.includes(url), `指引区应含链接 ${url}`);
  }
  const anchors = [...block.matchAll(/<a\b[^>]*>/gi)].map((x) => x[0]);
  assert.ok(anchors.length >= 7, `指引区应有至少 7 个外链，实际 ${anchors.length}`);
  for (const a of anchors) {
    assert.match(a, /\btarget="_blank"/, `外链应 target="_blank"：${a}`);
    assert.match(a, /\brel="noopener noreferrer"/, `外链应 rel="noopener noreferrer"：${a}`);
  }
  assert.ok(!/href\s*=\s*"javascript:/i.test(html), '不应出现 javascript: 链接');
});

/* ------------------------------------------------------------------ */
/* T2 目录与格式                                                        */
/* ------------------------------------------------------------------ */
test('T2 指引给出各引擎准确目录与格式（models / webui weights+indices / ddsp voices / sovits logs）', () => {
  const html = page();
  for (const must of [
    '<环境根>/models', 'webui/assets/weights', 'webui/assets/indices', 'ddsp/voices', 'sovits/logs/44k',
    '.pth', '.index', '.pt', '.yaml', 'G_*.pth', 'config.json', 'model.pt', 'config.yaml',
  ]) {
    assert.ok(html.includes(must), `page.html 应含目录/格式「${must}」`);
  }
});

/* ------------------------------------------------------------------ */
/* T3 引擎预设                                                          */
/* ------------------------------------------------------------------ */
test('T3 引擎预设：#engine-preset 是 data-role 的 select，4 个预设同步引擎/后端并调 syncEngineUi', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  const sel = tags.find((t) => attr(t, 'id') === 'engine-preset');
  assert.ok(sel && /^<select\b/i.test(sel), '应有 <select id="engine-preset">');
  assert.equal(attr(sel, 'data-role'), 'engine-preset', '#engine-preset 应 data-role="engine-preset"');

  const block = html.match(/<select\b[^>]*id="engine-preset"[^>]*>[\s\S]*?<\/select>/);
  assert.ok(block, '应能找到 #engine-preset 的 option 列表');
  const opts = [...block[0].matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi)].map((x) => ({ value: x[1], text: x[2] }));
  const byVal = new Map(opts.map((o) => [o.value, o.text]));
  for (const [v, kws] of [
    ['rvc-applio', ['RVC', 'Applio']],
    ['rvc-webui', ['RVC', 'WebUI']],
    ['ddsp', ['DDSP', 'SVC']],
    ['sovits', ['so-vits', 'SVC']],
  ]) {
    assert.ok(byVal.has(v), `引擎预设应有 value="${v}" 的 option`);
    for (const kw of kws) assert.ok(byVal.get(v).includes(kw), `预设 ${v} 文案应含「${kw}」：${byVal.get(v)}`);
  }
  assert.ok(js.includes("'engine-preset'"), "脚本应引用 'engine-preset'");
  const roles = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(roles, '脚本应有 ROLES 数组');
  assert.ok(roles[1].includes("'engine-preset'"), 'ROLES 应含 engine-preset');

  const start = js.indexOf("$('engine-preset').addEventListener('change'");
  assert.ok(start >= 0, '应有 #engine-preset 的 change 监听');
  const handler = js.slice(start, js.indexOf("$('btn-copy-sources')", start));
  for (const ref of ['cfg-engine', 'cfg-rvcBackend', 'cfg-svcBackend', 'syncEngineUi']) {
    assert.ok(handler.includes(ref), `预设 change 监听应设置/调用 ${ref}`);
  }
});

/* ------------------------------------------------------------------ */
/* T4 动态导入格式 + 复制来源清单                                       */
/* ------------------------------------------------------------------ */
test('T4 动态导入格式与复制来源：voiceImportHint / accept 按引擎收窄 / so-vits 禁用导入 / copy-sources', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  assert.ok(html.includes('id="voiceImportHint"'), '页面应有 #voiceImportHint');

  for (const lit of ["'.pth,.index,.zip'", "'.pt,.yaml,.yml,.zip'"]) {
    assert.ok(js.includes(lit), `脚本应按引擎设置 accept 含 ${lit}`);
  }
  assert.ok(js.includes('sovits/logs/44k/'), 'so-vits 提示应指向 sovits/logs/44k/');
  assert.ok(js.includes('btn-import-voice') && /\.disabled\s*=/.test(js), '脚本应控制 #btn-import-voice 的 disabled');
  assert.match(js, /sovits['"]?\s*:\s*\{[^}]*disabled\s*:\s*true/, 'so-vits 预设应禁用导入按钮');

  const fileTag = tags.find((t) => attr(t, 'id') === 'voice-file');
  assert.ok(fileTag, '应有 #voice-file');
  const accept = attr(fileTag, 'accept') || '';
  for (const ext of ['.zip', '.pt', '.yml']) {
    assert.ok(accept.includes(ext), `#voice-file 静态 accept 应仍含 ${ext}：${accept}`);
  }

  const copyBtn = tags.find((t) => attr(t, 'id') === 'btn-copy-sources');
  assert.ok(copyBtn, '应有 #btn-copy-sources');
  assert.equal(attr(copyBtn, 'data-role'), 'copy-sources', '#btn-copy-sources 应 data-role="copy-sources"');
  const roles = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(roles && roles[1].includes("'copy-sources'"), 'ROLES 应含 copy-sources');
  assert.ok(js.includes('navigator.clipboard.writeText(SOURCES_TEXT)'), '点击应把来源清单写入剪贴板');

  const s0 = js.indexOf('const SOURCES_TEXT');
  const s1 = js.indexOf('].join(', s0);
  assert.ok(s0 >= 0 && s1 > s0, '脚本应有 SOURCES_TEXT 来源清单');
  const text = js.slice(s0, s1);
  for (const kw of ['huggingface.co', 'github.com', 'ddsp/voices', 'sovits/logs/44k', 'GPT-SoVITS', '授权']) {
    assert.ok(text.includes(kw), `复制来源清单文本应含「${kw}」`);
  }
});

/* ------------------------------------------------------------------ */
/* T5 引擎适配器目录对照                                                */
/* ------------------------------------------------------------------ */
test('T5 引擎适配器目录对照：四引擎 voices(root) 读取目录与指引一致（id/backend/hasIndex）', async () => {
  const root = tmp('engdir');
  writeFile(path.join(root, 'models', 'a.pth'), 'A');
  writeFile(path.join(root, 'webui', 'assets', 'weights', 'b.pth'), 'B');
  writeFile(path.join(root, 'webui', 'assets', 'indices', 'b.index'), 'BI');
  writeFile(path.join(root, 'ddsp', 'voices', 'c', 'model.pt'), 'C');
  writeFile(path.join(root, 'ddsp', 'voices', 'c', 'config.yaml'), 'c: 1');
  writeFile(path.join(root, 'sovits', 'logs', '44k', 'G_d.pth'), 'D');
  writeFile(path.join(root, 'sovits', 'logs', '44k', 'config.json'), '{}');

  const applio = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  const webui = await importFresh(path.join(ENGINES, 'rvc-webui.mjs'));
  const ddsp = await importFresh(path.join(ENGINES, 'svc-ddsp.mjs'));
  const sovits = await importFresh(path.join(ENGINES, 'sovits.mjs'));

  const pick = (list) => list.map((v) => ({ id: v.id, engine: v.engine, backend: v.backend, hasIndex: Boolean(v.hasIndex) }));
  assert.deepEqual(pick(applio.default.voices(root)), [{ id: 'a', engine: 'rvc', backend: 'rvc-applio', hasIndex: false }]);
  assert.deepEqual(pick(webui.default.voices(root)), [{ id: 'b', engine: 'rvc', backend: 'rvc-webui', hasIndex: true }]);
  assert.deepEqual(pick(ddsp.default.voices(root)), [{ id: 'c', engine: 'svc', backend: 'svc-ddsp', hasIndex: false }]);
  assert.deepEqual(pick(sovits.default.voices(root)), [{ id: 'G_d', engine: 'svc', backend: 'sovits', hasIndex: false }]);
});

/* ------------------------------------------------------------------ */
/* T6 真引擎导入→列表→删除（四引擎）                                    */
/* ------------------------------------------------------------------ */
test('T6 四引擎导入→列表→删除（真 createPipeline）：Applio / RVC-WebUI / DDSP-SVC / so-vits-svc', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const mk = (cfg, envRoot) => {
    const dir = tmp('pipe-data');
    return createPipeline({
      getConfig: () => ({ ...cfg, envRoot }),
      dir,
      env: { PATH: '' },
      log: () => {},
    });
  };

  // ① RVC Applio
  {
    const envRoot = tmp('env-applio');
    const p = mk({ engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp' }, envRoot);
    const r = p.importModels('testvoice.pth', fakePth());
    assert.equal(r.ok, true, `Applio 导入应成功：${JSON.stringify(r)}`);
    assert.ok(r.added.includes('testvoice'), `added 应含 testvoice：${JSON.stringify(r)}`);
    assert.ok(fs.existsSync(path.join(envRoot, 'models', 'testvoice.pth')), '应落到 <envRoot>/models/testvoice.pth');
    const list = p.voices();
    assert.ok(list.some((v) => v.id === 'testvoice' && v.engine === 'rvc' && v.backend === 'rvc-applio'), `voices() 应列出 testvoice：${JSON.stringify(list)}`);
    const st = p.status();
    assert.ok(st.voices.some((v) => v.id === 'testvoice'), 'status().voices 应含 testvoice');
    const d = p.deleteVoice('testvoice');
    assert.equal(d.ok, true, `Applio 删除应成功：${JSON.stringify(d)}`);
    assert.equal(p.voices().length, 0, '删除后 voices() 应为空');
    assert.ok(!fs.existsSync(path.join(envRoot, 'models', 'testvoice.pth')), '删除后文件应不存在');
  }

  // ② RVC-WebUI（zip 含 .pth + .index，.index 移到 indices/）
  {
    const envRoot = tmp('env-webui');
    const p = mk({ engine: 'rvc', rvcBackend: 'rvc-webui', svcBackend: 'ddsp' }, envRoot);
    const zip = makeZip([
      { name: 'wv.pth', data: fakePth() },
      { name: 'wv.index', data: Buffer.from('IDX') },
    ]);
    const r = p.importModels('pack.zip', zip);
    assert.equal(r.ok, true, `WebUI 导入应成功：${JSON.stringify(r)}`);
    assert.ok(fs.existsSync(path.join(envRoot, 'webui', 'assets', 'weights', 'wv.pth')), '应落到 webui/assets/weights/wv.pth');
    assert.ok(fs.existsSync(path.join(envRoot, 'webui', 'assets', 'indices', 'wv.index')), '.index 应移到 webui/assets/indices/wv.index');
    const list = p.voices();
    const hit = list.find((v) => v.id === 'wv');
    assert.ok(hit && hit.backend === 'rvc-webui' && hit.hasIndex === true, `voices() 应列出 wv 且 hasIndex:true：${JSON.stringify(list)}`);
    const d = p.deleteVoice('wv');
    assert.equal(d.ok, true, `WebUI 删除应成功：${JSON.stringify(d)}`);
    assert.equal(p.voices().length, 0, 'WebUI 删除后 voices() 应为空');
    assert.ok(!fs.existsSync(path.join(envRoot, 'webui', 'assets', 'weights', 'wv.pth')), 'weights 里 .pth 应被删');
    assert.ok(!fs.existsSync(path.join(envRoot, 'webui', 'assets', 'indices', 'wv.index')), 'indices 里 .index 应被删');
  }

  // ③ DDSP-SVC（zip 含 model.pt + config.yaml，避免裸 .yaml 被当分离模型）
  {
    const envRoot = tmp('env-ddsp');
    const p = mk({ engine: 'svc', svcBackend: 'ddsp' }, envRoot);
    const zip = makeZip([
      { name: 'model.pt', data: Buffer.from('PT-DATA') },
      { name: 'config.yaml', data: Buffer.from('model: ddsp\n') },
    ]);
    const r = p.importModels('pack.zip', zip);
    assert.equal(r.ok, true, `DDSP 导入应成功：${JSON.stringify(r)}`);
    assert.ok(fs.existsSync(path.join(envRoot, 'ddsp', 'voices', 'model', 'model.pt')), '应落到 ddsp/voices/model/model.pt');
    assert.ok(fs.existsSync(path.join(envRoot, 'ddsp', 'voices', 'model', 'config.yaml')), '应落到 ddsp/voices/model/config.yaml');
    const list = p.voices();
    assert.ok(list.some((v) => v.id === 'model' && v.engine === 'svc' && v.backend === 'svc-ddsp'), `voices() 应列出 SVC 音色：${JSON.stringify(list)}`);
    const st = p.status();
    assert.ok(st.voices.some((v) => v.id === 'model' && v.backend === 'svc-ddsp'), 'status().voices 应含该 SVC 音色');
    const d = p.deleteVoice('model');
    assert.equal(d.ok, true, `DDSP 删除应成功：${JSON.stringify(d)}`);
    assert.equal(p.voices().length, 0, 'DDSP 删除后 voices() 应为空');
    assert.ok(!fs.existsSync(path.join(envRoot, 'ddsp', 'voices', 'model')), '该 id 目录应被清掉');
  }

  // ④ so-vits-svc（手动放置；删除只删 G_*.pth 不碰 config.json）
  {
    const envRoot = tmp('env-sovits');
    const p = mk({ engine: 'svc', svcBackend: 'sovits' }, envRoot);
    const dir = path.join(envRoot, 'sovits', 'logs', '44k');
    writeFile(path.join(dir, 'G_x.pth'), 'G-X');
    writeFile(path.join(dir, 'config.json'), '{"spk":{}}');
    const list = p.voices();
    assert.ok(list.some((v) => v.id === 'G_x' && v.backend === 'sovits'), `voices() 应列出 G_x：${JSON.stringify(list)}`);
    const d = p.deleteVoice('G_x');
    assert.equal(d.ok, true, `so-vits 删除应成功：${JSON.stringify(d)}`);
    assert.ok(!fs.existsSync(path.join(dir, 'G_x.pth')), 'G_x.pth 应被删');
    assert.ok(fs.existsSync(path.join(dir, 'config.json')), 'config.json 应保留');
    assert.equal(p.voices().length, 0, '删除后 voices() 应为空');
  }
});

/* ------------------------------------------------------------------ */
/* T7 actions-v5 音色动作（真实 createActions）                          */
/* ------------------------------------------------------------------ */
test('T7 actions-v5：voices 导入→列表→删除，当前引擎为 RVC 也能删对 DDSP 音色', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  assert.equal(typeof mod.createActions, 'function');

  const zip = makeZip([
    { name: 'model.pt', data: Buffer.from('PT-DATA') },
    { name: 'config.yaml', data: Buffer.from('model: ddsp\n') },
  ]);

  {
    const dataDir = tmp('act-data');
    const envRoot = tmp('act-env');
    const actions = mod.createActions({
      config: { engine: 'svc', svcBackend: 'ddsp', envRoot },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir },
      root: EXT,
    });
    const imp = await actions.voices({ op: 'import', filename: 'p.zip', data: zip.toString('base64') });
    assert.equal(imp.ok, true, `voices import 应成功：${JSON.stringify(imp)}`);
    assert.ok(fs.existsSync(path.join(envRoot, 'ddsp', 'voices', 'model', 'model.pt')), '应落到 envRoot/ddsp/voices/model/model.pt');
    const list = await actions.voices({ op: 'list' });
    assert.equal(list.ok, true, `voices list 应成功：${JSON.stringify(list)}`);
    assert.ok(Array.isArray(list.data) && list.data.some((v) => v.id === 'model' && v.backend === 'svc-ddsp'), `list 应含该 SVC 音色：${JSON.stringify(list.data)}`);
    const del = await actions.voices({ op: 'delete', id: 'model' });
    assert.equal(del.ok, true, `voices delete 应成功：${JSON.stringify(del)}`);
    const list2 = await actions.voices({ op: 'list' });
    assert.equal(list2.ok, true);
    assert.deepEqual(list2.data, [], '删除后列表应为空');
  }

  {
    const dataDir = tmp('act-data2');
    const envRoot = tmp('act-env2');
    writeFile(path.join(envRoot, 'ddsp', 'voices', 'keep', 'model.pt'), 'PT-KEEP');
    writeFile(path.join(envRoot, 'ddsp', 'voices', 'keep', 'config.yaml'), 'model: ddsp\n');
    const actions = mod.createActions({
      config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot },
      secrets: {},
      env: { SONG_COVER_DATA_DIR: dataDir },
      root: EXT,
    });
    const del = await actions.voices({ op: 'delete', id: 'keep' });
    assert.equal(del.ok, true, `当前引擎 RVC 删除 DDSP 音色应成功：${JSON.stringify(del)}`);
    assert.ok(!fs.existsSync(path.join(envRoot, 'ddsp', 'voices', 'keep')), 'DDSP 该 id 目录应被删');
    const list = await actions.voices({ op: 'list' });
    assert.equal(list.ok, true);
    assert.deepEqual(list.data, [], '删除后列表应为空');
  }
});

/* ------------------------------------------------------------------ */
/* T8 文档 / 契约 / 清单                                                */
/* ------------------------------------------------------------------ */
test('T8 文档与清单：README 含音色模型从哪来/预设/合规/test/model-guide.mjs；CONTRACT 含 S11 追加；plugin.json 不变', () => {
  const readme = fs.readFileSync(path.join(EXT, 'README.md'), 'utf8');
  for (const must of [
    '音色模型从哪来', '自己训练', 'Hugging Face', '引擎预设', 'huggingface.co',
    'ddsp/voices', 'sovits/logs/44k', '合规', 'test/model-guide.mjs',
  ]) {
    assert.ok(readme.includes(must), `README.md 应含「${must}」`);
  }
  for (const keep of ['/sing', '开放点歌', '跟随面板', '外观', 'lib/sing-command.mjs', 'lib/hoststate.mjs', 'lib/envcheck.mjs', 'test/ui-s10.mjs']) {
    assert.ok(readme.includes(keep), `README.md 应保留既有必需字串「${keep}」`);
  }
  for (const stale of ['S02 骨架', '占位说明页', '不会真的翻唱']) {
    assert.ok(!readme.includes(stale), `README.md 不应含过时表述「${stale}」`);
  }
  const contract = fs.readFileSync(path.join(LIB, 'CONTRACT.md'), 'utf8');
  assert.ok(contract.includes('## S11 追加'), 'CONTRACT.md 应含「## S11 追加」');

  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
  assert.deepEqual(m.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write'], 'scopes 应仍为四项且顺序固定');
  assert.equal(m.version, '0.1.0', 'version 不 bump');
  const actions = (m.ui && m.ui.actions) || [];
  assert.equal(actions.length, 9, 'ui.actions 仍应恰 9 个');
  assert.deepEqual(actions.map((a) => a.id), ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend'], '九动作 id 与顺序不动');
  assert.deepEqual(Object.keys(m.config || {}), [
    'enabled', 'engine', 'rvcBackend', 'svcBackend', 'envRoot', 'pypiMirror', 'rvcVoice', 'svcVoice',
    'pitch', 'autoPitch', 'selfVoice', 'maxVoiceSec', 'clipStart', 'vocalVolume', 'instVolume',
    'timeoutMin', 'keepWork', 'separatorModel', 'neteaseCookie',
    'cloudApiUrl', 'cloudApiKey', 'cloudModel', 'cloudMode',
  ], 'config 键集合不变（19 键）');
});

/* ------------------------------------------------------------------ */
/* T9 回归锁：干净 HEAD worktree build-index --check + ext-contract     */
/* ------------------------------------------------------------------ */
test('T9 回归锁：干净 HEAD worktree 里 build-index --check 绿、ext-contract 绿', () => {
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
/* T10 真机声明 + 无 CRLF                                               */
/* ------------------------------------------------------------------ */
test('T10 真机声明：不做真实面板目视/真实训练/真实社区模型下载（替代：T1–T8 静态/单元/集成 + 源码走查）；插件无 CRLF', () => {
  // 真实面板目视、真实模型训练、真实社区模型下载需 GPU/网络/真实授权素材，本套件不跑真机；
  // 替代验证：T1–T8 静态/单元/集成断言 + 源码走查（见 report.md §⑦）。
  assert.ok(true, '真实面板目视、真实训练与真实社区模型下载未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
});
