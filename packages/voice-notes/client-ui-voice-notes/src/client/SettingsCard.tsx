/**
 * Settings card for the voice notes page (affectUI form domain, rendered
 * inside the page's kvoice root). Groups: AI classification (auto-classify,
 * threshold, windows, model source + connection test), general (UI language,
 * display timezone), recording (retention + chunk cadence, read-only), import
 * (caps, informational), and data (md/json/csv export, database backup,
 * delete-all with a danger confirmation). Saving goes through
 * `voiceNotes.configure`; the API key never round-trips to the client.
 */
import { useEffect, useState } from 'react'
import { Button } from './affectui/button.tsx'
import { Checkbox } from './affectui/checkbox.tsx'
import { AlertDialog } from './affectui/dialog.tsx'
import { Badge } from './affectui/badge.tsx'
import { KevinuiPanel } from './affectui/kevinui-panel.tsx'
import { SegmentedControl } from './affectui/segmented-control.tsx'
import { Select } from './affectui/select.tsx'
import { MicSettingsPanel, readRememberedDeviceId } from './mic-settings.tsx'
import { TextField } from './affectui/text-field.tsx'
import type { VoiceKey } from './locales.ts'
import { TIMEZONES } from './timezone.ts'
import type { CategoryFace, CategoryInitFace, CategoryPatchFace, OrgFace, StreamingStatusWireFace } from './page-store.ts'
import type { ItemRow } from 'dsh-voice-notes'
import css from './VoiceNotesPage.module.css'

/** Live settings snapshot the card edits (the key stays server-side). */
export interface SettingsFace {
  autoClassify: boolean
  confidenceThreshold: number
  windowSilenceMs: number
  windowChars: number
  rulesEnabled: boolean
  transcriptClean: boolean
  transcriptPolish: boolean
  hotwordsEnabled: boolean
  hotwords: string
  punctuationEnabled: boolean
  mode: 'dsh' | 'custom'
  provider: string
  model: string
  baseUrl: string
  /** Whether a key is configured server-side; the value never comes down. */
  apiKeySet: boolean
  uiLanguage: 'auto' | 'zh' | 'en'
  displayTimezone: string
  retainAudio: 'wav' | 'none'
  uploadChunkSeconds: number
  streamingEnabled: boolean
  speakerEnabled: boolean
}

/** Save patch accepted by the page (all groups). */
export type SettingsSavePatch = {
  deviceId?: string
  autoClassify?: boolean
  confidenceThreshold?: number
  windowSilenceMs?: number
  windowChars?: number
  classifyRules?: boolean
  transcriptClean?: boolean
  transcriptPolish?: boolean
  hotwordsEnabled?: boolean
  hotwords?: string
  punctuationEnabled?: boolean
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
}

/** Card props. */
export interface SettingsCardProps {
  face: SettingsFace
  onSave: (patch: SettingsSavePatch) => Promise<void>
  /** 语言切换即时提交(不经统一保存按钮,用户语义为切了就生效)。 */
  onLanguageChange: (lang: 'auto' | 'zh' | 'en') => Promise<void>
  onTest: () => Promise<{ ok: boolean; ms?: number; message: string }>
  onClassifyNow: () => Promise<void>
  onExportItems: () => Promise<{ md: string; json: string; csv: string }>
  onBackup: () => Promise<string>
  onDeleteAll: () => Promise<void>
  /** Live category set (builtin + custom) for the management rows. */
  categories: readonly CategoryFace[]
  onCategoryCreate: (init: CategoryInitFace) => Promise<void>
  onCategoryUpdate: (key: string, patch: CategoryPatchFace) => Promise<void>
  onCategoryDelete: (key: string) => Promise<void>
  /** Phase-6: engine status snapshot taken when the card opened. */
  streamingStatus: StreamingStatusWireFace | null
  /** Phase-6: live model event (follow(0) channel). */
  modelEvent: { phase: 'preparing' | 'downloading' | 'ready' | 'error'; resource: string; percent?: number; message?: string } | null
  onPrepareStreaming: () => Promise<boolean>
  /** M7: organizations for the management group (name + note + counts). */
  orgs: readonly OrgFace[]
  onOrgCreate: (name: string, note?: string) => Promise<void>
  onOrgUpdate: (id: number, patch: { name?: string; note?: string | null }) => Promise<void>
  onOrgDelete: (id: number) => Promise<{ recordings: number; items: number }>
  pendingCount: number
  timezones: typeof TIMEZONES
  t: (key: VoiceKey, params?: Record<string, string>) => string
}

/** Localized field row inside a panel. */
function Frow(props: { label: string; hint?: string | undefined; children: React.ReactNode }) {
  return (
    <div className={css.frow}>
      <div className={css.frowLabel}>
        <span>{props.label}</span>
        {props.hint !== undefined && <span className={css.frowHint}>{props.hint}</span>}
      </div>
      <div className={css.frowControl}>{props.children}</div>
    </div>
  )
}

/** Localize ms as clock; small helper reused by the clip label. */
function messageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Map a category tone string onto the Badge tone union with a neutral fallback. */
function toneOf(tone: string | null): 'neutral' | 'info' | 'success' | 'warning' {
  return tone === 'info' || tone === 'success' || tone === 'warning' ? tone : 'neutral'
}

/** Trigger a client-side download for one export format. */
function download(name: string, content: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  URL.revokeObjectURL(url)
}

/** Render the full settings card (seven groups). */
export function SettingsCard({
  face, onSave, onLanguageChange, onTest, onClassifyNow, onExportItems, onBackup, onDeleteAll,
  categories, onCategoryCreate, onCategoryUpdate, onCategoryDelete,
  streamingStatus, modelEvent, onPrepareStreaming,
  orgs, onOrgCreate, onOrgUpdate, onOrgDelete,
  pendingCount, timezones, t,
}: SettingsCardProps) {
  const [autoClassify, setAutoClassify] = useState(face.autoClassify)
  const [confidence, setConfidence] = useState(String(face.confidenceThreshold))
  const [windowSilence, setWindowSilence] = useState(String(face.windowSilenceMs))
  const [windowChars, setWindowChars] = useState(String(face.windowChars))
  const [rulesEnabled, setRulesEnabled] = useState(face.rulesEnabled)
  const [transcriptClean, setTranscriptClean] = useState(face.transcriptClean)
  const [transcriptPolish, setTranscriptPolish] = useState(face.transcriptPolish)
  const [hotwordsEnabled, setHotwordsEnabled] = useState(face.hotwordsEnabled)
  const [hotwords, setHotwords] = useState(face.hotwords)
  const [punctuationEnabled, setPunctuationEnabled] = useState(face.punctuationEnabled)
  const [mode, setMode] = useState<'dsh' | 'custom'>(face.mode)
  const [provider, setProvider] = useState(face.provider)
  const [model, setModel] = useState(face.model)
  const [baseUrl, setBaseUrl] = useState(face.baseUrl)
  const [apiKey, setApiKey] = useState('')
  const [rememberedDeviceId, setRememberedDeviceId] = useState(() => readRememberedDeviceId())
  const [keyEditing, setKeyEditing] = useState(false)
  const [uiLang, setUiLang] = useState<'auto' | 'zh' | 'en'>(face.uiLanguage)
  const [timezone, setTimezone] = useState(face.displayTimezone)
  const [streamingOn, setStreamingOn] = useState(face.streamingEnabled)
  const [speakerOn, setSpeakerOn] = useState(face.speakerEnabled)
  const [saving, setSaving] = useState(false)
  const [savedTick, setSavedTick] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; ms?: number; message: string } | null>(null)
  const [backupPath, setBackupPath] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  // 类别管理: add-form fields + per-row edit state (custom categories only).
  const [newKey, setNewKey] = useState('')
  const [newLabel, setNewLabel] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const [newTone, setNewTone] = useState('neutral')
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [editLabel, setEditLabel] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [editTone, setEditTone] = useState('neutral')
  const [catError, setCatError] = useState<string | null>(null)
  // M7: organization management state (add form + per-row edit).
  const [newOrgName, setNewOrgName] = useState('')
  const [newOrgNote, setNewOrgNote] = useState('')
  const [orgEditingId, setOrgEditingId] = useState<number | null>(null)
  const [orgEditName, setOrgEditName] = useState('')
  const [orgEditNote, setOrgEditNote] = useState('')
  const [orgError, setOrgError] = useState<string | null>(null)

  useEffect(() => {

    setAutoClassify(face.autoClassify)
    setTranscriptClean(face.transcriptClean)
    setTranscriptPolish(face.transcriptPolish)
    setHotwordsEnabled(face.hotwordsEnabled)
    setHotwords(face.hotwords)
    setPunctuationEnabled(face.punctuationEnabled)
    setConfidence(String(face.confidenceThreshold))
    setWindowSilence(String(face.windowSilenceMs))
    setWindowChars(String(face.windowChars))
    setRulesEnabled(face.rulesEnabled)
    setMode(face.mode)
    setProvider(face.provider)
    setModel(face.model)
    setBaseUrl(face.baseUrl)
    setUiLang(face.uiLanguage)
    setTimezone(face.displayTimezone)
    setStreamingOn(face.streamingEnabled)
    setSpeakerOn(face.speakerEnabled)
  }, [face])

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      await onSave({
        autoClassify,
        confidenceThreshold: Number(confidence) || 0.75,
        windowSilenceMs: Number(windowSilence) || 2000,
        windowChars: Number(windowChars) || 150,
        classifyRules: rulesEnabled,
        transcriptClean,
        transcriptPolish,
        hotwordsEnabled,
        hotwords,
        punctuationEnabled,
        uiLanguage: uiLang,
        displayTimezone: timezone,
        streaming: { enabled: streamingOn },
        speaker: { enabled: speakerOn },
        classifyModel: {
          mode,
          ...(mode === 'dsh' ? { provider: provider === '' ? null : provider } : {}),
          ...(model === '' ? {} : { model }),
          // dsh 形态显式置空 custom 专属字段:mergeLayers 保留旧键,残留会让
          // patch 层带着上一次的 endpoint/key 形态(schema 允许 null=unset)。
          ...(mode === 'dsh' ? { baseUrl: null, apiKey: null } : {}),
          ...(mode === 'custom' && baseUrl !== '' ? { baseUrl } : {}),
          ...(keyEditing && apiKey !== '' ? { apiKey } : {}),
        },
      })
      setApiKey('')
      setKeyEditing(false)
      setSavedTick(true)
      setTimeout(() => { setSavedTick(false) }, 2500)
    } finally {
      setSaving(false)
    }
  }

  const test = async (): Promise<void> => {
    setTesting(true)
    setTestResult(null)
    try {
      if (keyEditing && apiKey !== '') {
        // The probe must run against the about-to-be-saved key: save first, then test.
        await save()
      }
      const result = await onTest()
      setTestResult(result)
    } catch {
      setTestResult({ ok: false, message: t('settings.testFailed') })
    } finally {
      setTesting(false)
    }
  }

  const exportAs = async (format: 'md' | 'json' | 'csv'): Promise<void> => {
    setExporting(true)
    try {
      const all = await onExportItems()
      const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '')
      const content = all[format]
      if (content !== '') {
        download(`voice-notes-items-${stamp}.${format}`, content,
          format === 'json' ? 'application/json' : format === 'csv' ? 'text/csv' : 'text/markdown')
      }
    } finally {
      setExporting(false)
    }
  }

  const backup = async (): Promise<void> => {
    const path = await onBackup()
    setBackupPath(path)
  }

  const createCategory = async (): Promise<void> => {
    setCatError(null)
    try {
      await onCategoryCreate({
        key: newKey.trim(), label: newLabel.trim(),
        ...(newDescription.trim() === '' ? {} : { description: newDescription.trim() }),
        tone: newTone,
      })
      setNewKey(''); setNewLabel(''); setNewDescription(''); setNewTone('neutral')
    } catch (error) {
      setCatError(messageText(error))
    }
  }

  const saveCategoryEdit = async (key: string): Promise<void> => {
    setCatError(null)
    try {
      await onCategoryUpdate(key, {
        label: editLabel.trim(),
        description: editDescription.trim(),
        tone: editTone,
      })
      setEditingKey(null)
    } catch (error) {
      setCatError(messageText(error))
    }
  }

  const removeCategory = async (key: string): Promise<void> => {
    setCatError(null)
    try {
      await onCategoryDelete(key)
    } catch (error) {
      setCatError(messageText(error))
    }
  }

  // ─── M7 组织管理 handlers ────────────────────────────────────────────────

  const createOrg = async (): Promise<void> => {
    setOrgError(null)
    try {
      await onOrgCreate(newOrgName.trim(), newOrgNote.trim() === '' ? undefined : newOrgNote.trim())
      setNewOrgName(''); setNewOrgNote('')
    } catch (error) {
      setOrgError(messageText(error))
    }
  }

  const saveOrgEdit = async (id: number): Promise<void> => {
    setOrgError(null)
    try {
      await onOrgUpdate(id, { name: orgEditName.trim(), note: orgEditNote.trim() })
      setOrgEditingId(null)
    } catch (error) {
      setOrgError(messageText(error))
    }
  }

  const removeOrg = async (id: number): Promise<void> => {
    setOrgError(null)
    try {
      await onOrgDelete(id)
    } catch (error) {
      setOrgError(messageText(error))
    }
  }

  const tzLabel = timezones.find(entry => entry.iana === timezone)
  const panelCls: string = css.settingsPanel ?? ''
  const labelOf = (entry: typeof timezones[number]) => (uiLang === 'en' ? entry.en : entry.zh)

  return (
    <div className={css.settings}>
      <KevinuiPanel
        className={panelCls}
        title={t('settings.group.classify')}
        subtitle={pendingCount > 0 ? `${t('stats.pending')}: ${pendingCount}` : undefined}
        actions={(
          <>
            {pendingCount > 0 && (
              <Button variant="secondary" size="sm" onClick={() => { void onClassifyNow() }}>
                {t('classify.retry')}
              </Button>
            )}
            <Button variant="primary" size="sm" loading={saving} onClick={() => { void save() }}>
              {savedTick ? t('settings.saved') : t('settings.save')}
            </Button>
          </>
        )}
      >
        <Frow label={t('settings.autoClassify')} hint={t('settings.autoClassifyHint')}>
          <Checkbox checked={autoClassify} onChange={(event) => { setAutoClassify(event.currentTarget.checked) }} />
        </Frow>
        <Frow label={t('settings.confidence')} hint={t('settings.confidenceHint')}>
          <TextField value={confidence} onChange={(event) => { setConfidence(event.currentTarget.value) }} size="sm" />
        </Frow>
        <Frow label={t('settings.rulesSwitch')} hint={t('settings.rulesHint')}>
          <Checkbox checked={rulesEnabled} onChange={(event) => { setRulesEnabled(event.currentTarget.checked) }} />
        </Frow>
        <Frow label={t('settings.hotwordsSwitch')} hint={t('settings.hotwordsSwitchHint')}>
          <Checkbox checked={hotwordsEnabled} onChange={(event) => { setHotwordsEnabled(event.currentTarget.checked) }} />
        </Frow>
        <Frow label={t('settings.hotwords')} hint={t('settings.hotwordsHint')}>
          <TextField value={hotwords} onChange={(event) => { setHotwords(event.currentTarget.value) }} size="sm" />
        </Frow>
        <Frow label={t('settings.punctuation')} hint={t('settings.punctuationHint')}>
          <Checkbox checked={punctuationEnabled} onChange={(event) => { setPunctuationEnabled(event.currentTarget.checked) }} />
        </Frow>
        <Frow label={t('settings.transcriptClean')} hint={t('settings.transcriptCleanHint')}>
          <Checkbox checked={transcriptClean} onChange={(event) => { setTranscriptClean(event.currentTarget.checked) }} />
        </Frow>
        <Frow label={t('settings.transcriptPolish')} hint={t('settings.transcriptPolishHint')}>
          <Checkbox checked={transcriptPolish} onChange={(event) => { setTranscriptPolish(event.currentTarget.checked) }} />
        </Frow>
      </KevinuiPanel>

      <KevinuiPanel
        className={panelCls}
        title={t('settings.group.window')}
        actions={(
          <Button variant="primary" size="sm" loading={saving} onClick={() => { void save() }}>
            {savedTick ? t('settings.saved') : t('settings.save')}
          </Button>
        )}
      >
        <Frow label={t('settings.windowSilence')}>
          <TextField value={windowSilence} onChange={(event) => { setWindowSilence(event.currentTarget.value) }} size="sm" />
        </Frow>
        <Frow label={t('settings.windowChars')}>
          <TextField value={windowChars} onChange={(event) => { setWindowChars(event.currentTarget.value) }} size="sm" />
        </Frow>
      </KevinuiPanel>

      <KevinuiPanel
        className={panelCls}
        title={t('settings.group.model')}
        actions={(
          <Button variant="primary" size="sm" loading={saving} onClick={() => { void save() }}>
            {savedTick ? t('settings.saved') : t('settings.save')}
          </Button>
        )}
      >
        <Frow label={t('settings.modelSource')}>
          <SegmentedControl
            value={mode}
            onChange={setMode}
            options={[
              { value: 'dsh', label: t('settings.modelDsh') },
              { value: 'custom', label: t('settings.modelCustom') },
            ]}
          />
        </Frow>
        {mode === 'dsh' ? (
          <>
            <Frow label={t('settings.provider')} hint={t('settings.dshHint')}>
              <TextField value={provider} onChange={(event) => { setProvider(event.currentTarget.value) }} size="sm" placeholder="deepseek" />
            </Frow>
            <Frow label={t('settings.model')} hint={t('settings.dshHint')}>
              <TextField value={model} onChange={(event) => { setModel(event.currentTarget.value) }} size="sm" placeholder="deepseek-chat" />
            </Frow>
          </>
        ) : (
          <>
            <Frow label={t('settings.baseUrl')}>
              <TextField value={baseUrl} onChange={(event) => { setBaseUrl(event.currentTarget.value) }} size="sm" placeholder="https://api.deepseek.com/v1" />
            </Frow>
            <Frow label={t('settings.model')}>
              <TextField value={model} onChange={(event) => { setModel(event.currentTarget.value) }} size="sm" placeholder="deepseek-chat" />
            </Frow>
            <Frow label={t('settings.apiKey')}>
              <TextField
                value={apiKey}
                onChange={(event) => { setApiKey(event.currentTarget.value); setKeyEditing(true) }}
                onFocus={() => { if (face.apiKeySet && apiKey === '') setKeyEditing(true) }}
                size="sm"
                type="password"
                placeholder={face.apiKeySet && apiKey === '' ? t('settings.apiKeyMasked') : t('settings.apiKeyNew')}
              />
            </Frow>
            <Frow label={t('settings.test')}>
              <span className={css.keyRow}>
                <Button variant="secondary" size="sm" loading={testing} onClick={() => { void test() }}>
                  {testing ? t('settings.testing') : t('settings.test')}
                </Button>
                {testResult !== null && (
                  <span className={testResult.ok ? css.testOk : css.testFail}>{testResult.ok ? '✓ ' : '✗ '}{testResult.message}{testResult.ms !== undefined ? [' (', String(testResult.ms), 'ms)'].join('') : ''}</span>
                )}
              </span>
            </Frow>
          </>
        )}
      </KevinuiPanel>

      <KevinuiPanel className={panelCls} title={t('cat.manage')} subtitle={t('cat.manageHint')}>
        <Frow label={t('cat.count', { n: String(categories.length) })}>
          <span className={css.keySet}>{t('cat.count', { n: String(categories.length) })}</span>
        </Frow>
        {categories.map(category => (
          editingKey === category.key ? (
            <Frow key={`edit-${category.key}`} label={category.key}>
              <span className={css.keyRow}>
                <TextField value={editLabel} onChange={(event) => { setEditLabel(event.currentTarget.value) }} size="sm" placeholder={t('cat.label')} />
                <TextField value={editDescription} onChange={(event) => { setEditDescription(event.currentTarget.value) }} size="sm" placeholder={t('cat.description')} />
                <Select
                  value={editTone}
                  onChange={(value) => { setEditTone(value) }}
                  options={['neutral', 'info', 'success', 'warning'].map(tone => ({ value: tone, label: t(`cat.tone.${tone}` as VoiceKey) }))}
                />
                <Button variant="primary" size="sm" onClick={() => { void saveCategoryEdit(category.key) }}>{t('drawer.save')}</Button>
                <Button variant="ghost" size="sm" onClick={() => { setEditingKey(null) }}>{t('import.cancel')}</Button>
              </span>
            </Frow>
          ) : (
            <Frow key={category.key} label={`${category.label} (${category.key})`} hint={category.description ?? undefined}>
              <span className={css.keyRow}>
                <Badge tone={toneOf(category.tone)}>{t(`cat.tone.${toneOf(category.tone)}`)}</Badge>
                {category.builtin === 1
                  ? <span className={css.keySet}>{t('cat.builtin')}</span>
                  : (
                    <>
                      <Button variant="secondary" size="sm" onClick={() => {
                        setEditingKey(category.key)
                        setEditLabel(category.label)
                        setEditDescription(category.description ?? '')
                        setEditTone(category.tone ?? 'neutral')
                      }}>{t('cat.edit')}</Button>
                      <Button variant="ghost" size="sm" onClick={() => { void removeCategory(category.key) }}>{t('cat.delete')}</Button>
                    </>
                  )}
              </span>
            </Frow>
          )
        ))}
        <Frow label={t('cat.add')} hint={catError ?? t('cat.addHint')}>
          <span className={css.keyRow}>
            <TextField value={newKey} onChange={(event) => { setNewKey(event.currentTarget.value) }} size="sm" placeholder="key" />
            <TextField value={newLabel} onChange={(event) => { setNewLabel(event.currentTarget.value) }} size="sm" placeholder={t('cat.label')} />
            <TextField value={newDescription} onChange={(event) => { setNewDescription(event.currentTarget.value) }} size="sm" placeholder={t('cat.description')} />
            <Select
              value={newTone}
              onChange={(value) => { setNewTone(value) }}
              options={['neutral', 'info', 'success', 'warning'].map(tone => ({ value: tone, label: t(`cat.tone.${tone}` as VoiceKey) }))}
            />
            <Button
              variant="primary"
              size="sm"
              disabled={newKey.trim() === '' || newLabel.trim() === ''}
              onClick={() => { void createCategory() }}
            >
              {t('cat.addGo')}
            </Button>
          </span>
        </Frow>
      </KevinuiPanel>

      <KevinuiPanel
        className={panelCls}
        title={t('settings.group.general')}
        actions={(
          <Button variant="primary" size="sm" loading={saving} onClick={() => { void save() }}>
            {savedTick ? t('settings.saved') : t('settings.save')}
          </Button>
        )}
      >
        <Frow label={t('settings.uiLanguage')} hint={t('settings.uiLanguageHint')}>
          <SegmentedControl
            value={uiLang}
            onChange={(value) => { setUiLang(value); void onLanguageChange(value) }}
            options={[
              { value: 'auto', label: t('settings.langAuto') },
              { value: 'zh', label: t('settings.langZh') },
              { value: 'en', label: t('settings.langEn') },
            ]}
          />
        </Frow>
        <Frow label={t('settings.timezone')} hint={tzLabel !== undefined ? labelOf(tzLabel) : undefined}>

          <Select
            value={timezone}
            onChange={(value) => { setTimezone(value) }}
            options={[
              { value: 'system', label: t('settings.tzSystem') },
              ...timezones.map(entry => ({ value: entry.iana, label: labelOf(entry) })),
            ]}
          />
        </Frow>
      </KevinuiPanel>

      <KevinuiPanel className={panelCls} title={t('settings.group.record')}>
        <Frow label={t('settings.retainAudio')} hint={t('settings.retainHint')}>
          <span className={css.keySet}>{face.retainAudio === 'wav' ? t('settings.retainWav') : t('settings.retainNone')}</span>
        </Frow>
        <Frow label={t('settings.chunkSeconds')}>
          <span className={css.keySet}>{String(face.uploadChunkSeconds)} s</span>
        </Frow>
        <MicSettingsPanel
          t={t}
          deviceId={rememberedDeviceId}
          onDeviceChange={(id) => { setRememberedDeviceId(id); void onSave({ deviceId: id }) }}
        />
      </KevinuiPanel>

      <KevinuiPanel className={panelCls} title={t('settings.group.import')}>
        <Frow label={t('settings.importCaps')} hint={t('import.description')}>
          <span className={css.keySet}>{t('settings.importCapsValue')}</span>
        </Frow>
      </KevinuiPanel>

      <KevinuiPanel className={panelCls} title={t('settings.group.data')}>
        <Frow label={t('settings.exportNotes')} hint={t('settings.exportHint')}>
          <span className={css.keyRow}>
            <Button variant="secondary" size="sm" loading={exporting} onClick={() => { void exportAs('md') }}>Markdown</Button>
            <Button variant="secondary" size="sm" loading={exporting} onClick={() => { void exportAs('json') }}>JSON</Button>
            <Button variant="secondary" size="sm" loading={exporting} onClick={() => { void exportAs('csv') }}>CSV</Button>
          </span>
        </Frow>
        <Frow label={t('settings.backup')} hint={backupPath ?? t('settings.backupHint')}>
          <Button variant="secondary" size="sm" onClick={() => { void backup() }}>{t('settings.backupGo')}</Button>
        </Frow>
        <Frow label={t('settings.clearAll')} hint={t('settings.clearHint')}>
          <AlertDialog
            danger
            title={t('settings.clearAll')}
            description={t('settings.clearConfirm')}
            confirmLabel={t('settings.clearGo')}
            cancelLabel={t('import.cancel')}
            onConfirm={() => { void onDeleteAll() }}
            trigger={<Button variant="ghost" size="sm">{t('settings.clearGo')}</Button>}
          />
        </Frow>
      </KevinuiPanel>

      <KevinuiPanel className={panelCls} title={t('settings.group.engine')}>
        <Frow label={t('settings.streaming')} hint={t('settings.streamingHint')}>
          <Checkbox checked={streamingOn} onChange={(event) => { setStreamingOn(event.currentTarget.checked) }} />
        </Frow>
        <Frow label={t('settings.speaker')} hint={t('settings.speakerHint')}>
          <Checkbox checked={speakerOn} onChange={(event) => { setSpeakerOn(event.currentTarget.checked) }} />
        </Frow>
        <Frow label={t('settings.modelStatus')} hint={t('settings.modelStatusHint')}>
          <span className={css.keyRow}>
            {(() => {
              const live = modelEvent ?? (streamingStatus === null ? null : {
                phase: (streamingStatus.ready ? 'ready' : streamingStatus.preparing ? 'downloading' : streamingStatus.error !== null ? 'error' : 'preparing'),
                resource: streamingStatus.modelId,
                ...(streamingStatus.download !== null ? { percent: streamingStatus.download.percent } : {}),
                ...(streamingStatus.error !== null ? { message: streamingStatus.error } : {}),
              })
              if (live === null) return <span className={css.keySet}>{t('settings.modelIdle')}</span>
              if (live.phase === 'ready') return <span className={css.testOk}>✓ {t('settings.modelReady')}</span>
              if (live.phase === 'error') return <span className={css.testFail}>✗ {t('settings.modelError', { detail: live.message ?? '' })}</span>
              return (
                <span className={css.keySet}>
                  {t('settings.modelDownloading', { percent: String(live.percent ?? 0) })} · {live.resource}
                </span>
              )
            })()}
            <Button variant="secondary" size="sm" onClick={() => { void onPrepareStreaming() }}>
              {t('settings.modelPrepare')}
            </Button>
          </span>
        </Frow>
      </KevinuiPanel>

      <KevinuiPanel className={panelCls} title={t('org.manage')} subtitle={t('org.manageHint')}>
        {orgs.map(org => (
          orgEditingId === org.id ? (
            <Frow key={`org-edit-${org.id}`} label={t('org.edit')}>
              <span className={css.keyRow}>
                <TextField value={orgEditName} onChange={(event) => { setOrgEditName(event.currentTarget.value) }} size="sm" placeholder={t('org.name')} />
                <TextField value={orgEditNote} onChange={(event) => { setOrgEditNote(event.currentTarget.value) }} size="sm" placeholder={t('org.note')} />
                <Button variant="primary" size="sm" onClick={() => { void saveOrgEdit(org.id) }}>{t('drawer.save')}</Button>
                <Button variant="ghost" size="sm" onClick={() => { setOrgEditingId(null) }}>{t('import.cancel')}</Button>
              </span>
            </Frow>
          ) : (
            <Frow key={`org-${org.id}`} label={org.name} hint={`${org.note ?? ''}${org.note === null || org.note === '' ? '' : ' · '}${t('org.counts', { r: String(org.recordings), i: String(org.items) })}`}>
              <span className={css.keyRow}>
                <Button variant="secondary" size="sm" onClick={() => {
                  setOrgEditingId(org.id)
                  setOrgEditName(org.name)
                  setOrgEditNote(org.note ?? '')
                }}>{t('org.edit')}</Button>
                <AlertDialog
                  danger
                  title={t('org.delete')}
                  description={t('org.deleteConfirm', { name: org.name, r: String(org.recordings), i: String(org.items) })}
                  confirmLabel={t('org.deleteGo')}
                  cancelLabel={t('import.cancel')}
                  onConfirm={() => { void removeOrg(org.id) }}
                  trigger={<Button variant="ghost" size="sm">{t('org.delete')}</Button>}
                />
              </span>
            </Frow>
          )
        ))}
        <Frow label={t('org.add')} hint={orgError ?? t('org.addHint')}>
          <span className={css.keyRow}>
            <TextField value={newOrgName} onChange={(event) => { setNewOrgName(event.currentTarget.value) }} size="sm" placeholder={t('org.name')} />
            <TextField value={newOrgNote} onChange={(event) => { setNewOrgNote(event.currentTarget.value) }} size="sm" placeholder={t('org.note')} />
            <Button
              variant="primary"
              size="sm"
              disabled={newOrgName.trim() === ''}
              onClick={() => { void createOrg() }}
            >
              {t('org.addGo')}
            </Button>
          </span>
        </Frow>
      </KevinuiPanel>
    </div>
  )
}

/** Keep the item type referenced so the drawer contract stays colocated. */
export type SettingsItemRef = ItemRow
