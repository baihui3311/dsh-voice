/**
 * C3 会话级合并复核(质量轮 P1,决策点③):stop/导入完成后对本会话全部条目
 * 一次批量 LLM 调用,产出合并计划({merge}/{confirm}/{split}/{retitle})→应用。
 * 应用前全量快照(settings 表),一键回滚;失败静默不影响既有条目;应用操作不
 * 自动升 confirmed(保留人工确认)。schema 无迁移:回滚靠快照整行还原,合并
 * 审计写 detail.fallback 同层的 mergeAudit 字段。
 * @module dsh-voice-notes/merge-review
 */

import type { Context } from '@deepseek-ai/cordis'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { ClassifyLlmDeps, ClassifyModelSettings } from './classify/llm.ts'

/** 合并复核 deadline(与 polish 同量级)。 */
const MERGE_REVIEW_TIMEOUT_MS = 120_000

/** One stored item snapshot for rollback. */
export interface ItemSnapshot {
  id: number
  category: string
  title: string
  detail: string | null
  confidence: number
  status: string
  due_date: string | null
  priority: string | null
}

/** LLM 产出的合并计划动作(容忍部分字段缺失)。 */
export interface MergePlan {
  merges: Array<{ ids: number[]; into: number; title?: string; note?: string }>
  confirms: number[]
  retitles: Array<{ id: number; title: string }>
}

const SYSTEM_PROMPT = [
  '你是语音速记条目的会话级复核引擎。输入是一次会话已产生的条目列表(JSON 数组：id/category/title/摘要)。',
  '任务：找出①语义重复的条目(合并为一) ②已经过时无需复核的 ③标题概括不到位的。',
  '输出 JSON 对象 {"merges":[{"ids":[被合并的id...],"into":保留的id,"title":"合并后标题"}],"confirms":[无需变更直接确认的id],"retitles":[{"id":id,"title":"新标题"}]}。',
  '没有需要调整的条目时输出空对象 {"merges":[],"confirms":[],"retitles":[]}。不要发明列表外的 id。',
].join('\n')

/** 应用前全量快照的 settings 键。 */
export const mergeSnapshotKey = (recordingId: number): string => `merge-review:${recordingId}`

/** Tolerant JSON extraction (classify/polish 同款口径). */
function extractJson(raw: string): Record<string, unknown> | null {
  const stripped = raw.replace(/```(?:json)?/g, '').trim()
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  try {
    return JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

/** Pull the raw completion through dsh mode (polish 同款骨架,await 收集防竞态). */
async function streamRaw(ctx: Context, settings: ClassifyModelSettings, deps: ClassifyLlmDeps, userPayload: string): Promise<string> {
  const provider = settings.provider ?? ''
  const model = settings.model ?? ''
  const streamText: (options: GenerateOptions) => Promise<string> = deps.streamText ?? (async (options) => {
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
    return assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('')
  })
  const options: GenerateOptions = {
    provider,
    model,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [{ type: 'text', text: userPayload }] }],
    temperature: 0,
    signal: new AbortController().signal,
  }
  using _call = deadline(options.signal, MERGE_REVIEW_TIMEOUT_MS, 'MERGE_REVIEW_TIMEOUT')
  return streamText(options)
}

/**
 * 一次批量 LLM 调用产出合并计划。
 * @returns 计划;解析失败/空计划返回空计划对象(调用方静默)。
 */
export async function buildMergePlan(
  ctx: Context,
  settings: ClassifyModelSettings,
  items: ReadonlyArray<{ id: number; category: string; title: string; summary?: string }>,
  deps: ClassifyLlmDeps = {},
): Promise<MergePlan> {
  const empty: MergePlan = { merges: [], confirms: [], retitles: [] }
  if (items.length === 0) return empty
  const userPayload = JSON.stringify(items.map(item => ({
    id: item.id, category: item.category, title: item.title, ...(item.summary === undefined ? {} : { summary: item.summary.slice(0, 120) }),
  })))
  const raw = await streamRaw(ctx, settings, deps, userPayload)
  const parsed = extractJson(raw)
  if (parsed === null) throw new Error('merge-review: no JSON object in response')
  const known = new Set(items.map(item => item.id))
  const rawMerges = Array.isArray(parsed.merges) ? parsed.merges : []
  const merges = rawMerges.flatMap((entry) => {
    const plan = entry as { ids?: unknown; into?: unknown; title?: unknown }
    const ids = Array.isArray(plan.ids) ? plan.ids.filter(id => typeof id === 'number' && known.has(id) && id !== plan.into) : []
    const into = typeof plan.into === 'number' && known.has(plan.into) ? plan.into : null
    if (into === null || ids.length === 0) return []
    return [{
      ids,
      into,
      ...(typeof plan.title === 'string' && plan.title.trim() !== '' ? { title: plan.title.trim().slice(0, 30) } : {}),
    }]
  })
  const confirms = (Array.isArray(parsed.confirms) ? parsed.confirms : []).filter(id => typeof id === 'number' && known.has(id))
  const rawRetitles = Array.isArray(parsed.retitles) ? parsed.retitles : []
  const retitles = rawRetitles.flatMap((entry) => {
    const plan = entry as { id?: unknown; title?: unknown }
    if (typeof plan.id !== 'number' || !known.has(plan.id) || typeof plan.title !== 'string' || plan.title.trim() === '') return []
    return [{ id: plan.id, title: plan.title.trim().slice(0, 30) }]
  })
  return { merges, confirms, retitles }
}
