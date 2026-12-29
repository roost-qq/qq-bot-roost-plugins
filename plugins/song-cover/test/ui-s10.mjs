#!/usr/bin/env node
/**
 * S10 · 面板只跟随宿主 / 新布局 / SVC 双引擎 / 接入宿主共享功能包 FFmpeg 测试（T1–T12）
 * ==================================================================================
 * 跑法：node plugins/song-cover/test/ui-s10.mjs
 *
 * T1–T10 覆盖 S10 新行为；T11/T12 是回归锁（基线本来就绿，改后仍绿）：
 * 干净 HEAD worktree 的 build-index --check + ext-contract、真机声明与无 CRLF。
 *
 * 修前必红：把本文件单独放到基线 5f2b75d 的独立 worktree（只放新测试）跑，
 *          T1–T10 应红（旧面板带外观两档 / 无 SVC 字段显隐 / 无 resolveFfmpeg /
 *          pipeline 不上报 ffmpegSource / actions 不传 env / applio 不识别共享 /
 *          文档缺 S10 内容），T11/T12 应绿。原始输出见 handoff/S10-songcover-ui-svc-shareddeps/red-before.txt。
 *
 * 跨平台（CI Ubuntu + Windows）：临时目录用 os.tmpdir()，网络全部 mock（注入 fetchImpl），
 * 不起真实 HTTP 服务；不重跑既有套件（align.mjs T13 / commands.mjs T11 已覆盖）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const LIB = path.join(EXT, 'lib');
const ENGINES = path.join(LIB, 'engines');
const PAGE_FILE = path.join(EXT, 'page.html');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
const importFresh = (p) => import(pathToFileURL(p).href + `?t=${Date.now()}_${Math.random()}`);
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `s10-${tag}-`));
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

/** 在干净 HEAD worktree 里跑门禁（live 目录的 gitignored 运行期文件会假红）。 */
function withCleanWorktree(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 's10-snap-'));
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

/** 建一套宿主共享功能包目录：win32-x64/ffmpeg.exe 与 linux-x64/ffmpeg（跨平台都可用）。 */
function fakeSharedDeps() {
  const deps = tmp('deps');
  writeFile(path.join(deps, 'node_modules', '@ffmpeg-installer', 'win32-x64', 'ffmpeg.exe'), 'FAKE-FFMPEG-WIN');
  writeFile(path.join(deps, 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg'), 'FAKE-FFMPEG-LINUX');
  return deps;
}
function sharedPathOf(deps, platform = process.platform, arch = process.arch) {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  const name = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  return path.join(deps, 'node_modules', '@ffmpeg-installer', `${platform}-${a}`, name);
}

/* --------------------------- 离线 mock 工厂 --------------------------- */

function fakeEngines({ ready = true } = {}) {
  const mk = (id, engine) => ({
    id, engine,
    probe: () => ({ ready, parts: { python: ready, engine: ready }, message: ready ? 'ok' : '环境未装好' }),
    voices: () => [{ id: engine === 'svc' ? 'svc1' : 'voice1', engine, backend: id, hasIndex: false }],
    explainError: (m) => String(m),
    convert: async ({ output }) => { writeFile(output, 'FAKE-WAV-DATA'); return output; },
  });
  const rvc = mk('applio', 'rvc');
  const svc = mk('svc-ddsp', 'svc');
  return { 'applio': rvc, 'rvc-webui': rvc, 'svc-ddsp': svc, sovits: svc };
}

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

const baseConfig = () => ({
  engine: 'rvc', rvcBackend: 'applio', svcBackend: 'ddsp', envRoot: '',
  maxVoiceSec: 60, clipStart: 'auto', vocalVolume: 1, instVolume: 0.8,
  autoPitch: false, pitch: 0, selfVoice: 'female', acapella: false,
  neteaseCookie: '', keepWork: true, timeoutMin: 20,
  separatorModel: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt',
});

/** 完整可注入 deps：真实 pipeline 编排 + 假引擎/队列/audio/separator/delivery/netease + 记录 runProc。 */
function pipeHarness(extra = {}) {
  const dir = extra.dir || tmp('pipe');
  const queue = extra.queue || fakeQueue();
  const runCalls = [];
  const deps = {
    getConfig: () => ({ ...baseConfig(), ...(extra.config || {}) }),
    dir,
    env: extra.env || {},
    apiUrl: '',
    token: '',
    engines: fakeEngines({ ready: extra.ready !== false }),
    queue,
    separator: {
      separate: async (input, d) => {
        const v = path.join(d || dir, 'vocals.wav');
        const i = path.join(d || dir, 'inst.wav');
        writeFile(v, 'VOCALS');
        writeFile(i, 'INST');
        return { vocals: v, inst: i };
      },
    },
    delivery: { sendVoice: async () => ({ ok: true, id: 'm1' }) },
    netease: {
      searchSongs: async (q) => [{ id: 'n1', name: String(q || '测试歌'), artists: '', vip: false, durationSec: 200 }],
      songUrl: async () => ({ url: 'https://example.test/song.mp3', trial: false }),
      account: async () => ({ ok: true }),
    },
    audio: {
      probeDuration: async () => 200,
      readPcm: async () => null,
      meanVolume: async () => -20,
      medianF0: () => 220,
      mixArgs: () => ['-y', '-i', 'vocals.wav', 'out.wav'],
      fadeArgs: () => 'afade=t=in',
      encodeSilk: async () => ({ silk: Buffer.from('SILK'), durationSec: 30, rms: 100 }),
    },
    segment: {
      validateSongClip: () => ({ ok: true, clip: null }),
      clipWindow: (duration, max) => ({ start: 0, length: Math.min(duration, max) }),
      clipCacheParts: (clip, cfg) => [cfg.maxVoiceSec, cfg.clipStart],
      clipFade: () => '',
    },
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') }),
    runProc: async (cmd, args, opts) => { runCalls.push({ cmd: String(cmd), args: args.map(String), opts }); return ''; },
    log: () => {},
    now: () => Date.now(),
    onNotice: () => {},
  };
  return { deps, dir, queue, runCalls };
}

/* ------------------------------------------------------------------ */
/* T1 只跟随宿主                                                        */
/* ------------------------------------------------------------------ */
test('T1 page.html 只跟随宿主：无外观切换/存储/消息监听，15 个宿主 token 直接映射，无失效 token', () => {
  const html = page();
  for (const gone of ['appearance-pick', 'data-appearance', 'dataset.appearance', 'song-cover.appearance', 'value="self"', 'localStorage']) {
    assert.ok(!html.includes(gone), `page.html 不应再含外观切换相关「${gone}」`);
  }
  assert.ok(!/html\[data-appearance/.test(html), '不应再有 html[data-appearance] CSS 块');
  assert.ok(!/roost:theme|roost-themed/.test(html), '不应再监听/兜底宿主主题消息与类名');
  for (const token of HOST_THEME_TOKENS) {
    assert.ok(html.includes(token), `page.html 应引用宿主主题 token ${token}`);
  }
  assert.match(html, /--sc-ink\s*:\s*var\(\s*--dsw-alias-label-primary/, 'CSS 应直接把 --dsw-alias-label-primary 映射到 --sc-ink');
  assert.ok(!html.includes('--dsw-alias-background-secondary'), '不应出现失效 token --dsw-alias-background-secondary');
});

/* ------------------------------------------------------------------ */
/* T2 新布局结构                                                        */
/* ------------------------------------------------------------------ */
test('T2 新布局（S31 单页）：页首 eyebrow/大标题/右侧按钮/停用横幅/五张卡片/renderEngine/syncEngineUi', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  assert.match(html, /class="eyebrow"/, '页首应有 class="eyebrow"');
  assert.ok(html.includes('<h1>翻唱</h1>'), '页首应有 <h1>翻唱</h1>');
  assert.ok(html.includes('id="headStatus"'), '页首应有 #headStatus');
  const refresh = tags.find((t) => attr(t, 'id') === 'btn-refresh-status');
  assert.ok(refresh && attr(refresh, 'data-role') === 'refresh-status', '应有 #btn-refresh-status（data-role="refresh-status"）');
  const probe = tags.find((t) => attr(t, 'id') === 'btn-probe');
  assert.ok(probe && attr(probe, 'data-act') === 'probe', '应有 #btn-probe（data-act="probe"）');
  const save = tags.find((t) => attr(t, 'id') === 'btn-save');
  assert.ok(save && attr(save, 'data-role') === 'save' && /\bdisabled\b/.test(save), '应有 #btn-save（data-role="save" 且初始 disabled）');
  assert.ok(html.includes('id="disabledBanner"'), '应有 #disabledBanner 停用横幅');
  assert.match(js, /disabledBanner/, '脚本应引用 disabledBanner 切换横幅');

  // S31：单页 5 张卡片顺序展示（不再有 data-panel/tab 切换），每张卡片都有可操作控件
  assert.ok(!/\bdata-panel\s*=/.test(html), 'S31 单页不应再有 data-panel 切换块');
  for (const id of ['engineTitle', 'voicesTitle', 'soundTitle', 'sourceTitle', 'testTitle']) {
    assert.ok(html.includes(`id="${id}"`), `应有卡片标题 #${id}`);
  }
  const cards = html.split('<section class="card"').slice(1).map((x) => x.split('</section>')[0]);
  assert.ok(cards.length >= 5, `应有 ≥5 张卡片，实得 ${cards.length}`);
  for (const seg of cards) {
    assert.ok(INTERACTIVE_RE.test(seg), '每张卡片内应有可操作控件');
    INTERACTIVE_RE.lastIndex = 0;
  }
  assert.match(js, /function\s+renderEngine\s*\(/, '脚本应含 renderEngine');
  assert.match(js, /function\s+syncEngineUi\s*\(/, '脚本应含 syncEngineUi');
});

/* ------------------------------------------------------------------ */
/* T3 SVC 适配静态                                                      */
/* ------------------------------------------------------------------ */
test('T3 Applio + 云端引擎：引擎选项/引擎卡片/字段显隐/引擎说明/音色格式/安装按钮/LAMP_LABELS', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  const tags = tagsOf(html);
  const eng = tags.find((t) => attr(t, 'id') === 'cfg-engine');
  assert.ok(eng && /^<select\b/i.test(eng), '应有 <select id="cfg-engine">');
  assert.match(html, /<option\s+value="rvc"\s*>\s*Applio/, '应有 value="rvc" 且含 Applio 的 option');
  assert.match(html, /<option\s+value="cloud"\s*>\s*云端/, '应有 value="cloud" 且含 云端的 option');
  assert.ok(!/<option\s+value="svc"/.test(html), 'S31 起不应再有 svc 选项');
  for (const id of ['engineCardRvc', 'row-rvcBackend', 'row-rvcVoice', 'engineDesc', 'cloudFields', 'applioUiBox']) {
    assert.ok(html.includes(`id="${id}"`), `页面应有 #${id}`);
  }
  assert.ok(!html.includes('id="engineCardSvc"'), 'SVC 卡片应已删除');
  assert.ok(!html.includes('id="row-svcBackend"') && !html.includes('id="row-svcVoice"'), 'SVC 字段应已删除');
  assert.match(js, /syncEngineUi\s*\(/, '脚本应引用 syncEngineUi');
  for (const must of ['Applio', '云端', '.pth', '.index', 'zip', '一键安装', '检查并更新 Applio']) {
    assert.ok(html.includes(must), `page.html 应含「${must}」`);
  }
  for (const gone of ['DDSP-SVC', 'so-vits-svc', 'G_*.pth', '准备 SVC 环境']) {
    assert.ok(!html.includes(gone), `page.html 不应再含「${gone}」`);
  }
  const lamp = js.match(/const\s+LAMP_LABELS\s*=\s*\{([\s\S]*?)\}/);
  assert.ok(lamp, '脚本应有 LAMP_LABELS 表');
  for (const key of ['inference', 'checkpoint', 'main', 'contentvec', 'nsfHifigan', 'rmvpe']) {
    assert.match(lamp[1], new RegExp(`\\b${key}\\s*:`), `LAMP_LABELS 应含 ${key}`);
  }
});

/* ------------------------------------------------------------------ */
/* T4 音色区提示与控件                                                  */
/* ------------------------------------------------------------------ */
test('T4 音色区：Applio 训练/合规提示 / accept 含 pth+index+zip / 目标下拉与 enabled / 九动作齐全', () => {
  const html = page();
  const js = SCRIPTS_OF(html);
  for (const must of ['Applio 训练产物', '合规红线', '授权']) {
    assert.ok(html.includes(must), `page.html 应含音色提示「${must}」`);
  }
  const fileTag = tagsOf(html).find((t) => attr(t, 'id') === 'voice-file');
  assert.ok(fileTag, '应有 #voice-file');
  const accept = attr(fileTag, 'accept') || '';
  for (const ext of ['.zip', '.pth', '.index']) {
    assert.ok(accept.includes(ext), `#voice-file accept 应含 ${ext}：${accept}`);
  }
  const tags = tagsOf(html);
  const target = tags.find((t) => attr(t, 'data-role') === 'target-pick');
  assert.ok(target && /^<select\b/i.test(target), '应有 data-role="target-pick" 的 select');
  const chat = tags.find((t) => attr(t, 'id') === 'chat-id');
  assert.ok(chat && !/\bvalue\s*=\s*"owner"/.test(chat), '应有 #chat-id 且不写死 owner');
  const en = tags.find((t) => attr(t, 'data-cfg') === 'enabled');
  assert.ok(en && attr(en, 'type') === 'checkbox', '应有 data-cfg="enabled" checkbox');

  const actionIds = (MANIFEST.ui?.actions || []).map((a) => a.id);
  assert.equal(actionIds.length, 9, 'plugin.json 应有九个动作');
  for (const id of actionIds) {
    assert.match(js, new RegExp(`action\\(\\s*['"]${id}['"]`), `脚本未调用动作 ${id}`);
  }
});

/* ------------------------------------------------------------------ */
/* T5 envcheck.resolveFfmpeg / sharedFfmpegPath                         */
/* ------------------------------------------------------------------ */
test('T5 envcheck.resolveFfmpeg/sharedFfmpegPath：共享 win/linux、显式存在、显式不存在不回退、PATH、全无', async () => {
  const ec = await importFresh(path.join(LIB, 'envcheck.mjs'));
  assert.equal(typeof ec.resolveFfmpeg, 'function', 'envcheck.mjs 应导出 resolveFfmpeg');
  assert.equal(typeof ec.sharedFfmpegPath, 'function', 'envcheck.mjs 应导出 sharedFfmpegPath');

  const base = tmp('env');
  const deps = fakeSharedDeps();
  const winFf = path.join(deps, 'node_modules', '@ffmpeg-installer', 'win32-x64', 'ffmpeg.exe');
  const linuxFf = path.join(deps, 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg');

  assert.deepEqual(ec.resolveFfmpeg({ ROOST_DEPS_DIR: deps, PATH: '' }, 'win32', 'x64'), { ok: true, path: winFf, source: 'shared' });
  assert.deepEqual(ec.resolveFfmpeg({ ROOST_DEPS_DIR: deps, PATH: '' }, 'linux', 'x64'), { ok: true, path: linuxFf, source: 'shared' });
  assert.equal(ec.ffmpegOk({ ROOST_DEPS_DIR: deps, PATH: '' }, 'win32'), true);
  assert.equal(ec.sharedFfmpegPath('', 'win32', 'x64'), '');
  assert.equal(ec.sharedFfmpegPath(path.join(base, 'no-deps'), 'win32', 'x64'), '');

  // 显式存在 → explicit（优先于共享）
  const explicit = path.join(base, 'my-ffmpeg');
  writeFile(explicit, 'X');
  assert.deepEqual(ec.resolveFfmpeg({ SONG_COVER_FFMPEG: explicit, ROOST_DEPS_DIR: deps, PATH: '' }, 'win32', 'x64'), { ok: true, path: explicit, source: 'explicit' });

  // 显式设了但不存在 → 不可用，不回退共享/PATH
  const missing = path.join(base, 'nope-ffmpeg');
  const pathBin = path.join(base, 'path-bin');
  writeFile(path.join(pathBin, 'ffmpeg'), 'X');
  writeFile(path.join(pathBin, 'ffmpeg.exe'), 'X');
  const rMiss = ec.resolveFfmpeg({ SONG_COVER_FFMPEG: missing, ROOST_DEPS_DIR: deps, PATH: pathBin }, 'linux', 'x64');
  assert.equal(rMiss.ok, false, '显式不存在应 ok:false');
  assert.equal(rMiss.source, '', '显式不存在应 source:""');
  assert.equal(rMiss.path, '', '显式不存在应 path:""');
  assert.equal(ec.ffmpegOk({ SONG_COVER_FFMPEG: missing, ROOST_DEPS_DIR: deps, PATH: pathBin }, 'linux'), false, '显式不存在时 ffmpegOk 应为 false 且不回退');

  // 仅 PATH 有（平台与临时目录路径风格一致，避免 Windows 盘符被 POSIX 冒号切分）
  const pathExe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const rPath = ec.resolveFfmpeg({ PATH: pathBin, PATHEXT: '.EXE' }, process.platform, 'x64');
  assert.equal(rPath.ok, true);
  assert.equal(rPath.source, 'path');
  assert.equal(rPath.path, path.join(pathBin, pathExe), 'path 应为实际命中文件');
  const rWinPath = ec.resolveFfmpeg({ PATH: pathBin, PATHEXT: '.EXE' }, 'win32', 'x64');
  assert.equal(rWinPath.ok, true);
  assert.equal(rWinPath.source, 'path');
  assert.equal(rWinPath.path, path.join(pathBin, 'ffmpeg.exe'), 'win32 应命中 ffmpeg.exe');

  // 全无
  assert.deepEqual(ec.resolveFfmpeg({ PATH: '' }, 'linux', 'x64'), { ok: false, path: '', source: '' });
  assert.equal(ec.ffmpegOk({ PATH: '' }, 'linux'), false);
});

/* ------------------------------------------------------------------ */
/* T6 pipeline 使用共享 FFmpeg 并上报                                   */
/* ------------------------------------------------------------------ */
test('T6 pipeline 用共享 FFmpeg：status 上报 shared/path，截段/混音/淡出 runProc 首参=共享 ffmpeg；无则 false', async () => {
  const { createPipeline } = await importFresh(path.join(LIB, 'pipeline.mjs'));
  const depsDir = fakeSharedDeps();
  const expectFf = sharedPathOf(depsDir);
  writeFile(expectFf, 'FAKE-FFMPEG');

  {
    const h = pipeHarness({ env: { ROOST_DEPS_DIR: depsDir, PATH: '' } });
    const p = createPipeline(h.deps);
    const st = p.status();
    assert.equal(st.parts.ffmpeg, true, 'status().parts.ffmpeg 应为 true');
    assert.equal(st.ffmpegSource, 'shared', 'status().ffmpegSource 应为 shared');
    assert.equal(st.ffmpegPath, expectFf, 'status().ffmpegPath 应指向共享 ffmpeg');

    const r = await p.request({ song: '测试歌', chatId: 'group:1' }, true);
    assert.equal(r.ok, true, `request 应接下：${r.message}`);
    assert.equal(h.queue.pushed.length, 1);
    const done = await h.queue.pushed[0].run({ setStage() {} });
    assert.equal(done.ok, true, `任务应成功：${JSON.stringify(done)}`);
    assert.ok(h.runCalls.length >= 3, `应有截段/混音/淡出至少 3 次 runProc，实际 ${h.runCalls.length}`);
    for (const call of h.runCalls) {
      assert.equal(call.cmd, expectFf, `runProc 首参应为共享 ffmpeg，实得 ${call.cmd}`);
    }
  }

  {
    const h = pipeHarness({ env: {} });
    const p = createPipeline(h.deps);
    const st = p.status();
    assert.equal(st.parts.ffmpeg, false, '无共享/无显式/无 PATH 时 parts.ffmpeg 应为 false');
    assert.equal(st.ffmpegSource, '', '无来源时 ffmpegSource 应为空串');
    assert.equal(st.ffmpegPath, '', '无来源时 ffmpegPath 应为空串');
  }
});

/* ------------------------------------------------------------------ */
/* T7 actions-v5 把 env 传进 pipeline                                   */
/* ------------------------------------------------------------------ */
test('T7 actions-v5 传 env：inprocess env.ROOST_DEPS_DIR 生效上报 shared；无共享/PATH 时为空', async () => {
  const mod = await importFresh(path.join(EXT, 'actions-v5.mjs'));
  assert.equal(typeof mod.createActions, 'function');
  const depsDir = fakeSharedDeps();
  const expectFf = sharedPathOf(depsDir);
  writeFile(expectFf, 'FAKE-FFMPEG');

  const mk = (env) => mod.createActions({
    config: {},
    secrets: {},
    env,
    deps: {
      pipelineDeps: {
        engines: fakeEngines({ ready: true }),
        queue: fakeQueue(),
        audio: {
          probeDuration: async () => 200, readPcm: async () => null, meanVolume: async () => -20,
          medianF0: () => 220, mixArgs: () => ['-y', 'mix.wav'], fadeArgs: () => 'afade=t=in',
          encodeSilk: async () => ({ silk: Buffer.from('SILK'), durationSec: 30 }),
        },
        separator: { separate: async () => ({ vocals: 'v.wav', inst: 'i.wav' }) },
        delivery: { sendVoice: async () => ({ ok: true, id: 'm1' }) },
        netease: {
          searchSongs: async () => [],
          songUrl: async () => ({ url: '', trial: false }),
          account: async () => ({ ok: true }),
        },
        fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('MP3') }),
        runProc: async () => '',
        log: () => {},
        now: () => Date.now(),
      },
    },
  });

  {
    const actions = mk({ SONG_COVER_DATA_DIR: tmp('act1'), ROOST_DEPS_DIR: depsDir, PATH: '' });
    const r = await actions.status({ bootstrap: true });
    assert.equal(r.ok, true, `status 应成功：${JSON.stringify(r)}`);
    assert.equal(r.data.ffmpegSource, 'shared', `data.ffmpegSource 应为 shared，实得 ${r.data.ffmpegSource}`);
    assert.equal(r.data.parts.ffmpeg, true, 'data.parts.ffmpeg 应为 true');
    assert.equal(r.data.ffmpegPath, expectFf, 'data.ffmpegPath 应指向共享 ffmpeg');
  }
  {
    const actions = mk({ SONG_COVER_DATA_DIR: tmp('act2'), PATH: '' });
    const r = await actions.status({ bootstrap: true });
    assert.equal(r.ok, true);
    assert.equal(r.data.ffmpegSource, '', '无共享/PATH 时 ffmpegSource 应为空串');
    assert.equal(r.data.parts.ffmpeg, false, '无共享/PATH 时 parts.ffmpeg 应为 false');
  }
});

/* ------------------------------------------------------------------ */
/* T8 audio 可选 ffmpeg 参数                                            */
/* ------------------------------------------------------------------ */
test('T8 audio.mjs：用 resolveFfmpeg，probeDuration/readPcm/meanVolume 签名带可选 ffmpeg 参数', () => {
  const src = fs.readFileSync(path.join(LIB, 'audio.mjs'), 'utf8');
  assert.ok(src.includes('resolveFfmpeg'), 'audio.mjs 应使用 resolveFfmpeg');
  assert.match(src, /export\s+async\s+function\s+probeDuration\s*\(\s*file\s*,\s*ffmpeg\s*\)/, 'probeDuration(file, ffmpeg) 应带可选 ffmpeg');
  assert.match(src, /export\s+async\s+function\s+readPcm\s*\(\s*file\s*,\s*rate\s*,\s*ffmpeg\s*\)/, 'readPcm(file, rate, ffmpeg) 第三参应为 ffmpeg');
  assert.match(src, /export\s+async\s+function\s+meanVolume\s*\(\s*file\s*,\s*ffmpeg\s*\)/, 'meanVolume(file, ffmpeg) 应带可选 ffmpeg');
});

/* ------------------------------------------------------------------ */
/* T9 applio 安装第 4 步识别共享 FFmpeg                             */
/* ------------------------------------------------------------------ */
test('T9 applio.mjs：导入 resolveFfmpeg，安装日志区分宿主功能包/系统 PATH/自定义路径', () => {
  const src = fs.readFileSync(path.join(ENGINES, 'applio.mjs'), 'utf8');
  assert.match(src, /import\s*\{[^}]*\bresolveFfmpeg\b[^}]*\}\s*from\s*['"]\.\.\/envcheck\.mjs['"]/, 'applio 应从 envcheck 导入 resolveFfmpeg');
  for (const must of ['宿主功能包', '系统 PATH', '自定义路径']) {
    assert.ok(src.includes(must), `applio 安装日志应含「${must}」`);
  }
});

/* ------------------------------------------------------------------ */
/* T10 文档与清单                                                       */
/* ------------------------------------------------------------------ */
test('T10 文档：README 含只跟随宿主/SVC/GPT-SoVITS/功能包/ui-s10；CONTRACT 含 S10 追加；plugin.json 不变', () => {
  const readme = fs.readFileSync(path.join(EXT, 'README.md'), 'utf8');
  assert.ok(readme.includes('只跟随') || readme.includes('跟随面板'), 'README 应含「只跟随」或「跟随面板」');
  for (const must of ['DDSP-SVC', 'so-vits-svc', 'GPT-SoVITS', 'lib/envcheck.mjs', 'test/ui-s10.mjs']) {
    assert.ok(readme.includes(must), `README.md 应含「${must}」`);
  }
  assert.ok(readme.includes('ROOST_DEPS_DIR') || readme.includes('功能包'), 'README 应含 ROOST_DEPS_DIR 或 功能包');
  for (const stale of ['S02 骨架', '占位说明页', '不会真的翻唱']) {
    assert.ok(!readme.includes(stale), `README.md 不应含过时表述「${stale}」`);
  }
  const contract = fs.readFileSync(path.join(LIB, 'CONTRACT.md'), 'utf8');
  assert.ok(contract.includes('## S10 追加'), 'CONTRACT.md 应含「## S10 追加」');

  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'plugin.json'), 'utf8'));
  assert.deepEqual(m.scopes, ['state:read', 'message:write', 'mood:write', 'agent:write'], 'scopes 应仍为四项且顺序固定');
  assert.equal(m.version, '0.1.0', 'version 不 bump');
  const actions = (m.ui && m.ui.actions) || [];
  assert.equal(actions.length, 9, 'ui.actions 仍应恰 9 个');
  assert.deepEqual(actions.map((a) => a.id), ['status', 'probe', 'install', 'voices', 'search', 'account', 'test', 'job', 'resend'], '九动作 id 与顺序不动');
  assert.deepEqual(Object.keys(m.config || {}), [
    'enabled', 'engine', 'rvcBackend', 'svcBackend', 'envRoot', 'pypiMirror', 'rvcVoice', 'svcVoice',
    'pitch', 'autoPitch', 'selfVoice', 'maxVoiceSec', 'clipStart', 'vocalVolume', 'instVolume',
    'timeoutMin', 'keepWork', 'separatorModel', 'neteaseCookie',
    'cloudApiUrl', 'cloudApiKey', 'cloudModel', 'cloudMode',
  ], 'config 键集合不变（19 键）');
});

/* ------------------------------------------------------------------ */
/* T11 回归锁：干净 HEAD worktree build-index --check + ext-contract   */
/* ------------------------------------------------------------------ */
test('T11 回归锁：干净 HEAD worktree 里 build-index --check 绿、ext-contract 绿', () => {
  const idx = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'scripts', 'build-index.mjs'), '--check'], {
    cwd: snap, encoding: 'utf8', timeout: 120000,
  }));
  assert.equal(idx.status, 0, `build-index --check 退出码 ${idx.status}\nSTDOUT:\n${(idx.stdout || '').slice(-2000)}\nSTDERR:\n${(idx.stderr || '').slice(-2000)}`);
  const ext = withCleanWorktree((snap) => spawnSync(process.execPath, [path.join(snap, 'test', 'ext-contract.mjs')], {
    cwd: snap, encoding: 'utf8', timeout: 180000,
  }));
  assert.equal(ext.status, 0, `ext-contract 退出码 ${ext.status}\nSTDOUT:\n${(ext.stdout || '').slice(-2000)}\nSTDERR:\n${(ext.stderr || '').slice(-2000)}`);
});

/* ------------------------------------------------------------------ */
/* T12 真机声明 + 无 CRLF                                              */
/* ------------------------------------------------------------------ */
test('T12 真机声明：不做真实面板目视/真实 SVC 换声推理/真实 DSH 功能包装卸联动（替代：T1–T10 + mock + 源码走查）；插件无 CRLF', () => {
  // 真实面板目视检查、真实 SVC 换声推理、真实 DSH 功能包装/卸联动需宿主运行态与真实模型/安装动作，
  // 本套件不跑真机；替代验证：T1–T10 的静态/单元断言 + T6/T7 mock 真实路径断言 + 源码走查（见 report.md §⑦）。
  assert.ok(true, '真实面板目视、SVC 推理与功能包装卸联动未做，如实声明');
  const eol = spawnSync('git', ['ls-files', '--eol', 'plugins/song-cover'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(eol.status, 0, `git ls-files --eol 失败：${eol.stderr}`);
  assert.ok((eol.stdout || '').trim().length > 0, 'git ls-files 应列出插件受控文件');
  assert.ok(!/crlf/i.test(eol.stdout || ''), `plugins/song-cover 存在 CRLF：\n${(eol.stdout || '').split('\n').filter((l) => /crlf/i.test(l)).slice(0, 10).join('\n')}`);
});
