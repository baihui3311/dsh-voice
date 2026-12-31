/**
 * Microphone settings & test panel (settings → recording group): the device
 * picker persists the choice into Config.deviceId, a live test panel meters
 * the selected input (RMS→dB + recent-level bars) and records a ≤10 s clip
 * played back through an inline <audio>. Permission failures render the
 * browser-unblock guide; missing devices render an explicit notice. All copy
 * is locale-owned; colors come from aui tokens only.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from './affectui/badge.tsx'
import { Button } from './affectui/button.tsx'
import { Select } from './affectui/select.tsx'
import { Recording, VoiceCaptureError, encodeWave } from './audio.ts'
import type { VoiceKey } from './locales.ts'
import css from './VoiceNotesPage.module.css'

/** One audio input device as enumerated by the browser. */
export interface MicDeviceFace {
  deviceId: string
  label: string
  /** 未授权(无 label)设备不可选,授权后自动可用。 */
  disabled?: boolean
}

/** T function shape injected by the settings card. */
type T = (key: VoiceKey, params?: Record<string, string>) => string

const LEVEL_BARS = 32
const MAX_CLIP_MS = 10_000

/** Read the remembered device id (localStorage mirror of Config.deviceId). */
export function readRememberedDeviceId(): string {
  try { return window.localStorage.getItem('vn-mic-device') ?? '' } catch { return '' }
}

/** Remember the chosen device id for the live capture paths. */
export function rememberDeviceId(deviceId: string): void {
  try { window.localStorage.setItem('vn-mic-device', deviceId) } catch { /* storage unavailable */ }
}

/** Convert an RMS amplitude to a display dB value (-60 floor). */
function rmsToDb(rms: number): number {
  if (rms <= 0) return -60
  return Math.max(-60, Math.round(20 * Math.log10(rms) * 10) / 10)
}

export function MicSettingsPanel({ t, deviceId, onDeviceChange }: {
  t: T
  deviceId: string
  onDeviceChange: (deviceId: string) => void
}) {
  const [devices, setDevices] = useState<MicDeviceFace[]>([])
  const [permission, setPermission] = useState<'granted' | 'prompt' | 'denied' | 'unknown'>('unknown')
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [level, setLevel] = useState(0)
  const [bars, setBars] = useState<number[]>(() => Array.from({ length: LEVEL_BARS }, () => 0))
  const [sampleRate, setSampleRate] = useState(0)
  const [clipState, setClipState] = useState<'idle' | 'recording' | 'ready'>('idle')
  const [clipSeconds, setClipSeconds] = useState(0)
  const [clipUrl, setClipUrl] = useState<string | null>(null)
  const recordingRef = useRef<Recording | undefined>(undefined)
  const framesRef = useRef<Float32Array[]>([])
  const rafRef = useRef(0)
  const timerRef = useRef(0)

  const refreshDevices = useCallback(async () => {
    const media = (navigator as Partial<Navigator>).mediaDevices
    if (media === undefined) return
    try {
      const all = await media.enumerateDevices()
      // 未授权时浏览器也列出输入设备(deviceId 空、label 隐藏)——保留为
      // 「未授权」disabled 项,授权后 label 自动填充为真名。
      const inputs = all
        .filter(d => d.kind === 'audioinput')
        .map((d, i) => ({
          deviceId: d.deviceId,
          label: d.label !== '' ? d.label : t('settings.micDeviceUnauth', { n: String(i + 1) }),
          disabled: d.label === '',
        }))
      setDevices(inputs)
      try {
        const perm = await navigator.permissions.query({ name: 'microphone' })
        setPermission(perm.state)
      } catch { /* permissions API unavailable */ }
    } catch { /* enumeration unavailable */ }
  }, [t])

  useEffect(() => {
    void refreshDevices()
    const media = (navigator as Partial<Navigator>).mediaDevices
    if (media === undefined) return
    const onChange = (): void => { void refreshDevices() }
    media.addEventListener('devicechange', onChange)
    return () => { media.removeEventListener('devicechange', onChange) }
  }, [refreshDevices])

  useEffect(() => () => {
    cancelAnimationFrame(rafRef.current)
    clearInterval(timerRef.current)
    void recordingRef.current?.dispose()
  }, [])

  const stopTest = useCallback(async (): Promise<void> => {
    cancelAnimationFrame(rafRef.current)
    clearInterval(timerRef.current)
    setTesting(false)
    const rec = recordingRef.current
    recordingRef.current = undefined
    if (rec !== undefined) await rec.dispose()
  }, [])

  const startTest = useCallback(async (): Promise<void> => {
    setError(null)
    try {
      const rec = new Recording(() => undefined, () => undefined, deviceId)
      recordingRef.current = rec
      await rec.start()
      setTesting(true)
      void refreshDevices() // 授权成功后 label 由浏览器填充 → 设备名刷新
      setSampleRate(rec.sampleRate())
      setClipState('idle')
      setClipUrl(null)
      const loop = (): void => {
        const rec2 = recordingRef.current
        if (rec2 === undefined) return
        const rms = rec2.amplitude()
        setLevel(rms)
        setBars(prev => [...prev.slice(1), rms])
        rafRef.current = requestAnimationFrame(loop)
      }
      loop()
    } catch (err) {
      recordingRef.current = undefined
      if (err instanceof VoiceCaptureError) {
        if (err.kind === 'permission') setPermission('denied')
        if (err.kind === 'deviceMissing') setError(t('settings.micNoDevice'))
        else if (err.kind !== 'permission') setError(err.kind)
        else setError(t('settings.micDeniedHelp'))
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    }
  }, [deviceId, t])

  const startClip = useCallback((): void => {
    const rec = recordingRef.current
    if (rec === undefined) return
    framesRef.current = []
    setClipState('recording')
    setClipSeconds(0)
    const collector = (samples: Float32Array): void => { framesRef.current.push(samples) }
    rec.setCollector(collector)
    timerRef.current = window.setInterval(() => {
      const seconds = Math.round(rec.durationMs() / 1000)
      setClipSeconds(seconds)
      if (rec.durationMs() >= MAX_CLIP_MS) finishClip()
    }, 1000)
  }, [])

  const finishClip = useCallback((): void => {
    clearInterval(timerRef.current)
    const rec = recordingRef.current
    if (rec === undefined) return
    rec.setCollector(undefined)
    const frames = framesRef.current
    const total = frames.reduce((sum, f) => sum + f.length, 0)
    if (total === 0) { setClipState('idle'); return }
    const samples = new Float32Array(total)
    let off = 0
    for (const frame of frames) { samples.set(frame, off); off += frame.length }
    const wav = encodeWave(samples)
    const blob = new Blob([wav], { type: 'audio/wav' })
    if (clipUrl !== null) URL.revokeObjectURL(clipUrl)
    setClipUrl(URL.createObjectURL(blob))
    setClipSeconds(Math.round(samples.length * 1000 / 16000 / 1000))
    setClipState('ready')
  }, [clipUrl])

  const permBadge = permission === 'granted' ? t('settings.micPermissionGranted')
    : permission === 'denied' ? t('settings.micPermissionDenied')
      : permission === 'prompt' ? t('settings.micPermissionPrompt')
        : '—'
  const tone = permission === 'granted' ? 'success' : permission === 'denied' ? 'danger' : 'info'
  const db = rmsToDb(level)
  const meterPct = Math.max(0, Math.min(100, Math.round((db + 60) / 60 * 100)))

  return (
    <div className={css.micPanel}>
      <div className={css.micRow}>
        <span className={css.keySet}>{t('settings.micDevice')}</span>
        {devices.length === 0
          ? <span className={css.keySet}>{t('settings.micDeviceEmpty')}</span>
          : (
            <Select
              value={deviceId}
              onChange={(value) => { onDeviceChange(value); rememberDeviceId(value) }}
              options={[{ value: '', label: t('settings.micSystemDefault') }, ...devices.map(d => ({ value: d.deviceId, label: d.label, disabled: d.disabled === true }))]}
            />
          )}
      </div>
      <div className={css.micHint}>{t('settings.micDeviceHint')}</div>
      <div className={css.micRow}>
        <Button variant="ghost" size="sm" onClick={() => { void (testing ? stopTest() : startTest()) }}>
          {testing ? t('settings.micTestStop') : t('settings.micTestStart')}
        </Button>
        {testing && clipState === 'idle' && (
          <Button variant="secondary" size="sm" onClick={startClip}>{t('settings.micTestRecord')}</Button>
        )}
        {testing && clipState === 'recording' && (
          <Button variant="secondary" size="sm" onClick={finishClip}>{t('settings.micTestFinish')}</Button>
        )}
        {clipState === 'ready' && (
          <Button variant="ghost" size="sm" onClick={() => { setClipState('idle'); void stopTest().then(startTest) }}>
            {t('settings.micTestRetest')}
          </Button>
        )}
        <Badge tone={tone}>{t('settings.micPermission')}: {permBadge}</Badge>
      </div>
      {testing && (
        <div className={css.micMeterBlock}>
          <div className={css.micMetaRow}>
            <span className={css.keySet}>{t('settings.micLevel')}</span>
            <span className={css.keySet}>{db} dB</span>
            <span className={css.keySet}>{t('settings.micSampleRate')}: {sampleRate / 1000} kHz</span>
            {clipState === 'recording' && <Badge tone="danger" dot live>{t('settings.micRecording', { seconds: String(clipSeconds) })}</Badge>}
            {clipState === 'ready' && <Badge tone="info">{t('settings.micRecorded', { seconds: String(clipSeconds) })}</Badge>}
          </div>
          <div className={css.micMeter} role="meter" aria-valuenow={meterPct} aria-valuemin={0} aria-valuemax={100}>
            <div className={css.micMeterFill} style={{ width: `${meterPct}%` }} />
          </div>
          <div className={css.micWave} aria-hidden="true">
            {bars.map((rms, i) => {
              const pct = Math.max(4, Math.min(100, Math.round(rms * 300)))
              return <div key={i} className={css.micWaveBar} style={{ height: `${pct}%` }} />
            })}
          </div>
          {clipUrl !== null && <audio controls src={clipUrl} className={css.micPlayback} />}
        </div>
      )}
      {permission === 'denied' && <div className={css.micHelp}>{t('settings.micDeniedHelp')}</div>}
      {error !== null && <div className={css.micHelp}>{error}</div>}
    </div>
  )
}
