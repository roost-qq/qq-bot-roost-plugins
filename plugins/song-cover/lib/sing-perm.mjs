/**
 * S34：/sing 点歌权限判定
 * ========================
 * 对照 aurabot「限制点歌权限」：翻唱需要二级及以上；开启限制后仅限四级及以上或单独授权的用户。
 * 框架等级数字越小越高（qq-bot-roost `lib/levels.ts`）：
 *   0 主人 / 1 管理员 / 2 群管 / 3 助手 / ≥4 普通成员（9999 无权限）。
 * 映射：
 *   - 助手及以上（level ≤ 3）≈ aurabot 二级及以上；
 *   - 主人、管理员（level ≤ 1）≈ aurabot 四级及以上；
 *   - 「单独授权」= 在框架权限表里把该用户设到对应等级（或宿主「聊天命令」权限覆盖放行）。
 * 查不到档位 / 等级非法一律拒绝（fail-closed）。
 */
import { resolveSender } from './sender-role.mjs';

export const SING_DENY_OWNER_ONLY = '当前设置仅限主人或管理员点歌；需要开通请联系主人检查权限。';
export const SING_DENY_LEVEL = '翻唱需要助手及以上权限，请联系主人检查权限。';
export const SING_DENY_UNKNOWN = '暂时查不到你的权限等级，请稍后再试或联系主人检查权限。';

/** 取 who 的合法等级；查不到 / 非法返回 null。 */
function levelOf(who) {
  if (!who) return null;
  if (who.ok !== true) return null;
  const raw = who.level;
  if (raw === null) return null;
  if (raw === undefined) return null;
  if (raw === '') return null;
  const level = Number(raw);
  if (!Number.isFinite(level)) return null;
  if (level < 0) return null;
  return level;
}

/**
 * @param {{ ownerOnly: boolean, who: { ok: boolean, level?: number } }} opts
 * @returns {{ ok: boolean, reply?: string }}
 */
export function singAllowed({ ownerOnly, who }) {
  const level = levelOf(who);
  if (level === null) return { ok: false, reply: SING_DENY_UNKNOWN };
  if (level <= 1) return { ok: true };
  if (!ownerOnly) return level <= 3 ? { ok: true } : { ok: false, reply: SING_DENY_LEVEL };
  return { ok: false, reply: SING_DENY_OWNER_ONLY };
}

/**
 * 命令入口用的权限门：查发送者等级（宿主 roost.call → roles.resolve）再按 ownerOnly 判定。
 * 查询失败只写日志并按 fail-closed 拒绝，不抛错。
 * @param {{ ownerOnly: boolean, apiUrl: string, token: string, msg: any, fetchImpl?: Function, log?: Function }} opts
 * @returns {Promise<{ ok: boolean, reply?: string }>}
 */
export async function gateSing({ ownerOnly, apiUrl, token, msg, fetchImpl, log = () => {} }) {
  const who = await resolveSender({ apiUrl, token, msg, fetchImpl });
  if (!who.ok) log(`点歌权限查询失败：${who.why || '未知原因'}`);
  return singAllowed({ ownerOnly, who });
}
