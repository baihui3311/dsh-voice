/** Composer microphone activity: click-to-dictate, long-press menu to switch modes or devices. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { MicrophoneDevice } from './microphone-device.ts'
import type { SpeechReadiness } from './readiness.ts'
import type { VoiceNotesSessionFace } from './page-store.ts'
import { NS, overrideTranslator } from './locales.ts'
import { IconChevronDownOutlineRegular, IconMicrophoneOutlineRegular, IconStopFillRegular, MicButton, MicTooltip } from './mic-primitives.tsx'
import css from './MicActivity.module.css'

/** Entry-injected store hooks, session actions, and microphone preference. */
export interface MicActivityInjected {
  hooks: {
    voiceNotes: HostObservable<VoiceNotesStateFace>
    speechReadiness: HostObservable<SpeechReadiness>
    microphoneDevice: HostObservable<MicrophoneDevice>
  }
  /** Session actions shared with the page (capture, insertion retries, stop). */
  session: VoiceNotesSessionFace
  selectMicrophone: (device: MicrophoneDevice) => void
  openPage: () => void
}

/** The store slice the mic reads (avoids importing the full state type into props). */
export interface VoiceNotesStateFace {
  dictating: boolean
  live: { recordingId: number; paused: boolean } | null
  dictationPending: string[]
  error: string | null
  uiLanguage: 'auto' | 'zh' | 'en'
}

/** Composer-owned expansion and draft actions. */
export type MicActivityProps = Pick<PropsRuntime<'conversation.input.activity'>, 'sessionId' | 'inputActions' | 'locked' | 'onActiveChange'>
  & PropsLocale<typeof NS> & InjectFace<MicActivityInjected>

type Phase = 'idle' | 'requesting' | 'capturing' | 'finishing'

/** Render a compact microphone button or its expanded capture state with the mode menu. */
export function MicActivity({
  inputActions, locked, onActiveChange, useVoiceNotes, useSpeechReadiness, useMicrophoneDevice,
  session, selectMicrophone, openPage, t: slotT,
}: MicActivityProps) {
  const store = useVoiceNotes(value => value)
  // 语言覆盖层:与页面同一口径(uiLanguage 显式 zh/en 时用插件字典直译)。
  const t = useMemo(
    () => overrideTranslator(store.uiLanguage, slotT) ?? slotT,
    [store.uiLanguage, slotT],
  )
  const readiness = useSpeechReadiness(value => value)
  const device = useMicrophoneDevice(value => value)
  const [phase, setPhase] = useState<Phase>('idle')
  const [menuOpen, setMenuOpen] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const longPress = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // m9: a press that opened the menu must not fire the click handler on release.
  const menuFromPress = useRef(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const speechUsable = readiness.connected && (readiness.catalog?.providers.some(provider => provider.preparation.phase === 'ready'
    || provider.preparation.phase === 'standby' || provider.preparation.phase === 'waking') ?? false)
  const active = phase !== 'idle'
  const busy = store.dictating || store.live !== null
  const expanded = active || store.dictationPending.length > 0

  useLayoutEffect(() => {
    onActiveChange(expanded)
    return () => { onActiveChange(false) }
  }, [expanded, onActiveChange])

  // The session inserts through the freshest draft actions; retries use them too.
  useEffect(() => {
    session.pendingInputActions = inputActions
    return () => { if (session.pendingInputActions === inputActions) session.pendingInputActions = undefined }
  }, [session, inputActions])

  // Elapsed timer keeps the expanded row alive visually while capturing.
  useEffect(() => {
    if (!active) { setElapsed(0); return }
    const timer = setInterval(() => { setElapsed(seconds => seconds + 1) }, 1000)
    return () => { clearInterval(timer) }
  }, [active])

  useEffect(() => {
    const outside = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
        menuFromPress.current = false
      }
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
  }, [])

  const beginDictation = (): void => {
    session.pendingInputActions = inputActions
    setPhase('requesting')
    session.startDictation(inputActions.captureInsertion(), device.id)
    setPhase('capturing')
  }

  const endDictation = async (): Promise<void> => {
    setPhase('finishing')
    await session.stopDictation()
    setPhase('idle')
  }

  const onClick = (): void => {
    if (longPress.current !== undefined) return
    if (menuFromPress.current) {
      menuFromPress.current = false
      return
    }
    if (store.dictating) void endDictation()
    else if (store.live !== null) void session.stopNotes()
    else if (locked) return
    else if (!speechUsable) return
    else beginDictation()
  }

  const onPointerDown = (): void => {
    longPress.current = setTimeout(() => {
      longPress.current = undefined
      menuFromPress.current = true
      setMenuOpen(true)
    }, 500)
  }

  const onPointerUp = (): void => {
    if (longPress.current !== undefined) {
      clearTimeout(longPress.current)
      longPress.current = undefined
    }
  }

  const switchToNotes = (): void => {
    setMenuOpen(false)
    openPage()
  }

  const phaseText = (): string => {
    if (phase === 'requesting') return t('mic.requesting')
    if (store.dictating) return t('mic.listening')
    if (store.live !== null) return store.live.paused ? t('action.resume') : t('mic.notesListening')
    if (phase === 'finishing') return t('mic.transcribing')
    return t('mic.dictate')
  }

  return (
    <div className={css.root} ref={rootRef}>
      {expanded && (
        <div className={css.expanded} data-phase={phase}>
          <span className={css.pulse} data-finishing={phase === 'finishing' || undefined} />
          <span className={css.label}>{phaseText()}</span>
          {active && <span className={css.elapsed}>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span>}
          {store.dictationPending.map(text => (
            <button key={text} type="button" className={css.pending} title={t('dictation.pendingHint')}
              onClick={() =>{  session.retryPending(text, inputActions.captureInsertion()) }}>
              {t('dictation.pending')}: {text.slice(0, 24)}{text.length > 24 ? '…' : ''}
            </button>
          ))}
          {store.error !== null && <span className={css.error}>{store.error}</span>}
        </div>
      )}
      <MicTooltip label={speechUsable ? t('mic.dictate') : t('mic.unavailable')}>
        <MicButton
          variant={active ? 'primary' : 'ghost'}
          disabled={locked || (!speechUsable && !busy)}
          onClick={onClick}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onContextMenu={(event) => { event.preventDefault(); setMenuOpen(true) }}
          icon={active && !store.dictating ? <IconStopFillRegular /> : <IconMicrophoneOutlineRegular />}
        >
          {expanded ? t('mic.stop') : ''}
        </MicButton>
      </MicTooltip>
      {menuOpen && (
        <div className={css.menu} role="menu">
          <button type="button" role="menuitem" className={css.menuItem} onClick={switchToNotes}>
            {t('mode.switchToNotes')} · {t('page.title')}
          </button>
          <div className={css.menuGroup}>{t('menu.device')}</div>
          <button type="button" role="menuitem" className={css.menuItem} data-selected={device.id === ''}
            onClick={() => { selectMicrophone({ id: '', label: '', groupId: '' }); setMenuOpen(false) }}>
            {t('menu.deviceSystem')}
          </button>
          <DeviceList selectedId={device.id} onPick={(picked) => { selectMicrophone(picked); setMenuOpen(false) }} />
          <div className={css.menuFooter}>
            <span>{readiness.connected ? '' : t('mic.unavailable')}</span>
            <IconChevronDownOutlineRegular />
          </div>
        </div>
      )}
    </div>
  )
}

/** Enumerate input devices after permission; labels appear once granted. */
function DeviceList({ selectedId, onPick }: { selectedId: string; onPick: (device: MicrophoneDevice) => void }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  useEffect(() => {
    void navigator.mediaDevices.enumerateDevices().then((all) => {
      setDevices(all.filter(entry => entry.kind === 'audioinput' && entry.deviceId !== ''))
    }).catch(() => undefined)
  }, [])
  return (
    <>
      {devices.slice(0, 6).map(entry => (
        <button key={entry.deviceId} type="button" role="menuitem" className={css.menuItem}
          data-selected={entry.deviceId === selectedId}
          onClick={() => { onPick({ id: entry.deviceId, label: entry.label, groupId: entry.groupId }) }}>
          {entry.label === '' ? `audioinput ${entry.deviceId.slice(0, 8)}` : entry.label}
        </button>
      ))}
    </>
  )
}
