/**
 * 0.12.0 订阅中心接入的行为测试（不联网：全部用假 fetch / 假 center）。
 *
 *   node --test test/subscription.mjs
 *
 * 覆盖：
 *   T1  buildOrigins          目标开关 → origins 列表
 *   T2  buildNotice           纯文本播报模板与 notice 形状
 *   T3  echoOriginsResolved   旧宿主别名回显自检
 *   T4  createSubscriptionCenter 请求路径 / 头 / 体 / 非 2xx / 抛错
 *   T5  createCenterRunner    off / unavailable / active 状态机与去重
 *   T6  createPush 中心分支   active → 只 publish，submit 0 次
 *   T7  publish 失败不回落    submit 0 次
 *   T8  publish 403 → 重注册后重试 1 次（同 key），仍不回落
 *   T9  默认关                只走旧 submit
 *   T11 push.state() 形状     旧字段 + center
 *   T12 readConfig 默认/覆盖
 *   T14 plugin.json / README 声明核对
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  buildOrigins,
  buildNotice,
  echoOriginsResolved,
  createSubscriptionCenter,
  createCenterRunner,
  BILI_SOURCE_ID,
  REQUIRED_SCOPE,
} from '../lib/subscription.mjs';
import { createPush } from '../lib/push.mjs';
import { readConfig } from '../lib/config.mjs';

const T = new Date('2026-12-16T10:00:00+08:00').getTime();
const BV1 = 'BV1ZAWM61Eva';
const BV2 = 'BV1ZAWM61Evb';
const POOL = [
  { bvid: BV1, title: '第一条', author: 'UP甲', play: 500000, tname: '动画', desc: '好看', cover: 'https://i0.hdslb.com/a.jpg' },
  { bvid: BV2, title: '第二条', author: 'UP乙', play: 300000, tname: '游戏', desc: '', cover: '' },
];

/* ---------------- 假 fetch / 假 center 工具 ---------------- */

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      hasSignal: Boolean(init.signal),
    };
    calls.push(call);
    const out = handler(call, calls.length);
    if (out instanceof Error) throw out;
    return out;
  };
  fn.calls = calls;
  return fn;
}

const resolvedEcho = (def) => ({
  ok: true,
  status: 200,
  data: {
    ok: true,
    id: def.id,
    updated: false,
    source: {
      id: def.id,
      name: def.name,
      features: def.features.map((f) => ({
        ...f,
        origins: f.origins.map((o) => ({
          platform: 'qq',
          botId: 'bot-1',
          selfId: 'self-1',
          type: o.type,
          id: o.id === 'owner' ? 'OWNER_OPENID_32' : o.id === 'recent' ? 'GROUP_RECENT_OPENID' : o.id,
        })),
      })),
    },
  },
});

/** 假中心：默认 whoami 带 scope、register 回显已解析、publish 成功。calls 记次数/参数 */
function fakeCenter(over = {}) {
  const calls = { whoami: 0, register: [], publish: [], unregister: [] };
  const base = {
    available: true,
    async whoami() {
      calls.whoami += 1;
      return { ok: true, status: 200, scopes: ['subscriptions:read', 'subscriptions:write'] };
    },
    async register(def) {
      calls.register.push(def);
      return resolvedEcho(def);
    },
    async publish(input) {
      calls.publish.push(input);
      return { ok: true, status: 200, data: { ok: true, receipts: [] } };
    },
    async unregister(id) {
      calls.unregister.push(id);
      return { ok: true, status: 200, data: { ok: true, id, removed: true } };
    },
  };
  return { ...base, ...over, calls };
}

const runnerCfg = (over = {}) => ({
  useSubscriptionCenter: true,
  pushOwner: true,
  pushGroup: false,
  pushGroupTarget: '',
  pushApproval: false,
  ...over,
});

/* ============================ T1 buildOrigins ============================ */

test('T1 buildOrigins：只开私聊 / 只开群 / 具体群号 / recent / 都开 / 都不开 / 去重', () => {
  assert.deepEqual(
    buildOrigins({ pushOwner: true, pushGroup: false, pushGroupTarget: '' }),
    [{ type: 'private', id: 'owner' }],
  );
  assert.deepEqual(
    buildOrigins({ pushOwner: false, pushGroup: true, pushGroupTarget: '987654321' }),
    [{ type: 'group', id: '987654321' }],
    '具体群号直接作为 group id',
  );
  assert.deepEqual(
    buildOrigins({ pushGroup: true, pushGroupTarget: 'group:123456789' }),
    [{ type: 'group', id: '123456789' }],
    '带 group: 前缀要先剥掉',
  );
  for (const v of ['recent', 'group:recent']) {
    assert.deepEqual(
      buildOrigins({ pushOwner: false, pushGroup: true, pushGroupTarget: v }),
      [{ type: 'group', id: 'recent' }],
      `${v} 应该规整成 group recent`,
    );
  }
  const both = buildOrigins({ pushOwner: true, pushGroup: true, pushGroupTarget: 'recent' });
  assert.deepEqual(both, [
    { type: 'private', id: 'owner' },
    { type: 'group', id: 'recent' },
  ]);
  assert.equal(new Set(both.map((o) => `${o.type}|${o.id}`)).size, both.length, '不能有重复项');
  assert.deepEqual(buildOrigins({}), [], '都没开 → 空数组');
  assert.deepEqual(
    buildOrigins({ pushOwner: false, pushGroup: true, pushGroupTarget: '   ' }),
    [],
    '开了推群但没选群 → 空数组',
  );
  assert.deepEqual(
    buildOrigins({ pushOwner: true, pushGroup: true, pushGroupTarget: 'group:   ' }),
    [{ type: 'private', id: 'owner' }],
    'group: 后只剩空白也不算群',
  );
});

/* ============================ T2 buildNotice ============================ */

test('T2 buildNotice：纯文本模板 + notice 形状，不含卡片 / 截图 / 封面', () => {
  const v = POOL[0];
  const n = buildNotice(v);
  assert.equal(n.feature, 'feed');
  assert.equal(n.key, BV1);
  assert.deepEqual(n.source, { type: 'private', id: 'owner' });
  assert.deepEqual(Object.keys(n.content), ['text'], 'content 里只有 text（宿主只发 content.text）');
  const text = n.content.text;
  assert.equal(typeof text, 'string');
  assert.ok(text.length > 0 && text.length <= 1500);
  assert.match(text, /【B站】《第一条》/);
  assert.match(text, /UP：UP甲 · 播放 50\.0 万 · 动画/);
  assert.ok(text.endsWith(`https://www.bilibili.com/video/${BV1}`));
  assert.equal(text.split('\n').length, 3, '三行：标题行 / 信息行 / 链接');
  assert.doesNotMatch(text, /<<card:/);
  assert.doesNotMatch(text, /<<image-alone:/);
  assert.doesNotMatch(text, /封面/);
  assert.doesNotMatch(text, /hdslb/, '封面地址不进正文');
  assert.doesNotMatch(text, /想分享就直接发成卡片/);
});

test('T2b buildNotice：空作者 / 空分区跳过不留下多余分隔符；超长截到 1500 内', () => {
  const n = buildNotice({ bvid: BV2, title: '无作者', play: 999, tname: '' });
  const lines = n.content.text.split('\n');
  assert.equal(lines[1], '播放 999');
  assert.doesNotMatch(lines[1], /UP：/);
  assert.equal(buildNotice({ bvid: BV2, title: 'x'.repeat(200) }).content.text.split('\n')[0], `【B站】《${'x'.repeat(60)}》`);
  const long = buildNotice({ bvid: BV1, title: '长'.repeat(200), author: '作'.repeat(200), tname: '分'.repeat(100) });
  assert.ok(long.content.text.length <= 1500, '字段各自截断后总长不超过 1500');
  assert.match(long.content.text.split('\n')[1], /^UP：作{30} · 播放 0 · 分{12}$/, '作者 30 / 分区 12 各自截断');
  assert.match(long.content.text.split('\n')[0], /^【B站】《长{60}》$/);
  /** 异常长的 bvid 把正文顶到 1500：最终 slice 兜底 */
  const huge = buildNotice({ bvid: 'B'.repeat(3000), title: 't' });
  assert.equal(huge.content.text.length, 1500, '超长在 1500 处截断');
});

/* ======================= T3 echoOriginsResolved ======================= */

test('T3 echoOriginsResolved：回显已是真实会话 → ok；残留 owner / recent → not ok；空 → not ok', () => {
  const want = [{ type: 'private', id: 'owner' }, { type: 'group', id: 'recent' }, { type: 'group', id: '987654321' }];
  const good = {
    ok: true,
    data: {
      ok: true,
      source: {
        features: [{
          id: 'feed',
          origins: [
            { platform: 'qq', botId: 'b', selfId: 's', type: 'private', id: 'OWNER_OPENID' },
            { platform: 'qq', botId: 'b', selfId: 's', type: 'group', id: 'GROUP_REAL' },
            { platform: 'qq', botId: 'b', selfId: 's', type: 'group', id: '987654321' },
          ],
        }],
      },
    },
  };
  assert.deepEqual(echoOriginsResolved(good, want), { ok: true, unresolved: [] });

  const ownerLeft = {
    ok: true,
    data: { source: { features: [{ id: 'feed', origins: [{ type: 'private', id: 'owner' }, { type: 'group', id: 'GROUP_REAL' }] }] } },
  };
  assert.deepEqual(echoOriginsResolved(ownerLeft, want), {
    ok: false,
    unresolved: [{ type: 'private', id: 'owner' }, { type: 'group', id: '987654321' }],
  });

  const recentLeft = {
    ok: true,
    data: { source: { features: [{ id: 'feed', origins: [{ type: 'private', id: 'OWNER_OPENID' }, { type: 'group', id: 'recent' }, { type: 'group', id: '987654321' }] }] } },
  };
  assert.equal(echoOriginsResolved(recentLeft, want).ok, false);
  assert.deepEqual(echoOriginsResolved(recentLeft, want).unresolved, [{ type: 'group', id: 'recent' }]);

  assert.equal(echoOriginsResolved({ ok: true, data: { source: { features: [{ id: 'feed', origins: [] }] } } }, want).ok, false, '空回显');
  assert.equal(echoOriginsResolved({ ok: true }, want).ok, false, '没有 features');
  assert.equal(echoOriginsResolved(good, []).ok, false, 'want 为空不算通过');
  /** 具体群号必须是同一个 id，随便来一个群不算 */
  const wrongGroup = {
    ok: true,
    data: { source: { features: [{ id: 'feed', origins: [{ type: 'group', id: '111' }, { type: 'group', id: '222' }] }] } },
  };
  assert.deepEqual(echoOriginsResolved(wrongGroup, [{ type: 'group', id: '987654321' }]), {
    ok: false,
    unresolved: [{ type: 'group', id: '987654321' }],
  });
  /** private 想要 owner、回显给了任意真实私聊 id（非 owner）即通过 */
  const privateResolved = {
    ok: true,
    data: { source: { features: [{ id: 'feed', origins: [{ type: 'private', id: 'OPENID_X' }] }] } },
  };
  assert.equal(echoOriginsResolved(privateResolved, [{ type: 'private', id: 'owner' }]).ok, true);
});

/* ==================== T4 createSubscriptionCenter ==================== */

test('T4 无 env：available=false，方法安全失败且不发请求', async () => {
  const f = fakeFetch(() => jsonRes(200, { ok: true }));
  const c = createSubscriptionCenter({}, { fetchImpl: f });
  assert.equal(c.available, false);
  for (const r of [
    await c.whoami(),
    await c.register({ id: 'bili', name: 'n', features: [] }),
    await c.publish({ source: 'bili', notice: {} }),
    await c.unregister('bili'),
  ]) {
    assert.equal(r.ok, false);
    assert.match(String(r.why), /没有令牌或地址/);
  }
  assert.equal(f.calls.length, 0, '没令牌不发任何请求');
  assert.equal(createSubscriptionCenter({ ROOST_API_URL: 'http://x/v1' }, { fetchImpl: f }).available, false, '缺 token');
  assert.equal(createSubscriptionCenter({ ROOST_API_TOKEN: 't' }, { fetchImpl: f }).available, false, '缺 url');
});

test('T4b whoami：GET `${base}/whoami`、Bearer 头、base 末尾斜杠去掉不重复拼 /v1', async () => {
  const f = fakeFetch(() => jsonRes(200, { ok: true, id: 'bili', name: 'B 站', scopes: ['subscriptions:write'], extId: 'bili' }));
  const c = createSubscriptionCenter({ ROOST_API_URL: 'http://127.0.0.1:9/v1//', ROOST_API_TOKEN: 'tok-1' }, { fetchImpl: f });
  assert.equal(c.available, true);
  const r = await c.whoami();
  assert.equal(r.ok, true);
  assert.deepEqual(r.scopes, ['subscriptions:write']);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, 'GET');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9/v1/whoami', 'base 已带 /v1，不能再拼 /v1/v1');
  assert.equal(f.calls[0].headers.authorization, 'Bearer tok-1');
  assert.equal(f.calls[0].headers['content-type'], undefined, 'GET 不带 content-type');
  assert.equal(f.calls[0].body, undefined);
  assert.equal(f.calls[0].hasSignal, true, '带 AbortSignal.timeout');
});

test('T4c register：POST 体形状固定且不带 callbacks；publish / unregister 体与路径正确', async () => {
  const f = fakeFetch((call) => {
    if (call.url.endsWith('/subscriptions/register')) return jsonRes(200, { ok: true, id: 'bili', updated: false, source: { id: 'bili', features: [] } });
    return jsonRes(200, { ok: true, receipts: [], removed: true });
  });
  const c = createSubscriptionCenter({ ROOST_API_URL: 'http://127.0.0.1:9/v1', ROOST_API_TOKEN: 'tok-2' }, { fetchImpl: f });

  const def = {
    id: 'bili', name: 'B 站刷视频', emptyHint: '还没开推送',
    features: [{ id: 'feed', name: '刷到好视频', identity: 'bili:feed', description: 'd', origins: [{ type: 'private', id: 'owner' }] }],
  };
  const reg = await c.register(def);
  assert.equal(reg.ok, true);
  assert.equal(reg.status, 200);
  assert.equal(reg.data.updated, false);
  const rcall = f.calls[0];
  assert.equal(rcall.method, 'POST');
  assert.equal(rcall.url, 'http://127.0.0.1:9/v1/subscriptions/register');
  assert.equal(rcall.headers.authorization, 'Bearer tok-2');
  assert.equal(rcall.headers['content-type'], 'application/json');
  assert.deepEqual(rcall.body, def);
  assert.equal(Object.hasOwn(rcall.body, 'callbacks'), false, '绝不能带 callbacks');

  const notice = buildNotice(POOL[0]);
  const pub = await c.publish({ source: 'bili', notice });
  assert.equal(pub.ok, true);
  const pcall = f.calls[1];
  assert.equal(pcall.method, 'POST');
  assert.equal(pcall.url, 'http://127.0.0.1:9/v1/subscriptions/publish');
  assert.deepEqual(pcall.body, { source: 'bili', notice });
  assert.equal(pcall.body.notice.feature, 'feed');
  assert.equal(pcall.body.notice.key, BV1);

  const un = await c.unregister('bili');
  assert.equal(un.ok, true);
  const ucall = f.calls[2];
  assert.equal(ucall.method, 'POST');
  assert.equal(ucall.url, 'http://127.0.0.1:9/v1/subscriptions/unregister');
  assert.deepEqual(ucall.body, { id: 'bili' });
});

test('T4d 非 2xx 保留 status、不抛；网络抛错折成 ok:false 不抛', async () => {
  const scripts = [
    () => jsonRes(403, { ok: false, error: 'forbidden', message: '只能投递自己注册的订阅来源' }),
    () => jsonRes(400, { ok: false, error: 'unsupported', message: 'callbacks 暂不支持' }),
    () => jsonRes(500, { ok: false, error: 'internal' }),
    () => jsonRes(200, { ok: false, error: 'oops', message: '业务失败' }),
    () => new Error('fetch failed: ECONNREFUSED'),
  ];
  let i = 0;
  const f = fakeFetch(() => scripts[i++]());
  const c = createSubscriptionCenter({ ROOST_API_URL: 'http://127.0.0.1:9/v1', ROOST_API_TOKEN: 't' }, { fetchImpl: f });
  const a = await c.publish({ source: 'bili', notice: {} });
  assert.equal(a.ok, false);
  assert.equal(a.status, 403);
  assert.match(a.why, /只能投递/);
  const b = await c.register({ id: 'bili', name: 'n', features: [] });
  assert.equal(b.ok, false);
  assert.equal(b.status, 400);
  const d = await c.publish({ source: 'bili', notice: {} });
  assert.equal(d.ok, false);
  assert.equal(d.status, 500);
  assert.match(d.why, /internal|HTTP 500/);
  const e = await c.unregister('bili');
  assert.equal(e.ok, false);
  assert.equal(e.status, 200, '200 但 ok:false 也是失败');
  const g = await c.whoami();
  assert.equal(g.ok, false);
  assert.match(g.why, /ECONNREFUSED/);
  assert.equal(f.calls.length, 5);
});

/* ======================= T5 createCenterRunner ======================= */

test('T5a 开关 false → off，不碰网络；开但无令牌 → unavailable，warn 一次', async () => {
  const logs = [];
  const c1 = fakeCenter();
  const r1 = createCenterRunner({ cfg: runnerCfg({ useSubscriptionCenter: false }), center: c1, log: (m) => logs.push(m) });
  assert.equal(await r1.selfCheck(), 'off');
  assert.equal(c1.calls.whoami, 0);
  assert.equal(c1.calls.register.length, 0);
  assert.equal(c1.calls.unregister.length, 0);

  const c2 = fakeCenter({ available: false });
  const r2 = createCenterRunner({ cfg: runnerCfg(), center: c2, log: (m) => logs.push(m) });
  assert.equal(await r2.selfCheck(), 'unavailable');
  assert.equal(c2.calls.whoami, 0, '没令牌直接判不可用，不发请求');
  assert.match(r2.info().lastError, /没有令牌或地址/);
  const n = logs.filter((x) => /订阅中心不可用/.test(x)).length;
  assert.equal(n, 1);
  assert.equal(await r2.selfCheck(), 'unavailable');
  assert.equal(logs.filter((x) => /订阅中心不可用/.test(x)).length, 1, '同一原因只 warn 一次，不刷屏');
});

test('T5b whoami 失败 / 没 scope → unavailable，不 register', async () => {
  const logs = [];
  const noScope = fakeCenter({
    async whoami() { noScope.calls.whoami += 1; return { ok: true, scopes: ['subscriptions:read', 'memory:write'] }; },
  });
  const r1 = createCenterRunner({ cfg: runnerCfg(), center: noScope, log: (m) => logs.push(m) });
  assert.equal(await r1.selfCheck(), 'unavailable');
  assert.match(r1.info().lastError, new RegExp(REQUIRED_SCOPE));
  assert.equal(noScope.calls.register.length, 0);

  const whoFail = fakeCenter({ async whoami() { return { ok: false, status: 401, why: 'HTTP 401' }; } });
  const r2 = createCenterRunner({ cfg: runnerCfg(), center: whoFail, log: (m) => logs.push(m) });
  assert.equal(await r2.selfCheck(), 'unavailable');
  assert.match(r2.info().lastError, /401/);
  assert.equal(whoFail.calls.register.length, 0);
});

test('T5c pushApproval 互斥 / origins 为空 / register 失败 → unavailable，不注册（或注册失败）', async () => {
  const cApproval = fakeCenter();
  const r1 = createCenterRunner({ cfg: runnerCfg({ pushApproval: true }), center: cApproval });
  assert.equal(await r1.selfCheck(), 'unavailable');
  assert.match(r1.info().lastError, /审批/);
  assert.equal(cApproval.calls.register.length, 0, '审批开着不注册来源');

  const cEmpty = fakeCenter();
  const r2 = createCenterRunner({ cfg: runnerCfg({ pushOwner: false, pushGroup: false }), center: cEmpty });
  assert.equal(await r2.selfCheck(), 'unavailable');
  assert.match(r2.info().lastError, /推送目标/);
  assert.equal(cEmpty.calls.register.length, 0, '没目标不注册空来源');

  const cFail = fakeCenter({ async register() { return { ok: false, status: 403, why: '来源 id「bili」已被占用' }; } });
  const r3 = createCenterRunner({ cfg: runnerCfg(), center: cFail });
  assert.equal(await r3.selfCheck(), 'unavailable');
  assert.match(r3.info().lastError, /注册来源失败/);
  assert.match(r3.info().lastError, /已被占用/);
});

test('T5d register 成功但回显 owner / recent 未解析（旧宿主）→ unavailable', async () => {
  const logs = [];
  const c = fakeCenter({
    async register(def) {
      c.calls.register.push(def);
      return { ok: true, status: 200, data: { ok: true, id: 'bili', updated: false, source: { id: 'bili', features: def.features.map((f) => ({ ...f, origins: f.origins.map((o) => ({ ...o })) })) } } };
    },
  });
  const r = createCenterRunner({ cfg: runnerCfg({ pushGroup: true, pushGroupTarget: 'recent' }), center: c, log: (m) => logs.push(m) });
  assert.equal(await r.selfCheck(), 'unavailable');
  assert.match(r.info().lastError, /别名/);
  assert.equal(c.calls.register.length, 1, '确实尝试注册了');
  assert.ok(logs.some((m) => /不支持 origins 别名/.test(m)));
});

test('T5e register 成功且回显解析 → active；请求形状正确；同配置重复 selfCheck 不重复请求', async () => {
  const logs = [];
  const c = fakeCenter();
  const r = createCenterRunner({ cfg: runnerCfg({ pushGroup: true, pushGroupTarget: 'group:987654321' }), center: c, log: (m) => logs.push(m) });
  assert.equal(await r.selfCheck(), 'active');
  assert.deepEqual(r.info(), { status: 'active', lastError: '', lastOk: null });
  assert.equal(c.calls.whoami, 1);
  assert.equal(c.calls.register.length, 1);
  const def = c.calls.register[0];
  assert.equal(def.id, BILI_SOURCE_ID);
  assert.equal(def.id, 'bili');
  assert.equal(Object.hasOwn(def, 'callbacks'), false);
  assert.equal(def.name, 'B 站刷视频');
  assert.equal(def.emptyHint, '还没开推送：到「刷 B 站」设置里打开「推给主人 / 推到群」');
  assert.equal(def.features.length, 1);
  const f = def.features[0];
  assert.equal(f.id, 'feed');
  assert.equal(f.name, '刷到好视频');
  assert.equal(f.identity, 'bili:feed');
  assert.match(f.description, /定时刷 B 站挑中的高播放视频/);
  assert.deepEqual(f.origins, [{ type: 'private', id: 'owner' }, { type: 'group', id: '987654321' }]);
  assert.ok(logs.some((m) => /订阅中心已启用/.test(m)));

  assert.equal(await r.selfCheck(), 'active');
  assert.equal(await r.selfCheck(), 'active');
  assert.equal(c.calls.whoami, 1, '配置签名没变不重复 whoami');
  assert.equal(c.calls.register.length, 1, '配置签名没变不重复 register');
});

test('T5f origins 变了重新注册；开关开→关注销来源；关后不再重复注销', async () => {
  const c = fakeCenter();
  const cfg = runnerCfg();
  const r = createCenterRunner({ cfg, center: c });
  assert.equal(await r.selfCheck(), 'active');
  assert.equal(c.calls.register.length, 1);
  cfg.pushGroup = true;
  cfg.pushGroupTarget = 'recent';
  assert.equal(await r.selfCheck(), 'active');
  assert.equal(c.calls.register.length, 2, 'origins 变了要重新 register');
  assert.deepEqual(c.calls.register[1].features[0].origins, [
    { type: 'private', id: 'owner' },
    { type: 'group', id: 'recent' },
  ]);

  cfg.useSubscriptionCenter = false;
  assert.equal(await r.selfCheck(), 'off');
  assert.deepEqual(c.calls.unregister, ['bili'], '关开关顺手注销');
  assert.equal(r.info().lastError, '');
  await r.selfCheck();
  assert.equal(c.calls.unregister.length, 1, '已经注销过不再重复发');
});

test('T5g reRegister 强制绕过签名；重注册失败回 false 且 state=unavailable', async () => {
  let failNext = false;
  const c = fakeCenter({
    async register(def) {
      c.calls.register.push(def);
      if (failNext) return { ok: false, status: 403, why: 'forbidden' };
      return resolvedEcho(def);
    },
  });
  const r = createCenterRunner({ cfg: runnerCfg(), center: c });
  assert.equal(await r.selfCheck(), 'active');
  assert.equal(c.calls.register.length, 1);
  assert.equal(await r.reRegister(), true);
  assert.equal(c.calls.register.length, 2, 'reRegister 不看签名，强制真注册');
  failNext = true;
  assert.equal(await r.reRegister(), false);
  assert.equal(r.state(), 'unavailable');
  assert.match(r.info().lastError, /注册来源失败/);
});

test('T5h runner.publish：非 active 不发；active 发 { source:"bili", notice } 并记 lastError/lastOk', async () => {
  let pubResult = { ok: true, status: 200 };
  const c = fakeCenter({
    async publish(input) {
      c.calls.publish.push(input);
      return pubResult;
    },
  });
  const cfg = runnerCfg({ useSubscriptionCenter: false });
  const r = createCenterRunner({ cfg, center: c });
  await r.selfCheck();
  const before = await r.publish(POOL[0]);
  assert.equal(before.ok, false);
  assert.equal(c.calls.publish.length, 0, '非 active 不发');

  cfg.useSubscriptionCenter = true;
  assert.equal(await r.selfCheck(), 'active');
  const ok = await r.publish(POOL[0]);
  assert.equal(ok.ok, true);
  assert.equal(c.calls.publish.length, 1);
  assert.deepEqual(c.calls.publish[0], { source: 'bili', notice: buildNotice(POOL[0]) });
  assert.equal(r.info().lastOk, true);
  assert.equal(r.info().lastError, '');

  pubResult = { ok: false, status: 500, why: 'HTTP 500' };
  const bad = await r.publish(POOL[1]);
  assert.equal(bad.ok, false);
  assert.equal(r.info().lastOk, false);
  assert.match(r.info().lastError, /500/);
});

/* ======================= T6–T9 push 中心分支 ======================= */

function fakeSubmit() {
  const calls = [];
  return {
    calls,
    available: true,
    submit: async (x) => { calls.push(x); return { ok: true, id: `id${calls.length}` }; },
  };
}

const pushCfg = (over = {}) => ({
  pushMinPlay: 100000, pushPerFeed: 1, pushDailyLimit: 20, writeDailyLimit: 10,
  pushOwner: true, pushGroup: false, pushGroupTarget: '', pushApproval: false, pushCover: false,
  autoShot: false, autoComment: false, autoLike: false, autoDanmaku: false,
  ...over,
});

const fakeApi = () => ({ view: async () => ({ aid: 123, cid: 456, duration: 60 }) });

test('T6 开关开 + active：onFresh 只调 center.publish 1 次，submit 0 次；跳过 maybeShot；记 memory', async () => {
  const publish = [];
  let shotCalls = 0;
  let viewCalls = 0;
  const sub = fakeSubmit();
  const mem = { available: true, calls: [], remember(t) { this.calls.push(t); return Promise.resolve(); } };
  const center = {
    state: () => 'active',
    publish: async (v) => { publish.push(v); return { ok: true, status: 200 }; },
    reRegister: async () => true,
  };
  const push = createPush({
    cfg: pushCfg({ useSubscriptionCenter: true, shotChance: 100 }),
    api: { view: async (x) => { viewCalls += 1; return fakeApi().view(x); } },
    shots: { take: async () => { shotCalls += 1; return { path: 'C:/tmp/x.jpg' }; } },
    submit: sub, memory: mem, center, now: () => T,
  });
  const r = await push.onFresh([POOL[0]]);
  assert.equal(r.delivered, 1);
  assert.equal(r.errors.length, 0);
  assert.equal(publish.length, 1, '只 publish 一次');
  assert.equal(publish[0].bvid, BV1);
  assert.equal(sub.calls.length, 0, 'active 后绝不调旧 submit');
  assert.equal(shotCalls, 0, '中心模式跳过 maybeShot（只发纯文本）');
  assert.equal(viewCalls, 0);
  assert.equal(mem.calls.length, 1, '推成功照记 memory');
  assert.match(mem.calls[0], /第一条/);
  const st = push.state();
  assert.equal(st.center.status, 'active');
  assert.equal(st.center.lastError, '');
  assert.equal(st.center.lastOk, true);
  assert.equal(st.today.pushed, 1);
});

test('T7 center.publish 返回 { ok:false, status:500 } → delivered 0、errors 非空、submit 0 次（不回落）', async () => {
  const sub = fakeSubmit();
  const center = {
    state: () => 'active',
    publish: async () => ({ ok: false, status: 500, why: 'HTTP 500' }),
    reRegister: async () => { throw new Error('不该在 500 时重注册'); },
  };
  const push = createPush({ cfg: pushCfg({ useSubscriptionCenter: true }), api: fakeApi(), submit: sub, center, now: () => T });
  const r = await push.onFresh([POOL[0]]);
  assert.equal(r.delivered, 0);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /订阅中心.*500/);
  assert.equal(sub.calls.length, 0, 'publish 失败也不回落旧路径（防双发）');
  const st = push.state();
  assert.equal(st.today.pushed, 0);
  assert.equal(st.center.status, 'active');
  assert.match(st.center.lastError, /500/);
  assert.equal(st.center.lastOk, false);
});

test('T7b center.publish 抛异常 → 吞掉记 errors，submit 0 次', async () => {
  const sub = fakeSubmit();
  const center = {
    state: () => 'active',
    publish: async () => { throw new Error('boom'); },
  };
  const push = createPush({ cfg: pushCfg({ useSubscriptionCenter: true }), api: fakeApi(), submit: sub, center, now: () => T });
  const r = await push.pushOne(POOL[0], '手动');
  assert.equal(r.ok, false);
  assert.equal(r.delivered, 0);
  assert.match(r.errors[0], /订阅中心.*boom/);
  assert.equal(sub.calls.length, 0);
  assert.match(push.state().center.lastError, /boom/);
});

test('T8 publish 首次 403 → reRegister 成功后同 key 重试 1 次成功；重试失败 / 重注册失败都不回落', async () => {
  /* 8a：首次 403，重注册成功，重试成功 */
  const seenA = [];
  let regCalls = 0;
  let n = 0;
  const centerA = {
    state: () => 'active',
    publish: async (v) => {
      n += 1;
      seenA.push({ bvid: v.bvid, notice: buildNotice(v) });
      if (n === 1) return { ok: false, status: 403, why: '只能投递自己注册的订阅来源' };
      return { ok: true, status: 200 };
    },
    reRegister: async () => { regCalls += 1; return true; },
  };
  const subA = fakeSubmit();
  const pushA = createPush({ cfg: pushCfg({ useSubscriptionCenter: true }), api: fakeApi(), submit: subA, center: centerA, now: () => T });
  const ra = await pushA.onFresh([POOL[0]]);
  assert.equal(ra.delivered, 1);
  assert.equal(seenA.length, 2, 'publish 共 2 次（原 + 同 key 重试）');
  assert.equal(regCalls, 1, '403 先重注册');
  assert.equal(seenA[0].notice.key, BV1);
  assert.equal(seenA[1].notice.key, BV1, '重试用同一个幂等 key');
  assert.deepEqual(seenA[0].notice, seenA[1].notice);
  assert.equal(subA.calls.length, 0, '全程不调旧 submit');
  assert.equal(pushA.state().center.lastOk, true);
  assert.equal(pushA.state().center.lastError, '');

  /* 8b：重注册成功但重试仍失败 → delivered 0，不回落 */
  let n2 = 0;
  const centerB = {
    state: () => 'active',
    publish: async () => { n2 += 1; return n2 === 1 ? { ok: false, status: 403, why: 'forbidden' } : { ok: false, status: 502, why: 'HTTP 502' }; },
    reRegister: async () => true,
  };
  const subB = fakeSubmit();
  const pushB = createPush({ cfg: pushCfg({ useSubscriptionCenter: true }), api: fakeApi(), submit: subB, center: centerB, now: () => T });
  const rb = await pushB.onFresh([POOL[0]]);
  assert.equal(rb.delivered, 0);
  assert.equal(n2, 2, '只重试 1 次');
  assert.match(rb.errors[0], /订阅中心.*502/);
  assert.equal(subB.calls.length, 0);

  /* 8c：重注册失败 → 不重试 publish，不回落 */
  let n3 = 0;
  const centerC = {
    state: () => 'active',
    publish: async () => { n3 += 1; return { ok: false, status: 403, why: 'forbidden' }; },
    reRegister: async () => false,
  };
  const subC = fakeSubmit();
  const pushC = createPush({ cfg: pushCfg({ useSubscriptionCenter: true }), api: fakeApi(), submit: subC, center: centerC, now: () => T });
  const rc = await pushC.onFresh([POOL[0]]);
  assert.equal(rc.delivered, 0);
  assert.equal(n3, 1, '重注册失败不再重试');
  assert.match(rc.errors[0], /重新注册失败/);
  assert.equal(subC.calls.length, 0);
});

test('T8b 中心额度闸：pushDailyLimit 到了就不再 publish（记「今日推送额度用完了」）', async () => {
  let pubs = 0;
  const center = { state: () => 'active', publish: async () => { pubs += 1; return { ok: true, status: 200 }; } };
  const sub = fakeSubmit();
  const cfg = pushCfg({ useSubscriptionCenter: true, pushDailyLimit: 1, pushPerFeed: 5 });
  const push = createPush({ cfg, api: fakeApi(), submit: sub, center, now: () => T });
  const r1 = await push.onFresh([POOL[0]]);
  assert.equal(r1.delivered, 1);
  assert.equal(pubs, 1);
  const r2 = await push.pushOne(POOL[1], '手动');
  assert.equal(r2.delivered, 0);
  assert.equal(pubs, 1, '额度用完不 publish');
  assert.match(r2.errors[0], /今日推送额度用完了/);
  assert.equal(sub.calls.length, 0);
  assert.equal(push.state().today.pushed, 1);
});

test('T9 默认关（字段缺省 / false）：即使 center 报 active 也只走旧 submit，publish 0 次', async () => {
  for (const over of [{}, { useSubscriptionCenter: false }, { useSubscriptionCenter: 'true' }]) {
    let pubs = 0;
    const center = { state: () => 'active', publish: async () => { pubs += 1; return { ok: true }; }, reRegister: async () => true };
    const sub = fakeSubmit();
    const cfg = pushCfg(over);
    delete cfg.useSubscriptionCenter;
    if ('useSubscriptionCenter' in over) cfg.useSubscriptionCenter = over.useSubscriptionCenter;
    const push = createPush({ cfg, api: fakeApi(), submit: sub, center, now: () => T });
    const r = await push.onFresh([POOL[0]]);
    assert.equal(r.delivered, 1, JSON.stringify(over));
    assert.equal(pubs, 0, '开关不严格等于 true 时不走中心');
    assert.equal(sub.calls.length, 1, '走旧 submit');
    assert.equal(sub.calls[0].target, 'owner');
    assert.equal(sub.calls[0].key, `${BV1}|owner`);
  }
});

test('T9b 不传 center（既有调用方）：行为与旧版一致，state() 也有 center 字段默认 off', async () => {
  const sub = fakeSubmit();
  const push = createPush({ cfg: pushCfg(), api: fakeApi(), submit: sub, now: () => T });
  const r = await push.onFresh([POOL[0]]);
  assert.equal(r.delivered, 1);
  assert.equal(sub.calls.length, 1);
  const st = push.state();
  assert.equal(st.center.status, 'off');
  assert.equal(st.center.lastError, '');
  assert.equal(st.center.lastOk, null);
  push._reset();
  assert.equal(push.state().center.lastOk, null, '_reset 清中心结果');
});

/* ======================= T11 state() 形状 ======================= */

test('T11 push.state()：switches / channel / today / last 旧字段都在，并新增 center', () => {
  const push = createPush({ cfg: pushCfg(), api: fakeApi(), submit: fakeSubmit(), now: () => T });
  const st = push.state();
  assert.ok(st.switches && typeof st.switches === 'object');
  assert.equal(typeof st.switches.pushOwner, 'boolean');
  assert.equal(typeof st.channel, 'boolean');
  assert.ok(st.today && typeof st.today.pushed === 'number' && typeof st.today.pushLimit === 'number');
  assert.ok(st.last && Array.isArray(st.last.errors) && typeof st.last.delivered === 'number');
  assert.deepEqual(Object.keys(st.center), ['status', 'lastError', 'lastOk']);
  assert.equal(st.center.status, 'off');
  assert.equal(st.center.lastError, '');
  assert.equal(st.center.lastOk, null);
});

/* ======================= T12 readConfig ======================= */

test('T12 readConfig：useSubscriptionCenter 默认 false，可被 JSON 覆盖，"false" 字符串归一为 false', () => {
  assert.equal(readConfig({}).useSubscriptionCenter, false);
  assert.equal(readConfig({ ROOST_EXT_CONFIG: '{}' }).useSubscriptionCenter, false);
  assert.equal(readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ useSubscriptionCenter: true }) }).useSubscriptionCenter, true);
  assert.equal(readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ useSubscriptionCenter: 'true' }) }).useSubscriptionCenter, true);
  assert.equal(readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ useSubscriptionCenter: 'false' }) }).useSubscriptionCenter, false);
  assert.equal(readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ useSubscriptionCenter: 0 }) }).useSubscriptionCenter, false);
  assert.equal(readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ useSubscriptionCenter: 1 }) }).useSubscriptionCenter, true);
  assert.equal(readConfig({ ROOST_EXT_CONFIG: '{坏 json' }).useSubscriptionCenter, false);
});

/* ======================= T14 清单 / README 声明核对 ======================= */

test('T14 plugin.json：版本 0.12.0、新开关默认关且在表单里、scopes 含 subscriptions:write；README 写清五件事', () => {
  const j = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
  assert.equal(j.version, '0.12.0');
  assert.ok(Object.keys(j.config).length <= 64);
  assert.equal(j.config.useSubscriptionCenter.type, 'boolean');
  assert.equal(j.config.useSubscriptionCenter.default, false);
  assert.ok(j.ui.form.keys.includes('useSubscriptionCenter'));
  assert.ok(j.scopes.includes('subscriptions:write'));
  assert.ok(!j.scopes.includes('subscriptions:read'), '本期不需要读权限');

  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /订阅中心模式（0\.12\.0）/);
  assert.match(readme, /原文直发/);
  assert.match(readme, /pushApproval/);
  assert.match(readme, /默认关/);
  assert.match(readme, /subscriptions:write/);
  assert.match(readme, /令牌不换、不用重装/);
  assert.match(readme, /callbacks/);
});
