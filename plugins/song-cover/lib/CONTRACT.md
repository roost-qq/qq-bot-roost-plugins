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
