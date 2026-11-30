#!/usr/bin/env node
/**
 * 跨进程消息段编解码验证。
 *
 *   node test/ipc-codec.mjs
 *
 * 验三件事：
 *
 * 1. **相对路径必须拍成绝对路径**。worker 的 cwd 是 runtime，父进程的 cwd 是宿主根，
 *    同一个 `./plugins/x/a.png` 在两边指向不同文件 —— 编码阶段不拍平，图片就发错了。
 * 2. **Buffer 走 base64**。`fork` 默认 JSON 序列化，Buffer 会被压成 `{type:'Buffer',data:[…]}`
 *    但解回来不是 Buffer，`sendToRoost` 里 `Buffer.isBuffer()` 判不过。
 * 3. **认不出的结构段降级成文本**，不能整条回复丢掉。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { encodeSegments, decodeSegments } = await import('../lib/ipc-codec.mjs');

let pass = 0;
const fails = [];

async function ok(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`ok   ${name}`);
  }
  catch (e) {
    fails.push({ name, error: e });
    console.log(`FAIL ${name}\n     ${e?.message ?? e}`);
  }
}

const startCwd = process.cwd();

await ok('字符串 → text 段', () => {
  assert.deepEqual(encodeSegments('你好'), [{ type: 'text', text: '你好' }]);
});

await ok('空值返回空数组', () => {
  assert.deepEqual(encodeSegments(null), []);
  assert.deepEqual(encodeSegments(undefined), []);
  assert.deepEqual(encodeSegments(false), []);
  assert.deepEqual(encodeSegments(''), []);
});

await ok('Buffer → base64，解码还原成 Buffer', () => {
  const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const enc = encodeSegments(buf);
  assert.equal(enc.length, 1);
  assert.equal(enc[0].type, 'image');
  assert.equal(typeof enc[0].file.b64, 'base64' === 'base64' ? 'string' : 'string');
  assert.equal(enc[0].file.b64, buf.toString('base64'));

  // 走一遍 JSON 往返，模拟 IPC
  const back = decodeSegments(JSON.parse(JSON.stringify(enc)));
  assert.equal(back.length, 1);
  assert.ok(Buffer.isBuffer(back[0].file), '解码后必须是 Buffer');
  assert.ok(back[0].file.equals(buf));
});

await ok('相对路径按 runtime cwd 拍成绝对路径', () => {
  const fakeRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-codec-'));
  process.chdir(fakeRuntime);
  try {
    const enc = encodeSegments({ type: 'image', file: './plugins/miao-plugin/resources/a.png' });
    assert.equal(enc[0].file.path, path.join(fakeRuntime, 'plugins', 'miao-plugin', 'resources', 'a.png'));
    const back = decodeSegments(enc);
    assert.equal(back[0].file, enc[0].file.path);
  }
  finally {
    process.chdir(startCwd);
    fs.rmSync(fakeRuntime, { recursive: true, force: true });
  }
});

await ok('http(s) URL 原样保留', () => {
  const enc = encodeSegments({ type: 'image', file: 'https://example.com/a.png' });
  assert.deepEqual(enc[0].file, { url: 'https://example.com/a.png' });
  assert.equal(decodeSegments(enc)[0].file, 'https://example.com/a.png');
});

await ok('base64:// 与 dataURL 都还原成 Buffer', () => {
  const a = encodeSegments({ type: 'image', file: 'base64://' + Buffer.from('abc').toString('base64') });
  assert.equal(decodeSegments(a)[0].file.toString(), 'abc');

  const b = encodeSegments({ type: 'image', file: 'data:image/png;base64,' + Buffer.from('xyz').toString('base64') });
  assert.equal(decodeSegments(b)[0].file.toString(), 'xyz');
});

await ok('嵌套数组拍平、混合内容保序', () => {
  const enc = encodeSegments([
    '开头',
    [{ type: 'text', text: '嵌套' }],
    { type: 'image', file: Buffer.from('img') },
    { type: 'at', qq: '12345', name: '某人' },
  ]);
  assert.deepEqual(enc.map((i) => i.type), ['text', 'text', 'image', 'at']);
  assert.equal(encodeSegments([['a', ['b']]]).length, 2);
});

await ok('未知结构段降级成文本', () => {
  const enc = encodeSegments([{ type: 'markdown', data: { content: '# 标题' } }]);
  assert.deepEqual(enc, [{ type: 'text', text: '# 标题' }]);

  const str = encodeSegments([{ type: 'json', data: '{"a":1}' }]);
  assert.deepEqual(str, [{ type: 'text', text: '{"a":1}' }]);
});

await ok('认不出的文件引用直接丢弃，不抛错', () => {
  const enc = encodeSegments([{ type: 'image', file: null }, { type: 'image', file: {} }]);
  assert.deepEqual(enc, []);
});

await ok('解码遇到坏数据不炸', () => {
  assert.deepEqual(decodeSegments(null), []);
  assert.deepEqual(decodeSegments([null, 1, 'x', { type: 'image' }]), []);
});

await ok('file:// 转成本地绝对路径', () => {
  const p = path.join(os.tmpdir(), 'yc file with space.png');
  const enc = encodeSegments({ type: 'image', file: 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20') });
  assert.equal(enc[0].file.path, path.resolve(p));
});

/**
 * 合并转发是最容易「静默丢消息」的一段：锅巴的 `#锅巴登录` 就是拿
 * `makeForwardMsg()` 的返回值直接 `reply`，以前整条被丢空、日志只留 `[完成925]`。
 */
await ok('合并转发（node）摊平成普通段，带昵称前缀', () => {
  const enc = encodeSegments({
    type: 'node',
    data: [
      { user_id: 1, nickname: '锅巴', message: '这是面板地址：' },
      { user_id: 1, nickname: '锅巴', message: [{ type: 'text', text: 'http://10.0.0.2:2536/guoba' }] },
    ],
  });
  assert.equal(enc.length, 2);
  assert.equal(enc[0].type, 'text');
  assert.equal(enc[0].text, '[锅巴]\n这是面板地址：');
  assert.equal(enc[1].text, '[锅巴]\nhttp://10.0.0.2:2536/guoba');
});

await ok('合并转发里的图片不丢，嵌套 node 也展开', () => {
  const enc = encodeSegments([
    { type: 'node', data: [{ nickname: '甲', message: { type: 'node', data: [{ nickname: '乙', message: '内层' }] } }] },
    { type: 'node', data: [{ nickname: '丙', message: [{ type: 'image', file: Buffer.from('p') }] }] },
  ]);
  /** 纯图片节点没有 text 可加前缀，就单独补一行昵称，别把说话人丢了 */
  assert.equal(enc.length, 3);
  assert.equal(enc[0].text, '[甲]\n[乙]\n内层');
  assert.equal(enc[1].text, '[丙]');
  assert.equal(enc[2].type, 'image');
});

await ok('空 node 不产生空段（宁可不发，也不发空气泡）', () => {
  assert.deepEqual(encodeSegments({ type: 'node', data: [] }), []);
  assert.deepEqual(encodeSegments({ type: 'node', data: [{ nickname: '空', message: '' }] }), []);
});

/**
 * 引用段必须穿过 IPC。
 *
 * 以前 `case 'reply'` 和 face / poke 一起被丢掉，插件的 `e.reply(msg, true)`
 * 于是变成普通消息 —— 面板上看着像引用了，实际没挂上（2026-11-30）。
 */
await ok('引用段（reply）能穿过 IPC，不被丢掉', () => {
  const enc = encodeSegments([{ type: 'reply', id: 'MID-1' }, { type: 'text', text: '收到' }]);
  assert.equal(enc.length, 2);
  assert.deepEqual(enc[0], { type: 'reply', id: 'MID-1' });
  assert.deepEqual(decodeSegments(enc)[0], { type: 'reply', id: 'MID-1' });
});

console.log(`\n${pass}/${pass + fails.length} 通过`);
if (fails.length) {
  for (const f of fails) console.error(`\n${f.name}\n${f.error?.stack ?? f.error}`);
  process.exit(1);
}
