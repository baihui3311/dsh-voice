/**
 * Voice-notes Remote mount. The generated projection
 * (`dsh-voice-notes/remote`) is produced by the workspace Typert pass, which
 * requires the package to join the host aggregate — an authorized
 * integration step. Until then the dynamic import degrades with a warning
 * and the UI explains the missing namespace instead of failing the client.
 */
import type { Context } from '@deepseek-ai/cordis'
import voiceNotesRemoteContribution from 'dsh-voice-notes/remote'

/**
 * Mount the generated `voiceNotes` Remote contribution when it is available.
 * @param ctx - client runtime.
 * @returns disposer joining the gateway mount.
 */
export async function mountVoiceNotesRemote(ctx: Context): Promise<() => Promise<void>> {
  try {
    // Static import: tsdown inlines the generated projection (the purity gate
    // only intercepts scoped specifiers), so no module-table row is needed.
    const disposer = await ctx.remote.$mount(voiceNotesRemoteContribution)
    return async () => { await disposer() }
  } catch (error) {
    ctx.logger.warn(
      `voice-notes: the generated Remote projection is not available yet (${error instanceof Error ? error.message : String(error)}); the page and mic stay offline until the package joins the host aggregate`,
    )
    return async () => {}
  }
}
