/**
 * 锅巴面板的接入层
 * ================
 *
 * 我们不做第二套后台。锅巴的配置管理、插件管理、消息记录、日志、文件、终端、
 * 备份都比我们做得好，重做没有意义。这个模块只负责锅巴**自己解决不了**的三件事：
 *
 *   1. **装不上** —— 它没法安装自己；
 *   2. **连不上** —— 用户不知道地址、不知道密码、不知道它到底起没起；
 *   3. **没数据** —— 好友/群/消息统计都走 TRSS 的 adapter，而 roost 没有 adapter
 *      （那部分在 worker.mjs 里补，见 `wireGuobaData`）。
 *
 * 所以这里只有四类能力：
 *   - 状态探测（看盘 + 探活，不依赖锅巴进程是否健康）
 *   - 一键安装（复用插件市场的安装器）
 *   - 账号密码（生成 / 重置 / 落盘 / 读回）
 *   - 配置读写（只用得到 application.yaml 的几个标量，不引 yaml 库）
 *
 * 为什么自己写 yaml 读写：整个插件零第三方依赖，为了改 3 个标量引一个 yaml
 * 解析器不值得；而且 application.yaml 的结构是固定的两层，注释还很多，
 * 用「按行定位替换」比「解析 → 序列化」更能保住用户手写的注释。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { runtimeDir, sharedRoot } from './paths.mjs';
import { installFromMarket, getMarket } from './market.mjs';
import { installGiteePlugin } from './installer.mjs';

/** 锅巴插件目录（共享运行时里的 `plugins/guoba-plugin-next`） */
export function guobaDir () {
  return path.join(runtimeDir(), 'plugins', 'guoba-plugin-next');
}

/** 共享根下的两个小文件：凭据与主人 QQ 号 */
const credentialPath = () => path.join(sharedRoot(), 'guoba-credential.json');
const masterPath = () => path.join(sharedRoot(), 'guoba-master.json');

/* ---------------- 极简 yaml：只认「二级标量」 ---------------- */

/** 把值包成 yaml 双引号字符串（转义反斜杠与双引号） */
function quote (v) {
  return '"' + String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * 读 `section:` 下某个 `key:` 的原始值（去掉引号），读不到返回 ''。
 *
 * 只处理两层，够用：锅巴的配置没有更深的结构，而我们只关心
 * `auth.username` / `auth.passwordHash` / `server.port` / `jwt.secret` 这几个。
 */
export function readYamlScalar (file, section, key) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  const lines = text.split('\n');
  let inSection = false;
  for (const line of lines) {
    if (!inSection) {
      if (new RegExp(`^${section}:\\s*(#.*)?$`).test(line)) inSection = true;
      continue;
    }
    /** 回到顶层键 = 这个 section 结束了 */
    if (/^\S/.test(line) && line.trim() !== '') return '';
    const m = line.match(new RegExp(`^\\s+${key}:\\s*(.*)$`));
    if (m) return unquote(m[1]);
  }
  return '';
}

function unquote (raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
  }
  /** 行尾注释：`port: 2536  # 说明` */
  return s.replace(/\s+#.*$/, '').trim();
}

/**
 * 改 `section:` 下的 `key:`；没有就插进该 section，连 section 都没有就追加。
 *
 * 为什么不用「解析再序列化」：application.yaml 里大段是**给人看的注释**
 * （每个开关都有说明），解析器一过就全丢了。按行替换能保住它们。
 */
export function setYamlScalar (file, section, key, value) {
  const raw = quote(value);
  let lines = [];
  let exists = false;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
    exists = true;
  } catch {
    lines = [];
  }

  let secStart = -1;
  let secEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (secStart < 0) {
      if (new RegExp(`^${section}:\\s*(#.*)?$`).test(lines[i])) secStart = i;
      continue;
    }
    if (/^\S/.test(lines[i]) && lines[i].trim() !== '') {
      secEnd = i;
      break;
    }
  }

  if (secStart < 0) {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(`${section}:`, `  ${key}: ${raw}`);
  } else {
    let hit = -1;
    for (let i = secStart + 1; i < secEnd; i++) {
      if (new RegExp(`^\\s+${key}:`).test(lines[i])) {
        hit = i;
        break;
      }
    }
    if (hit >= 0) {
      const indent = (lines[hit].match(/^\s*/) || ['  '])[0] || '  ';
      lines[hit] = `${indent}${key}: ${raw}`;
    } else {
      /** 插到 section 内最后一个非空行之后，避免插到注释堆中间 */
      let at = secStart + 1;
      for (let i = secStart + 1; i < secEnd; i++) if (lines[i].trim()) at = i + 1;
      lines.splice(at, 0, `  ${key}: ${raw}`);
    }
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return exists;
}

/* ---------------- 端口与探活 ---------------- */

/**
 * 锅巴在共享端口模式下挂在 TRSS 的 HTTP 服务上，所以真实端口要看
 * `config/config/server.yaml` 的 `port`，不是锅巴自己 application.yaml 里那个
 * （那个只在非共享模式下生效）。
 */
export function guobaPort () {
  const trssCfg = path.join(runtimeDir(), 'config', 'config', 'server.yaml');
  const v = Number(readYamlScalar(trssCfg, 'server', 'port'));
  return Number.isFinite(v) && v > 0 ? v : 2536;
}

/** TCP 探活：只关心「有没有人 listen」，不关心它返回什么 */
export function tcpProbe (port, timeout = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* 已经关了 */ }
      resolve(ok);
    };
    sock.setTimeout(timeout, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

/**
 * 可访问地址列表。
 *
 * 锅巴默认 `lanOnly`，局域网内能用；把它自己的局域网地址也列出来，是因为
 * 用户经常在另一台设备上开面板（手机 / 另一台电脑），只给 127.0.0.1 没用。
 */
export function guobaUrls (port = guobaPort()) {
  const urls = [{ label: '本机', url: `http://127.0.0.1:${port}/guoba` }];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list ?? []) {
        if (item.family !== 'IPv4' || item.internal) continue;
        urls.push({ label: '局域网', url: `http://${item.address}:${port}/guoba` });
      }
    }
  } catch { /* 拿不到网卡就只给本机地址 */ }
  return urls;
}

/* ---------------- 账号密码 ---------------- */

/**
 * 与锅巴 `server/utils/passwordHash.js` 完全同款的 scrypt 哈希。
 *
 * 参数必须一致，否则我们写进去的哈希它验不过：N=32768, r=8, p=1, keylen=64，
 * 编码 `scrypt$<salt base64url>$<digest base64url>`。
 */
export function hashPassword (password) {
  const salt = crypto.randomBytes(16);
  const digest = crypto.scryptSync(String(password), salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${salt.toString('base64url')}$${digest.toString('base64url')}`;
}

/** 16 位随机密码，剔除容易看错的 0 O 1 l I */
export function randomPassword (len = 16) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

export function readCredential () {
  try {
    return JSON.parse(fs.readFileSync(credentialPath(), 'utf8'));
  } catch {
    return null;
  }
}

function writeCredential (data) {
  fs.mkdirSync(sharedRoot(), { recursive: true });
  fs.writeFileSync(credentialPath(), JSON.stringify(data, null, 2), 'utf8');
  /** Windows 上 chmod 无效，这里只是尽力而为；真正的保护来自数据目录权限 */
  try { fs.chmodSync(credentialPath(), 0o600); } catch { /* 忽略 */ }
}

/** 主人的 QQ 号：锅巴的验证码与安全通知要靠它发私聊 */
export function readMaster () {
  try {
    const j = JSON.parse(fs.readFileSync(masterPath(), 'utf8'));
    return String(j?.uin ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 虚拟 QQ 号，与框架 onebot/ids.ts 的合成号同款规则：
 * `9_000_000_000_000 + sha1(openid) 前 6 字节 % 1e12`。
 *
 * 为什么是 13 位：真 QQ 号最长 12 位，9 开头的 13 位在数学上撞不上；
 * 而且在 JS 安全整数范围内，锅巴 `Number()` 不会失真。
 * 为什么要稳定：同一个 openid 每次算出来必须一样，否则重启后「主人换号」。
 * 用户绑了真 QQ 号后会被真号替代，这里只是没绑定时的占位。
 */
export function syntheticUin (openid) {
  const digest = crypto.createHash('sha1').update(String(openid ?? '')).digest();
  return 9_000_000_000_000 + (digest.readUIntBE(0, 6) % 1_000_000_000_000);
}

/**
 * @param {string} uin QQ 号（或 13 位合成号）；空串表示清空
 * @param {'roost'|'roost-virtual'|'manual'} source 来源。自动同步写的要标出来，
 *   这样面板能说清「这个号是哪里来的」，也不会让人误以为是锅巴自己配的。
 */
export function writeMaster (uin, source = 'manual', openid = '') {
  const v = String(uin ?? '').trim();
  if (v && !/^\d{5,13}$/.test(v)) throw new Error(`号码应该是一串数字：${v}`);
  fs.mkdirSync(sharedRoot(), { recursive: true });
  fs.writeFileSync(masterPath(), JSON.stringify({
    uin: v,
    /** 官方接口只给 openid；TRSS 的 isMaster 判的也是 openid，必须一起记下来 */
    openid: String(openid ?? '').trim(),
    at: Date.now(),
    source,
  }, null, 2), 'utf8');
  return v;
}

/** roost 主人的 openid（TRSS 判 isMaster 用的是它，不是 QQ 号） */
export function readMasterOpenid () {
  try {
    return String(JSON.parse(fs.readFileSync(masterPath(), 'utf8'))?.openid ?? '').trim();
  } catch {
    return '';
  }
}

/** 主人号的来源：roost 自动同步 / roost-virtual 虚拟号 / manual 手动填写 */
export function readMasterSource () {
  try {
    const j = JSON.parse(fs.readFileSync(masterPath(), 'utf8'));
    const s = String(j?.source ?? '');
    return ['roost', 'roost-virtual', 'manual'].includes(s) ? s : '';
  } catch {
    return '';
  }
}

/* ---------------- 配置 ---------------- */

/**
 * 保证 `config/application.yaml` 存在，并把三项关键配置写对。
 *
 * - `server.helloTRSS: true` —— 让锅巴把路由挂到宿主的 express 上（共享 2536），
 *   而不是自己另开一个端口。roost 的 worker 已经调了 `Bot.serverLoad()`；
 * - `server.lanOnly: true` —— 默认只允许局域网，和锅巴出厂一致；
 * - `jwt.secret` —— 空着会让每次重启的登录态全失效。
 *
 * **只在值为空时补**，不覆盖用户已经改过的设置。
 */
export function ensureGuobaConfig ({ log } = {}) {
  const dir = guobaDir();
  const file = path.join(dir, 'config', 'application.yaml');
  if (!fs.existsSync(file)) {
    const def = path.join(dir, 'defSet', 'application.yaml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(def)) {
      fs.copyFileSync(def, file);
      log?.info?.('[yunzai-compat] 锅巴配置已从模板生成');
    }
  }
  if (!fs.existsSync(file)) return false;

  if (readYamlScalar(file, 'server', 'helloTRSS') !== 'true') {
    setYamlScalar(file, 'server', 'helloTRSS', 'true');
  }
  if (!readYamlScalar(file, 'server', 'lanOnly')) {
    setYamlScalar(file, 'server', 'lanOnly', 'true');
  }
  if (!readYamlScalar(file, 'jwt', 'secret')) {
    setYamlScalar(file, 'jwt', 'secret', crypto.randomBytes(24).toString('hex').slice(0, 32));
  }
  return true;
}

/**
 * 生成 / 重置面板账号密码。
 *
 * @param {object} opts
 * @param {boolean} [opts.force] 已有密码时是否覆盖（重置）。默认 false —— 不动别人的密码
 * @param {string}  [opts.username] 不传就沿用文件里已有的，再没有就用 roost
 * @returns {{ changed: boolean, username: string, password: string, reason?: string }}
 */
export function setCredentials ({ force = false, username = '', log } = {}) {
  const file = path.join(guobaDir(), 'config', 'application.yaml');
  if (!fs.existsSync(file)) {
    throw new Error('锅巴还没安装，先安装再设置密码');
  }

  const currentUser = readYamlScalar(file, 'auth', 'username');
  const currentHash = readYamlScalar(file, 'auth', 'passwordHash');
  const user = String(username || currentUser || 'roost').trim();

  if (currentHash && currentUser && !force) {
    const saved = readCredential();
    return {
      changed: false,
      username: currentUser,
      password: saved?.password ?? '',
      reason: '已有密码，未覆盖',
    };
  }

  const password = randomPassword();
  setYamlScalar(file, 'auth', 'username', user);
  setYamlScalar(file, 'auth', 'passwordHash', hashPassword(password));

  const rec = {
    username: user,
    password,
    hash: readYamlScalar(file, 'auth', 'passwordHash'),
    port: guobaPort(),
    url: `http://127.0.0.1:${guobaPort()}/guoba`,
    createdAt: Date.now(),
    source: force ? 'reset' : 'auto',
  };
  writeCredential(rec);
  log?.info?.(`[yunzai-compat] 锅巴面板账号已${force ? '重置' : '生成'}：${user}`);
  return { changed: true, username: user, password };
}

/* ---------------- 状态 ---------------- */

/**
 * 一次性把面板要显示的东西都算出来。
 *
 * 刻意**不依赖锅巴进程**：安装状态看文件，监听状态走 TCP 探活，
 * 端口读 TRSS 配置。锅巴崩了也能如实告诉用户「装了但没起」。
 */
export async function guobaStatus () {
  const dir = guobaDir();
  const installed = fs.existsSync(path.join(dir, 'index.js'));
  const cfgFile = path.join(dir, 'config', 'application.yaml');
  const port = guobaPort();
  const listening = installed ? await tcpProbe(port) : false;
  const cred = readCredential();
  const username = installed ? readYamlScalar(cfgFile, 'auth', 'username') : '';
  const hasPassword = installed ? Boolean(readYamlScalar(cfgFile, 'auth', 'passwordHash')) : false;

  let version = '';
  if (installed) {
    try {
      version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? '';
    } catch { /* 版本读不到不影响其它字段 */ }
  }

  return {
    installed,
    version,
    dir,
    port,
    listening,
    /** 共享端口模式：锅巴挂在 TRSS 的 HTTP 服务上（helloTRSS） */
    shared: readYamlScalar(cfgFile, 'server', 'helloTRSS') !== 'false',
    lanOnly: readYamlScalar(cfgFile, 'server', 'lanOnly') !== 'false',
    username,
    hasPassword,
    /** 有密码但没有落盘记录（比如用户自己在锅巴里设的），面板就别假装能「查看密码」 */
    credentialSaved: Boolean(cred?.password),
    masterUin: readMaster(),
    masterOpenid: readMasterOpenid(),
    masterSource: readMasterSource(),
    urls: guobaUrls(port),
  };
}

/* ---------------- 安装 ---------------- */

/**
 * 一键安装锅巴。
 *
 * 优先走插件市场的条目（索引里就有 `longhengmu/guoba-plugin-next`），
 * 索引拉不到时直接按仓库名装 —— 装锅巴是硬需求，不该被「索引服务挂了」卡住。
 */
export async function installGuoba ({ log } = {}) {
  if (fs.existsSync(path.join(guobaDir(), 'index.js'))) {
    ensureGuobaConfig({ log });
    return { already: true, dir: guobaDir() };
  }

  let item = null;
  try {
    const market = await getMarket({});
    item = (market.items || []).find(
      (i) => i.installable && String(i.repo || '').toLowerCase() === 'guoba-plugin-next',
    );
  } catch (e) {
    log?.warn?.(`[yunzai-compat] 市场索引不可用，直接按仓库安装：${e?.message ?? e}`);
  }

  log?.info?.('[yunzai-compat] 开始安装锅巴面板');
  if (item) await installFromMarket(item, { log });
  else await installGiteePlugin('longhengmu', 'guoba-plugin-next', { log });

  ensureGuobaConfig({ log });
  return { already: false, dir: guobaDir() };
}
