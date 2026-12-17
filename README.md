# 栖 Roost 插件仓库

> 提交你的插件，用户在面板「插件 → 市场」里一键安装。

- 主程序：[qq-bot-roost](https://github.com/roost-qq/qq-bot-roost)
- 插件清单：[`index.json`](index.json)

---

## 文档索引

| 你要做什么 | 去哪 |
|---|---|
| 提交插件（内建 / 外部） | 本文件「怎么提交插件」「插件目录要求」 |
| 从零写一个 DSH 扩展 | [`plugins/demo-ext/README.md`](plugins/demo-ext/README.md)（12 节教程）→ dsh-roost 的「写一个扩展」「API」 |
| 查 `ctx` 能力 / 协议字段 / 事件 | 框架仓 [插件开发规范](https://github.com/roost-qq/qq-bot-roost/blob/master/docs/插件开发规范.md) 与 [插件协议](https://github.com/roost-qq/qq-bot-roost/blob/master/docs/插件协议.md) |
| 发布插件新版本 | [`docs/插件更新规范.md`](docs/插件更新规范.md) |
| 回填扩展历史版本（`archive/` 存档） | [`docs/插件更新规范.md`](docs/插件更新规范.md)「历史版本存档（维护者）」 |
| 把 Roost 的 QQ 能力接进 Claude / Cursor 等工作台 | [`packages/roost-mcp/README.md`](packages/roost-mcp/README.md) |
| 查市场依赖包怎么加 | [`deps/README.md`](deps/README.md) |
| 看 ai-chat 时代的历史方案 | [`docs/AI宿主插件方案.md`](docs/AI宿主插件方案.md)（**已作废，仅作历史参考**） |

---

## 能做什么：能力鸟瞰

先看清你能写哪一类，再决定读哪份文档。下面是**两仓实际提供的能力摘要**，
不是完整清单——权威清单见后面每栏的链接。

### 框架插件（内建 `index.js` / 外部 `plugin.json`）

| 类别 | 能力 | 权威文档 |
|---|---|---|
| 接消息 | 注册命令（`ctx.command`）、监听事件（`ctx.on`）、认领/让出本条消息、优先级与中间件（`ctx.use`） | [插件开发规范 §2–5](https://github.com/roost-qq/qq-bot-roost/blob/master/docs/插件开发规范.md) |
| 发消息 | 文本 / Markdown / 图片 / 文件 / 语音、引用回复、`@` 人、撤回；**段数不设硬上限**，由模型自己决定调几次 `qq_send` | 同上 §5.13 / §7 |
| 对人 | 权限档位（主人 / 管理员 / 群管 / 助手 / 成员）、按人/按群隔离、群管禁言 / 踢人 / 查成员 | 同上 §5.4.1 |
| 存数据 | 会话级 `ctx.storage`、外部插件的 `dataDir`、共享 `sharedDir`；配置自动写面板表单（`ctx.config`） | [插件协议 §十一](https://github.com/roost-qq/qq-bot-roost/blob/master/docs/插件协议.md) |
| 进面板 | 自动菜单（`ctx.menu`）、自定义面板页（`ctx.registerPage`）、自定义路由（`ctx.registerRoute`）、运行数据卡 | 插件开发规范 §5.9–5.12 |
| 给 AI | 跨插件工具（`ctx.registerTool`）、多轮对话（`ctx.prompt`）、`provides` 能力声明；命令撞名自动改名，工具 / 钩子撞名直接拒载 | 同上 §5.14 / §5.5；`plugin/manifest.ts` |
| 版本 | `frameworkVersion` 不满足就不启动，面板直接说明；改内容必须升版本 | 同上 §5.11 / §5.9.1 |
| 依赖 | 外部插件在 `plugin.json` 声明依赖，宿主自动装到共享目录 | 同上 §5.8 |

### DSH 扩展（`kind: dsh-extension`，MCP server）

| 类别 | 能力 | 权威文档 |
|---|---|---|
| 工具 | 自定义 MCP 工具、参数 schema 自己校验、输出预算 4 KB、失败信息带下一步 | [demo-ext 教程 §4–6](plugins/demo-ext/README.md) |
| 权限 | 49 条 `/v1` 端点按 scope 放行；默认 `memory:write` + `state:read`，敏感 scope 安装时二次确认 | [dsh-roost API](https://github.com/roost-qq/dsh-roost/blob/main/docs/API.md) |
| 记忆与人格 | 读写事实、日记检索、人格列表 / 增改 / 切换、自我表达提议 | 同上 API §记忆 / 人格 |
| 会话与表达 | 主动消息、发言、语音、图文卡片、群信息 / 禁言 / 踢人 / 入群审批 | 同上 API §表达 / 群管 |
| 每轮上下文 | `inprocess` 扩展的 `__context({ chatId, userText })` 同步注入；静态段走 `/v1/prompt.context`； `/v1/embed` 走宿主向量能力 | [写一个扩展 §3.6](https://github.com/roost-qq/dsh-roost/blob/main/docs/%E5%86%99%E4%B8%80%E4%B8%AA%E6%89%A9%E5%B1%95.md) |
| 自己的数据 | `/v1/ext.data.path` / `read` / `write` 拿专属目录，市场更新不覆盖，备份会带上 | dsh-roost API §扩展 |
| 面板 | `ui.page` 挂同源面板页；`plugin.json` 声明可调字段后面板代画表单；`ui.runtime: "inprocess"` 抬到 L2 | demo-ext §8 + dsh-roost API |
| 市场 | 装 / 检查更新 / 一键更新全部 / 停用 / 卸载；安装核验 `sha256`，权限组 `ext_<id>` 自动建 | [插件更新规范](docs/插件更新规范.md) + demo-ext §9 |

> 拿不准选哪种：要给**群里的人**多一个命令或自动反应 → 框架插件；要给**模型**多一把工具或一段随轮资料 → DSH 扩展。

---

## 怎么提交插件（贡献者）

1. Fork 本仓库
2. 把你的插件放进 `plugins/<插件id>/`（要求见下面「插件目录要求」）
3. 本地自检并生成索引：

   ```bash
   node --check plugins/<id>/index.js                    # 语法
   node scripts/check-versions.mjs --base origin/main    # 改了内容必须升 version
   git grep -Il $'\r' -- 'plugins/**'                    # 不能有 CRLF
   node scripts/build-index.mjs                          # 生成根 index.json
   node scripts/build-index.mjs --check                  # 确认索引一致
   ```

4. 提交 **`plugins/<插件id>/` + 根 `index.json`**，提 PR

> ⚠️ `index.json` 要随 PR 提交，但**不要手改字段**：它和 `package-lock.json`
> 一样由脚本生成。CI 会复算并比对，手改 `verified` / `category` / `repo` /
> 署名等维护者字段会被拦下。

`index.json` 像 lockfile：内容由 `build-index.mjs` 从插件目录算出来，随投稿
一起进仓库，用户刷新面板的插件市场就能看到并安装，不用等合并后再 bot 回写。
投稿 PR 只被允许改 `plugins/**` 与根 `index.json`；其余文件由维护者维护。

---

## 索引与内容完整性

插件市场要回答一个具体问题：**用户下载到的插件，是不是仓库里那一份**。
靠的是 `index.json` 里每个插件的 `sha256`：

```
index.json 的 sha256  ──►  用户下载插件目录  ──►  本地重算 sha256  ──►  比对
对不上 = 内容被改过（或换行符被转换过）→ 拒绝安装
```

`index.json` 由 `build-index.mjs` 从 `plugins/*/` 重算生成，随投稿 PR 提交；
合并后 `sync-artifacts.yml` 只校验、不回写。安装时的 sha256 校验保证
「装到的是索引记载的那份」，索引本身的权威来自仓库提交历史，不再来自签名。
投稿风险由 `pr-guard.yml` 拦路径/凭证、由 CI 复算索引与维护者字段，
最后仍由维护者人工审；`main` 保留禁强推 / 禁删除。

> 2026-11-11 起插件索引不再签名（原 `index.json.sig` / `trust-public.pem` /
> 手动签名 workflow 均已移除）。原因是个人仓无法给 GitHub Actions 配 bypass，
> 签名与机器人回推只能二选一。2026-11-22 起改为投稿 PR 自带生成器产出的
> `index.json`，bot 不再回写 main；分支保留四项必需检查，投稿门禁由
> `pr-guard.yml` + `ci.yml` + 人工审共同把关。
> **框架自更新的 `SHA256SUMS.sig` 签名不受影响，照旧保留。**

---

## 索引是投稿的一部分（生成器产出，CI 校验）

`index.json` 由 `build-index.mjs` 生成，随 PR 提交。CI 会做三层校验：

1. `build-index.mjs --check`：结构字段（`id` / `version` / `path` / `sha256` /
   `runtime` / `kind` / `scopes` / `overrides` / `form` / `frameworkVersion`）、
   `verified`、`category` 必须与磁盘和分级表一致；
2. `check-index-submission.mjs`：顶层 `schema` / `repo` / `branch` 不能改，
   `contributors` / `credits` / `addedAt` 等维护者字段不能伪造；
3. `pr-guard.yml`：投稿路径白名单只放 `plugins/**` 与根 `index.json`。

本地生成 / 校验：

```bash
node scripts/build-index.mjs
node scripts/build-index.mjs --check
node scripts/check-index-submission.mjs   # 非 fork PR 会跳过
```

`build-index.mjs` 的合并规则：结构字段以磁盘为准，展示字段
（`name` / `description` / `tags` / `commands` / `author`）保留已有内容——
所以反复跑结果一致，不会把别人写过的文案冲掉。新插件自动补一条，
删掉的插件自动移除。

`author` 只保留 GitHub 用户名，作为市场搜索用的展示提示
（新条目取 `plugin.json.author`，存量条目沿用原值），**不是署名依据**。
贡献归属看 GitHub Contributors 与各 PR 记录。`credits` / `addedAt` /
`contributors` 这些旧流程字段已从索引退役：投稿人不能新增，存量值也已清理。

`version` 要写成字面量（`version: '1.2.3'`）。写成常量的话，
`check-versions.mjs` 和本脚本都读不到——CI 会直接判「读不到 version」。

**改任何插件内容都必须升 `version`**：node 插件写在 `index.js`（`version: '1.2.3'`），
外部插件写在 `plugin.json`。市场只比版本号，不升版老用户永远收不到更新。
**扩展（`kind: dsh-extension`）例外**：它没有 version 契约，`check-versions.mjs` 对扩展直接跳过，
更新判定走索引里的 `sha256`——改完重跑 `build-index.mjs` 即可，不用手动升版本。

---

## 维护者发版完整流程

> 每一步后面都写了**漏掉的后果**，都是真踩过的。

### 0. 前置检查

确认在 `main` 的最新提交上、工作区干净：

```bash
git status --short
```

### 1. 收 PR / 放插件

贡献者的 PR 含 `plugins/<id>/**` + 根 `index.json`。**不要直接点 GitHub 的合并按钮**，拉到本地：

```bash
node scripts/merge-pr.mjs 2             # 拉分支 + 校正提交身份 + merge
node scripts/merge-pr.mjs 2 --dry-run   # 只演一遍，不动仓库
```

脚本会把每个提交的 author / committer 校正成 **PR 发起人**的 GitHub 身份
（`<id>+<login>@users.noreply.github.com`）。这不是为了好看：GitHub 的 Contributors
按 commit 的 **author 邮箱**归户，贡献者在自己机器上带着别人的 `user.email` 提交时，
这次贡献会记到邮箱主人头上，作者本人在仓库里一次提交都没有。

PR 现在**必须**带 `index.json`，脚本不再因它中止；字段由 CI 复算校验。

没有 PR、只是拿到一个目录时才手工放：

```bash
git checkout FETCH_HEAD -- plugins/<id>
# 然后生成索引
node scripts/build-index.mjs
```

取插件目录后要补一份生成器产出的 `index.json`。

然后过一遍：

```bash
node --check plugins/<id>/index.js                     # 语法
git grep -Il $'\r' -- 'plugins/**'                     # 不能有 CRLF
grep -rn "eval(\|new Function\|child_process" plugins/<id>/*.js   # 跑外部命令的要人工看
```

提交前本地先跑 `node scripts/build-index.mjs --check` 确认索引一致（CI 跑的就是这条）；
索引作为生成物随 PR 提交，合并后 `sync-artifacts.yml` 只校验、不回写
（见上面「索引是投稿的一部分」）。

### 2. 开分支、提交

```bash
git switch -c feat/<插件id>-<版本>    # 或 fix/<词>
git add plugins/<id> index.json
git commit -m "feat(plugins): 收录 <id> <version>"
```

提交插件目录与生成器产出的 `index.json`，**不提交 README**——贡献者表已删除，
README 是纯手写文档。

### 3. 推分支、开 PR

```bash
git push -u origin HEAD
gh pr create --fill                   # 或到 GitHub 网页开
```

走 PR 而不是直推 `main`：**维护者自己的插件改动也一样，要开 PR 再合并**。
直推会绕过 `pr-guard.yml` 的路径拦截和 CI 四项必需检查。本仓 PR 没有强制人工审核，
**CI 结论 + 维护者看 diff 就是代码门禁**，别自己拆。

### 4. Gitee 不用管

Gitee 由**原生 Pull 镜像**自动同步 GitHub 的提交（2026-11-17 起），不要再手动推。
以前那种「历史分叉就造同树提交、`git push gitee`」的做法已废弃；同步滞后几分钟是正常的，
不该也不需要人工干预。

### 5. 等 CI

CI 的三个 job 都要绿：`check`（语法 / 版本号 / 索引一致 / 投稿字段校验）、
`test`（插件测试）、`eol`（换行符）。索引不一致在 PR 里直接红并提示重跑
`build-index.mjs`；不再用临时副本兜绿。fork 投稿还会另跑 `pr-guard.yml` 的
路径 / 凭证 / 符号链接拦截。

`test` job 会把框架 checkout 到 `.framework/`，ref 由 `.github/workflows/ci.yml`
的 `FRAMEWORK_REF`（或仓库 Variables）决定。**发框架新版时要同步改这个 ref**，
否则插件测试跑在旧框架上，可能假绿也可能假红。

### 6. 合并后核对索引

投稿已随 PR 带上 `index.json`，合并后 `sync-artifacts.yml` 只做一致性校验。
确认 GitHub Actions 里「Sync artifacts from merge」是绿的即可；若出现漂移 warning，
说明有人漏了重建索引，从最新 `main` 跑一次 `node scripts/build-index.mjs` 并开 PR 提交。
贡献归属不用查索引：GitHub Contributors 按 commit author 归户，PR 记录保留完整讨论。
Gitee 由镜像自动同步，不用核。

---

## 常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| CI「索引和插件目录对不上」 | 投稿没提交生成器产出的 `index.json`，或手改了字段 | 跑 `node scripts/build-index.mjs` 并提交结果 |
| CI「投稿索引校验失败」 | 改了 `repo` / 署名 / 分级等维护者字段 | 用生成器重建，不要手填这些字段 |
| 合并后 sync 报索引漂移 warning | 旧规 PR 合入或人工漏重建 | 从最新 main 重建索引并开 PR 提交 |
| CI「以下文件含 CRLF」 | Windows 检出被转成 CRLF，sha256 就对不上 | `.gitattributes` 已有 `* text=auto eol=lf`；用 `git add --renormalize .` 重新规范化 |
| 用户装不上，报 sha256 不符 | 索引哈希和实际目录不一致 | 重建索引，确认提交的是 LF |
| CI「读不到 version」 | `version` 写成了常量 | 改成字面量字符串 |
| 插件测试假红/假绿 | `FRAMEWORK_REF` 钉在旧框架 tag | 改 `ci.yml` 里的 ref，或设仓库 Variables |

---

## 插件目录要求

```
plugins/<插件id>/
├── index.js          ← 内建插件（JS），或者：
├── plugin.json       ← 外部插件清单
└── main.py           ← 外部插件入口
```

**三种形态，按你要做的东西选**：

| 形态 | 目录里有什么 | 跑在哪 | 给谁用 |
|---|---|---|---|
| 内建插件 | `index.js` | 框架主进程 | QQ 群里的人；有命令、事件、菜单 |
| 外部插件 | `plugin.json` + `main.py` / 入口 | 独立子进程 | QQ 群里的人；可用任意语言 |
| **DSH 扩展** | `plugin.json`（`kind: "dsh-extension"`）+ MCP server | DSH 拉起的 MCP 子进程 | **模型**——给它加工具、上下文和面板页，不直接回应群消息 |

前两种是「插件」，写之前读主程序的 [插件开发规范](https://github.com/roost-qq/qq-bot-roost/blob/master/docs/插件开发规范.md)
和 [插件协议](https://github.com/roost-qq/qq-bot-roost/blob/master/docs/插件协议.md)；
第三种是「扩展」，走 MCP 协议，见下面「扩展投稿」。

### 扩展投稿（DSH 扩展）

市场里 `kind: "dsh-extension"` 的条目就是扩展（如 `bili`、`douyin`、`knowledge`）。
一个扩展 = 一个标准 MCP server + 一份 `plugin.json`；宿主把它的工具交给模型调用。
**框架侧不会加载扩展**（`build-index.mjs` 把 `runtime` 固定为 `mcp`，market / loader 见到
`kind` 就跳过），所以它和上面两种插件互不冲突。

按这个顺序读，一份都不用猜：

1. [`plugins/demo-ext/README.md`](plugins/demo-ext/README.md) —— **从零写扩展的教程**，12 节：
   最小骨架、协议四方法、参数校验、输出预算、调 `/v1`、`plugin.json` 字段、`scopes` /
   `ui`、上架流程、发布前自查、十个坑。配套 `server.mjs` 每段都有 `§` 编号对应正文。
2. [`dsh-roost/docs/写一个扩展.md`](https://github.com/roost-qq/dsh-roost/blob/main/docs/%E5%86%99%E4%B8%80%E4%B8%AA%E6%89%A9%E5%B1%95.md) —— 宿主侧的完整开发者文档（scope 体系、每轮上下文、数据目录、面板 UI）。
3. [`dsh-roost/docs/API.md`](https://github.com/roost-qq/dsh-roost/blob/main/docs/API.md) —— `/v1` 端点与所需 scope 的权威清单，由源码生成，**不要手改**。

投稿时 `plugin.json` 的关键字段（其余见 demo-ext 教程 §8）：

```json
{
  "api": 1,
  "kind": "dsh-extension",
  "id": "my-ext",
  "serverName": "my-ext",
  "transport": "stdio",
  "command": "node",
  "args": ["./server.mjs"],
  "scopes": ["state:read"],
  "ui": { "page": "ui/index.html", "runtime": "inprocess" }
}
```

- `id` = `serverName` = 目录名，必须一致，否则工具名与权限组对不上。
- `kind` 写 `dsh-extension`；`runtime` **不要手填**，生成器会写成 `mcp`。
- `scopes` 不写会取默认值 `memory:write` + `state:read`（这两个不触发二次确认）；只读工具最好显式写全所需 scope，覆盖掉默认的写权限。写 `message:write` / `proactive:write` / `host:maintenance` 等敏感项时，安装面板会要求主人二次确认；未知 scope 会被拒。
- `ui.page` 是同源面板页，`ui.runtime: "inprocess"` 表示进程内扩展（能拿每轮上下文）；
  两者都由生成器读 `plugin.json` 写进索引，**不要手改 `index.json`**。
- 清单里禁止带 `env`：令牌等由宿主 launcher 注入，带 `env` 会被拒装。

**demo-ext 教程写于这些能力出现之前**，以下几项它没覆盖，写的时候直接看 API 文档：

- `__context({ chatId, userText })`：`inprocess` 扩展每轮同步注入一段资料，`userText` 是本会话最近一条用户文本；静态段用 `/v1/prompt.context`。写 `async` 会静默失效。
- `/v1/ext.data.path` / `read` / `write`：扩展自己的数据目录，市场更新不覆盖、备份会带上；写要 `state:write`。
- `/v1/embed`：一批文本换向量，走宿主已配的本地或 OpenAI 兼容端点；宿主没配会回 501，扩展要能回落关键词检索。
- 扩展市场支持「一键更新全部」；扩展本身没有 version 契约，改完重跑 `build-index.mjs` 即可（见「发布插件新版本」的扩展例外）。

### 硬性要求

| 要求 | 说明 |
|------|------|
| `id` 全局唯一 | 同名目录会被当成同一个插件。命令名撞了框架会**自动改名**为 `<插件id>-<名>`（试到 `-99` 仍冲突才报错），但别用 `help` / `status` 这类通用词；工具名和钩子名冲突则是 fail-closed，直接拒绝加载 |
| 必须提供菜单 | `ctx.menu(...)` 或 `plugin.json` 的 `menus`。代码层面缺失只会 `log.warn` 并继续加载，但用户看不到怎么玩，投稿前请补上 |
| 零依赖优先 | 内建插件只能用 Node 内置能力；外部插件可以在 `plugin.json` 里声明依赖 |
| 不写死凭证 | 不要在自己的代码里塞 AppSecret 或 token |
| 数据存 `dataDir` | 外部插件用 `init` 下发的 `dataDir`；内建插件用 `ctx.storage` |
| 不要跨机器人读数据 | 数据是按机器人隔离的，`openid` 也不通用 |

---

## `index.json` 条目格式

```json
{
  "id": "my-plugin",
  "name": "我的插件",
  "version": "1.0.0",
  "description": "一句话说清它能干什么",
  "author": "你的 GitHub 用户名",
  "path": "plugins/my-plugin",
  "runtime": "node",
  "tags": ["工具"],
  "commands": ["mycmd"]
}
```

下面是**完整字段表**。「来源」一列说明这个值是谁写进索引的——标了「生成器」或
「维护者」的，投稿时**不要手填**，CI 会复算并比对。

| 字段 | 必填 | 来源 | 说明 |
|------|------|------|------|
| `id` | ✅ | 作者 | 与目录名一致，小写字母数字短横线 |
| `name` | ✅ | 作者 | 显示名 |
| `version` | ✅ | 作者 | 语义化版本；改任何内容都要升 |
| `description` | ✅ | 作者 | 一句话，别超过 60 字 |
| `author` | | 作者 | GitHub 用户名，只作市场搜索提示，**不是署名依据** |
| `path` | ✅ | 生成器 | 相对仓库根目录的路径 |
| `runtime` | ✅ | 生成器 | 外部插件：`python` / `node` / `go` / `exec`；扩展固定 `mcp`；内建插件没有这个字段 |
| `tags` | | 作者 | 分类标签，写 `plugin.json` 或内建导出的同名字面量 |
| `commands` | | 作者 | 主要命令名，方便用户检索 |
| `sha256` | ✅ | 生成器 | 插件目录的哈希（algo1）。用户安装时比对，手改等于让所有人装不上 |
| `sha256_v2` | ✅ | 生成器 | 另一套口径的哈希（额外排除许可 / 文档），新版客户端优先用 |
| `category` | ✅ | 生成器 | 由 `categories.json` 的分级规则算出，不是作者自报 |
| `verified` | | 维护者 | 分级结果，投稿人不要填 |
| `frameworkVersion` | | 作者 | 需要的框架版本范围（如 `>=1.2.0`）；不满足时插件不启动，面板会说明 |
| `kind` | | 作者 | 仅扩展写 `dsh-extension`；不写就是框架插件。生成器负责写进索引 |
| `scopes` | | 作者 | 仅扩展：所需 `/v1` scope 列表；敏感项在安装面板要主人二次确认 |
| `ui` | | 作者 | 仅扩展：`page`（同源面板页）与 `runtime`（`inprocess` 才能拿每轮上下文） |

> 完整 scope 清单见 [`dsh-roost/docs/API.md`](https://github.com/roost-qq/dsh-roost/blob/main/docs/API.md)；
> `ui` 的写法见上面「扩展投稿」与 demo-ext 教程 §8。

**tags / commands 改哪**：外部插件（带 `plugin.json`）写进 `plugin.json`；
内建插件（只有 `index.js`）在默认导出里加同名字面量：

```js
export default {
  id: 'my-plugin',
  name: '我的插件',
  version: '1.0.0',
  description: '一句话说清它能干什么',
  tags: ['工具', '示例'],
  commands: ['mycmd'],
  // ...
};
```

然后跑 `node scripts/build-index.mjs` 把生成结果一起提交。
**不要只手改 `index.json`**——`check-index-submission.mjs` 会用「空索引 + 插件目录」
重新生成做比对，手改的标签会被判「与插件目录不一致」，投稿 CI 变红。
存量内建插件的标签已迁进各自的 `index.js`，读不到时退回空数组，与迁移前一致。

> `credits` / `addedAt` / `contributors` 是已退役的旧流程字段，投稿人不要填；
> 它们只作为维护者字段在校验脚本里保留识别，索引里不再出现。

---

## 收录标准

会被拒绝的情况：

- 需要用户自己改代码才能跑起来的
- 内置了广告、引流、未经声明的收费引导的
- 会读取或上传用户凭证的
- 明显抄袭别人的插件
- 恶意刷屏、无冷却的大量发消息

### 扩展（DSH 扩展）额外看这些

扩展拿到的是模型可调用的 `/v1` 工具，权限口径比插件敏感，投稿时额外看：

- `scopes` 按**最小够用**填：只读工具应显式声明 `state:read` 等只读 scope，**覆盖默认的 `memory:write`**，而不是额外申请写权限。敏感 scope（`message:write` / `proactive:write` / `host:maintenance` 等）会在安装面板逐条列出并要求主人二次确认，滥用等于让用户直接拒装。
- 声明 `host:maintenance`、`message:write` 这类高权 scope 的，要在扩展 README 里逐条说明**为什么需要**、不会在没有主人指令时执行；审核会按说明核对。
- 工具描述要写明触发条件（「只有主人让做时才做」）；失败信息带下一步而不是栈（见 demo-ext 教程 §10）。
- `ui.runtime: "inprocess"` 会拿到每轮上下文与宿主进程资源：`__context` 必须同步实现，写成 `async` 会静默失效；单段 ≤2000 字；令牌等环境变量从 `createActions` 的 `env` 参数拿，不读 `process.env`。
- 不得把令牌、Cookie、本机绝对路径写进工具返回值或日志；`stdout` 只能有 JSON-RPC，日志走 `stderr`。

---

## 贡献者

这里的插件来自社区投稿，谢谢这些作者。收录时保留原来的代码，只重建索引——代码长什么样，就是作者写成什么样。

贡献归属以 [GitHub Contributors](https://github.com/roost-qq/qq-bot-roost-plugins/graphs/contributors)
和各 PR 记录为准；README 不再维护贡献者表，也不在索引里维护署名。
`index.json` 里的 `author` 只是市场搜索用的展示提示，不代表署名。

也想放一个进来？见上面「[怎么提交插件](#怎么提交插件贡献者)」。

---

## 💬 交流群

写插件、投稿、用市场装插件遇到问题，都欢迎来聊。提问时尽量带上插件 id、版本号和相关日志。

群号：**1130901545**

<div align="center">
<img src="docs/images/qq-group.jpg" alt="roost 交流群二维码" width="240" />
</div>

---

## 许可

**默认**：插件沿用本仓库的 **GNU Affero General Public License v3.0 only（AGPL-3.0-only）**——允许商业使用与收费分发，但分发或通过网络提供服务时必须同样开源并提供对应源码。见 [LICENSE](LICENSE)。提交 PR 即表示你同意你的插件按此默认许可发布。

**自定义**：插件作者可以在自己的插件目录里放一份 `LICENSE`（或 `LICENSE.md` / `COPYING` 等），以此声明本插件采用别的开源协议。这不是强制项：不放 `LICENSE` 就默认跟随上面的 AGPL-3.0-only，不用额外声明。放了的话，请在插件 README 的「许可」段写一句「本插件采用 XXX，见 [LICENSE](LICENSE)」，让读者一眼能看到。

- 协议文件与 README 属于文档声明，**不进插件内容指纹**（`sha256` 只覆盖代码与素材），所以改协议、改文案不用升 `version`。
- 引用第三方代码时，第三方许可照旧在插件 README 里说明；那不影响本插件自身的许可选择。
- `plugins/jm-comic/`、`plugins/pixiv-pid/` 是第三方投稿，保留各自 README 中声明的原许可（免费、禁止收费转售与商业分发），不套用默认 AGPL。
