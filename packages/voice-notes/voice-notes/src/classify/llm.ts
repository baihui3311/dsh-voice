/**
 * The LLM classification tier, forked by `Config.classifyModel.mode`: the
 * `dsh` mode pulls text blocks from `ctx.llm.stream` (provider/model empty =
 * the agent default selection); the `custom` mode calls an OpenAI-compatible
 * `chat/completions` endpoint directly. Both share the prompt and the zod
 * schema; only the "fetch the text block" step forks.
 * @module dsh-voice-notes/classify/llm
 */

import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { CLASSIFY_SYSTEM_PROMPT, classifySystemPrompt, classifyUserPrompt, type PromptCategory, type RuleHint } from './prompt.ts'
import { msg, type MsgKey } from '../messages.ts'
import { parseClassifiedItems, normalizeClassified, classifyDetailIssues, type ClassifiedItemInit } from './schema.ts'

/** Classification model source settings (mirrors the plugin config slice). */
export interface ClassifyModelSettings {
  mode?: 'dsh' | 'custom'
  provider?: string | null
  model?: string | null
  baseUrl?: string | null
  apiKey?: string | null
}

/** Failure kinds the runtime turns into "待分类" state. */
export type ClassifyLlmFailure =
  | { kind: 'no-model' }
  | { kind: 'unavailable'; message: string }
  | { kind: 'parse'; message: string }

/** A default-model selection like the agent-default-model service serves. */
export interface ModelSelectionLike {
  provider: string
  model: string
}

/** Text-block source, injectable for tests. */
export type StreamText = (options: GenerateOptions) => Promise<string>

/** Chat-completions source, injectable for tests. */
export type ChatCompletion = (body: Record<string, unknown>) => Promise<{ ok: true; text: string } | { ok: false; message: string }>

/** Injectable ports around the two modes. */
export interface ClassifyLlmDeps {
  /** dsh mode text source; defaults to `ctx.llm.stream` + BlockAssembler. */
  streamText?: StreamText
  /** custom mode HTTP source; defaults to global fetch. */
  chatComplete?: ChatCompletion
  /** dsh mode default-model resolver; defaults to `ctx.get('agentDefaultModel')`. */
  defaultSelection?: () => ModelSelectionLike | undefined
}

/** Locale for host-side messages inside pure helpers. */
export type MsgLocale = 'zh' | 'en'

/** Deadline for one custom-mode request. */
const CUSTOM_TIMEOUT_MS = 15_000

/** Cap on custom-mode completion size; classification is a small JSON object. */
const CUSTOM_MAX_TOKENS = 512

/** Read the plugin's default model selection through the optional service. */
function resolveDefaultSelection(ctx: Context): ModelSelectionLike | undefined {
  const service = ctx.get('agentDefaultModel') as { currentSelection?: () => ModelSelectionLike } | undefined
  return service?.currentSelection !== undefined ? service.currentSelection() : undefined
}

let activeLocale: MsgLocale = 'zh'

/** Set the locale used by pure-helper messages (called by the controller). */
export function setMsgLocale(locale: MsgLocale): void {
  activeLocale = locale
}

/** The dsh-mode text-block source over `ctx.llm.stream`. */
export function defaultStreamText(ctx: Context): StreamText {
  return async (options) => {
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
    // assembler.finish is a getter that defaults to {kind:'stop'} — it is never
    // undefined. Mirror compaction-basic's finishError: only error/aborted/max-tokens fail.
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      throw new Error(finish.failure.message, { cause: finish.failure })
    }
    if (finish.kind === 'max-tokens') {
      throw new Error(msg(activeLocale, 'classify.truncated'))
    }
    return assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('')
  }
}

/** The custom-mode chat-completions source over global fetch. */
function defaultChatComplete(baseUrl: string, apiKey: string): ChatCompletion {
  const locale = activeLocale
  return async (body) => {
    const url = `${normalizeBaseUrl(baseUrl)}/chat/completions`
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort(new Error('classification request timed out (15s)')) }, CUSTOM_TIMEOUT_MS)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (response.status === 401 || response.status === 403) return { ok: false, message: msg(locale, 'classify.customAuth', { status: response.status }), key: 'classify.customAuth' satisfies MsgKey }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        return { ok: false, message: 'HTTP ' + String(response.status) + (text === '' ? '' : ': ' + text.slice(0, 160)), key: 'classify.customFailed' satisfies MsgKey }
      }
      const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
      const content = payload.choices?.[0]?.message?.content
      if (typeof content !== 'string' || content === '') return { ok: false, message: msg(locale, 'classify.customEmpty'), key: 'classify.customEmpty' satisfies MsgKey }
      return { ok: true, text: content }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { ok: false, message: msg(locale, 'classify.customFailed', { reason }), key: 'classify.customFailed' satisfies MsgKey }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** Normalize a user-supplied base URL to the API root (no trailing slash, no endpoint suffix). */
export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/chat/completions') ? trimmed.slice(0, -'/chat/completions'.length) : trimmed
}

/** Request body builder shared by the custom-mode path and the probe. */
function requestBody(
  systemPrompt: string,
  transcript: string,
  model: string,
  withJsonMode: boolean,
  hint?: RuleHint,
): Record<string, unknown> {
  return {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: classifyUserPrompt(transcript, hint) },
    ],
    temperature: 0,
    max_tokens: CUSTOM_MAX_TOKENS,
    ...(withJsonMode ? { response_format: { type: 'json_object' } } : {}),
  }
}

/** The custom-mode request body (json_object attempted; the caller may retry plain). */
export function chatRequestBody(model: string, transcript: string, withJsonMode: boolean, hint?: RuleHint): Record<string, unknown> {
  return requestBody(CLASSIFY_SYSTEM_PROMPT, transcript, model, withJsonMode, hint)
}

/** 分类生成的上界:provider 层挂起时 120s 放弃并释放分类窗。 */
export const CLASSIFY_STREAM_TIMEOUT_MS = 120_000

/** Resolve the dsh-mode provider/model: explicit config first, then the agent default. */
export function resolveDshTarget(ctx: Context, settings: ClassifyModelSettings, deps: ClassifyLlmDeps): ModelSelectionLike {
  const provider = settings.provider ?? ''
  const model = settings.model ?? ''
  if (provider !== '' && model !== '') return { provider, model }
  const fallback = deps.defaultSelection !== undefined
    ? deps.defaultSelection()
    : resolveDefaultSelection(ctx)
  if (fallback === undefined || fallback.provider === '' || fallback.model === '') {
    throw Object.assign(new Error(msg(activeLocale, 'classify.noModel')), { name: 'ClassifyNoModelError' })
  }
  return fallback
}

/** One successful classification pass's normalized rows (质量轮 C6:多意图数组). */
export interface ClassifyOutcome {
  /** 本窗产出的全部条目(≥1);空数组 = 无实义窗(调用方不落条目、不标失败)。 */
  items: ClassifiedItemInit[]
  /** `'llm'` for both modes' model output; the rule tier never runs here. */
  source: 'llm'
  /** Non-empty when items' detail shapes failed and those rows landed as `other`. */
  degradedIssues: string[]
}

/**
 * Classify one transcript through the configured mode.
 * @param settings - model source settings.
 * @param transcript - windowed transcript text.
 * @param deps - injectable ports.
 * @param categories - live category set (phase-4 自定义类别): custom keys are
 * admitted for `category` and their descriptions join the system prompt;
 * omission classifies against the builtin four only.
 * @throws on dsh-mode stream failures and custom-mode HTTP failures; parse
 * failures degrade instead (see {@link ClassifyOutcome.degradedIssues}).
 */
export async function classifyText(
  ctx: Context,
  settings: ClassifyModelSettings,
  transcript: string,
  deps: ClassifyLlmDeps = {},
  categories?: readonly PromptCategory[],
  hint?: RuleHint,
  examples?: readonly string[],
  baseTime?: string,
): Promise<ClassifyOutcome> {
  const systemPrompt = categories === undefined ? CLASSIFY_SYSTEM_PROMPT : classifySystemPrompt(categories, examples, baseTime)
  const allowed = categories?.map(category => category.key)
  const raw = await rawCompletion(ctx, settings, transcript, deps, systemPrompt, hint)
  // 质量轮 C6:多意图数组解析(单对象向后兼容;空数组=无实义窗,items=[])。
  const parsed = parseClassifiedItems(raw, allowed)
  if (parsed.ok) {
    // 修 0(P0 遗留):degradedIssues = schema 坏项 + 落地条目的 shape issues
    // (classifyDetailIssues),恢复旧语义的 degraded 计数准确性。
    const degradedIssues = [...parsed.degradedIssues]
    const items = parsed.value.map((value) => {
      const issues = classifyDetailIssues(value)
      degradedIssues.push(...issues)
      return normalizeClassified(value, issues, activeLocale)
    })
    return { items, source: 'llm', degradedIssues }
  }
  const failure = parsed.failure
  if (failure.kind === 'schema') {
    // Tolerant landing: keep the model's verdict as a degraded `other` row.
    const degradedTitle = raw.slice(0, 30).replace(/\s+/g, ' ').trim() || msg(activeLocale, 'classify.unnamedItem')
    const degraded = normalizeClassified({
      category: 'other', title: degradedTitle, confidence: 0.3, note: msg(activeLocale, 'classify.degradedNote', { issues: failure.issues[0] ?? 'unknown', title: degradedTitle }),
    }, [])
    return { items: [degraded], source: 'llm', degradedIssues: failure.issues }
  }
  throw Object.assign(new Error(msg(activeLocale, 'classify.parseJsonFailed')), { name: 'ClassifyParseError' })
}

/** Pull the raw completion text through the configured mode. */
async function rawCompletion(
  ctx: Context,
  settings: ClassifyModelSettings,
  transcript: string,
  deps: ClassifyLlmDeps,
  systemPrompt: string,
  hint?: RuleHint,
): Promise<string> {
  const mode = settings.mode === 'custom' ? 'custom' : 'dsh'
  if (mode === 'dsh') {
    const target = resolveDshTarget(ctx, settings, deps)
    const streamText = deps.streamText ?? defaultStreamText(ctx)
    const options: GenerateOptions = {
      provider: target.provider,
      model: target.model,
      system: systemPrompt,
      messages: [{ role: 'user', content: [{ type: 'text', text: classifyUserPrompt(transcript, hint) }] }],
      temperature: 0,
      // 分类生成必须有界:provider 层挂起不应永久占用分类窗(inflight)。
      signal: new AbortController().signal,
    }
    using _call = deadline(options.signal, CLASSIFY_STREAM_TIMEOUT_MS, 'CLASSIFY_STREAM_TIMEOUT')
    return await streamText(options)
  }
  const baseUrl = settings.baseUrl ?? ''
  const apiKey = settings.apiKey ?? ''
  const model = settings.model ?? ''
  if (baseUrl === '' || model === '') throw Object.assign(new Error(msg(activeLocale, 'classify.customNoEndpoint')), { name: 'ClassifyNoModelError' })
  const chatComplete = deps.chatComplete ?? defaultChatComplete(baseUrl, apiKey)
  const first = await chatComplete(requestBody(systemPrompt, transcript, model, true, hint))
  if (first.ok) return first.text
  // json_object is a request, not a guarantee: some endpoints reject the field.
  const retried = await chatComplete(requestBody(systemPrompt, transcript, model, false, hint))
  if (retried.ok) return retried.text
  const reason = first.message === retried.message ? first.message : `${first.message} / ${retried.message}`
  throw Object.assign(new Error(msg(activeLocale, 'classify.customFailed', { reason })), { name: 'ClassifyHttpError' })
}

/** One custom-mode connectivity probe: a minimal ping with maxTokens 5. */
export async function probeCustomConnection(
  settings: ClassifyModelSettings,
  locale: MsgLocale = 'zh',
  t: (key: MsgKey, params?: Record<string, string | number>) => string = (key, params) => msg(locale, key, params),
): Promise<{ ok: true; message: string } | { ok: false; message: string; key: MsgKey }> {
  activeLocale = locale
  void t
  const baseUrl = settings.baseUrl ?? ''
  const apiKey = settings.apiKey ?? ''
  const model = settings.model ?? ''
  if (baseUrl === '' || model === '') return { ok: false, message: msg(locale, 'classify.noModel'), key: 'classify.noModel' }
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(new Error(msg(locale, 'classify.probeTimeout'))) }, CUSTOM_TIMEOUT_MS)
  try {
    const response = await fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }], max_tokens: 5 }),
      signal: controller.signal,
    })
    if (response.ok) return { ok: true, message: t('classify.probeOk') }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: t('classify.probeAuth', { status: response.status }), key: 'classify.probeAuth' }
    }
    return { ok: false, message: t('classify.customFailed', { reason: 'HTTP ' + String(response.status) }), key: 'classify.customFailed' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, message: msg(locale, 'classify.customFailed', { reason }), key: 'classify.customFailed' }
  } finally {
    clearTimeout(timer)
  }
}
