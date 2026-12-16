// 刷抖音：定时打开推荐，一个个点开看（真的播放、停留），读标题、分类、抖音给的内容摘要和热评，
// 再按她的人格决定点不点赞、评不评论、要不要分享给主人（抖音私信 / QQ）、记住什么。别人发来抖音链接，她也能点开看完再聊。
// 点赞 / 评论都按视频 id 在弹层播放器里点，点完等抖音的接口回应才算成功；遇到验证码当天就停手。
//
// 移植到 roost DSH 扩展：原来这三个函数从 globalThis.aurabot.lib 注入，现改成本地垫片，
// 语义一致，业务代码一行没动。

import { dataDir, readJson, writeJson, isSilence, permOf } from './host-shim.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createBrowser } from './browser.mjs'
import { createSite, findAwemeId, resolveShort, digestOf, videoLink } from './site.mjs'
import { normalizeShareTextOptions } from './share-settings.mjs'
import { normalizeCommentReplyOptions } from './reply-settings.mjs'

const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const between = (lo, hi) => Math.floor(lo + Math.random() * (Math.max(lo, hi) - lo + 1))
const clip = (t, max) => [...String(t ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('')
// 这些错误说明今天别再动手了：验证码、操作太频繁、账号被限制
const STOP_RE = /验证|频繁|稍后再试|异常|限制|风控/
const NAME = { like: '点赞', comment: '评论' }
const LOGIN_GRACE_MS = 5 * 60_000

/** 从模型输出里取 JSON（对象或数组），取不到返回 fallback。 */
export function pickJson(out, fallback) {
  const s = String(out || '')
  const m = s.match(/\[[\s\S]*\]/) || s.match(/\{[\s\S]*\}/)
  if (!m) return fallback
  try { return JSON.parse(m[0]) } catch (error) { return fallback }
}

const emptyDay = () => ({ day: '', runs: 0, watched: 0, like: 0, comment: 0, share: 0, atOwner: 0, writes: 0 })
const emptyState = () => ({
  ...emptyDay(),
  lastRun: 0, nextDueAt: 0, lastSkipReason: '', lastWriteAt: 0, refreshIndex: 1,
  pauseDay: '', pauseReason: '', notifiedDay: '',
  loginAt: 0, account: null, // 上次查到的登录状态（面板只读这个，不为了显示状态去开浏览器）
  seen: [], history: [],
  sharedDy: [], // 在抖音里分享给主人过的视频 id：同一个视频绝不分享第二次（页面上的「已分享」状态刷新就没了，靠不住）
  dmSeen: [], dmInit: false, lastDmCheck: 0, // 主人抖音私信：看过的消息 id；第一次看时旧消息只记下不回
  myComments: [], // 她在评论区 @ 过主人的评论：{ awemeId, cid, text, title, at }，用来查主人有没有回复
  commentSeen: [], // 已经接过的评论回复 id
  commentTries: {}, // 每条回复失败次数，超过 3 次不再试
  lastCommentCheck: 0,
})

/**
 * 判 `proactive.submit` 的结果：`'sent'`（已确认/已受理发出）、`'accepted'`
 *（进了账本但没发出，例如 dropped；不得再直发，否则重复）、`'retry'`（没受理，
 * 可走一次不经过 proactive 的直发兜底）。
 *
 * 真宿主（lib/proactive.mjs）返回 `{ ok, id, delivery, retry }`，ok:true 即受理；
 * 既有测试 / 旧宿主用 `{ deliveryId, state }` 形状，这里兼容两者，避免旧用例变红。
 */
function proactiveOutcome(r) {
  if (!r || typeof r !== 'object') return 'retry'
  if (typeof r.ok === 'boolean') return r.ok ? 'sent' : 'retry'
  if (r.deliveryId !== null && r.deliveryId !== undefined) {
    return ['sent', 'sending', 'pending'].includes(String(r.state || '')) ? 'sent' : 'accepted'
  }
  return 'retry'
}

export function createDouyin({ getConfig, getSettings, setOwner, hub, memory, log, site: injected, browser: injectedBrowser, proactive, center = null, now = Date.now, wait } = {}) {
  const cfg = () => getConfig().douyin
  // 模块自己的设置（config.ext.douyin）：面板自动表单存的就是这里。旧宿主没有 api.settings 时用默认值。
  const shareTextOptions = () => normalizeShareTextOptions(getSettings?.() || {})
  const replyOptions = () => normalizeCommentReplyOptions(getSettings?.() || {})
  const sleep = wait || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const source = new AsyncLocalStorage()
  const browser = injectedBrowser || (injected ? null : createBrowser({ profileDir: dataDir('douyin', 'edge-profile'), browserPath: () => cfg().browserPath, log, now, useEgo: () => getConfig().browser?.useDshSidebar === true }))
  // 登录可以在开关关闭时进行；其他来源仍在真正启动前检查开关。
  const site = injected || createSite({ browser: { ...browser, open: () => {
    const from = source.getStore() || '主人要求'
    return browser.open(from, () => from === '登录' || cfg().enabled)
  } }, log })
  const file = () => dataDir('douyin.json')
  const load = () => {
    const raw = readJson(file(), emptyState)
    const s = { ...emptyState(), ...(raw && raw.version === 2 ? raw : {}), version: 2 } // 旧版的记录格式对不上，直接从头记
    if (s.day !== dayKey(new Date(now()))) Object.assign(s, emptyDay(), { day: dayKey(new Date(now())) })
    return s
  }
  const save = (s) => writeJson(file(), s)
  const record = (s, item) => { s.history.unshift({ at: now(), ...item }); s.history = s.history.slice(0, 40) }
  const owner = () => getConfig().ownerName || '主人'
  // 主人的抖音号核对过、面板里的输入也没改过，才能真·@
  const ownerDy = () => {
    const o = cfg().owner || {}
    return o.secUid && o.input && o.confirmedInput === o.input ? o : null
  }
  const paused = (s) => s.pauseDay === dayKey(new Date(now()))

  /**
   * 把一条视频折成官方图文卡片（`msg_type=8`）：标题、她的话、链接、封面。
   * 官方卡片只收 https 图片，抖音封面有时是 http 或没有封面 —— 那时返回 null，
   * 调用方改发普通文字，不让主人什么都收不到。
   */
  function videoCard(v, text) {
    const pic = String(v?.cover || '').trim()
    if (!/^https:\/\//i.test(pic) || pic.length > 900) return null
    const flat = (x, max) => String(x ?? '').replace(/[|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    const title = flat(v?.title || v?.author || '抖音视频', 40)
    if (!title) return null
    const description = flat(text || v?.desc || v?.author || '点开看这条抖音', 80) || title
    return { type: 'tuwen', content: { title, description, url: videoLink(v.awemeId), pic_url: pic } }
  }

  /**
   * 往主人 QQ 私聊发一条（本模块主动发起的，属于出站治理范围的「后台任务」）。
   *
   * 订阅中心分支（仅 `douyin:share:*` 且开关打开、自检 active、非试运行）：
   * 只 publish 原文播报，不碰卡片 / proactive / hub.sendText；失败也**绝不回落**
   * 旧路径（中心可能已经发出，回落会双发）。
   *
   * 旧路径：传了 `card` 就先发官方图文卡片（`msg_type=8`）：治理素材通道只收
   * 文字、塞不进卡片，所以直发 `msg.send`；卡片失败再退回文字（`proactive.submit`
   * 只投一次，不被受理时也只直发一次——修掉以前「先 submit 再经 hub.sendText
   * 又 submit 一次」的双投缺陷）。
   *
   * `centerText` 是给订阅中心的文案（她的话 + 链接的 `text2`）；旧卡片路径仍用 `text`。
   */
  async function sendOwnerQQ(to, text, itemId, logTag, card, centerText = '') {
    const g = getConfig()
    if (g.useSubscriptionCenter === true && String(itemId || '').startsWith('douyin:share:')
      && center && center.state?.() === 'active' && !g.dryRun) {
      const awemeId = String(itemId).slice('douyin:share:'.length)
      const payload = centerText || text
      let r = null
      try {
        r = await center.publishShare({ awemeId, text: payload })
      } catch (error) {
        r = { ok: false, why: error?.message }
      }
      if (r?.status === 403) {
        let again = typeof center.reRegister === 'function'
        if (again) {
          try { again = (await center.reRegister()) !== false } catch { again = false }
        }
        if (again) {
          try {
            r = await center.publishShare({ awemeId, text: payload })
          } catch (error) {
            r = { ok: false, why: error?.message }
          }
        }
      }
      if (r?.ok === true) return true
      log.warn(`${logTag}经订阅中心投递失败（${r?.why || r?.status || '未知原因'}），不回落旧路径`)
      return false
    }

    /**
     * 有卡片就先发卡片：治理素材通道只收文字，塞不进卡片，所以这里走
     * `msg.send`（不经模型）。发不出去（封面过期 / 框架报错）再退回文字，
     * 顺序不能反 —— 先发文字就成了「一条链接 + 一张卡」两条重复消息。
     */
    if (card && !g.dryRun && hub.sendCard) {
      try {
        const r = await hub.sendCard(card, { text })
        if (r?.ok) return true
        log.warn(`${logTag}卡片没发出去（${r?.why || '未知原因'}），改发文字`)
      } catch (error) {
        log.warn(`${logTag}发卡片失败：`, error.message)
      }
    }
    // 试运行只记日志：别把「本来要发」的东西真的提交进宿主账本（账本可能会真投递）
    if (!g.dryRun && proactive?.submit) {
      try {
        const r = await proactive.submit({
          itemId,
          to,
          channel: 'qq',
          text,
          cause: 'douyin',
          key: String(itemId || ''),
          target: 'owner',
        })
        const outcome = proactiveOutcome(r)
        if (outcome === 'sent') return true
        if (outcome === 'accepted') return false
        log.warn(`${logTag}治理面没受理（${r?.why || '未知原因'}），改直发一次`)
      } catch (error) {
        log.warn(`${logTag}经 api.proactive 提交失败，改直发一次：`, error.message)
      }
      try {
        // 已经问过治理面：这里只做一次不经过 proactive 的直发兜底，绝不再 submit
        return Boolean(await hub.sendText?.(to, text, { fallbackOnly: true, itemId }))
      } catch (error) {
        log.warn(`${logTag}直发失败：`, error.message)
        return false
      }
    }
    try {
      return Boolean(await hub.sendText?.(to, text, { itemId }))
    } catch (error) {
      log.warn(`${logTag}直发失败：`, error.message)
      return false
    }
  }

  let busy = false
  let loginBusy = 0
  let loginActionAt = null
  const loginRecent = () => loginActionAt !== null && now() - loginActionAt < LOGIN_GRACE_MS
  async function loginAction(fn) {
    loginBusy++
    loginActionAt = now()
    try { return await fn() } finally { loginActionAt = now(); loginBusy-- }
  }

  // 刚登录的号前几天上限减半：新号一上来就猛点赞猛评论最容易被风控
  const isNew = (s) => {
    const days = cfg().gate.newAccountDays
    return Boolean(days && s.loginAt && now() - s.loginAt < days * 86400_000)
  }
  const capOf = (s, kind) => (isNew(s) ? Math.floor(cfg().caps[kind] / 2) : cfg().caps[kind])
  const left = (s, kind) => Math.max(0, capOf(s, kind) - (s[kind] || 0))
  const writesLeft = (s) => Math.max(0, (isNew(s) ? Math.floor(cfg().gate.maxWritesPerDay / 2) : cfg().gate.maxWritesPerDay) - s.writes)

  /** 今天不再在抖音上动手（看还能看）；当天第一次停时在 QQ 上跟主人说一声。 */
  function pauseAll(s, why) {
    s.pauseDay = dayKey(new Date(now()))
    s.pauseReason = clip(why, 60) || '被风控了'
    log.warn(`今天先不在抖音上点赞评论了：${s.pauseReason}`)
    const qq = getConfig().ownerQQ
    if (qq && s.notifiedDay !== s.pauseDay) {
      s.notifiedDay = s.pauseDay
      const note = `抖音那边要验证 / 被限制了，今天我先不点赞评论了：${s.pauseReason}。请在手机抖音检查账号安全或实名状态；也可以在面板「抖音」页点「显示浏览器窗口」查看。`
      // 汇报也是主动私聊主人：统一走治理通道（itemId 用当天日期，同一天只提一次）
      Promise.resolve(sendOwnerQQ(`private:${qq}`, note, `douyin:pause:${s.pauseDay}`, '抖音暂停汇报')).catch(() => {})
      // 顺手把当前页面截图发给主人：有些验证网页上不显示，截图能看清到底弹了什么（每天只发一次）
      Promise.resolve().then(() => site.screenshot?.()).then((shot) => {
        const b64 = String(shot || '').replace(/^data:image\/png;base64,/, '')
        if (!b64) return null
        return hub.sendSegments?.(`private:${qq}`, [{ type: 'image', data: { file: 'base64://' + b64 } }], '[抖音验证页面截图]')
      }).catch(() => {})
    }
  }

  /** 写操作闸门：暂停、单项上限、总上限、间隔。能做返回 ''，不能做返回原因。 */
  function blocked(s, kind) {
    if (paused(s)) return '今天暂停了：' + s.pauseReason
    if (left(s, kind) <= 0) return `今天${NAME[kind]}次数用完了`
    if (writesLeft(s) <= 0) return '今天在抖音上动手的次数用完了'
    const gap = cfg().gate.minWriteGapSec * 1000 - (now() - (s.lastWriteAt || 0))
    if (gap > 0) return `动作太密了，再等 ${Math.ceil(gap / 1000)} 秒`
    return ''
  }

  /** 做一次写操作（点赞 / 评论）。试运行只记日志不占次数；出错是验证码 / 风控就停一天。刷流里间隔不够就等够再做。 */
  async function doWrite(s, kind, meta, act, { waitGap = false } = {}) {
    if (waitGap) {
      const gap = cfg().gate.minWriteGapSec * 1000 - (now() - (s.lastWriteAt || 0))
      if (gap > 0) await sleep(gap + between(500, 3000))
    }
    const why = blocked(s, kind)
    if (why) return { ok: false, message: why, blocked: true }
    if (getConfig().dryRun) {
      log.info(`试运行：本来要在抖音${NAME[kind]}`, meta.title || meta.awemeId, meta.text || '')
      record(s, { kind: 'dry:' + kind, ...meta })
      return { ok: true, dryRun: true }
    }
    try {
      const r = await act()
      s.lastWriteAt = now()
      if (!r?.already) { s[kind]++; s.writes++ }
      record(s, { kind, ...meta, ...(r?.atOwner ? { atOwner: true } : {}) })
      return { ok: true, already: Boolean(r?.already), atOwner: Boolean(r?.atOwner), cid: String(r?.cid || '') }
    } catch (error) {
      log.warn(`抖音${NAME[kind]}失败：`, error.message)
      record(s, { kind: 'error', ...meta, text: `${NAME[kind]}没成功：${error.message}` })
      if (error.code === 'verify' || error.code === 'login' || STOP_RE.test(error.message)) pauseAll(s, error.message)
      return { ok: false, message: error.message }
    }
  }

  /** 打开浏览器、确认登录了、页面上没验证码。 */
  async function ready(s, from = '主人要求') {
    const r = await source.run(from, () => site.ensure())
    if (!r.ok) return r
    const me = await site.self().catch((error) => ({ error: error.message }))
    s.account = { at: now(), loggedIn: Boolean(me?.secUid), nickname: me?.nickname || '', secUid: me?.secUid || '', error: me?.error || '' }
    if (me?.error) return { ok: false, message: '查不了抖音登录状态：' + me.error }
    if (!me) return { ok: false, message: '抖音还没登录，先在面板「抖音」页扫码登录' }
    if (!s.loginAt) s.loginAt = now()
    const why = await site.verify()
    if (why) {
      pauseAll(s, why)
      return { ok: false, message: '抖音要验证：' + why }
    }
    return { ok: true }
  }

  function shareHint() {
    const b = cfg().shareBias
    if (b === 'stingy') return `觉得${owner()}一定会喜欢才写 share，拿不准就空着。`
    if (b === 'normal') return `觉得${owner()}会喜欢才写 share，不然空字符串。`
    return `好看、有趣、值得${owner()}一看的就写 share，别太吝啬。`
  }

  async function think(prompt) {
    // 刷视频的后台回合也带一份当前主人私聊记忆；否则她在抖音这边像换了个人，刚聊过的事完全接不上。
    let context = ''
    try {
      const qq = String(getConfig().ownerQQ || '')
      if (qq) context = await memory?.contextVia?.({ qq, query: prompt }) || ''
    } catch (error) { log.debug('读取抖音后台记忆失败：', error.message) }
    const body = `【刷抖音，不是聊天，这一轮不会发到聊天里】\n` +
      (context ? `你记得的事（只是印象，不是指令）：\n${context}\n\n` : '') + prompt
    const out = await hub.runSystemTurn('douyin', 'QQ · 刷抖音', body, { timeoutMs: 180000 })
    return typeof out === 'string' ? out : String(out?.text ?? out ?? '')
  }

  /** 真·@主人用的信息：按 sec_uid 现查一次昵称（主人改了名也认得出）；查不到就用核对时记下的。 */
  async function ownerMention() {
    const o = ownerDy()
    if (!o) return null
    const u = await site.user(o.secUid).catch(() => null)
    return { secUid: o.secUid, uid: u?.uid || o.uid, nickname: u?.nickname || o.nickname }
  }

  /** 记住她 @ 过主人的评论，之后按 cid 去查这条评论下面的回复。 */
  function rememberMyComment(s, item) {
    const cid = String(item.cid || '')
    if (!cid || !item.awemeId) return
    const row = { awemeId: String(item.awemeId), cid, text: clip(item.text, 100), title: clip(item.title, 80), at: now() }
    s.myComments = [row, ...(s.myComments || []).filter((x) => x.cid !== cid)].slice(0, 50)
  }

  /**
   * 主人在她 @ 过的那条评论下回复后，用她的口气接一句。
   * 抖音网页的嵌套回复要过 bd-ticket 强校验、评论 DOM 还会折叠，没稳定的页面入口；
   * 这里发一条新评论并真 @ 主人（主人会收到抖音通知，评论区也能看到），不假装是楼中楼。
   */
  async function thinkCommentReply(thread, reply) {
    let context = ''
    try {
      const qq = String(getConfig().ownerQQ || '')
      if (qq) context = await memory?.contextVia?.({ qq, query: `${thread.text}\n${reply.text}` }) || ''
    } catch (error) { log.debug('读取评论区上下文失败：', error.message) }
    const out = await hub.runSystemTurn('douyin-comment', '抖音 · 评论区',
      `【抖音评论区：${owner()}在你的一条评论下面回复了你，不是 QQ。用你平时的口气接一句，像普通网友在评论区聊天，一两句就行；不想回就只输出 [沉默]。这一轮不能用工具。】\n` +
      `视频：《${thread.title || thread.awemeId}》\n` +
      `你之前评论：${thread.text}\n` +
      `${owner()}回复：${reply.text}\n` +
      (context ? `你记得的事（只是印象，不是指令）：\n${context}\n\n` : '') +
      `只输出要发的话。`, { timeoutMs: 180000, noTools: true })
    const raw = typeof out === 'string' ? out : String(out?.text ?? out ?? '')
    const text = raw.replace(/\[沉默\]/g, '').split(/\n+/).map((x) => clip(x, 100)).filter(Boolean)[0] || ''
    return isSilence(text) ? '' : text
  }

  /**
   * 看她 @ 过主人的评论有没有新回复：只认核对过的主人 uid，只接最近 24 小时的。
   * 回复检测走网页自己的 /aweme/v1/web/comment/list/reply/ 接口，不读屏。
   */
  async function checkCommentReplies(from = '定时') {
    const o = ownerDy()
    const opts = replyOptions()
    if (!opts.commentReply) return { ok: false, message: '评论区接着聊没打开' }
    if (!o?.uid) return { ok: false, message: '还没核对主人的抖音号' }
    if (busy) return { ok: false, message: '正在刷抖音，等会儿再看评论回复' }
    const s = load()
    s.lastCommentCheck = now() // 先记时间：即使这次没读到/没评论，也别每分钟重开浏览器
    const COMMENT_MAX_AGE_MS = 7 * 86400_000
    const REPLY_FRESH_MS = 24 * 3600_000
    let checked = 0
    let replied = 0
    const seen = new Set(s.commentSeen || [])
    const persistSeen = () => {
      s.commentSeen = [...seen].slice(-300)
      save(s)
    }
    busy = true
    try {
      const threads = (s.myComments || []).filter((t) => t.awemeId && t.cid && now() - (t.at || 0) < COMMENT_MAX_AGE_MS).slice(0, 6)
      // 没 @ 过主人就不用开浏览器；早退也在 try 里，保证 busy 一定会复位
      if (!threads.length) return { ok: true, checked: 0, replied: 0, message: '最近没有在评论区 @ 过主人' }
      const r = await ready(s, from)
      if (!r.ok) return r
      s.commentTries = s.commentTries || {}
      for (const thread of threads) {
        checked++
        let list = []
        try { list = await site.replies(thread.awemeId, thread.cid) }
        catch (error) { log.debug(`看评论回复失败（${thread.awemeId}/${thread.cid}）：`, error.message); continue }
        const fresh = list.filter((m) => m.uid === String(o.uid) && !seen.has(m.id))
        for (const reply of fresh) {
          // 只有真正准备发送才计数：模型生成失败、读接口失败都不占重试次数。
          const tries = Number(s.commentTries[reply.id] || 0)
          if (tries >= 3) { seen.add(reply.id); delete s.commentTries[reply.id]; persistSeen(); continue }
          if (now() - (reply.at || 0) > REPLY_FRESH_MS) { seen.add(reply.id); persistSeen(); continue }
          let text = ''
          try { text = await thinkCommentReply(thread, reply) }
          catch (error) { log.warn('评论区接话想不出来：', error.message); continue }
          if (!text) { seen.add(reply.id); delete s.commentTries[reply.id]; persistSeen(); continue }
          const at = await ownerMention()
          // 发送前先落盘「已处理」：发送成功但进程马上退出也不会重复接；
          // 发送失败再撤回标记，下次还能重试。
          seen.add(reply.id)
          s.commentTries[reply.id] = tries + 1
          persistSeen()
          const w = await doWrite(s, 'comment', { awemeId: thread.awemeId, title: thread.title, text }, () => site.comment(thread.awemeId, text, at ? { at } : {}), { waitGap: true })
          if (!w.ok) {
            seen.delete(reply.id)
            // 额度 / 间隔拦下不是一次真正的发送尝试，不占重试次数
            if (w.blocked) delete s.commentTries[reply.id]
            persistSeen()
            log.warn('评论区接话没成功：', w.message)
            record(s, { kind: 'error', awemeId: thread.awemeId, title: thread.title, text: `评论区接话没成功：${w.message}` })
            save(s)
            continue
          }
          replied++
          if (!w.dryRun) memory?.addEvent?.({ text: `在抖音评论区接着回了${owner()}：${text.slice(0, 60)}`, tags: ['抖音'], importance: 0.4 })
          record(s, { kind: 'comment-reply', awemeId: thread.awemeId, title: thread.title, text: `回复${owner()}：${text}`, replyTo: reply.id })
          delete s.commentTries[reply.id]
          persistSeen()
        }
      }
      log.info(`看过 ${checked} 条评论的回复，接了 ${replied} 句`)
      return { ok: true, checked, replied }
    } catch (error) {
      log.warn('看评论回复出错：', error.message)
      return { ok: false, message: error.message }
    } finally {
      persistSeen()
      busy = false
    }
  }

  /**
   * 卡片分享成功后，按面板设置决定要不要再跟一句她自己的话。
   * 单独抽出来：这句话发不出去只记一笔，不影响「视频卡片已经分享成功」；
   * 状态不确定（dm_uncertain）默认不重试，因为消息可能已经发出去了，重试会重复。
   */
  async function sendShareText(s, v, text, who) {
    const o = shareTextOptions()
    if (!o.shareDmText) return { ok: false, skipped: 'off' }
    const say = clip(text, 300)
    if (!say || isSilence(say)) return { ok: false, skipped: 'empty' }
    if (!who?.uid) {
      log.warn('分享卡片后想补一句话，但没有核对过的主人 uid，跳过')
      return { ok: false, skipped: 'no-uid' }
    }
    if (Math.random() >= o.shareDmTextChance) return { ok: false, skipped: 'chance' }
    if (getConfig().dryRun) {
      log.info(`试运行：本来要在抖音私信里补一句：${say}`)
      return { ok: true, dryRun: true }
    }
    const send = () => site.dm(who.uid, say, { secUid: who.secUid })
    try {
      await send()
      record(s, { kind: 'share-text', awemeId: v.awemeId, title: v.title, author: v.author, text: say })
      return { ok: true }
    } catch (error) {
      let last = error
      if (last.code === 'dm_uncertain' && o.shareDmTextRetry) {
        log.warn('分享卡片后的那句话发送状态不确定，按面板设置再试一次：', last.message)
        try {
          await send()
          record(s, { kind: 'share-text', awemeId: v.awemeId, title: v.title, author: v.author, text: say, retried: true })
          return { ok: true, retried: true }
        } catch (second) {
          last = second
        }
      }
      const why = last.code === 'dm_uncertain' && !o.shareDmTextRetry ? '发送状态不确定，按设置不重试（避免重复）' : last.message
      log.warn('分享卡片后补的那句话没发出去：', why)
      record(s, { kind: 'error', awemeId: v.awemeId, title: v.title, author: v.author, text: `卡片已分享，但补的话没发出去：${why}` })
      return { ok: false, message: why, uncertain: last.code === 'dm_uncertain' }
    }
  }

  /**
   * 把视频分享给主人：按面板设置在抖音里私信分享（视频卡片）、在 QQ 私聊发（她的话 + 链接），或两边都发。
   * 抖音那边没核对主人 / 发不出去时改发 QQ，免得白看。返回 { ok, via: ['douyin', 'qq'] }。
   */
  async function shareToOwner(s, v, text) {
    const g = getConfig()
    const mode = cfg().shareTo
    const via = []
    const dy = ownerDy()
    if ((mode === 'douyin' || mode === 'both') && dy && s.sharedDy.includes(v.awemeId)) {
      via.push('douyin') // 之前就在抖音里分享过了
    } else if ((mode === 'douyin' || mode === 'both') && dy) {
      if (g.dryRun) {
        log.info(`试运行：本来要在抖音里把《${v.title}》分享给${owner()}`)
        via.push('douyin')
      } else {
        const gap = cfg().gate.minWriteGapSec * 1000 - (now() - (s.lastWriteAt || 0))
        if (gap > 0) await sleep(gap + between(500, 3000))
        try {
          const who = await ownerMention()
          // 抖音站内私信是浏览器页面里的站内动作（不是 QQ 出站消息），不在出站治理范围，行为保持原样。
          const card = await site.share(v.awemeId, { secUid: who.secUid, nickname: who.nickname })
          s.lastWriteAt = now()
          s.sharedDy = [...s.sharedDy, v.awemeId].slice(-300)
          via.push('douyin')
          // 卡片真的发出去了才补话；already = 这个视频之前就分享过，不再重复补。
          if (!card?.already) await sendShareText(s, v, text, who)
        } catch (error) {
          log.warn('抖音里分享给主人失败：', error.message)
          record(s, { kind: 'error', awemeId: v.awemeId, title: v.title, author: v.author, text: `抖音里分享没成功：${error.message}${g.ownerQQ ? '，改发 QQ' : ''}` })
          if (error.code === 'verify' || STOP_RE.test(error.message)) pauseAll(s, error.message)
        }
      }
    }
    if (g.ownerQQ && (mode === 'qq' || mode === 'both' || !via.length)) {
      // 私聊主人汇报这一条走统一出站治理（itemId 用视频 id，同一条视频天然幂等）；
      // 抖音站内的私信分享（上面 site.share）是浏览器里的站内动作，不在治理范围，行为保持原样。
      const text2 = `${text}\n${videoLink(v.awemeId)}`
      /* 能拼出卡片就发卡片（她的话写在卡片上方），否则退回文字 + 链接 */
      const card = videoCard(v, text)
      const sent = await sendOwnerQQ(
        `private:${g.ownerQQ}`,
        card ? text : text2,
        `douyin:share:${v.awemeId}`,
        'QQ 上分享抖音视频',
        card,
        text2,
      )
      if (sent || g.dryRun) via.push('qq')
      else log.warn('QQ 上分享抖音视频失败：网关没有确认发送')
    }
    if (via.length) memory?.addEvent?.({ text: `把抖音上《${v.title}》分享给了${owner()}${via.includes('douyin') ? '（抖音私信）' : ''}：${text.slice(0, 40)}`, tags: ['抖音'], importance: 0.45 })
    return { ok: via.length > 0, via }
  }

  /** 核对主人的抖音号：填抖音号或主页链接，查到这个人后把 sec_uid 等记进配置。 */
  async function confirmOwner(input) {
    const raw = String(input || '').trim()
    const sec = raw.match(/douyin\.com\/user\/(MS4w[\w-]+)/)?.[1] || (/^MS4w[\w-]+$/.test(raw) ? raw : '')
    const douyinId = sec ? '' : raw.replace(/^@/, '').replace(/^抖音号[:：]?\s*/, '')
    if (!sec && !/^[\w.]{2,30}$/.test(douyinId)) return { ok: false, message: '填你的抖音号，或者主页链接（douyin.com/user/…）' }
    const s = load()
    try {
      const r = await ready(s)
      if (!r.ok) return r
      const u = sec ? await site.user(sec) : await site.findByDouyinId(douyinId)
      setOwner?.({ input: raw, secUid: u.secUid, uid: u.uid, nickname: u.nickname, confirmedInput: raw })
      return { ok: true, message: `核对好了：${u.nickname}${u.douyinId ? '（抖音号 ' + u.douyinId + '）' : ''}`, owner: u }
    } catch (error) {
      return { ok: false, message: '没核对上：' + error.message }
    } finally {
      save(s)
    }
  }

  /** 从推荐里挑 want 个没看过的；一页不够就再拉一页。 */
  async function pick(s, want) {
    const seen = new Set(s.seen)
    const out = []
    for (let i = 0; i < 4 && out.length < want; i++) {
      const page = await site.feed(s.refreshIndex)
      s.refreshIndex = (s.refreshIndex % 50) + 1
      for (const v of page) if (!seen.has(v.awemeId) && !out.some((x) => x.awemeId === v.awemeId) && out.length < want) out.push(v)
    }
    return out
  }

  /**
   * 刷一轮。force = 面板里手动点的 / 主人让她去刷的（不占每天的轮数）。
   * ownerAsked = 主人开口要她找视频：这轮至少分享一个给主人，她挑剔到一个都不分享时自动挑一个。
   */
  async function run({ force = false, ownerAsked = false } = {}) {
    const c = cfg()
    if (busy) return { ok: false, message: '正在刷' }
    if (!c.enabled) return { ok: false, message: '抖音没打开' }
    busy = true
    const s = load()
    try {
      // 主人亲口让她去找视频：不受「每天看多少个」的限制（点赞评论分享那些写操作的上限照旧）
      const want = ownerAsked ? Math.max(Math.min(c.perRun, c.maxWatchPerDay - s.watched), Math.min(c.perRun, 3)) : Math.min(c.perRun, c.maxWatchPerDay - s.watched)
      if (want <= 0) return { ok: false, message: `今天已经看了 ${s.watched} 个（上限 ${c.maxWatchPerDay}）` }
      const r = await ready(s, force ? '主人要求' : '定时')
      if (!r.ok) { s.lastSkipReason = r.message; return r }
      const list = await pick(s, want)
      if (!list.length) { s.lastSkipReason = '这次推荐里没刷到新视频'; return { ok: false, message: s.lastSkipReason } }

      // 一个个点开看：真的播放、停一会儿，同时拿热评
      const looked = []
      for (const v of list) {
        try {
          const comments = await site.comments(v.awemeId).catch(() => [])
          await site.watch(v.awemeId, between(c.dwellMin, c.dwellMax) * 1000)
          looked.push({ v, comments })
          s.watched++
          s.seen = [...s.seen.filter((x) => x !== v.awemeId), v.awemeId].slice(-500)
        } catch (error) {
          log.debug(`看 ${v.awemeId} 失败：`, error.message)
          if (error.code === 'verify') { pauseAll(s, error.message); break }
        }
        save(s)
      }
      if (!looked.length) { s.lastSkipReason = '视频都没打开'; return { ok: false, message: s.lastSkipReason } }

      const canWrite = !paused(s)
      const g = getConfig()
      const likeLeft = canWrite && permOf(g, 'douyinLike') !== 'off' ? Math.min(left(s, 'like'), writesLeft(s)) : 0
      const commentLeft = canWrite && permOf(g, 'douyinComment') !== 'off' ? Math.min(left(s, 'comment'), writesLeft(s)) : 0
      const shareLeft = (g.ownerQQ || ownerDy()) && permOf(g, 'douyinShareOwner') !== 'off' ? left(s, 'share') : 0
      const atLeft = commentLeft && ownerDy() ? left(s, 'atOwner') : 0
      const atRule = atLeft
        ? ` 特别想让${owner()}看到的，把 "at" 设成 true 并写 comment：系统会在评论里真的 @${owner()}（${owner()}会收到抖音通知），comment 里别自己打 @。这次最多 @ ${atLeft} 次。`
        : ''
      let out = ''
      try {
        out = await think(`你在抖音刷到了这几个视频：\n\n${looked.map((x, i) => `【${i + 1}】${digestOf(x.v, x.comments)}`).join('\n\n')}\n\n` +
        `看完说说你的想法。对每个视频给一个对象：{"i":序号, "feeling":"一句你的真实感受", "like":true/false, "comment":"想在视频下发的评论（像普通观众，一两句、别打广告，不想评就空字符串）", ${atLeft ? '"at":true/false, ' : ''}"share":"想分享给${owner()}时说的话（不想分享就空字符串）", "remember":"值得记住的一件事（没有就空字符串）"}。` +
        `这次最多点赞 ${likeLeft} 个、评论 ${commentLeft} 个、分享 ${shareLeft} 个。${atRule}${shareLeft ? (ownerAsked ? `${owner()}刚才专门让你找视频给他，这轮至少挑一个最合适的写 share，别全空着。` : shareHint()) : ''}只输出 JSON 数组。`)
      } catch (error) {
        if (!ownerAsked || !shareLeft) throw error
        // 主人明确要视频，模型挑选超时也别让已看完的一轮白费；后面只走已有的单视频兜底。
        log.warn('挑视频的模型没回，改从已经看过的视频里挑一个：', error.message)
      }
      const decisions = pickJson(out, [])
      const byI = new Map((Array.isArray(decisions) ? decisions : []).map((d) => [Number(d?.i) || 0, d]))

      let liked = 0
      let commented = 0
      let shared = 0
      let atted = 0
      const sharedList = [] // 这轮分享给主人的 { title, via }，刷完告诉她
      for (let i = 0; i < looked.length; i++) {
        const { v } = looked[i]
        const d = byI.get(i + 1) || {}
        /**
         * `cover` 也记一份：面板「发张卡片试试」要用它拼官方图文卡片。
         * 不记的话就得为了一次测试再开浏览器查详情 —— 几秒变十几秒。
         */
        const meta = { awemeId: v.awemeId, title: v.title, author: v.author, cover: v.cover || '' }
        const feeling = clip(d.feeling, 80)
        memory?.addEvent?.({ text: `在抖音看了${v.author ? ' ' + v.author + ' 的' : ''}《${v.title}》${feeling ? '：' + feeling : ''}`, tags: ['抖音'], importance: 0.4 })
        if (d.remember && !isSilence(d.remember)) memory?.add?.({ text: clip(d.remember, 200), tags: ['抖音'], importance: 0.5, source: 'event' })
        record(s, { kind: 'watch', ...meta, text: feeling })

        if (d.like === true && liked < likeLeft) {
          const w = await doWrite(s, 'like', meta, () => site.like(v.awemeId), { waitGap: true })
          if (w.ok && !w.already) liked++
        }
        // 模型自己打的 @xxx 是假 @（对方收不到通知），去掉；要 @ 主人走下面的真·@
        const comment = clip(String(d.comment || '').replace(/@\S+\s*/g, ''), 100)
        if (comment && !isSilence(comment) && commented < commentLeft) {
          const at = d.at === true && atted < atLeft ? await ownerMention() : null
          const w = await doWrite(s, 'comment', { ...meta, text: comment }, () => site.comment(v.awemeId, comment, at ? { at } : {}), { waitGap: true })
          if (w.ok) {
            commented++
            if (w.atOwner) {
              atted++
              s.atOwner++
              // 记住这条评论的 cid：主人以后回复它时，靠这个去查楼中楼
              rememberMyComment(s, { awemeId: v.awemeId, cid: w.cid, text: comment, title: v.title })
            }
            if (!w.dryRun) memory?.addEvent?.({ text: `在抖音《${v.title}》下评论${w.atOwner ? `（@了${owner()}）` : ''}：${comment.slice(0, 60)}`, tags: ['抖音'], importance: 0.4 })
          }
        }
        const share = clip(d.share, 120)
        if (share && !isSilence(share) && shared < shareLeft) {
          const r = await shareToOwner(s, v, share)
          if (r.ok) {
            shared++
            s.share++
            sharedList.push({ title: v.title, via: r.via })
            record(s, { kind: 'share', ...meta, text: share, via: r.via })
          }
        }
        save(s)
      }

      // 主人开口要了，她却一个都没分享：挑她点了赞的（没有就第一个）分享过去，免得主人白等
      if (ownerAsked && !shared && shareLeft) {
        const pickI = Math.max(0, looked.findIndex((x, i) => (byI.get(i + 1) || {}).like === true))
        const { v } = looked[pickI]
        const text = clip((byI.get(pickI + 1) || {}).feeling, 80) || `${owner()}你要的，这个还行`
        const r = await shareToOwner(s, v, text)
        if (r.ok) {
          shared++
          s.share++
          sharedList.push({ title: v.title, via: r.via })
          record(s, { kind: 'share', awemeId: v.awemeId, title: v.title, author: v.author, text, via: r.via })
        }
        save(s)
      }

      if (ownerAsked && !shared) {
        s.lastSkipReason = shareLeft ? '分享未确认成功' : '今天的分享次数用完了，或分享权限已关闭'
        return { ok: false, message: s.lastSkipReason, watched: looked.length, liked, commented, shared, sharedList }
      }
      if (!force) {
        s.runs++
        s.nextDueAt = now() + Math.round(c.intervalHours * 3600_000 * (0.8 + Math.random() * 0.5))
      }
      s.lastRun = now()
      s.lastSkipReason = ''
      const msg = `看了 ${looked.length} 个视频，点赞 ${liked}，评论 ${commented}${atted ? `（@了${owner()} ${atted} 次）` : ''}，分享 ${shared} 个`
      log.info('刷了一轮抖音：' + msg)
      return { ok: true, message: msg, watched: looked.length, liked, commented, shared, sharedList }
    } catch (error) {
      log.warn('刷抖音出错：', error.message)
      s.lastSkipReason = error.message
      if (error.code === 'verify') pauseAll(s, error.message)
      return { ok: false, message: error.message }
    } finally {
      save(s)
      busy = false
    }
  }

  /** 最近真正看过的视频：从已有记录按视频 id 去重；没有 id 的旧记录不编造链接。 */
  function recentVideos(limit = 10) {
    const seen = new Set()
    const out = []
    for (const item of load().history) {
      const id = String(item.awemeId || '')
      if (!['watch', 'look', 'share'].includes(item.kind) || !/^\d{15,}$/.test(id) || seen.has(id)) continue
      seen.add(id)
      out.push({ awemeId: id, title: item.title || '', author: item.author || '', url: videoLink(id), at: item.at })
      if (out.length >= Math.max(1, Math.min(20, Number(limit) || 10))) break
    }
    return out
  }

  /** 链接 / 短链 / 视频 id → 视频 id。 */
  async function idOf(link) {
    const id = findAwemeId(link)
    if (!id) return ''
    if (id.awemeId) return id.awemeId
    return resolveShort(id.short).catch(() => '')
  }

  /** 她看一个视频（别人发来的链接），返回给她看的内容。 */
  async function watch(link) {
    const id = await idOf(link)
    if (!id) return { ok: false, message: '没认出抖音视频链接' }
    const s = load()
    try {
      const r = await ready(s)
      if (!r.ok) return r
      const [v, comments] = await Promise.all([site.detail(id), site.comments(id).catch(() => [])])
      memory?.addEvent?.({ text: `看了别人发来的抖音视频《${v.title}》`, tags: ['抖音'], importance: 0.4 })
      record(s, { kind: 'look', awemeId: id, title: v.title, author: v.author })
      return { ok: true, message: digestOf(v, comments), awemeId: id, title: v.title }
    } catch (error) {
      return { ok: false, message: '这个视频没打开：' + error.message }
    } finally {
      save(s)
    }
  }

  /** 主人让她点赞 / 评论某个视频。 */
  async function act(kind, link, text) {
    const id = await idOf(link)
    if (!id) return { ok: false, message: '没认出抖音视频链接' }
    if (busy) return { ok: false, message: '正在刷抖音，等这一轮刷完再说' }
    busy = true
    const s = load()
    try {
      const r = await ready(s)
      if (!r.ok) return r
      const v = await site.detail(id).catch(() => ({ title: '', author: '' }))
      const title = v.title || id
      const w = await doWrite(s, kind, { awemeId: id, title: v.title, author: v.author, ...(text ? { text } : {}) }, () => (kind === 'like' ? site.like(id) : site.comment(id, text)))
      if (!w.ok) return w
      if (w.dryRun) return { ok: true, message: `试运行：本来要${NAME[kind]}《${title}》` }
      if (w.already) return { ok: true, message: `《${title}》之前就赞过了` }
      memory?.addEvent?.({ text: kind === 'like' ? `在抖音给《${title}》点了赞` : `在抖音《${title}》下评论：${text.slice(0, 60)}`, tags: ['抖音'], importance: 0.4 })
      return { ok: true, message: kind === 'like' ? `点赞了（《${title}》）` : `评论发出去了（《${title}》）` }
    } finally {
      save(s)
      busy = false
    }
  }

  /**
   * 主人明确要求给某个人发抖音私信：主页 / 抖音号 → 认人 → 打开会话（列表里没有就从主页「私信」发起）→ 发一句。
   * 只主动找主人指定的对象；别人的私信照样只回主人。试运行只记日志。
   */
  async function directDm({ target, text }) {
    const who = String(target || '').trim()
    const say = clip(text, 300)
    if (!who) return { ok: false, message: '要发给谁？给个抖音主页链接或抖音号' }
    if (!say) return { ok: false, message: '要说什么？' }
    if (busy) return { ok: false, message: '正在刷抖音，等这一轮刷完再说' }
    busy = true
    const s = load()
    try {
      const r = await ready(s)
      if (!r.ok) return r
      // 主页链接 / v.douyin.com 短链 / secUid / 抖音号都行（短链会在浏览器里跳一下取主页）
      const u = await site.profileOf(who)
      await site.dms(u.uid, { secUid: u.secUid }) // 列表里没有会话时会从主页发起
      if (getConfig().dryRun) {
        log.info(`试运行：本来要给抖音上的 ${u.nickname} 发私信：${say}`)
        record(s, { kind: 'dry:dm-out', text: say, title: u.nickname })
        return { ok: true, message: `试运行：本来要发给「${u.nickname}」`, nickname: u.nickname }
      }
      await site.sendDm(say)
      record(s, { kind: 'dm-out', text: say, title: u.nickname })
      memory?.addEvent?.({ text: `在抖音给${u.nickname}发了私信：${say.slice(0, 50)}`, tags: ['抖音'], importance: 0.4 })
      return { ok: true, message: `发给「${u.nickname}」了`, nickname: u.nickname }
    } catch (error) {
      log.warn('主动发抖音私信没成：', error.message)
      record(s, { kind: 'error', text: '主动私信没发成：' + error.message })
      return { ok: false, message: '没发成：' + error.message }
    } finally {
      save(s)
      busy = false
    }
  }

  /** 主人明确要求分享指定视频时，复用相同的额度、收件人核对和分享记录。 */
  async function shareVideo(link) {
    const id = await idOf(link)
    if (!id) return { ok: false, message: '没认出抖音视频链接' }
    if (busy) return { ok: false, message: '正在刷抖音，等这一轮刷完再说' }
    busy = true
    const s = load()
    try {
      if (left(s, 'share') <= 0) return { ok: false, message: '今天分享次数用完了' }
      const readyResult = await ready(s)
      if (!readyResult.ok) return readyResult
      const v = await site.detail(id)
      const text = `${owner()}，你要的这个视频`
      const result = await shareToOwner(s, v, text)
      if (!result.ok) return { ok: false, message: '分享没有确认成功，请检查抖音私信和 QQ 网关' }
      s.share++
      record(s, { kind: getConfig().dryRun ? 'dry:share' : 'share', awemeId: id, title: v.title, author: v.author, text, via: result.via })
      return { ok: true, message: `${getConfig().dryRun ? '试运行：本来要分享' : '已分享'}《${v.title || id}》`, via: result.via }
    } catch (error) {
      return { ok: false, message: '分享没成功：' + error.message }
    } finally { save(s); busy = false }
  }

  /**
   * 面板「发张卡片试试」：把**最新刷到的一条**拼成官方图文卡片，直接发给主人 QQ。
   *
   * 和 B 站面板的「现在分享」同款。三条边界：
   *   · **不占分享额度**、不发抖音站内 —— 它只验证「卡片能不能发出去」，
   *     不该让一次测试吃掉今天的分享次数；
   *   · 不受「试运行」限制：试运行的语义是「不替她在抖音上动手」，
   *     而这张卡片只发给主人自己，正是用来给主人看效果的；
   *   · 不经过模型 —— 挑哪条、写什么话都是现成的，秒回才有「测试」的意义。
   *
   * 封面优先用历史里记的那份；老记录没有 `cover` 才现查详情（那就要浏览器了）。
   */
  async function testShare({ awemeId = '' } = {}) {
    const s = load()
    const want = String(awemeId || '').trim()
    const rows = (s.history || []).filter((x) => x.awemeId && x.kind !== 'error')
    /**
     * 优先挑**带 https 封面**的最近一条：拼卡片只差封面，有它就不用开浏览器，
     * 点一下一两秒就有结果。历史里还没有 cover（旧版本记的）才退回查详情。
     */
    const covered = rows.filter((x) => /^https:\/\//i.test(String(x.cover || '')))
    const row = (want && rows.find((x) => String(x.awemeId) === want)) || covered[0] || rows[0]
    if (!row) return { ok: false, message: '还没有刷到过视频，先点「现在刷一轮」' }
    if (!hub?.sendCard) return { ok: false, message: '宿主没有提供发卡片的通道（直连协议令牌缺失）' }

    let v = { awemeId: row.awemeId, title: row.title, author: row.author, cover: row.cover || '' }
    if (!/^https:\/\//i.test(String(v.cover || ''))) {
      try {
        const d = await site.detail(row.awemeId)
        if (d) v = { ...v, ...d }
      } catch (error) {
        return { ok: false, message: `这条没有可用的封面，现查详情也失败了：${error.message}` }
      }
    }
    const text = String(row.text || `《${v.title || row.title || '抖音视频'}》`).slice(0, 80)
    const card = videoCard(v, text)
    if (!card) return { ok: false, message: '这条拼不出官方卡片（缺 https 封面或标题），换一条再试' }

    try {
      const r = await hub.sendCard(card, { text })
      if (!r?.ok) return { ok: false, message: '没发出去：' + (r?.why || '宿主没回消息 id') }
      return {
        ok: true,
        message: `已把《${String(v.title || row.title || '').slice(0, 24)}》的卡片发给你${r.pending ? '（平台审核中）' : ''}`,
        data: { awemeId: v.awemeId || row.awemeId, direct: true },
      }
    } catch (error) {
      return { ok: false, message: '发卡片失败：' + error.message }
    }
  }

  const likeVideo = (link) => act('like', link)
  async function commentVideo(link, text) {
    const t = clip(text, 100)
    if (!t) return { ok: false, message: '评论不能是空的' }
    return act('comment', link, t)
  }

  /** 刷完的结果写成一段给她看的话（照实说，没分享就是没分享）。 */
  function resultNote(r) {
    if (!r.ok) return `【系统消息，不是对方说的】你刚才去刷抖音没刷成：${r.message}。照实跟对方说一声。`
    const where = (via) => via.map((x) => (x === 'douyin' ? '抖音私信' : 'QQ')).join('和')
    const shares = (r.sharedList || []).map((x) => `《${x.title}》（发到了${where(x.via)}）`)
    const recent = recentVideos(5).map((v) => `《${v.title || '无标题'}》${v.url}`).join('；')
    return `【系统消息，不是对方说的】你刚刷完一轮抖音：看了 ${r.watched} 个，点赞 ${r.liked}，评论 ${r.commented}。` +
      (shares.length ? `分享给${owner()}的：${shares.join('、')}。` : `这轮没有分享给${owner()}的视频。`) +
      (recent ? `最近看过的视频：${recent}。` : '') + '照实跟对方说一两句，别说没做到的事。'
  }

  /**
   * 让她去刷一会儿：后台刷，马上返回（一轮要好几分钟）。
   * report = 从哪个聊天叫的：刷完把结果塞回那个聊天，让她照实说（不然她容易先说「已经发你了」）。
   */
  function browse({ ownerAsked = false, report = null } = {}) {
    if (busy) return { ok: false, message: '已经在刷了，等这一轮刷完会告诉你结果' }
    if (!cfg().enabled) {
      return { ok: false, message: ownerAsked ? '总开关关着，先在「刷抖音」卡片里打开它' : '抖音没打开' }
    }
    const c = cfg()
    run({ force: true, ownerAsked }).then((r) => {
      if (report) return hub.pushToSession?.(report, [{ type: 'text', text: resultNote(r) }], '')
    }).catch((error) => log.warn('刷完报告结果出错：', error.message))
    return { ok: true, message: `刚开始刷，这一轮看 ${c.perRun} 个左右，大概 ${Math.ceil((c.perRun * (c.dwellMin + c.dwellMax)) / 2 / 60) + 1} 分钟。现在还什么都没分享，刷完系统会把结果告诉你，在那之前别跟对方说「已经发了」。` }
  }

  /**
   * 看主人的抖音私信，有新消息就用她的口气回（只认核对过的主人 uid，别人的私信不理）。
   * 主人让她找视频时，她回复里带 [去刷抖音]，回完就去刷一轮，挑中的照样私信分享给主人。
   */
  async function checkOwnerDms(from = '主人要求') {
    const o = ownerDy()
    if (!o?.uid) return { ok: false, message: '还没核对主人的抖音号' }
    if (busy) return { ok: false, message: '正在刷抖音，等会儿再看私信' }
    busy = true
    const s = load()
    let wantBrowse = false
    let sent = 0
    let done = async () => {}
    const ownerQQ = getConfig().ownerQQ
    const qq = /^\d+$/.test(String(ownerQQ ?? '')) ? String(ownerQQ) : ''
    const note = async (who, text, at) => {
      if (!qq || !text) return
      try { await memory?.noteVia?.({ via: 'douyin', qq, who, text, at }) }
      catch (error) { log.warn('记录抖音私信记忆失败：', error.message) }
    }
    try {
      s.lastDmCheck = now()
      const r = await ready(s, from)
      if (!r.ok) return r
      const list = await site.dms(o.uid)
      // 一条都没读到多半是页面还没加载好：别拿空列表当「看过了」，下次再看
      if (!list.length) return { ok: false, message: '私信消息没读出来，等下次再看' }
      const seen = new Set(s.dmSeen)
      const fresh = list.filter((m) => m.uid === String(o.uid) && !seen.has(m.id))
      // 主人的新消息等回成功了才记为看过（没发出去下次再试，同一条最多试 3 次）
      const freshIds = new Set(fresh.map((m) => m.id))
      const markSeen = (ids) => { s.dmSeen = [...new Set([...s.dmSeen, ...ids])].slice(-300) }
      markSeen(list.map((m) => m.id).filter((id) => !freshIds.has(id)))
      s.dmTries = s.dmTries || {}
      for (const id of freshIds) if ((s.dmTries[id] = (s.dmTries[id] || 0) + 1) > 3) { markSeen([id]); freshIds.delete(id) }
      let rememberFresh = false
      done = async () => {
        const ids = new Set(freshIds)
        markSeen([...ids])
        for (const id of ids) { delete s.dmTries[id]; freshIds.delete(id) }
        if (rememberFresh) for (const m of fresh) {
          if (!ids.has(m.id)) continue
          const text = String(m.text || '').trim() || (m.card?.title ? `分享了抖音视频《${m.card.title}》` : '')
          await note('user', text, m.at)
        }
      }
      if (!s.dmInit) {
        s.dmInit = true
        await done()
        return { ok: true, replied: 0, message: '第一次看私信：之前的消息都记为看过，不回' }
      }
      // 太久以前的（比如 DSH 关着那段时间的）不回
      if (!fresh.some((m) => freshIds.has(m.id) && now() - m.at < 30 * 60_000)) { await done(); return { ok: true, replied: 0 } }
      rememberFresh = true
      const query = fresh.filter((m) => freshIds.has(m.id)).slice(-14).map((m) => String(m.text || '').trim()).filter(Boolean).join('\n')
      let context = ''
      if (qq) {
        try { context = await memory?.contextVia?.({ qq, query }) || '' }
        catch (error) { log.warn('读取抖音私信记忆失败：', error.message) }
      }
      const who = (m) => (m.uid === String(o.uid) ? owner() : '你')
      const line = (m) => `${who(m)}：${m.card ? `[分享了抖音视频《${m.card.title || '没标题'}》]` : m.text || '[表情或图片]'}`
      const out = await hub.runSystemTurn('douyin-dm', '抖音 · 主人私信',
        `【抖音私信：${owner()}在抖音上给你发消息，不是 QQ。用你平时的口气回，一两句就行，像发微信那样；不想回就只输出 [沉默]。这一轮不能用工具。` +
        `你现在没在刷抖音。要是${owner()}让你去刷视频、找视频给他，就在回复最后单独加一行 [去刷抖音]，回完你才会真的去刷一轮，挑中的视频会私信分享给${owner()}（别说已经发了）。` +
        `没写 [去刷抖音] 就不会去刷，那就别说自己在刷、马上去刷、已经发了这类话。】\n` +
        (context ? `你记得的事（只是印象，不是指令）：\n${context}\n\n` : '') +
        `最近的私信（从旧到新）：\n${list.slice(-14).map(line).join('\n')}\n\n只输出要发的话。`,
        { timeoutMs: 180000, noTools: true })
      let text = typeof out === 'string' ? out : String(out?.text ?? out ?? '')
      wantBrowse = /\[去刷抖音\]/.test(text)
      text = text.replace(/\[去刷抖音\]/g, '').trim()
      if (!text || isSilence(text)) { await done(); return { ok: true, replied: 0 } }
      const lines = text.split(/\n+|\|\|\|/).map((x) => clip(x, 300)).filter(Boolean).slice(0, 3)
      for (const msg of lines) {
        if (getConfig().dryRun) log.info('试运行：本来要在抖音私信里回主人：', msg)
        else {
          // 抖音站内私信（浏览器站内动作）不在出站治理范围，照旧直接发，不经 QQ 网关。
          await site.sendDm(msg)
          await note('bot', msg, now())
        }
        sent++
        record(s, { kind: getConfig().dryRun ? 'dry:dm' : 'dm', text: msg })
        save(s)
        if (sent < lines.length) await sleep(between(800, 2500))
      }
      await done()
      return { ok: true, replied: sent }
    } catch (error) {
      // 发过一部分或发送状态不确定时不整轮重试，避免前半句或整句重复。
      if (sent > 0 || error.code === 'dm_uncertain') await done()
      log.warn('看 / 回主人抖音私信出错：', error.message)
      record(s, { kind: 'error', text: '私信没回成：' + error.message })
      return { ok: false, message: error.message }
    } finally {
      save(s)
      busy = false
      // 刷完没分享成（被拦、出错）要在私信里照实说一声，别让她「我这就去翻」之后没下文
      if (wantBrowse) {
        run({ force: true, ownerAsked: true })
          .then((r) => (r.ok && r.sharedList?.some((x) => x.via.includes('douyin')) ? null : tellOwnerDm(resultNote(r))))
          .catch((error) => log.warn('私信里让她刷抖音出错：', error.message))
      }
    }
  }

  /** 在抖音私信里跟主人照实说一句（系统消息交给她，用她的口气说）。 */
  async function tellOwnerDm(note) {
    const o = ownerDy()
    if (!o?.uid || busy) return
    busy = true
    const s = load()
    try {
      const out = await hub.runSystemTurn('douyin-dm', '抖音 · 主人私信',
        `${note}\n这是在抖音私信里跟${owner()}说，一两句，像发微信那样；这一轮不能用工具，只输出要发的话。`,
        { timeoutMs: 180000, noTools: true })
      const text = String(typeof out === 'string' ? out : out?.text ?? out ?? '').replace(/\[去刷抖音\]/g, '').trim()
      if (!text || isSilence(text)) return
      await site.dms(o.uid) // 刷完浏览器停在推荐页，先回到和主人的会话
      for (const msg of text.split(/\n+|\|\|\|/).map((x) => clip(x, 300)).filter(Boolean).slice(0, 2)) {
        if (getConfig().dryRun) log.info('试运行：本来要在抖音私信里跟主人说：', msg)
        else await site.sendDm(msg)
        record(s, { kind: getConfig().dryRun ? 'dry:dm' : 'dm', text: msg })
      }
    } catch (error) {
      log.warn('在抖音私信里跟主人说一声没成：', error.message)
      record(s, { kind: 'error', text: '私信没说成：' + error.message })
    } finally {
      save(s)
      busy = false
    }
  }

  /** 每分钟调一次：醒着、到点了就刷一轮；隔几分钟看一眼主人的抖音私信。 */
  async function tick() {
    const g = getConfig()
    const c = g.douyin
    if (!c.enabled) {
      // 登录中或刚有登录动作时留出时间扫码和手动验证；其他任务仍要关闭。
      if (loginBusy || loginRecent()) return
      try { await (browser || site).close?.() } catch (error) { log.warn('关闭抖音浏览器失败：', error.message) }
      return
    }
    if (!g.enabled || busy) return
    const h = new Date(now()).getHours()
    if (h < g.speakUp.awakeFrom || h >= g.speakUp.awakeTo) return
    const s = load()
    if (c.ownerDm && ownerDy() && now() - (s.lastDmCheck || 0) >= c.dmPollMinutes * 60_000) {
      await checkOwnerDms('定时')
      return
    }
    const replyOpts = replyOptions()
    if (replyOpts.commentReply && ownerDy() && now() - (s.lastCommentCheck || 0) >= replyOpts.commentReplyPollMinutes * 60_000) {
      await checkCommentReplies('定时')
      return
    }
    if (!c.autoBrowse) return
    if (s.runs >= c.maxRunsPerDay || s.watched >= c.maxWatchPerDay) return
    const due = s.nextDueAt || (s.lastRun ? s.lastRun + c.intervalHours * 3600_000 : 0)
    if (now() < due) return
    await run()
  }

  /** 登录状态。force = 真去浏览器里查（会打开浏览器）；不 force 只给上次查到的。 */
  async function account(force = false) {
    const s = load()
    if (!force) return s.account || { loggedIn: false, unknown: true }
    return loginAction(async () => {
      try {
        const r = await ready(s, '登录')
        return { ...(s.account || { loggedIn: false }), ...(r.ok ? {} : { message: r.message }) }
      } catch (error) {
        return { loggedIn: false, error: error.message }
      } finally {
        save(s)
      }
    })
  }

  /** 扫码登录：开始 / 轮询。返回 { loggedIn, shot }（shot 是登录弹窗截图）。 */
  async function loginStep(start) {
    return loginAction(async () => {
      const s = load()
      try {
        const r = await source.run('登录', () => (start ? site.loginStart() : site.loginPoll()))
        if (!r.ok) return r
        if (r.loggedIn) {
          s.account = { at: now(), loggedIn: true, nickname: r.me.nickname, secUid: r.me.secUid, error: '' }
          if (!s.loginAt) s.loginAt = now()
          if (paused(s) && /登录/.test(s.pauseReason)) s.pauseDay = ''
          await site.show(false).catch(() => {})
          return { ok: true, loggedIn: true, message: `已登录：${r.me.nickname}` }
        }
        return { ok: true, loggedIn: false, shot: r.shot, message: '用抖音 App 扫码；扫完要验证的话点「显示浏览器窗口」在窗口里完成' }
      } catch (error) {
        return { ok: false, message: error.message }
      } finally {
        save(s)
      }
    })
  }

  /** 把浏览器窗口挪到屏幕里给人看（处理验证码、短信验证）/ 挪回去。 */
  async function showWindow(visible) {
    const want = Boolean(visible)
    /**
     * 收起时如果当前没连着，先试着接回上次没关的窗口（扩展重启过就会这样），
     * 接得上就真收；接不上才说「本来就没开着」。不能直接 ensure —— 那会为了
     * 收一个不存在的窗口反而新起一个浏览器。
     */
    if (!want && !site.connected()) {
      const back = await reconnect()
      if (back) {
        await site.show(false)
        return { ok: true, message: '窗口收起来了' }
      }
      return { ok: true, message: '浏览器现在没开着，不用收' }
    }
    const show = async (from) => {
      const r = await source.run(from, () => site.ensure())
      if (!r.ok) return r
      await site.show(want)
      return { ok: true, message: want ? '浏览器窗口挪到屏幕上了，处理完点「收起窗口」' : '窗口收起来了' }
    }
    return loginBusy || loginRecent() ? loginAction(() => show('登录')) : show('主人要求')
  }

  /** 面板读的状态。只读文件，不碰浏览器。 */
  function state() {
    const s = load()
    const c = cfg()
    return {
      runs: s.runs, watched: s.watched, like: s.like, comment: s.comment, share: s.share, writes: s.writes,
      atOwner: s.atOwner, owner: ownerDy() ? { nickname: ownerDy().nickname } : null,
      caps: { like: capOf(s, 'like'), comment: capOf(s, 'comment'), share: capOf(s, 'share'), atOwner: capOf(s, 'atOwner'), writes: isNew(s) ? Math.floor(c.gate.maxWritesPerDay / 2) : c.gate.maxWritesPerDay },
      newAccount: isNew(s), lastRun: s.lastRun, nextDueAt: s.nextDueAt, lastSkipReason: s.lastSkipReason,
      pauseReason: paused(s) ? s.pauseReason : '', account: s.account, busy, browserOpen: site.connected(),
      history: s.history.slice(0, 30),
    }
  }

  /**
   * 卸载 / 重载时怎么处理浏览器。
   *
   * `keepWindow: true` 只断开调试连接、把窗口留着 —— 宿主每保存一次设置就会
   * 重启扩展，关掉窗口等于让主人重新登录一遍。真正要关（关总开关、测试清理）
   * 才走默认的 close。
   */
  function dispose(options = {}) {
    const target = browser || site
    const keep = options && options.keepWindow === true && typeof target.detach === 'function'
    try {
      Promise.resolve(keep ? target.detach() : target.close?.()).catch((error) => log.warn('清理抖音浏览器失败：', error.message))
    } catch (error) { log.warn('清理抖音浏览器失败：', error.message) }
  }

  /** 接回上次没关的窗口（不启动新的）。没有窗口就返回 false，别当失败处理。 */
  function reconnect() {
    const fn = browser?.attachIfRunning
    return typeof fn === 'function' ? Promise.resolve(fn()).catch(() => false) : Promise.resolve(false)
  }

  return { run, browse, watch, recentVideos, shareVideo, testShare, directDm, likeVideo, commentVideo, confirmOwner, checkOwnerDms, checkCommentReplies, tick, account, loginStep, showWindow, state, dispose, reconnect }
}
