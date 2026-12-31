/**
 * Voice-notes Remote mount. The generated projection
 * (`dsh-voice-notes/remote`) is produced by the workspace Typert pass, which
 * requires the package to join the host aggregate — an authorized
 * integration step. Until then the dynamic import degrades with a warning
 * and the UI explains the missing namespace instead of failing the client.
 */
import type { Context } from '@deepseek-ai/cordis'

/**
 * Mount the generated `voiceNotes` Remote contribution when it is available.
 * In this extracted tree only the bare controller ships (the generated
 * projection requires the authorized workspace Typert pass), so the dynamic
 * import plus the catch below degrade exactly as designed.
 * @param ctx - client runtime.
 * @returns disposer joining the gateway mount.
 */
export async function mountVoiceNotesRemote(ctx: Context): Promise<() => Promise<void>> {
  try {
    // Dynamic import: a missing or non-contribution projection resolves to a
    // runtime error here instead of a module-level failure, so the client
    // keeps booting with the page and mic offline (see the warning path).
    const mod: any = await import('dsh-voice-notes/remote')
    const disposer = await ctx.remote.$mount(mod.default)
    return async () => { await disposer() }
  } catch (error) {
    ctx.logger.warn(
      `voice-notes: the generated Remote projection is not available yet (${error instanceof Error ? error.message : String(error)}); the page and mic stay offline until the package joins the host aggregate`,
    )
    return async () => {}
  }
}
