/**
 * 进程内动作（`ui.runtime: "inprocess"`）
 * ============================================
 *
 * 这个文件由**宿主进程** import，不是 MCP server 的一部分。两条通路：
 *
 * ## 1. `__context` —— 每轮注入
 *
 * MCP 子进程**收不到用户消息**（宿主只给它 API 地址和令牌，没有入站通道），
 * 所以它没法「这一轮该补什么资料」。而 `systemPrompt.context` 的 `text()`
 * 必须是**同步**的，异步检索也塞不进去。唯一同时满足「知道本轮问了什么」
 * 和「同步返回」的位置，就是宿主进程内。
 *
 * 约束：
 *   · **必须同步**。写成 async 会被当成「这轮不注入」（宿主会挂空拒绝，
 *     不会崩，但永远不生效）；
 *   · **首次不生效**：索引是异步加载的（要调 `/v1/ext.data.path` 拿路径），
 *     第一轮赶不上，第二轮起才有内容；
 *   · 单段 ≤2000 字（和 `/v1/prompt.context` 共用上限）。
 *
 * ## 2. 面板动作
 *
 * `rebuild` / `status` 给面板按钮用。注意 `config` 是**活引用** ——
 * 读 `config.xxx`，不要在 `createActions()` 里把值抠出来存成局部变量，
 * 否则面板上改了设置按钮用的还是旧值。
 */

import { join } from 'node:path';

import { createHost } from './host.mjs';
import { buildIndex, loadIndex, saveIndex } from './build-index.mjs';
import { search } from './search.mjs';
import { prepareExtracts } from './prepare.mjs';
import { buildVectors, loadVectors, saveVectors } from './vector.mjs';
import { renderIndexBlock, renderHits, headingLabel } from './render.mjs';

/** `__context` 里最多给几条命中：目录 600 + 命中 1200 是宿主那段的总额度 */
const CTX_HIT_LIMIT = 3;

/**
 * 读配置。`config` 是**活引用**（宿主每次点击前原地更新），
 * 所以每次现读，不在 `createActions()` 里抠成局部变量。
 */
function readConfigOf(config) {
  return {
    enabled: config?.enabled !== false,
    maxFileKB: Math.max(64, Number(config?.maxFileKB) || 4096),
    stopWords: String(config?.stopWords || ''),
    /** 默认关：首次算整个库的向量是几十秒级，不该在"装完第一次重建"里默认发生 */
    vectorEnabled: config?.vectorEnabled === true,
  };
}

export function createActions({ config = {}, env = {}, log = () => {}, id = 'knowledge' } = {}) {
  const say = typeof log === 'function' ? log : () => {};

  /** 内存索引：`__context` 必须同步拿，所以只能预先加载好 */
  let index = null;
  let dir = '';
  let indexPath = '';
  let error = '';
  let loading = false;
  let building = false;

  async function load() {
    if (loading || index) return;
    loading = true;
    try {
      const host = createHost(env);
      const p = await host.dataPath();
      if (!p.ok) { error = p.why; return; }
      dir = p.dir;
      /** 和 MCP 侧同一份：点开头，建索引时不会被自己扫进去 */
      indexPath = join(p.dir, '.index.json');
      index = loadIndex(indexPath);
      if (!index) error = '索引还没建好（MCP 侧建完后下一轮会自己加载）';
      else error = '';
    } catch (e) {
      error = String(e?.message ?? e);
    } finally {
      loading = false;
    }
  }

  /**
   * 内部快照。`status()` 与 `rebuild()` 共用 —— 让 rebuild 直接调 status 会
   * 撞上 status 里的「没索引就自动建」，两者互相调用、无限递归。
   */
  function snapshot() {
    const docs = (index?.docs ?? []).map((d) => ({
      rel: d.rel, title: d.title, chunks: d.chunks ?? 0,
      encoding: d.encoding ?? '', bytes: d.bytes ?? 0, dropped: d.dropped ?? 0,
    }));
    return {
      ok: Boolean(index),
      message: error || (index ? `${docs.length} 个文件 / ${index.totalChunks ?? 0} 段` : '还没加载'),
      data: {
        dir,
        files: docs.length,
        chunks: index?.totalChunks ?? 0,
        builtAt: index?.builtAt ?? 0,
        error,
        docs,
        skipped: index?.skipped ?? [],
      },
    };
  }

  /** 立即发起一次异步加载，不等它 —— 宿主的 `createActions()` 不该被 IO 卡住 */
  load().catch((e) => say(`知识库上下文加载失败：${e?.message ?? e}`));

  return {
    /**
     * 每轮注入。**同步**。
     *
     * @param {{chatId?:string, userText?:string}} input
     * @returns {string} 空串表示这轮不注入
     */
    __context({ chatId = '', userText = '' } = {}) {
      if (!index) {
        /** 还没加载好：不阻塞、不报错，下一轮自然就有了 */
        if (!loading && error) say(`知识库上下文暂不可用：${error}`);
        return '';
      }
      const parts = [];

      /** 目录：让模型知道"库里有什么"，这是"想不起来用知识库"的主要解法 */
      const dirBlock = renderIndexBlock(index);
      if (dirBlock) parts.push(dirBlock);

      /** 命中：只有拿到本轮正文才检索得了。拿不到就只给目录（宿主还没接 userText） */
      const q = String(userText ?? '').trim();
      if (q) {
        try {
          const r = search(index, q, { limit: CTX_HIT_LIMIT, stopWords: config.stopWords });
          if (r.hits.length) {
            parts.push(renderHits(r.hits, { query: q, total: r.total, matched: r.matched }));
          }
        } catch (e) {
          say(`知识库检索失败（不影响回话）：${e?.message ?? e}`);
        }
      }
      return parts.join('\n\n');
    },

    /**
     * 面板：重新加载索引（MCP 侧重建完之后点一下）。
     *
     * 返回值形状是宿主规定的：`{ ok, message, data }` —— 宿主只把 `data`
     * 原样交给页面，其他字段只用来显示一句提示。
     */
    async reload() {
      index = null;
      error = '';
      await load();
      return {
        ok: Boolean(index),
        message: index ? `已加载 ${index.docs?.length ?? 0} 个文件` : `加载失败：${error}`,
        data: this.status().data,
      };
    },

    /**
     * 面板：重建索引（同步跑，几百毫秒）。
     *
     * 为什么在 inprocess 里跑而不是让 MCP 去建：面板按钮要**立刻**看到结果，
     * 走 MCP 队列还得等它轮询取。同步建的代价是这一次点击会占住宿主几百毫秒，
     * 用户自己点的，可以接受。
     */
    async rebuild() {
      if (!dir) return { ok: false, message: '数据目录还没拿到，稍等一下再试' };
      if (building) return { ok: false, message: '正在重建，稍等' };
      building = true;
      try {
        const cfg = readConfigOf(config);
        /** 先把 PDF/DOCX 提取到缓存（异步），再同步建索引 */
        try {
          await prepareExtracts({
            root: dir,
            depsDir: String(env?.ROOST_DEPS_DIR || ''),
            maxBytes: cfg.maxFileKB * 1024,
            log: say,
          });
        } catch (e) {
          say(`PDF/DOCX 提取失败（不影响其它格式）：${e?.message ?? e}`);
        }
        const { index: next, stats } = buildIndex({
          docsDir: dir,
          prev: null,
          maxBytes: cfg.maxFileKB * 1024,
        });
        saveIndex(indexPath, next);
        index = next;
        error = '';

        /**
         * 向量是**可选**的：`vectorEnabled` 关着就完全跳过，连 `/v1/embed`
         * 都不调一次 —— 没配向量的宿主上，这个请求只会换回一个 501。
         *
         * 首次给整个库算向量是几十秒级的（3000 块要 90 多批），所以默认关。
         * 开了之后增量：已有缓存的块不再重算。
         */
        if (cfg.vectorEnabled) {
          try {
            const prev = loadVectors(dir);
            const chunks = next.chunks.filter((c) => c.kind === 'child');
            const host = createHost(env);
            const v = await buildVectors({
              chunks,
              embed: async (texts) => {
                const r = await host.embed(texts);
                if (!r.ok) throw new Error(r.why);
                return r.vecs;
              },
              prev: prev?.vecs ?? null,
              onProgress: (done, total) => say(`向量 ${done}/${total}`),
            });
            if (v.ok) {
              saveVectors(dir, { model: v.model || 'unknown', dim: v.dim || 0, vecs: v.vecs });
              say(`向量就绪：${v.vecs.size} 块，${v.dim} 维`);
            } else {
              say(`向量没算成（不影响关键词检索）：${v.reason}`);
            }
          } catch (e) {
            /** 向量失败不能影响重建本身 —— 关键词那条路已经好了 */
            say(`向量算不出来（不影响关键词检索）：${e?.message ?? e}`);
          }
        }
        return {
          ok: true,
          message: `已重建：${stats.files} 个文件 / ${stats.chunks} 段（${stats.ms}ms）`,
          /** 用内部快照，不走 `status()` —— 那条路会再调 `rebuild()`，直接无限递归 */
          data: snapshot().data,
        };
      } catch (e) {
        return { ok: false, message: `重建失败：${e?.message ?? e}` };
      } finally {
        building = false;
      }
    },

    /**
     * 面板：检索测试。
     *
     * 返回**分数与覆盖率**，不只是片段 —— 调不准的时候（该中的没中、
     * 不该中的中了），光看结果没法判断是门槛太高还是词表没对上。
     */
    searchTest({ query = '', limit = 5 } = {}) {
      if (!index) return { ok: false, message: '索引还没加载好' };
      const q = String(query ?? '').trim();
      if (!q) return { ok: false, message: '输入一个查询词' };
      const cfg = readConfigOf(config);
      const r = search(index, q, { limit: Number(limit) || 5, stopWords: cfg.stopWords });
      return {
        ok: true,
        message: r.hits.length
          ? `命中 ${r.hits.length} 条（全库 ${r.total} 段，过门槛 ${r.matched} 条）`
          : `没命中（全库 ${r.total} 段已检索）`,
        data: {
          total: r.total,
          matched: r.matched,
          hits: r.hits.map((h) => ({
            ref: h.chunk.id,
            label: headingLabel(h.chunk),
            score: Math.round(h.score * 100) / 100,
            cover: Math.round(h.cover * 1000) / 1000,
            excerpt: h.excerpt,
          })),
        },
      };
    },

    /** 面板：状态 + 文件列表 */
    status() {
      /**
       * **不自动建**。`rebuild` 现在是 async 的（要先提取 PDF），而这里是同步的，
       * 混着调会得到一个永远等不到的 Promise。面板打开时先 `await rebuild()`
       * 再 `status()`，顺序由页面控制。
       */
      return snapshot();
    },
  };
}
