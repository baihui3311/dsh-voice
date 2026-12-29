/**
 * sherpa-onnx streaming engine wrapper (Zipformer zh-en int8 + ERes2Net
 * speaker embedding). `sherpa-onnx-node` is loaded dynamically so the rest
 * of the package (and every test path through the fake engine) never needs
 * the native addon; construction failures surface as
 * `StreamingEngineUnavailable` and the host degrades to the utterance path.
 * @module dsh-voice-notes-streaming/engine
 */

import { createRequire } from 'node:module'
import type { StreamingSessionFace, WaveformChunk } from './types.ts'

/** Thrown when the native addon or a model is missing at session creation. */
export class StreamingEngineUnavailable extends Error {
  constructor(reason: string, message: string) {
    super(message)
    this.name = 'StreamingEngineUnavailable'
    this.reason = reason
  }
  readonly reason: string
}

/** Engine-level session the service wraps per live recording. */
export interface StreamingEngineSession extends StreamingSessionFace {}

/** The native addon surface this package consumes (typed structurally). */
interface OnlineRecognizerLike {
  createStream(): SherpaStream
  isReady(stream: SherpaStream): boolean
  decode(stream: SherpaStream): void
  getResult(stream: SherpaStream): { text: string }
  reset(stream: SherpaStream): void
  release?(): void
}

interface SpeakerExtractorLike {
  createStream(): SherpaStream
  isReady(stream: SherpaStream): boolean
  compute(stream: SherpaStream): Float32Array
  release?(): void
}

interface SherpaAddon {
  OnlineRecognizer: new (config: Record<string, unknown>) => OnlineRecognizerLike
  SpeakerEmbeddingExtractor: new (config: Record<string, unknown>) => SpeakerExtractorLike
}

interface SherpaStream {
  acceptWaveform(chunk: { sampleRate: number; samples: Float32Array }): void
  inputFinished(): void
}

/** Dynamically resolve the native addon; absence is an availability failure, not a crash. */
function loadSherpa(): SherpaAddon {
  try {
    // Non-literal specifier: the native addon is an optional integration —
    // compositions without it degrade to the utterance path.
    const specifier = ['sherpa-onnx-node'].join('/')
    return createRequire(import.meta.url)(specifier) as SherpaAddon
  } catch (error) {
    throw new StreamingEngineUnavailable('addon-missing',
      `sherpa-onnx-node is not available in this deployment (${error instanceof Error ? error.message : String(error)})`)
  }
}

/** Config of one streaming engine instance (paths + decode knobs). */
export interface SherpaEngineOptions {
  modelDir: string
  encoder: string
  decoder: string
  joiner: string
  tokens: string
  numThreads?: number
  sampleRate?: number
}

/**
 * Streaming recognizer over sherpa-onnx `OnlineRecognizer`. One session
 * holds one open stream; `feed` decodes eagerly so `partial()` returns the
 * text grown so far, and `finalize` returns the span since the last boundary
 * then resets the stream for the next utterance.
 */
export class SherpaStreamingEngine {
  private readonly recognizer: OnlineRecognizerLike
  private readonly sampleRate: number
  private streams = new Map<StreamingEngineSession, { stream: SherpaStream; boundaryText: string }>()

  constructor(readonly options: SherpaEngineOptions, addon: SherpaAddon = loadSherpa()) {
    this.sampleRate = options.sampleRate ?? 16000
    this.recognizer = new addon.OnlineRecognizer({
      modelConfig: {
        encoder: `${options.modelDir}/${options.encoder}`,
        decoder: `${options.modelDir}/${options.decoder}`,
        joiner: `${options.modelDir}/${options.joiner}`,
        tokens: `${options.modelDir}/${options.tokens}`,
        debug: 0,
        numThreads: options.numThreads ?? 1,
        sampleRate: this.sampleRate,
        featureDim: 80,
      },
      decodingMethod: 'modified_beam_search',
    })
  }

  /** Create one session with its own open decode stream. */
  createSession(): StreamingEngineSession {
    const stream = this.recognizer.createStream()
    const state = { stream, boundaryText: '' }
    const session: StreamingEngineSession = {
      feed: (chunk: WaveformChunk): void => {
        stream.acceptWaveform({ sampleRate: chunk.sampleRate, samples: chunk.samples })
        while (this.recognizer.isReady(stream)) this.recognizer.decode(stream)
      },
      partial: (): string => {
        const text = this.recognizer.getResult(stream).text
        return text.slice(state.boundaryText.length)
      },
      finalize: (): string => {
        const text = this.recognizer.getResult(stream).text
        const final = text.trim()
        // Reset the decode state so the next utterance starts from a clean
        // stream (boundary bookkeeping collapses to '' after reset).
        this.recognizer.reset(stream)
        state.boundaryText = ''
        return final
      },
      embed: (): Float32Array | null => null,
      release: (): void => {
        this.streams.delete(session)
      },
    }
    this.streams.set(session, state)
    return session
  }

  /** Release the native recognizer. */
  release(): void {
    this.streams.clear()
    this.recognizer.release?.()
  }
}

/** Options of the speaker-embedding engine. */
export interface SherpaSpeakerOptions {
  modelPath: string
  numThreads?: number
}

/**
 * Speaker-embedding engine: one extractor serves every session; `embed`
 * runs an utterance slice through a throwaway stream and returns the
 * L2-normalized vector (diarization centroids stay comparable).
 */
export class SherpaSpeakerEngine {
  private readonly extractor: SpeakerExtractorLike

  constructor(readonly options: SherpaSpeakerOptions, addon: SherpaAddon = loadSherpa()) {
    this.extractor = new addon.SpeakerEmbeddingExtractor({
      modelPath: options.modelPath,
      numThreads: options.numThreads ?? 1,
      debug: 0,
      provider: 'cpu',
    })
  }

  /** L2-normalized embedding of one utterance slice. */
  embed(samples: Float32Array, sampleRate = 16000): Float32Array {
    const stream = this.extractor.createStream()
    stream.acceptWaveform({ sampleRate, samples })
    stream.inputFinished()
    const raw = this.extractor.compute(stream)
    let norm = 0
    for (const value of raw) norm += value * value
    norm = Math.sqrt(norm) || 1
    const normalized = new Float32Array(raw.length)
    for (let i = 0; i < raw.length; i++) normalized[i] = (raw[i] ?? 0) / norm
    return normalized
  }

  /** Release the native extractor. */
  release(): void {
    this.extractor.release?.()
  }
}
