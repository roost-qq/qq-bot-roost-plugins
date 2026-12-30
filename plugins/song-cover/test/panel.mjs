#!/usr/bin/env node
/**
 * S06 · 翻唱面板五块页 + 一键安装器 + 动作协议测试（T1–T8）
 * ==============================================================
 * 跑法：node plugins/song-cover/test/panel.mjs
 *
 * T1–T6 静态断言 page.html 的结构 / 动作协议 / 四个必踩的面板坑；
 * T7/T8 是回归锁（基线本来就绿，改后仍绿）：全仓 ext-contract、
 * 干净检出 build-index --check、既有 S02/S03/S04/S05 四套测试零回归。
 *
 * 修前必红：把本文件单独放到基线 912d620 的独立 worktree（只放新测试）跑，
 *          T1–T6 应红（page.html 是 31 行占位），T7/T8 应绿。
 *          对 T7 的改坏实证见 handoff/S06-song-panel/report.md §⑤。
 *
 * 测试不依赖框架夹具、不改既有断言；门禁在干净 HEAD worktree 里跑，
 * 避免 live 目录的 gitignored 运行期文件造成假红。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 从任意位置向上找到插件仓根（三件套同时存在才算，位置无关）。 */
function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根（index.json / scripts/build-index.mjs / test/ext-contract.mjs 三件套不齐）');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const PAGE_FILE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's06-snap-'));
  const snap = path.join(base, 'wt');
  const add = spawnSync('git', ['worktree', 'add', '--detach', '--quiet', snap, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (add.status !== 0) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
    return { status: add.status, stdout: '', stderr: add.stderr || '' };
  }
  try { return fn(snap); } finally {
    spawnSync('git', ['worktree', 'remove', '--force', snap], { cwd: ROOT, encoding: 'utf8' });
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力 */ }
  }
}

const INTERACTIVE_RE = /<(input|select|textarea|button)\b[^>]*>/gi;
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};

/* ------------------------------------------------------------------ */
/* T1 五块结构                                                         */
/* ------------------------------------------------------------------ */
test('T1 page.html 含五块结构标识（引擎/音色/声音/音源/试唱任务），不是占位页', () => {
  const html = page();
  const panels = [...html.matchAll(/\bdata-panel\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  for (const key of ['engine', 'voices', 'sound', 'source', 'test']) {
    assert.ok(panels.includes(key), `缺少 data-panel="${key}" 块（当前：${panels.join(',') || '无'}）`);
  }
  assert.ok(!/骨架已就绪|后续任务填充|只作占位说明|不提供任何控件/.test(html), '仍是 S02 占位文案，未换成真面板');
  assert.ok(html.length > 4000, `page.html 只有 ${html.length} 字节，疑似仍是占位页`);
});

/* ------------------------------------------------------------------ */
/* T2 动作协议：extensions.ui.action + 九动作名一致                     */
/* ------------------------------------------------------------------ */
test('T2 面板走 POST /roost/api/quick 的 extensions.ui.action，且九个 action 名与 plugin.json 一致', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  assert.match(js, /\/roost\/api\/quick/, '未走面板 quick 网关');
  assert.match(js, /extensions\.ui\.action/, '未调 extensions.ui.action');
  for (const id of ACTION_IDS) {
    assert.match(js, new RegExp(`action\\(\\s*['"]${id}['"]`), `未调用动作 ${id}`);
  }
  assert.equal(ACTION_IDS.length, 9, `plugin.json 应有九个动作，实际 ${ACTION_IDS.length}`);
});

/* ------------------------------------------------------------------ */
/* T3 进页预拉 status                                                  */
/* ------------------------------------------------------------------ */
test('T3 进页即预拉 status（boot 初始化里调用，不是只在按钮点击时拉）', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const boot = js.match(/async function boot\s*\([\s\S]*?\n\s*\}/);
  assert.ok(boot, '缺少 async function boot() 初始化函数');
  assert.match(boot[0], /loadStatus\(\)/, 'boot() 未预拉 status（应调 loadStatus）');
  const status = js.match(/async function loadStatus\s*\([\s\S]*?\n\s*\}/);
  assert.ok(status, '缺少 loadStatus()');
  assert.match(status[0], /action\(\s*['"]status['"]/, 'loadStatus() 未调 status 动作');
  assert.match(js, /\bvoid boot\(\)\s*;/, '页面加载后未触发 boot()（void boot(); 缺失）');
  assert.ok(js.indexOf('void boot()') < js.indexOf('function boot') + 100000, 'boot() 调用位置异常');
});

/* ------------------------------------------------------------------ */
/* T4 未加载数据时硬拦保存                                             */
/* ------------------------------------------------------------------ */
test('T4 status 未加载成功时保存按钮 disabled 且 saveConfig 硬拦', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const saveBtn = [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]).find((t) => /\bdata-role\s*=\s*"save"/.test(t));
  assert.ok(saveBtn, '缺少 data-role="save" 保存按钮');
  assert.match(saveBtn, /\bdisabled\b/, '保存按钮初始未 disabled（空草稿会覆盖真配置）');
  assert.match(js, /\bconfigReady\s*=\s*false/, '缺少 configReady=false 初始门闩');
  const save = js.slice(js.indexOf('async function saveConfig'), js.indexOf('async function loadStatus'));
  assert.ok(save.includes('async function saveConfig'), '缺少 saveConfig()');
  assert.match(save, /!configReady/, 'saveConfig 未在 status 未就绪时硬拦');
  assert.match(save, /extensions\.config\.save/, '保存未走 extensions.config.save');
});

/* ------------------------------------------------------------------ */
/* T5 install 带 confirm:true + 触发/轮询两段式                         */
/* ------------------------------------------------------------------ */
test('T5 install 带 confirm:true（防误触），并用 poll 轮询进度而非同步等待', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  assert.match(js, /action\(\s*['"]install['"]\s*,\s*\{[^}]*confirm\s*:\s*true/, 'install 未带 confirm:true');
  assert.match(js, /action\(\s*['"]install['"]\s*,\s*\{[^}]*poll\s*:\s*true/, '缺少 install poll 轮询请求');
  assert.match(js, /setInterval/, '没有定时器驱动轮询');
  assert.match(js, /20000|20_000/, 'api 未设置 20 秒超时');
  assert.match(js, /复制|copy/, '缺少复制报错入口');
});

/* ------------------------------------------------------------------ */
/* T6 无「只露不生效」：每个可见控件都绑到动作/配置键                   */
/* ------------------------------------------------------------------ */
/** S33：收集每个交互控件的 id 与 data-cfg / data-act / data-role 绑定（校验唯一绑定）。 */
function collectBindings(tags) {
  const cfgs = new Set();
  const acts = new Set();
  const roles = new Set();
  const ids = [];
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定（data-cfg/data-act/data-role），实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') cfgs.add(attr(tag, 'data-cfg'));
    if (bind[0] === 'data-act') acts.add(attr(tag, 'data-act'));
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  return { ids, cfgs, acts, roles };
}

test('T6 每个可见交互控件都有 id 且绑定 data-cfg/data-act/data-role，值都合法', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]);
  assert.ok(tags.length >= 18, `交互控件只有 ${tags.length} 个，疑似只露了少量假控件`);
  const { ids, cfgs, acts, roles } = collectBindings(tags);
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  for (const k of cfgs) assert.ok(CONFIG_KEYS.includes(k), `data-cfg="${k}" 不在 plugin.json 配置清单里`);
  for (const a of acts) assert.ok(ACTION_IDS.includes(a), `data-act="${a}" 不在九个动作里`);
  // 统一绑定器 + 逐控件引用：证明控件不是「只露不生效」
  assert.match(js, /querySelectorAll\(\s*['"]\[data-cfg\]/, '没有 [data-cfg] 统一绑定器');
  assert.match(js, /querySelectorAll\(\s*['"]\[data-act\]/, '没有 [data-act] 统一绑定器');
  assert.match(js, /extensions\.config\.get/, '进页未读配置（草稿无来源）');
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有任何处理`);
  }
  // 五块都要有可操作控件，不能某块只有标题
  for (const key of ['engine', 'voices', 'sound', 'source', 'test']) {
    const seg = html.split(`data-panel="${key}"`)[1]?.split('</section>')[0] || '';
    assert.ok(INTERACTIVE_RE.test(seg), `data-panel="${key}" 块内没有可操作控件`);
    INTERACTIVE_RE.lastIndex = 0;
  }
});

/* ------------------------------------------------------------------ */
/* T7 全仓 ext-contract + 干净检出 build-index --check（回归锁）        */
/* ------------------------------------------------------------------ */
test('T7 全仓 ext-contract 与干净检出 build-index --check 均绿（回归锁）', () => {
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
});

/* ------------------------------------------------------------------ */
/* T8 既有 S02/S03/S04/S05 四套测试零回归                              */
/* ------------------------------------------------------------------ */
test('T8 既有 contract/audio-layer/engines/pipeline 四套测试零回归', () => {
  for (const f of ['contract.mjs', 'audio-layer.mjs', 'engines.mjs', 'pipeline.mjs']) {
    const r = spawnSync(process.execPath, [path.join(EXT, 'test', f)], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    assert.equal(r.status, 0, `${f} 退出码 ${r.status}\nSTDOUT:\n${(r.stdout || '').slice(-3000)}\nSTDERR:\n${(r.stderr || '').slice(-3000)}`);
  }
});
