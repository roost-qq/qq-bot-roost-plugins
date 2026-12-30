/**
 * S38 回归测试：AI 侧精简（无音色/无进度等待）+ 失败提示加固 + 任务与产物页
 * =====================================================================
 * 跑法：node plugins/song-cover/test/ui-s38.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '..');
const LIB = path.join(EXT, 'lib');
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s38-${tag}-`));
const readText = (p) => fs.readFileSync(p, 'utf8');
const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)); };

function fakeQueue() {
  const pushed = [];
  return {
    pushed,
    push(job) { pushed.push(job); return { ok: true, taskId: job.taskId }; },
    status: () => ({ current: null, queue: [], length: pushed.length }),
    length: () => pushed.length,
    drain: () => ({}),
    dispose() {},
  };
}

/* ------------------------------------------------------------------ */
/* T1 任务与产物页静态：第 7 个标签页 + 控件 + ROLES + 脚本函数          */
/* ------------------------------------------------------------------ */
test('T1 面板第 7 个标签页「任务与产物」：tab / 面板 / 控件 id 齐全', () => {
  const html = readText(path.join(EXT, 'page.html'));
  assert.ok(html.includes('id="tab-tasks"'), '应有 #tab-tasks');
  assert.match(html, /<button[^>]*id="tab-tasks"[^>]*data-role="panel-tab"[^>]*data-tab="tasks"/, '#tab-tasks 应 data-role=panel-tab data-tab=tasks');
  assert.ok(html.includes('data-panel="tasks"'), '应有 data-panel="tasks" 区块');
  for (const id of ['tasksTitle', 'taskCurrent', 'taskProgressWrap', 'taskProgress', 'taskProgressText', 'taskQueue', 'taskHistoryBody', 'artifactSummary', 'artifactBody', 'btn-tasks-refresh', 'btn-artifacts-clear']) {
    assert.ok(html.includes(`id="${id}"`), `应有 #${id}`);
  }
  assert.ok(html.includes('来源会话') && html.includes('产物管理'), '页面应出现来源会话与产物管理文案');
});

test('T1b 任务与产物页脚本：ROLES 含新角色、渲染/加载/删除函数齐全、脚本可解析、id 不重复', () => {
  const html = readText(path.join(EXT, 'page.html'));
  const js = html.match(/<script>([\s\S]*)<\/script>/)?.[1] || '';
  const roles = (js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/) || [])[1] || '';
  for (const r of ['tasks-refresh', 'artifacts-clear']) assert.ok(roles.includes(`'${r}'`), `ROLES 应含 ${r}`);
  for (const fn of ['function sessionLabel', 'function renderTasks', 'function renderArtifacts', 'function renderTaskHistory', 'function renderTaskCurrent', 'async function loadTasks', 'async function doTaskResend', 'async function doArtifactDelete', 'async function doArtifactsClear']) {
    assert.ok(js.includes(fn), `脚本应有 ${fn}`);
  }
  assert.ok(js.includes("if (want === 'tasks') void loadTasks();"), '切到 tasks 标签应加载任务与产物');
  assert.ok(js.includes("action('job', { op: 'overview' })"), '应通过 job overview 拉任务与产物');
  assert.ok(js.includes("op: 'delete-artifact'") && js.includes("op: 'clear-artifacts'"), '应支持删除/清空产物动作');
  assert.doesNotThrow(() => new Function(js), '页面脚本应通过语法检查');
  const tags = [...html.matchAll(/<(?:button|input|select|textarea)\b[^>]*>/gi)].map((m) => m[0]);
  const ids = tags.map((t) => (t.match(/\bid="([^"]+)"/) || [])[1]).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, '交互控件 id 不许重复');
});

/* ------------------------------------------------------------------ */
/* T2 pipeline 产物管理：list / delete / clear                          */
/* ------------------------------------------------------------------ */
test('T2 pipeline 产物：listArtifacts 合并 jobs 快照（标题/来源/音色/变调/时长/taskId），deleteArtifact 删一对并拒绝非法名，clearArtifacts 清空', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('art');
  const cacheDir = path.join(dir, 'cache');
  const jobsDir = path.join(dir, 'jobs');
  write(path.join(cacheDir, 'a.silk'), 'AAAA');
  write(path.join(cacheDir, 'a.silk.json'), { at: 111, title: '旧标题', voice: '旧音色', pitch: 2, durationSec: 12, chatId: 'group:old' });
  write(path.join(cacheDir, 'b.silk'), 'BBBBBBBB');
  write(path.join(cacheDir, 'b.silk.json'), { at: 222, voice: 'v2' });
  write(path.join(jobsDir, 't1.json'), { taskId: 't1', file: path.join(cacheDir, 'a.silk'), scene: 'group', target: 'group:G1', title: '茉莉花', voice: '水月友希', pitch: 3, at: 333 });
  write(path.join(jobsDir, 't2.json'), { taskId: 't2', file: path.join(cacheDir, 'b.silk'), scene: 'c2c', target: 'U1', title: '歌二', voice: 'v2', pitch: 0, at: 444 });
  write(path.join(jobsDir, 'state.json'), { current: null, queue: [], length: 0 });

  const p = createPipeline({ getConfig: () => ({ engine: 'rvc', rvcBackend: 'applio', envRoot: '' }), dir, queue: fakeQueue() });
  const all = p.listArtifacts();
  assert.equal(all.count, 2, '应列出 2 个产物');
  assert.equal(all.totalBytes, 12, '总大小应为 12 字节');
  const a = all.items.find((x) => x.name === 'a.silk');
  const b = all.items.find((x) => x.name === 'b.silk');
  assert.ok(a && b, '应包含 a.silk / b.silk');
  assert.equal(a.title, '茉莉花', '标题优先取 jobs 快照');
  assert.equal(a.chatId, 'group:G1', '来源会话取快照里规范化后的 target（群聊带 group: 前缀）');
  assert.equal(a.voice, '水月友希');
  assert.equal(a.pitch, 3);
  assert.equal(a.durationSec, 12);
  assert.equal(a.taskId, 't1');
  assert.equal(a.canResend, true);
  assert.equal(b.title, '歌二');
  assert.equal(b.chatId, 'U1', '私聊来源会话用 openid');
  assert.equal(b.pitch, 0);

  assert.throws(() => p.deleteArtifact('../a.silk'), /不合法/, '路径穿越应拒绝');
  assert.throws(() => p.deleteArtifact('nope.silk'), /不在了/, '不存在应报错');
  const del = p.deleteArtifact('a.silk');
  assert.equal(del.ok, true);
  assert.equal(fs.existsSync(path.join(cacheDir, 'a.silk')), false, '应删除 silk');
  assert.equal(fs.existsSync(path.join(cacheDir, 'a.silk.json')), false, '应删除配对 meta');
  assert.equal(fs.existsSync(path.join(jobsDir, 't1.json')), false, '应删除对应任务快照');
  assert.equal(p.listArtifacts().count, 1, '删后剩 1 个');

  const cleared = p.clearArtifacts();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed, 1);
  assert.equal(cleared.freedBytes, 8);
  assert.equal(p.listArtifacts().count, 0, '清空后无产物');
  assert.equal(fs.existsSync(path.join(jobsDir, 't2.json')), false, '清空也应删对应快照');
  p.dispose();
});

/* ------------------------------------------------------------------ */
/* T3 actions-v5 job 扩展 op：overview / artifacts / delete / clear     */
/* ------------------------------------------------------------------ */
test('T3 actions job 动作：overview 返回当前进度/队列/历史/产物；artifacts/delete-artifact/clear-artifacts 可用；默认 job 行为不变', async () => {
  const { createActions } = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dir = tmp('act');
  const cacheDir = path.join(dir, 'cache');
  const jobsDir = path.join(dir, 'jobs');
  write(path.join(dir, 'history.json'), [{ at: 1000, taskId: 'h1', title: '历史歌', chatId: 'group:G1', ok: true, stage: '完成' }]);
  write(path.join(jobsDir, 'state.json'), {
    pid: process.pid, updatedAt: Date.now(),
    current: { taskId: 'cur1', title: '在唱', chatId: 'group:G1', stage: '混音', startedAt: Date.now(), stageStartedAt: Date.now() },
    queue: [{ taskId: 'q1', query: '排队歌', chatId: 'group:G2', pos: 1 }], length: 1,
  });
  write(path.join(cacheDir, 'x.silk'), 'XXXX');
  write(path.join(cacheDir, 'x.silk.json'), { at: 100, title: '历史歌', voice: 'v', pitch: 1, durationSec: 10 });
  write(path.join(jobsDir, 'h1.json'), { taskId: 'h1', file: path.join(cacheDir, 'x.silk'), scene: 'group', target: 'group:G1', title: '历史歌', voice: 'v', pitch: 1, at: 100 });
  const acts = createActions({ config: {}, secrets: {}, env: { SONG_COVER_DATA_DIR: dir }, root: EXT });

  const ov = await acts.job({ op: 'overview' });
  assert.equal(ov.ok, true, `overview 应成功：${JSON.stringify(ov)}`);
  assert.equal(ov.data.current.taskId, 'cur1');
  assert.equal(typeof ov.data.current.progress, 'number', 'overview current 应带进度');
  assert.equal(ov.data.queue[0].pos, 1);
  assert.equal(ov.data.history[0].chatId, 'group:G1', '历史应带来源会话');
  assert.equal(ov.data.artifacts.count, 1, 'overview 应带产物列表');

  const list = await acts.job({ op: 'artifacts' });
  assert.equal(list.ok, true);
  assert.equal(list.data.items[0].name, 'x.silk');
  const del = await acts.job({ op: 'delete-artifact', name: 'x.silk' });
  assert.equal(del.ok, true);
  assert.equal((await acts.job({ op: 'artifacts' })).data.count, 0);
  const clr = await acts.job({ op: 'clear-artifacts' });
  assert.equal(clr.ok, true);

  const cur = await acts.job({});
  assert.equal(cur.ok, true, '默认 job 仍返回落盘状态');
  assert.equal(cur.data.current.taskId, 'cur1');
  write(path.join(jobsDir, 'state.json'), { pid: process.pid, updatedAt: Date.now(), current: null, queue: [], length: 0 });
  const none = await acts.job({});
  assert.equal(none.ok, false, '无进行中任务时默认 job 仍应报错');
  assert.match(String(none.message), /还没有进行中/);
});

/* ------------------------------------------------------------------ */
/* T4 MCP 工具不再暴露音色/进度/等待；song_status 只给最小就绪视图        */
/* ------------------------------------------------------------------ */
test('T4 MCP 工具面：song_cover/voice_convert 无 voice、song_cover 无 waitSec、song_status 无参数；描述写明群聊 group: 格式', async () => {
  const srv = await importFresh(path.join(EXT, 'server.mjs'));
  const sc = srv.TOOLS.find((t) => t.name === 'song_cover');
  assert.equal(sc.inputSchema.properties.voice, undefined, 'song_cover 不应有 voice');
  assert.equal(sc.inputSchema.properties.waitSec, undefined, 'song_cover 不应有 waitSec');
  assert.ok(sc.inputSchema.properties.chatId.description.includes('group:'), 'chatId 描述应写明群聊 group:<群 openid>');
  assert.ok(sc.description.includes('不要轮询进度'), '描述应说明不要轮询进度');
  assert.ok(sc.description.includes('group:'), '描述应说明群聊格式');
  const ss = srv.TOOLS.find((t) => t.name === 'song_status');
  assert.deepEqual(Object.keys(ss.inputSchema.properties), [], 'song_status 不应有 taskId/waitSec');
  assert.ok(ss.description.includes('不返回任务进度'), 'song_status 描述应说明不返回进度');
  const vc = srv.TOOLS.find((t) => t.name === 'voice_convert');
  assert.equal(vc.inputSchema.properties.voice, undefined, 'voice_convert 不应有 voice');
  assert.equal(fs.existsSync(path.join(LIB, 'wait-status.mjs')), false, '旧 wait-status 模块应已移除');
  assert.equal(fs.existsSync(path.join(LIB, 'ai-status.mjs')), true, '应有 ai-status 模块');
});

/* ------------------------------------------------------------------ */
/* T5 历史任务删除/清空（pipeline + actions + 页面按钮）                 */
/* ------------------------------------------------------------------ */
test('T5 历史任务可删除：pipeline.deleteHistory / clearHistory 落盘并同步内存；actions job 支持 delete-history / clear-history', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const dir = tmp('hist');
  const rows = [
    { at: 3, taskId: 't3', title: '三', ok: true },
    { at: 2, taskId: 't2', title: '二', ok: false },
    { at: 1, taskId: 't1', title: '一', ok: true },
  ];
  write(path.join(dir, 'history.json'), rows);
  const p = createPipeline({ getConfig: () => ({ engine: 'rvc', rvcBackend: 'applio', envRoot: '' }), dir, queue: fakeQueue() });
  assert.equal(p.status().history.length, 3, '初始历史 3 条');

  const r1 = p.deleteHistory('t2');
  assert.equal(r1.ok, true);
  assert.equal(r1.removed, 1, '应删除 1 条');
  assert.deepEqual(p.status().history.map((h) => h.taskId), ['t3', 't1'], '内存历史同步删除');
  assert.deepEqual(JSON.parse(readText(path.join(dir, 'history.json'))).map((h) => h.taskId), ['t3', 't1'], '落盘历史同步删除');

  const r2 = p.deleteHistory('nope');
  assert.equal(r2.ok, true);
  assert.equal(r2.removed, 0, '不存在不报错但 removed=0');
  const r3 = p.deleteHistory('');
  assert.equal(r3.ok, false, '空 taskId 拒绝');

  // 跨进程：外部改了 history.json 后再 pushHistory 不会把已删记录写回来
  write(path.join(dir, 'history.json'), [{ at: 9, taskId: 'only', title: '仅剩', ok: true }]);
  const r4 = p.deleteHistory('only');
  assert.equal(r4.removed, 1, '应以磁盘最新为准');

  write(path.join(dir, 'history.json'), rows);
  const c = p.clearHistory();
  assert.equal(c.ok, true);
  assert.equal(c.removed, 3);
  assert.deepEqual(JSON.parse(readText(path.join(dir, 'history.json'))), [], '清空后文件为空数组');
  p.dispose();

  const { createActions } = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dir2 = tmp('hist-act');
  write(path.join(dir2, 'history.json'), rows);
  const acts = createActions({ config: {}, secrets: {}, env: { SONG_COVER_DATA_DIR: dir2 }, root: EXT });
  const d = await acts.job({ op: 'delete-history', taskId: 't2' });
  assert.equal(d.ok, true);
  assert.equal(d.data.removed, 1, 'actions delete-history 应删除 1 条');
  const ov = await acts.job({ op: 'overview' });
  assert.deepEqual(ov.data.history.map((h) => h.taskId), ['t3', 't1'], 'overview 反映删除结果');
  const cl = await acts.job({ op: 'clear-history' });
  assert.equal(cl.ok, true);
  assert.equal(cl.data.removed, 2);
  assert.deepEqual((await acts.job({ op: 'overview' })).data.history, [], '清空后 overview 历史为空');
});

test('T5b 页面布局：任务表加 .tablewrap 滚动容器与 colgroup 定宽，长串可换行、操作列不换行', () => {
  const html = readText(path.join(EXT, 'page.html'));
  for (const re of [/\.tablewrap\{overflow-x:auto/, /\.tablewrap table\{[^}]*table-layout:fixed/, /\.tablewrap td\{[^}]*overflow-wrap:anywhere/, /\.tablewrap td\.act\{white-space:nowrap\}/]) {
    assert.match(html, re, `CSS 应匹配 ${re}`);
  }
  for (const id of ['taskHistoryTable', 'artifactTable']) {
    assert.match(html, new RegExp(`<div class="tablewrap">\\s*<table id="${id}">`), `#${id} 应包在 .tablewrap 内`);
    const tbl = html.match(new RegExp(`<table id="${id}">[\\s\\S]*?</table>`));
    assert.ok(tbl && tbl[0].includes('<colgroup>'), `#${id} 应有 colgroup 定宽`);
  }
});

test('T5c 页面历史删除：清空历史按钮 + 行内删除按钮 + 脚本函数与事件绑定', () => {
  const html = readText(path.join(EXT, 'page.html'));
  const js = html.match(/<script>([\s\S]*)<\/script>/)?.[1] || '';
  assert.ok(html.includes('id="btn-history-clear"') && html.includes('data-role="history-clear"'), '应有清空历史按钮');
  const roles = (js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/) || [])[1] || '';
  assert.ok(roles.includes("'history-clear'"), "ROLES 应含 'history-clear'");
  assert.ok(js.includes('function doHistoryDelete') && js.includes('function doHistoryClear'), '脚本应有历史删除/清空函数');
  assert.ok(js.includes("op: 'delete-history'") && js.includes("op: 'clear-history'"), '脚本应调用 delete-history / clear-history');
  assert.ok(/textContent = '删除'/.test(js) && js.includes('doHistoryDelete(row.taskId)'), '历史行应有删除按钮并调用 doHistoryDelete');
  assert.ok(js.includes("$('btn-history-clear').addEventListener('click'"), '清空历史按钮应绑定点击事件');
});
