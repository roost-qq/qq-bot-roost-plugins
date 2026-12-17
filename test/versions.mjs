/**
 * 多版本索引与历史版本存档测试（纯 Node + assert，CI 直接 node test/versions.mjs）
 * ============================================================================
 *
 * 覆盖：
 *   组 1 无 archive/：build-index 不产出 versions，--check 通过
 *   组 2 1 个归档旧版：versions 形状/顺序/哈希；普通插件不产出
 *   组 3 上限：5 个归档只收最近 3 个（顶层 + 3），按版本号数字降序
 *   组 4 releases.json 元数据：合法字段带入；非法 JSON/字段忽略并 warn
 *   组 5 --check 漂移：删项/改哈希/改 path/改归档内容均非零；重复/错名归档报错
 *   组 6 archive-version.mjs：复制/排除/拒绝覆盖/非法参数/--from 历史提交
 *
 * 全程在 os.tmpdir() 临时夹具里跑，不改仓库内任何文件；结束清理；不联网。
 * 跑法：node test/versions.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hashDir } from '../scripts/hashdir.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..');

const temps = [];
let passedGroups = 0;
let failedGroups = 0;

function ok(ctx, cond, msg) {
  ctx.assertions++;
  assert.ok(cond, msg);
}
function eq(ctx, actual, expected, msg) {
  ctx.assertions++;
  assert.deepEqual(actual, expected, msg);
}

async function group(name, fn) {
  const ctx = { assertions: 0 };
  try {
    await fn(ctx);
    passedGroups++;
    console.log(`✓ ${name}（${ctx.assertions} 项断言）`);
  } catch (e) {
    failedGroups++;
    console.error(`✗ ${name}: ${e?.stack || e}`);
  }
}

async function newFixture(tag) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `roost-versions-${tag}-`));
  temps.push(dir);
  await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
  for (const f of ['build-index.mjs', 'hashdir.mjs', 'archive-version.mjs', 'check-versions.mjs']) {
    const src = path.join(REPO_ROOT, 'scripts', f);
    /** 基线树可能还没有新脚本：照搬现有脚本，缺的留给对应测试组显式报红 */
    if (fsSync.existsSync(src)) await fs.copyFile(src, path.join(dir, 'scripts', f));
  }
  await fs.writeFile(path.join(dir, 'verified.json'), '{}\n');
  await fs.writeFile(path.join(dir, 'categories.json'), '{}\n');
  await fs.writeFile(path.join(dir, 'index.json'), `${JSON.stringify({ schema: 4, plugins: [] }, null, 2)}\n`);
  return dir;
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content);
  }
}

async function writePlugin(root, id, manifest, files = {}) {
  const dir = path.join(root, 'plugins', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFiles(dir, files);
  return dir;
}

async function writeArchive(root, id, dirName, files = {}, manifestVersion = dirName) {
  const dir = path.join(root, 'archive', id, dirName);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'plugin.json'),
    `${JSON.stringify({ id, name: id, version: manifestVersion, kind: 'dsh-extension' }, null, 2)}\n`,
  );
  await writeFiles(dir, files);
  return dir;
}

function run(root, script, args = []) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

function build(root, check = false) {
  return run(root, 'build-index.mjs', check ? ['--check'] : []);
}

function readIndex(root) {
  return JSON.parse(fsSync.readFileSync(path.join(root, 'index.json'), 'utf8'));
}

function writeIndex(root, obj) {
  fsSync.writeFileSync(path.join(root, 'index.json'), `${JSON.stringify(obj, null, 2)}\n`);
}

function hasPath(root, rel) {
  return fsSync.existsSync(path.join(root, rel));
}

try {
  /* ---------------------------------------------------------------- */
  /* 组 1：无 archive/ 零变化                                          */
  /* ---------------------------------------------------------------- */
  await group('组1 无 archive/：扩展与普通插件都不产出 versions，--check 通过', async (ctx) => {
    const root = await newFixture('g1');
    await writePlugin(
      root,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '1.0.0', kind: 'dsh-extension' },
      { 'main.mjs': 'export const v = 1;\n' },
    );
    await writePlugin(root, 'plain-b', { id: 'plain-b', name: '普通 B', version: '1.0.0' }, { 'engine.py': 'print(1)\n' });

    const r = build(root);
    eq(ctx, r.status, 0, `build 应成功：${r.stderr}`);
    const idx = readIndex(root);
    eq(ctx, idx.plugins.length, 2, '两个条目');
    for (const row of idx.plugins) ok(ctx, !Object.hasOwn(row, 'versions'), `${row.id} 不应有 versions 键`);
    ok(ctx, !fsSync.readFileSync(path.join(root, 'index.json'), 'utf8').includes('"versions"'), '索引文本不含 versions');

    const c = build(root, true);
    eq(ctx, c.status, 0, `--check 应通过：${c.stderr}`);
  });

  /* ---------------------------------------------------------------- */
  /* 组 2：1 个归档旧版                                                */
  /* ---------------------------------------------------------------- */
  await group('组2 1 个归档旧版：versions 形状/路径/哈希/顺序，普通插件不产出', async (ctx) => {
    const root = await newFixture('g2');
    await writePlugin(
      root,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '1.2.0', kind: 'dsh-extension' },
      { 'main.mjs': 'export const v = 12;\n' },
    );
    const oldDir = await writeArchive(root, 'ext-a', '1.1.0', { 'main.mjs': 'export const v = 11;\n' });
    // 普通插件即使有 archive 目录也不产出 versions
    await writePlugin(root, 'plain-b', { id: 'plain-b', name: '普通 B', version: '2.0.0' }, { 'engine.py': 'print(2)\n' });
    await writeArchive(root, 'plain-b', '1.0.0', { 'engine.py': 'print(1)\n' });

    const r = build(root);
    eq(ctx, r.status, 0, `build 应成功：${r.stderr}`);
    const idx = readIndex(root);
    const row = idx.plugins.find((p) => p.id === 'ext-a');
    const plain = idx.plugins.find((p) => p.id === 'plain-b');
    ok(ctx, !Object.hasOwn(plain, 'versions'), '普通插件不产出 versions');
    ok(ctx, Array.isArray(row.versions), '扩展应有 versions 数组');
    eq(ctx, row.versions.length, 2, '顶层 + 1 个归档 = 2 条');

    const top = row.versions[0];
    eq(
      ctx,
      { version: top.version, path: top.path, sha256: top.sha256, sha256_v2: top.sha256_v2 },
      { version: row.version, path: row.path, sha256: row.sha256, sha256_v2: row.sha256_v2 },
      'versions[0] 四字段必须与顶层完全一致',
    );
    eq(ctx, top.path, 'plugins/ext-a', '顶层 path');

    const old = row.versions[1];
    eq(ctx, old.version, '1.1.0', '归档版本号');
    eq(ctx, old.path, 'archive/ext-a/1.1.0', '归档 path');
    eq(ctx, old.sha256, await hashDir(oldDir, { algo: 1 }), '归档 sha256 与重算 algo1 一致');
    eq(ctx, old.sha256_v2, await hashDir(oldDir), '归档 sha256_v2 与重算 algo2 一致');
    ok(ctx, !Object.hasOwn(old, 'releasedAt'), '无 releases.json 不带 releasedAt');

    const c = build(root, true);
    eq(ctx, c.status, 0, `--check 应通过：${c.stderr}`);
  });

  /* ---------------------------------------------------------------- */
  /* 组 3：上限 MAX_ARCHIVED = 3 + 数字降序                            */
  /* ---------------------------------------------------------------- */
  await group('组3 上限：5 个归档只收最近 3 个（共 4 条），按版本号数字降序', async (ctx) => {
    const root = await newFixture('g3');
    await writePlugin(
      root,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '1.12.0', kind: 'dsh-extension' },
      { 'main.mjs': 'export const v = 112;\n' },
    );
    // 乱序创建 5 个归档旧版；数字段比较应把 1.10.0 排在 1.9.0 前面（字符串比较会反）
    for (const ver of ['1.9.0', '1.7.0', '1.11.0', '1.8.0', '1.10.0']) {
      await writeArchive(root, 'ext-a', ver, { 'main.mjs': `export const v = '${ver}';\n` });
    }
    const r = build(root);
    eq(ctx, r.status, 0, `build 应成功：${r.stderr}`);
    ok(ctx, r.stderr.includes('超过保留上限'), '更旧归档应有 warn 提示');
    ok(ctx, r.stderr.includes('1.8.0') && r.stderr.includes('1.7.0'), '被忽略的是最旧两个');

    const row = readIndex(root).plugins.find((p) => p.id === 'ext-a');
    eq(ctx, row.versions.map((v) => v.version), ['1.12.0', '1.11.0', '1.10.0', '1.9.0'], '版本降序 + 上限 4 条');
    eq(ctx, row.versions.length, 4, 'versions 最多 4 条');
    eq(ctx, row.version, '1.12.0', '顶层仍是最新版');

    const c = build(root, true);
    eq(ctx, c.status, 0, `更旧归档目录不影响 --check：${c.stderr}`);
  });

  /* ---------------------------------------------------------------- */
  /* 组 4：releases.json 元数据                                        */
  /* ---------------------------------------------------------------- */
  await group('组4 releases.json：合法字段带入，非法 JSON/字段忽略并 warn', async (ctx) => {
    const root = await newFixture('g4');
    await writePlugin(
      root,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '2.0.0', kind: 'dsh-extension' },
      { 'main.mjs': 'export const v = 2;\n' },
    );
    await writeArchive(root, 'ext-a', '1.1.0', { 'main.mjs': 'export const v = 11;\n' });
    await writeArchive(root, 'ext-a', '1.0.0', { 'main.mjs': 'export const v = 10;\n' });
    await fs.writeFile(
      path.join(root, 'archive', 'ext-a', 'releases.json'),
      JSON.stringify({
        '1.1.0': { releasedAt: '2026-12-01', minHost: '1.4.11' },
        '1.0.0': { releasedAt: '2026-11-30', minHost: '1.4.10', revoked: true },
      }),
    );
    let r = build(root);
    eq(ctx, r.status, 0, `build 应成功：${r.stderr}`);
    let row = readIndex(root).plugins.find((p) => p.id === 'ext-a');
    let v11 = row.versions.find((v) => v.version === '1.1.0');
    let v10 = row.versions.find((v) => v.version === '1.0.0');
    eq(ctx, v11.releasedAt, '2026-12-01', '1.1.0 releasedAt');
    eq(ctx, v11.minHost, '1.4.11', '1.1.0 minHost');
    ok(ctx, !Object.hasOwn(v11, 'revoked'), '1.1.0 无 revoked');
    eq(ctx, v10.releasedAt, '2026-11-30', '1.0.0 releasedAt');
    eq(ctx, v10.minHost, '1.4.10', '1.0.0 minHost');
    eq(ctx, v10.revoked, true, '1.0.0 revoked=true');

    // 非法 JSON：忽略并 warn，build 仍成功
    await fs.writeFile(path.join(root, 'archive', 'ext-a', 'releases.json'), '{not json');
    r = build(root);
    eq(ctx, r.status, 0, `非法 releases.json 不应失败：${r.stderr}`);
    ok(ctx, r.stderr.includes('releases.json 不是合法 JSON'), '非法 JSON 应有 warn');
    row = readIndex(root).plugins.find((p) => p.id === 'ext-a');
    for (const v of row.versions) {
      for (const k of ['releasedAt', 'minHost', 'revoked']) {
        ok(ctx, !Object.hasOwn(v, k), `非法 JSON 时 ${v.version} 不应带 ${k}`);
      }
    }

    // 混合非法字段：合法字段保留、非法字段忽略并 warn；revoked:false 不落盘
    await fs.writeFile(
      path.join(root, 'archive', 'ext-a', 'releases.json'),
      JSON.stringify({
        '1.0.0': { releasedAt: 20261130, minHost: '', revoked: 'yes' },
        '1.1.0': { releasedAt: '2026-12-01', minHost: '1.4.11', revoked: false },
        '2.0.0': 'not-an-object',
      }),
    );
    r = build(root);
    eq(ctx, r.status, 0, `混合非法字段不应失败：${r.stderr}`);
    ok(ctx, r.stderr.includes('1.0.0.releasedAt 不合法'), 'releasedAt 非法 warn');
    ok(ctx, r.stderr.includes('1.0.0.minHost 不合法'), 'minHost 非法 warn');
    ok(ctx, r.stderr.includes('1.0.0.revoked 不合法'), 'revoked 非法 warn');
    ok(ctx, r.stderr.includes('2.0.0 不是对象'), '顶层版本元数据非对象 warn');
    row = readIndex(root).plugins.find((p) => p.id === 'ext-a');
    v11 = row.versions.find((v) => v.version === '1.1.0');
    v10 = row.versions.find((v) => v.version === '1.0.0');
    eq(ctx, v11.releasedAt, '2026-12-01', '合法 releasedAt 保留');
    eq(ctx, v11.minHost, '1.4.11', '合法 minHost 保留');
    ok(ctx, !Object.hasOwn(v11, 'revoked'), 'revoked:false 不落盘');
    for (const k of ['releasedAt', 'minHost', 'revoked']) {
      ok(ctx, !Object.hasOwn(v10, k), `非法字段全部忽略：1.0.0 不应带 ${k}`);
    }
    eq(ctx, build(root, true).status, 0, '--check 通过');
  });

  /* ---------------------------------------------------------------- */
  /* 组 5：--check 漂移 + 归档异常报错                                 */
  /* ---------------------------------------------------------------- */
  await group('组5 --check 漂移（删项/改哈希/改 path/改归档内容）与归档异常报错', async (ctx) => {
    const root = await newFixture('g5');
    await writePlugin(
      root,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '3.0.0', kind: 'dsh-extension' },
      { 'main.mjs': 'export const v = 30;\n' },
    );
    await writeArchive(root, 'ext-a', '2.0.0', { 'main.mjs': 'export const v = 20;\n' });
    eq(ctx, build(root).status, 0, '初次 build 成功');
    const clean = fsSync.readFileSync(path.join(root, 'index.json'), 'utf8');

    const restore = () => fsSync.writeFileSync(path.join(root, 'index.json'), clean);
    const drift = (mutate, label) => {
      const idx = JSON.parse(clean);
      const row = idx.plugins.find((p) => p.id === 'ext-a');
      mutate(row);
      writeIndex(root, idx);
      const c = build(root, true);
      ok(ctx, c.status !== 0, `${label}：--check 应非零退出`);
      ok(ctx, /versions/.test(c.stderr), `${label}：报错应提到 versions`);
      ok(ctx, c.stderr.includes('build-index.mjs'), `${label}：应提示重跑 build-index`);
      restore();
    };

    drift((row) => {
      row.versions = [row.versions[0]];
    }, '删 versions 项');
    drift((row) => {
      row.versions[1].sha256 = row.versions[1].sha256.replace(/^./, (ch) => (ch === 'a' ? 'b' : 'a'));
    }, '改 versions 哈希');
    drift((row) => {
      row.versions[1].path = 'plugins/ext-a';
    }, '改 versions path');

    // 改归档内容但不重跑 build → --check 非零
    await fs.writeFile(path.join(root, 'archive', 'ext-a', '2.0.0', 'main.mjs'), 'export const v = 999;\n');
    const dirty = build(root, true);
    ok(ctx, dirty.status !== 0, '改归档内容不重跑 build：--check 应非零');
    ok(ctx, /versions/.test(dirty.stderr), '报错应提到 versions');

    // 归档目录名与清单 version 不一致 → build 报错
    const bad = await newFixture('g5bad');
    await writePlugin(
      bad,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '1.0.0', kind: 'dsh-extension' },
      { 'main.mjs': 'export const v = 1;\n' },
    );
    await writeArchive(bad, 'ext-a', '1.0.0', { 'main.mjs': 'x\n' }, '1.0.1');
    let r = build(bad);
    ok(ctx, r.status !== 0, '目录名与清单 version 不一致应失败');
    ok(ctx, /完全一致/.test(r.stderr), '报错应说明目录名必须与清单一致');

    // 两个不同目录名声明同一 version → 重复版本报错
    const dup = await newFixture('g5dup');
    await writePlugin(
      dup,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '1.0.0', kind: 'dsh-extension' },
      { 'main.mjs': 'x\n' },
    );
    await writeArchive(dup, 'ext-a', 'dir-a', { 'main.mjs': 'a\n' }, '0.9.0');
    await writeArchive(dup, 'ext-a', 'dir-b', { 'main.mjs': 'b\n' }, '0.9.0');
    r = build(dup);
    ok(ctx, r.status !== 0, '重复版本应失败');
    ok(ctx, /重复/.test(r.stderr), '报错应说明版本重复');

    // 归档里也有与顶层同版本且内容一致 → 去重不报错；不一致 → 报错
    const topFiles = { 'main.mjs': 'export const v = 5;\n' };
    const same = await newFixture('g5same');
    const sameTop = await writePlugin(same, 'ext-a', { id: 'ext-a', name: '扩展 A', version: '5.0.0', kind: 'dsh-extension' }, topFiles);
    // 归档=顶层目录的完整副本（哈希必然一致）
    await fs.mkdir(path.join(same, 'archive', 'ext-a'), { recursive: true });
    await fs.cp(sameTop, path.join(same, 'archive', 'ext-a', '5.0.0'), { recursive: true });
    r = build(same);
    eq(ctx, r.status, 0, `同版本同内容归档应去重成功：${r.stderr}`);
    ok(ctx, !Object.hasOwn(readIndex(same).plugins[0], 'versions'), '去重后无其他归档 → 不输出 versions');

    const conflict = await newFixture('g5conflict');
    await writePlugin(conflict, 'ext-a', { id: 'ext-a', name: '扩展 A', version: '5.0.0', kind: 'dsh-extension' }, topFiles);
    await writeArchive(conflict, 'ext-a', '5.0.0', { 'main.mjs': 'export const v = 999;\n' });
    r = build(conflict);
    ok(ctx, r.status !== 0, '同版本内容不一致应失败');
    ok(ctx, r.stderr.includes('哈希不一致'), '报错应说明哈希不一致');
  });

  /* ---------------------------------------------------------------- */
  /* 组 6：archive-version.mjs                                         */
  /* ---------------------------------------------------------------- */
  await group('组6 archive-version.mjs：复制/排除/拒绝覆盖/非法参数/--from', async (ctx) => {
    const root = await newFixture('g6');
    const demoDir = await writePlugin(
      root,
      'demo-arch',
      { id: 'demo-arch', name: '归档测试', version: '2.0.0', kind: 'dsh-extension' },
      {
        'index.js': 'export default 2;\n',
        'lib/a.txt': 'hello\n',
        'node_modules/pkg/x.js': 'module.exports = 1;\n',
        '.test-data/f.json': '{}\n',
        '.tmp-foo/bar.txt': 'tmp\n',
        'debug.log': 'log line\n',
        'coverage/c.json': '{}\n',
        'xhh-login-test-123/state.json': '{"a":1}\n',
      },
    );

    // --help
    let r = run(root, 'archive-version.mjs', ['--help']);
    eq(ctx, r.status, 0, '--help 应退出 0');
    ok(ctx, r.stdout.includes('用法'), '--help 应打印用法');

    // 正常归档当前工作区
    r = run(root, 'archive-version.mjs', ['demo-arch']);
    eq(ctx, r.status, 0, `归档应成功：${r.stderr}`);
    ok(ctx, r.stdout.includes('archive/demo-arch/2.0.0/'), '应打印写入路径');
    ok(ctx, r.stdout.includes('node scripts/build-index.mjs'), '应提示运行 build-index');
    ok(ctx, r.stdout.includes('index.json'), '应提示提交 index.json');

    const archived = path.join(root, 'archive', 'demo-arch', '2.0.0');
    ok(ctx, fsSync.existsSync(path.join(archived, 'plugin.json')), '归档含 plugin.json');
    eq(ctx, JSON.parse(fsSync.readFileSync(path.join(archived, 'plugin.json'), 'utf8')).version, '2.0.0', '归档版本');
    ok(ctx, fsSync.existsSync(path.join(archived, 'index.js')), '归档含 index.js');
    ok(ctx, fsSync.existsSync(path.join(archived, 'lib', 'a.txt')), '归档含子目录文件');
    for (const ex of [
      'node_modules',
      '.test-data',
      '.tmp-foo',
      'debug.log',
      'coverage',
      'xhh-login-test-123',
    ]) {
      ok(ctx, !fsSync.existsSync(path.join(archived, ex)), `应排除 ${ex}`);
    }
    // 不自动改 index.json
    eq(ctx, readIndex(root).plugins.length, 0, 'archive-version 不自动改 index.json');

    // 重复执行拒绝覆盖，原内容不变
    const before = fsSync.readFileSync(path.join(archived, 'plugin.json'), 'utf8');
    fsSync.writeFileSync(path.join(demoDir, 'marker.txt'), 'new\n');
    r = run(root, 'archive-version.mjs', ['demo-arch']);
    ok(ctx, r.status !== 0, '目标已存在应非零退出');
    ok(ctx, r.stderr.includes('拒绝覆盖'), '应提示拒绝覆盖');
    eq(ctx, fsSync.readFileSync(path.join(archived, 'plugin.json'), 'utf8'), before, '原归档文件不变');
    ok(ctx, !fsSync.existsSync(path.join(archived, 'marker.txt')), '未写入新文件');

    // 非法参数
    r = run(root, 'archive-version.mjs', []);
    ok(ctx, r.status !== 0, '缺 id 应非零');
    r = run(root, 'archive-version.mjs', ['Bad/Id']);
    ok(ctx, r.status !== 0, '非法 id（含 /）应非零');
    r = run(root, 'archive-version.mjs', ['../evil']);
    ok(ctx, r.status !== 0, '非法 id（含 ..）应非零');
    r = run(root, 'archive-version.mjs', ['not-exist']);
    ok(ctx, r.status !== 0, '不存在的插件应非零');
    r = run(root, 'archive-version.mjs', ['demo-arch', '--bogus']);
    ok(ctx, r.status !== 0, '未知参数应非零');

    // 非法版本号拒绝
    await writePlugin(root, 'badver', { id: 'badver', name: '坏版本', version: '1.0/../x', kind: 'dsh-extension' }, { 'a.js': '1\n' });
    r = run(root, 'archive-version.mjs', ['badver']);
    ok(ctx, r.status !== 0, '非法版本号应非零');
    ok(ctx, /非法/.test(r.stderr) || /version/.test(r.stderr), '应提示版本非法');
    ok(ctx, !fsSync.existsSync(path.join(root, 'archive', 'badver')), '非法版本不创建归档目录');

    await writePlugin(root, 'emptyver', { id: 'emptyver', name: '空版本', kind: 'dsh-extension' }, { 'a.js': '1\n' });
    r = run(root, 'archive-version.mjs', ['emptyver']);
    ok(ctx, r.status !== 0, '缺少 version 应非零');

    // --from <rev>：从历史 git 提交读，不读工作区残留
    const gitOk = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
    if (gitOk) {
      const g = (args) =>
        spawnSync('git', args, {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
        });
      // 工作区改成 1.0.0 作为历史内容
      await fs.writeFile(
        path.join(demoDir, 'plugin.json'),
        `${JSON.stringify({ id: 'demo-arch', name: '归档测试', version: '1.0.0', kind: 'dsh-extension' }, null, 2)}\n`,
      );
      await fs.writeFile(path.join(demoDir, 'index.js'), 'export default 1;\n');
      // 先 git init 并提交 plugins/demo-arch
      ok(ctx, g(['init', '-q']).status === 0, 'git init');
      ok(ctx, g(['add', 'plugins/demo-arch']).status === 0, 'git add');
      ok(ctx, g(['commit', '-q', '-m', 'old 1.0.0']).status === 0, 'git commit');

      // 工作区改成 2.0.0（未提交）：--from HEAD 必须读 1.0.0 而非工作区
      await fs.writeFile(
        path.join(demoDir, 'plugin.json'),
        `${JSON.stringify({ id: 'demo-arch', name: '归档测试', version: '2.0.0', kind: 'dsh-extension' }, null, 2)}\n`,
      );
      await fs.writeFile(path.join(demoDir, 'index.js'), 'export default 2;\n');
      await fs.writeFile(path.join(demoDir, 'worktree-only.txt'), 'only in workspace\n');

      r = run(root, 'archive-version.mjs', ['demo-arch', '--from', 'HEAD']);
      eq(ctx, r.status, 0, `--from HEAD 应成功：${r.stderr}`);
      const oldDir = path.join(root, 'archive', 'demo-arch', '1.0.0');
      ok(ctx, fsSync.existsSync(path.join(oldDir, 'plugin.json')), '归档含 1.0.0 plugin.json');
      eq(ctx, JSON.parse(fsSync.readFileSync(path.join(oldDir, 'plugin.json'), 'utf8')).version, '1.0.0', '版本取自历史提交');
      eq(ctx, fsSync.readFileSync(path.join(oldDir, 'index.js'), 'utf8'), 'export default 1;\n', '内容取自历史提交');
      ok(ctx, !fsSync.existsSync(path.join(oldDir, 'worktree-only.txt')), '不读工作区残留');
      ok(ctx, !fsSync.existsSync(path.join(oldDir, 'node_modules')), '--from 也排除 node_modules');

      r = run(root, 'archive-version.mjs', ['demo-arch', '--from', 'no-such-rev']);
      ok(ctx, r.status !== 0, '不存在的 --from 引用应非零');
    } else {
      console.log('  · 跳过 --from 子项（本机没有 git）');
    }
  });

  /* ---------------------------------------------------------------- */
  /* 组 7：check-versions.mjs 归档版本哈希不可变闸                     */
  /* ---------------------------------------------------------------- */
  await group('组7 check-versions：归档版本哈希变化报错，未变通过，schema 不变', async (ctx) => {
    const gitOk = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
    if (!gitOk) {
      console.log('  · 跳过（本机没有 git）');
      return;
    }
    const root = await newFixture('g7');
    await writePlugin(
      root,
      'ext-a',
      { id: 'ext-a', name: '扩展 A', version: '2.0.0', kind: 'dsh-extension' },
      { 'main.mjs': 'export const v = 2;\n' },
    );
    await writeArchive(root, 'ext-a', '1.0.0', { 'main.mjs': 'export const v = 1;\n' });
    eq(ctx, build(root).status, 0, '初始 build');

    const g = (args) =>
      spawnSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
      });
    eq(ctx, g(['init', '-q']).status, 0, 'git init');
    eq(ctx, g(['add', '-A']).status, 0, 'git add');
    eq(ctx, g(['commit', '-q', '-m', 'base']).status, 0, 'git commit base');

    const check = () => run(root, 'check-versions.mjs', ['--base', 'HEAD']);
    let r = check();
    eq(ctx, r.status, 0, `未篡改应通过：${r.stderr}`);
    ok(ctx, r.stdout.includes('ext-a@2.0.0') || r.stdout.includes('逐个比过 sha256'), '应输出比对摘要');

    // 改归档内容（不重建索引）→ 归档指纹与基准索引不一致 → 报错
    await fs.writeFile(path.join(root, 'archive', 'ext-a', '1.0.0', 'main.mjs'), 'export const v = 666;\n');
    r = check();
    ok(ctx, r.status !== 0, '归档内容变化应非零退出');
    ok(ctx, r.stderr.includes('这个版本号已经发过，但内容被换掉了'), '沿用既有错误文案');
    ok(ctx, r.stderr.includes('ext-a@1.0.0'), '应点名 ext-a@1.0.0');

    // 还原归档内容 → 重新通过
    await fs.writeFile(path.join(root, 'archive', 'ext-a', '1.0.0', 'main.mjs'), 'export const v = 1;\n');
    eq(ctx, check().status, 0, '还原归档内容后应通过');

    // 改索引里 versions[0]（顶层版本项）哈希 → 也应被拦
    const idx = readIndex(root);
    const row = idx.plugins.find((p) => p.id === 'ext-a');
    row.versions[0].sha256_v2 = row.versions[0].sha256_v2.replace(/^./, (ch) => (ch === 'a' ? 'b' : 'a'));
    writeIndex(root, idx);
    r = check();
    ok(ctx, r.status !== 0, '索引 versions[0] 哈希被改应非零');
    ok(ctx, r.stderr.includes('ext-a@2.0.0'), '应点名 ext-a@2.0.0');
  });
} finally {
  for (const d of temps) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
}

if (failedGroups) {
  console.error(`\n${failedGroups} 组失败，${passedGroups} 组通过`);
  process.exitCode = 1;
} else {
  console.log(`\n全部通过（${passedGroups} 组）`);
}
