#!/usr/bin/env node
/**
 * S20 · Applio 一键更新 / 关闭界面 / 链接指南修整 / 网易云 Cookie 获取教程（T1–T12）
 * =====================================================================================
 * 跑法：node plugins/song-cover/test/ui-s20.mjs
 *
 * T1–T10 覆盖 S20 新行为（applioVersion / fetchLatestApplioCommit / updateApplio 成功、兼容核验、
 * 参数安全、updateCheck、update、uiStop、页面静态与状态）；T11/T12 是回归锁：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 离线 mock：不联网、不起真实进程/端口、不跑真实安装；临时目录用 os.tmpdir()。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

function findRoot(start) {
  let dir = start;
  for (;;) {
    const hit =
      fs.existsSync(path.join(dir, 'index.json')) &&
      fs.existsSync(path.join(dir, 'scripts', 'build-index.mjs')) &&
      fs.existsSync(path.join(dir, 'test', 'ext-contract.mjs'));
    if (hit) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('找不到插件仓根');
    dir = parent;
  }
}

const ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'plugins', 'song-cover');
const ENGINES = path.join(EXT, 'lib', 'engines');
const PAGE_FILE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const CONFIG_KEYS = Object.keys(MANIFEST.config || {});
const ACTION_IDS = (MANIFEST.ui?.actions || []).map((a) => a.id);
const APPLIO_COMMIT = 'c817f1f83f689ef72e0dfeb1c17ae990b9248506';
const LATEST_SHA = 'f3e49f56506e87b3045a140ae20e69c85c761dab';
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s20-${tag}-`));
const page = () => fs.readFileSync(PAGE_FILE, 'utf8');
const SCRIPTS_OF = (html) => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
const INTERACTIVE_RE = /<(input|select|textarea|button)\b[^>]*>/gi;
const tagsOf = (html) => [...html.matchAll(INTERACTIVE_RE)].map((m) => m[0]);
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
};
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function readText(p) {
  return fs.readFileSync(p, 'utf8');
}
function readJson(p, fallback = null) {
  try { return JSON.parse(readText(p)); } catch { return fallback; }
}
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's20-snap-'));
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
async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const HOST_THEME_TOKENS = [
  '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base', '--dsw-alias-bg-l1', '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary', '--dsw-alias-state-danger', '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill', '--dsw-alias-fill-secondary', '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary', '--dsw-alias-label-primary-foreground', '--dsw-alias-markdown-code-block',
];
const FORBIDDEN = [
  'appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance',
  'value="self"', 'localStorage', 'roost:theme', 'roost-themed', '--dsw-alias-background-secondary',
];

/** 造一份旧 Applio 目录（含用户数据），供更新保留/回滚验证。 */
function mkOldApplio(root, version = '3.7.0') {
  writeFile(path.join(root, 'Applio', 'core.py'), '# old applio\n');
  writeFile(path.join(root, 'Applio', 'requirements-engine.txt'), 'old-req\n');
  writeFile(path.join(root, 'Applio', 'assets', 'config_template.json'), JSON.stringify({ version }));
  writeFile(path.join(root, 'Applio', 'rvc', 'models', 'foo.pth'), 'OLD-MODEL-DATA');
  writeFile(path.join(root, 'Applio', 'logs', 'x'), 'OLD-LOG');
  writeFile(path.join(root, 'Applio', 'assets', 'config.json'), '{"user":"keep"}');
  writeFile(path.join(root, 'Applio', 'ffmpeg.exe'), 'OLD-FFMPEG');
  writeFile(path.join(root, 'Applio', 'ffprobe.exe'), 'OLD-FFPROBE');
}

/** 假 fetch：把更新包写到 dest 并回报进度；记录 urls 与 opts。 */
function mkZipFetch(calls) {
  return async (dest, urls, opts = {}) => {
    calls.push({ dest, urls: urls.map(String), opts });
    writeFile(dest, 'FAKE-ZIP-BYTES');
    opts.onProgress?.(10, 10);
  };
}

/** 假 runner：python -m zipfile -e 时在 tmpDir 下造出 Applio-<sha> 源码目录。 */
function mkExtractor({ core = '', req = true, version = '3.8.0' } = {}) {
  return async (cmd, args, opts = {}) => {
    assert.ok(args.includes('-m') && args.includes('zipfile') && args.includes('-e'), `应走 zipfile 解压：${args.join(' ')}`);
    const zip = String(args[args.indexOf('-e') + 1] || '');
    const dest = String(args[args.indexOf('-e') + 2] || '');
    assert.ok(zip.endsWith('.zip'), `zip 路径应 .zip：${zip}`);
    fs.mkdirSync(dest, { recursive: true });
    const inner = path.join(dest, 'Applio-' + path.basename(zip, '.zip'));
    const coreText = core || [
      '@click.command("preprocess")',
      '@click.command("extract")',
      '@click.command("train")',
      '@click.command("index")',
    ].join('\n');
    writeFile(path.join(inner, 'core.py'), coreText);
    if (req) writeFile(path.join(inner, 'requirements-engine.txt'), 'new-req\n');
    writeFile(path.join(inner, 'assets', 'config_template.json'), JSON.stringify({ version }));
    writeFile(path.join(inner, 'rvc', 'lib', 'tools', 'prerequisites_download.py'),
      'folder_mapping_list = {\n    "predictors/rmvpe.pt": "rvc/models/predictors/rmvpe.pt",\n}\n');
    fs.mkdirSync(path.join(inner, 'rvc', 'models'), { recursive: true });
    opts.onLine?.('解压完成');
    return '';
  };
}

function mkActions(mod, { dataDir, envRoot, deps = {} }) {
  return mod.createActions({
    config: { engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot, pypiMirror: 'off' },
    secrets: {},
    env: { SONG_COVER_DATA_DIR: dataDir, SONG_COVER_PYTHON: '', PATH: '' },
    root: EXT,
    deps: {
      fetch: async () => { throw new Error('offline: 不应联网'); },
      run: async () => '',
      killTree: () => {},
      ...deps,
    },
  });
}

/* ------------------------------------------------------------------ */
/* T1 applioVersion                                                     */
/* ------------------------------------------------------------------ */
test('T1 applioVersion：无 applio-commit.json 返回固定 commit + config_template.version；有文件返回记录的 commit', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const root = tmp('t1');
  writeFile(path.join(root, 'Applio', 'assets', 'config_template.json'), JSON.stringify({ version: '3.7.0' }));
  assert.deepEqual(mod.applioVersion(root), { commit: APPLIO_COMMIT, version: '3.7.0' });
  writeFile(path.join(root, 'applio-commit.json'), JSON.stringify({ commit: LATEST_SHA, updatedAt: 1700000000000 }));
  assert.deepEqual(mod.applioVersion(root), { commit: LATEST_SHA, version: '3.7.0' });
  // 无 config_template.json 不抛错
  const empty = tmp('t1-empty');
  assert.equal(mod.applioVersion(empty).commit, APPLIO_COMMIT);
});

/* ------------------------------------------------------------------ */
/* T2 fetchLatestApplioCommit                                           */
/* ------------------------------------------------------------------ */
test('T2 fetchLatestApplioCommit：注入 fetchImpl 返回 sha/date/message；网络异常返回 ok:false；不改文件', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const root = tmp('t2');
  writeFile(path.join(root, 'sentinel'), 'KEEP');
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    return {
      status: 200,
      json: async () => ({
        sha: LATEST_SHA,
        commit: { author: { date: '2026-12-27T10:00:00Z' }, message: 'Release 3.8.0\n\nbody' },
      }),
    };
  };
  const ok = await mod.fetchLatestApplioCommit({ fetchImpl });
  assert.equal(ok.ok, true);
  assert.equal(ok.sha, LATEST_SHA);
  assert.equal(ok.date, '2026-12-27T10:00:00Z');
  assert.ok(String(ok.message).includes('Release 3.8.0'));
  assert.equal(calls[0].url, 'https://api.github.com/repos/IAHispano/Applio/commits/main');
  assert.equal(readText(path.join(root, 'sentinel')), 'KEEP');
  assert.deepEqual(fs.readdirSync(root), ['sentinel'], 'fetchLatestApplioCommit 不应写任何文件');

  const bad = await mod.fetchLatestApplioCommit({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(bad.ok, false);
  assert.ok(typeof bad.message === 'string' && bad.message.length > 0);
  const badStatus = await mod.fetchLatestApplioCommit({ fetchImpl: async () => ({ status: 403, json: async () => ({}) }) });
  assert.equal(badStatus.ok, false);
});

/* ------------------------------------------------------------------ */
/* T3 updateApplio 成功路径                                             */
/* ------------------------------------------------------------------ */
test('T3 updateApplio 成功：用户模型/日志/配置/ffmpeg 保留、applio-commit.json 写入、返回 commit+version；临时文件清理', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const root = tmp('t3');
  mkOldApplio(root);
  const calls = [];
  const progress = [];
  const logs = [];
  const r = await mod.updateApplio(root, { pypiMirror: 'off' }, (s) => progress.push(String(s)), {
    targetCommit: LATEST_SHA,
    fetchImpl: mkZipFetch(calls),
    run: mkExtractor({ version: '3.8.0' }),
    fetchHead: async () => { throw new Error('offline'); },
    onLog: (s) => logs.push(String(s)),
    now: () => 1700000000000,
  });
  assert.equal(r.ok, true, `更新应成功：${JSON.stringify(r)}`);
  assert.equal(r.commit, LATEST_SHA);
  assert.equal(r.version, '3.8.0');
  assert.ok(String(r.message).includes('一键安装') && String(r.message).includes('模型与配置已保留'), `完成文案应含保留与后续提示：${r.message}`);
  assert.equal(calls.length, 1, '只应下载一次更新包');
  assert.ok(calls[0].urls.includes(`https://github.com/IAHispano/Applio/archive/${LATEST_SHA}.zip`));
  assert.ok(calls[0].urls.includes(`https://codeload.github.com/IAHispano/Applio/zip/${LATEST_SHA}`));
  assert.ok(progress.length > 0 && logs.length > 0, '进度与日志回调都应有输出');

  const applio = path.join(root, 'Applio');
  assert.equal(readText(path.join(applio, 'rvc', 'models', 'foo.pth')), 'OLD-MODEL-DATA', '用户模型应保留');
  assert.equal(readText(path.join(applio, 'logs', 'x')), 'OLD-LOG', '用户日志应保留');
  assert.equal(readText(path.join(applio, 'assets', 'config.json')), '{"user":"keep"}', '用户 config.json 应保留');
  assert.equal(readText(path.join(applio, 'ffmpeg.exe')), 'OLD-FFMPEG', 'ffmpeg.exe 应保留');
  assert.equal(readText(path.join(applio, 'ffprobe.exe')), 'OLD-FFPROBE', 'ffprobe.exe 应保留');
  assert.equal(readText(path.join(applio, 'assets', 'config_template.json')), '{"version":"3.8.0"}', '应使用新版源码');
  const commitFile = readJson(path.join(root, 'applio-commit.json'));
  assert.equal(commitFile.commit, LATEST_SHA);
  assert.equal(typeof commitFile.updatedAt, 'number');
  assert.ok(!fs.existsSync(path.join(root, 'applio-update-tmp')), '临时解压目录应清理');
  assert.ok(!fs.existsSync(calls[0].dest), '临时 zip 应清理');
  // 旧目录备份：成功清理以释放磁盘（或保留备份且含旧数据），两种设计都可接受
  const backups = fs.readdirSync(root).filter((n) => n.startsWith('Applio-backup-'));
  if (backups.length) assert.equal(readText(path.join(root, backups[0], 'rvc', 'models', 'foo.pth')), 'OLD-MODEL-DATA');
});

/* ------------------------------------------------------------------ */
/* T4 updateApplio 兼容核验失败                                          */
/* ------------------------------------------------------------------ */
test('T4 updateApplio 兼容核验失败：缺 index 子命令或 requirements-engine.txt → ok:false 含「不兼容」，原目录与用户文件完好、临时目录清理', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const cases = [
    { tag: 't4-core', core: '@click.command("preprocess")\n@click.command("extract")\n@click.command("train")\n', req: true },
    { tag: 't4-req', core: '', req: false },
  ];
  for (const c of cases) {
    const root = tmp(c.tag);
    mkOldApplio(root);
    const calls = [];
    const r = await mod.updateApplio(root, { pypiMirror: 'off' }, () => {}, {
      targetCommit: LATEST_SHA,
      fetchImpl: mkZipFetch(calls),
      run: mkExtractor({ core: c.core, req: c.req }),
      fetchHead: async () => { throw new Error('offline'); },
    });
    assert.equal(r.ok, false, `${c.tag} 应失败：${JSON.stringify(r)}`);
    assert.ok(String(r.message).includes('不兼容'), `${c.tag} 消息应含「不兼容」：${r.message}`);
    assert.equal(readText(path.join(root, 'Applio', 'core.py')), '# old applio\n', '原核心文件完好');
    assert.equal(readText(path.join(root, 'Applio', 'rvc', 'models', 'foo.pth')), 'OLD-MODEL-DATA', '原用户模型完好');
    assert.ok(!fs.existsSync(path.join(root, 'applio-update-tmp')), '临时解压目录应清理');
    if (calls[0]) assert.ok(!fs.existsSync(calls[0].dest), '临时 zip 应清理');
    assert.ok(!fs.existsSync(path.join(root, 'applio-commit.json')), '失败不应写 commit 文件');
  }
});

/* ------------------------------------------------------------------ */
/* T5 updateApplio 参数安全                                             */
/* ------------------------------------------------------------------ */
test('T5 updateApplio 参数安全：非 40 位 hex（含 ../、空串）拒绝且不调 fetch', async () => {
  const mod = await importFresh(path.join(ENGINES, 'applio.mjs'));
  const root = tmp('t5');
  mkOldApplio(root);
  for (const bad of ['../evil', '../../etc/passwd', '', 'abc123', LATEST_SHA.slice(0, 39), LATEST_SHA + '0', 'g'.repeat(40)]) {
    let fetchCalls = 0;
    const r = await mod.updateApplio(root, { pypiMirror: 'off' }, () => {}, {
      targetCommit: bad,
      fetchImpl: async () => { fetchCalls += 1; },
      run: async () => { throw new Error('不应解压'); },
      fetchHead: async () => { throw new Error('offline'); },
    });
    assert.equal(r.ok, false, `非法 commit「${bad}」应拒绝`);
    assert.equal(fetchCalls, 0, `非法 commit「${bad}」不应触发 fetch`);
    assert.equal(readText(path.join(root, 'Applio', 'core.py')), '# old applio\n');
  }
});

/* ------------------------------------------------------------------ */
/* T6 actions {updateCheck:true}                                        */
/* ------------------------------------------------------------------ */
test('T6 actions {updateCheck:true}：返回 current+latest 且不写 install.json/不下载；fetch 失败 → ok:false', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t6-data');
  const envRoot = tmp('t6-env');
  mkOldApplio(envRoot);
  writeFile(path.join(envRoot, 'applio-commit.json'), JSON.stringify({ commit: APPLIO_COMMIT, updatedAt: 1 }));
  let apiCalls = 0;
  const actions = mkActions(mod, {
    dataDir, envRoot,
    deps: {
      fetch: async (url) => {
        apiCalls += 1;
        assert.equal(String(url), 'https://api.github.com/repos/IAHispano/Applio/commits/main');
        return { status: 200, json: async () => ({ sha: LATEST_SHA, commit: { author: { date: '2026-12-27T00:00:00Z' }, message: 'up' } }) };
      },
    },
  });
  const r = await actions.install({ updateCheck: true });
  assert.equal(r.ok, true, `updateCheck 应 ok：${JSON.stringify(r)}`);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.current.commit, APPLIO_COMMIT);
  assert.equal(r.data.current.version, '3.7.0');
  assert.equal(r.data.latest.ok, true);
  assert.equal(r.data.latest.sha, LATEST_SHA);
  assert.equal(apiCalls, 1);
  assert.ok(!fs.existsSync(path.join(dataDir, 'install.json')), 'updateCheck 不写 install.json');
  assert.ok(!fs.existsSync(path.join(dataDir, 'install.log')), 'updateCheck 不写 install.log');

  const failActions = mkActions(mod, {
    dataDir, envRoot,
    deps: { fetch: async () => { throw new Error('ECONNRESET'); } },
  });
  const f = await failActions.install({ updateCheck: true });
  assert.equal(f.ok, true, 'wrap 层仍 ok:true');
  assert.equal(f.data.ok, false);
  assert.ok(typeof f.data.message === 'string' && f.data.message.length > 0);
});

/* ------------------------------------------------------------------ */
/* T7 actions {update:true,confirm:true}                                */
/* ------------------------------------------------------------------ */
test('T7 actions {update:true,confirm:true}：关运行中界面、running→done、install.log 有进度、commit 写入；无 confirm 拒绝', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t7-data');
  const envRoot = tmp('t7-env');
  mkOldApplio(envRoot);
  const kills = [];
  const downloaded = [];
  writeFile(path.join(dataDir, 'ui.json'), JSON.stringify({
    status: 'ready', ok: true, url: 'http://127.0.0.1:13049', pid: 4242, message: 'Applio 界面已启动',
  }));
  writeFile(path.join(dataDir, 'applio-ui.log'), 'OLD-UI-LINE\n');
  const actions = mkActions(mod, {
    dataDir, envRoot,
    deps: {
      killTree: (pid) => kills.push(pid),
      fetch: mkZipFetch(downloaded),
      run: mkExtractor({ version: '3.8.0' }),
    },
  });
  const noConfirm = await actions.install({ update: true, targetCommit: LATEST_SHA });
  assert.equal(noConfirm.ok, false, '无 confirm 应拒绝');
  assert.ok(String(noConfirm.message).includes('确认'));
  assert.equal(downloaded.length, 0, '无 confirm 不应下载');

  const started = await actions.install({ update: true, confirm: true, targetCommit: LATEST_SHA });
  assert.equal(started.ok, true, `update 应 ok：${JSON.stringify(started)}`);
  assert.equal(started.data.started, true);
  assert.ok(String(started.data.message).includes('进度每 2 秒自动刷新'));
  assert.deepEqual(kills, [4242], '更新前应杀运行中界面 pid');
  const uiDisk = readJson(path.join(dataDir, 'ui.json'));
  assert.equal(uiDisk.status, 'stopped', 'ui.json 应变 stopped');
  assert.ok(readText(path.join(dataDir, 'applio-ui.log')).includes('[停止]'), 'applio-ui.log 应追加 [停止] 行');

  const final = await waitFor(() => {
    const s = readJson(path.join(dataDir, 'install.json'));
    return s && s.status !== 'running' ? s : null;
  });
  assert.equal(final.status, 'done', `更新应 done：${JSON.stringify(final)}`);
  assert.ok(String(final.message).includes('一键安装'), `完成消息应提示一键安装补依赖：${final.message}`);
  assert.ok(Array.isArray(final.steps) && final.steps.some((s) => String(s).includes('下载 Applio 更新包')), `steps 应含更新进度：${JSON.stringify(final.steps)}`);
  const logText = readText(path.join(dataDir, 'install.log'));
  assert.ok(logText.includes('下载 Applio 更新包') || logText.includes('Applio 已更新'), `install.log 应含更新进度：${logText}`);
  assert.equal(readJson(path.join(envRoot, 'applio-commit.json')).commit, LATEST_SHA);
  assert.equal(readText(path.join(envRoot, 'Applio', 'rvc', 'models', 'foo.pth')), 'OLD-MODEL-DATA');
});

/* ------------------------------------------------------------------ */
/* T8 actions {uiStop:true}                                             */
/* ------------------------------------------------------------------ */
test('T8 actions {uiStop:true}：ready pid 4242 → killTree(4242)、ui.json stopped、消息含「已关闭」、日志追加 [停止]；未运行幂等', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  const dataDir = tmp('t8-data');
  const envRoot = tmp('t8-env');
  const kills = [];
  writeFile(path.join(dataDir, 'ui.json'), JSON.stringify({
    status: 'ready', ok: true, url: 'http://127.0.0.1:13049', pid: 4242, message: 'Applio 界面已启动',
  }));
  writeFile(path.join(dataDir, 'applio-ui.log'), 'OLD-UI-LINE\n');
  const actions = mkActions(mod, { dataDir, envRoot, deps: { killTree: (pid) => kills.push(pid), listPids: () => [], isAlive: () => false } });
  const r = await actions.install({ uiStop: true });
  assert.equal(r.ok, true);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.status, 'stopped');
  assert.ok(String(r.data.message).includes('已关闭'));
  assert.deepEqual(kills, [4242]);
  const ui = readJson(path.join(dataDir, 'ui.json'));
  assert.equal(ui.status, 'stopped');
  assert.equal(ui.url, '');
  assert.equal(typeof ui.finishedAt, 'number');
  assert.ok(readText(path.join(dataDir, 'applio-ui.log')).includes('[停止] 已关闭 Applio 界面（pid 4242）'));

  const again = await actions.install({ uiStop: true });
  assert.equal(again.ok, true);
  assert.equal(again.data.status, 'idle');
  assert.ok(String(again.data.message).includes('未在运行'));
  assert.deepEqual(kills, [4242], '未运行时不应再杀进程');

  const freshDir = tmp('t8-fresh');
  const freshActions = mkActions(mod, { dataDir: freshDir, envRoot, deps: { killTree: (pid) => kills.push(pid), listPids: () => [], isAlive: () => false } });
  const idle = await freshActions.install({ uiStop: true });
  assert.equal(idle.ok, true);
  assert.equal(idle.data.status, 'idle');
});

/* ------------------------------------------------------------------ */
/* T9 页面静态（按钮与教程）                                             */
/* ------------------------------------------------------------------ */
test('T9 页面静态：新按钮/版本提示/停止按钮/Cookie 教程；唯一 id 单绑定；ROLES；脚本字面量；外链与既有约束', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  assert.ok(html.includes('id="btn-applio-update"'), '应有 #btn-applio-update');
  assert.ok(html.includes('id="applioVersionHint"'), '应有 #applioVersionHint');
  assert.ok(html.includes('id="btn-stop-ui"'), '应有 #btn-stop-ui');
  assert.ok(/<details\b[^>]*id="cookieGuide"/.test(html), '#cookieGuide 应为 <details>');
  assert.ok(html.includes('怎么获取网易云 Cookie（MUSIC_U）？'), 'Cookie 教程标题应存在');

  const ids = [];
  const roles = new Set();
  const cfgs = new Set();
  const acts = new Set();
  for (const tag of tags) {
    const id = attr(tag, 'id');
    assert.ok(id && id.length > 1, `控件缺 id：${tag}`);
    ids.push(id);
    const bind = ['data-cfg', 'data-act', 'data-role'].filter((k) => attr(tag, k));
    assert.equal(bind.length, 1, `控件 ${id} 必须且只能有一种绑定，实际 ${bind.join(',') || '无'}`);
    if (bind[0] === 'data-cfg') cfgs.add(attr(tag, 'data-cfg'));
    if (bind[0] === 'data-act') acts.add(attr(tag, 'data-act'));
    if (bind[0] === 'data-role') roles.add(attr(tag, 'data-role'));
  }
  assert.equal(new Set(ids).size, ids.length, '控件 id 不许重复');
  assert.equal(CONFIG_KEYS.length, 24, 'plugin.json config 应仍 24 键');
  for (const k of cfgs) assert.ok(CONFIG_KEYS.includes(k), `data-cfg="${k}" 不在 24 键内`);
  for (const a of acts) assert.ok(ACTION_IDS.includes(a), `data-act="${a}" 不在九动作内`);
  assert.equal(ACTION_IDS.length, 9, 'plugin.json 9 actions 不变');
  const rolesMatch = js.match(/const\s+ROLES\s*=\s*\[([^\]]*)\]/);
  assert.ok(rolesMatch, '脚本应有 ROLES 数组');
  for (const role of roles) {
    assert.match(js, new RegExp(`['"]${role}['"]`), `data-role="${role}" 在脚本里没有带引号字面量`);
    assert.ok(rolesMatch[1].includes(`'${role}'`) || rolesMatch[1].includes(`"${role}"`), `ROLES 应含 ${role}`);
  }
  for (const r of ['applio-update', 'ui-stop']) assert.ok(rolesMatch[1].includes(`'${r}'`), `ROLES 应含 '${r}'`);

  for (const kw of [
    'updateCheck: true', 'update: true', 'uiStop: true', 'stopUiPoll',
    'music.163.com', 'MUSIC_U', 'registry.npmmirror.com/-/binary/python-build-standalone',
  ]) {
    assert.ok(js.includes(kw), `脚本应含「${kw}」`);
  }
  for (const gone of FORBIDDEN) assert.ok(!html.includes(gone), `page.html 不应含「${gone}」`);
  for (const token of HOST_THEME_TOKENS) assert.ok(html.includes(token), `page.html 应引用宿主 token ${token}`);
  assert.ok(html.includes('--sc-own-base'), 'page.html 应含 --sc-own-base');
  assert.doesNotThrow(() => new Function(js), '页面脚本应通过 new Function 语法检查');

  const anchors = [...html.matchAll(/<a\b[^>]*>/gi)].map((m) => m[0]);
  assert.ok(anchors.length >= 6, `页面应有多个外链，实际 ${anchors.length}`);
  for (const a of anchors) {
    assert.match(a, /href="https:\/\//, `外链应 https://：${a}`);
    assert.match(a, /\btarget="_blank"/, `外链应 target="_blank"：${a}`);
    assert.match(a, /\brel="noopener noreferrer"/, `外链应 rel="noopener noreferrer"：${a}`);
  }
  const mg = html.match(/<details\b[^>]*id="manualGuide"[^>]*>[\s\S]*?<\/details>/);
  assert.ok(mg, '应有 <details id="manualGuide">');
  for (const kw of [
    'requirements-engine.txt', '--no-index', 'pip download', 'f0G40k.pth', 'f0D40k.pth', 'rmvpe.pt',
    'contentvec', 'hf-mirror.com', 'separator-models', 'SONG_COVER_PYTHON', 'SONG_COVER_FFMPEG', 'Applio',
  ]) {
    assert.ok(mg[0].includes(kw), `#manualGuide 应保留关键词「${kw}」`);
  }
});

/* ------------------------------------------------------------------ */
/* T10 页面状态                                                         */
/* ------------------------------------------------------------------ */
test('T10 页面状态：btn-stop-ui 初始 hidden、ready/running 显示其余隐藏；stopped 不恢复轮询；更新后提示一键安装补依赖/预检', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const stopTag = tagsOf(html).find((t) => attr(t, 'id') === 'btn-stop-ui');
  assert.ok(stopTag && /\bhidden\b/.test(stopTag), '#btn-stop-ui 初始应 hidden');
  assert.ok(js.includes('btn-stop-ui'), '脚本应引用 btn-stop-ui');
  const renderUi = js.match(/function\s+renderUi\s*\([\s\S]*?\n  \}/);
  assert.ok(renderUi, '应有 renderUi');
  assert.ok(renderUi[0].includes("u.status === 'ready'") && renderUi[0].includes("u.status === 'running'"),
    'renderUi 应在 ready/running 显示停止按钮');
  assert.ok(renderUi[0].includes('setStopUiVisible') || renderUi[0].includes('btn-stop-ui'),
    'renderUi 应控制停止按钮显隐');
  const restoreUi = js.match(/function\s+restoreUi\s*\([\s\S]*?\n  \}/);
  assert.ok(restoreUi, '应有 restoreUi');
  assert.ok(restoreUi[0].includes("'stopped'"), 'restoreUi 应处理 stopped');
  const stoppedBranch = restoreUi[0].split("'stopped'")[1] || '';
  assert.ok(!stoppedBranch.includes('startUiPoll('), 'stopped 状态不应恢复轮询');
  assert.ok(js.includes('一键安装') && js.includes('补依赖/预检'), '更新后应提示点「一键安装」补依赖/预检');
  assert.ok(js.includes("action('install', { uiStop: true })"), '停止按钮应调 uiStop');
  assert.ok(js.includes("action('install', { update: true, confirm: true, targetCommit: latest.sha })"), '更新应带 targetCommit');
});

/* ------------------------------------------------------------------ */
/* T11 回归锁：干净 HEAD worktree build-index --check + ext-contract   */
/* ------------------------------------------------------------------ */
test('T11 回归锁：干净 HEAD worktree 的 build-index --check 绿、ext-contract 12/12 绿', () => {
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

/* ------------------------------------------------------------------ */
/* T12 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T12 真机声明 + 无 CRLF：真实 Applio 上游更新与真实界面停止未做（替代：T1–T10 离线 mock + 源码走查）；plugins/song-cover 无 crlf', () => {
  assert.ok(true, '真实 Applio 上游更新与真实界面停止未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  const bad = String(eol.stdout || '').split(/\r?\n/).filter((line) => line && /crlf/i.test(line));
  assert.deepEqual(bad, [], `plugins/song-cover 不应有 crlf 文件：\n${bad.join('\n')}`);
});
