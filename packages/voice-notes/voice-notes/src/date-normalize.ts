/**
 * C4 日期归一(质量轮 P1):相对日期表述 → ISO YYYY-MM-DD,基准时间 = 会话
 * started_at(宿主本地时区)。轻量规则归一(FunASR ITN 思想在文本域移植):
 * 今天/明天/后天/大后天/下周X/周X/N号(日)/月底 → 绝对日期;无法解析的
 * 表述原样保留(交由 UI 展示原文)。过去时间由调用方标记 warning。
 * @module dsh-voice-notes/date-normalize
 */

export interface DateNormalizeResult {
  /** 归一后的 ISO 日期(YYYY-MM-DD);无法解析时为 null。 */
  iso: string | null
  /** 归一前的原文表述。 */
  original: string
  /** true = 归一出的日期早于基准日(过去时间,UI 提示)。 */
  past: boolean
}

/** 中文星期名 → ISO day (0=周日)。 */
const WEEKDAY_NAMES: ReadonlyArray<{ name: string; day: number }> = [
  { name: '日', day: 0 }, { name: '天', day: 0 },
  { name: '一', day: 1 }, { name: '二', day: 2 }, { name: '三', day: 3 },
  { name: '四', day: 4 }, { name: '五', day: 5 }, { name: '六', day: 6 },
]

const pad = (n: number): string => String(n).padStart(2, '0')
const toIso = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const addDays = (date: Date, days: number): Date => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)

/** 指定基准日的「周X」日期(本周或下周,含当天往后搜索 14 天内首个匹配)。 */
function weekdayFrom(base: Date, day: number, nextWeek: boolean): Date {
  for (let offset = nextWeek ? 1 : 0; offset <= 14; offset++) {
    const candidate = addDays(base, offset)
    if (candidate.getDay() === day) return candidate
  }
  return addDays(base, 7)
}

/**
 * 归一一条 due_date 表述。
 * @param raw - 模型/规则产出的原文表述(如「明天下午三点」「下周三」「15号」「月底」)。
 * @param baseTime - 会话基准时间(ISO 或 Date;取本地日期部分)。
 * @returns 归一结果;无日期表述/无法解析时 iso=null。
 */
export function normalizeDueDate(raw: string | null | undefined, baseTime: string | Date): DateNormalizeResult {
  const original = (raw ?? '').trim()
  if (original === '') return { iso: null, original, past: false }
  const base = typeof baseTime === 'string' ? new Date(baseTime) : baseTime
  if (Number.isNaN(base.getTime())) return { iso: null, original, past: false }
  const baseDay = new Date(base.getFullYear(), base.getMonth(), base.getDate())
  const compact = original.replace(/\s+/g, '')

  let iso: string | null = null
  if (/^昨天/.test(compact)) iso = toIso(addDays(baseDay, -1))
  else if (/^今天/.test(compact)) iso = toIso(baseDay)
  else if (/^明天/.test(compact)) iso = toIso(addDays(baseDay, 1))
  else if (/^后天/.test(compact)) iso = toIso(addDays(baseDay, 2))
  else if (/^大后天/.test(compact)) iso = toIso(addDays(baseDay, 3))
  else if (/^月底|本月底/.test(compact)) {
    iso = toIso(new Date(baseDay.getFullYear(), baseDay.getMonth() + 1, 0))
  } else if (/^下个月?底/.test(compact)) {
    iso = toIso(new Date(baseDay.getFullYear(), baseDay.getMonth() + 2, 0))
  } else if (/下周[一二三四五六日天]/.test(compact)) {
    const name = WEEKDAY_NAMES.find(entry => compact.includes(`周${entry.name}`) && entry.name !== '')
    if (name !== undefined) iso = toIso(weekdayFrom(baseDay, name.day, true))
  } else if (/[下本]?周[一二三四五六日天]/.test(compact)) {
    const name = WEEKDAY_NAMES.find(entry => compact.includes(`周${entry.name}`))
    if (name !== undefined) iso = toIso(weekdayFrom(baseDay, name.day, false))
  } else {
    const dayMatch = compact.match(/(\d{1,2})[号日]/)
    if (dayMatch !== null) {
      const day = Math.min(31, Math.max(1, Number(dayMatch[1])))
      let candidate = new Date(baseDay.getFullYear(), baseDay.getMonth(), day)
      if (candidate.getTime() < baseDay.getTime()) candidate = new Date(baseDay.getFullYear(), baseDay.getMonth() + 1, day)
      iso = toIso(candidate)
    }
  }
  const past = iso !== null && iso < toIso(baseDay)
  return { iso, original, past }
}
