---
description: "Browser-side voice notes plugin: composer mic takeover and the voice notes full page with sidebar entry."
kind: "package-reference"
---

# dsh-client-ui-voice-notes

English | [中文](README.zh.md)

M10 AI语音速记的浏览器端插件：接管 composer 麦克风按钮（听写 + 速记），提供速记整页（转写清单 / 播放条 / 来源与日期筛选）与侧边栏入口。

## 贡献面

- `conversation.input.activity`（single，**priority: -10** 接管实验包按钮）：单击开始 / 停止听写；长按 500ms 或右键打开菜单（切速记页、选麦克风）。展开时经 `onActiveChange` 横跨工具栏，卸载时释放。
- `main[key='voice-notes']`：速记整页。开始 / 停止速记录音、实时转写行上屏（识别中行态占位 + 分类 tag）、会话切换、播放条（`<audio>` Range 拖动 + 段落行 ▶ 跳转 + 另存为 WAV / SRT / VTT / TXT）、分类条目面板、详情抽屉、导入任务面板。
- `sidebar.panellist`（id=voice-notes）：侧边栏图标入口。
- `plugins.item`：插件管理页的自定义行（运行时容错：Plugins 页未组合时跳过）。

## 数据链路

听写：单击 → `captureInsertion` 捕获草稿 span → 能量 VAD 切句（与宿主同参：-45 dBFS / ≥300ms 开句 / ≥800ms 收句）→ `ctx.remote.speech.transcribe` → `insertText` 写草稿；草稿已变则留「待插入」气泡，点击重试。`persistDictation=false` 默认不落库、不上传音频。

速记：`voiceNotes.start` → follow 事件流 → 采集（AudioContext 16 kHz + ScriptProcessorNode 直通分帧）→ 切句 → 逐句 `voiceNotes.transcribe` → 每 `uploadChunkSeconds` 秒 `voiceNotes.uploadAudio` 分块上传 → `stop` 时 flush 余量并由宿主 finalize。崩溃恢复的 Toast（「已恢复上次录音」）来自宿主 `takeRecoveryNotice`。

## 视觉域偏离声明（affectUI）

速记页**有意偏离**本仓库默认客户端视觉域（`packages/client/AGENTS.md`「Styling and localization」要求 `--dsw-alias-*` 令牌与不引第三方组件库）：页面按主理人拍板采用 affectUI 组件库（KevinUI 本地镜像 0.2.0 的 13 个单文件组件，拷入 `src/client/affectui/`）+ `--aui-*` 令牌。约束落实：

- 令牌挂在页面根节点 `.kvoice[data-look]`（`affectui/affectui-tokens.css`，非 `:root`），组件样式内联在各自文件内，不泄漏到 DSH 壳；跨文件样式在 `VoiceNotesPage.module.css`，只写 `--aui-*`。
- DSH 暗色（`body[data-ds-dark-theme]`）→ 由根节点 `.dark` 类承接（tokens 内 `.kvoice.dark` 分支）；`data-look="classic"` 切 Classic。
- 组件无内置文案，全部文案走本包 locale（`src/client/locales.ts` 经 `ctx.locale.register`）。
- Pro 组件（data-table / stat-card / dropzone）无 key 降级：列表 = `kevinui-panel` + 自有行渲染（不使用原生 `<table>`，遵守 C03）；统计卡 = 自有卡片网格。
- composer 内的 MicActivity 属于 DSH 壳域，仍用 `ui-primitives` + `--dsw-alias-*`（不做 affectUI 偏离）。

若日后上游进仓库（`packages/client/*` 之下不可用），需切回 `--dsw-*` 版界面（v4 设计稿）。

## 已知限制与遗留工作

- `voiceNotes` Remote 经 `dsh-voice-notes/remote` 的**生成投影**挂载；生成器要求包加入 `tsconfig.host.json` 聚合（等授权的集成步骤）。投影未挂载时动态导入降级为警告，页面与麦克风明确提示离线，不会崩。
- speech Remote 就绪 / 准备 / 配置按本地结构化 face 调用（不 import 实验包模块）。
- 分类条目（items）已实现；导入对话框 / 任务面板已实现；设置卡已实现；FTS 搜索页为后续阶段。
- `ScriptProcessorNode` 为已知 deprecated API：在无独立 AudioWorklet 模块文件约束下它是唯一的零 worker 流式分帧方案（DSH 基于 Chromium），注释标注。
- 仓库级门禁接入（聚合 tsconfig、README i18n 元文件、product-use 分类）待授权后统一处理。

## Quality round (2027-01-02)

- Items panel: multi-intent split, source badges, auto-confirm, session-level merge review with one-click undo, relative date normalization.
- Transcript list: R1 partial rows, R6 stable-prefix rendering, polished/original toggle, rule punctuation fallback.
- Settings: transcript cleaning / polishing / hotwords / punctuation toggles (bilingual).
