/**
 * Local minimal snapshot store (phase-fix): the composition's browser bundle
 * graph does not carry `@deepseek-ai/dsh-client-store` as an entry, so the
 * page store uses this drop-in instead of a runtime require that would
 * crash the whole combo script. Semantics preserved for the faceCache chain:
 * `getSnapshot` returns the same object reference between writes, `set`
 * replaces the root with a new shallow-frozen reference, `subscribe` fires
 * once per write, `update` mutates a shallow draft copy.
 */
/** The store face the page store consumes. */
export interface LocalSnapshotStore<T> {
  getSnapshot(): T
  subscribe(fn: () => void): () => void
  update(mutator: (draft: T) => void): void
  set(next: T): void
}

/** Create one local snapshot store over `init`. */
export function createLocalSnapshotStore<T extends object>(init: T): LocalSnapshotStore<T> {
  let state = freezeShallow(init)
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const fn of [...listeners]) fn() }
  return {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    update: (mutator) => {
      const draft = shallowCopy(state)
      mutator(draft)
      state = freezeShallow(draft)
      notify()
    },
    set: (next) => {
      state = freezeShallow(next)
      notify()
    },
  }
}

/** Shallow copy that keeps nested references (faceCache premise ②). */
function shallowCopy<T extends object>(source: T): T {
  return Array.isArray(source) ? ([...source] as unknown as T) : { ...source }
}

/** Dev-frost equivalent: shallow-freeze the root only. */
function freezeShallow<T extends object>(value: T): T {
  try { return Object.freeze(value) } catch { return value }
}
