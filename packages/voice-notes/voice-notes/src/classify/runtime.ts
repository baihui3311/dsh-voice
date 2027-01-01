/**
 * Classification windows and triggers (functional design §6.2): unclassified
 * segments accumulate per recording; silence past `windowSilenceMs` with at
 * least 20 chars, a `windowChars` budget, `stop`, or a manual `classify`
 * flushes the window through the rule tier and then the LLM tier. Confidence
 * below the threshold still lands (`status` stays `auto`); the client reads
 * it as 待确认. LLM unavailability leaves the segments unclassified (待分类)
 * for a later manual pass.
 * @module dsh-voice-notes/classify/runtime
 */

import type { Context } from '@deepseek-ai/cordis'
import type { VoiceStore } from '../store.ts'
import type { ItemRow, SegmentRow } from '../types.ts'
import { ruleClassify } from './rules.ts'
import { SEED_EXAMPLES, type RuleHint } from './prompt.ts'
import { normalizeDueDate } from '../date-normalize.ts'
import { classifyText, type ClassifyLlmDeps, type ClassifyModelSettings } from './llm.ts'

/** Minimum window size the silence trigger admits (functional design §6.2). */
const MIN_WINDOW_CHARS = 20

/** One recording's accumulating window. */
interface Window {
  segments: SegmentRow[]
  chars: number
  /** Ids the window has already sent (a flush in flight saw them). */
  timer: ReturnType<typeof setTimeout> | undefined
}

/** Reads the live (volatile) plugin config slices the windows need. */
export interface ClassifyRuntimeConfig {
  autoClassify(): boolean
  /** 质量轮 C5:自动确认置信度校准系数(0.7~1.0,仅下调;默认 1.0)。 */
  calibrationFactor(): number
  rulesEnabled(): boolean
  confidenceThreshold(): number
  windowSilenceMs(): number
  windowChars(): number
  classifyModel(): ClassifyModelSettings
}

/** Publisher of follow-stream events (the controller's event hub). */
export interface ClassifyEventSink {
  publishItem(recordingId: number, item: ItemRow): void
  publishClassifyFailed(recordingId: number, reason: string): void
}

/** Tunable ports; production wires the real tiers, tests inject doubles. */
export interface ClassifyRuntimeDeps {
  llm?: ClassifyLlmDeps
  /** Overrides the rule tier (tests inject deterministic hits). */
  rules?: typeof ruleClassify
}

/** Per-recording classification state. */
export class ClassifyRuntime {
  private readonly windows = new Map<number, Window>()
  private readonly inflight = new Set<number>()
  /** 质量轮 C2:每会话前窗摘要(最近条目标题 + 上一窗末句),供指代消解。 */
  private readonly lastContexts = new Map<number, { titles: string[]; tail: string }>()

  constructor(
    private readonly ctx: Context,
    private readonly store: VoiceStore,
    private readonly config: ClassifyRuntimeConfig,
    private readonly events: ClassifyEventSink,
    private readonly deps: ClassifyRuntimeDeps = {},
  ) {}

  /** Accumulate one stored segment into its recording's window. */
  feed(recordingId: number, segment: SegmentRow): void {
    if (!this.config.autoClassify()) return
    const window = this.windows.get(recordingId) ?? { segments: [], chars: 0, timer: undefined }
    this.windows.set(recordingId, window)
    window.segments.push(segment)
    window.chars += segment.text.length
    if (window.chars >= this.config.windowChars()) {
      void this.flush(recordingId, 'chars')
      return
    }
    if (window.timer !== undefined) clearTimeout(window.timer)
    window.timer = setTimeout(() => {
      const current = this.windows.get(recordingId)
      if (current === undefined) return
      current.timer = undefined
      if (current.chars >= MIN_WINDOW_CHARS) void this.flush(recordingId, 'silence')
    }, this.config.windowSilenceMs())
  }

  /** Flush on recording stop regardless of size; cancels the silence timer. */
  stopRecording(recordingId: number): void {
    const window = this.windows.get(recordingId)
    if (window?.timer !== undefined) {
      clearTimeout(window.timer)
      window.timer = undefined
    }
    void this.flush(recordingId, 'stop')
  }

  /** Drop every recording's window (plugin disposal). */
  forgetAll(): void {
    for (const [recordingId, window] of this.windows) {
      if (window.timer !== undefined) clearTimeout(window.timer)
      this.windows.delete(recordingId)
    }
  }

  /** Drop one recording's window (deletion paths). */
  forget(recordingId: number): void {
    const window = this.windows.get(recordingId)
    if (window?.timer !== undefined) clearTimeout(window.timer)
    this.windows.delete(recordingId)
  }

  /**
   * Classify now: the given unclassified segment ids, or the whole window.
   * Serializes per recording — a flush during an in-flight one marks the
   * window dirty and returns; the running flush's completion re-runs it.
   * @returns the items this call landed (empty when deferred).
   */
  async flush(recordingId: number, reason: 'silence' | 'chars' | 'stop' | 'manual', segmentIds?: readonly number[]): Promise<ItemRow[]> {
    if (this.inflight.has(recordingId)) {
      void this.store.updateRecording(recordingId, { fail_reason: `classify: deferred (inflight) [${reason}]` }).catch(() => undefined)
      return []
    }
    const window = this.windows.get(recordingId)
    let pending = window?.segments.filter(segment => segmentIds === undefined ? true : segmentIds.includes(segment.id))
      ?? []
    // M5: after a host restart the window is empty but classified=0 segments
    // remain stored — a manual flush falls back to them (一键补分类).
    if (segmentIds === undefined && pending.length === 0) {
      pending = await this.store.listUnclassifiedSegments(recordingId)
    }
    if (pending.length === 0 && segmentIds !== undefined) {
      // 宿主重启后窗口为空:显式 ids 与一键补分类同权,按 id 从库取段。
      const fromDb = await Promise.all(segmentIds.map(id => this.store.getSegment(id)))
      pending = fromDb.filter((segment): segment is SegmentRow => segment !== undefined)
    }
    if (pending.length === 0) {
      // 诊断轮:空批次的真实来源(window 空 vs 无未分类段)落 fail_reason 可读。
      void this.store.updateRecording(recordingId, { fail_reason: `classify: empty batch [${reason}] window=${window !== undefined ? window.segments.length : 'none'} unclassified=${segmentIds === undefined ? (await this.store.listUnclassifiedSegments(recordingId)).length : 'ids-mode'}` }).catch(() => undefined)
      return []
    }
    // N2: the await above opened a race window — another manual flush may
    // have claimed the same batch. Recheck before proceeding.
    if (this.inflight.has(recordingId)) return []
    this.inflight.add(recordingId)
    let landed: ItemRow[] = []
    try {
      landed = await this.runWindow(recordingId, pending)
      return landed
    } finally {
      this.inflight.delete(recordingId)
      // A refill during a SUCCESSFUL run gets its own pass immediately; a
      // failed run (LLM unavailable) keeps the window and waits for the next
      // feed/manual pass — refiring here would spin forever on a dead LLM.
      if (landed.length > 0) {
        const windowAgain = this.windows.get(recordingId)
        if (windowAgain !== undefined && windowAgain.segments.length > 0) {
          void this.flush(recordingId, reason === 'manual' ? 'manual' : 'chars')
        }
      }
    }
  }

  /**
   * Classify an explicit batch now (import autoClassify=false lands all
   * segments first, then classifies once): rule tier → LLM tier, bypassing
   * the windows. Serializes against window flushes per recording.
   */
  async classifyBatch(recordingId: number, segments: readonly SegmentRow[]): Promise<ItemRow[]> {
    if (segments.length === 0) return []
    if (this.inflight.has(recordingId)) return []
    this.inflight.add(recordingId)
    try {
      return await this.runWindow(recordingId, segments)
    } finally {
      this.inflight.delete(recordingId)
    }
  }

  /** Run rule tier → LLM tier over one batch and land items. */
  private async runWindow(recordingId: number, segments: readonly SegmentRow[]): Promise<ItemRow[]> {
    if (segments.length === 0) return []
    const transcript = segments.map(segment => segment.text).join('')
    const landed: ItemRow[] = []
    const rule = this.deps.rules !== undefined
      ? this.deps.rules(transcript, { enabled: this.config.rulesEnabled() })
      : ruleClassify(transcript, { enabled: this.config.rulesEnabled() })

    interface Landing {
      category: string
      title: string
      confidence: number
      detailJson: string
      dueDate: string | null
      priority: 'high' | 'medium' | 'low' | null
      /** D2 口径:LLM conf ≥ AUTO_CONFIRM_CONFIDENCE 自动确认,其余 auto。 */
      status?: 'auto' | 'confirmed'
    }
    const insertAndPublish = async (init: Landing, source: 'rule' | 'llm'): Promise<ItemRow> => {
      const itemId = await this.store.insertItem({
        recording_id: recordingId,
        segment_ids: segments.map(segment => segment.id),
        category: init.category,
        title: init.title,
        detail: init.detailJson,
        confidence: init.confidence,
        priority: init.priority,
        due_date: init.dueDate,
        source,
        status: init.status ?? 'auto',
      })
      const item = await this.store.getItem(itemId)
      const row = item as ItemRow
      landed.push(row)
      return row
    }

    /** 规则初判直落的公共路径(高置信跳过复核 / LLM 失败回退共用)。 */
    const landRule = async (fallback: boolean): Promise<ItemRow[]> => {
      if (rule === null) return landed
      const detail = fallback ? { ...rule.detail, fallback: true } : rule.detail
      const row = await insertAndPublish(
        {
          category: rule.category, title: rule.title, confidence: rule.confidence,
          detailJson: JSON.stringify(detail), dueDate: null, priority: null,
        },
        'rule',
      )
      await this.store.markSegmentsClassified(segments.map(segment => segment.id))
      this.consume(recordingId, segments)
      this.events.publishItem(recordingId, row)
      return landed
    }

    // 质量轮 Phase B:规则命中降级为初判 hint——LLM 必跑产出总结标题与真实
    // 置信度;仅 D2 高置信命中(weight≥0.8 且 confirm 命中 ⇒ confidence≥0.8)
    // 跳过复核直落规则条目。LLM 失败 → 回退规则产物兜底(detail.fallback=true)。
    const RULE_RECHECK_SKIP_CONFIDENCE = 0.8
    const AUTO_CONFIRM_CONFIDENCE = 0.9
    if (rule !== null && rule.confidence >= RULE_RECHECK_SKIP_CONFIDENCE) {
      return await landRule(false)
    }

    try {
      // Phase-4 自定义类别: the live category set gates the LLM enum and its
      // descriptions join the system prompt. Rules cover the builtin four
      // only — a custom category always comes from this LLM tier.
      const categoryRows = await this.store.listCategories()
      const categories = categoryRows.map(row => ({
        key: row.key, label: row.label, description: row.description, builtin: row.builtin === 1,
      }))
      let hint: RuleHint | undefined
      if (rule !== null) {
        hint = { category: rule.category }
        if (typeof rule.detail.matched === 'string') hint.matched = rule.detail.matched
      }
      // 质量轮 C1:内置种子示例 + confirmed 动态采样(每窗 ≤3 条)注入 few-shot。
      const examples = await this.buildExamples(categories)
      // 质量轮 C2:前窗摘要 carry(最近 2 条条目标题(类别) + 上一窗末句 ≤100 字)。
      const context = this.lastContextOf(recordingId)
      // 质量轮 C4:会话基准时间注入 prompt(相对日期按 started_at 推算)。
      const recRow = await this.store.getRecording(recordingId)
      const baseTime = recRow?.started_at ?? new Date().toISOString()
      const outcome = await classifyText(
        this.ctx, this.config.classifyModel(), transcript, this.deps.llm, categories, hint, examples, baseTime,
      )
      // 诊断轮 + C1/C2 取证:LLM 真实出口(成功/降级明细/示例数/上下文长度)。
      void this.store.updateRecording(recordingId, {
        fail_reason: `classify: llm ok src=llm items=${outcome.items.length} degraded=${outcome.degradedIssues.length} examples=${examples.length} ctx=${context.length} titles=${outcome.items.map(entry => entry.title.slice(0, 24)).join(' | ')}`,
      }).catch(() => undefined)
      // C6:循环落地多意图条目(segment_ids 共享本窗全部段 id)。
      const rows: ItemRow[] = []
      for (const init of outcome.items) {
        // D2 口径:LLM 真实置信度 ≥0.9 自动 confirmed(跳过待确认人工复核)。
        const status = init.confidence >= AUTO_CONFIRM_CONFIDENCE ? 'confirmed' : 'auto'
        // 质量轮 C4:due_date 相对表述归一 ISO(基准=会话 started_at);无法解析保留原文。
        const normalizedDue = normalizeDueDate(init.dueDate, baseTime)
        rows.push(await insertAndPublish(
          init.confidence >= AUTO_CONFIRM_CONFIDENCE
            ? { ...init, status, dueDate: normalizedDue.iso ?? init.dueDate }
            : { ...init, dueDate: normalizedDue.iso ?? init.dueDate },
          'llm',
        ))
      }
      await this.store.markSegmentsClassified(segments.map(segment => segment.id))
      this.consume(recordingId, segments)
      // C2:更新前窗摘要(供下一窗指代消解)。
      this.updateContext(recordingId, transcript, rows)
      rows.forEach(row => this.events.publishItem(recordingId, row))
      return landed
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (rule !== null) {
        // LLM 失败 → 回退规则产物兜底(不再静默丢条目);取证通道保留失败原因。
        void this.store.updateRecording(recordingId, { fail_reason: `classify: llm failed, rule fallback landed (${reason})` }).catch(() => undefined)
        return await landRule(true)
      }
      // 待分类: segments stay classified = 0; the manual pass retries them.
      // 结构化取证:宿主日志携带完整错误对象,页面 notice 携带 message(不再静默)。
      const log = (this.ctx as { logger?: { error(...args: unknown[]): void } }).logger
      if (log !== undefined) log.error(`voice-notes: classify failed (recording ${recordingId}): ${reason}`, error)
      // DB 取证通道:fail_reason 让分类失败对宿主外可读(诊断轮)。
      void this.store.updateRecording(recordingId, { fail_reason: `classify: ${reason}` }).catch(() => undefined)
      this.events.publishClassifyFailed(recordingId, reason)
      return landed
    }
  }

  /** Remove consumed segments from the window buffer. */
  private consume(recordingId: number, segments: readonly SegmentRow[]): void {
    const window = this.windows.get(recordingId)
    if (window === undefined) return
    const consumed = new Set(segments.map(segment => segment.id))
    window.segments = window.segments.filter(segment => !consumed.has(segment.id))
    window.chars = window.segments.reduce((sum, segment) => sum + segment.text.length, 0)
  }

  /** 质量轮 C1:few-shot 示例组装——内置种子全量 + confirmed 动态采样(每窗 ≤3 条)。 */
  private async buildExamples(categories: ReadonlyArray<{ key: string }>): Promise<string[]> {
    const lines: string[] = [...SEED_EXAMPLES]
    try {
      const samples = await this.store.listConfirmedSamples()
      const allowed = new Set(categories.map(category => category.key))
      const seen = new Set<string>()
      let count = 0
      for (const sample of samples) {
        if (count >= 3) break
        if (!allowed.has(sample.category) || seen.has(sample.category) || sample.title === '') continue
        seen.add(sample.category)
        lines.push(`输入：（用户历史已确认条目，类别 ${sample.category}）${sample.title} → {"items":[{"category":"${sample.category}","title":"${sample.title}","confidence":0.9}]}`)
        count += 1
      }
    } catch {
      // 采样失败只用内置种子。
    }
    return lines
  }

  /** 质量轮 C2:读前窗摘要(最近 2 条条目标题(类别) + 上一窗末句 ≤100 字)。 */
  private lastContextOf(recordingId: number): string {
    const context = this.lastContexts.get(recordingId)
    if (context === undefined) return ''
    if (context.titles.length === 0 && context.tail === '') return ''
    return `已落条目：${context.titles.join('；')}${context.tail === '' ? '' : `；上一窗末句：${context.tail}`}`
  }

  /** 质量轮 C2:窗口成功落地后更新摘要(供下一窗指代消解)。 */
  private updateContext(recordingId: number, transcript: string, rows: readonly ItemRow[]): void {
    const titles = rows.map(row => `${row.title}（${row.category}）`).slice(0, 2)
    const tail = transcript.slice(-100)
    this.lastContexts.set(recordingId, { titles, tail })
  }

  /** Live config snapshot for the LLM tier. */
  classifySettings(): ClassifyModelSettings {
    return this.config.classifyModel()
  }
}
