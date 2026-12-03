# B站互动通知协议记录

记录日期：2026-12-02。对应目标版本：`media-parser 0.6.0`。

本记录说明 v0.6 客户端与内容适配采用的固定读取路径、字段含义和恢复边界。离线测试只使用合成响应，不代表目标账号的权限、真实字段完整性或 QQ 投递已经通过验收。

## 固定来源

| 类别 | 方法与固定地址 | 凭据 |
| --- | --- | --- |
| 收到的赞 | `GET https://api.bilibili.com/x/msgfeed/like` | 现有 B站登录 Cookie |
| 评论与回复 | `GET https://api.bilibili.com/x/msgfeed/reply` | 现有 B站登录 Cookie |
| 新增粉丝 | `GET https://api.bilibili.com/x/relation/followers` | 现有 B站登录 Cookie |

三个路径位于既有 `bili-client.js` 固定白名单中，保持 HTTPS、无自动重定向、总截止时间和响应体上限。新增读取全部按 `kind: data` 进入既有 `bilibili` 请求协调器，与私信共享账号、请求间隔、数据预算、冷却和凭据代次；没有新增平台或额外额度。

点赞与回复使用以下公共参数：

```text
platform=web
mobi_app=web
build=0
web_location=333.40164
```

两类游标分别使用：

```text
收到的赞：id=<通知 ID>&like_time=<秒>
评论与回复：id=<通知 ID>&reply_time=<秒>
```

两类不能共用游标。粉丝读取使用已由运行时 `nav()` 核实的当前登录账号 UID：

```text
vmid=<verified account UID>
pn=<1-based page>
ps=<1..50>
order=desc
```

客户端不接受第三方账号作为本次监控目标，也不从粉丝列表结果推断登录账号。

## 返回结构与身份

所有大整数 ID 由无损 JSON 解析保留为十进制字符串。内容适配再次校验 ID 格式，避免浮点、前导零或其他重写后的身份进入状态。

### 收到的赞

响应读取 `data.latest.items` 与 `data.total.items`，按 `item.id` 合并。同一通知 ID 同时出现时，以可信 `like_time` 较新的变体为准；时间相同则以较大的 `counts` 为准。展示名单顺序、昵称或头像变化不构成新活动。

已使用字段：

| 字段 | 含义与处理 |
| --- | --- |
| `item.id` | 点赞聚合通知身份 |
| `item.users[]` | 当前可见点赞者摘要；`mid` 为 UID，`nickname` 为展示名 |
| `item.counts` | 当前聚合人数，不解释为两次检查之间的精确新增数 |
| `item.like_time` | 平台提供的秒级更新时间 |
| `item.item.item_id` | 被点赞对象 ID；用于评论锚点时不代替通知 ID |
| `item.item.type` | 对象业务类型 |
| `item.item.business` | 对象说明 |
| `item.item.title` | 对象标题 |
| `item.item.desc` | 可取得的评论或内容片段 |
| `item.item.uri` / `native_uri` | 候选 B站 HTTPS 来源链接 |

`data.total.cursor` 的 `id` 与 `time` 是下一页游标，`is_end` 必须明确为布尔值或 `0`／`1`。缺失的 `data.latest`、`latest: null` 或该桶没有有效 `items` 时，最新桶按空数组处理；`total.items: null` 只在游标明确 `is_end` 时按空页处理。`total.items` 缺失、游标缺失或格式含糊仍按响应错误处理。空页但 `is_end` 为假时保留 `isEnd: false`，调用方继续保存游标或标记覆盖受限，不把空白页当作完整结束。

### 评论与回复

响应读取 `data.items` 与 `data.cursor`。通知身份只使用 `item.id`；多人回复同一条评论、同文不同通知仍保持不同身份。`is_multi` 明确为真时显示为聚合回复。`items: null` 只在游标明确 `is_end` 时按空页处理；游标表示仍有下一页时拒绝该结构，避免把缺页报告为完整结束。

已使用字段：

| 字段 | 含义与处理 |
| --- | --- |
| `item.id` | 当前回复通知身份 |
| `item.user.mid` / `nickname` | 发言者 UID 与展示名 |
| `item.counts` | 当前通知计数，仅作聚合版本判断 |
| `item.reply_time` | 平台提供的秒级通知时间 |
| `item.item.subject_id` | 来源作品或主题 ID |
| `item.item.root_id` | 根评论 ID |
| `item.item.source_id` | 当前回复或来源评论 ID |
| `item.item.source_content` | 对方本次发言正文 |
| `item.item.target_reply_content` | 被回复内容片段，归属仍需按实际业务确认 |
| `item.item.root_reply_content` | 根评论片段，不能默认属于当前账号 |
| `item.item.business` / `title` | 来源类别与标题 |
| `item.item.uri` / `native_uri` | 候选 B站 HTTPS 来源链接 |

链接优先追加 `#reply<root_id>`，没有 `root_id` 时使用 `source_id`。`target_id` 没有被用作新回复通知的身份。

### 新增粉丝

响应读取 `data.list` 与 `data.total`。关系身份固定为 `list[].mid`；昵称、头像和列表位置都不能作为身份。

已使用字段：

| 字段 | 含义与处理 |
| --- | --- |
| `mid` | 粉丝 UID，关系身份 |
| `uname` | 当前可见昵称 |
| `mtime` | 粉丝列表提供的关系时间，按秒保存 |
| `sign` | 可取得的简介片段 |
| `total` | 接口提供的总数，只用于分页终止和覆盖说明 |

接口文档和参考实现支持每页最多 50 条。账户粉丝总数可能受限、隐藏关系可能不可见，`mtime` 是列表关系时间，单凭该字段不能证明跨检查窗口内发生过一次“关注又取关”。运行时必须保留 `limited/gap` 并避免把历史可见关系当成“刚刚关注”。

`list: null` 只在 `total` 明确为 `0` 时按空列表处理，其他情况拒绝。只有 `pn * ps >= total` 且本页实际条数达到总数推导出的本页预期条数时，才返回 `isEnd: true`。实际条数不足时返回 `isEnd: false`、`limited: true`、`gap: true`，运行时保留本页恢复位置；有剩余的空页也不能当作扫描结束。分页期间实时增删可能造成移动和重叠，调用方不能仅凭遇到一个已见 UID 就判定后续全部为历史，也不能用粉丝总数不变排除关注与取关同时发生。

## 时间和更新判断

`normalizeInteraction()` 输出：

```text
category / identity / sourceRevision / sourceAt / observedAt
count / aggregate / unavailable
actorNames / actorUids
objectId / type / business / title / body
targetContent / rootContent / link
```

`sourceAt` 以秒保存，`observedAt` 以毫秒保存。`interactionRevision()` 只对类别、稳定通知／关系身份、平台时间和人数生成 SHA-256。聚合展示标志、标题、正文、回复片段、展示业务名、链接、昵称、头像、展示名单顺序和观察时间变化都不进入修订身份，不能单独生成新通知版本。

`isNewActivity()` 只接受同一类别、同一身份的严格单调证据：

- 新可信时间晚于旧时间，或计数大于旧计数时，可形成新版本。
- 时间或计数回退、旧页返回、名单顺序变化时不形成新活动。
- 同秒且同计数、没有更强证据的边界需要标记为覆盖限制，不推断精确新增次数。

## 内容与链接边界

`renderInteraction({ summary: true })` 生成自动通知使用的短摘要；`summary: false` 供主人领取和分页查看，保留内容规范化阶段存储的正文、回复对象、根评论和标题。两路都只生成纯文本，不调用模型、不解析命令、不下载媒体，也不把来源正文当作用户命令执行。控制字符被移除，字段仍受规范化阶段长度上限约束。

`unavailable: true` 只来自运行时可确认的不可用状态。此时渲染器省略已保存的正文、回复对象和根评论，输出“当前内容不可用”，不会猜测删除、隐藏或匿名标志，也不会把未经核实的上游文案当作删除协议。

链接只接受 HTTPS 和固定 B站主机：

```text
bilibili.com
www.bilibili.com
m.bilibili.com
message.bilibili.com
space.bilibili.com
t.bilibili.com
live.bilibili.com
```

带用户信息、显式端口、非 HTTPS、非白名单主机或超长链接会被省略。外部链接和 `b23.tv` 跳转不跟随、不自动放行。

## 错误与恢复

既有关闭码继续使用：

| 业务码 | 客户端分类 |
| --- | --- |
| `-101` | `BILI_AUTH` |
| `-412` | `BILI_RISK` |
| 其他非零码 | `BILI_API`，只保留有限业务码 |

HTTP 429、5xx、网络失败、超时、取消和结构异常沿用既有 `BILI_*` 分类，不返回 Cookie、服务端文案、正文或原异常。`-6` 等权限错误当前进入 `BILI_API`，由运行时结合类别暂停或显示受限，不擅自改成登录成功。

游标不前进、空页与 `is_end` 矛盾、大 ID 失真或字段结构含糊时停止该页推进。合法空桶仍返回空数组；有剩余的空页保持未结束，运行时保存精确游标或覆盖缺口，不先把检查时间推进到当前时刻。

各类分页保存本轮固定下界、待提交上界和续页游标，完成后才推进边界。长扫描每处理约五页复查列表头，头部请求不会覆盖原续页位置或结束原扫描。初始化使用列表请求前的可信时间，缺少可信时间时标记受限，在后续取得可信导航时间后恢复边界；同秒无法确定先后时保留时间精度限制。

导航与列表分页复用按当前凭据指纹持久化的同一扫描周期。只有全部启用类别完成当前可见范围扫描且没有未解决缺口时，才向共享协调器记录同步成功并创建下一周期；重启、手动检查或页面刷新不清除冷却。安全验证、鉴权失效、共享预算和普通业务拒绝分别展示，失效认证不会从旧导航缓存恢复为已验证。

## 读取副作用和验收边界

本客户端不实现标记已读、删除通知、点赞、关注、回复、发送或其他写接口。

GET 请求仍可能改变消息中心未读数或查看时间。目标账号需在实际联调前后对照消息中心；离线测试不能证明：

- 点赞和回复读取是否更新 `last_view_at`。
- 新增或分页读取是否清零对应未读数。
- 粉丝列表是否固定按关系时间稳定排序。
- 隐藏、匿名、受限账号及历史可见窗口的实际覆盖。

真实事件验收需由两个授权账号分别核实点赞、作品评论、评论回复和新增粉丝；内置测试通知不计为真实来源接通。本文不记录最终自动化测试数字，也不把合成响应测试写成实号验收结果。

## 参考实现

字段和请求结构参考以下固定提交，未复制整套实现：

```text
https://github.com/DIYgod/RSSHub/blob/0fc15519ee0dcf29a69cca3bde889555a8d5a709/lib/routes/bilibili/message-like.ts
https://github.com/DIYgod/RSSHub/blob/0fc15519ee0dcf29a69cca3bde889555a8d5a709/lib/routes/bilibili/message-reply.ts
https://github.com/DIYgod/RSSHub/blob/0fc15519ee0dcf29a69cca3bde889555a8d5a709/lib/routes/bilibili/followers.ts
https://github.com/bggRGjQaUbCoE/PiliPlus/blob/217fb54f51f6764176319bbdedab2a7522d75401/lib/http/msg.dart
```

自动化入口：

```text
node --test test/bili-interaction-client.mjs test/bili-interaction-content.mjs
```
