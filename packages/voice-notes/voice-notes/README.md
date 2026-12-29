---
description: "M10 AI Voice Notes host plugin: mic recording with segmented transcription, AI classification, import, audio retention, and the voiceNotes Typert Remote."
kind: "package-reference"
---

# dsh-voice-notes

English | [中文](README.zh.md)

M10 AI语音速记的宿主插件：本机麦克风实时录音逐句转写、AI 自动分类为待办 / 项目 / 汇报，并用 Node 内置 `node:sqlite` 落库；音频统一保存为规范 WAV（16 kHz / 单声道 / PCM16）可回听、可另存。

包名与拓扑见《功能设计-M10语音速记-DSH插件 v4》§3：本包（`dsh-voice-notes`）与客户端包 `dsh-client-ui-voice-notes` 由 `dsh-voice-notes-bundle` 组合，实验语音套件 4 包原样进入同一 bundle。

## 当前阶段范围

本阶段交付实时速记与听写链路（阶段 2 基础层之上）：

- `src/remote.ts` — `VoiceNotesController`（`voiceNotes` wire 命名空间）：`start / pause / resume / stop / transcribe / follow / uploadAudio / finalizeAudio / audioUrl / sessionOptions / listRecordings / listSegments / takeRecoveryNotice`；启动 effect 扫描 `recording|paused|processing` 行 → `repairPcmWavHeader` 补头 → 标 `done`（补跑切句 + ASR 的钩子留给导入阶段）。
- `src/audio/http.ts` — `GET /voice-notes/audio/<id>.wav`：prefix 路由 + connection `requestRejection` 守卫、Range（206 / Content-Range / 416）、404、`?download=1` Content-Disposition；无 webServer 的组合自动跳过。
- 客户端包 `dsh-client-ui-voice-notes`（同组目录）承接麦克风按钮、速记页与播放条，见其 README。

阶段 2 交付仍然有效：`src/index.ts`（`name / inject / Config / apply`，注册 `ctx.voiceStore` + `ctx.voiceNotesController` + 音频路由）、`src/schema.ts` / `src/store.ts`（三张 STRICT 表 + FTS5 + CRUD）、`src/audio/wav.ts`、`src/audio/split.ts`。

## 存储

库文件默认 `<DSH_HOME>/voice-notes/voice.db`（`DSH_HOME` 优先，回退 `~/.dsh`）。打开序列：`foreign_keys=ON` → `application_id` 校验（他者库拒绝打开）→ WAL → `busy_timeout=5000` → 建表 → 最后盖 `user_version`。这是权威用户数据：版本不符直接拒绝而不是重建；首次升级随下一个 schema 版本引入迁移。

## 已知限制与遗留工作

- 分类（规则 + LLM，dsh/custom 双模式）已实现；`voiceNotes` 运行时服务（分类窗口 / 导入 job）已实现；`voice_notes_*` 工具与 `/voice` 命令为后续阶段。
- `voiceNotes` Remote 的 Typert 生成投影（`lib/typert.host.*` / `lib/typert.remote-client.*`）由 workspace Typert pass 生成，要求本包加入 `tsconfig.host.json` 聚合（等授权的集成步骤）；`./typert` 与 `./remote` exports 已就位。
- 仓库级门禁接入（聚合 tsconfig 注册、组 README、README i18n 元文件、product-use 分类）待集成阶段统一处理。
- **OPUS（四期评估结论）：不做。** Node 无内置 opus 编码器；引入 wasm opus 依赖需改 `pnpm-lock.yaml`（既有文件，授权受限），且当前仓库依赖树（node_modules/.pnpm 全量检查）不存在可用的 opus/ogg 编码包。`retainAudio` 保持 `wav | none` 二值，未留死开关；待依赖授权后再评估转码链。
- **真流式与说话人分离（四期收官，阶段 6）**：`Config.streaming`（默认关）+ `Config.speaker`（默认关）接入 `ctx.streamingAsr`（新包 `dsh-voice-notes-streaming`，sherpa-onnx Zipformer zh-en int8 + ERes2Net speaker embedding，按需双源下载 + SHA-256 门 + 进度事件走 follow(0)）。流式引擎关闭 / 缺失 / 抛错三场景一律回退阶段 5 句级分片流（fallback 事件 + Toast）；说话人为会话内 online 最近质心（余弦阈值默认 0.7），`segments.speaker` 1 起序号、禁用恒 NULL，导出（md/csv/json）携带说话人列。**真实模型下载、实机首字延迟与分离效果未实测**——修订钉住值（bytes/sha256）在 `voice-notes-streaming/src/manifest.ts` 中待 C 层实测回填；C 层操作手册见 `_stage2-selftest/C层手册-四期真流式与说话人.md`。
- 真流式 provider 与说话人分离为阶段 6 范围。

## 视觉域说明（占位声明）

客户端 UI 将按《界面设计-M10语音速记-affectUI风格-20261228》实现，**有意偏离**本仓库默认 affectUI 视觉域与文案基线；偏离清单在客户端包落地时随其 README 声明。本宿主包不含 UI。
