#!/usr/bin/env node
/**
 * 翻唱扩展 · MCP stdio server（骨架）
 * ====================================
 * 照 voice-reply/server.mjs：一行一个 JSON-RPC 消息，管 initialize / ping /
 * tools/list / tools/call 四个方法。stdout 只走协议，日志走 stderr。
 *
 * 三条约束（本骨架必须满足）：
 *   1. 版本以 plugin.json 为唯一真相（serverInfo.version = MANIFEST.version），
 *      **不许在代码里写死**——test/ext-contract.mjs 会比对运行时自报与清单。
 *   2. 没有 ROOST_API_URL / ROOST_API_TOKEN 时也要能正常握手、list 工具、不崩
 *      （本地 node 手动跑 / CI 冒烟都靠它）。
 *   3. 桩状态不崩：song_cover 走 pipeline.request（S05 桩返回 {ok:false,message}），
 *      缺 chatId 时给明确中文原因，而不是猜「主人」。
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { MANIFEST, currentConfig, dataDir, sharedDepsDir } from './lib/config.mjs';
import { stopEngineOnExit, attachExitStop } from './lib/applio-proc.mjs';
import { createPipeline } from './lib/pipeline.mjs';
import { statusTool, coverResult } from './lib/wait-status.mjs';

export const TOOLS = [
  {
    name: 'song_cover',
    description: '点歌翻唱：给定歌名（可带歌手），把歌换成指定音色唱好，做成语音条发回指定会话。立即返回任务 id，实际工作在扩展进程内队列异步跑；可用 song_status 看阶段/进度/耗时。chatId 必填——翻唱做好后要发回这个会话，模型从当前会话取。可选按次参数（selfVoice / maxVoiceSec / clipStart / vocalVolume / instVolume）只影响本次任务、不改面板配置；waitSec 可等待任务结束再返回。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        song: { type: 'string', maxLength: 200, description: '歌名，可带歌手' },
        songId: { type: 'string', maxLength: 40, description: '搜索结果 id（面板试唱传）' },
        chatId: { type: 'string', maxLength: 256, description: '翻唱做好后发回的会话；必填' },
        engine: { type: 'string', enum: ['rvc', 'cloud'], description: '省略用面板默认' },
        voice: { type: 'string', maxLength: 120, description: '音色 id；省略用默认' },
        pitch: { type: 'integer', minimum: -24, maximum: 24 },
        acapella: { type: 'boolean' },
        startSec: { type: 'integer', minimum: 0, maximum: 86400 },
        durationSec: { type: 'integer', minimum: 1 },
        selfVoice: { type: 'string', enum: ['female', 'male'], description: '本次声线（自动定变调用；只影响本次）' },
        maxVoiceSec: { type: 'integer', minimum: 30, maximum: 300, description: '本次语音条最长秒数（只影响本次）' },
        clipStart: { type: 'string', enum: ['auto', 'head'], description: '本次截取位置：auto 副歌附近 / head 从头开始（只影响本次）' },
        vocalVolume: { type: 'number', minimum: 0.2, maximum: 2, description: '本次人声音量（只影响本次）' },
        instVolume: { type: 'number', minimum: 0.1, maximum: 2, description: '本次伴奏音量（只影响本次）' },
        waitSec: { type: 'integer', minimum: 0, maximum: 60, description: '可选：入队后最多等这么多秒直到任务结束，返回 done/result' },
      },
      required: ['song', 'chatId'],
    },
  },
  {
    name: 'song_status',
    description: '查看翻唱扩展是否就绪（Python / 引擎 / ffmpeg / 分离模型 / 音色数）、当前任务阶段与估算进度（progress 0–100 / elapsedMs / stageElapsedMs / queuePos）、队列与最近历史（含失败阶段与原因、用到的 voice/pitch/cached）。可传 taskId 只看某任务（返回 task.state=queued/running/done/unknown），waitSec 可等待任务结束或阶段变化（最多 60 秒）。不返回会话正文、Cookie 原文或本地绝对路径。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', maxLength: 64, description: '只看某个任务：返回 task 状态（queued/running/done/unknown）' },
        waitSec: { type: 'integer', minimum: 0, maximum: 60, description: '可选：最多等这么多秒，直到该任务结束或当前阶段变化' },
      },
    },
  },
  {
    name: 'voice_convert',
    description: '把一段已有音频用同一音色换声（TTS 后处理或试听）。input 传音频路径，返回输出 wav 路径；失败抛错。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        input: { type: 'string', maxLength: 1024, description: '待换声的音频路径' },
        voice: { type: 'string', maxLength: 120 },
        pitch: { type: 'integer', minimum: -24, maximum: 24 },
        engine: { type: 'string', enum: ['rvc', 'cloud'] },
      },
      required: ['input'],
    },
  },
];

const resultOf = (out, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(out) }], isError });

let pipeline = null;
/** 懒建 pipeline：进程启动不碰配置/磁盘，只在该工具被调用时才读。 */
function getPipeline() {
  if (!pipeline) {
    // S36：宿主 ext-launcher 只透传白名单 env，MCP 子进程拿不到 ROOST_DEPS_DIR；
    // 按安装布局补回 `<launcher>/deps`，否则 ffmpeg 探测为 false、任务直接报环境没装好。
    const env = { ...process.env, ROOST_DEPS_DIR: sharedDepsDir(process.env) };
    pipeline = createPipeline({ getConfig: () => currentConfig({ env }), dir: dataDir(env), env });
  }
  return pipeline;
}

/** 纯函数：把一条 JSON-RPC 请求变成一条响应（通知返回 null）。 */
export function createHandler() {
  return async (msg) => {
    if (!msg || msg.id === undefined) return null;
    const { id, method, params = {} } = msg;
    const result = (data) => ({ jsonrpc: '2.0', id, result: data });

    if (method === 'initialize') {
      return result({
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: MANIFEST.id, version: MANIFEST.version },
      });
    }
    if (method === 'ping') return result({});
    if (method === 'tools/list') return result({ tools: TOOLS });
    if (method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };

    const name = String(params?.name ?? '');
    if (!TOOLS.some((t) => t.name === name)) {
      return result(resultOf({ ok: false, message: `没有工具 ${name}（有：${TOOLS.map((t) => t.name).join('、')}）` }, true));
    }

    try {
      if (name === 'song_status') return result(resultOf(await statusTool(getPipeline(), params)));

      if (name === 'voice_convert') {
        const raw = params.arguments;
        if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
          return result(resultOf({ ok: false, message: 'voice_convert 参数需要对象' }, true));
        }
        const a = raw ?? {};
        if (!a.input || typeof a.input !== 'string' || !a.input.trim()) {
          return result(resultOf({ ok: false, message: '缺少必填参数 input（待换声的音频路径）' }, true));
        }
        const out = await getPipeline().convertVoice({
          input: a.input,
          voice: a.voice,
          pitch: a.pitch,
          engine: a.engine,
        });
        return result(resultOf(out, out?.ok !== true));
      }

      // song_cover
      const args = params.arguments;
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
        throw new Error('song_cover 参数需要对象');
      }
      const a = args ?? {};
      if (!a.song || typeof a.song !== 'string' || !a.song.trim()) {
        return result(resultOf({ ok: false, message: '缺少必填参数 song（歌名，可带歌手）' }, true));
      }
      if (!a.chatId || typeof a.chatId !== 'string' || !a.chatId.trim()) {
        return result(resultOf({ ok: false, message: '缺少必填参数 chatId（翻唱做好后发回的会话）' }, true));
      }
      const out = await getPipeline().request(
        {
          song: a.song,
          songId: a.songId,
          file: a.file,
          pitch: a.pitch,
          voice: a.voice,
          chatId: a.chatId,
          engine: a.engine,
          acapella: a.acapella,
          startSec: a.startSec,
          durationSec: a.durationSec,
          selfVoice: a.selfVoice,
          maxVoiceSec: a.maxVoiceSec,
          clipStart: a.clipStart,
          vocalVolume: a.vocalVolume,
          instVolume: a.instVolume,
        },
        true,
      );
      const full = await coverResult(getPipeline(), out, a);
      return result(resultOf(full, full?.ok !== true));
    } catch (e) {
      return result(resultOf({ ok: false, message: String((e && e.message) || '翻唱工具执行失败') }, true));
    }
  };
}

export { stopEngineOnExit };

/** 读 stdin 的按行分发；只有作为主模块直接运行时才启动。 */
export function startServer() {
  const handle = createHandler();
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let dropping = false;
  const send = (msg) => { if (msg) process.stdout.write(`${JSON.stringify(msg)}\n`); };

  // S22：宿主退出（stdin EOF / 信号）时自动关闭 Applio 界面，避免残留进程占目录
  attachExitStop(() => stopEngineOnExit());

  process.stdin.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (dropping) { dropping = false; continue; }
      if (!line) continue;
      if (line.length > 65536) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } });
        continue;
      }
      let msg;
      try { msg = JSON.parse(line); } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
        continue;
      }
      handle(msg).then(send).catch(() => send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: 'Internal error' } }));
    }
    if (buffer.length > 65536) {
      buffer = '';
      dropping = true;
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) startServer();
