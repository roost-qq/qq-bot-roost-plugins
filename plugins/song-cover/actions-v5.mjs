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
import { createPipeline } from './lib/pipeline.mjs';
import { currentConfig, dataDir, ROOT } from './lib/config.mjs';
import { pathsOf, readJson } from './lib/store.mjs';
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

export function createActions({ config = {}, secrets = {}, env = {}, root = ROOT, log = () => {} } = {}) {
  const getConfig = () => currentConfig({ config, secrets, env, root });
  const dir = dataDir(env);
  const paths = pathsOf(dir);
  const stateFile = join(paths.jobsDir, 'state.json');
  const pipeline = createPipeline({ getConfig, dir, log, apiUrl: env.ROOST_API_URL || '', token: env.ROOST_API_TOKEN || '' });

  const engineOf = (c) => {
    if (c.engine === 'svc') return c.svcBackend === 'sovits' ? sovits : ddsp;
    return c.rvcBackend === 'rvc-webui' ? webui : applio;
  };
  const envRootOf = (c) => String(c.envRoot || '').trim() || paths.envDir;
  /** 两进程共享：stdio 进程写 state.json，这里只读文件，不碰内存队列。 */
  const diskState = () => readJson(stateFile, null);

  return {
    status: wrap(() => {
      const st = pipeline.status();
      const disk = diskState();
      const current = (disk && disk.current) || st.current || null;
      const queue = (disk && disk.queue) || st.queue || [];
      must(current || queue.length, '还没有任务；点歌后会在这里显示进度');
      return { ...st, current, queue };
    }),

    probe: wrap(async () => {
      const st = await pipeline.refreshStatus();
      must(st.ready, st.message || '翻唱环境还没装好，请在面板点「一键安装」');
      return st;
    }),

    install: wrap(async (payload) => {
      must(payload && payload.confirm === true, '一键安装要下载好几个 GB，确认后才会开始');
      const c = getConfig();
      const steps = [];
      const r = await engineOf(c).install(envRootOf(c), c, (s) => steps.push(String(s)));
      must(r && r.ok !== false, (r && r.message) || '安装没完成，请看日志');
      return { ...r, steps };
    }),

    voices: wrap(() => {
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

    test: wrap(async (payload) => {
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
    }),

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
