/**
 * Energy VAD utterance splitting on the Node side, shared by the import job
 * and (from phase 2) the host-side live splitter. Algorithm and default
 * parameters match the client-side splitter contract in the functional design:
 * RMS → dBFS per frame; a voice frame is above `thresholdDb`; speech must
 * persist `minSpeechMs` to open an utterance; silence exceeding `endSilenceMs`
 * closes it. Input is PCM16 mono at (by default) 16 kHz.
 * @module dsh-voice-notes/audio/split
 */

/** Frame level below which audio counts as silence (dBFS, full scale = 0 dB). */
export const DEFAULT_SPEECH_THRESHOLD_DB = -45

/** Voiced duration required before an utterance opens (ms). */
export const DEFAULT_MIN_SPEECH_MS = 300

/** Silence duration that closes an open utterance (ms). */
export const DEFAULT_END_SILENCE_MS = 800

/** Analysis hop; RMS is measured once per frame. */
export const DEFAULT_FRAME_MS = 10

/** Input sample rate when the caller does not state one. */
export const DEFAULT_SAMPLE_RATE = 16000

/** Tunable splitter parameters; omitted fields take the defaults above. */
export interface UtteranceSplitterOptions {
  /** Frame level above which audio counts as voiced (dBFS). */
  thresholdDb?: number
  /** Voiced duration required before an utterance opens (ms). */
  minSpeechMs?: number
  /** Silence duration that closes an open utterance (ms). */
  endSilenceMs?: number
  /** Analysis hop in milliseconds. */
  frameMs?: number
  /** Input sample rate in hertz. */
  sampleRate?: number
}

/** One detected utterance: file/session timeline bounds plus peak level. */
export interface Utterance {
  /** Inclusive start on the input timeline, in milliseconds. */
  startMs: number
  /** End on the input timeline (last voiced frame), in milliseconds. */
  endMs: number
  /** Maximum frame level inside the utterance (dBFS). */
  peakDb: number
}

/**
 * Split one PCM16 mono buffer into utterances.
 * @param pcm - PCM16 little-endian mono frames; a `Buffer` must start 2-byte aligned.
 * @param options - tunable parameters; omission uses the design defaults (-45 dB / 300 ms / 800 ms / 10 ms frames at 16 kHz).
 * @returns utterances in timeline order; pure silence yields an empty list. A
 * trailing utterance that never meets the silence bound ends at its last
 * voiced frame; a trailing voiced run shorter than `minSpeechMs` is dropped.
 * @throws when the buffer carries a partial 16-bit frame.
 */
export function splitUtterances(pcm: Buffer | Int16Array, options: UtteranceSplitterOptions = {}): Utterance[] {
  const thresholdDb = options.thresholdDb ?? DEFAULT_SPEECH_THRESHOLD_DB
  const minSpeechMs = options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS
  const endSilenceMs = options.endSilenceMs ?? DEFAULT_END_SILENCE_MS
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE
  const frameMs = options.frameMs ?? DEFAULT_FRAME_MS
  if (!(frameMs > 0)) throw new Error('utterance splitter requires a positive frameMs')
  if (!(sampleRate > 0)) throw new Error('utterance splitter requires a positive sampleRate')
  if (minSpeechMs < 0 || endSilenceMs < 0) throw new Error('utterance splitter requires non-negative speech and silence bounds')

  const samples = pcm instanceof Int16Array
    ? pcm
    : new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2))
  if (samples.length * 2 !== (pcm instanceof Int16Array ? pcm.length * 2 : pcm.byteLength)) {
    throw new Error('PCM16 audio buffers must carry a whole number of frames')
  }
  const frameSamples = Math.max(1, Math.round(sampleRate * frameMs / 1000))
  const frameMsExact = frameSamples * 1000 / sampleRate

  const utterances: Utterance[] = []
  // State machine: `idle` scans for a voiced frame; `arming` accumulates the
  // voiced run toward `minSpeechMs`; `inside` tracks the open utterance and its
  // trailing silence run.
  let state: 'idle' | 'arming' | 'inside' = 'idle'
  let runStartMs = 0
  let runVoicedMs = 0
  let utteranceStartMs = 0
  let utteranceEndMs = 0
  let utterancePeakDb = -Infinity
  let silenceMs = 0

  const emit = (): void => {
    if (state !== 'inside') return
    utterances.push({ startMs: utteranceStartMs, endMs: utteranceEndMs, peakDb: utterancePeakDb })
    state = 'idle'
  }

  for (let offset = 0; offset + frameSamples <= samples.length; offset += frameSamples) {
    const frameMsStart = offset * 1000 / sampleRate
    const db = frameLevelDb(samples, offset, frameSamples)
    const voiced = db > thresholdDb
    switch (state) {
      case 'idle': {
        if (voiced) {
          state = 'arming'
          runStartMs = frameMsStart
          runVoicedMs = frameMsExact
          utterancePeakDb = db
        }
        break
      }
      case 'arming': {
        if (voiced) {
          runVoicedMs += frameMsExact
          utterancePeakDb = Math.max(utterancePeakDb, db)
          if (runVoicedMs >= minSpeechMs) {
            state = 'inside'
            utteranceStartMs = runStartMs
            utteranceEndMs = frameMsStart + frameMsExact
            silenceMs = 0
          }
        } else {
          state = 'idle'
        }
        break
      }
      case 'inside': {
        if (voiced) {
          utteranceEndMs = frameMsStart + frameMsExact
          utterancePeakDb = Math.max(utterancePeakDb, db)
          silenceMs = 0
        } else {
          silenceMs += frameMsExact
          if (silenceMs >= endSilenceMs) emit()
        }
        break
      }
    }
  }
  // A trailing open utterance has no closing silence; keep it up to its last
  // voiced frame. A trailing `arming` run never opened and is dropped.
  emit()
  return utterances
}

/**
 * Measure one frame's RMS level in dBFS.
 * @returns the level in dBFS, where 0 dB is full scale and digital silence saturates near -312 dB.
 */
function frameLevelDb(samples: Int16Array, offset: number, frameSamples: number): number {
  let sum = 0
  for (const sample of samples.subarray(offset, offset + frameSamples)) {
    const value = sample / 32768
    sum += value * value
  }
  const rms = Math.sqrt(sum / frameSamples)
  return 20 * Math.log10(Math.max(rms, Number.EPSILON))
}
