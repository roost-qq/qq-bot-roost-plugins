/**
 * @ 人的目标换算
 * ==============
 *
 * QQ 官方接口里 **只有 markdown 消息能真 @**，写法是
 * `<qqbot-at-user id="OPENID" />`（见框架 `ts-src/markdown.ts` 的 `at()`）。
 * 纯文本（`msg_type=0`）没有 at 结构，`<@openid>` 那种写法会被剥掉。
 *
 * 而 Yunzai 插件里 `at` 段的目标是**混着来的**：
 *
 *   - 正常情况：`e.user_id` / `e.at`，在 roost 这边就是 openid（32 位 hex）；
 *   - 有的插件会塞 QQ 号（因为它以为自己在原生 oicq 环境里）。
 *
 * 所以这里统一判一次：长串当 openid 直接用，纯数字去映射表里换。
 * 换不出来就**不要瞎拼**——调用方应该降级成 `@昵称` 文本，而不是把
 * 一串 openid 甩给用户（2026-11-30 真机就是这个现象）。
 */

/** 官方 openid 是长串（32 位 hex），QQ号 / 群号是纯数字 */
export function looksLikeOpenid (v) {
  const s = String(v ?? '').trim();
  return /^[0-9A-Za-z_-]{16,}$/.test(s) && !/^\d+$/.test(s);
}

/** 展示用：长串只留前面几位，别把整串晒在聊天里 */
export function shortId (v, keep = 8) {
  const s = String(v ?? '').trim();
  return s.length <= keep ? s : `${s.slice(0, keep)}…`;
}

/**
 * at 段的目标 → openid。换不出来返回空串（调用方据此降级成文本）。
 *
 * @param {string} qq `at` 段里的目标
 * @param {object} [deps]
 * @param {(uin:string)=>string} [deps.openidOf] QQ号 → openid（chat-map / identity）
 * @param {string} [deps.selfOpenid] 当前会话里发言者的 openid，兜底用
 * @param {string} [deps.selfUin] 当前发言者的 QQ号（绑过才有）
 */
export function atOpenid (qq, { openidOf, selfOpenid = '', selfUin = '' } = {}) {
  const s = String(qq ?? '').trim();
  if (!s) return '';
  /** 已经是 openid：直接用，这是最常见的情况 */
  if (looksLikeOpenid(s)) return s;
  const mapped = openidOf?.(s) || '';
  if (mapped) return mapped;
  /**
   * 「at 自己」的兜底：很多插件回一句「@你 请先绑定」，
   * 而那个「你」就是当前发言者，不一定查得到映射。
   */
  if (selfOpenid && (s === String(selfUin ?? '') || s === 'self' || s === 'all')) {
    return s === 'all' ? '' : selfOpenid;
  }
  return '';
}

/** markdown 里的 at 标签 */
export function atTag (openid) {
  return `<qqbot-at-user id="${String(openid ?? '').trim()}" />`;
}
