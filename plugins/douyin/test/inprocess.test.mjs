/**
 * 进程内动作与它依赖的四个小模块
 * ==============================
 *
 * 面板按钮现在走 `ui.runtime: "inprocess"`（宿主 `import()` 进来直接调函数）。
 * 这条路换了执行位置，四条「换了位置就容易错」的东西各有一个测试：
 *
 *   1. 数据目录推断 —— 两种形态必须落到同一个目录，否则 profile 两份；
 *   2. 跨进程工作锁 —— 面板与定时刷不能同时操作同一个标签页；
 *   3. 主人号文件 —— 一侧核对、另一侧要立刻读到；
 *   4. 二维码版本号 —— 图没变就不能换，否则面板一直闪。
 *
 * 不测真正开浏览器：那要一台有 Edge 的机器，而且属于 `browser-lifecycle` 的
 * 范围。这里只保证「调度层」是对的。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveDataDir } from '../lib/paths.mjs';
import { createWorkLock } from '../lib/work-lock.mjs';
import { createOwnerStore } from '../lib/owner-store.mjs';
import { createLoginMeta } from '../lib/login-meta.mjs';

const tmp = (tag) => mkdtempSync(join(tmpdir(), `dy-${tag}-`));

/** 造一个「装好的扩展目录」：`<数据目录>/extensions/<id>` */
function fakeInstall() {
  const dataDir = tmp('data');
  const here = join(dataDir, 'extensions', 'douyin');
  mkdirSync(here, { recursive: true });
  writeFileSync(join(dataDir, 'api-clients.json'), '{}');
  return { dataDir, here };
}

test('数据目录：宿主注入 ROOST_LAUNCHER_DIR 时优先用它', () => {
  const prev = process.env.ROOST_LAUNCHER_DIR;
  process.env.ROOST_LAUNCHER_DIR = 'D:/somewhere/roost';
  try {
    assert.equal(resolveDataDir('D:/unrelated/plugins/douyin'), 'D:/somewhere/roost');
  } finally {
    if (prev === undefined) delete process.env.ROOST_LAUNCHER_DIR;
    else process.env.ROOST_LAUNCHER_DIR = prev;
  }
});

test('数据目录：没有 env 时按 <数据目录>/extensions/<id> 往上推两级', () => {
  const prev = process.env.ROOST_LAUNCHER_DIR;
  delete process.env.ROOST_LAUNCHER_DIR;
  try {
    const { dataDir, here } = fakeInstall();
    assert.equal(resolveDataDir(here), dataDir);
  } finally {
    if (prev !== undefined) process.env.ROOST_LAUNCHER_DIR = prev;
  }
});

test('数据目录：开发仓（往上两级不是宿主目录）退到临时目录，不往仓库写', () => {
  const prev = process.env.ROOST_LAUNCHER_DIR;
  delete process.env.ROOST_LAUNCHER_DIR;
  try {
    const repo = tmp('repo');
    const here = join(repo, 'plugins', 'douyin');
    mkdirSync(here, { recursive: true });
    const got = resolveDataDir(here);
    assert.notEqual(got, repo);
    assert.ok(got.includes('roost-douyin'), `应退到临时目录，实际 ${got}`);
  } finally {
    if (prev !== undefined) process.env.ROOST_LAUNCHER_DIR = prev;
  }
});

test('工作锁：第二个进程抢不到，放掉后才拿得到（且带人话）', () => {
  const dir = tmp('lock');
  const a = createWorkLock({ dir });
  const b = createWorkLock({ dir });

  assert.deepEqual(a.acquire('刷抖音'), { ok: true });
  const blocked = b.acquire('登录');
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /正在刷抖音/);

  a.release();
  assert.deepEqual(b.acquire('登录'), { ok: true });
  b.release();
});

test('工作锁：心跳没过期就不许抢，进程不在才判过期', () => {
  const dir = tmp('lock-stale');
  const file = join(dir, 'douyin.work');
  mkdirSync(dir, { recursive: true });

  /** 心跳很新、pid 是一个不可能存在的号：只有 pid 判定为死时才会被抢 */
  writeFileSync(file, JSON.stringify({ pid: 0, name: '刷抖音', at: Date.now() }));
  const l = createWorkLock({ dir });
  assert.deepEqual(l.acquire('登录'), { ok: true });
  l.release();

  /** 心跳老到超过阈值，即便 pid 看着像活的也按过期处理 */
  writeFileSync(file, JSON.stringify({ pid: process.pid, name: '刷抖音', at: Date.now() - 10 * 60_000 }));
  const l2 = createWorkLock({ dir });
  assert.deepEqual(l2.acquire('登录'), { ok: true });
  l2.release();
});

test('工作锁：withLock 抢不到时直接回话，不执行函数', async () => {
  const dir = tmp('lock-with');
  const held = createWorkLock({ dir });
  held.acquire('刷抖音');

  let ran = false;
  const other = createWorkLock({ dir });
  const r = await other.withLock('登录', async () => { ran = true; return { ok: true }; });
  assert.equal(ran, false);
  assert.equal(r.ok, false);
  assert.match(r.message, /正在刷抖音/);

  held.release();
  const ok = await other.withLock('登录', async () => ({ ok: true, message: '跑了' }));
  assert.deepEqual(ok, { ok: true, message: '跑了' });
});

test('主人号：合并写、跨实例读到同一份，不认识的字段不落盘', () => {
  const dir = tmp('owner');
  const a = createOwnerStore({ dir });
  const b = createOwnerStore({ dir });

  assert.equal(a.get().nickname, '');
  a.save({ nickname: '倦飞之鸟', secUid: 'MS4wAAA' });
  /** mtime 缓存要能发现另一个实例的写入 */
  assert.equal(b.get().nickname, '倦飞之鸟');

  b.save({ uid: '123' });
  const v = a.get();
  assert.equal(v.nickname, '倦飞之鸟');
  assert.equal(v.uid, '123');

  const onDisk = JSON.parse(readFileSync(join(dir, 'douyin-owner.json'), 'utf8'));
  assert.deepEqual(Object.keys(onDisk).sort(), ['confirmedInput', 'input', 'nickname', 'secUid', 'uid']);
});

test('二维码版本号：图没变不换 at，图变了才换', () => {
  let t = 1000;
  const meta = createLoginMeta({ now: () => t });
  const shot = 'data:image/png;base64,AAAAAAAAAAAA';

  const first = meta({ ok: true, shot });
  assert.equal(first.at, 1000);
  assert.equal(first.hasShot, true);

  t = 6000;
  const same = meta({ ok: true, shot });
  assert.equal(same.at, 1000, '同一张图不该换版本号（换了面板就重新下载、看起来在闪）');

  t = 9000;
  const changed = meta({ ok: true, shot: `${shot}ZZZZ` });
  assert.equal(changed.at, 9000);

  t = 12000;
  const gone = meta({ ok: false });
  assert.equal(gone.hasShot, false);
  assert.equal(gone.shot, '', '不能把截图 base64 写进面板数据');
});

test('二维码版本号：visible 会被记住，下一轮不传也沿用', () => {
  const meta = createLoginMeta();
  assert.equal(meta({ ok: true }, true).visible, true);
  assert.equal(meta({ ok: true }).visible, true);
  assert.equal(meta({ ok: true }, false).visible, false);
});
