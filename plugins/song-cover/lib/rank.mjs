/**
 * 挑歌排序（S07 新增）
 * ====================
 * 照 aurabot `studio/vocal/audio.ts:23-29`（MIT）迁移 rankCandidates：
 * 非伴奏类查询时把名称/别名里像伴奏/纯音乐/乐器的版本排到最后，其余保持相对顺序；
 * 查询本身带「伴奏/纯音乐/instrumental」等词时不打乱（用户就是要伴奏版）。
 */
const INSTRUMENTAL =
  /纯音乐|伴奏|钢琴|吉他|八音盒|音乐盒|古筝|琵琶|二胡|笛子|葫芦丝|小提琴|大提琴|口琴|萨克斯|instrumental|off ?vocal|karaoke|\binst\b|\bbgm\b|music box|piano/i;

export function rankCandidates(list, query = '') {
  const arr = Array.isArray(list) ? list : [];
  const want = INSTRUMENTAL.test(String(query || ''));
  const bad = (s) => !want && INSTRUMENTAL.test(`${(s && s.name) || ''} ${(s && s.alias) || ''}`);
  return [...arr.filter((s) => !bad(s)), ...arr.filter(bad)];
}
