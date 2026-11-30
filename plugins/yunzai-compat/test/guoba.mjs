/**
 * 锅巴接入层的单测
 * ================
 *
 * 锁住四件容易改坏的事：
 *
 *   ① **yaml 按行替换**不能把用户的注释弄丢（application.yaml 里大段是人写的说明）；
 *   ② **密码哈希**必须与锅巴同款（scrypt$salt$digest，N=32768 r=8 p=1 keylen=64），
 *      参数差一个它验不过，用户就会遇到「面板给的密码登不上」；
 *   ③ **不覆盖别人的密码**：只有 `force` 才动，否则用户自己在锅巴里设的密码会被悄悄改掉；
 *   ④ **主人号码**的格式校验（填错等于通知发不出去，而且不会报错）。
 *
 * 跑法：node --test test/guoba.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { initPaths } from '../lib/paths.mjs';
import {
  guobaDir,
  readYamlScalar,
  setYamlScalar,
  hashPassword,
  randomPassword,
  setCredentials,
  readCredential,
  writeMaster,
  readMaster,
  readMasterSource,
  readMasterOpenid,
  syntheticUin,
  guobaStatus,
  guobaPort,
  tcpProbe,
  ensureGuobaConfig,
} from '../lib/guoba.mjs';

/** 每个用例一个干净的家目录 */
function freshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-guoba-'));
  initPaths({ home });
  return home;
}

function seedConfig(text) {
  const dir = guobaDir();
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  const file = path.join(dir, 'config', 'application.yaml');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

const SAMPLE = `# 基础设置
base:
  city: 北京

# 服务器配置
server:
  host: auto
  # 启动端口号（修改完需要重启）
  port: 28195
  helloTRSS: true
  lanOnly: true

# 登录安全配置
auth:
  username: 'jfzn'
  passwordHash: 'scrypt$abc$def'
  # 二级密码：进入文件管理前要再输一次
  gatePasswordHash: ''
`;

test('yaml 读：能拿到两层标量，去掉引号与行尾注释', () => {
  freshHome();
  const file = seedConfig(SAMPLE);
  assert.equal(readYamlScalar(file, 'auth', 'username'), 'jfzn');
  assert.equal(readYamlScalar(file, 'auth', 'passwordHash'), 'scrypt$abc$def');
  assert.equal(readYamlScalar(file, 'server', 'port'), '28195');
  assert.equal(readYamlScalar(file, 'auth', 'gatePasswordHash'), '');
  assert.equal(readYamlScalar(file, 'nope', 'x'), '');
});

test('yaml 写：替换已有值时保住注释和其它行', () => {
  freshHome();
  const file = seedConfig(SAMPLE);
  setYamlScalar(file, 'auth', 'username', 'roost');
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(readYamlScalar(file, 'auth', 'username'), 'roost');
  /** 人写的注释必须还在，否则下次用户打开 yaml 就全丢了 */
  assert.match(text, /# 二级密码：进入文件管理前要再输一次/);
  assert.match(text, /# 启动端口号（修改完需要重启）/);
  assert.match(text, /gatePasswordHash/);
});

test('yaml 写：section 存在但 key 不存在 → 插进该 section', () => {
  freshHome();
  const file = seedConfig(SAMPLE);
  setYamlScalar(file, 'server', 'lanOnly', 'false');
  assert.equal(readYamlScalar(file, 'server', 'lanOnly'), 'false');
  /** 插在 section 里，不能跑到别的 section 去 */
  const text = fs.readFileSync(file, 'utf8');
  const serverAt = text.indexOf('server:');
  const authAt = text.indexOf('auth:');
  const hitAt = text.indexOf('lanOnly:');
  assert.ok(hitAt > serverAt && hitAt < authAt);
});

test('yaml 写：section 不存在 → 追加到文件末尾', () => {
  freshHome();
  const file = seedConfig(SAMPLE);
  setYamlScalar(file, 'jwt', 'secret', 'k3y');
  assert.equal(readYamlScalar(file, 'jwt', 'secret'), 'k3y');
});

test('密码哈希：格式与锅巴同款，参数一致才能验过', () => {
  const pw = 'TestPass12345678';
  const hash = hashPassword(pw);
  const parts = hash.split('$');
  assert.equal(parts.length, 3);
  assert.equal(parts[0], 'scrypt');

  /** 用锅巴的参数自己算一遍，必须一致（否则它验不过我们写的哈希） */
  const salt = Buffer.from(parts[1], 'base64url');
  const expect = crypto.scryptSync(pw, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  assert.equal(expect.toString('base64url'), parts[2]);
  assert.equal(salt.length, 16);
});

test('随机密码：16 位，不含容易看错的 0O1lI', () => {
  for (let i = 0; i < 20; i++) {
    const pw = randomPassword();
    assert.equal(pw.length, 16);
    assert.match(pw, /^[A-Za-z2-9]+$/);
    assert.doesNotMatch(pw, /[0O1lI]/);
  }
  /** 两次不该一样（32 位熵以上，撞上就是随机源坏了） */
  assert.notEqual(randomPassword(), randomPassword());
});

test('设置密码：首次生成并落盘，第二次不覆盖', () => {
  freshHome();
  seedConfig(SAMPLE.replace("'jfzn'", "''").replace("'scrypt$abc$def'", "''"));

  const first = setCredentials({});
  assert.equal(first.changed, true);
  assert.equal(first.username, 'roost');
  assert.equal(first.password.length, 16);

  const saved = readCredential();
  assert.equal(saved.password, first.password);
  assert.equal(saved.source, 'auto');

  /** 第二次不带 force：一个字都不能改 */
  const second = setCredentials({});
  assert.equal(second.changed, false);
  assert.equal(second.username, 'roost');
  assert.equal(second.reason, '已有密码，未覆盖');
});

test('设置密码：force 才覆盖，并把 source 记成 reset', () => {
  freshHome();
  seedConfig(SAMPLE.replace("'jfzn'", "''").replace("'scrypt$abc$def'", "''"));

  const first = setCredentials({});
  const reset = setCredentials({ force: true });
  assert.equal(reset.changed, true);
  assert.notEqual(reset.password, first.password);
  assert.equal(readCredential().source, 'reset');
});

test('设置密码：沿用已有用户名，不擅自改成 roost', () => {
  freshHome();
  seedConfig(SAMPLE.replace("'scrypt$abc$def'", "''"));
  const r = setCredentials({ force: true });
  assert.equal(r.username, 'jfzn');
});

test('设置密码：锅巴没装时报错并说清下一步', () => {
  freshHome();
  assert.throws(() => setCredentials({}), /先安装/);
});

test('主人号码：5-13 位数字才收（13 位是虚拟号），非法值明确报错', () => {
  freshHome();
  assert.equal(writeMaster('123456789'), '123456789');
  assert.equal(readMaster(), '123456789');

  assert.throws(() => writeMaster('abc'), /一串数字/);
  assert.throws(() => writeMaster('123'), /一串数字/);
  assert.throws(() => writeMaster('12345678901234'), /一串数字/);

  /** 清空是合法操作（表示不设主人） */
  assert.equal(writeMaster(''), '');
  assert.equal(readMaster(), '');
});

test('主人来源：roost 自动同步与手动填写要能区分，状态里带出去', async () => {
  freshHome();
  assert.equal(readMasterSource(), '');

  writeMaster('123456789', 'roost', '8C7419D4B8500528C2248E85360A719D');
  assert.equal(readMaster(), '123456789');
  assert.equal(readMasterOpenid(), '8C7419D4B8500528C2248E85360A719D');
  assert.equal(readMasterSource(), 'roost');
  const st = await guobaStatus();
  assert.equal(st.masterSource, 'roost');
  assert.equal(st.masterOpenid, '8C7419D4B8500528C2248E85360A719D');

  writeMaster('987654321');
  assert.equal(readMasterSource(), 'manual');
  assert.equal((await guobaStatus()).masterSource, 'manual');
});

test('虚拟号：13 位 9 开头、稳定、撞不上真 QQ 号', () => {
  freshHome();
  const a = syntheticUin('8C7419D4B8500528C2248E85360A719D');
  const b = syntheticUin('8C7419D4B8500528C2248E85360A719D');
  const c = syntheticUin('600E919B105C1BF86224B78CC17CEEE4');
  assert.equal(a, b, '同一个 openid 必须永远算出同一个号');
  assert.notEqual(a, c);
  assert.match(String(a), /^9\d{12}$/);
  assert.ok(a > 9_000_000_000_000 && a < 10_000_000_000_000);

  /** 虚拟号能写进去、能读回来，来源标记为 roost-virtual */
  writeMaster(String(a), 'roost-virtual', '8C7419D4B8500528C2248E85360A719D');
  assert.equal(readMaster(), String(a));
  assert.equal(readMasterSource(), 'roost-virtual');
  assert.equal(readMasterOpenid(), '8C7419D4B8500528C2248E85360A719D');
});

test('端口：读 TRSS 的 server.yaml，读不到退回 2536', () => {
  freshHome();
  const dir = path.join(guobaDir(), '..', '..', 'config', 'config');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'server.yaml');
  fs.writeFileSync(file, 'server:\n  port: 3456\n', 'utf8');
  assert.equal(guobaPort(), 3456);

  fs.writeFileSync(file, 'server:\n  host: auto\n', 'utf8');
  assert.equal(guobaPort(), 2536);
});

test('ensureGuobaConfig：从模板生成，并补齐三项关键配置', () => {
  freshHome();
  const dir = guobaDir();
  fs.mkdirSync(path.join(dir, 'defSet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'defSet', 'application.yaml'),
    'server:\n  helloTRSS: false\n  lanOnly: true\njwt:\n  secret: ""\n',
    'utf8',
  );

  assert.equal(ensureGuobaConfig({}), true);
  const file = path.join(dir, 'config', 'application.yaml');
  assert.equal(readYamlScalar(file, 'server', 'helloTRSS'), 'true');
  const secret = readYamlScalar(file, 'jwt', 'secret');
  assert.equal(secret.length, 32);
});

test('tcpProbe：没人听的端口返回 false，不会挂住', async () => {
  const ok = await tcpProbe(1, 300);
  assert.equal(ok, false);
});
