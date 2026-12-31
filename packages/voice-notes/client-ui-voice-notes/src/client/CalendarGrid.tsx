/**
 * Calendar month grid component: shows a month view with dates that have
 * recordings highlighted. Date ownership uses todayKey with the selected
 * display timezone, so a recording belongs to the day its start falls on
 * in that timezone.
 * @module voice-notes-client/CalendarGrid
 */
import { useEffect, useMemo, useState } from 'react'
import type { RecordingRow } from 'dsh-voice-notes'
import { todayKey } from './timezone.ts'
import type { VoiceKey } from './locales.ts'
import css from './VoiceNotesPage.module.css'

/** Grid props. */
export interface CalendarGridProps {
  /** Recent recordings (snapshot), used only for their started_at stamps. */
  recordings: readonly RecordingRow[]
  /** Display timezone ('system' = runtime local). */
  tz: string
  /** Dictionary translator (weekday header labels). */
  t: (key: VoiceKey) => string
  /** Called when the user picks a day; the argument is a `YYYY-MM-DD` key. */
  onSelectDate: (dateKey: string) => void
}

/** Weekday header keys, Sunday-first to match the grid columns. */
const DOW_KEYS = ['calendar.dow0', 'calendar.dow1', 'calendar.dow2', 'calendar.dow3', 'calendar.dow4', 'calendar.dow5', 'calendar.dow6'] as const

/** Render a month calendar grid with recording date markers. */
export function CalendarGrid({ recordings, tz, t, onSelectDate }: CalendarGridProps) {
  const [monthOffset, setMonthOffset] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  // 挂载即默认选中今日(列表由页面层的 selectedDate 渲染)。
  useEffect(() => { if (selected === null) { const t = todayKey(tz); setSelected(t); onSelectDate(t) } }, [])

  const { weeks, monthLabel, todayStr } = useMemo(() => {
    const now = new Date()
    const base = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1)
    const year = base.getFullYear()
    const month = base.getMonth()
    const startDow = new Date(year, month, 1).getDay()
    const daysInMonth = new Date(year, month + 1, 0).getDate()
    const todayStr = todayKey(tz)
    const recDays = new Set(recordings.map(rec => todayKey(tz, rec.started_at)))
    const weeks: Array<Array<{ day: number; dateKey: string; hasRecording: boolean } | null>> = []
    let week: Array<{ day: number; dateKey: string; hasRecording: boolean } | null> = []
    for (let i = 0; i < startDow; i++) week.push(null)
    for (let day = 1; day <= daysInMonth; day++) {
      const dateKey = todayKey(tz, new Date(year, month, day).getTime())
      const hasRecording = recDays.has(dateKey)
      week.push({ day, dateKey, hasRecording })
      if (week.length === 7) { weeks.push(week); week = [] }
    }
    if (week.length > 0) weeks.push(week)
    const resolved = tz === 'system' ? Intl.DateTimeFormat().resolvedOptions().timeZone : tz
    const localeTag = t('page.title').startsWith('M10 AI Voice') ? 'en-US' : 'zh-CN'
    const monthLabel = new Intl.DateTimeFormat(localeTag, { year: 'numeric', month: 'long', timeZone: resolved }).format(base)
    return { weeks, monthLabel, todayStr }
  }, [monthOffset, tz, recordings, t])

  return (
    <div className={css.calGrid}>
      <div className={css.calHeader}>
        <button type="button" aria-label="previous month" onClick={() => { setMonthOffset(m => m - 1) }}>←</button>
        <span className={css.calMonth}>{monthLabel}</span>
        <button type="button" aria-label="next month" onClick={() => { setMonthOffset(m => m + 1) }}>→</button>
      </div>
      <div className={css.calDow}>
        {DOW_KEYS.map(key => <span key={key} className={css.calDowCell}>{t(key as VoiceKey)}</span>)}
      </div>
      {weeks.map((week, wi) => (
        <div key={wi} className={css.calWeek}>
          {week.map((cell, di) =>
            cell === null ? (
              <span key={di} className={css.calCellEmpty} />
            ) : (
              <button
                key={di}
                type="button"
                className={[
                  css.calCell,
                  cell.dateKey === todayStr ? css.calToday : '',
                  cell.hasRecording ? css.calHasRec : '',
                  cell.dateKey === selected ? css.calSelected : '',
                ].filter(Boolean).join(' ')}
                onClick={() => {
                  setSelected(cell.dateKey)
                  onSelectDate(cell.dateKey)
                }}
              >
                {cell.day}
              </button>
            ),
          )}
        </div>
      ))}
    </div>
  )
}
