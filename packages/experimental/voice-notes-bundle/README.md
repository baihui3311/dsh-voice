---
description: "M10 AI Voice Notes composition: experimental speech suite plus the voice notes host and client plugins."
kind: "package-reference"
---

# dsh-voice-notes-bundle

English | [中文](README.zh.md)

M10 AI语音速记的组合 bundle，按《功能设计-M10语音速记-DSH插件 v4》§3.4 以 6 行 `cordis.patch.yml` 组装：

1. `@deepseek-ai/dsh-experimental-speech-to-text` — 识别提供方注册表（原样，默认 sensevoice-local / zh）
2. `@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` — 本机 SenseVoice ASR 引擎（模型目录 `voice-notes/asr`，int8，静音 0.8s）
3. `@deepseek-ai/dsh-experimental-api-speech-to-text` — 就绪 / 准备 / 配置 Remote（原样，客户端复用 `ctx.remote.speech.*`）
4. `@deepseek-ai/dsh-experimental-client-ui-voice-input` — bundle 配置卡与模型下载引导（原样；其麦克风按钮由下行客户端接管）
5. `dsh-voice-notes` — 宿主插件（存储 / 音频 / 实时 Remote / Range 端点 / 崩溃恢复；完整 Config 见 yml）
6. `dsh-client-ui-voice-notes` — 客户端插件（麦克风按钮 priority: -10 接管 + 速记页 + 侧边栏入口）

## 已知限制与遗留工作

- `voiceNotes` Remote 的 Typert 生成投影需宿主包加入 `tsconfig.host.json` 聚合（等授权的集成步骤）；当前 6 行组合加载时，客户端对生成投影做动态导入降级，页面提示离线。
- 分类（items / LLM）、导入（decode-worker / ImportDialog / 后台 job）、设置卡、FTS 搜索页、`/voice` 命令、`voice_notes_*` 工具为后续阶段。
- 本 bundle 按主理人拍板组合实验语音套件；发布 / 推送一律手动模式，未经指令不发布。
