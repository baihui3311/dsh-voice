/**
 * The single classification prompt both LLM modes share (dsh and custom):
 * one system directive, one user message carrying the windowed transcript.
 * The category section is built dynamically (phase-4 自定义类别): builtin
 * four always present, custom categories append their user-written
 * description so the model can judge them. Detail shapes stay pinned to the
 * builtin buckets; custom categories fall back to the `other` shape.
 * @module dsh-voice-notes/classify/prompt
 */

/** One category descriptor the prompt builder needs. */
export interface PromptCategory {
  key: string
  label: string
  /** What the category means; custom categories carry the user's words. */
  description?: string | null
  /** Whether this is one of the four pinned builtin buckets. */
  builtin: boolean
}

/**
 * The pinned builtin category directives (detail-shape contract of design
 * §6.2). Custom categories extend the list without new shapes.
 */
const BUILTIN_DIRECTIVES: ReadonlyArray<{ key: string; directive: string }> = [
  { key: 'todo', directive: '- todo（待办）：需要执行的具体动作。detail 可含 due_date（相对日期表述，如：今天/明天/后天/下周三/N号——不要填具体时刻，由系统归一为日期）、priority（high/medium/low）、assignee、context。' },
  { key: 'project', directive: '- project（项目）：某项目/事项的进展、讨论、问题。detail 必含 project_name 与 status（如 进行中/阻塞/已完成），可含 progress[]、blockers[]、next_steps[]。' },
  { key: 'report', directive: '- report（汇报）：需要向上级/他人汇报的内容。detail 必含 summary 与 key_points[]，可含 audience、data[]、suggestion。' },
  { key: 'other', directive: '- other（其他）：闲聊或无法归类。detail 必含 note（一句话概括）。' },
]

/**
 * Build the system directive: the pinned four categories plus one line per
 * custom category carrying its description and the other-shaped detail.
 * 质量轮 C1/C6:examples 注入 few-shot 示例行;指令改为意图数组输出。
 * @param categories - the live category set (builtin + custom).
 * @param examples - few-shot lines(内置种子 + confirmed 动态采样,每窗 ≤3 条)。
 */
export function classifySystemPrompt(categories: readonly PromptCategory[], examples: readonly string[] = [], baseTime?: string): string {
  const custom = categories.filter(category => !category.builtin)
  const customLines = custom.map((category) => {
    const desc = category.description ?? category.label
    return `- ${category.key}（${category.label}）：${desc}。detail 形状与 other 相同（note 必填）。`
  })
  return [
    '你是语音速记的分类引擎。把给定的转写片段按意图拆分归类，输出结构化结果。',
    '',
    '类别与必填字段：',
    ...BUILTIN_DIRECTIVES.map(entry => entry.directive),
    ...(custom.length > 0 ? ['自定义类别（由用户定义，优先按其描述判断）：', ...customLines] : []),
    '',
    '规则：',
    '- 只输出一个 JSON 对象 {"items":[…]}，不要 Markdown 围栏，不要解释文字。',
    '- items 是意图数组：每个独立意图一项（如一句待办+一句项目记录 = 两项）；整窗无实义（纯应答/闲聊）时输出 {"items":[]}。',
    '- 字段：category、title（≤30字，动词开头概括）、confidence（0 到 1 的小数，表示你对该分类的确信度）。',
    '- title 必须是对片段语义的总结概括（动词开头），不得照抄原文片段；片段本身无实义（纯应答或语义不明）时归 other 并在 note 说明。',
    '- confidence 基于语义明确度真实判定，不要给固定默认值。',
    '- category 只能取上面列出的类别键之一。',
    '- 归入 other 时 note 必填；不确定就给较低的 confidence。',
    ...(examples.length > 0 ? ['', '示例（输入片段 → 输出 items）：', ...examples] : []),
    ...(baseTime === undefined ? [] : ['', baseTime]),
  ].join('\n')
}

/** Rule-tier initial judgement handed to the LLM as a review hint (质量轮 Phase B). */
export interface RuleHint {
  /** The rule tier's category guess. */
  category: string
  /** The matched rule pattern head (diagnostics). */
  matched?: string
}

/** C1 内置种子示例:四类各 2 条短示例(输入片段 → 输出 items JSON),随代码固化。 */
export const SEED_EXAMPLES: ReadonlyArray<string> = [
  '输入：明天下午三点把设计评审纪要发给王总 → {"items":[{"category":"todo","title":"发送设计评审纪要给王总","confidence":0.95,"due_date":"明天下午三点","assignee":"我"}]}',
  '输入：帮我想着下周问一下供应商的报价单 → {"items":[{"category":"todo","title":"跟进供应商报价单","confidence":0.9,"due_date":"下周"}]}',
  '输入：这个采购项目现在卡在物料清单没定，预计下月启动 → {"items":[{"category":"project","title":"推进采购项目物料清单","confidence":0.85,"project_name":"采购项目","status":"阻塞"}]}',
  '输入：我们那个 CRM 系统升级已经做完测试了 → {"items":[{"category":"project","title":"CRM 升级测试完成","confidence":0.85,"project_name":"CRM 系统升级","status":"已完成"}]}',
  '输入：这块的成本变化要跟老板同步一下 → {"items":[{"category":"report","title":"向老板汇报成本变化","confidence":0.85,"audience":"老板","summary":"成本变化情况"}]}',
  '输入：把今天模型评测的三个数据讲一下 → {"items":[{"category":"report","title":"汇报模型评测数据","confidence":0.8,"summary":"三项评测数据"}]}',
  '输入：嗯对对好的可以 → {"items":[{"category":"other","title":"会话应答确认","confidence":0.6,"note":"纯应答无实义"}]}',
  '输入：那个谁知道他到底来不来 → {"items":[{"category":"other","title":"闲聊不确定性话题","confidence":0.5,"note":"口语碎片无明确意图"}]}',
]

/** The unparameterized system prompt (builtin four only). */
export const CLASSIFY_SYSTEM_PROMPT = classifySystemPrompt([
  { key: 'todo', label: '待办', builtin: true },
  { key: 'project', label: '项目', builtin: true },
  { key: 'report', label: '汇报', builtin: true },
  { key: 'other', label: '其他', builtin: true },
])

/**
 * Build the user message carrying the windowed transcript.
 * @param transcript - the unclassified segments' text, joined in utterance order.
 * @param hint - the rule tier's initial judgement, when one hit (质量轮 Phase B:
 * the rule no longer lands the item directly — it seeds the LLM review).
 */
export function classifyUserPrompt(transcript: string, hint?: RuleHint, context?: string): string {
  const hintLines = hint === undefined
    ? ''
    : `\n\n规则初判：category=${hint.category}${hint.matched !== undefined ? `（命中规则片段 ${hint.matched}）` : ''}。请复核该初判：同意则沿用该 category，不同意则按语义改判；title 与 confidence 由你独立判定。`
  // C2:前窗摘要 carry——仅供理解指代,硬约束防误产出前窗条目。
  const contextLines = context === undefined || context === ''
    ? ''
    : `\n\n会话上下文（仅供理解指代与语气，不得为上下文内容单独产条目，不得把上下文复制为标题）：\n${context}`
  return `请分类以下语音速记片段：\n\n${transcript}${hintLines}${contextLines}`
}
