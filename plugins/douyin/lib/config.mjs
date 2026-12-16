/**
 * 抖音配置解析：把宿主注入的扁平 `ROOST_EXT_CONFIG` 映射成 duty.mjs 期待的
 * aurabot 式嵌套形状（douyin.* / speakUp.* / profilePerms.*）。
 *
 * 纯函数，测试直接喂假 env。所有字段都夹范围，手改 config.json 也不会
 * 把额度顶到天上去。
 */

/** 与宿主 ext-config.js 的 secretEnvOf() 同一套规则（本模块没有 secret 字段，留作工具函数）。 */
export function secretEnv(key) {
  return `ROOST_EXT_SECRET_${String(key).replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;
}

export function intOf(v, def, min, max) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function boolOf(v, def = false) {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (['false', '0', 'no', 'off', '否'].includes(s)) return false;
  if (['true', '1', 'yes', 'on', '是'].includes(s)) return true;
  return def;
}

function strOf(v, def = '', max = 500) {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : def;
}

/** 从 env 里解析完整配置。raw 是 ROOST_EXT_CONFIG 的解析结果。 */
export function readConfig(env = process.env) {
  let raw = {};
  try {
    const parsed = JSON.parse(String(env?.ROOST_EXT_CONFIG || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
  } catch { /* 配置坏了按默认继续 */ }

  const enabled = boolOf(raw.enabled, false);
  /**
   * 宿主侧的身份是 openid，扩展拿不到也不需要具体号码：
   * 发消息一律走 `target: 'owner'`，由宿主解析成当前主人。
   * 这里只保留一个「允不允许走 QQ 侧」的开关，派生出的 ownerQQ 仅作真值用
   * （业务层沿用原逻辑判断 `if (ownerQQ)`，见 duty.mjs）。
   */
  const qqSide = raw.qqSide === undefined ? true : boolOf(raw.qqSide, true);
  const ownerQQ = qqSide ? 'owner' : '';
  /** 主人的抖音号核对结果由「核对」动作写盘，不进面板表单、不进 secret env。 */
  let owner = { input: '', secUid: '', uid: '', nickname: '', confirmedInput: '' };
  try {
    const parsed = JSON.parse(String(env?.ROOST_DOUYIN_OWNER || '{}'));
    if (parsed && typeof parsed === 'object') {
      owner = Object.fromEntries(['input', 'secUid', 'uid', 'nickname', 'confirmedInput']
        .map((k) => [k, String(parsed[k] ?? '').slice(0, 400)]));
    }
  } catch { /* 没核对过就是空 */ }

  /**
   * 5 项行为许可：关掉后她**自主刷的时候也不做**这件事，别人让她做也不行。
   * 工具级权限另由宿主能力组控制（默认仅主人），两者互不替代。
   * 旧写法（`perms: { douyinLike: 'off' }`）仍然兼容。
   */
  const perms = {};
  const permMap = {
    douyinBrowse: 'permBrowse',
    douyinLike: 'permLike',
    douyinComment: 'permComment',
    douyinShareOwner: 'permShareOwner',
    douyinDm: 'permDm',
  };
  for (const [key, flat] of Object.entries(permMap)) {
    const on = raw[flat] === undefined ? raw.perms?.[key] !== 'off' : boolOf(raw[flat], true);
    perms[key] = on ? 'owner' : 'off';
  }

  const intervalHours = intOf(raw.intervalHours, 4, 1, 168);
  const dwellMin = intOf(raw.dwellMin, 8, 1, 600);
  const caps = {
    like: intOf(raw.capLike, 30, 0, 1000),
    comment: intOf(raw.capComment, 3, 0, 1000),
    share: intOf(raw.capShare, 5, 0, 1000),
    atOwner: intOf(raw.capAtOwner, 3, 0, 30),
  };
  const gate = {
    maxWritesPerDay: intOf(raw.gateMaxWritesPerDay, 40, 1, 1000),
    minWriteGapSec: intOf(raw.gateMinWriteGapSec, 20, 0, 3600),
    newAccountDays: intOf(raw.gateNewAccountDays, 3, 0, 30),
  };

  return {
    enabled,
    dryRun: boolOf(raw.dryRun, true),
    useSubscriptionCenter: boolOf(raw.useSubscriptionCenter, false),
    ownerQQ,
    ownerName: strOf(raw.ownerName, '主人', 40),
    profilePerms: perms,
    browser: { useDshSidebar: boolOf(raw.useDshSidebar, false) },
    speakUp: {
      awakeFrom: intOf(raw.awakeFrom, 8, 0, 23),
      awakeTo: intOf(raw.awakeTo, 23, 1, 24),
    },
    douyin: {
      enabled,
      autoBrowse: boolOf(raw.autoBrowse, true),
      intervalHours,
      maxRunsPerDay: intOf(raw.maxRunsPerDay, 3, 0, 100),
      perRun: intOf(raw.perRun, 5, 1, 50),
      maxWatchPerDay: intOf(raw.maxWatchPerDay, 30, 0, 500),
      dwellMin,
      dwellMax: Math.max(dwellMin, intOf(raw.dwellMax, 40, 1, 600)),
      browserPath: strOf(raw.browserPath, '', 400),
      shareBias: ['stingy', 'normal', 'proactive'].includes(raw.shareBias) ? raw.shareBias : 'proactive',
      ownerDm: boolOf(raw.ownerDm, true),
      dmPollMinutes: intOf(raw.dmPollMinutes, 3, 1, 240),
      shareTo: ['douyin', 'qq', 'both'].includes(raw.shareTo) ? raw.shareTo : 'douyin',
      owner,
      caps,
      gate,
    },
    /** 模块自己的两个设置（面板「怎么刷」） */
    shareDmText: boolOf(raw.shareDmText, false),
    shareDmTextChance: intOf(raw.shareDmTextChance, 60, 0, 100) / 100,
    shareDmTextRetry: boolOf(raw.shareDmTextRetry, false),
    commentReply: boolOf(raw.commentReply, false),
    commentReplyPollMinutes: intOf(raw.commentReplyPollMinutes, 5, 1, 60),
  };
}

/** 面板热读后重建配置：只覆盖被 apply 改过的字段对应的嵌套值。 */
export function buildConfig(values = {}, { owner = null } = {}) {
  const env = { ROOST_EXT_CONFIG: JSON.stringify(values) };
  if (owner) env.ROOST_DOUYIN_OWNER = JSON.stringify(owner);
  return readConfig(env);
}

