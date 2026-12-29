/** Wire and service faces for the streaming ASR package. */

/** One float32 waveform chunk at the canonical capture rate. */
export interface WaveformChunk {
  sampleRate: number
  samples: Float32Array
}

/**
 * One live streaming session: partial text grows as chunks are fed; the
 * utterance boundary closes the open stream and returns the finalized span.
 */
export interface StreamingSessionFace {
  /** Feed one chunk; afterwards `partial()` may have grown. */
  feed(chunk: WaveformChunk): void
  /** Un-finalized text accumulated since the last boundary (may be ''). */
  partial(): string
  /** Decode drain + close the open stream; returns the utterance's final text. */
  finalize(): string
  /** Speaker embedding of an utterance slice, or `null` when unavailable. */
  embed(samples: Float32Array): Float32Array | null
  /** Release native resources (idempotent). */
  release(): void
}

/** Lifecycle/model facts the service mirrors for the settings card. */
export interface StreamingStatusFace {
  /** Configured switch (the service never prepares unless enabled). */
  enabled: boolean
  /** Native engine ready; `feed`/`finalize` will not throw. */
  ready: boolean
  /** Download or model loading in progress. */
  preparing: boolean
  /** Selected model variant id. */
  modelId: string
  /** Speaker-embedding model ready (diarization usable). */
  speakerReady: boolean
  /** Current download progress snapshot, or `null` when idle. */
  download: { resource: string; completedBytes: number; totalBytes: number; percent: number } | null
  /** Last preparation failure message, or `null`. */
  error: string | null
}

/** Push event about model management (downloads, preparation phases). */
export type StreamingModelEvent =
  | { type: 'model'; phase: 'preparing'; resource: string }
  | { type: 'model'; phase: 'downloading'; resource: string; completedBytes: number; totalBytes: number; percent: number }
  | { type: 'model'; phase: 'ready'; resource: string }
  | { type: 'model'; phase: 'error'; resource: string; message: string }

/** What the host controller consumes; resolved from `ctx` as an optional service. */
export interface StreamingAsrFace {
  /** Mirrored status (volatile-safe snapshot read). */
  status(): StreamingStatusFace
  /** Subscribe to status/model changes; returns the disposer. */
  onChange(cb: (event: StreamingModelEvent) => void): () => void
  /** Ensure the engine is ready (downloads on first use); `false` = stay on the utterance path. */
  ensureReady(): Promise<boolean>
  /** Create one streaming session (feed/partial/finalize/embed). */
  createSession(): StreamingSessionFace
}
