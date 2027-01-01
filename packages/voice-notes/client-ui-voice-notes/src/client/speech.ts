/**
 * Local structural faces of the Remote namespaces this plugin consumes. The
 * experimental speech suite's modules are not importable from a release
 * package, so the wire faces are typed here and read through `ctx.remote` at
 * runtime; the generated voice-notes projection mounts the `voiceNotes`
 * namespace once the package joins the host aggregate.
 * @module voice-notes-client/speech
 */

import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import type { ItemPatch, ItemRow, RecordingRow, SegmentRow, SessionOptions, VoiceNotesEvent, VoiceSearchResult } from 'dsh-voice-notes'

/** One recognizer entry of the speech readiness catalog. */
export interface SpeechProviderLike {
  readonly id: string
  readonly preparation: { readonly phase: 'cancelled' | 'ready' | 'unprepared' | 'standby' | 'waking' | 'downloading' | 'checking' | 'loading' | 'cancelling' }
}

/** Readiness catalog snapshot served by the experimental speech Remote. */
export interface SpeechCatalogLike {
  readonly providers: readonly SpeechProviderLike[]
  readonly selection: { readonly providerId?: string }
}

/** M7: one organization row mirrored with its per-org counts. */
export interface OrgRowFace {
  id: number
  name: string
  note: string | null
  created_at: string
  recordings: number
  items: number
}

/** Structural face of `ctx.remote.speech` (readiness, preparation, transcription). */
export interface SpeechRemoteFace {
  catalog(): Promise<RemoteResult<SpeechCatalogLike>>
  follow(signal?: AbortSignal): RemoteStreamHandle<SpeechCatalogLike, never>
  configure(patch: { defaultProvider?: string; language?: string }): Promise<RemoteResult<void>>
  prepare(providerId: string, options?: unknown): Promise<RemoteResult<void>>
  cancelPreparation(providerId: string): Promise<RemoteResult<void>>
  transcribe(
    request: { readonly audioBase64: string; readonly providerId?: string; readonly language?: string },
    signal?: AbortSignal,
  ): Promise<RemoteResult<{ readonly text: string }>>
}

/** One client-side mirror row of `categories` (v3 自定义类别). */
export interface CategoryRowFace {
  key: string
  label: string
  label_en: string | null
  description: string | null
  tone: string | null
  builtin: 0 | 1
  created_at: string
}

/** Init payload for creating one custom category. */
export interface CategoryInitFace {
  key: string
  label: string
  label_en?: string | null
  description?: string | null
  tone?: string | null
}

/** Patch payload for updating one custom category. */
export interface CategoryPatchFace {
  label?: string
  label_en?: string | null
  description?: string | null
  tone?: string | null
}

/** Structural face of `ctx.remote.voiceNotes` (live sessions, queries, classification). */
export interface VoiceNotesRemoteFace {
  start(mode: 'notes' | 'dictation', sessionId?: string): Promise<RemoteResult<{ recordingId: number }>>
  pause(rec: number): Promise<RemoteResult<void>>
  resume(rec: number): Promise<RemoteResult<void>>
  stop(rec: number): Promise<RemoteResult<{ recordingId: number; durationMs: number; segmentCount: number; charCount: number }>>
  transcribe(
    rec: number, seq: number, wavBase64: string, startMs: number, endMs: number, peakDb: number | null,
    signal?: AbortSignal,
  ): Promise<RemoteResult<SegmentRow>>
  uploadAudio(rec: number, seq: number, pcmBase64: string): Promise<RemoteResult<{ bytesReceived: number }>>
  finalizeAudio(rec: number, meta: { sampleRate: number; channels: number; durationMs: number }): Promise<RemoteResult<{
    recordingId: number
    audioPath: string | null
    audioBytes: number | null
    durationMs: number
  }>>
  audioUrl(rec: number): Promise<RemoteResult<string | null>>
  sessionOptions(): Promise<RemoteResult<SessionOptions & { autoClassify: boolean; confidenceThreshold: number; uiLanguage: 'auto' | 'zh' | 'en'; displayTimezone: string; streamingEnabled: boolean; speakerEnabled: boolean; transcriptClean: boolean; transcriptPolish: boolean; hotwordsEnabled: boolean; hotwords: string; punctuationEnabled: boolean }>>
  follow(rec: number, signal?: AbortSignal): RemoteStreamHandle<VoiceNotesEvent, never>
  listRecordings(from?: string, to?: string): Promise<RemoteResult<RecordingRow[]>>
  listSegments(rec: number): Promise<RemoteResult<SegmentRow[]>>
  searchNotes(query: string, orgId?: number | null): Promise<RemoteResult<VoiceSearchResult>>
  /** Phase-4 host splitting stream: raw PCM pushes, host-side VAD. */
  pushPcm?(rec: number, seq: number, pcmBase64: string): Promise<RemoteResult<{ bytesReceived: number; emitted: number }>>
  categoryList(): Promise<RemoteResult<CategoryRowFace[]>>
  categoryCreate(init: CategoryInitFace): Promise<RemoteResult<void>>
  categoryUpdate(key: string, patch: CategoryPatchFace): Promise<RemoteResult<void>>
  categoryDelete(key: string): Promise<RemoteResult<{ reassigned: number }>>
  /** M7 组织前端接线: the six organization methods (host face already in place). */
  orgList(): Promise<RemoteResult<OrgRowFace[]>>
  orgCreate(name: string, note?: string): Promise<RemoteResult<{ id: number }>>
  orgUpdate(id: number, patch: { name?: string; note?: string | null }): Promise<RemoteResult<void>>
  orgDelete(id: number): Promise<RemoteResult<{ recordings: number; items: number }>>
  setRecordingOrg(rec: number, orgId: number | null): Promise<RemoteResult<void>>
  setItemsOrg(ids: number[], orgId: number | null): Promise<RemoteResult<void>>
  takeRecoveryNotice(): Promise<RemoteResult<number[]>>
  classify(rec: number, ids?: number[]): Promise<RemoteResult<ItemRow[]>>
  classifySettings(): Promise<RemoteResult<{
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
  }>>
  configure(patch: {
    autoClassify?: boolean
    confidenceThreshold?: number
    windowSilenceMs?: number
    windowChars?: number
    classifyRules?: boolean
    transcriptClean?: boolean
    transcriptPolish?: boolean
    punctuationEnabled?: boolean
    hotwordsEnabled?: boolean
    hotwords?: string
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
  }): Promise<RemoteResult<void>>
  testClassifyConnection(): Promise<RemoteResult<{ ok: boolean; ms?: number; message: string }>>
  /** Phase-6: streaming engine status + on-demand prepare. */
  streamingStatus(): Promise<RemoteResult<{
    enabled: boolean
    ready: boolean
    preparing: boolean
    modelId: string
    speakerReady: boolean
    download: { resource: string; completedBytes: number; totalBytes: number; percent: number } | null
    error: string | null
  }>>
  streamingPrepare(): Promise<RemoteResult<boolean>>
  exportNotes(orgId?: number, category?: string): Promise<RemoteResult<{ md: string; json: string; csv: string }>>
  backup(): Promise<RemoteResult<string>>
  deleteAllData(): Promise<RemoteResult<void>>
  deleteRecording(rec: number): Promise<RemoteResult<void>>
  listItems(rec?: number): Promise<RemoteResult<ItemRow[]>>
  getItem(id: number): Promise<RemoteResult<ItemRow | undefined>>
  updateItem(id: number, patch: ItemPatch): Promise<RemoteResult<ItemRow | undefined>>
  reviewMerge(rec: number): Promise<RemoteResult<{ applied: number; merges: number; retitles: number }>>
  rollbackMerge(rec: number): Promise<RemoteResult<number>>
  deleteItem(id: number): Promise<RemoteResult<void>>
  /** Row-level segment delete; the host cascades item references and rollups. */
  deleteSegment(rec: number, seq: number): Promise<RemoteResult<{ cascadedItemIds: number[] }>>
  createImport(meta: { name: string; size: number; durationMs?: number; mime?: string }): Promise<RemoteResult<{ recordingId: number }>>
  startTranscription(rec: number): Promise<RemoteResult<void>>
  cancelImport(rec: number): Promise<RemoteResult<void>>
  retryImport(rec: number): Promise<RemoteResult<void>>
  exportRecording(rec: number, format: 'srt' | 'vtt' | 'txt'): Promise<RemoteResult<string>>
}

/** Namespaces are plain properties on the mounted remote service. */
type RemoteNamespaceHost = { readonly [namespace: string]: unknown }

/** Read the speech namespace; absent before the speech plugin mounts. */
export function speechOf(ctx: { readonly remote?: unknown }): SpeechRemoteFace | undefined {
  const namespaces = (ctx.remote ?? {}) as RemoteNamespaceHost
  return namespaces['speech'] as SpeechRemoteFace | undefined
}

/** Read the voice notes namespace; absent until the generated projection mounts. */
export function voiceNotesOf(ctx: { readonly remote?: unknown }): VoiceNotesRemoteFace | undefined {
  const namespaces = (ctx.remote ?? {}) as RemoteNamespaceHost
  return namespaces['voiceNotes'] as VoiceNotesRemoteFace | undefined
}

/** Unwrap one direct Remote result; the envelope carries the failure. */
export function unwrap<T>(result: RemoteResult<T>): T {
  if (result.ok) return result.value
  throw result.error
}
