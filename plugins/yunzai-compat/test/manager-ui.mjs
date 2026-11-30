/**
 * 管理页「启停开关 / 一键装喵喵」的静态契约。
 *
 * 这些都是 UI 层的连线：路由、导出、DOM id 少一个，按钮就是「点了没反应」，
 * 而且不会在任何日志里留下痕迹（2026-11-30 面板易用性审计时补）。
 *
 * 跑法：node --test test/manager-ui.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const managerSrc = read('lib/manager.mjs');
const bridgeSrc = read('lib/bridge.mjs');
const indexSrc = read('index.js');
const html = read('page/manager.html');

test('停止能力从 manager 导出、经 bridge 转出、由路由接住', () => {
  assert.match(managerSrc, /export async function stopRuntime \(\)/, 'manager 要有 stopRuntime');
  assert.match(managerSrc, /stopping = false;/, '停完要复位 stopping，否则再也起不来');
  assert.match(bridgeSrc, /\bstopRuntime,/, 'bridge 要转出 stopRuntime');
  assert.match(indexSrc, /stopRuntime,/, 'index 要导入 stopRuntime');
  assert.match(indexSrc, /registerRoute\('POST', '\/runtime\/stop'/, '要有停止路由');
});

test('面板只有一处启停开关（顶部），停止/启动各自调到对应路由', () => {
  assert.match(html, /id="top-runtime-toggle"/, '顶部开关按钮');
  assert.match(html, /id="top-runtime-state"/, '顶部状态文字');
  assert.match(html, /id="top-startup-mode"/, '顶部启动模式');
  assert.match(html, /api\(stopping \? '\/runtime\/stop' : '\/runtime\/start'/, '按当前状态选路由');
  /** 页签里那份重复的启动按钮/状态/下拉必须删掉，否则两个开关让人困惑 */
  assert.doesNotMatch(html, /id="btn-runtime-start"/, '页签里不该再有第二个启动按钮');
  assert.doesNotMatch(html, /id="runtime-state"/, '页签里不该再有第二份状态文字');
  assert.doesNotMatch(html, /id="startup-mode"/, '页签里不该再有第二个启动模式下拉');
});

test('一键装喵喵插件：按钮 + 固定 repo + 已装时改走 reload', () => {
  assert.match(html, /id="btn-install-miao"/, '要有按钮');
  assert.match(html, /yoimiya-kokomi\/miao-plugin/, 'repo 固定为喵喵官方源');
  assert.match(html, /pluginsCache\.some\(\(p\) => p\.id === 'miao-plugin'\)/, '已装时不重复下载');
});

/**
 * 三步引导：一次真实踩坑 —— refreshRuntimeState 里引用了 stepState，
 * 但声明写在它后面，页面一加载就抛 ReferenceError 被 catch 成「状态读取失败」，
 * 按钮文字卡在「启动」，用户看到的就是「启动按钮点了没反应」（2026-11-30）。
 */
test('步骤条的 stepState / renderSteps 有定义，且三处状态各自喂进来', () => {
  assert.match(html, /const stepState = \{ runtime: null, pair: null, guoba: null \}/, '状态对象要声明');
  assert.match(html, /function renderSteps \(\)/, '渲染函数要有定义');
  assert.match(html, /stepState\.runtime = Boolean\(st\.running\)/, '运行时状态来自 /status');
  assert.match(html, /stepState\.pair = bound\.length > 0/, '配对状态来自 /chats');
  assert.match(html, /stepState\.guoba = Boolean\(st\.installed\)/, '锅巴状态来自 /guoba/status');
});

test('面板易用性：配对引导、浮动 toast、更新预选、规则列截断、诊断入口都在', () => {
  assert.match(html, /id="chats-hint"/, '待配对时的醒目引导');
  assert.match(html, /\$\('chats-hint'\)\.hidden = !\(pending\.length && !bound\.length\)/, '有待配对才显示引导');
  assert.match(html, /id="toasts"/, '浮动 toast 容器');
  assert.match(html, /function toast\(msg/, 'log() 要同时冒 toast');
  assert.match(html, /  toast\(msg\);/, 'log() 要调用 toast');
  assert.match(html, /id="log-fold"/, '日志可折叠');
  assert.match(html, /checkUpdates\(p\.id\)/, '更新按钮带插件 id');
  assert.match(html, /cell-clip/, '规则列截断样式');
  assert.match(html, /id="btn-diag"/, '诊断按钮');
  assert.match(html, /id="btn-ask"/, '确认框测试按钮');
});

test('标题滑块与顶部按钮共用启停逻辑，状态同步', () => {
  assert.match(html, /id="head-runtime-toggle"/, '标题右侧要有滑块');
  assert.match(html, /class="switch head-switch"/, '滑块在通用 switch 之上加专用样式');
  assert.match(html, /\.head-switch:checked \{ background: var\(--ok\)/, '开=绿色');
  assert.match(html, /background: var\(--err\); border: 2px solid var\(--err\)/, '关=红色');
  assert.match(html, /\.head-switch \{\s*width: 60px; height: 30px/, '滑块加大到 60×30');
  assert.match(html, /\$\('head-runtime-toggle'\)\.checked = Boolean\(st\.running\)/, '滑块跟运行状态同步');
  assert.match(html, /async function toggleRuntime \(\)/, '启停动作抽成共用函数');
  assert.match(html, /\$\('top-runtime-toggle'\)\.onclick = toggleRuntime/, '顶部按钮走共用函数');
  assert.match(html, /\$\('head-runtime-toggle'\)\.onchange = function \(\)/, '滑块也走共用函数');
});

test('打开锅巴面板按钮常驻：装了就显示，点击现拉状态拿地址', () => {
  assert.doesNotMatch(html, /if \(st\.listening\) \{\s*acts\.append\(gBtn\('打开面板'/, '按钮不能再被 listening 挡住');
  assert.match(html, /acts\.append\(gBtn\('打开面板', 'primary', doOpenGuoba/, '装了就有打开按钮');
  assert.match(html, /if \(!url\) \{\s*try \{\s*const st = await api\('\/guoba\/status'\)/, '没地址时现拉一次状态');
});

test('弹窗被拦截不算失败：宿主已给可点击链接，别打「打开失败」', () => {
  const m = html.match(/async function openExternal\(url\) \{[\s\S]*?\n\}/);
  assert.ok(m, '要有 openExternal');
  const body = m[0];
  assert.match(body, /弹窗被拦截\|可点击的链接/, '识别宿主的兜底回执');
  /** 兜底分支要在「打开失败」之前 return，这样拦截不会误报失败 */
  const guard = body.indexOf('弹窗被拦截');
  const fail = body.indexOf('打开失败');
  assert.ok(guard >= 0 && fail >= 0 && guard < fail, '拦截判断必须在失败日志之前');
  assert.match(body, /宿主已在右下角给出「点这里打开」的链接/, '提示用户点兜底链接');
});

/**
 * TRSS 生态必装集适配（2026-11-30 审计）：三条根因各锁一条。
 */
test('补 TRSS 核心插件：other/system 内置并启动自愈', () => {
  const pathsSrc = read('lib/paths.mjs');
  assert.match(pathsSrc, /export function ensureCorePlugins/, '要有自愈函数');
  assert.ok(fs.existsSync(path.join(root, 'vendor', 'trss-core', 'other', 'restart.js')),
    '内置 other/restart.js（liangshi-calc 直接 import 它）');
  assert.ok(fs.existsSync(path.join(root, 'vendor', 'trss-core', 'system', 'master.js')),
    '内置 system 目录');
  assert.match(managerSrc, /ensureCorePlugins\(\)/, '启动流程要调用自愈');
});

test('TRSS-Plugin 可装：链接是官网时用已知仓库兜底', () => {
  const marketSrc = read('lib/market.mjs');
  assert.match(marketSrc, /TimeRainStarSky/, '已知仓库表含 TRSS-Plugin');
  assert.match(marketSrc, /knownRepoOf/, '有兜底函数');
  assert.match(marketSrc, /applyKnownRepos\(c\.items\)|applyKnownRepos\(items\)/, '缓存与新拉都要过一遍');
});

test('设置页能改 TRSS 核心配置（bot/group/redis…）', () => {
  const settingsSrc = read('lib/settings.mjs');
  assert.match(settingsSrc, /CORE_CONFIG_ID/, '要有核心配置伪 id');
  assert.match(settingsSrc, /path\.join\(runtimeDir\(\), 'config', 'config'\)/, '要映射到 runtime/config/config');
  assert.match(settingsSrc, /configDirOf/, 'YAML 读写要走 configDirOf');
  assert.match(indexSrc, /coreConfig:/, '/status 要带核心配置信息');
  assert.match(html, /optgroup/, '下拉框要有「核心」分组');
});

/** 面板 JS 必须能整体编译：内联 <script> 语法错了整个页面全是「点了没反应」 */
test('面板内联脚本语法可编译', () => {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, '要找得到内联 script');
  assert.doesNotThrow(() => new Function(m[1]), '脚本不能有语法错误');
});
