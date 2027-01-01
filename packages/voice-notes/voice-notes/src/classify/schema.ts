/**
 * The one classification contract shared by the rule tier and both LLM
 * modes: zod validation over the four category shapes of the functional
 * design §6.2, plus normalization into an items-table row.
 * @module dsh-voice-notes/classify/schema
 */

import { z } from 'zod'
import { msg } from '../messages.ts'

/** Category union mirroring the builtin items-table seeds. */
export const CATEGORIES = ['todo', 'project', 'report', 'other'] as const
export type ClassifiedCategory = (typeof CATEGORIES)[number]

/**
 * Build the category enum dynamically: the model may answer any live
 * `categories.key` (phase-4 自定义类别). An output naming an unknown key
 * fails the schema and lands degraded as `other`.
 * @param allowed - the live category keys (builtin + custom); omission uses the builtin four.
 */
export function buildClassifiedSchema(allowed: readonly string[] = [...CATEGORIES]) {
  return ClassifiedSchema.extend({ category: z.enum(allowed as [string, ...string[]]) })
}

/** Item priority values mirror the items-table CHECK constraint. */
export const PRIORITIES = ['high', 'medium', 'low'] as const

/**
 * The model-facing result envelope. `detail` fields are all optional at the
 * envelope level; {@link classifyDetailIssues} enforces the per-category
 * required shapes so one tolerant parse serves tolerant prompts.
 */
export const ClassifiedSchema = z.object({
  category: z.enum(CATEGORIES),
  title: z.string().min(1),
  confidence: z.number().min(0).max(1),
  // todo detail
  due_date: z.string().nullish(),
  priority: z.enum(PRIORITIES).nullish(),
  assignee: z.string().nullish(),
  context: z.string().nullish(),
  // project detail
  project_name: z.string().nullish(),
  status: z.string().nullish(),
  progress: z.array(z.string()).nullish(),
  blockers: z.array(z.string()).nullish(),
  next_steps: z.array(z.string()).nullish(),
  // report detail
  audience: z.string().nullish(),
  summary: z.string().nullish(),
  key_points: z.array(z.string()).nullish(),
  data: z.array(z.string()).nullish(),
  suggestion: z.string().nullish(),
  // other detail
  note: z.string().nullish(),
})

/** The validated classification result. */
export type Classified = z.infer<typeof ClassifiedSchema>

/** Parse-failure kinds the caller localizes or logs. */
export type ClassifyParseFailure =
  | { kind: 'no-json'; raw: string }
  | { kind: 'schema'; raw: string; issues: string[] }

/** Validation issues for one category's detail shape; empty when the shape holds. */
export function classifyDetailIssues(classified: Classified): string[] {
  const issues: string[] = []
  if (classified.category === 'todo') {
    if ((classified.due_date ?? classified.context ?? classified.assignee) === undefined
      && classified.priority === undefined) {
      issues.push('todo detail carries none of due_date/priority/assignee/context')
    }
  }
  if (classified.category === 'project') {
    if (classified.project_name === undefined || classified.project_name === null || classified.project_name === '') {
      issues.push('project detail requires project_name')
    }
    if (classified.status === undefined || classified.status === null || classified.status === '') {
      issues.push('project detail requires status')
    }
  }
  if (classified.category === 'report') {
    if (classified.summary === undefined || classified.summary === null || classified.summary === '') {
      issues.push('report detail requires summary')
    }
    if ((classified.key_points ?? []).length === 0) {
      issues.push('report detail requires key_points')
    }
  }
  if (classified.category === 'other' && (classified.note ?? '') === '') {
    issues.push('other detail requires note')
  }
  return issues
}

/** Normalized fields ready for one `items` row (JSON detail included). */
export interface ClassifiedItemInit {
  category: string
  title: string
  confidence: number
  detailJson: string
  dueDate: string | null
  priority: 'high' | 'medium' | 'low' | null
}

/**
 * Normalize a validated classification into the items-table shape: todo's
 * due_date/priority lift to their columns, the rest stays in the detail JSON.
 * A category whose detail shape failed still lands as `other` with the model
 * fields preserved in the note (the caller decides confidence handling).
 */
export function normalizeClassified(classified: Classified, fallbackIssues: readonly string[] = [], locale: 'zh' | 'en' = 'zh'): ClassifiedItemInit {
  const category: string = fallbackIssues.length > 0 ? 'other' : classified.category
  const detail: Record<string, unknown> = {}
  const put = (key: string, value: unknown): void => {
    if (value !== undefined && value !== null) detail[key] = value
  }
  if (fallbackIssues.length > 0) {
    detail.note = msg(locale, 'classify.degradedNote', { issues: fallbackIssues.join('；'), title: classified.title })
    detail.model_category = classified.category
  }
  put('assignee', classified.assignee)
  put('context', classified.context)
  put('project_name', classified.project_name)
  put('status', classified.status)
  put('progress', classified.progress)
  put('blockers', classified.blockers)
  put('next_steps', classified.next_steps)
  put('audience', classified.audience)
  put('summary', classified.summary)
  put('key_points', classified.key_points)
  put('data', classified.data)
  put('suggestion', classified.suggestion)
  put('note', classified.note)
  const priority = classified.priority ?? null
  return {
    category,
    title: classified.title,
    confidence: classified.confidence,
    detailJson: JSON.stringify(detail),
    dueDate: classified.due_date ?? null,
    priority: priority !== null && (PRIORITIES as readonly string[]).includes(priority) ? priority : null,
  }
}

/**
 * Extract the first JSON object from tolerant model output: strips Markdown
 * fences and prose around the object, then parses.
 * @returns the parsed object, or the raw text under `no-json`.
 */
export function extractJsonObject(raw: string): { ok: true; value: unknown } | { ok: false; kind: 'no-json'; raw: string } {
  let text = raw.trim()
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  if (fence?.[1] !== undefined) text = fence[1].trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return { ok: false, kind: 'no-json', raw }
  try {
    return { ok: true, value: JSON.parse(text.slice(start, end + 1)) }
  } catch {
    return { ok: false, kind: 'no-json', raw }
  }
}

/**
 * Parse and validate one model output end to end.
 * @param allowed - live category keys admitted for `category` (builtin four when omitted).
 * @returns the classified item, or the tolerant-parse failure (schema
 * failures carry the model's own category so the caller can still land a
 * degraded `other` row).
 */
export function parseClassified(
  raw: string, allowed?: readonly string[],
): { ok: true; value: Classified } | { ok: false; failure: ClassifyParseFailure } {
  const extracted = extractJsonObject(raw)
  if (!extracted.ok) return { ok: false, failure: { kind: 'no-json', raw: extracted.raw } }
  const parsed = (allowed === undefined ? ClassifiedSchema : buildClassifiedSchema(allowed)).safeParse(extracted.value)
  if (parsed.success) return { ok: true, value: parsed.data as Classified }
  return {
    ok: false,
    failure: {
      kind: 'schema',
      raw,
      issues: parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    },
  }
}

/**
 * 质量轮 C6:多意图数组解析——接受 {"items":[…]} / 裸数组 / 单对象(向后兼容),
 * 逐项 zod 校验,坏项计入 degradedIssues 跳过;空数组 = 无实义窗(ok, value=[])。
 */
export function parseClassifiedItems(
  raw: string, allowed?: readonly string[],
): { ok: true; value: Classified[]; degradedIssues: string[] } | { ok: false; failure: ClassifyParseFailure } {
  const schema = allowed === undefined ? ClassifiedSchema : buildClassifiedSchema(allowed)
  const parseOne = (entry: unknown): Classified | null => {
    const one = schema.safeParse(entry)
    return one.success ? one.data as Classified : null
  }
  const issuesOf = (entry: unknown): string[] => {
    const one = schema.safeParse(entry)
    return one.success ? [] : one.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
  }
  const stripped = raw.replace(/```(?:json)?/g, '').trim()
  const arrayStart = stripped.indexOf('[')
  const objectStart = stripped.indexOf('{')
  // 裸数组优先(items 形态的最外层也是 {…},故数组起点更靠前才成立)
  if (arrayStart !== -1 && (objectStart === -1 || arrayStart < objectStart)) {
    const arrayEnd = stripped.lastIndexOf(']')
    if (arrayEnd > arrayStart) {
      try {
        const parsed = JSON.parse(stripped.slice(arrayStart, arrayEnd + 1)) as unknown
        if (Array.isArray(parsed)) {
          const value: Classified[] = []
          const issues: string[] = []
          for (const entry of parsed) {
            const one = parseOne(entry)
            if (one !== null) value.push(one)
            else issues.push(...issuesOf(entry))
          }
          if (value.length > 0 || parsed.length === 0) return { ok: true, value, degradedIssues: issues }
          return { ok: false, failure: { kind: 'schema', raw, issues } }
        }
      } catch { /* fallthrough to object forms */ }
    }
  }
  // {items:[…]} 包裹形态
  const extracted = extractJsonObject(raw)
  if (extracted.ok && typeof extracted.value === 'object' && extracted.value !== null
    && Array.isArray((extracted.value as { items?: unknown }).items)) {
    const entries = (extracted.value as { items: unknown[] }).items
    const value: Classified[] = []
    const issues: string[] = []
    for (const entry of entries) {
      const one = parseOne(entry)
      if (one !== null) value.push(one)
      else issues.push(...issuesOf(entry))
    }
    return { ok: true, value, degradedIssues: issues }
  }
  // 单对象向后兼容
  const single = parseClassified(raw, allowed)
  if (single.ok) return { ok: true, value: [single.value], degradedIssues: [] }
  return single
}
