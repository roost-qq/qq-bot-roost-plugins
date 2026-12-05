## 投稿内容

- 插件 / 扩展 id：`plugins/<id>/`
- 形态（选一个）：内建插件（`index.js`） / 外部插件（`plugin.json`） / DSH 扩展（`plugin.json` + `kind: dsh-extension`）
- 一句话说明它做什么：

## 作者自查

### 通用（必做）

- [ ] `id` 与目录名一致；内建插件的命令名没有和现有插件撞名
- [ ] 改了内容就升 `version`：node 插件改 `index.js`、外部插件改 `plugin.json`（写成字面量，不是常量）；扩展走索引 `sha256`，不用 bump
- [ ] 内建插件提供了菜单（`ctx.menu(...)` 或导出里的 `menus`）；扩展的工具描述写明了什么时候该调
- [ ] 不写死 AppSecret / token / cookie，不读上传用户凭证
- [ ] 数据写在 `init` 下发的 `dataDir`（内建用 `ctx.storage`），不跨机器人读数据
- [ ] 文件是 LF，没有 CRLF（Windows 上先 `git add --renormalize .`）
- [ ] 跑过 `node scripts/build-index.mjs`，并把生成的根 `index.json` 一起提交
- [ ] 跑过 `node scripts/build-index.mjs --check`
- [ ] 没有手改 `index.json` 里的 `sha256` / `sha256_v2` / `category` / `verified` / `repo` 等生成或维护者字段

### 内建 / 外部插件

- [ ] 内建插件零依赖（只用 Node 内置能力）；外部插件依赖写在 `plugin.json` 里
- [ ] `frameworkVersion` 已按实际需要填写（不填表示不校验）
- [ ] `node --check plugins/<id>/index.js` 通过

### DSH 扩展（MCP）

- [ ] 已按 [`plugins/demo-ext/README.md`](../plugins/demo-ext/README.md) 的 12 节教程自查
- [ ] `plugin.json` 里 `id` = `serverName` = 目录名；`kind: "dsh-extension"`；清单里没有 `env`
- [ ] `scopes` 按最小够用填；高权 scope（`host:maintenance` / `message:write` 等）在扩展 README 里说明了原因
- [ ] `stdout` 只有 JSON-RPC，日志全走 `stderr`；失败信息带下一步而不是栈
- [ ] 每个工具的 `inputSchema` 都有 `additionalProperties: false`，代码里也做了白名单校验
- [ ] 输出压在 4 KB 内；令牌、Cookie、本机路径不进工具返回值
- [ ] `ui.runtime: "inprocess"` 时，`__context` 是同步函数（不写 `async`），单段 ≤2000 字
- [ ] `node test/smoke.mjs` 之类的离线测试全绿（如有）

## 许可

- [ ] 沿用仓库默认 AGPL-3.0-only；或在插件目录放了自己的 `LICENSE` 并在 README「许可」段声明

---

> 投稿 PR 只允许改 `plugins/**` 与根 `index.json`；其余文件由维护者维护。
> CI 会复算索引并校验维护者字段，最后仍由维护者人工审。
> 详细流程见 [根 README「怎么提交插件」](../README.md#怎么提交插件贡献者)。
