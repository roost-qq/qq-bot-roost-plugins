# 第三方组件

> S03 音源与音频层迁移/复用了下列现成实现，按其许可证保留来源与声明。

| 组件 | 来源 | 许可证 | 用途 | 说明 |
|---|---|---|---|---|
| aurabot 音源/音频算法 | `aureth-labs/dsh-aurabot-qq`，`src/song/{netease,pitch,segment,zip}.js` 与 `src/song/studio.js`（clipWindow / mixArgs / ffmpeg 读取片段） | MIT，Copyright (c) 2026 Aurabot contributors | 网易云 weapi 搜歌/取链、YIN 基频、片段边界与淡入淡出、zip 读取、混音参数 | 逐函数迁移到 `lib/{netease,pitch,segment,zip,audio}.mjs`，算法与常量保留；原版权声明见上游仓库 LICENSE |
| aurabot 断点续传脚本 | `aureth-labs/dsh-aurabot-qq`，`src/song/fetch_file.py` | MIT，Copyright (c) 2026 Aurabot contributors | Python urllib 走系统代理下载、`.download` 续传、6 轮多源轮换、卡住/低速换源、sha256 校验 | 原样复制到 `vendor/fetch_file.py`，仅将工作树 CRLF 统一为 LF；由 `lib/downloader.mjs` spawn 调用 |
| silk-wasm | idranme（npm `silk-wasm` 3.7.1），经本仓 `plugins/voice-reply/vendor/silk-wasm/` 复用 | MIT，Copyright (c) 2024 idranme | WAV → SILK 语音条编码与自解码验电平 | `index.mjs` / `silk.wasm` / `LICENSE` 三文件原样复制到 `vendor/silk-wasm/`，不新增 npm 依赖 |

| aurabot RVC/Applio 安装与推理 | `aureth-labs/dsh-aurabot-qq`，`src/song/studio.js`：`runInstall`（六步安装编排：uv venv / 固定 commit 源码 zip / torch+RVC+人声分离 / ffmpeg / 预训练文件 / 分离模型）、`convert`（`core.py infer` 参数）、`explainError`（报错翻中文）、`INSTALL_STEPS`、`APPLIO_COMMIT` | MIT，Copyright (c) 2026 Aurabot contributors | RVC 默认后端 `lib/engines/rvc-applio.mjs` 的安装步骤、推理 argv 与报错映射 | 按 S04 迁移：固定 commit `c817f1f83f689ef72e0dfeb1c17ae990b9248506` 原样保留；下载/解压改复用本仓 S03 的 `fetchFile` / `readZip`；引擎二进制与模型不入库 |
| DDSP-SVC 6.3 命令行接口 | `yxlllc/DDSP-SVC` v6.3 `main_reflow.py` | MIT | SVC 默认后端 `lib/engines/svc-ddsp.mjs` 的 `-i/-m/-o/-k/-id/-step/-method rk4` 推理参数 | 仅按官方 README 描述调用与给出安装步骤（Python 3.11 + CUDA 13 + torch 2.9.1）；引擎与预训练不入库，不自动降级、不支持无显卡伪装 |
| so-vits-svc 4.x 命令行接口 | `svc-develop-team/so-vits-svc` 4.x `inference_main.py` | MIT | 兼容后端 `lib/engines/sovits.mjs` 的 `-m/-c/-n/-t/-s` 推理参数与 `raw/` 输入约定 | 已归档项目，仅兼容用户自有模型；whisper-ppg 需 `--clip 25 -lg 1`（已写入代码注释）；不自动安装 |

模型权重、参考音频与 GPT-SoVITS / DDSP-SVC / Applio 等引擎本身**不在分发包中**，
各自许可证由相应提供方说明；本扩展只负责按用户配置调用。

| aurabot S07 安装/排序/缓存行为迁移 | `aureth-labs/dsh-aurabot-qq`（v2），`packages/modules/song/studio/env/install.ts`（安装步骤/镜像常量 `TORCH_INDEX` `TORCH_CPU_INDEX` `CN_PYPI` `CN_TORCH` `CN_PYTHON` / `SEPARATOR_FILES` 分离模型地址与 sha256 / `download_checks.json` 多源 / `checkRoot` `listDrives`）、`packages/modules/song/studio/studio.ts`（`runInstall` 196-420、`noVocals` 110-135/627-660、`pruneCache` 调用 945）、`packages/modules/song/studio/vocal/audio.ts`（`rankCandidates` 正则 23-29）、`packages/modules/python/index.ts` 与 `uv.ts`（`ensureUv`/`prepare`/`installUv` 与 uv wheel 来源） | MIT，Copyright (c) 2026 Aurabot contributors | 一键安装真装（uv/venv/镜像/分离模型 sha256）、挑歌排序 `lib/rank.mjs`、无人声记忆与缓存上限、环境探测 `lib/envcheck.mjs` | 按行为迁移到 `lib/engines/rvc-applio.mjs`、`lib/rank.mjs`、`lib/envcheck.mjs`、`lib/pipeline.mjs`；下载/解压/读 zip 复用本仓 `fetchFile`/`readZip`；uv 0.13.5 wheel 与模型权重不入库 |

| aurabot S08 `/sing` 指令解析迁移 | `aureth-labs/dsh-aurabot-qq`（v2），`packages/modules/song/audio/command.ts` 的 `parseSingRequest`（末尾选项循环：开始=/时长=/±变调、错误文案）与 `packages/modules/song/config.ts` 的 `enabled`/`ownerOnly` 语义、`packages/modules/song/index.ts` 的 `ctx.command('sing …')` | MIT，Copyright (c) 2026 Aurabot contributors | 聊天指令 `parseSingCommand`（`lib/sing-command.mjs`）、`plugin.json` 的 `ui.commands` 声明与 `enabled` 默认值 | 按行为迁移到 `lib/sing-command.mjs`；新增 `chatIdFromMsg` 与 `SING_USAGE` 为本仓扩展约定；不引入上游依赖 |

| aurabot S09 唱完调心情与失败话术迁移 | `aureth-labs/dsh-aurabot-qq`（v2），`packages/modules/song/feedback.ts` 的 `failPrompt` / `cleanFailLine` 与 `packages/modules/song/index.ts` 的 `nudgeMoodAfterSong` / `onSung` / `say` | MIT，Copyright (c) 2026 Aurabot contributors | 失败提示 prompt 与清洗 `lib/feedback.mjs`；`lib/pipeline.mjs` 的唱完调心情与失败话术回退 | 按行为迁移：心情尺度由 aurabot 5..100 的 `+8` 换算为宿主 -1..1 的 `+0.2`（宿主 `POST /v1/mood/nudge`，单次上限 ±0.5）；`ctx.think` 换成宿主 `POST /v1/llm.text`（`agent:write`，30 秒超时） |
