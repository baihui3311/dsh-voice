---
description: "Real streaming ASR and speaker embedding for voice notes, with on-demand dual-origin model download."
kind: "package-reference"
---

# dsh-voice-notes-streaming

English | [中文](README.zh.md)

M10 AI语音速记 · 真流式识别与说话人分离引擎包（四期收官）：sherpa-onnx **streaming Zipformer（zh-en，int8）** 在线识别封装 + **3D-Speaker ERes2Net** 说话人 embedding 封装，模型首次使用时按需下载（huggingface.co / hf-mirror.com 双源 HEAD 探测择优 + SHA-256/字节数完整性门 + 进度事件 + 原子发布）。服务注册为 `ctx.streamingAsr`；语音速记控制器以结构化 face 消费，引擎**关闭 / 缺失 / 抛错**三种场景一律无感回退阶段 5 的句级分片流（只降延迟不丢功能）。

## 服务面（`StreamingAsrFace`）

- `status()`：`{ enabled, ready, preparing, modelId, speakerReady, download, error }`。
- `onChange(cb)`：模型事件（preparing / downloading 进度 / ready / error）。
- `ensureReady(): Promise<boolean>`：`enabled=false` 或下载失败 → `false`（宿主保持句级）；并发调用共享同一 prepare。
- `createSession()`：`{ feed(chunk) → partial() → finalize() → embed(samples) → release() }`；引擎未就绪时抛 `StreamingEngineUnavailable`。
- `FakeStreamingEngine / FakeSpeakerEngine`：确定性测试引擎——partial 脚本序列、双质心合成 embedding，管线测试不依赖网络与原生库。

## 模型管理

清单见 `src/manifest.ts`：streaming 变体 `zipformer-zh-en-int8`（encoder/decoder/joiner int8 + tokens.txt，4 文件）与 speaker 资产（eres2net base，单文件）。下载实现 `src/download.ts`：partial 临时文件流式哈希 → 尺寸+摘要双校验 → rename 原子发布；**修订钉住值（bytes/sha256）待 C 层实机核对后回填**——当前清单条目 `sha256: ''` / `bytes: -1` 时完整性门降级为宽松模式（记录警告不强拒），机制本身由测试以合成哈希全覆盖。

## 首字延迟口径

字级延迟目标 <500ms：管线侧（pushPcm 喂入 → partial 事件发布）为纯同步调度，fake 引擎下实测调度延迟 <5ms；真实端到端延迟 = 引擎首 token 解码时间，留 C 层实测（步骤与预期见语音速记 C 层手册）。

## 已知限制

- 真实模型下载、实机延迟与分离效果**未实测**（测试全部走 fake/合成 embedding）；清单哈希钉住待回填。
- sherpa-onnx-node 为可选原生依赖：未安装的组合在 `ensureReady` 返回 false 后稳定回退句级。
- 说话人分配为 online 最近质心（余弦，阈值默认 0.7），同会话内序号标注「说话人 1/2/…」，跨会话不聚类。
