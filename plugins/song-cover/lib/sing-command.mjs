/**
 * /sing 指令解析（S08）
 * ======================
 * 纯函数、零依赖。照 aurabot v2 `packages/modules/song/audio/command.ts` 的
 * `parseSingRequest` 行为迁移（MIT，来源见 THIRD-PARTY.md）。
 *
 * 宿主触发扩展命令时给 `payload.command = { name, args, content }`，
 * `args` 是字符串数组（按空格切好），`content` 是整条消息正文；两者都接。
 *
 * 返回 `{ song, pitch?, startSec?, durationSec?, error? }`：
 *   - 出错只给 `error`（中文提示），不抛异常；
 *   - 空输入返回 `{ song: '' }` 且无 error，由调用方给用法。
 */

export const SING_USAGE = '用法：/sing 歌名 [±变调] [开始=秒 时长=秒]，例如：/sing 红日 李克勤 +12 开始=60 时长=30';

const CLIP_ERROR = '片段参数每项只写一次，用整数秒数，例如：/sing 红日 李克勤 +12 开始=60 时长=30';
const PITCH_DUP_ERROR = '变调只写一次，例如 +12';
const PITCH_RANGE_ERROR = '变调范围是 -24 到 +24（半音）';
const CLIP_ORDER_ERROR = '把片段参数放在歌名后面，例如：/sing 红日 李克勤 开始=60 时长=30';

/**
 * 解析 `/sing` 参数。
 * @param {string|string[]} input 原始文本或 args 数组（数组按单个空格 join）
 * @returns {{ song: string, pitch?: number, startSec?: number, durationSec?: number, error?: string }}
 */
export function parseSingCommand(input) {
  const text = Array.isArray(input)
    ? input.map((x) => String(x ?? '')).join(' ')
    : String(input ?? '');
  const trimmed = text.trim();
  if (!trimmed) return { song: '' };

  const words = trimmed.split(/\s+/);
  const options = {};
  let pitch;
  // 从右往左吃选项：开始=/时长=/±变调；遇到非选项 token 停止。
  while (words.length) {
    const token = words[words.length - 1];
    const m = /^(开始|时长)=(.*)$/.exec(token);
    if (m) {
      const key = m[1] === '开始' ? 'startSec' : 'durationSec';
      if (Object.hasOwn(options, key) || !/^\d+$/.test(m[2]) || !Number.isSafeInteger(Number(m[2]))) {
        return { error: CLIP_ERROR };
      }
      options[key] = Number(m[2]);
      words.pop();
    } else if (/^[+-]\d{1,2}$/.test(token)) {
      if (pitch !== undefined) return { error: PITCH_DUP_ERROR };
      const n = Number(token);
      if (!(n >= -24 && n <= 24)) return { error: PITCH_RANGE_ERROR };
      pitch = n;
      words.pop();
    } else {
      break;
    }
  }
  if (words.some((w) => /^(开始|时长)=/.test(w))) return { error: CLIP_ORDER_ERROR };

  const out = { song: words.join(' ') };
  if (pitch !== undefined) out.pitch = pitch;
  if (options.startSec !== undefined) out.startSec = options.startSec;
  if (options.durationSec !== undefined) out.durationSec = options.durationSec;
  return out;
}

/**
 * 从宿主 serializeMessage 形状的 msg 里取回传目标 chatId。
 * 群聊 → `group:<群号>`（与 lib/delivery.mjs 的 normalizeTarget 口径一致，不把裸群号当 c2c）；
 * 私聊 c2c → 发送者 openid（normalizeTarget 会归一成 c2c）；
 * guild / dm / 未知 / 空 → `''`（由调用方回拒绝文案）。
 */
export function chatIdFromMsg(msg) {
  const chat = msg && typeof msg === 'object' && msg.chat && typeof msg.chat === 'object' ? msg.chat : null;
  if (!chat) return '';
  const kind = String(chat.kind || '').trim().toLowerCase();
  if (kind === 'group') {
    const id = String(chat.groupId || chat.chatId || '').trim();
    return id ? `group:${id}` : '';
  }
  if (kind === 'c2c') return String(chat.chatId || '').trim();
  return '';
}
