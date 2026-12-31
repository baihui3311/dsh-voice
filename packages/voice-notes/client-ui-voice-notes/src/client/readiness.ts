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
  /** 自动 prepare 已触发的 provider(每进程一次;失败可重试)。 */
  const prepared = new Set<string>()
  const poll = async (): Promise<void> => {
    if (stopped) return
    try {
      const catalog = unwrap(await speech.catalog())
      const views = catalog.providers
      const localReady = views.some(p => p.preparation.phase === 'ready' || p.preparation.phase === 'standby')
      state.set({ catalog, connected: localReady, error: null })
      // 本地 provider 处于 unprepared(宿主重启后 worker 未启动)时自动触发一次
      // prepare:加载/唤醒流程经轮询可见(waking/loading→standby),按钮随下一轮
      // 轮询点亮;每进程每个 provider 只自动触发一次,失败留给手动准备入口。
      for (const p of views) {
        if (p.preparation.phase !== 'unprepared' || prepared.has(p.id)) continue
        prepared.add(p.id)
        void speech.prepare(p.id).catch(() => { prepared.delete(p.id) })
      }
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
