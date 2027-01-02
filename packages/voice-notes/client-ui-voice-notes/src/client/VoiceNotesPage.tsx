/**
 * Voice notes page: affectUI visual domain (deviation declared in the README).
 * Pro components are unavailable without a key, so lists render as
 * kevinui-panel + own rows (no native table, C03) and stats render as an own
 * card grid. Stage 4 wires the classified items in: stats, category filters,
 * the detail drawer, and the in-page settings card.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Badge } from './affectui/badge.tsx'
import { Button } from './affectui/button.tsx'
import { AlertDialog, Dialog } from './affectui/dialog.tsx'
import { IconButton } from './affectui/icon-button.tsx'
import { Tooltip } from './affectui/tooltip.tsx'
import { Kbd } from './affectui/kbd.tsx'
import { NotificationStack, type Notice } from './affectui/notification-stack.tsx'
import { EmptyState } from './affectui/empty-state.tsx'
import { KevinuiDetailDrawer, type KevinuiDetailItem } from './affectui/kevinui-detail-drawer.tsx'
import { KevinuiFilterBar } from './affectui/kevinui-filter-bar.tsx'
import { KevinuiPanel } from './affectui/kevinui-panel.tsx'
import { KevinuiScreenShell } from './affectui/kevinui-screen-shell.tsx'
import { SegmentedControl } from './affectui/segmented-control.tsx'
import { Select } from './affectui/select.tsx'
import { TextField } from './affectui/text-field.tsx'
import tokens from './affectui/affectui-tokens.css?inline'
import { AudioPlayer, type AudioPlayerHandle } from './AudioPlayer.tsx'
import { VoiceTimeline } from './VoiceTimeline.tsx'
import { NS, overrideTranslator, type VoiceKey } from './locales.ts'
import type { ItemRow, RecordingRow, SegmentRow } from 'dsh-voice-notes'
import { SettingsCard, type SettingsFace } from './SettingsCard.tsx'
import { CalendarGrid } from './CalendarGrid.tsx'
import { formatShortInTz, todayKey, TIMEZONES } from './timezone.ts'
import type { CategoryFace, CategoryInitFace, CategoryPatchFace, OrgFace, StreamingStatusWireFace } from './page-store.ts'
import { DragOverlay, ImportDialog, ImportPanel, type ImportTask } from './ImportDialog.tsx'
import css from './VoiceNotesPage.module.css'

/** Entry-injected store, session actions, and navigation. */
export interface VoiceNotesPageInjected {
  hooks: { voiceNotes: HostObservable<VoiceNotesStateFace> }
  actions: {
    startNotes(): Promise<void>
    pauseNotes(): void
    resumeNotes(): void
    liveLevel(): number
    liveElapsed(): number
    stopNotes(): Promise<void>
    select(recordingId: number): Promise<void>
    deleteRecording(recordingId: number): Promise<void>
    reviewMerge(rec: number): Promise<{ applied: number; merges: number; retitles: number }>
    rollbackMerge(rec: number): Promise<number>
    deleteItem(id: number): Promise<void>
    deleteSegment(rec: number, seq: number): Promise<number[]>
    refresh(): Promise<void>
    searchNotes(query: string): Promise<{ segments: SegmentRow[]; items: ItemRow[] }>
    exportItems(): Promise<{ md: string; json: string; csv: string }>
    backupDb(): Promise<string>
    deleteAllData(): Promise<void>
    deleteRecording(recordingId: number): Promise<void>
    loadCategories(): Promise<void>
    createCategory(init: CategoryInitFace): Promise<void>
    updateCategory(key: string, patch: CategoryPatchFace): Promise<void>
    deleteCategory(key: string): Promise<number>
    openModelFeed(): void
    streamingStatus(): Promise<StreamingStatusWireFace | null>
    streamingPrepare(): Promise<boolean>
    loadOrgs(): Promise<void>
    selectOrg(orgId: number | null): void
    createOrg(name: string, note?: string): Promise<void>
    updateOrg(id: number, patch: { name?: string; note?: string | null }): Promise<void>
    deleteOrg(id: number): Promise<{ recordings: number; items: number }>
    setRecordingOrg(rec: number, orgId: number | null): Promise<void>
    setItemsOrg(ids: number[], orgId: number | null): Promise<void>
    classifyPending(recordingId: number): Promise<void>
    updateItem(id: number, patch: {
      category?: string
      status?: 'auto' | 'confirmed' | 'edited' | 'dismissed'
      title?: string
      detail?: string | null
      confidence?: number
      due_date?: string | null
      priority?: 'high' | 'medium' | 'low' | null
    }): Promise<void>
    saveSettings(patch: {
      autoClassify?: boolean
      confidenceThreshold?: number
      windowSilenceMs?: number
      windowChars?: number
      classifyRules?: boolean
      uiLanguage?: 'auto' | 'zh' | 'en'
      displayTimezone?: string
      streaming?: { enabled?: boolean; model?: string }
      speaker?: { enabled?: boolean; threshold?: number }
      classifyModel?: {
        mode?: 'dsh' | 'custom'
        provider?: string | null
        model?: string | null
        baseUrl?: string | null
        apiKey?: string | null
      }
    }): Promise<void>
    testSettings(): Promise<{ ok: boolean; ms?: number; message: string }>
    loadSettings(): Promise<SettingsFace | null>
    enqueueImports(files: File[]): void
    setDragOver(active: boolean): void
    cancelImport(recordingId: number): void
    retryImport(recordingId: number): void
    removeImportCard(queueIndex: number): void
    clearStreamingNotice(): void
    exportRecording(recordingId: number, format: 'srt' | 'vtt' | 'txt', downloadName: string): Promise<void>
    clearImportDone(): void
  }
}

/** Method set the page calls (injected next to the snapshot hooks). */
export interface VoiceNotesStateFaceMethods {
  updateItem(id: number, patch: {
    category?: 'todo' | 'project' | 'report' | 'other'
    status?: 'auto' | 'confirmed' | 'edited' | 'dismissed'
    title?: string
    detail?: string | null
    confidence?: number
    due_date?: string | null
    priority?: 'high' | 'medium' | 'low' | null
  }): Promise<void>
  classifyNow(recordingId: number): Promise<void>
  saveSettings(patch: {
    autoClassify?: boolean
    confidenceThreshold?: number
    windowSilenceMs?: number
    windowChars?: number
    classifyRules?: boolean
    uiLanguage?: 'auto' | 'zh' | 'en'
    displayTimezone?: string
    streaming?: { enabled?: boolean; model?: string }
    speaker?: { enabled?: boolean; threshold?: number }
    classifyModel?: {
      mode?: 'dsh' | 'custom'
      provider?: string | null
      model?: string | null
      baseUrl?: string | null
      apiKey?: string | null
    }
  }): Promise<void>
  testSettings(): Promise<{ ok: boolean; ms?: number; message: string }>
  loadSettings(): Promise<{
    rulesEnabled: boolean
    autoClassify: boolean
    confidenceThreshold: number
    windowSilenceMs: number
    windowChars: number
    mode: 'dsh' | 'custom'
    provider: string
    model: string
    baseUrl: string
    apiKeySet: boolean
  } | null>
  enqueueImports(files: File[]): void
  setDragOver(active: boolean): void
  cancelImport(recordingId: number): void
  retryImport(recordingId: number): void
  removeImportCard(queueIndex: number): void
  exportRecording(recordingId: number, format: 'srt' | 'vtt' | 'txt', downloadName: string): Promise<void>
}

/** The store slice the page reads (data plus the method set). */
export type VoiceNotesStateFace = VoiceNotesStateFaceData & VoiceNotesStateFaceMethods

/** Data-only snapshot shape. */
export interface VoiceNotesStateFaceData {
  recordings: RecordingRow[]
  selectedId: number | null
  segments: SegmentRow[]
  pendingSeqs: number[]
  items: ItemRow[]
  live: LiveFace | null
  speechConnected: boolean
  speechError: string | null
  options: SessionOptionsFace | null
  recoveredIds: number[] | null
  classifyNotice: string | null
  importDone: { sentences: number; todos: number } | null
  error: string | null
  imports: ImportTask[]
  dragOver: boolean
  displayTimezone: string
  uiLanguage: 'auto' | 'zh' | 'en'
  splitFallback: boolean
  livePartial: { seq: number; text: string } | null
  streamingNotice: { reason: 'disabled' | 'unavailable' | 'error'; message?: string } | null
  modelEvent: { phase: 'preparing' | 'downloading' | 'ready' | 'error'; resource: string; percent?: number; message?: string } | null
  categories: CategoryFace[]
  orgs: OrgFace[]
  selectedOrgId: number | null
  enqueueImports(files: File[]): void
  setDragOver(active: boolean): void
  cancelImport(recordingId: number): void
  retryImport(recordingId: number): void
  removeImportCard(queueIndex: number): void
  exportRecording(recordingId: number, format: 'srt' | 'vtt' | 'txt', downloadName: string): Promise<void>
}

/** Client-facing options snapshot. */
export interface SessionOptionsFace {
  uploadChunkSeconds: number
  autoClassify: boolean
  confidenceThreshold: number
}

/** Live banner facts. */
export interface LiveFace {
  recordingId: number
  paused: boolean
  durationMs: number
  sentenceCount: number
  charCount: number
  savedBytes: number
}

/** Page props from the keyed `main` slot. */
export type VoiceNotesPageProps = PropsLocale<typeof NS> & InjectFace<VoiceNotesPageInjected>

type SourceFilter = 'all' | 'live' | 'import'
type DateFilter = 'all' | 'today' | '7d' | '30d'
/** `pending` is a UI pseudo-bucket (auto below threshold); the rest are category keys. */
type CategoryFilter = string
type PageView = 'list' | 'settings' | 'search' | 'calendar'

/** The builtin category keys (mirrors the host seed; a value copy keeps the client bundle pure). */
const BUILTIN_KEYS = ['todo', 'project', 'report', 'other'] as const

/** Localize one category key: builtin via the dictionary, custom via its label. */
function categoryLabel(cat: string, categories: readonly CategoryFace[], t: (key: VoiceKey) => string): string {
  if ((BUILTIN_KEYS as readonly string[]).includes(cat)) return t(`cat.${cat}` as VoiceKey)
  return categories.find(entry => entry.key === cat)?.label ?? cat
}

/** Badge tone for one category key; custom tones map with a neutral fallback. */
function categoryTone(cat: string, categories: readonly CategoryFace[]): 'warning' | 'info' | 'success' | 'neutral' {
  const tone = cat === 'todo' ? 'warning' : cat === 'project' ? 'info' : cat === 'report' ? 'success' : categories.find(entry => entry.key === cat)?.tone
  return tone === 'warning' || tone === 'info' || tone === 'success' ? tone : 'neutral'
}

/** Speaker badge tone palette (session-scoped index → cycling color). */
const SPEAKER_TONES = ['info', 'success', 'warning', 'neutral'] as const
function speakerTone(speaker: number | null): 'info' | 'success' | 'warning' | 'neutral' {
  if (speaker === null) return 'neutral'
  return SPEAKER_TONES[(speaker - 1) % SPEAKER_TONES.length] ?? 'neutral'
}

/** Localize ms as m:ss. */
function clock(ms: number): string {
  const total = Math.floor(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** Whether a recording's started_at matches the date filter. */
function withinDate(startedAt: string, filter: DateFilter): boolean {
  if (filter === 'all') return true
  const started = new Date(startedAt).getTime()
  if (Number.isNaN(started)) return false
  const now = Date.now()
  if (filter === 'today') return now - started < 24 * 3600 * 1000
  if (filter === '7d') return now - started < 7 * 24 * 3600 * 1000
  return now - started < 30 * 24 * 3600 * 1000
}

/** 统计卡弹窗行内操作钮字形(line art,currentColor 继承钮色)。 */
const ICONS = {
  edit: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  ),
  dismiss: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" /><path d="M5.6 5.6l12.8 12.8" />
    </svg>
  ),
  delete: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M6 6l1 14h10l1-14" />
    </svg>
  ),
}

/** Awaiting-confirmation test: auto status below the confidence threshold. */
function isPending(item: ItemRow, threshold: number): boolean {
  return item.status === 'auto' && item.confidence < threshold
}

/** Whether the item was created today. */
function createdToday(item: ItemRow): boolean {
  const created = new Date(item.created_at).getTime()
  return !Number.isNaN(created) && Date.now() - created < 24 * 3600 * 1000
}

/** Render the voice notes page on the keyed main panel. */
export function VoiceNotesPage({ useVoiceNotes, actions: page, t: injectedT }: VoiceNotesPageProps) {
  // Zero-inject profile fallback: without the locale service the injected t is
  // absent; degrade to a key-returning translator so the page still renders.
  const state = useVoiceNotes(value => value)
  // 语言覆盖层:uiLanguage 显式 zh/en 时用插件字典直译;auto 跟随宿主注入。
  const t = useMemo(
    () => overrideTranslator(state.uiLanguage, injectedT) ?? injectedT,
    [state.uiLanguage, injectedT],
  )
  const [view, setView] = useState<PageView>('list')
  const [source, setSource] = useState<SourceFilter>('all')
  const [date, setDate] = useState<DateFilter>('today')
  const [keyword, setKeyword] = useState('')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [currentMs, setCurrentMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  /** 一期 #6:导入完成通知堆叠(notification-stack),4s 自动消退口径保留。 */
  const [notices, setNotices] = useState<Notice[]>([])
  const noticeTimers = useRef<ReturnType<typeof setTimeout>[]>([])
  const [drawerItem, setDrawerItem] = useState<ItemRow | null>(null)
  // 行级删除的双重确认目标:待删条目 / 待删段落(按 recording+seq 定位)。
  const [delItem, setDelItem] = useState<ItemRow | null>(null)
  /** 统计卡弹窗行内危险操作二次确认(丢弃/删除),与条目列表删除确认同模式。 */
  const [statDismissItem, setStatDismissItem] = useState<ItemRow | null>(null)
  const [statDeleteItem, setStatDeleteItem] = useState<ItemRow | null>(null)
  const [delSeg, setDelSeg] = useState<SegmentRow | null>(null)
  // 统计卡弹窗:null 关闭;kind = 弹窗打开的统计维度(todo/project/report/pending/custom:<key>)。
  const [statDialog, setStatDialog] = useState<{ kind: string; label: string } | null>(null)
  const [statDialogMax, setStatDialogMax] = useState(false)
  const [editingStatItem, setEditingStatItem] = useState<number | null>(null)
  const [editingStatTitle, setEditingStatTitle] = useState('')
  const [mergeReviewing, setMergeReviewing] = useState(false)
  const [settingsFace, setSettingsFace] = useState<SettingsFace | null>(null)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  // 日历视图:默认选中今日。
  useEffect(() => {
    if (view !== 'calendar' || selectedDate !== null) return
    setSelectedDate(todayKey(state.displayTimezone || 'system'))
  }, [view, selectedDate, state.displayTimezone])
  const [searchHits, setSearchHits] = useState<{ segments: SegmentRow[]; items: ItemRow[] } | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  /** Transcript rows picked for clip export (phase-4 片段导出). */
  const [selectedSegIds, setSelectedSegIds] = useState<number[]>([])
  /** Phase-6: streaming engine status snapshot taken when the settings view opens. */
  const [streamingStatusFace, setStreamingStatusFace] = useState<StreamingStatusWireFace | null>(null)
  /** 录音中 1s tick:驱动本地时钟已录时长走秒(宿主 stats 只在停止时发布一次)。 */
  const [, setClockTick] = useState(0)
  const playerRef = useRef<AudioPlayerHandle | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  /** Flash a toast for 4s (delete confirmations); any prior timer is reset. */
  const flashToast = (message: string): void => {
    setToast(message)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => { setToast(null) }, 4000)
  }

  /** 统计卡弹窗:确认丢弃 → status=dismissed + Toast;确认删除 → RPC + Toast。 */
  const confirmStatDismiss = (): void => {
    if (statDismissItem === null) return
    const id = statDismissItem.id
    setStatDismissItem(null)
    void page.updateItem(id, { status: 'dismissed' }).then(() => { flashToast(t('statDialog.dismissedToast')) }, () => undefined)
  }
  const confirmStatDelete = (): void => {
    if (statDeleteItem === null) return
    const id = statDeleteItem.id
    if (drawerItem?.id === id) setDrawerItem(null)
    setStatDeleteItem(null)
    void page.deleteItem(id).then(() => { flashToast(t('statDialog.deletedToast')) }, () => undefined)
  }

  /** 行级删除确认(条目):关闭引用中的抽屉 → RPC → 行移除 + Toast。 */
  const confirmDeleteItem = (): void => {
    if (delItem === null) return
    const id = delItem.id
    if (drawerItem?.id === id) setDrawerItem(null)
    setDelItem(null)
    void page.deleteItem(id).then(() => { flashToast(t('items.deletedToast')) }, () => undefined)
  }

  /** 行级删除确认(段落):宿主级联清理条目;被级联删除的条目若开着抽屉则同步关闭。 */
  const confirmDeleteSegment = (): void => {
    if (delSeg === null) return
    const { recording_id: rec, seq, id } = delSeg
    setSelectedSegIds(ids => ids.filter(picked => picked !== id))
    setDelSeg(null)
    void page.deleteSegment(rec, seq).then((cascadedItemIds) => {
      if (drawerItem !== null && cascadedItemIds.includes(drawerItem.id)) setDrawerItem(null)
      flashToast(t('row.deletedToast'))
    }, () => undefined)
  }

  const liveActive = state.live !== null
  const livePaused = state.live?.paused ?? false
  const liveRecordingId = state.live?.recordingId ?? -1
  useEffect(() => {
    if (!liveActive) return
    const timer = setInterval(() => { setClockTick(t => t + 1) }, 1000)
    return () => { clearInterval(timer) }
  }, [liveActive, livePaused, liveRecordingId])
  // 暂停冻结:tick 停走后仍要刷新一次显示,把已录时长定格。
  const liveElapsed = liveActive ? page.liveElapsed() : 0

  const threshold = state.options?.confidenceThreshold ?? 0.75
  const audioUrl = state.selectedId !== null && state.recordings.some(row => row.id === state.selectedId && row.audio_path !== null)
    ? `/voice-notes/audio/${state.selectedId}.wav`
    : null
  const displayTz = state.displayTimezone || 'system'
  const searchSegments = useMemo(
    () => state.segments.filter(segment => keyword.trim() === '' || segment.text.includes(keyword.trim())),
    [state.segments, keyword],
  )
  const pendingSeqs = state.live !== null && state.live.recordingId === state.selectedId ? state.pendingSeqs : []

  // Toasts: recovery + classification failure notices.
  useEffect(() => {
    const notice = state.classifyNotice !== null
      ? t('classify.failed')
      : state.recoveredIds !== null && state.recoveredIds.length > 0
        ? t('mic.recovered')
        : state.splitFallback
          ? t('live.hostSplitFallback')
          : state.streamingNotice !== null
            ? t(`streaming.fallback.${state.streamingNotice.reason}`, state.streamingNotice.message !== undefined ? { detail: state.streamingNotice.message } : {})
            : null
    if (notice === null) return
    setToast(notice)
    if (state.streamingNotice !== null) page.clearStreamingNotice()
    toastTimer.current = setTimeout(() => { setToast(null) }, 4000)
    return () => { clearTimeout(toastTimer.current) }
  }, [state.classifyNotice, state.recoveredIds, state.splitFallback, state.streamingNotice, t])

  // 一期 #6:导入完成 → notification-stack(堆叠不互顶,4s 自动消退口径保留)。
  useEffect(() => {
    if (state.importDone === null) return
    const done = state.importDone
    const id = `imp-${Date.now()}`
    setNotices(current => [...current, {
      id,
      title: t('import.doneTitle'),
      text: t('import.doneToast', { n: String(done.sentences), m: String(done.todos) }),
    }])
    page.clearImportDone()
    // timer 不进本 effect cleanup:clearImportDone 会让 deps 变化重跑并误清 4s 计时;统一在卸载时清。
    noticeTimers.current.push(setTimeout(() => { setNotices(current => current.filter(n => n.id !== id)) }, 4000))
  }, [state.importDone, t])
  useEffect(() => () => { noticeTimers.current.forEach(clearTimeout) }, [])

  // Clip selection follows the shown session.
  useEffect(() => { setSelectedSegIds([]) }, [state.selectedId])

  // M7: mirror the shell's dark theme onto the kvoice root (body[data-ds-dark-theme]).
  // rootRef.current is read inside apply() so a view switch that mounts a new
  // root element is picked up by the MutationObserver without re-running this
  // effect; deps [view] additionally re-applies on the fresh root immediately.
  const rootRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const apply = (): void => {
      const root = rootRef.current
      if (root === null) return
      const dark = document.body.hasAttribute('data-ds-dark-theme')
        || document.body.dataset['dsDarkTheme'] === 'true'
        || document.body.parentElement?.classList.contains('dark') === true
      root.classList.toggle('dark', dark)
    }
    apply()
    const observer = new MutationObserver(apply)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
    return () => { observer.disconnect() }
  }, [view])

  // Settings view loads its face once per open (plus the model feed for the engine panel).
  // deps 只能是 [view]:effect 内 loadOrgs 每次 patch 新 orgs 数组 → state 引用变 →
  // 若把 state 放进 deps 则 effect 每 ~10ms 重跑,设置卡本地修改被 face 值即时冲掉
  // (用户实测「设置页全部字段不可修改」的根因)。
  useEffect(() => {
    if (view !== 'settings') return
    void page.loadSettings().then((face) => { setSettingsFace(face) }).catch(() => { setSettingsFace(null) })
    page.openModelFeed()
    void page.streamingStatus().then((status) => { setStreamingStatusFace(status) }).catch(() => { setStreamingStatusFace(null) })
    void page.loadOrgs().catch(() => undefined)
  }, [view])

  // Search view: host FTS/LIKE query, debounced 250 ms and cancellation-safe.
  useEffect(() => {
    if (view !== 'search') return
    const query = keyword.trim()
    if (query === '') { setSearchHits(null); return }
    let cancelled = false
    const timer = setTimeout(() => {
      void page.searchNotes(query)
        .then((result) => { if (!cancelled) setSearchHits(result) })
        .catch(() => { if (!cancelled) setSearchHits({ segments: [], items: [] }) })
    }, 250)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [view, keyword, page])

  const selected = state.recordings.find(row => row.id === state.selectedId) ?? null
  const filteredRecordings = useMemo(
    () => state.recordings.filter(row =>
      (source === 'all' || row.source === source)
      && withinDate(row.started_at, date)
      && (state.selectedOrgId === null || row.org_id === state.selectedOrgId)),
    [state.recordings, source, date, state.selectedOrgId],
  )
  const sessionItems = useMemo(
    () => state.items.filter(item => state.selectedId !== null && item.recording_id === state.selectedId),
    [state.items, state.selectedId],
  )
  const filteredItems = useMemo(() => sessionItems.filter((item) => {
    if (state.selectedOrgId !== null && item.org_id !== state.selectedOrgId) return false
    if (category === 'pending') return isPending(item, threshold)
    if (category !== 'all' && item.category !== category) return false
    return keyword.trim() === '' || item.title.includes(keyword.trim())
  }), [sessionItems, category, keyword, threshold, state.selectedOrgId])

  const [itemsPage, setItemsPage] = useState(1)
  const itemsTotalPages = Math.max(1, Math.ceil(filteredItems.length / 10))
  useEffect(() => { setItemsPage(1) }, [category, state.selectedId])
  const pagedItems = filteredItems.slice((itemsPage - 1) * 10, itemsPage * 10)
  const todayItems = state.items.filter(item => createdToday(item) && (state.selectedOrgId === null || item.org_id === state.selectedOrgId))
  const stats = {
    todo: todayItems.filter(item => item.category === 'todo').length,
    project: todayItems.filter(item => item.category === 'project').length,
    report: todayItems.filter(item => item.category === 'report').length,
    pending: state.items.filter(item => isPending(item, threshold)).length,
  }
  /** 统计卡弹窗清单:与统计卡完全同源的数据集(今日四卡=todayItems;待确认=全局 isPending)。 */
  const statDialogItems = useMemo(() => {
    if (statDialog === null) return []
    if (statDialog.kind === 'pending') return state.items.filter(item => isPending(item, threshold))
    const catKey = statDialog.kind.startsWith('custom:') ? statDialog.kind.slice(7) : statDialog.kind
    return todayItems.filter(item => item.category === catKey)
  }, [statDialog, todayItems, state.items, threshold])
  /** 今日计数 per custom category (dynamic stat cards, phase-4 自定义类别). */
  const customCategoryCounts = new Map<string, number>(
    state.categories.filter(cat => cat.builtin === 0).map(cat => [cat.key, todayItems.filter(item => item.category === cat.key).length]),
  )
  /** Selected transcript span for clip export (min start → max end). */
  const selectedSegments = state.segments.filter(segment => selectedSegIds.includes(segment.id))
  const clip = selectedSegments.length > 0
    ? {
      fromMs: Math.min(...selectedSegments.map(segment => segment.start_ms)),
      toMs: Math.max(...selectedSegments.map(segment => segment.end_ms)),
    }
    : null

  // Transcript rows of the list view: the selected session's segments that
  // match the keyword filter (the search view queries the host instead).
  const visibleSegments = searchSegments

  // 质量轮 Phase B:润色稿/原文对照开关(有润色内容才可切)。
  const hasPolished = visibleSegments.some(segment => segment.polished !== null && segment.polished !== '')
  const [polishView, setPolishView] = useState(true)
  // 碎片合并展示(纯展示层):<2s 且 <4 字的短段并入前一段,存储不动。
  const displayRows = useMemo(() => {
    const rows: Array<{ id: number; seq: number; startMs: number; endMs: number; text: string; placeholder: boolean; ids: number[] }> = []
    for (const segment of visibleSegments) {
      const text = polishView && segment.polished !== null && segment.polished !== '' ? segment.polished : segment.text
      const placeholder: boolean = segment.text === '[未识别]'
      const short = segment.end_ms - segment.start_ms < 2000 && segment.text.length < 4
      const prev = rows[rows.length - 1]
      if (short && !placeholder && prev !== undefined) {
        prev.text += ' ' + segment.text
        prev.endMs = Math.max(prev.endMs, segment.end_ms)
        prev.ids.push(segment.id)
        continue
      }
      rows.push({
        id: segment.id, seq: segment.seq, startMs: segment.start_ms, endMs: segment.end_ms,
        text, placeholder, ids: [segment.id],
      })
    }
    return rows
  }, [visibleSegments, polishView])


  /** 质量轮 Phase B:条目来源徽标文案——LLM 产出/规则命中/LLM 失败回退。 */
  const itemSourceBadge = (item: ItemRow): { label: string; tone: 'info' | 'neutral' | 'warning' } => {
    let fallback = false
    try {
      const parsedDetail: unknown = JSON.parse(item.detail ?? '{}')
      fallback = (parsedDetail as { fallback?: unknown }).fallback === true
    } catch { fallback = false }
    if (fallback) return { label: t('item.sourceFallback'), tone: 'warning' }
    if (item.source === 'llm') return { label: 'LLM', tone: 'info' }
    return { label: t('item.sourceRule'), tone: 'neutral' }
  }

  // D1: segment → category tag mapping (items carry segment_ids JSON)
  const segmentCategory = useMemo(() => {
    const map = new Map<number, ItemRow['category']>()
    for (const item of state.items) {
      try {
        const ids = JSON.parse(item.segment_ids) as number[]
        for (const id of ids) map.set(id, item.category)
      } catch { /* malformed segment_ids */ }
    }
    return map
  }, [state.items])

  const drawerSegments = useMemo(() => {
    if (drawerItem === null) return []
    const ids: number[] = JSON.parse(drawerItem.segment_ids) as number[]
    return state.segments.filter(segment => ids.includes(segment.id)).sort((left, right) => left.seq - right.seq)
  }, [drawerItem, state.segments])

  /** Phase-6 说话人分离: the drawer subtitle carries the utterance's speaker set. */
  const drawerSpeakers = useMemo(() => {
    if (drawerItem === null) return [] as number[]
    const speakers = new Set<number>()
    for (const segment of drawerSegments) {
      if (segment.speaker !== null) speakers.add(segment.speaker)
    }
    return [...speakers].sort((left, right) => left - right)
  }, [drawerItem, drawerSegments])
  const drawerSpeakersText = drawerSpeakers.length === 0
    ? ''
    : drawerSpeakers.map(speaker => t('speaker.label', { n: String(speaker) })).join('、')

  const drawerFields = useMemo((): KevinuiDetailItem[] => {
    if (drawerItem === null) return []
    const detail: Record<string, unknown> = (() => {
      try { return JSON.parse(drawerItem.detail ?? '{}') as Record<string, unknown> } catch { return {} }
    })()
    const fields: KevinuiDetailItem[] = []
    const put = (label: string, value: unknown): void => {
      if (value === undefined || value === null || value === '') return
      fields.push({ label, value: typeof value === 'string' ? value : JSON.stringify(value) })
    }
    put(t('drawer.due'), drawerItem.due_date)
    put(t('drawer.priority'), drawerItem.priority)
    put(t('drawer.assignee'), detail['assignee'])
    put(t('drawer.project'), detail['project_name'])
    put(t('drawer.status'), detail['status'])
    put(t('drawer.audience'), detail['audience'])
    put(t('drawer.note'), detail['note'])
    put(t('drawer.origin'), detail['context'] ?? detail['summary'])
    return fields
  }, [drawerItem, t])

  const actionsBar = (
    <>
      <Button variant="secondary" size="sm" onClick={() => { setImportOpen(true) }}>
        ⬆ {t('action.import')}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => { setView(view === 'search' ? 'list' : 'search') }}>
        🔍
      </Button>
      <Button variant="ghost" size="sm" onClick={() => { setView(view === 'calendar' ? 'list' : 'calendar') }}>
        📅
      </Button>
      <Button variant="ghost" size="sm" onClick={() => { setView(view === 'settings' ? 'list' : 'settings') }}>
        {view === 'settings' ? t('action.back') : t('action.settings')}
      </Button>
      {state.live === null
        ? <Button variant="primary" size="sm" onClick={() => { void page.startNotes() }} disabled={!state.speechConnected}>
          ● {t('action.record')}
        </Button>
        : <>
          <Button variant="ghost" size="sm" onClick={() => { page.pauseNotes() }} disabled={state.live.paused}>
            ⏸ {t('action.pause')}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => { page.resumeNotes() }} disabled={!state.live.paused}>
            ▶ {t('action.resume')}
          </Button>
          <Button variant="primary" size="sm" onClick={() => { void page.stopNotes() }}>
            ■ {t('action.stop')}
          </Button>
        </>}
    </>
  )

  if (view === 'settings' && settingsFace !== null) {
    return (
      <div ref={rootRef} className={`kvoice ${css.page}`} data-look="clean" data-has-sidebar>
        <style>{tokens}</style>
        <KevinuiScreenShell title={t('settings.title')} subtitle={t('settings.subtitle')} actions={actionsBar}>
          <SettingsCard
            face={settingsFace}
            pendingCount={stats.pending}
            t={t}
            timezones={TIMEZONES}
            onSave={async (patch) => {
              await page.saveSettings(patch)
              setSettingsFace(await page.loadSettings())
              await page.refresh()
            }}
            onLanguageChange={async (lang) => {
              await page.saveSettings({ uiLanguage: lang })
              setSettingsFace(await page.loadSettings())
              await page.refresh()
            }}
            onTest={async () => await page.testSettings()}
            onClassifyNow={() => page.classifyPending(state.selectedId ?? 0)}
            onExportItems={async () => await page.exportItems()}
            onBackup={async () => await page.backupDb()}
            onDeleteAll={async () => { await page.deleteAllData() }}
            categories={state.categories}
            onCategoryCreate={async (init) => { await page.createCategory(init) }}
            onCategoryUpdate={async (key, patch) => { await page.updateCategory(key, patch) }}
            onCategoryDelete={async (key) => {
              const reassigned = await page.deleteCategory(key)
              if (reassigned > 0) setToast(t('cat.reassigned', { n: String(reassigned) }))
            }}
            streamingStatus={streamingStatusFace}
            modelEvent={state.modelEvent}
            onPrepareStreaming={async () => await page.streamingPrepare()}
            orgs={state.orgs}
            onOrgCreate={async (name, note) => { await page.createOrg(name, note) }}
            onOrgUpdate={async (id, patch) => { await page.updateOrg(id, patch) }}
            onOrgDelete={async id => await page.deleteOrg(id)}
          />
        </KevinuiScreenShell>
      </div>
    )
  }

  if (view === 'calendar') {
    const dayRecordings = selectedDate === null
      ? []
      : state.recordings.filter(rec => todayKey(displayTz, rec.started_at) === selectedDate)
    return (
      <div ref={rootRef} className={`kvoice ${css.page}`} data-look="clean" data-has-sidebar>
        <style>{tokens}</style>
        <KevinuiScreenShell title={t('calendar.title')} subtitle={t('calendar.subtitle')} actions={actionsBar}>
          <CalendarGrid
            recordings={state.recordings}
            tz={displayTz}
            t={t}
            onSelectDate={(dateKey) => { setSelectedDate(dateKey) }}
          />
          {selectedDate !== null && (
            <div className={css.rows}>
              {dayRecordings.length === 0
                ? <div className={css.searchNoResults}>{t('calendar.dayEmpty', { date: selectedDate })}</div>
                : dayRecordings.map(rec => (
                  <button key={rec.id} type="button" className={css.itemRow} onClick={() => { setSelectedDate(null); setView('list'); void page.select(rec.id) }}>
                    <span className={css.rowTime}>{formatShortInTz(rec.started_at, displayTz)}</span>
                    <span className={css.itemTitle}>{rec.title}</span>
                    <span className={css.rowTime}>{clock(rec.duration_ms)}</span>
                  </button>
                ))}
            </div>
          )}
        </KevinuiScreenShell>
      </div>
    )
  }

  if (view === 'search') {
    const query = keyword.trim()
    // M7: the search view honors the org filter too.
    const inOrg = (orgId: number | null): boolean => state.selectedOrgId === null || orgId === state.selectedOrgId
    const hitSegments = (searchHits?.segments ?? []).filter((segment) => {
      const rec = state.recordings.find(row => row.id === segment.recording_id)
      return inOrg(rec?.org_id ?? null)
    })
    const hitItems = (searchHits?.items ?? []).filter(item => inOrg(item.org_id))
    return (
      <div ref={rootRef} className={`kvoice ${css.page}`} data-look="clean" data-has-sidebar>
        <style>{tokens}</style>
        <KevinuiScreenShell
          title={t('search.title')}
          subtitle={t('search.subtitle', { n: String(hitSegments.length + hitItems.length) })}
          actions={actionsBar}
          filters={(
            <KevinuiFilterBar
              fields={[
                { label: t('filter.search'), span: 3, children: (
                  <TextField value={keyword} autoFocus onChange={(event) => { setKeyword(event.currentTarget.value) }} placeholder={t('filter.searchPlaceholder')} />
                ) },
              ]}
            />
          )}
        >
          {query === ''
            ? <div className={css.searchNoResults}>{t('search.empty')}</div>
            : hitSegments.length + hitItems.length === 0
              ? <div className={css.searchNoResults}>{t('search.noResults', { q: query })}</div>
              : (
                <div className={css.rows}>
                  {hitSegments.map((segment) => {
                    const rec = state.recordings.find(row => row.id === segment.recording_id)
                    return (
                      <button
                        key={`s${segment.id}`}
                        type="button"
                        className={css.itemRow}
                        onClick={() => { setView('list'); void page.select(segment.recording_id) }}
                      >
                        <span className={css.rowTime}>{rec !== undefined ? formatShortInTz(rec.started_at, displayTz) : ''}</span>
                        <span className={css.itemTitle}>{segment.text}</span>
                        <span className={css.rowTime}>{rec?.title ?? ''}</span>
                      </button>
                    )
                  })}
                  {hitItems.map(item => (
                    <button
                      key={`i${item.id}`}
                      type="button"
                      className={css.itemRow}
                      onClick={() => {
                        setView('list')
                        if (item.recording_id !== null) void page.select(item.recording_id)
                      }}
                    >
                      <span className={css.rowTime}>{categoryLabel(item.category, state.categories, t)}</span>
                      <span className={css.itemTitle}>{item.title}</span>
                      <span className={css.rowTime} />
                    </button>
                  ))}
                </div>
              )}
        </KevinuiScreenShell>
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      className={`kvoice ${css.page}`}
      data-look="clean"
      data-has-sidebar
      data-stat-dlg-max={statDialogMax || undefined}
      onDragOver={(event) => { event.preventDefault(); page.setDragOver(state.dragOver) }}
      onDragLeave={() => { page.setDragOver(false) }}
      onDrop={(event) => {
        event.preventDefault()
        page.setDragOver(false)
        const files = Array.from(event.dataTransfer.files).filter(file => file.type.startsWith('audio/') || /\.(wav|mp3|m4a|ogg|flac|webm)$/i.test(file.name))
        if (files.length > 0) page.enqueueImports(files)
      }}
    >
      <style>{tokens}</style>
      <DragOverlay visible={state.dragOver} t={t} />
      <KevinuiScreenShell
        title={t('page.title')}
        subtitle={state.live !== null
          ? `${t('live.badge')} ${clock(liveElapsed)} · ${t('live.sentences', { n: String(state.live.sentenceCount), chars: String(state.live.charCount) })}`
          : t('page.subtitle')}
        actions={actionsBar}
        filters={(
          <KevinuiFilterBar
            fields={[
              { label: t('filter.org'), children: (
                <SegmentedControl
                  value={state.selectedOrgId === null ? 'all' : String(state.selectedOrgId)}
                  onChange={(value) => { page.selectOrg(value === 'all' ? null : Number(value)) }}
                  options={[
                    { value: 'all', label: t('filter.orgAll') },
                    ...state.orgs.map(org => ({ value: String(org.id), label: org.name })),
                  ]}
                />
              ) },
              { label: t('filter.source'), children: (
                <SegmentedControl
                  value={source}
                  onChange={setSource}
                  options={[
                    { value: 'all', label: t('filter.sourceAll') },
                    { value: 'live', label: t('filter.sourceLive') },
                    { value: 'import', label: t('filter.sourceImport') },
                  ]}
                />
              ) },
              { label: t('filter.date'), children: (
                <SegmentedControl
                  value={date}
                  onChange={setDate}
                  options={[
                    { value: 'all', label: t('filter.dateAll') },
                    { value: 'today', label: t('filter.dateToday') },
                    { value: '7d', label: t('filter.date7') },
                    { value: '30d', label: t('filter.date30') },
                  ]}
                />
              ) },

            ]}
          />
        )}
        footer={(
          <>
            <span>
              {t('footer.count', {
                total: String(visibleSegments.length + pendingSeqs.length),
                done: String(visibleSegments.length),
                pending: String(pendingSeqs.length),
              })}
            </span>
            <span>{t('footer.audio')}</span>
            {state.options !== null && (
              <span>{t('live.saved', { mb: ((state.live?.savedBytes ?? 0) / (1024 * 1024)).toFixed(1), seconds: String(state.options.uploadChunkSeconds) })}</span>
            )}
          </>
        )}
      >
        <div className={css.stats}>
          {([
            ['stats.todo', stats.todo, 'todo'], ['stats.project', stats.project, 'project'],
            ['stats.report', stats.report, 'report'], ['stats.pending', stats.pending, 'pending'],
          ] as const).map(([key, value, kind]) => (
            <div key={key} className={`${css.statCard} ${css.statCardClickable}`} role="button" tabIndex={0}
              onClick={() => { setStatDialog({ kind, label: t(key) }) }}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setStatDialog({ kind, label: t(key) }) }}>
              <span className={css.statLabel}>{t(key)}</span>
              <span className={css.statValue}>{value > 0 ? String(value) : '—'}</span>
            </div>
          ))}
          {[...customCategoryCounts].map(([key, value]) => (
            <div key={key} className={`${css.statCard} ${css.statCardClickable}`} role="button" tabIndex={0}
              onClick={() => { setStatDialog({ kind: 'custom:' + key, label: categoryLabel(key, state.categories, t) }) }}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setStatDialog({ kind: 'custom:' + key, label: categoryLabel(key, state.categories, t) }) }}>
              <span className={css.statLabel}>{categoryLabel(key, state.categories, t)}</span>
              <span className={css.statValue}>{value > 0 ? String(value) : '—'}</span>
            </div>
          ))}
        </div>

        {/* 统计卡弹窗:大尺寸 Dialog,复用统计卡同源过滤口径;行内编辑/删除/跳转 */}
        {statDialog !== null && (
          <Dialog
            title={statDialog.label}
            size="lg"
            contained
            open
            onOpenChange={(open) => { if (!open) { setStatDialog(null); setEditingStatItem(null) } }}
            headerActions={
              <button type="button" className="ui-dlg__max-btn"
                title={statDialogMax ? t('statDialog.restore') : t('statDialog.maximize')}
                aria-label={statDialogMax ? t('statDialog.restore') : t('statDialog.maximize')}
                onClick={() => { setStatDialogMax(v => !v) }}>
                {statDialogMax ? '⤡' : '⤢'}
              </button>
            }
          >
            <div className={css.statDialogList}>
              {statDialogItems.length === 0
                ? <div className={css.statDialogEmpty}>{t('statDialog.empty')}</div>
                : statDialogItems.map(item => (
                  <div key={item.id} className={css.statDialogRow}>
                    {editingStatItem === item.id ? (
                      <div className={css.statDialogEdit}>
                        <TextField value={editingStatTitle} onChange={(event) => { setEditingStatTitle(event.currentTarget.value) }} size="sm" />
                        <Select
                          value={item.category}
                          onChange={(value2) => {
                            void page.updateItem(item.id, { category: value2, status: item.status === 'auto' ? 'edited' : item.status })
                            setEditingStatItem(null)
                          }}
                          options={state.categories.map(cat => ({ value: cat.key, label: cat.label }))}
                          size="sm"
                        />
                        <Button variant="primary" size="sm" onClick={() => {
                          void page.updateItem(item.id, { title: editingStatTitle, status: item.status === 'auto' ? 'edited' : item.status })
                          setEditingStatItem(null)
                        }}>{t('statDialog.save')}</Button>
                        <Button variant="ghost" size="sm" onClick={() => { setEditingStatItem(null) }}>{t('import.cancel')}</Button>
                      </div>
                    ) : (
                      <>
                        <button type="button" className={css.statDialogTitle} title={t('statDialog.jumpHint')}
                          onClick={() => {
                            if (item.recording_id !== null) { void page.select(item.recording_id); setStatDialog(null) }
                          }}>
                          {item.title !== '' ? item.title : t('list.noName')}
                        </button>
                        <Badge tone={categoryTone(item.category, state.categories)}>
                          {categoryLabel(item.category, state.categories, t)}
                        </Badge>
                        <Badge tone={itemSourceBadge(item).tone}>{itemSourceBadge(item).label}</Badge>
                        <span className={css.statDialogTime}>{new Date(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        <span className={css.statDialogActions}>
                          <Tooltip content={t('statDialog.editTip')}><IconButton icon={ICONS.edit} label={t('statDialog.editTip')} size="sm" onClick={() => { setEditingStatItem(item.id); setEditingStatTitle(item.title) }} /></Tooltip>
                          <Tooltip content={t('statDialog.dismissTip')}><IconButton icon={ICONS.dismiss} label={t('statDialog.dismissTip')} size="sm" disabled={editingStatItem !== null}
                            onClick={() => { setStatDismissItem(item) }} /></Tooltip>
                          <Tooltip content={t('statDialog.deleteTip')}><IconButton icon={ICONS.delete} label={t('statDialog.deleteTip')} size="sm" variant="secondary" className={css.statDialogIcbDanger} disabled={editingStatItem !== null}
                            onClick={() => { setStatDeleteItem(item) }} /></Tooltip>
                        </span>
                      </>
                    )}
                  </div>
                ))}
            </div>
            <div className={css.statDialogFoot}>
              <span>{t('statDialog.footNote')}</span>
              <span className={css.statDialogFootKeys}>
                <Kbd keys="esc" /> {t('statDialog.escHint')}
              </span>
            </div>
          </Dialog>
        )}
        {state.error !== null && <div className={css.error}>{state.error}</div>}
        {toast !== null && <div className={css.toast}>{toast}</div>}
        <div className={css.noticeStack}>
          <NotificationStack notices={notices} onDismiss={(notice) => { setNotices(current => current.filter(n => n.id !== notice.id)) }} />
        </div>
        {state.classifyNotice !== null && state.live === null && (
          <div className={css.classifyBar}>
            <span>{t('classify.failed')}</span>
            {state.selectedId !== null && (
              <Button variant="secondary" size="sm" onClick={() => { void page.classifyPending(state.selectedId ?? 0) }}>
                {t('classify.retry')}
              </Button>
            )}
          </div>
        )}

        {audioUrl !== null && state.live === null && selected !== null && (
          <AudioPlayer
            ref={playerRef}
            src={audioUrl}
            title={selected.title !== '' ? selected.title : `#${selected.id}`}
            durationMs={selected.duration_ms}
            meta={`${selected.source === 'import' ? t('row.sourceImport') : t('row.sourceLive')} · ${((selected.audio_bytes ?? 0) / (1024 * 1024)).toFixed(1)} MB · WAV 16k`}
            downloadName={`${selected.title !== '' ? selected.title : `recording-${selected.id}`}.wav`}
            clip={clip}
            clipLabel={clip !== null ? t('player.exportClip', { from: clock(clip.fromMs), to: clock(clip.toMs) }) : undefined}
            clipHref={clip !== null
              ? `${audioUrl}?from=${String(clip.fromMs)}&to=${String(clip.toMs)}&download=1`
              : undefined}
            selectionHint={selectedSegments.length > 0
              ? t('player.selectionCount', { n: String(selectedSegments.length) })
              : undefined}
            onClearSelection={selectedSegments.length > 0 ? () => { setSelectedSegIds([]) } : undefined}
            currentMs={currentMs}
            playing={playing}
            onTime={setCurrentMs}
            onPlayState={setPlaying}
            t={t}
            onExportSubtitle={(format) => {
              const name = selected.title !== '' ? selected.title : `recording-${selected.id}`
              void page.exportRecording(selected.id, format, `${name}.${format}`)
            }}
          />
        )}


        {state.live !== null ? (
          <VoiceTimeline
            mode="live"
            liveLevelProvider={() => page.liveLevel()}
            liveDurationMs={liveElapsed}
            livePaused={state.live.paused}
            liveSentenceCount={state.live.sentenceCount}
            liveCharCount={state.live.charCount}
            t={t}
          />
        ) : (
          <>
            {selected !== null && audioUrl !== null && (
              <VoiceTimeline
                mode="session"
                segments={state.segments}
                durationMs={selected.duration_ms}
                currentMs={currentMs}
                onSeekSession={(ms) => { playerRef.current?.seekTo(ms); setCurrentMs(ms); setPlaying(true) }}
                t={t}
              />
            )}
            <VoiceTimeline
              mode="day"
              recordings={filteredRecordings}
              orgs={state.orgs}
              liveRecordingId={null}
              selectedId={state.selectedId}
              onSelectRecording={(id) => { playerRef.current?.pause(); void page.select(id) }}
              onDeleteRecording={(id) => {
                void (async () => {
                  await page.deleteRecording(id)
                  setToast(t('list.deletedToast'))
                })()
              }}
              t={t}
            />
          </>
        )}
        {filteredRecordings.length > 0 && (
          <div className={css.sessions}>
            <span className={css.sessionsLabel}>{t('list.sessions')}</span>
            {filteredRecordings.slice(0, 8).map(row => (
              <button key={row.id} type="button" className={css.sessionChip}
                data-selected={row.id === state.selectedId}
                onClick={() => { void page.select(row.id) }}>
                <span>{new Date(row.started_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                <Badge tone={row.source === 'import' ? 'info' : 'neutral'}>{row.source === 'import' ? t('row.sourceImport') : t('row.sourceLive')}</Badge>
                <span>{clock(row.duration_ms)}</span>
                <span>{t('live.sentencesOnly', { n: String(row.segment_count) })}</span>
              </button>
            ))}
          </div>
        )}


        <ImportPanel
          useImports={selector => (selector === undefined ? state.imports : selector(state.imports))}
          onCancel={(recordingId) => { page.cancelImport(recordingId) }}
          onRetry={(recordingId) => { page.retryImport(recordingId) }}
          onDiscard={(queueIndex) => { page.removeImportCard(queueIndex) }}
          t={t}
        />

        <KevinuiPanel
          className={css.itemsPanelFlex ?? ''}
          title={t('items.title')}
          toolbar={(
            <span className={css.itemsFilterRow}>
              <Badge tone="neutral" count={filteredItems.length} />
              <SegmentedControl
                size="sm"
                value={category}
                onChange={setCategory}
                options={[
                  { value: 'all', label: t('filter.catAll') },
                  { value: 'todo', label: t('filter.catTodo') },
                  { value: 'project', label: t('filter.catProject') },
                  { value: 'report', label: t('filter.catReport') },
                  { value: 'pending', label: t('filter.catPending') },
                  { value: 'other', label: t('filter.catOther') },
                  ...state.categories.filter(cat => cat.builtin === 0).map(cat => ({ value: cat.key, label: cat.label })),
                ]}
              />
            </span>
          )}
        >
          {filteredItems.length === 0
            ? (
              <div className={css.itemsFixedBody}>
                <EmptyState title={t('items.empty')} text={t('items.emptyHint')} />
              </div>
            )
            : (
              <div className={css.itemsFixedBody}>
                <div className={css.rows}>
                  {pagedItems.map(item => (
                    <div key={item.id} className={css.itemRowWrap}>
                      <button type="button" className={css.itemRow}
                        onClick={() => { setDrawerItem(item) }}>
                        <Badge tone={categoryTone(item.category, state.categories)}>
                          {categoryLabel(item.category, state.categories, t)}
                        </Badge>
                        <span className={css.itemTitle}>{item.title}</span>
                        {isPending(item, threshold)
                          ? <Badge tone="warning" dot live>{`${t('conf.low')} ${Math.round(item.confidence * 100)}%`}</Badge>
                          : <Badge tone="neutral">{`${Math.round(item.confidence * 100)}%`}</Badge>}
                        <span className={css.rowTime}>{new Date(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      </button>
                      <button type="button" className={css.rowDelete} title={t('items.deleteGo')}
                        aria-label={t('items.deleteGo')}
                        onClick={(e) => { e.stopPropagation(); setDelItem(item) }}>
                        {t('items.deleteGo')}
                      </button>
                    </div>
                  ))}
                </div>
                {itemsTotalPages > 1 && (
                  <div className={css.tlPager}>
                    <button type="button" disabled={itemsPage <= 1} onClick={() => { setItemsPage(itemsPage - 1) }}>{t('list.prevPage')}</button>
                    <span className={css.tlPagerInfo}>{itemsPage} / {itemsTotalPages}</span>
                    <button type="button" disabled={itemsPage >= itemsTotalPages} onClick={() => { setItemsPage(itemsPage + 1) }}>{t('list.nextPage')}</button>
                  </div>
                )}
              </div>
            )}
        </KevinuiPanel>

        <KevinuiPanel
          title={t('list.title')}
          subtitle={state.live !== null && state.live.recordingId === state.selectedId ? t('list.live') : undefined}
          toolbar={(
            <span className={css.itemsFilterRow}>
              {hasPolished && (
                <Button variant={polishView ? 'secondary' : 'ghost'} size="sm"
                  onClick={() => { setPolishView(v => !v) }}>
                  {polishView ? t('list.rawView') : t('list.polishView')}
                </Button>
              )}
              <Button variant="ghost" size="sm" loading={mergeReviewing}
                onClick={() => {
                  if (state.selectedId === null) return
                  setMergeReviewing(true)
                  void page.reviewMerge(state.selectedId).then((result) => {
                    setMergeReviewing(false)
                    setToast(result.applied > 0 ? t('merge.appliedToast', { n: String(result.applied) }) : t('merge.noneToast'))
                  }).catch(() => { setMergeReviewing(false) })
                }}>
                {t('merge.reviewButton')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => {
                if (state.selectedId === null) return
                void page.rollbackMerge(state.selectedId).then((restored) => {
                  setToast(restored > 0 ? t('merge.rolledBackToast', { n: String(restored) }) : t('merge.noSnapshotToast'))
                })
              }}>
                {t('merge.rollbackButton')}
              </Button>
              <Badge tone="neutral" count={visibleSegments.length + pendingSeqs.length} />
            </span>
          )}
        >
          {visibleSegments.length === 0 && pendingSeqs.length === 0
            ? <EmptyState title={t('list.empty')} text={t('list.emptyHint')} />
            : (
              <div className={css.rows}>
                {displayRows.map((row) => {
                  const playingRow = playing && currentMs * 1000 >= row.startMs && currentMs * 1000 < row.endMs
                  const picked = row.ids.some(id => selectedSegIds.includes(id))
                  const togglePick = (): void => {
                    setSelectedSegIds(ids => row.ids.every(id => ids.includes(id))
                      ? ids.filter(id => !row.ids.includes(id))
                      : [...ids, ...row.ids.filter(id => !ids.includes(id))])
                  }
                  const rowText = row.placeholder ? t('row.unrecognized') : row.text
                  return (
                    <div key={row.id} className={css.rowWrap}>
                      <div className={css.row} data-selected={playingRow || picked || undefined}>
                        <button type="button" className={css.rowJump} title={clock(row.startMs)}
                          onClick={() => { playerRef.current?.seekTo(row.startMs / 1000) }}>
                          {playingRow ? '■' : '▶'}
                        </button>
                        <button
                          type="button"
                          className={`${css.rowTime} ${css.rowSelect}`}
                          title={picked ? t('player.deselectClip') : t('player.selectClip')}
                          aria-pressed={picked}
                          onClick={togglePick}
                        >
                          {picked ? '✓' : ''}{clock(row.startMs)}
                        </button>
                        <span className={css.rowText}>{rowText}</span>
                        {row.placeholder && <Badge tone="warning">{t('row.unrecognizedTag')}</Badge>}
                        {(() => {
                          const seg = visibleSegments.find(candidate => candidate.id === row.id)
                          if (seg !== undefined && seg.speaker !== null) {
                            return (
                              <Badge tone={speakerTone(seg.speaker)} dot>
                                {t('speaker.label', { n: String(seg.speaker) })}
                              </Badge>
                            )
                          }
                          return null
                        })()}
                        {(() => {
                          const cat = row.ids.map(id => segmentCategory.get(id)).find(cat => cat !== undefined)
                          if (cat === undefined) return null
                          return (
                            <Badge tone={categoryTone(cat, state.categories)}>
                              {categoryLabel(cat, state.categories, t)}
                            </Badge>
                          )
                        })()}
                        <Badge tone="neutral">{selected?.source === 'import' ? t('row.sourceImport') : t('row.sourceLive')}</Badge>
                      </div>
                      <button type="button" className={css.rowDelete} title={t('row.deleteGo')}
                        aria-label={t('row.deleteGo')}
                        onClick={(e) => { e.stopPropagation(); setDelSeg({ ...visibleSegments.find(segment => segment.id === row.id) ?? { id: row.id, recording_id: state.selectedId ?? 0, seq: row.seq, start_ms: row.startMs, end_ms: row.endMs, text: row.text, peak_db: null, inference_ms: null, classified: 1, speaker: null, polished: null, created_at: '' } }) }}>
                        {t('row.deleteGo')}
                      </button>
                    </div>
                  )
                })}
                {pendingSeqs.map(seq => (
                  <div key={`pending-${seq}`} className={css.row} data-pending={true}>
                    <span className={css.rowJump}>…</span>
                    <span className={css.rowTime}>—</span>
                    <span className={`${css.rowText} ${css.rowPending}`}>{t('row.transcribing')}</span>
                    <Badge tone="warning" dot live>{t('row.transcribing')}</Badge>
                  </div>
                ))}
                {state.livePartial !== null && (
                  <div key="live-partial" className={css.row} data-pending={true}>
                    <span className={css.rowJump}>…</span>
                    <span className={css.rowTime}>—</span>
                    <span className={`${css.rowText} ${css.rowPending}`}>{state.livePartial.text}</span>
                    <Badge tone="info" dot live>{t('row.transcribing')}</Badge>
                  </div>
                )}
              </div>
            )}
        </KevinuiPanel>
      </KevinuiScreenShell>

      <KevinuiDetailDrawer
        open={drawerItem !== null}
        title={drawerItem?.title ?? ''}
        subtitle={drawerItem === null
          ? undefined
          : `${drawerItem.source === 'rule' ? t('drawer.sourceRule') : t('drawer.sourceLlm')}${drawerSpeakersText === '' ? '' : ` · ${drawerSpeakersText}`}`}
        items={drawerFields}
        onClose={() => { setDrawerItem(null) }}
        footer={drawerItem === null ? undefined : (
          <div className={css.drawerFooter}>
            <Button variant="destructive" size="sm" onClick={() => {
              void page.updateItem(drawerItem.id, { status: 'dismissed' })
              setDrawerItem(null)
            }}>
              {t('drawer.dismiss')}
            </Button>
            <span className={css.drawerFooterSpacer} />
            <Button variant="primary" size="sm" onClick={() => {
              void page.updateItem(drawerItem.id, { status: drawerItem.status === 'auto' ? 'confirmed' : drawerItem.status })
              setDrawerItem(null)
            }}>
              {t('drawer.save')}
            </Button>
          </div>
        )}
      >
        {drawerItem !== null && (
          <div className={css.drawerBadgeRow}>
            <Badge tone={categoryTone(drawerItem.category, state.categories)}>
              {categoryLabel(drawerItem.category, state.categories, t)}
            </Badge>
            <Badge tone="neutral">
              {`${Math.round(drawerItem.confidence * 100)}% · ${drawerItem.source === 'rule' ? t('drawer.sourceRule') : t('drawer.sourceLlm')}`}
            </Badge>
            <Badge tone={itemSourceBadge(drawerItem).tone}>{itemSourceBadge(drawerItem).label}</Badge>
          </div>
        )}
        {drawerItem !== null && drawerItem.recording_id !== null && (
          <div className={css.drawerOrigin}>
            <span className={css.drawerOriginLabel}>{t('drawer.origin')}</span>
            {drawerSegments.map(segment => (
              <div key={segment.id} className={css.drawerOriginRow}>
                <button type="button" className={css.rowJump} onClick={() => { playerRef.current?.seekTo(segment.start_ms) }}>
                  ▶
                </button>
                <span className={css.rowTime}>{clock(segment.start_ms)}</span>
                <span className={css.rowText}>{segment.text}</span>
              </div>
            ))}
          </div>
        )}
        {drawerItem !== null && drawerItem.recording_id !== null && (
          <div className={css.drawerOrgRow}>
            <span className={css.drawerOrgLabel}>{t('org.recordingOrg')}</span>
            <Select
              value={drawerItem.org_id === null ? 'none' : String(drawerItem.org_id)}
              onChange={(value) => {
                const orgId = value === 'none' ? null : Number(value)
                void page.setItemsOrg([drawerItem.id], orgId)
                setDrawerItem({ ...drawerItem, org_id: orgId })
              }}
              options={[
                { value: 'none', label: t('org.none') },
                ...state.orgs.map(org => ({ value: String(org.id), label: org.name })),
              ]}
            />
          </div>
        )}
        {drawerItem !== null && (
          <div className={css.drawerRecat}>
            <span className={css.drawerRecatLabel}>{t('drawer.category')}</span>
            <div className={css.drawerRecatRow}>
              {[...BUILTIN_KEYS, ...state.categories.filter(cat => cat.builtin === 0).map(cat => cat.key)].map(cat => (
                <button key={cat} type="button" className={cat === drawerItem.category ? css.drawerRecatActive : css.drawerRecatBtn} onClick={() => {
                  void page.updateItem(drawerItem.id, { category: cat, status: drawerItem.status === 'auto' ? 'edited' : drawerItem.status })
                  setDrawerItem({ ...drawerItem, category: cat })
                }}>
                  {categoryLabel(cat, state.categories, t)}
                </button>
              ))}
            </div>
          </div>
        )}
      </KevinuiDetailDrawer>

      <ImportDialog
        open={importOpen}
        onClose={() => { setImportOpen(false) }}
        onBegin={(files) => { page.enqueueImports(files) }}
        t={t}
      />

      {/* 行级删除双重确认:取消即不删;确认后宿主行级删除 + Toast。 */}
      <AlertDialog
        size="sm"
        danger
        title={t('items.deleteTitle')}
        description={delItem !== null
          ? t('items.deleteConfirm', { name: delItem.title !== '' ? delItem.title : `#${delItem.id}` })
          : ''}
        confirmLabel={t('items.deleteGo')}
        cancelLabel={t('import.cancel')}
        onConfirm={confirmDeleteItem}
        open={delItem !== null}
        onOpenChange={(open) => { if (!open) setDelItem(null) }}
      />
      {/* 统计卡弹窗行内丢弃确认:文案双语,取消即不动。 */}
      <AlertDialog
        size="sm"
        danger
        title={t('statDialog.dismissTitle')}
        description={statDismissItem !== null
          ? t('statDialog.dismissConfirm', { name: statDismissItem.title !== '' ? statDismissItem.title : `#${statDismissItem.id}` })
          : ''}
        confirmLabel={t('statDialog.dismissGo')}
        cancelLabel={t('import.cancel')}
        onConfirm={confirmStatDismiss}
        open={statDismissItem !== null}
        onOpenChange={(open) => { if (!open) setStatDismissItem(null) }}
      />
      {/* 统计卡弹窗行内删除确认:复用条目删除文案三件套。 */}
      <AlertDialog
        size="sm"
        danger
        title={t('items.deleteTitle')}
        description={statDeleteItem !== null
          ? t('items.deleteConfirm', { name: statDeleteItem.title !== '' ? statDeleteItem.title : `#${statDeleteItem.id}` })
          : ''}
        confirmLabel={t('items.deleteGo')}
        cancelLabel={t('import.cancel')}
        onConfirm={confirmStatDelete}
        open={statDeleteItem !== null}
        onOpenChange={(open) => { if (!open) setStatDeleteItem(null) }}
      />
      <AlertDialog
        size="sm"
        danger
        title={t('row.deleteTitle')}
        description={delSeg !== null
          ? t('row.deleteConfirm', { time: clock(delSeg.start_ms), text: delSeg.text.length > 32 ? `${delSeg.text.slice(0, 32)}…` : delSeg.text })
          : ''}
        confirmLabel={t('row.deleteGo')}
        cancelLabel={t('import.cancel')}
        onConfirm={confirmDeleteSegment}
        open={delSeg !== null}
        onOpenChange={(open) => { if (!open) setDelSeg(null) }}
      />
    </div>
  )
}
