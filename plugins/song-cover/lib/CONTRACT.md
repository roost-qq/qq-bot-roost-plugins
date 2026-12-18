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
  id: 'rvc-applio' | 'rvc-webui' | 'svc-ddsp' | 'sovits',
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

已放置的桩：`rvc-applio` / `rvc-webui`（engine `rvc`）、`svc-ddsp` / `sovits`（engine `svc`），方法体抛 `S04 实现中`，`installSteps: []`。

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
| `lib/engines/{rvc-applio,rvc-webui,svc-ddsp,sovits}.mjs` | 桩 | `S04 实现中` |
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
- `lib/engines/rvc-applio.mjs`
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
  - 恰 1 条：`{ name: "sing", aliases: ["点歌", "唱"], desc: "点歌：/sing 歌名 [±变调] [开始=秒 时长=秒]", action: "test", ownerOnly: true }`。
  - `action` 复用既有 `test`；`ownerOnly: true` 由框架按 `cfg.owners` 判；触发时宿主调 `runInProcessAction({ action: "test", payload: { command: { name, args, content }, msg } })`，**只读 `run.result?.reply`**。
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
- `lib/engines/rvc-applio.mjs`：安装第 4 步用 `resolveFfmpeg(opts?.env || process.env)`，可用时日志写 `ffmpeg 可用（宿主功能包 / 系统 PATH / 自定义路径）`。
- `actions-v5.mjs`：`createPipeline({ ...(deps.pipelineDeps || {}), getConfig, dir, log, env, apiUrl, token })` 把 inprocess 的 `env` 传入（供 `ROOST_DEPS_DIR` 解析，放在 `pipelineDeps` 展开之后）；`install` 动作调用 `engine.install(..., { separatorModelsDir, env })` 把 `env` 传进 opts 第 4 参。扩展只读 `ROOST_DEPS_DIR`，绝不写入。

## S11 追加（2026-12-19）

> 以下为 S11 新增的「音色模型获取指引 / 引擎预设 / 音色目录一致性修复」约定，既有段落与签名文字不变（只增不改）。

- `lib/pipeline.mjs` 内部新增 `voiceDirOf(eng, root)` / `indexDirOf(eng, root)`（与四个引擎适配器 `voices(root)` 读取目录完全一致）：
  - `rvc-applio` → `<root>/models`；`rvc-webui` → `<root>/webui/assets/weights`（索引目录 `indexDirOf` = `<root>/webui/assets/indices`）；`svc-ddsp` → `<root>/ddsp/voices`；`sovits` → `<root>/sovits/logs/44k`；未知引擎回退 `eng.engine === 'svc' ? p.svcVoicesDir : p.rvcVoicesDir`。
  - `root = rootOf(c) = c.envRoot || <dataDir>/env`；`pathsOf` 的 `rvcVoicesDir` / `svcVoicesDir` 字段保留不动（不再用于音色落位/删除）。
- `pipeline.importModels(filename, buf)`：
  - 分离模型分支（`.ckpt/.onnx/.yaml` → `<dataDir>/separator-models`）不变；`.yml` 仍走引擎导入。
  - 音色分支改为 `ensureDir(voiceDirOf(eng, root))` 后 `eng.importVoice(targetDir, name, buf)`；返回值形状 `{ ok, added, message }` 不变。
  - `eng.id === 'rvc-webui'` 且导入成功时，把 `weights` 里写入的 `*.index` 移到 `webui/assets/indices/`（`renameSync`，失败写 log 不改变 `ok`），使 `rvc-webui.voices(root)` 的 `hasIndex` 为 true。
- `pipeline.deleteVoice(id, engId)`：
  - 第二参兼容后端 id（`rvc-applio`/`rvc-webui`/`svc-ddsp`/`sovits`）与旧口径 `'svc'|'rvc'`：先按 `Object.values(engines)` 的 `e.id === engId` 找，再按 `engId === 'svc' ? engines['svc-ddsp'] : engines['rvc-applio']`，`engId` 为空用 `pickEngine(c)`。
  - 删除 `voiceDirOf(eng, root)` 中 `f === safe || f.startsWith(safe + '.')` 的条目（普通文件直接删；DDSP-SVC 的 `<id>` 子目录递归清掉）；`rvc-webui` 同时清 `indexDirOf` 里匹配条目；`sovits` 的 `config.json` 不以 `G_` id 开头不会被误删。
  - 目录不存在或没有匹配条目返回 `{ ok:false, message:'没找到这个音色' }`，不抛错；成功返回 `{ ok:true, message }` 形状不变。
- `actions-v5.mjs` 的 `voices` 动作 `op === 'delete'`：先 `voicesOf().find((v) => v.id === id)` 找到该 id 对应项，把 `hit.backend` 作为第二参传给 `pipeline.deleteVoice`（找不到再传 `payload.engine`）；`import`/`list` 分支不变。
- 面板 `page.html`：
  - 引擎区新增 `<select id="engine-preset" data-role="engine-preset">`：选项 `rvc-applio`（RVC · Applio，一键安装，推荐）、`rvc-webui`（RVC · RVC-WebUI，手动部署）、`ddsp`（SVC · DDSP-SVC 6.3）、`sovits`（SVC · so-vits-svc，归档兼容）；选中同步 `#cfg-engine` 与 `#cfg-rvcBackend`/`#cfg-svcBackend` 并调 `syncEngineUi()`，只改草稿不写配置；`syncEngineUi()` 按当前引擎+后端反查同步预设值。
  - 音色区顶部新增 `<details id="modelGuide">`（`<summary>` 含「音色模型从哪来」）：不内置权重原因、自己训练（推荐，RVC Applio/RVC-WebUI、DDSP-SVC、so-vits-svc 已归档、6–8 GB 显存 / RTX 4060 8GB）、社区模型（Hugging Face `models?search=rvc|so-vits-svc|ddsp-svc` 与 GitHub 官方仓库 Applio/RVC-WebUI/DDSP-SVC/so-vits-svc，外链均 `target="_blank" rel="noopener noreferrer"` 并附纯文本 URL）、GPT-SoVITS 不能直接复用、合规红线（不得使用未经授权的声音）、各引擎格式与目录；底部 `<button id="btn-copy-sources" data-role="copy-sources">复制来源清单</button>` 用 `navigator.clipboard.writeText` 复制含 `huggingface.co`/`github.com`/`ddsp/voices`/`sovits/logs/44k`/`GPT-SoVITS`/`授权` 的纯文本清单。
  - 音色导入行上方新增 `<p id="voiceImportHint">`；`#voice-file` 静态 `accept` 保持并集 `.pth,.index,.pt,.yaml,.yml,.zip,.ckpt,.onnx`，`syncEngineUi()` 按当前引擎动态设置 `accept`、提示与 `#btn-import-voice.disabled`：RVC → `.pth,.index,.zip`；DDSP-SVC → `.pt,.yaml,.yml,.zip`；so-vits-svc → 提示手动放 `sovits/logs/44k/` 并禁用导入按钮。
  - 脚本 `ROLES` 新增 `engine-preset`、`copy-sources`；`#cfg-rvcBackend`/`#cfg-svcBackend` 的 `change` 也调用 `syncEngineUi()`。
