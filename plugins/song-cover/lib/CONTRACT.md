# 翻唱扩展 · 模块接口契约（S02 定稿）

> **这是 S03 / S04 / S05 三个执行会话的唯一接口依据。签名的字面含义不许自行发挥；
> 需要改契约先回到 `handoff/S02-song-ext-skeleton/` 讨论，不要各自改代码。**
>
> 本文件与 `lib/` 下的桩文件一一对应：桩只放签名 + 抛「未实现」，实现时**只填函数体，不改签名**。

---

## 0. 通用约定

- `root`：**引擎/环境的根目录**，一律是绝对路径；引擎自己拼子目录，调用方不拼。
- `convert` / 外部进程：一律 `spawn` **参数数组**、**禁 shell**、**超时由调用方包**（不在适配器里写死）。
- 所有跨模块数据只走纯对象/数组/字符串，不传句柄、不传函数（`log`、`onProgress` 回调除外，见签名）。
- 错误：业务失败 `throw Error('中文人话')`；桩阶段统一 `throw new Error('S03 实现中' / 'S04 实现中' / 'S05 实现中')`。

---

## 1. 数据目录（名字必须叫 `song-cover`）

`launcherDir(env)/extension-data/song-cover/`

- `extId` 就是 `song-cover`。S01 的 `checkExtDataFile` 校验 base 是
  `<dataDir>/extension-data/<id>/`，`id` 来自令牌绑定的扩展 id。
  **名字不一致，S05 发语音会被宿主拒绝。**
- 布局（`lib/store.mjs` 的 `pathsOf(dir)` 返回这些路径）：

```
<dataDir>/
├── env/                 # 一键安装的 Python 环境 / 引擎权重（envRoot 留空时用这里）
├── voices/rvc/          # RVC 音色模型（.pth + .index）
├── voices/svc/          # SVC 音色模型（.pt + .yaml）
├── cache/               # 下载 / 截取 / 分离的中间产物
├── jobs/                # 每个任务的 JSON 快照
├── history.json         # 最近任务摘要
└── install.json         # 一键安装的进度与日志
```

- 环境变量覆盖：`SONG_COVER_DATA_DIR` 可整体替换数据目录（开发/联调用）；`ROOST_LAUNCHER_DIR` 决定默认 launcher 根。

---

## 2. 配置形状（与 `plugin.json` 同源）

沿用 `voice-reply/lib/config.mjs` 的模式（见 `lib/config.mjs`，**已完整实现**）：

- `normalizeConfig(input, secret)`：逐字段按清单校验类型/范围/选项；`secret` 从第二参数合入。
- `currentConfig({ config, secrets, env, root })`：每次请求读盘，secret 从宿主 secrets 合入。
- `DEFAULTS`：只含非 secret 字段的 default；**secret 永不进 DEFAULTS**（否则明文下发面板）。
- `dataDir(env)`：`launcherDir(env)/extension-data/song-cover`。
- 清单里的 `neteaseCookie` 是 `secret:true`，**不写 default**，不许嵌 object。

---

## 3. 模块接口（逐签名）

### (a) 引擎适配器 —— `lib/engines/<id>.mjs`（S04 实现）

每个文件 `export default { ... }`，形状：

```js
export default {
  id: 'applio' | 'rvc-webui' | 'svc-ddsp' | 'sovits',
  engine: 'rvc' | 'svc',
  voices(root) -> [{ id, engine, backend, files: object, hasIndex: bool }],
  importVoice(dir, filename, buffer) -> { ok, added, message },   // 同步
  probe(root) -> { ready: bool, parts: object, message: string },
  convert({ input, output, voice, pitch, root, log }) -> Promise<outputPath>,
  explainError(msg) -> string,
  installSteps: string[],
  install(root, cfg, onProgress) -> Promise<{ ok, message }>,
};
```

- `voice.files` 形状**由各引擎自定**（RVC: `{ pth, index }`；SVC: `{ pt, yaml }`）。
  **调用方不得假设字段**，只能把整个 `voice` 传给 `convert`。
- `convert` 的 `log` 是 `(line: string) => void`，只能写 stderr/日志，不许写 stdout。
- `explainError` 把引擎原始报错翻成中文人话（模型不兼容 / 显存不足 / 缺件 / 锁文件 / 无人声 / 版权或会员下载失败 / 网络超时 / 处理超时）。

已放置的桩：`applio` / `rvc-webui`（engine `rvc`）、`svc-ddsp` / `sovits`（engine `svc`），方法体抛 `S04 实现中`，`installSteps: []`。

### (b) 音源 / 音频层（S03 实现）

```js
// lib/netease.mjs
weapi(data) -> object
musicU(cookie) -> string
searchSongs(q, { cookie, limit }) -> Promise<Array>
songUrl(id, { cookie }) -> Promise<{ url, trial }>
account(cookie) -> Promise<{ ok, ... }>

// lib/zip.mjs
readZip(buf, want?) -> Array<{ name, data }>          // 支持 GBK 文件名

// lib/audio.mjs
probeDuration(file) -> Promise<number>
readPcm(file, rate) -> Promise<Buffer|null>
meanVolume(file) -> Promise<number>
medianF0(pcm, rate) -> number|null
mixArgs({ vocals, inst, vol, iv, out }) -> string[]
fadeArgs(length) -> string
encodeSilk(wavBuffer) -> Promise<{ silk, durationSec, rms }>

// lib/pitch.mjs
medianF0(samples, rate) -> number|null
voiceKind(f0) -> '' | 'male' | 'female'
autoShift(f0, self) -> number|null

// lib/segment.mjs
validateSongClip({ startSec, durationSec }, maxSec) -> { ok, clip?, message? }
clipWindow(duration, maxSec, start, chorusStart) -> { start, length }
clipCacheParts(clip, cfg) -> string[]
clipFade(length) -> string

// lib/downloader.mjs
fetchFile(dest, urls, { sha256, onProgress }) -> Promise<void>
```

已放置的桩：以上每个函数都存在、函数体抛 `S03 实现中`。`fetchFile`、`encodeSilk`、`netease` 的 `searchSongs/songUrl/account` 是 async（返回 Promise）。

### (c) 流水线 / 回传（S05 实现）

```js
// lib/pipeline.mjs
createPipeline(deps) -> {
  status() -> object,
  refreshStatus() -> Promise<object>,
  request({ song, songId, file, pitch, voice, chatId, engine, acapella, startSec, durationSec }, permitted) -> Promise<{ ok, message, taskId? }>,
  voices() -> Array,
  importModels(filename, buf) -> { ok, ... },
  deleteVoice(id, engine) -> { ok, ... },
  search(q) -> Promise<Array>,
  account() -> Promise<object>,
  resend(taskId) -> Promise<{ ok, ... }>,
  dispose() -> void,
}

// lib/delivery.mjs
createDelivery({ apiUrl, token, dataDir }) -> {
  sendVoice({ file, scene, target }) -> Promise<{ ok, dryRun?, message? }>   // POST /v1/send { voice }
}

// lib/queue.mjs（S05 内部用；S02 一并定形，避免 S05 再自造）
createQueue(opts) -> {
  push(job) -> object,
  status() -> object,
  length() -> number,
  drain() -> object,
  dispose() -> void,
}
```

桩：除 `dispose()` / `length()` 外，方法一律返回 `{ ok:false, message:'S05 实现中' }`。

---

## 4. `scene` / `target` 规范化（S01 勘误第 2 条，**必须**）

宿主的 `resolveExtTarget` 只认 `owner/private/me`、`group:<id>`、`recent` 三类；
其余原样返回并按 **c2c（私聊）** 处理。所以**不许把带平台前缀的 chatId 原样传给 `/v1/send`**。
`delivery.sendVoice` 与调用方必须按下列规则先把 `chatId` 规范化，再放进 body 的 `target`：

| 输入 chatId | → `scene` | → `target` |
|---|---|---|
| `qq:group:<id>` | `group` | `group:<id>` |
| `group:<id>` | `group` | `group:<id>` |
| `qq:c2c:<openid>` / 纯 `<openid>` | `c2c` | `<openid>` |

- `/v1/send` 的 body 同时收 `target` 与 `chatId`（`ext-api-hooks.js:82`），**用 `target` 更明确**。
- `ch.sendVoice` 只接 `{ scene, target, path }`（`channel.js:550` 签名），**不接** `requestId` / `hasGroupAuthz`。
- 幂等键由宿主在 hook 内自行生成；如需要账本终态另起议题，不在本契约范围。

---

## 5. server.mjs 工具 ↔ pipeline 对应

| 工具 | 入参要点 | 走到哪里 |
|---|---|---|
| `song_cover` | `song`、`chatId` required；`engine/voice/pitch/acapella/startSec/durationSec/songId` 可选 | `pipeline.request(...)`；桩返回 `{ok:false,message:'S05 实现中'}` |
| `song_status` | 无参 | `pipeline.status()` |
| `voice_convert` | `input` required；`voice/pitch/engine` 可选 | 引擎适配器 `convert`（S04）；桩明确返回 `S04 实现中` |

- `chatId` 必填：异步回传需要目标；模型漏传时**返回明确错误，不猜「主人」**。
- `serverInfo.version` 永远取 `plugin.json` 的 `version`，**不许写死**（`test/ext-contract.mjs` 会比对）。

---

## 6. 桩文件一览（S02 交付，S03–S05 只填函数体）

| 文件 | 性质 | 抛错文案 |
|---|---|---|
| `lib/config.mjs`、`lib/store.mjs` | **完整实现**（非桩） | — |
| `lib/netease.mjs` `zip` `audio` `pitch` `segment` `downloader` | 桩 | `S03 实现中` |
| `lib/engines/{applio,rvc-webui,svc-ddsp,sovits}.mjs` | 桩 | `S04 实现中` |
| `lib/pipeline.mjs` `delivery.mjs` `queue.mjs` | 桩 | `S05 实现中` |
| `server.mjs`、`actions-v5.mjs` | 骨架（真实入口，行为为桩） | — |

---

## S07 追加（2026-12-18）

> 以下为 S07 对齐 aurabot v2 的新增能力，既有段落与签名文字不变（只增不改）。

- `lib/pipeline.mjs`
  - `createPipeline(deps)` 返回值**新增** `convertVoice({ input, voice?, pitch?, engine? }) -> Promise<{ ok, output?, voice?, pitch?, message? }>`：校验输入文件与音色，调引擎 `convert`，在缓存目录生成 `convert-<随机>.wav`；失败给中文人话不抛错。
  - 命名导出 `pruneCache(cacheDir, max = 40)`：只保留最新 `max` 份 `cache/*.silk`（连带配对 `.silk.json`），`w-*` 工作目录不碰。
  - `importModels(filename, buf)` 支持人声分离模型 `.ckpt` / `.onnx` / `.yaml`（写入 `<dataDir>/separator-models/`，`.ckpt/.onnx` 要求 ≥1MB）；`.pth/.index/.zip` 仍走引擎音色导入。
  - `status()` 的 `parts` 合并引擎 `probe().parts` 与 `ffmpeg` / `separator` / `separatorModel` 三项布尔；`ready` 需全部为真；顶层新增 `rootCheck`（`checkRoot` 结果）与 `drives`（仅 win32 列盘符）。
  - `produce` 对无人声版本写入 `<dataDir>/no-vocals.json`（上限 500 条），下次挑歌跳过；成功出歌后自动 `pruneCache(cacheDir, 40)`。
  - `timeoutMin` 生效：ffmpeg 截取/混音/淡出、人声分离与引擎 `convert` 的超时按 `timeoutMin` 分钟计算（缺省 20 分钟）。
- `lib/engines/applio.mjs`
  - `install(root, cfg, onProgress, opts)` 新增可选第 4 参：`opts = { separatorModelsDir?, deps?: { run?, fetch? } }`（`deps` 仅供离线测试注入）；六步真装：建 Python 环境（uv / 系统 Python venv / 下 uv wheel）、下载解压 Applio 固定 commit、装依赖（`requirements-engine.txt` + `audio-separator[gpu|cpu]` + `imageio-ffmpeg`，`pypiMirror` 的 `cn/off/auto` 生效）、确认 ffmpeg、预训练文件、分离模型 ckpt+yaml+download_checks.json。
  - 命名导出：`shouldUseCnMirror(mode, fetchImpl?)`、`pipInstallArgs({ cn, platform, python, requirementsPath, useUv })`、`SEPARATOR_FILES`、`PREREQS`、`INSTALL_STEPS`（另含镜像/索引常量 `TORCH_INDEX` / `TORCH_CPU_INDEX` / `CN_PYPI` / `CN_TORCH` / `CN_PYTHON`）。
  - 四个引擎的 `convert({ ..., timeoutMin? })` 新增可选 `timeoutMin`（缺省 20 分钟，向后兼容）。
- `lib/downloader.mjs`
  - `fetchFile(dest, urls, { sha256, onProgress, python?, timeoutMs? })`：`python` 优先用指定解释器（venv 的 python 下载）；`timeoutMs` 到点 kill 子进程并 reject。
- 新增模块
  - `lib/rank.mjs`：`rankCandidates(list, query = '')` —— 非伴奏类查询把伴奏/纯音乐版本排到最后，查询本身含伴奏类词时保持原序。
  - `lib/envcheck.mjs`：`ffmpegOk(env?, platform?)`、`separatorOk(root, env?, platform?)`、`separatorModelOk(dir, model?)`、`checkRoot(p, platform?)`、`listDrives(platform?)`。
- `plugin.json` 新增配置键 `separatorModel`（select，默认 `model_bs_roformer_ep_317_sdr_12.9755.ckpt`）。
- `server.mjs` 的 `voice_convert` 真接 `pipeline.convertVoice`（不再返回「S04 实现中」）；缺 `input` 返回 `isError:true` 中文提示。

## S08 追加（2026-12-18）

> 以下为 S08 新增的指令 / 总开关 / 试唱目标 / 面板外观约定，既有段落与签名文字不变（只增不改）。

- `plugin.json` 的 `ui` 新增 `commands`（不改 `ui.actions` 9 项、不改 `version`、不改 `scopes`）：
  - 恰 1 条：`{ name: "sing", aliases: ["点歌", "唱", "翻唱"], desc: "点歌：/sing 歌名 [±变调] [开始=秒 时长=秒]", action: "test" }`（S34 起去掉清单静态 `ownerOnly: true`，改由扩展按 `config.ownerOnly` + 发送者等级判定）。
  - `action` 复用既有 `test`；触发时宿主调 `runInProcessAction({ action: "test", payload: { command: { name, args, content }, msg } })`，**只读 `run.result?.reply`**。S34 起权限由扩展 `gateSing` 判定（`resolveSender` → `singAllowed`），不再依赖框架按 `owners` 的静态门。
  - `actions-v5.mjs` 的 `test` 在 `payload.command` 为对象时走 `runSingCommand(payload)`，**返回顶层 `{ reply: string }`**（不包 `{ ok, data }`，也不抛错）；无 `command` 时保持原试唱 `wrap` 语义（`{ ok:false, message }` / `{ ok:true, data }`）。
- 新增 `lib/sing-command.mjs`（纯函数、零依赖，行为迁移自 aurabot v2 `parseSingRequest`）：
  - `parseSingCommand(input)`：`input` 可为字符串或 `command.args` 字符串数组（按单个空格 join）。从右往左吃 `开始=<整数>` / `时长=<整数>`（`/^\d+$/` 且安全整数，映射 `startSec`/`durationSec`，重复或非法报「片段参数每项只写一次，用整数秒数…」）与 `[+-]\d{1,2}`（变调，重复报「变调只写一次，例如 +12」，超 `-24..24` 报「变调范围是 -24 到 +24（半音）」）；剩余词里仍含 `开始=`/`时长=` 开头报「把片段参数放在歌名后面…」。返回 `{ song, pitch?, startSec?, durationSec?, error? }`，空输入回 `{ song:  }`。
  - `chatIdFromMsg(msg)`：读 `msg.chat`。`kind === group` → `group:<groupId||chatId>`；`kind === c2c` → `String(chatId).trim()`（openid）；其它（guild/dm/未知/空）→ ``，调用方回「目前只支持在群聊或私聊里点歌。」。
  - 导出 `SING_USAGE`：空歌名时的用法文案。
- `enabled` 总开关：
  - `plugin.json` config 新增 `enabled`（boolean，label「开放点歌」，默认 `true`；缺省视为放行）。
  - `lib/pipeline.mjs` `request()` 在 `chatId` 校验之后、引擎 probe 之前：`c.enabled === false` → `{ ok:false, message: 点歌已关闭（可在面板打开「开放点歌」） }`；`permitted` 回调判定仍排最前。
  - `status()` 返回对象新增 `enabled: c.enabled !== false`（布尔）；`ready`/`message`/`parts` 语义不变（`ready` 仍只由环境决定）。
- 试唱目标：
  - 新增 `lib/hoststate.mjs`：`fetchTargets({ apiUrl, token, fetchImpl, timeoutMs = 3000 })` → `{ ok, targets: [{ label, target }], why? }`，绝不抛错。`apiUrl`/`token` 任一为空直接返回 `{ ok:false, targets:[], why:没有宿主凭据 }` 且不发请求；`GET ${base}/state`（`ROOST_API_URL` 已含 `/v1`，去掉末尾斜杠），`authorization: Bearer <token>`，`AbortSignal.timeout(timeoutMs)`；仅 `status === 200 && body.ok === true && Array.isArray(body.targets)` 算成功，条目要求字符串 `label`（≤60 字）与非空 `target`（≤256 字），非法项丢弃；其它情况 `{ ok:false, targets:[], why }`。
  - `actions-v5.mjs` 的 `status({ bootstrap: true })` 返回值新增 `targets`（`fetchTargets` 结果数组，失败/无凭据时 `[]`）；非 bootstrap 分支与 `must(current || queue.length, …)` 不变。
  - `createActions({ config, secrets, env, root, log, deps })` 新增可选 `deps`（仅测试注入）：`deps.pipelineDeps` 展开进 `createPipeline(...)`，`deps.fetch` 供 `fetchTargets` 使用；不传时行为不变。
- 面板外观（`page.html`）：
  - `html[data-appearance="follow"|"self"]` 两档；默认（无属性或 `self`）用自带 `--sc-own-*` → `--sc-*` 配色；`follow` 把宿主 15 个 `--dsw-alias-*` 令牌与 `--accent` 映射进 `--sc-*` 并带自带兜底；页面不再直接使用 `--accent`/`--card-fill` 作自身变量，也不再引用不存在的 `--dsw-alias-background-secondary`。
  - 选择存本机 `localStorage` 键 `song-cover.appearance`（默认 `follow`）；监听 `message` 的 `roost:theme`（`hostThemeSeen = true` 后刷新提示「正在跟随面板主题」），并用 `roost-themed` 类兜底。
  - 试唱区新增 `<select id="target-pick" data-role="target-pick">` 与 `#targetHint`，`chat-id` 不再写死 `value="owner"`；「声音」块新增 `<input id="cfg-enabled" type="checkbox" data-cfg="enabled">`，`renderEngine` 在 `status.enabled === false` 时于 `engineMsg` 追加「点歌已关闭」提示（不改 `ready` 样式判定）。

## S09 追加（2026-12-18）

> 以下为 S09 新增的「唱完调心情 / 失败话术」约定，既有段落与签名文字不变（只增不改）。

- `plugin.json`：`scopes` 扩为四项且顺序固定 `["state:read", "message:write", "mood:write", "agent:write"]`（`mood:write` 用于 `POST /v1/mood/nudge`，`agent:write` 用于 `POST /v1/llm.text`）；`version` 仍 `0.1.0`、`ui.actions` 仍 9 项、`ui.commands` 不变、不新增配置键。
- 新增 `lib/feedback.mjs`（纯函数、零依赖，行为迁移自 aurabot v2 `packages/modules/song/feedback.ts`，MIT）：
  - `failPrompt(title, why) -> string`：多行 prompt，含 `《title》`、内部原因 `why`（空则「没说清」）、口语一句话要求与 `[沉默]` 约定。
  - `cleanFailLine(text) -> string`：去 ```` ```…``` ```` 代码块、按行取首条非空（先去前导 `[\s>*#-]+`）；空或 `SILENT`（`[沉默]` / `【沉默】` / `(沉默)` / `（沉默）`）返回 `''`；清洗昵称前缀（`大肥鱼`/`小鲸鱼`/`鲸鱼娘`/`我` + 冒号）、首尾引号 `「"'“”『』`、`**`、折叠空白；为空/`SILENT`/`LEAK`（`error|enoent|traceback|http://|https://|api[ _-]?key|token|额度|字节|\d+\s*(?:mb|gb)\b`，大小写不敏感）/路径（`[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|\/[^\s/]+\//`）返回 `''`；≤60 字原样，否则在首个 `[。！？!?~～]` 且位置 ≥4 处含标点截断，否则截 60 字。
- `lib/hoststate.mjs`（既有 `fetchTargets` 一字不动，仅追加两个函数；均绝不抛错、可注入 `fetchImpl`、`AbortSignal.timeout`、缺 `apiUrl`/`token` 任一为空直接返回且不发请求；`ROOST_API_URL` 已含 `/v1`，只去尾斜杠后拼路径）：
  - `nudgeMood({ apiUrl, token, delta, reason = '', fetchImpl, timeoutMs = 5000 }) -> Promise<{ ok, applied, why? }>`：`delta` 须为非零有限数字（否则 `{ ok:false, applied:false, why:'delta 必须是非零有限数字' }` 且不发请求）；`POST ${base}/mood/nudge`，body `{ delta, reason? }`（`reason` trim 后 ≤60 字，空则不带），头 `content-type: application/json` + `authorization: Bearer <token>`；仅 `status === 200 && body.ok === true` 返回 `{ ok:true, applied: body.applied !== false }`，否则 `{ ok:false, applied:false, why }`。
  - `llmText({ apiUrl, token, prompt, system = '', maxTokens?, temperature?, fetchImpl, timeoutMs = 30000 }) -> Promise<{ ok, text?, model?, ms?, why? }>`：`prompt` trim 后 ≤2000 字且非空（否则 `{ ok:false, why:'缺 prompt' }` 且不发请求）；`POST ${base}/llm.text`，body `{ prompt, system?, maxTokens?, temperature? }`（`system` 非空才带且 ≤1000 字；`maxTokens` 仅有限数字才带并夹 `16..400`；`temperature` 仅有限数字才带并夹 `0..1`；**不带 `extId`/`sel`**，`extId` 由宿主从令牌注入）；仅 `status === 200 && body.ok !== false && typeof body.text === 'string'` 返回 `{ ok:true, text, model, ms }`，否则 `{ ok:false, why }`。
- `lib/pipeline.mjs`：
  - 常量：`MOOD_NUDGE_DELTA = 0.2`（宿主 -1..1 尺度；aurabot +8 是 5..100 尺度）、`NUDGE_TIMEOUT_MS = 5000`、`FAIL_LINE_TIMEOUT_MS = 30000`。
  - 成功路径：`makeRun` 在 `delivery.sendVoice` 返回 `ok:true`、写 `jobs/<taskId>.json`、`pushHistory({ ok:true … })` 之后、`return { ok:true, taskId }` 之前 `await nudgeAfterSong(job)` → `nudgeMood({ apiUrl, token, delta: 0.2, reason: '唱完了「' + title + '」'.slice(0,60), … })`，`title = job.title || job.song || '这首歌'`；宿主失败/超时/无凭据/未配置只写日志，不影响出歌结果。**dryRun 与发送失败不调**。
  - 失败路径：`noticeFail(job, why)` 保持同 `chatId` 60 秒限频（`FAIL_NOTICE_GAP`）且**先做限频判定并占位，再异步调模型**；有凭据时 `llmText({ prompt: failPrompt(title, why), maxTokens: 120, temperature: 0.7, timeoutMs: 30000 })` → `cleanFailLine(text)`；清洗出非空一句则 `onNotice(job.chatId, 这一句)` 替换默认文案，清洗为空/无凭据/非 200/超时/异常回退 `「title」：why` 照常 `onNotice`。

## S10 追加（2026-12-18）

> 以下为 S10 新增的「面板只跟随宿主 / SVC 双引擎适配 / 接入宿主共享功能包 FFmpeg」约定，既有段落与签名文字不变（只增不改）。

- 面板（`page.html`）只跟随宿主主题：取消 S08 的外观两档（删除 `#appearance-pick`、`APPEARANCE_KEY`/`APPEARANCES`、`applyAppearance`、`data-appearance`、`localStorage` 与 `message` 主题监听）；CSS 始终把宿主 15 个 `--dsw-alias-*` 令牌与 `--accent` 映射到 `--sc-*`（自带浅/深色 `--sc-own-*` 兜底），不出现 `--dsw-alias-background-secondary`，页面自身规则只消费 `--sc-*`。
- 面板视觉与结构：页首 eyebrow「服务插件」+ 大标题「翻唱」+ 右侧 `#headStatus` / `#btn-refresh-status` / `#btn-probe` / `#btn-save`（`data-role="save"` 初始 `disabled`）；停用横幅 `#disabledBanner`（`status.enabled === false` 时显示）；五块 `data-panel="engine|voices|sound|source|test"` 保留为圆角卡片；就绪项以 `.part` 行显示「✓ 已就绪 / 待安装」，并新增 `#ffmpegHint` 显示 FFmpeg 来源。
- SVC 双引擎面板约定：`#cfg-engine` 的 `rvc` / `svc` 切换由 `syncEngineUi()` 同步引擎卡片（`#engineCardRvc` / `#engineCardSvc`）、`#engineDesc` 文案、安装按钮文案（RVC「一键安装」/ SVC「准备 SVC 环境」）与字段显隐（RVC 显示 `#row-rvcBackend` / `#row-rvcVoice`，SVC 显示 `#row-svcBackend` / `#row-svcVoice`，控件仍保留在 DOM 与 `data-cfg` 中照常提交）。`LAMP_LABELS` 增加 `inference` / `checkpoint` / `main` / `contentvec` / `nsfHifigan` / `rmvpe`。
- 音色面板约定：按 `RVC 音色` / `DDSP-SVC 音色` / `so-vits-svc 音色` 分组；`#voice-file` 的 `accept` 含 `.zip,.yml`；明确提示 DDSP-SVC 用 `.pt + .yaml`（建议打成 zip 一起导入，避免裸 `.yaml` 被 `importModels` 当分离模型收走）、so-vits-svc 已归档需手动放 `G_*.pth + config.json` 到 `sovits/logs/44k/`；提示语音模块（GPT-SoVITS）的 SoVITS / GPT 权重是 TTS 模型，不能直接当 RVC / DDSP-SVC / so-vits-svc 音色使用。
- `lib/envcheck.mjs` 新增（保留既有导出与 `ffmpegOk` 语义）：
  - `sharedFfmpegPath(depsDir, platform = process.platform, arch = process.arch) -> string`：`depsDir` 空返回 `''`；拼 `<depsDir>/node_modules/@ffmpeg-installer/<platform>-<arch>/ffmpeg(.exe)`（平台仅 win32/darwin/linux，arch 只认 `arm64` 否则 `x64`），存在返回路径，否则 `''`，全程不抛错。
  - `resolveFfmpeg(env = process.env, platform = process.platform, arch = process.arch) -> { ok, path, source: 'explicit'|'shared'|'path'|'' }`：显式 `SONG_COVER_FFMPEG`/`FFMPEG_PATH` 非空时**只**判其是否存在（存在 `explicit`，不存在 `{ok:false,path:'',source:''}` 且**不回退**共享/PATH）；否则共享功能包（`shared`）；否则 PATH 扫描（`path`，返回实际命中路径）；全无 `{ok:false,path:'',source:''}`。
  - `ffmpegOk(env?, platform?)` 改为 `return resolveFfmpeg(env, platform).ok;`（参数与语义不变，显式不存在仍 false）。
- `lib/audio.mjs`：`ffmpegBin(env = process.env)` 改为 `resolveFfmpeg(env).path || 'ffmpeg'`；`probeDuration(file, ffmpeg?)`、`readPcm(file, rate, ffmpeg?)`、`meanVolume(file, ffmpeg?)` 新增可选最后参数 `ffmpeg`（有值用它，否则 `ffmpegBin()`；不传时行为不变）。
- `lib/pipeline.mjs`：`createPipeline(deps)` 新增 `const env = deps.env || process.env;`；`ffmpegBin()` 闭包内 `resolveFfmpeg(env).path || 'ffmpeg'`；`audio.probeDuration/readPcm/meanVolume` 调用传 `ffmpegBin()`；`status()` 用 `resolveFfmpeg(env)` 得 `parts.ffmpeg`，返回对象新增 `ffmpegSource`（`'explicit'|'shared'|'path'|''`）与 `ffmpegPath`（无则 `''`），既有字段与 `ready` 判定不变。
- `lib/engines/applio.mjs`：安装第 4 步用 `resolveFfmpeg(opts?.env || process.env)`，可用时日志写 `ffmpeg 可用（宿主功能包 / 系统 PATH / 自定义路径）`。
- `actions-v5.mjs`：`createPipeline({ ...(deps.pipelineDeps || {}), getConfig, dir, log, env, apiUrl, token })` 把 inprocess 的 `env` 传入（供 `ROOST_DEPS_DIR` 解析，放在 `pipelineDeps` 展开之后）；`install` 动作调用 `engine.install(..., { separatorModelsDir, env })` 把 `env` 传进 opts 第 4 参。扩展只读 `ROOST_DEPS_DIR`，绝不写入。

## S11 追加（2026-12-19）

> 以下为 S11 新增的「音色模型获取指引 / 引擎预设 / 音色目录一致性修复」约定，既有段落与签名文字不变（只增不改）。

- `lib/pipeline.mjs` 内部新增 `voiceDirOf(eng, root)` / `indexDirOf(eng, root)`（与四个引擎适配器 `voices(root)` 读取目录完全一致）：
  - `applio` → `<root>/models`；`rvc-webui` → `<root>/webui/assets/weights`（索引目录 `indexDirOf` = `<root>/webui/assets/indices`）；`svc-ddsp` → `<root>/ddsp/voices`；`sovits` → `<root>/sovits/logs/44k`；未知引擎回退 `eng.engine === 'svc' ? p.svcVoicesDir : p.rvcVoicesDir`。
  - `root = rootOf(c) = c.envRoot || <dataDir>/env`；`pathsOf` 的 `rvcVoicesDir` / `svcVoicesDir` 字段保留不动（不再用于音色落位/删除）。
- `pipeline.importModels(filename, buf)`：
  - 分离模型分支（`.ckpt/.onnx/.yaml` → `<dataDir>/separator-models`）不变；`.yml` 仍走引擎导入。
  - 音色分支改为 `ensureDir(voiceDirOf(eng, root))` 后 `eng.importVoice(targetDir, name, buf)`；返回值形状 `{ ok, added, message }` 不变。
  - `eng.id === 'rvc-webui'` 且导入成功时，把 `weights` 里写入的 `*.index` 移到 `webui/assets/indices/`（`renameSync`，失败写 log 不改变 `ok`），使 `rvc-webui.voices(root)` 的 `hasIndex` 为 true。
- `pipeline.deleteVoice(id, engId)`：
  - 第二参兼容后端 id（`applio`/`rvc-webui`/`svc-ddsp`/`sovits`）与旧口径 `'svc'|'rvc'`：先按 `Object.values(engines)` 的 `e.id === engId` 找，再按 `engId === 'svc' ? engines['svc-ddsp'] : engines['applio']`，`engId` 为空用 `pickEngine(c)`。
  - 删除 `voiceDirOf(eng, root)` 中 `f === safe || f.startsWith(safe + '.')` 的条目（普通文件直接删；DDSP-SVC 的 `<id>` 子目录递归清掉）；`rvc-webui` 同时清 `indexDirOf` 里匹配条目；`sovits` 的 `config.json` 不以 `G_` id 开头不会被误删。
  - 目录不存在或没有匹配条目返回 `{ ok:false, message:'没找到这个音色' }`，不抛错；成功返回 `{ ok:true, message }` 形状不变。
- `actions-v5.mjs` 的 `voices` 动作 `op === 'delete'`：先 `voicesOf().find((v) => v.id === id)` 找到该 id 对应项，把 `hit.backend` 作为第二参传给 `pipeline.deleteVoice`（找不到再传 `payload.engine`）；`import`/`list` 分支不变。
- 面板 `page.html`：
  - 引擎区新增 `<select id="engine-preset" data-role="engine-preset">`：选项 `applio`（RVC · Applio，一键安装，推荐）、`rvc-webui`（RVC · RVC-WebUI，手动部署）、`ddsp`（SVC · DDSP-SVC 6.3）、`sovits`（SVC · so-vits-svc，归档兼容）；选中同步 `#cfg-engine` 与 `#cfg-rvcBackend`/`#cfg-svcBackend` 并调 `syncEngineUi()`，只改草稿不写配置；`syncEngineUi()` 按当前引擎+后端反查同步预设值。
  - 音色区顶部新增 `<details id="modelGuide">`（`<summary>` 含「音色模型从哪来」）：不内置权重原因、自己训练（推荐，RVC Applio/RVC-WebUI、DDSP-SVC、so-vits-svc 已归档、6–8 GB 显存 / RTX 4060 8GB）、社区模型（Hugging Face `models?search=rvc|so-vits-svc|ddsp-svc` 与 GitHub 官方仓库 Applio/RVC-WebUI/DDSP-SVC/so-vits-svc，外链均 `target="_blank" rel="noopener noreferrer"` 并附纯文本 URL）、GPT-SoVITS 不能直接复用、合规红线（不得使用未经授权的声音）、各引擎格式与目录；底部 `<button id="btn-copy-sources" data-role="copy-sources">复制来源清单</button>` 用 `navigator.clipboard.writeText` 复制含 `huggingface.co`/`github.com`/`ddsp/voices`/`sovits/logs/44k`/`GPT-SoVITS`/`授权` 的纯文本清单。
  - 音色导入行上方新增 `<p id="voiceImportHint">`；`#voice-file` 静态 `accept` 保持并集 `.pth,.index,.pt,.yaml,.yml,.zip,.ckpt,.onnx`，`syncEngineUi()` 按当前引擎动态设置 `accept`、提示与 `#btn-import-voice.disabled`：RVC → `.pth,.index,.zip`；DDSP-SVC → `.pt,.yaml,.yml,.zip`；so-vits-svc → 提示手动放 `sovits/logs/44k/` 并禁用导入按钮。
  - 脚本 `ROLES` 新增 `engine-preset`、`copy-sources`；`#cfg-rvcBackend`/`#cfg-svcBackend` 的 `change` 也调用 `syncEngineUi()`。

## S12 追加（2026-12-19）

> 以下为 S12 新增的「训练音色（RVC · Applio 面板训练）+ 安装补齐训练依赖/预训练」约定，既有段落与签名文字不变（只增不改）。

- 范围：只做 RVC · Applio 面板训练（固定 commit `c817f1f8…`）；DDSP-SVC 6.3 / RVC-WebUI / so-vits-svc 训练不做（指引里说明用各自训练页/官方脚本后导入）。接口走路线 B′：复用 `voices` 动作的 `op` 分支，不新增第 10 个 action，`plugin.json`（9 actions / 19 config 键 / version 0.1.0 / scopes 四项）一字不改。
- 新增 `lib/train.mjs`（不 import `actions-v5.mjs`；日志只走注入 `log` / 任务日志文件，绝不 `console.log`）：
  - 常量 `TRAIN_STEPS`（5 步：`prepare` 准备数据集 / `preprocess` 切片预处理 / `extract` 提取音高与特征 / `train` 训练模型 / `finalize` 生成索引并入音色库）、`DATASET_LIMITS`。
  - 纯函数：`safeVoiceId(name)`（trim；只留中文/字母/数字/`_`/`-`，1..40 字；拒绝 `.`/`..`/前导点、`/`、`\`、`<>:"|?*`/控制字符、Windows 保留名 CON/PRN/AUX/NUL/COM1..9/LPT1..9；非法抛中文错误）；`normalizeTrainParams(payload, { cpus } = {})`（`consent !== true` 抛「训练前请先确认：只训练你有权使用的声音」；`sampleRate` 仅 40000；`epochs` 20..1000 默认 200、`batchSize` 1..16 默认 4 夹取取整；`saveEvery = min(50, epochs)`；`lowVram` 布尔；`cpuCores = min(4, cpus || os.cpus().length)`；`timeoutMin` 30..720 默认 480；`voiceName` → `voiceId`）；`buildCommands({ python, applioDir, jobDir, logsDir, params })` 返回 4 条命令 `{ step, cmd, args, cwd, env, timeoutMs }`（preprocess / extract / train / index，argv 严格照先核表；`train` 在 `lowVram` 时追加 `--checkpointing`；`cwd=<环境根>/Applio`；env 含 `PYTHONIOENCODING=utf-8`、`PYTHONUTF8=1`、`APPLIO_LOGS_DIR=<jobDir>/logs`、`APPLIO_CONFIG_FILE=<jobDir>/applio-config.json`，**不设** `APPLIO_TERMINAL_LOG`；超时 preprocess 30min / extract 60min / train `timeoutMin` / index 30min）；`parseEpoch(line)` 解析 `epoch=(\d+)\s*\|\s*step=(\d+)` → `{ epoch, step } | null`；`explainTrainError(msg)` 中文人话（OOM → 显存不够/批大小降到 2/省显存；缺 sklearn → 先点一键安装补齐训练依赖；`Default pretrains are missing` → 预训练未下齐；数据太少；权限/杀毒；超时；已有中文原因原样返回）；`collectDataset({ dir, zipBuf, destDir, audio, ffmpeg, limits })` 校验并扁平复制到 `<jobDir>/dataset/`，返回 `{ files, bytes, estSec, warnings }`。
  - 数据集：本机绝对目录为主 + 可选 zip（base64）；目录用 `lstatSync` 不跟随符号链接，忽略隐藏文件与 `__MACOSX`，只收 `.wav/.mp3/.flac/.ogg`；zip ≤100 MB、条目 ≤500、解压总字节 ≤1 GB、只取音频后缀、拒绝 `..`/绝对路径；文件数 ≤1000、单文件 ≤500 MB、总字节 ≤2 GB；一律扁平复制为 `<序号>_<安全名>.<ext>`；时长探测最多抽样 200 个文件（失败忽略）；有效总时长 <60 s 拒绝、<10 min 给 warning；全部探测失败时给 warning 不误拒。
  - 工厂 `createTrainer({ getConfig, dir, env = process.env, root = ROOT, log = () => {}, deps = {} } = {}) -> { preflight, start, status, cancel, dispose }`；`deps` 仅测试注入：`runStep`、`probeDeps`、`diskFree`、`gpuInfo`、`spawnKill`、`isAlive`、`now`、`audio`、`limits`、`cpus`、`platform`、`minDiskBytes`、`ffmpeg`。
  - `preflight(payload)`：`checks = { engine, python, applio, rmvpe, contentvec, pretrainedG, pretrainedD, deps, disk, gpu }`；`python` 经 `applio.pythonOf(root, env)`（`SONG_COVER_PYTHON` 可覆盖）；`applio` = `<root>/Applio/core.py`；`rmvpe` = `rvc/models/predictors/rmvpe.pt`；`contentvec` = `rvc/models/embedders/contentvec/{pytorch_model.bin,config.json}`；`pretrainedG/D` = `rvc/models/pretraineds/hifi-gan/f0G40k.pth` / `f0D40k.pth`；`deps` 默认 `python -c "import sklearn, faiss, tensorboard, librosa"`（8 s 超时）；`disk` 默认要求 ≥5 GB（阈值可注入）；`gpu` 探测 `nvidia-smi` 失败只进 `warnings` 不阻断；缺件 `message` 指路「请先点『一键安装』补齐训练依赖（已装好的会跳过）」。
  - `start(payload)`：参数校验 + consent 硬门 + 同名冲突（目标 `<root>/models/<id>.pth` 或 `<id>.index` 已存在 → 拒绝不覆盖）+ preflight + 快速数据集扫描后立即返回 `{ started: true, id, voiceId, message }`；已有 running 且进程存活（或内存中活动任务）时不启动新任务，返回已有任务提示；后台异步执行：扁平复制数据集 → preprocess → extract → train →（缺失时）index 兜底 → 原子复制产物到 `voiceDirOf({ id:'applio', engine:'rvc' }, root, paths)`（`<root>/models/<id>.pth` + `<id>.index`）→ 清 work。
  - 后台执行：`runStep(cmd, args, { cwd, env, timeoutMs, signal, onLine, onSpawn, windowsHide: true, shell: false, platform })`，默认 `spawn(cmd, args, { cwd, env, windowsHide:true, shell:false, detached: posix })`；stdout/stderr 逐行去 ANSI、tqdm 行去重、写 `<dataDir>/train/<jobId>.log`、`train.json.logTail` 最多 80 行（写入节流）；成功判定 = 退出码 0 **且** 无失败标记（`Preprocessing failed|Feature extraction failed|Training failed|Index generation failed|Traceback \(most recent call last\)|^ERROR[:：]`）**且** 磁盘产物齐全（preprocess 需 `sliced_audios/*.wav`；extract 需 `extracted/*.npy` + `config.json` + `filelist.txt`；train 需 `<id>_<epoch>e_<step>s.pth` >1 MB 且 PK/0x80 头）；进度权重 prepare 5 / preprocess 20 / extract 45 / train 45→95（按 `epoch/totalEpoch`）/ finalize 100。
  - 产物：取 `<logsDir>/<id>/` 下 epoch/step 最大的可用 `.pth`；临时文件 + rename 原子落位；索引缺失先兜底跑 `core.py index`，仍缺则仍交付 `.pth`，`warnings` 含「索引未生成（相似度可能略低）」；成功后 `status:'done'`、`artifacts:{ pth, index, pthBytes, indexBytes }`、`message:'音色「<id>」训练好了，已加入 RVC 音色列表'`；失败/取消不向 models 写半成品。失败时 `status:'error'`、`error` 为原始原因、`message` 经 `explainTrainError` 翻译。
  - 状态落盘 `<dataDir>/train.json`（`atomicJson`）：`{ id, status: idle|running|done|error|cancelled, voiceId, backend:'applio', params:{ sampleRate, epochs, batchSize, saveEvery, lowVram, cpuCores }, dataset:{ source, files, bytes, estSec, warnings }, step, steps:[{ key, label, status: pending|running|done|error|skipped, startedAt, finishedAt }], progress:{ epoch, totalEpoch, percent }, pid, logTail, warnings, startedAt, updatedAt, finishedAt, error, artifacts, message }`。
  - `status()`：读 `train.json`（无则 `{ status:'idle', steps:[], logTail:[], message:'' }`）；`running` 时：有本进程活动句柄直接返回；`pid` 不存在（`process.kill(pid, 0)` 失败）→ 改写 `error`（`message:'训练进程已不在（可能被中断），请重新开始'`）并清 work（`keepWork===true` 除外）；`pid` 存活但无句柄 → 保持 `running` 并把 `message` 置为「训练进程仍在后台运行，可等待结束或点『取消训练』终止」。
  - `cancel()`：非 `running` 返回 `{ ok:false, message:'当前没有进行中的训练' }`；`running` 时中止当前步骤 signal 并按 pid 杀进程树（Windows `taskkill /PID <pid> /T /F`；POSIX `kill -s TERM -- -<pid>` 进程组），状态 `cancelled`（`message:'训练已取消，未生成音色'`），清理 work（保留日志），不写 models。`dispose()` 中止并清掉内存中的活动任务句柄。
  - 清理：成功/失败/取消默认删除 `<dataDir>/train/work/<jobId>/`，保留 `<dataDir>/train/<jobId>.log` 与 `train.json` 的 `logTail`；既有配置 `keepWork === true` 时保留 work（不新增配置键）。
- `lib/store.mjs`：`pathsOf(dir)` 新增 `trainFile: join(dir, 'train.json')`、`trainDir: join(dir, 'train')`（既有键不动）。
- `lib/pipeline.mjs`：内部 `voiceDirOf` 提为命名导出 `export function voiceDirOf(eng, root, fallback)`（四引擎目录映射不变：`applio` → `<root>/models`、`rvc-webui` → `<root>/webui/assets/weights`、`svc-ddsp` → `<root>/ddsp/voices`、`sovits` → `<root>/sovits/logs/44k`；未知回退 `fallback.svcVoicesDir` / `fallback.rvcVoicesDir`）；`createPipeline` 内闭包 `voiceDirOfLocal(eng, root)` 调 `voiceDirOf(eng, root, p)`，行为一字不变。
- `lib/engines/applio.mjs`：`pipInstallArgs` 的 `pkgs` 追加 `'scikit-learn>=1.5'`（前 3 项顺序不变）；`PREREQS` 追加 `['rvc/models/pretraineds/hifi-gan/f0G40k.pth','pretrained_v2/f0G40k.pth','3b2c44035e782c4b14ddc0bede9e2f4a724d025cd073f736d4f43708453adfcb']` 与 `['rvc/models/pretraineds/hifi-gan/f0D40k.pth','pretrained_v2/f0D40k.pth','6b6ab091e70801b28e3f41f335f2fc5f3f35c75b39ae2628d419644ec2b0fa09']`；`INSTALL_STEPS` 仍 6 条（第 3/5 条 label 补「训练依赖/训练预训练」字样）；命名导出 `pythonOf(root, env = process.env)` 与 `looksLikePth(buf)`（默认导出形状不变）；安装第 3/5 步日志补「训练依赖/训练预训练一并就位」。
- `actions-v5.mjs`：`createActions` 内实例化 `createTrainer({ getConfig, dir, env, root, log, deps: deps.trainDeps || {} })`；`voices` 动作在 `op === 'import'` 之前新增分支（走 `wrap`）：`train-preflight`（`!r.ok` 用 `must` 抛中文，返回 `{ ok:true, data:{ ok, checks, warnings, message } }`）、`train-start`（`{ started, id, voiceId, message }`）、`train-poll`（`trainer.status()`）、`train-cancel`（失败用 `must` 抛中文）；`status({ bootstrap: true })` 返回对象追加 `train: trainer.status()`；既有 `import/delete/list`/无 `op` 与非 bootstrap 分支不变。
- 面板 `page.html`：在音色卡片之后、声音卡片之前新增 `<section class="card" id="trainCard" data-panel="train" aria-labelledby="trainTitle">`（既有五块 `data-panel` 保留）；训练控件全部用 `data-role`（不新增 `data-cfg`、不出现 `data-act="train"`）并全部加入 `ROLES`：`train-preset`（仅 `applio` 可选，其余 disabled）、`train-name`、`train-dataset`、`train-zip`（accept=".zip"）、`train-sr`（仅 `40000` 可选）、`train-epochs`、`train-batch`、`train-lowvram`、`train-consent`、`train-start`（`#btn-train-start`）、`train-cancel`（`#btn-train-cancel`，初始 hidden/disabled）、`train-copy-error`（`#btn-train-copy-error`）；非交互：`#trainTitle`、`#trainEngineHint`、`#trainHint`、`#trainBar`（progress）、`#trainSteps`（ol，5 步）、`#trainMsg`（role=status）、`#trainLogTail`（details 内 pre）。文案含「训练音色」「只训练你有权使用的声音（自己或已获明确授权）」「不得用于冒充他人或违法用途」「只支持 RVC · Applio」「10–30 分钟」「1–6 小时」「不要关机/睡眠」「训练期间请勿」；当前引擎/后端不是 RVC · Applio 时 `#trainEngineHint` 提示并在 `syncTrainUi()` 禁用开始按钮。脚本：`renderTrain(st)` / `pollTrain(quiet?)`（running 时 `setInterval(..., 2000)` 轮询，终态停 timer；done 时调 `loadStatus()` 刷新音色列表）/ `doTrainStart()`（前端校验 → `window.confirm` → `action('voices', { op:'train-preflight', ... })` → `action('voices', { op:'train-start', consent:true, ... })`，zip 用 `FileReader.readAsDataURL` 取 base64）/ `doTrainCancel()` / 复制报错；`boot()` 在 `Promise.all` 后 `void pollTrain(true)`；`visibilitychange` 隐藏时清 `trainTimer`、激活时 `pollTrain(true)`；`syncEngineUi()` 末尾调 `syncTrainUi()`。不引入 `localStorage` / 外观切换 / `--dsw-alias-background-secondary` / `roost:theme`。
- 文档：`README.md` 新增「训练自己的音色（RVC · Applio）」小节（入口、合规硬门、数据集要求、参数与耗时/显存、依赖补齐 `scikit-learn` + `f0G40k/f0D40k`、取消/清理/崩溃恢复、同名保护、产物与失败判定、接口、限制「只支持 RVC · Applio」），目录清单补 `lib/train.mjs`、`test/train.mjs`；本文件文末追加本节。
- 测试：新增 `test/train.mjs`（T1–T11，node:test，离线 mock，不跑真实训练/不联网/跨平台；T11 为干净 HEAD worktree `build-index --check` + `ext-contract` 回归锁）；既有九套测试与 `align.mjs` 零修改。

## S13 追加（2026-12-19）

> 以下为 S13 新增的「分步安装 + 本机文件复用 + 结构化进度与恢复 + 标签页界面重做 + 训练改走引擎自带界面」约定，既有段落与签名文字不变（只增不改）；`plugin.json`（9 actions / 19 config 键 / version 0.1.0 / scopes 四项）一字不改。

- `lib/engines/applio.mjs`：
  - 新增命名导出 `INSTALL_STEP_KEYS = ['python','applio','deps','ffmpeg','prereqs','separator']`（与 `INSTALL_STEPS` 6 条一一对应）与 `INSTALL_STEP_WEIGHTS = { python:6, applio:14, deps:44, ffmpeg:2, prereqs:24, separator:10 }`（合计 100）。
  - `install(root, cfg, onProgress, opts = {})` 扩展（默认行为与 `{ ok, message }` 返回不变）：
    - `opts.only`：非空字符串数组时只执行所列步骤，其余步骤 plan 标 `skipped`；含未知 key → `{ ok:false, message:'未知的安装步骤：'+bad }`；仅 `only` 非空时做前置校验：`deps` 缺 `existsSync(py)` 或 `existsSync(<root>/Applio/core.py)` → 中文「请先安装「创建 Python 环境」和「下载 Applio」后再安装依赖」；`prereqs` 缺 core.py → 「请先安装「下载 Applio」后再下载预训练文件」；`separator` 缺 python → 「请先安装「创建 Python 环境」后再下载人声分离模型」。
    - `opts.onState(patch)`：结构化进度事件，异常被吞不影响安装。`plan` 6 项 `{ key, label, status: pending|running|done|error|skipped }`；`current` 运行中为 `{ key, label }`，否则 `null`；`percent` = 已完成/已跳过步骤权重和 + 当前 running 步骤权重 × 步骤内比例（0..100）；`detail` 为 `{ label, doneBytes, totalBytes, percent, speedBps, indeterminate:false }` 或 `null`（步骤结束/失败时 `detail:null`）。`progressOf(label, fileIndex, fileCount)` 同时保留原 `onProgress` 字符串（`下载 label：xx%（x.x MB/s）` 10% 桶）；结构化 detail 节流：同 label 相邻 emit ≥250ms 或 pct 变化 ≥1 或 pct ≥100。依赖步骤 1 秒定时器上报 `detail.label='依赖包'`（`depsPct = min(85, 已下载/2GB×100)`），定时器结束若从未发过 detail 补发一次（percent 100）。全部完成发 `{ plan, current:null, detail:null, percent:100 }`。
    - `opts.local = { applio?, prereqs?, separator? }`（绝对路径字符串；空/不存在忽略回退下载；日志含「本机」）：`applio` 为含 `core.py` 的目录 → `cpSync` 到 `<root>/Applio`（同路径跳过）；为 `.zip` 文件 → 跳过 fetch 直接走 `python -m zipfile -e` 解压流程（坏 zip 同样快速失败、不重下）；`prereqs` 在目录下最多 3 层递归按 basename 找同名文件，经 `deps.verifySha`（默认 sha256 比对）通过后 `copyFileSync` 到目标；`separator` 为文件按 basename 匹配期望文件、为目录时含 1 层子目录按 basename 找，有 sha 时校验通过后复制；单给不在表里的 `.ckpt` 忽略回退。
  - 新增命名导出 `openApplioUi(root, cfg, opts = {})`：`opts.deps` 可注入 `run / spawnDetached / fetchProbe / pickPort / sleep / now / pollTimeoutMs(120000) / pollIntervalMs(1000)`，`opts.env`、`opts.onProgress`、`opts.fetchHead`。缺 `pythonOf(root, env)` 或 `<root>/Applio/app.py` → `{ ok:false, message:'还没装好 RVC · Applio，请先点「一键安装」' }`；探测 `python -c "import gradio, pypresence"` 失败 → `onProgress('首次启动：正在安装界面依赖（gradio）…')` 并 `pip install gradio==6.20.0 pypresence==4.6.2`（cn 镜像加 `-i CN_PYPI`；失败 `安装界面依赖失败：…`）；`pickPort()` 取空闲端口，`spawnDetached(py, ['app.py','--port',port,'--server-name','127.0.0.1'], { cwd:<root>/Applio, env:{...env, PYTHONIOENCODING:'utf-8', PYTHONUTF8:'1'} })`；轮询 `http://127.0.0.1:<port>/`：`fetchProbe` 返回 `status < 500` → `{ ok:true, url, port, pid, message:'Applio 界面已启动' }`；提前退出 → `Applio 界面启动失败（进程已退出）…`；超时 → `Applio 界面启动超时…`。
- `lib/pipeline.mjs`：`status()` 返回对象追加 `envRoot: root`（环境根绝对路径）；其余字段不变。
- `actions-v5.mjs`：
  - 引擎表可注入（仅测试）：`engines = { 'applio', 'rvc-webui', 'svc-ddsp', sovits, ...(deps.engines || {}) }`，`engineOf(c)` 与 `voicesOf()` 用该表。
  - `install` 动作：`{ poll:true }` 无文件返回 `{ status:'idle', mode:'', step:null, percent:0, plan:[], steps:[], detail:null, current:null, message:'' }`（旧格式原样返回不迁移）；`{ uiPoll:true }` 读 `<dataDir>/ui.json`，无则 `{ status:'idle', url:'', message:'' }`；`{ ui:true }` 要求 `engineOf(c).id === 'applio'`（否则「只有 RVC · Applio 支持从面板快捷打开界面；其它后端请按其官方文档手动启动」），`ui.json` 为 ready 且 pid 存活 → `{ started:true, status:'ready', url, message:'Applio 界面已在运行' }`，否则写 running 并后台 `openApplioUi(envRootOf(c), c, { env, log, fetchHead, deps: deps.uiDeps||{}, onProgress })`，成功写 `{ status:'ready', ok:true, url, port, pid, message, finishedAt }`、失败写 `{ status:'error', ok:false, url:'', message, finishedAt }`，返回 `{ started:true, status:'running', message:'正在启动 Applio 界面…' }`。
  - `{ confirm:true, step?, local? }`：running 时返回 `{ ...running, started:true, message:'安装已在后台进行中' }`；`step` 非空时要求当前引擎为 `applio`（否则「当前引擎不支持分步安装，请用一键安装或准备 SVC 环境」）且属于 `INSTALL_STEP_KEYS`（否则「未知的安装步骤：…」）；`local` 只保留 `applio/prereqs/separator` 字符串并 trim（上限 1024，空丢弃）；初始原子写 `install.json`：`{ status:'running', mode:'step'|'all', step, percent:0, detail:null, current:null, plan(6 项；step 模式非选中 skipped), steps:[], local, message, startedAt }`；后台调 `engineOf(c).install(envRootOf(c), c, onProgress追加steps(-80), { separatorModelsDir, env, only?（step 时 [step]）, local?（非空时）, onState })`；`onState` 合并进 `install.json`：`patch.plan || patch.current || patch.detail === null || patch.percent >= 100` 立即写，其余 ≥300ms 节流；终态 `status:'done', ok:true, percent:100, detail:null, current:null, finishedAt, message` 或 `status:'error', ok:false, detail:null, current:null, finishedAt, message`，保留 `plan/local/steps`；返回 `{ started:true, message }`（分步为「已开始安装：<步骤名>」，全量为「安装已开始，进度每 2 秒自动刷新」）。
  - `voices` 动作 `op === 'import'` 支持本机路径 `{ path }`：必须非空绝对路径、存在且是文件、`0 < size <= 300 MB`，`readFileSync` 后交 `pipeline.importModels(basename(p), buf)`；原有 `filename + data`（base64）分支不变。
  - `status({ bootstrap:true })` 形状不变（不追加 ui；`envRoot` 来自 `pipeline.status()`）。
- 面板 `page.html`：
  - 页首下方新增 `<nav class="tabs">` 6 个标签页按钮：`#tab-engine|tab-voices|tab-train|tab-sound|tab-source|tab-test`，均 `data-role="panel-tab"`、`data-tab="engine|voices|train|sound|source|test"`；脚本 `showTab(key)` 切 `.tab.on` 与 `section[data-panel]` 的 `hidden`，默认 `engine`，`boot()` 先 `showTab('engine')`；不做 `localStorage` 记忆。
  - 6 张 `<section class="card" data-panel="...">` 源顺序 engine → voices → train → sound → source → test。
  - 引擎区新增 `#envRootHint`（`renderEngine(st)` 写「安装位置：<st.envRoot>（由翻唱扩展管理，不显示在宿主「功能包」页）」，无值显示「安装位置：默认数据目录 env/」）、`#installPercent`、`#installDetail`、`<ol id="installSteps" class="steps">`（JS 动态渲染 6 步；每行状态点 + 步骤名 + 动态按钮 `dataset.role='install-step'`、`dataset.step=key`，文案 安装/重试/重装，点击 `doInstall(step)`；仅 `applio` 显示，`syncEngineUi()` 控制 `hidden`）；`STEP_META` 6 项与 `STEP_PARTS` 映射。新增 `<details id="localFiles">` 内 `#local-applio` / `#local-prereqs` / `#local-separator`（均 `data-role`）。
  - 音色区新增 `#voice-path`（`data-role="voice-path"`）：`btn-import-voice` 优先用 `#voice-file` 的 base64 流程；未选文件但 `#voice-path` 非空 → `action('voices', { op:'import', path })`；都空提示「先选择文件或填写本机路径」。
  - 训练卡（`#trainCard`）改为提示 + `<button id="btn-open-ui" data-role="open-ui">打开 Applio 界面</button>` + `<button id="btn-copy-ui" data-role="copy-ui" disabled>复制界面地址</button>` + `#trainTitle/#trainHint/#trainEngineHint/#uiMsg`；移除旧 12 个训练控件与 `#trainBar/#trainSteps/#trainLogTail`（后端 `lib/train.mjs` 与 `voices` 的 `train-*` op 保留）。`ROLES` 增 `panel-tab`、`open-ui`、`copy-ui`、`voice-path`、`local-applio`、`local-prereqs`、`local-separator`、`install-step`，移除旧 train-* 角色。脚本：`renderInstall(p)`（幂等；idle/running/done/error；结构化 detail 显示 `label · 已下载 X / Y · 速度`；旧格式无 plan/percent 时 percent = min(90, steps.length×10) 且 `#installDetail` 显示「旧版安装进度（仅日志）」；running 时 2000ms `setInterval` 轮询；done 时刷新状态）、`doInstall(step)`（`action('install', { confirm: true, step: stepKey, local })`，不写展开语法）、`pollInstall(quiet)`、`doOpenUi()`（`window.open('', '_blank')` 预占窗口 → `action('install', { ui: true })` → 1.5s `setInterval` `action('install', { uiPoll: true })` 至 ready/error，180s 超时；`#btn-copy-ui` 复制 `uiUrl`）。`boot()` 末尾 `void pollInstall(true)`；`visibilitychange` 激活分支 `void loadStatus(); void pollTrain(true); void pollInstall(true);`。
  - CSS 重写（浅色卡片、标签页胶囊、就绪 chip 网格、10px 圆角进度条、大号等宽百分比、圆形步骤状态点），仍只映射 15 个 `--dsw-alias-*` 宿主 token，`--sc-ink: var(--dsw-alias-label-primary…)`，无失效 token / `localStorage` / 外观切换。
- 文档与测试：`README.md` 补分步安装 / 本机文件复用 / 进度恢复 / 标签页 / 安装位置 / 训练改走 Applio 界面（`gradio`）与 `test/ui-s13.mjs`；新增 `test/ui-s13.mjs`（T1–T12 离线 mock，T11 干净 HEAD worktree 回归锁）；`test/train.mjs` 仅重写 T9 为新训练卡断言（其余 T1–T8/T10/T11 不动）；既有九套测试与 `align.mjs` 零修改。

## S14 追加（2026-12-19）

> 以下为 S14 新增的「云端引擎（自定义 HTTP 接口，可自选）+ 扩展运行时清单 runtime.json」约定，既有段落与签名文字不变（只增不改）；`plugin.json` 的 9 actions / version 0.1.0 / scopes 四项 / ui.commands 不变。

- `plugin.json`：`config.engine.options` 扩为 `["rvc","svc","cloud"]`；config 末尾（`neteaseCookie` 之后）新增 4 键（总 23 键，既有 19 键顺序/内容不变）：`cloudApiUrl`（string，默认 `""`，maxLength 2048）、`cloudApiKey`（string，`secret:true`，无 default，maxLength 4096）、`cloudModel`（string，默认 `""`，maxLength 120）、`cloudMode`（select，默认 `cover`，options `["cover","convert"]`）。
- 云端接口契约（README「云端引擎（自定义 HTTP 接口，S14）」逐字一致）：
  - 请求：`POST <cloudApiUrl>`，头 `Content-Type: application/json`、`Accept: application/json, audio/*`；若 `cloudApiKey` 非空加 `Authorization: Bearer <cloudApiKey>`；并带 `X-Song-Cover-Task: cover|convert`。body JSON：

```json
{
  "task": "cover | convert",
  "model": "<cloudModel>",
  "voice": "<voice id 或空串>",
  "pitch": 0,
  "format": "wav",
  "filename": "song.wav",
  "audioBase64": "<输入音频（wav/mp3）的 base64>"
}
```

  - `cover`：`audioBase64` 是截好的整首歌（截段后）；云端返回成品翻唱音频（含伴奏混音），本地不再分离/混音。`cover` 不支持自动变调（用 `pitch` 手动/配置默认）。
  - `convert`：`audioBase64` 是本地分离出的人声；云端返回换声后的人声；本地仍混音/淡出/编码。
  - 响应（任一即算成功，HTTP 2xx）：① JSON：`{ "audio": "<base64>", "format"?: "wav"|"mp3"|... }` 或 `{ "audioBase64": "<base64>" }`；② 非 JSON（`Content-Type: audio/*` 或 `application/octet-stream`）：响应体即音频二进制。
  - 音频校验：base64 解码或二进制必须非空，且魔数像音频（`RIFF` / `ID3` / `OggS` / `fLaC` / `FF F?` / `ftyp`）；否则报错「云端返回的内容不是有效音频」。保存为 `<work>/cloud.<ext>`（按魔数定扩展名，ffmpeg 兼容）。
  - 错误：非 2xx → 尽量解析 body JSON 的 `error`/`message`（截 200 字、去路径/密钥），映射中文：`400` 参数/请求不对、`401`/`403` 密钥无效或无权限、`404` 地址不对、`413` 音频太大、`429` 调用太频繁/额度不足、`5xx` 云端服务异常；网络错误「云端接口连不上」；超时「云端接口超时」（超时用既有 `timeoutMin` 分钟数，默认 20 分钟）。任何错误消息不得包含 `cloudApiKey` 原文。
  - 隐私/合规：音频会上传到你填写的第三方接口，请确认你有权处理并信任该服务；API Key 只存本机、不回显（不写日志、不进错误消息）。
- 新增 `lib/engines/cloud.mjs`（默认导出形状同四引擎 `{ id:'cloud', engine:'cloud', voices, importVoice, probe, convert, explainError, installSteps, install }`，另命名导出纯函数）：
  - `buildCloudPayload({ task, model, voice, pitch, audioBuf, filename, apiKey }) -> { json, headers }`：headers 含 `Content-Type`、`Accept`、`X-Song-Cover-Task`，`Authorization` 仅在传入 key 非空时出现；body 字段 `task/model/voice/pitch/format/filename/audioBase64`；`voice` 默认空串，`pitch` 取整夹 `-24..24`，`audioBase64` 为 `Buffer.toString('base64')`。
  - `parseCloudResponse({ status, contentType, buf }) -> { ok, audio, ext, message }`：支持 JSON `{ audio }` / `{ audioBase64 }`（含 `data:audio/...;base64,` 前缀）与 raw binary；按魔数定 `ext`（wav/mp3/ogg/flac/m4a）；空 / 坏 base64 / 非音频 → `ok:false` 且 message「云端返回的内容不是有效音频」。
  - `explainCloudError({ status, bodyText, network, timeout, hasKey, key? }) -> string`：中文人话映射（400/401/403/404/413/429/5xx/网络/超时）；`bodyText` 里出现的 key、`Bearer`、URL query key 与路径一律抹掉、截 200 字。
  - 默认对象：`voices: () => []`；`importVoice: () => ({ ok:false, added:[], message:'云端引擎不需要导入本地音色；请在「云端接口」里填写模型/音色名' })`；`probe: () => ({ ready:true, parts:{}, message:'' })`；`installSteps: ['填写云端接口地址', '测试连接', '保存设置']`；`install: async () => ({ ok:false, message:'云端引擎不需要本地安装，请在面板填好云端接口后点「测试连接」' })`；`explainError: (msg) => 中文消息原样返回`；`convert({ input, output, voice, pitch, cfg, log, timeoutMin, fetchImpl })`：从 `cfg` 读 `cloudApiUrl/cloudApiKey/cloudModel/cloudMode`，`task = cfg.cloudMode === 'convert' ? 'convert' : 'cover'`，读输入 → `buildCloudPayload` → `fetchImpl(url, { method:'POST', headers, body, signal: AbortSignal.timeout(timeoutMin 分钟) })`（缺省全局 `fetch`，测试注入 mock）→ 读 `arrayBuffer()` + `headers.get('content-type')` → `parseCloudResponse` → 按魔数定扩展名写 `output`（`cloud.<ext>`）并返回实际路径；失败 `throw new Error(中文原因)`。不依赖 `root`、不读本地环境。
- `lib/pipeline.mjs`：
  - `engines` 表加入 `cloud`（`deps.engines` 仍可覆盖）；`pickEngine(c)`：`c.engine === 'cloud'` → `engines.cloud`，其余逻辑不变；辅助 `isCloud(c)` / `cloudMode(c)` / `cloudCfg(c)`。
  - `status()`：`isCloud(c)` 时走 `cloudStatus`：`cover` → `parts = { cloud, ffmpeg }`、`ready = cloud && ffmpeg`、`missing` 列 `云端接口`/`FFmpeg`、未配置 message「云端接口还没配置：请在面板「环境与安装 → 云端接口」填好地址并保存」；`convert` → `parts = { cloud, ffmpeg, python, separator, separatorModel }`、`ready` 需全部为真、`missing` 相应列出、缺件 message 含「仅换声模式需要本地 Python 与人声分离环境，请先点『一键安装』或改用整首翻唱模式」；`voices: []`，`ffmpegSource/ffmpegPath/envRoot/rootCheck/drives/current/queue/history` 照常。非 cloud 分支一字不改。
  - `produceOnce`：cloud 不要求本地音色，`cloudCfg(c).model` 为空抛「云端模型/音色名还没填：请在面板「云端接口」里填写并保存」，`voice` 语义为 `{ id: model }`（缓存 meta `voice: model`）；`cacheKey` 仅在 `engine==='cloud'` 时纳入 `cloudMode` 与 `cloudApiUrl` 的 host+path（不含 key/query），`cloudModel` 经 `voiceId` 已参与；cloud + `cover` 跳过 `separator.separate` / `meanVolume` / 无人声判定 / `autoPitch`，`setStage('上传云端翻唱')`，`eng.convert({ input: part.file, output: <work>/cloud.wav, voice: null, pitch, root, log, timeoutMin, cfg: c, fetchImpl })`，产物为云端输出（`part.cut` 时仍淡出、不混音），随后走既有 `encodeSilk` / 缓存 / 清理；cloud + `convert` 保持 分离→meanVolume→autoPitch→`eng.convert({ ..., cfg: c, fetchImpl })`→混音→淡出→编码；非 cloud 仅 `eng.convert` 多传 `cfg: c`（无副作用）。顺带修复 `autoPitch` 中 `pitch.autoShift` 被局部变量遮蔽的问题（改用 `pitchLib.autoShift`，cloud convert 与非 cloud 自动变调均生效）。
  - `convertVoice(input)`：cloud 时用 `cloud` 引擎 `convert`（强制 `cloudMode:'convert'`、`cfg` 传入、不要求本地 voice），缺 url/model 返回 `{ ok:false, message:中文 }` 不抛错；输出沿用 `<cacheDir>/convert-<id>.<ext>` 约定。
  - 新增 `testCloud()`：读 `cfg()`；空 URL → `{ ok:false, message:'还没填云端接口地址' }`；非 `http(s)://` → `{ ok:false, message:'接口地址要以 http:// 或 https:// 开头' }`；`fetchImpl(url, { method:'HEAD', headers: key ? { Authorization:'Bearer '+key } : {}, signal: AbortSignal.timeout(8000) })`；异常 → `{ ok:false, message:'连不上云端接口：…' }`；`status < 500`（含 405/404/403）→ `{ ok:true, status, message:'地址可达（HTTP <status>）；保存后点试唱验证实际调用' }`；`status >= 500` → `{ ok:false, status, message:'云端接口返回 HTTP <status>，请检查服务状态' }`；`cloudModel` 为空时追加「别忘了填云端模型/音色名」；不泄露 key。
  - `cloudApiKey` 为 secret：`lib/config.mjs` 不在 S14 白名单，`actions-v5` 的 `getConfig` 从宿主 `secrets` / 本机 secrets 文件 / `ROOST_EXT_SECRET_CLOUDAPIKEY` 补合，`pipeline.cfg()` 对缺失值再兜底一次。
- `actions-v5.mjs`：
  - 引擎表加 `cloud`（`deps.engines` 可覆盖）；`engineOf(c)` 识别 `engine==='cloud'`；`voicesOf()` 遍历加 `cloud`（`voices()` 为 `[]`）；`createPipeline` 透传 `deps.fetch`（测试注入）。
  - `probe` 动作：`payload.testCloud === true` → 返回 `pipeline.testCloud()`（wrap 成 `{ ok:true, data }`）；无参行为不变；成功后写 `runtime.json`。
  - `install` 动作：`must(payload.confirm === true, …)` 保留在前；`engineOf(c).id === 'cloud'` → 不写 `install.json`，返回 `{ started:false, message:'云端引擎不需要本地安装，请填好云端接口后点「测试连接」' }`。
  - `voices` 动作：cloud 下 `import` 走 `pipeline.importModels`（`cloud.importVoice` 返回中文错误，wrap 转 `{ ok:false, message }`，不建音色目录）；`list` 返回 `[]`；其余不变。
  - `runtime.json`（宿主功能包页只读展示，H1 `extRuntimes` 约定）：`writeRuntimeInfo(st)` 用 `atomicJson(join(dir, 'runtime.json'), { label:'翻唱引擎（Python / Applio / 模型）', dir: String(st.envRoot || envRootOf(getConfig())), components, updatedAt: Date.now() })`；`components` 由 `st.parts`/`st.voices` 生成：`python`→「Python 环境」、`applio`→「Applio 源码」、`rmvpe && contentvec`→「预训练文件」、`separator && separatorModel`→「人声分离模型」、有音色→「音色 × N」；云端引擎且 `cloudApiUrl` 非空追加「云端接口（自定义 HTTP）」；无任何组件写 `['尚未安装']`；只含上述字段、绝不写密钥；失败 try/catch 吞掉。写入点：`status({ bootstrap:true })`（算出 `merged`/`st` 后，返回形状不变）、`install` 后台 `.then` 写终态后 `writeRuntimeInfo(pipeline.status())`、`probe` 成功后。
- 面板 `page.html`：
  - `#cfg-engine` 增 `<option value="cloud">云端（自定义 HTTP 接口）</option>`；`#engine-preset` 增 `<option value="cloud">云端 · 自定义 HTTP 接口</option>`，change 监听同步 `cfg-engine='cloud'` 并调 `syncEngineUi()`（保留 `cfg-engine`/`cfg-rvcBackend`/`cfg-svcBackend`/`syncEngineUi` 字串与源码顺序）。
  - 引擎区新增 `<div id="cloudFields" hidden>`：`#cfg-cloudApiUrl`（data-cfg `cloudApiUrl`，placeholder `https://example.com/api/cover`）、`#cfg-cloudApiKey`（data-cfg `cloudApiKey`，type=password，autocomplete=off，placeholder `可选，只存本机`）、`#cfg-cloudModel`（data-cfg `cloudModel`）、`#cfg-cloudMode`（data-cfg `cloudMode`，`cover`「整首翻唱（推荐，免本地 Python）」/`convert`「仅换声（需本地人声分离）」）、`#btn-cloud-test`（data-role `cloud-test`，文案「测试连接」）+ `#cloudTestMsg` + 接口短说明；`SECRET_KEYS` 加 `cloudApiKey`；`ROLES` 加 `cloud-test`；脚本有 `doCloudTest()`（草稿未保存先提示保存，调 `action('probe', { testCloud: true })`，成功 `message('cloudTestMsg', …, 'success')`、失败 `fail('cloudTestMsg', error)`）。
  - `syncEngineUi()`：cloud 时显示 `#cloudFields`，隐藏 `#engineCardRvc/#engineCardSvc`、`#row-rvcBackend/#row-svcBackend/#row-rvcVoice/#row-svcVoice`、`#btn-install`、`#installSteps`、`#localFiles`；`#engineDesc` 显示云端说明（含「整首翻唱免本地 Python」「仅换声需本地人声分离」）；`#envRootHint` 显示「云端模式不需要本地环境（仅换声模式需要本地人声分离）」；预设反查同步 `cloud`；音色导入禁用并提示「云端引擎不需要导入本地音色：请在「云端接口」填模型/音色名」（`VOICE_IMPORT.cloud`，保留 `sovits` 映射字面量）；训练卡禁用 `#btn-open-ui` 并提示「云端引擎请到对应平台/自带界面训练；训练后按平台说明使用」；`LAMP_LABELS` 加 `cloud: '云端接口'`，`PART_HINTS` 加 `cloud: '在「云端接口」填好地址并保存'`。
  - 试唱：cloud 且 `status.voices` 为空时音色区提示「云端模型：<cloudModel 或 未填写>」，`doTest` 未选 voice 时用 `cloudModel` 作为 voice 传给后端。
- 文档与测试：`README.md` 更新为「三种引擎」并新增「云端引擎（自定义 HTTP 接口，S14）」小节（配置步骤、接口契约逐字、隐私合规、缓存键、故障排查、`runtime.json`）；`lib/CONTRACT.md` 追加本节；新增 `test/cloud.mjs`（T1–T13 离线 mock，T12 干净 HEAD worktree 回归锁）；预授权仅同步 `test/ui-s10.mjs` T10、`test/feedback.mjs` T12、`test/model-guide.mjs` T8、`test/train.mjs` T9、`test/ui-s13.mjs` T10 的 config 键列表/数量（19→23），其余断言零修改。

## S16 追加（2026-12-26）

> 以下为 S16 新增的「安装实时日志 + 依赖细粒度进度 + 手动下载/离线指南 + 取消安装 + 下载源切换」约定，既有段落与签名文字不变（只增不改）；`plugin.json`（9 actions / 23 config 键 / version 0.1.0 / scopes 四项）一字不改，**不新增 config 键**（下载源复用 `pypiMirror`）。

- 新增 `lib/install-log.mjs`（纯 Node，命名导出）：
  - `createLogWriter({ file, maxBytes = 2 * 1024 * 1024, now = Date.now, flushMs = 200, flushLines = 8, truncate = false }) -> { push(line), flush(), close() }`：`push` 清洗（去 ANSI 转义、`\r` 进度条只留最后一次快照、去首尾空白、跳过空行、单行截断 500 字符），写入 `[HH:MM:SS] 文本\n`（本地时间）；缓冲 ≥ `flushLines` 行或距上次 flush ≥ `flushMs` 才写盘（定时器 `unref()`）；写前若超过 `maxBytes` 读取末尾约一半字节按行对齐重写（轮转）；`close()` 强制 flush 并清定时器；写盘异常一律吞掉。
  - `readLogDelta(file, offset, { tailLines = 80, maxRead = 64 * 1024 }) -> { lines, offset, size, reset }`：`offset` 为 `null`/`undefined`/负数/大于当前 size → 返回末尾 `tailLines` 行 + `offset: size` + `reset: true`；否则从 `offset` 读到末尾（最多 `maxRead` 字节）只返回完整行（最后一行无换行不返回），`offset` 推进到已返回内容末尾，`reset: false`；文件不存在 → `{ lines: [], offset: 0, size: 0, reset: true }`；行内容原样返回（含 `[HH:MM:SS]` 前缀），UTF-8 容错解码。
- `lib/engines/applio.mjs`：
  - `run(cmd, args, opts)` 新增 `opts.onLine(line)`（逐行回调子进程原始输出，与 `log` 并存，回调异常吞掉）与 `opts.onSpawn(child)`（spawn 后回调子进程对象，给取消用）。
  - `install(root, cfg, onProgress, opts)` 新增：`opts.onLog(line)`（`note()` 摘要与子进程原始输出行都走它，异常吞掉；`note` 仍照旧调 `onProgress` 且保留 6 步骤名 / `%` / `MB/s` 文案）、`opts.onSpawn(child)`（透传 `run`，覆盖 uv venv / python -m venv / zipfile / pip/uv 等）、`opts.isCancelled()`（`runBlock` 开始前与 `fn()` 返回后检查；已取消或子进程被杀导致的 reject 在 `isCancelled()` 为真时返回 `{ ok:false, cancelled:true, message:'已取消安装' }`，后续步骤不再执行）。
  - 命名导出 `parseInstallLine(line)`（纯函数、大小写不敏感、不抛错）：`Resolving dependencies` / `Resolved N packages` → `{ kind:'resolve', count? }`；`Downloading <pkg>... (123.4 MB)` / uv `Downloading <pkg> (12.3 MB)` → `{ kind:'download', pkg, bytes? }`；`Downloaded N packages` → `{ kind:'download', count }`；`Collecting <pkg>...` → `{ kind:'collect', pkg }`；`Installing collected packages` / `Prepared N packages` / `Installed N packages` → `{ kind:'install', count? }`；`Successfully installed ...` → `{ kind:'done' }`；无法识别 → `null`。
  - deps 步骤 `detail` 保留 `label:'依赖包'/doneBytes/totalBytes/percent/speedBps/indeterminate`，追加 `phase`（`解析依赖` | `下载安装包` | `安装到环境` | `完成`）、`current`（当前包名，可带大小）、`pkgIndex`、`pkgTotal`（能从输出拿到时）；`doneBytes = max(目录增量, 解析累计)`；解析/下载阶段 `totalBytes:0`、`indeterminate:true`；安装/完成阶段 `percent:100`；`emitState` 的 `detail` 每次为新对象；同类行 500ms 内最多 emit 一次；1 秒目录采样与 `下载依赖：已下载 X MB（Y MB/s）` note 保留。
  - 命名导出 `sourceMode(mode, fetchImpl)`（`'cn'`→`'cn'`；`'off'`→`'official'`；其它探 aliyun 成功→`'cn'` 否则 `'official'`）与 `sourceUrls(urls, mode)`（纯函数：`'official'` 非镜像 URL 排前、镜像（`mirrors.aliyun.com`/`hf-mirror.com`/`registry.npmmirror.com`/`ghfast.top`/`jsdelivr`）排后；`'cn'` 镜像排前；其它返回原顺序副本；保持各自相对顺序）。统一作用于 pip/uv 参数（`cn` 布尔沿用 `shouldUseCnMirror` 语义）、`PREREQS` 的 HF 主机顺序（official → `huggingface.co` 优先；cn → `hf-mirror.com` 优先）、`SEPARATOR_FILES`/`SEPARATOR_LIST`、`downloadUv` wheel 源；`uvEnv.UV_PYTHON_INSTALL_MIRROR` 仅 `cn` 时设置；`install` 开始 `note('下载源：国内镜像 / 官方源 / 自动（探测结果：…）')`。
- `actions-v5.mjs`：
  - 新增 `installLogFile = <dataDir>/install.log`；`install` 开始安装分支：重置 `cancelRequested=false`/`currentInstallPid=0`，新建 `createLogWriter({ file: installLogFile, truncate: true })`（清空旧日志），写首行 `开始安装：一键安装` 或 `开始安装：仅「<步骤>」`；传 `onLog/onSpawn/isCancelled` 给 `eng.install`（`onSpawn` 记 `currentInstallPid` 与 `install.json.pid`）；`.then/.catch` 收尾 `writer.close()` 并置空。`install.json` 追加可选字段 `logFile: 'install.log'`、`pid`、`cancelled`（取消时 `true`），`steps`（≤80 条）照旧保留。`running` 时再次 install 仍返回现有提示。
  - `poll` 契约：`action('install', { poll: true })` 返回现有 install 状态对象；**仅当请求带 `logFrom`（number，含 0）或 `log: true`** 时追加 `log: readLogDelta(installLogFile, logFrom)` 返回对象（`{ lines, offset, size, reset }`）；不带时响应无 `log` 键（旧形状）。`poll` 对旧版 `install.json`（无 `logFile`/`plan`）与缺失日志文件不抛错。
  - `cancel` 契约：`action('install', { cancel: true })`：无运行中安装 → `{ ok:false, message:'当前没有正在进行的安装' }`；有 → `cancelRequested = true`，`currentInstallPid` 存在时杀进程树（可经 `deps.killTree(pid)` 注入；默认 win32 `spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide:true })`，POSIX 先 `process.kill(-pid,'SIGTERM')` 失败再 `process.kill(pid,'SIGKILL')`，吞错），写 `install.json` `status:'cancelled'`、`ok:false`、`cancelled:true`、`detail:null`、`current:null`、`finishedAt`、`message:'已取消安装（已下载的缓存会保留，可稍后重试）'`，`writeRuntimeInfo(pipeline.status())`，返回 `{ ok:true, cancelled:true, message:'正在取消安装…' }`；后台 promise 收到 `{ cancelled:true }` 或 `isCancelled()` 为真时同样写 `status:'cancelled'` 终态；取消不删除已下载缓存与日志。
- 面板 `page.html`：
  - 实时日志控制台：`#installLogBox`（头部 `#installLogDot` / `#installLogMeta` / `#btn-log-copy` `data-role="log-copy"` / `#btn-log-toggle` `data-role="log-toggle"`）+ `<pre id="installLogLive">` + `#btn-log-latest`（`data-role="log-latest"`，「回到最新」）；默认展开、自动滚到底、用户上滚暂停并显示「回到最新」、DOM 上限 400 行、失败自动展开并高亮最后一行、旧数据无日志回退显示 `steps`；轮询 `action('install', { poll: true, logFrom: logOffset })`；保留 `#installLogs`/`#installLogTail`（`#btn-copy-error` 优先读 `#installLogLive`，无则回退 `#installLogTail`）。
  - 进度展示：`renderInstall` 处理 `status === 'cancelled'`（停轮询、`hint` 样式消息、恢复 `#btn-install`、`renderStepList(s.plan)`、`loadStatus()`、隐藏取消按钮）；running 时显示 `#btn-install-cancel`（`data-role="install-cancel"`）并禁用 `#btn-install`；detail 按 `phase` 显示解析/下载（包序号、当前包、已下载、速度）/安装/完成 + `已用时 mm:ss`；`indeterminate` 时进度条加条纹样式；超 3 分钟无新输出提示「仍在运行，首次需下载 PyTorch 约 2–3 GB，视网速 5–20 分钟；详见下方实时日志」；去掉「当前：…」与「正在安装：…」重复文案（`installMsg` 只在非运行态显示结果/报错/慢提示）。取消按钮点击确认后调 `action('install', { cancel: true })`。
  - 下载源：`#cfg-pypiMirror`（`data-cfg="pypiMirror"`，全页唯一）从「声音」卡片移到「环境与安装」卡片安装按钮上方，标签「下载源」，选项 `auto` 自动（测速选择）/ `cn` 国内镜像（阿里云等）/ `off` 官方源（直连 GitHub / PyPI / Hugging Face），下方 hint「改完点右上角「保存设置」后生效；重新安装时已下载的缓存会复用」；「声音」卡片原位置只留非交互提示。
  - 手动下载 / 离线安装指南：安装卡片新增 `<details id="manualGuide" class="guide">`「网络不好？手动下载 / 离线安装」，含安装位置与目录对照（`env/`、`Applio/`、`models/`、`separator-models/`、`uv-cache/`）、① Python 3.12 与 uv（`SONG_COVER_PYTHON`）② Applio 固定 commit zip ③ 依赖等价命令与离线 wheel（`requirements-engine.txt`、`pip download`、`--no-index`）④ 预训练文件表（`rmvpe.pt`、`contentvec/config.json`、`contentvec/pytorch_model.bin`、`f0G40k.pth`、`f0D40k.pth`，`hf-mirror.com` 与 `huggingface.co` 链接与 `Applio/rvc/models/...` 目标路径）⑤ 人声分离模型（`.ckpt`/`.yaml`/`download_checks.json`）⑥ FFmpeg（宿主功能包 / PATH / `SONG_COVER_FFMPEG`），以及装好后「检查环境」或「已有文件？指定本机路径」复用；外链均 `https://` + `target="_blank"` + `rel="noopener noreferrer"` 并附纯文本 URL；复制按钮统一 `data-role="copy-manual"` + `data-copy`（支持 `data-copy-from` 读 `#envRootHint` 文本），`ROLES` 追加 `log-copy`、`log-toggle`、`log-latest`、`install-cancel`、`copy-manual`。
- 文档与测试：`README.md` 新增「安装日志与手动下载 / 离线安装（S16）」章节；`lib/CONTRACT.md` 追加本节；新增 `test/install-log.mjs`（T1–T14 离线 mock，T13 干净 HEAD worktree 的 `build-index --check` + `ext-contract` 12/12 回归锁，T14 真机声明 + 无 CRLF）；既有测试零修改。

## S18 追加（2026-12-28）

> 以下为 S18「Applio 界面启动修复（不弹终端窗 + 日志可见 + 启动预检补齐 + 超时清理与提示）」约定；既有段落与签名文字不变（只增不改），`plugin.json`（9 actions / 23 config 键 / version 0.1.0 / scopes 四项）一字不改，不新增 config 键。

- `lib/engines/applio.mjs`：
  - `PREREQS` 扩展（前 5 项顺序/内容不变：`rmvpe.pt`、`contentvec/config.json`、`contentvec/pytorch_model.bin`、`f0G40k.pth`、`f0D40k.pth`），追加 Applio 启动预检文件：`['rvc/models/pretraineds/hifi-gan/f0D32k.pth','pretrained_v2/f0D32k.pth','']`、`['rvc/models/pretraineds/hifi-gan/f0G32k.pth','pretrained_v2/f0G32k.pth','']`、`['rvc/models/pretraineds/hifi-gan/f0D48k.pth','pretrained_v2/f0D48k.pth','']`、`['rvc/models/pretraineds/hifi-gan/f0G48k.pth','pretrained_v2/f0G48k.pth','']`、`['rvc/models/predictors/fcpe.pt','predictors/fcpe.pt','']`、`['rvc/models/predictors/swift.onnx','predictors/swift.onnx','']`、`['rvc/models/pretraineds/refinegan/f0D24k.pth','refinegan/f0D24k.pth','']`、`['rvc/models/pretraineds/refinegan/f0G24k.pth','refinegan/f0G24k.pth','']`；仅 `process.platform === 'win32'` 追加 `['ffmpeg.exe','ffmpeg.exe','']`、`['ffprobe.exe','ffprobe.exe','']`。新增项 `sha` 为空串，`fetchImpl` 收到 `sha256: sha || undefined`（空串不传；下载器只校验落盘非空）；`local.prereqs` 复用仍按 `verifySha(found, sha)` 判定（旧 5 项行为不变）。URL 仍为 `${host}/IAHispano/Applio/resolve/main/Resources/${hfRel}`，`hosts` 经 `sourceUrls(..., mode)` 重排（`off` → `huggingface.co` 优先；`cn`/auto 探测成功 → `hf-mirror.com` 优先）。
  - 新增命名导出 `missingPrereqs(root)`：返回 `PREREQS` 中 `<root>/Applio/<rel>` 不存在或 0 字节的条目数组；全部存在返回 `[]`。
  - 新增命名导出 `ensureUiPrereqs(root, cfg, opts = {})`：下载器 `opts.fetchImpl || opts.deps?.fetch || fetchFile`；`py = pythonOf(root, opts.env)`；`mode = await sourceMode(c.pypiMirror, opts.fetchHead || fetch)`；对 `missingPrereqs(root)` 逐个 `fetchImpl(dest, sourceUrls(HF_HOSTS.map(h => `${h}/IAHispano/Applio/resolve/main/Resources/${hfRel}`), mode), { sha256: sha || undefined, python: py, timeoutMs: 60 * 60_000, onProgress })`，每项开始与节流进度经 `opts.onProgress` 推 `补齐 Applio 启动预检文件 i/N：<basename(rel)>`（及 `…（<pct>%）`，250ms/10% 节流）；已全部存在返回 `{ ok:true, downloaded:0, total:0 }` 且不调用 `fetchImpl`；全部成功返回 `{ ok:true, downloaded, total }`；某项失败返回 `{ ok:false, downloaded, missing: 剩余条目, message: '补齐 Applio 启动预检文件失败（还缺 N 个，镜像与官方源都试过了）：<中文原因>；可在「环境与安装」切换下载源后重试，或点「一键安装」补齐' }`（原因走 `explainInstallError`，不外泄路径/英文堆栈）。注入 `opts.verifySha` / `opts.deps.verifySha` 时对 `sha` 非空项下载后复核。
  - 新增命名导出 `resolveUiSpawnCmd(cmd, platform = process.platform)`：`platform === 'win32'` 且 `basename(cmd).toLowerCase() === 'python.exe'` 且同目录存在 `pythonw.exe` → 返回同目录 `pythonw.exe` 路径；否则原样返回 `cmd`。
  - `defaultSpawnDetached(cmd, args, o)`：先经 `resolveUiSpawnCmd(cmd, process.platform)` 解析启动命令（Windows 用 pythonw 无控制台）；`o.logFile` 提供时 `openSync(o.logFile, 'w')` 并以 `stdio: ['ignore', fd, fd]` spawn，spawn 后父进程 `closeSync(fd)`（子进程保留句柄）；无 `logFile` 维持 `'ignore'`；保留 `detached: true, windowsHide: true`；返回值仍为 `{ pid, onExit(cb) }`。
  - `openApplioUi(root, cfg, opts)`：新增 `opts.logFile`（传给 `spawnDetached` 的 opts `o.logFile`，未传则不带该键）；新增 `opts.killTree` / `deps.killTree`（默认 win32 `spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })`、POSIX 先进程组 `process.kill(-pid,'SIGTERM')` 再 `process.kill(pid,'SIGKILL')`，吞错）；**注入 `deps.spawnDetached` 时默认 killTree 不执行**（避免测试 pid 被误杀），真实默认路径才杀；提前退出先 `killTree(pid)` 再读 `logFile` 末尾 12 行（`readLogDelta(logFile, null, { tailLines: 12 }).lines.join('\n')`，失败为空串），返回 `{ ok:false, message:'Applio 界面启动失败（进程已退出，请检查环境或手动运行 python app.py）', logTail }`；超时先 `killTree(pid)` 再读日志尾，返回 `{ ok:false, message:'Applio 界面启动超时（首次启动较慢，可稍后重试或手动运行 python app.py）', logTail }`；成功返回 `{ ok:true, url, port, pid, message:'Applio 界面已启动', logTail:'', logFile? }`。`openApplioUi` 本身不调用 `ensureUiPrereqs`（不下载预检文件）。
- `actions-v5.mjs`：
  - 新增 `uiLogFile = <dataDir>/applio-ui.log`。
  - `install { ui:true }`：`ui.json` 的 `running` 带 `logFile:'applio-ui.log'`；仅当 `payload.prefetch === true` 时在启动前先 `ensureUiPrereqs(envRootOf(c), c, { env, deps: deps.uiDeps || {}, fetchHead: deps.fetch, fetchImpl: deps.uiDeps?.fetch, onProgress: (s) => 更新 ui.json.message })`，失败则写 `ui.json` `{ status:'error', ok:false, url:'', logFile:'applio-ui.log', message, finishedAt }` 并结束（不 spawn）；通过后 `openApplioUi(envRootOf(c), c, { env, log, fetchHead, logFile: uiLogFile, deps: { ...(deps.uiDeps||{}), killTree: deps.killTree || deps.uiDeps?.killTree }, onProgress })`；`ui.json` 的 `ready` / `error` 带 `logFile:'applio-ui.log'` 与 `logTail`（来自返回的 `r.logTail`，异常路径读 `applio-ui.log` 末尾 12 行）。不带 `prefetch` 的 `{ ui:true }` 行为不变（不触发下载）。
  - `install { uiPoll:true }`：在既有返回（读 `ui.json`，无则 `{ status:'idle', url:'', message:'' }`）上追加 `logTail`（`readLogDelta(uiLogFile, null, { tailLines: 12 }).lines.join('\n')`，文件不存在为 `''`；其它字段不变）。
- 面板 `page.html`：
  - 训练卡 `#trainCard` 在 `#uiMsg` 后新增 `<pre id="uiLogTail" class="uilog" hidden></pre>`（小号等宽、`max-height:160px;overflow:auto`、`background:var(--sc-code-bg)`；`[hidden]` 全局隐藏；非交互控件，不新增 `data-role` / `data-cfg`）。
  - `doOpenUi()` 改为 `action('install', { ui: true, prefetch: true })`（脚本保留旧字面量注释 `action('install', { ui: true })` 以兼容既有静态断言）；轮询 `renderUi(u)`：`running` 显示 `u.message || '正在启动 Applio 界面…'`，`u.logTail` 非空时显示 `#uiLogTail` 并滚到底；`ready` 隐藏并清空 `#uiLogTail`、启用复制按钮、跳转并提示「Applio 界面已启动：<url>」；`error` 显示 `u.message || 'Applio 界面启动失败'`，`u.logTail` 非空时显示 `#uiLogTail`；面板本地 180s 超时文案为「Applio 界面启动超时，请稍后重试（可查看下方启动日志，或在「环境与安装」切换下载源后重试）。」。
- 文档与测试：`README.md` 新增「Applio 界面启动修复（S18）」小节；本文件追加本节；新增 `test/applio-ui.mjs`（T1–T12 离线 mock；T11 干净 HEAD worktree 的 `build-index --check` + `ext-contract` 12/12 回归锁；T12 真机声明 + 无 CRLF）；既有测试零修改。

## S19 追加（2026-12-28）

> 以下为 S19「Applio 界面启动补齐清单补全 + 活动超时 + 补齐阶段实时日志 + 防重复触发」约定；既有段落与签名文字不变（只增不改），`plugin.json`（9 actions / 23 config 键 / version 0.1.0 / scopes 四项）一字不改，不新增 config 键。

- `lib/engines/applio.mjs`：
  - `PREREQS` 在 `refinegan/f0G24k.pth` 之后追加 `['rvc/models/pretraineds/refinegan/f0D32k.pth','refinegan/f0D32k.pth','']`、`['rvc/models/pretraineds/refinegan/f0G32k.pth','refinegan/f0G32k.pth','']`（sha 为空串）；`refinegan` 共 4 件（`f0D24k`/`f0G24k`/`f0D32k`/`f0G32k`），与 Applio `prerequisites_download.py` 的 `pretraineds_refinegan_list` 对齐；前 5 项顺序/内容不变，win32 仍追加 `ffmpeg.exe`/`ffprobe.exe`（PREREQS 总长 win32 17、非 win 15）。
  - `ensureUiPrereqs(root, cfg, opts)`：缺失 N 个时先 `onProgress('开始补齐 Applio 启动预检文件：缺 N 个')`，逐项进度文案与节流（250ms/≥10%/100%）不变，全部成功后 `onProgress('启动预检文件已补齐（N 个）')`；已全在仍返回 `{ ok:true, downloaded:0, total:0 }` 且不回调；失败返回消息不变（含「补齐」「失败」「下载源」）。
  - `defaultSpawnDetached(cmd, args, o)`：`o.logFile` 时改为 `openSync(o.logFile, 'a')` 追加写（保留补齐阶段日志，不再 `'w'` 截断）；其余（`resolveUiSpawnCmd`、`stdio: ['ignore', fd, fd]`、spawn 后 `closeSync`、`detached + windowsHide`）不变。
  - `openApplioUi(root, cfg, opts)`：spawn `app.py` 前调用 `progress('正在启动 Applio 界面（pythonw）…')`（进 `onProgress` / `ui.json.message` / `applio-ui.log`）；其余行为与 S18 一致（直接调用仍不下载预检文件）。
- `actions-v5.mjs`：
  - `ui.json` 每次更新（running 初始、每个 `onProgress`、`ready` / `error`、prefetch 失败、异常）都写 `updatedAt: Date.now()`；`running` 初始同时写 `startedAt`。
  - `install { ui:true }` 开头：`prev.status === 'ready'` 且 pid 存活的复用逻辑不变；新增 `prev.status === 'running'` 且 `Date.now() - (prev.updatedAt || prev.startedAt || 0) < 180_000` → 直接返回 `{ started:true, status:'running', message: prev.message || '正在准备 Applio 界面…' }`，不新建日志写入器、不重复 prefetch/spawn；已过期（≥180s 无更新）才允许重新开始（新 `createLogWriter({ file: uiLogFile, truncate: true })` 截断日志）。
  - `install { ui:true }` 启动日志：带 `prefetch:true` 或 running 过期重启时，开始时 `createLogWriter({ file: uiLogFile, truncate: true })` 并写首行 `开始启动 Applio 界面（prefetch: <true|false>）`；`ensureUiPrereqs` 与 `openApplioUi` 的 `onProgress` 同时更新 `ui.json.message`+`updatedAt` 并写入日志；结果写 `[完成] Applio 界面已启动：<url>` 或 `[错误] <message>`；结束时 `writer.close()`（终态落盘前 close，保证 `uiPoll.logTail` 立即完整）。首次不带 `prefetch` 的 `{ ui:true }` 保持 S18 行为（不截断、不写入既有 `applio-ui.log`，仅照旧返回 `logFile`/`logTail`），以兼容既有 `test/applio-ui.mjs` T7 预写 15 行并断言日志尾仍为末尾 12 行的零修改回归锁。
- `page.html`：
  - 去掉固定 180 秒总超时；`startUiPoll(opts)` 维护 `lastUiChangeAt`（`status|message|logTail` 签名变化时重置）与 `uiStartAt`：连续 180 秒无变化 → 停止轮询、恢复按钮、提示「Applio 界面启动已 180 秒没有新进展（已用时 mm:ss），可稍后重试或查看下方日志」；总上限 `1800000`（30 分钟）→ 停止并提示「Applio 界面启动超时（已用时 mm:ss）…」；运行中 `#uiMsg` 显示进度文案 + `（已用时 mm:ss）`，`#btn-open-ui` 禁用（`disabled = true`），ready/error/超时后恢复 `disabled = false`。
  - `renderUi(u, ctx)`：`running` 显示 message + `（已用时 mm:ss）` 与 logTail；`ready` 清空并隐藏日志尾、启用复制按钮、恢复按钮（仅 `ctx.openWindow === true` 时跳转窗口）；`error` 显示 message + logTail、恢复按钮。`startUiPoll({ openWindow:false })` 不打开/跳转窗口。
  - `boot()` 末尾调用一次 `action('install', { uiPoll: true })` 交 `restoreUi(u)`：`running` → 显示 message/logTail、禁用按钮并续轮询（不打开空白窗、不重新触发 `ui:true`）；`ready` 且 `url` → 设置 `uiUrl`、启用复制按钮、`#uiMsg` 显示已启动；`error` → 显示 message/logTail。
  - 既有静态字面量保留：注释中的 `action('install', { ui: true })`、`action('install', { uiPoll: true })`、`prefetch: true`、`logTail`、`uiLogTail`、`Applio 界面启动超时`、`Applio 界面启动失败`、`window.open`、控件唯一 id + 单绑定、`ROLES`、禁串、15 token、`--sc-own-base`、`new Function(js)`。
- `uiPoll.logTail` 语义不变：读 `<dataDir>/applio-ui.log` 末尾 12 行，文件不存在为空串；S19 后补齐阶段与启动阶段日志都在这份文件里（spawn 改为追加，不截断）。
- 文档与测试：`README.md` 新增「Applio 界面启动补齐清单与活动超时（S19）」小节并补目录 `test/ui-s19.mjs`；本文件追加本节；新增 `test/ui-s19.mjs`（T1–T12 离线 mock；T11 干净 HEAD worktree 的 `build-index --check` + `ext-contract` 12/12 回归锁；T12 真机声明 + 无 CRLF）；`test/applio-ui.mjs` 仅同步 `BASE_PREREQS` 与 T1 need 列表（refinegan `f0D32k`/`f0G32k` 两行），其余断言零修改；其它既有测试零修改。

## S20 追加（2026-12-28）

> 以下为 S20「Applio 一键更新 + 关闭 Applio 服务 + 链接指南修整 + 网易云 Cookie 教程」约定；既有段落与签名文字不变（只增不改），`plugin.json`（9 actions / 23 config 键 / version 0.1.0 / scopes 四项）一字不改，不新增 config 键。

- `lib/engines/applio.mjs`：
  - 导出 `APPLIO_COMMIT`（由 const 升为 `export const`，值 `c817f1f83f689ef72e0dfeb1c17ae990b9248506` 不变）。
  - 新增命名导出 `applioVersion(root) -> { commit, version }`：读 `<root>/Applio/assets/config_template.json` 的 `version`，读 `<root>/applio-commit.json` 的 40 位 hex `commit`；无 `applio-commit.json` 或格式不符时视作 `APPLIO_COMMIT`；读不到模板时 `version: ''`，不抛错。
  - 新增命名导出 `fetchLatestApplioCommit(opts = {}) -> Promise<{ ok, sha?, date?, message?, }>`：`GET https://api.github.com/repos/IAHispano/Applio/commits/main`（`opts.fetchImpl || fetch`，10 秒超时，`Accept: application/vnd.github+json` + `User-Agent`）；成功校验 `sha` 为 40 位 hex，返回 `{ ok:true, sha, date, message }`（`date` 取 `commit.author.date`/`committer.date`，`message` 取首行 ≤200 字）；HTTP ≥400 / 格式不符 / 网络异常返回 `{ ok:false, message }`（中文人话，不外泄堆栈）；不写任何文件。
  - 新增命名导出 `updateApplio(root, cfg, onProgress, opts = {}) -> Promise<{ ok, commit?, version?, message }>`：外部能力全经 `opts` / `opts.deps` 注入（`targetCommit`、`deps.run`、`deps.fetch`、`fetchImpl`、`run`、`onLog`、`onSpawn`、`isCancelled`、`fetchHead`、`now`），默认用真实 `run` / `fetchFile` / `Date.now`。
    1. `target = opts.targetCommit ?? APPLIO_COMMIT`；非 `/^[0-9a-f]{40}$/` 直接返回 `{ ok:false, message:'更新目标 commit 不合法（需要 40 位十六进制），已保留原版本' }`，不调 fetch、不改文件。
    2. `mode = await sourceMode(c.pypiMirror, opts.fetchHead || fetch)`（失败回退 `'official'`）；`urls = sourceUrls(['https://github.com/IAHispano/Applio/archive/<target>.zip','https://codeload.github.com/IAHispano/Applio/zip/<target>'], mode)`；`APPLIO_ZIP_URLS` 常量保留供原 `install` 的 applio 步骤用。下载到 `<root>/applio-update-<short>.zip`，透传 `onProgress` / `onSpawn` / `isCancelled`；进度文案 `下载 Applio 更新包…` / `下载 Applio 更新包：<pct>%` 经 `onProgress` 与 `opts.onLog`。
    3. `runner(pythonOf(root), ['-m','zipfile','-e', zipPath, tmpDir])` 解压到 `<root>/applio-update-tmp`，找含 `core.py` 的子目录（找不到按缺少 `core.py` 不兼容处理）。
    4. **兼容核验**：`core.py` 必须存在且含 `preprocess` / `extract` / `train` / `index` 四个 Click 子命令关键字（字符串检查），`requirements-engine.txt` 必须存在；若新版 `rvc/lib/tools/prerequisites_download.py` 的 `folder_mapping_list` 相对 `PREREQS` 有新增项，仅在结果消息末尾追加提示而不阻断。硬核验失败 → 清理 `applio-update-tmp` 与 zip，返回 `{ ok:false, message:'新版 Applio 与当前扩展不兼容（缺少 <X>），已保留原版本，请等待扩展适配' }`，不改动现有 `Applio` 目录、不写 `applio-commit.json`。
    5. **保留用户数据与回滚**：旧 `<root>/Applio` 重命名为 `<root>/Applio-backup-<now()>`；新解压目录 rename 到 `<root>/Applio`；把备份中存在的 `rvc/models/`、`logs/`、`assets/config.json`、`ffmpeg.exe`、`ffprobe.exe` 用 `cpSync(...,{recursive:true,force:true})` 复制回新目录（`rvc/models/` 与 `logs/` 合并，不覆盖用户文件之外的源码）。写入 `<root>/applio-commit.json`（`{ commit: target, updatedAt }`），成功后删除备份与临时文件释放磁盘；若替换/复制/写 commit 任一步抛错，删除新 `Applio` 并把备份 rename 回 `Applio`，清理临时文件，返回 `{ ok:false, message:'更新 Applio 失败，已自动回滚到原版本：<中文原因>' }`。
    6. 成功返回 `{ ok:true, commit: target, version: <新版 config_template.json version>, message:'Applio 已更新到 <short>（<version>），模型与配置已保留；请点「一键安装」补依赖/预检并「检查环境」' }`。
  - 原 `install` 的 `applio` 步骤保持「`core.py` 存在即跳过，不自动更新」；`PREREQS` / `pipInstallArgs` 本轮不变（更新后由用户点「一键安装」幂等补依赖与预检）。
- `actions-v5.mjs`：
  - 新增内部 `stopApplioUi()`：读 `<dataDir>/ui.json`，`status === 'ready' || 'running'` 时按正整数 `pid` 调 `killTree(pid)`（复用 S16，可注入 `deps.killTree`），写 `ui.json` `{ status:'stopped', ok:true, url:'', logTail:'', message:'Applio 界面已关闭', finishedAt, updatedAt }`，若 `<dataDir>/applio-ui.log` 存在则追加 `[停止] 已关闭 Applio 界面（pid <pid>）\n` 并返回 `{ ok:true, status:'stopped', message:'Applio 界面已关闭' }`；否则幂等返回 `{ ok:true, status:'idle', message:'Applio 界面未在运行' }`（不杀进程、不报错）。
  - `install` 动作在 `ui` / `uiPoll` / `cancel` 之后、`confirm` 校验之前新增三分支：
    - `{ uiStop: true }` → `stopApplioUi()`。
    - `{ updateCheck: true }` → `current = applioVersion(envRootOf(getConfig()))`，`latest = await fetchLatestApplioCommit({ fetchImpl: deps.fetch })`；成功返回 `{ ok:true, current, latest }`，失败返回 `{ ok:false, message }`；不写 `install.json` / `install.log`、不下载。
    - `{ update: true, confirm?: true, targetCommit? }` → `must(payload.confirm === true, '更新 Applio 会替换源码，确认后才会开始')`；`install.json.status === 'running'` 时复用现有提示；仅 `applio` 允许；先 `stopApplioUi()` 关闭运行中的界面；写 `install.json` `status:'running'`、`mode:'update'`、`logFile:'install.log'`、`steps:[]`，新建 `createLogWriter({ file: installLogFile, truncate: true })` 写首行 `开始更新：Applio 一键更新`；后台 `Promise.resolve().then(() => updateApplio(envRootOf(c), c, pushStep, { targetCommit, deps, onLog, onSpawn, isCancelled, fetchImpl: deps.fetch, run: deps.run }))`；`pushStep` 写 `steps`（≤80 条）、`onLog` 写 `install.log`、`onSpawn` 记 `pid`；结束写 `status:'done'/'error'` + `writer.close()` + `writeRuntimeInfo(pipeline.status())`；取消复用 `{ cancel: true }` 与 `isCancelled()` / `cancelState`（写 `status:'cancelled'`）；返回 `{ started:true, message:'Applio 更新已开始，进度每 2 秒自动刷新' }`。
- `page.html`：
  - 环境与安装卡片在 `#btn-install` / `#btn-install-cancel` 之后新增 `#applioVersionHint`（显示当前 commit/version 与上游最新）与 `#btn-applio-update`（`data-role="applio-update"`「检查并更新 Applio」）；`ROLES` 追加 `'applio-update'` 与 `'ui-stop'`。
  - `doApplioUpdate()`：先 `action('install', { updateCheck: true })` 显示版本并渲染 `#applioVersionHint`，已是最新直接提示；否则 `window.confirm('将 Applio 更新到上游最新 <sha>（<date>）？会保留模型/日志/配置，并先关闭正在运行的 Applio 界面；更新后请点「一键安装」补依赖/预检。继续？')` → `action('install', { update: true, confirm: true, targetCommit: latest.sha })` → 开始 `pollInstall()` 轮询实时日志/进度；`renderInstall` 在 `status === 'done' && s.mode === 'update'` 时追加「请点「一键安装」补依赖/预检并「检查环境」」。`boot()` 增加一次 `updateCheck` 只渲染版本提示（失败静默）。
  - 训练卡新增 `#btn-stop-ui`（`data-role="ui-stop"`「关闭界面」初始 `hidden`）；`setStopUiVisible(show)` 由 `renderUi` 在 `ready` / `running` 显示、其它状态隐藏（超时分支也隐藏）；点击 `doStopUi()` 先 `window.confirm('关闭正在运行的 Applio 界面？已训练的模型与配置都会保留。')` 再 `action('install', { uiStop: true })` → `stopUiPoll()`、`setUiBusy(false)`、`uiUrl=''`、禁用 `#btn-copy-ui`、清空 `#uiLogTail`、隐藏停止按钮并显示结果。`restoreUi` 新增 `status === 'stopped'` 分支：显示「Applio 界面未在运行」、不调用 `startUiPoll`、保持 `#btn-open-ui` 可用。
  - `#manualGuide` 顶部新增实测提示「huggingface.co / www.python.org 本机常不通，下载源请用『自动』或『国内镜像』，优先走 hf-mirror / 阿里云 / npmmirror」；Python 3.12 新增 `https://registry.npmmirror.com/-/binary/python-build-standalone/`（`data-role="copy-manual"` 复制按钮 `#btn-manual-python-cn`，说明「一键安装」自动走 uv + npmmirror 拉 3.12），python.org 标注「官方源，国内常打不开」；预训练/分离模型 `hf-mirror.com` 标注「国内镜像·推荐」、`huggingface.co` 标注「官方源·国内常连不上」；既有 `<a>` 外链（仍全 `https://` + `target="_blank"` + `rel="noopener noreferrer"`）与关键词一字保留。
  - 音源卡片 `#cfg-neteaseCookie` 后新增 `<details id="cookieGuide" class="guide">`「怎么获取网易云 Cookie（MUSIC_U）？」：`https://music.163.com` 登录外链 + 纯文本 URL + `#btn-copy-netease-url`（`data-role="copy-manual"`）→ `F12` → Application/存储 → Cookies → `music.163.com` → 复制 `MUSIC_U` 值或整段 Cookie（扩展 `musicU()` 自动提取，乱串拒绝）→ 粘贴并「保存设置」→「检查登录」显示昵称即成功；含过期/未登录排错与隐私提示。控件唯一 id + 单一绑定、禁串、15 token、`--sc-own-base`、`new Function(js)` 等静态约束全部保持。
- 文档与测试：`README.md` 新增「Applio 一键更新 / 关闭界面 / 链接指南修整 / Cookie 教程（S20）」小节、同步音源教程与链接实测说明、更新目录清单；本文件追加本节；新增 `test/ui-s20.mjs`（T1–T12 离线 mock；T11 干净 HEAD worktree 的 `build-index --check` + `ext-contract` 12/12 回归锁；T12 真机声明 + 无 CRLF）；既有测试与 `plugin.json` 零修改。

## S21 追加（2026-12-28）

- 人声分离子进程会继承宿主共享 FFmpeg 目录的 PATH（`lib/pipeline.mjs` 的 `makeSeparator` 复用 `resolveFfmpeg(env)`，把 `dirname(ff.path)` 放到 `sepEnv.PATH`/`Path` 最前，保留原值且已含则不重复，并以 `{ timeoutMs, env: sepEnv }` 调 `run`；`exe` 优先级 `c.separatorExe > env.SONG_COVER_SEPARATOR > process.env.SONG_COVER_SEPARATOR > 'audio-separator'`）；新增 `test/sep-path.mjs`（T1–T7 离线 mock + 回归锁 + 真机声明与无 CRLF）。

## S22 追加（2026-12-29）

- 新模块 `lib/applio-proc.mjs`（全函数外部能力可注入、失败吞掉）：`listApplioPids(root, { platform?, exec? })` 返回指向 root 的 `python/pythonw app.py` 进程号（win32 用系统 CIM 查询匹配 `CommandLine -like '*<root>*'`；POSIX `ps -eo pid=,args=`）；`uiPidOf(uiFile)`；`killApplioProcesses(root, { uiFile?, killTree?, listPids?, scan? })` 杀 `ui.json.pid` + 扫描残留并返回 pid 列表；`waitPidsGone(pids, { isAlive?, sleep?, timeoutMs?, stepMs? })`；`stopApplioProcesses(root, opts)` = 杀 + 等，返回 `{ pids, left }`。
- `actions-v5.mjs`：`stopApplioUi()` 改为调 `stopApplioProcesses(envRootOf(getConfig()), { uiFile, ...注入项 })`；即使 `ui.json` 为 `stopped/idle` 也扫描并清理残留（返回 `status:'stopped'` 含「已关闭」/`'idle'` 未在运行）；`{ ui:true }` 在写 `running` 前先 `stopApplioUi()` 清理残留；`{ update:true }` 传 `beforeSwap: async () => { stopApplioUi(); }` 给 `updateApplio`。
- `applio.mjs` `updateApplio`：新增 `opts.beforeSwap`（替换前 await 回调）；`renameWithRetry(from,to,{ rename?, sleep?, attempts=15, waitMs=400 })` 对 EBUSY/EPERM/EACCES 重试（`deps.renameSync`/`deps.sleep` 可注入）；替换与回滚均走它；catch 中 EBUSY 类错误映射为「Applio 界面进程仍占用目录（请先点「关闭界面」，或手动结束残留的 pythonw.exe 后重试）」。
- `server.mjs`：导出 `stopEngineOnExit()`；`startServer()` 在 `process.stdin` `end`/`close` 与 `SIGTERM`/`SIGINT`/`SIGHUP` 时调用并退出。仅当 `process.env.ROOST_EXT_ID === MANIFEST.id` 生效；`ui.json` 不存在或非 `ready/running` 且 pid 不存活时直接返回。
- `page.html`：`#engineDirtyHint`（`<p hidden>`）+ `.parts.stale`；`setEngineDirty(flag)`；`cfg-engine`/`cfg-rvcBackend`/`cfg-svcBackend`/`cfg-engine-preset`/`cfg-cloudMode` change 时置 `cfgDirty` 与 `setEngineDirty(true)`；`loadConfig` 记 `secretSet`；`saveConfig` 返回 boolean 并更新 `secretSet`、成功时 `setEngineDirty(false)`；`doAccount()` 输入框有值先 `await saveConfig()` 再 `action('account')`，空值且未设置时提示先粘贴保存；`#cookieGuide` 改为 Network/`>>` Application/Firefox/站点数据多路径 + HttpOnly 提示。

## S23 追加（2026-12-29）

- `applio.mjs`：`dirSizeOf(d, budgetMs = 0)` 带时间预算（每 64 项检查，超时返回 `-1`；0 = 不限时），导出 `createDirSampler(dir, budgetMs = 80)`（`sample(ms)` 完整才更新缓存、`get()` 读缓存）与 `createDepSizeTracker(watchDir, budgetMs = 80)`（`tick()` 返回 `{ downloaded, speedBps } | null`、`downloaded()`、`speed()`）。deps 步骤改用 `sizeTracker`：定时器调 `tick()`、`depsDetail`/收尾读 `downloaded()`/`speed()`，不再直接遍历 `dirSizeOf(watchDir)`。
- `page.html`：`pollInstall` 失败计数 `installPollFails`，`< 3` 时继续轮询并提示「面板响应慢，正在重试（第 N 次）…」，第 3 次才停表并报错；`doInstall` 开始时重置计数。
- 新增 `test/ui-s23.mjs`（T1–T6：限时遍历/采样器/源码约束/页面重试/回归锁/真机声明+无 CRLF）。

## S24 追加（2026-12-29）

- 新模块 `lib/dl-progress.mjs`：`safeCall(fn,a,b)`、`parseProgressLine(line) -> [done,total]|null`、`createLineSplitter(onLine) -> { feed(chunk), end() }`、`createProgressParser(onProgress) -> { feed(chunk), end() }`（跨块行拼接、重复进度去重）。
- `lib/downloader.mjs`：`runPython` 增 `onStdout`（stdout data 实时回调，异常经 `safeCall` 吞掉）；`fetchFile` 选项增 `onRawLine`，内部创建 `parser` 与 `raw` 同时 feed，退出后 `end()`；不再在子进程退出后统一解析 stdout。
- `lib/engines/applio.mjs`：`ensureUiPrereqs` 调 `fetchImpl` 时传 `onRawLine: (line) => forwardRawLine(opts, line)`（转给 `opts.onLog`）。
- `actions-v5.mjs`：`{ ui:true }` 的 `ensureUiPrereqs` 调用传 `onLog: (line) => uiLog(line)`，下载器原始行进 `applio-ui.log`。
- 新增 `test/ui-s24.mjs`（T1–T6：parser/splitter/源码接线/进度文案/actions 原始行进日志/回归锁/真机声明+无 CRLF）。

## S25 追加（2026-12-29）

- 新模块 `lib/applio-prereqs.mjs`（纯函数 + 文件存在性检查，不联网不起进程）：
  - `PREREQS`（内容/顺序不变，win32 17 项 / 非 win 15 项）、`HSVC_PREREQS`（6 项 `[旧布局相对路径, HuggingFace 路径, sha256, 仓库?]`：`hspe_offline.onnx`/`hspe_fast.onnx` 仓库 `IAHispano/HSPE`，sha `a511f83d…`/`a0866aeb…`；`hsvc/HSVC-Base-48k_v5_21M.pth`、`_d.pth`、`_ref_encoder.pth`、`HSTTS-Base-48k_v5_31M.pth` 仓库缺省即 Applio Resources，sha `aa37d08b…`/`c463d0f0…`/`c53e15ef…`/`8729537e…`）、`HF_HOSTS`。
  - `prereqLayout(root)`：`<root>/Applio/models` 为目录 → `'models'`，否则 `'legacy'`。
  - `mapPrereqRel(rel, layout = 'legacy')`：`'models'` 时按前缀映射 `rvc/models/predictors/`→`models/predictors/`、`rvc/models/embedders/`→`models/embedders/`、`rvc/models/pretraineds/hifi-gan/`→`models/pretraineds/rvc/hifi-gan/`、`rvc/models/pretraineds/refinegan/`→`models/pretraineds/rvc/refinegan/`、`rvc/models/pretraineds/hsvc/`→`models/pretraineds/hsvc/`；不匹配（`ffmpeg.exe`/`ffprobe.exe`）原样返回；其它 layout 原样返回。
  - `prereqUrls(hfRel, repo, mode)`：`repo` 为空 → `${host}/IAHispano/Applio/resolve/main/Resources/${hfRel}`；否则 `${host}/${repo}/resolve/main/${hfRel}`；host 序 `HF_HOSTS` 经 `sourceUrls(..., mode)` 重排。
  - `prereqRows(root)`：新布局 `[...PREREQS, ...HSVC_PREREQS]`，旧布局 `PREREQS`。
  - `missingPrereqs(root)`：返回当前布局下 `<root>/Applio/<mapPrereqRel(rel, layout)>` 不存在或 0 字节的清单行（元素形状不变）。
  - `sourceUrls` 由本模块导出（行为不变）；`prereqCompatNote(dir)`：优先读 `rvc/lib/tools/prerequisites_download.py`，没有则读 `backend/lib/tools/prerequisites_download.py`；只把清单里真正列出的远端目录（`("predictors/", [` 这类）与 `PREREQS`/`HSVC_PREREQS` 的 `hfRel` 前缀比较，缺的才算「新版预检清单新增 N 项」。
- `lib/engines/applio.mjs`：再导出 `PREREQS`/`HSVC_PREREQS`/`sourceUrls`/`prereqLayout`/`mapPrereqRel`/`prereqUrls`/`prereqRows`/`missingPrereqs`（导出形状不变）；`ensureUiPrereqs` 按 `prereqLayout` 映射 dest 与 `prereqUrls(hfRel, repo, mode)`；安装第 5 步 `prereqs` 遍历 `prereqRows(root)`，dest = 映射后路径、URL 走 `prereqUrls`、进度分母为行数；`probe(root)` 的 `rmvpe`/`contentvec` 按布局取路径；`checkApplioCompat` 改调 `prereqCompatNote`；`UPDATE_USER_DATA` 增加 `models`（保留 3.7.2+ 用户权重）。
- `lib/train.mjs`：`preflight` 的 `rmvpe`/`contentvec`/`pretrainedG`/`pretrainedD` 用 `prereqLayout(rootDir)` + `mapPrereqRel` 取路径（从 `./engines/applio.mjs` 导入）。
- 测试：新增 `test/ui-s25.mjs`（T1–T11 离线 mock）；既有测试零修改。

## S26 追加（2026-12-29）

- `lib/applio-prereqs.mjs`：`HSVC_PREREQS` 追加 spin-v2 embedder 两项（放在最前）：`['rvc/models/embedders/spin-v2/pytorch_model.bin','embedders/spin-v2/pytorch_model.bin','9a9ac0be326057b17607a988be497793817f8274e987cf691a1b61192510f823']`、`['rvc/models/embedders/spin-v2/config.json','embedders/spin-v2/config.json','8d3fbf68edffae2afafaa9083002fdb53a8ccc5fe1c0b6af5f0db1bd9f7fad61']`；HSVC_PREREQS 共 8 项；新布局 `prereqRows` 25(win)/23(非 win) 项；映射沿用 `rvc/models/embedders/`→`models/embedders/`。原因：`core.py` HSVC prepare 默认 `embedder_model='spin-v2'`，本地 `models/embedders/spin-v2/pytorch_model.bin` 不存在时 hsvc `load_embedder` 直连 huggingface.co 下载超时。
- `lib/engines/applio.mjs`：
  - `openApplioUi` 的 spawn env 改为 `{ ...env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '0' }`（原为 `PYTHONUTF8: '1'`）：UTF-8 模式下 `locale.getpreferredencoding()` 返回 `utf-8`，Applio 开 `realtime.asio_enabled`（`SD_ENABLE_ASIO=1`）时 sounddevice 解码 ASIO 设备名（GBK）失败 → 「An error occurred while querying the audio device」且实时页设备列表为空；显式 `'0'` 可覆盖父进程可能存在的 `PYTHONUTF8=1`。
  - 新增命名导出 `openInBrowser(url, opts = {})`：只接受 `http(s)`（拒绝空白/引号/`&`/`|`/`<`/`>`/`^`），win32 `cmd.exe ['/d','/c','start','',url]`、darwin `open [url]`、其它 `xdg-open [url]`，`{ windowsHide: true, detached: true, stdio: 'ignore' }` 并 `unref()`；异常吞掉返回 `false`；`opts.spawn` / `opts.platform` 可注入。
- `actions-v5.mjs` `{ ui: true }`：新增 `payload.openBrowser === true` 时，在界面就绪（含「已在运行」直返分支）调用 `deps.openUrl || openInBrowser`；启动中复用分支会先写 `ui.json.pendingOpenBrowser: true`，原启动完成时读取并补开一次；`ui.json` 记 `opened`；不带 `openBrowser` 时行为不变。
- `page.html`：`doOpenUi` 仍先 `window.open('', '_blank')` 预占窗口，但 `const serverOpened = !win`，`action('install', { ui: true, prefetch: true, openBrowser: serverOpened })`；`startUiPoll`/`renderUi` 上下文带 `serverOpened`，ready 文案为「Applio 界面已启动，已在默认浏览器打开：<url>」。
- 测试：新增 `test/ui-s26.mjs`（T1–T10 离线 mock）；`test/applio-ui.mjs` T5 与 `test/ui-s13.mjs` T? 的 `PYTHONUTF8` 断言改为 `'0'`；`test/ui-s25.mjs` 计数同步（HSVC_PREREQS 8、新布局 25/23、T6 失败点前已补 PREREQS+spin-v2）。


## S27 追加（2026-12-29）

- `lib/engines/applio.mjs`：
  - `resolveUiSpawnCmd(cmd, platform)` 保留导出但不再做 `python.exe → pythonw.exe` 替换（原样返回 `String(cmd)`）。原因：`pythonw` 无控制台，且其子进程 `sys.stdout/stderr = None`（Applio `TerminalCapture` 重定向后的句柄不可继承）→ `hsvc.cli train` 的 `tqdm` 抛 `AttributeError` 静默退出、训练报错不可见。
  - `defaultSpawnDetached(cmd, args, o)`：`spawn(realCmd, args, { cwd: o.cwd, env: o.env, detached: true, windowsHide: false, stdio: 'ignore' })` + `unref()`；不再用 `openSync(o.logFile)` 把子进程 stdout 重定向到 `applio-ui.log`（`o.logFile` 仍由 `openApplioUi` 透传但默认实现忽略）。win32 下 `python.exe` + `detached:true` + `windowsHide:false` + `stdio:'ignore'` 会创建可见控制台窗口（子进程 `isatty()=True`、`GetConsoleWindow` 可见）。
  - `openApplioUi` 启动进度文案：`正在启动 Applio 界面（控制台窗口）…`（原「（pythonw）」）。
- 测试：新增 `test/ui-s27.mjs`（T1–T5）；`test/applio-ui.mjs` T4 改为断言「不换 pythonw + windowsHide:false + stdio:'ignore'」；`test/ui-s19.mjs` T3 改为断言新 spawn 选项与「（控制台窗口）」文案。


## S28 追加（2026-12-29）

- `lib/engines/applio.mjs` `defaultSpawnDetached`：win32 改为 `spawn('cmd.exe', ['/d','/c','start','','/wait', realCmd, ...args], { cwd, env, detached:true, windowsHide:false, stdio:'ignore' })`（非 win32 仍直接 spawn）；`child.pid` 为 cmd 的 pid（`/wait` 期间一直存活，退出事件 = python 退出）。原因：直接 spawn python.exe 时 `stdio:'ignore'` 把子进程 stdio 绑到 NUL → 控制台窗口空白（`GetConsoleMode(stdout)=0`）；经 `start` 创建真实控制台后 `GetConsoleMode(stdout)=1`，TerminalCapture 的 `WriteConsoleW` 回显与训练子进程输出可见。
- 测试：`test/ui-s27.mjs` T1/T3、`test/applio-ui.mjs` T4 追加 cmd start 断言；其余既有测试零修改。

## S29 追加（2026-12-29）

- `page.html`：`action()` 校验改为 `if (!plain(out.data) && !Array.isArray(out.data)) throw ...`（允许动作返回数组，`voices {op:'list'}` / `search` 不再误报「动作返回的数据格式异常」）。
- `lib/engines/applio.mjs` 新增命名导出 `discoverVoices(root)`：读 `<root>/Applio/logs/*` 下 `<目录名>.pth`（>1MB 且为文件），返回数组按 id 排序，元素 `{ id, engine:'rvc', backend:'applio', pth, index, hasIndex, imported, size, mtime }`；`imported` = `<root>/models/<id>.pth` 存在；`logs` 不存在返回 `[]`。
- `actions-v5.mjs` `voices` 动作新增分支（`wrap` 内）：`op:'discover'` → 非 applio 引擎返回 `[]`，否则 `discoverVoices(envRootOf(c))`（数组）；`op:'import-discovered'`（`{ ids: string[] }`）→ 校验 ids 非空、当前引擎 applio、id 必须在发现列表中；目标 `<envRoot>/models/<id>.pth`（+ 可选 `<id>.index`）用 `copyAtomic`（临时文件 + rename）复制；已存在跳过；返回 `{ ok:true, added:[id], message }`。新增顶层 `copyAtomic(src, dest)`。
- `page.html` 音色页：新增 `<details id="discoveredBox" hidden><summary>Applio 训练产物（<span id="discoveredCount">0</span>）</summary>…<ul id="discoveredList"></ul><button id="btn-import-all-discovered" data-role="import-all-discovered">全部导入</button></details>`；JS 新增 `discoveredRows`、`renderDiscovered(list)`、`doDiscovered()`、`importDiscovered(ids)`；`showTab` 进入 `voices` 与 `doVoices()` 成功后调 `doDiscovered()`；`#btn-import-all-discovered` 导入所有未导入项。
- 测试：新增 `test/ui-s29.mjs`（T1–T6 离线 mock）。

## S30 追加（2026-12-29）

- 引擎 `rvc-applio` 改名 `applio`：`lib/engines/applio.mjs`（原 `rvc-applio.mjs` 重命名），默认导出 `id: 'applio'`、`engine: 'rvc'`，`voices()` 返回 `backend: 'applio'`；`lib/applio-discovered.mjs` 的 `discoverVoices` 返回 `backend: 'applio'`。
- 删除 `lib/engines/rvc-webui.mjs`、`lib/engines/svc-ddsp.mjs`、`lib/engines/sovits.mjs`、`lib/train.mjs`、`test/train.mjs`。
- `lib/pipeline.mjs`：`pickEngine(c)` 只剩云端 / Applio（`c.engine === 'cloud'` → cloud，其余 → applio）；`voiceDirOf(eng, root, fallback)` 仅 `applio` → `<root>/models`，其余回退 `fallback.rvcVoicesDir`；`engines` 默认 `{ 'applio': applio }` + cloud；`convertVoice` 的 `engine` 只接受 `rvc` / `cloud`；删除 RVC-WebUI 索引迁移与 `indexDirOf`。
- `actions-v5.mjs`：`engines = { 'applio': applio, cloud, ...deps.engines }`；`engineOf(c)` = cloud 或 applio；`voicesOf()` 遍历 `[applio, cloud]`；删除 `createTrainer` 与 `train-preflight/train-start/train-poll/train-cancel` 分支、`status({bootstrap})` 不再返回 `train`；分步安装仅 Applio（云端直接返回「云端引擎不需要本地安装」）。
- `server.mjs`：`song_cover` 与 `voice_convert` 的 `engine` enum 改为 `['rvc', 'cloud']`。
- `plugin.json`：`description` / `tags` 去掉 SVC/RVC 字样；`engine.options` 改为 `["rvc","cloud"]`；`rvcBackend.options` 改为 `["applio"]`；23 键与 9 actions 保留。
- 测试：`engines.mjs` 只测 Applio（T9 断言引擎目录只剩 `applio.mjs` / `cloud.mjs`）；`contract.mjs` T5 引擎表只留 applio；`cloud.mjs` T1 断言 engine options `['rvc','cloud']` / rvcBackend `['applio']`、T8 断言 bootstrap 无 `train`；`align.mjs` T2 改测 `engine=rvc`；`model-guide.mjs` T5–T7 改为只测 Applio；`ui-s13.mjs` 非 applio 拒绝改用云端引擎。

## S31 追加（2026-12-29）

- `page.html` 单页化：删除 `<nav class="tabs">` 与 `data-panel` 分区隐藏，5 张 `<section class="card">` 顺序展示（`#engineTitle` 翻唱 / `#voicesTitle` 音色 / `#soundTitle` 声音 / `#sourceTitle` 网易云 / `#testTitle` 试唱）；`showTab()` 保留为空实现（兼容既有调用）。
- 删除 `#trainCard`、`#manualGuide`、`#btn-copy-sources`、`SOURCES_TEXT`、`SOURCES_TEXT` 复制绑定；训练入口移到 `#applioUiBox`（`<details>` 折叠在翻唱卡内，含 `#btn-open-ui` / `#btn-copy-ui` / `#btn-stop-ui` / `#uiMsg` / `#uiLogTail`）。
- 删除 SVC/WebUI/DDSP/so-vits 相关页面内容：`cfg-engine` 选项只留 `rvc`（Applio 本地）/`cloud`（云端）；`row-svcBackend`、`engineCardSvc`、`row-svcVoice` 删除；`engine-preset` 选项只留 `applio` / `cloud`；`cfg-rvcBackend` 只留 `applio`；`voice-file` accept 改为 `.pth,.index,.zip`；`VOICE_IMPORT` 只留 `applio` / `cloud`；`ENGINE_DESC` 只留 `rvc` / `cloud`；`VOICE_GROUPS`/`voiceGroupOf`/`renderVoices` 只保留 `rvc` 组。
- JS：删除 `engineIsSvc()`、`trainHint`/`trainEngineHint` 引用、`panel-tab` 绑定、`cfg-svcBackend` 监听；`engineModeKey()` 仅返回 `cloud` 或 `applio`；`syncEngineUi()`/`trainEngineOk()`/`syncTrainUi()` 按单页精简；`doOpenUi` 非 Applio 文案改为「只有 Applio 本地引擎支持打开界面；云端引擎请到对应平台训练。」；`boot()` 直接调 `void doDiscovered();`。
- `modelGuide` 精简为 Applio 版（训练走 Applio 界面 + S29 自动发现、Hugging Face RVC 搜索 + GitHub Applio 仓库、`<环境根>/models/`、合规红线）。
- 测试更新：`panel` T1/T6、`ui-s10` T2–T4、`ui-s13` T8、`ui-s17` T3、`ui-s20` T9、`ui-s22` T9、`ui-s29` T4、`model-guide` T1–T4、`install-log` T9、`cloud` T10、`applio-ui` T9 改为单页精简断言。

## S32 追加（2026-12-29）

- 新模块 `lib/studio-errors.mjs`：`cleanDetail(msg, max=300)`（去盘符/UNC 路径、压空白、截断）；`explainError(msg)`（已知 7 类 + audio-separator ENOENT → 中文；未知返回 `cleanDetail(msg)`，不再返回「换声没有完成」）；`failureReason(error)`（已知返回中文短句，未知返回通用句）。`lib/engines/applio.mjs` 删除本地 `explainError`，改为从 `../studio-errors.mjs` 导入（`applio.explainError` 导出形状不变）。
- `lib/pipeline.mjs`：新增命名导出 `separatorExeOf(c, dir, env)` 并用于 `makeSeparator.separate` 的 `exe`（解析顺序：`cfg.separatorExe` → `env.SONG_COVER_SEPARATOR` → `process.env.SONG_COVER_SEPARATOR` → `<envRoot>/env/Scripts/audio-separator.exe`（win）/ `<envRoot>/env/bin/audio-separator` → `'audio-separator'`；`envRoot` 缺省 `join(dir,'env')`）。`makeRun` 包装 `setStage` 记录 `lastStage`；失败时 `pushHistory({ ..., ok:false, message: explain(e), stage: lastStage, detail: cleanDetail(raw) })`、`noticeFail(job, failureReason(e))`；成功时 `stage:'完成'`；新增 `writeJobLog(taskId, lines)` 追加写 `<dataDir>/logs/job-<taskId>.log`（完成行 / 失败三行：标题、阶段、原始错误）。
- `lib/audio.mjs`：`mixArgs` 双输入滤镜改为 `[0:a]volume=${vol}[v];[1:a]volume=${iv}[i];[v][i]amix=inputs=2:duration=longest,volume=2,alimiter=limit=0.95`（兼容旧版 FFmpeg 无 `normalize` 选项）。
- `page.html`：`renderHistory` 失败行显示 `[stage] message · detail 摘要`。
- 测试：新增 `test/ui-s32.mjs`（T1–T6 离线 mock + 回归锁）；`test/audio-layer.mjs` 同步 mixArgs 断言。

## S33 追加（2026-12-29）

- 新模块 `lib/pth-meta.mjs`：`readZipEntry(file, match)`（读 zip 中央目录，支持 store/deflate）、`readPthMeta(file) -> { architecture: 'hsvc'|'rvc'|'', version: 'v1'|'v2'|'', embedderModel, embeddedIndex }`（解析 `archive/data.pkl` 的字符串键值；HSVC 判 `architecture in ('hsvc','harmonix')`，RVC 判 `version` 为 v1/v2 且有 `weight`；读不出返回空值不抛错）、`archOfFile(file)`。
- `lib/applio-discovered.mjs`：`discoverVoices(root)` 增加 RVC 训练导出识别（`logs/<名>/<名>_<epoch>e_<step>s.pth` 取 epoch/step 最大且 >1MB 的一个；主模型 `<名>/<名>.pth` 优先；`G_*`/`D_*` 不匹配），返回值新增 `architecture`。
- `lib/engines/applio.mjs`：`voices(root)` 每项新增 `architecture`（`archOfFile(pth)`）；`convert()` 读 `readPthMeta(pth)`：`--f0-method auto`；`--index-rate` = HSVC `0.3` / 其余 `0.5`（有外部 index 或 `embeddedIndex` 时，否则 `0`）；`embedderModel` 属于 `contentvec/spin/spin-v2/chinese-hubert-base/japanese-hubert-base/korean-hubert-base` 时追加 `--embedder-model <值>`。
- `actions-v5.mjs` `voicesOf()` 与 `lib/pipeline.mjs` `status().voices` 每项新增 `architecture: v.architecture || ''`。
- `lib/pipeline.mjs`：`cutSong` 截取参数改为 `['-y','-hide_banner','-loglevel','error','-ss',start,'-t',length,'-i',file,'-ar','44100',part]`（保留声道）；`cacheKey` 版本前缀 `'v1'` → `'v2'`。
- `page.html`：恢复 6 标签页 / `#trainCard` / `#manualGuide` / `#btn-copy-sources` / `SOURCES_TEXT`（去 SVC/WebUI/DDSP/so-vits 内容）；新增 `archLabel(v)`，`fillVoiceSelect` 文案 `archLabel(v) + ' · ' + v.id`，`VOICE_GROUPS = { hsvc:'HSVC 音色', rvc:'RVC 音色', other:'其他音色（未识别架构）' }`，`voiceGroupOf` 按 `architecture` 分组，`renderDiscovered` 列表项加 `archLabel(v)` 前缀。
- 测试：新增 `test/ui-s33.mjs`（T1–T7）；`engines.mjs` T6 `--f0-method auto`；`cloud.mjs` T10、`ui-s13.mjs` T8 关键词改 HSVC/RVC 并断言无 SVC 文案；`model-guide.mjs` T1–T4 改为 Applio 版；`ui-s10.mjs` T3/T4 改为 RVC/云端两项与 accept `.pth,.index,.zip,.ckpt,.onnx,.yaml,.yml`；`ui-s22.mjs` T9 去掉 `svcBackendSel` 监听断言。

## S34 追加（2026-12-29）

- `plugin.json`：`config` 末尾新增 `ownerOnly: { type: 'boolean', label: '限制点歌权限', default: true, hint: '翻唱需要助手及以上；开启后仅限主人、管理员或单独授权的用户。' }`（config 共 24 键）；`ui.commands[0]` 改为 `{ name: 'sing', aliases: ['点歌','唱','翻唱'], desc: '点歌：/sing 歌名 [±变调] [开始=秒 时长=秒]', action: 'test' }`（去掉静态 `ownerOnly: true`）。
- 新模块 `lib/sing-perm.mjs`：`singAllowed({ ownerOnly, who }) -> { ok, reply? }`；常量 `SING_DENY_OWNER_ONLY` / `SING_DENY_LEVEL` / `SING_DENY_UNKNOWN`；规则：`who.ok !== true` 或 `level` 非 ≥0 有限数 → 拒绝（UNKNOWN）；`level ≤ 1` 放行；`ownerOnly` 为真且 `level > 1` → 拒绝（OWNER_ONLY）；否则 `level ≤ 3` 放行、`> 3` 拒绝（LEVEL）。
- 新模块 `lib/sender-role.mjs`：`resolveSender({ apiUrl, token, msg, fetchImpl, timeoutMs })`：从 `msg.sender.openid|id` 与 `msg.chat` 取参数，`POST ${base}/roost.call`，body `{ method: 'roles.resolve', params }`，返回 `{ ok, bucket, level, role, why? }`；缺凭据/无发送者/非 200/无 data/异常一律 `ok:false`。
- `lib/sing-perm.mjs` 另导出 `gateSing({ ownerOnly, apiUrl, token, msg, fetchImpl, log })`：`resolveSender` → `singAllowed`，查询失败写日志并按 fail-closed 拒绝。
- `actions-v5.mjs`：新增 `queueSing(parsed, chatId)` 整理入队回复；`runSingCommand` 在 `chatIdFromMsg` 校验后调 `gateSing`，拒绝直接返回 `{ reply }` 不入队。
- `page.html`：`声音` 标签页改为 aurabot 风格（`.switch-row` 开关、`input[type=range]` 滑杆 + `<output id="out-<key>">` 读数、`RANGE_FMT`/`syncRangeOutput`/`syncRangeOutputs`、`fillDefaultVoiceSelect`、`cfg-rvcVoice` 由文本框改为下拉、`cfg-clipStart` 选项文案「副歌附近 / 从头开始」并补说明、新增 `cfg-ownerOnly` 开关）；`readCfgValue` 支持 `range`；`writeCfgValue` 为 `select` 缺项补临时 option；`renderVoices` 同步刷新默认音色下拉。
- 测试：新增 `test/ui-s34.mjs`（T1–T6）；`commands.mjs` T1 清单断言改（命令无静态 ownerOnly、别名含翻唱、config.ownerOnly 默认 true）与 T4 增补等级矩阵（owner 放行 / helper 拒 / ownerOnly=false 放行 helper、拒 member / 查档位失败拒）；config 键断言 23→24 的测试：`applio-ui`、`cloud`、`feedback`、`model-guide`、`ui-s10`、`ui-s13`、`ui-s19`、`ui-s20`。

## S35 追加（2026-12-30）

- 新模块 `lib/progress.mjs`：`stageProgress(stage)`（阶段权重：排队 0 / 下载歌曲 5 / 截取要唱的那一段 12 / 换一版重下 12 / 分离人声和伴奏 20 / 听原唱定变调 55 / 换成她的声音 62 / 混音 90 / 淡入淡出 94 / 命中缓存 96 / 编码语音条 97 / 发送 99 / 完成 100；未知 0）、`progressOf(current, nowMs)`（返回 `{ ...current, stage, progress, queuePos: 0, elapsedMs, stageElapsedMs }`；`current` 为空返回 null）、`queueWithPos(queue)`（每项加 `pos` 1 起）。
- `lib/queue.mjs`：`current` 新增 `stageStartedAt`（入队与每次 `setStage` 刷新并落盘）；`snapshot().queue` 项改为 `{ taskId, query, chatId, pos }`。
- `lib/pipeline.mjs`：新增模块级 `OVERRIDE_SPECS`（按次覆盖校验表）、`overridesOf(input)`、`requestOverrides(input, c)`（返回 `{ error?, overrides, maxSec }`）、`rememberJob(job, voice, pitch)`；`createPipeline` 内新增 `cfgForJob(job)`（`{ ...cfg(), ...job.overrides }`，不改全局配置）与 `queueView(st)`（本进程 `st.current` 优先，否则读 `jobs/state.json`；`current = progressOf(cur, now())`、`queue = queueWithPos(queue)`），`status()` 与 `cloudStatus()` 返回体改为 `...queueView(st)`；`produceOnce` 改用 `cfgForJob(job)` 并 `rememberJob`（自动定调后更新 `job.pitchUsed`）；`finishFailure` 历史行新增 `voice`/`pitch`/`cached:false`；`cacheKey` 前缀 `v3` 并加入 `String(c.vocalVolume ?? 1)`、`String(c.instVolume ?? 0.8)`；`request(input)` 先 `requestOverrides(input, c)`（非法返回 `点歌参数不对：…`），`validateSongClip` 上限用 `extra.maxSec`，job 新增 `overrides: extra.overrides`。
- 新模块 `lib/wait-status.mjs`：`statusFor(pipeline, args)`（taskId → `task` 状态视图；waitSec 轮询 250ms，有 taskId 等 `history` 出现该 taskId，否则等 `current.stage`/`taskId` 变化或结束）、`waitForTask(pipeline, taskId, waitSec)`（返回 `{ done, result? }`）、`coverResult(pipeline, out, args)`（`song_cover` 在 `waitSec>0` 时附带 `done`/`result`）、`statusTool(pipeline, params)`。
- `server.mjs`：`song_cover` schema 新增 `selfVoice`/`maxVoiceSec`/`clipStart`/`vocalVolume`/`instVolume`/`waitSec`，并把前五项透传 `pipeline.request`；`song_status` schema 新增 `taskId`/`waitSec`；handler 改调 `lib/wait-status.mjs` 的 `statusTool` / `coverResult`。
- `actions-v5.mjs`：`status` 动作优先用 `pipeline.status()` 的 `current`/`queue`（已带进度并含落盘回退），仅缺失时再读 `state.json`。
- 测试：新增 `test/ui-s35.mjs`（T1–T7）；`test/ui-s33.mjs` T4 缓存键断言改 `v3`。

## S36 追加（2026-12-30）

- `lib/queue.mjs`：导出 `pidAlive(pid)`、`snapshotStale(snap, { now, isAlive, maxAgeMs })`、`readQueueState(stateFile, opts)`；`snapshot()` 增加 `pid`、`updatedAt`；无 pid 旧快照超 2 小时判残留。
- `lib/pipeline.mjs`：`queueView` 改用 `readQueueState`（支持 `deps.isAlive` 注入）。
- `actions-v5.mjs`：`diskState` 改用 `readQueueState`（`status` / `job` 忽略残留状态）。
- `lib/config.mjs`：新增 `sharedDepsDir(env, root)`（`ROOST_DEPS_DIR` 优先，否则 `<launcherDir>/deps`）。
- `server.mjs`：`getPipeline()` 传入 `env = { ...process.env, ROOST_DEPS_DIR: sharedDepsDir(process.env) }`，`currentConfig({ env })` 与 `dataDir(env)` 共用。
- 测试：新增 `test/ui-s36.mjs`（T1–T5）；`test/contract.mjs` 的 `rpcSession` 注入临时沙箱数据目录；`test/pipeline.mjs` T11 状态夹具补 `pid`/`updatedAt`。

## S37 发布（2026-12-30）

- `plugin.json`：`version` 由 `0.1.0` 定为 `0.9.0`（首个公开版本），其余字段不变；`index.json` 重建后 song-cover 条目版本 `0.9.0`，展示文案/标签取当前清单（Applio + 云端），`category` 仍 `媒体与内容`。
- 测试：`cloud` / `commands` / `feedback` / `model-guide` / `ui-s10` / `ui-s13` 的版本断言由 `0.1.0` 改为 `0.9.0`（其余断言不变）。

## S38 追加（2026-12-30）

- `lib/ai-status.mjs`（新）：`aiStatus(st) -> { ready, enabled, engine, missing, message }`、`statusTool(pipeline)`；替代已删除的 `lib/wait-status.mjs`（`statusFor`/`waitForTask`/`coverResult` 全部移除）。
- `server.mjs`：`song_cover` schema 去掉 `voice`/`waitSec`；`song_status` schema 为空对象（无 `taskId`/`waitSec`）；`voice_convert` 去掉 `voice`；handler 不再传 `voice`/`waitSec`，`song_status` 直接返回 `statusTool(pipeline)`。
- `lib/pipeline.mjs`：`noticeFail` 固定短句不再调 `llm.text`；`makeNotice` 复用 `normalizeTarget` 并检查 `/v1/send` 响应（失败写日志）；`finishSuccess`/`finishFailure`/dryRun 历史行补 `chatId`，任务日志补「来源会话」；缓存 meta 补 `title`/`chatId`/`durationSec`；新增 `listArtifacts()`、`deleteArtifact(name)`（校验 basename + `.silk`，删除 silk/meta/对应 jobs 快照）、`clearArtifacts()`（返回 `{ ok, removed, freedBytes }`）。
- `actions-v5.mjs`：`job` 动作新增 `op: 'overview'`（`{ current(带 progress), queue, history, artifacts }`）、`'artifacts'`、`'delete-artifact'`、`'clear-artifacts'`；默认 `job` 语义不变。
- `page.html`：新增第 7 标签页 `tab-tasks` / `data-panel="tasks"`（当前任务进度、历史任务含来源会话、产物管理：重发/删除/清空）；`ROLES` 新增 `tasks-refresh`、`artifacts-clear`；`TAB_KEYS` 加 `tasks`，切页调用 `loadTasks()`。
- 测试：新增 `test/ui-s38.mjs`（T1–T4）；`test/feedback.mjs` T9–T11 改固定短句与 `/v1/send` 归一化；`test/ui-s35.mjs` T4/T5/T6 同步；`test/ui-s36.mjs` T4 改用最小就绪视图断言；`test/ui-s13.mjs` T8 标签页列表加 `tasks`。
- 宿主：`dsh-roost/ts-src/host.ts` 的 `sceneText` 增加 `chatIdHint(isGroup, fullId)`（群聊 `group:<群 openid>` / 私聊 `<用户 openid>`）。

## S39 追加（2026-12-30）

- `plugin.json`：`version` 由 `0.9.0` 升为 `0.9.1`；测试版本断言（`cloud` / `commands` / `feedback` / `model-guide` / `ui-s10` / `ui-s13`）同步为 `0.9.1`；`index.json` 重建收录 0.9.1。
- 任务与产物页修复：`.tablewrap`（`overflow-x:auto` + `table-layout:fixed` + `min-width:680px`）+ 两张表 `colgroup` 定宽 + 单元格 `overflow-wrap:anywhere` + 操作列 `nowrap`；新增 `#btn-history-clear`（`data-role="history-clear"`）与历史行「删除」按钮（`doHistoryDelete` / `doHistoryClear`）。
- `lib/pipeline.mjs`：`pushHistory` 改为先读磁盘最新 `history.json` 再写入；新增导出 `deleteHistory(taskId) -> { ok, removed, message }`、`clearHistory() -> { ok, removed, message }`。
- `actions-v5.mjs`：`job` 动作新增 `op: 'delete-history'`（`taskId`）与 `op: 'clear-history'`。
- 测试：`test/ui-s38.mjs` 追加 T5（历史删除/清空，pipeline + actions）与 T5b（页面表格布局与删除按钮静态断言）。

## S40 追加（2026-12-31）

- `lib/delivery.mjs`：`sendVoice({ file, scene, target, msgId?, receivedAt?, eventId?, passive? })`，请求体按需带 `msgId` / `receivedAt` / `eventId` / `passive`。
- `lib/pipeline.mjs`：`request` 的 job 记 `msgId` / `receivedAt`；`makeRun` 在 `produce` 后、`sendVoice` 前写 `jobs/<taskId>.json`；发送参数优先 `{ msgId, receivedAt }`，否则 `{ passive: true }`；`resend` 与失败提示 `makeNotice` 的 `/v1/send` 带 `passive: true`。
- 新模块 `lib/sing-queue.mjs`：`passiveFromMsg(msg)` 取 `msgId` / `receivedAt`，`queueSing(pipeline, parsed, chatId, msg)` 入队并整理回复；`actions-v5.mjs` 改为导入调用（从 `createActions` 抽出，降低其复杂度）。
- 宿主 `dsh-roost/ts-src/ext-api-hooks.ts`：新增导出 `PASSIVE_WINDOW_MS`、`resolvePassiveReply({ body, ledger, chatId, now })`；`/v1/send` 被动时跳过群 `group_push` 检查并把 `msgId` / `receivedAt` 传入 `ch.send` / `ch.sendVoice` / `outActions`。
- 测试：新增 `test/ui-s40.mjs`（T1–T4）。

## S41 追加（2026-12-31）

- `plugin.json`：config 新增 `indexRate`（number 0，0–1）、`protect`（number 0.33，0–0.5）、`f0Autotune`（boolean false）、`mixClean`（boolean true）；共 28 键。
- `lib/applio-infer.mjs`：`inferParams(pthPath, idx, cfg)` 增加 `protect`（夹紧 0–0.5）与 `f0Autotune`，`indexRate` 配置 >0 时覆盖自动值（夹紧 ≤1）；`inferArgs` 支持 `protect` 与 `--f0-autotune`。
- `lib/engines/applio.mjs`：`convert` 接收 `cfg` 并传给 `inferParams/inferArgs`。
- `lib/audio.mjs`：`mixArgs({ ..., clean })` 开启时人声链 `highpass=f=60,volume=${vol}`。
- `lib/pipeline.mjs`：`mixArgs` 传 `clean: c.mixClean !== false`；`cacheKey` 前缀 `v4` 并纳入 4 个质量参数。
- `page.html`：声音页高级区新增 `cfg-indexRate` / `cfg-protect` / `cfg-f0Autotune` / `cfg-mixClean`。
- 测试：新增 `test/ui-s41.mjs`（T1–T4）；配置键计数/列表断言更新为 28 键；`ui-s33` 缓存版本断言改 v4。

## S42 追加（2026-12-31）

- `page.html`：高级区 `cfg-indexRate` / `cfg-protect` 补 `value="0"` / `value="0.33"`，`cfg-f0Autotune` 默认不勾，`cfg-mixClean` 默认 `checked`；4 项各补 `<p class="hint">` 说明；两个复选框改用 `<label class="check">` 包裹。
- `page.html`：新增 `cfgFallback(el)`（checkbox 读 `defaultChecked`、range 保留 `el.value`、其余读 `defaultValue`），`loadConfig` 缺键回退由 `el.value` 改为 `cfgFallback(el)`。
- 测试：`test/ui-s41.mjs` T4 追加初始值、说明文案与回退逻辑断言。

## 0.9.2 发布（2026-12-31）

- `plugin.json`：`version` 由 `0.9.1` 升为 `0.9.2`；测试版本断言（`cloud` / `commands` / `feedback` / `model-guide` / `ui-s10` / `ui-s13`）同步为 `0.9.2`；`index.json` 重建收录 0.9.2。
