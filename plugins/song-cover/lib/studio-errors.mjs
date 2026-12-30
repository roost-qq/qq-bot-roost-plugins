/**
 * S32：翻唱错误解释（对齐 aurabot `studio/vocal/audio.ts` 的 explainSongError）。
 * 已知模式翻成中文人话；未知错误保留脱敏后的原文（不再统一糊成「换声没有完成」），
 * 同时给聊天失败提示一个简短的 failureReason。
 */

/** 脱敏：去掉盘符绝对路径与 UNC 路径，压空白并截断。 */
export function cleanDetail(msg, max = 300) {
  return String(msg || '')
    .replace(/[A-Za-z]:\\[^\s'"<>|]+/g, '<路径>')
    .replace(/\\\\[^\s'"<>|]+/g, '<路径>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const RULES = [
  [/spawn\s+\S*audio-separator\S*\s+ENOENT|ENOENT[^\n]*audio-separator/i, '找不到人声分离程序（audio-separator）：请点「一键安装」补齐，或检查环境根目录是否正确'],
  [/size mismatch|unexpected key|Missing key|state_dict|KeyError/i, '模型不兼容：可能把 so-vits-svc 之类训练的模型喂给了 RVC，请换用 RVC 格式的 .pth 模型'],
  [/CUDA out of memory|OutOfMemoryError|not enough memory|out of memory/i, '显卡显存不够，请先关闭占用显存的程序（游戏、其它 AI）后再试'],
  [/No module named|ModuleNotFoundError|环境不完整/i, '翻唱环境缺件，请在面板点「检查环境」后重新安装'],
  [/Permission denied|Errno 13|EACCES|EPERM|EBUSY/i, '有模型文件读不了，多半是杀毒软件正在扫描或拦截；请把翻唱目录加入信任区后重试，仍不行就重新下载该文件'],
  [/没有人声|都没有人声|no vocal/i, '这段音频没有检测到人声，请换一个片段或换一版歌曲'],
  [/会员|版权|copyright|付费/i, '该歌曲版本受版权或会员限制，暂时下载不了，请换一个版本或检查音乐账号设置'],
  [/timeout|timed? out|超时|处理时间太长/i, '这次处理超时了，请缩短片段后再试'],
];

/** 原始报错 → 中文人话；未知返回脱敏后的原文（不是「换声没有完成」）。 */
export function explainError(msg) {
  const m = String(msg || '');
  for (const [re, text] of RULES) if (re.test(m)) return text;
  return cleanDetail(m) || '翻唱没完成，请查看任务日志';
}

/** 给聊天失败提示的简短原因（对齐 aurabot songFailureReason）：未知错误不外泄技术原文。 */
export function failureReason(error) {
  const m = String((error && error.message) || error || '');
  const human = explainError(m);
  if (human !== cleanDetail(m)) return human;
  return '这次翻唱没完成，详细原因请查看翻唱面板的任务记录。';
}
