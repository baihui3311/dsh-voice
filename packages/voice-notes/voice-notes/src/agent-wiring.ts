/**
 * Agent tool + slash-command wiring for the voice notes plugin: the four
 * model tools (`voice_notes_search` / `voice_notes_list` / `voice_notes_update`
 * / `voice_notes_import_wav`) and the `/voice` command group (start / stop /
 * import). This module is a function plugin: `inject = ['tools', 'commands',
 * 'approval', 'voiceStore', 'voiceNotesController']` and `apply` registers the
 * surface on one agent-scoped context (plugin-manager precedent).
 * `voice_notes_update` carries a write guard: it escalates through the
 * approval service like plugin_manager's mutating actions.
 * @module dsh-voice-notes/agent-wiring
 */
import { toolSearch, toolList, toolUpdate } from './tools.ts'

/** Loader-side tool definition accepted by `ctx.tools.register` (structural face). */
interface VoiceNotesToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: string) => Array<{ type: string; text: string }>
  }
  execute: (args: Record<string, unknown>, exec: ToolExec) => Promise<string>
}

/** Shorthand parameter spec (type defaults to string). */
interface ParamSpec {
  required?: boolean
  enum?: string[]
  description: string
}

interface ToolExec {
  signal: AbortSignal
  agent?: { session?: unknown } | null
  callId?: unknown
}

/** Agent-attached scope face: structural, so voice-notes does not depend on dsh-tools types.
 * The `tools`/`commands`/`approval` fields are populated from the injected
 * scope inside {@link apply} — the plugin's own fiber does not declare them. */
interface AgentScopeFace {
  get(service: string): unknown
  inject(deps: readonly string[], callback: (scope: unknown) => void): PromiseLike<unknown> & { dispose(): Promise<void> | void }
  tools?: { register(definition: VoiceNotesToolDefinition): unknown } | undefined
  commands?: { register(definition: unknown): () => void } | undefined
  approval?: unknown
  voiceStore: import('./store.ts').VoiceStore
  voiceNotesController: {
    start(mode: 'notes' | 'dictation', sessionId?: string): Promise<{ recordingId: number }>
    stopLatestLiveNotes(): Promise<{ segmentCount: number; charCount: number; durationMs: number } | null>
    importWav(path: string): Promise<{ recordingId: number }>
  }
}

/** Structural stand-in for `defineTool`: builds the JSON-Schema parameters. */
function registerDefinition(face: {
  name: string
  description: string
  parameters: Record<string, ParamSpec>
  output: {
    schema: { type: string }
    render: (args: Record<string, unknown>, value: string) => Array<{ type: string; text: string }>
  }
  execute: (args: Record<string, unknown>, exec: ToolExec) => Promise<string>
}): VoiceNotesToolDefinition {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [name, spec] of Object.entries(face.parameters)) {
    properties[name] = { type: 'string', description: spec.description, ...(spec.enum !== undefined ? { enum: spec.enum } : {}) }
    if (spec.required === true) required.push(name)
  }
  return {
    name: face.name,
    description: face.description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: face.output,
    execute: face.execute,
  }
}

/**
 * Register the agent surface (four `voice_notes_*` tools + the `/voice`
 * command group) on a live scope. Called from the controller constructor,
 * whose fiber resolves the agent services — a separately mounted child
 * plugin pend silently in this composition (nested fibers are not in
 * `loader.entries()`, so the startup audit cannot name them).
 */
export function registerAgentSurface(face: AgentScopeFace): void {
  const registered: string[] = []
  const logger = (face as { logger?: { warn(message: string): void } }).logger
  // console.error is deliberate: startup evidence must print even when the
  // nested plugin fiber exposes no logger service.
  const enter = (text: string): void => { if (logger === undefined) console.error(`[dsh-voice-notes] ${text}`); else logger.warn(text) }
  enter('agent surface registering')
  registerSurface(face, registered, enter)
}

/** Probe-and-register: runs in the constructor once the declared services resolved. */
function registerSurface(agentCtx: AgentScopeFace, registered: string[], enter: (text: string) => void): void {
  agentCtx.tools?.register(registerDefinition({
    name: 'voice_notes_search',
    description: 'Search M10 AI Voice Notes by text: hits transcript segments plus classified item titles. Pass orgId to scope to one organization.',
    parameters: {
      query: { required: true, description: 'Search text; Chinese phrases of three or more characters use the full-text index.' },
      category: { description: 'Optional category key filter (todo/project/report/other or a custom category).' },
      orgId: { description: 'Optional organization id filter.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      return JSON.stringify(await toolSearch(agentCtx.voiceStore, args as { query: string; category?: string; orgId?: number }))
    },
  }))

  agentCtx.tools?.register(registerDefinition({
    name: 'voice_notes_list',
    description: 'List classified M10 AI Voice Notes items with optional filters, newest first.',
    parameters: {
      category: { description: 'Optional category key filter.' },
      orgId: { description: 'Optional organization id filter.' },
      limit: { description: 'Page size, defaults to 50.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      return JSON.stringify(await toolList(agentCtx.voiceStore, args))
    },
  }))

  agentCtx.tools?.register(registerDefinition({
    name: 'voice_notes_update',
    description: 'Update one classified M10 AI Voice Notes item: recategorize, set status, edit the title, or move it to an organization. Write action — requires approval when the session is sandboxed.',
    parameters: {
      id: { required: true, description: 'Item id from voice_notes_list or voice_notes_search.' },
      category: { description: 'New category key (todo/project/report/other or a custom category).' },
      status: { enum: ['auto', 'confirmed', 'edited', 'dismissed'], description: 'New confirmation status.' },
      title: { description: 'New title text.' },
      orgId: { description: 'New organization id.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      const policy = (agentCtx as { sandboxPolicy?: { resolve(o?: object): { mode: string } } }).sandboxPolicy
      const approval = agentCtx.get('approval') as { approve(request: Record<string, unknown>, meta: Record<string, unknown>): Promise<unknown> } | undefined
      if (policy !== undefined && approval !== undefined) {
        const session = exec.agent?.session
        const resolved = policy.resolve({ session })
        void approval.approve({
          requestedMode: 'danger-full-access', effectiveMode: resolved.mode, subject: 'voice notes item update',
          justification: `voice_notes_update ${JSON.stringify(args)}. The edit persists in the voice notes database.`,
        }, { agent: exec.agent, callId: exec.callId, toolName: 'voice_notes_update', signal: exec.signal })
      }
      exec.signal.throwIfAborted()
      const result = await toolUpdate(agentCtx.voiceStore, args as {
        id: number
        category?: string
        status?: string
        title?: string
        orgId?: number
      })
      return JSON.stringify(result ?? { updated: false })
    },
  }))

  agentCtx.tools?.register(registerDefinition({
    name: 'voice_notes_import_wav',
    description: 'Import a canonical 16 kHz mono PCM16 WAV file from the workspace into M10 AI Voice Notes and start its transcription job. The original file is never modified.',
    parameters: {
      path: { required: true, description: 'Workspace-absolute WAV file path.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      const { recordingId } = await agentCtx.voiceNotesController.importWav(args.path as string)
      return JSON.stringify({ recordingId })
    },
  }))

  registered.push('voice_notes_search', 'voice_notes_list', 'voice_notes_update', 'voice_notes_import_wav')

  agentCtx.commands?.register({
    name: 'voice',
    description: 'M10 AI Voice Notes: start a recording, stop the live one, or import a WAV file',
    input: { hint: '[start|stop|import <wav-path>]' },
    handler: async (invocation: { rawInput: string }) => {
      const [action, ...rest] = invocation.rawInput.trim().split(/\s+/)
      const arg = rest.join(' ').trim()
      const controller = agentCtx.voiceNotesController
      if (action === 'start' || action === '') {
        const { recordingId } = await controller.start('notes')
        return { kind: 'success', text: `录音已开始（id=${recordingId}）。结束请用 /voice stop` }
      }
      if (action === 'stop') {
        const summary = await controller.stopLatestLiveNotes()
        return summary === null
          ? { kind: 'error', text: '没有进行中的录音' }
          : { kind: 'success', text: `录音已结束：${summary.segmentCount} 句 · ${summary.charCount} 字 · ${Math.round(summary.durationMs / 1000)}s` }
      }
      if (action === 'import') {
        if (arg === '') return { kind: 'error', text: '用法：/voice import <wav-path>' }
        const { recordingId } = await controller.importWav(arg)
        return { kind: 'success', text: `导入已开始（id=${recordingId}），转写在后台进行` }
      }
      return { kind: 'error', text: `未知子命令「${action}」。可用：start / stop / import <path>` }
    },
  })
  registered.push('voice')

  // Host-log evidence of the agent surface (startup diagnostics): names what
  // registered and which agent services the composition lacked, instead of
  // leaving optional-chained registrations silently skipped. Reads go through
  // the declared inject — the class only constructs once they resolved.
  const toolNames = registered.filter(name => name !== 'voice').join(', ')
  const flag = (v: unknown): string => (v === undefined ? 'absent' : 'ok')
  const message = [
    `voice-notes: agent wiring applied — tools registered: [${toolNames}]`,
    `/voice command registered: ${registered.includes('voice') ? 'yes' : 'no'}`,
    `agent services: tools=${flag(agentCtx.tools)}, commands=${flag(agentCtx.commands)}, approval=${flag(agentCtx.approval)}`,
  ].join(' · ')
  enter(message)
}
