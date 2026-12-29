/**
 * dsh-voice-notes-streaming — real streaming ASR (sherpa-onnx Zipformer
 * zh-en int8) and speaker embedding for the voice notes diarization, with
 * on-demand dual-origin model download. The service registers as
 * `ctx.streamingAsr`; the voice-notes controller consumes it through a
 * structural face and degrades to the utterance path whenever the engine
 * is disabled, missing, or failing.
 * @module dsh-voice-notes-streaming
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { StreamingAsrService } from './service.ts'

export { StreamingAsrService, type StreamingAsrConfig } from './service.ts'
export { SherpaStreamingEngine, SherpaSpeakerEngine, StreamingEngineUnavailable, type SherpaEngineOptions, type SherpaSpeakerOptions } from './engine.ts'
export { FakeStreamingEngine, FakeSpeakerEngine, type FakeStreamingEngineOptions, type FakeSpeakerEngineOptions, type FakeUtteranceScript } from './fake.ts'
export { downloadAsset, orderModelSources, ModelDownloadError, type DownloadFailureKind, type DownloadProgress } from './download.ts'
export {
  DEFAULT_MODEL_ORIGINS, MODEL_VARIANTS, SPEAKER_ASSET,
  STREAMING_ZIPFORMER_ZH_EN_REVISION, SPEAKER_ERES2NET_REVISION, assetUrl, isPinned,
  type StreamingAsset, type StreamingModelId, type StreamingModelVariant,
} from './manifest.ts'
export type {
  StreamingAsrFace, StreamingSessionFace, StreamingStatusFace, StreamingModelEvent, WaveformChunk,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Streaming ASR + speaker embedding service (optional; disabled by default). */
    streamingAsr: StreamingAsrService
  }
}

/** Stable Cordis plugin name. */
export const name = 'voice-notes-streaming'

/** No required services; everything is optional at consumption time. */
export const inject: readonly string[] = []

/** Plugin configuration (bundle row: `enabled: false` ships dormant). */
export interface Config {
  /** Master switch — `false` keeps the phase-5 utterance path (default). */
  readonly enabled?: boolean
  /** Model variant id (manifest key). */
  readonly model?: string
  /** Speaker embedding (diarization) switch. */
  readonly speaker?: { enabled?: boolean }
  /** Hugging Face-compatible origins, best-first. */
  readonly modelOrigins?: readonly string[]
  /** Model storage root; `~` expands. */
  readonly dataRoot?: string
}

/** Schemastery validator; the default deployment stays dormant. */
export const Config = z.object({
  enabled: z.boolean().volatile().default(false),
  model: z.string().volatile().default('zipformer-zh-en-int8'),
  speaker: z.object({
    enabled: z.boolean().volatile().default(false),
  }).default({}),
  modelOrigins: z.array(z.string()).default(['https://huggingface.co', 'https://hf-mirror.com']),
  dataRoot: z.string().volatile().default('~/voice-notes/streaming-asr'),
})

/**
 * Mount the service. Nothing downloads until `ensureReady()` runs with
 * `enabled: true` — the settings card or a live session with streaming on
 * triggers it.
 * @param ctx - plugin context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(StreamingAsrService, config)
}
