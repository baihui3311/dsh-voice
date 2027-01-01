/**
 * LLM transcript polishing (quality round Phase B, D1 默认启用): one batched
 * call per recording rewrites the stored segments for display — typo fixes,
 * dedup leftovers, punctuation smoothing — while the raw `text` column stays
 * untouched, so the client can always toggle back to the original. Both LLM
 * modes (dsh / custom) share the prompt and the tolerant JSON parsing of the
 * classify tier; a failure here is logged and never blocks the recording.
 * @module dsh-voice-notes/polish
 */

import type { Context } from '@deepseek-ai/cordis'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { setMsgLocale, type ClassifyLlmDeps, type ClassifyModelSettings, type StreamText } from './classify/llm.ts'

/** Polishing deadline: one batched call per recording, bounded like classify. */
const POLISH_TIMEOUT_MS = 120_000

/** One segment to polish: sequence number and raw transcript text. */
export interface PolishInput {
  seq: number
  text: string
}

/** One polished segment result. */
export interface PolishOutput {
  seq: number
  polished: string
}

const SYSTEM_PROMPT = [
  '你是语音转写润色引擎。输入是同一段录音的逐句转写（JSON 数组，每项含 seq 与 text）。',
  '对每句：修正错别字、去除残留的重复字词与无实义语气词（呃/嗯/啊）、优化标点断句，',
  '但不得改变句子语义与信息量，不得增删事实内容。',
  '输出 JSON 数组，每项为 {"seq":<原seq>,"text":"<润色后文本>"}。',
  '输出必须覆盖输入的每一项，不要输出其他内容。',
].join('\n')

/**
 * Polish a recording's segments in one batched LLM call.
 * @returns per-seq polished texts for every segment the model returned;
 * segments missing from the model's answer simply keep `polished = null`.
 * @throws on transport failure or unparseable output — the caller logs.
 */
export async function polishSegments(
  ctx: Context,
  settings: ClassifyModelSettings,
  inputs: readonly PolishInput[],
  deps: ClassifyLlmDeps = {},
): Promise<PolishOutput[]> {
  setMsgLocale('zh')
  const mode = settings.mode === 'custom' ? 'custom' : 'dsh'
  const userPayload = JSON.stringify(inputs.map(({ seq, text }) => ({ seq, text })))
  let raw: string
  if (mode === 'custom') {
    const baseUrl = settings.baseUrl ?? ''
    const apiKey = settings.apiKey ?? ''
    const model = settings.model ?? ''
    if (baseUrl === '' || model === '') throw new Error('polish: custom endpoint not configured')
    const chatComplete = deps.chatComplete ?? defaultChatCompleteOf(baseUrl, apiKey)
    const body = {
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPayload },
      ],
      temperature: 0,
    }
    const first = await chatComplete(body)
    if (first.ok) raw = first.text
    else {
      const retried = await chatComplete({ ...body, response_format: undefined })
      if (!retried.ok) throw new Error(`polish: ${first.message} / ${retried.message}`)
      raw = retried.text
    }
  } else {
    const provider = settings.provider ?? ''
    const model = settings.model ?? ''
    const streamText: StreamText = deps.streamText ?? defaultStreamTextOf(ctx)
    const options: GenerateOptions = {
      provider,
      model,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: userPayload }] }],
      temperature: 0,
      signal: new AbortController().signal,
    }
    using _call = deadline(options.signal, POLISH_TIMEOUT_MS, 'POLISH_TIMEOUT')
    raw = await streamText(options)
  }
  return parsePolished(raw, inputs)
}

/** Tolerant parse: strip fences, take the first JSON array, keep known seqs. */
function parsePolished(raw: string, inputs: readonly PolishInput[]): PolishOutput[] {
  const stripped = raw.replace(/```(?:json)?/g, '').trim()
  const start = stripped.indexOf('[')
  const end = stripped.lastIndexOf(']')
  if (start === -1 || end === -1 || end <= start) throw new Error('polish: no JSON array in response')
  const parsed = JSON.parse(stripped.slice(start, end + 1)) as Array<{ seq?: unknown; text?: unknown }>
  const known = new Map(inputs.map(input => [input.seq, input]))
  const out: PolishOutput[] = []
  for (const entry of parsed) {
    const seq = typeof entry.seq === 'number' ? entry.seq : Number(entry.seq)
    const text = typeof entry.text === 'string' ? entry.text.trim() : ''
    if (!known.has(seq) || text === '') continue
    out.push({ seq, polished: text })
  }
  return out
}

/** Bound the dsh-mode stream to the configured provider/model (classify 先例). */
function defaultStreamTextOf(ctx: Context): StreamText {
  return async (options: GenerateOptions): Promise<string> => {
    const assembler = new BlockAssembler()
    const stream = ctx.llm.stream(options)
    for await (const chunk of stream) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(`polish: llm finish ${finish.kind}`)
    return assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('')
  }
}

/** The custom-mode HTTP chat caller (classify 同款直连,零新增依赖). */
type ChatResult = Promise<{ ok: true; text: string } | { ok: false; message: string }>
function defaultChatCompleteOf(baseUrl: string, apiKey: string): (body: Record<string, unknown>) => ChatResult {
  return async (body) => {
    try {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey !== '' ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      })
      if (!response.ok) return { ok: false, message: `HTTP ${response.status}` }
      const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> }
      const text = data.choices?.[0]?.message?.content ?? ''
      return text === '' ? { ok: false, message: 'empty completion' } : { ok: true, text }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }
}
