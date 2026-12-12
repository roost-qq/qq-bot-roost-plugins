# 第三方组件

> S03 音源与音频层迁移/复用了下列现成实现，按其许可证保留来源与声明。

| 组件 | 来源 | 许可证 | 用途 | 说明 |
|---|---|---|---|---|
| aurabot 音源/音频算法 | `aureth-labs/dsh-aurabot-qq`，`src/song/{netease,pitch,segment,zip}.js` 与 `src/song/studio.js`（clipWindow / mixArgs / ffmpeg 读取片段） | MIT，Copyright (c) 2026 Aurabot contributors | 网易云 weapi 搜歌/取链、YIN 基频、片段边界与淡入淡出、zip 读取、混音参数 | 逐函数迁移到 `lib/{netease,pitch,segment,zip,audio}.mjs`，算法与常量保留；原版权声明见上游仓库 LICENSE |
| aurabot 断点续传脚本 | `aureth-labs/dsh-aurabot-qq`，`src/song/fetch_file.py` | MIT，Copyright (c) 2026 Aurabot contributors | Python urllib 走系统代理下载、`.download` 续传、6 轮多源轮换、卡住/低速换源、sha256 校验 | 原样复制到 `vendor/fetch_file.py`，仅将工作树 CRLF 统一为 LF；由 `lib/downloader.mjs` spawn 调用 |
| silk-wasm | idranme（npm `silk-wasm` 3.7.1），经本仓 `plugins/voice-reply/vendor/silk-wasm/` 复用 | MIT，Copyright (c) 2024 idranme | WAV → SILK 语音条编码与自解码验电平 | `index.mjs` / `silk.wasm` / `LICENSE` 三文件原样复制到 `vendor/silk-wasm/`，不新增 npm 依赖 |

模型权重、参考音频与 GPT-SoVITS / DDSP-SVC / Applio 等引擎本身**不在分发包中**，
各自许可证由相应提供方说明；本扩展只负责按用户配置调用。
