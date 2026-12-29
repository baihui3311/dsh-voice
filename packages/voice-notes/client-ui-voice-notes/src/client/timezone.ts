/**
 * Timezone utilities: display formatting, date-grouping keys, and a curated
 * timezone list. All DB timestamps are UTC ISO strings; timezone conversion
 * happens only at the display layer via `Intl.DateTimeFormat`.
 * @module voice-notes-client/timezone
 */

/** One curated timezone entry (Windows-style label + IANA name). */
export interface TzEntry {
  /** IANA timezone name (e.g. `Asia/Shanghai`). */
  iana: string
  /** Chinese label with UTC offset (e.g. `(UTC+08:00) 北京`). */
  zh: string
  /** English label (e.g. `(UTC+08:00) Beijing`). */
  en: string
}

/** Curated timezone list covering UTC-12…+12 major cities. */
export const TIMEZONES: readonly TzEntry[] = [
  { iana: 'Pacific/Kiritimati', zh: '(UTC+14:00) 基里巴斯', en: '(UTC+14:00) Kiritimati' },
  { iana: 'Pacific/Auckland', zh: '(UTC+12:00) 奥克兰', en: '(UTC+12:00) Auckland' },
  { iana: 'Asia/Vladivostok', zh: '(UTC+10:00) 海参崴', en: '(UTC+10:00) Vladivostok' },
  { iana: 'Australia/Sydney', zh: '(UTC+10:00) 悉尼', en: '(UTC+10:00) Sydney' },
  { iana: 'Asia/Tokyo', zh: '(UTC+09:00) 东京', en: '(UTC+09:00) Tokyo' },
  { iana: 'Asia/Seoul', zh: '(UTC+09:00) 首尔', en: '(UTC+09:00) Seoul' },
  { iana: 'Australia/Perth', zh: '(UTC+08:00) 珀斯', en: '(UTC+08:00) Perth' },
  { iana: 'Asia/Shanghai', zh: '(UTC+08:00) 北京', en: '(UTC+08:00) Beijing' },
  { iana: 'Asia/Singapore', zh: '(UTC+08:00) 新加坡', en: '(UTC+08:00) Singapore' },
  { iana: 'Asia/Bangkok', zh: '(UTC+07:00) 曼谷', en: '(UTC+07:00) Bangkok' },
  { iana: 'Asia/Jakarta', zh: '(UTC+07:00) 雅加达', en: '(UTC+07:00) Jakarta' },
  { iana: 'Asia/Kolkata', zh: '(UTC+05:30) 孟买', en: '(UTC+05:30) Mumbai' },
  { iana: 'Asia/Dubai', zh: '(UTC+04:00) 迪拜', en: '(UTC+04:00) Dubai' },
  { iana: 'Europe/Moscow', zh: '(UTC+03:00) 莫斯科', en: '(UTC+03:00) Moscow' },
  { iana: 'Africa/Nairobi', zh: '(UTC+03:00) 内罗毕', en: '(UTC+03:00) Nairobi' },
  { iana: 'Europe/Athens', zh: '(UTC+02:00) 雅典', en: '(UTC+02:00) Athens' },
  { iana: 'Africa/Cairo', zh: '(UTC+02:00) 开罗', en: '(UTC+02:00) Cairo' },
  { iana: 'Europe/Berlin', zh: '(UTC+01:00) 柏林', en: '(UTC+01:00) Berlin' },
  { iana: 'Europe/Paris', zh: '(UTC+01:00) 巴黎', en: '(UTC+01:00) Paris' },
  { iana: 'Europe/London', zh: '(UTC+00:00) 伦敦', en: '(UTC+00:00) London' },
  { iana: 'UTC', zh: '(UTC±00:00) 协调世界时', en: '(UTC±00:00) UTC' },
  { iana: 'America/Sao_Paulo', zh: '(UTC-03:00) 圣保罗', en: '(UTC-03:00) São Paulo' },
  { iana: 'America/New_York', zh: '(UTC-05:00) 纽约', en: '(UTC-05:00) New York' },
  { iana: 'America/Chicago', zh: '(UTC-06:00) 芝加哥', en: '(UTC-06:00) Chicago' },
  { iana: 'America/Denver', zh: '(UTC-07:00) 丹佛', en: '(UTC-07:00) Denver' },
  { iana: 'America/Los_Angeles', zh: '(UTC-08:00) 洛杉矶', en: '(UTC-08:00) Los Angeles' },
  { iana: 'America/Anchorage', zh: '(UTC-09:00) 安克雷奇', en: '(UTC-09:00) Anchorage' },
  { iana: 'Pacific/Honolulu', zh: '(UTC-10:00) 檀香山', en: '(UTC-10:00) Honolulu' },
]

/** Whether an IANA timezone name is valid (Intl.DateTimeFormat throws otherwise). */
export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/**
 * Format a UTC timestamp for display in the target timezone.
 * @param dateMsOrIso - UTC epoch ms or ISO date string.
 * @param tz - target IANA timezone ('system' = runtime local).
 * @param opts - Intl.DateTimeFormatOptions overrides.
 */
export function formatInTz(
  dateMsOrIso: number | string,
  tz: string,
  opts: Intl.DateTimeFormatOptions = {},
): string {
  const resolved = tz === 'system' ? Intl.DateTimeFormat().resolvedOptions().timeZone : tz
  const ms = typeof dateMsOrIso === 'number' ? dateMsOrIso : new Date(dateMsOrIso).getTime()
  const d = new Date(ms)
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: resolved,
    ...opts,
  })
  return fmt.format(d)
}

/** Format as time-only `HH:mm` in the target timezone. */
export function formatTimeInTz(dateMsOrIso: number | string, tz: string): string {
  return formatInTz(dateMsOrIso, tz, { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** Format as `MM-DD HH:mm` in the target timezone. */
export function formatShortInTz(dateMsOrIso: number | string, tz: string): string {
  return formatInTz(dateMsOrIso, tz, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * Date-grouping key in the target timezone (`YYYY-MM-DD`), used for 今日/近7天
 * grouping and month calendar labels.
 * @param dateMsOrIso - UTC epoch ms or ISO date string.
 * @param tz - target IANA timezone ('system' = runtime local).
 */
export function todayKey(tz: string, dateMsOrIso?: number | string): string {
  const ms = dateMsOrIso !== undefined
    ? (typeof dateMsOrIso === 'number' ? dateMsOrIso : new Date(dateMsOrIso).getTime())
    : Date.now()
  const resolved = tz === 'system' ? Intl.DateTimeFormat().resolvedOptions().timeZone : tz
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: resolved, year: 'numeric', month: '2-digit', day: '2-digit' })
  return fmt.format(new Date(ms))
}
