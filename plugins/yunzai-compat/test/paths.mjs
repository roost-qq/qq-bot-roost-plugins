#!/usr/bin/env node
/**
 * 目录规划与迁移验证。
 *
 *   node test/paths.mjs
 *
 * 验三件在真机上最容易静默失效的事：
 *
 * 1. **共享根取谁**：`ctx.sharedDir`（框架 1.2.3+）优先，老框架退回反推 HOME。
 *    取错了不会报错，只会把 188MB 运行时下到别的地方，或者升级后凭空消失。
 * 2. **迁移**：老布局 `data/<插件id>` → `data/shared/<插件id>`，且新位置非空时不动。
 * 3. **file: 依赖的链接**：TRSS 的 lodash / md5 / moment / node-fetch / oicq 靠
 *    junction 指到 `lib/modules/`。目录被复制过（cpSync / 解压）时 junction 会变成
 *    真实目录，`lodash/index.js` 里那句 `../../../node_modules/es-toolkit/...`
 *    就落到错误的层，启动时报 `Cannot find module`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { initPaths, pathsState, migrateLegacyShared, repairModuleLinks, ensureCorePlugins, zyunzaiPluginsDir } = await import('../lib/paths.mjs');

let pass = 0;
const fails = [];

async function ok(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`ok   ${name}`);
  }
  catch (e) {
    fails.push({ name, error: e });
    console.log(`FAIL ${name}\n     ${e?.message ?? e}`);
  }
}

/** 造一个假 HOME，返回常用路径 */
function fakeHome(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `yc-${tag}-`));
  const dataDir = path.join(root, 'data', 'bots', 'main', 'plugins', 'yunzai-compat');
  const sharedDir = path.join(root, 'data', 'shared', 'yunzai-compat');
  const legacyRoot = path.join(root, 'data', 'yunzai-compat');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, sharedDir, legacyRoot };
}

/* ---------------- 一、共享根取谁 ---------------- */

await ok('新框架：用 ctx.sharedDir，并把老位置记下来当迁移源', () => {
  const h = fakeHome('ctx');
  const s = initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
  assert.equal(s.sharedSource, 'ctx');
  assert.equal(s.sharedRoot, path.resolve(h.sharedDir));
  assert.equal(s.legacyRoot, path.resolve(h.legacyRoot), '要留一个迁移源');
  fs.rmSync(h.root, { recursive: true, force: true });
});

await ok('老框架：只给 dataDir 时退回 <HOME>/data/<插件id>', () => {
  const h = fakeHome('legacy');
  const s = initPaths({ dataDir: h.dataDir });
  assert.equal(s.sharedSource, 'legacy');
  assert.equal(s.sharedRoot, path.resolve(h.legacyRoot));
  assert.equal(s.legacyRoot, null, '已经在老位置了，没有迁移源');
  fs.rmSync(h.root, { recursive: true, force: true });
});

await ok('ROOST_YUNZAI_SHARED 优先级最高', () => {
  const h = fakeHome('env');
  const custom = path.join(h.root, 'elsewhere');
  process.env.ROOST_YUNZAI_SHARED = custom;
  try {
    const s = initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
    assert.equal(s.sharedSource, 'env');
    assert.equal(s.sharedRoot, path.resolve(custom));
  }
  finally {
    delete process.env.ROOST_YUNZAI_SHARED;
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

await ok('什么都没有时落到插件目录 .data（脱离宿主调试）', () => {
  const savedHome = process.env.ROOST_HOME;
  delete process.env.ROOST_HOME;
  try {
    const s = initPaths({});
    assert.equal(s.sharedSource, 'local');
    assert.match(s.sharedRoot, /\.data$/);
  }
  finally {
    if (savedHome !== undefined) process.env.ROOST_HOME = savedHome;
  }
});

/* ---------------- 二、迁移 ---------------- */

await ok('迁移：旧位置有内容、新位置空 → 整体搬过去', () => {
  const h = fakeHome('move');
  fs.mkdirSync(path.join(h.legacyRoot, 'runtime', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(h.legacyRoot, 'kv.json'), '{"uid":1}');

  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
  const r = migrateLegacyShared();

  assert.equal(r.reason, 'ok');
  assert.equal(r.moved, true);
  assert.ok(fs.existsSync(path.join(h.sharedDir, 'kv.json')), 'kv.json 要在新位置');
  assert.ok(fs.existsSync(path.join(h.sharedDir, 'runtime', 'lib')), 'runtime 要跟着走');
  assert.equal(fs.existsSync(h.legacyRoot), false, '旧位置要清掉');
  fs.rmSync(h.root, { recursive: true, force: true });
});

await ok('迁移：新位置已有内容 → 一个字节都不动', () => {
  const h = fakeHome('keep');
  fs.mkdirSync(path.join(h.legacyRoot, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(h.legacyRoot, 'old.txt'), 'old');
  fs.mkdirSync(h.sharedDir, { recursive: true });
  fs.writeFileSync(path.join(h.sharedDir, 'new.txt'), 'new');

  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
  const r = migrateLegacyShared();

  assert.equal(r.reason, 'target-not-empty');
  assert.equal(r.moved, false);
  assert.ok(fs.existsSync(path.join(h.sharedDir, 'new.txt')));
  assert.ok(fs.existsSync(path.join(h.legacyRoot, 'old.txt')), '旧位置留给人自己处理');
  fs.rmSync(h.root, { recursive: true, force: true });
});

await ok('迁移：旧位置本来就没有 → 直接跳过，不报错', () => {
  const h = fakeHome('absent');
  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
  const r = migrateLegacyShared();
  assert.equal(r.reason, 'absent');
  assert.equal(r.moved, false);
  fs.rmSync(h.root, { recursive: true, force: true });
});

/* ---------------- 三、file: 依赖的链接 ---------------- */

/** 造一个最小 runtime：lib/modules/<name> 是真源，node_modules/<name> 按坏法摆放 */
function fakeRuntime(h, { samePkg = true } = {}) {
  const rt = path.join(h.sharedDir, 'runtime');
  const nm = path.join(rt, 'node_modules');
  const modules = path.join(rt, 'lib', 'modules');
  fs.mkdirSync(nm, { recursive: true });

  const writePkg = (dir, obj) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(obj));
    fs.writeFileSync(path.join(dir, 'index.js'), 'export default {};\n');
  };

  // 真源：TRSS 的内联模块，package.json 里**没有 version**
  writePkg(path.join(modules, 'lodash'), { name: 'lodash', type: 'module', main: 'index.js' });
  // 断掉的链接
  fs.symlinkSync(path.join(h.root, 'gone'), path.join(nm, 'broken'), 'junction');
  writePkg(path.join(modules, 'broken'), { name: 'broken', main: 'index.js' });
  // node_modules 里根本没有
  writePkg(path.join(modules, 'md5'), { name: 'md5', main: 'index.js' });
  // 被复制成真实目录的副本（cpSync / 解压的产物）
  writePkg(path.join(nm, 'lodash'), samePkg
    ? { name: 'lodash', type: 'module', main: 'index.js' }
    : { name: 'lodash', version: '4.17.21', main: 'index.js' });

  return { rt, nm, modules };
}

await ok('链接修复：断链重建、缺失补建、真实副本换回 junction', () => {
  const h = fakeHome('relink');
  const { nm } = fakeRuntime(h);
  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });

  const fixed = repairModuleLinks();
  assert.equal(fixed, 3, '三个都该修');

  for (const name of ['broken', 'md5', 'lodash']) {
    assert.ok(fs.lstatSync(path.join(nm, name)).isSymbolicLink(), `${name} 应该是链接`);
  }
  // 链接要真的能解析到内容
  assert.ok(fs.existsSync(path.join(fs.realpathSync(path.join(nm, 'lodash')), 'index.js')));
  fs.rmSync(h.root, { recursive: true, force: true });
});

await ok('链接修复：node_modules 里是另一个版本的正式包 → 不动', () => {
  const h = fakeHome('foreign');
  const { nm } = fakeRuntime(h, { samePkg: false });
  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });

  repairModuleLinks();
  const lodash = path.join(nm, 'lodash');
  assert.equal(fs.lstatSync(lodash).isSymbolicLink(), false, '有版本号的正式包不能被替换');
  assert.equal(JSON.parse(fs.readFileSync(path.join(lodash, 'package.json'), 'utf8')).version, '4.17.21');
  fs.rmSync(h.root, { recursive: true, force: true });
});

await ok('链接修复：第二次调用是空操作（幂等）', () => {
  const h = fakeHome('idem');
  fakeRuntime(h);
  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
  const first = repairModuleLinks();
  const second = repairModuleLinks();
  assert.ok(first > 0);
  assert.equal(second, 0, '第二次不该再修');
  fs.rmSync(h.root, { recursive: true, force: true });
});

/**
 * TRSS 核心自带的 plugins/other + plugins/system：vendor 运行时只搬了 lib/，
 * 漏了这两个目录。liangshi-calc 直接 import `plugins/other/restart.js`，缺了整个
 * app 加载失败（2026-11-30 实测）。ensureCorePlugins 缺哪个补哪个、已存在不覆盖。
 */
await ok('ensureCorePlugins：缺 other/system 就补齐，且不覆盖已有目录', () => {
  const h = fakeHome('core');
  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
  const dir = zyunzaiPluginsDir();
  fs.mkdirSync(dir, { recursive: true });

  const first = ensureCorePlugins();
  assert.ok(first.copied.includes('other'), '要补 other');
  assert.ok(first.copied.includes('system'), '要补 system');
  assert.ok(fs.existsSync(path.join(dir, 'other', 'restart.js')), 'restart.js 要到位');

  /** 第二次：已存在，全部 skipped，不再复制 */
  const second = ensureCorePlugins();
  assert.equal(second.copied.length, 0, '第二次不该再复制');
  assert.ok(second.skipped.includes('other'));

  /** 用户自己更新了运行时里的版本，不能被内置覆盖 */
  fs.writeFileSync(path.join(dir, 'other', 'restart.js'), '// user version', 'utf8');
  ensureCorePlugins();
  assert.equal(fs.readFileSync(path.join(dir, 'other', 'restart.js'), 'utf8'), '// user version');
  fs.rmSync(h.root, { recursive: true, force: true });
});

await ok('pathsState 返回的是副本，外部改它不影响内部', () => {
  const h = fakeHome('state');
  initPaths({ dataDir: h.dataDir, sharedDir: h.sharedDir });
  const s = pathsState();
  s.sharedRoot = '/nope';
  assert.notEqual(pathsState().sharedRoot, '/nope');
  fs.rmSync(h.root, { recursive: true, force: true });
});

console.log(`\n${pass}/${pass + fails.length} 通过`);
if (fails.length) {
  for (const f of fails) console.error(`\n${f.name}\n${f.error?.stack ?? f.error}`);
  process.exit(1);
}
