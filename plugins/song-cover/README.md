# 翻唱（song-cover）

点歌翻唱扩展：搜歌 → 截段 → 人声分离 → RVC / SVC 换声 → 混音编码成**语音条**发回会话。

- **聊天指令**：`/sing 歌名 [±变调] [开始=秒 时长=秒]`（别名 `/点歌`、`/唱`），群里或私聊都能用；只有主人能用（`ownerOnly`），由框架按 `owners` 判定。
- **面板**：五块页（引擎与就绪 / 音色 / 声音 / 音源 / 试唱与任务），可一键安装、检查环境、导入音色、搜索网易云、试唱、看进度与重发。
- **总开关**：面板「声音 → 开放点歌」关掉后，`/sing`、面板试唱与 MCP `song_cover` 都不再接单；查看状态等管理动作不受影响。
- **缓存与记忆**：成品语音条走缓存（保留最新 40 份）；无人声版本记进本机 `no-vocals.json`（上限 500 条），下次自动跳过。

## 安装与首次使用

1. 在扩展市场安装后，从左侧导航「翻唱」进入面板。
2. 首次使用点「一键安装」：会在本机准备 Python 环境、引擎源码与权重（约 8 GB 磁盘，另需预留显存）。环境根目录默认在数据目录下的 `env/`，可在配置 `envRoot` 改成别的绝对路径。
3. 搜歌需要登录网易云：在面板「音源」填入 `MUSIC_U` Cookie（`secret` 字段，只在本机保存、不回显，也不进清单默认值）。
4. 音色模型在面板「音色」导入（`.pth` / `.index` 等）；人声分离模型 `.ckpt` / `.onnx` / `.yaml` 会落到数据目录的 `separator-models/`。

## 聊天指令

```
/sing 歌名 [±变调] [开始=秒 时长=秒]
例：/sing 红日 李克勤 +12 开始=60 时长=30
```

- 别名：`/点歌`、`/唱`。
- 权限：`ownerOnly`，只有主人能用；非主人触发由框架挡下。
- 会话：群聊接到 `group:<群号>`，私聊接到发送者 openid；频道/私信（guild/dm）会话不支持，会回「目前只支持在群聊或私聊里点歌」。
- 参数：`±变调` 范围 `-24..+24`（半音），每项只写一次；`开始=`/`时长=` 是整数秒，放在歌名后面。
- 依赖：需要框架 ≥1.2.0 且宿主把扩展的 `ui.commands` 上报给框架；命令注册结果以宿主上报回执为准。
- 解析规则见 `lib/sing-command.mjs`（`parseSingCommand` / `chatIdFromMsg`）。

## 配置要点

- `enabled`：**开放点歌**（默认开）。关闭后 `/sing`、面板试唱、MCP 点歌统一回「点歌已关闭…」。
- `engine` / `rvcBackend` / `svcBackend`：选 RVC（Applio / RVC-WebUI）或 SVC（DDSP-SVC / so-vits-svc）。
- `separatorModel`：人声分离模型，默认 `model_bs_roformer_ep_317_sdr_12.9755.ckpt`。
- `pypiMirror`：依赖下载镜像（自动 / 国内 / 关闭镜像加速）。
- `timeoutMin`：单步制作超时分钟数（默认 20）。
- 其余制作参数（默认变调、自动变调、声线、最长秒数、截取位置、人声音量、伴奏音量、保留工作目录、网易云 Cookie）都在面板「声音」「音源」里改。

## 心情与失败提示

- **唱完歌调心情**：一首歌真实送达后（非试运行、非发送失败；缓存命中复唱也算），扩展会调宿主 `POST /v1/mood/nudge`（`mood:write`），让心情 `valence` 加 `0.2`（宿主心情范围 `-1..1`，单次上限 `±0.5`），`reason` 为 `唱完了「歌名」`（≤60 字）。宿主没配置、没授予权限或请求失败时只写本机日志，不影响出歌结果。
- **翻唱失败话术**：翻唱失败时的提示优先调宿主 `POST /v1/llm.text`（`agent:write`，单轮、不挂工具、30 秒超时），让模型把内部原因转成一句口语；拿回文本后经 `cleanFailLine` 清洗（去代码块、引号、昵称前缀；过滤报错、路径、链接、额度等泄露；`[沉默]` 或清洗为空即回退）。无凭据、宿主未配置、非 200、超时或清洗为空时，一律回退默认提示 `「歌名」：原因`，不静默也不报错。
- **限频**：同一会话 60 秒内只提示一次失败；限频判定在调用模型之前，不会重复消耗额度。
- **权限**：`scopes` 四项——`state:read`（读状态与试唱目标）、`message:write`（发语音与提示）、`mood:write`（唱完调心情）、`agent:write`（失败话术单轮文本生成）；宿主没授予或没配置时自动降级。

## 面板外观

头部「外观」下拉有两种模式，选择只存在本机浏览器（`localStorage` 键 `song-cover.appearance`，默认「跟随面板」）：

- **跟随面板**：使用宿主下发的 15 个 `--dsw-alias-*` 主题令牌与 `--accent`，收到 `roost:theme` 后自动生效并提示「正在跟随面板主题」；宿主没下发时回退自带配色。
- **自定义**：始终使用扩展自带配色，不受宿主内联变量影响。

## 合规与素材

- **只导入你有权使用的音色模型。** 「有权使用」包括：是你自己的声音、你已取得明确授权、或模型许可证允许你用于翻唱。
- **生成的音频不得用于冒充他人、诈骗或任何违法用途。** 因滥用产生的责任由使用者自负。
- 本扩展不随包分发任何模型权重、参考音频或第三方服务；下载与安装的组件各自遵循其许可证（见 `THIRD-PARTY.md`）。

## 目录

```
plugin.json              # 清单：scopes ['state:read','message:write','mood:write','agent:write']、config（含 enabled）、ui（nav/page/runtime/entry/actions/commands）
server.mjs               # stdio MCP：song_cover / song_status / voice_convert
actions-v5.mjs           # inprocess 面板动作（status/probe/install/voices/search/account/test/job/resend）+ /sing 命令分支
page.html                # 五块面板 + 外观两档 + 试唱目标下拉 + 开放点歌开关
lib/CONTRACT.md          # 接口契约（签名、数据目录、scene/target 规范化、S07/S08/S09 追加）
lib/sing-command.mjs     # /sing 参数解析 parseSingCommand、会话目标 chatIdFromMsg
lib/hoststate.mjs        # 宿主状态与接口：读 /v1/state 的 fetchTargets、调心情 nudgeMood、文本生成 llmText
lib/feedback.mjs         # 失败提示 prompt 与清洗 failPrompt / cleanFailLine
lib/config.mjs           # normalizeConfig / currentConfig / dataDir / launcherDir
lib/store.mjs            # 数据目录路径 + JSON 原子读写
lib/pipeline.mjs         # 流水线编排：搜歌/下载/截段/分离/定调/换声/混音/编码/回传/缓存 + enabled 门 + 唱完调心情 / 失败话术回退
lib/queue.mjs            # 串行队列（最多 5 首）与状态落盘
lib/delivery.mjs         # 语音条回传与 scene/target 规范化
lib/netease.mjs          # 网易云 weapi 搜歌/取链/登录检查
lib/audio.mjs            # ffmpeg 探测/读取/混音参数/SILK 编码
lib/pitch.mjs            # YIN 基频与自动变调
lib/segment.mjs          # 片段校验与截取窗口
lib/zip.mjs              # zip 读取
lib/downloader.mjs       # 断点续传下载（vendor/fetch_file.py）
lib/rank.mjs             # 挑歌排序（伴奏/纯音乐排后）
lib/envcheck.mjs         # ffmpeg/分离器/模型/目录检查
lib/engines/*.mjs        # rvc-applio / rvc-webui / svc-ddsp / sovits 四个引擎适配器
vendor/                  # fetch_file.py 与 silk-wasm（第三方，许可见 THIRD-PARTY.md）
test/contract.mjs        # 清单/握手/工具/动作契约测试
test/audio-layer.mjs     # 音源与音频层测试
test/engines.mjs         # 引擎适配器测试
test/pipeline.mjs        # 流水线/队列/回传测试
test/panel.mjs           # 面板结构与动作协议测试
test/align.mjs           # 对齐 aurabot v2 的 S07 测试
test/commands.mjs        # S08：/sing 指令、enabled 开关、试唱目标、外观与文档分类测试
test/feedback.mjs        # S09：心情与失败话术测试
```

## 许可

本扩展代码按 `LICENSE`（ISC）分发；第三方组件许可见 `THIRD-PARTY.md`。
