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
import { join } from 'node:path';
import { atomicJson, ensureDir } from './lib/store.mjs';
import { createPipeline } from './lib/pipeline.mjs';
import { currentConfig, dataDir, ROOT } from './lib/config.mjs';
import { pathsOf, readJson } from './lib/store.mjs';
import { parseSingCommand, chatIdFromMsg, SING_USAGE } from './lib/sing-command.mjs';
import { fetchTargets } from './lib/hoststate.mjs';
import { createTrainer } from './lib/train.mjs';
import applio from './lib/engines/rvc-applio.mjs';
import webui from './lib/engines/rvc-webui.mjs';
import ddsp from './lib/engines/svc-ddsp.mjs';
import sovits from './lib/engines/sovits.mjs';

const wrap = (fn) => async (payload = {}, invocation = null) => {
  try {
    return { ok: true, data: await fn(payload, invocation) };
  } catch (e) {
    return { ok: false, message: String((e && e.message) || '动作失败') };
  }
};
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

export function createActions({ config = {}, secrets = {}, env = {}, root = ROOT, log = () => {}, deps = {} } = {}) {
  const getConfig = () => currentConfig({ config, secrets, env, root });
  const dir = dataDir(env);
  const paths = pathsOf(dir);
  const stateFile = join(paths.jobsDir, 'state.json');
  const pipeline = createPipeline({
    ...(deps.pipelineDeps || {}),
    getConfig, dir, log, env, apiUrl: env.ROOST_API_URL || '', token: env.ROOST_API_TOKEN || '',
  });
  // S12：训练音色（路线 B′：复用 voices 动作的 train-* op；deps.trainDeps 仅测试注入）
  const trainer = createTrainer({ getConfig, dir, env, root, log, deps: deps.trainDeps || {} });

  const engineOf = (c) => {
    if (c.engine === 'svc') return c.svcBackend === 'sovits' ? sovits : ddsp;
    return c.rvcBackend === 'rvc-webui' ? webui : applio;
  };
  const envRootOf = (c) => String(c.envRoot || '').trim() || paths.envDir;
  /** 两进程共享：stdio 进程写 state.json，这里只读文件，不碰内存队列。 */
  const diskState = () => readJson(stateFile, null);
  /** 一键安装进度文件：触发端原子写、面板端轮询读，两进程共享同一份。 */
  const installFile = paths.installFile;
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
    for (const eng of [applio, webui, ddsp, sovits]) {
      let list = [];
      try { list = eng.voices(root) || []; } catch { /* 后端目录不存在当空 */ }
      for (const v of list) out.push({ id: v.id, engine: v.engine, backend: v.backend, hasIndex: Boolean(v.hasIndex) });
    }
    return out;
  };

  /**
   * 聊天命令分支（S08）：宿主触发 ui.commands 时 payload 带 `command` + `msg`，
   * 宿主只读 `run.result?.reply` 代发，所以这里必须返回顶层 `{ reply }`，不能走 wrap。
   * 不抛错，任何情况都 resolve 成 { reply: string }。
   */
  const runSingCommand = async (payload) => {
    try {
      const cmd = payload && payload.command && typeof payload.command === 'object' ? payload.command : {};
      const parsed = parseSingCommand(cmd.args ?? cmd.content ?? '');
      if (parsed.error) return { reply: parsed.error };
      if (!parsed.song) return { reply: SING_USAGE };
      const chatId = chatIdFromMsg(payload && payload.msg);
      if (!chatId) return { reply: '目前只支持在群聊或私聊里点歌。' };
      const r = await pipeline.request({
        song: parsed.song, chatId,
        pitch: parsed.pitch, startSec: parsed.startSec, durationSec: parsed.durationSec,
      }, true);
      return { reply: String((r && r.message) || (r && r.ok ? '已接下，稍等' : '没接下')) };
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
      const current = (disk && disk.current) || st.current || null;
      const queue = (disk && disk.queue) || st.queue || [];
      const merged = { ...st, current, queue };
      // bootstrap 是面板进页预拉：即使没有任务也要把 ready/parts/voices/history 一次拉齐。
      if (payload && payload.bootstrap === true) {
        // S08：顺带读宿主可选回传目标（无凭据 / 失败时给 []，不报错）。
        const ht = await fetchTargets({
          apiUrl: env.ROOST_API_URL || '', token: env.ROOST_API_TOKEN || '', fetchImpl: deps.fetch,
        });
        return { ...merged, targets: Array.isArray(ht.targets) ? ht.targets : [], train: trainer.status() };
      }
      must(current || queue.length, '还没有任务；点歌后会在这里显示进度');
      return merged;
    }),

    probe: wrap(async () => {
      const st = await pipeline.refreshStatus();
      must(st.ready, st.message || '翻唱环境还没装好，请在面板点「一键安装」');
      return st;
    }),

    install: wrap((payload) => {
      // 轮询：只读落盘进度，任何时刻都能应答（面板 2 秒一次，不受 20s 超时影响）。
      if (payload && payload.poll === true) return installState() || { status: 'idle', steps: [], message: '' };
      must(payload && payload.confirm === true, '一键安装要下载好几个 GB，确认后才会开始');
      const running = installState();
      if (running && running.status === 'running') return { ...running, started: true, message: '安装已在后台进行中' };
      const c = getConfig();
      ensureDir(paths.dataDir);
      writeInstall({ status: 'running', steps: [], startedAt: Date.now(), message: '安装已开始，正在后台下载；可稍后刷新页面' });
      // 真正下载数 GB 的部分后台跑，不 await——面板请求立刻返回，进度写 install.json。
      Promise.resolve()
        .then(() => engineOf(c).install(envRootOf(c), c, (s) => {
          const cur = installState() || {};
          const steps = Array.isArray(cur.steps) ? cur.steps : [];
          writeInstall({ steps: [...steps, String(s)].slice(-80) });
        }, { separatorModelsDir: join(dir, 'separator-models'), env }))
        .then((r) => {
          if (r && r.ok !== false) writeInstall({ status: 'done', ok: true, finishedAt: Date.now(), message: (r && r.message) || '安装完成' });
          else writeInstall({ status: 'error', ok: false, finishedAt: Date.now(), message: (r && r.message) || '安装没完成，请看日志' });
        })
        .catch((e) => writeInstall({ status: 'error', ok: false, finishedAt: Date.now(), message: String((e && e.message) || '安装失败') }));
      return { started: true, message: '安装已开始，进度每 2 秒自动刷新' };
    }),

    voices: wrap(async (payload) => {
      const op = payload && payload.op ? String(payload.op) : '';
      if (op === 'train-preflight') {
        const r = await trainer.preflight(payload);
        must(r && r.ok !== false, (r && r.message) || '训练环境还没准备好，请先点「一键安装」补齐训练依赖');
        return r;
      }
      if (op === 'train-start') {
        return trainer.start(payload);
      }
      if (op === 'train-poll') {
        return trainer.status();
      }
      if (op === 'train-cancel') {
        const r = await trainer.cancel();
        must(r && r.ok !== false, (r && r.message) || '当前没有进行中的训练');
        return r;
      }
      if (op === 'import') {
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
      const disk = diskState();
      must(disk && disk.current, '还没有进行中的任务');
      const taskId = payload && payload.taskId ? String(payload.taskId) : '';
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
