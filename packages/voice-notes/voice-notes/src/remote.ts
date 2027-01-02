/**
 * Voice notes Typert Remote (`voiceNotes` namespace): live session control,
 * per-utterance transcription intake, streaming audio persistence, the
 * per-recording follow event source, and the AI classification pipeline
 * (windows, rule/LLM tiers, manual passes, settings updates).
 * @module dsh-voice-notes/remote
 */

import { mkdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Context, type Volatile } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { expandHomePath } from '@deepseek-ai/dsh-home-paths'
import { registerAgentSurface } from './agent-wiring.ts'
import { repairPcmWavHeader, StreamingWavWriter, validateCanonicalPcmWav } from './audio/wav.ts'
import { LiveStreamSplitter, type LiveUtterance } from './audio/live-split.ts'
import { registerAudioRoutes } from './audio/http.ts'
import { renderSubtitles } from './audio/subtitles.ts'
import { encodeUtteranceWav, ImportManager, type ImportJobDeps } from './import.ts'
import { readConfigValue } from './index.ts'
import { cleanTranscriptText, compressionRatio, isHallucination, ensureTerminalPunctuation, COMPRESSION_RATIO_THRESHOLD } from './transcript-postprocess.ts'
import { polishSegments } from './polish.ts'
import { encryptSecret, decryptSecret, isEncryptedText, migrateSecret } from './secret-crypto.ts'
import { enhancePunctuation, punctModelReady } from './punctuation.ts'
import { buildMergePlan, mergeSnapshotKey, type ItemSnapshot } from './merge-review.ts'
import { msg, type MsgKey, type MsgParams } from './messages.ts'
import { ClassifyRuntime } from './classify/runtime.ts'
import { defaultStreamText, probeCustomConnection, resolveDshTarget, setMsgLocale } from './classify/llm.ts'
import { SpeakerTracker, DEFAULT_SPEAKER_THRESHOLD } from './speaker-tracker.ts'
import { VoiceStore } from './store.ts'
import type {
  AudioInfo, AudioMeta, CategoryInit, CategoryPatch, CategoryRow, ClassifyConfigPatch, ItemPatch, ItemRow,
  RecordingMode, RecordingRow, RecordingSummary, SegmentRow, SessionOptions, StreamingStatusWire,
  VoiceNotesEvent, VoiceSearchResult,
} from './types.ts'
// ClassifyConfigPatch gains uiLanguage/displayTimezone via types.ts update
import type { ClassifyModelSettings } from './classify/llm.ts'
import type { ImportConfig } from './index.ts'

/**
 * The transcription surface this composition consumes. Typed structurally:
 * the provider registry belongs to the experimental speech suite, and a
 * release package must not name it; the bundle composes the service and this
 * package reads it through the optional-service store at call time.
 */
interface SpeechToTextFace {
  resolve(request: { audio: Buffer }): unknown
  transcribe(spec: unknown, signal: AbortSignal): Promise<{ text: string }>
}

/** Map an import body outcome to the registry's terminal status. */
function signalStatus(signal: AbortSignal, _error: unknown): 'killed' | 'failed' {
  return signal.aborted ? 'killed' : 'failed'
}

/** Read the optional speech service without widening the plugin's inject set. */
function speechOf(ctx: Context): SpeechToTextFace | undefined {
  return ctx.get('speechToText') as SpeechToTextFace | undefined
}

/** Streaming session the host consumes (structural; no package import). */
interface StreamingSessionLike {
  feed(chunk: { sampleRate: number; samples: Float32Array }): void
  partial(): string
  finalize(): string
  embed(samples: Float32Array): Float32Array | null
  release(): void
}

/** Structural face of `ctx.streamingAsr` (phase-6 optional service). */
interface StreamingAsrServiceFace {
  status(): StreamingStatusWire
  onChange(cb: (event: unknown) => void): () => void
  ensureReady(): Promise<boolean>
  createSession(): StreamingSessionLike
}

/** Read the optional streaming service; absent compositions run the utterance path. */
function streamingAsrOf(ctx: Context): StreamingAsrServiceFace | undefined {
  return ctx.get('streamingAsr') as StreamingAsrServiceFace | undefined
}

/** Milliseconds of canonical 16 kHz mono PCM16 audio per byte of payload. */
const MS_PER_AUDIO_BYTE = 1000 / (16000 * 2)

/** One live capture owned by this process: its writer and utterance counter. */
interface LiveSession {
  readonly writer: StreamingWavWriter | null
  /** Next utterance sequence number on this recording. */
  seq: number
  /** Last accepted upload chunk seq (m3: monotonic guard). */
  lastUploadSeq: number
  /** Last accepted client push chunk seq (host-split mode monotonic guard). */
  lastPushSeq: number
  /** Host-side rolling splitter; `null` when the deployment splits client-side. */
  readonly splitter: LiveStreamSplitter | null
  /** Serialization chain so host-split utterances transcribe in seq order. */
  chain: Promise<void>
  readonly mode: RecordingMode
  /** Phase-6 streaming session (feed/partial/finalize/embed); `null` when unavailable. */
  streaming: StreamingSessionLike | null
  /** Latched: streaming failed once — the session stays on the utterance path. */
  streamingFailed: boolean
  /** Last partial text published (dedupe). */
  lastPartial: string
  /** Speaker diarization tracker; `null` when disabled. */
  speakers: SpeakerTracker | null
  /** Fallback verdict recorded before any follower existed; published on the first push. */
  pendingFallback: { reason: 'disabled' | 'unavailable' | 'error'; message?: string } | null
  /** 质量轮 R1:离线模型周期性预解码状态(节流/串行/同文防卡)。 */
  partialPreview: { inFlight: boolean; lastText: string; sameCount: number; suppressed: boolean; lastTick: number }
}

/**
 * Wake-based per-recording event queue: publish drops events with no
 * subscriber (a client that follows after `start` still sees every later
 * event), and the stream ends on cancellation or plugin disposal.
 */
class VoiceNotesEvents {
  private readonly subscribers = new Map<number, Set<Queue>>()

  /**
   * Follow one recording's events until the signal aborts or the plugin unloads.
   * @param recordingId - recording whose events stream.
   * @param signal - client observation lifetime.
   */
  subscribe(recordingId: number, signal: AbortSignal): AsyncIterable<VoiceNotesEvent> {
    const queue = new Queue()
    let set = this.subscribers.get(recordingId)
    if (set === undefined) {
      set = new Set()
      this.subscribers.set(recordingId, set)
    }
    set.add(queue)
    const subscribers = set
    queue.done = (): void => {
      subscribers.delete(queue)
      if (subscribers.size === 0) this.subscribers.delete(recordingId)
    }
    return queue.iterate(signal)
  }

  /**
   * Push one event to the recording's current subscribers; nobody listening drops it.
   * @returns after the event is queued.
   */
  publish(recordingId: number, event: VoiceNotesEvent): void {
    const set = this.subscribers.get(recordingId)
    if (set === undefined) return
    for (const queue of set) queue.push(event)
  }

  /** Close every queue (plugin disposal). */
  dispose(): void {
    for (const [recordingId, set] of this.subscribers) {
      for (const queue of set) queue.end()
      this.subscribers.delete(recordingId)
    }
  }
}

/** One pull-driven queue bridging synchronous publishes to an AsyncIterable. */
class Queue {
  private readonly buffer: VoiceNotesEvent[] = []
  private waiter: (() => void) | undefined
  private finished = false
  /** Unsubscribes the queue from its recording's subscriber set. */
  done: (() => void) | undefined

  push(event: VoiceNotesEvent): boolean {
    if (this.finished) return false
    this.buffer.push(event)
    this.waiter?.()
    return true
  }

  /** End the stream for a terminating subscriber set. */
  end(): void {
    if (this.finished) return
    this.finished = true
    this.buffer.length = 0
    this.waiter?.()
  }

  async *iterate(signal: AbortSignal): AsyncGenerator<VoiceNotesEvent> {
    const abort = (): void => {
      this.finished = true
      this.buffer.length = 0
      this.waiter?.()
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!signal.aborted) {
        while (this.buffer.length > 0) yield this.buffer.shift() as VoiceNotesEvent
        await new Promise<void>((resolve) => { this.waiter = resolve })
        this.waiter = undefined
      }
    } finally {
      signal.removeEventListener('abort', abort)
      this.done?.()
    }
  }
}

/** Volatile-projected classification settings as the Loader serves them. */
type VolatileModelSettings = {
  readonly [K in keyof ClassifyModelSettings]: ClassifyModelSettings[K] | Volatile<Exclude<ClassifyModelSettings[K], undefined>>
}

/** Volatile-projected import limits as the Loader serves them. */
type VolatileImportConfig = {
  readonly [K in keyof ImportConfig]-?: Exclude<ImportConfig[K], undefined> | Volatile<Exclude<ImportConfig[K], undefined>>
}

/** Controller-facing settings mirrored from the plugin configuration. Volatile fields live-update. */
export interface VoiceNotesControllerConfig {
  /** Filesystem directory holding retained WAV files; `~` expands. */
  audioDir?: string
  /** Whether audio is retained (`wav`) or transcription-only (`none`). */
  retainAudio?: 'wav' | 'none' | Volatile<'wav' | 'none'>
  /** Client audio upload cadence, in seconds. */
  uploadChunkSeconds?: number | Volatile<number>
  /** Frame level counted as voiced, in dBFS (mirrored to the client splitter). */
  speechThresholdDb?: number | Volatile<number>
  /** Silence that closes an utterance, in milliseconds (mirrored to the client splitter). */
  endSilenceMs?: number | Volatile<number>
  /** Run the AI classification tier automatically. */
  autoClassify?: boolean | Volatile<boolean>
  /** Confidence below which items await confirmation. */
  confidenceThreshold?: number | Volatile<number>
  /** Segment silence that flushes the classification window, in milliseconds. */
  windowSilenceMs?: number | Volatile<number>
  /** Segment characters that flush the classification window. */
  windowChars?: number | Volatile<number>
  /** Rule pre-classification tier switch. */
  classifyRules?: boolean | Volatile<boolean>
  /** Classification model source (read live through the volatile slice). */
  classifyModel?: ClassifyModelSettings | VolatileModelSettings
  /** Import limits. */
  'import'?: ImportConfig | VolatileImportConfig
  /** Host-side user-facing message locale. */
  locale?: 'zh' | 'en' | Volatile<'zh' | 'en'>
  /** UI language: auto follows DSH locale; zh/en override. */
  uiLanguage?: 'auto' | 'zh' | 'en' | Volatile<'auto' | 'zh' | 'en'>
  /** Display timezone: 'system' or an IANA name. */
  displayTimezone?: string | Volatile<string>
  /** Where utterances split: host rolling VAD (`host`, default) or browser splitter (`client`). */
  splitWhere?: 'host' | 'client' | Volatile<'host' | 'client'>
  /** Phase-6 真流式: engine switch + model variant. */
  streaming?: {
    enabled?: boolean | Volatile<boolean>
    model?: string | Volatile<string>
  }
  /** Phase-6 说话人分离: switch + cosine threshold. */
  speaker?: {
    enabled?: boolean | Volatile<boolean>
    threshold?: number | Volatile<number>
  }
  /** Maximum canonical WAV bytes accepted per utterance. */
  maxUtteranceBytes?: number
  /** Maximum PCM bytes accepted per upload chunk. */
  maxUploadChunkBytes?: number
}

/** Controller defaults applied when the deployment states none. */
const CONTROLLER_DEFAULTS = {
  uploadChunkSeconds: 60,
  speechThresholdDb: -45,
  endSilenceMs: 800,
  maxUtteranceBytes: 4 * 1024 * 1024,
  maxUploadChunkBytes: 64 * 1024 * 1024,
} as const

/**
 * The voice notes Remote controller. Mounted as a class plugin next to the
 * store; `ctx.remote.voiceNotes` exposes it once the Typert Gateway carries
 * the generated projection.
 */
export class VoiceNotesController extends TypertRemoteService {
  static inject = ['voiceStore', 'typert', 'tools', 'commands', 'approval', 'llm']

  /** Absolute audio directory; recording rows keep paths relative to it. */
  private readonly audioDir: string
  private readonly limits: { maxUtteranceBytes: number; maxUploadChunkBytes: number }
  private readonly rawConfig: VoiceNotesControllerConfig
  private readonly store: VoiceStore
  private readonly events = new VoiceNotesEvents()
  private readonly live = new Map<number, LiveSession>()
  private readonly imports = new Map<number, LiveSession>()
  private readonly importManager: ImportManager
  private readonly classifier: ClassifyRuntime
  /** Recordings repaired at startup; drained once by the client for its toast. */
  private recovered: number[] = []
  /** 插件自有设置存储(DB settings 表)的内存镜像:启动加载、configure 双写。
   *  有值优先于 Config 注入默认;组字段(import/classifyModel)为整对象。 */
  private readonly dbSettings = new Map<string, unknown>()

  constructor(ctx: Context, config: VoiceNotesControllerConfig) {
    super(ctx, 'voiceNotesController', { namespace: 'voiceNotes' })
    this.audioDir = resolve(expandHomePath(config.audioDir ?? '~/.dsh/voice-notes/audio'))
    // 启动加载 DB 叠加层:DB 有值的字段在本进程内优先生效(Config 留默认语义)。
    void (ctx.voiceStore as { allSettings(): Promise<Record<string, unknown>> }).allSettings()
      .then((stored) => { for (const [key, value] of Object.entries(stored)) this.dbSettings.set(key, value) })
      .catch((error: unknown) => { console.error('[dsh-voice-notes] settings load failed:', error instanceof Error ? error.message : String(error)) })
    this.rawConfig = config
    this.limits = {
      maxUtteranceBytes: config.maxUtteranceBytes ?? CONTROLLER_DEFAULTS.maxUtteranceBytes,
      maxUploadChunkBytes: config.maxUploadChunkBytes ?? CONTROLLER_DEFAULTS.maxUploadChunkBytes,
    }
    this.store = ctx.voiceStore
    this.classifier = new ClassifyRuntime(ctx, this.store, {
      autoClassify: () => this.setting('autoClassify', true),
      calibrationFactor: () => this.setting<number>('calibrationFactor', 1),
      rulesEnabled: () => this.setting('classifyRules', true),
      confidenceThreshold: () => this.setting('confidenceThreshold', 0.75),
      windowSilenceMs: () => this.setting('windowSilenceMs', 2000),
      windowChars: () => this.setting('windowChars', 150),
      classifyModel: () => this.classifyModelSettings(),
    }, {
      publishItem: (recordingId, item) => { this.events.publish(recordingId, { type: 'item', recordingId, item }) },
      publishClassifyFailed: (recordingId, reason) => { this.events.publish(recordingId, { type: 'classify-failed', recordingId, reason }) },
    })
    this.importManager = new ImportManager(this.importDeps())
    // Same-origin audio endpoint. The composition webServer/connection live
    // outside this plugin inject set, so registration runs inside an
    // injected scope (gateway precedent); registerAudioRoutes degrades to a
    // no-op when the composition has no web server (fail-closed guard inside).
    ctx.inject(['connection', 'webServer'], (webCtx) => {
      webCtx.effect(() => registerAudioRoutes(webCtx, this.store, this.audioDir), 'voice-notes.audioRoutes')
    })
    // Agent surface (four voice_notes_* tools + /voice command). Declared in
    // this service's inject above — the controller fiber demonstrably resolves
    // entry-level services, unlike a separately mounted child plugin, whose
    // pending state the startup audit cannot see (not in loader.entries()).
    const wiringLogger = (ctx as { logger?: { warn(message: string): void } }).logger
    const wiringNote = (text: string): void => { if (wiringLogger === undefined) console.error(`[dsh-voice-notes] ${text}`); else wiringLogger.warn(text) }
    wiringNote('controller constructing — registering agent surface')
    registerAgentSurface({
      tools: (ctx as unknown as { tools?: never }).tools,
      commands: (ctx as unknown as { commands?: never }).commands,
      approval: (ctx as unknown as { approval?: never }).approval,
      voiceStore: this.store,
      voiceNotesController: this,
      get: (service: string) => (ctx as unknown as { get(name: string): unknown }).get(service),
      inject: ctx.inject.bind(ctx),
    })
    // Phase-6: forward the streaming package's model events onto the follow(0)
    // global channel so the settings card shows download progress live.
    const streamingService = streamingAsrOf(ctx)
    if (streamingService !== undefined) {
      ctx.effect(() => streamingService.onChange((event) => {
        if (event === null || typeof event !== 'object') return
        const phase = (event as { phase?: unknown }).phase
        if (phase !== 'preparing' && phase !== 'downloading' && phase !== 'ready' && phase !== 'error') return
        const raw = event as { resource?: unknown; completedBytes?: unknown; totalBytes?: unknown; percent?: unknown; message?: unknown }
        this.events.publish(0, {
          type: 'model', recordingId: 0, phase,
          resource: typeof raw.resource === 'string' ? raw.resource : '',
          ...(typeof raw.completedBytes === 'number' ? { completedBytes: raw.completedBytes } : {}),
          ...(typeof raw.totalBytes === 'number' ? { totalBytes: raw.totalBytes } : {}),
          ...(typeof raw.percent === 'number' ? { percent: raw.percent } : {}),
          ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
        })
      }), 'voice-notes.streaming model events')
    }
    ctx.effect(() => {
      void this.recoverUnfinished()
      return () => {}
    }, 'voice-notes.crash-recovery')
    ctx.effect(() => async () => {
      this.classifier.forgetAll()
      this.events.dispose()
      for (const session of this.live.values()) session.streaming?.release()
      const closing = [...this.live.values(), ...this.imports.values()].map(session => session.writer?.close() ?? Promise.resolve())
      this.live.clear()
      await Promise.all(closing)
    }, 'voice-notes.remote disposal')
  }

  /** Resolve the effective locale (M6+uiLanguage) and render one catalog message. */
  private t(key: MsgKey, params: MsgParams = {}): string {
    const uiLang = this.setting<'auto' | 'zh' | 'en'>('uiLanguage', 'auto')
    const locale = uiLang === 'auto'
      ? this.setting('locale', 'zh')
      : uiLang
    setMsgLocale(locale)
    return msg(locale, key, params)
  }

  /** Read one volatile-or-plain setting with its fallback. */
  private resolveSetting<T>(value: T | Volatile<T> | undefined, fallback: T): T {
    return value === undefined ? fallback : readConfigValue(value as T)
  }

  /** R1:partial 预解码节拍(毫秒,≤1s 粒度取证口径)。 */
  private readonly PARTIAL_PREVIEW_INTERVAL_MS = 1000
  /** R4:预解码连续同文上限(防解码死循环复读,WhisperLive same_output_threshold 同款)。 */
  private readonly PARTIAL_SAME_OUTPUT_LIMIT = 3
  /** R1:预解码单次提交的手动 race 上限(挂死取证与节拍恢复)。 */
  private readonly PARTIAL_PREVIEW_DEADLINE_MS = 30_000

  /** 设置读取:DB 叠加层有值优先,否则回落 Config 注入默认(volatile 解包)。 */
  private setting<T>(key: string, fallback: T): T {
    if (this.dbSettings.has(key)) return this.dbSettings.get(key) as T
    const raw = (this.rawConfig as Record<string, unknown>)[key]
    return raw === undefined ? fallback : readConfigValue(raw as T)
  }

  /**
   * 质量轮 R1:离线模型周期性预解码开放句 → partial 事件(整段覆盖语义)。
   * 节流 ≤1s;开放句 <500ms 不解码;inFlight 串行防重入(终稿在 enqueueUtterance
   * 串行链上天然优先);R4 防卡:连续 PARTIAL_SAME_OUTPUT_LIMIT 次同文即停该句
   * 预解码(句闭后新开放句自动恢复);R4 质检:幻觉黑名单/超压缩比文本不发 partial。
   */
  private schedulePartialPreview(rec: number, session: LiveSession): void {
    const now = Date.now()
    const preview = session.partialPreview
    if (preview.inFlight || preview.suppressed) return
    if (now - preview.lastTick < this.PARTIAL_PREVIEW_INTERVAL_MS) return
    preview.lastTick = now
    const open = session.splitter?.openUtterance() ?? null
    if (open === null) {
      preview.sameCount = 0
      return
    }
    const speech = speechOf(this.ctx)
    if (speech === undefined) { this.probe(`preview no-speech rec=${rec}`); return }
    preview.inFlight = true
    void (async () => {
      try {
        const sliceMs = Math.max(2, Math.round(open.endMs - open.startMs))
        const samples = new Int16Array(open.pcm.buffer, open.pcm.byteOffset, Math.floor(open.pcm.byteLength / 2))
        const audio = encodeUtteranceWav(samples, 0, sliceMs)
        // 30s 手动 race:挂死取证 + inFlight 复位恢复节拍(不 abort 底层,不杀 worker)。
        const transcriptPromise: Promise<{ kind: 'ok'; value: { text: string } } | { kind: 'error'; error: unknown }> =
          speech.transcribe(speech.resolve({ audio }), new AbortController().signal)
            .then((value: { text: string }) => ({ kind: 'ok' as const, value }))
            .catch((error: unknown) => ({ kind: 'error' as const, error }))
        const timeoutPayload: { kind: 'timeout' } = { kind: 'timeout' }
        const timeoutPromise: Promise<{ kind: 'timeout' }> = new Promise((resolve) => {
          setTimeout(() => { resolve(timeoutPayload) }, this.PARTIAL_PREVIEW_DEADLINE_MS)
        })
        console.error(`[vn-stop-probe] preview pre-race rec=${rec}`)
        const outcome = await Promise.race([transcriptPromise, timeoutPromise])
        console.error(`[vn-stop-probe] preview post-race rec=${rec} kind=${outcome.kind}`)
        if (outcome.kind === 'timeout') { this.probe(`preview race-timeout rec=${rec} (transcribe still pending)`); return }
        if (outcome.kind === 'error') { this.probe(`preview transcribe-failed rec=${rec} err=${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`); return }
        const transcript = outcome.value
        const text = transcript.text.trim()
        if (text === '' || isHallucination(text)) { this.probe(`preview decoded-empty/hallucination rec=${rec} len=${text.length}`); return }
        if (compressionRatio(text) > COMPRESSION_RATIO_THRESHOLD) { this.probe(`preview lowConfidence rec=${rec} ratio=${compressionRatio(text).toFixed(1)}`); return }
        if (text === preview.lastText) {
          preview.sameCount += 1
          if (preview.sameCount >= this.PARTIAL_SAME_OUTPUT_LIMIT) preview.suppressed = true
          return
        }
        preview.sameCount = 0
        preview.lastText = text
        // R1 取证探针:partial 事件时点与文本(验收 ≤1s 粒度口径)。
        console.error(`[vn-stop-probe] preview publish rec=${rec} t=${Date.now()} len=${text.length} text=${text.slice(0, 30)}`)
        this.events.publish(rec, { type: 'partial', recordingId: rec, seq: session.seq + 1, text })
        console.error(`[vn-stop-probe] preview published rec=${rec}`)
      } catch (error) {
        // 预解码失败静默:下一轮节流窗再试;终稿链路不受影响(探针取证原因)。
        this.probe(`preview transcribe-failed rec=${rec} err=${error instanceof Error ? error.message : String(error)}`)
      } finally {
        preview.inFlight = false
      }
    })()
  }

  /**
   * 质量轮 C3(决策点③):stop 后对本会话全部条目一次批量 LLM 合并复核——
   * 快照(settings 表)→ 计划 → 应用(merge=dismissed+审计/retitle/confirms 仅
   * 提示不改 status);失败静默不影响既有条目。应用前有快照即可一键回滚。
   */
  private maybeMergeReview(rec: number): void {
    void this.runMergeReview(rec).catch(() => undefined)
  }

  /** 质量轮 C3:执行一次合并复核并应用(自动与手动共用)。@returns 应用动作数。 */
  @Remote
  async reviewMerge(rec: number): Promise<{ applied: number; merges: number; retitles: number }> {
    const items = await this.store.listItems({ recording_id: rec })
    if (items.length < 2) return { applied: 0, merges: 0, retitles: 0 }
    const settings = this.classifyModelSettings()
    const plan = await buildMergePlan(this.ctx, settings, items.map(item => ({
      id: item.id, category: item.category, title: item.title,
    })))
    if (plan.merges.length === 0 && plan.retitles.length === 0 && plan.confirms.length === 0) return { applied: 0, merges: 0, retitles: 0 }
    const applied = await this.applyMergePlan(rec, plan)
    return { applied, merges: plan.merges.length, retitles: plan.retitles.length }
  }

  private async runMergeReview(rec: number): Promise<void> {
    try {
      await this.reviewMerge(rec)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      void this.store.updateRecording(rec, { fail_reason: `merge-review: failed (${reason}) — items untouched` }).catch(() => undefined)
    }
  }

  /** C3:应用合并计划(应用前全量快照落 settings 表供回滚)。 */
  private async applyMergePlan(rec: number, plan: import('./merge-review.ts').MergePlan): Promise<number> {
    const items = await this.store.listItems({ recording_id: rec })
    const snapshots: import('./merge-review.ts').ItemSnapshot[] = items.map(item => ({
      id: item.id, category: item.category, title: item.title, detail: item.detail,
      confidence: item.confidence, status: item.status, due_date: item.due_date, priority: item.priority,
    }))
    await this.store.putSettings({ [mergeSnapshotKey(rec)]: { at: new Date().toISOString(), snapshots } })
    let applied = 0
    for (const merge of plan.merges) {
      const into = items.find(item => item.id === merge.into)
      if (into === undefined) continue
      const note = `已合并条目 ${merge.ids.join(', ')}${merge.title !== undefined ? `：${merge.title}` : ''}`
      const intoDetail = into.detail ?? '{}'
      await this.store.updateItem(into.id, {
        title: merge.title ?? into.title,
        detail: JSON.stringify({ ...(JSON.parse(intoDetail) as Record<string, unknown>), mergeNote: note }),
        status: into.status === 'auto' ? 'edited' : into.status,
      })
      for (const id of merge.ids) {
        const source = items.find(item => item.id === id)
        if (source === undefined) continue
        const sourceDetail = source.detail ?? '{}'
        await this.store.updateItem(id, {
          status: 'dismissed',
          detail: JSON.stringify({ ...(JSON.parse(sourceDetail) as Record<string, unknown>), merged_into: merge.into }),
        })
        applied += 1
      }
      applied += 1
    }
    for (const id of plan.retitles) {
      const target = items.find(item => item.id === id.id)
      if (target === undefined) continue
      await this.store.updateItem(id.id, { title: id.title })
      applied += 1
    }
    void this.store.updateRecording(rec, { fail_reason: `merge-review: ok applied=${applied} snapshot=${mergeSnapshotKey(rec)}` }).catch(() => undefined)
    return applied
  }

  /**
   * 质量轮 C3:一键回滚——用快照整行还原(存在快照才可回滚)。
   * @returns 还原的行数;无快照返回 0。
   */
  /** 质量轮 C3:一键回滚最近一次合并复核(快照整行还原)。 */
  @Remote
  async rollbackMerge(rec: number): Promise<number> {
    const stored = this.dbSettings.get(mergeSnapshotKey(rec)) as { snapshots?: ItemSnapshot[] } | undefined
    const snapshots = stored?.snapshots
    if (snapshots === undefined || !Array.isArray(snapshots)) return 0
    for (const snap of snapshots) {
      await this.store.updateItem(snap.id, {
        category: snap.category, title: snap.title, detail: snap.detail ?? null,
        confidence: snap.confidence, status: snap.status as 'auto' | 'confirmed' | 'edited' | 'dismissed',
        due_date: snap.due_date, priority: snap.priority as 'high' | 'medium' | 'low' | null,
      })
    }
    await this.store.putSettings({ [mergeSnapshotKey(rec)]: null })
    void this.store.updateRecording(rec, { fail_reason: `merge-review: rolled back ${snapshots.length} rows` }).catch(() => undefined)
    return snapshots.length
  }

  /** Quality round Phase B (D1 默认启用): fire-and-forget polish of a finished
   * recording's segments — one batched LLM call writes `segments.polished`;
   * the raw text column is untouched and failures only leave a fail_reason.
   */
  private maybePolish(rec: number): void {
    if (!this.setting<boolean>('transcriptPolish', true)) return
    void (async () => {
      try {
        const segments = await this.store.listSegments(rec)
        // R4 第一层:压缩比超标的低置信段不进润色输入(落库原文保留)。
        const usable = segments
          .filter(segment => segment.text.trim() !== '' && segment.text !== '[未识别]' && segment.text.length >= 2)
          .filter(segment => compressionRatio(segment.text) <= COMPRESSION_RATIO_THRESHOLD)
          .map(segment => ({ seq: segment.seq, text: segment.text }))
        if (usable.length === 0) return
        const settings = this.classifyModelSettings()
        const updates = await polishSegments(this.ctx, settings, usable)
        const applied = await this.store.setSegmentsPolished(rec, updates)
        void this.store.updateRecording(rec, { fail_reason: `polish: ok applied=${applied}/${usable.length}` }).catch(() => undefined)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        void this.store.updateRecording(rec, { fail_reason: `polish: failed (${reason}) — raw text preserved` }).catch(() => undefined)
      }
    })()
  }

  /**
   * Quality round Phase A: clean a transcript before it lands — repeat
   * collapsing, filler stripping and the D4 unrecognized placeholder
   * (setting-gated via transcriptClean, default on).
   */
  private cleanLanding(text: string, peakDb: number | null | undefined): string {
    if (!this.setting<boolean>('transcriptClean', true)) return text
    const cleaned = cleanTranscriptText(text, peakDb)
    if (!this.setting<boolean>('punctuationEnabled', true)) return cleaned
    // ④ CT-Transformer 标点增强(模型就绪时);未下载/失败降级 R7 规则兜底。
    if (punctModelReady()) return enhancePunctuation(cleaned)
    return ensureTerminalPunctuation(cleaned)
  }

  /** Live session options mirrored to the client (volatile-aware). */
  private liveOptions(): { uploadChunkSeconds: number; speechThresholdDb: number; endSilenceMs: number; retainAudio: 'wav' | 'none' } {
    return {
      uploadChunkSeconds: this.setting('uploadChunkSeconds', CONTROLLER_DEFAULTS.uploadChunkSeconds),
      speechThresholdDb: this.setting('speechThresholdDb', CONTROLLER_DEFAULTS.speechThresholdDb),
      endSilenceMs: this.setting('endSilenceMs', CONTROLLER_DEFAULTS.endSilenceMs),
      retainAudio: this.setting('retainAudio', 'wav'),
    }
  }

  /** Phase-6 真流式 switch (text path). */
  private streamingEnabled(): boolean {
    const raw = this.rawConfig.streaming
    return raw === undefined ? false : this.resolveSetting(raw.enabled, false)
  }

  /** Phase-6 说话人分离 switch. */
  private speakerEnabled(): boolean {
    const raw = this.rawConfig.speaker
    return raw === undefined ? false : this.resolveSetting(raw.enabled, false)
  }

  /** Speaker cosine threshold (new-speaker boundary). */
  private speakerThreshold(): number {
    const raw = this.rawConfig.speaker
    return raw === undefined ? DEFAULT_SPEAKER_THRESHOLD : this.resolveSetting(raw.threshold, DEFAULT_SPEAKER_THRESHOLD)
  }

  /** Live classification model settings (volatile-aware). */
  private classifyModelSettings(): ClassifyModelSettings {
    // DB 叠加层(整对象)优先于 Config 注入默认。
    const stored = this.dbSettings.get('classifyModel')
    // ⑥ 存量明文迁移:检测到明文 apiKey 即加密回写(一次性自动迁移)。
    if (stored !== null && typeof stored === 'object') {
      const storedModel = stored as Record<string, unknown>
      if (typeof storedModel.apiKey === 'string' && storedModel.apiKey !== '' && !isEncryptedText(storedModel.apiKey)) {
        const encrypted = migrateSecret(storedModel.apiKey).value
        void this.store.putSettings({ classifyModel: { ...(stored as Record<string, unknown>), apiKey: encrypted } }).catch(() => undefined)
        this.dbSettings.set('classifyModel', { ...(stored as Record<string, unknown>), apiKey: encrypted })
      }
    }
    const raw: ClassifyModelSettings = stored !== undefined && stored !== null && typeof stored === 'object'
      ? stored
      : this.rawConfig.classifyModel === undefined ? {} : this.rawConfig.classifyModel
    const outcome: ClassifyModelSettings = {
      mode: this.resolveSetting(raw.mode, 'dsh'),
    }
    // Null keeps a field unset (follows the agent default / no endpoint yet).
    const provider = this.resolveSetting(raw.provider, null)
    if (provider !== null) outcome.provider = provider
    const model = this.resolveSetting(raw.model, null)
    if (model !== null) outcome.model = model
    const baseUrl = this.resolveSetting(raw.baseUrl, null)
    if (baseUrl !== null) outcome.baseUrl = baseUrl
    const apiKeyStored = this.resolveSetting(raw.apiKey, null)
    // ⑥:存储密文解密为明文供内部连 API(密文格式经 decryptSecret 还原;坏密钥回退原文)。
    const apiKey = apiKeyStored !== null && isEncryptedText(apiKeyStored)
      ? (decryptSecret(apiKeyStored) ?? apiKeyStored)
      : apiKeyStored
    if (apiKey !== null) outcome.apiKey = apiKey
    return outcome
  }

  /**
   * Repair recordings a previous process left unfinished: the placeholder
   * header gains its true sizes from the file length, the row completes as
   * `done`, and the client offers a recovery toast. Re-running transcription
   * for the recovered audio hooks here in the import-job stage.
   */
  private async recoverUnfinished(): Promise<void> {
    const rows = await this.store.listRecordings({})
    const unfinished = rows.filter(row => row.status === 'recording' || row.status === 'paused' || row.status === 'processing')
    if (unfinished.length > 0) {
      this.probe(`recoverUnfinished repairing [${unfinished.map(row => `${row.id}:${row.status}`).join(', ')}]`)
    }
    const repaired: number[] = []
    for (const row of unfinished) {
      if (row.audio_path !== null) {
        try {
          const { dataBytes } = await repairPcmWavHeader(join(this.audioDir, row.audio_path))
          await this.store.updateRecording(row.id, {
            ended_at: new Date().toISOString(),
            duration_ms: Math.round(dataBytes * MS_PER_AUDIO_BYTE),
            audio_bytes: dataBytes,
          })
          // M9: the repaired canonical WAV is a valid import input — resume
          // transcription from the first untranscribed point. Dictation rows
          // settle as done directly (no classification flow).
          if (row.mode === 'dictation') {
            await this.store.updateRecording(row.id, { status: 'done' })
          } else {
            await this.store.updateRecording(row.id, { status: 'processing' })
            this.importManager.start(row.id, this.t('import.jobResumeLabel', { id: row.id }))
          }
          repaired.push(row.id)
        } catch {
          await this.store.updateRecording(row.id, { status: 'failed', fail_reason: this.t('recovery.noAudio') })
        }
      } else {
        // m5 残留口径: retainAudio=none 的行没有音频文件，但段落在实时链路
        // 中已逐句落库。直接标 done（segment_count 已有），不再补跑。
        await this.store.updateRecording(row.id, { status: 'done', ended_at: new Date().toISOString() })
      }
    }
    this.recovered = repaired
  }

  /**
   * Start one live recording session.
   * @param mode - `notes` retains audio and streams uploads; `dictation` transcribes into drafts without retention.
   * @param sessionId - optional owning Session for dictation attribution.
   * @returns the new recording id.
   */
  @Remote
  async start(mode: 'notes' | 'dictation', sessionId?: string): Promise<{ recordingId: number }> {
    this.probe(`start(mode=${mode} sessionId=${sessionId ?? 'null'})`)
    const recordingId = await this.store.insertRecording({
      mode, asr_provider: 'speechToText', session_id: sessionId ?? null,
      source: 'live', status: 'recording',
    })
    const retain = this.setting<'wav' | 'none'>('retainAudio', 'wav')
    const splitWhere = this.setting<'host' | 'client'>('splitWhere', 'host')
    const splitter = mode === 'notes' && splitWhere === 'host'
      ? new LiveStreamSplitter({
        thresholdDb: this.liveOptions().speechThresholdDb,
        endSilenceMs: this.liveOptions().endSilenceMs,
        // R5 静音提前出稿:静音 500ms 即提前闭句(实测调优口径,≤800ms 完整闭句)。
        earlyCloseMs: 500,
      })
      : null
    // Phase-6: streaming session (text path) + speaker tracker (diarization).
    // Any failure here latches the session onto the utterance path with a
    // fallback event — 降延迟不丢功能.
    const { streaming, fallback } = mode === 'notes' ? await this.openStreaming() : { streaming: null, fallback: null as { reason: 'disabled' | 'unavailable' | 'error'; message?: string } | null }
    // Followers subscribe after `start` returns, so the verdict rides the
    // session and publishes with the first push (never dropped).
    const speakers = mode === 'notes' && this.speakerEnabled() ? new SpeakerTracker(this.speakerThreshold()) : null
    if (mode === 'notes' && retain === 'wav') {
      await mkdir(this.audioDir, { recursive: true, mode: 0o700 })
      const writer = await StreamingWavWriter.create(join(this.audioDir, `${recordingId}.wav`))
      this.live.set(recordingId, { writer, seq: 0, lastUploadSeq: -1, lastPushSeq: -1, splitter, chain: Promise.resolve(), mode, streaming, streamingFailed: false, lastPartial: '', speakers, pendingFallback: fallback, partialPreview: { inFlight: false, lastText: '', sameCount: 0, suppressed: false, lastTick: 0 } })
      await this.store.updateRecording(recordingId, { audio_path: `${recordingId}.wav` })
    } else {
      // m5: retainAudio none — transcription only, no audio retained. Host
      // splitting still runs (pushPcm feeds the splitter; nothing is written).
      this.live.set(recordingId, { writer: null, seq: 0, lastUploadSeq: -1, lastPushSeq: -1, splitter, chain: Promise.resolve(), mode, streaming, streamingFailed: false, lastPartial: '', speakers, pendingFallback: fallback, partialPreview: { inFlight: false, lastText: '', sameCount: 0, suppressed: false, lastTick: 0 } })
    }
    return { recordingId }
  }

  /** Open the streaming session per config; returns the fallback verdict when it cannot. */
  private async openStreaming(): Promise<{ streaming: StreamingSessionLike | null; fallback: { reason: 'disabled' | 'unavailable' | 'error'; message?: string } | null }> {
    const streamingOn = this.streamingEnabled()
    const speakerOn = this.speakerEnabled()
    if (!streamingOn && !speakerOn) {
      // Nothing asked for the engine: the utterance path is the configured
      // behavior, and the client toasts so the state is explicit.
      return { streaming: null, fallback: { reason: 'disabled' } }
    }
    const service = streamingAsrOf(this.ctx)
    if (service === undefined) {
      const quiet = !streamingOn
      return { streaming: null, fallback: quiet ? null : { reason: 'unavailable', message: 'streamingAsr service is not mounted in this composition' } }
    }
    const ready = await service.ensureReady().catch(() => false)
    if (!ready) {
      // speaker-only mode degrades quietly (embeddings stay NULL); the text
      // path toasts only when streaming was actually requested.
      if (!streamingOn) return { streaming: null, fallback: null }
      return { streaming: null, fallback: { reason: 'unavailable', message: service.status().error ?? 'the streaming engine is not ready' } }
    }
    try {
      return { streaming: service.createSession(), fallback: null }
    } catch (error) {
      if (!streamingOn) return { streaming: null, fallback: null }
      return { streaming: null, fallback: { reason: 'unavailable', message: error instanceof Error ? error.message : String(error) } }
    }
  }

  /** Pause one live recording; uploads and utterances stop until resume. */
  @Remote
  async pause(rec: number): Promise<void> {
    this.probe(`pause(rec=${rec})`)
    this.assertLive(rec)
    await this.store.updateRecording(rec, { status: 'paused' })
    this.publishStatus(rec)
  }

  /** Resume one paused recording; sequence numbers continue. */
  @Remote
  async resume(rec: number): Promise<void> {
    this.probe(`resume(rec=${rec})`)
    this.assertLive(rec)
    await this.store.updateRecording(rec, { status: 'recording' })
    this.publishStatus(rec)
  }

  /**
   * Finish one live recording: finalize the audio file, stamp the rollups,
   * and complete the session.
   * @returns the recording summary the client shows on its stop card.
   */
  @Remote
  async stop(rec: number): Promise<RecordingSummary> {
    this.probe(`stop(rec=${rec})`)
    const session = this.assertLive(rec)
    // Host-split sessions drain the trailing open utterance first, so the
    // final sentence is stored before the row settles as `done`.
    if (session.splitter !== null) {
      for (const utterance of session.splitter.flush()) this.enqueueUtterance(rec, session, utterance)
      await session.chain
    }
    session.streaming?.release()
    if (session.writer !== null) {
      await session.writer.finalize()
    }
    this.live.delete(rec)
    // retainAudio=none (no writer): durationMs derives from the stored
    // segments' max end_ms and audioBytes stays null (nothing retained).
    const dataBytes = session.writer?.dataBytes ?? 0
    const durationMs = session.writer !== null
      ? Math.round(dataBytes * MS_PER_AUDIO_BYTE)
      : await this.store.maxSegmentEndMs(rec)
    await this.store.updateRecording(rec, {
      status: 'done',
      ended_at: new Date().toISOString(),
      duration_ms: durationMs,
      ...(session.writer !== null ? { audio_bytes: dataBytes } : { audio_bytes: null }),
    })
    // 实时录音默认标题:与导入路径口径一致(空标题行不可辨识)。
    const stoppedRow = await this.store.getRecording(rec)
    if (stoppedRow !== undefined && stoppedRow.title === '') {
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
      await this.store.updateRecording(rec, { title: `录音 ${stamp}` })
    }
    const row = await this.store.getRecording(rec)
    const summary: RecordingSummary = {
      recordingId: rec,
      status: row?.status ?? 'done',
      durationMs: row?.duration_ms ?? 0,
      audioBytes: row?.audio_bytes ?? null,
      segmentCount: row?.segment_count ?? 0,
      charCount: row?.char_count ?? 0,
    }
    this.events.publish(rec, { type: 'status', recordingId: rec, status: 'done', summary })
    this.events.publish(rec, { type: 'stats', recordingId: rec, segmentCount: summary.segmentCount, charCount: summary.charCount, durationMs: summary.durationMs })
    this.maybePolish(rec)
    this.maybeMergeReview(rec)
    this.classifier.stopRecording(rec)
    return summary
  }

  /**
   * Transcribe one utterance WAV through the composed recognizer and store the
   * segment; followers receive the `segment` event.
   * @param rec - recording the utterance belongs to.
   * @param seq - client-assigned utterance sequence number.
   * @param wavBase64 - canonical 16 kHz mono PCM16 WAV, base64 encoded.
   * @param startMs - utterance start on the recording timeline.
   * @param endMs - utterance end on the recording timeline.
   * @param peakDb - loudest frame level the client measured.
   * @param signal - client cancellation.
   */
  @Remote
  async transcribe(
    rec: number, seq: number, wavBase64: string, startMs: number, endMs: number, peakDb: number | null,
    signal: AbortSignal,
  ): Promise<SegmentRow> {
    signal.throwIfAborted()
    const target = await this.store.getRecording(rec)
    if (target === undefined) {
      throw new RemoteError('voice-notes/no-live-capture', `recording ${rec} does not exist`, { recordingId: rec })
    }
    const audio = decodeBase64(wavBase64)
    if (audio === null || audio.length > this.limits.maxUtteranceBytes) {
      throw new RemoteError('voice-notes/invalid-audio', 'utterance audio is malformed or exceeds the size bound', { reason: 'encoding-or-size' })
    }
    try {
      validateCanonicalPcmWav(audio, this.limits.maxUtteranceBytes / 32000)
    } catch (error) {
      signal.throwIfAborted()
      throw new RemoteError('voice-notes/invalid-audio', error instanceof Error ? error.message : String(error), { reason: 'canonical-wav' })
    }
    const speech = speechOf(this.ctx)
    if (speech === undefined) {
      throw new RemoteError('voice-notes/speech-unavailable', 'the composition provides no speechToText service', {})
    }
    const startedAt = Date.now()
    const transcript = await speech.transcribe(speech.resolve({ audio }), signal)
    const inferenceMs = Date.now() - startedAt
    const segmentId = await this.store.insertSegment({
      recording_id: rec, seq, start_ms: startMs, end_ms: endMs,
      text: this.cleanLanding(transcript.text, peakDb), peak_db: peakDb, inference_ms: inferenceMs,
    })
    const segment = await this.store.getSegment(segmentId)
    if (segment !== undefined) {
      this.events.publish(rec, { type: 'segment', recordingId: rec, segment })
      this.classifier.feed(rec, segment)
    }
    return segment as SegmentRow
  }

  /**
   * Append one chunk of session PCM16 audio to the retained WAV file.
   * @param rec - recording receiving audio.
   * @param seq - monotonically increasing chunk counter (ordering guard for the client).
   * @param pcmBase64 - 16 kHz mono PCM16 bytes, base64 encoded.
   * @returns cumulative retained audio bytes after the append.
   */
  @Remote
  async uploadAudio(rec: number, seq: number, pcmBase64: string): Promise<{ bytesReceived: number }> {
    const session = this.assertLive(rec)
    if (session.writer === null) {
      throw new RemoteError('voice-notes/upload-too-large', 'retainAudio is none; audio is not retained', { limitBytes: 0 })
    }
    if (seq <= session.lastUploadSeq) {
      throw new RemoteError('voice-notes/upload-too-large', 'upload chunk seq must increase monotonically', { limitBytes: seq })
    }
    session.lastUploadSeq = seq
    const pcm = decodeBase64(pcmBase64)
    if (pcm === null || pcm.length > this.limits.maxUploadChunkBytes) {
      throw new RemoteError('voice-notes/upload-too-large', 'audio chunk exceeds the configured byte bound', { limitBytes: this.limits.maxUploadChunkBytes })
    }
    if (pcm.length % 2 !== 0) {
      throw new RemoteError('voice-notes/invalid-audio', 'PCM16 audio chunks must carry a whole number of frames', { reason: 'odd-frame' })
    }
    await session.writer.append(pcm)
    return { bytesReceived: session.writer.dataBytes }
  }

  /**
   * Phase-4 host splitting stream: the client pushes raw 320 ms PCM16 chunks
   * and the host's rolling VAD (same `splitUtterances` implementation as the
   * import job) emits utterances. Each emission feeds the shared pipeline —
   * utterance WAV → recognizer → segment → classify window — and followers
   * see an `utterance` event (识别中 placeholder) before its `segment`. With
   * `retainAudio: wav` the SAME stream appends to the retained WAV file here,
   * replacing the client's `uploadAudio` cadence; with `none` nothing is
   * written and only splitting runs.
   * @param rec - live notes recording.
   * @param seq - monotonically increasing push chunk counter.
   * @param pcmBase64 - 16 kHz mono PCM16 bytes, base64 encoded.
   * @returns cumulative retained bytes and how many utterances this push emitted.
   */
  @Remote
  async pushPcm(rec: number, seq: number, pcmBase64: string): Promise<{ bytesReceived: number; emitted: number }> {
    const session = this.assertLive(rec)
    // Deliver the pre-subscribe fallback verdict with the first push (the
    // follow stream only sees events published after it subscribed).
    if (session.pendingFallback !== null) {
      const verdict = session.pendingFallback
      session.pendingFallback = null
      this.events.publish(rec, { type: 'streaming-fallback', recordingId: rec, ...verdict })
    }
    if (session.splitter === null) {
      throw new RemoteError('voice-notes/host-split-disabled', 'host splitting is disabled (splitWhere = client); use the browser splitter + transcribe', {})
    }
    if (seq <= session.lastPushSeq) {
      this.probe(`pushPcm seq regression rec=${rec} seq=${seq} last=${session.lastPushSeq}`)
      throw new RemoteError('voice-notes/upload-too-large', 'push chunk seq must increase monotonically', { limitBytes: seq })
    }
    session.lastPushSeq = seq
    const pcm = decodeBase64(pcmBase64)
    if (pcm === null || pcm.length > this.limits.maxUploadChunkBytes) {
      throw new RemoteError('voice-notes/upload-too-large', 'audio chunk exceeds the configured byte bound', { limitBytes: this.limits.maxUploadChunkBytes })
    }
    if (pcm.length % 2 !== 0) {
      throw new RemoteError('voice-notes/invalid-audio', 'PCM16 audio chunks must carry a whole number of frames', { reason: 'odd-frame' })
    }
    if (session.writer !== null) await session.writer.append(pcm)
    const emitted = session.splitter.feed(pcm)
    for (const utterance of emitted) this.enqueueUtterance(rec, session, utterance)
    // Phase-6 真流式: the same chunk also feeds the open decode stream —
    // partial text publishes as it grows (句尾+0.5–1s 目标由 finalize 落定).
    // 质量轮 R1:streaming 引擎不可用时,离线模型周期性预解码开放句发 partial
    // (≤1s 节流、inFlight 串行、同文防卡;终稿走 enqueueUtterance 串行链优先)。
    if (session.streaming === null && session.splitter !== null) this.schedulePartialPreview(rec, session)
    if (session.streaming !== null && !session.streamingFailed && this.streamingEnabled()) {
      try {
        const samples = Float32Array.from(
          new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2)),
          value => value / 32768,
        )
        session.streaming.feed({ sampleRate: 16000, samples })
        const partial = session.streaming.partial()
        if (partial !== '' && partial !== session.lastPartial) {
          session.lastPartial = partial
          this.events.publish(rec, { type: 'partial', recordingId: rec, seq: session.seq + 1, text: partial })
        }
      } catch (error) {
        this.latchStreamingFallback(rec, session, 'error', error instanceof Error ? error.message : String(error))
      }
    }
    return { bytesReceived: session.writer?.dataBytes ?? 0, emitted: emitted.length }
  }

  /** Latch one session onto the utterance path (fires the fallback event once). */
  private latchStreamingFallback(
    rec: number, session: LiveSession, reason: 'disabled' | 'unavailable' | 'error', message?: string,
  ): void {
    if (session.streamingFailed) return
    session.streamingFailed = true
    this.events.publish(rec, { type: 'streaming-fallback', recordingId: rec, reason, ...(message !== undefined ? { message } : {}) })
  }

  /** Queue one emitted utterance onto the session's serialized pipeline. */
  private enqueueUtterance(rec: number, session: LiveSession, utterance: LiveUtterance): void {
    session.chain = session.chain
      .catch(() => undefined)
      .then(() => this.runUtterance(rec, session, utterance))
  }

  /**
   * One host-split utterance: assign the seq, tell followers (识别中
   * placeholder), then produce the text — streaming finalize first (真实流
   * 式，延迟目标 <500ms 首字由 partial 覆盖), the offline recognizer as the
   * fallback — and store → classify with the speaker label when diarization
   * is on.
   */
  private async runUtterance(rec: number, session: LiveSession, utterance: LiveUtterance): Promise<void> {
    const seq = session.seq + 1
    session.seq = seq
    this.events.publish(rec, {
      type: 'utterance', recordingId: rec, seq,
      startMs: Math.round(utterance.startMs), endMs: Math.round(utterance.endMs),
    })
    const samples = new Int16Array(utterance.pcm.buffer, utterance.pcm.byteOffset, Math.floor(utterance.pcm.byteLength / 2))
    try {
      let text: string | null = null
      let inferenceMs = 0
      // Phase-6 真流式: the boundary closes the open decode stream; the span
      // since the last boundary IS the utterance's final text. An empty span
      // (decode/VAD desync) falls back to the offline recognizer for THIS
      // utterance without latching the session.
      if (session.streaming !== null && !session.streamingFailed && this.streamingEnabled()) {
        try {
          text = session.streaming.finalize()
          this.events.publish(rec, { type: 'partial', recordingId: rec, seq, text: '' })
          session.lastPartial = ''
        } catch (error) {
          this.latchStreamingFallback(rec, session, 'error', error instanceof Error ? error.message : String(error))
          text = null
        }
      }
      if (text === null || text === '') {
        const speech = speechOf(this.ctx)
        if (speech === undefined) {
          throw new RemoteError('voice-notes/speech-unavailable', 'the composition provides no speechToText service', {})
        }
        const sliceMs = Math.max(2, Math.round(utterance.endMs - utterance.startMs))
        const audio = encodeUtteranceWav(samples, 0, sliceMs)
        const startedAt = Date.now()
        const transcript = await speech.transcribe(speech.resolve({ audio }), new AbortController().signal)
        inferenceMs = Date.now() - startedAt
        text = transcript.text
      }
      const speaker = this.assignSpeaker(session, samples)
      const segmentId = await this.store.insertSegment({
        recording_id: rec, seq,
        start_ms: Math.round(utterance.startMs), end_ms: Math.round(utterance.endMs),
        text: this.cleanLanding(text, utterance.peakDb), peak_db: utterance.peakDb, inference_ms: inferenceMs,
        speaker,
      })
      const segment = await this.store.getSegment(segmentId)
      if (segment !== undefined) {
        this.events.publish(rec, { type: 'segment', recordingId: rec, segment })
        this.classifier.feed(rec, segment)
      }
    } catch (error) {
      // Live-path failures surface on the follow stream as 待分类-style
      // notices so the client toast explains the lost utterance.
      const reason = error instanceof Error ? error.message : String(error)
      this.events.publish(rec, { type: 'classify-failed', recordingId: rec, reason })
    }
  }

  /** Nearest-centroid assignment when diarization is on; embeddings come from the streaming session. */
  private assignSpeaker(session: LiveSession, samples: Int16Array): number | null {
    if (session.speakers === null || session.streaming === null) return null
    try {
      const embedding = session.streaming.embed(Float32Array.from(samples, value => value / 32768))
      if (embedding === null || embedding.length === 0) return null
      return session.speakers.assign(embedding)
    } catch {
      // Diarization must never take the transcript down; leave the column NULL.
      return null
    }
  }

  /**
   * Complete one audio stream: rewrite the WAV sizes and stamp the client's
   * sampling facts. `stop` finalizes internally; imports call this explicitly.
   */
  @Remote
  async finalizeAudio(rec: number, meta: AudioMeta): Promise<AudioInfo> {
    const session = this.live.get(rec) ?? this.imports.get(rec)
    let dataBytes = 0
    let hasWriter = false
    if (session !== undefined) {
      if (session.writer !== null) {
        await session.writer.finalize()
        dataBytes = session.writer.dataBytes
        hasWriter = true
      }
      this.live.delete(rec)
      this.imports.delete(rec)
    }
    if (dataBytes === 0 && hasWriter) {
      dataBytes = (await this.store.getRecording(rec))?.audio_bytes ?? 0
    }
    const clientSaid = meta.durationMs > 0
    const durationMs = clientSaid || (hasWriter && dataBytes === 0)
      ? Math.max(0, Math.round(meta.durationMs))
      : hasWriter
        ? Math.round(dataBytes * MS_PER_AUDIO_BYTE)
        : await this.store.maxSegmentEndMs(rec)
    // retainAudio=none: no writer → audio_bytes stays null (nothing retained).
    await this.store.updateRecording(rec, {
      duration_ms: durationMs,
      ...(hasWriter ? { audio_bytes: dataBytes } : { audio_bytes: null }),
    })
    const row = await this.store.getRecording(rec)
    return {
      recordingId: rec,
      audioPath: row?.audio_path ?? null,
      audioBytes: row?.audio_bytes ?? null,
      durationMs: row?.duration_ms ?? durationMs,
    }
  }

  /**
   * Read one recording's retained-audio URL.
   * @returns the same-origin audio path, or `null` when the recording keeps no audio.
   */
  @Remote
  async audioUrl(rec: number): Promise<string | null> {
    const row = await this.store.getRecording(rec)
    return row?.audio_path != null ? `/voice-notes/audio/${rec}.wav` : null
  }

  /** Client-facing live-loop options (upload cadence, splitter defaults, retention, split venue) + classification knobs. */
  @Remote
  sessionOptions(): SessionOptions & {
    autoClassify: boolean
    confidenceThreshold: number
    uiLanguage: 'auto' | 'zh' | 'en'
    displayTimezone: string
    streamingEnabled: boolean
    speakerEnabled: boolean
    transcriptClean: boolean
    transcriptPolish: boolean
    hotwordsEnabled: boolean
    hotwords: string
    punctuationEnabled: boolean
  } {
    return {
      uploadChunkSeconds: this.liveOptions().uploadChunkSeconds,
      speechThresholdDb: this.liveOptions().speechThresholdDb,
      endSilenceMs: this.liveOptions().endSilenceMs,
      retainAudio: this.liveOptions().retainAudio,
      splitWhere: this.setting('splitWhere', 'host'),
      autoClassify: this.setting('autoClassify', true),
      confidenceThreshold: this.setting('confidenceThreshold', 0.75),
      uiLanguage: this.setting('uiLanguage', 'auto'),
      displayTimezone: this.setting('displayTimezone', 'system'),
      streamingEnabled: this.streamingEnabled(),
      speakerEnabled: this.speakerEnabled(),
      transcriptClean: this.setting<boolean>('transcriptClean', true),
      transcriptPolish: this.setting<boolean>('transcriptPolish', true),
      hotwordsEnabled: this.setting<boolean>('hotwordsEnabled', false),
      hotwords: this.setting('hotwords', ''),
      punctuationEnabled: this.setting<boolean>('punctuationEnabled', true),
    }
  }

  /** Phase-6: streaming engine status (mirrors `ctx.streamingAsr`). */
  @Remote
  streamingStatus(): StreamingStatusWire {
    const service = streamingAsrOf(this.ctx)
    if (service === undefined) {
      return {
        enabled: this.streamingEnabled(), ready: false, preparing: false, modelId: '',
        speakerReady: false, download: null,
        error: 'streamingAsr service is not mounted in this composition',
      }
    }
    return service.status()
  }

  /** Phase-6: trigger model download + engine init on demand (settings card). */
  @Remote
  async streamingPrepare(): Promise<boolean> {
    const service = streamingAsrOf(this.ctx)
    if (service === undefined) return false
    return service.ensureReady().catch(() => false)
  }

  /**
   * Follow one recording's events: segments as they are stored, status as the
   * session state changes, rollup stats, landed items, and classification
   * failures (the segments stay 待分类).
   * @param rec - recording to observe.
   * @param signal - client observation lifetime.
   */
  @Remote({ mode: 'stream' })
  async *follow(rec: number, signal: AbortSignal): AsyncIterable<VoiceNotesEvent> {
    yield* this.events.subscribe(rec, signal)
  }

  /**
   * Direct WAV import from the workspace: validates the file as canonical
   * PCM16, creates the row with `audio_path` pointing at the original (no
   * copy), and starts the transcription job. Deleting the session or
   * retainDays cleanup never touches the original file.
   */
  @Remote
  async importWav(path: string): Promise<{ recordingId: number }> {
    const resolved = resolve(expandHomePath(path))
    // Path containment: refuse paths outside the workspace cwd.
    const cwd = process.cwd()
    if (!resolved.startsWith(cwd + '/') && !resolved.startsWith(cwd + '\\') && resolved !== cwd) {
      throw new RemoteError('voice-notes/import-limits', `path is outside the workspace: ${path}`, {})
    }
    const bytes = await readFile(resolved)
    try {
      validateCanonicalPcmWav(bytes, this.limits.maxUtteranceBytes / 32000)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new RemoteError('voice-notes/import-limits', `${reason}; use the page import for non-canonical formats`, {})
    }
    const recordingId = await this.store.insertRecording({
      mode: 'notes', source: 'import', asr_provider: 'speechToText',
      title: resolved.split(/[\\/]/).pop() ?? path, status: 'processing',
      original_name: path, original_path: resolved,
    })
    // audio_path points at the ORIGINAL workspace file — no copy.
    await this.store.updateRecording(recordingId, { audio_path: resolved })
    this.importManager.start(recordingId, this.t('import.jobLabel', { id: recordingId }))
    return { recordingId }
  }

  /**
   * Stop the most recent still-recording session of this process (/voice stop).
   * @returns the finished recording summary, or null when nothing is live.
   */
  async stopLatestLiveNotes(): Promise<RecordingSummary | null> {
    this.probe('stopLatestLiveNotes (agent /voice stop path)')
    let latest: { id: number; startedAt: string } | undefined
    for (const [id] of this.live) {
      const row = await this.store.getRecording(id)
      if (row === undefined || row.mode !== 'notes') continue
      if (latest === undefined || row.started_at > latest.startedAt) latest = { id, startedAt: row.started_at }
    }
    if (latest === undefined) return null
    return this.stop(latest.id)
  }

  /** List recordings for the page, newest first. */
  @Remote
  async listRecordings(from?: string, to?: string): Promise<RecordingRow[]> {
    return this.store.listRecordings({
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    })
  }

  /** List one recording's segments in utterance order. */
  @Remote
  async listSegments(rec: number): Promise<SegmentRow[]> {
    return this.store.listSegments(rec)
  }

  /** Full-text search across segments and item titles (FTS trigram / LIKE). */
  @Remote
  async searchNotes(query: string, orgId?: number | null): Promise<VoiceSearchResult> {
    const r = await this.store.search(query, orgId === undefined || orgId === null ? {} : { org_id: orgId })
    console.error('[vn-search-probe] result segments=', r.segments.length)
    return r
  }

  /**
   * Drain the ids this process repaired at startup; the client toasts once per
   * page load when the list is non-empty.
   * @returns recovered recording ids, clearing the notice.
   */
  @Remote
  takeRecoveryNotice(): number[] {
    const ids = this.recovered
    this.recovered = []
    return ids
  }

  // ─── import ───────────────────────────────────────────────────────────────

  /**
   * Open an import session: insert the processing row, create the audio
   * writer, and return the recording id. Metadata (name/size/mime) lands on
   * the row for the source badge.
   */
  @Remote
  async createImport(meta: { name: string; size: number; durationMs?: number; mime?: string }): Promise<{ recordingId: number }> {
    const recordingId = await this.store.insertRecording({
      mode: 'notes',
      source: 'import',
      asr_provider: 'speechToText',
      title: meta.name,
      status: 'processing',
      original_name: meta.name,
      mime: meta.mime ?? null,
    })
    await this.store.updateRecording(recordingId, {
      ...(meta.durationMs !== undefined ? { duration_ms: Math.max(0, Math.round(meta.durationMs)) } : {}),
      audio_bytes: meta.size,
    })
    await mkdir(this.audioDir, { recursive: true, mode: 0o700 })
    const writer = await StreamingWavWriter.create(join(this.audioDir, `${recordingId}.wav`))
    this.imports.set(recordingId, { writer, seq: 0, lastUploadSeq: -1, lastPushSeq: -1, splitter: null, chain: Promise.resolve(), mode: 'notes', streaming: null, streamingFailed: false, lastPartial: '', speakers: null, pendingFallback: null, partialPreview: { inFlight: false, lastText: '', sameCount: 0, suppressed: false, lastTick: 0 } })
    await this.store.updateRecording(recordingId, { audio_path: `${recordingId}.wav` })
    return { recordingId }
  }

  /**
   * Finalize the uploaded audio and launch the transcription job. The client
   * page may close at this point; progress flows through follow events.
   */
  @Remote
  async startTranscription(rec: number): Promise<void> {
    // The session is usually still live here, but the client calls this right
    // after `finalizeAudio` — which already finalized the writer and dropped
    // the session — so an absent session is the NORMAL idempotent path, not an
    // error. Only a live session with no writer (retainAudio=none) is invalid.
    const session = this.imports.get(rec)
    if (session !== undefined) {
      if (session.writer === null) {
        throw new RemoteError('voice-notes/no-live-capture', `recording ${rec} keeps no retained audio`, { recordingId: rec })
      }
      await session.writer.finalize()
      this.imports.delete(rec)
    }
    try {
      await this.importManager.assertWithinLimits(rec, this.importLimits())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.store.updateRecording(rec, { status: 'failed', fail_reason: message, ended_at: new Date().toISOString() })
      throw new RemoteError('voice-notes/import-limits', message, {})
    }
    await this.store.updateRecording(rec, { status: 'processing' })
    this.importManager.start(rec, this.t('import.jobLabel', { id: rec }))
  }

  /**
   * Cancel an import: before transcription starts (upload phase) the session
   * row and the partial audio file are removed outright; once the job runs,
   * stored sentences are kept and the row completes as done with a cancelled
   * title annotation.
   */
  @Remote
  async cancelImport(rec: number): Promise<void> {
    const upload = this.imports.get(rec)
    if (upload !== undefined) {
      await upload.writer?.close()
      this.imports.delete(rec)
      await this.importManager.deleteAudioFile(rec)
      await this.store.deleteRecording(rec)
      this.classifier.forget(rec)
      return
    }
    this.importManager.cancel(rec)
    const row = await this.store.getRecording(rec)
    if (row === undefined) return
    const suffix = this.t('import.cancelledSuffix')
    const fallback = this.t('import.cancelledTitle')
    const baseTitle = row.title
    const title = baseTitle.includes(suffix) ? baseTitle : (baseTitle === '' ? fallback : baseTitle + suffix)
    await this.store.updateRecording(rec, { status: 'done', ended_at: new Date().toISOString(), title })
    this.events.publish(rec, { type: 'import', recordingId: rec, phase: 'cancelled', processedMs: 0, totalMs: row.duration_ms, percent: 100 })
  }

  /**
   * Retry a failed import from the first untranscribed point: stored
   * sentences are never redone (resume at max stored end_ms).
   */
  @Remote
  async retryImport(rec: number): Promise<void> {
    const row = await this.store.getRecording(rec)
    if (row === undefined || row.status !== 'failed') return
    await this.store.updateRecording(rec, { status: 'processing', fail_reason: null })
    this.importManager.start(rec, this.t('import.jobResumeLabel', { id: rec }))
  }

  /**
   * Render one recording's subtitles: SRT / VTT / TXT from the stored
   * segment timeline; identical for live and imported recordings.
   */
  @Remote
  async exportRecording(rec: number, format: 'srt' | 'vtt' | 'txt'): Promise<string> {
    const segments = await this.store.listSegments(rec)
    return renderSubtitles(segments, format)
  }

  /** Export classified items as md/json/csv with optional filters. */
  @Remote
  async exportNotes(orgId?: number, category?: string): Promise<{ md: string; json: string; csv: string }> {
    return this.store.exportNotes(orgId, category)
  }

  /** Delete one recording: segments cascade, items detach, audio file is removed. */
  @Remote
  async deleteRecording(rec: number): Promise<void> {
    // 进行中不可删(live capture / import upload / import job)。
    if (this.live.has(rec) || this.imports.has(rec)) {
      throw new RemoteError('voice-notes/recording-active', `recording ${rec} is live or importing and cannot be deleted`, { recordingId: rec })
    }
    const row = await this.store.getRecording(rec)
    if (row === undefined) return
    this.classifier.forget(rec)
    await this.importManager.deleteAudioFile(rec)
    await this.store.deleteRecording(rec)
  }

  /** Delete one classified item row (any status); item titles match search via LIKE, no FTS involved. */
  @Remote
  async deleteItem(id: number): Promise<void> {
    await this.store.deleteItem(id)
  }

  /**
   * Delete one segment by (recording, seq): the FTS entry evicts via trigger,
   * rollup counters shrink and items lose the reference (cascade when empty).
   * Allowed on a live recording — later segments keep their seq.
   */
  @Remote
  async deleteSegment(rec: number, seq: number): Promise<{ cascadedItemIds: number[] }> {
    return this.store.deleteSegment(rec, seq)
  }

  /** Delete ALL data. DANGEROUS — the client must confirm. */
  @Remote
  async deleteAllData(): Promise<void> {
    // M6: sweep retained WAVs of relative-path rows after the DB wipe —
    // absolute-path rows are import pass-through ORIGINALS and are never touched.
    const rows = await this.store.listRecordings({})
    await this.store.deleteAllData()
    const removals = rows.flatMap(row => (row.audio_path !== null && resolve(row.audio_path) !== row.audio_path
      ? [rm(join(this.audioDir, row.audio_path), { force: true }).catch(() => undefined)]
      : []))
    await Promise.all(removals)
  }

  /** Backup the database to a file; returns the backup path. */
  @Remote
  async backup(): Promise<string> {
    // M4: VACUUM INTO requires a non-existing target — timestamp to the
    // millisecond so repeated backups (even back-to-back) never collide.
    const stamp = new Date()
    const two = (value: number): string => String(value).padStart(2, '0')
    const three = (value: number): string => String(value).padStart(3, '0')
    const name = `backup-${stamp.getFullYear()}${two(stamp.getMonth() + 1)}${two(stamp.getDate())}-${two(stamp.getHours())}${two(stamp.getMinutes())}${two(stamp.getSeconds())}-${three(stamp.getMilliseconds())}.db`
    return this.store.backup(join(this.audioDir, name))
  }

  // ─── organizations ─────────────────────────────────────────────────────────

  /** List all organizations with per-org recording and item counts. */
  @Remote
  async orgList(): Promise<Array<{
    id: number
    name: string
    note: string | null
    created_at: string
    recordings: number
    items: number
  }>> {
    return this.store.listOrgs()
  }

  /** Create one organization; name must be unique. */
  @Remote
  async orgCreate(name: string, note?: string): Promise<{ id: number }> {
    return { id: await this.store.createOrg(name, note) }
  }

  /** Update one organization's name/note. */
  @Remote
  async orgUpdate(id: number, patch: { name?: string; note?: string | null }): Promise<void> {
    await this.store.updateOrg(id, patch)
  }

  /**
   * Delete one organization; recordings and items referencing it revert to
   * no-organization (SET NULL). Returns the counts for the confirm dialog.
   */
  @Remote
  async orgDelete(id: number): Promise<{ recordings: number; items: number }> {
    return this.store.deleteOrg(id)
  }

  /** Set the org tag on one recording. */
  @Remote
  async setRecordingOrg(rec: number, orgId: number | null): Promise<void> {
    await this.store.setRecordingOrg(rec, orgId)
  }

  /** Set the org tag on a batch of items. */
  @Remote
  async setItemsOrg(ids: number[], orgId: number | null): Promise<void> {
    await this.store.setItemsOrg(ids, orgId)
  }

  // ─── categories (v3 自定义类别) ──────────────────────────────────────────────

  /** List every category: builtin four first, then user-defined by creation. */
  @Remote
  async categoryList(): Promise<CategoryRow[]> {
    return this.store.listCategories()
  }

  /** Create one custom category (builtin keys reserved). */
  @Remote
  async categoryCreate(init: CategoryInit): Promise<void> {
    await this.store.createCategory(init)
  }

  /** Update one custom category's labels/description/tone (builtin immutable). */
  @Remote
  async categoryUpdate(key: string, patch: CategoryPatch): Promise<void> {
    await this.store.updateCategory(key, patch)
  }

  /** Delete one custom category; its items fall back to `other`. */
  @Remote
  async categoryDelete(key: string): Promise<{ reassigned: number }> {
    return this.store.deleteCategory(key)
  }

  // ─── classification ───────────────────────────────────────────────────────

  /**
   * Run a classification pass now: the given unclassified segment ids, or the
   * recording's whole pending window. Rules run first; a rule miss goes to the
   * configured LLM mode; LLM unavailability leaves the segments 待分类 and the
   * client sees a `classify-failed` event.
   * @param rec - recording whose segments to classify.
   * @param ids - explicit segment ids; omission flushes the pending window.
   * @returns the items this pass landed.
   */
  @Remote
  async classify(rec: number, ids?: number[]): Promise<ItemRow[]> {
    return this.classifier.flush(rec, 'manual', ids)
  }

  /**
   * Persist a settings patch into this plugin's profile entry and apply it
   * live (volatile config reads the new values immediately).
   * @param patch - classification group fields; absent keys are unchanged.
   */
  @Remote
  async configure(patch: ClassifyConfigPatch): Promise<void> {
    const store = this.store as unknown as {
      putSettings(entries: Record<string, unknown>): Promise<void>
    }
    // 深合并语义:组字段(import/classifyModel/streaming/speaker)与 DB 已存对象
    // 合并,标量直接覆盖;DB 事务落盘 + 内存镜像双写(即时生效)。
    const merged: Record<string, unknown> = {}
    const incoming = JSON.parse(JSON.stringify(patch)) as Record<string, unknown>
    // ⑥ API Key 加密存储:classifyModel.apiKey 明文写入时即时加密(密文落 settings 表)。
    const incomingModel = incoming.classifyModel as Record<string, unknown> | undefined
    if (incomingModel !== null && typeof incomingModel === 'object' && typeof incomingModel.apiKey === 'string'
      && incomingModel.apiKey !== '' && !isEncryptedText(incomingModel.apiKey)) {
      incomingModel.apiKey = encryptSecret(incomingModel.apiKey)
    }
    for (const [key, value] of Object.entries(incoming)) {
      const existing = this.dbSettings.get(key)
      merged[key] = value !== null && typeof value === 'object' && !Array.isArray(value)
        && existing !== null && typeof existing === 'object' && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>), ...(value as Record<string, unknown>) }
        : value
    }
    await store.putSettings(merged)
    for (const [key, value] of Object.entries(merged)) this.dbSettings.set(key, value)
  }

  /** Read the classification settings face for the settings card (the key surfaces as configured-or-not only). */
  @Remote
  classifySettings(): {
    rulesEnabled: boolean
    autoClassify: boolean
    confidenceThreshold: number
    windowSilenceMs: number
    windowChars: number
    transcriptClean: boolean
    transcriptPolish: boolean
    hotwordsEnabled: boolean
    hotwords: string
    punctuationEnabled: boolean
    mode: 'dsh' | 'custom'
    provider: string
    model: string
    baseUrl: string
    apiKeySet: boolean
  } {
    const model = this.classifyModelSettings()
    return {
      rulesEnabled: this.setting('classifyRules', true),
      autoClassify: this.setting('autoClassify', true),
      transcriptClean: this.setting<boolean>('transcriptClean', true),
      transcriptPolish: this.setting<boolean>('transcriptPolish', true),
      hotwordsEnabled: this.setting<boolean>('hotwordsEnabled', false),
      hotwords: this.setting('hotwords', ''),
      punctuationEnabled: this.setting<boolean>('punctuationEnabled', true),
      confidenceThreshold: this.setting('confidenceThreshold', 0.75),
      windowSilenceMs: this.setting('windowSilenceMs', 2000),
      windowChars: this.setting('windowChars', 150),
      mode: model.mode ?? 'dsh',
      provider: model.provider ?? '',
      model: model.model ?? '',
      baseUrl: model.baseUrl ?? '',
      apiKeySet: (model.apiKey ?? '') !== '',
    }
  }

  /**
   * Probe the custom-mode endpoint with a minimal ping (maxTokens 5); never
   * returns the key. Structured result: the client colors by ok and may show ms.
   */
  @Remote
  async testClassifyConnection(): Promise<
    { ok: boolean; ms?: number; message: string }
  > {
    const started = Date.now()
    const settings = this.classifyModelSettings()
    if (settings.mode !== 'custom') {
      // dsh 模式:真实最小生成调用走宿主 LLM(provider/model 与分类同源)。
      const target = resolveDshTarget(this.ctx, settings, {})
      const reply = await defaultStreamText(this.ctx)({
        provider: target.provider, model: target.model,
        system: 'Reply with the single word OK.',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        temperature: 0,
      })
      const ms = Date.now() - started
      return { ok: true, ms, message: `dsh 模型连通(${target.provider}/${target.model},${ms}ms):${reply.slice(0, 20)}` }
    }
    const result = await probeCustomConnection(settings, this.setting('locale', 'zh'), (key, params) => this.t(key, params))
    const ms = Date.now() - started
    return result.ok
      ? { ok: true, ms, message: result.message }
      : { ok: false, message: result.message }
  }

  /** List items, newest first; `rec` narrows to one recording. */
  @Remote
  async listItems(rec?: number): Promise<ItemRow[]> {
    return this.store.listItems(rec === undefined ? {} : { recording_id: rec })
  }

  /** Read one item. */
  @Remote
  async getItem(id: number): Promise<ItemRow | undefined> {
    return this.store.getItem(id)
  }

  /** Patch one item (category/status/title/detail/due/priority); follows emit an `item` event. */
  @Remote
  async updateItem(id: number, patch: ItemPatch): Promise<ItemRow | undefined> {
    const before = await this.store.getItem(id)
    await this.store.updateItem(id, patch)
    // 质量轮 C5:人工改判埋点——LLM 产条目被人工改类/改题时按原置信度分桶累计
    // (自动确认与待确认都计;合并复核/回滚走内部路径不进此 RPC,天然不计)。
    if (before !== undefined && before.source === 'llm'
      && (patch.category !== undefined && patch.category !== before.category
        || patch.title !== undefined && patch.title !== before.title)) {
      const confidence = before.confidence
      const bucket = confidence >= 0.9 ? '0.9-1.0' : confidence >= 0.8 ? '0.8-0.9' : confidence >= 0.7 ? '0.7-0.8' : '0-0.7'
      await this.store.recordCalibration(bucket, true).catch(() => undefined)
    }
    const after = await this.store.getItem(id)
    // m12: a detached item (recording deleted) has no follow stream to update.
    if (after !== undefined && after.recording_id !== null) {
      this.events.publish(after.recording_id, { type: 'item', recordingId: after.recording_id, item: after })
    }
    return after
  }

  /**
   * Guard that the recording has an open audio stream in this process: a live
   * capture or an in-progress import upload.
   */
  /** Test/composition seam: run the startup recovery scan now (M9). */
  async recoverNow(): Promise<void> {
    this.probe('recoverNow (manual/recovery RPC)')
    await this.recoverUnfinished()
  }

  private assertLive(rec: number): LiveSession {
    const session = this.live.get(rec) ?? this.imports.get(rec)
    if (session === undefined) {
      // 取证探针(自动停止专项): 会话丢失后仍被访问的时点与调用者。
      this.probe(`assertLive MISS rec=${rec}`)
      throw new RemoteError('voice-notes/no-live-capture', `recording ${rec} has no live capture in this process`, { recordingId: rec })
    }
    return session
  }

  /**
   * 取证探针(自动停止专项): 关键生命周期调用落宿主日志, 带进程号、时刻与
   * 调用栈 — 用于分辨 stop 来自客户端 RPC、宿主内部路径还是崩溃恢复。
   * 根因定位后此方法与插桩点降为按需保留或移除。
   */
  private probe(event: string): void {
    const stack = new Error('probe').stack?.split('\n').slice(2, 7).map(line => line.trim()).join(' ⬅ ') ?? ''
    // 一律 console.error:cordis logger.warn 在本 profile 会被级别过滤,探针必须落 stdout。
    console.error(`[vn-stop-probe] pid=${process.pid} ${event} ⬅ ${stack}`)
  }

  /** Import group settings: DB 叠加层整对象优先，回落 Config 注入。 */
  private importGroup(): {
    maxFileMb?: number | Volatile<number>
    maxDurationHours?: number | Volatile<number>
    autoClassify?: boolean | Volatile<boolean>
  } {
    const stored = this.dbSettings.get('import')
    if (stored !== undefined && stored !== null && typeof stored === 'object') return stored
    return this.rawConfig['import'] ?? {}
  }

  /** Import limits read from the settings storage layered over config. */
  private importLimits(): { maxFileMb: number; maxDurationHours: number } {
    const raw = this.importGroup()
    return {
      maxFileMb: this.resolveSetting(raw.maxFileMb, 500),
      maxDurationHours: this.resolveSetting(raw.maxDurationHours, 4),
    }
  }

  /** Import job ports wired from this controller's own pieces. */
  private importDeps(): ImportJobDeps {
    return {
      store: this.store,
      classify: this.classifier,
      t: (key, params) => this.t(key, params),
      events: { publish: (event) => { this.events.publish(event.recordingId, event) } },
      audioDir: this.audioDir,
      speech: () => speechOf(this.ctx),
      autoClassify: () => {
        const value = this.importGroup().autoClassify
        return value === undefined ? true : readConfigValue(value)
      },
      splitOptions: () => ({
        thresholdDb: this.setting('speechThresholdDb', -45),
        endSilenceMs: this.setting('endSilenceMs', 800),
      }),
      cleanTranscript: (text, peakDb) => this.cleanLanding(text, peakDb),
      onComplete: (recordingId) => { this.maybePolish(recordingId) },
      startBackground: (run, label) => {
        const controller = new AbortController()
        const body = (): Promise<{ status: 'completed' | 'killed' | 'failed' }> => run(controller.signal)
          .then(() => ({
            // runOne returns normally after settleCancelled (abort path) —
            // check the signal to distinguish a real completion from a cancel.
            status: controller.signal.aborted ? ('killed' as const) : ('completed' as const),
          }))
          .catch((error: unknown) => ({ status: signalStatus(controller.signal, error) }))
        const registry = this.ctx.get('jobs') as
          | {
            start(spec: {
              kind: string
              label: string
              run(job: unknown): {
                cancel(reason?: string): void
                done: Promise<{ status: 'completed' | 'killed' | 'failed'; detail?: string }>
              }
            }): { id: string }
          }
          | undefined
        if (registry === undefined) {
          // Headless compositions without a registry still run the import,
          // in-process, with the same abort semantics.
          void body()
        } else {
          // B1: the registered hooks must START the body — the previous spec.run
          // only wired cancel and never invoked `run`, so imports never executed.
          registry.start({
            kind: 'voice-import',
            label,
            run: () => {
              // N1: done alone drives the body — void body() ran it twice.
              return {
                cancel: (reason?: string) => { controller.abort(new Error(reason ?? 'cancelled')) },
                done: body(),
              }
            },
          })
        }
        return { abort: () => { controller.abort(new Error('cancelled')) } }
      },
    }
  }

  private publishStatus(rec: number): void {
    void this.store.getRecording(rec).then((row) => {
      if (row !== undefined) this.events.publish(rec, { type: 'status', recordingId: rec, status: row.status })
    }, () => {})
  }
}

/** Decode canonical base64; round-trip mismatch or padding errors reject. */
function decodeBase64(encoded: string): Buffer | null {
  try {
    const buffer = Buffer.from(encoded, 'base64')
    return buffer.toString('base64') === encoded ? buffer : null
  } catch {
    return null
  }
}

export default VoiceNotesController
