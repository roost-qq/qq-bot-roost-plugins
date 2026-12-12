# 翻唱（song-cover）

点歌翻唱扩展：搜歌 → 截段 → 人声分离 → RVC / SVC 换声 → 混音编码成**语音条**发回会话。

> **当前状态：S02 骨架。** 只搭了清单、MCP 工具、inprocess 面板入口、配置/数据目录，
> 以及给后续任务用的接口契约（`lib/CONTRACT.md`）与桩文件。
> 真实音源 / 音频 / 引擎 / 流水线分别在 S03 / S04 / S05 实现，面板五块卡在 S06。
> 现在装上还**不会真的翻唱**——工具与动作都会明确返回「实现中」，不会假装成功。

## 安装与授权

1. 在扩展市场安装后，从左侧导航「翻唱」进入（当前只有占位说明页）。
2. 功能落地后，首次使用需在面板「一键安装」准备 Python 环境与引擎权重（约 8 GB 磁盘）。
3. 需要登录网易云取歌时，在面板填入 `MUSIC_U` Cookie（`secret` 字段，只在本机保存、不回显）。

## 合规与素材

- **只导入你有权使用的音色模型。** 「有权使用」包括：是你自己的声音、你已取得明确授权、
  或模型许可证允许你用于翻唱。
- **生成的音频不得用于冒充他人、诈骗或任何违法用途。** 因滥用产生的责任由使用者自负。
- 本扩展不随包分发任何模型权重、参考音频或第三方服务；下载与安装的组件各自遵循其许可证
  （见 `THIRD-PARTY.md`）。

## 目录

```
plugin.json          # 清单：scopes ['state:read','message:write']、config、ui（nav/page/runtime/entry/actions）
server.mjs           # stdio MCP：song_cover / song_status / voice_convert
actions-v5.mjs       # inprocess 面板动作（status/probe/install/voices/search/account/test/job/resend）
page.html            # 占位说明页（S06 换成真实五块卡）
lib/CONTRACT.md      # ★ S03/S04/S05 的接口契约（签名、数据目录、scene/target 规范化）
lib/config.mjs       # 完整实现：normalizeConfig / currentConfig / dataDir / launcherDir
lib/store.mjs        # 完整实现：数据目录路径 + JSON 原子读写
lib/*.mjs            # S03 桩：netease / zip / audio / pitch / segment / downloader
lib/engines/*.mjs    # S04 桩：rvc-applio / rvc-webui / svc-ddsp / sovits
lib/*.mjs            # S05 桩：pipeline / delivery / queue
test/contract.mjs    # S02 契约测试（T1–T10）
```

## 许可

本扩展代码按 `LICENSE`（ISC）分发；第三方组件许可见 `THIRD-PARTY.md`。
