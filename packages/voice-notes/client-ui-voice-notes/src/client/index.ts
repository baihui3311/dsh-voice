/**
 * Browser entry for the voice notes client: the microphone activity that takes
 * over the composer slot, the voice notes page on the keyed main panel, the
 * sidebar entry, and the plugin row. The `voiceNotes` Remote mounts through
 * the generated projection; the speech Remote comes from the composed suite.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { MicActivity } from './MicActivity.tsx'
import { VoiceNotesPage } from './VoiceNotesPage.tsx'
import { SidebarIcon } from './SidebarIcon.tsx'
import { PluginItemStub } from './PluginItemStub.tsx'
import { NS, zh, en } from './locales.ts'
import { observeSpeechReadiness } from './readiness.ts'
import { createMicrophoneDeviceStore, type MicrophoneDevice } from './microphone-device.ts'
import type { ItemRow, SegmentRow } from 'dsh-voice-notes'
import type { CategoryInitFace, CategoryPatchFace, StreamingStatusWireFace } from './page-store.ts'
import { VoiceNotesStore } from './page-store.ts'
import { mountVoiceNotesRemote } from './remote-mount.ts'

/** The id shared by the sidebar entry and the main panel it opens. */
export const PANEL_ID = 'voice-notes' as MainPanelId

/** Plugins whose client contributions must mount before this one. The names
 * are service keys as provided (`provide('layout', …)`, the slots registry's
 * `'slots'`, locale's `'locale'`, the gateway's `'remote'`) — the audit
 * resolves them with `ctx.get`, so package names would never match and the
 * entry would stay pending. The gateway's per-namespace service
 * `remote.voiceNotes` (installed by `$mount` during this entry's own apply)
 * must NOT gate the module — it does not exist until this apply mounts it —
 * so the UI registration runs in a `ctx.inject` scope that declares it. */
export const inject = ['slots', 'layout', 'locale', 'remote']

/**
 * Activate the voice notes UI and Remote.
 * @param ctx - client runtime.
 * @returns complete disposer.
 */
declare const window: Record<string, unknown> & { __VN_LOG__?: string[] }

export async function apply(ctx: Context): Promise<() => Promise<void>> {
  const log = (m: string): void => {
    const w = window as { __VN_LOG__?: string[] }
    w.__VN_LOG__ = (w.__VN_LOG__ ?? []).concat(m)
  }
  log('apply:start')
  log('before mountRemote')
  const disposeRemote = await mountVoiceNotesRemote(ctx)
  log('after mountRemote')

  // The `ctx` parameter shadows the entry context: every service read inside
  // runs against the injected scope that declares `remote.voiceNotes`.
  const registerUi = (ctx: Context): void => {
    log('registerUi:start')
    try {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'voice-notes-client: dictionaries')
    } catch {
      // locale service not injected in this composition; the slot-level
      //  declarations still route the slot copy.
    }
    const recordings = new Set<unknown>()
    ctx.effect(() => () => { recordings.clear() }, 'voice-notes-client: recordings')
    const microphone = createMicrophoneDeviceStore()
    const readiness = observeSpeechReadiness(ctx)
    ctx.effect(() => readiness.dispose, 'voice-notes-client: speech readiness')
    const snapshot = readiness.state.getSnapshot()
    const store = new VoiceNotesStore(ctx, { connected: snapshot.connected, error: snapshot.error })
    ctx.effect(() => {
      const unsubscribe = readiness.state.subscribe(() => {
        store.speech(readiness.state.getSnapshot())
      })
      return () => { unsubscribe() }
    }, 'voice-notes-client: readiness mirror')
    ctx.effect(() => () => { void store.dispose() }, 'voice-notes-client: session disposal')

    // Composed page face: snapshot data + methods, referentially refreshed by the inner store.
    const pageFace = {
      getSnapshot: () => store.pageFace(),
      subscribe: (fn: () => void): () => void => store.state.subscribe(fn),
    }
    const pageActions = {
      startNotes: (): Promise<void> => store.startNotes(microphone.getSnapshot().id),
      pauseNotes: () => { store.pauseNotes() },
      resumeNotes: () => { store.resumeNotes() },
      liveLevel: () => store.liveLevel(),
      liveElapsed: () => store.liveElapsedMs(),
      stopNotes: (): Promise<void> => store.stopNotes(),
      select: (recordingId: number): Promise<void> => store.select(recordingId),
      refresh: (): Promise<void> => store.load(),
      searchNotes: (query: string): Promise<{ segments: SegmentRow[]; items: ItemRow[] }> => store.searchNotes(query),
      exportItems: (): Promise<{ md: string; json: string; csv: string }> => store.exportItems(),
      backupDb: (): Promise<string> => store.backupDb(),
      deleteAllData: (): Promise<void> => store.clearAllData(),
      deleteRecording: (recordingId: number): Promise<void> => store.deleteRecording(recordingId),
      reviewMerge: (rec: number): Promise<{ applied: number; merges: number; retitles: number }> => store.reviewMerge(rec),
      rollbackMerge: (rec: number): Promise<number> => store.rollbackMerge(rec),
      deleteItem: (id: number): Promise<void> => store.deleteItem(id),
      deleteSegment: (rec: number, seq: number): Promise<number[]> => store.deleteSegment(rec, seq),
      loadCategories: (): Promise<void> => store.loadCategories(),
      createCategory: (init: CategoryInitFace): Promise<void> => store.createCategory(init),
      updateCategory: (key: string, patch: CategoryPatchFace): Promise<void> => store.updateCategory(key, patch),
      deleteCategory: async (key: string): Promise<number> => store.deleteCategory(key),
      openModelFeed: (): void => { store.openModelFeed() },
      streamingStatus: (): Promise<StreamingStatusWireFace | null> => store.streamingStatus(),
      streamingPrepare: (): Promise<boolean> => store.streamingPrepare(),
      loadOrgs: (): Promise<void> => store.loadOrgs(),
      selectOrg: (orgId: number | null): void => { store.selectOrg(orgId) },
      createOrg: (name: string, note?: string): Promise<void> => store.createOrg(name, note),
      updateOrg: (id: number, patch: { name?: string; note?: string | null }): Promise<void> => store.updateOrg(id, patch),
      deleteOrg: async (id: number): Promise<{ recordings: number; items: number }> => store.deleteOrg(id),
      setRecordingOrg: (rec: number, orgId: number | null): Promise<void> => store.setRecordingOrg(rec, orgId),
      setItemsOrg: (ids: number[], orgId: number | null): Promise<void> => store.setItemsOrg(ids, orgId),
      classifyPending: (recordingId: number): Promise<void> => store.classifyNow(recordingId),
      updateItem: (id: number, patch: Parameters<VoiceNotesStore['updateItem']>[1]): Promise<void> => store.updateItem(id, patch),
      saveSettings: (patch: Parameters<VoiceNotesStore['saveSettings']>[0]): Promise<void> => store.saveSettings(patch),
      testSettings: (): Promise<{ ok: boolean; ms?: number; message: string }> => store.testSettings(),
      loadSettings: (): ReturnType<VoiceNotesStore['loadSettings']> => store.loadSettings(),
      enqueueImports: (files: File[]): void => { store.enqueueImports(files) },
      setDragOver: (active: boolean): void => { store.setDragOver(active) },
      cancelImport: (recordingId: number): void => { void store.cancelImport(recordingId) },
      retryImport: (recordingId: number): void => {  store.retryImport(recordingId) },
      removeImportCard: (queueIndex: number): void =>{  store.removeImportCard(queueIndex) },
      clearImportDone: (): void => { store.clearImportDone() },
      clearStreamingNotice: (): void => { store.clearStreamingNotice() },
      exportRecording: (recordingId: number, format: 'srt' | 'vtt' | 'txt', downloadName: string): Promise<void> =>
        store.exportRecording(recordingId, format, downloadName),
    }

    // The composer mic: single slot, priority -10 takes over the experimental button.
    ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({
      name: 'conversation.input.activity',
      priority: -10,
      locale: NS,
      inject: () => ({
        hooks: { voiceNotes: store.state, speechReadiness: readiness.state, microphoneDevice: microphone },
        session: store,
        selectMicrophone: (device: MicrophoneDevice) => { microphone.set(device) },
        openPage: () => { ctx.layout.selectPanel(PANEL_ID) },
      }),
    }, MicActivity))

    // The page: a global keyed main panel opened from the sidebar.
    ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: () => ({
        hooks: { voiceNotes: pageFace },
        actions: pageActions,
      }),
    }, VoiceNotesPage))

    // The sidebar entry.
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 3,
      label: () => zh['panel.label'],
      locale: NS,
    }, SidebarIcon))

    // The plugin-manager row. The slot is declared by the Plugins page's
    // children table, so its static SlotMap union only carries the name while
    // that type face is loaded — loading it would drag plugin-manager sources
    // into this project through declarationMap resolution, so the registration
    // stays erased. Compositions without the Plugins page reject the unknown
    // slot and the manager's own bundle listing still shows the plugin.
    try {
      type ErasedSlots = {
        inject(slotName: string, factory: () => unknown): unknown
        register(options: unknown, component: unknown): () => void
      }
      const slots = ctx.slots as unknown as ErasedSlots
      slots.inject('plugins.item', () => slots.register({
        name: 'plugins.item',
        id: PANEL_ID,
        locale: NS,
      }, PluginItemStub))
    } catch {
      // plugin-manager panel not composed in this profile; no custom row.
    }

    void store.load().catch(() => undefined)
    log('registerUi complete: slots registered')
  }

  // registerUi reads `remote.voiceNotes` — the per-namespace service the
  // gateway installs during `$mount` above. It cannot gate the module (the
  // audit would deadlock: the service only exists once this apply mounts it),
  // so the reads happen inside an injected scope instead.
  log('before inject scope')
  const ui = ctx.inject(['remote.voiceNotes', 'remote.speech', 'slots', 'layout', 'locale'], (uiCtx: Context) => {
    registerUi(uiCtx)
  })
  try {
    await ui
    log('ui settled ok')
  } catch (error) {
    log('ui rejected: ' + (error instanceof Error ? error.message : String(error)))
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await disposeRemote()
  }
}
