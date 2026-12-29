#!/usr/bin/env node
/**
 * S17 · 安装日志区去重（隐藏旧版摘要）+ 统一 details 折叠箭头样式测试（T1–T4）
 * ==================================================================================
 * 跑法：node plugins/song-cover/test/ui-s17.mjs
 *
 * T1 去重：#installLogs 带 hidden、#installLogBox 不带 hidden、#installLogTail 仍在、summary 文案「安装摘要」且不含「旧版兼容」；
 * T2 箭头：隐藏原生三角 + summary::before 细 chevron（border-right/border-bottom/transform）+ details[open] 旋转 + cursor:pointer + hover 变色 + .guide summary 字重保留；
 * T3 页面静态回归：控件唯一 id + 单绑定、data-cfg 在 23 键内、ROLES 规则、无禁串、15 token、--sc-own-base 不变、脚本 new Function(js) 可解析、installLogs 仍在 details 内且 [hidden] 规则存在；
 * T4 回归锁：干净 HEAD worktree 的 build-index --check 退出 0 + ext-contract 12/12。
 *
 * 修前必红：把本文件单独放到基线 871d467 的独立 detached worktree 跑，T1–T3 应红、T4 应绿。
 * 离线：不联网、不起子进程；T4 依赖 git HEAD，需先 commit 再跑。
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
const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const CSS_OF = (html) => (html.match(/<style\b[^>]*>([\s\S]*?)<\/style>/i) || [])[1] || '';
const INTERACTIVE_RE = /<(input|select|textarea|button)\b[^>]*>/gi;
const tagsOf = (html) => [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]);
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's17-snap-'));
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

const HOST_THEME_TOKENS = [
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-l1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary',
  '--dsw-alias-state-danger',
  '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-fill-secondary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-markdown-code-block',
];
const FORBIDDEN = [
  'appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance',
  'value="self"', 'localStorage', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary',
];

/* ------------------------------------------------------------------ */
/* T1 去重：隐藏旧版安装摘要                                            */
/* ------------------------------------------------------------------ */
test('T1 去重：#installLogs 带 hidden、#installLogBox 不带 hidden、#installLogTail 仍在、summary 文案「安装摘要」且不含「旧版兼容」', () => {
  const html = page();
  const js = SCRIPTS_OF(html);

  const logsTag = html.match(/<details\b[^>]*\bid="installLogs"[^>]*>/);
  assert.ok(logsTag, '应有 <details id="installLogs">');
  assert.match(logsTag[0], /\bhidden\b/, `#installLogs 应静态带 hidden 属性：${logsTag[0]}`);

  const boxTag = html.match(/<div\b[^>]*\bid="installLogBox"[^>]*>/);
  assert.ok(boxTag, '应有实时日志控制台 #installLogBox');
  assert.ok(!/\bhidden\b/.test(boxTag[0]), `#installLogBox 不应带 hidden（实时日志要显示）：${boxTag[0]}`);

  assert.ok(html.includes('id="installLogTail"'), '应保留 #installLogTail 元素');

  const block = html.match(/<details\b[^>]*\bid="installLogs"[^>]*>[\s\S]*?<\/details>/);
  assert.ok(block, '应能匹配完整的 <details id="installLogs">…</details>');
  const summary = block[0].match(/<summary>([\s\S]*?)<\/summary>/);
  assert.ok(summary, '安装摘要 details 内应有 <summary>');
  assert.ok(summary[1].includes('安装摘要'), `summary 文案应含「安装摘要」：${summary[1]}`);
  assert.ok(!summary[1].includes('旧版兼容'), `summary 文案不应再含「旧版兼容」：${summary[1]}`);
  assert.ok(!block[0].includes('旧版兼容'), '安装摘要 details 内不应残留「旧版兼容」');
  assert.ok(block[0].includes('id="installLogTail"'), '#installLogTail 应仍在 #installLogs 的 details 内');

  // renderInstall 仍写入 #installLogTail（复制报错回退与既有测试依赖）
  assert.ok(js.includes('installLogTail'), '脚本应仍引用 installLogTail');
  assert.match(js, /\$\('installLogTail'\)/, "脚本应保留 $('installLogTail') 读取");
});

/* ------------------------------------------------------------------ */
/* T2 统一 details 折叠箭头样式                                        */
/* ------------------------------------------------------------------ */
test('T2 箭头：隐藏原生三角 + summary::before 细 chevron（border-right/border-bottom/transform/transition）+ details[open] 旋转 + cursor:pointer + hover 变色 + .guide summary 字重保留', () => {
  const html = page();
  const css = CSS_OF(html);
  assert.ok(css.length > 100, '应有内联 <style>');

  assert.match(css, /summary::-webkit-details-marker\s*\{[^}]*display\s*:\s*none/i, '应隐藏 WebKit 原生 details 三角（summary::-webkit-details-marker{display:none}）');
  assert.match(css, /(?:^|[}\s])summary\s*\{[^}]*list-style\s*:\s*none/i, 'summary 应设 list-style:none');

  const before = css.match(/(?:^|[}\s])summary::before\s*\{([^}]*)\}/);
  assert.ok(before, '应有 summary::before 规则画 chevron');
  const body = before[1];
  assert.match(body, /border-right\s*:/, 'summary::before 应有 border-right');
  assert.match(body, /border-bottom\s*:/, 'summary::before 应有 border-bottom');
  assert.match(body, /transform\s*:\s*rotate\(\s*-45deg\s*\)/, 'summary::before 应收起态旋转 -45deg');
  assert.match(body, /transition\s*:\s*transform\b/, 'summary::before 应有 transform 过渡');
  assert.match(body, /currentColor|var\(\s*--sc-muted\s*\)/, 'chevron 颜色应使用 currentColor 或 var(--sc-muted)');
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(body), `chevron 规则不应写死颜色：${body}`);

  assert.match(css, /details\[open\]\s*>\s*summary::before\s*\{[^}]*transform\s*:\s*rotate\(\s*45deg\s*\)/, '展开态应旋转 45deg（details[open] > summary::before）');

  assert.match(css, /(?:^|[}\s])summary\s*\{[^}]*cursor\s*:\s*pointer/i, 'summary 应保留 cursor:pointer');
  assert.match(css, /summary:hover\s*\{[^}]*color\s*:\s*var\(\s*--sc-(?:accent|ink)\s*\)/, 'summary:hover 应轻微变色（--sc-accent 或 --sc-ink）');
  assert.match(css, /\.guide summary\s*\{[^}]*font-weight\s*:\s*600/, '.guide summary{font-weight:600} 应保留');
});

/* ------------------------------------------------------------------ */
/* T3 页面静态回归                                                     */
/* ------------------------------------------------------------------ */
test('T3 页面静态回归：控件唯一 id + 单绑定、data-cfg 在 23 键内、ROLES 规则、无禁串、15 token、--sc-own-base 不变、脚本可解析、installLogs 在 details 内且 [hidden] 规则存在', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const css = CSS_OF(html);
  const tags = tagsOf(html);

  const ids = [];
  const roles = new Set();
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES 数组');
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定，实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') assert.ok(CONFIG_KEYS.includes(attr(tag, 'data-cfg')), `data-cfg="${attr(tag, 'data-cfg')}" 不在配置键内`);
    if (bind[0] === 'data-act') assert.ok(ACTION_IDS.includes(attr(tag, 'data-act')), `data-act="${attr(tag, 'data-act')}" 不在动作清单内`);
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有带引号字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }

  for (const gone of FORBIDDEN) assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应把 --dsw-alias-label-primary 映射到 --sc-ink');
  assert.ok(html.includes('--sc-own-base:#fff'), '浅色 --sc-own-base:#fff 应保持不变');
  assert.ok(html.includes('--sc-own-base:#16181c'), '深色 --sc-own-base:#16181c 应保持不变');

  // installLogs 仍在 <details> 内且 [hidden] 规则存在（不会被 CSS 强制显示）
  const block = html.match(/<details\b[^>]*\bid="installLogs"[^>]*>[\s\S]*?<\/details>/);
  assert.ok(block, 'installLogs 仍应是 <details> 元素');
  assert.ok(block[0].includes('id="installLogTail"'), '#installLogTail 仍在 installLogs 内');
  assert.match(css, /\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/, '应保留 [hidden]{display:none !important} 规则');

  for (const kw of ['网络不好？手动下载 / 离线安装', '音色模型从哪来', '一键安装']) {
    assert.ok(html.includes(kw), `page.html 应含关键词「${kw}」`);
  }

  assert.doesNotThrow(() => new Function(js), '页面脚本应通过 new Function 语法检查');
});

/* ------------------------------------------------------------------ */
/* T4 回归锁：干净 HEAD worktree build-index --check + ext-contract    */
/* ------------------------------------------------------------------ */
test('T4 回归锁：干净 HEAD worktree 的 build-index --check 退出 0、ext-contract 12/12 通过', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
  assert.match(String(ext.stdout || ''), /pass\s+12/, `ext-contract 应 12/12 通过：\n${String(ext.stdout || '').slice(-800)}`);
});
