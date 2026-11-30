# yunzai-compat

在 roost 里直接运行**原版 Yunzai 插件**（miao-plugin、ZZZ-Plugin 等）的兼容层。
原版插件代码一行不改，靠 vendor 进来的 TRSS-Yunzai 运行时跑起来，并带一个插件管理页。

- 底座：TRSS-Yunzai 3.1.3（GPL-3.0，见 `LICENSE`），位于运行时目录的 `runtime/`
- 形态：内建插件（没有 `plugin.json`）。外部插件协议的 `ready` 帧没有 pages，拿不到 `registerPage`

## 为什么是内建插件

外部插件协议 v2 的 `ready` 帧只解析 `commands` / `menus` / `levels`，
`ctx.registerPage` 与 `ctx.registerRoute` 只对主进程插件开放。管理页要用，所以做成内建插件。

代价：原版插件是第三方代码。它跑在独立子进程里（崩溃不会拖死宿主，重载等于重启），
但仍是本机同权限进程，装谁等于信任谁。

## 进程模型：Yunzai 跑在子进程里

宿主是 roost，`process.cwd()` 是宿主根；Yunzai 生态要求 `cwd` 是 Yunzai 根，
插件里到处是 `./data/...`、`./plugins/...`。两者不可能在同一个进程里同时成立。

早期版本用「临时 `chdir` 到运行时 + 串行锁」绕，只在同步窗口内有效 ——
插件在加载期注册的 `setTimeout`（miao 的 `setTimeout(Index.init, 1000)`）、
延迟读配置的代码在窗口之外触发时，相对路径全部落到宿主目录。这条路上补不住。

现在把整个运行时搬到 `fork()` 出来的子进程，**子进程的 `cwd` 直接设成运行时目录**：

```
宿主进程（cwd = 宿主根）                    worker 进程（cwd = runtime）
  manager.mjs                                 worker.mjs
    ├─ fork(cwd: runtime) ─────────────────▶  lib/bot.js → config/init.js
    │                                          → PluginsLoader.load()
    ├─ {type:'event', ctx} ────────────────▶  prepareEvent → deal()
    │                                          ↓
    │  ◀──────────────── {type:'reply', contents}  e.reply(...) 编码
    ├─ sendToRoost() 真正发出
    │
    │  ◀──────────────── {type:'ready', plugins, rules}
    └─ {type:'api', action} ⇄ {type:'api_response'}   Bot.* 代理
```

三件事随之解决：延迟任务的相对路径、插件崩溃的波及面、重载的彻底程度
（杀子进程重启，不靠清 ESM 缓存）。参考实现：`yunzaijs/alemonjs-load-yunzai`。

跨进程只传 JSON：`Buffer` 转 base64；**相对路径在子进程里就拍成绝对路径**
（`lib/ipc-codec.mjs`），因为父进程的 cwd 不同，同一个相对路径在两边指向不同文件。

## 目录布局（重的东西共用，轻的东西按机器人）

| 路径 | 归属 | 内容 |
| --- | --- | --- |
| `plugins/yunzai-compat/` | 插件代码（全实例共用） | 入口、兼容层、管理页，约 80 KB |
| `<HOME>/data/shared/yunzai-compat/runtime/` | **共用** | TRSS 官方代码 + `node_modules` + 渲染器 |
| `<HOME>/data/shared/yunzai-compat/runtime/plugins/` | **共用** | 下载的原版插件（miao-plugin / genshin / …） |
| `<HOME>/data/shared/yunzai-compat/kv.json` | **共用** | 插件状态：cookie、uid 绑定 |
| `<HOME>/data/shared/yunzai-compat/res-cache/` | **共用** | 渲染资源缓存（CSS / 字体 / 立绘） |
| `<HOME>/data/shared/yunzai-compat/downloads/` | **共用** | 安装用的临时包 |
| `<HOME>/data/bots/<botId>/plugins/yunzai-compat/` | **按机器人** | 宿主的 `ctx.dataDir`，放该机器人的日志 |

共享根取宿主的 `ctx.sharedDir`（框架 1.2.3 起的一等能力，形如
`<HOME>/data/shared/<插件id>`），跟实例走、不跟机器人走。

### 共享根怎么定

按优先级：

1. `ROOST_YUNZAI_SHARED` —— 人工覆盖，同一台机器跑多个实例时让它们共用一份运行时；
2. `ctx.sharedDir` —— 框架给的主路径；
3. `<HOME>/data/yunzai-compat` —— **老框架的回退**，从 `ctx.dataDir` 反推 `<HOME>`；
4. `<插件目录>/.data` —— 脱离宿主单跑（调试）。

第 3 条只为「插件比框架先升级」这个窗口存在：市场里的插件版本会早于框架上架，
用户还在老核心上时必须能跑起来，所以这条**不能删**。

从老框架升上来时，`data/yunzai-compat` 会被整体搬到 `data/shared/yunzai-compat`
（只在新位置为空时搬；搬不动就留在原处继续用，不会让 188 MB 运行时凭空消失）。

### 为什么不按机器人分

1. **运行时只起一份**。TRSS 的 `PluginsLoader` 是静态单例、`global.Bot` 只有一个实例。
   多个机器人共用同一个 worker 进程，事件按 `selfId` 区分，和官方「多账号一个进程」的形态一致；
   真要一鸟一进程，得先解决 KV 与插件状态的按机器人分区。
2. **体积不允许**。`node_modules` 125 MB + 原版插件 48 MB，按机器人复制不可接受。
3. **KV 的键是用户维度**。`miao:cookie:<QQ号>`、`miao:uid:<QQ号>` 跟着人走，
   同一个用户问哪只鸟都该是同一份 cookie，拆开反而要绑两次。

所以按机器人的 `ctx.dataDir` 只放日志与临时产物。真要按机器人隔离插件状态，
需要在 worker 侧再做一层状态分区，那是另一件事。

## 消息链路

```
ctx.on('message')          只收非命令消息（roost 前缀是 /，yunzai 用 #）
  → 编码成事件，IPC 下发给 worker（串行，一条处理完再下一条）
  → worker 里 cwd 就是 Yunzai 根：
      Bot.prepareEvent()   官方实现，补 friend / group / reply / atBot
      PluginsLoader.deal() 官方实现：黑白名单 → 冷却 → 事件过滤 → 上下文 → 正则 → 权限 → 执行
  → e.reply(...) 编码成段数组上抛（Buffer → base64，相对路径 → 绝对路径）
  → 父进程 sendToRoost() 真正发出，回执真实发送结果
```

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `ROOST_HOME` | 宿主根目录，老框架下决定 `<HOME>/data/yunzai-compat` 的位置 |
| `ROOST_YUNZAI_SHARED` | 直接指定共享目录，优先级高于 `ctx.sharedDir`。同一台机器跑多个实例（开发实例 + 运行副本）时让它们共用一份 188 MB 运行时 |
| `PUPPETEER_EXECUTABLE_PATH` | 指定浏览器。默认按 Chrome → Edge 探测，不下载 150 MB Chromium |

命令匹配交给原版插件的正则（miao 有 71 条），不翻写成 roost 命令，所以不存在「命名不一致」。

## 运行时改了什么（只有三处）

| 位置 | 改动 | 原因 |
| --- | --- | --- |
| `runtime/lib/config/redis.js` | 换成内存 KV + JSON 落盘 | 官方版会 spawn valkey 子进程，宿主进程里再起一个数据库不合适 |
| 入口不调 `Bot.run()` | 只调 `PluginsLoader.load()` | `run()` 会 listen 端口并起协议端，而 roost 本身就是协议层 |
| `runtime/renderers/puppeteer/config.yaml` | 首次启动探测本机浏览器并写入 | 官方支持的配置位，省掉 150 MB Chromium 下载 |

其余（`lib/bot.js`、`lib/plugins/loader.js`、`lib/listener/*`）都是官方原样。

## `file:` 依赖的链接会自愈

TRSS 把 lodash / md5 / moment / node-fetch / oicq 放在 `lib/modules/` 下，
用 `"lodash": "file:./lib/modules/lodash"` 声明，npm 在 Windows 上建的是**绝对路径**
junction。目录一旦被搬动（换机器、迁移共享根）或**被复制**（`cpSync`、资源管理器、
解压），这两种坏法都会让运行时报 `Cannot find package` 或 `Cannot find module`：

- 链接还指着旧地址 → 断链；
- junction 被解引用成真实目录 → 链接不「断」，但 `lodash/index.js` 里的
  `import "../../../node_modules/es-toolkit/..."` 会从真实路径算，落到错误的层。

所以每次启动都会按 `lib/modules/` 逐项核对，三种情况都修：缺链接补建、断链重建、
同版本的真实目录换回链接（有版本号的正式包不动，避免把用户自己装的版本降级）。
这一步只改链接，不重装，也不联网。

## 管理面板

面板 → 「Yunzai 插件」，六块：

| 标签页 | 做什么 | 关键点 |
| --- | --- | --- |
| 已安装 | 列插件、版本、规则数、入口状态；安装 / 链接安装 / 卸载 / 重载 | 链接安装建目录联结，不复制源码，改代码立即生效 |
| 插件市场 | 从社区索引拉清单，搜索、按分类筛、一键安装 | 见下 |
| 锅巴面板 | 锅巴的一键安装 / 账号密码 / 打开 / 状态自检 | 见下；深度管理都在锅巴里，我们只做接入 |
| 设置项 | 有锅巴适配的插件按它自己的 `schemas` 渲染表单 | 读写走子进程里的 `guoba.support.js`，与 `#喵喵设置` 同一条路径，保存即生效 |
| 依赖 | 每个插件声明了多少、缺哪些 | 只装缺的，装到运行时根目录 |
| 下载 / 更新 | 最新 tag 与本地版本比对、更新、重装默认分支 | 来源记在共享根 `sources.json`，没记录就不猜仓库 |

### 锅巴面板

**为什么不自己做一套后台**：锅巴的配置管理（表单化改 yaml、热更新）、插件管理、消息记录、
日志、终端、文件、备份、沙盒都比我们完整，重写一遍既追不上也没意义。所以本插件只负责
锅巴**自己解决不了**的三件事：

| 问题 | 谁解决 |
| --- | --- |
| 装不上（它没法安装自己） | 本插件的「一键安装」 |
| 连不上（不知道地址、密码、起没起） | 状态卡 + 自动生成密码 + 一键打开 |
| 没数据（好友/群/消息统计全是 0） | worker 把 chat-map 与 redis 统计接上 |

**页面顶部那张卡**是入口，四种形态：未安装（给安装按钮）、已安装未启动（给重启）、
运行中（给打开 / 复制地址 / 查看密码 / 重置）、端口被占（给改端口的指引）。

一键安装走插件市场索引里的 `longhengmu/guoba-plugin-next`，装完自动写三项配置
（`helloTRSS: true`、`lanOnly: true`、随机 `jwt.secret`）并生成 16 位随机密码。

密码存在共享根 `guoba-credential.json`，面板可随时「查看」——**是明文**，保护级别等于
数据目录权限，别把整个 `data/` 分享出去。账号密码写完后必须重载：锅巴的 `cfg` 是内存缓存，
光写 yaml 它读不到，会出现「新密码登不上、旧密码还能用」。

**打开面板**用宿主面板的 postMessage 桥（插件页是 opaque origin，`window.open` 会被拦）。
桥只做两件事：开一个 http(s) 链接、复制一段文本，参数都走白名单，且只认自己挂的插件页
（`e.source === iframe.contentWindow`，因为 opaque origin 的 `e.origin` 恒为 `"null"`）。
点「打开锅巴面板」时会顺手把账号密码复制到剪贴板，登录页粘贴即可——锅巴的
`trustedIps` 只免验证码、**不免密码**，而新窗口是独立 origin，父页跨源注不进登录态，
所以没有真正的免登录。

**数据怎么接上的**：

- 好友 / 群聊数量 → `Bot.getFriendMap()` / `getGroupMap()` 返回 chat-map 里**已配对**的会话
  （只算能推送的，`seen` 桶不算，否则数字比实际能推的多）；
- 消息统计 → worker 在收消息、被动回复成功、主动发送成功三处写 `Yz:count:{receive,send}:msg:total:*`
  到 `global.redis`。锅巴与兼容层同进程共用这份 KV，写完它立刻读得到；
- 主人 QQ 号 → **默认从 roost 的主人自动同步**：`ctx.owners[0]` 是 openid，经
  `ctx.identity.uinOf()` 反查 QQ 号后写进 `guoba-master.json`，worker 启动时再写进
  TRSS 的 `config.other.masters`（**不能直接赋 `cfg.master`，那是 getter**）。
  - `masters` 里写的是 **openid**，不是 QQ 号：TRSS 的 `e.isMaster` 用
    `e.user_id` 比对，而官方接口只给 openid；写 QQ 号会让主人自己发 `#锅巴帮助`
    也收到「暂无权限，只有主人才能操作」。`masterQQs` 仍保留 QQ 号兼容老插件。
  - 没绑 QQ 号时不留空：写 onebot 兼容层同款的**合成号**（`9_000_000_000_000 +
    sha1(openid)`，13 位 9 开头、稳定、撞不上真号）当面板占位，来源标为
    `roost-virtual`。权限与验证码都走 openid，所以照常可用；绑了真号后点
    「从 roost 同步」自动升级成真号。用户手填的值永远优先，不被覆盖。

### 插件市场

清单来自 [Yunzai-Bot-plugins-index](https://github.com/yhArcadia/Yunzai-Bot-plugins-index)
（社区维护的六个 Markdown 表格，约 440 条）。索引没有 API，所以是拉原文自己解表格，
缓存 6 小时；索引整体拉不到时退回上次缓存，并在面板上标明。

能装的三类：

- **GitHub 仓库** —— codeload 的 zip，默认分支从 API 问，问不到就按 master → main 试；
- **Gitee 仓库** —— `/repository/archive/<分支>.zip`；
- **单文件插件** —— 下载源码直链到 `plugins/example/`（TRSS 对这种目录按「每个 js 一个插件」加载）。

解压用自带的 `lib/unzip.mjs`（zlib 直解），**不调系统 tar**：Git Bash 里的 GNU tar 不认 zip，
Windows 的 bsdtar 又会把 `C:\x.zip` 的冒号当远程主机，两种启动方式行为不同。

### 页面连不上宿主（`Failed to fetch`）

面板里的插件页跑在 `sandbox` iframe 里，是 opaque origin，**`Content-Type: application/json`
会触发 CORS 预检**；这一环在某些机器上会被本地安全软件改写，预检失败后浏览器只给一句
`TypeError: Failed to fetch`，服务端一条日志都没有。

所以本页的请求约定：读请求不带 `content-type`；写请求用 `text/plain` 装 JSON
（服务端这层接受，见框架 `allowsPlainBody()`），全程不触发预检。

页面还内置了一个自检：地址加 `?diag=1`（或在第一次连不上时自动跑一次），
会把「GET 无头 / GET 带头 / POST text/plain / POST JSON」四种组合的真实结果
打进「操作日志」，能直接看出是哪一环断的。

### 网络与代理

`lib/net.mjs` 统一处理：直连（6 秒拿到响应头即可，body 不设限）→ 代理 → GitHub 镜像。
代理认 `ROOST_YUNZAI_PROXY` / `HTTPS_PROXY` / `https_proxy` / `ALL_PROXY`，
面板「插件市场」里填的地址会存到共享根 `market.json` 并立即生效。

Node 的 `fetch` 不读环境变量里的代理，所以隧道是自己用 `CONNECT` 拼的
（`net` 连代理 → `CONNECT host:443` → 在 socket 上做 TLS → `http.request` 走这条加密 socket），
并手动跟随 302（Gitee 的归档地址会先跳到带签名的直链）。

## 主动推送（原版插件的定时任务）

Yunzai 插件往固定群推消息时用的是 QQ 号（`Bot.sendGroupMsg(123456, ...)`），
而 roost 的 `ctx.push(chatId, ...)` 要的是 **openid**（每只鸟、每个开发者应用都不同）。
兼容层负责这次换算，来源有两处：

| 来源 | 说明 |
| --- | --- |
| **面板里配对过** | 在「已安装 → 主动推送对象」里把「群号 / QQ号 ↔ openid」配成一对。**没聊过天的群也能推** |
| **面板「身份」绑定过** | 框架层面的绑定，读得到就用（`ctx.identity` 对插件只读，兼容层不改它） |

### 为什么必须人工配对一次

官方接口**只给 openid，不给群号 / QQ号**。所以「让它发一条消息就能换出来」是不成立的
（2026-11-30 真机验证）—— 消息里根本没有号码，拿什么换。正确流程只有一条：

1. 让目标群 / 人给机器人发一条消息（内容随意）；
2. 打开面板「插件 → Yunzai 插件 → 已安装 → 主动推送对象」，它会出现在 **待配对** 里，
   带着群名（有的话）和打码的 openid；
3. 填上群号 / QQ号 → 点「绑定」，这条升进 **已配对**，右侧有「测试」「解绑」。

两步都做完，原版插件里的 `Bot.sendGroupMsg(那个号码, ...)` 才推得出去。
换不到时报错会**说清是哪个号码、下一步去哪配**，不静默丢失：

```
群 999999 还没配 openid。先让这个群发一条消息，再到面板
「Yunzai 插件 → 主动推送对象」里给它填上群号 999999 完成配对
```

### @ 人：走 markdown

官方纯文本没有 at 结构，所以「@昵称」以前只能拼成文字，而且 miao 这类插件只给
目标 id（openid）、不给名字，聊天里就出现整串 `@8C7419D4B8…`（2026-11-30 上报）。

现在只要消息里含 at 段，就整体改走 **markdown 消息**，at 用官方标签：

```
<qqbot-at-user id="OPENID" />
```

这是唯一能让 @ 真正生效的写法。换不出 openid 的 at（比如插件塞的是 QQ 号而
映射表里没有）才降级成 `@昵称` / `@前8位`，不会再把整串 openid 甩出来。

发的内容走宿主 `ctx.push` 的段数组能力，所以**图片、文件也能主动发**
（文本合并一条，每个媒体各一条 `msg_type=7`；频道只能发文本）。
排查定时推送发不出去时，先在「已配对」那一行点「测试」。

## 联系人：好友 / 群 / 群成员 / 信息卡

面板「联系人」页读的是**宿主的事件账本与群档案**，不是兼容层自己攒的缓存：

| 数据 | 来源 | 持久化 |
| --- | --- | --- |
| 名字 / 群名片 / 头像 | 事件报文里的 `payload.author`（`ctx.people` 与 `ctx.ledger.search` 都会拆出来） | 账本，默认留 7 天 |
| QQ 号 / 人工备注 | 面板「身份」绑定表 | `identity.json`，永久 |
| 首次 / 最后活跃、消息数 | 统计库 `members` 表 | 累计，不随保留期清 |
| 群名 / 人数 / 简介 | 群档案 | `groups.json`，永久 |
| 能不能主动私聊 | 可达性三态（加了好友 ≠ 能主动发） | `reach.json`，永久 |

**三个数字口径要认清，别当成更大的东西：**

- 「联系人」= **跟机器人互动过的人**，不是好友全集。官方没有查好友列表的接口，
  接入之前就存在的关系永远未知。
- 「群成员」= **在账本保留期内于该群说过话的人**，不是成员名册。官方没有查群成员的接口，
  `memberNum` 只是群里显示的人数。
- 「最近发言」只覆盖账本保留期（默认 7 天），更早的记录会被滚动删除。

宿主版本低于 1.2.3-beta.5 时这几个接口会返回 `unsupported`，面板显示升级提示而不是空表。

## 已知限制

- **群冷却**：TRSS 默认 `singleCD: 2000ms`，同一个人 2 秒内发第二条命令会被静默丢弃，这是原版行为。
- **事件串行**：同一时刻只处理一条消息（TRSS 共享一个 Puppeteer，并发容易互相打断），
  慢命令会排在后面。多机器人共用这一个队列。
- **主动推送要先配对**：群从没发过言、面板也没配过，就换不到 openid —— 见上一节。
  频道 / 频道私信只能发文本（官方没有频道侧的 `files` 上传端点）。
- **单进程一份**：多机器人共用一个 worker 与一份 KV，见上文。
- **子进程不是沙箱**：崩溃隔离、cwd 隔离都有，但仍是本机同权限进程。
