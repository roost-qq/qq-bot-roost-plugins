/**
 * 宿主纯函数垫片：替代 aurabot 的 globalThis.aurabot.lib(...)。
 *
 * 原模块只依赖三个宿主内部函数：core/store.js 的 dataDir/readJson/writeJson、
 * chat/reply.js 的 isSilence、chat/access.js 的 permOf。这里按同样语义自带一份，
 * 让业务层（duty.mjs）与全部原测试不用改一行逻辑就能跑。
 *
 * 数据目录优先级：`setDataDir()` 显式注入 → 测试塞 AURABOT_DATA_DIR →
 * 宿主注入 ROOST_LAUNCHER_DIR → 临时目录。
 *
 * ## 为什么生产路径必须走 `setDataDir()`，不能写 `process.env`
 *
 * 进程内动作（`ui/main.mjs`）跑在**宿主进程**里。往 `process.env` 写
 * `AURABOT_DATA_DIR` 改的是 DSH 主进程的全局环境，同进程运行的 aurabot
 * 插件会跟着改道 —— 它的记账于是写进我们的数据目录，用它的格式覆盖
 * `usage.json`（2026-11-29 真机事故：`days[日期]` 变成记录数组，
 * `usage.summary()` 抛 TypeError，面板概览整页「读不到宿主状态」）。
 *
 * 这个变量本来就是 aurabot 的私有名，任何跨插件写入都是污染。
 * 显式注入只影响本模块，进程环境保持干净。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

let dataDirOverride = ''

/**
 * 指定本进程的数据目录。**必须在 `createDouyin()` 之前调用**——
 * 浏览器 profile 目录是构造时立即求值的（`duty.mjs` 的 `createBrowser`）。
 *
 * @param {string} dir 绝对路径；空串表示恢复默认推断
 */
export function setDataDir(dir) {
  dataDirOverride = String(dir || '').trim()
}

export function dataDir(...parts) {
  const root = dataDirOverride
    || String(process.env.AURABOT_DATA_DIR || process.env.ROOST_LAUNCHER_DIR || '').trim()
  return join(root || tmpdir(), ...parts.map((p) => String(p)))
}

export function readJson(file, fallback) {
  const def = typeof fallback === 'function' ? fallback() : fallback
  try {
    const raw = readFileSync(file, 'utf8')
    const value = JSON.parse(raw)
    return value === null || value === undefined ? def : value
  } catch {
    return def
  }
}

export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

/** 是不是「这次不说话」（对齐 aurabot chat/reply.js）。 */
export function isSilence(text) {
  const t = String(text || '').trim()
  if (t === '') return true
  return t.replace(/[ \t]*[。！？!?~～…\[\]()（）【】「」『』,,，.；;：:、\-—_*#]+[ \t]*/g, '')
    .replace(/[\s\p{P}]/gu, '') === ''
}

export const DOUYIN_PERM_KEYS = ['douyinBrowse', 'douyinLike', 'douyinComment', 'douyinShareOwner', 'douyinDm']
const PERM_LEVELS = ['off', 'owner', 'all']
const permDefault = () => 'owner'

export function permOf(cfg, key) {
  const v = cfg?.profilePerms?.[key]
  return PERM_LEVELS.includes(v) ? v : permDefault(key)
}

export function profileToolVisible(cfg, key) {
  return permOf(cfg, key) !== 'off'
}

export function profilePermits(cfg, key, _chat, allOwner = false) {
  const level = permOf(cfg, key)
  if (level === 'off') return { ok: false, message: '这项抖音操作已关闭' }
  if (level === 'owner' && !allOwner) return { ok: false, message: '只有主人能让我这么做' }
  return { ok: true }
}

/* ------------------------------------------------------------------ */
/* 配置归一化：只覆盖抖音模块与测试用到的字段，与原仓 normalize 同语义。   */
/* ------------------------------------------------------------------ */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const bool = (v, def) => typeof v === 'boolean' ? v : def
const num = (v, def, min, max) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}
const BIG = 1e9

function deepMerge(base, incoming) {
  if (Array.isArray(incoming)) return incoming.slice()
  if (!isObj(incoming)) return isObj(base) ? { ...base } : {}
  const out = isObj(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(incoming)) {
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : (Array.isArray(v) ? v.slice() : v)
  }
  return out
}

const DOUYIN_DEFAULTS = {
  enabled: false,
  autoBrowse: true,
  intervalHours: 4,
  maxRunsPerDay: 3,
  perRun: 5,
  maxWatchPerDay: 30,
  dwellMin: 8,
  dwellMax: 40,
  browserPath: '',
  shareBias: 'proactive',
  ownerDm: true,
  dmPollMinutes: 3,
  shareTo: 'douyin',
  owner: { input: '', secUid: '', uid: '', nickname: '', confirmedInput: '' },
  caps: { like: 30, comment: 3, share: 5, atOwner: 3 },
  gate: { maxWritesPerDay: 40, minWriteGapSec: 20, newAccountDays: 3 },
}

const BASE_DEFAULTS = {
  enabled: false,
  dryRun: true,
  ownerQQ: '',
  ownerName: '主人',
  profilePerms: Object.fromEntries(DOUYIN_PERM_KEYS.map((k) => [k, 'owner'])),
  browser: { useDshSidebar: false },
  speakUp: { awakeFrom: 8, awakeTo: 23 },
  douyin: DOUYIN_DEFAULTS,
}

/** 归一化配置：默认值 + 旧字段迁移 + 范围夹取，语义对齐原仓 core/config.js。 */
export function normalize(raw = {}) {
  const c = deepMerge(BASE_DEFAULTS, raw)
  c.enabled = bool(c.enabled, false)
  c.dryRun = bool(c.dryRun, true)
  c.ownerQQ = String(c.ownerQQ ?? '').trim()
  c.ownerName = String(c.ownerName || '主人').trim().slice(0, 40)
  c.profilePerms = Object.fromEntries(DOUYIN_PERM_KEYS.map((k) => [k, PERM_LEVELS.includes(c.profilePerms?.[k]) ? c.profilePerms[k] : permDefault(k)]))
  // 旧版 douyinDm 是「回别人私信」，现在是主动私信，老配置回到仅主人
  if (isObj(raw?.profilePerms) && 'douyinDm' in raw.profilePerms) c.profilePerms.douyinDm = permDefault('douyinDm')
  c.browser = { useDshSidebar: bool(c.browser?.useDshSidebar, false) }
  c.speakUp = { awakeFrom: num(c.speakUp?.awakeFrom, 8, 0, 23), awakeTo: num(c.speakUp?.awakeTo, 23, 0, 24) }

  const d = c.douyin
  d.enabled = bool(d.enabled, false)
  d.autoBrowse = bool(d.autoBrowse, true)
  d.intervalHours = num(d.intervalHours, 4, 0.1, BIG)
  d.maxRunsPerDay = num(d.maxRunsPerDay, 3, 0, BIG)
  d.perRun = num(d.perRun, 5, 1, BIG)
  d.maxWatchPerDay = num(d.maxWatchPerDay, 30, 0, BIG)
  d.dwellMin = num(d.dwellMin, 8, 1, BIG)
  d.dwellMax = Math.max(d.dwellMin, num(d.dwellMax, 40, 1, BIG))
  d.browserPath = String(d.browserPath || '').trim()
  d.shareTo = ['douyin', 'qq', 'both'].includes(d.shareTo) ? d.shareTo : 'douyin'
  d.ownerDm = bool(d.ownerDm, true)
  d.dmPollMinutes = num(d.dmPollMinutes, 3, 1, BIG)
  d.shareBias = ['stingy', 'normal', 'proactive'].includes(d.shareBias)
    ? d.shareBias : d.shareBias === 'off' ? 'stingy' : 'proactive'
  if (!isObj(d.caps)) d.caps = {}
  if (raw?.douyin?.caps?.share == null && raw?.douyin?.caps?.shareOwner != null) d.caps.share = raw.douyin.caps.shareOwner
  d.caps = {
    like: num(d.caps.like, 30, 0, BIG), comment: num(d.caps.comment, 3, 0, BIG),
    share: num(d.caps.share, 5, 0, BIG), atOwner: num(d.caps.atOwner, 3, 0, 30),
  }
  if (!isObj(d.owner)) d.owner = {}
  d.owner = Object.fromEntries(['input', 'secUid', 'uid', 'nickname', 'confirmedInput']
    .map((k) => [k, String(d.owner[k] ?? '').trim().slice(0, 400)]))
  if (!isObj(d.gate)) d.gate = {}
  d.gate = {
    maxWritesPerDay: num(d.gate.maxWritesPerDay, 40, 1, BIG),
    minWriteGapSec: num(d.gate.minWriteGapSec, 20, 0, BIG),
    newAccountDays: num(d.gate.newAccountDays, 3, 0, 30),
  }
  for (const k of ['atOwnerOnLikeChance', 'minimize', 'socialInterruptBrowse', 'replyPollMinutes']) delete d[k]
  return c
}

/** 面板局部保存：主人的 secUid 等只由「核对」写入，面板直接改一律忽略。 */
export function mergeFromPanel(current, incoming) {
  const next = deepMerge(current, incoming || {})
  next.douyin = next.douyin || {}
  next.douyin.owner = {
    ...(next.douyin.owner || {}),
    ...Object.fromEntries(['secUid', 'uid', 'nickname', 'confirmedInput']
      .map((k) => [k, current?.douyin?.owner?.[k] ?? ''])),
  }
  return normalize(next)
}
