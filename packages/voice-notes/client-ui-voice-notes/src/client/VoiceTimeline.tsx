/**
 * Voice activity timeline (功能设计 v4 §6.5 24h 分贝图): three views driven by
 * existing store data — no new Remote, no chart dependency.
 * - `session`: buckets of the selected recording (peak dB per bucket, click to
 *   seek the player, playing bucket highlighted).
 * - `live`: rolling 60 s input level fed from the parent's capture meter.
 * - `day`: 历史会话列表 (四列: 日期/名称/录音/备注; 录音中会话置顶高亮).
 * All colors come from aui tokens; text is locale-owned.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { RecordingRow, SegmentRow } from 'dsh-voice-notes'
import type { VoiceKey } from './locales.ts'
import { AlertDialog } from './affectui/dialog.tsx'
import { Badge } from './affectui/badge.tsx'
import css from './VoiceNotesPage.module.css'

/** Maximum bucket count for the session view (perf bound). */
const MAX_BUCKETS = 200
/** Minimum bucket count so short clips still render a readable axis. */
const MIN_BUCKETS = 40
/** Live view window and bucket size (≤10 fps refresh is preserved by the 250 ms feeder). */
const LIVE_WINDOW_MS = 60_000
const LIVE_BUCKET_MS = 1000
const LIVE_BUCKETS = LIVE_WINDOW_MS / LIVE_BUCKET_MS

/** Which view the timeline renders. */
export type VoiceTimelineMode = 'session' | 'live' | 'day'

export interface VoiceTimelineProps {
  mode: VoiceTimelineMode
  /** session view: segments of the selected recording. */
  segments?: SegmentRow[]
  /** session view: total duration the X axis spans. */
  durationMs?: number
  /** session view: player position for the playing-bucket highlight. */
  currentMs?: number
  onSeekSession?: (ms: number) => void
  /** live view: current RMS level provider (called at ≤4 Hz by the component). */
  liveLevelProvider?: () => number
  /** live view: captured duration so far. */
  liveDurationMs?: number
  /** live view: session paused (freeze the timeline). */
  livePaused?: boolean
  /** live view: sentence count so far. */
  liveSentenceCount?: number
  /** live view: character count so far. */
  liveCharCount?: number
  /** day view: recordings laid out across the day. */
  recordings?: RecordingRow[]
  /** day view: org names for the note column (id → name). */
  orgs?: Array<{ id: number; name: string }>
  /** day view: currently recording session pinned to the top. */
  liveRecordingId?: number | null
  /** day view: selected session gets an outline. */
  selectedId?: number | null
  /** day view: delete request (confirmed via AlertDialog in the row). */
  onDeleteRecording?: (recordingId: number) => void
  onSelectRecording?: (recordingId: number) => void
  t: (key: VoiceKey, params?: Record<string, string>) => string
}

interface PeakBucket {
  peakDb: number | null
  /** Whether any segment overlaps this bucket — voiced even when peak_db is null (import path). */
  covered: boolean
  /** First segment seq overlapping this bucket (tooltip). */
  seq: number | null
}

/** Bucket segments into at most MAX_BUCKETS peaks (peak dB per bucket). */
function bucketPeaks(segments: readonly SegmentRow[], durationMs: number): { peaks: PeakBucket[]; bucketMs: number } {
  const bucketCount = Math.min(MAX_BUCKETS, Math.max(MIN_BUCKETS, Math.ceil(durationMs / 2000)))
  const bucketMs = durationMs / bucketCount
  const peaks: PeakBucket[] = Array.from({ length: bucketCount }, () => ({ peakDb: null, covered: false, seq: null }))
  for (const segment of segments) {
    const first = Math.max(0, Math.floor(segment.start_ms / bucketMs))
    const last = Math.min(bucketCount - 1, Math.floor(segment.end_ms / bucketMs))
    for (let i = first; i <= last; i++) {
      const slot = peaks[i]
      if (slot === undefined) continue
      slot.covered = true
      if (slot.seq === null) slot.seq = segment.seq
      const peak = segment.peak_db
      if (peak !== null && (slot.peakDb === null || peak > slot.peakDb)) slot.peakDb = peak
    }
  }
  return { peaks, bucketMs }
}

/** Local calendar day key (YYYY-MM-DD) for a host timestamp. */
function dayKeyOf(iso: string): string {
  const date = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** mm:ss clock for in-session positions. */
function clockMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}

function TooltipText(props: { peaks: readonly PeakBucket[]; index: number; bucketMs: number }) {
  const bucket = props.peaks[props.index]
  if (bucket === undefined) return <>{clockMs(props.index * props.bucketMs)} · —</>
  const label = bucket.peakDb !== null
    ? String(Math.round(bucket.peakDb)) + ' dB'
    : bucket.covered ? '#' + String(bucket.seq ?? '') : '—'
  return <>{clockMs(props.index * props.bucketMs)} · {label}</>
}

export function VoiceTimeline(props: VoiceTimelineProps) {
  if (props.mode === 'live') return <LiveTimeline {...props} />
  if (props.mode === 'day') return <DayTimeline {...props} />
  return <SessionTimeline {...props} />
}

function SessionTimeline({ segments, durationMs = 0, currentMs = 0, onSeekSession, t }: VoiceTimelineProps) {
  const [hover, setHover] = useState<{ index: number; left: number } | null>(null)
  const { peaks, bucketMs } = useMemo(
    () => bucketPeaks(segments ?? [], durationMs),
    [segments, durationMs],
  )
  const maxPeak = useMemo(
    () => peaks.reduce((max, bucket) => (bucket.peakDb !== null && bucket.peakDb > max ? bucket.peakDb : max), -120),
    [peaks],
  )
  const playingIndex = currentMs > 0 && durationMs > 0 ? Math.floor(currentMs / bucketMs) : -1
  if (durationMs <= 0 || segments === undefined) return null

  const empty = peaks.every(bucket => !bucket.covered)
  const seekFromIndex = (index: number): void => { onSeekSession?.(Math.round(index * bucketMs + bucketMs / 2)) }

  return (
    <div className={String(css.tlWrap)} data-timeline="session">
      <div className={String(css.tlTitle)}>{t('timeline.title')}</div>
      {empty && <div className={String(css.tlEmpty)}>{t('timeline.empty')}</div>}
      <div className={String(css.tlAxis)}>
        {peaks.map((bucket, i) => {
          // peak_db 有值按分贝归一;导入路径 peak_db 为 null 的有声段给固定
          // 有声高度(覆盖即发声),未覆盖桶留白。
          const height = bucket.peakDb !== null
            ? Math.max(3, Math.round((bucket.peakDb / Math.max(-60, maxPeak)) * 100))
            : bucket.covered ? 62 : 0
          const isPlaying = playingIndex === i
          const silentClass: string = bucket.covered ? '' : ` ${String(css.tlBucketSilent)}`
          const playClass: string = isPlaying ? ` ${String(css.tlBucketPlaying)}` : ''
          const tip = bucket.peakDb !== null ? `${Math.round(bucket.peakDb)} dB` : bucket.covered ? `#${bucket.seq ?? ''}` : '—'
          return (
            <button
              key={i}
              type="button"
              className={String(css.tlBucket) + silentClass + playClass}
              style={{ height: `${Math.max(bucket.covered ? 8 : 2, height === 0 ? 2 : height)}%` }}
              title={`${clockMs(i * bucketMs)} · ${tip}`}
              onClick={() => { seekFromIndex(i) }}
              onMouseEnter={() => { setHover({ index: i, left: Math.round(((i + 0.5) / peaks.length) * 100) }) }}
              onMouseLeave={() => { setHover(null) }}
            />
          )
        })}
        {hover !== null && !empty && (
          <div className={String(css.tlTooltip)} style={{ left: `${hover.left}%` }}>
            <TooltipText peaks={peaks} index={hover.index} bucketMs={bucketMs} />
          </div>
        )}
      </div>
      <div className={String(css.tlAxisLabels)}>
        <span>0:00</span>
        <span>{clockMs(durationMs)}</span>
      </div>
      {t('timeline.seekHint') !== '' && <div className={String(css.tlHint)}>{t('timeline.seekHint')}</div>}
    </div>
  )
}

function LiveTimeline({ liveLevelProvider, liveDurationMs = 0, livePaused = false,
  liveSentenceCount = 0, liveCharCount = 0, t }: VoiceTimelineProps) {
  const [bars, setBars] = useState<number[]>(() => Array.from({ length: LIVE_BUCKETS }, () => 0))
  const [lastLevel, setLastLevel] = useState(0)
  const levelRef = useRef(liveLevelProvider)
  levelRef.current = liveLevelProvider
  useEffect(() => {
    // 暂停态冻结:不更新桶与指针,恢复后继续推进。
    if (livePaused) return
    const iv = window.setInterval(() => {
      const level = levelRef.current?.() ?? 0
      setLastLevel(level)
      setBars(prev => [...prev.slice(1), Math.max(0, Math.min(1, level * 4))])
    }, LIVE_BUCKET_MS)
    return () => { window.clearInterval(iv) }
  }, [livePaused])
  // 已录区间沿窗口高亮推进(60s 滚动窗内按已录时长计填充)。
  const fillPct = Math.min(100, Math.round(liveDurationMs / LIVE_WINDOW_MS * 100))
  const lastPeakDb = lastLevel > 0 ? Math.max(1, Math.round(20 * Math.log10(lastLevel) * 10) / 10) : null
  return (
    <div className={String(css.tlWrap)} data-timeline="live">
      <div className={String(css.tlTitle)}>{t('timeline.liveTitle')}</div>
      <div className={css.tlMetaRow}>
        <Badge tone={livePaused ? 'warning' : 'info'} dot live={!livePaused}>{livePaused ? t('timeline.pausedBadge') : t('live.badge')}</Badge>
        <span className={css.keySet}>{clockMs(liveDurationMs)} · {liveSentenceCount} 句 · {liveCharCount} 字</span>
        {lastPeakDb !== null && <span className={css.keySet}>{t('timeline.peakNow', { db: String(lastPeakDb) })}</span>}
      </div>
      <div className={css.tlProgress} role="progressbar" aria-valuenow={fillPct} aria-valuemin={0} aria-valuemax={100}>
        <div className={css.tlProgressFill} style={{ width: `${fillPct}%` }} />
        <div className={css.tlPointer} style={{ left: `${fillPct}%` }} />
      </div>
      <div className={String(css.tlAxis) + ' ' + String(css.tlAxisLive)}>
        {bars.map((level, i) => (
          <div
            key={i}
            className={String(css.tlLiveBar) + (level > 0.05 ? '' : ' ' + String(css.tlBucketSilent))}
            style={{ height: `${Math.max(4, Math.round(level * 100))}%` }}
          />
        ))}
      </div>
    </div>
  )
}

const DAY_PAGE_SIZE = 5

function DayTimeline({ recordings = [], orgs = [], liveRecordingId = null, selectedId = null,
  onDeleteRecording, onSelectRecording, t }: VoiceTimelineProps) {
  // 历史会话列表:全部会话(含历史),录音中会话置顶,其余按开始时间倒序;每页 5 条。
  const [pageNum, setPageNum] = useState(1)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const live = recordings.find(row => row.id === liveRecordingId)
  const rest = recordings
    .filter(row => row.id !== liveRecordingId)
    .sort((a, b) => (a.started_at < b.started_at ? 1 : -1))
  const rows = [...(live ? [live] : []), ...rest]
  // 再点已选中行 → 取消选中回最近会话(rest[0])。
  const latestId = rest[0]?.id ?? null
  const totalPages = Math.max(1, Math.ceil(rows.length / DAY_PAGE_SIZE))
  const safePage = Math.min(pageNum, totalPages)
  const pageRows = rows.slice((safePage - 1) * DAY_PAGE_SIZE, safePage * DAY_PAGE_SIZE)
  const orgName = (id: number | null): string => (id === null ? '—' : (orgs.find(org => org.id === id)?.name ?? '—'))
  const sizeOf = (bytes: number | null): string => (bytes === null ? '—' : (bytes / (1024 * 1024)).toFixed(1) + ' MB')
  if (rows.length === 0) {
    return (
      <div className={String(css.tlWrap)} data-timeline="day">
        <div className={String(css.tlTitle)}>{t('timeline.dayTitle')}</div>
        <div className={String(css.tlEmpty)}>{t('timeline.dayEmpty')}</div>
      </div>
    )
  }
  return (
    <div className={String(css.tlWrap)} data-timeline="day">
      <div className={String(css.tlTitle)}>{t('timeline.dayTitle')}</div>
      <div className={css.tlDayList}>
        <div className={css.tlDayHead} aria-hidden="true">
          <span>{t('list.date')}</span>
          <span>{t('list.name')}</span>
          <span>{t('list.recording')}</span>
          <span>{t('list.note')}</span>
          <span aria-hidden="true" />
        </div>
        {pageRows.map(row => (
          <div key={row.id} className={String(css.tlDayRowWrap) + (row.id === liveRecordingId ? ' ' + String(css.tlDayRowLive) : '')}>
            <button
              type="button"
              className={String(css.tlDayRow) + (row.id === selectedId ? ' ' + String(css.tlDayRowSelected) : '')}
              title={dayKeyOf(row.started_at) + ' · ' + clockMs(row.duration_ms)}
              onClick={() => onSelectRecording?.(row.id === selectedId ? (latestId ?? row.id) : row.id)}
            >
              <span className={css.tlDayCell}>
                {row.id === liveRecordingId && <span className={css.tlDayTop}>{t('list.liveTop')}</span>}
                {dayKeyOf(row.started_at)}
              </span>
              <span className={css.tlDayCell}>{row.title === '' ? t('list.noName') : row.title}</span>
              <span className={css.tlDayCell}>{clockMs(row.duration_ms)} · {sizeOf(row.audio_bytes)}</span>
              <span className={css.tlDayCell}>{orgName(row.org_id)}</span>
            </button>
            {row.id !== liveRecordingId && onDeleteRecording !== undefined && (
              <AlertDialog
                danger
                title={t('list.deleteTitle')}
                description={t('list.deleteConfirm', { name: row.title === '' ? t('list.noName') : row.title, dur: clockMs(row.duration_ms) })}
                confirmLabel={t('list.deleteGo')}
                cancelLabel={t('import.cancel')}
                onConfirm={() => { onDeleteRecording(row.id) }}
                open={deletingId === row.id}
                onOpenChange={(open) => { if (open) setDeletingId(row.id); else setDeletingId(null) }}
                trigger={
                  <button
                    type="button"
                    className={String(css.tlDayDelete)}
                    aria-label={t('list.deleteGo')}
                    title={t('list.deleteGo')}
                    onClick={(e) => { e.stopPropagation(); setDeletingId(row.id) }}
                  >
                    {t('list.deleteGo')}
                  </button>
                }
              />
            )}
          </div>
        ))}
      </div>
      {totalPages > 1 && (
        <div className={css.tlPager}>
          <button type="button" disabled={safePage <= 1} onClick={() => { setPageNum(safePage - 1) }}>{t('list.prevPage')}</button>
          <span className={css.tlPagerInfo}>{safePage} / {totalPages}</span>
          <button type="button" disabled={safePage >= totalPages} onClick={() => { setPageNum(safePage + 1) }}>{t('list.nextPage')}</button>
        </div>
      )}
      <div className={String(css.tlHint)}>{t('timeline.seekHint')}</div>
    </div>
  )
}
