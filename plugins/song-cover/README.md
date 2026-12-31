# 翻唱（song-cover）

点歌翻唱扩展：搜歌 → 截段 → 人声分离 → RVC / SVC 换声 → 混音编码成**语音条**发回会话；也可切到**云端引擎（自定义 HTTP 接口）**，把整首翻唱交给你自己填写的第三方服务（`cover` 免本地 Python，`convert` 仅换声）。

- **聊天指令**：`/sing 歌名 [±变调] [开始=秒 时长=秒]`（别名 `/点歌`、`/唱`、`/翻唱`），群里或私聊都能用；不走模型，宿主把命令直接转给扩展的 `test` 动作。默认只有主人、管理员能用（面板「声音 → 限制点歌权限」开启）；关掉后助手及以上可用；权限等级由扩展调宿主 `POST /v1/roost.call` → 框架 `roles.resolve` 查询，查不到一律拒绝。
- **面板**：浅色卡片六标签页（环境与安装 / 音色 / 训练 / 声音 / 音源 / 试唱），页首「刷新状态 / 检查环境 / 保存设置」，停用横幅；可一键安装或**分步安装**（Python 环境 / Applio 源码 / 依赖 / FFmpeg / 预训练文件 / 人声分离模型各自「安装」按钮）、指定本机已有文件复用、查看结构化进度（百分比、当前文件、已下载字节与速度）并在刷新/切回面板后**恢复**进度；导入音色、搜索网易云、试唱、看进度与重发。**界面只跟随宿主主题**（无外观切换），选 RVC 或 SVC 时自动显示对应的后端、默认音色与安装按钮；选**云端**时显示云端接口区（地址 / API Key / 模型 / 模式 / 测试连接）并隐藏本地安装区；引擎区显式显示**安装位置**（不显示在宿主「功能包」页）。训练改走引擎自带图形界面（Applio 界面）。
- **三种引擎**：RVC（Applio 支持面板一键安装；RVC-WebUI 手动部署）、SVC（DDSP-SVC 6.3 用 `.pt + .yaml`、so-vits-svc 用 `G_*.pth + config.json`，均需自带模型）与**云端（自定义 HTTP 接口，`cover` 整首翻唱 / `convert` 仅换声自选）**。
- **共享功能包 FFmpeg**：宿主「功能包」装好的 FFmpeg（`<dataDir>/deps`）通过 `ROOST_DEPS_DIR` 只读接入，面板显示来源；没装时回退系统 PATH 或显式路径。
- **总开关**：面板「声音 → 开放点歌」关掉后，`/sing`、面板试唱与 MCP `song_cover` 都不再接单；查看状态等管理动作不受影响。
- **缓存与记忆**：成品语音条走缓存（保留最新 40 份）；无人声版本记进本机 `no-vocals.json`（上限 500 条），下次自动跳过。

## 安装与首次使用

1. 在扩展市场安装后，从左侧导航「翻唱」进入面板。
2. 首次使用点「一键安装」：会在本机准备 Python 环境、引擎源码与权重（约 8 GB 磁盘，另需预留显存）。环境根目录默认在数据目录下的 `env/`，可在配置 `envRoot` 改成别的绝对路径。
   - **分步安装**：RVC · Applio 的 6 步（Python 环境 / Applio 源码 / 依赖 / FFmpeg / 预训练文件 / 人声分离模型）在「环境与安装」里各自有「安装 / 重试 / 重装」按钮，可只装缺失的步骤；依赖步骤会校验 Python 环境与 Applio 是否已就绪。
   - **本机已有文件复用**：展开「已有文件？指定本机路径，不重复下载」，可分别指定本机 Applio 源码目录或 zip、预训练文件目录、人声分离模型目录或 `.ckpt`；安装时按文件名 + sha256 校验后直接复制，不重复下载（不写入配置）。
   - **进度与恢复**：进度条按步骤权重 + 当前文件进度推进，显示当前文件/已下载字节/速度；进度落盘 `install.json`，刷新面板或切走再回来会自动恢复轮询（兼容旧版只有日志的 `install.json`）。
   - **安装位置**：Python / Applio / 模型都在扩展数据目录 `extension-data/song-cover/env`（或 `envRoot`），由翻唱扩展自己管理，不显示在宿主「功能包」页（宿主功能包页只管宿主共享 npm 包/自管运行时，如 FFmpeg）。
3. 搜歌需要登录网易云：在面板「音源」填入 `MUSIC_U` Cookie（`secret` 字段，只在本机保存、不回显，也不进清单默认值）。获取方法见「音源」卡片的 `#cookieGuide`「怎么获取网易云 Cookie（MUSIC_U）？」：打开 `https://music.163.com` 登录 → `F12` →（推荐）`Network` 刷新页面点任一 `music.163.com` 请求 → `Headers` → `Request Headers` 的 `Cookie:` 里复制 `MUSIC_U=...`；或点标签栏 `>>` 找 `Application / 应用程序` → `Storage / 存储` → `Cookies` → `music.163.com` → `MUSIC_U`；Firefox 为 `存储 → Cookie`；找不到时用浏览器「设置 → 隐私和安全 → 网站设置 → 查看所有网站数据和权限」搜 `music.163.com`（`MUSIC_U` 多为 HttpOnly，控制台 `document.cookie` 可能看不到）→ 粘贴到「网易云 Cookie」→ 点「检查登录」（会自动保存后再验证）或先点「保存设置」→ 显示昵称即成功；Cookie 过期需重新获取，请勿分享给他人。
4. 音色模型在面板「音色」导入：RVC 用 `.pth`（可带 `.index`）或含它们的 zip；DDSP-SVC 用 `.pt` + `.yaml`（建议打成一个 zip 一起导入，单独传 `.yaml` 会被当成人声分离模型收走）；so-vits-svc 已归档，需把 `G_*.pth` 与 `config.json` 手动放到 `<环境根>/sovits/logs/44k/`。人声分离模型 `.ckpt` / `.onnx` / `.yaml` 会落到数据目录的 `separator-models/`。
5. SVC 引擎需自带模型并手动部署：DDSP-SVC 6.3 要求 Python 3.11 + CUDA 13 + torch 2.9.1，面板按钮「准备 SVC 环境」只下载预训练并给出步骤；so-vits-svc 已归档，仅兼容自有模型。

## 聊天指令

```
/sing 歌名 [±变调] [开始=秒 时长=秒]
例：/sing 红日 李克勤 +12 开始=60 时长=30
```

- 别名：`/点歌`、`/唱`。
- 权限：面板「声音 → 限制点歌权限」（`config.ownerOnly`，默认开）。开启时仅主人（level 0）、管理员（level 1）或单独设到该等级的用户可用；关闭后助手及以上（level ≤ 3）可用；普通成员（level ≥ 4）始终拒绝；查不到档位或宿主接口失败一律拒绝（fail-closed）。框架等级：0 主人 / 1 管理员 / 2 群管 / 3 助手 / ≥4 普通成员。
- 会话：群聊接到 `group:<群号>`，私聊接到发送者 openid；频道/私信（guild/dm）会话不支持，会回「目前只支持在群聊或私聊里点歌」。
- 参数：`±变调` 范围 `-24..+24`（半音），每项只写一次；`开始=`/`时长=` 是整数秒，放在歌名后面。
- 依赖：需要框架 ≥1.2.0 且宿主把扩展的 `ui.commands` 上报给框架；命令注册结果以宿主上报回执为准。
- 解析规则见 `lib/sing-command.mjs`（`parseSingCommand` / `chatIdFromMsg`）。

## 配置要点

- `enabled`：**开放点歌**（默认开）。关闭后 `/sing`、面板试唱、MCP 点歌统一回「点歌已关闭…」。
- `engine` / `rvcBackend` / `svcBackend`：选 RVC（Applio / RVC-WebUI）、SVC（DDSP-SVC / so-vits-svc）或云端（`cloud`）。
- `cloudApiUrl` / `cloudApiKey` / `cloudModel` / `cloudMode`：云端引擎（自定义 HTTP 接口）的地址、可选密钥（`secret`，只存本机、不回显）、模型/音色名与模式（`cover` 整首翻唱 / `convert` 仅换声）；详见下方「云端引擎（自定义 HTTP 接口）」。
- `separatorModel`：人声分离模型，默认 `model_bs_roformer_ep_317_sdr_12.9755.ckpt`。
- `pypiMirror`：下载源（自动 / 国内镜像 / 官方源，在面板「环境与安装 → 下载源」里切换），统一作用于 pip / uv / Python 预训练文件 / 人声分离模型 / uv 下载源。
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
- **引擎预设**：面板引擎区提供「引擎预设」下拉（`RVC · Applio（一键安装，推荐）`、`RVC · RVC-WebUI（手动部署）`、`SVC · DDSP-SVC 6.3（自带 .pt + .yaml）`、`SVC · so-vits-svc（归档兼容）`、`云端 · 自定义 HTTP 接口`），选中会同步 `#cfg-engine` 与对应后端下拉并刷新引擎区；它只改草稿，仍需点「保存设置」。
- **导入格式随引擎变化**：切到 RVC 时音色文件选择框只收 `.pth,.index,.zip`，切到 DDSP-SVC 时只收 `.pt,.yaml,.yml,.zip`；切到 so-vits-svc（已归档）时提示手动放到 `sovits/logs/44k/` 并禁用「导入所选文件」按钮。

## 音色模型从哪来（获取 / 预设 / 训练）

本扩展**不内置任何音色权重**：模型体积大，声音还涉及授权，所以只提供获取指引与导入入口，不随包分发任何音色模型。

- **自己训练（推荐，最稳）**：
  - RVC：可在面板「训练音色」卡片点「打开 Applio 界面」用 Applio 自带训练页（见下节），也可用 RVC-WebUI 自带的训练页，准备 10–30 分钟干净人声（自己或已获授权的声音），产出 `.pth` + 可选 `.index`，再回到面板导入；本机建议 6–8 GB 以上显存（RTX 4060 8GB 可跑小数据集）。
  - DDSP-SVC 6.3：用官方训练脚本产出 `.pt` + `.yaml`（建议打成一个 zip 导入）。
  - so-vits-svc 已归档，仅兼容自有模型。
- **社区共享模型**：可在 Hugging Face 搜索（`https://huggingface.co/models?search=rvc`、`https://huggingface.co/models?search=so-vits-svc`、`https://huggingface.co/models?search=ddsp-svc`），或到 GitHub 官方仓库/发布页（Applio、RVC-WebUI、DDSP-SVC、so-vits-svc）查看；**只下载许可证允许且你已获得授权的声音模型**。
- **面板指引**：音色区顶部「音色模型从哪来？」（`#modelGuide`）列出上述来源、目录与格式，外链均新窗口打开并附纯文本 URL；底部「复制来源清单」按钮把训练入口、社区链接、目录、格式与合规提示复制到剪贴板。
- **合规红线**：不得使用未经授权的声音（明星、他人、未授权角色等），只导入你有权使用的模型；因滥用产生的责任由使用者自负。
- **语音模块不兼容**：语音模块（GPT-SoVITS）的 SoVITS / GPT 权重是 TTS 模型，不能直接当翻唱音色。

### 各引擎实际音色目录（导入 / 手动放置 / 删除一致）

| 引擎 | 读取/写入目录 | 格式 |
|---|---|---|
| RVC · Applio（`applio`） | `<环境根>/models/` | `.pth`（可带同名 `.index`）或 zip |
| RVC · RVC-WebUI（`rvc-webui`） | `<环境根>/webui/assets/weights/`（`.pth`）与 `<环境根>/webui/assets/indices/`（`.index`） | `.pth` + `.index` 或 zip（导入时 `.index` 自动移到 `indices/`） |
| DDSP-SVC（`svc-ddsp`） | `<环境根>/ddsp/voices/<id>/model.pt` + `config.yaml` | `.pt` + `.yaml`（建议 zip；裸 `.yaml` 会被当分离模型收走） |
| so-vits-svc（`sovits`） | `<环境根>/sovits/logs/44k/G_*.pth` + `config.json` | 已归档，面板不导入，手动放置 |

- `<环境根>` 是配置 `envRoot`，留空时用 `<dataDir>/env`。
- `pipeline.importModels` 按当前引擎的上述目录落位（RVC-WebUI 的 `.index` 移到 `indices/`），`pipeline.voices()` / `status().voices` 随即列出；`pipeline.deleteVoice(id, backend?)` 第二参可为后端 id 或旧的 `'svc'`/`'rvc'`，删除该 id 对应文件（RVC-WebUI 连同 `indices/` 里的 `.index`；DDSP-SVC 清掉该 id 目录；so-vits 只删 `G_*.pth` 不碰 `config.json`）。
- 面板删除任意分组的音色时，`actions-v5` 先在全部引擎音色里按 id 找到对应后端再删，不依赖当前配置的引擎。

## 训练自己的音色（改走引擎自带界面）

面板「训练音色」卡片（`#trainCard`，`data-panel="train"`）**不再内置训练流程**：训练用引擎自带的图形界面完成，训练好后把模型文件导入「音色」即可。**只支持 RVC · Applio** 从面板快捷打开界面；其它后端请用其自带界面/脚本训练后导入（DDSP-SVC 6.3 产出 `.pt + .yaml` 打 zip 导入；RVC-WebUI 用自带训练页；so-vits-svc 已归档，用自带脚本后放 `sovits/logs/44k/`）。

- **打开 Applio 界面**：当前引擎为 RVC · Applio 时点「打开 Applio 界面」（`#btn-open-ui`，`data-role="open-ui"`）：面板调 `install` 动作 `{ ui: true }`，后台运行 `openApplioUi`（`lib/engines/applio.mjs`），首次会补装界面依赖 `gradio==6.20.0` + `pypresence==4.6.2`（与引擎依赖同源镜像策略），再用空闲端口启动 `python app.py --port <port> --server-name 127.0.0.1`，就绪后跳转 `http://127.0.0.1:<port>`；状态落盘 `<dataDir>/ui.json`，面板用 `{ uiPoll: true }` 轮询。「复制界面地址」（`#btn-copy-ui`，`data-role="copy-ui"`）复制已启动的地址。
- **合规硬门**：只训练你有权使用的声音（自己或已获明确授权）；不得用于冒充他人或违法用途。面板有醒目提示。
- **后端保留**：`lib/train.mjs`（数据集校验/扁平复制、`buildCommands`、`preflight`、状态机/取消/产物落位）与 `voices` 动作的 `train-preflight` / `train-start` / `train-poll` / `train-cancel` 分支保留不动（供既有接口/自动化调用），只是面板不再暴露训练表单；`test/train.mjs` 覆盖其离线 mock 行为。
- **依赖与预训练**：一键安装已随包补齐训练所需的 `scikit-learn>=1.5` 与 40k 训练预训练 `f0G40k.pth`、`f0D40k.pth`（sha256 校验，安装步骤仍为 6 步）；Applio 自带界面训练同样需要它们。
- **参数与耗时参考**：采样率 40000 Hz；`epochs` 20..1000；`batchSize` 1..16；`lowVram` 传 `--checkpointing`。RTX 4060 Laptop 8GB 上 10 分钟数据约 1–2 小时，30 分钟数据约 3–6 小时；训练期间请勿关机/睡眠，同一时间只跑一个训练任务。数据集要求 10–30 分钟干净人声（`.wav/.mp3/.flac/.ogg`）。
- **产物与失败判定**（后端 `lib/train.mjs`）：Applio `core.py` 失败时仍可能退出码 0，所以成功判定为「退出码 0 + 无失败标记 + 磁盘产物」三合一；产物原子复制为 `<环境根>/models/<id>.pth` + `<id>.index`，同名不覆盖。

## 分步安装 / 本机文件复用 / 进度恢复 / 标签页（S13）

- **标签页**：面板分为 6 个标签页（环境与安装 / 音色 / 训练 / 声音 / 音源 / 试唱），默认停在「环境与安装」；不做本机存储记忆（不用 `localStorage`），外观仍只跟随宿主主题。
- **分步安装**：`install` 动作支持 `{ confirm: true, step }`（`step` 为 `INSTALL_STEP_KEYS` 之一：`python` / `applio` / `deps` / `ffmpeg` / `prereqs` / `separator`）；`applio.install` 支持 `opts.only`，只跑所选步骤并做前置校验（依赖需 Python 环境 + Applio；预训练需 Applio；分离模型需 Python 环境）。面板 6 步清单各自带「安装 / 重试 / 重装」按钮。
- **结构化进度与恢复**：`install` 动作支持 `opts.onState` 回调，把 `{ plan, current, percent, detail }`（`detail` 含 `label/doneBytes/totalBytes/percent/speedBps`）合并写入 `install.json`；面板 `renderInstall` 显示大号百分比、当前文件/字节/速度与 6 步状态，并在 `boot()` 与 `visibilitychange` 回到前台时恢复轮询；兼容旧格式 `install.json`（只有 `steps` 日志时按步数 ×10 兜底）。
- **本机已有文件复用**：`install` 动作支持 `{ confirm: true, local: { applio, prereqs, separator } }`（绝对路径，空串丢弃、上限 1024 字），`applio.install` 支持 `opts.local`：Applio 源码目录或 zip、预训练文件目录（最多 3 层递归按同名找 + sha256 校验）、分离模型目录（含 1 层子目录）或 `.ckpt`，命中且校验通过则直接复制并跳过下载，否则回退下载；面板提供折叠区 `#localFiles`（`#local-applio` / `#local-prereqs` / `#local-separator`）。
- **音色导入本机路径**：`voices` 动作 `op: 'import'` 新增 `{ path }`（绝对路径、≤300 MB、非空），面板音色区新增 `#voice-path`；未选文件时用路径导入，两者都空则提示。
- **训练改走引擎自带界面**：`page.html` 的训练卡只保留提示 +「打开 Applio 界面」（`data-role="open-ui"`）+「复制界面地址」（`data-role="copy-ui"`）；`applio.mjs` 命名导出 `openApplioUi(root, cfg, opts)`（首次补装 `gradio`，空闲端口启动 `app.py`，轮询就绪）；`actions-v5` 的 `install` 动作支持 `{ ui: true }`（后台启动并写 `ui.json`）与 `{ uiPoll: true }`（读 `ui.json`）。
- **安装位置**：`pipeline.status()` 新增 `envRoot`（环境根绝对路径），面板 `#envRootHint` 显式显示「安装位置：…（由翻唱扩展管理，不显示在宿主「功能包」页）」。
- **代码与测试**：`lib/engines/applio.mjs`、`actions-v5.mjs`、`page.html`、`test/ui-s13.mjs`（T1–T12 离线 mock）；`test/train.mjs` 的 T9 同步为新训练卡断言。

## 安装日志与手动下载 / 离线安装（S16）

- **实时安装日志**：一键安装 / 分步安装时，pip / uv 与各步骤的输出逐行写入 `<dataDir>/install.log`（默认 `extension-data/song-cover/install.log`，行格式 `[HH:MM:SS] 文本`，超过 2 MB 自动轮转保留后半），同时显示在面板「实时日志」控制台（`#installLogBox` / `#installLogLive`，默认展开、自动滚到底；手动上滚会暂停并出现「回到最新」；DOM 最多保留 400 行；支持「复制日志」「收起」；失败时自动展开并高亮最后一行；旧版无日志时回退显示 `steps` 摘要）。`poll` 仅在带 `logFrom` 或 `log: true` 时返回 `log` 增量（`{ lines, offset, size, reset }`）。
- **依赖细粒度进度**：解析 pip / uv 输出行（`Resolving/Resolved`、`Collecting`、`Downloading`、`Installing collected packages`/`Prepared`/`Installed`、`Successfully installed`），`detail` 追加 `phase`（解析依赖 → 下载安装包 → 安装到环境 → 完成）、`current`（当前包与大小）、`pkgIndex/pkgTotal`、`indeterminate`；面板显示阶段、包序号、当前包、已下载字节、速度与「已用时 mm:ss」，拿不到总大小时进度条走条纹动画，超过 3 分钟无新输出提示「仍在运行…」。
- **取消安装**：安装中显示「取消安装」（`#btn-install-cancel`，`data-role="install-cancel"`），确认后调 `action('install', { cancel: true })` 杀安装子进程树（Windows `taskkill /PID <pid> /T /F`；POSIX 进程组 kill），`install.json` 写 `status: 'cancelled'`、`cancelled: true`、`message: '已取消安装（已下载的缓存会保留，可稍后重试）'`，保留日志与已下载缓存（`uv-cache` 下次复用）。
- **下载源切换**：面板「环境与安装 → 下载源」（`#cfg-pypiMirror`，复用 `pypiMirror` 配置键，不新增配置项）提供 自动（测速选择）/ 国内镜像（阿里云等）/ 官方源（直连 GitHub / PyPI / Hugging Face）；改完点「保存设置」生效。`sourceMode` / `sourceUrls` 统一作用于 pip / uv 参数、Python 预训练文件（`hf-mirror.com` ↔ `huggingface.co`）、人声分离模型、uv 下载源与 `UV_PYTHON_INSTALL_MIRROR`（仅国内镜像时设置）。
- **手动下载 / 离线安装**（面板安装卡片折叠区 `#manualGuide`「网络不好？手动下载 / 离线安装」与本节一致）：
  1. 安装位置：`<envRoot>` 默认 `<数据目录>/env`；`env/`（Python 3.9–3.12 虚拟环境）、`Applio/`（源码）、`models/`（音色模型）、`separator-models/`（分离模型）、`uv-cache/`（依赖缓存）。
  2. Python 3.12 与 uv：国内首选 `https://registry.npmmirror.com/-/binary/python-build-standalone/`（实测可用；扩展「一键安装」自动走 uv + npmmirror 拉取 3.12），官方 `https://www.python.org/downloads/release/python-3129/` 国内常打不开；uv 发布页 `https://github.com/astral-sh/uv/releases/latest`；本扩展只接受 Python 3.9–3.12；已有 venv 可放 `<envRoot>/env` 或设环境变量 `SONG_COVER_PYTHON`。
  3. Applio 源码：固定 commit zip `https://github.com/IAHispano/Applio/archive/c817f1f83f689ef72e0dfeb1c17ae990b9248506.zip`；解压后把含 `core.py` 的目录放到 `<envRoot>/Applio`。
  4. 依赖等价命令（Windows 示例）：`python.exe -m pip install -r requirements-engine.txt "audio-separator[gpu]" imageio-ffmpeg "scikit-learn>=1.5" -i https://mirrors.aliyun.com/pypi/simple --find-links https://mirrors.aliyun.com/pytorch-wheels/cu128/`；离线 wheel：联网机 `pip download -r requirements-engine.txt "audio-separator[gpu]" imageio-ffmpeg "scikit-learn>=1.5" -d wheels` → 拷贝 → 目标机 `pip install --no-index --find-links wheels -r requirements-engine.txt "audio-separator[gpu]" imageio-ffmpeg "scikit-learn>=1.5"`。
  5. 预训练文件：`rmvpe.pt`、`contentvec/config.json`、`contentvec/pytorch_model.bin`、`f0G40k.pth`、`f0D40k.pth` 的 `https://hf-mirror.com/IAHispano/Applio/resolve/main/Resources/...`（国内镜像·推荐）与 `https://huggingface.co/...`（官方源，国内常连不上）链接，目标相对路径 `Applio/rvc/models/...`（面板折叠区有完整表格）。
  6. 人声分离模型：`model_bs_roformer_ep_317_sdr_12.9755.ckpt` / `.yaml` / `download_checks.json` 链接，放到 `<envRoot>/separator-models`。
  7. FFmpeg：宿主功能包已自带；手动装放 PATH 或设 `SONG_COVER_FFMPEG`。
  8. 装好后接回面板：放到默认目录 → 点「检查环境」；或展开「已有文件？指定本机路径」填目录，校验 sha256 后直接复用（不重下）。
- **代码与测试**：`lib/install-log.mjs`（`createLogWriter` / `readLogDelta`）、`lib/engines/applio.mjs`（`parseInstallLine` / `sourceMode` / `sourceUrls` / `onLog` / `onSpawn` / `isCancelled`）、`actions-v5.mjs`（`install.log` / `poll logFrom` / `cancel`）、`page.html`；新增 `test/install-log.mjs`（T1–T14 离线 mock）。

## Applio 界面启动修复（S18）

- **不弹终端窗口**：Windows 上 `defaultSpawnDetached` 用同目录的 `pythonw.exe` 启动 `app.py`（`resolveUiSpawnCmd` 解析：`python.exe` 同目录有 `pythonw.exe` 就换用），不再因 `detached` 新建控制台窗口；仍保留 `detached + windowsHide` 让宿主退出后界面可用（POSIX 行为不变）。
- **启动日志落盘**：`openApplioUi` 支持 `opts.logFile`，`actions-v5` 传 `<数据目录>/applio-ui.log`（`<dataDir>/applio-ui.log`）；`defaultSpawnDetached` 在提供 `logFile` 时以 `stdio: ['ignore', fd, fd]` 把 stdout/stderr 重定向到该文件（spawn 后父进程关闭 fd，子进程保留句柄）。面板「训练音色」卡片的 `#uiLogTail` 在启动中/失败时显示日志尾（末尾 12 行），就绪后隐藏。
- **启动预检文件补齐**：Applio `app.py` 启动时会无条件检查/下载启动预检文件（`prerequisites_download.py`，默认直连 `huggingface.co`）。`PREREQS` 在原有 5 项之后追加 `f0D32k/f0G32k/f0D48k/f0G48k.pth`、`fcpe.pt`、`swift.onnx`、`refinegan f0D24k/f0G24k.pth`，Windows 追加 `ffmpeg.exe` / `ffprobe.exe`（新增项 sha 为空串，只校验落盘存在）。面板点「打开 Applio 界面」时发 `{ ui: true, prefetch: true }`：先用扩展自己的下载器 `ensureUiPrereqs` 按当前下载源（`pypiMirror`：国内镜像 `hf-mirror.com` 优先 / 官方源 `huggingface.co` 优先）补齐缺失文件并显示「补齐 Applio 启动预检文件 i/N：…」进度，补齐失败则不启动并提示切换下载源后重试；全部就位后再启动界面。不带 `prefetch` 的 `{ ui: true }`（既有调用/测试）行为不变，不触发下载。
- **超时/提前退出清理与日志尾**：`openApplioUi` 超时或进程提前退出时杀进程树（win32 `taskkill /PID <pid> /T /F`；POSIX 进程组 kill；可经 `opts.killTree` / `deps.killTree` 注入），并把 `applio-ui.log` 末尾 12 行放进返回的 `logTail`；`ui.json` 的 `running` / `ready` / `error` 带 `logFile: 'applio-ui.log'`，`ready` / `error` 带 `logTail`；`{ uiPoll: true }` 追加 `logTail`（读 `applio-ui.log` 末尾 12 行，文件不存在为空串）。
- **代码与测试**：`lib/engines/applio.mjs`（`PREREQS` / `missingPrereqs` / `ensureUiPrereqs` / `resolveUiSpawnCmd` / `openApplioUi`）、`actions-v5.mjs`、`page.html`、`README.md`、`lib/CONTRACT.md`；新增 `test/applio-ui.mjs`（T1–T12 离线 mock）。

## Applio 界面启动补齐清单与活动超时（S19）

- **补齐清单补全**：Applio `prerequisites_download.py` 的 `pretraineds_refinegan_list` 共 4 个（`f0D24k.pth` / `f0G24k.pth` / `f0D32k.pth` / `f0G32k.pth`）；S18 漏了后两个导致本机下完仍卡在 `Downloading all files`，S19 已把 `refinegan/f0D32k.pth`、`refinegan/f0G32k.pth` 追加进 `PREREQS`（在 `f0G24k` 之后，sha 为空串）。首次点「打开 Applio 界面」补齐全部启动预检文件约 **1.4 GB**（视网速可能 10+ 分钟），Windows 另含 `ffmpeg.exe` / `ffprobe.exe`。
- **补齐进度与实时日志**：`install { ui: true, prefetch: true }` 开始即清空并写入 `<数据目录>/applio-ui.log`（首行「开始启动 Applio 界面（prefetch: …）」），补齐阶段的「开始补齐 Applio 启动预检文件：缺 N 个」「补齐 Applio 启动预检文件 i/N：文件名（pct%）」「启动预检文件已补齐（N 个）」与启动提示「正在启动 Applio 界面（pythonw）…」、完成/错误结果都会写进日志；面板 `#uiLogTail` 轮询即可看到实时日志。`defaultSpawnDetached` 改为追加写（`openSync(..., 'a')`），不再截断补齐阶段日志。（首次不带 `prefetch` 的 `{ ui: true }` 保持 S18 行为，不动已有 `applio-ui.log`。）
- **活动超时 + 已用时**：面板去掉固定 180 秒总超时，改为**活动超时**——连续 180 秒 `status/message/logTail` 无变化才提示「Applio 界面启动已 180 秒没有新进展（已用时 mm:ss）」，总上限 30 分钟；运行中 `#uiMsg` 显示进度与「（已用时 mm:ss）」，`#btn-open-ui` 禁用，ready/error/超时后恢复。
- **页面重开自动接上**：关闭或刷新面板后重新进入，`boot()` 会读一次 `{ uiPoll: true }`：运行中自动接着轮询并显示进度与日志尾（不打开空白窗、不重新触发启动），已就绪恢复界面地址与「复制界面地址」按钮，失败则显示错误与日志尾。
- **运行中不会重复触发**：`ui.json` 每次更新都写 `updatedAt`；`{ ui: true }` 遇到 `status === 'running'` 且 180 秒内有过更新时直接返回 `running` 复用当前任务，不重启、不重复下载/启动；超过 180 秒无更新才允许重新开始（新日志截断重写）。
- **代码与测试**：`lib/engines/applio.mjs`、`actions-v5.mjs`、`page.html`、`README.md`、`lib/CONTRACT.md`；新增 `test/ui-s19.mjs`（T1–T12 离线 mock），`test/applio-ui.mjs` 仅同步 `PREREQS` 期望（refinegan 补 2 项）。

## Applio 一键更新 / 关闭界面 / 链接指南修整 / Cookie 教程（S20）

- **Applio 一键更新**：面板「环境与安装」显示 `#applioVersionHint`（当前 commit/version 与上游最新 commit/日期）与 `#btn-applio-update`「检查并更新 Applio」。点击先发 `action('install', { updateCheck: true })`（只读查 `https://api.github.com/repos/IAHispano/Applio/commits/main`，不安装、不改文件），确认后发 `action('install', { update: true, confirm: true, targetCommit: <sha> })`；复用 9 个 action 中的 `install`，进度与日志沿用 S16/S19 的 `install.json` + `install.log`（每 2 秒轮询），取消复用 `{ cancel: true }` 与 `isCancelled()`。
  - 流程：`targetCommit` 必须是 40 位十六进制（否则拒绝且不下载）→ 按下载源重排 GitHub zip / codeload 地址并下载到 `<envRoot>/applio-update-<short>.zip` → `python -m zipfile -e` 解压到 `<envRoot>/applio-update-tmp` → **兼容核验** → 旧 `Applio` 重命名为 `<envRoot>/Applio-backup-<timestamp>` → 新源码移到 `Applio` → 把备份中的 `rvc/models/`、`logs/`、`assets/config.json`、`ffmpeg.exe`、`ffprobe.exe` 复制回新目录 → 写 `<envRoot>/applio-commit.json`（`{ commit, updatedAt }`）→ 删除备份与临时文件。
  - **兼容核验与回滚**：`core.py` 必须存在且含 `preprocess` / `extract` / `train` / `index` 四个 Click 子命令关键字，`requirements-engine.txt` 必须存在；`prerequisites_download.py` 的 `folder_mapping_list` 新增项只提示不阻断。任一硬核验或后续步骤失败 → 清理临时文件并把备份 rename 回 `Applio`，保留原版本；失败消息含「不兼容」或「已自动回滚到原版本」。
  - **更新后操作**：替换的是 Applio 源码，依赖包与新增预检文件需再点一次「一键安装」幂等补依赖/预检，并点「检查环境」确认绿灯；原 `install` 的「下载 Applio」步骤仍只在 `core.py` 不存在时安装，不会自动更新。`applioVersion(root)` 读 `<envRoot>/Applio/assets/config_template.json` 的 `version` 与 `<envRoot>/applio-commit.json`（无文件时视作固定 commit `c817f1f8…`）。
- **关闭 Applio 服务**：训练卡片在界面 `ready` / `running` 时显示 `#btn-stop-ui`「关闭界面」（`data-role="ui-stop"`，其余状态隐藏）；点击确认后发 `action('install', { uiStop: true })`，按 `ui.json.pid` 杀进程树并写 `ui.json` `status:'stopped'`、清空 `url`，向 `applio-ui.log` 追加 `[停止] 已关闭 Applio 界面（pid …）`；未运行时幂等返回 `status:'idle'`。页面重开遇 `stopped` 显示「Applio 界面未在运行」且不恢复轮询。**一键更新前会自动关闭运行中的界面**，避免文件被占用。
- **链接指南修整（2026-12-28 本机实测）**：`huggingface.co` / `www.python.org` 本机不通，`hf-mirror.com` / `mirrors.aliyun.com` / `registry.npmmirror.com` / GitHub 正常。`#manualGuide` 顶部提示改用「自动」或「国内镜像」，Python 3.12 新增 `https://registry.npmmirror.com/-/binary/python-build-standalone/` 为国内首选（带复制按钮），python.org 标注「官方源（国内常打不开）」，预训练/分离模型的 `hf-mirror.com` 标注「国内镜像·推荐」、`huggingface.co` 标注「官方源·国内常连不上」；既有复制按钮与关键词全部保留。
- **网易云 Cookie 获取教程**：音源卡片 `#cfg-neteaseCookie` 下新增 `<details id="cookieGuide">`「怎么获取网易云 Cookie（MUSIC_U）？」：`https://music.163.com` 登录（外链 + 纯文本 URL + 复制按钮）→ `F12` → Application/存储 → Cookies → `music.163.com` → 复制 `MUSIC_U` 值或整段 Cookie（扩展 `musicU()` 自动提取，乱串拒绝）→ 粘贴并「保存设置」→「检查登录」显示昵称即成功；含过期/未登录网页版排错与隐私提示（只存本机 secret、不回显、不进清单、不发聊天）。
- **代码与测试**：`lib/engines/applio.mjs`（`applioVersion` / `fetchLatestApplioCommit` / `updateApplio`）、`actions-v5.mjs`（`updateCheck` / `update` / `uiStop`）、`page.html`、`README.md`、`lib/CONTRACT.md`；新增 `test/ui-s20.mjs`（T1–T12 离线 mock）。

## 云端引擎（自定义 HTTP 接口，S14）

**何时用**：本机没有 GPU / 不想装 Python 时，可选云端引擎：`cover`（整首翻唱）只需 FFmpeg（宿主「功能包」可装），无需本地 Python 与人声分离；`convert`（仅换声）仍需本地人声分离环境（Python / 人声分离 / 分离模型）。接口完全自选——任何实现了下面契约的自定义 HTTP 接口或第三方服务都可以填。

**配置步骤**（面板「环境与安装」）：

1. 「引擎」选「云端（自定义 HTTP 接口）」，或用「引擎预设」选「云端 · 自定义 HTTP 接口」；
2. 在 `#cloudFields` 云端接口区填：`cloudApiUrl`（接口地址，如 `https://example.com/api/cover`）、`cloudApiKey`（可选，`secret` 只存本机、不回显）、`cloudModel`（模型 / 音色名）、`cloudMode`（`cover` 整首翻唱（推荐，免本地 Python） / `convert` 仅换声（需本地人声分离））；
3. 点「测试连接」（`#btn-cloud-test`，`data-role="cloud-test"`）→ 面板调 `probe` 动作 `{ testCloud: true }`（HEAD 探地址可达，405/404/403 也算可达；5xx 报云端服务异常）；
4. 点「保存设置」后试唱。云端引擎不需要「一键安装」，音色区导入按钮禁用（云端不导入本地音色，模型/音色名直接填在「云端接口」）；训练请到对应平台 / 自带界面完成，训练后按平台说明使用。

**接口契约（与 `lib/CONTRACT.md` S14 追加逐字一致）**：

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

**缓存与实现要点**：成品缓存键在云端引擎下额外纳入 `cloudModel`、`cloudMode` 与接口地址的 host+path（不含 key / query），不同模型或模式不会复用同一缓存；`lib/engines/cloud.mjs` 导出默认引擎对象与纯函数 `buildCloudPayload` / `parseCloudResponse` / `explainCloudError`；`pipeline.testCloud()` 供面板测试连接，`probe({ testCloud: true })` 走它；云端下 `install` 返回 `{ started:false }` 且不写 `install.json`、`voices` 导入返回中文错误（`{ ok:false, message }`）。

**故障排查**：`401`/`403` 检查 API Key 是否有效、是否被服务要求其它头；`404` 检查地址路径（`/api/cover` 风格示例仅作占位）；`429` 稍后再试或检查额度；超时检查网络/代理或调大 `timeoutMin`；「云端返回的内容不是有效音频」说明服务返回的不是音频（或 base64 坏了/为空），先用 curl 验证接口响应。

**宿主功能包页展示（runtime.json）**：扩展在 `status({ bootstrap:true })`、`probe` 成功与安装完成后，把环境根与已装组件写到 `<dataDir>/runtime.json`（`label` / `dir` / `components` / `updatedAt`，不含任何密钥），宿主功能包页通过 `extRuntimes` 只读列出（`sharedDeps.status`）。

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
actions-v5.mjs           # inprocess 面板动作（status/probe/install/voices/search/account/test/job/resend）+ /sing 命令分支；把宿主 env 传进 pipeline 与 install；install 支持分步/本机文件/ui/uiPoll/uiStop/updateCheck/update 与 install.json·ui.json；voices import 支持本机路径；删除音色按 voicesOf() 后端定位
page.html                # 浅色卡片六标签页面板（只跟随宿主主题 / 分步安装与进度恢复 / 本机文件复用 / Applio 一键更新与关闭界面 / 链接实测指南 / 网易云 Cookie 教程 / 音色模型指引与复制来源 / 动态导入格式 / 共享 FFmpeg 来源 / 试唱目标 / 开放点歌开关 / 训练改走 Applio 自带界面）
lib/CONTRACT.md          # 接口契约（签名、数据目录、scene/target 规范化、S07–S20 追加）
lib/install-log.mjs      # S16：安装实时日志写入器（节流/2MB 轮转）与增量读取 readLogDelta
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
lib/engines/*.mjs        # applio / rvc-webui / svc-ddsp / sovits 四个本地引擎适配器 + cloud（云端自定义 HTTP 接口，S14）
lib/applio-prereqs.mjs   # S25：Applio 预检清单（RVC 17 + HSVC/HSPE 6）与 3.7.2 布局映射（rvc/models → models）、下载源重排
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
test/train.mjs           # S12：RVC·Applio 面板训练测试（T1–T11，离线 mock；T9 已按 S13 新训练卡同步）
test/ui-s13.mjs          # S13：分步安装 / 本机文件复用 / 结构化进度与恢复 / 标签页界面 / 训练改走引擎界面测试（T1–T12，离线 mock）
test/cloud.mjs           # S14：云端引擎（自定义 HTTP 接口，cover/convert）+ runtime.json 测试（T1–T13，离线 mock；lib/engines/cloud.mjs）
test/install-log.mjs     # S16：实时安装日志 / 依赖细粒度进度 / 取消安装 / 下载源切换 / 手动下载指南测试（T1–T14，离线 mock）
test/applio-ui.mjs       # S18：Applio 界面无窗启动 / 日志落盘 / 启动预检补齐 / 超时清理与日志尾测试（T1–T12，离线 mock）
test/ui-s19.mjs          # S19：Applio 启动补齐清单补全（refinegan 4 件）/ 活动超时 / 补齐阶段实时日志 / 防重入测试（T1–T12，离线 mock）
test/ui-s20.mjs          # S20：Applio 一键更新 / 关闭界面 / 链接指南修整 / 网易云 Cookie 教程测试（T1–T12，离线 mock）
test/ui-s25.mjs          # S25：Applio 3.7.2 布局适配（models/）+ HSVC/HSPE 预检补齐（T1–T11，离线 mock）
test/ui-s26.mjs          # S26：HSVC 补齐 spin-v2 / 关掉界面进程 UTF-8 模式 / 自动拉起默认浏览器（T1–T10，离线 mock）
test/ui-s27.mjs          # S27：界面改用 python.exe + 可见控制台窗口（不再 pythonw）（T1–T5）
```

## 许可

本扩展代码按 `LICENSE`（ISC）分发；第三方组件许可见 `THIRD-PARTY.md`。

## 界面进程管理与交互修复（S22）

- **更新 EBUSY 修复**：新增 `lib/applio-proc.mjs`（`listApplioPids` 按命令行扫描指向 `<envRoot>/Applio` 的 `python/pythonw app.py` 进程、`killApplioProcesses` 同时处理 `ui.json.pid` 与残留、`waitPidsGone` 等待退出、`stopApplioProcesses` 杀+等）。「关闭界面」/一键更新/再次打开界面前都会清理全部残留实例；`updateApplio` 替换前调用 `beforeSwap` 再清一次，`rename` 遇 EBUSY/EPERM/EACCES 自动重试（15×400ms），失败提示改为「Applio 界面进程仍占用目录（请先点「关闭界面」，或手动结束残留的 pythonw.exe 后重试）」。
- **DSH 退出自动关闭界面**：`server.mjs` 的 `stopEngineOnExit()` 在宿主退出（stdin `end`/`close`、SIGTERM/SIGINT/SIGHUP）时，若 `ui.json` 为 `ready`/`running` 或 pid 仍存活，则结束 Applio 界面进程并把 `ui.json` 写为 `stopped`（仅在宿主拉起环境 `ROOST_EXT_ID=song-cover` 生效；没有运行中界面时零开销直接返回）。
- **Cookie 检查登录**：`doAccount()` 在输入框有值时会先自动保存再检查；输入框为空且未设置时提示「还没保存 Cookie：把 MUSIC_U 粘贴到上方输入框，再点『检查登录』（会自动保存）」。`#cookieGuide` 教程改为多浏览器通用写法（Network 请求头 / `>>` 折叠的 Application / Firefox 存储 / 浏览器站点数据），并提示 HttpOnly。
- **引擎切换交互**：切换引擎/后端/引擎预设/云端模式后标记未保存：显示 `#engineDirtyHint`「已切换引擎/后端，尚未保存…（原引擎的文件不会被删除）」，旧就绪灯 `.stale` 变淡、`#readyHint` 改为提示；点「保存设置」后自动刷新新引擎就绪项。预设切换也会置 `cfgDirty`。

## 依赖安装期间轮询防超时（S23）

- deps 步骤的目录大小统计（`dirSizeOf`）改为**带时间预算遍历**：每 64 项检查一次耗时，超预算（默认 80ms）返回 `-1` 丢弃本轮，不再在巨大 `site-packages`/`uv-cache` 上同步遍历几十秒阻塞扩展事件循环（此前会导致面板 `/roost/api/quick` 20 秒超时报「请求超时或页面已切离，请重试。」，即使后台安装其实在正常进行）。
- `createDirSampler` 只缓存完整遍历的结果；`createDepSizeTracker` 封装 base/去抖/速度，`depsDetail` 读缓存不触发遍历；没有完整样本时仍靠 pip/uv 输出解析显示阶段/当前包/包序号。
- 面板 `pollInstall` 偶发超时不再立刻判死：连续 3 次失败才停轮询报错，中间显示「面板响应慢，正在重试…」；`doInstall` 开始时重置失败计数；刷新/重开页面仍会自动接上最新安装状态。

## 下载进度实时流式上报（S24）

- `lib/dl-progress.mjs`（新）：`createProgressParser` 把 `fetch_file.py` 每 2 秒 flush 的 `progress <done> <total>` 行按块实时解析并去重；`createLineSplitter` 把原始 stdout 按行切分；`parseProgressLine`/`safeCall`。
- `lib/downloader.mjs`：`runPython` 增加 `onStdout` 流式回调；`fetchFile` 同时喂给进度 parser 与原始行 splitter，并支持 `onRawLine`。**大文件下载期间每 2 秒就有新进度**（不再等文件下完才一次性报进度），面板活动超时不再误报「180 秒没有新进展」。
- **原始输出进日志**：`ensureUiPrereqs` 把下载器原始行（`progress ...` / `retry ...` 等）经 `opts.onLog` 写入 `applio-ui.log`，面板实时日志里同时能看到原始行与「补齐 i/N：文件（%）」摘要。

## Applio 3.7.2 布局适配与 HSVC/HSPE 预检补齐（S25）

- **背景**：Applio 3.7.2 把权重从 `rvc/models/` 迁到 `models/`（`models/pretraineds/rvc/hifi-gan`、`models/pretraineds/rvc/refinegan`、`models/pretraineds/hsvc`、`models/predictors`、`models/embedders/contentvec`），预检脚本迁到 `backend/lib/tools/prerequisites_download.py`。旧清单仍认 `rvc/models/`，导致更新后重复下载 15 个文件；HSVC 训练（`hsvc.cli prepare` 默认 `--f0-method hspe` + `ensure_pretrained('HSVC')`）还缺 HSPE 2 件与 HSVC/HSTTS 预训练 4 件，缺失时 hsvc 包直连 huggingface.co 超时 → 训练报「Preparation failed for HSVC model …」。
- **新模块 `lib/applio-prereqs.mjs`**：`PREREQS`（RVC 17 项 win / 15 项非 win，不变）+ `HSVC_PREREQS`（6 项：`hspe_offline.onnx`、`hspe_fast.onnx` 来自 `IAHispano/HSPE`，`HSVC-Base-48k_v5_21M.pth`、`_d.pth`、`_ref_encoder.pth`、`HSTTS-Base-48k_v5_31M.pth` 来自 `IAHispano/Applio` 的 `Resources/hsvc/`，sha256 均与 hsvc 包 `hub.py` 官方值一致）。`prereqLayout(root)`（存在 `<root>/Applio/models` → `'models'` 新布局，否则 `'legacy'`）、`mapPrereqRel(rel, layout)`（5 类前缀映射，`ffmpeg.exe`/`ffprobe.exe` 留在 Applio 根）、`prereqUrls(hfRel, repo, mode)`（按条目仓库拼 URL + 下载源重排）、`prereqRows(root)`（新布局 = PREREQS + HSVC_PREREQS）、`missingPrereqs(root)`、`sourceUrls`、`prereqCompatNote`；`applio.mjs` 原样再导出，既有导入路径不变。
- **`lib/engines/applio.mjs`**：`ensureUiPrereqs` 与安装第 5 步 `prereqs` 按布局映射目标路径与 URL（新布局写 `models/…`，不再写 `rvc/models`；HSVC 扩展项仅新布局下载）；`probe(root)` 按布局看 `rmvpe`/`contentvec`；`checkApplioCompat` 两处预检脚本位置都认，且只把清单里真正列出的远端目录算「新增项」（3.7.2 不再误报）；`updateApplio` 保留用户数据时新增 `models`（与 `rvc/models` 并存）。
- **`lib/train.mjs`**：训练 preflight 的 `rmvpe`/`contentvec`/`pretrainedG`/`pretrainedD` 按布局取路径。
- **怎么用**：更新到 Applio 3.7.2 后点「一键安装」或「打开 Applio 界面」（带 `prefetch`）即会自动把缺失的 HSPE/HSVC 文件经 hf-mirror 补齐（约 245 MB，带 sha256 校验）；补齐后 HSVC 训练（prepare/train）不再访问 huggingface.co。
- **测试**：新增 `test/ui-s25.mjs`（T1–T11 离线 mock：布局检测与映射 / HSVC_PREREQS 内容与官方 sha / missingPrereqs 新旧布局 / prereqUrls / ensureUiPrereqs 补齐与失败 / 安装第 5 步落盘 / probe / 更新兼容与 `models` 保留 / 干净 HEAD 回归锁 / 真机声明 + 无 CRLF）。

## HSVC 训练补齐 spin-v2 · 音频设备报错 · 自动拉起浏览器（S26）

- **HSVC 训练仍报 `Preparation failed`**：`core.py` 的 HSVC prepare 默认 embedder 是 `spin-v2`，只有 `models/embedders/spin-v2/pytorch_model.bin` 存在时才用本地目录，否则 `hsvc.hub.load_embedder` 直连 huggingface.co 下载（中文 Windows 上必超时）。`HSVC_PREREQS` 追加 spin-v2 两项（`embedders/spin-v2/pytorch_model.bin`、`config.json`，sha256 `9a9ac0be…`/`8d3fbf68…`，已用 hf-mirror 实下核对），新布局清单变为 25(win)/23(非 win) 项，落 `models/embedders/spin-v2/`。
- **`An error occurred while querying the audio device: 'utf-8' codec can't decode byte 0xc2 …`**：Applio 配置 `realtime.asio_enabled=true` 时 `platform_config()` 设 `SD_ENABLE_ASIO=1`，sounddevice 用 `locale.getpreferredencoding()` 解码 ASIO 设备名（中文 Windows 是 GBK 字节）；扩展之前用 `PYTHONUTF8=1` 拉起界面，UTF-8 模式下该方法返回 `utf-8` → 解码失败 → 设备列表为空。`openApplioUi` 的 spawn env 改为 `PYTHONIOENCODING=utf-8` + 显式 `PYTHONUTF8=0`（日志仍是 UTF-8，locale 仍是 cp936，ASIO 设备名正常解码，共 35 个设备）。
- **点「打开 Applio 界面」不自动拉起浏览器**：宿主 webview/沙箱 iframe 里 `window.open` 可能被拦截（返回 null），空白窗口没开、地址也不会跳转。面板 `doOpenUi` 检测到 `!win` 时给 `{ ui:true }` 传 `openBrowser: true`；扩展在界面就绪时用系统默认浏览器打开（新增命名导出 `openInBrowser(url, opts)`：win32 `cmd /d /c start "" <url>`、darwin `open`、其它 `xdg-open`，只接受 http/https），`ui.json` 记 `opened`；启动中重复点击用 `pendingOpenBrowser` 记住，就绪时补开一次。`window.open` 可用时仍走原来的预占窗口 + 跳转，不重复开两个。
- **测试**：新增 `test/ui-s26.mjs`（T1–T10）；`test/applio-ui.mjs`、`test/ui-s13.mjs` 中 `PYTHONUTF8` 断言由 `'1'` 改为 `'0'`，`test/ui-s25.mjs` 的清单计数同步为 8 / 25 / 23。


## Applio 界面改用可见控制台窗口（S27）

- **背景**：S18 为“不弹终端窗口”把界面进程换成 `pythonw.exe`。实测 `pythonw` 没有控制台，且它派生的训练子进程拿不到 stdio（`sys.stdout/stderr = None`）：Applio 的 `TerminalCapture` 重定向后的句柄不可继承 → `hsvc.cli train` 里的 `tqdm` 直接抛 `AttributeError` 以退出码 1 静默退出、traceback 也打不出来，于是面板只显示「HSVC training failed…Please check the console logs」而日志里什么都没有。
- **修复**：`resolveUiSpawnCmd` 不再把 `python.exe` 换成 `pythonw.exe`（原样返回）；`defaultSpawnDetached` 改为 `detached: true` + `windowsHide: false` + `stdio: 'ignore'`，即用 `python.exe` 开一个**独立可见的控制台窗口**（实测子进程 `sys.stdout.isatty() = True`、`GetConsoleWindow` 可见），Applio 与 `hsvc.cli train` 等子进程的实时输出/报错直接显示在这个控制台窗口里。启动进度文案改为「正在启动 Applio 界面（控制台窗口）…」。
- **注意**：界面进程的 stdout 不再重定向到 `applio-ui.log`（控制台接管输出；面板的启动日志只保留扩展自己的进度行，`o.logFile` 仍兼容传入但默认实现忽略）。
- **测试**：新增 `test/ui-s27.mjs`（T1–T5：不再换 pythonw / spawn 选项 / 控制台真机冒烟 / 回归锁 / 真机声明 + 无 CRLF）；`test/applio-ui.mjs` T4 与 `test/ui-s19.mjs` T3 断言按新行为更新。


## 控制台窗口改为 cmd start 启动，日志真正可见（S28）

- **现象**：S27 后窗口能弹出来，但里面一片空白。原因：Node 直接 `spawn(python.exe, …, { stdio: 'ignore' })` 时，libuv 会把子进程的 stdio 绑到 `NUL`（`GetConsoleWindow` 有窗口但 stdout 是 NUL/管道，`GetConsoleMode=0`），Applio 的 `TerminalCapture` 只能退回到写 NUL/管道，日志全丢。
- **修复**：win32 下 `defaultSpawnDetached` 改为 `cmd.exe /d /c start "" /wait <python.exe> <args...>`（仍 `detached:true`、`windowsHide:false`、`stdio:'ignore'`）。`start` 会给 python 建一个真正的控制台（实测 `GetConsoleMode(stdout)=1`、`isatty=True`、窗口可见），Applio 的 `TerminalCapture` 走 `WriteConsoleW` 回显，`hsvc.cli train` 等子进程输出同样显示在窗口里；`/wait` 让 cmd 等 python 退出才退出，`child.pid`（cmd）仍可用于判活与 `taskkill /T` 杀进程树。
- **测试**：`test/ui-s27.mjs` T1/T3 与 `test/applio-ui.mjs` T4 追加 cmd start 断言（T3 真机冒烟改为校验 `cm=1` 真实控制台句柄）。

## 音色页修复与 Applio 训练产物自动发现（S29）

- **修复**：`page.html` 的 `action()` 原来用 `plain(out.data)` 校验返回，而 `plain` 排除数组；`voices {op:'list'}` 与 `search` 返回数组 → 导入音色后刷新列表/搜索报「动作返回的数据格式异常，请检查扩展版本」。改为同时放行 plain 对象与数组（仍拒绝 null/原始值）。
- **自动发现**：`lib/engines/applio.mjs` 新增 `discoverVoices(root)`：扫描 `<envRoot>/Applio/logs/<模型名>/<模型名>.pth`（主模型 >1MB，天然排除 `*_d.pth` 判别器与 `*_<N>e_<M>s.pth` 中间权重），返回 `{ id, engine, backend, pth, index, hasIndex, imported, size, mtime }`；`imported` 按 `<envRoot>/models/<模型名>.pth` 是否存在判断。
- **动作**：`voices` 动作新增 `op:'discover'`（当前引擎为 applio 时返回发现列表，否则 `[]`）与 `op:'import-discovered'`（`ids: [...]`，把主 pth 与可选 index 原子复制到 `<envRoot>/models/`；已存在跳过并提示；不存在的 id / 非 applio 引擎抛中文错误）。
- **页面**：音色页新增「Applio 训练产物（N）」折叠区块（`#discoveredBox` / `#discoveredList` / `#btn-import-all-discovered`）：进入音色页与刷新列表时拉取发现列表，逐条「导入」或「全部导入」，已导入项标「已导入」，含索引标「含索引」。
- **测试**：新增 `test/ui-s29.mjs`（T1–T6 离线 mock）。

## 架构精简：只保留 Applio 与云端（S30）

- 引擎 `rvc-applio` 改名 `applio`（文件 `lib/engines/applio.mjs`，id / backend 均为 `applio`；`rvcBackend` 选项只剩 `applio`，旧配置里的 `rvc-webui` / `svc` 一律回退到 Applio）。
- 删除 `rvc-webui` / `svc-ddsp` / `sovits` 三个引擎与内置训练 `lib/train.mjs`（训练改用 Applio 自带界面，音色页用 S29 自动发现导入）。
- 保留：Applio 一键安装 / 预检 / 3.7.2 布局适配 / 打开界面 / 进程清理 / 一键更新、云端引擎（自定义 HTTP 接口，S14）、S29 自动发现导入。
- `plugin.json` 的 23 个 config 键与 9 个 actions 保留（宿主契约不变）；`engine.options` 改为 `["rvc","cloud"]`，`rvcBackend.options` 改为 `["applio"]`；`svcBackend` / `svcVoice` 键保留但不再使用。
- `server.mjs` 的 MCP 工具 `engine` 枚举改为 `["rvc","cloud"]`；`actions-v5` 去掉 `train-*` 分支与 `status.train`。
- 测试：`engines` / `contract` / `cloud` / `align` / `model-guide` / `ui-s13` 同步；删除 `test/train.mjs`。

## 页面精简为单页（S31）

- 页面改为单页顺序卡片（对齐 aurabot 的单页翻唱形态）：**翻唱（引擎/安装/云端/更新/打开 Applio 界面）→ 音色模型（导入/发现一键导入/删除）→ 声音（变调/声线/时长/音量）→ 网易云（Cookie/检查登录）→ 试唱（搜索/结果/历史）**。
- 删除：6 标签页（engine/voices/train/sound/source/test）、训练卡（`#trainCard`）、手动下载/离线安装指南（`#manualGuide`）、来源清单（`#btn-copy-sources`/`SOURCES_TEXT`）、SVC/WebUI/DDSP/so-vits 的引擎选项、引擎卡片、字段与音色提示；`showTab` 保留为空实现。
- 「打开 Applio 界面/复制界面地址/关闭界面」移入「翻唱」卡片内的「训练音色：打开 Applio 自带界面」折叠区（`#applioUiBox`）。
- 引擎下拉只留 `rvc`（Applio 本地）与 `cloud`（云端接口）；`#engine-preset` 只留 `applio` / `cloud` 两项；`rvcBackend` 固定 `applio`；`data-cfg` 仍映射 23 键中的实际使用项。
- 测试更新：`panel` / `ui-s10` / `ui-s13` / `ui-s17` / `ui-s20` / `ui-s22` / `ui-s29` / `model-guide` / `install-log` / `cloud` / `applio-ui` 页面静态断言同步为单页精简版。

## 试唱失败根因修复与错误透出（S32）

- **根因 1（人声分离）**：扩展进程 PATH 不含 venv Scripts，`makeSeparator` 用裸名 `audio-separator` → spawn ENOENT → 分离目录为空、换声从未开始。新增 `separatorExeOf(c, dir, env)`：`cfg.separatorExe > env.SONG_COVER_SEPARATOR > <envRoot>/env/Scripts/audio-separator.exe（posix: bin/audio-separator）> 裸名`。
- **根因 2（混音）**：共享 FFmpeg（N-92722，2018 版）的 `amix` 不支持 `normalize=0` → `Option 'normalize' not found`。`audio.mixArgs` 改为旧版兼容写法：`amix=inputs=2:duration=longest,volume=2,alimiter=limit=0.95`（旧版 amix 默认按输入数均分，`volume=2` 恢复原比例；新版一致）。
- **错误透出**：新增 `lib/studio-errors.mjs`：`explainError` 已知模式翻中文（含 audio-separator ENOENT），未知返回脱敏原文（不再统一糊成「换声没有完成」）；`failureReason` 给聊天简短原因；`applio.explainError` 委托它。
- **stage / 日志**：失败历史记录 `stage`（失败阶段）+ `detail`（脱敏原文）+ `message`（中文解释），面板「最近任务」显示 `[阶段] 原因 · 原文摘要`；任务日志落盘 `<dataDir>/logs/job-<taskId>.log`（完成/失败阶段与原始错误）。
- **真机验证**：用本机真实 env 跑通 分离(148s, 21MB×2) → 换声(9.6MB converted) → 混音(21MB mixed) → encodeSilk(506900 bytes, 120s)。
- 测试：新增 `test/ui-s32.mjs`（T1–T6）；`test/audio-layer.mjs` 同步 mixArgs 断言。

## 恢复多标签页 + 训练产物/HSVC 区分 + 质量对齐（S33）

- **页面恢复多标签页（撤销 S31 单页）**：恢复 6 标签页（环境与安装 / 音色 / 训练 / 声音 / 音源 / 试唱）与 `showTab` 的 `data-panel` 切换，恢复训练卡 `#trainCard`（打开/复制/关闭 Applio 界面）、手动下载指南 `#manualGuide`、来源清单 `#btn-copy-sources`；保留 S30 精简（页面不再出现 SVC / RVC-WebUI / DDSP-SVC / so-vits-svc 的选项、卡片、字段与提示；引擎预设只留 `applio` / `cloud`）与 S32 的 `renderHistory` stage/detail。
- **RVC 训练产物发现与导入**：`lib/applio-discovered.mjs` 的 `discoverVoices(root)` 除主模型 `<名>/<名>.pth`（HSVC）外，还识别 RVC 训练导出 `logs/<名>/<名>_<epoch>e_<step>s.pth` 并取 epoch/step 最大的一个；`G_*.pth`（含优化器的训练检查点）与 `D_*.pth`（判别器）不匹配文件名天然排除；「水月rvc」这类目录现在会出现在「Applio 训练产物」并可一键导入（导入后 `models/<名>.pth` + `<名>.index`）。
- **HSVC / RVC 区分**：新增 `lib/pth-meta.mjs`（纯 Node 读 `.pth` zip 里的 `archive/data.pkl`，不起 Python、不加载权重）：`architecture`（`hsvc` / `rvc`）、`version`（`v1`/`v2`）、`embedderModel`、`embeddedIndex`（`feature_index`）。`applio.voices()`、`discoverVoices()`、`actions-v5` 的 `voicesOf()`、`pipeline.status().voices` 都带 `architecture`；页面音色下拉显示「HSVC · 水月友希」「RVC · 水月rvc」，音色列表与训练产物列表按 `HSVC 音色` / `RVC 音色` / `其他音色（未识别架构）` 分组。
- **试唱质量对齐 aurabot 与 Applio 官方文档**：
  - `pipeline.cutSong` 截取改为 44.1 kHz、保留声道、`-ss/-t` 放在 `-i` 前（与 aurabot 一致）；此前降成 16 kHz 单声道导致分离和换声都拿不到高频。
  - `applio.convert` 的 `--f0-method` 改为 `auto`（Applio 默认：RVC 走 RMVPE，HSVC 额外用 SwiftF0 复核不确定音高；写死 `rmvpe` 会跳过 HSVC 音高修正）。
  - 按 docs.applio.org HSVC 指引：HSVC 模型 `--index-rate 0.3`（RVC 保持 0.5）；无外部 `.index` 但模型内嵌 `feature_index` 时也开 `index-rate`（`index-path` 传空）以启用内嵌索引；把模型记录的 `embedder_model` 传给 `--embedder-model`（HSVC `spin-v2`、RVC `contentvec`）。
  - 缓存键前缀升到 `v2`，旧的 16 kHz 低质缓存不再命中。
- **验证**：新增 `test/ui-s33.mjs`（T1–T7：pth 元数据、发现、convert argv、cutSong/缓存键、页面静态、actions-v5 集成、回归锁）；`engines` / `cloud` / `model-guide` / `ui-s10` / `ui-s13` / `ui-s22` 同步；6 项改坏实证均变红。

## 点歌权限分级 + 声音页对齐（S34）

- **限制点歌权限**：`plugin.json` 新增配置 `ownerOnly`（布尔，默认 `true`，label「限制点歌权限」，hint「翻唱需要助手及以上；开启后仅限主人、管理员或单独授权的用户。」）；`ui.commands` 的 `sing` 去掉清单静态 `ownerOnly: true`，并补别名 `翻唱`（对齐 aurabot：`/sing`、`/点歌`、`/唱`、`/翻唱`），命令仍直连扩展 `test` 动作、不经过模型。
- **权限判定**：新增 `lib/sing-perm.mjs`（`singAllowed({ ownerOnly, who })`，纯函数）：框架等级数字越小越高（0 主人 / 1 管理员 / 2 群管 / 3 助手 / ≥4 普通成员，9999 无权限）。`ownerOnly` 开启仅 `level ≤ 1`（主人、管理员）可用；关闭后 `level ≤ 3`（助手及以上）可用；普通成员始终拒绝；查不到档位/等级非法一律拒绝（fail-closed）。拒绝文案区分「仅限主人或管理员」「需要助手及以上」「查不到权限等级」。
- **查档位**：`lib/sender-role.mjs` 新增 `resolveSender({ apiUrl, token, msg, fetchImpl })`：`POST ${base}/roost.call` → `{ method: 'roles.resolve', params: { userId, kind, chatId, groupId, guildId, channelId } }`（复用已有 `message:write` scope，无需扩权限）；`actions-v5` 的 `runSingCommand` 在参数解析与目标校验之后调用 `gateSing`（`lib/sing-perm.mjs`），拒绝时不入队。
- **声音页文案/控件对齐 aurabot**（`page.html`「声音」标签页）：开关行（开放点歌 / 自动定变调 / 限制点歌权限）+ 音色下拉（`cfg-rvcVoice`，选项来自音色库并带 `HSVC / RVC` 标签，空列表显示「还没有模型」）+ 她的声线 + 滑杆与读数（默认变调 ±N 半音、语音条最长 N 秒、人声音量/伴奏音量百分比）+「截哪一段」选项改为「副歌附近 / 从头开始」并补说明；`readCfgValue` 把 `range` 读成数字，`writeCfgValue` 给动态下拉补临时项，`syncRangeOutputs` 在读取配置与拖动时刷新读数；「超时分钟」「保留工作目录」移入「高级」。
- 测试：新增 `test/ui-s34.mjs`（T1–T6）；`commands.mjs` T1/T4 增补权限矩阵；`applio-ui` / `cloud` / `feedback` / `model-guide` / `ui-s10` / `ui-s13` / `ui-s19` / `ui-s20` 的 config 键断言更新为 24 键（含 `ownerOnly`）。

## AI 翻唱：进度与按次参数（S35）

- **进度**：新增 `lib/progress.mjs`（`stageProgress` 阶段权重表、`progressOf`、`queueWithPos`）；`lib/queue.mjs` 的 `current` 记 `stageStartedAt`（`setStage` 时刷新），排队项带 `taskId` 与 `pos`；`pipeline.status()` 的 `current` 带 `progress`（0–100 阶段估算）/`elapsedMs`/`stageElapsedMs`/`queuePos`，并在本进程无任务时回退读 `<dataDir>/jobs/state.json`（`/sing` 在 inprocess 进程跑时 MCP 的 `song_status` 也能看到同一任务与进度）；`history` 行带 `voice`/`pitch`/`cached`（失败行也带尝试的音色/音高与 `cached:false`）。
- **按次参数**：MCP `song_cover` 新增 `selfVoice`（`female`/`male`）、`maxVoiceSec`（30–300 整数）、`clipStart`（`auto`/`head`）、`vocalVolume`（0.2–2）、`instVolume`（0.1–2）。只影响本次任务（`job.overrides` 叠到配置副本，不写全局配置）；非法值中文拒绝；参与截取（`validateSongClip` 上限取按次 `maxVoiceSec`）、定调（`selfVoice`）、混音（音量）与缓存键（前缀升 `v3`，音量进键）。
- **等待**：MCP `song_status` 新增 `taskId`（返回 `task.state` = `queued`/`running`/`done`/`unknown`，附 `pos`/`current`/`result`）与 `waitSec`（0–60 秒：有 `taskId` 等到任务进历史，否则等到阶段变化或任务结束）；`song_cover` 新增 `waitSec`（入队后最多等这么多秒，返回 `done`/`result`）。
- 测试：新增 `test/ui-s35.mjs`（T1–T7）。

## 残留任务状态过滤 + MCP 子进程 ffmpeg 兜底（S36）

- **残留任务状态过滤**：`jobs/state.json` 写入时带 `pid` 与 `updatedAt`；读取（`lib/queue.mjs` 的 `readQueueState` / `snapshotStale`）时若写入进程已退出、或旧格式无 pid 且最后活动超过 2 小时，视为残留并忽略（`current: null`、队列空）。`lib/pipeline.mjs` 的 `queueView` 与 `actions-v5.mjs` 的 `status` / `job` 都走这套判定，进程崩溃/被杀后不会再一直显示「排队中」。
- **MCP 子进程 ffmpeg 兜底**：宿主 `ext-launcher` 拉起 MCP 子进程时只透传白名单 env，不带 `ROOST_DEPS_DIR`；`server.mjs` 现在通过 `config.mjs` 的 `sharedDepsDir()` 在缺失时按安装布局回退 `<launcher>/deps`，`song_status` 的 `parts.ffmpeg` 与分离器 PATH 注入恢复正常。
- **契约测试数据隔离**：`test/contract.mjs` 的 `rpcSession` 为每次会话建临时沙箱并注入 `SONG_COVER_DATA_DIR` / `ROOST_LAUNCHER_DIR` / `ROOST_DEPS_DIR`，本机已装扩展时不再往真实 `extension-data` 入队「测试歌」，`contract` T4 与连带的 `align` / `panel` 回归锁全绿。
- **验证**：新增 `test/ui-s36.mjs`（T1–T5）；全量 31 套全绿；5 项改坏实证均变红。

## 首次发布 0.9.0（S37）

- `plugin.json` 版本定为 `0.9.0`（首个公开版本）；`index.json` 同步为 0.9.0，展示文案/标签以当前 `plugin.json` 为准（Applio 换声 + 云端接口，不再出现已移除的 SVC/WebUI/DDSP/so-vits）。
- 本版包含 S01–S36 全部能力：Applio 一键安装与更新、音色自动发现/一键导入、HSVC/RVC 区分、多标签页面板、声音页与 aurabot 对齐、点歌权限分级（`ownerOnly` + 宿主等级）、`/sing`（别名 `/点歌` `/唱` `/翻唱`）直连、MCP 工具（`song_cover` / `song_status` / `voice_convert`）与按次参数/进度/等待、残留任务状态过滤与 MCP ffmpeg 兜底。
- 发布前验证：插件内 31 套测试全绿；`build-index.mjs --check` 通过。

## AI 侧精简 + 失败提示加固 + 任务与产物页（S38）

- **AI 不再看/选音色，也不再轮询进度**（对齐 aurabot）：
  - `song_cover` 去掉 `voice`、`waitSec` 参数，描述明确「用面板默认音色」「不要轮询进度，做好会直接发语音/失败会发提示」「群聊 chatId 传 `group:<群 openid>`，私聊传对方 openid」。
  - `song_status` 去掉 `taskId`/`waitSec`，只返回最小就绪视图 `{ ready, enabled, engine, missing, message }`（不返回音色、进度、队列、历史、路径）。
  - `voice_convert` 去掉 `voice` 参数，固定用面板默认音色。
  - 删除 `lib/wait-status.mjs`，新增 `lib/ai-status.mjs`（`aiStatus` / `statusTool`）。
- **失败提示加固**：`noticeFail` 改为固定短句 `「标题」：原因`（不再依赖 `llm.text`）；`makeNotice` 复用 `normalizeTarget`（群聊 `group:` / 私聊 openid 都发对）并检查 `/v1/send` 响应，失败写日志；任务日志补「来源会话」。
- **历史与产物数据**：历史行（成功/失败/试运行）补 `chatId`；缓存 meta 补 `title`/`chatId`/`durationSec`；`pipeline` 新增 `listArtifacts()` / `deleteArtifact(name)` / `clearArtifacts()`（合并 `jobs/<taskId>.json` 快照得出标题、来源会话、音色、变调、时长、可重发）；`actions-v5` 的 `job` 动作新增 `op: 'overview' | 'artifacts' | 'delete-artifact' | 'clear-artifacts'`（默认行为不变）。
- **面板新增第 7 个标签页「任务与产物」**：当前任务阶段/进度条/耗时/队列、历史任务（含来源会话与重发）、产物管理（列表、单条重发/删除、清空产物、占用统计）；切到该页或任务进行中自动刷新。
- **宿主配合**：dsh-roost 场景提示新增「扩展工具要回传这个会话时，chatId 填 `group:<群 openid>` / 私聊 `<openid>`」，AI 原样抄即可。
- **验证**：新增 `test/ui-s38.mjs`（T1–T4）；`feedback` / `ui-s35` / `ui-s36` / `ui-s13` 同步；全量 32 套测试全绿。

## 0.9.1（S39）

- 版本号升为 **0.9.1**（`plugin.json` 与相关测试断言同步；`index.json` 重建收录）。
- 合并 S38 改动：AI 侧去掉音色与进度等待（对齐 aurabot）、失败提示固定短句并加固投递、面板新增第 7 标签页「任务与产物」、宿主场景提示给出可复制 `chatId`。
- 修复「任务与产物」页：任务/产物表格加 `.tablewrap` 横向滚动容器 + `colgroup` 定宽 + 单元格长串换行 + 操作列不换行，解决列被挤成竖排/错位；历史任务支持逐条「删除」和「清空历史」（`job` 动作新增 `op: 'delete-history' | 'clear-history'`，`pipeline.deleteHistory/clearHistory` 以磁盘 `history.json` 为准读写，跨进程不会把已删记录写回）。

## S40（2026-12-31）：被动回复透传 + 发送失败保留快照

- **被动回复**：`lib/delivery.mjs` 的 `sendVoice` 支持透传 `msgId` / `receivedAt` / `eventId` / `passive`；`pipeline.makeRun` 优先用触发消息的 `msgId + receivedAt`，没有时传 `passive: true` 让宿主自动取该会话最近一条用户入站消息；`/sing` 命令把 `msg.msgId` / `msg.at` 传给 `pipeline.request`；重发与失败提示 `/v1/send` 也带 `passive: true`。
- **发送失败仍可重发**：`jobs/<taskId>.json` 任务快照改为 `produce` 拿到成品后、`sendVoice` 之前写入；发送失败（如群没有 `group_push` 授权）时面板「重发」不再报「成品不在了」。
- **宿主配合**：`dsh-roost` 的 `/v1/send` 新增被动回复解析（`msgId` / `eventId` / `passive: true`），账本校验同会话、非自己、60 分钟窗口内才按被动处理，被动时跳过 `group_push` 授权检查并透传 `msgId` / `receivedAt` 到 `channel.send` / `sendVoice`。
- **验证**：新增 `test/ui-s40.mjs`（T1–T4），改坏实证均变红；全量 song-cover 测试套件通过。

## S41（2026-12-31）：质量实验功能

- **RVC / HSVC 参数可调**：新增配置 `indexRate`（默认 0=自动：HSVC 0.3 / RVC 0.5；范围 0–1）、`protect`（默认 0.33；范围 0–0.5）、`f0Autotune`（默认关，开启后传 `--f0-autotune`）。`lib/applio-infer.mjs` 的 `inferParams(pth, idx, cfg)` / `inferArgs` 支持覆盖与夹紧；`applio.convert` 透传配置。
- **混音清理**：新增配置 `mixClean`（默认开）；开启时 `mixArgs` 在人声链加 `highpass=f=60` 去掉低频隆隆声（无伴奏/有伴奏两条分支都生效）。
- **SILK 采样率验证**：实测 `silk-wasm` 对 44.1 kHz WAV 编码后按 24 kHz 解码时长与频率正确（1 s/1 kHz 探针），无需额外重采样。
- **缓存**：缓存键前缀升 `v4`，纳入 `indexRate` / `protect` / `f0Autotune` / `mixClean`，改设置后旧成品不命中。
- **面板**：声音页「高级」新增 索引混合率、清辅音保护、音高校准（实验）、混音清理（实验）。
- **验证**：新增 `test/ui-s41.mjs`（T1–T4）；全量测试套件通过。

## 0.9.2（S40–S42）

- 版本号升为 **0.9.2**（`plugin.json` 与相关测试断言同步；`index.json` 重建收录）。
- **被动回复**（S40）：语音发送、重发与失败提示优先带触发消息的 `msgId` / `receivedAt`，否则传 `passive: true` 由宿主取该会话最近一条用户入站消息；成品快照改在 `sendVoice` 之前写入 `jobs/<taskId>.json`，发送失败后仍可在面板「重发」。宿主配合：`dsh-roost` 的 `/v1/send` 增加账本校验的被动回复解析（同会话、非自己、60 分钟窗口），被动时跳过群 `group_push` 授权检查。
- **质量实验功能**（S41）：新增配置 `indexRate`（默认 0=自动：HSVC 0.3 / RVC 0.5）、`protect`（默认 0.33）、`f0Autotune`（默认关）、`mixClean`（默认开，人声加 60 Hz 高通）；缓存键升 `v4` 纳入 4 个质量参数；面板「高级」区新增对应控件。
- **面板修复**（S42）：4 个新控件补默认初始值（0 / 0.33 / 不勾 / 勾选）与说明文案；配置缺键时回退控件默认值（复选框读 `defaultChecked`，避免旧配置缺键时误显勾选）。
- **验证**：新增 `test/ui-s40.mjs`（T1–T4）、`test/ui-s41.mjs`（T1–T4）；全量测试套件通过。
