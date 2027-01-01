/**
 * Transcript post-processing (quality round Phase A): pure text transforms
 * applied before a segment lands — adjacent repeated n-gram collapsing with a
 * legal-reduplication whitelist, sentence-initial filler stripping, and the
 * unrecognized placeholder for voiced-but-empty segments (D4). The functions
 * are pure and side-effect free so the golden-sample suite can assert exact
 * cleaning ratios against the real 48-segment recording (id=1).
 * @module dsh-voice-notes/transcript-postprocess
 */

import { deflateSync } from 'node:zlib'

/** Legal reduplications that must survive collapsing (常见叠词/动词重叠). */
const DEFAULT_WHITELIST: ReadonlySet<string> = new Set([
  // 单字叠词
  '谢谢', '试试', '看看', '想想', '等等', '慢慢', '刚刚', '常常', '往往', '偏偏',
  '白白', '好好', '多多', '久久', '纷纷', '缓缓', '恰恰', '人人', '天天', '事事',
  '时时', '处处', '屡屡', '悄悄', '暗暗', '渐渐', '重重', '种种', '代代', '一步步',
  // 常用动词重叠（ABAB 的 AA 部分）
  '聊聊', '问问', '讲讲', '读读', '写写', '改改', '查查', '说说', '谈谈', '帮帮',
  '教教', '学学', '比比', '动动', '走动', '摸摸', '擦擦', '扫扫', '洗洗', '补补',
  '省省', '让让', '避避', '挡挡', '顶顶', '撑撑', '扛扛', '挺挺', '熬熬', '捱捱',
])

/** Sentence-initial fillers stripped conservatively (只剥句首+标点跟随). */
const INITIAL_FILLERS = /^(?:[，,、]?\s*(?:呃|嗯|啊|呢|噢|喔|诶|唉|哎)\s*[，,、]?)+/

/** Mid-sentence standalone fillers removed only when comma-bracketed (保守). */
const MID_FILLERS = /([，,])\s*(?:呃|嗯|啊|呢)\s*(?=[，,])/g

/** Placeholder for voiced-but-empty segments (D4 口径, peak ≥ −25dB). */
export const UNRECOGNIZED_PLACEHOLDER = '[未识别]'

/** Peak threshold (dB): above this an empty text is "voiced but unrecognized". */
export const UNRECOGNIZED_PEAK_DB = -25

// ── R4 · 幻觉/空段/复读三层口径(纯后处理,whisper/bilive 思想移植) ──────────


/** whisper compression_ratio_threshold 同款:字符长度 / zlib 压缩后长度。 */
export const COMPRESSION_RATIO_THRESHOLD = 2.4

/**
 * zlib 压缩比质检(R4 第一层):重复堆积文本压缩后极小 → 比值超阈值判低置信
 * (lowConfidence,不进润色输入;落库不受影响)。
 * @param text - decoded transcript text.
 * @returns characters per compressed byte (≥1;重复文本显著偏高)。
 */
export function compressionRatio(text: string): number {
  if (text.length === 0) return 0
  const compressed = deflateSync(Buffer.from(text, 'utf8'))
  return text.length / Math.max(1, compressed.length)
}

/** 中文 ASR 高频幻觉短语(bilive generate.py 黑名单思路 + SenseVoice 实测语料)。 */
const HALLUCINATION_PATTERNS: ReadonlyArray<RegExp> = [
  /谢谢(?:观看|收看|支持)/,
  /请不吝(?:点赞|收藏)/,
  /^[_\-\s]*字幕[_\-\s]*$/i,
  /字幕_by_/i,
  /^[\[\(（]?(?:音乐|掌声|笑声|音乐播放)[\]\)）]?$/,
  /^(?:请|多)关注(?:我们|一下)?/,
  /点赞(?:订阅|关注)/,
]

/**
 * 中文幻觉黑名单(R4 第三层):命中即按空段口径处理(占位/丢弃)。
 * @param text - cleaned transcript text.
 */
export function isHallucination(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return false
  return HALLUCINATION_PATTERNS.some(pattern => pattern.test(trimmed))
}

/** Options for {@link collapseRepeats}. */
export interface CollapseOptions {
  /** Extra legal reduplications beyond the built-in whitelist. */
  whitelist?: readonly string[]
  /** Disable the built-in whitelist (tests). */
  builtinWhitelist?: boolean
}

/**
 * Collapse adjacent repeated n-grams (2-6 chars, ≥2 consecutive occurrences)
 * into one occurrence, preserving whitelisted reduplications. Punctuation and
 * whitespace break a repeat, so sentence structure survives.
 * @param text - raw transcript text.
 * @param options - whitelist overrides.
 * @returns cleaned text.
 */
export function collapseRepeats(text: string, options: CollapseOptions = {}): string {
  if (text.length < 2) return text
  const whitelist = new Set<string>()
  if (options.builtinWhitelist !== false) for (const w of DEFAULT_WHITELIST) whitelist.add(w)
  if (options.whitelist !== undefined) for (const w of options.whitelist) whitelist.add(w)
  // 保护白名单：占位替换 → 折叠 → 还原（占位符避开正则字符类）。
  let guarded = text
  const kept: string[] = []
  if (whitelist.size > 0) {
    const pattern = new RegExp([...whitelist].map(escapeRe).join('|'), 'g')
    guarded = guarded.replace(pattern, (match) => {
      const slot = `\uE000${kept.length}\uE001`
      kept.push(match)
      return slot
    })
  }
  guarded = guarded.replace(/([^，。？！、\s\uE000\uE001]{1,6})\1+/g, '$1')
  guarded = guarded.replace(/\uE000(\d+)\uE001/g, (_, index) => kept[Number(index)] ?? '')
  return guarded
}

/**
 * Strip sentence-initial fillers (呃/嗯/啊/呢…) and comma-bracketed mid
 * fillers. Conservative: fillers carrying tone mid-clause survive.
 * @param text - transcript text.
 * @returns cleaned text.
 */
export function stripFillers(text: string): string {
  let out = text.replace(INITIAL_FILLERS, '')
  out = out.replace(MID_FILLERS, '$1')
  return out.replace(/^[，,、\s]+/, '')
}

/**
 * Full cleaning pass for one segment about to land: repeat collapsing, then
 * filler stripping, then the D4 placeholder for voiced-but-empty text.
 * @param text - raw transcript text (may be empty).
 * @param peakDb - segment peak level in dB, when known.
 * @param options - collapse whitelist overrides.
 * @returns cleaned text; never empty when the segment was voiced.
 */
export function cleanTranscriptText(text: string, peakDb?: number | null, options: CollapseOptions = {}): string {
  let out = collapseRepeats(text, options)
  out = stripFillers(out)
  // R4 第三层:幻觉黑名单命中按空段口径处理。
  if (isHallucination(out)) return UNRECOGNIZED_PLACEHOLDER
  if (out.trim() === '' && (text.trim() !== '' || (peakDb !== undefined && peakDb !== null && peakDb >= UNRECOGNIZED_PEAK_DB))) {
    // 原文有字但清洗后为空 → 保留原文（清洗不应产出空）；原文为空但有声 → D4 占位。
    return text.trim() !== '' ? text : UNRECOGNIZED_PLACEHOLDER
  }
  return out
}

/**
 * R7 规则标点兜底:无终止标点的文本补句号(降级方案——CT-Transformer ONNX
 * 290MB 超 100MB 预算未引入;SenseVoice 输出自带标点,本函数只兜底无标点段)。
 * @param text - cleaned transcript text.
 * @returns text guaranteed to end with terminal punctuation.
 */
export function ensureTerminalPunctuation(text: string): string {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === UNRECOGNIZED_PLACEHOLDER) return trimmed
  return /[。！？.?!]$/.test(trimmed) ? trimmed : trimmed + '。'
}

/** Escape a literal for regex use. */
function escapeRe(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
