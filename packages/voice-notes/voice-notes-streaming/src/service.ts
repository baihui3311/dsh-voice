/**
 * StreamingAsr service (`ctx.streamingAsr`): owns model management
 * (on-demand dual-origin download with SHA-256 gates + progress events),
 * engine construction, and per-session lifecycles. `enabled: false`
 * (default) keeps the service dormant — the host then runs the phase-5
 * utterance path unchanged; `prepare` flips on explicitly or when the host
 * asks during a live session with streaming enabled.
 * @module dsh-voice-notes-streaming/service
 */

import { mkdir } from 'node:fs/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import { expandHomePath } from '@deepseek-ai/dsh-home-paths'
import { downloadAsset } from './download.ts'
import { SherpaSpeakerEngine, SherpaStreamingEngine, StreamingEngineUnavailable } from './engine.ts'
import { DEFAULT_MODEL_ORIGINS, MODEL_VARIANTS, SPEAKER_ASSET, SPEAKER_ERES2NET_REVISION, isPinned, type StreamingAsset, type StreamingModelId } from './manifest.ts'
import type { StreamingAsrFace, StreamingModelEvent, StreamingSessionFace, StreamingStatusFace, WaveformChunk } from './types.ts'

/** Service configuration slice (mirrors the plugin Config). */
export interface StreamingAsrConfig {
  /** Master switch; `false` keeps the phase-5 utterance path (default). */
  enabled?: boolean
  /** Model variant id; omission uses the manifest default. */
  model?: string
  /** Speaker-embedding (diarization) switch. */
  speaker?: { enabled?: boolean }
  /** Hugging Face-compatible origins (download failover order). */
  modelOrigins?: readonly string[]
  /** Model storage root; `~` expands; omission lives under the harness home. */
  dataRoot?: string
}

/** Status + change listeners the service maintains. */
interface ServiceState {
  ready: boolean
  preparing: boolean
  speakerReady: boolean
  download: { resource: string; completedBytes: number; totalBytes: number; percent: number } | null
  error: string | null
}

/**
 * The streaming ASR service. Sessions wrap the engine; when the engine is
 * unavailable the host checks `status().ready` (via `ensureReady() ===
 * false`) and never constructs a session — the fallback contract lives on
 * the host side, this service only refuses honestly.
 */
export class StreamingAsrService extends Service implements StreamingAsrFace {
  static inject = [] as const

  private readonly state: ServiceState = {
    ready: false, preparing: false, speakerReady: false, download: null, error: null,
  }
  private readonly listeners = new Set<(event: StreamingModelEvent) => void>()
  private engine: SherpaStreamingEngine | null = null
  private speakerEngine: SherpaSpeakerEngine | null = null
  private preparePromise: Promise<boolean> | null = null

  constructor(
    ctx: Context,
    private readonly config: StreamingAsrConfig,
  ) {
    super(ctx, 'streamingAsr')
    ctx.effect(() => () => {
      this.engine?.release()
      this.speakerEngine?.release()
      this.listeners.clear()
    }, 'voice-notes-streaming disposal')
  }

  /** Configured master switch. */
  get enabled(): boolean {
    return this.config.enabled === true
  }

  /** Selected model id. */
  get modelId(): string {
    return typeof this.config.model === 'string' && this.config.model !== '' ? this.config.model : 'zipformer-zh-en-int8'
  }

  /** Mirrored status snapshot. */
  status(): StreamingStatusFace {
    return {
      enabled: this.enabled,
      ready: this.state.ready,
      preparing: this.state.preparing,
      modelId: this.modelId,
      speakerReady: this.state.speakerReady,
      download: this.state.download === null ? null : { ...this.state.download },
      error: this.state.error,
    }
  }

  /** Subscribe to model-management events; returns the disposer. */
  onChange(cb: (event: StreamingModelEvent) => void): () => void {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  private publish(event: StreamingModelEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  private setStatus(patch: Partial<ServiceState>): void {
    Object.assign(this.state, patch)
  }

  /**
   * Ensure the engine is ready: downloads models on first use, constructs
   * the engines, and flips `ready`. Concurrent calls share one promise; a
   * failed prepare clears the shared handle so the NEXT call truly retries
   * the download (B1: the failure itself is never cached).
   * @returns whether a streaming session can be created right now.
   */
  async ensureReady(): Promise<boolean> {
    if (this.state.ready) return true
    if (!this.enabled) return false
    this.preparePromise ??= this.prepare()
      .catch(() => false)
      .then((outcome) => {
        if (!outcome) this.preparePromise = null
        return outcome
      })
    return this.preparePromise
  }

  /** Run the download + construction pipeline once (idempotent via {@link ensureReady}). */
  private async prepare(): Promise<boolean> {
    this.setStatus({ preparing: true, error: null })
    const origins = this.config.modelOrigins ?? DEFAULT_MODEL_ORIGINS
    const root = expandHomePath(this.config.dataRoot ?? '~/voice-notes/streaming-asr')
    const variant = MODEL_VARIANTS[this.modelId as StreamingModelId]
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
      const paths: string[] = []
      for (const asset of variant.assets) {
        paths.push(await this.fetchAsset(asset, variant.id, root, origins))
      }
      this.engine = new SherpaStreamingEngine({
        modelDir: root,
        encoder: variant.assets[0]?.name ?? 'encoder-int8.onnx',
        decoder: variant.assets[1]?.name ?? 'decoder-int8.onnx',
        joiner: variant.assets[2]?.name ?? 'joiner-int8.onnx',
        tokens: variant.assets[3]?.name ?? 'tokens.txt',
      })
      if (this.config.speaker?.enabled === true) {
        const speakerPath = await this.fetchAsset(SPEAKER_ASSET, SPEAKER_ERES2NET_REVISION, root, origins)
        this.speakerEngine = new SherpaSpeakerEngine({ modelPath: speakerPath })
        this.setStatus({ speakerReady: true })
      }
      this.setStatus({ ready: true, preparing: false, download: null })
      this.publish({ type: 'model', phase: 'ready', resource: variant.id })
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.setStatus({ ready: false, preparing: false, error: message })
      this.publish({ type: 'model', phase: 'error', resource: variant.id, message })
      return false
    }
  }

  /** Download one asset with progress events (warn-logged when the pin is pending). */
  private async fetchAsset(
    asset: StreamingAsset, revision: string, root: string, origins: readonly string[],
  ): Promise<string> {
    if (!isPinned(asset)) {
      // M5: an unpinned asset skips the digest gate — say so loudly until the
      // release pins are backfilled (then the gate tightens automatically).
      const logger = (this.ctx as { logger?: { warn(message: string): void } }).logger
      logger?.warn(`voice-notes-streaming: asset "${asset.name}" has no pinned sha256/bytes yet; integrity check runs in lenient mode until the manifest pins are backfilled`)
    }
    this.publish({ type: 'model', phase: 'preparing', resource: asset.name })
    return downloadAsset(asset, revision, root, origins, new AbortController().signal, (state) => {
      const total = state.totalBytes > 0 ? state.totalBytes : 0
      const percent = total > 0 ? Math.min(100, Math.round(state.completedBytes * 100 / total)) : 0
      this.setStatus({ download: { ...state, percent } })
      this.publish({ type: 'model', phase: 'downloading', resource: state.resource, completedBytes: state.completedBytes, totalBytes: state.totalBytes, percent })
    })
  }

  /**
   * Create one streaming session.
   * @throws when the engine is not ready — the host treats any throw as the
   * fallback trigger (三场景之一).
   */
  createSession(): StreamingSessionFace {
    if (this.engine === null) {
      throw new StreamingEngineUnavailable('not-prepared', 'the streaming engine is not ready; call ensureReady first')
    }
    const engine = this.engine
    const speakerEngine = this.speakerEngine
    const session = engine.createSession()
    const wrapped: StreamingSessionFace = {
      feed: (chunk: WaveformChunk): void => { session.feed(chunk) },
      partial: (): string => session.partial(),
      finalize: (): string => session.finalize(),
      embed: (samples: Float32Array): Float32Array | null => speakerEngine?.embed(samples) ?? null,
      release: (): void => { session.release() },
    }
    return wrapped
  }
}
