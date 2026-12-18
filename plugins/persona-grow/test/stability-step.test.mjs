// 成长步长限幅（U43 批 C）：单轮新增 ≤4、同条成熟度单轮 ≤+1、计数与引擎落库
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

// 状态目录指到临时目录，避免动到真实数据
const dir = mkdtempSync(join(tmpdir(), 'grow-step-'));
process.env.ROOST_LAUNCHER_DIR = dir;
process.env.ROOST_API_URL = 'http://127.0.0.1:1/v1';
process.env.ROOST_API_TOKEN = 'test-token';

const st = await import('../lib/state.mjs');
const engine = await import('../lib/engine.mjs');
const land = await import('../lib/land.mjs');
const MANIFEST = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));

/** 最小宿主模拟：journal / model / personas，供引擎与 land 集成用例使用 */
function startMockHost({ journalItems = [], modelText = '', personas = {} }) {
  let createdBody = null;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = u.pathname;
      const body = raw ? JSON.parse(raw) : null;
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (p === '/v1/journal') return send(200, { items: journalItems });
      if (p === '/v1/agent.new') return send(200, { sessionId: 'sess-1' });
      if (p === '/v1/agent.prompt') return send(200, { text: String(modelText) });
      if (p === '/v1/agent.close') return send(200, { ok: true });
      if (p === '/v1/personas' && req.method === 'GET') {
        return send(200, { current: personas.current || 'base', byChat: personas.byChat || {}, bySender: {} });
      }
      if (p === '/v1/personas/read') {
        const id = u.searchParams.get('id') || '';
        if (id === (personas.baseId || 'base')) return send(200, { raw: String(personas.baseText || '') });
        return send(200, { raw: String(personas.derivedText || '') });
      }
      if (p === '/v1/personas/create') {
        createdBody = body;
        return send(200, { ok: true });
      }
      if (p === '/v1/session.configure') return send(200, { ok: true });
      if (p === '/v1/group/info') return send(200, { name: '测试群' });
      return send(404, { error: `not found ${p}` });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, created: () => createdBody });
    });
  });
}

const closeServer = (server) => new Promise((resolve) => server.close(resolve));

/* ── 1. 单轮新增硬夹 ≤4 ─────────────────────────────────── */

test('一轮提议 6 条新 text → 只入前 4 条，newClamped=2', () => {
  const t = { kind: 'group', chatId: 'STEP_A' };
  const incoming = Array.from({ length: 6 }, (_, i) => ({
    category: '习惯',
    text: `新条目${i + 1}`,
    maturity: 1,
    evidence: '证据',
  }));
  const out = {};
  const list = st.mergeEntries(t, incoming, out);
  assert.equal(list.length, 4, '单轮最多收 4 条新条目');
  assert.deepEqual(list.map((e) => e.text), ['新条目1', '新条目2', '新条目3', '新条目4']);
  assert.equal(out.newClamped, 2, '后两条被裁');
  assert.equal(out.maturityClamped, 0);
  assert.equal(out.stepClamped, 2);
  const s = st.status(t);
  assert.deepEqual(s.stepClamped, { newClamped: 2, maturityClamped: 0, total: 2 });
});

/* ── 2. 同 text 成熟度单轮最多 +1 ───────────────────────── */

test('prev maturity=1、incoming=5 → 只到 2；下一轮继续 +1 且不降级', () => {
  const t = { kind: 'group', chatId: 'STEP_B' };
  st.mergeEntries(t, [{ category: '口吻', text: '旧习惯', maturity: 1, evidence: 'x' }]);
  assert.equal(st.status(t).entries[0].maturity, 1);

  const out1 = {};
  st.mergeEntries(t, [{ category: '口吻', text: '旧习惯', maturity: 5, evidence: 'x' }], out1);
  assert.equal(st.status(t).entries[0].maturity, 2, '单轮最多 +1');
  assert.equal(out1.maturityClamped, 1, '提议 5 被截到 2');
  assert.equal(out1.newClamped, 0);

  const out2 = {};
  st.mergeEntries(t, [{ category: '口吻', text: '旧习惯', maturity: 5, evidence: 'x' }], out2);
  assert.equal(st.status(t).entries[0].maturity, 3, '下一轮可继续 +1');
  assert.equal(out2.maturityClamped, 1);

  const out3 = {};
  st.mergeEntries(t, [{ category: '口吻', text: '旧习惯', maturity: 1, evidence: 'x' }], out3);
  assert.equal(st.status(t).entries[0].maturity, 3, 'incoming 低分不能把成熟度降下去');
  assert.equal(out3.maturityClamped, 0);
});

/* ── 3. 重复 text / 总数 12 / 字符 1600 ─────────────────── */

test('重复 text 不重复新增；总条数 ≤12、成长段字符 ≤1600', () => {
  const t = { kind: 'group', chatId: 'STEP_C' };
  st.mergeEntries(t, [
    { category: '口吻', text: '旧A', maturity: 1, evidence: 'x' },
    { category: '口吻', text: '旧B', maturity: 1, evidence: 'x' },
  ]);

  const round2 = {};
  const incoming = [
    { category: '口吻', text: '旧A', maturity: 5, evidence: 'x' },
    { category: '口吻', text: '旧B', maturity: 5, evidence: 'x' },
    ...Array.from({ length: 5 }, (_, i) => ({
      category: '习惯',
      text: `长条目${i + 1}${'甲'.repeat(220)}`,
      maturity: 2,
      evidence: 'x',
    })),
  ];
  st.mergeEntries(t, incoming, round2);
  assert.equal(round2.newClamped, 1, '重复的旧 text 不占新增名额，只在 5 条新 text 里裁 1 条');
  let s = st.status(t);
  assert.equal(s.entries.length, 6, '2 旧 + 4 新');
  assert.equal(new Set(s.entries.map((e) => e.text)).size, 6, '不会重复新增同 text');
  assert.equal(s.entries.find((e) => e.text === '旧A').maturity, 2, '重复更新仍受单轮 +1 限制');

  // 再补两轮，把总数推到 12 上限
  for (const round of [3, 4]) {
    st.mergeEntries(t, Array.from({ length: 4 }, (_, i) => ({
      category: '偏好',
      text: `续${round}-${i}${'乙'.repeat(200)}`,
      maturity: (i % 5) + 1,
      evidence: 'x',
    })));
  }
  s = st.status(t);
  assert.ok(s.entries.length <= 12, `总数不超过 12，实际 ${s.entries.length}`);
  assert.equal(new Set(s.entries.map((e) => e.text)).size, s.entries.length, '正文唯一');
  const block = st.renderGrowth(s.entries, 1600);
  assert.ok(block.length <= 1600, `成长段不超过 1600 字，实际 ${block.length}`);
});

/* ── 4. sanitizeEntries 既有护栏不变 ─────────────────────── */

test('sanitizeEntries 证据/身份拒收与 maturity 1..5 夹紧不变', () => {
  const rows = [
    { id: 'r1', text: '好呀~今天也要加油哦' },
    { id: 'r2', text: '在的在的~' },
  ];
  const r = engine.sanitizeEntries([
    { category: '口吻', text: '没有证据的条目', maturity: 3, evidence: '不存在' },
    { category: '口吻', text: '自称大肥鱼', maturity: 3, evidence: '好呀~' },
    { category: '乱七八糟', text: '句末爱用波浪号', maturity: 9, evidence: '好呀~' },
    { category: '习惯', text: '爱说在的', maturity: 0, evidence: '在的在的' },
  ], rows);
  assert.equal(r.entries.length, 2, '只留两条合法条目');
  assert.equal(r.dropped.length, 2);
  assert.ok(r.dropped.some((d) => /找不到/.test(d.why)));
  assert.ok(r.dropped.some((d) => /身份/.test(d.why)));
  assert.equal(r.entries[0].category, '习惯', '未知分类归到习惯');
  assert.equal(r.entries[0].maturity, 5, '成熟度上限 5');
  assert.equal(r.entries[1].maturity, 1, '成熟度下限 1');
  assert.deepEqual(r.entries.map((e) => e.text).sort(), ['句末爱用波浪号', '爱说在的'].sort());
});

/* ── 5. 引擎落库：计数带进结果 / status / 日志 ───────────── */

test('engine.growNow 落库带 stepClamped 计数到结果、status 与日志（日志无条目正文）', async () => {
  const CHAT = 'STEP_ENGINE';
  const t = { kind: 'group', chatId: CHAT };
  mkdirSync(join(dir, 'roost', 'data', 'bots', 'main'), { recursive: true });
  writeFileSync(
    join(dir, 'roost', 'data', 'bots', 'main', 'groups.json'),
    JSON.stringify({ [CHAT]: { groupOpenid: CHAT, lastActiveAt: 9999 } }),
    'utf8',
  );
  st.mergeEntries(t, [{ category: '口吻', text: '旧习惯', maturity: 1, evidence: '好呀~' }]);

  const journalItems = [
    { id: 'j1', text: '好呀~今天也要加油' },
    { id: 'j2', text: '嗯嗯' },
    { id: 'j3', text: '好呀~' },
    { id: 'j4:bot', text: '好呀~在的呀~' },
  ];
  const entries = [
    { category: '口吻', text: '旧习惯', maturity: 5, evidence: '好呀~' },
    ...Array.from({ length: 6 }, (_, i) => ({
      category: '口吻',
      text: `新习惯${i + 1}`,
      maturity: 2,
      evidence: '好呀~',
    })),
  ];
  const host = await startMockHost({
    journalItems,
    modelText: JSON.stringify({ entries }),
    personas: { baseId: 'base', baseText: '基础人格正文' },
  });
  process.env.ROOST_API_URL = `http://127.0.0.1:${host.port}/v1`;
  process.env.ROOST_API_TOKEN = 'test-token';
  try {
    const r = await engine.growNow({ chatId: CHAT, commit: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.stepClamped, { newClamped: 2, maturityClamped: 1, total: 3 });
    assert.equal(r.entries.length, 5, '1 旧 + 4 新');
    assert.equal(r.entries.find((e) => e.text === '旧习惯').maturity, 2);
    assert.ok(!r.entries.some((e) => e.text === '新习惯5' || e.text === '新习惯6'));

    const s = st.status(t);
    assert.deepEqual(s.stepClamped, { newClamped: 2, maturityClamped: 1, total: 3 });
    const logs = s.log.map((x) => x.text);
    assert.ok(logs.some((x) => /newClamped=2/.test(x) && /maturityClamped=1/.test(x)), `应有计数日志：${logs.join(' | ')}`);
    assert.ok(!logs.some((x) => /新习惯|旧习惯/.test(x)), '日志只能记数字，不能放条目正文');
  } finally {
    await closeServer(host.server);
    process.env.ROOST_API_URL = 'http://127.0.0.1:1/v1';
  }
});

/* ── 6. land baseHash 变更重建语义不变 ──────────────────── */

test('land：baseHash 变化时使用新基底重建派生人格（语义未改）', async () => {
  const CHAT = 'STEP_LAND';
  const personas = { baseId: 'base', baseText: '基础人格正文', derivedText: '' };
  const host = await startMockHost({ personas });
  process.env.ROOST_API_URL = `http://127.0.0.1:${host.port}/v1`;
  process.env.ROOST_API_TOKEN = 'test-token';
  try {
    const entries = [{ category: '口吻', text: '爱笑', maturity: 2 }];
    const first = await land.land({ chatId: CHAT, entries, stateBase: 'base', stateBaseHash: '' });
    assert.equal(first.baseChanged, false);
    assert.equal(first.rebased, false);
    assert.ok(host.created().raw.includes('基础人格正文'));
    assert.ok(host.created().raw.includes('爱笑'));

    personas.baseText = '基础人格改版正文';
    personas.derivedText = '旧派生人格里的手改内容';
    const second = await land.land({
      chatId: CHAT,
      entries,
      stateBase: 'base',
      stateBaseHash: first.baseHash,
    });
    assert.equal(second.baseChanged, true, '基底指纹变化必须识别');
    assert.equal(second.rebased, true);
    assert.notEqual(second.baseHash, first.baseHash);
    assert.ok(host.created().raw.includes('基础人格改版正文'), '应使用新基底重建');
    assert.ok(!host.created().raw.includes('旧派生人格里的手改内容'), 'baseChanged 时不沿用旧派生');
    assert.equal(second.personaId, land.derivedIdOf('base', CHAT), '派生 id 仍稳定');
  } finally {
    await closeServer(host.server);
    process.env.ROOST_API_URL = 'http://127.0.0.1:1/v1';
  }
});

/* ── 7. 兼容性与重置 / 旧记录 ────────────────────────────── */

test('返回结构兼容：仍返回数组；旧记录无 count 时 status 给 0；重置清空计数', () => {
  const t = { kind: 'group', chatId: 'STEP_COMPAT' };
  const s0 = st.status(t);
  assert.deepEqual(s0.stepClamped, { newClamped: 0, maturityClamped: 0, total: 0 });

  const ret = st.mergeEntries(t, [{ category: '习惯', text: '普通条目', maturity: 2, evidence: 'x' }]);
  assert.ok(Array.isArray(ret), '返回值仍是条目数组');
  assert.equal(ret.length, 1);
  assert.equal(st.status(t).entries[0].text, '普通条目');

  st.mergeEntries(t, Array.from({ length: 5 }, (_, i) => ({
    category: '习惯', text: `旧轮${i}`, maturity: 1, evidence: 'x',
  })));
  assert.equal(st.status(t).stepClamped.newClamped, 1);

  st.resetRecord(t, '重置成长');
  assert.deepEqual(st.status(t).stepClamped, { newClamped: 0, maturityClamped: 0, total: 0 });
  assert.equal(st.status(t).entries.length, 0);
});

/* ── 8. 清单与说明 ───────────────────────────────────────── */

test('plugin.json 版本 0.5.1，README 写明步长上限', () => {
  assert.equal(MANIFEST.version, '0.5.1');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /单轮.*4\s*条/);
  assert.match(readme, /成熟度.*单轮最多\s*\+1/);
});
