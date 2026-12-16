// 订阅中心（S4b）：来源/特征/文案、客户端、状态机、duty 单一路径分流与双投修复。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readConfig, buildConfig } from '../lib/config.mjs'
import {
  buildOrigins,
  buildShareNotice,
  echoOriginsResolved,
  createSubscriptionCenter,
  createCenterRunner,
  SOURCE_ID,
  SOURCE_NAME,
  EMPTY_HINT,
  FEATURE,
  isSourceMetaValid,
} from '../lib/subscription.mjs'
import { createHostBridge } from '../lib/host-bridge.mjs'
import { createDouyin } from '../lib/duty.mjs'
import { normalize } from '../lib/host-shim.mjs'

const VID = '7000000000000000001'
const LINK = `https://www.douyin.com/video/${VID}`
const WANT = [{ type: 'private', id: 'owner' }]

function resolved(over = {}) {
  return { type: 'private', id: 'openid-owner-1', platform: 'qq', botId: 'bot-1', selfId: 'self-1', ...over }
}

// ---------- T1–T3 纯函数 ----------

test('T1 buildOrigins：QQ/两边都发且 QQ 侧开着才有 owner；只发抖音 / qqSide 关为空', () => {
  const qq = readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ qqSide: true, shareTo: 'qq' }) })
  assert.deepEqual(buildOrigins(qq), WANT)
  const both = readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ qqSide: true, shareTo: 'both' }) })
  assert.deepEqual(buildOrigins(both), WANT)
  const dyOnly = readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ qqSide: true, shareTo: 'douyin' }) })
  assert.deepEqual(buildOrigins(dyOnly), [])
  const qqOff = readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ qqSide: false, shareTo: 'qq' }) })
  assert.equal(qqOff.ownerQQ, '')
  assert.deepEqual(buildOrigins(qqOff), [])
  assert.deepEqual(buildOrigins({ qqSide: true, douyin: { shareTo: 'qq' } }), WANT)
  assert.deepEqual(buildOrigins({}), [])
  assert.equal(SOURCE_ID, 'douyin')
  assert.ok(isSourceMetaValid())
  assert.ok(SOURCE_NAME.length <= 80 && EMPTY_HINT.length <= 200)
  assert.equal(FEATURE.id, 'share')
  assert.equal(FEATURE.identity, 'douyin:share')
})

test('T2 buildShareNotice：key/feature/source 占位、含她的话+链接、不重复补链接、≤1500', () => {
  const n = buildShareNotice({ awemeId: VID, text: '主人看这个' })
  assert.equal(n.feature, 'share')
  assert.equal(n.key, `douyin:share:${VID}`)
  assert.deepEqual(n.source, { type: 'private', id: 'owner' })
  assert.equal(n.content.text, `主人看这个\n${LINK}`)
  const already = buildShareNotice({ awemeId: VID, text: `主人看这个\n${LINK}` })
  assert.equal(already.content.text, `主人看这个\n${LINK}`)
  assert.equal(already.content.text.split(LINK).length, 2, '已有链接不再重复拼')
  const long = buildShareNotice({ awemeId: VID, text: '字'.repeat(3000) })
  assert.equal(long.content.text.length, 1500)
  assert.ok(long.content.text.startsWith('字'.repeat(10)))
})

test('T3 echoOriginsResolved：完整五元组解析成功；仍是 owner 占位 / 空 / 缺字段都判否', () => {
  const body = (origins) => ({ ok: true, source: { id: 'douyin', features: [{ id: 'share', origins }] } })
  assert.equal(echoOriginsResolved(body([resolved()]), WANT), true)
  assert.equal(echoOriginsResolved({ ok: true, data: body([resolved()]) }, WANT), true)
  assert.equal(echoOriginsResolved({ ok: true, data: body([resolved()]).source }, WANT), true)
  assert.equal(echoOriginsResolved(body([resolved({ id: 'owner' })]), WANT), false)
  assert.equal(echoOriginsResolved(body([resolved({ id: 'recent' })]), WANT), false)
  assert.equal(echoOriginsResolved(body([resolved({ selfId: '' })]), WANT), false)
  assert.equal(echoOriginsResolved(body([]), WANT), false)
  assert.equal(echoOriginsResolved({}, WANT), false)
  assert.equal(echoOriginsResolved(null, WANT), false)
  assert.equal(echoOriginsResolved(body([resolved()]), []), false)
})

// ---------- T4 订阅中心客户端 ----------

const ENV = { ROOST_API_URL: 'http://127.0.0.1:9/v1/', ROOST_API_TOKEN: 'tok-1' }
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

test('T4a createSubscriptionCenter：无 URL/令牌时 available=false，各方法返 ok:false 且不 fetch', async () => {
  let fetched = 0
  const c = createSubscriptionCenter({}, { fetchImpl: async () => { fetched++; throw new Error('不该联网') } })
  assert.equal(c.available, false)
  for (const r of [
    await c.whoami(),
    await c.register({ id: 'douyin' }),
    await c.publish({ source: 'douyin', notice: {} }),
    await c.unregister('douyin'),
  ]) {
    assert.equal(r.ok, false)
    assert.match(r.why, /ROOST_API_URL|ROOST_API_TOKEN/)
  }
  assert.equal(fetched, 0)
})

test('T4b createSubscriptionCenter：whoami/register/publish/unregister 的 URL、方法、头与体', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/whoami')) return reply(200, { ok: true, id: 'cli-1', name: 'dsh', scopes: ['subscriptions:write', 'memory:read'], extId: 'douyin' })
    if (url.endsWith('/subscriptions/register')) return reply(200, { ok: true, id: 'douyin', updated: true, source: { id: 'douyin', features: [] } })
    if (url.endsWith('/subscriptions/publish')) return reply(200, { ok: true, receipts: [{ target: { type: 'private' }, ids: ['m1'] }] })
    if (url.endsWith('/subscriptions/unregister')) return reply(200, { ok: true })
    return reply(404, { ok: false, message: 'no route' })
  }
  const c = createSubscriptionCenter(ENV, { fetchImpl })
  assert.equal(c.available, true)

  const who = await c.whoami()
  assert.equal(who.ok, true)
  assert.deepEqual(who.scopes, ['subscriptions:write', 'memory:read'])
  assert.equal(calls[0].url, 'http://127.0.0.1:9/v1/whoami')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok-1')

  const reg = await c.register({ id: 'douyin', name: '抖音分享', emptyHint: 'h', features: [{ id: 'share', origins: WANT }] })
  assert.equal(reg.ok, true)
  assert.equal(reg.updated, true)
  assert.equal(calls[1].url, 'http://127.0.0.1:9/v1/subscriptions/register')
  assert.equal(calls[1].init.method, 'POST')
  const regBody = JSON.parse(calls[1].init.body)
  assert.equal(regBody.id, 'douyin')
  assert.deepEqual(regBody.features[0].origins, WANT)
  assert.equal(Object.hasOwn(regBody, 'callbacks'), false, '不能传 callbacks')

  const notice = { feature: 'share', key: `douyin:share:${VID}`, content: { text: 'hi' }, source: { type: 'private', id: 'owner' } }
  const pub = await c.publish({ source: 'douyin', notice })
  assert.equal(pub.ok, true)
  assert.deepEqual(pub.receipts, [{ target: { type: 'private' }, ids: ['m1'] }])
  assert.equal(calls[2].url, 'http://127.0.0.1:9/v1/subscriptions/publish')
  assert.deepEqual(JSON.parse(calls[2].init.body), { source: 'douyin', notice })

  const un = await c.unregister('douyin')
  assert.equal(un.ok, true)
  assert.equal(calls[3].url, 'http://127.0.0.1:9/v1/subscriptions/unregister')
  assert.deepEqual(JSON.parse(calls[3].init.body), { id: 'douyin' })
})

test('T4c createSubscriptionCenter：非 2xx 带 status/why；publish 宿主 ok:false 时 ok=false；fetch 抛错不抛', async () => {
  const c403 = createSubscriptionCenter(ENV, {
    fetchImpl: async () => reply(403, { ok: false, error: 'forbidden', message: '缺少 scope：subscriptions:write' }),
  })
  const denied = await c403.register({ id: 'douyin' })
  assert.equal(denied.ok, false)
  assert.equal(denied.status, 403)
  assert.match(denied.why, /缺少 scope/)

  const c500 = createSubscriptionCenter(ENV, { fetchImpl: async () => reply(500, { ok: false, message: 'boom' }) })
  const fail = await c500.publish({ source: 'douyin', notice: {} })
  assert.equal(fail.ok, false)
  assert.equal(fail.status, 500)
  assert.match(fail.why, /boom/)

  const cSoft = createSubscriptionCenter(ENV, { fetchImpl: async () => reply(200, { ok: false, receipts: [] }) })
  const soft = await cSoft.publish({ source: 'douyin', notice: {} })
  assert.equal(soft.ok, false)
  assert.equal(soft.status, 200)

  const cThrow = createSubscriptionCenter(ENV, { fetchImpl: async () => { throw new Error('network down') } })
  const thrown = await cThrow.whoami()
  assert.equal(thrown.ok, false)
  assert.match(thrown.why, /network down/)
})

// ---------- T5 状态机 runner ----------

function fakeCenter(opts = {}) {
  const calls = { whoami: 0, register: 0, publish: 0, unregister: [] }
  const center = {
    available: opts.available !== false,
    calls,
    async whoami() {
      calls.whoami++
      if (opts.whoamiFail) return { ok: false, status: 500, why: 'whoami boom' }
      return { ok: true, scopes: opts.scopes || ['subscriptions:write'] }
    },
    async register(body) {
      calls.register++
      center.lastRegister = body
      if (opts.registerFail) return { ok: false, status: 500, why: '注册 500' }
      const id = opts.echoId || 'openid-owner-1'
      return {
        ok: true,
        status: 200,
        source: { id: body.id, name: body.name, features: [{ ...body.features[0], origins: [{ type: 'private', id, platform: 'qq', botId: 'b1', selfId: 's1' }] }] },
      }
    },
    async publish({ source, notice }) {
      calls.publish++
      center.lastPublish = { source, notice }
      return opts.publishResult || { ok: true, status: 200, receipts: [] }
    },
    async unregister(id) {
      calls.unregister.push(id)
      return { ok: true, status: 200 }
    },
  }
  return center
}

function runnerCfg(over = {}) {
  return { useSubscriptionCenter: true, dryRun: false, ownerQQ: 'owner', douyin: { shareTo: 'qq' }, ...over }
}

test('T5a runner：默认开关关为 off 且零请求；开→active；true→false 时 unregister 并回 off', async () => {
  const cfg = runnerCfg({ useSubscriptionCenter: false })
  const center = fakeCenter()
  const logs = []
  const runner = createCenterRunner({ getConfig: () => cfg, center, log: (m) => logs.push(String(m)) })
  assert.equal(runner.state(), 'off')
  assert.equal(await runner.selfCheck(), 'off')
  assert.deepEqual(center.calls, { whoami: 0, register: 0, publish: 0, unregister: [] })

  cfg.useSubscriptionCenter = true
  assert.equal(await runner.selfCheck(), 'active')
  assert.equal(center.calls.register, 1)
  assert.equal(center.lastRegister.id, 'douyin')
  assert.equal(center.lastRegister.name, '抖音分享')
  assert.equal(center.lastRegister.emptyHint, EMPTY_HINT)
  assert.deepEqual(center.lastRegister.features, [{ ...FEATURE, origins: WANT }])

  cfg.useSubscriptionCenter = false
  assert.equal(await runner.selfCheck(), 'off')
  assert.deepEqual(center.calls.unregister, ['douyin'])
  assert.equal(runner.state(), 'off')
})

test('T5b runner：缺 scope / 试运行 / origins 为空都 unavailable，且只在状态变化时 warn 一次', async () => {
  // 缺 scope
  const c1 = fakeCenter({ scopes: ['memory:read'] })
  const cfg1 = runnerCfg()
  const logs1 = []
  const r1 = createCenterRunner({ getConfig: () => cfg1, center: c1, log: (m) => logs1.push(String(m)) })
  assert.equal(await r1.selfCheck(), 'unavailable')
  assert.match(r1.lastError(), /subscriptions:write/)
  assert.equal(c1.calls.register, 0)
  assert.equal(await r1.selfCheck(), 'unavailable')
  assert.equal(logs1.filter((x) => /订阅中心不可用/.test(x)).length, 1, '状态没变不重复 warn')
  assert.equal(c1.calls.whoami, 2, 'unavailable 时每次自检仍会重查（配置/宿主可能恢复）')

  // 试运行（whoami 过了但不注册）
  const c2 = fakeCenter()
  const cfg2 = runnerCfg({ dryRun: true })
  const r2 = createCenterRunner({ getConfig: () => cfg2, center: c2, log: () => {} })
  assert.equal(await r2.selfCheck(), 'unavailable')
  assert.match(r2.lastError(), /试运行/)
  assert.equal(c2.calls.register, 0)

  // origins 为空
  const c3 = fakeCenter()
  const cfg3 = runnerCfg({ douyin: { shareTo: 'douyin' } })
  const r3 = createCenterRunner({ getConfig: () => cfg3, center: c3, log: () => {} })
  assert.equal(await r3.selfCheck(), 'unavailable')
  assert.match(r3.lastError(), /QQ|分享/)
  assert.equal(c3.calls.register, 0)

  // 无 URL/令牌
  const c4 = fakeCenter({ available: false })
  const r4 = createCenterRunner({ getConfig: () => runnerCfg(), center: c4, log: () => {} })
  assert.equal(await r4.selfCheck(), 'unavailable')
  assert.match(r4.lastError(), /ROOST_API_URL/)
  assert.equal(c4.calls.whoami, 0)
})

test('T5c runner：注册成功 + 回显已解析 → active；重复自检不重复 register；reRegister 强制重注册', async () => {
  const c = fakeCenter()
  const cfg = runnerCfg()
  const r = createCenterRunner({ getConfig: () => cfg, center: c, log: () => {} })
  assert.equal(await r.selfCheck(), 'active')
  assert.equal(r.state(), 'active')
  assert.equal(r.lastError(), '')
  assert.equal(c.calls.register, 1)
  assert.equal(c.calls.whoami, 1)

  assert.equal(await r.selfCheck(), 'active')
  assert.equal(c.calls.register, 1, '签名没变不重复 register')
  assert.equal(c.calls.whoami, 1, 'active 且签名没变连 whoami 都不重查')

  assert.equal(await r.reRegister(), true)
  assert.equal(c.calls.register, 2, 'reRegister 绕过去重缓存')
  assert.equal(r.state(), 'active')
})

test('T5d runner：回显仍是 owner / register 失败 / whoami 失败 → unavailable', async () => {
  const cEcho = fakeCenter({ echoId: 'owner' })
  const rEcho = createCenterRunner({ getConfig: () => runnerCfg(), center: cEcho, log: () => {} })
  assert.equal(await rEcho.selfCheck(), 'unavailable')
  assert.match(rEcho.lastError(), /别名|owner/)

  const cReg = fakeCenter({ registerFail: true })
  const rReg = createCenterRunner({ getConfig: () => runnerCfg(), center: cReg, log: () => {} })
  assert.equal(await rReg.selfCheck(), 'unavailable')
  assert.match(rReg.lastError(), /注册订阅来源失败/)
  assert.equal(await rReg.reRegister(), false)

  const cWho = fakeCenter({ whoamiFail: true })
  const rWho = createCenterRunner({ getConfig: () => runnerCfg(), center: cWho, log: () => {} })
  assert.equal(await rWho.selfCheck(), 'unavailable')
  assert.match(rWho.lastError(), /whoami 失败/)
})

// ---------- T6–T12 duty 行为（注入假 site / hub / center） ----------

function setupDuty({ cfgOver = {}, douyinOver = {}, center = null, siteOver = {}, proactive, sendCardResult = { ok: true, id: 'c1' } } = {}) {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'dy-sub-'))
  const counts = { proactive: 0, sendText: 0, sendCard: 0, publish: 0 }
  const submitted = []
  const sent = []
  const cards = []
  const published = []
  const logs = []
  const site = {
    calls: { ensure: 0, self: 0, verify: 0, detail: 0, share: 0 },
    ensure: async () => { site.calls.ensure++; return { ok: true } },
    self: async () => { site.calls.self++; return { secUid: 'MS4wSELF', nickname: '她的小号' } },
    verify: async () => { site.calls.verify++; return siteOver.verify || '' },
    detail: async (id) => { site.calls.detail++; return { awemeId: id, title: '视频' + id, author: '作者', cover: siteOver.cover || '' } },
    share: async () => { site.calls.share++; return { ok: true } },
    connected: () => false,
  }
  const cfg = normalize({
    enabled: true,
    dryRun: false,
    ownerQQ: '10000001',
    ...cfgOver,
    douyin: {
      enabled: true,
      perRun: 3,
      dwellMin: 3,
      dwellMax: 3,
      caps: { like: 30, comment: 1, share: 5 },
      gate: { maxWritesPerDay: 40, minWriteGapSec: 0, newAccountDays: 0 },
      ...douyinOver,
    },
  })
  const hub = {
    runSystemTurn: async () => '[]',
    sendText: async (to, text, opts) => { counts.sendText++; sent.push({ to, text, opts }); return { message_id: 1 } },
    sendCard: async (card, opts) => { counts.sendCard++; cards.push({ card, opts }); return sendCardResult },
  }
  const proactiveStub = proactive
    ? { submit: async (args) => { counts.proactive++; submitted.push(args); return proactive(args) } }
    : undefined
  const centerState = {
    state: center && center.state ? center.state : 'active',
    reregCount: 0,
    responses: center && center.responses ? center.responses.slice() : null,
    response: center ? center.response : null,
    reRegisterResult: center && center.reRegisterResult !== undefined ? center.reRegisterResult : true,
  }
  const centerStub = center
    ? {
      state: () => centerState.state,
      publishShare: async (x) => {
        counts.publish++
        published.push(x)
        if (centerState.responses && centerState.responses.length) return centerState.responses.shift()
        return centerState.response || { ok: true, status: 200, receipts: [] }
      },
      reRegister: async () => {
        centerState.reregCount++
        if (centerState.reRegisterResult && typeof centerState.reRegisterResult === 'object') return centerState.reRegisterResult.value
        return centerState.reRegisterResult
      },
    }
    : null
  const dy = createDouyin({
    getConfig: () => cfg,
    getSettings: () => ({}),
    setOwner: () => {},
    hub,
    memory: { addEvent: () => {}, add: () => {} },
    log: { info: () => {}, warn: (...a) => logs.push(a.join(' ')), debug: () => {} },
    site,
    proactive: proactiveStub,
    center: centerStub,
    now: () => 1700000000000,
  })
  return { dy, cfg, site, counts, submitted, sent, cards, published, logs, centerState }
}

const shareLink = `https://www.douyin.com/video/${VID}`

test('T6 订阅中心分支：开关开 + active + shareTo=qq，有卡片也只 publish 纯文本 text2，不调卡片/proactive/sendText', async () => {
  const t = setupDuty({
    cfgOver: { useSubscriptionCenter: true },
    douyinOver: { shareTo: 'qq' },
    siteOver: { cover: 'https://img.example/cover.jpg' },
    proactive: () => ({ ok: true }),
    center: { response: { ok: true, status: 200, receipts: [] } },
  })
  const r = await t.dy.shareVideo(shareLink)
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(r.via, ['qq'])
  assert.equal(t.counts.publish, 1)
  assert.equal(t.published[0].awemeId, VID)
  assert.equal(t.published[0].text, `主人，你要的这个视频\n${LINK}`)
  assert.equal(t.counts.proactive, 0)
  assert.equal(t.counts.sendText, 0)
  assert.equal(t.counts.sendCard, 0)
  assert.equal(t.site.calls.share, 0, 'shareTo=qq 不往抖音站内发')
})

test('T7 订阅中心 publish 失败（500）：不回落旧路径（卡片/proactive/sendText 全 0），返回未发', async () => {
  const t = setupDuty({
    cfgOver: { useSubscriptionCenter: true },
    douyinOver: { shareTo: 'qq' },
    siteOver: { cover: 'https://img.example/cover.jpg' },
    proactive: () => ({ ok: true }),
    center: { response: { ok: false, status: 500, why: '中心炸了' } },
  })
  const r = await t.dy.shareVideo(shareLink)
  assert.equal(r.ok, false)
  assert.match(r.message, /分享没有确认成功/)
  assert.equal(t.counts.publish, 1)
  assert.equal(t.counts.proactive, 0)
  assert.equal(t.counts.sendText, 0)
  assert.equal(t.counts.sendCard, 0)
  assert.ok(t.logs.some((x) => /不回落旧路径/.test(x)))
})

test('T8 订阅中心 publish 首次 403：reRegister 后同 key 重试 1 次；重试成功 via 含 qq，重试失败不回落', async () => {
  const ok = setupDuty({
    cfgOver: { useSubscriptionCenter: true },
    douyinOver: { shareTo: 'qq' },
    proactive: () => ({ ok: true }),
    center: { responses: [{ ok: false, status: 403, why: 'forbidden' }, { ok: true, status: 200, receipts: [] }] },
  })
  const r = await ok.dy.shareVideo(shareLink)
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(r.via, ['qq'])
  assert.equal(ok.counts.publish, 2)
  assert.equal(ok.centerState.reregCount, 1)
  assert.deepEqual(ok.published.map((x) => x.awemeId), [VID, VID], '同 key 重试')
  assert.deepEqual(ok.published.map((x) => x.text), [ok.published[0].text, ok.published[0].text])
  assert.equal(ok.counts.proactive, 0)
  assert.equal(ok.counts.sendText, 0)
  assert.equal(ok.counts.sendCard, 0)

  const bad = setupDuty({
    cfgOver: { useSubscriptionCenter: true },
    douyinOver: { shareTo: 'qq' },
    proactive: () => ({ ok: true }),
    center: { responses: [{ ok: false, status: 403, why: 'forbidden' }, { ok: false, status: 403, why: 'still forbidden' }] },
  })
  const rb = await bad.dy.shareVideo(shareLink)
  assert.equal(rb.ok, false)
  assert.equal(bad.counts.publish, 2, '只重试 1 次')
  assert.equal(bad.centerState.reregCount, 1)
  assert.equal(bad.counts.proactive, 0)
  assert.equal(bad.counts.sendText, 0)
  assert.equal(bad.counts.sendCard, 0)

  const noReg = setupDuty({
    cfgOver: { useSubscriptionCenter: true },
    douyinOver: { shareTo: 'qq' },
    proactive: () => ({ ok: true }),
    center: { responses: [{ ok: false, status: 403, why: 'forbidden' }], reRegisterResult: false },
  })
  const rn = await noReg.dy.shareVideo(shareLink)
  assert.equal(rn.ok, false)
  assert.equal(noReg.counts.publish, 1, '重注册失败不再重试')
  assert.equal(noReg.counts.proactive + noReg.counts.sendText + noReg.counts.sendCard, 0)
})

test('T9 默认开关关（未配置 / false）：走旧路径，不调订阅中心 publishShare', async () => {
  for (const cfgOver of [{}, { useSubscriptionCenter: false }]) {
    const t = setupDuty({
      cfgOver,
      douyinOver: { shareTo: 'qq' },
      proactive: () => ({ ok: true, id: 'p1', delivery: { sent: 1 }, retry: false }),
      center: { response: { ok: true } },
    })
    const r = await t.dy.shareVideo(shareLink)
    assert.equal(r.ok, true, r.message)
    assert.deepEqual(r.via, ['qq'])
    assert.equal(t.counts.publish, 0)
    assert.equal(t.counts.proactive, 1)
    assert.equal(t.counts.sendText, 0)
    assert.equal(t.submitted[0].itemId, `douyin:share:${VID}`)
    assert.equal(t.submitted[0].key, `douyin:share:${VID}`)
    assert.equal(t.submitted[0].cause, 'douyin')
    assert.equal(t.submitted[0].target, 'owner')
  }
})

test('T10 暂停汇报 douyin:pause:*：即使开关开 + 中心 active 也不走中心（旧路径只投一次）', async () => {
  const t = setupDuty({
    cfgOver: { useSubscriptionCenter: true },
    douyinOver: { shareTo: 'qq' },
    siteOver: { verify: '需要完成安全验证' },
    proactive: () => ({ ok: true, id: 'p2', delivery: { sent: 1 }, retry: false }),
    center: { response: { ok: true } },
  })
  const r = await t.dy.shareVideo(shareLink)
  assert.equal(r.ok, false)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(t.counts.publish, 0, '暂停汇报不走订阅中心')
  assert.equal(t.counts.proactive, 1)
  assert.equal(t.counts.sendText, 0)
  assert.ok(String(t.submitted[0].itemId).startsWith('douyin:pause:'))
  assert.ok(t.dy.state().pauseReason.length > 0)
})

test('T11a 双投修复：无封面分享走 proactive 成功时只 submit 1 次，不再经 hub.sendText 二次提交', async () => {
  const t = setupDuty({
    douyinOver: { shareTo: 'qq' },
    proactive: () => ({ ok: true, id: 'p3', delivery: { sent: 1 }, retry: false }),
  })
  const r = await t.dy.shareVideo(shareLink)
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(r.via, ['qq'])
  assert.equal(t.counts.proactive, 1)
  assert.equal(t.counts.sendText, 0)
  assert.equal(t.counts.sendCard, 0)
  assert.equal(t.submitted[0].text, `主人，你要的这个视频\n${LINK}`)
})

test('T11b 双投修复：卡片失败回退文字只投 1 次；卡片成功时只发卡不 submit', async () => {
  const fail = setupDuty({
    douyinOver: { shareTo: 'qq' },
    siteOver: { cover: 'https://img.example/cover.jpg' },
    sendCardResult: { ok: false, why: '封面过期' },
    proactive: () => ({ ok: true, id: 'p4', delivery: { sent: 1 }, retry: false }),
  })
  const r = await fail.dy.shareVideo(shareLink)
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(r.via, ['qq'])
  assert.equal(fail.counts.sendCard, 1)
  assert.equal(fail.counts.proactive, 1)
  assert.equal(fail.counts.sendText, 0)

  const ok = setupDuty({
    douyinOver: { shareTo: 'qq' },
    siteOver: { cover: 'https://img.example/cover.jpg' },
    sendCardResult: { ok: true, id: 'c2' },
    proactive: () => ({ ok: true }),
  })
  const r2 = await ok.dy.shareVideo(shareLink)
  assert.equal(r2.ok, true, r2.message)
  assert.equal(ok.counts.sendCard, 1)
  assert.equal(ok.counts.proactive, 0)
  assert.equal(ok.counts.sendText, 0)
})

test('T12 旧路径 proactive 不受理（ok:false / legacy unsupported）：只经 hub.sendText 直发兜底一次，不双投', async () => {
  const real = setupDuty({
    douyinOver: { shareTo: 'qq' },
    proactive: () => ({ ok: false, why: 'unsupported' }),
  })
  const r = await real.dy.shareVideo(shareLink)
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(r.via, ['qq'])
  assert.equal(real.counts.proactive, 1)
  assert.equal(real.counts.sendText, 1)
  assert.equal(real.sent[0].opts.fallbackOnly, true, '兜底不经过 proactive')
  assert.equal(real.sent[0].opts.itemId, `douyin:share:${VID}`)

  const legacy = setupDuty({
    douyinOver: { shareTo: 'qq' },
    proactive: () => ({ deliveryId: null, state: 'unsupported' }),
  })
  const r2 = await legacy.dy.shareVideo(shareLink)
  assert.equal(r2.ok, true, r2.message)
  assert.equal(legacy.counts.proactive, 1)
  assert.equal(legacy.counts.sendText, 1)
})

test('T13a 旧路径 legacy dropped：已进账本但没发出，不算发到 QQ，也不直发重复投递', async () => {
  const t = setupDuty({
    douyinOver: { shareTo: 'qq' },
    proactive: () => ({ deliveryId: 'dlv-10', state: 'dropped' }),
  })
  const r = await t.dy.shareVideo(shareLink)
  assert.equal(r.ok, false)
  assert.equal(t.counts.proactive, 1)
  assert.equal(t.counts.sendText, 0)
  assert.equal(t.counts.sendCard, 0)
})

test('T13b 试运行 + 开关开 + 中心 active 也不走中心（不发 publish）', async () => {
  const t = setupDuty({
    cfgOver: { useSubscriptionCenter: true, dryRun: true },
    douyinOver: { shareTo: 'qq' },
    center: { response: { ok: true } },
  })
  const r = await t.dy.shareVideo(shareLink)
  assert.equal(r.ok, true, r.message)
  assert.equal(t.counts.publish, 0)
  assert.equal(t.published.length, 0)
})

test('T14 配置：useSubscriptionCenter 默认 false；字符串 true/false 归一化；buildConfig 同样', () => {
  const def = readConfig({ ROOST_EXT_CONFIG: '{}' })
  assert.equal(def.useSubscriptionCenter, false)
  const on = readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ useSubscriptionCenter: true }) })
  assert.equal(on.useSubscriptionCenter, true)
  const off = readConfig({ ROOST_EXT_CONFIG: JSON.stringify({ useSubscriptionCenter: 'false' }) })
  assert.equal(off.useSubscriptionCenter, false)
  assert.equal(buildConfig({}).useSubscriptionCenter, false)
  assert.equal(buildConfig({ useSubscriptionCenter: true }).useSubscriptionCenter, true)
  assert.equal(buildConfig({ useSubscriptionCenter: 'true' }).useSubscriptionCenter, true)
  // 开关键不影响其它字段
  assert.equal(on.ownerQQ, 'owner')
  assert.equal(on.douyin.shareTo, 'douyin')
})

test('T15 host-bridge：暴露 subscription；sendText 支持 itemId 透传与 fallbackOnly 直发（不二次 submit）', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ url, init, body })
    if (url.endsWith('/proactive/submit')) return reply(200, { ok: true, id: 'pid-1', state: 'pending', queued: 1, delivery: { sent: 0, why: '', awaiting: 0 }, retry: false })
    if (url.endsWith('/roost.call')) return reply(200, { ok: true, data: { msgId: 'mid-2' } })
    if (url.endsWith('/whoami')) return reply(200, { ok: true, scopes: ['subscriptions:write'] })
    return reply(404, { ok: false, message: 'no route' })
  }
  const bridge = createHostBridge(ENV, { fetchImpl })
  assert.equal(bridge.subscription.available, true)
  assert.equal((await bridge.subscription.whoami()).ok, true)

  calls.length = 0
  const r1 = await bridge.hub.sendText('private:10000001', 'hello', { itemId: `douyin:share:${VID}` })
  assert.deepEqual(r1, { message_id: 'pid-1' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:9/v1/proactive/submit')
  assert.equal(calls[0].body.key, `douyin:share:${VID}`, '同一条视频透传稳定幂等键')
  assert.equal(calls[0].body.cause, 'douyin')
  assert.equal(calls[0].body.target, 'owner')

  calls.length = 0
  const r2 = await bridge.hub.sendText('private:10000001', 'fallback text', { fallbackOnly: true, itemId: `douyin:share:${VID}` })
  assert.deepEqual(r2, { message_id: 1 })
  assert.equal(calls.length, 1, 'fallbackOnly 只发一次 msg.send，不再 submit proactive')
  assert.equal(calls[0].url, 'http://127.0.0.1:9/v1/roost.call')
  assert.deepEqual(calls[0].body, { method: 'msg.send', params: { target: 'owner', content: 'fallback text' } })
})
