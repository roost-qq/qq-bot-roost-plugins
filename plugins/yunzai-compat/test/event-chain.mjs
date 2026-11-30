/**
 * 消息事件链契约
 * ==============
 *
 * 2026-11-30 踩过的坑：兼容层以前直接 `await PluginsLoader.deal(data)`，
 * 绕过了 `Bot.em('message...')`。锅巴的 ChatService 挂在 `message` 事件上
 * 落库（「消息记录」页的数据源），从来收不到，页面一直是空的。
 *
 * 后来补 emit 时又直接在 deal 之后发了一遍 `message`，导致 TRSS 自己的
 * lib/events/message.js 监听器二次 deal，同一对象在 loader.js:274 重定义
 * isSr，报 `Cannot redefine property: isSr`。
 *
 * 正解是照抄原生：只在事件入口 emit 一次，逐级冒泡到 `message`，
 * 由 TRSS 的监听器 deal、锅巴的监听器落库——各一次。
 *
 * 跑法：node --test test/event-chain.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const workerSrc = fs.readFileSync(path.join(here, '..', 'lib', 'worker.mjs'), 'utf8');

test('事件入口走 Bot.em，不再自己直接 deal', () => {
  assert.match(workerSrc, /global\.Bot\.em\(eventName, data\)/,
    '必须走原生事件链，锅巴的 message 监听器才收得到');
  assert.doesNotMatch(workerSrc, /await PluginsLoader\.deal\(data\)/,
    '自己 deal 会让事件链上的 TRSS 监听器二次 deal，重定义 isSr 报错');
});

test('群消息用 message.group.normal，私聊用 message.private', () => {
  assert.match(workerSrc, /isGroup \? 'message\.group\.normal' : 'message\.private'/);
});

test('逐级冒泡：挂在 message 上的 deal 与落库各触发一次', () => {
  // 复刻 lib/bot.js:445 的 em 实现
  class Bot extends EventTarget {
    em (name, data) {
      while (true) {
        this.dispatchEvent(new Event(name));
        const i = name.lastIndexOf('.');
        if (i === -1) break;
        name = name.slice(0, i);
      }
    }
  }
  const bot = new Bot();
  let deals = 0;
  let records = 0;
  bot.addEventListener('message', () => { deals += 1; });   // lib/events/message.js
  bot.addEventListener('message', () => { records += 1; }); // 锅巴 ChatService

  bot.em('message.group.normal', {});
  assert.equal(deals, 1, 'deal 只能一次');
  assert.equal(records, 1, '落库只能一次');

  bot.em('message.private', {});
  assert.equal(deals, 2);
  assert.equal(records, 2);
});

/**
 * 群消息的 `pickMember` 契约。
 *
 * TRSS 的 `prepareEvent()` 只要看到 `data.group` 就会调
 * `data.group.pickMember(data.user_id)` 生成 `e.member`（`lib/bot.js:422`）。
 * 以前这里写成 `pickMember: (id) => member(id)`，而 `member` 是当前发言人的
 * **对象**，结果每条群消息都在进插件之前抛 `TypeError: member is not a function`，
 * 宿主对外只说一句「消息处理失败」（2026-11-30 用户报）。私聊没有 `group`，所以不炸。
 */
test('pickMember 同步返回成员对象，不能把 member 当函数调', () => {
  assert.match(workerSrc, /const memberOf = \(id\) =>/, '要有显式的成员构造函数');
  assert.doesNotMatch(workerSrc, /pickMember:\s*\(id\)\s*=>\s*member\(id\)/,
    'member 是对象不是函数，这样写会让所有群消息抛错');
  assert.match(workerSrc, /pickMember: memberOf/, 'pickMember 必须指向 memberOf');
});

/**
 * 锅巴看到 `e.platform` 有值会认为「这个平台发不了消息」，只往后台 console 打印
 * 就返回（`apps/helper.js:69`），指令显示「完成」但一条消息都没有。
 * 兼容层必须显式清空，否则 `#锅巴帮助` 永远静默（2026-11-30 实测）。
 */
test('事件上不留 platform：锅巴见到它只往后台打印，不发消息', () => {
  assert.match(workerSrc, /data\.platform = undefined/);
});

/**
 * 头像：锅巴按 openid 拼官方头像要用 appId（`model/avatar.js` 的 botAppId）。
 * 兼容层的占位 bot 没带它时，面板里的人和群全只剩首字兜底（2026-11-30 用户报）。
 */
test('占位 bot 带 appId，锅巴才拼得出 openid 头像', () => {
  assert.match(workerSrc, /ROOST_YUNZAI_APPID/, '父进程要把宿主配置的 appId 传进来');
  assert.match(workerSrc, /appid: getAppId\(\)/, '占位 bot 上要有 appid');
  assert.match(workerSrc, /info:\s*\{\s*appid:\s*getAppId\(\)\s*\}/,
    'botAppId() 优先读 info.appid');
});

/**
 * 没有官方 msg_id 时不能给锅巴喂「自己发的」消息：
 * 空 id 在锅巴 `#index` 里不去重，面板会和历史那份显示成两条；
 * 点它复读前端又因为「没有 id」直接忽略。
 */
test('回执没有官方 id 时不伪造 sent，也不喂给锅巴', () => {
  assert.match(workerSrc, /if \(!mid \|\| mid === 'sent' \|\| mid === 'ok'\) return/,
    '无 id 时跳过实时回显，比重复显示好');
  const managerSrc = fs.readFileSync(path.join(here, '..', 'lib', 'manager.mjs'), 'utf8');
  assert.doesNotMatch(managerSrc, /messageId: ok \? \(sentId \|\| 'sent'\)/,
    '不能拿 sent 当消息 id 回传');
});

/**
 * QQBot 档的 UI（rawMsg / rawEvent 菜单）由前端读 `adapter.name` 判定，
 * 后端实打实的 SDK / Redis 分支读 `adapter.id`。两个字段分开设：
 * 前端拿到 QQBot 才显示 raw 菜单，后端保持 roost 才不会走没接的 sdk。
 */
test('adapter 前端身份 QQBot、后端身份 roost，raw 菜单才出又不落 SDK 分支', () => {
  assert.match(workerSrc, /name:\s*'QQBot'/,
    '前端 bots.js 读 adapter.name，设成 QQBot 才有 rawMsg/rawEvent 菜单');
  assert.match(workerSrc, /id:\s*'roost'/,
    '后端 isQQBot 读 adapter.id 优先，保持 roost 才不走没接的 SDK/Redis');
});

/**
 * rawMsg / rawEvent 的内容来自事件的 `raw` 字段（锅巴 #parseUpload 会 JSON.parse）。
 * 不带就是 dump 化简后的事件对象，那不是 roost 的原文。
 */
test('事件带 roost 原文，锅巴 raw 菜单才显示自己的消息对象', () => {
  assert.match(workerSrc, /\.\.\.\(ctx\.raw \? \{ raw: ctx\.raw \} : \{\}\)/,
    'worker 要把 toDispatchContext 带的 raw 透传给锅巴');
  const outSrc = fs.readFileSync(path.join(here, '..', 'lib', 'segment-out.mjs'), 'utf8');
  assert.match(outSrc, /raw:\s*JSON\.stringify\(\{/, 'toDispatchContext 要序列化 roost 消息');
});
