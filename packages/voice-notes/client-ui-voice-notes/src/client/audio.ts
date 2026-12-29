/**
 * Browser-owned microphone capture, canonical WAV encoding, streaming energy
 * VAD splitting, and periodic upload buffering. Implemented here (the
 * experimental voice-input package's internals are not importable); the
 * splitter mirrors the host `src/audio/split.ts` algorithm and defaults
 * exactly: RMS → dBFS per 10 ms frame, threshold −45 dBFS, speech ≥ 300 ms
 * opens an utterance, silence ≥ 800 ms closes it.
 * @module voice-notes-client/audio
 */

/** Capture failure kinds the caller localizes. */
export type RecordingErrorKind =
  | 'unavailable' | 'permission' | 'cancelled' | 'interrupted' | 'deviceMissing' | 'empty'

/** Capture failure whose message the UI localizes by kind. */
export class VoiceCaptureError extends Error {
  constructor(readonly kind: RecordingErrorKind) {
    super(kind)
    this.name = 'VoiceCaptureError'
  }
}

/** Analysis and splitting parameters; defaults match the host splitter. */
export interface SplitterOptions {
  /** Frame level above which audio counts as voiced (dBFS). */
  thresholdDb?: number
  /** Voiced duration required before an utterance opens (ms). */
  minSpeechMs?: number
  /** Silence duration that closes an open utterance (ms). */
  endSilenceMs?: number
  /** Analysis hop in milliseconds. */
  frameMs?: number
}

/** One detected utterance on the session timeline. */
export interface ClientUtterance {
  startMs: number
  endMs: number
  peakDb: number
  /** 16 kHz mono samples covering [startMs, endMs). */
  samples: Float32Array
}

const DEFAULT_THRESHOLD_DB = -45
const DEFAULT_MIN_SPEECH_MS = 300
const DEFAULT_END_SILENCE_MS = 800
const DEFAULT_FRAME_MS = 10
/** Canonical capture rate; AudioContext resamples the device stream. */
export const CAPTURE_SAMPLE_RATE = 16000

/**
 * Encode mono floating-point samples as the canonical PCM16 WAV the Host
 * validates (44-byte header, little-endian PCM16).
 */
export function encodeWave(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const text = (at: number, value: string): void => {
    for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i)
  }
  text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, CAPTURE_SAMPLE_RATE, true); view.setUint32(28, CAPTURE_SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (const [i, sample] of samples.entries()) {
    const value = Math.max(-1, Math.min(1, sample))
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
  }
  return bytes
}

/**
 * Encode binary audio for the JSON Remote carrier.
 * @returns base64 with no data URL prefix.
 */
export function audioBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

/** Convert 16 kHz mono float samples to little-endian PCM16 bytes. */
export function encodePcm16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (const [i, sample] of samples.entries()) {
    const value = Math.max(-1, Math.min(1, sample))
    view.setInt16(i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
  }
  return bytes
}

/** Frame RMS level in dBFS (full scale = 0 dB). */
function frameLevelDb(samples: Float32Array, offset: number, frameSamples: number): number {
  let sum = 0
  for (let index = offset; index < offset + frameSamples; index++) {
    const value = samples[index] ?? 0
    sum += value * value
  }
  const rms = Math.sqrt(sum / frameSamples)
  return 20 * Math.log10(Math.max(rms, Number.EPSILON))
}

/**
 * Streaming energy VAD splitter. Feed 16 kHz mono chunks as they arrive; the
 * state machine matches the host splitter: `idle` scans for a voiced frame,
 * `arming` accumulates the voiced run toward `minSpeechMs`, `inside` tracks
 * the open utterance and its trailing silence. Samples of the open utterance
 * are retained and delivered with the emitted bounds.
 */
export class UtteranceSplitter {
  private readonly thresholdDb: number
  private readonly minSpeechMs: number
  private readonly endSilenceMs: number
  private readonly frameSamples: number
  private readonly frameMsExact: number
  private readonly onUtterance: (utterance: ClientUtterance) => void

  private state: 'idle' | 'arming' | 'inside' = 'idle'
  /** Samples received before the current frame boundary. */
  private carry: Float32Array[] = []
  private carryLength = 0
  private receivedSamples = 0
  private runStartSample = 0
  private runVoicedMs = 0
  private utteranceStartMs = 0
  private utteranceEndMs = 0
  private utterancePeakDb = -Infinity
  private silenceMs = 0
  private utteranceChunks: Float32Array[] = []
  private utteranceSampleCount = 0
  private closed = false

  constructor(options: SplitterOptions, onUtterance: (utterance: ClientUtterance) => void) {
    this.thresholdDb = options.thresholdDb ?? DEFAULT_THRESHOLD_DB
    this.minSpeechMs = options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS
    this.endSilenceMs = options.endSilenceMs ?? DEFAULT_END_SILENCE_MS
    const frameMs = options.frameMs ?? DEFAULT_FRAME_MS
    this.frameSamples = Math.max(1, Math.round(CAPTURE_SAMPLE_RATE * frameMs / 1000))
    this.frameMsExact = this.frameSamples * 1000 / CAPTURE_SAMPLE_RATE
    this.onUtterance = onUtterance
  }

  /** Feed one 16 kHz mono chunk; utterances emit synchronously as they close. */
  feed(samples: Float32Array): void {
    if (this.closed || samples.length === 0) return
    this.carry.push(samples)
    this.carryLength += samples.length
    while (this.carryLength >= this.frameSamples) {
      const frame = this.takeFrame()
      this.processFrame(frame)
    }
  }

  /** Flush a trailing open utterance; further feeds are ignored. */
  finish(): void {
    if (this.closed) return
    this.closed = true
    this.emit()
  }

  private takeFrame(): Float32Array {
    const frame = new Float32Array(this.frameSamples)
    let filled = 0
    while (filled < this.frameSamples) {
      const chunk = this.carry[0] as Float32Array
      const needed = this.frameSamples - filled
      const take = Math.min(needed, chunk.length)
      frame.set(take === chunk.length ? chunk : chunk.subarray(0, take), filled)
      filled += take
      if (take === chunk.length) {
        this.carry.shift()
        this.carryLength -= chunk.length
      } else {
        this.carry[0] = chunk.subarray(take)
        this.carryLength -= take
      }
    }
    return frame
  }

  private processFrame(frame: Float32Array): void {
    this.receivedSamples += this.frameSamples
    const db = frameLevelDb(frame, 0, this.frameSamples)
    const voiced = db > this.thresholdDb
    switch (this.state) {
      case 'idle': {
        if (voiced) {
          this.state = 'arming'
          this.runStartSample = this.receivedSamples - this.frameSamples
          this.runVoicedMs = this.frameMsExact
          this.utterancePeakDb = db
        }
        break
      }
      case 'arming': {
        if (voiced) {
          this.runVoicedMs += this.frameMsExact
          this.utterancePeakDb = Math.max(this.utterancePeakDb, db)
          if (this.runVoicedMs >= this.minSpeechMs) {
            this.state = 'inside'
            this.utteranceStartMs = this.runStartSample * 1000 / CAPTURE_SAMPLE_RATE
            this.utteranceEndMs = this.receivedSamples * 1000 / CAPTURE_SAMPLE_RATE
            this.silenceMs = 0
          }
        } else {
          this.state = 'idle'
        }
        break
      }
      case 'inside': {
        if (voiced) {
          this.utteranceEndMs = this.receivedSamples * 1000 / CAPTURE_SAMPLE_RATE
          this.utterancePeakDb = Math.max(this.utterancePeakDb, db)
          this.silenceMs = 0
        } else {
          this.silenceMs += this.frameMsExact
          if (this.silenceMs >= this.endSilenceMs) this.emit()
        }
        break
      }
    }
    if (this.state === 'inside') {
      this.utteranceChunks.push(frame)
      this.utteranceSampleCount += frame.length
    } else if (this.utteranceChunks.length > 0) {
      this.utteranceChunks = []
      this.utteranceSampleCount = 0
    }
  }

  private emit(): void {
    if (this.state !== 'inside') return
    const samples = new Float32Array(this.utteranceSampleCount)
    let offset = 0
    for (const chunk of this.utteranceChunks) {
      samples.set(chunk, offset)
      offset += chunk.length
    }
    this.utteranceChunks = []
    this.utteranceSampleCount = 0
    const utterance: ClientUtterance = {
      startMs: this.utteranceStartMs,
      endMs: this.utteranceEndMs,
      peakDb: this.utterancePeakDb,
      samples,
    }
    this.state = 'idle'
    this.onUtterance(utterance)
  }
}

/**
 * Periodic upload accumulator: retains session PCM until one upload interval
 * of samples has gathered, then hands the exact block to the flush callback.
 */
export class UploadBuffer {
  private readonly intervalSamples: number
  private readonly onFlush: (samples: Float32Array) => Promise<void> | void
  private pending: Float32Array[] = []
  private pendingLength = 0
  private flushing = false

  constructor(intervalMs: number, onFlush: (samples: Float32Array) => Promise<void> | void) {
    this.intervalSamples = Math.max(1, Math.round(CAPTURE_SAMPLE_RATE * intervalMs / 1000))
    this.onFlush = onFlush
  }

  /** Retain one chunk; flushes synchronously when a full interval has gathered. */
  push(samples: Float32Array): void {
    if (this.intervalSamples <= 1) {
      void this.onFlush(samples)
      return
    }
    this.pending.push(samples)
    this.pendingLength += samples.length
    while (this.pendingLength >= this.intervalSamples && !this.flushing) {
      const block = new Float32Array(this.intervalSamples)
      let filled = 0
      while (filled < this.intervalSamples) {
        const chunk = this.pending[0] as Float32Array
        const take = Math.min(this.intervalSamples - filled, chunk.length)
        block.set(take === chunk.length ? chunk : chunk.subarray(0, take), filled)
        filled += take
        if (take === chunk.length) {
          this.pending.shift()
          this.pendingLength -= chunk.length
        } else {
          this.pending[0] = chunk.subarray(take)
          this.pendingLength -= take
        }
      }
      this.flushing = true
      void Promise.resolve(this.onFlush(block)).catch(() => undefined).finally(() => {
        this.flushing = false
      })
    }
  }

  /** Push the remaining samples through the flush callback. */
  async flush(): Promise<void> {
    if (this.pendingLength === 0) return
    const rest = new Float32Array(this.pendingLength)
    let filled = 0
    for (const chunk of this.pending) {
      rest.set(chunk, filled)
      filled += chunk.length
    }
    this.pending = []
    this.pendingLength = 0
    await this.onFlush(rest)
  }
}

/**
 * One microphone acquisition streaming 16 kHz mono frames to the owner.
 * The AudioContext is created at the canonical rate so the browser resamples
 * the device stream; a zero-gain tap feeds every buffer to {@link onAudio}.
 */
export class Recording {
  private stream: MediaStream | undefined
  private context: AudioContext | undefined
  // ScriptProcessorNode is deprecated but is the only streaming tap without a
  // separate AudioWorklet module URL; the deprecation is a deliberate choice.
  // oxlint-disable-next-line typescript/no-deprecated
  private processor: ScriptProcessorNode | undefined
  private analyser: AnalyserNode | undefined
  private levelSamples = new Float32Array(256)
  private paused = false
  private capturedSamples = 0
  private readonly lifetime = new AbortController()

  private collector: ((samples: Float32Array) => void) | undefined

  constructor(
    private readonly onDispose: () => void,
    private readonly onAudio: (samples: Float32Array) => void = () => {},
    private readonly deviceId = '',
  ) {}

  /** Attach an extra frame collector (mic test clip recorder). */
  setCollector(collector: ((samples: Float32Array) => void) | undefined): void {
    this.collector = collector
  }

  /** The capture AudioContext rate (browser-resampled to 16 kHz). */
  sampleRate(): number {
    return this.context?.sampleRate ?? 16000
  }

  /**
   * Acquire the microphone and start delivering 16 kHz mono frames.
   * @throws VoiceCaptureError with a localizable kind on failure.
   */
  async start(): Promise<void> {
    const devices = (navigator as Partial<Navigator>).mediaDevices
    if (!devices) throw new VoiceCaptureError('unavailable')
    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({
        audio: {
          echoCancellation: true, noiseSuppression: true,
          ...(this.deviceId === '' ? {} : { deviceId: { exact: this.deviceId } }),
        },
        video: false,
      })
    } catch (error) {
      if (error instanceof DOMException) {
        if (error.name === 'NotAllowedError') throw new VoiceCaptureError('permission')
        if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') throw new VoiceCaptureError('deviceMissing')
      }
      throw error
    }
    if (this.lifetime.signal.aborted) {
      stream.getTracks().forEach((track) => { track.stop() })
      throw new VoiceCaptureError('cancelled')
    }
    this.stream = stream
    try {
      const context = new AudioContext({ sampleRate: CAPTURE_SAMPLE_RATE })
      this.context = context
      const source = context.createMediaStreamSource(stream)
      const analyser = context.createAnalyser()
      analyser.fftSize = this.levelSamples.length
      this.analyser = analyser
      // oxlint-disable-next-line typescript/no-deprecated -- deliberate legacy tap, see the field note
      const processor = context.createScriptProcessor(2048, 1, 1)
      this.processor = processor
      // oxlint-disable-next-line typescript/no-deprecated -- deliberate legacy tap
      processor.onaudioprocess = (event) => {
        if (this.paused) return
        // oxlint-disable-next-line typescript/no-deprecated -- legacy tap
        const input = event.inputBuffer.getChannelData(0)
        const frame = new Float32Array(input.length)
        frame.set(input)
        this.capturedSamples += frame.length
        this.onAudio(frame)
        this.collector?.(frame)
      }
      const sink = context.createGain()
      sink.gain.value = 0
      source.connect(analyser)
      source.connect(processor)
      processor.connect(sink)
      sink.connect(context.destination)
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  /** Pause delivery (frames are dropped, the session timeline pauses). */
  pause(): void {
    this.paused = true
  }

  /** Resume delivery after a pause. */
  resume(): void {
    this.paused = false
  }

  /**
   * Read the live microphone level for UI meters.
   * @returns the measured RMS amplitude, or zero outside capture.
   */
  amplitude(): number {
    const analyser = this.analyser
    if (analyser === undefined || this.paused) return 0
    analyser.getFloatTimeDomainData(this.levelSamples)
    let sum = 0
    for (const sample of this.levelSamples) sum += sample * sample
    return Math.sqrt(sum / this.levelSamples.length)
  }

  /**
   * Captured (unpaused) audio duration on the session timeline.
   * @returns milliseconds of retained audio so far.
   */
  durationMs(): number {
    return this.capturedSamples * 1000 / CAPTURE_SAMPLE_RATE
  }

  /**
   * Finish capture and release the device.
   * @throws VoiceCaptureError `empty` when nothing was captured.
   */
  async stop(): Promise<void> {
    if (this.capturedSamples === 0) {
      await this.dispose()
      throw new VoiceCaptureError('empty')
    }
    await this.dispose()
  }

  /** Release every capture resource; idempotent. */
  async dispose(): Promise<void> {
    this.lifetime.abort(new VoiceCaptureError('cancelled'))
    this.stream?.getTracks().forEach((track) => { track.stop() })
    this.stream = undefined
    if (this.processor !== undefined) {
      // oxlint-disable-next-line typescript/no-deprecated -- teardown of the legacy tap
      this.processor.onaudioprocess = null
      try { this.processor.disconnect() } catch { /* already disconnected with the context */ }
      this.processor = undefined
    }
    this.analyser = undefined
    const context = this.context
    this.context = undefined
    try {
      if (context !== undefined && context.state !== 'closed') await context.close()
    } finally {
      this.onDispose()
    }
  }
}
