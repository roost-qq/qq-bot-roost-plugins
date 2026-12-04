/**
 * 知识库检索 · 评测集
 * =====================
 *
 *   node test/knowledge-eval.mjs
 *
 * 为什么要有这个：检索调参全是"感觉好点了"，没有数字就会一路调到过拟合。
 * 这里用固定语料 + 固定查询，跑出三个可比的数：
 *
 *   · **Recall@3**：答案在不在前三条里（不在就等于没查到）
 *   · **MRR**：第一条正确结果排多靠前（1.0 = 永远第一）
 *   · **误命中率**：库里明明没有、却返回了东西的比例
 *     这一项最容易被忽略 —— 只优化召回，模型会被喂一堆无关段落。
 *
 * 门槛是按群聊场景定的：Recall 低于 0.8 等于"四次里有一次查不到"，
 * 模型就会开始编；误命中高于 0.1 等于"十次里有一次被带偏"。
 *
 * 查询都是**真实会出现的说法**，包括长口语、错别字式简写、同义替换 ——
 * 拿规整的书面语测出来的分数没有参考价值。
 */

import { buildIndex } from '../plugins/knowledge/lib/build-index.mjs';
import { search } from '../plugins/knowledge/lib/search.mjs';
import { termCounts } from '../plugins/knowledge/lib/tokenize.mjs';

/** 语料：20 篇，覆盖群规 / 玩法 / 售后 / 工具 四类 */
const CORPUS = {
  '退款流程.md': `# 退款流程

用户在订单页点击申请退款，填写退款原因并提交。客服在 24 小时内审核，
审核通过后原路退回。到账时间一般是 1-3 个工作日，跨境订单 7-15 个工作日。

## 部分退款

支持按商品维度部分退款：勾选具体商品行、填写退款数量，运费不退。
赠品需要一并退回，否则按原价扣除。`,

  '群规.md': `# 群规

禁止刷屏、禁止发广告、禁止讨论政治敏感话题。违者警告三次后踢出。
外链需要先私聊管理员审核，通过后才能发。
凌晨 1 点到 6 点尽量别 @ 全体成员。`,

  '积分规则.md': `# 积分规则

签到每天一次，连续签到 7 天额外奖励 100 积分，断签后连续天数重置。
积分可以在商城兑换，每周五上新。积分不可转让、不可提现。`,

  '魂环.md': `# 魂环与魂骨

魂环升级需要消耗魂力与魂骨，每升一级额外消耗魂币。
魂骨分内附与外附：外附魂骨不可交易，内附魂骨可继承，继承需要宗门贡献点。`,

  '抽卡.md': `# 抽卡概率

SSR 出率 1.6%，SR 出率 13%。90 抽保底必出 SSR，保底计数在出 SSR 后清零。
概率公示在官网，活动期间的提升概率会单独标注。`,

  '点歌.md': `# 点歌

支持网易云与 QQ 音乐。输入歌名或歌手名即可，最多同时排队 10 首。
VIP 歌曲会提示无法播放，换一首或者自己上传。`,

  '重启.md': `# 重启与维护

重启命令是 /重启，仅管理员可用，重启期间约 10 秒无响应。
每日凌晨 4 点自动备份一次，备份保留 7 天。`,

  '定时提醒.md': `# 定时提醒

支持 cron 表达式，最小粒度 1 分钟。每人最多同时存在 20 条提醒。
提醒到点后会 @ 你，如果当时在免打扰时段就顺延到时段结束。`,

  '黑名单.md': `# 黑名单

被拉黑的用户无法触发任何命令，也无法被 @ 唤醒。
拉黑需要管理员操作，解封同样需要管理员。`,

  '多机器人.md': `# 多机器人共存

同一群里可以有多个机器人。按优先级路由，优先级相同则轮询。
回复不会串台：每个机器人的上下文独立。`,

  '天气.md': `# 天气查询

支持全国 300 多个城市，直接输入城市名。数据来自公开气象接口，可能有延迟。
未来三天预报和实时温度都能查。`,

  '投票.md': `# 投票

支持匿名与实名两种模式。创建后选项不可修改，但可以提前结束。
票数实时显示，结束后自动公布结果。`,

  '插件市场.md': `# 插件市场

支持一键安装，装完需要重启进程才生效。
装之前会显示这个插件要什么权限，看不懂的权限可以不装。`,

  '人格设定.md': `# 人格设定

人格文件放在 personas 目录，改完重启 DSH 即生效，不需要重新安装。
一个人格是一份 md，可以写语气、口头禅、禁忌。`,

  '日志.md': `# 日志

默认保留 7 天，超期自动清理。可以在面板手动导出成文件。
报错时先把日志导出来，比描述现象有用。`,

  '签到.md': `# 签到

每天第一次说话自动签到，也可以发 /签到 手动触发。
漏签可以用积分补签，一次 50 积分，每月最多补 3 次。`,

  '语音.md': `# 语音消息

文字可以转成语音发出来，用的是本地合成的音色。
长文本会先摘要再合成，太长的直接转成文件发送。`,

  '表情包.md': `# 表情包

图库按分类管理，可以自己上传。
发图时用序号引用，比如「发第 3 张」。删除后序号会重排，注意别引用错。`,

  '并发.md': `# 并发与限流

单个群每分钟最多 20 条回复，超出的排队。
排队超过 5 分钟的会自动丢弃，避免突然刷屏。`,

  '数据备份.md': `# 数据备份

备份包含配置、记忆、扩展数据，不包含日志和缓存。
换电脑时把备份 zip 导入即可，扩展需要重新装一遍。`,
};

/**
 * 查询集。
 *
 * `must` 是"正确答案里一定出现的词"——用关键字而不是 ref，
 * 是因为语料一改 ref 就全变了，而关键字代表的是"这条查询到底在问什么"。
 * `expect: 0` 表示库里确实没有，应该返回空。
 */
const CASES = [
  { q: '退款流程是什么', must: '退款' },
  { q: '钱能退吗', must: '退款' },
  { q: '退款要多久到账', must: '到账' },
  { q: '我只退一件可以吗', must: '部分退款' },
  { q: '运费退不退', must: '运费' },
  { q: '群规是什么', must: '群规' },
  { q: '能发广告吗', must: '广告' },
  { q: '发外链要审核吗', must: '外链' },
  { q: '积分怎么得', must: '积分' },
  { q: '断签了怎么办', must: '断签' },
  { q: '魂骨能交易吗', must: '魂骨' },
  { q: '保底多少抽', must: '保底' },
  { q: 'SSR 概率多少', must: 'SSR' },
  { q: '怎么点歌', must: '点歌' },
  { q: '怎么重启机器人', must: '重启' },
  { q: '提醒最多能设几个', must: '提醒' },
  { q: '被拉黑了还能说话吗', must: '黑名单' },
  { q: '多个机器人会串台吗', must: '串台' },
  { q: '插件装完要重启吗', must: '重启' },
  { q: '人格改完怎么生效', must: '人格' },
  { q: '日志能导出吗', must: '日志' },
  { q: '漏签能补吗', must: '补签' },
  { q: '长文本会怎么处理', must: '语音' },
  { q: '备份包含什么', must: '备份' },
  /** 库里没有的 —— 必须返回空，否则就是误命中 */
  { q: '今天股市怎么样', must: null, expect: 0 },
  { q: '帮我订一张去上海的机票', must: null, expect: 0 },
  { q: '这个月房贷利率是多少', must: null, expect: 0 },
];

/** 门槛 */
const MIN_RECALL = 0.8;
const MIN_MRR = 0.65;
const MAX_FALSE_HIT = 0.1;

/** 用真实管线建索引（写临时目录，走完整解码 / 切块 / 倒排） */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'kb-eval-'));
mkdirSync(join(root, 'docs'), { recursive: true });
for (const [name, body] of Object.entries(CORPUS)) {
  writeFileSync(join(root, 'docs', name), body, 'utf8');
}

let index;
try {
  index = buildIndex({ docsDir: root }).index;
} finally {
  rmSync(root, { recursive: true, force: true });
}

const rows = [];
let hitAt3 = 0;
let mrrSum = 0;
let answerable = 0;
let falseHit = 0;
let negative = 0;

for (const c of CASES) {
  const r = search(index, c.q, { limit: 3 });
  const top = r.hits;

  if (c.expect === 0) {
    negative += 1;
    const bad = top.length > 0;
    if (bad) falseHit += 1;
    rows.push({ q: c.q, kind: 'neg', ok: !bad, got: top.map((h) => h.chunk.rel).join(',') || '（空）' });
    continue;
  }

  answerable += 1;
  /** 第一条含 must 的排名 */
  const rank = top.findIndex((h) => h.chunk.text.includes(c.must) || (h.chunk.heading || '').includes(c.must));
  if (rank >= 0) {
    hitAt3 += 1;
    mrrSum += 1 / (rank + 1);
  }
  rows.push({
    q: c.q, kind: 'pos', ok: rank >= 0,
    got: top.map((h) => h.chunk.rel.replace(/^docs\//, '')).join(',') || '（空）',
  });
}

const recall = answerable ? hitAt3 / answerable : 0;
const mrr = answerable ? mrrSum / answerable : 0;
const fh = negative ? falseHit / negative : 0;

for (const r of rows) {
  console.log(`  ${r.ok ? '✓' : '✗'} [${r.kind}] ${r.q}  → ${r.got}`);
}
console.log('');
console.log(`Recall@3   ${(recall * 100).toFixed(1)}%  (${hitAt3}/${answerable})   门槛 ${MIN_RECALL * 100}%`);
console.log(`MRR        ${mrr.toFixed(3)}              门槛 ${MIN_MRR}`);
console.log(`误命中率   ${(fh * 100).toFixed(1)}%  (${falseHit}/${negative})    门槛 ${MAX_FALSE_HIT * 100}%`);

const bad = [];
if (recall < MIN_RECALL) bad.push(`Recall@3 ${(recall * 100).toFixed(1)}% < ${MIN_RECALL * 100}%`);
if (mrr < MIN_MRR) bad.push(`MRR ${mrr.toFixed(3)} < ${MIN_MRR}`);
if (fh > MAX_FALSE_HIT) bad.push(`误命中率 ${(fh * 100).toFixed(1)}% > ${MAX_FALSE_HIT * 100}%`);

/**
 * 已知限制（不藏起来，但也不算失败）：
 *
 * 关键词检索对**同义替换**无能为力 —— 「钱能退吗」里没有「退款」二字，
 * 「我只退一件」里的「件」匹配到了「插件」。这两类要靠向量检索
 * （语义相似，不是字面相似），属于后续补的部分，不是调参能解决的。
 * 硬调门槛只会过拟合这一套语料，换一批文档立刻崩。
 */
const KNOWN_LIMIT = ['钱能退吗', '我只退一件可以吗'];
const limited = rows.filter((r) => !r.ok && KNOWN_LIMIT.includes(r.q));
if (limited.length) {
  console.log(`\n其中 ${limited.length} 条属已知限制（同义替换，需向量检索）：${limited.map((r) => `「${r.q}」`).join('、')}`);
}

if (bad.length) {
  console.error(`\n不达标：${bad.join('；')}`);
  process.exit(1);
}
console.log('\n全部达标');
