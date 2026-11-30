/**
 * 内建插件 tags / commands 声明入口
 * ================================
 *
 * 2026-11-30：开发者反馈「插件仓不能自己加标签，加标签 CI 会红」。
 * 根因是 build-index.mjs 对内建插件（只有 index.js）硬编码 tags: []，
 * 而 check-index-submission.mjs 拿「空索引 + 插件目录」的生成结果当
 * 展示字段的唯一标准 —— 作者在 index.json 加标签必被判「与插件目录不一致」。
 *
 * 修法：内建插件可在 index.js 里写 `tags: [...]` / `commands: [...]` 字面量，
 * 生成器读出来；merge 对内建插件以磁盘为准（外部插件的展示字段仍归维护者手工管理）。
 * 存量 16 个内建插件的标签已迁进各自的 index.js，生成结果与迁移前逐字段一致。
 *
 * 跑法：node --test test/index-tags.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const src = fs.readFileSync(path.join(root, 'scripts', 'build-index.mjs'), 'utf8');

test('fieldArray 认单引号/双引号数组与尾逗号，不执行代码', () => {
  // 从源里抠出函数体跑，避免 eval 整个脚本；它是纯函数、无副作用
  const m = src.match(/function fieldArray\(src, key\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'fieldArray 应存在');
  const fieldArray = new Function('src', 'key', `${m[0]}; return fieldArray(src, key);`);

  assert.deepEqual(fieldArray("tags: ['示例', '入门'],", 'tags'), ['示例', '入门']);
  assert.deepEqual(fieldArray('commands: ["roll", "rank"],', 'commands'), ['roll', 'rank']);
  assert.deepEqual(fieldArray("tags: ['a',],", 'tags'), ['a'], '尾逗号');
  assert.deepEqual(fieldArray('tags: [],', 'tags'), [], '空数组');
  assert.deepEqual(fieldArray('name: "x",', 'tags'), [], '字段不存在');
  assert.deepEqual(fieldArray('tags: [process.exit(1)],', 'tags'), [], '非字面量不执行、不解析');
});

test('内建插件分支从 index.js 读 tags/commands，不再是硬编码空数组', () => {
  assert.match(src, /tags: fieldArray\(src, 'tags'\)/);
  assert.match(src, /commands: fieldArray\(src, 'commands'\)/);
  assert.doesNotMatch(src, /tags: \[\],\s*\n\s*frameworkVersion:/, '不能再写死 tags: []');
});

test('merge 对内建插件以磁盘为准，外部插件展示字段仍归维护者', () => {
  assert.match(src, /if \(p\.__builtin\) \{\s*\n\s*out\.tags = p\.tags;\s*\n\s*out\.commands = p\.commands;/);
  assert.match(src, /delete out\.__builtin/, '内部标记不能落盘到 index.json');
});

test('存量 16 个内建插件的 tags/commands 已迁进 index.js', () => {
  const idx = JSON.parse(fs.readFileSync(path.join(root, 'index.json'), 'utf8'));
  const migrated = [];
  for (const p of idx.plugins) {
    if (fs.existsSync(path.join(root, 'plugins', p.id, 'plugin.json'))) continue;
    if (!(p.tags || []).length && !(p.commands || []).length) continue;
    const js = fs.readFileSync(path.join(root, 'plugins', p.id, 'index.js'), 'utf8');
    assert.match(js, /^\s*tags:\s*\[/m, `${p.id} 的 tags 应在 index.js 里声明`);
    if ((p.commands || []).length) {
      assert.match(js, /^\s*commands:\s*\[/m, `${p.id} 的 commands 应在 index.js 里声明`);
    }
    migrated.push(p.id);
  }
  assert.ok(migrated.length >= 16, `应迁移至少 16 个，实际 ${migrated.length}`);
});

test('index.json 里没有泄漏内部标记', () => {
  const raw = fs.readFileSync(path.join(root, 'index.json'), 'utf8');
  assert.ok(!raw.includes('__builtin'));
});
