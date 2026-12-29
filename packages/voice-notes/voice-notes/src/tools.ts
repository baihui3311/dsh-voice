/**
 * Model-facing tool execute functions for the voice notes plugin. These wrap
 * store methods behind the parameter shapes the model tool schema declares.
 * Full `ctx.tools.register` integration requires the workspace aggregate
 * authorization (same gate as the Typert projection); these functions are
 * the execution bodies that will be wired then.
 * @module dsh-voice-notes/tools
 */

import type { VoiceStore } from './store.ts'
import type { ItemPatch, ItemRow, RecordingRow, SegmentRow } from './types.ts'

/** Parameters for `voice_notes_search`. */
export interface SearchToolParams {
  query: string
  category?: string
  from?: string
  to?: string
  source?: string
  orgId?: number
}

/** Parameters for `voice_notes_list`. */
export interface ListToolParams {
  category?: string
  status?: string
  date?: string
  source?: string
  orgId?: number
}

/** Parameters for `voice_notes_update`. */
export interface UpdateToolParams {
  id: number
  category?: string
  status?: string
  title?: string
  orgId?: number
}

/** Parameters for `voice_notes_import_wav`. */
export interface ImportWavParams {
  path: string
}

/** Execute `voice_notes_search`: hit segments + associated items (n5: the store's own title hits — no listItems re-filter). */
export async function toolSearch(store: VoiceStore, params: SearchToolParams): Promise<{
  segments: SegmentRow[]
  items: ItemRow[]
  total: number
}> {
  const result = await store.search(params.query, {
    ...(params.category !== undefined ? { category: params.category } : {}),
    ...(params.from !== undefined ? { from: params.from } : {}),
    ...(params.to !== undefined ? { to: params.to } : {}),
    ...(params.source !== undefined ? { source: params.source as import('./types.ts').RecordingSource } : {}),
    ...(params.orgId !== undefined ? { org_id: params.orgId } : {}),
  })
  return { segments: result.segments, items: result.items, total: result.segments.length }
}

/** Execute `voice_notes_list`: filtered item list. */
export async function toolList(store: VoiceStore, params: ListToolParams): Promise<ItemRow[]> {
  return store.listItems({
    ...(params.category !== undefined ? { category: params.category } : {}),
    ...(params.status !== undefined ? { status: params.status as import('./types.ts').ItemStatus } : {}),
    ...(params.source !== undefined ? { source: params.source as import('./types.ts').RecordingSource } : {}),
    ...(params.orgId !== undefined ? { org_id: params.orgId } : {}),
    limit: 50,
  })
}

/** Execute `voice_notes_update`: write operation (requires tools guard approval). */
export async function toolUpdate(
  store: VoiceStore, params: UpdateToolParams,
): Promise<ItemRow | undefined> {
  const patch: ItemPatch = {}
  if (params.category !== undefined) patch.category = params.category
  if (params.status !== undefined) patch.status = params.status as import('./types.ts').ItemStatus
  if (params.title !== undefined) patch.title = params.title
  if (params.orgId !== undefined) patch.org_id = params.orgId
  patch.updated_at = new Date().toISOString()
  await store.updateItem(params.id, patch)
  return store.getItem(params.id)
}

/** Execute `voice_notes_import_wav`: delegate to the controller's importWav. */
export interface ImportWavResult {
  recordingId: number
  status: string
}

/** Create a tool-facing import callback bound to the controller's importWav. */
export function makeImportWavTool(
  importWav: (path: string) => Promise<{ recordingId: number }>,
  getRow: (id: number) => Promise<RecordingRow | undefined>,
): (params: ImportWavParams) => Promise<ImportWavResult> {
  return async (params) => {
    const { recordingId } = await importWav(params.path)
    const row = await getRow(recordingId)
    return { recordingId, status: row?.status ?? 'processing' }
  }
}

/** Get the recording associated with one item (for the search result). */
export async function getRecordingForItem(
  store: VoiceStore, item: ItemRow,
): Promise<RecordingRow | undefined> {
  return item.recording_id !== null ? store.getRecording(item.recording_id) : undefined
}
