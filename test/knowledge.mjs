/**
 * 知识库扩展 · 索引层测试
 * ========================
 *
 * 只测**纯函数**（解码 / 切块 / 元数据清洗 / 建索引），不起宿主、不联网。
 *
 *   node test/knowledge.mjs
 *
 * 重点盯三件在真实语料上出过问题的事：
 *   1. **切点**：超长段落必须切在句号上，不能把一句话劈成两半（劈开后那个
 *      短语的 tf 摊到两块里，哪块都拿不到满分）；
 *   2. **标题链**：`# A` + `## B` 必须解析成 `A › B`，不能变成 `A › A › B`
 *      （QQagent 的实现里 `crumbs.slice(0, level-1)` 就踩过这个坑）；
 *   3. **增量**：改一个文件只重算那一个，其余复用（读盘 + 解码 + 切块才是大头）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { decodeText, decodeFile, looksBinary } from '../plugins/knowledge/lib/decode.mjs';
import { splitBySeparators, splitSections, splitDocument, CHILD_SIZE } from '../plugins/knowledge/lib/chunk.mjs';
import { stripMeta, isMetaOnly, mergeMetaSections } from '../plugins/knowledge/lib/meta.mjs';
import { buildIndex, walkFiles, htmlToText, TEXT_EXT } from '../plugins/knowledge/lib/build-index.mjs';
import { rankKeyword, MIN_COVER, COVER_CAP } from '../plugins/knowledge/lib/rank.mjs';
import { limitPerParent, mmrSelect, diversify } from '../plugins/knowledge/lib/fuse.mjs';
import { search, readRef } from '../plugins/knowledge/lib/search.mjs';
import { renderHits, renderIndexBlock, excerptAround, headingLabel, INDEX_MAX_CHARS } from '../plugins/knowledge/lib/render.mjs';
import { termCounts } from '../plugins/knowledge/lib/tokenize.mjs';
import { extractPdf, extractDocx, EXTRACT_EXT } from '../plugins/knowledge/lib/extract.mjs';
import { prepareExtracts, readCachedText } from '../plugins/knowledge/lib/prepare.mjs';
import { buildVectors, loadVectors, saveVectors, knn, rrf } from '../plugins/knowledge/lib/vector.mjs';
import { searchAsync } from '../plugins/knowledge/lib/search.mjs';

const results = [];
async function test(name, fn) {
  try {
    const r = await fn();
    results.push({ name, ok: r !== 'skip', skip: r === 'skip' });
  } catch (e) {
    results.push({ name, ok: false, err: e });
  }
}

/* ───────────────────────────── 解码 ───────────────────────────── */

await test('UTF-8 正常读，编码标 utf-8', () => {
  const r = decodeText(Buffer.from('退款流程说明', 'utf8'));
  assert.equal(r.text, '退款流程说明');
  assert.equal(r.encoding, 'utf-8');
  assert.equal(r.warning, '');
});

await test('UTF-8 BOM 被剥掉，不留 U+FEFF', () => {
  const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('标题', 'utf8')]);
  const r = decodeText(buf);
  assert.equal(r.text, '标题');
  assert.equal(r.text.charCodeAt(0), 0x6807, '开头不该是 U+FEFF');
});

await test('GBK 中文能读出来（Windows 上的 txt 大多是 GBK）', () => {
  /** "中文" 的 GBK 字节 */
  const buf = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  const r = decodeText(buf);
  assert.equal(r.text, '中文');
  assert.equal(r.encoding, 'gb18030', '要标成 gb18030，面板上才看得出这个文件不是 UTF-8');
});

await test('二进制（含 NUL）被拒，不当文本硬解', () => {
  const buf = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x41]);
  assert.equal(looksBinary(buf), true);
  assert.equal(decodeFile(buf).ok, false);
});

/* ─────────────────────────── 分隔符链 ─────────────────────────── */

await test('超长段落切在句号上，不切在句子中间', () => {
  const sentence = '这是一句用来测试切点的话，长度刚好够撑满一块。';
  const text = sentence.repeat(30); // 约 660 字，必须被切
  const pieces = splitBySeparators(text, 200, 0);
  assert.ok(pieces.length > 1, '应该被切成多块');
  for (const p of pieces) {
    assert.ok(p.endsWith('。'), `块尾应该是句号，实际「…${p.slice(-8)}」`);
  }
});

await test('英文长段落按 . 切，不按空格切碎', () => {
  const text = 'This is a sentence for testing the splitter. '.repeat(12);
  const pieces = splitBySeparators(text, 200, 0);
  assert.ok(pieces.length > 1);
  for (const p of pieces.slice(0, -1)) {
    assert.ok(/\.\s*$/.test(p), `块尾应该是句点，实际「…${p.slice(-12)}」`);
  }
});

await test('完全没有标点的长串：逐字硬切，不死循环', () => {
  const text = 'a'.repeat(1000);
  const pieces = splitBySeparators(text, 300, 0);
  assert.ok(pieces.length >= 3);
  assert.equal(pieces.join('').length, 1000, '硬切不该丢字');
});

/* ─────────────────────────── 标题层级 ─────────────────────────── */

await test('标题链正确：`# A` + `## B` → A › B', () => {
  const secs = splitSections('# 项目术语表\n\n总述。\n\n## 摸鱼模式\n\n低功耗。\n');
  assert.equal(secs.length, 2);
  assert.equal(secs[0].headingPath, '项目术语表');
  assert.equal(secs[1].headingPath, '项目术语表 › 摸鱼模式', '不能变成「项目术语表 › 项目术语表 › 摸鱼模式」');
});

await test('同级标题不会串上一层：两个 `##` 各自干净', () => {
  /** `# 根` 下面没有正文，所以它自己不产出一节（只有 `## 甲` / `## 乙` 有正文） */
  const secs = splitSections('# 根\n\n## 甲\n\n内容甲。\n\n## 乙\n\n内容乙。\n');
  const paths = secs.map((s) => s.headingPath);
  assert.deepEqual(paths, ['根 › 甲', '根 › 乙']);
});

await test('三级标题回到一级后，链上不残留旧的二级', () => {
  const secs = splitSections('# 一\n\n## 一甲\n\n### 一甲一\n\n正文。\n\n## 一乙\n\n正文二。\n');
  const paths = secs.map((s) => s.headingPath);
  assert.deepEqual(paths, ['一 › 一甲 › 一甲一', '一 › 一乙']);
});

await test('没有标题的文档：整篇作为一节', () => {
  const secs = splitSections('第一段。\n\n第二段。\n');
  assert.equal(secs.length, 1);
  assert.equal(secs[0].heading, '');
});

/* ─────────────────────────── 父子分段 ─────────────────────────── */

await test('父子关系：每个子块都指向存在的父块', () => {
  const long = '退款要走原路退回，一到三个工作日到账。'.repeat(60); // 约 1200 字
  const r = splitDocument(`# 退款\n\n${long}\n`, { rel: 'a.md', fileTitle: 'a' });
  assert.ok(r.parents.length >= 1);
  assert.ok(r.children.length >= r.parents.length, '子块数应不少于父块数');
  const pids = new Set(r.parents.map((p) => p.id));
  for (const c of r.children) {
    assert.ok(pids.has(c.parentId), `子块 ${c.id} 的父块 ${c.parentId} 不存在`);
  }
});

await test('父块不超上限，子块不超目标长度', () => {
  const long = '这是一句话，用来把段落撑长。'.repeat(200); // 约 2800 字
  const r = splitDocument(long, { rel: 'a.md' });
  for (const p of r.parents) {
    assert.ok(p.text.length <= 1500 + 60, `父块 ${p.id} 长度 ${p.text.length} 超上限`);
  }
  for (const c of r.children) {
    assert.ok(c.text.length <= CHILD_SIZE + 60, `子块 ${c.id} 长度 ${c.text.length} 超目标`);
  }
});

await test('太短的小节被丢掉并计数（`> 来源：x` 不该单独成块）', () => {
  /** 独立小节的正文只有「嗯。」→ 丢 */
  const r = splitDocument('# A\n\n嗯。\n\n# B\n\n正常长度的正文内容在这里。\n', { rel: 'a.md' });
  assert.equal(r.dropped, 1, '「嗯。」那一节应该被丢');
  assert.equal(r.parents.length, 1);
  assert.match(r.parents[0].text, /正常长度/);
  assert.ok(r.parents.every((p) => p.text.replace(/\s+/g, '').length >= 8));
});

await test('同一父块里的短句不该被丢（它和正文是一体的）', () => {
  const r = splitDocument('# A\n\n嗯。\n\n正常长度的一段正文内容在这里。\n', { rel: 'a.md' });
  assert.equal(r.dropped, 0, '同一节里的短句是正文的一部分，不是噪音');
  assert.equal(r.parents.length, 1);
  assert.match(r.parents[0].text, /嗯。/);
});

/* ─────────────────────── 元数据清洗 ─────────────────────── */

await test('isMetaOnly 认得出纯元数据段', () => {
  assert.equal(isMetaOnly('> 来源：官网\n> 记于 2026-12-04'), true);
  assert.equal(isMetaOnly('> 来源：官网\n正文在这里'), false);
});

await test('stripMeta 剔掉元数据行，保留正文', () => {
  const s = stripMeta('退款走原路退回。\n\n> 来源：帮助中心\n> 标签：退款\n');
  assert.equal(s, '退款走原路退回。');
});

await test('纯元数据段被并回上一段（不自己成段）', () => {
  const secs = [
    { heading: 'A', headingPath: 'A', body: '正文内容。' },
    { heading: '', headingPath: '', body: '> 来源：官网\n> 记于 2026-12-04' },
  ];
  const merged = mergeMetaSections(secs);
  assert.equal(merged.length, 1, '元数据段应该被合并掉');
  assert.match(merged[0].body, /正文内容。/);
  assert.match(merged[0].body, /> 来源：官网/, '原文要保留，read 时还要给用户看');
});

/* ─────────────────────────── 建索引 ─────────────────────────── */

function tmpDocs(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-idx-'));
  /** 总是建 `docs/`：调用方常常自己往里塞文件，不建会 ENOENT */
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return root;
}

await test('首次建索引：文件数 / 块数 / 跳过都对', () => {
  const root = tmpDocs({
    'a.md': '# 退款\n\n退款要走原路退回，一到三个工作日到账。\n',
    'sub/b.txt': '群规：禁止刷屏。\n\n禁止发广告。\n',
    'skip.bin': 'x\0y',
  });
  try {
    const { index, stats } = buildIndex({ docsDir: root });
    assert.equal(stats.rebuilt, 2);
    assert.ok(stats.chunks >= 2, '至少两个子块');
    assert.ok(index.skipped.some((s) => s.rel === 'skip.bin'), '.bin 应该被跳过');
    assert.ok(index.postings['退款'], '倒排里应有「退款」');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

await test('增量：改一个文件只重算它，其余复用', async () => {
  const root = tmpDocs({
    'a.md': '# 甲\n\n第一份文档的正文内容。\n',
    'b.md': '# 乙\n\n第二份文档的正文内容。\n',
  });
  try {
    const first = buildIndex({ docsDir: root });
    assert.equal(first.stats.rebuilt, 2);
    assert.equal(first.stats.reused, 0);

    /** 只改 a.md。等 5ms：文件系统的 mtime 精度有限，同一毫秒内的写入可能分不出来 */
    await new Promise((r) => setTimeout(r, 5));
    fs.writeFileSync(path.join(root, 'a.md'), '# 甲\n\n改过的正文内容在这里。\n', 'utf8');
    const second = buildIndex({ docsDir: root, prev: first.index });
    assert.equal(second.stats.reused, 1, 'b.md 应该被复用');
    assert.equal(second.stats.rebuilt, 1, '只有 a.md 重算');

    const aChunk = second.index.chunks.find((c) => c.rel === 'a.md' && c.kind === 'child');
    assert.match(aChunk.text, /改过的正文/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

await test('删掉的文件不会残留在索引里', () => {
  const root = tmpDocs({
    'a.md': '# 甲\n\n第一份。\n',
    'b.md': '# 乙\n\n第二份。\n',
  });
  try {
    const first = buildIndex({ docsDir: root });
    fs.rmSync(path.join(root, 'b.md'));
    const second = buildIndex({ docsDir: root, prev: first.index });
    assert.equal(second.stats.removed, 1);
    assert.equal(second.index.docs.some((d) => d.rel === 'b.md'), false);
    assert.equal(second.index.chunks.some((c) => c.rel === 'b.md'), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

await test('空文件也记签名：第二次不会重复尝试', () => {
  const root = tmpDocs({ 'empty.txt': '' });
  try {
    const first = buildIndex({ docsDir: root });
    assert.ok(first.index.skipped.some((s) => s.rel === 'empty.txt' && s.reason === '空文件'));
    const second = buildIndex({ docsDir: root, prev: first.index });
    /** 第二次仍会在 skipped 里（因为 size=0 走的是"记签名"分支，不进 chunks） */
    assert.equal(second.index.docs.find((d) => d.rel === 'empty.txt')?.chunks, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

await test('walkFiles 跳过隐藏文件与 node_modules', () => {
  const root = tmpDocs({ 'a.md': 'x', '.hidden.md': 'x', 'node_modules/pkg/b.md': 'x', 'deep/c.md': 'x' });
  try {
    const rels = walkFiles(root).map((p) => path.relative(root, p).split(path.sep).join('/'));
    assert.deepEqual(rels.sort(), ['a.md', 'deep/c.md']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

await test('HTML 剥标签只留正文', () => {
  const html = '<html><head><style>a{}</style></head><body><h1>标题</h1><p>正文内容</p><script>evil()</script></body></html>';
  const text = htmlToText(html);
  assert.match(text, /标题/);
  assert.match(text, /正文内容/);
  assert.equal(text.includes('evil'), false, '脚本要剥掉');
  assert.equal(text.includes('<'), false);
});


/* ─────────────────────────── 检索：打分 ─────────────────────────── */

/** 直接从文本数组造一份最小索引（跳过文件系统，专测打分逻辑） */
function makeIndex(texts) {
  const chunks = texts.map((t, i) => ({
    id: `d${i}#1.1`, parentId: `d${i}#1`, kind: 'child',
    rel: `d${i}.md`, heading: '', headingPath: '', text: t,
  }));
  const postings = {};
  let total = 0;
  for (const c of chunks) {
    const tf = termCounts(c.text);
    c.len = [...tf.values()].reduce((a, b) => a + b, 0) || 1;
    total += c.len;
    for (const [t, n] of tf) (postings[t] ??= []).push([c.id, n]);
  }
  return {
    version: 1, chunks, postings, totalChunks: chunks.length,
    avgLen: chunks.length ? total / chunks.length : 1,
    docs: chunks.map((c) => ({ rel: c.rel, title: c.rel, chunks: 1 })),
  };
}

/** 20 块语料：与方案里做门槛实测时用的是同一份 */
const CORPUS = [
  '退款流程：用户在订单页点击申请退款，填写原因，客服 24 小时内审核，审核通过后原路退回，到账时间 1-3 个工作日。',
  '魂环升级需要消耗魂力与魂骨，魂骨规则详见宗门手册第三章，每升一级需要额外魂币。',
  '魂骨规则：外附魂骨不可交易，内附魂骨可继承，继承需要消耗宗门贡献点。',
  '群规：禁止刷屏、禁止发广告、禁止讨论政治敏感话题，违者警告三次后踢出。',
  '摸鱼模式：发送 /摸鱼 可以让机器人进入低功耗状态，只回复 @ 消息。',
  '客服电话是 400-123-4567，工作时间 9:00-18:00，节假日休息。',
  '天气查询支持全国 300 多个城市，输入城市名即可，数据来自公开气象接口。',
  '签到每天一次，连续签到 7 天额外奖励 100 积分，断签重置。',
  '抽卡概率：SSR 1.6%，SR 13%，保底 90 抽必出 SSR，概率公示见官网。',
  '点歌功能支持网易云与 QQ 音乐，输入歌名或歌手即可，最多排队 10 首。',
  '本群禁止外链，需要分享请先私聊管理员审核。',
  '机器人重启命令是 /重启，仅管理员可用，重启期间约 10 秒无响应。',
  '积分商城每周五上新，兑换需要消耗积分，积分不可转让。',
  '投票功能支持匿名与实名两种模式，创建后不可修改选项。',
  '定时提醒支持 cron 表达式，最小粒度 1 分钟，最多同时存在 20 条。',
  '黑名单用户无法触发任何命令，也无法被 @ 唤醒。',
  '多机器人共存时按优先级路由，优先级相同则轮询。',
  '日志默认保留 7 天，超期自动清理，可在面板手动导出。',
  '插件市场支持一键安装，安装后需要重启进程才会生效。',
  '人格设定在 personas 目录，修改后重启 DSH 即生效，不需要重新安装。',
];
const IDX = makeIndex(CORPUS);

await test('短查询：命中正确的那一块，且排第一', () => {
  const r = rankKeyword(IDX, '退款流程', { limit: 3 });
  assert.ok(r.hits.length >= 1);
  assert.match(r.hits[0].chunk.text, /退款流程/);
});

await test('长口语查询不被误杀（分母封顶的核心价值）', () => {
  const r = rankKeyword(IDX, '我想问一下咱们公司现在最新的那个退款流程具体是怎么操作的', { limit: 3 });
  assert.ok(r.hits.length >= 1, '正确的那一块不该被门槛杀掉');
  assert.match(r.hits[0].chunk.text, /退款流程/);
});

await test('无关查询一条都不给（短查询不放水）', () => {
  for (const q of ['今天股市怎么样', '我想知道这个东西到底是怎么弄的', '帮我看看这个功能']) {
    const r = rankKeyword(IDX, q, { limit: 3 });
    assert.equal(r.hits.length, 0, `「${q}」不该命中任何块`);
  }
});

await test('封顶前后对比：长查询覆盖率从「杀」变成「过」', () => {
  const q = '那个我想问一下咱们公司现在最新的那个退款流程具体到底是怎么操作的呢请问一下';
  const capped = rankKeyword(IDX, q, { limit: 3, coverCap: COVER_CAP });
  const uncapped = rankKeyword(IDX, q, { limit: 3, coverCap: 1e9 });
  assert.ok(capped.hits.length >= 1, '封顶后应命中');
  assert.equal(uncapped.hits.length, 0, '不封顶时这一块会被线性稀释到门槛以下（这就是要修的问题）');
});

await test('标题命中给加成（字段加权）', () => {
  const idx = makeIndex(['完全无关的一段内容。', '这里提到了退款两个字但标题才是重点。']);
  idx.chunks[1].heading = '退款流程';
  idx.chunks[1].headingPath = '退款流程';
  const r = rankKeyword(idx, '退款', { limit: 2 });
  assert.equal(r.hits[0].chunk.id, idx.chunks[1].id, '标题含「退款」的块应排前');
});

await test('标题完整包含查询短语时，压过更短的块（BM25 长度归一的副作用）', () => {
  const idx = makeIndex([
    '支持按商品维度部分退款，需要勾选具体商品行并填写退款数量。',
    '用户在订单页点击申请退款，填写原因，客服审核后原路退回，到账时间一到三个工作日。',
  ]);
  idx.chunks[0].heading = '部分退款';
  idx.chunks[1].heading = '退款流程';
  const r = rankKeyword(idx, '退款流程', { limit: 2 });
  assert.equal(r.hits[0].chunk.id, idx.chunks[1].id, '标题就是「退款流程」的那块应排第一');
});

await test('短语加成：原样出现的排在前面', () => {
  const idx = makeIndex([
    '退款和流程分别出现在不同位置的句子，退款这件事很流程化。',
    '退款流程如下：点申请、填原因、等审核。',
  ]);
  const r = rankKeyword(idx, '退款流程', { limit: 2 });
  assert.match(r.hits[0].chunk.text, /退款流程如下/, '原样含「退款流程」的应该排第一');
});

/* ─────────────────────────── 检索：去冗余 ─────────────────────────── */

await test('同族限流：同一父块最多 2 席，且被限流的不丢弃', () => {
  const hits = [
    { chunk: { id: 'a#1.1', parentId: 'a#1' }, score: 10 },
    { chunk: { id: 'a#1.2', parentId: 'a#1' }, score: 9 },
    { chunk: { id: 'a#1.3', parentId: 'a#1' }, score: 8 },
    { chunk: { id: 'b#1.1', parentId: 'b#1' }, score: 7 },
  ];
  const out = limitPerParent(hits, 2);
  assert.equal(out.length, 4, '被限流的不能丢');
  assert.equal(out[0].chunk.id, 'a#1.1');
  assert.equal(out[1].chunk.id, 'a#1.2');
  assert.equal(out[3].chunk.id, 'a#1.3', '第 3 席属于同族，应排到末尾');
});

await test('MMR：完全重复的块不会连着占位', () => {
  /** 一字不差的两份（不同文件抄了同一段群规）—— 这是 MMR 要治的典型 */
  const same = '退款流程：点申请、填原因、等审核、原路退回。';
  const idx = makeIndex([same, same, '群规：禁止刷屏、禁止发广告。']);
  const hits = [
    { chunk: idx.chunks[0], score: 10 },
    { chunk: idx.chunks[1], score: 9.5 },
    { chunk: idx.chunks[2], score: 6 },
  ];
  const picked = mmrSelect(hits, { topN: 3, lambda: 0.3, index: idx });
  assert.equal(picked[0].chunk.id, idx.chunks[0].id);
  assert.equal(picked[1].chunk.id, idx.chunks[2].id, '第二席该给不重复的那块，而不是一字不差的那份');
});

await test('MMR：部分重复（相似度约 0.5）时仍以相关度优先 —— 这是 λ=0.3 的取舍', () => {
  /**
   * 记一笔设计边界：λ=0.3 只在「相似度 > 0.9」时才压得过 5% 的相关度差距。
   * 部分重复（比如多抄了一句，Jaccard 掉到 0.5）不会触发替换 ——
   * 想更激进就调大 λ，代价是高相关的块可能被挤掉。
   */
  const idx = makeIndex([
    '退款流程：点申请、填原因、等审核、原路退回。',
    '退款流程：点申请、填原因、等审核、原路退回。（换个文件抄了一遍）',
    '群规：禁止刷屏、禁止发广告。',
  ]);
  const hits = [
    { chunk: idx.chunks[0], score: 10 },
    { chunk: idx.chunks[1], score: 9.5 },
    { chunk: idx.chunks[2], score: 6 },
  ];
  const picked = mmrSelect(hits, { topN: 3, lambda: 0.3, index: idx });
  assert.equal(picked[1].chunk.id, idx.chunks[1].id, '相关度接近时按分数走，不强行替换');
});

await test('diversify 后条数不缩水', () => {
  const idx = makeIndex(['甲甲甲内容。', '乙乙乙内容。', '丙丙丙内容。']);
  const hits = idx.chunks.map((c, i) => ({ chunk: c, score: 10 - i }));
  const out = diversify(hits, { topN: 3, index: idx });
  assert.equal(out.length, 3);
});

/* ─────────────────────────── 检索：输出 ─────────────────────────── */

await test('search 返回 excerpt，且围绕命中词取而不是永远取开头', () => {
  const long = `${'前言铺垫内容。'.repeat(60)}退款流程在这里出现，后面还有很多别的内容。${'尾部内容。'.repeat(60)}`;
  const idx = makeIndex([long]);
  const r = search(idx, '退款流程', { limit: 1, snippetChars: 200 });
  assert.equal(r.hits.length, 1);
  assert.match(r.hits[0].excerpt, /退款流程/, '片段要包含命中词');
  assert.ok(r.hits[0].excerpt.length <= 210);
});

await test('readRef：传子块 id 返回父块正文', () => {
  const idx = {
    chunks: [
      { id: 'a#1', parentId: null, kind: 'parent', rel: 'a.md', headingPath: '退款', text: '父块完整正文，包含子块的内容以及更多上下文。' },
      { id: 'a#1.1', parentId: 'a#1', kind: 'child', rel: 'a.md', headingPath: '退款', text: '子块片段。' },
    ],
  };
  const r = readRef(idx, 'a#1.1');
  assert.equal(r.ok, true);
  assert.match(r.text, /父块完整正文/);
  assert.equal(r.parent.id, 'a#1');
});

await test('readRef：ref 不存在时给可读原因', () => {
  const r = readRef({ chunks: [] }, 'nope#1');
  assert.equal(r.ok, false);
  assert.match(r.reason, /没有/);
});

await test('空结果分支：明说「本地没有，可以放心联网」', () => {
  const text = renderHits([], { query: '今天股市', total: 20, matched: 0 });
  assert.match(text, /没查到/);
  assert.match(text, /本地没有/);
  assert.match(text, /联网搜/);
  assert.match(text, /不要因为查不到就编/);
});

await test('命中块：带出处 + 全名工具提示 + 不照搬原话', () => {
  const text = renderHits(
    [{ chunk: { id: 'docs/a.md#1.1', rel: 'docs/a.md', headingPath: '退款流程' }, excerpt: '片段内容', score: 1, cover: 1 }],
    { query: '退款', total: 20, matched: 1 },
  );
  assert.match(text, /docs\/a\.md#1\.1/, '要带出处');
  assert.match(text, /mcp__knowledge__read/, '工具名要写全');
  assert.match(text, /不要照搬/, '要有「别照搬原话」');
});

await test('命中块总长不超上限', () => {
  const many = Array.from({ length: 8 }, (_, i) => ({
    chunk: { id: `d${i}#1.1`, rel: `d${i}.md`, headingPath: `标题${i}` },
    excerpt: '很长的片段内容'.repeat(60),
    score: 10 - i, cover: 1,
  }));
  const text = renderHits(many, { query: 'q', total: 100, matched: 8 });
  assert.ok(text.length <= 1200 + 300, `总长 ${text.length} 超了`);
});

await test('目录块：不超上限，且带「还有 N 个没列出」', () => {
  const docs = Array.from({ length: 60 }, (_, i) => ({ rel: `d${i}.md`, title: `文档${i}`, chunks: 2 }));
  const text = renderIndexBlock({ docs, totalChunks: 120 }, { maxChars: INDEX_MAX_CHARS });
  assert.ok(text.length <= INDEX_MAX_CHARS + 80, `目录块 ${text.length} 超了`);
  assert.match(text, /还有 \d+ 个文件没列出来/);
  assert.match(text, /mcp__knowledge__search/, '目录里也要写全名');
});

await test('headingLabel：文件与小节同名时不复读', () => {
  const a = headingLabel({ rel: 'docs/HTTP 404 是什么.md', headingPath: 'HTTP 404 是什么' });
  assert.equal(a, 'HTTP 404 是什么');
  const b = headingLabel({ rel: 'docs/术语表.md', headingPath: '术语表 › 摸鱼模式' });
  assert.equal(b, '术语表 › 摸鱼模式');
});

await test('excerptAround：短文本原样返回，不加省略号', () => {
  assert.equal(excerptAround('短内容', ['短'], 100), '短内容');
});


/* ─────────────────────── PDF / DOCX（需要 deps）─────────────────────── */

/**
 * 这两个格式要靠宿主 `deps/` 里的 unpdf / mammoth，CI 环境没有。
 * 用 `KB_TEST_DEPS` 指向一个装好依赖的目录才跑，否则跳过 ——
 * 不跳过的话 CI 会红，而红的理由是"没装依赖"，不是代码有问题。
 */
const TEST_DEPS = process.env.KB_TEST_DEPS || '';

await test('PDF 提取（缺依赖时跳过）', async () => {
  if (!TEST_DEPS) return 'skip';
  /** 造一个最小 PDF：手工拼最简结构，只有一页一句英文 */
  const text = 'Refund goes back to the original payment method in 1-3 days.';
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>endobj',
    `4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [];
  for (const o of objs) { offsets.push(body.length); body += `${o}\n`; }
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
  body += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;

  const r = await extractPdf(Buffer.from(body, 'latin1'), { depsDir: TEST_DEPS });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.text, /Refund goes back/);
});

await test('DOCX 提取（缺依赖时跳过）', async () => {
  if (!TEST_DEPS) return 'skip';
  /** mammoth 自带测试文件；拿不到就跳过（不硬造 zip） */
  const f = `${TEST_DEPS}/node_modules/mammoth/test/test-data/embedded-style-map.docx`;
  if (!fs.existsSync(f)) return 'skip';
  const r = await extractDocx(fs.readFileSync(f), { depsDir: TEST_DEPS });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.text, /<h1>/, '要保留标题层级，切块和出处都靠它');
});

await test('缺依赖时给可读原因，不是静默失败', async () => {
  const r = await extractPdf(Buffer.from('%PDF-1.4'), { depsDir: '' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /依赖|deps|unpdf/i);
});

await test('PDF 没提取过：索引里标「需要先提取」而不是静默忽略', () => {
  const root = tmpDocs({});
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'b.pdf'), '%PDF-1.4\n%%EOF');
    const { index } = buildIndex({ docsDir: root });
    const sk = index.skipped.find((s) => s.rel === 'docs/b.pdf');
    assert.ok(sk, 'PDF 应该出现在 skipped 里');
    assert.match(sk.reason, /提取/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


/* ─────────────────────────── 向量（可选增强）─────────────────────────── */

/** 造一个可控的假 embedder：按关键词映射到固定方向，好断言 */
function fakeEmbed(texts) {
  return texts.map((t) => {
    const v = new Float32Array(4);
    if (/退款|退钱|钱/.test(t)) v[0] = 1;
    if (/群规|广告/.test(t)) v[1] = 1;
    if (/积分|签到/.test(t)) v[2] = 1;
    v[3] = 0.1;
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  });
}

await test('向量缓存：存进去读出来一致，模型变了就当没有', () => {
  const root = tmpDocs({});
  try {
    const vecs = new Map([['a#1.1', Float32Array.from([1, 0, 0, 0])]]);
    saveVectors(root, { model: 'local:e5-small', dim: 4, vecs });
    const back = loadVectors(root, { model: 'local:e5-small' });
    assert.equal(back.model, 'local:e5-small');
    assert.deepEqual([...back.vecs.get('a#1.1')], [1, 0, 0, 0]);
    /** 换了模型：旧向量不在同一个空间，必须当没有 */
    assert.equal(loadVectors(root, { model: 'http:other' }), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

await test('buildVectors：只算新块（增量），命中缓存的不再调接口', async () => {
  const chunks = [
    { id: 'a#1.1', text: '退款流程' },
    { id: 'a#1.2', text: '群规' },
  ];
  let calls = 0;
  const r = await buildVectors({
    chunks,
    embed: async (t) => { calls += 1; return fakeEmbed(t); },
  });
  assert.equal(r.ok, true);
  assert.equal(calls, 1, '两块应该合成一次请求');
  assert.equal(r.vecs.size, 2);

  /** 再来一次，带上上次的结果：一个新块都不该算 */
  let calls2 = 0;
  const r2 = await buildVectors({
    chunks,
    prev: r.vecs,
    embed: async (t) => { calls2 += 1; return fakeEmbed(t); },
  });
  assert.equal(r2.ok, true);
  assert.equal(calls2, 0, '全命中缓存时不该再调接口');
});

await test('buildVectors：接口返回条数不对时明确失败，不写半份', async () => {
  const r = await buildVectors({
    chunks: [{ id: 'a#1.1', text: 'x' }, { id: 'a#1.2', text: 'y' }],
    embed: async () => [Float32Array.from([1, 0, 0, 0])],
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /条数/);
});

await test('knn：按相似度降序，且只返回还活着的块', () => {
  const vecs = new Map([
    ['a', Float32Array.from([1, 0, 0, 0])],
    ['b', Float32Array.from([0, 1, 0, 0])],
    ['gone', Float32Array.from([1, 0, 0, 0])],
  ]);
  const alive = new Set(['a', 'b']);
  const out = knn(vecs, Float32Array.from([1, 0, 0, 0]), { k: 5, alive });
  assert.deepEqual(out.map((h) => h.id), ['a', 'b'], '删掉的块不能出现');
  assert.ok(out[0].sim > out[1].sim);
});

await test('rrf：只看名次，两路都靠前的融合分最高', () => {
  const out = rrf([
    [{ id: 'x' }, { id: 'y' }],
    [{ id: 'y' }, { id: 'z' }],
  ]);
  assert.equal(out[0].id, 'y', 'y 在两路里都是前列');
});

await test('searchAsync：没有向量能力时安静退回纯关键词', async () => {
  const idx = makeIndex(['退款流程：点申请、等审核。', '群规：禁止刷屏。']);
  const r = await searchAsync(idx, '退款', { limit: 3, embed: null, vecStore: null });
  assert.equal(r.via, 'bm25');
  assert.ok(r.hits.length >= 1);
});

await test('searchAsync：向量能补上关键词搜不到的（同义替换）', async () => {
  /**
   * 「钱能退吗」字面上不含「退款」，关键词一定搜不到。
   * 假 embedder 把「钱」和「退款」映射到同一方向 —— 模拟真模型的效果。
   */
  const idx = makeIndex([
    '用户在订单页点击申请退款，审核通过后原路退回。',
    '禁止刷屏、禁止发广告。',
  ]);
  const chunks = idx.chunks;
  const built = await buildVectors({ chunks, embed: async (t) => fakeEmbed(t) });
  const vecStore = { model: 'fake', dim: 4, vecs: built.vecs };

  const kwOnly = await searchAsync(idx, '钱能退吗', { limit: 3, embed: null, vecStore: null });
  assert.equal(kwOnly.hits.length, 0, '纯关键词确实搜不到（这是已知限制）');

  const hybrid = await searchAsync(idx, '钱能退吗', {
    limit: 3,
    embed: async (t) => ({ ok: true, vecs: fakeEmbed(t) }),
    vecStore,
  });
  assert.equal(hybrid.via, 'hybrid');
  assert.ok(hybrid.hits.length >= 1, '向量该把退款那段捞回来');
  assert.match(hybrid.hits[0].chunk.text, /退款/);
});

await test('searchAsync：embed 抛错时不影响关键词结果', async () => {
  const idx = makeIndex(['退款流程说明。']);
  const r = await searchAsync(idx, '退款', {
    limit: 3,
    embed: async () => { throw new Error('向量服务挂了'); },
    vecStore: { vecs: new Map([['x', Float32Array.from([1, 0, 0, 0])]]) },
  });
  assert.equal(r.via, 'bm25', '向量挂了就该安静退回');
  assert.ok(r.hits.length >= 1);
});

await test('searchAsync：相似度太低的向量命中被门槛挡掉', async () => {
  const idx = makeIndex(['退款流程说明。']);
  const built = await buildVectors({ chunks: idx.chunks, embed: async (t) => fakeEmbed(t) });
  const r = await searchAsync(idx, '完全无关的另一个话题', {
    limit: 3,
    minSim: 0.99,
    embed: async () => ({ ok: true, vecs: [Float32Array.from([0, 0, 0, 1])] }),
    vecStore: { model: 'fake', vecs: built.vecs },
  });
  assert.equal(r.via, 'bm25', '相似度不够就不该被向量捞进来');
});

/* ─────────────────────────── 汇总 ─────────────────────────── */

/**
 * 跳过的项 `ok` 是 false（它不是"通过"），但**也不是失败** ——
 * 不排除的话，CI 上没装 PDF 依赖就会让整个测试退出 1。
 */
const bad = results.filter((r) => !r.ok && !r.skip);
const skipped = results.filter((r) => r.skip);
for (const r of results) {
  if (r.skip) console.log(`  - ${r.name}（跳过）`);
  else if (r.ok) console.log(`  ✓ ${r.name}`);
  else console.log(`  ✗ ${r.name}\n      ${String(r.err?.message ?? r.err).split('\n')[0]}`);
}
const ran = results.length - skipped.length;
console.log(`\n${ran - bad.length}/${ran} 通过${skipped.length ? `（${skipped.length} 项跳过）` : ''}`);
if (bad.length) process.exit(1);
