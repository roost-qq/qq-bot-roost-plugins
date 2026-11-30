/**
 * 安装 / 启动流程的契约
 * =====================
 *
 * 2026-11-30 一轮体检补的四件事，各锁一条：
 *   1. 源选择：normalizeSource + installPlugin 分流（auto = Gitee 优先）
 *   2. 资源完整性：miao 只装代码丢了 resources/ 图片时要报错
 *   3. redis.mGet：LocalRedis 漏了它，锅巴消息统计读不出来
 *   4. 默认启动模式 manual（install.js 源码形状）
 *
 * 跑法：node --test test/install-flow.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { parseRepo, normalizeSource, verifyPluginAssets } from '../lib/installer.mjs';
import { ensureRedisMGet, ensureRedisCompat } from '../lib/worker.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

test('parseRepo 认 GitHub / Gitee / 裸 owner/repo', () => {
  assert.deepEqual(parseRepo('yoimiya-kokomi/miao-plugin'), {
    owner: 'yoimiya-kokomi', repo: 'miao-plugin', host: '',
  });
  assert.deepEqual(parseRepo('https://github.com/a/b.git'), {
    owner: 'a', repo: 'b', host: 'github',
  });
  assert.deepEqual(parseRepo('https://gitee.com/longhengmu/guoba-plugin-next'), {
    owner: 'longhengmu', repo: 'guoba-plugin-next', host: 'gitee',
  });
});

test('normalizeSource 只认 gitee/github，其它回落 auto', () => {
  assert.equal(normalizeSource('gitee'), 'gitee');
  assert.equal(normalizeSource('GitHub'), 'github');
  assert.equal(normalizeSource(''), 'auto');
  assert.equal(normalizeSource('gitlab'), 'auto');
  assert.equal(normalizeSource('', 'gitee'), 'gitee');
});

test('verifyPluginAssets 对普通插件零开销放行', () => {
  const r = verifyPluginAssets('some-small-plugin');
  assert.equal(r.ok, true);
  assert.equal(r.checked, false);
});

test('verifyPluginAssets 缺图时明确报错，不静默放过', () => {
  // 真机运行时里 miao 有 6697 张图；这里用临时 home 造一个「只有代码没图」的残缺目录
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-assets-'));
  const prev = process.env.ROOST_YUNZAI_SHARED;
  try {
    process.env.ROOST_YUNZAI_SHARED = tmp;
    // paths 模块在 import 时已读环境，这里只验证规则函数的纯逻辑分支：
    // 目录不存在 = 0 张图 = 必须报错
    const r = verifyPluginAssets('miao-plugin');
    assert.equal(r.ok, false);
    assert.equal(r.checked, true);
    assert.match(r.error, /资源不完整/);
    assert.match(r.error, /重装/);
  } finally {
    if (prev === undefined) delete process.env.ROOST_YUNZAI_SHARED;
    else process.env.ROOST_YUNZAI_SHARED = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureRedisMGet 用 get 补 mGet，已有则不覆盖', async () => {
  const store = { a: '1', b: '2' };
  const redis = {
    get: async (k) => store[k] ?? null,
  };
  ensureRedisMGet(redis);
  assert.equal(typeof redis.mGet, 'function');
  assert.deepEqual(await redis.mGet(['a', 'b', 'none']), ['1', '2', null]);
  assert.deepEqual(await redis.mGet('a'), ['1']);

  const sentinel = async () => ['sentinel'];
  redis.mGet = sentinel;
  ensureRedisMGet(redis);
  assert.equal(redis.mGet, sentinel, '已有 mGet 时不能被覆盖');
});

test('ensureRedisCompat 补齐 genshin DailyCache 用的全部 zset 方法', async () => {
  // 用 LocalRedis 的形状造一个最小桩：zRangeWithScores 返回 [{value,score}]
  const zsets = {
    ck: [
      { value: 'uid-a', score: 3 },
      { value: 'uid-b', score: 10 },
      { value: 'uid-c', score: 60 },
      { value: 'uid-d', score: 99 },
    ],
  };
  const removed = [];
  const redis = {
    get: async () => null,
    zRangeWithScores: async (key) => zsets[key] ?? [],
    zRem: async (key, members) => {
      zsets[key] = (zsets[key] ?? []).filter((i) => !members.includes(i.value));
      removed.push(...members);
      return members.length;
    },
  };
  ensureRedisCompat(redis);

  for (const m of ['mGet', 'zRangeByScore', 'zRangeByScoreWithScores', 'zCount', 'zRemRangeByScore']) {
    assert.equal(typeof redis[m], 'function', `${m} 应被补齐`);
  }
  assert.deepEqual(await redis.zRangeByScore('ck', 0, 60), ['uid-a', 'uid-b', 'uid-c']);
  assert.deepEqual(await redis.zRangeByScore('ck', 0, 60, 1, 1), ['uid-b']);
  assert.equal(await redis.zCount('ck', 10, 10), 1);
  assert.equal(await redis.zCount('ck', '-inf', 60), 3);
  const withScores = await redis.zRangeByScoreWithScores('ck', 99, 99);
  assert.deepEqual(withScores, [{ value: 'uid-d', score: 99 }]);
  assert.equal(await redis.zRemRangeByScore('ck', 3, 3), 1);
  assert.deepEqual(removed, ['uid-a']);
});

test('ensureRedisCompat 不覆盖真 Redis 已有的方法', async () => {
  const sentinel = async () => ['sentinel'];
  const redis = { get: async () => null, zRangeByScore: sentinel };
  ensureRedisCompat(redis);
  assert.equal(redis.zRangeByScore, sentinel);
});

test('老格式主人号（有 uin 无 openid/source）会被自动升级', () => {
  const src = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.match(src, /const legacy = Boolean\(readMaster\(\)\) && !existing && !readMasterOpenid\(\)/);
  assert.match(src, /!force && readMaster\(\) && !canUpgrade && !legacy/);
  assert.match(src, /upgraded: legacy/);
});

test('默认启动模式是 manual，且提供 start/startup 路由', () => {
  const src = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.match(src, /v === 'auto' \? 'auto' : 'manual'/, '默认值必须是 manual');
  assert.match(src, /POST', '\/runtime\/start'/, '要有启动路由');
  assert.match(src, /POST', '\/runtime\/startup'/, '要有模式切换路由');
  assert.match(src, /if \(state\.startup === 'auto'\) await boot\(\)/, '只有 auto 才自动 boot');
});

test('安装路由把 source 传下去，并带回 reload 结果', () => {
  const src = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.match(src, /installFromMarket\(item, \{ log, source: body\?\.source \}\)/);
  assert.match(src, /installPlugin\(repo, \{ log, source: body\?\.source \}\)/);
  assert.match(src, /reloaded: isReady\(\) && !state\.lastError/, '要回传 reload 是否成功');
});
