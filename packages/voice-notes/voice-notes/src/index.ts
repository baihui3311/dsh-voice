/**
 * dsh-voice-notes host plugin entry — phase scope: the plugin shell plus the
 * `voiceStore` storage foundation. Later phases mount the session runtime,
 * classification, Remote controller, model tools, import jobs, and the audio
 * HTTP endpoint on the same shell.
 * @module dsh-voice-notes
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { DEFAULT_VOICE_DB_PATH, VoiceStore } from './store.ts'
import VoiceNotesController from './remote.ts'

export { VOICE_NOTES_SCHEMA_VERSION, VOICE_NOTES_APPLICATION_ID, BUILTIN_CATEGORY_ROWS } from './schema.ts'
export { DEFAULT_VOICE_DB_PATH, VoiceStore, openVoiceNotesDatabase, type VoiceStoreConfig } from './store.ts'
export { AUDIO_PREFIX_PATH, registerAudioRoutes } from './audio/http.ts'
export { renderSubtitles, srtTimestamp, vttTimestamp, txtTimestamp, toSrt, toVtt, toTxt, type SubtitleFormat } from './audio/subtitles.ts'
export { MESSAGES, msg, type MsgKey, type MsgParams } from './messages.ts'
export { encodeUtteranceWav, ImportManager, type ImportJobDeps, type ImportEventSink, type JobsRegistryFace } from './import.ts'
export { BUILTIN_ITEM_CATEGORIES } from './types.ts'
export { LiveStreamSplitter, PCM_BYTES_PER_MS, type LiveUtterance, type LiveStreamSplitterOptions } from './audio/live-split.ts'
export type { VoiceNotesControllerConfig } from './remote.ts'
export { VoiceNotesController } from './remote.ts'
export { ruleClassify, type RuleHit, type RuleOptions } from './classify/rules.ts'
export { CLASSIFY_SYSTEM_PROMPT, classifySystemPrompt, classifyUserPrompt, type PromptCategory } from './classify/prompt.ts'
export {
  CATEGORIES, ClassifiedSchema, buildClassifiedSchema, classifyDetailIssues, extractJsonObject,
  normalizeClassified, parseClassified,
  type Classified, type ClassifiedCategory, type ClassifiedItemInit, type ClassifyParseFailure, type PRIORITIES,
} from './classify/schema.ts'
export {
  chatRequestBody, classifyText, normalizeBaseUrl, probeCustomConnection, resolveDshTarget,
  type ChatCompletion, type ClassifyLlmDeps, type ClassifyLlmFailure, type ClassifyModelSettings, type ClassifyOutcome,
  type ModelSelectionLike, type StreamText,
} from './classify/llm.ts'
export { toolSearch, toolList, toolUpdate, makeImportWavTool, type SearchToolParams, type ListToolParams, type UpdateToolParams, type ImportWavParams, type ImportWavResult } from './tools.ts'
export { SpeakerTracker, DEFAULT_SPEAKER_THRESHOLD } from './speaker-tracker.ts'
export type { StreamingStatusWire } from './types.ts'
export { ClassifyRuntime, type ClassifyEventSink, type ClassifyRuntimeConfig, type ClassifyRuntimeDeps } from './classify/runtime.ts'
export { DEFAULT_END_SILENCE_MS, DEFAULT_FRAME_MS, DEFAULT_MIN_SPEECH_MS, DEFAULT_SAMPLE_RATE, DEFAULT_SPEECH_THRESHOLD_DB, splitUtterances, type Utterance, type UtteranceSplitterOptions } from './audio/split.ts'
export {
  CANONICAL_BITS_PER_SAMPLE, CANONICAL_CHANNELS, CANONICAL_SAMPLE_RATE, PCM_WAV_HEADER_SIZE,
  StreamingWavWriter, parsePcmWavHeader, placeholderWavHeader, repairPcmWavHeader,
  validateCanonicalPcmWav, type PcmWavHeader,
} from './audio/wav.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Authoritative voice notes database (recordings / segments / items / FTS5). */
    voiceStore: VoiceStore
    /** Voice notes Remote controller (the `voiceNotes` wire namespace). */
    voiceNotesController: VoiceNotesController
  }
}/** Stable Cordis plugin name. */
export const name = 'voice-notes'

/** Required services. The agent surface (tools/commands/approval) is declared
 * at the ENTRY level: the composition loader gates the whole plugin on them
 * and its intercept table lets the child fibers resolve the same services —
 * a child-only declaration pend silently where the startup audit cannot see
 * it (nested fibers are not in `loader.entries()`). */
export const inject: readonly string[] = ['tools', 'commands', 'approval']

/** Classification model source for the AI tier. Volatile fields live-update through `configure`. */
export interface ClassifyModelConfig {
  /** `dsh` routes through `ctx.llm`; `custom` calls an OpenAI-compatible endpoint. */
  readonly mode?: Volatile<'dsh' | 'custom'>
  /** DSH mode: provider id; unset follows the agent default model. */
  readonly provider?: Volatile<string | null>
  /** Model id for either mode; unset follows the agent default. */
  readonly model?: Volatile<string | null>
  /** Custom mode: OpenAI-compatible `chat/completions` base URL. */
  readonly baseUrl?: Volatile<string | null>
  /** Custom mode: bearer key; a secret — the settings card shows only 是否已配置. */
  readonly apiKey?: Volatile<string | null>
}

/** Read a volatile-or-plain config value (Loader mounts references; tests pass plain values). */
export function readConfigValue<T>(value: T | Volatile<T>): T {
  return typeof (value as Volatile<T> | undefined)?.get === 'function'
    ? ((value as Volatile<T>).get() as unknown as T)
    : (value as T)
}

/** Import job limits (a later phase). */
export interface ImportConfig {
  /** Reject files larger than this size, in megabytes. */
  maxFileMb?: number
  /** Reject files longer than this duration, in hours. */
  maxDurationHours?: number
  /** Classify only after the whole file is transcribed when false. */
  autoClassify?: boolean
  /** Concurrent import jobs; `1` serializes onto the ASR worker queue. */
  maxConcurrentJobs?: number
}

/** Plugin configuration. Fields mirror the bundle row in the design baseline. */
export interface Config {
  /** SQLite database path; `~` expands, and omission resolves under the harness home. */
  path?: string
  /** Directory holding retained WAV files; omission resolves under the harness home. */
  audioDir?: string
  /** `wav` retains streamable audio; `none` transcribes without writing files. */
  retainAudio?: 'wav' | 'none'
  /** Client audio upload cadence, in seconds. */
  uploadChunkSeconds?: number
  /** Dictation persists into the store when true; default dictation only drafts text. */
  persistDictation?: boolean
  /** Days before recordings cascade-delete with their audio; `0` disables expiry. */
  retainDays?: number
  /** Preferred input device id; empty follows the system default. */
  deviceId?: string
  /** Frame level counted as voiced, in dBFS. */
  speechThresholdDb?: number
  /** Silence that closes an utterance, in milliseconds. */
  endSilenceMs?: number
  /** Where utterances split: host rolling VAD (default) or the browser splitter. */
  splitWhere?: 'host' | 'client'
  /** Phase-6 真流式: engine switch + model variant (default off — 句级回退). */
  readonly streaming?: {
    enabled?: Volatile<boolean>
    model?: Volatile<string>
  }
  /** Phase-6 说话人分离: switch + cosine threshold (default off — speaker 恒 NULL). */
  readonly speaker?: {
    enabled?: Volatile<boolean>
    threshold?: Volatile<number>
  }
  /** Run the AI classification tier automatically (live-updatable). */
  readonly autoClassify?: Volatile<boolean>
  /** Confidence below which items await confirmation (live-updatable). */
  readonly confidenceThreshold?: Volatile<number>
  /** Segment silence that flushes the classification window, in milliseconds (live-updatable). */
  readonly windowSilenceMs?: Volatile<number>
  /** Segment characters that flush the classification window (live-updatable). */
  readonly windowChars?: Volatile<number>
  /** Rule pre-classification tier switch. */
  readonly classifyRules?: Volatile<boolean>
  /** Classification model source. */
  readonly classifyModel?: ClassifyModelConfig
  /** Import limits (the dialog pre-checks; the host enforces as backstop). */
  readonly ['import']?: ImportConfig
  /** Host-side user-facing message locale (Remote payloads / fail_reason). */
  readonly locale?: Volatile<'zh' | 'en'>
}

/** Default window silence used when the deployment states none (ms). */
const DEFAULT_WINDOW_SILENCE_MS = 2000
/** Default window character budget used when the deployment states none. */
const DEFAULT_WINDOW_CHARS = 150

/** Schemastery validator for {@link Config}; settings-card editable fields are
 * volatile so the settings pipeline (settings.update → configEditor) accepts
 * them, persists the profile patch, and live-applies the volatile references;
 * storage paths stay ordinary — moving data directories is not a runtime edit. */
export const Config = z.object({
  path: z.string().default(DEFAULT_VOICE_DB_PATH),
  audioDir: z.string().default(dshHomePath('voice-notes', 'audio')),
  retainAudio: z.union(['wav', 'none'] as const).volatile().default('wav'),
  uploadChunkSeconds: z.number().step(1).min(5).max(3600).volatile().default(60),
  persistDictation: z.boolean().volatile().default(false),
  retainDays: z.number().step(1).min(0).max(3650).volatile().default(0),
  deviceId: z.string().volatile().default(''),
  speechThresholdDb: z.number().min(-100).max(0).volatile().default(-45),
  endSilenceMs: z.number().step(1).min(100).max(10_000).volatile().default(800),
  splitWhere: z.union(['host', 'client'] as const).volatile().default('host'),
  transcriptClean: z.boolean().volatile().default(true),
  punctuationEnabled: z.boolean().volatile().default(true),
  calibrationFactor: z.number().min(0.7).max(1).volatile().default(1),
  hotwordsEnabled: z.boolean().volatile().default(false),
  hotwords: z.string().volatile().default(''),
  transcriptPolish: z.boolean().volatile().default(true),
  streaming: z.object({
    enabled: z.boolean().volatile().default(false),
    model: z.string().volatile().default('zipformer-zh-en-int8'),
  }).default({}),
  speaker: z.object({
    enabled: z.boolean().volatile().default(false),
    threshold: z.number().min(0).max(1).volatile().default(0.7),
  }).default({}),
  autoClassify: z.boolean().volatile().default(true),
  confidenceThreshold: z.number().min(0).max(1).volatile().default(0.75),
  windowSilenceMs: z.number().step(1).min(500).max(60_000).volatile().default(DEFAULT_WINDOW_SILENCE_MS),
  windowChars: z.number().step(1).min(20).max(2000).volatile().default(DEFAULT_WINDOW_CHARS),
  classifyRules: z.boolean().volatile().default(true),
  uiLanguage: z.union(['auto', 'zh', 'en'] as const).volatile().default('auto'),
  displayTimezone: z.string().volatile().default('system'),
  locale: z.union(['zh', 'en'] as const).volatile().default('zh'),
  classifyModel: z.object({
    mode: z.union(['dsh', 'custom'] as const).volatile().default('dsh'),
    // Omitted or `null` fields mean "unset": DSH mode follows the agent
    // default; custom mode has no endpoint configured yet.
    provider: z.union([z.string(), z.const(null)]).volatile(),
    model: z.union([z.string(), z.const(null)]).volatile(),
    baseUrl: z.union([z.string(), z.const(null)]).volatile(),
    apiKey: z.union([z.string(), z.const(null)]).volatile().role('secret'),
  }).default({}),
  import: z.object({
    maxFileMb: z.number().step(1).min(1).max(4096).volatile().default(500),
    maxDurationHours: z.number().min(0.1).max(24).volatile().default(4),
    autoClassify: z.boolean().volatile().default(true),
    maxConcurrentJobs: z.number().step(1).min(1).max(4).default(1),
  }).default({}),
})

/**
 * Mount the plugin. Phase scope registers the store, the live Remote
 * controller, and the audio Range endpoint; classification, import jobs,
 * tools, and commands arrive with their implementing phases.
 * @param ctx - plugin context the services register on.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // Startup evidence (composition loaders hide nested pending fibers from the
  // activation audit — the probes name what actually happened).
  console.error('[dsh-voice-notes] main apply entered')
  ctx.plugin(VoiceStore, config)
  // The audio HTTP endpoint mounts from the controller: it declares the
  // voiceStore inject, so the store instance resolves there (cordis rejects
  // undeclared `ctx.voiceStore` access inside the composition loader's apply).
  // The agent surface registers inside the controller constructor — its inject
  // declares tools/commands/approval, because a separately mounted child
  // plugin pend silently in this composition (see agent-wiring.ts).
  ctx.plugin(VoiceNotesController, config)
  // Later-phase placeholders, in dependency order:
  // - voiceNotes runtime service (classification windows, import job source)
  // - classify/{rules,prompt,schema,llm}.ts tier behind config.classifyModel
  // - import.ts background job behind config.import
  // - remote.ts extensions for items/classify and voice_notes_* tools + /voice commands
}
