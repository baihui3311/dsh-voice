/**
 * Import dialog + drop-zone overlay + import task panel.
 * affectui 连接口径:自有实现 + 库基础件组装(上游无 import/dropzone 专用件;
 * dropzone 为 Pro 且要求 React 19 — 不取件,见设计稿 §1.3)。
 * 组装清单:Dialog(vendored 内核,锚定 slug: dialog) · Badge · Button · EmptyState ·
 *   KevinuiPanel · ProgressTracker · Skeleton(一期新增,vendored slug: skeleton,排队行占位)。
 * dialog pre-check (name/size/duration/format → 直通/转换 badge; over-limit
 * rejection inline), chunked upload with decode/upload progress, and the
 * in-page task panel with progress-tracker step dots and cancel/retry/discard
 * per card. 4h 时长上限与取消/重试口径不变。
 * @module voice-notes-client/ImportDialog
 */
import { useEffect, useRef, useState } from 'react'
import { Badge } from './affectui/badge.tsx'
import { Button } from './affectui/button.tsx'
import { Dialog } from './affectui/dialog.tsx'
import { EmptyState } from './affectui/empty-state.tsx'
import { KevinuiPanel } from './affectui/kevinui-panel.tsx'
import { ProgressTracker, type ProgressStep } from './affectui/progress-tracker.tsx'
import { Skeleton } from './affectui/skeleton.tsx'
import css from './VoiceNotesPage.module.css'

/** One queued/running import task (mirrors the store face). */
export interface ImportTask {
  queueIndex: number
  recordingId: number
  name: string
  size: number
  durationMs?: number
  passThrough: boolean
  phase: 'queued' | 'decode' | 'upload' | 'split' | 'transcribe' | 'classify' | 'done' | 'failed' | 'cancelled'
  percent: number
  processedMs: number
  totalMs: number
  finished: boolean
  cancelled?: boolean
  error?: string
}

/** Size cap in MB (Config import.maxFileMb default; dialog pre-check). */
const MAX_FILE_MB = 500
/** Duration cap in hours (Config import.maxDurationHours default). */
const MAX_DURATION_HOURS = 4

/** Format a byte count as MB with one decimal. */
function mb(size: number): string {
  return (size / (1024 * 1024)).toFixed(1)
}

/** Reject reasons evaluated in dialog pre-check order. */
function precheckReject(file: File): string | null {
  if (/\.(txt|pdf|docx?|xlsx?|mp4|mkv|avi|mov)$/i.test(file.name)) return 'reject'
  if (file.size > MAX_FILE_MB * 1024 * 1024) return 'tooLarge'
  return null
}

/** Read one audio file's duration via an <audio> element (m10). */
export function probeDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const audio = document.createElement('audio')
    audio.preload = 'metadata'
    const done = (value: number | null): void => {
      URL.revokeObjectURL(url)
      resolve(value)
    }
    audio.onloadedmetadata = () => { done(Number.isFinite(audio.duration) ? audio.duration * 1000 : null) }
    audio.onerror = () => { done(null) }
    audio.src = url
  })
}

/** Dialog props. */
export interface ImportDialogProps {
  open: boolean
  onClose: () => void
  onBegin: (files: File[]) => void
  t: (key: 'import.title' | 'import.description' | 'import.dropTitle' | 'import.dropHint' | 'import.pick' | 'import.begin' | 'import.reject' | 'import.tooLarge' | 'import.tooLong' | 'import.passThrough' | 'import.convert' | 'import.cancel' | 'import.memoryNote', params?: Record<string, string>) => string
}

/** Render the import dialog with its pre-check list. */
export function ImportDialog({ open, onClose, onBegin, t }: ImportDialogProps) {
  const [files, setFiles] = useState<File[]>([])
  const [rejects, setRejects] = useState<Array<{ name: string; reason: string }>>([])
  /** Duration-probing queue: rows show a skeleton placeholder until the probe lands. */
  const [probing, setProbing] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (open) {
      setFiles([])
      setRejects([])
      setProbing([])
    }
  }, [open])

  const accept = async (incoming: FileList | null): Promise<void> => {
    if (incoming === null) return
    const accepted: File[] = []
    const rejected: Array<{ name: string; reason: string }> = []
    for (const file of Array.from(incoming)) {
      const reason = precheckReject(file)
      if (reason !== null) { rejected.push({ name: file.name, reason }); continue }
      accepted.push(file)
    }
    if (accepted.length === 0) { setRejects(rejected); return }
    // 排队行先入列(skeleton 占位),时长探测逐个落定;超限行撤下转拒绝。
    setFiles(current => [...current, ...accepted])
    setProbing(current => [...current, ...accepted.map(file => file.name)])
    setRejects(rejected)
    for (const file of accepted) {
      // m10: duration cap via <audio> metadata; unreadable duration defers to the host guard.
      const durationMs = await probeDuration(file)
      setProbing(current => current.filter(name => name !== file.name))
      if (durationMs !== null && durationMs > MAX_DURATION_HOURS * 3600 * 1000) {
        setFiles(current => current.filter(f => f.name !== file.name))
        setRejects(current => [...current, { name: file.name, reason: 'tooLong' }])
      }
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next) onClose() }}
      title={t('import.title')}
      description={t('import.description')}
      size="md"
    >
      <button type="button" className={css.dropzone} onClick={() => { inputRef.current?.click() }}>
        <span className={css.dropIcon}>📄📄📄</span>
        <span className={css.dropTitle}>{t('import.dropTitle')}</span>
        <span className={css.dropHint}>{t('import.dropHint')}</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="audio/*"
        multiple
        hidden
        onChange={(event) => { void accept(event.currentTarget.files); event.currentTarget.value = '' }}
      />
      {rejects.map(entry => (
        <div key={entry.name} className={css.rejectRow}>
          <Badge tone="danger">{t(`import.${entry.reason}` as 'import.reject' | 'import.tooLarge' | 'import.tooLong')}</Badge>
          <span className={css.itemTitle}>{entry.name}</span>
        </div>
      ))}
      {files.map(file => (
        <div key={file.name} className={css.importFileRow}>
          {probing.includes(file.name) ? (
            <>
              <Skeleton width="45%" height={12} />
              <Skeleton width="15%" height={12} />
            </>
          ) : (
            <>
              <Badge tone="info">{/\.wav$/i.test(file.name) ? t('import.passThrough') : t('import.convert')}</Badge>
              <span className={css.itemTitle}>{file.name}</span>
              <span className={css.rowTime}>{mb(file.size)} MB</span>
              {file.size > 100 * 1024 * 1024 && !/\.wav$/i.test(file.name) && (
                <span className={css.memoryNote}>{t('import.memoryNote', { mb: String(Math.round(file.size * 8)) })}</span>
              )}
            </>
          )}
        </div>
      ))}
      <div className={css.dialogFooter}>
        <Button variant="ghost" size="sm" onClick={onClose}>{t('import.cancel')}</Button>
        <Button
          variant="primary"
          size="sm"
          disabled={files.length === 0}
          onClick={() => { onBegin(files); onClose() }}
        >
          {t('import.begin').replace('{n}', String(files.length))}
        </Button>
      </div>
    </Dialog>
  )
}

/** Task panel props. */
export interface ImportPanelProps {
  /** Synthesized hook over the imports snapshot store (one per hooks member). */
  useImports: (selector?: (value: ImportTask[]) => ImportTask[]) => ImportTask[]
  onCancel: (recordingId: number) => void
  onRetry: (recordingId: number) => void
  onDiscard: (queueIndex: number) => void
  t: (key: 'import.panel.title' | 'import.panel.subtitle' | 'import.cancel' | 'import.retry' | 'import.discard' | 'import.queued' | 'import.step.decode' | 'import.step.upload' | 'import.step.split' | 'import.step.transcribe' | 'import.step.classify', params?: Record<string, string>) => string
}

/** Phase → progress-tracker step index (queued starts at decode as pending). */
function stepIndex(phase: ImportTask['phase']): number {
  switch (phase) {
    case 'decode': return 1
    case 'upload': return 2
    case 'split': return 3
    case 'transcribe': return 4
    case 'classify': return 5
    case 'done': return 5
    default: return 0
  }
}

/** Render the import task panel. */
export function ImportPanel({ useImports, onCancel, onRetry, onDiscard, t }: ImportPanelProps) {
  const imports = useImports(value => value)
  if (imports.length === 0) return null
  return (
    <KevinuiPanel title={t('import.panel.title')} subtitle={t('import.panel.subtitle')}>
      {imports.map((task) => {
        const reached = stepIndex(task.phase)
        const steps: ProgressStep[] = [
          { id: 'decode', label: t('import.step.decode'), done: reached >= 1 },
          { id: 'upload', label: t('import.step.upload'), done: reached >= 2 },
          { id: 'split', label: t('import.step.split'), done: reached >= 3 },
          { id: 'transcribe', label: t('import.step.transcribe'), done: reached >= 4 },
          { id: 'classify', label: t('import.step.classify'), done: reached >= 5 },
        ]
        return (
          <div key={task.queueIndex} className={css.importCard} data-failed={task.phase === 'failed' || undefined}>
            <div className={css.importCardHead}>
              <Badge tone="info">{/\.wav$/i.test(task.name) ? 'WAV' : task.name.split('.').pop()?.toUpperCase() ?? 'AUDIO'}</Badge>
              <span className={css.itemTitle}>{task.name}</span>
              {task.phase === 'queued' && <Badge tone="neutral">{t('import.queued', { n: String(task.queueIndex + 1) })}</Badge>}
              {(task.phase === 'transcribe' || task.phase === 'split' || task.phase === 'classify') && (
                <Badge tone="info" dot live>
                  {`${task.processedMs}/${task.totalMs} ms · ${task.percent}%`}
                </Badge>
              )}
              {task.phase === 'failed' && <Badge tone="danger" dot live>{task.error ?? 'failed'}</Badge>}
            </div>
            <ProgressTracker steps={steps} />
            <div className={css.importCardActions}>
              {task.recordingId !== 0 && !task.finished && (
                <Button variant="ghost" size="sm" onClick={() => { onCancel(task.recordingId) }}>{t('import.cancel')}</Button>
              )}
              {task.phase === 'failed' && task.recordingId !== 0 && (
                <Button variant="secondary" size="sm" onClick={() => { onRetry(task.recordingId) }}>{t('import.retry')}</Button>
              )}
              {task.finished && (
                <Button variant="ghost" size="sm" onClick={() => { onDiscard(task.queueIndex) }}>{t('import.discard')}</Button>
              )}
            </div>
          </div>
        )
      })}
    </KevinuiPanel>
  )
}

/** Overlay drop-zone hint shown while dragging files over the page. */
export function DragOverlay({ visible, t }: { visible: boolean; t: (key: 'import.dropTitle' | 'import.dropHint') => string }) {
  if (!visible) return null
  return (
    <div className={css.dragOverlay}>
      <div className={css.dragCard}>
        <span className={css.dropTitle}>{t('import.dropTitle')}</span>
        <span className={css.dropHint}>{t('import.dropHint')}</span>
      </div>
    </div>
  )
}

/** Empty-state helper kept for the panel's empty case. */
export function ImportPanelEmpty({ text }: { text: string }) {
  return <EmptyState title={text} />
}
