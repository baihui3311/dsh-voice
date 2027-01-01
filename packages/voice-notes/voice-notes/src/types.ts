/** Row and parameter types for the voice notes store. Runtime code: the builtin category key list only. */

/** One row of `orgs`, with columns named as stored. */
export interface OrgRow {
  id: number
  name: string
  note: string | null
  created_at: string
}

/** One row of `categories` (v3): builtin four plus user-defined buckets. */
export interface CategoryRow {
  key: string
  label: string
  label_en: string | null
  description: string | null
  tone: string | null
  builtin: 0 | 1
  created_at: string
}

/** Init values for a new `categories` row; builtin keys are reserved. */
export interface CategoryInit {
  key: string
  label: string
  label_en?: string | null
  description?: string | null
  tone?: string | null
}

/** Columns of `categories` a patch may write (builtin rows are immutable). */
export interface CategoryPatch {
  label?: string
  label_en?: string | null
  description?: string | null
  tone?: string | null
}

/** Lifecycle of one recording session. */
export type RecordingStatus = 'recording' | 'paused' | 'processing' | 'done' | 'failed'

/** Which capture path produced the recording. */
export type RecordingMode = 'notes' | 'dictation'

/** Audio origin: live microphone capture or an imported file. */
export type RecordingSource = 'live' | 'import'

/** Classification bucket for one item. From v3 any `categories.key` qualifies; the builtin four stay the defaults. */
export type ItemCategory = string

/** The four builtin category keys every database seeds. */
export const BUILTIN_ITEM_CATEGORIES = ['todo', 'project', 'report', 'other'] as const
export type BuiltinCategory = (typeof BUILTIN_ITEM_CATEGORIES)[number]

/** Human confirmation state of one item. */
export type ItemStatus = 'auto' | 'confirmed' | 'edited' | 'dismissed'

/** Item priority, when the classification (or user) assigns one. */
export type ItemPriority = 'high' | 'medium' | 'low'

/** How an item came into existence. */
export type ItemSource = 'rule' | 'llm' | 'manual'

/** One row of `recordings`, with columns named as stored. */
export interface RecordingRow {
  id: number
  title: string
  session_id: string | null
  mode: RecordingMode
  source: RecordingSource
  started_at: string
  ended_at: string | null
  duration_ms: number
  audio_path: string | null
  audio_bytes: number | null
  original_name: string | null
  original_path: string | null
  mime: string | null
  org_id: number | null
  status: RecordingStatus
  fail_reason: string | null
  segment_count: number
  char_count: number
  peak_db: number | null
  asr_provider: string
  created_at: string
}

/** Columns of `recordings` a patch may write; `undefined` keys are skipped. */
export interface RecordingPatch {
  title?: string
  status?: RecordingStatus
  ended_at?: string | null
  duration_ms?: number
  audio_path?: string | null
  audio_bytes?: number | null
  original_name?: string | null
  original_path?: string | null
  mime?: string | null
  fail_reason?: string | null
  segment_count?: number
  char_count?: number
  peak_db?: number | null
  org_id?: number | null
}

/** Init values for a new `recordings` row; timestamps default to now. */
export interface RecordingInit {
  mode: RecordingMode
  asr_provider: string
  title?: string
  session_id?: string | null
  source?: RecordingSource
  started_at?: string
  created_at?: string
  /** Overrides the default `recording` status (import creates rows as `processing`). */
  status?: RecordingStatus
  /** Organization tag; omission inherits from the recording (or stays null). */
  org_id?: number | null
  /** Import source file name (the source badge / export file name). */
  original_name?: string | null
  /** Import workspace absolute path (importWav direct import; never deleted). */
  original_path?: string | null
  /** Import source MIME type. */
  mime?: string | null
}

/** Filter accepted by {@link listRecordings}; timestamps are inclusive ISO strings. */
export interface RecordingFilter {
  from?: string
  to?: string
  status?: RecordingStatus
  source?: RecordingSource
  mode?: RecordingMode
  org_id?: number
  limit?: number
  offset?: number
}

/** One row of `segments`, with columns named as stored. */
export interface SegmentRow {
  id: number
  recording_id: number
  seq: number
  start_ms: number
  end_ms: number
  text: string
  peak_db: number | null
  inference_ms: number | null
  classified: 0 | 1
  /** 1-based session-scoped diarization label; `null` when disabled/unassigned. */
  speaker: number | null
  /** LLM-polished display text; `null` when polishing is off or not yet run. */
  polished: string | null
  created_at: string
}

/** Init values for a new `segments` row; `created_at` defaults to now. */
export interface SegmentInit {
  recording_id: number
  seq: number
  start_ms: number
  end_ms: number
  text: string
  peak_db?: number | null
  inference_ms?: number | null
  speaker?: number | null
  created_at?: string
}

/** One row of `items`, with columns named as stored. */
export interface ItemRow {
  id: number
  recording_id: number | null
  segment_ids: string
  category: ItemCategory
  title: string
  detail: string | null
  confidence: number
  status: ItemStatus
  due_date: string | null
  priority: ItemPriority | null
  source: ItemSource
  created_at: string
  updated_at: string | null
  org_id: number | null
}

/** Init values for a new `items` row; timestamps default to now. */
export interface ItemInit {
  recording_id?: number | null
  segment_ids: readonly number[]
  category: ItemCategory
  title: string
  detail?: string | null
  confidence: number
  status?: ItemStatus
  due_date?: string | null
  priority?: ItemPriority | null
  source?: ItemSource
  created_at?: string
  org_id?: number | null
}

/** Columns of `items` a patch may write; `undefined` keys are skipped. */
export interface ItemPatch {
  category?: ItemCategory
  status?: ItemStatus
  title?: string
  detail?: string | null
  confidence?: number
  due_date?: string | null
  priority?: ItemPriority | null
  org_id?: number | null
  updated_at?: string | null
}

/** Filter accepted by item listing; timestamps bound `created_at`. */
export interface ItemFilter {
  category?: ItemCategory
  status?: ItemStatus
  recording_id?: number
  org_id?: number
  from?: string
  to?: string
  limit?: number
  offset?: number
}

/** Filter accepted by search; timestamps bound the recording's `started_at`. */
export interface SearchFilter {
  org_id?: number
  from?: string
  to?: string
  category?: ItemCategory
  source?: RecordingSource
  limit?: number
}

/** Result of one search: matching segments plus items whose title matches. */
export interface VoiceSearchResult {
  segments: SegmentRow[]
  items: ItemRow[]
}

// ─── Remote wire types (camelCase per the functional design §8) ──────────────

/** Rollup returned by `stop(rec)` after the audio is finalized. */
export interface RecordingSummary {
  recordingId: number
  status: RecordingStatus
  durationMs: number
  audioBytes: number | null
  segmentCount: number
  charCount: number
}

/** Retained-audio facts returned by `finalizeAudio(rec, meta)`. */
export interface AudioInfo {
  recordingId: number
  audioPath: string | null
  audioBytes: number | null
  durationMs: number
}

/** Sampling facts the client states once when finishing an audio stream. */
export interface AudioMeta {
  sampleRate: number
  channels: number
  durationMs: number
}

/** Live-session options the client mirrors before its first capture. */
export interface SessionOptions {
  /** Client audio upload cadence, in seconds. */
  uploadChunkSeconds: number
  /** Frame level counted as voiced, in dBFS. */
  speechThresholdDb: number
  /** Silence that closes an utterance, in milliseconds. */
  endSilenceMs: number
  /** Whether audio is retained at all (`wav`) or transcription-only (`none`). */
  retainAudio: 'wav' | 'none'
  /** Where utterances are split: the host rolling VAD or the browser splitter. */
  splitWhere: 'host' | 'client'
}

/** One push event on the per-recording follow stream (classification events included). */
export type VoiceNotesEvent =
  | { type: 'segment'; recordingId: number; segment: SegmentRow }
  | { type: 'status'; recordingId: number; status: RecordingStatus; summary?: RecordingSummary }
  | { type: 'stats'; recordingId: number; segmentCount: number; charCount: number; durationMs: number }
  | { type: 'item'; recordingId: number; item: ItemRow }
  | { type: 'classify-failed'; recordingId: number; reason: string }
  /** Host-split utterance submitted for transcription (识别中 placeholder anchor). */
  | { type: 'utterance'; recordingId: number; seq: number; startMs: number; endMs: number }
  /**
   * Phase-6 真流式: in-flight partial text for the upcoming utterance (the
   * client renders it as the italic 「识别中」 row; the matching `segment`
   * event replaces it).
   */
  | { type: 'partial'; recordingId: number; seq: number; text: string }
  /** Streaming fell back to the utterance path (reason drives the client toast). */
  | { type: 'streaming-fallback'; recordingId: number; reason: 'disabled' | 'unavailable' | 'error'; message?: string }
  /** Model-management progress (published on the follow(0) global channel). */
  | {
    type: 'model'
    recordingId: number
    phase: 'preparing' | 'downloading' | 'ready' | 'error'
    resource: string
    completedBytes?: number
    totalBytes?: number
    percent?: number
    message?: string
  }
  | {
    type: 'import'
    recordingId: number
    phase: 'split' | 'transcribe' | 'classify' | 'done' | 'failed' | 'cancelled'
    processedMs: number
    totalMs: number
    percent: number
    message?: string
  }

/** Export format for exportNotes. */
export type ExportFormat = 'md' | 'json' | 'csv'

/** Patch accepted by `configure` (classification group plus window knobs); absent keys are unchanged. */
export interface ClassifyConfigPatch {
  autoClassify?: boolean
  classifyRules?: boolean
  /** Preferred microphone device id (empty follows the system default). */
  deviceId?: string
  confidenceThreshold?: number
  windowSilenceMs?: number
  windowChars?: number
  /** UI language for host-rendered notices (`auto` follows the shell). */
  uiLanguage?: 'auto' | 'zh' | 'en'
  /** Display timezone for host-rendered timestamps (`system` = runtime local). */
  displayTimezone?: string
  /** Phase-6 真流式 switch + model variant (persisted through the profile entry). */
  streaming?: {
    enabled?: boolean
    model?: string
  }
  /** Phase-6 说话人分离 switch + cosine threshold. */
  speaker?: {
    enabled?: boolean
    threshold?: number
  }
  classifyModel?: {
    mode?: 'dsh' | 'custom'
    provider?: string | null
    model?: string | null
    baseUrl?: string | null
    apiKey?: string | null
  }
  /** 设置存储字段(DB settings 表);组字段以整对象深合并。 */
  retainAudio?: 'wav' | 'none'
  uploadChunkSeconds?: number
  persistDictation?: boolean
  retainDays?: number
  splitWhere?: 'host' | 'client'
  speechThresholdDb?: number
  endSilenceMs?: number
  import?: {
    maxFileMb?: number
    maxDurationHours?: number
    autoClassify?: boolean
  }
}

/** Streaming status wire shape (mirrors the streaming package's face). */
export interface StreamingStatusWire {
  enabled: boolean
  ready: boolean
  preparing: boolean
  modelId: string
  speakerReady: boolean
  download: { resource: string; completedBytes: number; totalBytes: number; percent: number } | null
  error: string | null
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The composition provides no `speechToText` service, so transcription cannot run. */
    'voice-notes/speech-unavailable': Record<string, never>
    /** The utterance audio failed canonical WAV validation or the size bound. */
    'voice-notes/invalid-audio': { readonly reason: string }
    /** The referenced recording has no live capture in this process. */
    'voice-notes/no-live-capture': { readonly recordingId: number }
    /** The uploaded audio chunk exceeded the configured bound. */
    'voice-notes/upload-too-large': { readonly limitBytes: number }
    /** Host splitting is disabled (splitWhere = client) for this session. */
    'voice-notes/host-split-disabled': Record<string, never>
    /** The finalized import exceeded the configured size or duration caps. */
    'voice-notes/import-limits': Record<string, never>
    /** Deletion was refused because the recording is live or importing. */
    'voice-notes/recording-active': { readonly recordingId: number }
  }
}
