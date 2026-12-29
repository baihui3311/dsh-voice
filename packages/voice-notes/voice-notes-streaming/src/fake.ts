/**
 * Deterministic engines for pipeline tests and fallback demonstrations —
 * no network, no native addon. The fake streaming engine emits a scripted
 * partial sequence per fed chunk (so tests can assert partial order and
 * text) and returns the full scripted utterance on finalize; the fake
 * speaker engine maps an utterance to one of two well-separated synthetic
 * embeddings driven by its energy, so two distinct voices cluster apart.
 * @module dsh-voice-notes-streaming/fake
 */

import type { StreamingSessionFace, WaveformChunk } from './types.ts'

/** Script for one fake session: per-utterance final text and partial steps. */
export interface FakeUtteranceScript {
  /** Text returned at the boundary. */
  final: string
  /** Cumulative partials: partial after k-th feed = `partials[k-1]` (last one sticks). */
  partials?: readonly string[]
}

/** Options of the fake streaming engine. */
export interface FakeStreamingEngineOptions {
  /** Script consumed in utterance order; exhausted utterances finalize as ''. */
  script?: readonly FakeUtteranceScript[]
  /** Feeds before the first partial appears (default 1). */
  partialAfterFeeds?: number
  /** Fail inside feed/finalize once armed — exercises the host fallback path. */
  throwOnFeed?: boolean
}

/** Deterministic streaming engine (tests; no native dependency). */
export class FakeStreamingEngine {
  constructor(readonly options: FakeStreamingEngineOptions = {}) {}

  createSession(): StreamingSessionFace {
    const buffer: Float32Array[] = []
    let feedCount = 0
    let finalized = 0
    const options = this.options
    const session: StreamingSessionFace = {
      feed(chunk: WaveformChunk): void {
        feedCount += 1
        buffer.push(chunk.samples)
        if (options.throwOnFeed === true) throw new Error('fake engine feed failure (armed)')
      },
      partial: (): string => {
        const script = options.script?.[finalized]
        if (script === undefined) return ''
        const steps = script.partials ?? [script.final]
        const after = feedCount - (options.partialAfterFeeds ?? 1) + 1
        if (after < 1) return ''
        return steps[Math.min(after, steps.length) - 1] ?? ''
      },
      finalize: (): string => {
        if (options.throwOnFeed === true) throw new Error('fake engine finalize failure (armed)')
        const script = options.script?.[finalized]
        finalized += 1
        buffer.length = 0
        feedCount = 0
        return script?.final ?? ''
      },
      embed: (): Float32Array | null => null,
      release: (): void => {},
    }
    return session
  }

  release(): void {}
}

/** Options of the fake speaker engine. */
export interface FakeSpeakerEngineOptions {
  /** Embedding dimension (default 32). */
  dim?: number
  /** Which half of the energy spectrum maps to speaker 2 (default 0.05). */
  splitRatio?: number
}

/**
 * Deterministic speaker engine: computes the mean absolute energy of the
 * slice and projects it onto one of two far-apart unit vectors (centroid
 * cosine ≈ 1 within a group, ≈ 0 across groups) — enough structure to test
 * nearest-centroid assignment and the new-speaker threshold without a model.
 */
export class FakeSpeakerEngine {
  constructor(readonly options: FakeSpeakerEngineOptions = {}) {}

  embed(samples: Float32Array): Float32Array {
    const dim = this.options.dim ?? 32
    let energy = 0
    for (const value of samples) energy += Math.abs(value)
    const vector = new Float32Array(dim)
    const second = energy > (this.options.splitRatio ?? 0.05) * samples.length * 0.5
    if (second) {
      // Speaker 2 direction: odd indices.
      for (let i = 1; i < dim; i += 2) vector[i] = 1
    } else {
      // Speaker 1 direction: even indices.
      for (let i = 0; i < dim; i += 2) vector[i] = 1
    }
    let norm = 0
    for (const value of vector) norm += value * value
    norm = Math.sqrt(norm)
    for (let i = 0; i < dim; i++) vector[i] = (vector[i] ?? 0) / norm
    return vector
  }
}
