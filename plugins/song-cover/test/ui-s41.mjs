/**
 * S41 · 质量实验功能（RVC/HSVC 参数可调 + 混音人声高通 + 音高校准）
 * =================================================================
 * - applio-infer：indexRate（0=自动 HSVC 0.3 / RVC 0.5）、protect（0–0.5，默认 0.33）、f0Autotune；
 * - audio.mixArgs：clean 时人声链加 highpass=f=60；
 * - plugin.json / page.html：新增 indexRate / protect / f0Autotune / mixClean；
 * - 缓存键 v4 纳入质量参数。
 *
 * 跑法：node test/ui-s41.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '..');
const LIB = path.join(EXT, 'lib');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const readText = (p) => fs.readFileSync(p, 'utf8');

test('T1 inferParams：默认按架构自动（HSVC 0.3 / RVC 0.5）、无索引 0；配置可覆盖并夹紧范围', async () => {
  const { inferParams } = await importFresh(path.join(LIB, 'applio-infer.mjs'));
  // 用假 pth 让 readPthMeta 返回空（无索引/未知架构 → RVC 0.5）
  const fakePth = path.join(EXT, 'package.json');
  const base = inferParams(fakePth, 'x.index');
  assert.equal(base.indexRate, '0.5');
  assert.equal(base.protect, '0.33');
  assert.equal(base.f0Autotune, false);

  const custom = inferParams(fakePth, 'x.index', { indexRate: 0.7, protect: 0.45, f0Autotune: true });
  assert.equal(custom.indexRate, '0.7');
  assert.equal(custom.protect, '0.45');
  assert.equal(custom.f0Autotune, true);

  const clamped = inferParams(fakePth, 'x.index', { indexRate: 9, protect: 9 });
  assert.equal(clamped.indexRate, '1', 'indexRate 上限夹到 1');
  assert.equal(clamped.protect, '0.5', 'protect 上限夹到 0.5');
  const neg = inferParams(fakePth, 'x.index', { indexRate: 0, protect: -1 });
  assert.equal(neg.indexRate, '0.5', 'indexRate=0 走自动');
  assert.equal(neg.protect, '0', 'protect 下限夹到 0');
  assert.equal(inferParams(fakePth, '', {}).indexRate, '0', '无外部索引/内嵌索引时为 0');
});

test('T2 inferArgs：protect 透传、f0Autotune 追加 --f0-autotune、默认不带该参数', async () => {
  const { inferArgs } = await importFresh(path.join(LIB, 'applio-infer.mjs'));
  const base = { input: 'i.wav', output: 'o.wav', pth: 'v.pth', idx: 'v.index', pitch: 3, indexRate: '0.5' };
  const a1 = inferArgs(base);
  assert.equal(a1[a1.indexOf('--protect') + 1], '0.33');
  assert.equal(a1.includes('--f0-autotune'), false);
  const a2 = inferArgs({ ...base, protect: '0.2', f0Autotune: true });
  assert.equal(a2[a2.indexOf('--protect') + 1], '0.2');
  assert.equal(a2.includes('--f0-autotune'), true);
  assert.ok(a2.indexOf('--f0-autotune') < a2.indexOf('--export-format'), '--f0-autotune 在导出格式前');
});

test('T3 mixArgs：clean=true 人声加 highpass=f=60；clean 省略/ false 保持原参数', async () => {
  const { mixArgs } = await importFresh(path.join(LIB, 'audio.mjs'));
  const clean = mixArgs({ vocals: 'v.wav', inst: 'i.wav', vol: 1, iv: 0.8, out: 'o.wav', clean: true });
  const fc = clean[clean.indexOf('-filter_complex') + 1];
  assert.ok(fc.includes('[0:a]highpass=f=60,volume=1[v]'), `应加人声高通：${fc}`);
  assert.ok(fc.includes('amix=inputs=2:duration=longest,volume=2,alimiter=limit=0.95'));
  const solo = mixArgs({ vocals: 'v.wav', inst: null, vol: 1, iv: 0.8, out: 'o.wav', clean: true });
  assert.ok(solo[solo.indexOf('-af') + 1].includes('highpass=f=60,volume=1,alimiter=limit=0.95'));
  const old = mixArgs({ vocals: 'v.wav', inst: 'i.wav', vol: 1, iv: 0.8, out: 'o.wav' });
  assert.ok(old[old.indexOf('-filter_complex') + 1].includes('[0:a]volume=1[v]'), '未开启时保持原参数');
});

test('T4 清单与页面：新增 4 个配置键与控件；缓存键升到 v4 且纳入质量参数', () => {
  const manifest = JSON.parse(readText(path.join(EXT, 'plugin.json')));
  for (const [k, type, def] of [
    ['indexRate', 'number', 0],
    ['protect', 'number', 0.33],
    ['f0Autotune', 'boolean', false],
    ['mixClean', 'boolean', true],
  ]) {
    assert.ok(manifest.config[k], `config 应有 ${k}`);
    assert.equal(manifest.config[k].type, type);
    assert.equal(manifest.config[k].default, def);
  }
  const html = readText(path.join(EXT, 'page.html'));
  for (const id of ['cfg-indexRate', 'cfg-protect', 'cfg-f0Autotune', 'cfg-mixClean']) {
    assert.ok(html.includes(`id="${id}"`), `页面应有 #${id}`);
  }
  for (const k of ['indexRate', 'protect', 'f0Autotune', 'mixClean']) {
    assert.ok(html.includes(`data-cfg="${k}"`), `页面应有 data-cfg="${k}"`);
  }
  // S42：控件初始值、说明文案与缺键回退
  const tagOf = (id) => {
    const m = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(m, `应有 #${id} 的 input`);
    return m[0];
  };
  assert.match(tagOf('cfg-indexRate'), /value="0"/, 'indexRate 初始值 0');
  assert.match(tagOf('cfg-protect'), /value="0\.33"/, 'protect 初始值 0.33');
  assert.doesNotMatch(tagOf('cfg-f0Autotune'), /\bchecked\b/, 'f0Autotune 默认不勾');
  assert.match(tagOf('cfg-mixClean'), /\bchecked\b/, 'mixClean 默认勾选');
  for (const tip of ['0=自动（HSVC 用 0.3，RVC 用 0.5）', '0.33 为 Applio 默认', '--f0-autotune', '60 Hz 高通']) {
    assert.ok(html.includes(tip), `应有说明文案：${tip}`);
  }
  assert.ok(html.includes('cfgFallback(el)'), 'loadConfig 缺键应回退控件默认值');
  assert.ok(html.includes('el.defaultChecked') && html.includes('el.defaultValue'), '回退应读 checked/value 属性');
  const src = readText(path.join(LIB, 'pipeline.mjs'));
  assert.ok(src.includes("'v4', eng.id, eng.engine || eng.id"), '缓存键前缀应升到 v4');
  for (const k of ['c.indexRate', 'c.protect', 'c.f0Autotune', 'c.mixClean']) {
    assert.ok(src.includes(k), `缓存键应纳入 ${k}`);
  }
  assert.ok(src.includes('clean: c.mixClean !== false'), '混音应传 clean 标志');
});
