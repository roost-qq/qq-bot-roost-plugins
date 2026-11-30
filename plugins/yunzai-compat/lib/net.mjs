/**
 * 网络访问（带代理与镜像回退）
 * ==========================
 *
 * 这个插件要访问的东西都在境外：GitHub 的 raw / codeload / api。国内直连经常超时，
 * 而 Node 的 `fetch`（undici）**不会读 `HTTPS_PROXY` 环境变量** —— 所以这里自己
 * 用 CONNECT 隧道实现一条代理通道。
 *
 * 取数顺序（逐条尝试，谁先成功用谁）：
 *   1. 直连（6 秒超时，够快就够快）
 *   2. 代理（`ROOST_YUNZAI_PROXY` > `HTTPS_PROXY` > `https_proxy` > `ALL_PROXY`）
 *   3. 镜像前缀（ghproxy.net / gh-proxy.com，只对 GitHub 地址有效）
 *
 * 为什么直连排第一：代理没开的时候不应该白等一轮隧道握手；而如果直连只是慢
 * 一点（不是被墙），6 秒也足够拿到首包。
 */
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';

/** 直连超时：拿不到首包就不要等了 */
const DIRECT_TIMEOUT = 6_000;
/** 走完一整轮（直连 + 代理 + 三个镜像）的总预算 */
const TOTAL_TIMEOUT = 45_000;

/** 解析出要用的代理地址；没有就返回空串 */
export function proxyOf () {
  const env = process.env;
  return String(
    env.ROOST_YUNZAI_PROXY || env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '',
  ).trim();
}

/**
 * GitHub 镜像前缀。
 *
 * 只对**能直接拼前缀**的地址用（raw / codeload / api 都可以），
 * 别的站点拼上去只会 404，所以由调用方声明 `mirrors: true`。
 */
const MIRRORS = [
  (url) => `https://ghproxy.net/${url}`,
  (url) => `https://gh-proxy.com/${url}`,
];

function withTimeout (p, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/**
 * 经代理取一个 https 地址（跟随最多 3 次跳转）。
 *
 * `fetch` 会自动跟随 302，自己拼隧道就得手动跟：Gitee 的归档地址会先 302 到
 * 一个带签名的 `blazearchive/...` 直链，不跟就只能看到 302。
 */
async function proxiedGet (urlStr, proxyStr, timeout, depth = 0) {
  const r = await proxiedOnce(urlStr, proxyStr, timeout);
  if (r.status >= 300 && r.status < 400 && depth < 3) {
    const loc = Array.isArray(r.headers?.location) ? r.headers.location[0] : r.headers?.location;
    if (loc) return proxiedGet(new URL(loc, urlStr).href, proxyStr, timeout, depth + 1);
  }
  return r;
}

/**
 * 单次隧道请求：连代理 → `CONNECT host:443` → 在拿到的 socket 上做 TLS →
 * 用 `http.request` 在这条**已加密的 socket** 上发请求（http 模块只负责按 HTTP/1.1
 * 发报文和解析响应，加密已经由 TLSSocket 完成，所以这里不该用 https.request，
 * 那会再套一层 TLS）。
 */
function proxiedOnce (urlStr, proxyStr, timeout) {
  const u = new URL(urlStr);
  const p = new URL(proxyStr.includes('://') ? proxyStr : `http://${proxyStr}`);

  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.connect(Number(p.port || 8080), p.hostname);
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const fail = (e) => {
      try { socket.destroy(); } catch { /* 已关闭 */ }
      done(reject, e instanceof Error ? e : new Error(String(e)));
    };
    const timer = setTimeout(() => fail(new Error(`代理请求超时（${timeout}ms）`)), timeout);

    socket.setTimeout(timeout, () => fail(new Error('代理握手超时')));
    socket.on('error', fail);
    socket.once('connect', () => {
      const auth = p.username
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}\r\n`
        : '';
      socket.write(`CONNECT ${u.hostname}:443 HTTP/1.1\r\nHost: ${u.hostname}:443\r\n${auth}\r\n`);
    });

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buf.length > 16 * 1024) fail(new Error('代理响应头过长'));
        return;
      }
      socket.removeListener('data', onData);
      const status = Number(buf.subarray(0, idx).toString('latin1').split(' ')[1]);
      if (status !== 200) return fail(new Error(`代理拒绝隧道（HTTP ${status}）`));

      const tlsSock = tls.connect({ socket, servername: u.hostname }, () => {
        const req = http.request({
          host: u.hostname,
          path: `${u.pathname}${u.search}`,
          method: 'GET',
          headers: {
            host: u.hostname,
            'user-agent': uaFor(urlStr),
            accept: '*/*',
            'accept-encoding': 'identity',
          },
          createConnection: () => tlsSock,
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => done(resolve, {
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }));
        });
        req.on('error', fail);
        req.setTimeout(timeout, () => fail(new Error('代理读响应超时')));
        req.end();
      });
      tlsSock.on('error', fail);
    };
    socket.on('data', onData);
  });
}

/**
 * 请求的 UA。
 *
 * Gitee 的归档下载地址（`/repository/archive/<分支>.zip`）对**浏览器类 UA 和
 * 自定义 UA 返回的是一个 HTML 页面**（「下载仓库」登录页，46KB、状态码还是 200），
 * 只有 `curl/x` 这种非浏览器 UA 才给真包（2026-11-30 实测，同一个仓库
 * `Mozilla/5.0` → 45KB HTML，`curl/8.0` → 1.9MB zip）。所以按域名分开给。
 */
function uaFor (url) {
  try {
    return /(^|\.)gitee\.com$/i.test(new URL(url).hostname) ? 'curl/8.5.0' : 'roost-yunzai-compat';
  } catch {
    return 'roost-yunzai-compat';
  }
}

/** 直连取（用全局 fetch）。
 *
 * 超时**只管到拿到响应头**为止：大文件（Gitee 的归档有几十 MB）下载本身要几十秒，
 * 把整个 body 也套进 6 秒预算会必然失败 —— 以前就是在这里报
 * `This operation was aborted`，看起来像「网络不通」，其实是自己掐断的。
 */
async function directGet (urlStr, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(urlStr, {
      signal: ctrl.signal,
      headers: { 'user-agent': uaFor(urlStr), accept: '*/*' },
    });
  } finally {
    clearTimeout(timer);
  }
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: Object.fromEntries(res.headers), body };
}

/**
 * 取一个地址的原始字节。
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {boolean} [opts.mirrors] 失败时是否套 GitHub 镜像前缀
 * @param {number} [opts.timeout]  单次尝试超时
 * @param {boolean} [opts.okOnly]  非 2xx 直接当失败
 * @returns {Promise<{status:number, body:Buffer, via:string}>}
 */
export async function fetchBuffer (url, { mirrors = false, timeout = 15_000, okOnly = true } = {}) {
  const proxy = proxyOf();
  const deadline = Date.now() + TOTAL_TIMEOUT;
  const attempts = [{ via: '直连', url, run: () => directGet(url, Math.min(DIRECT_TIMEOUT, timeout)) }];

  if (proxy) {
    attempts.push({ via: `代理 ${proxy}`, url, run: () => proxiedGet(url, proxy, timeout) });
  }
  if (mirrors) {
    /** 镜像前缀只对 GitHub 有效：拼到 gitee 上只会拿到 403，白等一轮 */
    const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
    if (/github/i.test(host)) {
      for (const wrap of MIRRORS) {
        const m = wrap(url);
        attempts.push({ via: `镜像 ${new URL(m).host}`, url: m, run: () => directGet(m, timeout) });
      }
    }
  }

  const errors = [];
  for (const a of attempts) {
    if (Date.now() > deadline) break;
    try {
      const r = await a.run();
      if (okOnly && (r.status < 200 || r.status >= 300)) {
        errors.push(`${a.via}：HTTP ${r.status}`);
        continue;
      }
      return { ...r, via: a.via };
    } catch (e) {
      errors.push(`${a.via}：${e?.message ?? e}`);
    }
  }
  const err = new Error(`取 ${url} 失败（${errors.join('；')}）`);
  err.attempts = errors;
  throw err;
}

/** 取文本 */
export async function fetchText (url, opts) {
  const r = await fetchBuffer(url, opts);
  return r.body.toString('utf8');
}

/** 取 JSON */
export async function fetchJson (url, opts) {
  const r = await fetchBuffer(url, opts);
  try {
    return JSON.parse(r.body.toString('utf8'));
  } catch {
    throw new Error(`返回的不是 JSON：${url}`);
  }
}
