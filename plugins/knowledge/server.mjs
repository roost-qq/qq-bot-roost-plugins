#!/usr/bin/env node
/**
 * MCP server（stdio）：本地知识库 · 索引层
 * ============================================
 *
 * 协议只有四件事：`initialize` / `tools/list` / `tools/call` / `ping`。
 * 跟 `bili/server.mjs` 同一套骨架，改的时候两边可以对照。
 *
 * ## 这一版只有索引，没有检索
 *
 * 拆成两版是刻意的：索引（读盘 / 解码 / 切块 / 倒排）与检索（打分 / 门槛 /
 * 融合）可以分开验。索引层的正确性用 `node test/knowledge.mjs` 就能锁死，
 * 不必起宿主、不必有模型。
 *
 * 数据目录由宿主给（`GET /v1/ext.data.path`）—— 扩展的 cwd 是**安装目录**，
 * 市场更新会整目录替换，用户文档放那儿等于等着丢。
 *
 *   node server.mjs --list
 *   node server.mjs --call status
 */

import process from 'node:process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { createHost } from './lib/host.mjs';
import { buildIndex, loadIndex, saveIndex } from './lib/build-index.mjs';
import { search, searchAsync, readRef } from './lib/search.mjs';
import { loadVectors } from './lib/vector.mjs';
import { renderHits, headingLabel } from './lib/render.mjs';
import { remember } from './lib/remember.mjs';
import { prepareExtracts } from './lib/prepare.mjs';

const SERVER = { name: 'knowledge', version: '0.1.0' };

/**
 * 配置来自 `ROOST_EXT_CONFIG`（宿主按清单的 `config` 声明生成）。
 * 读不到就给默认值 —— 一个写错配置的清单不该让扩展起不来。
 */
function readConfig(env = process.env) {
  let raw = {};
  try { raw = JSON.parse(env.ROOST_EXT_CONFIG || '{}'); } catch { /* 用默认 */ }
  return {
    enabled: raw.enabled !== false,
    maxFileKB: Math.max(64, Number(raw.maxFileKB) || 4096),
    stopWords: String(raw.stopWords || ''),
  };
}

/** 运行状态（内存，重启即重建） */
const state = {
  dir: '',
  depsDir: '',
  docsDir: '',
  indexPath: '',
  index: null,
  /** 向量缓存（可选；宿主配了向量能力、且重建时算过才有） */
  vecStore: null,
  stats: null,
  error: '',
  building: false,
  lastBuiltAt: 0,
};

const host = createHost(process.env);

/**
 * 建（或增量更新）索引。
 *
 * 不抛错：索引失败不该让 MCP 连接断掉，`status` 里能看到原因就够了。
 */
async function ensureIndex({ force = false } = {}) {
  if (state.building) return;
  const cfg = readConfig();
  if (!cfg.enabled) { state.error = '已关闭（enabled=false）'; return; }

  state.building = true;
  try {
    if (!state.dir) {
      const p = await host.dataPath();
      if (!p.ok) { state.error = `拿不到数据目录：${p.why}`; return; }
      state.dir = p.dir;
      state.depsDir = p.depsDir;
      /**
       * 索引根 = **数据目录本身**，不是 `docs/` 子目录。
       *
       * 因为 `learned/`（机器人自己记的）和 `docs/`（用户放的）是平级的 ——
       * 只扫 `docs/` 的话，`remember` 写完文件、索引也重建了，但新文件根本
       * 没被扫到，表现成「明明记了却搜不到」（实测踩过）。
       */
      state.docsDir = p.dir;
      /** 点开头：`walkFiles` 会跳过，不会把索引文件自己当文档收进去 */
      state.indexPath = join(p.dir, '.index.json');
      /** 首次调用时宿主已经建过目录，这里兜一次（手动跑扩展时） */
      try { mkdirSync(state.docsDir, { recursive: true }); } catch { /* 建不了下面会报 */ }
    }

    /**
     * **先提取 PDF/DOCX，再建索引**。索引层是同步的（每轮注入要同步返回），
     * 而 PDF 解析是异步的，所以拆成两段：异步提取到 `.cache/`，同步读缓存。
     */
    const ex = await prepareExtracts({
      root: state.docsDir,
      depsDir: state.depsDir,
      maxBytes: cfg.maxFileKB * 1024,
      log: (m) => log(m),
    });
    if (ex.failed.length) {
      for (const f of ex.failed.slice(0, 5)) log(`提取失败 ${f.rel}：${f.reason}`);
    }
    if (ex.extracted) log(`PDF/DOCX 提取 ${ex.extracted} 个（${ex.ms}ms）`);

    const prev = force ? null : loadIndex(state.indexPath);
    const { index, stats } = buildIndex({
      docsDir: state.docsDir,
      prev,
      maxBytes: cfg.maxFileKB * 1024,
      log: (m) => log(`建索引：${m}`),
    });
    saveIndex(state.indexPath, index);
    state.index = index;
    /** 向量缓存单独一个文件；模型换了会自动当没有（loadVectors 校验 model） */
    state.vecStore = loadVectors(state.dir);
    state.stats = stats;
    state.lastBuiltAt = index.builtAt;
    state.error = '';
    log(`索引就绪：${stats.files} 个文件 / ${stats.chunks} 块（复用 ${stats.reused}，重算 ${stats.rebuilt}，${stats.ms}ms）`);
  } catch (e) {
    state.error = String(e?.message ?? e);
    log(`建索引失败：${state.error}`);
  } finally {
    state.building = false;
  }
}

/* ───────────────────────────── 工具面 ───────────────────────────── */

/** 单次返回的正文上限：宿主对工具输出有 4096 字节硬截断，中文一个字 3 字节，留足余量 */
const READ_MAX_CHARS = 1200;

const TOOLS = [
  {
    name: 'search',
    description: '查本地知识库。有人问「群规是什么」「退款怎么走」「上次说的那个怎么弄」这类问题时**先查这里**，比联网快也比联网准（这些是用户特意放进去的资料）。返回带出处的片段，要全文用 read。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询词，用用户原话就行' },
        limit: { type: 'integer', minimum: 1, maximum: 8, description: '要几条，默认 5' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'read',
    description: '按 search 返回的「出处」读完整段落。片段是截断的（带省略号），要引用具体数字、步骤、条款时用它，不要凭片段猜后半句。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'search 返回的出处，例如 docs/退款.md#2.1' },
      },
      required: ['ref'],
      additionalProperties: false,
    },
  },
  {
    name: 'remember',
    description: '把有长期价值的内容记进本地知识库（名词定义、来龙去脉、工具用法、群里约定）。**必须带 source**（网址或来源标题），否则事后没法核对真假。只记长期有用的，当天天气、股价这种过几天就错的东西不要记。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '主题，也是文件名，例如「退款流程」' },
        content: { type: 'string', description: '正文，摘要点，别整篇搬（上限 4000 字）' },
        source: { type: 'string', description: '来源：网址或搜索结果标题' },
        tags: { type: 'string', description: '标签，逗号分隔，可选' },
      },
      required: ['title', 'content', 'source'],
      additionalProperties: false,
    },
  },
  {
    name: 'status',
    description: '看本地知识库的索引状态：收了几个文件、切成多少块、最近一次建索引是什么时候、有哪些文件被跳过及原因。文件放进去却没生效时用它排查。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

async function callTool(name, args = {}) {
  if (name === 'search' || name === 'read') {
    /** 没索引就先建一次：用户装完扩展第一句话就来问，很正常 */
    if (!state.index && !state.building) await ensureIndex();
    if (!state.index) return `本地知识库还没就绪：${state.error || '索引还在建，稍等一下再问'}`;
  }

  if (name === 'search') {
    const query = String(args?.query ?? '').trim();
    if (!query) throw new Error('缺 query');
    const cfg = readConfig();
    /**
     * 混合检索：关键词 + 向量（有就融合，没有就纯关键词）。
     * 工具这条路是 async 的，所以用得了向量；每轮注入那条路必须同步，用不了。
     */
    const r = await searchAsync(state.index, query, {
      limit: Number(args?.limit) || 5,
      stopWords: cfg.stopWords,
      embed: (texts) => host.embed(texts),
      vecStore: state.vecStore,
    });
    const text = renderHits(r.hits, { query, total: r.total, matched: r.matched });
    return r.via === 'hybrid' ? `${text}\n（本次用关键词 + 向量融合，模型 ${r.model || '未知'}）` : text;
  }

  if (name === 'read') {
    const ref = String(args?.ref ?? '').trim();
    if (!ref) throw new Error('缺 ref（用 search 返回的「出处」）');
    const r = readRef(state.index, ref);
    if (!r.ok) throw new Error(r.reason);
    const body = r.text.length > READ_MAX_CHARS ? `${r.text.slice(0, READ_MAX_CHARS)}…（后面还有，内容较长）` : r.text;
    return `【${headingLabel(r.parent)}】\n${body}`;
  }

  if (name === 'remember') {
    if (!state.dir) {
      const p = await host.dataPath();
      if (!p.ok) throw new Error(`拿不到数据目录：${p.why}`);
      state.dir = p.dir;
      state.depsDir = p.depsDir;
      /**
       * 索引根 = **数据目录本身**，不是 `docs/` 子目录。
       *
       * 因为 `learned/`（机器人自己记的）和 `docs/`（用户放的）是平级的 ——
       * 只扫 `docs/` 的话，`remember` 写完文件、索引也重建了，但新文件根本
       * 没被扫到，表现成「明明记了却搜不到」（实测踩过）。
       */
      state.docsDir = p.dir;
      /** 点开头：`walkFiles` 会跳过，不会把索引文件自己当文档收进去 */
      state.indexPath = join(p.dir, '.index.json');
    }
    const cfg = readConfig();
    const r = remember({
      dir: state.dir,
      title: args?.title,
      content: args?.content,
      source: args?.source,
      tags: args?.tags,
    });
    if (!r.ok) throw new Error(r.reason);
    /**
     * **同步重建**，不用延迟定时器：定时器被 unref 过，进程要退出时会被直接
     * 丢弃 —— 文件已落盘、索引没更新，表现成「明明记了却查不到」，
     * 下次启动才自愈。同步重建只要几毫秒。
     */
    await ensureIndex();
    return r.appended
      ? `已追加到 ${r.file}（${r.chars} 字），索引已更新。`
      : `已记入 ${r.file}（${r.chars} 字），索引已更新，之后遇到相关话题会直接命中。`;
  }

  if (name === 'status') {
    /** 没建过就现建一次：用户刚装完扩展就问「有没有生效」是最常见的场景 */
    if (!state.index && !state.building) await ensureIndex();
    const idx = state.index;
    const lines = [];
    if (state.error) lines.push(`⚠️ ${state.error}`);
    lines.push(`索引根：${state.docsDir || '(还没拿到)'}（docs/ 与 learned/ 都在里面）`);
    lines.push(`索引文件：${state.indexPath || '(还没拿到)'}`);
    lines.push(`文件 ${idx?.docs?.length ?? 0} 个 / 子块 ${idx?.totalChunks ?? 0} 个`);
    lines.push(`最近建索引：${state.lastBuiltAt ? new Date(state.lastBuiltAt).toLocaleString('zh-CN', { hour12: false }) : '还没建过'}`);
    const skipped = idx?.skipped ?? [];
    if (skipped.length) {
      lines.push(`跳过 ${skipped.length} 个：`);
      for (const s of skipped.slice(0, 10)) lines.push(`  · ${s.rel} —— ${s.reason}`);
      if (skipped.length > 10) lines.push(`  · …还有 ${skipped.length - 10} 个`);
    }
    if (state.stats) {
      lines.push(`本次：复用 ${state.stats.reused} / 重算 ${state.stats.rebuilt} / 删除 ${state.stats.removed}（${state.stats.ms}ms）`);
    }
    return lines.join('\n');
  }
  throw new Error(`没有工具 ${name}`);
}

/* ───────────────────────────── MCP 协议 ───────────────────────────── */

function log(m) {
  /** 日志走 stderr：stdout 是协议通道，混一行 JSON 就废了 */
  process.stderr.write(`[knowledge] ${m}\n`);
}

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg ?? {};

  /** 通知（没有 id）不回复。DSH 会发 `notifications/initialized` */
  if (id === undefined || id === null) {
    if (method && !String(method).startsWith('notifications/')) log(`忽略通知 ${method}`);
    return;
  }

  if (method === 'initialize') {
    return ok(id, {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: SERVER,
    });
  }
  if (method === 'ping') return ok(id, {});
  if (method === 'tools/list') return ok(id, { tools: TOOLS });

  if (method === 'tools/call') {
    const name = String(params?.name ?? '');
    try {
      const text = await callTool(name, params?.arguments ?? {});
      return ok(id, { content: [{ type: 'text', text: String(text) }] });
    } catch (e) {
      /** 业务错误用 `isError` 而不是协议错误：模型能读到原因，自己决定怎么跟人解释 */
      log(`工具 ${name} 失败：${e?.message ?? e}`);
      return ok(id, { content: [{ type: 'text', text: `出错了：${e?.message ?? e}` }], isError: true });
    }
  }
  return fail(id, -32601, `没有方法 ${method}`);
}

/* ───────────────────────────── 入口 ───────────────────────────── */

const argv = process.argv.slice(2);

if (argv.includes('--list')) {
  for (const t of TOOLS) console.log(`${t.name}\t${t.description.slice(0, 60)}…`);
  process.exit(0);
}

const i = argv.indexOf('--call');
if (i >= 0) {
  const name = argv[i + 1];
  if (!name) {
    console.error('用法：node server.mjs [--list | --call <tool> [json]]');
    process.exit(1);
  }
  let args = {};
  try { args = JSON.parse(argv[i + 2] ?? '{}'); } catch {
    console.error('第二个参数必须是 JSON，例如 --call search \'{"query":"退款"}\'');
    process.exit(1);
  }
  try {
    const text = await callTool(name, args);
    console.log(text);
    process.exit(0);
  } catch (e) {
    console.error(`失败：${e?.message ?? e}`);
    process.exit(1);
  }
}

/* 正常模式：stdio 上跑 JSON-RPC */
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { log('收到一行不是 JSON 的输入，已忽略'); continue; }
    handle(msg).catch((e) => {
      log(`处理 ${msg?.method} 出错：${e?.message ?? e}`);
      if (msg?.id !== undefined) fail(msg.id, -32603, `内部错误：${e?.message ?? e}`);
    });
  }
});
process.stdin.on('end', () => process.exit(0));
/** 宿主关掉管道时别抛 EPIPE 栈 */
process.stdout.on('error', () => process.exit(0));

/** 握手前先踢一次建索引（异步，不阻塞 initialize） */
setTimeout(() => { ensureIndex().catch((e) => log(`首次建索引失败：${e?.message ?? e}`)); }, 200).unref?.();

log(`就绪（${TOOLS.length} 个工具）`);
