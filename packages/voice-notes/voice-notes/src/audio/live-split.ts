/**
 * Rolling-window host-side utterance splitting for live sessions (phase-4
 * 实时策略 §5.1 二期方案): the client streams raw 16 kHz mono PCM16 chunks
 * (320 ms cadence), and this splitter feeds them through the same
 * {@link splitUtterances} energy VAD the import job uses — one shared
 * implementation. An utterance is emitted only once its closing silence has
 * actually been observed in the stream (end + endSilenceMs ≤ received
 * duration), so a burst that is still open at the buffer edge never emits
 * early; `flush` drains a trailing open utterance when the session stops.
 * @module dsh-voice-notes/audio/live-split
 */

import {
  DEFAULT_END_SILENCE_MS, DEFAULT_FRAME_MS, DEFAULT_MIN_SPEECH_MS, DEFAULT_SAMPLE_RATE,
  DEFAULT_SPEECH_THRESHOLD_DB, splitUtterances,
} from './split.ts'

/** Bytes per millisecond of canonical 16 kHz mono PCM16 audio. */
export const PCM_BYTES_PER_MS = 32

/** R1:预解码开放句的最小时长(毫秒)——不足不提交。 */
export const OPEN_UTTERANCE_MIN_MS = 500

/** R1:预解码截断窗口(毫秒)——超长开放句只取末段(whisper 30s 窗口径)。 */
export const PARTIAL_PREVIEW_WINDOW_MS = 30_000

/** One utterance emitted from the live stream, with its PCM slice. */
export interface LiveUtterance {
  /** Inclusive start on the session timeline, in milliseconds. */
  startMs: number
  /** End on the session timeline (last voiced frame), in milliseconds. */
  endMs: number
  /** Maximum frame level inside the utterance (dBFS). */
  peakDb: number
  /** PCM16 mono slice covering [startMs, endMs). */
  pcm: Buffer
}

/** Tunable splitter parameters; omission mirrors the import defaults. */
export interface LiveStreamSplitterOptions {
  thresholdDb?: number
  minSpeechMs?: number
  endSilenceMs?: number
  /** R5 静音提前出稿:静音达 earlyCloseMs 即提前闭句(早于 endSilenceMs;0=关闭)。 */
  earlyCloseMs?: number
  frameMs?: number
  sampleRate?: number
}

/**
 * Rolling splitter over a live PCM stream. `feed` returns the utterances
 * whose closing silence has fully arrived; the retained window trims back to
 * the last emitted utterance's end so arming runs and open utterances keep
 * their absolute timeline through `baseMs` bookkeeping.
 */
export class LiveStreamSplitter {
  private readonly thresholdDb: number
  private readonly minSpeechMs: number
  private readonly endSilenceMs: number
  private readonly earlyCloseMs: number
  private readonly frameMs: number
  private readonly sampleRate: number
  /** PCM received but not yet emitted/trimmed, aligned to `baseMs`. */
  private buffer: Buffer
  /** Session-timeline position of `buffer[0]`, in milliseconds. */
  private baseMs: number
  /** Absolute session duration accepted so far, in milliseconds. */
  private receivedMs: number

  constructor(options: LiveStreamSplitterOptions = {}) {
    this.thresholdDb = options.thresholdDb ?? DEFAULT_SPEECH_THRESHOLD_DB
    this.minSpeechMs = options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS
    this.endSilenceMs = options.endSilenceMs ?? DEFAULT_END_SILENCE_MS
    this.earlyCloseMs = Math.min(options.earlyCloseMs ?? 0, this.endSilenceMs)
    this.frameMs = options.frameMs ?? DEFAULT_FRAME_MS
    this.sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE
    this.buffer = Buffer.alloc(0)
    this.baseMs = 0
    this.receivedMs = 0
  }

  /** Absolute duration of audio accepted so far, in milliseconds. */
  get receivedMsValue(): number {
    return this.receivedMs
  }

  /** Duration currently held in the rolling window, in milliseconds. */
  get bufferedMs(): number {
    return this.buffer.length / PCM_BYTES_PER_MS
  }

  /**
   * Feed one PCM16 mono chunk (even byte length) and emit every utterance
   * whose closing silence has been observed.
   * @param chunk - PCM16 little-endian mono bytes; must start 2-byte aligned.
   * @returns utterances in timeline order with their PCM slices.
   * @throws when the chunk carries a partial frame.
   */
  feed(chunk: Buffer): LiveUtterance[] {
    if (chunk.length % 2 !== 0) throw new Error('PCM16 audio chunks must carry a whole number of frames')
    if (chunk.length === 0) return []
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk])
    this.receivedMs += Math.round(chunk.length / PCM_BYTES_PER_MS)
    const windowMs = this.buffer.length / PCM_BYTES_PER_MS
    const found = splitUtterances(this.buffer, {
      thresholdDb: this.thresholdDb,
      minSpeechMs: this.minSpeechMs,
      endSilenceMs: this.endSilenceMs,
      frameMs: this.frameMs,
      sampleRate: this.sampleRate,
    })
    // A trailing utterance whose closing silence has not fully arrived stays
    // held (it may still extend); everything closed emits now.
    // R5 静音提前出稿:闭句判定取 earlyCloseMs(默认= endSilenceMs,行为不变);
    // 提前闭的句与完整闭句走同一 emit/落库链(时间轴由 endMs 权威标注)。
    const closeSilenceMs = Math.max(this.earlyCloseMs, 0) > 0 ? this.earlyCloseMs : this.endSilenceMs
    const closed = found.filter(utterance => utterance.endMs + closeSilenceMs <= windowMs)
    if (closed.length === 0) return []
    const emitted: LiveUtterance[] = closed.map((utterance) => {
      const startByte = Math.floor(utterance.startMs * PCM_BYTES_PER_MS)
      const endByte = Math.min(this.buffer.length, Math.ceil(utterance.endMs * PCM_BYTES_PER_MS))
      return {
        startMs: this.baseMs + utterance.startMs,
        endMs: this.baseMs + utterance.endMs,
        peakDb: utterance.peakDb,
        pcm: Buffer.from(this.buffer.subarray(startByte, Math.max(endByte, startByte + 2))),
      }
    })
    // Trim back to the last emission's end: silence after it is retained so a
    // later arming run keeps its full evidence on the absolute timeline.
    const lastEnd = closed[closed.length - 1]?.endMs ?? 0
    const dropMs = Math.max(0, Math.round(lastEnd))
    if (dropMs > 0) {
      this.buffer = Buffer.from(this.buffer.subarray(Math.min(this.buffer.length, dropMs * PCM_BYTES_PER_MS)))
      this.baseMs += dropMs
    }
    return emitted
  }

  /**
   * 质量轮 R1:开放句视图——当前尚未闭合的句(已见 startMs → 已收末端)的
   * PCM 切片,供离线模型周期性预解码提交 partial。开放不足 500ms 不预解码;
   * 切片截取末 30s(whisper 30s 窗口径)防超长开放句预解码变慢。
   * @returns the open utterance slice, or `null` when nothing is open.
   */
  openUtterance(): LiveUtterance | null {
    const windowMs = this.buffer.length / PCM_BYTES_PER_MS
    if (windowMs <= 0) return null
    const found = splitUtterances(this.buffer, {
      thresholdDb: this.thresholdDb,
      minSpeechMs: this.minSpeechMs,
      endSilenceMs: this.endSilenceMs,
      frameMs: this.frameMs,
      sampleRate: this.sampleRate,
    })
    const open = found.find(utterance => utterance.endMs + this.endSilenceMs > windowMs)
    if (open === undefined) return null
    const openMs = windowMs - open.startMs
    if (openMs < OPEN_UTTERANCE_MIN_MS) return null
    const sliceStartMs = Math.max(open.startMs, windowMs - PARTIAL_PREVIEW_WINDOW_MS)
    const startByte = Math.floor(sliceStartMs * PCM_BYTES_PER_MS)
    const endByte = Math.min(this.buffer.length, Math.ceil(windowMs * PCM_BYTES_PER_MS))
    if (endByte - startByte < 2) return null
    return {
      startMs: this.baseMs + sliceStartMs,
      endMs: this.baseMs + windowMs,
      peakDb: open.peakDb,
      pcm: Buffer.from(this.buffer.subarray(startByte, endByte)),
    }
  }

  /**
   * Drain the session's trailing utterance (a stop closes it at its last
   * voiced frame, matching the import path's tail handling).
   * @returns zero utterances when nothing remains, otherwise the tail.
   */
  flush(): LiveUtterance[] {
    const windowMs = this.buffer.length / PCM_BYTES_PER_MS
    if (windowMs <= 0) return []
    const found = splitUtterances(this.buffer, {
      thresholdDb: this.thresholdDb,
      minSpeechMs: this.minSpeechMs,
      endSilenceMs: this.endSilenceMs,
      frameMs: this.frameMs,
      sampleRate: this.sampleRate,
    })
    const emitted = found.map((utterance) => {
      const startByte = Math.floor(utterance.startMs * PCM_BYTES_PER_MS)
      const endByte = Math.min(this.buffer.length, Math.ceil(utterance.endMs * PCM_BYTES_PER_MS))
      return {
        startMs: this.baseMs + utterance.startMs,
        endMs: this.baseMs + utterance.endMs,
        peakDb: utterance.peakDb,
        pcm: Buffer.from(this.buffer.subarray(startByte, Math.max(endByte, startByte + 2))),
      }
    })
    this.buffer = Buffer.alloc(0)
    this.baseMs = this.receivedMs
    return emitted
  }
}
