#!/usr/bin/env node
/**
 * S23 · 安装依赖时面板轮询不再被目录统计阻塞（限时遍历采样 + 轮询重试）（T1–T6）
 * ================================================================================
 * 跑法：node plugins/song-cover/test/ui-s23.mjs
 *
 * 背景：deps 步骤每秒同步遍历 uv-cache / site-packages 统计大小；Applio 更新后依赖变多、
 * 目录巨大，一次遍历可能 >20s 阻塞扩展事件循环 → 面板 /roost/api/quick 20s 超时报
 * 「请求超时或页面已切离，请重试。」。修复：遍历带时间预算（超时返回 -1 丢弃本轮）、
 * 读取用缓存；面板 pollInstall 偶发超时不立刻停，连续 3 次才报错。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const ENGINES = path.join(EXT, 'lib', 'engines');
const PAGE_FILE = path.join(EXT, 'page.html');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s23-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's23-snap-'));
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

/* T1 dirSizeOf 预算：0 = 不限时返回完整大小；极小预算在大量文件上返回 -1（不阻塞） */
test('T1 dirSizeOf：budgetMs=0 返回完整字节；极小预算遇大量文件返回 -1 且耗时有界', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.equal(typeof mod.dirSizeOf, 'function', '应导出 dirSizeOf');
  const dir = tmp('t1');
  const N = 1500;
  for (let i = 0; i < N; i += 1) fs.writeFileSync(path.join(dir, `f${i}.bin`), Buffer.alloc(100));
  const full = mod.dirSizeOf(dir, 0);
  assert.equal(full, N * 100, '不限时应返回完整大小');
  const t0 = Date.now();
  const limited = mod.dirSizeOf(dir, 1);
  const cost = Date.now() - t0;
  assert.ok(limited === -1 || limited === full, '有限预算要么返回完整大小，要么 -1');
  if (limited === -1) assert.ok(cost < 500, `预算 1ms 不应耗太久：${cost}ms`);
});

/* T2 createDirSampler：-1 不覆盖缓存，完整结果才更新；get 不触发遍历 */
test('T2 createDirSampler：超预算样本(-1)丢弃保留上次完整值；完整样本更新 get()', async () => {
  const mod = await importFresh(path.join(ENGINES, 'rvc-applio.mjs'));
  assert.equal(typeof mod.createDirSampler, 'function', '应导出 createDirSampler');
  const dir = tmp('t2');
  fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(300));
  const s = mod.createDirSampler(dir, 50);
  assert.equal(s.get(), -1, '初始未采样为 -1');
  const v1 = s.sample();
  assert.equal(v1, 300, '小目录完整采样应返回大小');
  assert.equal(s.get(), 300);
  fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.alloc(200));
  const v2 = s.sample();
  assert.equal(v2, 500, '新增文件后应更新');
  assert.equal(s.get(), 500);
  // 预算 0ms（非法/极小）仍可工作，不抛错
  const v3 = s.sample(0);
  assert.equal(v3, 500);
});

/* T3 deps 步骤使用限时采样：不再在每秒定时器/详情里同步全量 dirSizeOf */
test('T3 deps 步骤源码：用 createDepSizeTracker 限时采样（tick 遇 -1 跳过），depsDetail 读缓存', () => {
  const src = fs.readFileSync(path.join(ENGINES, 'rvc-applio.mjs'), 'utf8');
  assert.ok(src.includes('const sizeTracker = createDepSizeTracker(watchDir)'), '应创建 sizeTracker');
  assert.ok(src.includes('const t = sizeTracker.tick();') && src.includes('if (!t) return;'), 'timer 应走 tick 并跳过空结果');
  assert.ok(src.includes('sizeTracker.downloaded()'), 'depsDetail/收尾应读缓存');
  assert.ok(src.includes('if (bytes < 0) return null;'), 'tracker 遇超预算(-1)应丢弃本轮');
  const deps = src.slice(src.indexOf("runBlock('deps'"), src.indexOf("runBlock('ffmpeg'"));
  assert.ok(!deps.includes('dirSizeOf(watchDir)'), 'deps 分支内不应再直接全量遍历 dirSizeOf');
});

/* T4 面板 pollInstall 重试：连续 3 次失败才报错，doInstall 重置计数 */
test('T4 页面静态：pollInstall 连续 3 次失败才停止报错；doInstall 重置 installPollFails', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  new Function(js);
  assert.ok(js.includes('let installPollFails = 0;'), '应有 installPollFails 状态');
  assert.ok(js.includes('installPollFails += 1;'), '失败应累加');
  assert.ok(js.includes('if (installPollFails < 3)'), '不足 3 次应继续轮询');
  assert.ok(js.includes('installPollFails = 0;'), '成功后/新安装应重置');
  assert.ok(js.includes('面板响应慢，正在重试'), '应有重试提示文案');
  const i = js.indexOf('async function doInstall(');
  assert.ok(i >= 0 && js.slice(i, i + 1200).includes('installPollFails = 0'), 'doInstall 应重置计数');
});

/* T5 回归锁：干净 HEAD worktree build-index --check + ext-contract */
test('T5 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\n${(idx.stdout || '').slice(-1200)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, 'ext-contract 应 12/12');
});

/* T6 真机声明 + 无 CRLF */
test('T6 真机声明 + 无 CRLF：真实大目录 pip 安装期间面板轮询不超时未做（替代：T1–T4 离线 + 源码走查）；plugins/song-cover 无 crlf', () => {
  assert.ok(true, '真机验证项未做，如实声明');
  const r = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ls-files --eol 应成功：${r.stderr || ''}`);
  const bad = String(r.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf：\n${bad.join('\n')}`);
});
