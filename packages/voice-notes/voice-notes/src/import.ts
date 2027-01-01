/**
 * Import transcription job (functional design §4.3 / §6.5): read the
 * finalized canonical WAV, split utterances with the energy VAD, transcribe
 * each one through the composed recognizer, store segments on the file
 * timeline, and classify per the import rule (windowed feed when
 * `import.autoClassify`, one batch after the whole file otherwise).
 * Resumable: stored sentences (max end_ms) are never redone. Progress
 * streams as `import` follow events; runs under `ctx.jobs` when the
 * composition provides the registry, in-process otherwise.
 * @module dsh-voice-notes/import
 */

import { readFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { SegmentRow } from './types.ts'
import { splitUtterances } from './audio/split.ts'
import { validateCanonicalPcmWav } from './audio/wav.ts'
import type { ClassifyRuntime } from './classify/runtime.ts'
import type { VoiceStore } from './store.ts'
import type { VoiceNotesEvent } from './types.ts'
import { msg, type MsgKey, type MsgParams } from './messages.ts'

/** Follow-stream event sink (the controller's hub). */
export interface ImportEventSink {
  publish(event: VoiceNotesEvent): void
}

/** Speech surface consumed structurally (no experimental package reference). */
interface SpeechToTextFace {
  resolve(request: { audio: Buffer }): unknown
  transcribe(spec: unknown, signal: AbortSignal): Promise<{ text: string }>
}

/** Per-recording import progress published to followers. */
function progress(
  recordingId: number,
  phase: Extract<VoiceNotesEvent, { type: 'import' }>['phase'],
  processedMs: number,
  totalMs: number,
  message?: string,
): VoiceNotesEvent {
  return {
    type: 'import',
    recordingId,
    phase,
    processedMs: Math.round(processedMs),
    totalMs: Math.round(totalMs),
    percent: totalMs > 0 ? Math.min(100, Math.round((processedMs / totalMs) * 100)) : 0,
    ...(message === undefined ? {} : { message }),
  }
}

/** Default renderer when the controller does not supply one. */
function managerT(key: MsgKey, params?: MsgParams): string {
  return msg('zh', key, params)
}

/** One active import's control face the manager keeps. */
export interface ImportJob {
  /** Abort the current transcription pass; stored sentences are kept. */
  abort(): void
}

/** Ports the job needs; the controller wires the real implementations. */
/** Locale-resolved message renderer shared with the controller. */
export type ImportMsg = (key: MsgKey, params?: MsgParams) => string

export interface ImportJobDeps {
  /** Bilingual message renderer from the controller (M6); omission falls back to zh. */
  t?: ImportMsg
  store: VoiceStore
  classify: ClassifyRuntime
  events: ImportEventSink
  /** Absolute audio directory; recording rows store paths relative to it. */
  audioDir: string
  speech(): SpeechToTextFace | undefined
  /** Import classification rule from the plugin config. */
  autoClassify(): boolean
  /** Live split thresholds mirrored from the plugin config. */
  splitOptions(): { thresholdDb: number; endSilenceMs: number }
  /** Registry start when the composition provides `ctx.jobs`; else in-process. */
  startBackground?(run: (signal: AbortSignal) => Promise<void>, label: string): { abort(): void } | undefined
  /** Inference ms is approximated from wall time; tests inject a fixed value. */
  now?(): number
  /** Quality round Phase A: clean a transcript before it lands (setting-gated). */
  cleanTranscript?(text: string, peakDb: number | null): string
  /** Quality round Phase B: fire-and-forget polish hook at completion (setting-gated inside). */
  onComplete?(recordingId: number): void
}

/**
 * Structural face of `ctx.jobs` (the background-job registry). Typed here —
 * the kind literal stays an open string because the registry's own union is
 * declaration-merged by the package that provides the registry plugin.
 */
export interface JobsRegistryFace {
  start(spec: {
    kind: string
    label: string
    run(job: {
      append(text: string, options?: { channel?: string }): void
      updateProgress(line: string): void
    }): {
      cancel(reason?: string): void
      done: Promise<{ status: 'completed' | 'killed' | 'failed'; detail?: string }>
    }
  }): { id: string }
}

/**
 * Owns the import executions for one controller instance: per-recording
 * handles (abort), the serial gate (`maxConcurrentJobs=1` → one at a time,
 * rest queued), and the job-body implementation shared by both paths.
 */
export class ImportManager {
  private readonly handles = new Map<number, ImportJob>()
  private queue: Array<{ recordingId: number; resolve: () => void }> = []
  private running = false

  constructor(private readonly deps: ImportJobDeps) {}

  /** Whether a transcription job is queued or running for the recording. */
  isActive(recordingId: number): boolean {
    return this.handles.has(recordingId) || this.queue.length > 0
  }

  /**
   * Launch the transcription job for one finalized recording.
   * @param recordingId - the processing recording to transcribe.
   * @param label - job label shown by the registry.
   */
  start(recordingId: number, label: string): void {
    const run = async (signal: AbortSignal): Promise<void> => {
      await this.runOne(recordingId, signal)
    }
    // eslint-disable-next-line typescript/unbound-method -- registry is a function property on a plain deps object
    const registry = this.deps.startBackground
    if (registry !== undefined) {
      // The jobs registry rejects issuance when no live agent session serves
      // this host (servesOwner=false) — imports must survive that and fall
      // back to the identical in-process runner instead of failing the RPC.
      try {
        const handle = registry(run, label)
        if (handle !== undefined) {
          this.handles.set(recordingId, handle)
          return
        }
      } catch {
        // fall through to the in-process runner below
      }
    }
    const controller = new AbortController()
    this.handles.set(recordingId, {
      abort: () => { controller.abort(new Error('cancelled')) },
    })
    void run(controller.signal).catch(() => {})
  }

  /**
   * Cancel the import: while transcribing, stop the job and keep stored
   * sentences (the caller marks the row `done` with a cancelled title);
   * the queued form is dropped from the gate.
   */
  cancel(recordingId: number): void {
    const handle = this.handles.get(recordingId)
    if (handle !== undefined) {
      handle.abort()
      this.handles.delete(recordingId)
      return
    }
    // Drop a pending serial slot if one waits for this recording.
    const pending = this.queue.find(entry => entry.recordingId === recordingId)
    if (pending !== undefined) {
      this.queue = this.queue.filter(entry => entry !== pending)
      this.pendingWaiters.delete(recordingId)
      pending.resolve()
    }
  }

  /** Waiters keyed by recording for queue cancellation. */
  private readonly pendingWaiters = new Map<number, () => void>()

  /** Serial gate: run `work` one at a time; concurrent calls queue in order. */
  private async gate(work: () => Promise<void>, recordingId: number): Promise<void> {
    if (this.running) {
      await new Promise<void>((resolve) => {
        this.pendingWaiters.set(recordingId, resolve)
        this.queue.push({ recordingId, resolve })
      })
    }
    this.running = true
    try {
      await work()
    } finally {
      this.running = false
      const next = this.queue.shift()
      next?.resolve()
    }
  }

  /** The job body: split → transcribe → store → classify → settle the row. */
  private async runOne(recordingId: number, signal: AbortSignal): Promise<void> {
    await this.gate(async () => {
      const { store, classify, events } = this.deps
      const row = await store.getRecording(recordingId)
      if (row === undefined || row.audio_path === null) return
      try {
        const audioPath = resolve(row.audio_path) === row.audio_path
          ? row.audio_path
          : join(this.deps.audioDir, row.audio_path)
        const bytes = await readFile(audioPath)
        const seconds = validateCanonicalPcmWav(bytes, Number.MAX_SAFE_INTEGER / 32000)
        const totalMs = seconds * 1000
        const pcm = new Int16Array(bytes.buffer, bytes.byteOffset + 44, Math.floor((bytes.byteLength - 44) / 2))

        const utterances = splitUtterances(pcm, this.deps.splitOptions())
        events.publish(progress(recordingId, 'split', 0, totalMs))
        if (signal.aborted) return

        // Resume: stored sentences are never redone.
        const [resumeEndMs, startSeq] = await Promise.all([
          store.maxSegmentEndMs(recordingId),
          store.maxSegmentSeq(recordingId),
        ])
        const pending = utterances.filter(utterance => utterance.startMs >= resumeEndMs)
        let seq = startSeq
        const speech = this.deps.speech()
        if (speech === undefined) {
          throw Object.assign(new Error((this.deps.t ?? managerT)('import.speechUnavailable')), { name: 'ImportSpeechUnavailable' })
        }
        const batched: SegmentRow[] = []

        for (const utterance of pending) {
          // Cancel mid-file: keep stored sentences, settle as cancelled.
          try {
            signal.throwIfAborted()
          } catch {
            await this.settleCancelled(recordingId, totalMs)
            return
          }
          const audio = encodeUtteranceWav(pcm, utterance.startMs, utterance.endMs)
          const spec = speech.resolve({ audio })
          const started = this.deps.now?.() ?? Date.now()
          const transcript = await speech.transcribe(spec, signal)
          const inferenceMs = (this.deps.now?.() ?? Date.now()) - started
          const segmentId = await store.insertSegment({
            recording_id: recordingId,
            seq: seq + 1,
            start_ms: Math.round(utterance.startMs),
            end_ms: Math.round(utterance.endMs),
            text: this.deps.cleanTranscript?.(transcript.text, utterance.peakDb) ?? transcript.text,
            peak_db: utterance.peakDb,
            inference_ms: inferenceMs,
          })
          seq += 1
          const segment = await store.getSegment(segmentId)
          if (segment === undefined) continue
          batched.push(segment)
          events.publish(progress(recordingId, 'transcribe', utterance.endMs, totalMs))
          events.publish({ type: 'segment', recordingId, segment })
          if (this.deps.autoClassify()) classify.feed(recordingId, segment)
        }

        // eslint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- config value may arrive as either boolean shape
        const batchClassify = this.deps.autoClassify() === false
        if (batchClassify && batched.length > 0) {
          events.publish(progress(recordingId, 'classify', totalMs, totalMs))
          await classify.classifyBatch(recordingId, batched)
        }
        await store.updateRecording(recordingId, { status: 'done', ended_at: new Date().toISOString() })
        events.publish(progress(recordingId, 'done', totalMs, totalMs))
        this.deps.onComplete?.(recordingId)
      } catch (error) {
        if (signal.aborted) {
          await this.settleCancelled(recordingId, 0)
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        await store.updateRecording(recordingId, { status: 'failed', fail_reason: message, ended_at: new Date().toISOString() })
        events.publish(progress(recordingId, 'failed', 0, 0, message))
      }
    }, recordingId)
  }

  /** Settle a cancelled import: keep stored sentences, mark done, annotate. */
  private async settleCancelled(recordingId: number, totalMs: number): Promise<void> {
    const row = await this.deps.store.getRecording(recordingId)
    const baseTitle = row?.title ?? ''
    const suffix = (this.deps.t ?? managerT)('import.cancelledSuffix')
    const title = baseTitle !== '' && baseTitle.includes(suffix) ? baseTitle : (baseTitle + suffix).trim()
    await this.deps.store.updateRecording(recordingId, { status: 'done', ended_at: new Date().toISOString(), title })
    this.deps.events.publish(progress(recordingId, 'cancelled', totalMs, totalMs))
    this.deps.onComplete?.(recordingId)
  }

  /**
   * Host-side guard for the import limits (the dialog pre-checks; this is the
   * direct-call backstop). Throws when the finalized file exceeds the caps.
   */
  async assertWithinLimits(recordingId: number, limits: { maxFileMb: number; maxDurationHours: number }): Promise<void> {
    const row = await this.deps.store.getRecording(recordingId)
    if (row === undefined || row.audio_path === null) return
    const { stat } = await import('node:fs/promises')
    const size = (await stat(join(this.deps.audioDir, row.audio_path))).size
    if (size > limits.maxFileMb * 1024 * 1024) {
      throw Object.assign(new Error((this.deps.t ?? managerT)('import.tooLarge', { limit: limits.maxFileMb })), { name: 'ImportTooLarge' })
    }
    const durationMs = ((size - 44) / 32000) * 1000
    if (durationMs > limits.maxDurationHours * 3600000) {
      throw Object.assign(new Error((this.deps.t ?? managerT)('import.tooLong', { limit: limits.maxDurationHours })), { name: 'ImportTooLong' })
    }
  }

  /** Test seam: run one job body directly. */
  async runOnePublic(recordingId: number): Promise<void> {
    await this.runOne(recordingId, new AbortController().signal)
  }

  /** Test seam: run one job body with a caller-owned signal. */
  async runOnePublicWithSignal(recordingId: number, signal: AbortSignal): Promise<void> {
    await this.runOne(recordingId, signal)
  }

  /**
   * Delete an unfinished upload's file (upload-phase cancel path).
   * n8: absolute-path rows are pass-through originals and are never deleted.
   */
  async deleteAudioFile(recordingId: number): Promise<void> {
    const row = await this.deps.store.getRecording(recordingId)
    const audioPath = row?.audio_path
    if (audioPath !== null && audioPath !== undefined && resolve(audioPath) !== audioPath) {
      await unlink(join(this.deps.audioDir, audioPath)).catch(() => undefined)
    }
  }
}

/** Extract one utterance's samples as a canonical WAV (44-byte header + PCM16). */
export function encodeUtteranceWav(pcm: Int16Array, startMs: number, endMs: number): Buffer {
  const startSample = Math.max(0, Math.floor(startMs * 16))
  const endSample = Math.min(pcm.length, Math.ceil(endMs * 16))
  const length = Math.max(2, endSample - startSample - ((endSample - startSample) % 2 === 1 ? 1 : 0))
  const bytes = Buffer.alloc(44 + length * 2)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVE', 8, 'ascii')
  bytes.write('fmt ', 12, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii')
  bytes.writeUInt32LE(length * 2, 40)
  for (let index = 0; index < length; index++) {
    bytes.writeInt16LE(pcm[startSample + index] ?? 0, 44 + index * 2)
  }
  return bytes
}
