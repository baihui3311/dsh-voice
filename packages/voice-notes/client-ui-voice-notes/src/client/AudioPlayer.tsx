/**
 * Playback bar for a retained recording: native `<audio>` with HTTP Range
 * seeking, jump-to-utterance from the transcript rows, and a save-as menu.
 * WAV saving works today; subtitle exports light up with the import phase.
 * Phase-4 adds clip export: with transcript rows picked, `?from=&to=` crops
 * the retained WAV server-side and downloads the span.
 */
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { Badge } from './affectui/badge.tsx'
import { Button } from './affectui/button.tsx'
import css from './VoiceNotesPage.module.css'

/** Imperative API the transcript rows use to seek; the page pauses on session switch. */
export interface AudioPlayerHandle {
  seekTo(ms: number): void
  pause(): void
}

/** Player props. */
export interface AudioPlayerProps {
  src: string
  title: string
  durationMs: number
  meta: string
  downloadName: string
  currentMs: number
  playing: boolean
  /** Picked transcript span (ms) enabling the clip-export entry. */
  clip?: { fromMs: number; toMs: number } | null | undefined
  /** Localized menu label carrying the span, e.g. 导出选中片段 (00:01 – 00:07). */
  clipLabel?: string | undefined
  /** Ready-made crop URL (`?from=&to=&download=1`). */
  clipHref?: string | undefined
  /** Localized count hint for the current selection. */
  selectionHint?: string | undefined
  onClearSelection?: (() => void) | undefined
  onTime: (ms: number) => void
  onPlayState: (playing: boolean) => void
  t: (key: 'player.saveAs' | 'player.saveWav' | 'player.saveSrt' | 'player.saveVtt' | 'player.saveTxt' | 'player.soon') => string
  onExportSubtitle?: (format: 'srt' | 'vtt' | 'txt') => void
}

/** Render the playback bar with its save-as menu. */
export const AudioPlayer = forwardRef<AudioPlayerHandle, AudioPlayerProps>(function AudioPlayer(
  {
    src, title, durationMs, meta, downloadName, currentMs, playing,
    clip, clipLabel, clipHref, selectionHint, onClearSelection,
    onTime, onPlayState, t, onExportSubtitle,
  },
  ref,
) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useImperativeHandle(ref, () => ({
    seekTo(ms: number): void {
      const audio = audioRef.current
      if (audio === null) return
      audio.currentTime = ms / 1000
      void audio.play().catch(() => undefined)
    },
    pause(): void {
      audioRef.current?.pause()
    },
  }), [])

  useEffect(() => {
    if (!menuOpen) return
    const outside = (event: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [menuOpen])

  const toggle = (): void => {
    const audio = audioRef.current
    if (audio === null) return
    if (audio.paused) void audio.play().catch(() => undefined)
    else audio.pause()
  }

  const total = durationMs > 0 ? durationMs : 0
  return (
    <div className={css.player}>
      <Button variant="primary" size="sm" onClick={toggle} aria-label={title}>
        {playing ? '■' : '▶'}
      </Button>
      <span className={css.playerTime}>{clockOf(currentMs)} / {clockOf(total)}</span>
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onTimeUpdate={(event) => { onTime(Math.round(event.currentTarget.currentTime * 1000)) }}
        onPlay={() => { onPlayState(true) }}
        onPause={() => { onPlayState(false) }}
        onEnded={() => { onPlayState(false) }}
      />
      <Badge tone="neutral">{meta}</Badge>
      {selectionHint !== undefined && (
        <span className={css.selectionHint}>
          <Badge tone="info">{selectionHint}</Badge>
          {onClearSelection !== undefined && (
            <button type="button" className={css.rowSelect} onClick={onClearSelection}>✕</button>
          )}
        </span>
      )}
      <div className={css.saveWrap} ref={menuRef}>
        <Button variant="secondary" size="sm" onClick={() => { setMenuOpen(open => !open) }}>
          {t('player.saveAs')} ▾
        </Button>
        {menuOpen && (
          <div className={css.saveMenu} role="menu">
            <a className={css.saveItem} role="menuitem" href={`${src}?download=1`} download={downloadName}>
              {t('player.saveWav')}
            </a>
            {clip !== null && clip !== undefined && clipHref !== undefined && clipLabel !== undefined && (
              <a className={css.saveItem} role="menuitem" href={clipHref} download>
                {clipLabel}
              </a>
            )}
            {(['srt', 'vtt', 'txt'] as const).map((format) => {
              const key = (format === 'srt' ? 'player.saveSrt' : format === 'vtt' ? 'player.saveVtt' : 'player.saveTxt')
              return (
                <button
                  key={format}
                  type="button"
                  role="menuitem"
                  className={css.saveItem}
                  onClick={() => {
                    if (onExportSubtitle === undefined) return
                    onExportSubtitle(format)
                    setMenuOpen(false)
                  }}
                >
                  {t(key)}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
})

/** Localize ms as h:mm:ss or m:ss. */
function clockOf(ms: number): string {
  const total = Math.floor(ms / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const two = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${two(minutes)}:${two(seconds)}`
}
