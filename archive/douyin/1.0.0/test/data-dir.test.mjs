/**
 * 数据目录注入的回归测试
 * ======================
 *
 * 2026-11-29 事故：`ui/main.mjs` 曾用 `process.env.AURABOT_DATA_DIR = DATA_DIR`
 * 把数据目录交给 `duty.mjs`。这个文件跑在**宿主进程**里，那一行改的是 DSH
 * 主进程的全局环境 —— 同进程的 aurabot 插件跟着改道，把记账写进我们的
 * `usage.json`（用它自己的数组格式），dsh-roost 的 `usage.summary()` 读到
 * 数组取 `.total` 抛 TypeError，面板概览整页「读不到宿主状态」。
 *
 * 所以这里锁死两条：注入生效、进程环境一个字都不许动。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('setDataDir 生效，但不写进程环境', async () => {
  const { setDataDir, dataDir } = await import('../lib/host-shim.mjs');
  const before = process.env.AURABOT_DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'dy-datadir-'));
  try {
    setDataDir(dir);
    assert.equal(dataDir('douyin.json'), join(dir, 'douyin.json'));
    assert.equal(process.env.AURABOT_DATA_DIR, before, 'setDataDir 不能碰 AURABOT_DATA_DIR');
  } finally {
    setDataDir('');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('进程内动作不污染 AURABOT_DATA_DIR', async () => {
  const guard = join(tmpdir(), 'aurabot-must-not-change');
  const before = process.env.AURABOT_DATA_DIR;
  process.env.AURABOT_DATA_DIR = guard;
  try {
    const { createActions } = await import('../ui/main.mjs');
    const acts = createActions({
      config: { enabled: false, dryRun: true },
      secrets: {},
      env: {},
      log: () => {},
    });
    assert.ok(Object.keys(acts).length >= 9, '动作清单应完整');
    /**
     * 这条断言就是事故本身：只要 createActions 还写一次 env，
     * 同进程的 aurabot 就会把数据写到我们的目录。
     */
    assert.equal(process.env.AURABOT_DATA_DIR, guard, '进程内动作不能改 AURABOT_DATA_DIR');
  } finally {
    /**
     * `createActions()` 里会 `setDataDir()`，不清掉就会留在本进程里，
     * 后面的用例拿到的是上一个用例的目录。
     */
    const { setDataDir } = await import('../lib/host-shim.mjs');
    setDataDir('');
    if (before === undefined) delete process.env.AURABOT_DATA_DIR;
    else process.env.AURABOT_DATA_DIR = before;
  }
});

test('子进程侧同样走 setDataDir，不写环境', async () => {
  const { setDataDir, dataDir } = await import('../lib/host-shim.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'dy-datadir-sub-'));
  try {
    setDataDir(dir);
    assert.equal(dataDir('douyin', 'edge-profile'), join(dir, 'douyin', 'edge-profile'));
  } finally {
    setDataDir('');
    rmSync(dir, { recursive: true, force: true });
  }
});
