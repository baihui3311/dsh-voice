/**
 * Rule pre-classification tier: cheap Chinese keyword/pattern matching over
 * the windowed transcript. A hit lands a low-bar item (source `rule`)
 * immediately; a miss defers to the LLM tier. Runs before any model call.
 * @module dsh-voice-notes/classify/rules
 */

import type { ClassifiedCategory } from './schema.ts'

/** One rule hit: the category plus a normalized classification payload. */
export interface RuleHit {
  category: ClassifiedCategory
  title: string
  confidence: number
  detail: Record<string, unknown>
}

/** One matching rule with its confidence weight. */
interface Rule {
  category: ClassifiedCategory
  /** Confidence when the primary pattern matches. */
  weight: number
  /** Extra secondary hints that confirm the match (raise confidence). */
  confirm?: RegExp
  /** Primary pattern; matches against the raw transcript. */
  pattern: RegExp
}

/**
 * Todo rules: deadlines (explicit dates/weekdays/dey re 首先) plus obligation
 * verbs. A deadline is the strong signal; obligation verbs alone sit lower.
 */
const TODO_RULES: readonly Rule[] = [
  { category: 'todo', weight: 0.85, confirm: /(记得|别忘了|需要|要|安排|跟进|落实|催|提交|发|做|办|处理|完成)/, pattern: /(([下]?(周|星期)[一二三四五六日天]?|[明后今]天|[明后今]早|月底|年底|中午|下午|晚上|[0-9一二三四五六七八九十]+月[0-9一二三四五六七八九十]+[日号]?)[之以前]*之前|在[^。，]{1,12}之前)/ },
  { category: 'todo', weight: 0.7, pattern: /(记得|别忘了|需要(做|办|处理|安排|跟进|落实)|(要|得|需要)(催|提|交|发|做|办|处理|安排|跟进))/ },
  { category: 'todo', weight: 0.65, confirm: /(之前| deadline|截止|节点)/, pattern: /(催一下|再催|跟一下|盯一下|落实一下|安排一下)/ },
]

/**
 * Project rules: project-ish signals (model numbers, 项目, 版本) plus
 * progress/blocking vocabulary from the design's project detail fields.
 */
const PROJECT_RULES: readonly Rule[] = [
  { category: 'project', weight: 0.8, confirm: /(项目|版本|方案|迭代|里程碑|开模|试制|样件|报价)/, pattern: /(进展|进度|阻塞|卡在|风险|延期|滞后|瓶颈)/ },
  { category: 'project', weight: 0.7, pattern: /([A-Z]{2,}\d+[^\s，。]*).{0,24}(进展|进度|阻塞|卡在|风险|方案|开模|试制|试作)/ },
]

/** Report rules: reporting intent toward an audience. */
const REPORT_RULES: readonly Rule[] = [
  { category: 'report', weight: 0.8, confirm: /(老板|领导|上级|客户|甲方|团队)/, pattern: /(汇报|同步一下|向上(汇报|反映|同步)|跟老板(说|汇报|同步)|汇报一下)/ },
  { category: 'report', weight: 0.65, pattern: /(周报|日报|月报|总结一下.*(数据|情况|进展))/ },
]

/** All rules in evaluation order: the first hit wins. */
const RULES: readonly Rule[] = [...TODO_RULES, ...PROJECT_RULES, ...REPORT_RULES]

/** Derive a short verb-led title from the transcript around the match. */
function titleFrom(text: string): string {
  const cleaned = text.replace(/\s+/g, '').slice(0, 60)
  const sentence = cleaned.split(/[。！？；，]/).find(part => part.length >= 4) ?? cleaned
  return sentence.slice(0, 30)
}

/** A rule hit raises when its confirm hint also matches; otherwise −0.05. */
function confidenceOf(rule: Rule, text: string): number {
  const confirmed = rule.confirm === undefined ? true : rule.confirm.test(text)
  return Math.min(0.95, Math.max(0.3, confirmed ? rule.weight : rule.weight - 0.05))
}

/** Whether the rule tier is switched on for this deployment. */
export interface RuleOptions {
  enabled?: boolean
}

/**
 * Classify by rules only.
 * @param text - the windowed transcript.
 * @param options - `enabled: false` short-circuits to no hit.
 * @returns the first matching rule's hit, or `null` to defer to the LLM tier.
 */
export function ruleClassify(text: string, options: RuleOptions = {}): RuleHit | null {
  if (options.enabled === false) return null
  const normalized = text.trim()
  if (normalized.length < 4) return null
  for (const rule of RULES) {
    if (!rule.pattern.test(normalized)) continue
    const detail: Record<string, unknown> = { matched: rule.pattern.source.slice(0, 60) }
    if (rule.category === 'report') detail.audience = '待定'
    return {
      category: rule.category,
      title: titleFrom(normalized),
      confidence: confidenceOf(rule, normalized),
      detail,
    }
  }
  return null
}
