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
import { MANIFEST, currentConfig, dataDir } from './lib/config.mjs';
import { stopEngineOnExit, attachExitStop } from './lib/applio-proc.mjs';
import { createPipeline } from './lib/pipeline.mjs';

export const TOOLS = [
  {
    name: 'song_cover',
    description: '点歌翻唱：给定歌名（可带歌手），把歌换成指定音色唱好，做成语音条发回指定会话。立即返回任务 id，实际工作在扩展进程内队列异步跑。chatId 必填——翻唱做好后要发回这个会话，模型从当前会话取。',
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
      },
      required: ['song', 'chatId'],
    },
  },
  {
    name: 'song_status',
    description: '查看翻唱扩展是否就绪（Python / 引擎 / ffmpeg / 分离模型 / 音色数）、当前任务阶段、队列长度与最近历史摘要。不返回会话正文、Cookie 原文或本地绝对路径。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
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
  if (!pipeline) pipeline = createPipeline({ getConfig: () => currentConfig(), dir: dataDir() });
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
      if (name === 'song_status') return result(resultOf(getPipeline().status()));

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
        },
        true,
      );
      return result(resultOf(out, out?.ok !== true));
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
