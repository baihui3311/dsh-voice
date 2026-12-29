/** One reconnecting speech readiness mirror shared by the mic and the page. */
import type { Context } from '@deepseek-ai/cordis'
import { createLocalSnapshotStore, type LocalSnapshotStore } from './local-store.ts'
import { speechOf, unwrap, type SpeechCatalogLike } from './speech.ts'

/** Complete provider state, with a transport failure that never rewrites Host readiness. */
export interface SpeechReadiness {
  readonly catalog: SpeechCatalogLike | null
  readonly connected: boolean
  readonly error: string | null
}

/**
 * Subscribe once per Client plugin, independent of rendered pages and Sessions.
 * Transport note: the carrier stream rides the gateway mux WebSocket, which is
 * not always dialed in every composition — so readiness is driven by the
 * plain HTTP `catalog` RPC (always reachable) instead of the stream. The
 * connected flag means "a local provider is prepared", which is what the mic
 * buttons actually gate on for host-local recognition.
 * @param ctx - mounted client context whose `remote.speech` namespace serves readiness.
 * @returns shared readiness snapshot and joined observation cleanup.
 */
export function observeSpeechReadiness(ctx: Context): { state: LocalSnapshotStore<SpeechReadiness>; dispose: () => Promise<void> } {
  const state = createLocalSnapshotStore<SpeechReadiness>({ catalog: null, connected: false, error: null })
  const speech = speechOf(ctx)
  if (speech === undefined) {
    state.set({ catalog: null, connected: false, error: 'speech remote is not mounted in this composition' })
    return { state, dispose: async () => {} }
  }
  let stopped = false
  const poll = async (): Promise<void> => {
    if (stopped) return
    try {
      const catalog = unwrap(await speech.catalog())
      const views = catalog.providers
      const localReady = views.some(p => p.preparation.phase === 'ready' || p.preparation.phase === 'standby')
      state.set({ catalog, connected: localReady, error: null })
    } catch (error) {
      state.set({ ...state.getSnapshot(), connected: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
  void poll()
  const timer = window.setInterval(() => { void poll() }, 5000)
  return {
    state,
    dispose: () => {
      stopped = true
      window.clearInterval(timer)
      return Promise.resolve()
    },
  }
}
