# 第三方组件

> 本文件在 S03 迁移 aurabot（MIT）代码、或复用 `voice-reply` 的 silk-wasm 时补全。
> 当前（S02 骨架）尚未引入任何第三方代码，仅预留位置。

计划引入（S03/S04/S06）：

| 组件 | 来源 | 许可证 | 用途 | 说明 |
|---|---|---|---|---|
| 参考实现思路 | aurabot（`aureth-labs`） | MIT | 下载/截段/基频/分离思路 | 迁移时保留其版权声明 |
| silk-wasm | idranme（npm `3.7.1`） | MIT | WAV → SILK 语音条编码 | 复用 `voice-reply/vendor/silk-wasm`，不新增依赖 |

模型权重、参考音频与 GPT-SoVITS / DDSP-SVC / Applio 等引擎本身**不在分发包中**，
各自许可证由相应提供方说明；本扩展只负责按用户配置调用。
