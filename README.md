# M10 AI语音速记 · dsh-voice

DeepSeek Harness (DSH) 语音速记插件：本机麦克风实时录音并转写（SenseVoice），AI 自动分类为待办 / 项目 / 汇报，SQLite 落库；支持导入已有录音文件批量转写、真流式识别、说话人分离、多组织 / 多语言（中英）/ 多时区、音频回听与另存（WAV / SRT / VTT / TXT）。

## 包结构

| 路径 | 包 | 说明 |
|---|---|---|
| `packages/voice-notes/voice-notes` | dsh-voice-notes | 宿主包：VoiceStore（node:sqlite + FTS5）、流式写盘、导入 job、AI 分类、Range 音频端点、agent 工具与 /voice 命令 |
| `packages/voice-notes/client-ui-voice-notes` | dsh-client-ui-voice-notes | 客户端包：速记页 / 设置 / 导入面板 / 播放条（affectUI 风格） |
| `packages/voice-notes/voice-notes-streaming` | dsh-voice-notes-streaming | 真流式 ASR + 说话人分离（sherpa-onnx streaming Zipformer） |
| `packages/experimental/voice-notes-bundle` | dsh-voice-notes-bundle | bundle 组合（含 4 个实验语音包声明） |

## 安装

在 DSH profile（或官方安装）中将 4 个包以依赖引入，并把 `dsh-voice-notes-bundle` 加入 `dsh.profile.bundles`。运行时依赖 `@deepseek-ai/*` 由 DSH 安装闭包统一解析；真流式 / SenseVoice 模型首次使用时自动下载（HF / hf-mirror 双源 + SHA-256 校验）。

详见各包 README（中英双语）。
