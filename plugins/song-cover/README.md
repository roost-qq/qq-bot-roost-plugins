# 翻唱（song-cover）

点歌翻唱扩展：搜歌 → 截段 → 人声分离 → RVC / SVC 换声 → 混音编码成**语音条**发回会话。

- **聊天指令**：`/sing 歌名 [±变调] [开始=秒 时长=秒]`（别名 `/点歌`、`/唱`），群里或私聊都能用；只有主人能用（`ownerOnly`），由框架按 `owners` 判定。
- **面板**：浅色卡片五块页（引擎与就绪 / 音色 / 声音 / 音源 / 试唱与任务），页首「刷新状态 / 检查环境 / 保存设置」，停用横幅，部件行「✓ 已就绪 / 待安装」；可一键安装、检查环境、导入音色、搜索网易云、试唱、看进度与重发。**界面只跟随宿主主题**（无外观切换），选 RVC 或 SVC 时自动显示对应的后端、默认音色与安装按钮。
- **双引擎**：RVC（Applio 支持面板一键安装；RVC-WebUI 手动部署）与 SVC（DDSP-SVC 6.3 用 `.pt + .yaml`、so-vits-svc 用 `G_*.pth + config.json`，均需自带模型）。
- **共享功能包 FFmpeg**：宿主「功能包」装好的 FFmpeg（`<dataDir>/deps`）通过 `ROOST_DEPS_DIR` 只读接入，面板显示来源；没装时回退系统 PATH 或显式路径。
- **总开关**：面板「声音 → 开放点歌」关掉后，`/sing`、面板试唱与 MCP `song_cover` 都不再接单；查看状态等管理动作不受影响。
- **缓存与记忆**：成品语音条走缓存（保留最新 40 份）；无人声版本记进本机 `no-vocals.json`（上限 500 条），下次自动跳过。

## 安装与首次使用

1. 在扩展市场安装后，从左侧导航「翻唱」进入面板。
2. 首次使用点「一键安装」：会在本机准备 Python 环境、引擎源码与权重（约 8 GB 磁盘，另需预留显存）。环境根目录默认在数据目录下的 `env/`，可在配置 `envRoot` 改成别的绝对路径。
3. 搜歌需要登录网易云：在面板「音源」填入 `MUSIC_U` Cookie（`secret` 字段，只在本机保存、不回显，也不进清单默认值）。
4. 音色模型在面板「音色」导入：RVC 用 `.pth`（可带 `.index`）或含它们的 zip；DDSP-SVC 用 `.pt` + `.yaml`（建议打成一个 zip 一起导入，单独传 `.yaml` 会被当成人声分离模型收走）；so-vits-svc 已归档，需把 `G_*.pth` 与 `config.json` 手动放到 `<环境根>/sovits/logs/44k/`。人声分离模型 `.ckpt` / `.onnx` / `.yaml` 会落到数据目录的 `separator-models/`。
5. SVC 引擎需自带模型并手动部署：DDSP-SVC 6.3 要求 Python 3.11 + CUDA 13 + torch 2.9.1，面板按钮「准备 SVC 环境」只下载预训练并给出步骤；so-vits-svc 已归档，仅兼容自有模型。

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

## 界面主题

界面外观始终跟随面板主题，不提供「外观」下拉或自定义档，也没有本机存储的切换项：

- 始终使用宿主下发的 15 个 `--dsw-alias-*` 主题令牌与 `--accent`，映射到页面自己的 `--sc-*` 变量（如 `--sc-ink`、`--sc-surface`、`--sc-accent`、`--sc-primary-fill` 等）；
- 宿主没下发令牌时，自动回退扩展自带的浅色 / 深色配色（`prefers-color-scheme`），不会出现读不清的按钮或文字；
- 页面自身规则只消费 `--sc-*`，不再引用不存在的 `--dsw-alias-background-secondary`。

## 引擎与音色

- **RVC**：Applio 支持面板一键安装（约 8 GB 磁盘 + 预留显存）；RVC-WebUI 需按官方 README 手动部署。音色格式 `.pth`（可带 `.index`）或含它们的 zip。
- **DDSP-SVC 6.3**：SVC 引擎，音色格式 `.pt` + `.yaml`（建议打成一个 zip 一起导入）；要求 Python 3.11 + CUDA 13 + torch 2.9.1，需手动部署，「准备 SVC 环境」只下载预训练并给出步骤。
- **so-vits-svc**：SVC 引擎，已归档，仅兼容自有模型；把 `G_*.pth` 与 `config.json` 手动放到 `<环境根>/sovits/logs/44k/`。
- 选 RVC 时只显示 RVC 后端与默认 RVC 音色，按钮为「一键安装」；选 SVC 时只显示 SVC 后端与默认 SVC 音色，按钮为「准备 SVC 环境」，就绪项与提示随当前引擎切换。
- **引擎预设**：面板引擎区提供「引擎预设」下拉（`RVC · Applio（一键安装，推荐）`、`RVC · RVC-WebUI（手动部署）`、`SVC · DDSP-SVC 6.3（自带 .pt + .yaml）`、`SVC · so-vits-svc（归档兼容）`），选中会同步 `#cfg-engine` 与对应后端下拉并刷新引擎区；它只改草稿，仍需点「保存设置」。
- **导入格式随引擎变化**：切到 RVC 时音色文件选择框只收 `.pth,.index,.zip`，切到 DDSP-SVC 时只收 `.pt,.yaml,.yml,.zip`；切到 so-vits-svc（已归档）时提示手动放到 `sovits/logs/44k/` 并禁用「导入所选文件」按钮。

## 音色模型从哪来（获取 / 预设 / 训练）

本扩展**不内置任何音色权重**：模型体积大，声音还涉及授权，所以只提供获取指引与导入入口，不随包分发任何音色模型。

- **自己训练（推荐，最稳）**：
  - RVC：可在面板「训练音色」卡片用 RVC · Applio 直接训练（见下节「训练自己的音色」），也可用 Applio 或 RVC-WebUI 自带的训练页，准备 10–30 分钟干净人声（自己或已获授权的声音），产出 `.pth` + 可选 `.index`，再回到面板导入；本机建议 6–8 GB 以上显存（RTX 4060 8GB 可跑小数据集）。
  - DDSP-SVC 6.3：用官方训练脚本产出 `.pt` + `.yaml`（建议打成一个 zip 导入）。
  - so-vits-svc 已归档，仅兼容自有模型。
- **社区共享模型**：可在 Hugging Face 搜索（`https://huggingface.co/models?search=rvc`、`https://huggingface.co/models?search=so-vits-svc`、`https://huggingface.co/models?search=ddsp-svc`），或到 GitHub 官方仓库/发布页（Applio、RVC-WebUI、DDSP-SVC、so-vits-svc）查看；**只下载许可证允许且你已获得授权的声音模型**。
- **面板指引**：音色区顶部「音色模型从哪来？」（`#modelGuide`）列出上述来源、目录与格式，外链均新窗口打开并附纯文本 URL；底部「复制来源清单」按钮把训练入口、社区链接、目录、格式与合规提示复制到剪贴板。
- **合规红线**：不得使用未经授权的声音（明星、他人、未授权角色等），只导入你有权使用的模型；因滥用产生的责任由使用者自负。
- **语音模块不兼容**：语音模块（GPT-SoVITS）的 SoVITS / GPT 权重是 TTS 模型，不能直接当翻唱音色。

### 各引擎实际音色目录（导入 / 手动放置 / 删除一致）

| 引擎 | 读取/写入目录 | 格式 |
|---|---|---|
| RVC · Applio（`rvc-applio`） | `<环境根>/models/` | `.pth`（可带同名 `.index`）或 zip |
| RVC · RVC-WebUI（`rvc-webui`） | `<环境根>/webui/assets/weights/`（`.pth`）与 `<环境根>/webui/assets/indices/`（`.index`） | `.pth` + `.index` 或 zip（导入时 `.index` 自动移到 `indices/`） |
| DDSP-SVC（`svc-ddsp`） | `<环境根>/ddsp/voices/<id>/model.pt` + `config.yaml` | `.pt` + `.yaml`（建议 zip；裸 `.yaml` 会被当分离模型收走） |
| so-vits-svc（`sovits`） | `<环境根>/sovits/logs/44k/G_*.pth` + `config.json` | 已归档，面板不导入，手动放置 |

- `<环境根>` 是配置 `envRoot`，留空时用 `<dataDir>/env`。
- `pipeline.importModels` 按当前引擎的上述目录落位（RVC-WebUI 的 `.index` 移到 `indices/`），`pipeline.voices()` / `status().voices` 随即列出；`pipeline.deleteVoice(id, backend?)` 第二参可为后端 id 或旧的 `'svc'`/`'rvc'`，删除该 id 对应文件（RVC-WebUI 连同 `indices/` 里的 `.index`；DDSP-SVC 清掉该 id 目录；so-vits 只删 `G_*.pth` 不碰 `config.json`）。
- 面板删除任意分组的音色时，`actions-v5` 先在全部引擎音色里按 id 找到对应后端再删，不依赖当前配置的引擎。

## 训练自己的音色（RVC · Applio）

面板「训练音色」卡片（`#trainCard`，`data-panel="train"`）支持用本机已一键安装的 **RVC · Applio**（固定 commit `c817f1f8…`）训练新音色；全程在本机进行，不上传音频。**只支持 RVC · Applio**：DDSP-SVC 6.3 与 RVC-WebUI 暂不支持面板训练，请用它们自带的训练页/官方脚本训练后，把 `.pt/.yaml` 或 `.pth/.index` 导入本面板（so-vits-svc 已归档不支持训练）。

- **入口与流程**：先在引擎区把引擎切到「RVC · Applio」并保存设置 → 在「训练音色」卡片填新音色名、本机人声目录（或选 zip）、采样率/轮数/批大小/省显存 → 勾选授权确认 → 点「开始训练」（会先跑 `train-preflight` 检查环境，再二次确认）。训练在后台执行，面板每 2 秒轮询进度（五步：准备数据集 → 切片预处理 → 提取音高与特征 → 训练模型 → 生成索引并入音色库）；完成后音色自动出现在「RVC 音色」列表，可直接试唱/点歌。
- **合规硬门**：只训练你有权使用的声音（自己或已获明确授权）；不得用于冒充他人或违法用途。面板有醒目提示与勾选框，服务端也强制要求 `consent: true` 才会开始训练。
- **数据集要求**：推荐本机绝对目录（也支持可选 zip：≤100 MB、条目 ≤500、解压后 ≤1 GB，只取 `.wav/.mp3/.flac/.ogg`，拒绝路径穿越与 `__MACOSX`）。支持 `.wav/.mp3/.flac/.ogg`，10–30 分钟干净人声（无伴奏、无混响、无背景音乐）；有效总时长少于 1 分钟会被拒绝，不足 10 分钟会给出警告。无论目录还是 zip，都会扁平复制到任务沙箱（不把用户目录直接交给 Applio，避免非整数子目录被静默跳过），不跟随符号链接；文件数 ≤1000、单文件 ≤500 MB、总大小 ≤2 GB。
- **参数与耗时/显存**：采样率 v1 固定 **40000 Hz**；`epochs` 20..1000（默认 200）；`batchSize` 1..16（默认 4）；`lowVram` 勾选后传 `--checkpointing`；其余固定为 Applio 推荐值（rmvpe / contentvec / Automatic 切片 3.0/0.3 / post 归一化 / HiFi-GAN / include-mutes 2 / index Auto）。RTX 4060 Laptop 8GB 约 5.6 GB 可用显存：10 分钟数据约 1–2 小时，30 分钟数据约 3–6 小时；显存不够时把批大小降到 2 并勾选省显存模式。训练期间请勿关机/睡眠，同一时间只跑一个训练任务。磁盘可用空间至少留 5 GB（不足 5 GB 会拒绝；不足 10 GB 会给出警告）。
- **依赖补齐（幂等）**：一键安装已随包补齐训练所需的 `scikit-learn>=1.5` 与 40k 训练预训练 `f0G40k.pth`、`f0D40k.pth`（sha256 校验，安装步骤仍为 6 步）。老环境只需重跑一次「一键安装」，已装好的文件/包会跳过；preflight 发现缺件会提示「请先点『一键安装』补齐训练依赖（已装好的会跳过）」。
- **取消 / 清理 / 崩溃恢复**：训练中可点「取消训练」，会杀掉整棵进程树（Windows `taskkill /PID <pid> /T /F`，POSIX 进程组 kill），不向音色目录写半成品。成功、失败、取消默认清理任务 work 目录（保留 `<dataDir>/train/<jobId>.log` 与 `train.json` 的最近 80 行 `logTail`）；既有配置 `keepWork === true` 时保留 work 便于排错。宿主重启后 `status()` 会读取 `train.json`：进程已不在则标为失败并清理 work，进程仍在则保持运行中并可取消。
- **同名保护**：目标 `<环境根>/models/<id>.pth` 或 `<id>.index` 已存在时拒绝开始并提示换名或先删除，不覆盖已有音色。
- **产物与失败判定**：Applio 的 `core.py` 失败时仍可能退出码 0，所以成功判定为「退出码 0 + 无失败标记 + 磁盘产物」三合一；产物 `<id>_<epoch>e_<step>s.pth`（>1 MB 且 PK/0x80 头）与 `<id>.index` 原子复制为 `<环境根>/models/<id>.pth` + `<id>.index`。索引缺失会先兜底跑 `core.py index`，仍缺失时仍交付 `.pth` 并给出「索引未生成」警告。常见报错会翻成中文人话（显存不够、缺 scikit-learn、预训练未下齐、数据太少、权限/杀毒、超时等）。
- **接口**：复用 `voices` 动作的 `op` 分支：`train-preflight` / `train-start` / `train-poll` / `train-cancel`（不新增第 10 个 action，`plugin.json` 9 actions / 19 config 键不变）；`status({ bootstrap: true })` 追加 `train` 字段。状态落盘 `<dataDir>/train.json`，日志 `<dataDir>/train/<jobId>.log`，任务沙箱 `<dataDir>/train/work/<jobId>/`。
- **代码与测试**：`lib/train.mjs`（校验/命令/状态机/取消/产物落位）与 `test/train.mjs`（T1–T11 离线 mock，不跑真实 GPU 训练、不联网）。

## 语音模型复用说明

语音模块（GPT-SoVITS v2Pro 等）的 SoVITS / GPT 权重是 TTS 模型，**不能直接**当 RVC / DDSP-SVC / so-vits-svc 音色使用；翻唱音色请用对应引擎的换声模型。面板音色区也会给出同样的提示。

## 共享功能包（FFmpeg）

- 宿主「功能包」页安装的 FFmpeg 位于 `<dataDir>/deps/node_modules/@ffmpeg-installer/<平台-架构>/`，宿主通过 `ROOST_DEPS_DIR` 环境变量注入给扩展；本扩展只读使用，绝不往里写。
- FFmpeg 解析顺序：显式 `SONG_COVER_FFMPEG` / `FFMPEG_PATH`（设了但文件不存在时视为不可用，**不回退**）→ 宿主共享功能包 → 系统 PATH → 未找到。面板就绪区显示来源：`宿主功能包（共享依赖）` / `系统 PATH` / `自定义路径` / `未找到（可在 DSH「功能包」页安装 FFmpeg，装好后自动生效）`。
- 截段、混音、淡出、音频探测与 Applio 安装检查都用解析出的这份 FFmpeg；`status()` 额外回报 `ffmpegSource` 与 `ffmpegPath`。
- Python / Applio 环境不在宿主功能包白名单内，仍由扩展自己管理（一键安装在数据目录 `env/` 下准备）。

## 合规与素材

- **只导入你有权使用的音色模型。** 「有权使用」包括：是你自己的声音、你已取得明确授权、或模型许可证允许你用于翻唱。
- **生成的音频不得用于冒充他人、诈骗或任何违法用途。** 因滥用产生的责任由使用者自负。
- 本扩展不随包分发任何模型权重、参考音频或第三方服务；下载与安装的组件各自遵循其许可证（见 `THIRD-PARTY.md`）。

## 目录

```
plugin.json              # 清单：scopes ['state:read','message:write','mood:write','agent:write']、config（含 enabled）、ui（nav/page/runtime/entry/actions/commands）
server.mjs               # stdio MCP：song_cover / song_status / voice_convert
actions-v5.mjs           # inprocess 面板动作（status/probe/install/voices/search/account/test/job/resend）+ /sing 命令分支；把宿主 env 传进 pipeline 与 install；删除音色按 voicesOf() 后端定位
page.html                # 浅色卡片面板（只跟随宿主主题 / SVC 双引擎字段显隐 / 引擎预设 / 音色模型指引与复制来源 / 动态导入格式 / 共享 FFmpeg 来源 / 试唱目标 / 开放点歌开关 / 训练音色卡片）
lib/CONTRACT.md          # 接口契约（签名、数据目录、scene/target 规范化、S07/S08/S09/S10/S11/S12 追加）
lib/sing-command.mjs     # /sing 参数解析 parseSingCommand、会话目标 chatIdFromMsg
lib/hoststate.mjs        # 宿主状态与接口：读 /v1/state 的 fetchTargets、调心情 nudgeMood、文本生成 llmText
lib/feedback.mjs         # 失败提示 prompt 与清洗 failPrompt / cleanFailLine
lib/config.mjs           # normalizeConfig / currentConfig / dataDir / launcherDir
lib/store.mjs            # 数据目录路径 + JSON 原子读写
lib/pipeline.mjs         # 流水线编排：搜歌/下载/截段/分离/定调/换声/混音/编码/回传/缓存 + enabled 门 + 唱完调心情 / 失败话术回退；使用共享 FFmpeg 并在 status 上报来源；音色导入/删除按引擎实际目录落位（voiceDirOf/indexDirOf）
lib/queue.mjs            # 串行队列（最多 5 首）与状态落盘
lib/delivery.mjs         # 语音条回传与 scene/target 规范化
lib/netease.mjs          # 网易云 weapi 搜歌/取链/登录检查
lib/audio.mjs            # ffmpeg 探测/读取/混音参数/SILK 编码（可传显式 ffmpeg 路径，默认走共享解析）
lib/pitch.mjs            # YIN 基频与自动变调
lib/segment.mjs          # 片段校验与截取窗口
lib/zip.mjs              # zip 读取
lib/train.mjs            # S12：RVC·Applio 面板训练（数据集校验/扁平复制、参数夹取、buildCommands、preflight、后台状态机/日志/取消、产物原子落位）
lib/downloader.mjs       # 断点续传下载（vendor/fetch_file.py）
lib/rank.mjs             # 挑歌排序（伴奏/纯音乐排后）
lib/envcheck.mjs         # ffmpeg/分离器/模型/目录检查；resolveFfmpeg / sharedFfmpegPath 解析宿主共享功能包 FFmpeg
lib/engines/*.mjs        # rvc-applio / rvc-webui / svc-ddsp / sovits 四个引擎适配器
vendor/                  # fetch_file.py 与 silk-wasm（第三方，许可见 THIRD-PARTY.md）
test/contract.mjs        # 清单/握手/工具/动作契约测试
test/audio-layer.mjs     # 音源与音频层测试
test/engines.mjs         # 引擎适配器测试
test/pipeline.mjs        # 流水线/队列/回传测试
test/panel.mjs           # 面板结构与动作协议测试
test/align.mjs           # 对齐 aurabot v2 的 S07 测试
test/commands.mjs        # S08：/sing 指令、enabled 开关、试唱目标、只跟随宿主主题与文档分类测试
test/feedback.mjs        # S09：心情与失败话术测试
test/ui-s10.mjs          # S10：只跟随宿主 / 面板新布局 / SVC 双引擎 / 共享 FFmpeg 解析与接入测试
test/model-guide.mjs     # S11：音色模型获取指引 / 引擎预设 / 动态导入格式 / 四引擎导入-列表-删除目录一致性测试（T1–T10）
test/train.mjs           # S12：RVC·Applio 面板训练测试（T1–T11，离线 mock）
```

## 许可

本扩展代码按 `LICENSE`（ISC）分发；第三方组件许可见 `THIRD-PARTY.md`。
