/**
 * 扩展契约：清单 / 运行时 / 索引 三方必须说同一个数。
 *
 * 为什么要有这条：
 *
 * 1. bili 的 `server.mjs` 曾把版本写死成 `0.11.7`，而清单早就是 `0.11.8`。
 *    扩展判更新走 sha256，所以发版不受影响，漂移能一直潜伏——面板和宿主
 *    显示的是 `serverInfo` 里的那个数，用户看到的版本和他实际装的对不上，
 *    直到有人去翻握手日志才发现。
 * 2. `plugins/imagegen/test/ui-actions.mjs` 里有同样的断言，但那只管
 *    imagegen 自己；bili 的 smoke 只断言了 `serverInfo.name`，从没比过版本。
 *    每个扩展各写一份就是这个问题——漏掉一个就漏一整类。
 * 3. 所以这里跑**全部**扩展：真的拉起 server.mjs、走标准 MCP 握手，
 *    而不是 grep 源码里的字面量（那样只对写死版本的扩展有效）。
 *
 * 顺带守两件同类的事：
 *   - `tools/list` 至少能回一个工具（握手通了但工具表炸掉，面板是空的）
 *   - 每个插件都有主分类，`categories.json` 与 `plugins/` 双向对齐
 *
 * 跑法：node test/ext-contract.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'index.json'), 'utf8'));
const rows = index.plugins ?? [];

const manifestOf = (id) => {
  const p = path.join(ROOT, 'plugins', id, 'plugin.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
};

const extIds = fs
  .readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((id) => manifestOf(id)?.kind === 'dsh-extension');

function startProbe(id) {
  // Windows 终止握手子进程时不会执行退出钩子，把发现文件和锁放入独立目录。
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'ext-contract-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  try {
    const source = path.join(ROOT, 'plugins', id);
    // douyin 在入口旁写 ui-data.json，直接探测会污染旧版市场指纹。
    const entry = id === 'douyin' ? path.join(dir, 'extensions', id) : source;
    if (entry !== source) fs.cpSync(source, entry, { recursive: true });
    const child = spawn(process.execPath, [path.join(entry, 'server.mjs')], {
      cwd: ROOT,
      env: { ...process.env, NOVEL_WRITER_DATA_DIR: dir, ROOST_API_URL: '', ROOST_API_TOKEN: '' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.once('close', cleanup);
    return child;
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** 两次请求严格串行。逐行解码允许 JSON 和多字节字符跨 stdout 数据块。 */
function ask(child, lines, { id, method, params }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} 无响应`)), 12000);
    function closed() {
      clearTimeout(timer);
      reject(new Error(`${method} 返回前输出流已关闭`));
    }
    function receive(line) {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.id !== id) return;
      clearTimeout(timer);
      lines.off('line', receive);
      lines.off('close', closed);
      resolve(msg);
    }
    lines.on('line', receive);
    lines.once('close', closed);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function handshake(child, lines) {
  const init = await ask(child, lines, { id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'contract', version: '0' },
  } });
  const tools = await ask(child, lines, { id: 2, method: 'tools/list', params: {} });
  return { init, tools };
}

/** 所有扩展都走标准 MCP 握手，包括不支持 --list 的扩展。 */
async function probe(id) {
  const child = startProbe(id);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let hard;
  const failed = new Promise(resolve => {
    hard = setTimeout(() => resolve({ error: '整个握手超过 20s' }), 20000);
    child.once('exit', code => resolve({ error: `进程提前退出（code ${code}）` }));
    child.once('error', e => resolve({ error: `起不来：${e.message}` }));
    child.stdin.once('error', e => resolve({ error: e.message }));
  });
  try {
    return await Promise.race([handshake(child, lines), failed]);
  } catch (e) {
    return { error: e.message };
  } finally {
    clearTimeout(hard);
    lines.close();
    try { child.kill(); } catch { /* 已退出 */ }
  }
}

for (const id of extIds) {
  test(`${id}：真起得来，且清单 / 运行时 / 索引 三方版本一致`, async () => {
    const m = manifestOf(id);
    const row = rows.find((r) => r.id === id);
    assert.ok(row, `${id} 在 index.json 里没有条目，重跑 build-index.mjs`);
    assert.equal(row.version, m.version, `${id}：索引版本 ${row.version} ≠ 清单 ${m.version}`);
    assert.match(String(row.sha256 ?? ''), /^[0-9a-f]{64}$/, `${id}：索引 sha256 不是 64 位小写十六进制`);

    const r = await probe(id);
    assert.ok(!r.error, `${id}：${r.error}`);

    const si = r.init?.result?.serverInfo ?? {};
    assert.equal(si.name, m.id, `${id}：serverInfo.name 是 ${si.name}，清单 id 是 ${m.id}`);
    assert.equal(
      String(si.version), String(m.version),
      `${id}：运行时自报 ${si.version}，清单是 ${m.version}。版本要以 plugin.json 为唯一真相，别在代码里写死`,
    );

    const list = r.tools?.result?.tools;
    assert.ok(Array.isArray(list) && list.length > 0, `${id}：tools/list 没回工具（握手通了但工具表是空的）`);
  });
}

test('categories.json 与 plugins/ 对齐：表内必须对上，表外允许退回 tag', () => {
  const cats = JSON.parse(fs.readFileSync(path.join(ROOT, 'categories.json'), 'utf8'));
  const map = new Map(Object.entries(cats).filter(([k]) => !k.startsWith('_')));

  for (const row of rows) {
    // categories.json 是维护者侧的组织表，fork 投稿按约定不能碰它（pr-guard
    // 的路径红线明确拦 categories.json）。新插件合入前表里没有它是预期状态：
    // build-index.mjs 只 warn，框架 categoryOf() 退回第一个 tag。这里不把
    // warn 升级成 CI 红，否则任何外部投稿都会因为「还没排进分类表」而合不了。
    // 维护者在插件合入后补一行 categories.json 即可恢复显式分类。
    if (!map.has(row.id)) continue;
    assert.ok(String(row.category ?? '').trim(), `${row.id} 的索引条目没有 category，重跑 build-index.mjs`);
    assert.equal(row.category, map.get(row.id), `${row.id} 的索引分类与 categories.json 不一致`);
  }
  for (const id of map.keys()) {
    assert.ok(rows.some((r) => r.id === id), `categories.json 里的 ${id} 已经不在 plugins/ 下`);
  }
});
