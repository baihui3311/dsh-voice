/**
 * Shared voice notes client state: recent recordings, the selected session's
 * segments, the live notes session (capture → split → transcribe → upload →
 * follow), and dictation with pending insertions. One store serves the
 * composer mic and the voice-notes page so both reflect the same session.
 */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { createLocalSnapshotStore, type LocalSnapshotStore } from './local-store.ts'
import type { TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ItemPatch, ItemRow, RecordingRow, SegmentRow, SessionOptions, VoiceNotesEvent } from 'dsh-voice-notes'

/** One import task card in the panel (design §5). */
export interface ImportTaskFace {
  queueIndex: number
  recordingId: number
  name: string
  size: number
  mime: string
  durationMs?: number
  passThrough: boolean
  phase: 'queued' | 'decode' | 'upload' | 'split' | 'transcribe' | 'classify' | 'done' | 'failed' | 'cancelled'
  processedMs: number
  totalMs: number
  percent: number
  finished: boolean
  cancelled?: boolean
  error?: string
}
import {
  audioBase64, encodePcm16, encodeWave, Recording, UploadBuffer, UtteranceSplitter,
} from './audio.ts'
import { decodeToChunks } from './decode.ts'
import { speechOf, unwrap, voiceNotesOf } from './speech.ts'
import type { CategoryInitFace, CategoryPatchFace, CategoryRowFace } from './speech.ts'

/** Snapshot of the live notes session shown by the page banner. */
export interface LiveState {
  recordingId: number
  paused: boolean
  durationMs: number
  sentenceCount: number
  charCount: number
  savedBytes: number
}

/** Full page and mic state. */
export interface VoiceNotesState {
  /** Speech readiness mirror facts. */
  speechConnected: boolean
  speechError: string | null
  /** Recent recordings, newest first. */
  recordings: RecordingRow[]
  /** Recording whose segments the list shows. */
  selectedId: number | null
  segments: SegmentRow[]
  /** Utterance sequence numbers sent to the host but not yet stored. */
  pendingSeqs: number[]
  /** Live notes session; `null` when idle. */
  live: LiveState | null
  /** Dictation pending insertions (draft changed while transcribing). */
  dictationPending: string[]
  /** Dictation session is capturing. */
  dictating: boolean
  /** Upload cadence and splitter defaults mirrored from the host config. */
  options: (SessionOptions & { autoClassify: boolean; confidenceThreshold: number; uiLanguage: 'auto' | 'zh' | 'en'; displayTimezone: string; streamingEnabled: boolean; speakerEnabled: boolean; transcriptClean: boolean; transcriptPolish: boolean; hotwordsEnabled: boolean; hotwords: string; punctuationEnabled: boolean }) | null
  /** Items across the loaded recordings, newest first. */
  items: ItemRow[]
  /** One-line notice for a failed automatic classification (待分类 retained). */
  classifyNotice: string | null
  uiLanguage: 'auto' | 'zh' | 'en'
  displayTimezone: string
  /** M1: 导入完成 Toast payload（句数/待办数），由页面渲染后清除。 */
  importDone: { sentences: number; todos: number } | null
  /** Import tasks, in selection order; the first non-done runs. */
  imports: ImportTaskFace[]
  /** True while any import dialog dropzone drag hovers. */
  dragOver: boolean

  /** Recordings this process repaired at startup; toasts once, then clears. */
  recoveredIds: number[] | null
  /** True when the host-split stream was unavailable and the browser splitter took over. */
  splitFallback: boolean
  /** Phase-6 真流式: in-flight partial text (italic 识别中 row); cleared by the matching segment. */
  livePartial: { seq: number; text: string } | null
  /** Phase-6: streaming fell back to the utterance path (toast once). */
  streamingNotice: { reason: 'disabled' | 'unavailable' | 'error'; message?: string } | null
  /** Phase-6: latest model-management event (settings-card download progress). */
  modelEvent: { phase: 'preparing' | 'downloading' | 'ready' | 'error'; resource: string; percent?: number; message?: string } | null
  /** Live category set (builtin four + custom), mirrored for filters/stats/management. */
  categories: CategoryFace[]
  /** M7: organizations with counts (settings management + filter bar). */
  orgs: OrgFace[]
  /** M7: the org view filter (`null` = all organizations). */
  selectedOrgId: number | null
  error: string | null
}

/** M7: one organization row mirrored with its counts. */
export interface OrgFace {
  id: number
  name: string
  note: string | null
  created_at: string
  recordings: number
  items: number
}

/** Phase-6 streaming engine status wire (mirrors the host face). */
export interface StreamingStatusWireFace {
  enabled: boolean
  ready: boolean
  preparing: boolean
  modelId: string
  speakerReady: boolean
  download: { resource: string; completedBytes: number; totalBytes: number; percent: number } | null
  error: string | null
}

/** One client-side mirror row of `categories` (v3 自定义类别). */
export type CategoryFace = CategoryRowFace
export type { CategoryInitFace, CategoryPatchFace } from './speech.ts'

/** Method set the page calls (injected next to the snapshot hooks). */
export interface PageMethods {
  updateItem(id: number, patch: ItemPatch): Promise<void>
  classifyNow(recordingId: number): Promise<void>
  saveSettings(patch: {
    autoClassify?: boolean
    confidenceThreshold?: number
    windowSilenceMs?: number
    windowChars?: number
    classifyRules?: boolean
    transcriptClean?: boolean
    transcriptPolish?: boolean
    uiLanguage?: 'auto' | 'zh' | 'en'
    displayTimezone?: string
    classifyModel?: {
      mode?: 'dsh' | 'custom'
      provider?: string | null
      model?: string | null
      baseUrl?: string | null
      apiKey?: string | null
    }
    retainAudio?: 'wav' | 'none'
    uploadChunkSeconds?: number
    persistDictation?: boolean
    retainDays?: number
    splitWhere?: 'host' | 'client'
    speechThresholdDb?: number
    endSilenceMs?: number
    import?: { maxFileMb?: number; maxDurationHours?: number; autoClassify?: boolean }
  }): Promise<void>
  testSettings(): Promise<{ ok: boolean; ms?: number; message: string }>
  loadSettings(): Promise<{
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
  } | null>
  enqueueImports(files: File[]): void
  setDragOver(active: boolean): void
  cancelImport(recordingId: number): void
  retryImport(recordingId: number): void
  removeImportCard(queueIndex: number): void
  exportRecording(recordingId: number, format: 'srt' | 'vtt' | 'txt', downloadName: string): Promise<void>
}

const INITIAL: VoiceNotesState = {
  speechConnected: false,
  speechError: null,
  recordings: [],
  selectedId: null,
  segments: [],
  pendingSeqs: [],
  live: null,
  dictationPending: [],
  dictating: false,
  options: null,
  items: [],
  classifyNotice: null,
  importDone: null,
  imports: [],
  uiLanguage: 'auto' as const,
  displayTimezone: 'system',
  dragOver: false,
  recoveredIds: null,
  splitFallback: false,
  livePartial: null,
  streamingNotice: null,
  modelEvent: null,
  categories: [],
  orgs: [],
  selectedOrgId: null,
  error: null,
}

/** One live notes session's running resources. */
interface NotesRun {
  recordingId: number
  recording: Recording
  /** `'host'` pushes raw PCM; `'client'` splits in the browser (fallback). */
  splitMode: 'host' | 'client'
  /** Client-mode browser splitter; `null` in host mode. */
  splitter: UtteranceSplitter | null
  /** Client-mode retention upload buffer; `null` in host mode. */
  uploader: UploadBuffer | null
  /** Host-mode 320 ms PCM push buffer; `null` in client mode. */
  pusher: UploadBuffer | null
  follow: AsyncIterable<{ value: VoiceNotesEvent; accept(): void }> & { dispose(): Promise<void> }
  charCount: number
  sentenceCount: number
  paused: boolean
}

/**
 * Session actions the mic and page drive; the store implements this face and
 * is injected as-is.
 */
export interface VoiceNotesSessionFace {
  /** Pending draft actions for dictation insert retries. */
  pendingInputActions: { insertText(text: string, span: TokenSpan): boolean } | undefined
  /** Start dictation with one captured draft span. */
  startDictation(span: TokenSpan, deviceId?: string): void
  /** Stop dictation, flushing the trailing utterance. */
  stopDictation(): Promise<void>
  /** Retry one pending dictation insertion. */
  retryPending(text: string, span: TokenSpan): void
  /** Stop the live notes session. */
  stopNotes(): Promise<void>
}

/** One dictation session's running resources. */
interface DictationRun {
  recording: Recording
  splitter: UtteranceSplitter
  span: TokenSpan
  capturing: string[]
}

/**
 * Store owner wiring the remote namespaces, capture, and the follow stream.
 * Constructed once per client plugin; the mic and the page share the snapshot.
 */
export class VoiceNotesStore implements VoiceNotesSessionFace {
  readonly state: LocalSnapshotStore<VoiceNotesState>
  private notes: NotesRun | undefined
  private dictation: DictationRun | undefined
  private recordings = new Set<Recording>()
  /** 录音本地时钟基准:startNotes 起点;pause 冻结在 pausedAt,resume 结转累计。
   *  宿主 stats 只在 stop 发布一次,录音中时长必须由客户端时钟驱动。 */
  private liveClock: { startedAt: number; accumMs: number; pausedAt: number | null } | null = null

  constructor(private readonly ctx: Context, speech: { connected: boolean; error: string | null }) {
    this.state = createLocalSnapshotStore<VoiceNotesState>({
      ...INITIAL,
      speechConnected: speech.connected,
      speechError: speech.error,
    })
  }

  /** Reflect speech readiness changes from the shared mirror. */
  speech(speech: { connected: boolean; error: string | null }): void {
    this.patch({ speechConnected: speech.connected, speechError: speech.error })
  }

  /** Current snapshot. */
  getSnapshot(): VoiceNotesState {
    return this.state.getSnapshot()
  }

  private patch(patch: Partial<VoiceNotesState>): void {
    this.state.set({ ...this.state.getSnapshot(), ...patch })
  }

  /**
   * Load recent recordings and their options; selects the newest recording.
   * Also drains the startup recovery notice for the page's toast.
   */
  async load(): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) {
      this.patch({ error: 'voice-notes remote is not mounted in this composition' })
      return
    }
    try {
      const options = unwrap(await voiceNotes.sessionOptions())
      // Explicit arity: the gateway client requires every descriptor parameter
      // to be passed, even when the wire schema accepts undefined.
      const recordings = unwrap(await voiceNotes.listRecordings(undefined, undefined))
      const items = unwrap(await voiceNotes.listItems(undefined))
      const selectedId = this.state.getSnapshot().selectedId ?? (recordings[0]?.id ?? null)
      this.patch({ options, recordings, items, selectedId, error: null, classifyNotice: null,
        uiLanguage: options.uiLanguage, displayTimezone: options.displayTimezone })
      // M1: resume following imports that are still processing on the host.
      for (const rowItem of recordings) {
        if (rowItem.status === 'processing') this.followImport(rowItem.id)
      }
      if (selectedId !== null) await this.select(selectedId)
      const notice = this.state.getSnapshot().recoveredIds
      if (notice === null) {
        this.patch({ recoveredIds: unwrap(await voiceNotes.takeRecoveryNotice()) })
      }
      await Promise.all([this.loadCategories(), this.loadOrgs()])
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** Mirror the live category set into the snapshot (filters/stats/management). */
  async loadCategories(): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    try {
      this.patch({ categories: unwrap(await voiceNotes.categoryList()) })
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** Create one custom category and refresh the mirror. */
  async createCategory(init: CategoryInitFace): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.categoryCreate(init))
    await this.loadCategories()
  }

  /** Update one custom category and refresh the mirror. */
  async updateCategory(key: string, patch: CategoryPatchFace): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.categoryUpdate(key, patch))
    await this.loadCategories()
  }

  /** Delete one custom category; items fall back to other. @returns reassigned item count for the toast. */
  async deleteCategory(key: string): Promise<number> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return 0
    const result = unwrap(await voiceNotes.categoryDelete(key))
    await this.loadCategories()
    return result.reassigned
  }

  /** Follow the follow(0) global channel (model-management events) once per page. */
  private modelFeed: AsyncIterable<{ value: VoiceNotesEvent; accept(): void }> & { dispose(): Promise<void> } | null = null

  openModelFeed(): void {
    if (this.modelFeed !== null) return
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    const follow = ctxRemoteStream<VoiceNotesEvent>(this.ctx, (signal) => {
      const face = voiceNotesOf(this.ctx)
      if (face === undefined) throw new Error('voice-notes remote is not mounted')
      return face.follow(0, signal)
    }, 'Voice notes model events')
    this.modelFeed = follow
    void (async () => {
      try {
        for await (const item of follow) {
          const event = item.value
          item.accept()
          if (event.type === 'model' && event.recordingId === 0) {
            this.patch({
              modelEvent: {
                phase: event.phase, resource: event.resource,
                ...(event.percent !== undefined ? { percent: event.percent } : {}),
                ...(event.message !== undefined ? { message: event.message } : {}),
              },
            })
          }
        }
      } catch { /* disposed */ }
    })()
  }

  /** Phase-6: one-shot streaming engine status (settings card). */
  async streamingStatus(): Promise<StreamingStatusWireFace | null> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return null
    return unwrap(await voiceNotes.streamingStatus())
  }

  /** Phase-6: trigger model download + engine init. */
  async streamingPrepare(): Promise<boolean> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return false
    return unwrap(await voiceNotes.streamingPrepare())
  }

  /** Select one recording and load its segments. */
  async select(recordingId: number): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    try {
      const segments = unwrap(await voiceNotes.listSegments(recordingId))
      this.patch({ selectedId: recordingId, segments, pendingSeqs: [] })
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /**
   * Start a live notes session: create the recording, open the follow stream,
   * capture with the splitter, and upload on the configured cadence.
   */
  async startNotes(deviceId = ''): Promise<void> {
    if (this.notes !== undefined) return
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) {
      this.patch({ error: 'voice-notes remote is not mounted in this composition' })
      return
    }
    let recordingId: number | undefined
    try {
      const options = this.state.getSnapshot().options
        ?? unwrap(await voiceNotes.sessionOptions())
      // Explicit arity: the descriptor carries (mode, sessionId?).
      const started = unwrap(await voiceNotes.start('notes', undefined))
      recordingId = started.recordingId
      // Phase-4 宿主分片流: `splitWhere: host` + a pushPcm-capable remote runs
      // the host rolling VAD (320 ms PCM pushes). An older composition without
      // pushPcm on the wire falls back to the browser splitter + uploadAudio
      // and says so on a toast.
      const hostSplit = options.splitWhere !== 'client' && typeof voiceNotes.pushPcm === 'function'
      const pushPcm = voiceNotes.pushPcm?.bind(voiceNotes)
      const recording = this.createRecording(deviceId, (frame) => {
        if (hostSplit) this.notes?.pusher?.push(frame)
        else {
          this.notes?.splitter?.feed(frame)
          this.notes?.uploader?.push(frame)
        }
      })
      const pushSeq = { value: 0 }
      const pusher = hostSplit
        ? new UploadBuffer(320, async (samples) => {
          const run = this.notes
          if (run === undefined || pushPcm === undefined) return
          try {
            const result = unwrap(await pushPcm(run.recordingId, pushSeq.value++, audioBase64(encodePcm16(samples))))
            const live = this.state.getSnapshot().live
            if (live !== null && live.recordingId === run.recordingId) {
              this.patch({ live: { ...live, savedBytes: result.bytesReceived } })
            }
          } catch (error) {
            console.error('[vn-stop-probe] pushPcm failed rec=' + String(this.notes?.recordingId), messageOf(error))
            this.patch({ error: messageOf(error) })
          }
        })
        : null
      const seq = { value: 0 }
      const uploader = hostSplit
        ? null
        : new UploadBuffer(options.uploadChunkSeconds * 1000, async (samples) => {
          const run = this.notes
          if (run === undefined) return
          const result = await voiceNotes.uploadAudio(run.recordingId, seq.value++, audioBase64(encodePcm16(samples)))
          if (result.ok) {
            const live = this.state.getSnapshot().live
            if (live !== null && live.recordingId === run.recordingId) {
              this.patch({ live: { ...live, savedBytes: result.value.bytesReceived } })
            }
          }
        })
      const splitter = hostSplit
        ? null
        : new UtteranceSplitter(
          { thresholdDb: options.speechThresholdDb, endSilenceMs: options.endSilenceMs },
          (utterance) => { void this.sendUtterance(voiceNotes, utterance) },
        )
      await recording.start().catch((error: unknown) => {
        // 麦克风采集失败(权限拒绝/设备缺失):横幅可见,行由崩溃恢复兜底。
        const message = messageOf(error)
        this.patch({ error: message })
        throw error
      })
      const follow = ctxRemoteStream<VoiceNotesEvent>(this.ctx, (signal) => {
        const face = voiceNotesOf(this.ctx)
        if (face === undefined) throw new Error('voice-notes remote is not mounted')
        return face.follow(recordingId as number, signal)
      }, 'Voice notes session events')
      const run: NotesRun = {
        recordingId: recordingId, recording, splitMode: hostSplit ? 'host' : 'client',
        splitter, uploader, pusher, follow,
        charCount: 0, sentenceCount: 0, paused: false,
      }
      this.notes = run
      this.liveClock = { startedAt: Date.now(), accumMs: 0, pausedAt: null }
      this.patch({
        live: { recordingId, paused: false, durationMs: 0, sentenceCount: 0, charCount: 0, savedBytes: 0 },
        selectedId: recordingId,
        segments: [],
        pendingSeqs: [],
        splitFallback: !hostSplit && options.splitWhere !== 'client',
      })
      void this.observeFollow(run)
    } catch (error) {
      // 取证探针(自动停止专项): startNotes 中途失败即走 stop(rec) 收尾 —
      // 若「自动停止」来自这里, 控制台会出现本行与下方宿主 stop 探针配对。
      console.error('[vn-stop-probe] startNotes failed → stop(rec=' + String(recordingId) + ')', error, new Error('probe').stack)
      // m8: the host row may already exist; release it before surfacing the failure.
      if (recordingId !== undefined) await voiceNotes.stop(recordingId).catch(() => undefined)
      this.notes = undefined
      this.liveClock = null
      this.patch({ live: null, error: messageOf(error) })
    }
  }

  /** Pause the live session: stop feeding frames and mark the row paused. */
  /** Current live input level for the timeline meter. */
  liveLevel(): number {
    return this.notes?.recording.amplitude() ?? 0
  }

  /** 已录时长(客户端本地时钟):暂停冻结、恢复结转,与 stats 事件解耦。 */
  liveElapsedMs(): number {
    const clock = this.liveClock
    if (clock === null) return 0
    const now = clock.pausedAt ?? Date.now()
    return Math.max(0, clock.accumMs + now - clock.startedAt)
  }

  pauseNotes(): void {
    const run = this.notes
    if (run === undefined || run.paused) { console.error('[vn-rec] pauseNotes skipped: run=' + (run === undefined ? 'undefined' : 'paused')); return }
    run.paused = true
    if (this.liveClock !== null && this.liveClock.pausedAt === null) this.liveClock.pausedAt = Date.now()
    run.recording.pause()
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) { console.error('[vn-rec] pauseNotes: voiceNotes remote unavailable'); return }
    voiceNotes.pause(run.recordingId).catch((e: unknown) => { console.error('[vn-rec] pause RPC rejected:', e instanceof Error ? e.message : String(e)) })
    const live = this.state.getSnapshot().live
    if (live !== null) this.patch({ live: { ...live, paused: true } })
  }

  /** Resume the paused session. */
  resumeNotes(): void {
    const run = this.notes
    if (run === undefined || !run.paused) { console.error('[vn-rec] resumeNotes skipped: run=' + (run === undefined ? 'undefined' : 'not-paused')); return }
    run.paused = false
    if (this.liveClock !== null && this.liveClock.pausedAt !== null) {
      this.liveClock.accumMs += this.liveClock.pausedAt - this.liveClock.startedAt
      this.liveClock.startedAt = Date.now()
      this.liveClock.pausedAt = null
    }
    run.recording.resume()
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) { console.error('[vn-rec] resumeNotes: voiceNotes remote unavailable'); return }
    voiceNotes.resume(run.recordingId).catch((e: unknown) => { console.error('[vn-rec] resume RPC rejected:', e instanceof Error ? e.message : String(e)) })
    const live = this.state.getSnapshot().live
    if (live !== null) this.patch({ live: { ...live, paused: false } })
  }

  /**
   * Finish the live session: flush the upload remainder, stop on the host
   * (which finalizes the audio), and reload the finished recording.
   */
  async stopNotes(): Promise<void> {
    const run = this.notes
    // 取证探针(自动停止专项): 谁在何时调用停止 — 供浏览器控制台比对调用栈。
    console.error('[vn-stop-probe] stopNotes invoked; run=' + (run === undefined ? 'none' : String(run.recordingId)), new Error('probe').stack)
    if (run === undefined) return
    this.notes = undefined
    this.liveClock = null
    const voiceNotes = voiceNotesOf(this.ctx)
    try {
      if (run.pusher !== null) await run.pusher.flush()
      if (run.uploader !== null) await run.uploader.flush()
      await run.recording.stop()
      await run.follow.dispose()
      if (voiceNotes !== undefined) unwrap(await voiceNotes.stop(run.recordingId))
    } catch (error) {
      this.patch({ error: messageOf(error) })
    } finally {
      this.recordings.delete(run.recording)
      this.patch({ live: null, pendingSeqs: [], splitFallback: false })
      await this.load()
    }
  }

  /**
   * Start dictation: capture, split, and insert every transcribed utterance
   * into the draft; failed insertions stay as pending chips. Dictation never
   * persists to the store and never uploads audio.
   */
  startDictation(span: TokenSpan, deviceId = ''): void {
    if (this.dictation !== undefined) return
    const speech = speechOf(this.ctx)
    if (speech === undefined) {
      this.patch({ error: 'speech remote is not mounted in this composition' })
      return
    }
    const recording = this.createRecording(deviceId, (frame) => { this.dictation?.splitter.feed(frame) })
    const splitter = new UtteranceSplitter({}, (utterance) => {
      void this.insertUtterance(speech, utterance)
    })
    this.dictation = { recording, splitter, span, capturing: [] }
    this.patch({ dictating: true })
    void recording.start().catch((error: unknown) => {
      this.dictation = undefined
      this.patch({ dictating: false, error: messageOf(error) })
    })
  }

  /** Stop dictation and flush the trailing utterance. */
  async stopDictation(): Promise<void> {
    const run = this.dictation
    if (run === undefined) return
    this.dictation = undefined
    run.splitter.finish()
    await run.recording.stop().catch(() => undefined)
    this.recordings.delete(run.recording)
    this.patch({ dictating: false })
  }

  /** Retry one pending dictation insertion against the current draft. */
  retryPending(text: string, span: TokenSpan): void {
    const inputActions = this.pendingInputActions
    if (inputActions === undefined) return
    if (inputActions.insertText(text, span)) {
      this.patch({ dictationPending: this.state.getSnapshot().dictationPending.filter(item => item !== text) })
    }
  }

  /** Input actions captured for pending-insert retries; the mic refreshes it per render. */
  pendingInputActions: { insertText(text: string, span: TokenSpan): boolean } | undefined

  /** Create one plugin-owned recording that cleans up after itself. */
  private createRecording(deviceId: string, onAudio: (samples: Float32Array) => void): Recording {
    const recording = new Recording(() => {
      // 取证探针(自动停止专项): 采集器被释放的时点。
      console.error('[vn-stop-probe] recording disposed', new Error('probe').stack)
      this.recordings.delete(recording)
    }, onAudio, deviceId)
    this.recordings.add(recording)
    return recording
  }

  /** Send one notes utterance: WAV → transcribe; the row shows as transcribing meanwhile. */
  private async sendUtterance(
    voiceNotes: NonNullable<ReturnType<typeof voiceNotesOf>>,
    utterance: { startMs: number; endMs: number; peakDb: number; samples: Float32Array },
  ): Promise<void> {
    const run = this.notes
    if (run === undefined || run.paused) return
    const seq = run.sentenceCount + 1
    run.sentenceCount = seq
    const snapshot = this.state.getSnapshot()
    const patch: Partial<VoiceNotesState> = { pendingSeqs: [...snapshot.pendingSeqs, seq] }
    if (snapshot.live !== null) patch.live = { ...snapshot.live, sentenceCount: seq }
    this.patch(patch)
    try {
      const wav = audioBase64(encodeWave(utterance.samples))
      unwrap(await voiceNotes.transcribe(
        run.recordingId, seq, wav, Math.round(utterance.startMs), Math.round(utterance.endMs), utterance.peakDb,
      ))
    } catch (error) {
      this.patch({
        pendingSeqs: this.state.getSnapshot().pendingSeqs.filter(item => item !== seq),
        error: messageOf(error),
      })
    }
  }

  /** Dictation path: transcribe one utterance and insert it into the draft. */
  private async insertUtterance(
    speech: NonNullable<ReturnType<typeof speechOf>>,
    utterance: { samples: Float32Array },
  ): Promise<void> {
    const run = this.dictation
    if (run === undefined) return
    try {
      const result = await speech.transcribe({ audioBase64: audioBase64(encodeWave(utterance.samples)) })
      if (!result.ok) throw result.error
      const text = result.value.text
      if (text === '') return
      const inputActions = this.pendingInputActions
      if (inputActions === undefined || !inputActions.insertText(text, run.span)) {
        this.patch({ dictationPending: [...this.state.getSnapshot().dictationPending, text] })
      }
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** 质量轮 R6:当前会话的稳定前缀(连续两次预解码不变的首部)。 */
  private stablePrefix: string | null = null

  /** 两字符串的最长公共前缀。 */
  private commonPrefix(a: string, b: string): string {
    let i = 0
    const bound = Math.min(a.length, b.length)
    while (i < bound && a[i] === b[i]) i += 1
    return a.slice(0, i)
  }

  /** Apply follow-stream events to the store until the session ends. */
  private async observeFollow(run: NotesRun): Promise<void> {
    try {
      for await (const item of run.follow) {
        const event = item.value
        item.accept()
        if (event.type === 'segment') this.applySegment(event.segment)
        if (event.type === 'item') this.applyItem(event.item)
        if (event.type === 'import') this.applyImportEvent(event)
        if (event.type === 'classify-failed') this.patch({ classifyNotice: event.reason })
        if (event.type === 'partial') {
          // Phase-6 真流式: italic in-flight row; the matching segment clears it.
          const snapshot = this.state.getSnapshot()
          if (snapshot.live !== null && snapshot.live.recordingId === event.recordingId && snapshot.selectedId === event.recordingId) {
            // 质量轮 R6 稳定前缀:与上一版 partial 求公共前缀,连续两次不变的首部
            // 冻结(stable 前缀以全角空格标记由渲染层区分),仅尾部滚动降抖动。
            const previous = snapshot.livePartial?.text ?? ''
            const common = this.commonPrefix(previous, event.text)
            if (common.length >= 2 && common.length >= (this.stablePrefix?.length ?? 0) && common.startsWith(this.stablePrefix ?? '')) {
              this.stablePrefix = common
            } else if (!event.text.startsWith(this.stablePrefix ?? '')) {
              this.stablePrefix = ''
            }
            const stable = this.stablePrefix ?? ''
            const unstableTail = stable !== '' && event.text.startsWith(stable) ? event.text.slice(stable.length) : event.text
            const display = stable === '' ? event.text : `${stable}·${unstableTail}`
            this.patch({ livePartial: event.text === '' ? null : { seq: event.seq, text: display } })
          }
        }
        if (event.type === 'streaming-fallback') {
          this.patch({ streamingNotice: { reason: event.reason, ...(event.message !== undefined ? { message: event.message } : {}) } })
        }
        if (event.type === 'model') {
          this.patch({
            modelEvent: {
              phase: event.phase, resource: event.resource,
              ...(event.percent !== undefined ? { percent: event.percent } : {}),
              ...(event.message !== undefined ? { message: event.message } : {}),
            },
          })
        }
        if (event.type === 'utterance') {
          // Host-split 识别中 placeholder: the host submitted the utterance;
          // the pending row drops when the matching segment event lands.
          run.sentenceCount = Math.max(run.sentenceCount, event.seq)
          const snapshot = this.state.getSnapshot()
          if (snapshot.live !== null && snapshot.live.recordingId === event.recordingId && snapshot.selectedId === event.recordingId) {
            this.patch({
              pendingSeqs: [...snapshot.pendingSeqs, event.seq],
              live: { ...snapshot.live, sentenceCount: run.sentenceCount },
            })
          }
        }
        if (event.type === 'stats') {
          const live = this.state.getSnapshot().live
          if (live !== null && live.recordingId === event.recordingId) {
            this.patch({ live: { ...live, sentenceCount: event.segmentCount, charCount: event.charCount, durationMs: event.durationMs } })
          }
        }
      }
    } catch (error) {
      // 取证探针(自动停止专项): follow 流断开的时点与原因(连接代际切换/
      // 宿主事件流关闭), 与停止探针配对可分辨「先断流后停止」还是「仅断流」。
      console.error('[vn-stop-probe] follow stream ended; session=' + (this.notes === run ? 'still-active' : 'gone'), messageOf(error))
      if (this.notes === run) this.patch({ error: messageOf(error) })
    }
  }

  /** Merge one stored segment, dropping its pending placeholder. */
  private applySegment(segment: SegmentRow): void {
    const snapshot = this.state.getSnapshot()
    if (snapshot.selectedId !== segment.recording_id) return
    const notes = this.notes
    if (notes !== undefined) {
      notes.charCount += segment.text.length
      const live = snapshot.live
      if (live !== null) {
        this.patch({
          segments: [...snapshot.segments, segment].sort((left, right) => left.seq - right.seq),
          pendingSeqs: snapshot.pendingSeqs.filter(seq => seq !== segment.seq),
          live: { ...live, charCount: notes.charCount, durationMs: Math.max(live.durationMs, segment.end_ms) },
          // The finalized segment replaces the italic partial row (same seq
          // or any later segment lands).
          livePartial: snapshot.livePartial !== null && snapshot.livePartial.seq <= segment.seq ? null : snapshot.livePartial,
        })
        return
      }
    }
    this.patch({
      segments: [...snapshot.segments, segment].sort((left, right) => left.seq - right.seq),
      pendingSeqs: snapshot.pendingSeqs.filter(seq => seq !== segment.seq),
    })
  }

  /** Merge one follow-stream item (new or patched) into the local cache. */
  applyItem(item: ItemRow): void {
    const items = this.state.getSnapshot().items.filter(candidate => candidate.id !== item.id)
    items.unshift(item)
    this.patch({ items })
  }

  /** Persist an item patch (drawer 保存 / 改类 / 丢弃). */
  async updateItem(id: number, patch: ItemPatch): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    try {
      const updated = unwrap(await voiceNotes.updateItem(id, patch))
      if (updated !== undefined) this.applyItem(updated)
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** Run a manual classification pass over one recording's pending segments. */
  async classifyNow(recordingId: number): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    try {
      // Explicit arity: the descriptor carries (rec, ids?).
      const landed = unwrap(await voiceNotes.classify(recordingId, undefined))
      for (const item of landed) this.applyItem(item)
      this.patch({ classifyNotice: null })
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** Persist a settings patch and refresh the mirrored options. */
  async saveSettings(patch: {
    deviceId?: string
    autoClassify?: boolean
    confidenceThreshold?: number
    windowSilenceMs?: number
    windowChars?: number
    classifyRules?: boolean
    uiLanguage?: 'auto' | 'zh' | 'en'
    displayTimezone?: string
    streaming?: { enabled?: boolean; model?: string }
    speaker?: { enabled?: boolean; threshold?: number }
    classifyModel?: {
      mode?: 'dsh' | 'custom'
      provider?: string | null
      model?: string | null
      baseUrl?: string | null
      apiKey?: string | null
    }
  }): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    try {
      unwrap(await voiceNotes.configure(patch))
      const options = unwrap(await voiceNotes.sessionOptions())
      this.patch({ options, classifyNotice: null })
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** 删除一个会话(宿主级联删段落/条目引用/音频);删除的是选中会话时选中态回默认。 */
  async deleteRecording(id: number): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.deleteRecording(id))
    const wasSelected = this.state.getSnapshot().selectedId === id
    await this.load()
    if (wasSelected) this.patch({ selectedId: this.state.getSnapshot().recordings[0]?.id ?? null, segments: [], items: [] })
    if (wasSelected && this.state.getSnapshot().selectedId !== null) await this.select(this.state.getSnapshot().selectedId as number)
  }

  /** 质量轮 C3:手动触发合并复核并应用(快照可一键回滚)。 */
  async reviewMerge(rec: number): Promise<{ applied: number; merges: number; retitles: number }> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return { applied: 0, merges: 0, retitles: 0 }
    const result = unwrap(await voiceNotes.reviewMerge(rec))
    await this.load()
    return result
  }

  /** 质量轮 C3:回滚最近一次合并复核(快照整行还原)。 */
  async rollbackMerge(rec: number): Promise<number> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return 0
    const restored = unwrap(await voiceNotes.rollbackMerge(rec))
    await this.load()
    return restored
  }

  /** 删除一条分类条目(行级);刷新后条目/统计自然重算。 */
  async deleteItem(id: number): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.deleteItem(id))
    await this.load()
  }

  /**
   * 删除一段转写(行级,按 recording+seq);宿主回收 FTS/统计并清理条目引用,
   * 条目源清空则级联删除。@returns 被级联删除的条目 id 列表。
   */
  async deleteSegment(rec: number, seq: number): Promise<number[]> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return []
    const result = unwrap(await voiceNotes.deleteSegment(rec, seq))
    await this.load()
    return result.cascadedItemIds
  }

  /** Probe the custom endpoint through the host Remote. */
  async testSettings(): Promise<{ ok: boolean; ms?: number; message: string }> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return { ok: false, message: 'voice-notes remote is not mounted' }
    return unwrap(await voiceNotes.testClassifyConnection())
  }

  /** Read the settings face for the card (the key stays server-side). */
  async loadSettings(): Promise<{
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
    uiLanguage: 'auto' | 'zh' | 'en'
    displayTimezone: string
    retainAudio: 'wav' | 'none'
    uploadChunkSeconds: number
    streamingEnabled: boolean
    speakerEnabled: boolean
  } | null> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return null
    const settings = unwrap(await voiceNotes.classifySettings())
    const options = this.state.getSnapshot().options
    return {
      rulesEnabled: settings.rulesEnabled,
      autoClassify: options?.autoClassify ?? settings.autoClassify,
      confidenceThreshold: options?.confidenceThreshold ?? settings.confidenceThreshold,
      windowSilenceMs: settings.windowSilenceMs,
      windowChars: settings.windowChars,
      transcriptClean: settings.transcriptClean,
      transcriptPolish: settings.transcriptPolish,
      hotwordsEnabled: settings.hotwordsEnabled,
      hotwords: settings.hotwords,
      punctuationEnabled: settings.punctuationEnabled,
      mode: settings.mode,
      provider: settings.provider,
      model: settings.model,
      baseUrl: settings.baseUrl,
      apiKeySet: settings.apiKeySet,
      uiLanguage: options?.uiLanguage ?? 'auto',
      displayTimezone: options?.displayTimezone ?? 'system',
      retainAudio: options?.retainAudio ?? 'wav',
      uploadChunkSeconds: options?.uploadChunkSeconds ?? 60,
      streamingEnabled: options?.streamingEnabled ?? false,
      speakerEnabled: options?.speakerEnabled ?? false,
    }
  }

  /** Fetch classified items in all export formats (md / json / csv). */
  async exportItems(): Promise<{ md: string; json: string; csv: string }> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return { md: '', json: '', csv: '' }
    // Explicit arity (see load()): every descriptor parameter must be passed.
    return unwrap(await voiceNotes.exportNotes(undefined, undefined))
  }

  /** Back up the database file; returns the backup path. */
  async backupDb(): Promise<string> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return ''
    return unwrap(await voiceNotes.backup())
  }

  /** Delete ALL data (recordings, segments, items, orgs). The UI must confirm. */
  async clearAllData(): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.deleteAllData())
    await this.load()
  }

  /** Full-text search across segments and item titles on the host. */
  async searchNotes(query: string): Promise<{ segments: SegmentRow[]; items: ItemRow[] }> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return { segments: [], items: [] }
    // 显式传参:网关 arity 硬闸要求描述符参数全部实参化;组织过滤与列表同源。
    const orgId = this.state.getSnapshot().selectedOrgId
    return unwrap(await voiceNotes.searchNotes(query, orgId))
  }

  /** Merge one import progress event into the task card. */
  applyImportEvent(event: Extract<VoiceNotesEvent, { type: 'import' }>): void {
    const terminal = event.phase === 'done' || event.phase === 'cancelled' || event.phase === 'failed'
    const imports = this.state.getSnapshot().imports.map(task =>
      task.recordingId === event.recordingId
        ? {
          ...task,
          phase: event.phase,
          processedMs: event.processedMs,
          totalMs: event.totalMs,
          percent: event.percent,
          // M2: every terminal phase closes the task so the queue never
          // re-picks a finished import.
          ...(terminal ? { finished: true } : {}),
          ...(event.phase === 'failed' && event.message !== undefined ? { error: event.message } : {}),
        }
        : task,
    )
    this.patch({ imports })
    if (event.phase === 'done') {
      // M1: done toast 句数/待办 X from the refreshed store.
      void this.load().then(() => {
        const snapshot = this.state.getSnapshot()
        const row = snapshot.recordings.find(candidate => candidate.id === event.recordingId)
        const todos = snapshot.items.filter(item => item.category === 'todo').length
        this.patch({ importDone: { sentences: row?.segment_count ?? 0, todos } })
        this.closeImportFollow(event.recordingId)
      })
      return
    }
    if (terminal) {
      this.closeImportFollow(event.recordingId)
      return
    }
    // A finished file unblocks the next queued one; re-run the queue.
    const head = imports.find(task => !task.finished)
    if (head !== undefined && !this.uploading) void this.runQueuedUpload(head)
  }

  /** Queue File objects chosen in the dialog / dropzone (order preserved). */
  enqueueImports(files: File[]): void {
    const baseIndex = this.state.getSnapshot().imports.reduce((max, task) => Math.max(max, task.queueIndex + 1), 0)
    files.forEach((file, offset) => { this.registerQueuedFile(baseIndex + offset, file) })
    this.enqueueImportMeta(files.map(file => ({
      name: file.name, size: file.size, mime: file.type === '' ? 'audio/*' : file.type,
    })))
  }

  /** Queue metadata entries (the actual File objects ride the side registry). */
  private enqueueImportMeta(files: Array<{ name: string; size: number; mime: string; durationMs?: number | undefined }>): void {
    const imports = this.state.getSnapshot().imports
    let nextId = imports.reduce((max, task) => Math.max(max, task.queueIndex + 1), 0)
    const tasks = files.map(file => ({
      queueIndex: nextId++,
      recordingId: 0,
      name: file.name,
      size: file.size,
      mime: file.mime,
      ...(file.durationMs === undefined ? {} : { durationMs: file.durationMs }),
      passThrough: /.wav$/i.test(file.name),
      phase: 'queued' as const,
      processedMs: 0,
      totalMs: file.durationMs ?? 0,
      percent: 0,
      finished: false,
      ...(undefined as unknown as { error?: string }),
    }))
    this.patch({ imports: [...imports, ...tasks] })
    const head = this.state.getSnapshot().imports.find(task => !task.finished)
    if (head !== undefined) void this.runQueuedUpload(head)
  }

  /** Upload one queued file: create → decode/chunk → uploadAudio → finalize → start job. */
  private async runQueuedUpload(task: ImportTaskFace): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined || this.uploading) return
    this.uploading = true
    const setTask = (patch: Partial<ImportTaskFace>): void => {
      const imports = this.state.getSnapshot().imports.map(candidate =>
        candidate.queueIndex === task.queueIndex && candidate.name === task.name ? { ...candidate, ...patch } : candidate,
      )
      this.patch({ imports })
    }
    let recordingId: number | undefined
    try {
      const snapshot = this.state.getSnapshot().imports.find(candidate => candidate.queueIndex === task.queueIndex)
      if (snapshot === undefined || snapshot.cancelled === true) return
      setTask({ phase: 'decode', percent: 0 })
      const created = unwrap(await voiceNotes.createImport({
        name: task.name, size: task.size, mime: task.mime,
        ...(task.durationMs === undefined ? {} : { durationMs: task.durationMs }),
      }))
      recordingId = created.recordingId
      setTask({ recordingId })
      this.followImport(created.recordingId)
      // M4: take this task's own file by key — cancel/remove of another task
      // can never mis-assign bytes.
      const file = this.takeQueuedFile(task.queueIndex)
      if (file === undefined) {
        setTask({ phase: 'failed', finished: true, error: 'queued file is gone (cancelled or discarded)' })
        await voiceNotes.cancelImport(created.recordingId)
        return
      }
      const buffer = await file.arrayBuffer()
      // M3: a failed chunk upload aborts the rest — a WAV missing middle
      // chunks keeps total length consistent and would transcribe misaligned.
      // M3: mutable flag written from the upload catch callbacks — the TS
      // narrowing cannot see the mutation, so we use a one-element array.
      const abortState = { aborted: false }
      let uploaded = 0
      let decodedTotal = 0
      const uploads: Array<Promise<void>> = []
      await decodeToChunks(
        buffer,
        task.mime,
        (seq, base64) => {
          if (abortState.aborted) return
          const upload = (async () => {
            const result = unwrap(await voiceNotes.uploadAudio(created.recordingId, seq, base64))
            if (abortState.aborted) return
            uploaded = result.bytesReceived
            setTask({ phase: 'upload', percent: Math.min(99, Math.round((uploaded / Math.max(1, decodedTotal)) * 100)) })
          })()
          uploads.push(upload.catch((error: unknown) => {
            abortState.aborted = true
            const detail = error instanceof Error ? `${error.message} :: ${(error.stack ?? '').slice(0, 300)}` : String(error)
            console.error('[vn-import] upload chunk failed:', detail)
            ;(window as { __VN_IMPORT_ERRS__?: string[] }).__VN_IMPORT_ERRS__ = ((window as { __VN_IMPORT_ERRS__?: string[] }).__VN_IMPORT_ERRS__ ?? []).concat('upload: ' + detail)
            // N4: user-cancelled tasks keep their cancelled status.
            if (this.cancelSignal.has(created.recordingId)) return
            setTask({ phase: 'failed', finished: true, error: messageOf(error) })
          }))
        },
        (percent) => { setTask({ phase: 'decode', percent }) },
        (totalBytes) => { decodedTotal = totalBytes },
      )
      await Promise.all(uploads)
      if (abortState.aborted) {
        // m17/M3: clean the host side; the task card stays failed.
        await voiceNotes.cancelImport(created.recordingId)
        return
      }
      unwrap(await voiceNotes.finalizeAudio(created.recordingId, { sampleRate: 16000, channels: 1, durationMs: task.durationMs ?? 0 }))
      unwrap(await voiceNotes.startTranscription(created.recordingId))
      setTask({ phase: 'transcribe', percent: 0 })
    } catch (error) {
      const detail = error instanceof Error ? `${error.message} :: ${(error.stack ?? '').slice(0, 400)}` : String(error)
      console.error('[vn-import] runQueuedUpload failed:', detail)
      ;(window as { __VN_IMPORT_ERRS__?: string[] }).__VN_IMPORT_ERRS__ = ((window as { __VN_IMPORT_ERRS__?: string[] }).__VN_IMPORT_ERRS__ ?? []).concat('outer: ' + detail)
      setTask({ phase: 'failed', finished: true, error: messageOf(error) })
      if (recordingId !== undefined) await voiceNotes.cancelImport(recordingId).catch(() => undefined)
    } finally {
      this.uploading = false
      // m17: any unfinished, uncancelled task advances (queued ones included).
      const next = this.state.getSnapshot().imports.find(candidate =>
        !candidate.finished && !candidate.cancelled && candidate.queueIndex !== task.queueIndex)
      if (next !== undefined) void this.runQueuedUpload(next)
    }
  }

  /** Set the UI language (volatile via configure). */
  setUiLanguage(lang: 'auto' | 'zh' | 'en'): void {
    this.patch({ uiLanguage: lang })
    void this.saveSettings({ uiLanguage: lang })
  }

  /** Set the display timezone (volatile via configure). */
  setDisplayTimezone(tz: string): void {
    this.patch({ displayTimezone: tz })
    void this.saveSettings({ displayTimezone: tz })
  }

  /** Compute the effective locale: auto → 'zh' (DSH default), or explicit. */
  effectiveLang(): 'zh' | 'en' {
    const lang = this.state.getSnapshot().uiLanguage
    if (lang === 'zh' || lang === 'en') return lang
    return 'zh' // auto fallback (DSH default is zh; the slots t() already handles en)
  }

  /** N5: clear the import-done toast payload after the page renders it. */
  clearImportDone(): void {
    this.patch({ importDone: null })
  }

  /** Clear the streaming-fallback toast payload after the page renders it. */
  clearStreamingNotice(): void {
    this.patch({ streamingNotice: null })
  }

  // ─── M7 组织前端接线 ────────────────────────────────────────────────────────

  /** Refresh the organization mirror (settings management + filter bar). */
  async loadOrgs(): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    try {
      this.patch({ orgs: unwrap(await voiceNotes.orgList()) })
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** Switch the org view (`null` = all organizations). */
  selectOrg(orgId: number | null): void {
    this.patch({ selectedOrgId: orgId })
  }

  /** Create one organization and refresh the mirror. */
  async createOrg(name: string, note?: string): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.orgCreate(name, note))
    await this.loadOrgs()
  }

  /** Update one organization and refresh the mirror. */
  async updateOrg(id: number, patch: { name?: string; note?: string | null }): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.orgUpdate(id, patch))
    await this.loadOrgs()
  }

  /** Delete one organization. @returns the reassigned counts for the confirm toast. */
  async deleteOrg(id: number): Promise<{ recordings: number; items: number }> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return { recordings: 0, items: 0 }
    const counts = unwrap(await voiceNotes.orgDelete(id))
    const snapshot = this.state.getSnapshot()
    if (snapshot.selectedOrgId === id) this.patch({ selectedOrgId: null })
    await Promise.all([this.loadOrgs(), this.load()])
    return counts
  }

  /** Re-assign one recording's organization tag and refresh. */
  async setRecordingOrg(rec: number, orgId: number | null): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.setRecordingOrg(rec, orgId))
    await this.load()
  }

  /** Re-assign a batch of items' organization tag and refresh. */
  async setItemsOrg(ids: number[], orgId: number | null): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    unwrap(await voiceNotes.setItemsOrg(ids, orgId))
    await Promise.all([this.loadOrgs(), this.load()])
  }

  /** Cancel one import by recording id (server decides the phase semantics). */
  async cancelImport(recordingId: number): Promise<void> {
    // N4: signal any in-flight upload to stop before the host call.
    this.cancelSignal.add(recordingId)
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    // M4: drop the keyed file so a later queue advance cannot pick it.
    const task = this.state.getSnapshot().imports.find(candidate => candidate.recordingId === recordingId)
    if (task !== undefined) this.dropQueuedFile(task.queueIndex)
    this.closeImportFollow(recordingId)
    try {
      unwrap(await voiceNotes.cancelImport(recordingId))
      this.patch({
        imports: this.state.getSnapshot().imports.map(task =>
          task.recordingId === recordingId
            ? { ...task, cancelled: true, finished: true, phase: 'cancelled' as const }
            : task),
      })
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** Retry one failed import (server resumes past stored segments). */
  retryImport(recordingId: number): void {
    void (async () => {
      const voiceNotes = voiceNotesOf(this.ctx)
      if (voiceNotes === undefined) return
      try {
        unwrap(await voiceNotes.retryImport(recordingId))
        this.patch({
          imports: this.state.getSnapshot().imports.map(task =>
            task.recordingId === recordingId
              ? { ...task, phase: 'transcribe' as const, finished: false }
              : task),
        })
      } catch (error) {
        this.patch({ error: messageOf(error) })
      }
    })()
  }

  /** Drop one finished/cancelled card from the panel. */
  removeImportCard(queueIndex: number): void {
    // M4: the card's file must go with the card.
    this.dropQueuedFile(queueIndex)
    this.patch({ imports: this.state.getSnapshot().imports.filter(task => task.queueIndex !== queueIndex) })
  }

  setDragOver(active: boolean): void {
    this.patch({ dragOver: active })
  }

  /** File registry keyed by queueIndex so cancel/remove can never mis-assign (M4). */
  private queuedFiles = new Map<number, File>()
  private uploading = false
  /** N4: recording ids the user cancelled — upload callbacks check this. */
  private cancelSignal = new Set<number>()

  private registerQueuedFile(queueIndex: number, file: File): void {
    this.queuedFiles.set(queueIndex, file)
  }

  private takeQueuedFile(queueIndex: number): File | undefined {
    const file = this.queuedFiles.get(queueIndex)
    this.queuedFiles.delete(queueIndex)
    return file
  }

  private dropQueuedFile(queueIndex: number): void {
    this.queuedFiles.delete(queueIndex)
  }

  // M1: open follow streams per imported recording (progress card stays live
  // across page reloads — load() re-follows processing rows).
  private importFollows = new Map<number, { dispose(): Promise<void> }>()

  /** Follow one imported recording's events into applyImportEvent. */
  private followImport(recordingId: number): void {
    if (this.importFollows.has(recordingId)) return
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    const stream = ctxRemoteStream<VoiceNotesEvent>(this.ctx, (signal) => {
      const face = voiceNotesOf(this.ctx)
      if (face === undefined) throw new Error('voice-notes remote is not mounted')
      return face.follow(recordingId, signal)
    }, 'Voice notes import events')
    const observing = (async () => {
      try {
        for await (const item of stream) {
          const event = item.value
          if (event.type === 'import') this.applyImportEvent(event)
          if (event.type === 'segment') this.applySegment(event.segment)
          if (event.type === 'item') this.applyItem(event.item)
          if (event.type === 'classify-failed') this.patch({ classifyNotice: event.reason })
          item.accept()
        }
      } catch { /* the stream ends with the recording or the plugin disposal */ }
    })()
    this.importFollows.set(recordingId, {
      dispose: async () => {
        await stream.dispose()
        await observing.catch(() => undefined)
      },
    })
  }

  private closeImportFollow(recordingId: number): void {
    this.cancelSignal.delete(recordingId)
    const follow = this.importFollows.get(recordingId)
    if (follow !== undefined) {
      this.importFollows.delete(recordingId)
      void follow.dispose()
    }
  }

  /** Export one recording's subtitles and download as a file. */
  async exportRecording(recordingId: number, format: 'srt' | 'vtt' | 'txt', downloadName: string): Promise<void> {
    const voiceNotes = voiceNotesOf(this.ctx)
    if (voiceNotes === undefined) return
    try {
      const text = unwrap(await voiceNotes.exportRecording(recordingId, format))
      const blob = new Blob([text], { type: format === 'txt' ? 'text/plain' : 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = downloadName
      anchor.click()
      setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
    } catch (error) {
      this.patch({ error: messageOf(error) })
    }
  }

  /** Cached composed face; rebuilt only when the inner snapshot reference changes (B3). */
  private faceCache: { snapshot: VoiceNotesState; face: VoiceNotesState & PageMethods } | undefined

  /**
   * The composed page face: current snapshot plus the method set the page
   * calls. use-sync-external-store compares getSnapshot() results by
   * Object.is on every render, so the object is cached against the inner
   * snapshot reference (immer snapshots are stable between writes) and the
   * method identities are cached alongside — a fresh object here would
   * re-render the page in a loop.
   */
  pageFace(): VoiceNotesState & PageMethods {
    const snapshot = this.state.getSnapshot()
    const cached = this.faceCache
    if (cached !== undefined && cached.snapshot === snapshot) return cached.face
    const face: VoiceNotesState & PageMethods = {
      ...snapshot,
      updateItem: (id, patch) => this.updateItem(id, patch),
      classifyNow: recordingId => this.classifyNow(recordingId),
      saveSettings: patch => this.saveSettings(patch),
      testSettings: () => this.testSettings(),
      loadSettings: () => this.loadSettings(),
      enqueueImports: (files) => { this.enqueueImports(files) },
      setDragOver: (active) => { this.setDragOver(active) },
      cancelImport: (recordingId) => { void this.cancelImport(recordingId) },
      retryImport: (recordingId) => {  this.retryImport(recordingId) },
      removeImportCard: (queueIndex) => {  this.removeImportCard(queueIndex) },
      exportRecording: (recordingId, format, downloadName) => this.exportRecording(recordingId, format, downloadName),
    }
    this.faceCache = { snapshot, face }
    return face
  }

  /** Release every capture and stream this store owns. */
  async dispose(): Promise<void> {
    // N3: close import follow streams before releasing captures.
    for (const [recordingId, follow] of this.importFollows) {
      this.importFollows.delete(recordingId)
      await follow.dispose().catch(() => undefined)
    }
    // m18: flush the running session BEFORE dropping the reference so the
    // trailing utterance/upload still lands.
    const notes = this.notes
    if (notes !== undefined) await notes.uploader?.flush().catch(() => undefined)
    this.notes = undefined
    this.liveClock = null
    const dictation = this.dictation
    this.dictation = undefined
    const jobs: Array<Promise<unknown>> = []
    if (notes !== undefined) {
      jobs.push(
        (notes.uploader?.flush() ?? Promise.resolve()).catch(() => undefined),
        notes.recording.dispose().catch(() => undefined),
        notes.follow.dispose().catch(() => undefined),
      )
    }
    if (dictation !== undefined) {
      dictation.splitter.finish()
      jobs.push(dictation.recording.dispose().catch(() => undefined))
    }
    await Promise.all(jobs)
  }
}

/** One reconnector-shaped Remote stream handle (the gateway's $stream contract). */
type RemoteStream<T> = AsyncIterable<{ value: T; accept(): void }> & { dispose(): Promise<void> }

/**
 * Open one reconnecting Remote stream with the gateway's carrier semantics;
 * failures surface through the iteration the caller already wraps in try/catch.
 */
function ctxRemoteStream<T>(
  ctx: Context,
  open: (signal: AbortSignal) => AsyncIterable<T>,
  name: string,
): RemoteStream<T> {
  return ctx.remote.$stream<T>({
    name,
    open,
    ended: () => new RemoteStreamCarrierError(`${name} stream ended`),
    carrierFailed: () => {},
  }) as RemoteStream<T>
}

/** Human message from an unknown failure. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
