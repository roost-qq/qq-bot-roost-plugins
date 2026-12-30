/**
 * inprocess 面板动作（S05 接线）
 * ==============================
 * 宿主按清单 ui.entry 加载本文件，调 createActions({ config, secrets, env, root })
 * 拿到动作表；面板按 ui.actions 里的 id 逐个调用。
 *
 * 每个 action 都是真函数、返回 promise，resolve 成对象，绝不允许 undefined。
 * 九个动作全部接到 pipeline 上；job / status 额外读 **落盘** 的 jobs/state.json——
 * stdio 的 server.mjs 与 inprocess 的 actions 是**两个进程**，只读对方写下的文件，
 * 不读 pipeline 自己的内存队列（MEMORY-ext.md / CONTRACT.md §4）。
 *
 * 约定：无数据 / 缺参数时 fn 抛中文错误，wrap 统一转成 { ok:false, message }；
 * 拿到数据才返回给 wrap 包成 { ok:true, data }。这样既满足面板，又保持
 * S02 阶段「空环境九动作 ok:false」的既有断言不回归。
 */
import { join, basename, isAbsolute } from 'node:path';
import { existsSync, readFileSync, statSync, appendFileSync, copyFileSync, renameSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { atomicJson, ensureDir } from './lib/store.mjs';
import { createLogWriter, readLogDelta } from './lib/install-log.mjs';
import { stopApplioUiState } from './lib/applio-proc.mjs';
import { createPipeline } from './lib/pipeline.mjs';
import { currentConfig, dataDir, launcherDir, ROOT } from './lib/config.mjs';
import { pathsOf, readJson } from './lib/store.mjs';
import { readQueueState } from './lib/queue.mjs';
import { progressOf, queueWithPos } from './lib/progress.mjs';
import { parseSingCommand, chatIdFromMsg, SING_USAGE } from './lib/sing-command.mjs';
import { gateSing } from './lib/sing-perm.mjs';
import { fetchTargets } from './lib/hoststate.mjs';
import applio, {
  INSTALL_STEP_KEYS, INSTALL_STEPS, openApplioUi, ensureUiPrereqs,
  applioVersion, fetchLatestApplioCommit, updateApplio, openInBrowser, discoverVoices,
} from './lib/engines/applio.mjs';
import cloud from './lib/engines/cloud.mjs';

const wrap = (fn) => async (payload = {}, invocation = null) => {
  try {
    return { ok: true, data: await fn(payload, invocation) };
  } catch (e) {
    return { ok: false, message: String((e && e.message) || '动作失败') };
  }
};
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

/** S38/S39：job 动作的产物/历史管理子操作（无匹配返回 undefined，由默认 job 分支继续处理）。 */
function jobManagedOp(pipeline, p) {
  const op = String((p && p.op) || '');
  const ops = {
    artifacts: () => pipeline.listArtifacts(),
    'delete-artifact': () => pipeline.deleteArtifact(p.name),
    'clear-artifacts': () => pipeline.clearArtifacts(),
    'delete-history': () => pipeline.deleteHistory(p.taskId),
    'clear-history': () => pipeline.clearHistory(),
  };
  return ops[op] ? ops[op]() : undefined;
}

/** S29：复制文件到目标路径（先写临时文件再 rename，避免中断留下半个模型）。 */
function copyAtomic(src, dest) {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    copyFileSync(src, tmp);
    renameSync(tmp, dest);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* 尽力 */ }
    throw e;
  }
}

export function createActions({ config = {}, secrets = {}, env = {}, root = ROOT, log = () => {}, deps = {} } = {}) {
  // S14：cloudApiKey 是 secret 字段（lib/config.mjs 只合入 neteaseCookie，不在本次白名单内），
  // 这里在归一化配置上补合：优先宿主传入的 secrets，其次安装后的 secrets 文件 / 环境变量。
  const cloudKeyOf = () => {
    if (secrets && typeof secrets.cloudApiKey === 'string') return secrets.cloudApiKey;
    try {
      const f = join(launcherDir(env, root), 'secrets', 'song-cover.config.json');
      if (existsSync(f)) {
        const o = JSON.parse(readFileSync(f, 'utf8'));
        if (o && typeof o.cloudApiKey === 'string') return o.cloudApiKey;
      }
    } catch { /* 读不到当空 */ }
    return String((env && env.ROOST_EXT_SECRET_CLOUDAPIKEY) || '');
  };
  const getConfig = () => {
    const c = currentConfig({ config, secrets, env, root });
    if (c.cloudApiKey !== undefined) return c;
    return { ...c, cloudApiKey: cloudKeyOf() };
  };
  const dir = dataDir(env);
  const paths = pathsOf(dir);
  const stateFile = join(paths.jobsDir, 'state.json');
  const pipeline = createPipeline({
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.engines ? { engines: deps.engines } : {}),
    ...(deps.pipelineDeps || {}),
    getConfig, dir, log, env, apiUrl: env.ROOST_API_URL || '', token: env.ROOST_API_TOKEN || '',
  });
  // S30：只保留 Applio 与云端两个引擎（旧配置 svc / rvc-webui 回退到 Applio）
  const engines = { 'applio': applio, cloud, ...(deps.engines || {}) };
  const engineOf = (c) => (c.engine === 'cloud' ? engines.cloud : engines['applio']);
  const envRootOf = (c) => String(c.envRoot || '').trim() || paths.envDir;

  /**
   * S14：写 <dataDir>/runtime.json 供宿主功能包页只读展示（H1 extRuntimes 约定）。
   * 只含 label/dir/components/updatedAt，绝不写 key 等密钥；失败一律吞掉，不影响 status/install。
   */
  const writeRuntimeInfo = (st) => {
    try {
      const s = st && typeof st === 'object' ? st : {};
      const parts = s.parts && typeof s.parts === 'object' ? s.parts : {};
      const voices = Array.isArray(s.voices) ? s.voices : [];
      const components = [];
      if (parts.python) components.push('Python 环境');
      if (parts.applio) components.push('Applio 源码');
      if (parts.rmvpe && parts.contentvec) components.push('预训练文件');
      if (parts.separator && parts.separatorModel) components.push('人声分离模型');
      if (voices.length) components.push('音色 × ' + voices.length);
      const c = getConfig();
      if (c.engine === 'cloud' && String(c.cloudApiUrl || '').trim()) components.push('云端接口（自定义 HTTP）');
      const dirVal = String(s.envRoot || envRootOf(c));
      ensureDir(dir);
      atomicJson(join(dir, 'runtime.json'), {
        label: '翻唱引擎（Python / Applio / 模型）',
        dir: dirVal,
        components: components.length ? components : ['尚未安装'],
        updatedAt: Date.now(),
      });
    } catch { /* 运行时清单写入失败不影响主流程 */ }
  };
  /** 两进程共享：stdio 进程写 state.json，这里只读文件，不碰内存队列；S36 起过滤残留快照。 */
  const diskState = () => readQueueState(stateFile);
  /** 一键安装进度文件：触发端原子写、面板端轮询读，两进程共享同一份。 */
  const installFile = paths.installFile;
  // S16：实时安装日志（install.log）、当前写入器 / 子进程 pid / 取消标记（同一时间只允许一个安装任务）
  // 取消补丁：installRunSeq 每次 install / cancel 递增，旧任务的回调与结算凭 runId 立即失效；
  // cancelState 按 run 独立，不再用模块级单个布尔（避免新任务重置旧任务的取消标记）。
  const installLogFile = join(dir, 'install.log');
  let installWriter = null;
  let currentInstallPid = 0;
  let installRunSeq = 0;
  let currentCancel = null;
  const killTree = typeof deps.killTree === 'function' ? deps.killTree : (pid) => {
    const p = Number(pid) || 0;
    if (!p) return;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { windowsHide: true });
      } else {
        try { process.kill(-p, 'SIGTERM'); } catch { try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ } }
      }
    } catch { /* 杀进程失败不抛错 */ }
  };
  const uiFile = join(dir, 'ui.json');
  // S18：Applio 界面启动日志（pythonw 的 stdout/stderr 重定向落盘）
  const uiLogFile = join(dir, 'applio-ui.log');
  const uiLogTailOf = () => {
    try { return readLogDelta(uiLogFile, null, { tailLines: 12 }).lines.join('\n'); } catch { return ''; }
  };
  /** S20/S22：关闭 Applio 界面（杀 ui.json pid + 扫描残留 → 等待退出 → 写 stopped + 追日志；幂等）。 */
  const stopApplioUi = () => stopApplioUiState({
    uiFile, uiLogFile, root: envRootOf(getConfig()), deps,
  });
  const installState = () => readJson(installFile, null);
  const writeInstall = (patch) => {
    const prev = installState() || {};
    atomicJson(installFile, { status: 'running', steps: [], ...prev, ...patch });
  };
  /**
   * 面板参数语义（S06）：无参调用的行为一字不改（S02 契约 / S05 T11 仍 ok:false/true），
   * 仅在带明确 op 时扩充分派——bootstrap 一次拉齐、voices 导入/删除、install 触发/轮询。
   * 面板请求有 20s 超时，install 真正下载数 GB 必须后台跑 + 轮询 install.json。
   */
  const voicesOf = () => {
    const root = envRootOf(getConfig());
    const out = [];
    for (const eng of [engines['applio'], engines.cloud]) {
      let list = [];
      try { list = eng && typeof eng.voices === 'function' ? eng.voices(root) || [] : []; } catch { /* 后端目录不存在当空 */ }
      for (const v of list) out.push({ id: v.id, engine: v.engine, backend: v.backend, architecture: v.architecture || '', hasIndex: Boolean(v.hasIndex) });
    }
    return out;
  };

  /**
   * 把解析好的点歌参数交给 pipeline 入队，并把结果整理成聊天回复。
   */
  const queueSing = async (parsed, chatId) => {
    const r = await pipeline.request({
      song: parsed.song, chatId,
      pitch: parsed.pitch, startSec: parsed.startSec, durationSec: parsed.durationSec,
    }, true);
    const fallback = r && r.ok ? '已接下，稍等' : '没接下';
    return { reply: String((r && r.message) || fallback) };
  };

  /**
   * 聊天命令分支（S08/S34）：宿主触发 ui.commands 时 payload 带 `command` + `msg`，
   * 宿主只读 `run.result?.reply` 代发，所以这里必须返回顶层 `{ reply }`，不能走 wrap。
   * S34：参数/目标校验后先过权限门（config.ownerOnly + 发送者框架等级），不通过不入队。
   * 不抛错，任何情况都 resolve 成 { reply: string }。
   */
  const runSingCommand = async (payload) => {
    try {
      const cmd = payload && payload.command && typeof payload.command === 'object' ? payload.command : {};
      const parsed = parseSingCommand(cmd.args ?? cmd.content ?? '');
      if (parsed.error) return { reply: parsed.error };
      if (!parsed.song) return { reply: SING_USAGE };
      const msg = payload && payload.msg;
      const chatId = chatIdFromMsg(msg);
      if (!chatId) return { reply: '目前只支持在群聊或私聊里点歌。' };
      const gate = await gateSing({
        ownerOnly: getConfig().ownerOnly !== false,
        apiUrl: env.ROOST_API_URL || '',
        token: env.ROOST_API_TOKEN || '',
        msg,
        fetchImpl: deps.fetch,
        log,
      });
      if (!gate.ok) return { reply: gate.reply };
      return await queueSing(parsed, chatId);
    } catch (e) {
      return { reply: String((e && e.message) || '点歌没接下') };
    }
  };

  /** 面板试唱（非命令）：保持 S05 起的 wrap 形状与提示语义一字不变。 */
  const testTry = wrap(async (payload) => {
    const song = String((payload && payload.song) || '').trim();
    const chatId = String((payload && payload.chatId) || '').trim();
    must(song, '试唱要给歌名');
    must(chatId, '试唱要给 chatId（做好后发回的会话）');
    const r = await pipeline.request({
      song, chatId,
      songId: payload.songId, voice: payload.voice, pitch: payload.pitch,
      acapella: payload.acapella, startSec: payload.startSec, durationSec: payload.durationSec,
    }, true);
    must(r && r.ok !== false, (r && r.message) || '试唱没接下');
    return r;
  });

  return {
    status: wrap(async (payload) => {
      const st = pipeline.status();
      const disk = diskState();
      // S35：pipeline.status() 已带进度/耗时并会回退读落盘 state.json；这里只在它没有时再兜底
      const current = st.current || (disk && disk.current) || null;
      const queue = (st.queue && st.queue.length ? st.queue : (disk && disk.queue)) || [];
      const merged = { ...st, current, queue };
      // bootstrap 是面板进页预拉：即使没有任务也要把 ready/parts/voices/history 一次拉齐。
      if (payload && payload.bootstrap === true) {
        // S14：bootstrap 时同步写宿主功能包页只读的 runtime.json（失败吞掉，不改变返回形状）
        writeRuntimeInfo(st);
        // S08：顺带读宿主可选回传目标（无凭据 / 失败时给 []，不报错）。
        const ht = await fetchTargets({
          apiUrl: env.ROOST_API_URL || '', token: env.ROOST_API_TOKEN || '', fetchImpl: deps.fetch,
        });
        return { ...merged, targets: Array.isArray(ht.targets) ? ht.targets : [] };
      }
      must(current || queue.length, '还没有任务；点歌后会在这里显示进度');
      return merged;
    }),

    probe: wrap(async (payload) => {
      if (payload && payload.testCloud === true) return pipeline.testCloud();
      const st = await pipeline.refreshStatus();
      must(st.ready, st.message || '翻唱环境还没装好，请在面板点「一键安装」');
      writeRuntimeInfo(st);
      return st;
    }),

    install: wrap(async (payload) => {
      // 轮询：只读落盘进度，任何时刻都能应答（面板 2 秒一次，不受 20s 超时影响）。
      // S16：仅当带 logFrom（number，含 0）或 log:true 时追加 log（readLogDelta），不带时不加 log 键（旧响应形状）。
      if (payload && payload.poll === true) {
        const base = installState() || {
          status: 'idle', mode: '', step: null, percent: 0, plan: [], steps: [], detail: null, current: null, message: '',
        };
        const hasLogFrom = Object.prototype.hasOwnProperty.call(payload, 'logFrom')
          && payload.logFrom !== null && payload.logFrom !== undefined && Number.isFinite(Number(payload.logFrom));
        const wantLog = hasLogFrom || payload.log === true;
        if (!wantLog) return base;
        return { ...base, log: readLogDelta(installLogFile, hasLogFrom ? Number(payload.logFrom) : null) };
      }
      // S16：取消安装（杀子进程树、保留日志与已下载缓存）
      if (payload && payload.cancel === true) {
        const cur = installState();
        must(cur && cur.status === 'running', '当前没有正在进行的安装');
        if (currentCancel) currentCancel.cancelled = true;
        const pid = Number(currentInstallPid) || 0;
        if (pid) { try { killTree(pid); } catch { /* 忽略 */ } }
        // 推进 runId 并清掉当前 pid/取消状态：旧任务的所有回调与结算立即失效
        installRunSeq += 1;
        currentInstallPid = 0;
        currentCancel = null;
        const now = installState() || cur;
        atomicJson(installFile, {
          ...now,
          status: 'cancelled', ok: false, cancelled: true, detail: null, current: null,
          finishedAt: Date.now(), message: '已取消安装（已下载的缓存会保留，可稍后重试）',
        });
        try { if (installWriter) installWriter.flush(); } catch { /* 忽略 */ }
        try { writeRuntimeInfo(pipeline.status()); } catch { /* 忽略 */ }
        return { ok: true, cancelled: true, message: '正在取消安装…' };
      }
      // S13：Applio 自带界面启动状态轮询（S18：追加 logTail 读 applio-ui.log 末尾 12 行）
      if (payload && payload.uiPoll === true) {
        const u = readJson(uiFile, null);
        const base = u && typeof u === 'object' && !Array.isArray(u) ? u : { status: 'idle', url: '', message: '' };
        return { ...base, logTail: uiLogTailOf() };
      }
      // S13：快捷启动 Applio 自带 WebUI（后台启动 + ui.json 落盘，面板用 uiPoll 轮询）
      // S18：payload.prefetch === true 时先补齐启动预检文件（ensureUiPrereqs），失败不 spawn；日志写 applio-ui.log
      if (payload && payload.ui === true) {
        const c = getConfig();
        must(engineOf(c).id === 'applio', '只有 RVC · Applio 支持从面板快捷打开界面；其它后端请按其官方文档手动启动');
        ensureDir(paths.dataDir);
        // S26：面板在宿主 webview/沙箱 iframe 里 window.open 被拦截时，由本机扩展进程用系统默认浏览器打开（payload.openBrowser=true）
        const wantBrowser = payload.openBrowser === true;
        const openUrl = typeof deps.openUrl === 'function' ? deps.openUrl : openInBrowser;
        const openBrowser = (u) => { try { return Boolean(openUrl(u)); } catch { return false; } };
        const markPendingBrowser = () => {
          try { const cur = readJson(uiFile, {}) || {}; atomicJson(uiFile, { ...cur, pendingOpenBrowser: true, updatedAt: Date.now() }); } catch { /* 忽略 */ }
        };
        const prev = readJson(uiFile, null);
        if (prev && prev.status === 'ready' && prev.url && prev.pid) {
          let alive = false;
          try { process.kill(Number(prev.pid), 0); alive = true; } catch { alive = false; }
          if (alive) {
            const opened = wantBrowser ? openBrowser(prev.url) : false;
            return { started: true, status: 'ready', url: prev.url, message: 'Applio 界面已在运行', ...(wantBrowser ? { opened } : {}) };
          }
        }
        // S19：running 且 180 秒内有过更新 → 复用当前任务，不重启（不新建 writer、不重复 prefetch/spawn）
        if (prev && prev.status === 'running') {
          const lastAt = Number(prev.updatedAt || prev.startedAt || 0) || 0;
          if (Date.now() - lastAt < 180_000) {
            if (wantBrowser) markPendingBrowser();
            return { started: true, status: 'running', message: prev.message || '正在准备 Applio 界面…' };
          }
        }
        const prefetch = payload.prefetch === true;
        // S22：启动前清理可能残留的旧 Applio 实例（ui.json 未记录到的 detached 进程），避免两个实例并存
        try { stopApplioUi(); } catch { /* 忽略 */ }
        const uiStartAt = Date.now();
        atomicJson(uiFile, {
          status: 'running', url: '', logFile: 'applio-ui.log',
          message: prefetch ? '正在准备 Applio 启动预检文件…' : '正在启动 Applio 界面…',
          startedAt: uiStartAt, updatedAt: uiStartAt,
          ...(wantBrowser ? { pendingOpenBrowser: true } : {}),
        });
        // S19：补齐/重启阶段都写 applio-ui.log（开始清空并写首行；结束时 close 落盘）。
        // 说明：不带 prefetch 的首次 { ui:true } 保持 S18 行为（不动已有 applio-ui.log，避免截断/改变既有日志尾；
        // 既有 applio-ui T7 预写 15 行并断言日志尾仍为末尾 12 行）。
        const useUiWriter = prefetch || Boolean(prev && prev.status === 'running');
        let uiWriter = null;
        if (useUiWriter) {
          try { uiWriter = createLogWriter({ file: uiLogFile, truncate: true }); } catch { uiWriter = null; }
        }
        const uiLog = (line) => { try { if (uiWriter) uiWriter.push(String(line)); } catch { /* 日志失败不影响启动 */ } };
        const closeUiWriter = () => { try { if (uiWriter) uiWriter.close(); } catch { /* 忽略 */ } };
        const setUiProgress = (s) => {
          const cur = readJson(uiFile, {}) || {};
          atomicJson(uiFile, { ...cur, message: String(s), updatedAt: Date.now() });
          uiLog(s);
        };
        if (useUiWriter) uiLog(`开始启动 Applio 界面（prefetch: ${prefetch}）`);
        const uiDeps = deps.uiDeps || {};
        Promise.resolve()
          .then(async () => {
            if (prefetch) {
              const pre = await ensureUiPrereqs(envRootOf(c), c, {
                env,
                deps: uiDeps,
                fetchHead: deps.fetch,
                fetchImpl: uiDeps.fetch,
                onProgress: (s) => setUiProgress(s),
                onLog: (line) => uiLog(line),
              });
              if (!pre || pre.ok === false) {
                const msg = (pre && pre.message) || '补齐 Applio 启动预检文件失败，请在「环境与安装」切换下载源后重试';
                uiLog('[错误] ' + msg);
                closeUiWriter();
                atomicJson(uiFile, {
                  status: 'error', ok: false, url: '', logFile: 'applio-ui.log',
                  message: msg, finishedAt: Date.now(), updatedAt: Date.now(),
                });
                return { __prefetchFailed: true };
              }
            }
            return openApplioUi(envRootOf(c), c, {
              env, log, fetchHead: deps.fetch, logFile: uiLogFile,
              deps: { ...uiDeps, killTree: deps.killTree || uiDeps.killTree },
              onProgress: (s) => setUiProgress(s),
            });
          })
          .then((r) => {
            if (r && r.__prefetchFailed) return;
            const logTail = r && typeof r.logTail === 'string' ? r.logTail : '';
            if (r && r.ok) {
              uiLog('[完成] Applio 界面已启动：' + r.url);
              closeUiWriter();
              const cur = readJson(uiFile, {}) || {};
              const needOpen = wantBrowser || cur.pendingOpenBrowser === true;
              const opened = needOpen ? openBrowser(r.url) : false;
              atomicJson(uiFile, {
                status: 'ready', ok: true, url: r.url, port: r.port, pid: r.pid,
                logFile: 'applio-ui.log', logTail,
                message: r.message || 'Applio 界面已启动', finishedAt: Date.now(), updatedAt: Date.now(),
                ...(needOpen ? { opened } : {}),
              });
            } else {
              const msg = (r && r.message) || 'Applio 界面启动失败';
              uiLog('[错误] ' + msg);
              closeUiWriter();
              atomicJson(uiFile, {
                status: 'error', ok: false, url: '', logFile: 'applio-ui.log', logTail,
                message: msg, finishedAt: Date.now(), updatedAt: Date.now(),
              });
            }
          })
          .catch((e) => {
            const msg = String((e && e.message) || 'Applio 界面启动失败');
            try { if (uiWriter) uiWriter.flush(); } catch { /* 忽略 */ }
            uiLog('[错误] ' + msg);
            closeUiWriter();
            atomicJson(uiFile, {
              status: 'error', ok: false, url: '', logFile: 'applio-ui.log', logTail: uiLogTailOf(),
              message: msg, finishedAt: Date.now(), updatedAt: Date.now(),
            });
          })
          .then(() => { closeUiWriter(); });
        return { started: true, status: 'running', message: '正在启动 Applio 界面…' };
      }
      // S20：关闭运行中的 Applio 界面（幂等，不报错）
      if (payload && payload.uiStop === true) return stopApplioUi();
      // S20：检查当前版本与上游最新 commit（不安装、不改文件）
      if (payload && payload.updateCheck === true) {
        const current = applioVersion(envRootOf(getConfig()));
        const latest = await fetchLatestApplioCommit({ fetchImpl: deps.fetch });
        if (!latest || latest.ok !== true) {
          return { ok: false, message: (latest && latest.message) || '查询 Applio 上游版本失败，请稍后重试' };
        }
        return { ok: true, current, latest };
      }
      // S20：Applio 一键更新（复用 install.json + install.log 与 S16 取消机制）
      if (payload && payload.update === true) {
        must(payload.confirm === true, '更新 Applio 会替换源码，确认后才会开始');
        const running = installState();
        if (running && running.status === 'running') return { ...running, started: true, message: '安装已在后台进行中' };
        const c = getConfig();
        must(engineOf(c).id === 'applio', '只有 RVC · Applio 支持一键更新');
        const root = envRootOf(c);
        stopApplioUi();
        ensureDir(paths.dataDir);
        const runId = ++installRunSeq;
        const cancelState = { cancelled: false };
        currentCancel = cancelState;
        currentInstallPid = 0;
        try { if (installWriter) installWriter.close(); } catch { /* 忽略 */ }
        let writer = null;
        try { writer = createLogWriter({ file: installLogFile, truncate: true }); } catch { writer = null; }
        installWriter = writer;
        atomicJson(installFile, {
          status: 'running', ok: undefined, mode: 'update', step: null, percent: 0,
          detail: null, current: null, plan: [], steps: [], logFile: 'install.log',
          message: 'Applio 更新已开始，正在下载新版源码', startedAt: Date.now(), finishedAt: undefined,
        });
        try { writer?.push('开始更新：Applio 一键更新'); } catch { /* 日志失败不影响更新 */ }
        const pushStep = (s) => {
          if (runId !== installRunSeq) return;
          const cur = installState() || {};
          const steps = Array.isArray(cur.steps) ? cur.steps : [];
          atomicJson(installFile, { ...cur, steps: [...steps, String(s)].slice(-80) });
        };
        const onLog = (line) => {
          if (runId !== installRunSeq) return;
          try { if (writer) writer.push(String(line)); } catch { /* 日志失败不影响更新 */ }
        };
        const onSpawn = (child) => {
          if (runId !== installRunSeq) return;
          try {
            const p = Number(child && child.pid) || 0;
            if (!p) return;
            currentInstallPid = p;
            const cur = installState() || {};
            atomicJson(installFile, { ...cur, pid: p });
          } catch { /* 忽略 */ }
        };
        const finish = () => {
          try { if (writer) writer.close(); } catch { /* 忽略 */ }
          if (installWriter === writer) installWriter = null;
          if (runId === installRunSeq) { currentInstallPid = 0; currentCancel = null; }
        };
        const writeCancelled = () => {
          const cur = installState() || {};
          atomicJson(installFile, {
            ...cur, status: 'cancelled', ok: false, cancelled: true, detail: null, current: null,
            finishedAt: Date.now(), message: '已取消安装（已下载的缓存会保留，可稍后重试）',
          });
          try { writeRuntimeInfo(pipeline.status()); } catch { /* 忽略 */ }
        };
        Promise.resolve()
          .then(() => updateApplio(root, c, pushStep, {
            targetCommit: payload.targetCommit, deps, onLog, onSpawn,
            isCancelled: () => cancelState.cancelled || runId !== installRunSeq,
            fetchImpl: deps.fetch, run: deps.run,
            beforeSwap: async () => { stopApplioUi(); },
          }))
          .then((r) => {
            if (runId !== installRunSeq) {
              try { if (writer) writer.close(); } catch { /* 忽略 */ }
              return;
            }
            const cancelled = cancelState.cancelled || Boolean(r && r.cancelled);
            if (cancelled) { writeCancelled(); finish(); return; }
            const cur = installState() || {};
            const ok = Boolean(r && r.ok !== false);
            atomicJson(installFile, {
              ...cur, status: ok ? 'done' : 'error', ok, cancelled: false,
              percent: ok ? 100 : 0, detail: null, current: null, finishedAt: Date.now(),
              message: ok ? ((r && r.message) || 'Applio 更新完成') : ((r && r.message) || 'Applio 更新失败，已保留原版本'),
            });
            try { writeRuntimeInfo(pipeline.status()); } catch { /* 忽略 */ }
            finish();
          })
          .catch((e) => {
            if (runId !== installRunSeq) {
              try { if (writer) writer.close(); } catch { /* 忽略 */ }
              return;
            }
            if (cancelState.cancelled) { writeCancelled(); finish(); return; }
            const cur = installState() || {};
            atomicJson(installFile, {
              ...cur, status: 'error', ok: false, cancelled: false, detail: null, current: null,
              finishedAt: Date.now(), message: String((e && e.message) || 'Applio 更新失败'),
            });
            finish();
          });
        return { started: true, message: 'Applio 更新已开始，进度每 2 秒自动刷新' };
      }
      must(payload && payload.confirm === true, '一键安装要下载好几个 GB，确认后才会开始');
      const c = getConfig();
      if (engineOf(c).id === 'cloud') {
        return { started: false, message: '云端引擎不需要本地安装，请填好云端接口后点「测试连接」' };
      }
      const running = installState();
      if (running && running.status === 'running') return { ...running, started: true, message: '安装已在后台进行中' };
      ensureDir(paths.dataDir);
      const runId = ++installRunSeq;
      const cancelState = { cancelled: false };
      currentCancel = cancelState;
      currentInstallPid = 0;
      const step = String(payload.step || '').trim();
      const rawLocal = payload.local && typeof payload.local === 'object' && !Array.isArray(payload.local) ? payload.local : {};
      const local = {};
      for (const k of ['applio', 'prereqs', 'separator']) {
        if (typeof rawLocal[k] === 'string') {
          const v = rawLocal[k].trim().slice(0, 1024);
          if (v) local[k] = v;
        }
      }
      const eng = engineOf(c);
      must(!step || eng.id === 'applio', '当前引擎不支持分步安装，请用一键安装');
      must(!step || INSTALL_STEP_KEYS.includes(step), '未知的安装步骤：' + step);
      const isApplio = eng.id === 'applio';
      const hasLocal = Object.keys(local).length > 0;
      try { if (installWriter) installWriter.close(); } catch { /* 忽略 */ }
      let writer = null;
      try { writer = createLogWriter({ file: installLogFile, truncate: true }); } catch { writer = null; }
      installWriter = writer;
      atomicJson(installFile, {
        status: 'running', ok: undefined, mode: step ? 'step' : 'all', step: step || null,
        percent: 0, detail: null, current: null,
        plan: isApplio
          ? INSTALL_STEP_KEYS.map((k, i) => ({ key: k, label: INSTALL_STEPS[i], status: step ? (k === step ? 'pending' : 'skipped') : 'pending' }))
          : [],
        steps: [], local: hasLocal ? local : null, logFile: 'install.log',
        message: step ? `正在安装：${INSTALL_STEPS[INSTALL_STEP_KEYS.indexOf(step)]}` : '安装已开始，正在后台下载',
        startedAt: Date.now(), finishedAt: undefined,
      });
      try {
        writer?.push(step ? `开始安装：仅「${INSTALL_STEPS[INSTALL_STEP_KEYS.indexOf(step)]}」` : '开始安装：一键安装');
      } catch { /* 日志失败不影响安装 */ }
      const pushStep = (s) => {
        if (runId !== installRunSeq) return;
        const cur = installState() || {};
        const steps = Array.isArray(cur.steps) ? cur.steps : [];
        atomicJson(installFile, { ...cur, steps: [...steps, String(s)].slice(-80) });
      };
      let lastStateAt = 0;
      const onState = (patch) => {
        if (runId !== installRunSeq) return;
        if (!patch || typeof patch !== 'object') return;
        const cur = installState() || {};
        const immediate = Boolean(patch.plan) || Boolean(patch.current) || patch.detail === null || Number(patch.percent) >= 100;
        const nowT = Date.now();
        if (!immediate && nowT - lastStateAt < 300) return;
        lastStateAt = nowT;
        const next = { ...cur };
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) continue;
          next[k] = k === 'plan' && Array.isArray(v) ? v.map((x) => ({ ...x })) : v;
        }
        atomicJson(installFile, next);
      };
      const finish = () => {
        try { if (writer) writer.close(); } catch { /* 忽略 */ }
        if (installWriter === writer) installWriter = null;
        if (runId === installRunSeq) {
          currentInstallPid = 0;
          currentCancel = null;
        }
      };
      const writeCancelled = () => {
        const cur = installState() || {};
        atomicJson(installFile, {
          ...cur,
          status: 'cancelled', ok: false, cancelled: true, detail: null, current: null,
          finishedAt: Date.now(), message: '已取消安装（已下载的缓存会保留，可稍后重试）',
        });
        try { writeRuntimeInfo(pipeline.status()); } catch { /* 忽略 */ }
      };
      // 真正下载数 GB 的部分后台跑，不 await——面板请求立刻返回，进度写 install.json。
      Promise.resolve()
        .then(() => eng.install(envRootOf(c), c, pushStep, {
          separatorModelsDir: join(dir, 'separator-models'), env,
          ...(step ? { only: [step] } : {}),
          ...(hasLocal ? { local } : {}),
          onState,
          onLog: (line) => {
            if (runId !== installRunSeq) return;
            try { if (writer) writer.push(String(line)); } catch { /* 日志失败不影响安装 */ }
          },
          onSpawn: (child) => {
            if (runId !== installRunSeq) return;
            try {
              const p = Number(child && child.pid) || 0;
              if (!p) return;
              currentInstallPid = p;
              const cur = installState() || {};
              atomicJson(installFile, { ...cur, pid: p });
            } catch { /* 忽略 */ }
          },
          isCancelled: () => cancelState.cancelled || runId !== installRunSeq,
        }))
        .then((r) => {
          if (runId !== installRunSeq) {
            try { if (writer) writer.close(); } catch { /* 忽略 */ }
            return;
          }
          const cancelled = cancelState.cancelled || Boolean(r && r.cancelled);
          if (cancelled) { writeCancelled(); finish(); return; }
          const cur = installState() || {};
          const ok = Boolean(r && r.ok !== false);
          atomicJson(installFile, {
            ...cur,
            status: ok ? 'done' : 'error',
            ok,
            cancelled: false,
            percent: ok ? 100 : (typeof cur.percent === 'number' ? cur.percent : 0),
            detail: null,
            current: null,
            finishedAt: Date.now(),
            message: ok ? ((r && r.message) || '安装完成') : ((r && r.message) || '安装没完成，请看日志'),
          });
          // S14：安装完成后刷新 runtime.json（宿主功能包页只读展示）
          try { writeRuntimeInfo(pipeline.status()); } catch { /* 忽略 */ }
          finish();
        })
        .catch((e) => {
          if (runId !== installRunSeq) {
            try { if (writer) writer.close(); } catch { /* 忽略 */ }
            return;
          }
          if (cancelState.cancelled) { writeCancelled(); finish(); return; }
          const cur = installState() || {};
          atomicJson(installFile, {
            ...cur,
            status: 'error', ok: false, cancelled: false, detail: null, current: null,
            finishedAt: Date.now(), message: String((e && e.message) || '安装失败'),
          });
          finish();
        });
      return {
        started: true,
        message: step ? `已开始安装：${INSTALL_STEPS[INSTALL_STEP_KEYS.indexOf(step)]}` : '安装已开始，进度每 2 秒自动刷新',
      };
    }),

    voices: wrap(async (payload) => {
      const op = payload && payload.op ? String(payload.op) : '';
      if (op === 'discover') {
        // S29：列出 Applio 自带界面训练完成的模型（logs/<模型名>/<模型名>.pth），面板音色页据此显示「一键导入」。
        const c = getConfig();
        if (engineOf(c).id !== 'applio') return [];
        return discoverVoices(envRootOf(c));
      }
      if (op === 'import-discovered') {
        // S29：把发现的 Applio 训练产物（主 .pth + 可选 .index）复制到音色库 <envRoot>/models/。
        const ids = Array.isArray(payload && payload.ids)
          ? payload.ids.map((x) => String(x || '').trim()).filter(Boolean)
          : [];
        must(ids.length, '先选要导入的 Applio 训练产物');
        const c = getConfig();
        must(engineOf(c).id === 'applio', '只有当前引擎是 RVC · Applio 时才能导入 Applio 训练产物');
        const root = envRootOf(c);
        const found = discoverVoices(root);
        const targetDir = join(root, 'models');
        ensureDir(targetDir);
        const added = [];
        const skipped = [];
        for (const id of ids) {
          const hit = found.find((v) => v.id === id);
          must(hit, `没有找到 Applio 训练产物：${id}`);
          const dstPth = join(targetDir, `${id}.pth`);
          if (existsSync(dstPth)) { skipped.push(id); continue; }
          copyAtomic(hit.pth, dstPth);
          if (hit.hasIndex && hit.index) copyAtomic(hit.index, join(targetDir, `${id}.index`));
          added.push(id);
        }
        return {
          ok: true,
          added,
          message: added.length
            ? `已导入 ${added.length} 个音色：${added.join('、')}${skipped.length ? `（${skipped.length} 个已存在，已跳过）` : ''}`
            : '这些音色已经在音色库里了',
        };
      }
      if (op === 'import') {
        // S13：支持本机模型文件绝对路径（不经过 base64，直接读盘导入）
        if (payload && payload.path) {
          const p = String(payload.path).trim();
          must(p, '要给本机模型文件路径');
          must(isAbsolute(p), '请填写绝对路径');
          must(existsSync(p) && statSync(p).isFile(), '本机文件不存在或不是文件');
          const size = statSync(p).size;
          must(size > 0, '文件内容是空的');
          must(size <= 300 * 1024 * 1024, '文件太大（超过 300 MB），请放到音色目录后点刷新');
          const buf = readFileSync(p);
          const r = pipeline.importModels(basename(p), buf);
          must(r && r.ok !== false, (r && r.message) || '音色导入失败');
          return r;
        }
        must(payload && payload.filename, '要先选一个音色文件');
        const raw = payload.data;
        const buf = typeof raw === 'string' ? Buffer.from(raw, 'base64') : raw;
        must(buf && buf.length, '文件内容是空的');
        const r = pipeline.importModels(payload.filename, buf);
        must(r && r.ok !== false, (r && r.message) || '音色导入失败');
        return r;
      }
      if (op === 'delete') {
        const id = String((payload && payload.id) || '').trim();
        must(id, '要给要删除的音色 id');
        const hit = voicesOf().find((v) => v.id === id);
        const r = pipeline.deleteVoice(id, hit ? hit.backend : payload.engine);
        must(r && r.ok !== false, (r && r.message) || '音色删除失败');
        return r;
      }
      if (op === 'list') {
        // 面板音色列表：按四个后端分组列出（可为空，不抛错，面板据此显示引导语）。
        return voicesOf();
      }
      const list = pipeline.voices();
      must(Array.isArray(list) && list.length, '还没有音色；请在下面导入你有权使用的音色模型');
      return list;
    }),

    search: wrap(async (payload) => {
      const q = String((payload && payload.q) || '').trim();
      must(q, '给个歌名再搜');
      const list = await pipeline.search(q);
      must(Array.isArray(list), '搜索结果格式不对');
      return list;
    }),

    account: wrap(async () => {
      const r = await pipeline.account();
      must(r && r.ok !== false, (r && r.message) || '网易云登录状态没查到');
      return r;
    }),

    test: async (payload = {}, invocation = null) => {
      if (payload && typeof payload === 'object' && payload.command && typeof payload.command === 'object') {
        return runSingCommand(payload);
      }
      return testTry(payload, invocation);
    },

    job: wrap((payload) => {
      const p = payload && typeof payload === 'object' ? payload : {};
      const managed = jobManagedOp(pipeline, p);
      if (managed !== undefined) return managed;
      const op = String(p.op || '');
      const disk = diskState();
      if (op === 'overview') {
        let history = [];
        try { const h = readJson(paths.historyFile, []); history = Array.isArray(h) ? h : []; } catch { history = []; }
        return {
          current: progressOf(disk.current || null, Date.now()),
          queue: queueWithPos(disk.queue || []),
          history,
          artifacts: pipeline.listArtifacts(),
        };
      }
      must(disk && disk.current, '还没有进行中的任务');
      const taskId = p.taskId ? String(p.taskId) : '';
      if (taskId && disk.current.taskId !== taskId) {
        must(disk.history && disk.history.some((h) => h.taskId === taskId), '这个任务已经结束或不存在');
      }
      return disk;
    }),

    resend: wrap(async (payload) => {
      const taskId = String((payload && payload.taskId) || '').trim();
      must(taskId, '给个任务 id 才能重发');
      const r = await pipeline.resend(taskId);
      must(r && r.ok !== false, (r && r.message) || '重发没成功');
      return r;
    }),
  };
}
