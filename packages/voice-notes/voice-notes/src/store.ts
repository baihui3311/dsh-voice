/**
 * VoiceStore — the authoritative `node:sqlite` store for voice notes:
 * recordings / segments / items with an external-content FTS5 index over
 * segment text. Owns the database open sequence, schema materialization, and
 * the CRUD surface the Remote API is projected from.
 * @module dsh-voice-notes/store
 */

import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { dshHomePath, expandHomePath } from '@deepseek-ai/dsh-home-paths'
import {
  BUILTIN_CATEGORY_ROWS, CATEGORIES_DDL, INDEXES_DDL, ITEMS_DDL, RECORDINGS_DDL, SEGMENTS_DDL, SEGMENTS_FTS_DDL,
  SEGMENTS_FTS_TRIGGERS_DDL, SETTINGS_DDL, VOICE_NOTES_APPLICATION_ID, VOICE_NOTES_SCHEMA_VERSION, ORG_INDEXES_DDL,
} from './schema.ts'
import { BUILTIN_ITEM_CATEGORIES } from './types.ts'
import type {
  CategoryInit, CategoryPatch, CategoryRow, ItemFilter, ItemInit, ItemPatch, ItemRow,
  OrgRow, RecordingFilter, RecordingInit, RecordingPatch, RecordingRow, SearchFilter, SegmentInit, SegmentRow,
  VoiceSearchResult,
} from './types.ts'

/** Default database path under the harness home; `DSH_HOME` is honored. */
export const DEFAULT_VOICE_DB_PATH = dshHomePath('voice-notes', 'voice.db')

/** Guard period SQLite waits on a locked database before failing a write. */
export const VOICE_NOTES_BUSY_TIMEOUT_MS = 5000

/** Store-facing slice of the plugin configuration; `path` defaults under the harness home. */
export interface VoiceStoreConfig {
  path?: string
}

/** Narrowed row of `PRAGMA table_info` / `sqlite_master` reads. */
interface NameRow {
  name: string
}

/**
 * Exclusively create a missing database file with owner-only permissions.
 * Existing files retain their modes, and errors other than `EEXIST` propagate.
 * `DatabaseSync` reopens by path, so this does not protect confidentiality or
 * integrity when another principal can replace the database entry in its
 * parent directory.
 */
/* jscpd:ignore-start -- deliberately mirrors the storage-sqlite/session-query-sqlite
   open sequence: each package owns a distinct database identity and schema, and a
   shared helper would couple otherwise independent storage owners. */
async function createDatabaseFile(path: string): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/**
 * Open the voice notes database and materialize its schema.
 *
 * Open sequence: `foreign_keys` first so every later statement honors the
 * references; then the `application_id` refusal before any mutating pragma, so
 * a foreign database is never touched; then `WAL` and the lock wait; then the
 * tables; and the `user_version` stamp only after the layout is complete, so a
 * failure partway leaves fresh databases unstamped and re-initializable.
 * @param path - database file path (`~` expanded) or `:memory:`; missing filesystem paths are created owner-only.
 * @returns the open handle owned by the VoiceStore service.
 */
export async function openVoiceNotesDatabase(path: string): Promise<DatabaseSync> {
  const actual = path === ':memory:' ? path : resolve(expandHomePath(path))
  if (actual !== ':memory:') {
    await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
    await createDatabaseFile(actual)
  }
  const db = new DatabaseSync(actual)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    const { application_id: applicationId } = db.prepare('PRAGMA application_id').get() as { application_id: number }
    const userTables = listUserTables(db)
    if (applicationId !== 0 && applicationId !== VOICE_NOTES_APPLICATION_ID) {
      throw new Error(`voice notes database at "${actual}" belongs to another application`)
    }
    if (applicationId === 0 && userTables.length > 0) {
      throw new Error(`voice notes database at "${actual}" is not empty and carries no application stamp`)
    }
    // Mutating pragmas only after refusing foreign or unrecognized files.
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(`PRAGMA busy_timeout = ${VOICE_NOTES_BUSY_TIMEOUT_MS}`)
    const { user_version: onDisk } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (onDisk > VOICE_NOTES_SCHEMA_VERSION) {
      throw new Error(
        `voice notes database at "${actual}" has schema version ${onDisk}, newer than this build (${VOICE_NOTES_SCHEMA_VERSION}); upgrade the harness first`,
      )
    }
    db.exec(`PRAGMA application_id = ${VOICE_NOTES_APPLICATION_ID}`)
    // m1: v0 half-initialized database (application_id stamped, user_version
    // never set) — self-heal the later-added columns so the v0 tables match
    // the current DDL before the CREATE IF NOT EXISTS pass runs.
    if (onDisk === 0 && userTables.length > 0) {
      try { db.exec('ALTER TABLE recordings ADD COLUMN org_id INTEGER REFERENCES orgs(id) ON DELETE SET NULL') } catch { /* column exists */ }
      try { db.exec('ALTER TABLE items ADD COLUMN org_id INTEGER REFERENCES orgs(id) ON DELETE SET NULL') } catch { /* column exists */ }
      try { db.exec('ALTER TABLE segments ADD COLUMN speaker INTEGER') } catch { /* column exists */ }
    }
    // v1→v2 migration: ALTER ADD COLUMN on existing tables BEFORE re-running
    // CREATE TABLE IF NOT EXISTS (whose DDL already includes org_id), so old
    // rows get the new column with NULL values while fresh databases start
    // with the full layout. CREATE TABLE orgs is idempotent.
    if (onDisk >= 1 && onDisk < VOICE_NOTES_SCHEMA_VERSION) {
      db.exec(`CREATE TABLE IF NOT EXISTS orgs (
        id         INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL UNIQUE,
        note       TEXT,
        created_at TEXT    NOT NULL
      ) STRICT`)
      try { db.exec('ALTER TABLE recordings ADD COLUMN org_id INTEGER REFERENCES orgs(id) ON DELETE SET NULL') } catch { /* column exists */ }
      try { db.exec('ALTER TABLE items ADD COLUMN org_id INTEGER REFERENCES orgs(id) ON DELETE SET NULL') } catch { /* column exists */ }
      db.exec(ORG_INDEXES_DDL)
    }
    // v2→v3 migration (v1 upgraders pass through here too, after the v1→v2
    // ALTERs above): the categories table arrives alongside a rebuild of
    // `items` (its pre-v3 CHECK pinned category to the builtin four). SQLite
    // cannot ALTER a CHECK away, so: create `items_v3_build` with the relaxed
    // DDL, copy every column verbatim, drop, rename. The FTS index covers
    // segments only and is untouched; item indexes re-materialize from
    // INDEXES_DDL afterwards.
    if (onDisk >= 1 && onDisk < VOICE_NOTES_SCHEMA_VERSION) {
      // Atomic rebuild: a crash mid-copy never leaves a half-populated table.
      transaction(db, () => {
        db.exec('CREATE TABLE IF NOT EXISTS items_v3_build (\n    id            INTEGER PRIMARY KEY,\n    recording_id  INTEGER REFERENCES recordings(id) ON DELETE SET NULL,\n    segment_ids   TEXT     NOT NULL,\n    category      TEXT     NOT NULL,\n    title         TEXT     NOT NULL,\n    detail        TEXT,\n    confidence    REAL     NOT NULL,\n    status        TEXT     NOT NULL DEFAULT \'auto\' CHECK (status IN (\'auto\',\'confirmed\',\'edited\',\'dismissed\')),\n    due_date      TEXT,\n    priority      TEXT     CHECK (priority IN (\'high\',\'medium\',\'low\') OR priority IS NULL),\n    source        TEXT     NOT NULL DEFAULT \'llm\' CHECK (source IN (\'rule\',\'llm\',\'manual\')),\n    created_at    TEXT     NOT NULL,\n    updated_at    TEXT,\n    org_id        INTEGER  REFERENCES orgs(id) ON DELETE SET NULL\n  ) STRICT')
        db.exec(`
          INSERT INTO items_v3_build (id, recording_id, segment_ids, category, title, detail, confidence, status, due_date, priority, source, created_at, updated_at, org_id)
          SELECT id, recording_id, segment_ids, category, title, detail, confidence, status, due_date, priority, source, created_at, updated_at, org_id FROM items
        `)
        db.exec('DROP TABLE items')
        db.exec('ALTER TABLE items_v3_build RENAME TO items')
      })
    }
    // v3→v4: nullable speaker column (diarization label). ALTER ADD COLUMN —
    // existing rows read NULL, matching the disabled-by-default semantics.
    if (onDisk >= 1 && onDisk < VOICE_NOTES_SCHEMA_VERSION) {
      try { db.exec('ALTER TABLE segments ADD COLUMN speaker INTEGER') } catch { /* column exists */ }
    }
    // v4→v5: the `settings` key-value table (plugin-owned settings storage).
    // Pure ADD TABLE — business rows are untouched and patch-layer leftovers
    // are deliberately not migrated.
    if (onDisk >= 1 && onDisk < VOICE_NOTES_SCHEMA_VERSION) {
      db.exec(SETTINGS_DDL)
    }
    // v5→v6: nullable `segments.polished` column (LLM-polished display text;
    // the raw `text` column is never modified, so原文对照始终可回溯).
    if (onDisk >= 5 && onDisk < VOICE_NOTES_SCHEMA_VERSION) {
      try { db.exec('ALTER TABLE segments ADD COLUMN polished TEXT') } catch { /* column exists */ }
    }
    db.exec(RECORDINGS_DDL)
    db.exec(SEGMENTS_DDL)
    db.exec(ITEMS_DDL)
    db.exec(INDEXES_DDL)
    db.exec(CATEGORIES_DDL)
    db.exec(SETTINGS_DDL)
    db.exec(SEGMENTS_FTS_DDL)
    db.exec(SEGMENTS_FTS_TRIGGERS_DDL)
    if (onDisk !== VOICE_NOTES_SCHEMA_VERSION) {
      // 迁移/建库收尾：外部内容 FTS 全量重索引（幂等）——老库升级后迁移前
      // 段落必须可被中文三字搜索命中（验收 A1 取证的空桶缺口）。纯 v4 重开
      // 不进入本分支，避免无谓的全量 rebuild 开销。
      db.exec("INSERT INTO segments_fts(segments_fts) VALUES('rebuild')")
    }
    // Fresh v0 databases get the orgs table + indexes from the full DDL.
    if (onDisk < VOICE_NOTES_SCHEMA_VERSION) {
      db.exec('CREATE TABLE IF NOT EXISTS orgs ( id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, note TEXT, created_at TEXT NOT NULL ) STRICT')
      for (const row of BUILTIN_CATEGORY_ROWS) {
        db.prepare('INSERT OR IGNORE INTO categories (key, label, label_en, description, tone, builtin, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
          .run(row.key, row.label, row.labelEn, row.description, row.tone, nowIso())
      }
    }
    if (onDisk !== VOICE_NOTES_SCHEMA_VERSION) {
      // Stamp v5 LAST: the stamp asserts the layout is complete.
      db.exec(`PRAGMA user_version = ${VOICE_NOTES_SCHEMA_VERSION}`)
    }
    return db
  } catch (error: unknown) {
    db.close()
    throw error
  }
}

/** User-created table names, in declaration order. */
function listUserTables(db: DatabaseSync): string[] {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  ).all() as unknown as NameRow[]
  return rows.map(row => row.name)
}
/* jscpd:ignore-end */

/** Run `work` inside one immediate transaction, rolling back on any failure. */
function transaction<T>(db: DatabaseSync, work: () => T): T {
  let committed = false
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    committed = true
    return result
  } finally {
    if (!committed) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The connection already failed the transaction; the original error propagates.
      }
    }
  }
}

/** Current UTC timestamp in the ISO-8601 format stored in every table. */
function nowIso(): string {
  return new Date().toISOString()
}

/** Whitelist of `recordings` columns a patch may write. */
const RECORDING_PATCH_COLUMNS = new Set([
  'title', 'status', 'ended_at', 'duration_ms', 'audio_path', 'audio_bytes', 'original_name',
  'original_path', 'mime', 'fail_reason', 'segment_count', 'char_count', 'peak_db', 'org_id',
])

/** Whitelist of `items` columns a patch may write. */
const ITEM_PATCH_COLUMNS = new Set([
  'category', 'status', 'title', 'detail', 'confidence', 'due_date', 'priority', 'org_id', 'updated_at',
])

/** One compiled UPDATE: parameterized SQL plus its parameter values in order. */
interface UpdateStatement {
  sql: string
  values: SQLInputValue[]
}

/**
 * Build one parameterized UPDATE against a whitelisted column set; patch keys
 * that are absent or `undefined` are skipped, present `null` writes NULL.
 */
function buildUpdate(table: string, id: number, patch: object, allowed: ReadonlySet<string>): UpdateStatement | undefined {
  const assignments: string[] = []
  const values: SQLInputValue[] = []
  for (const [column, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (!allowed.has(column)) throw new Error(`voice notes: column "${column}" is not writable on ${table}`)
    assignments.push(`${column} = ?`)
    values.push(value as SQLInputValue)
  }
  if (assignments.length === 0) return undefined
  values.push(id)
  return { sql: `UPDATE ${table} SET ${assignments.join(', ')} WHERE id = ?`, values }
}

/**
 * The voice notes store exposed as `ctx.voiceStore`. Opens the database on
 * mount and closes it when the owning fiber disposes; every method awaits the
 * open and rejects once the store is closing or failed to open.
 */
export class VoiceStore extends Service {
  private readonly ready: Promise<DatabaseSync>
  private closing: Promise<void> | undefined

  /**
   * @param ctx - plugin context; the store registers under `voiceStore`.
   * @param config - validated plugin configuration (the `path` slice).
   */
  constructor(ctx: Context, config: VoiceStoreConfig) {
    super(ctx, 'voiceStore')
    this.ready = openVoiceNotesDatabase(config.path ?? DEFAULT_VOICE_DB_PATH)
    // Open failure surfaces to every caller awaiting a method; this guard only
    // prevents an unhandled-rejection crash before the first use.
    this.ready.catch(() => {})
    ctx.effect(() => async () => {
      await this.close()
    }, 'voice-notes.closeStore')
  }

  /** Database handle after the open completes. */
  private async db(): Promise<DatabaseSync> {
    if (this.closing !== undefined) throw new Error('voice notes store is closing')
    return this.ready
  }

  /** Every stored setting as parsed JSON, keyed by settings key. */
  async allSettings(): Promise<Record<string, unknown>> {
    const db = await this.db()
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>
    const out: Record<string, unknown> = {}
    for (const row of rows) {
      try { out[row.key] = JSON.parse(row.value) } catch { /* corrupt row: skip */ }
    }
    return out
  }

  /** One stored setting (parsed), or undefined when the key is absent. */
  async getSetting(key: string): Promise<unknown> {
    const db = await this.db()
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    if (row === undefined) return undefined
    try { return JSON.parse(row.value) } catch { return undefined }
  }

  /** Upsert one setting (JSON-encoded). */
  async putSetting(key: string, value: unknown): Promise<void> {
    await this.putSettings({ [key]: value })
  }

  /** Upsert settings in one transaction; values are JSON-encoded per key. */
  async putSettings(entries: Record<string, unknown>): Promise<void> {
    const db = await this.db()
    const stamp = nowIso()
    const statement = db.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) '
      + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
    transaction(db, () => {
      for (const [key, value] of Object.entries(entries)) {
        statement.run(key, JSON.stringify(value), stamp)
      }
    })
  }

  /** Erase one setting row (the field falls back to its Config default). */
  async deleteSetting(key: string): Promise<void> {
    const db = await this.db()
    db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  }

  /**
   * Close the database. Idempotent; concurrent and repeated calls resolve once
   * teardown finishes. In-flight statements complete first.
   */
  async close(): Promise<void> {
    this.closing ??= this.doClose()
    return this.closing
  }

  private async doClose(): Promise<void> {
    let db: DatabaseSync
    try {
      db = await this.ready
    } catch {
      // The database never opened; the open failure already reached each caller.
      return
    }
    db.close()
  }

  // ─── recordings ───────────────────────────────────────────────────────────

  /**
   * Insert one recording and return its row id.
   * @param init - mode, recognizer id, and optional metadata; timestamps default to now.
   */
  async insertRecording(init: RecordingInit): Promise<number> {
    const db = await this.db()
    const startedAt = init.started_at ?? nowIso()
    const result = db.prepare(`
      INSERT INTO recordings (title, session_id, mode, source, started_at, status, asr_provider, created_at, org_id, original_name, original_path, mime)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      init.title ?? '', init.session_id ?? null, init.mode, init.source ?? 'live', startedAt,
      init.status ?? 'recording', init.asr_provider, init.created_at ?? startedAt,
      init.org_id ?? null,
      init.original_name ?? null, init.original_path ?? null, init.mime ?? null,
    )
    return Number(result.lastInsertRowid)
  }

  /**
   * Read one recording.
   * @returns the row, or `undefined` when the id is unknown.
   */
  async getRecording(id: number): Promise<RecordingRow | undefined> {
    const db = await this.db()
    return db.prepare('SELECT * FROM recordings WHERE id = ?').get(id) as RecordingRow | undefined
  }

  /**
   * List recordings, newest first.
   * @param filter - inclusive ISO time bounds plus status/source/mode equality.
   */
  async listRecordings(filter: RecordingFilter = {}): Promise<RecordingRow[]> {
    const db = await this.db()
    const clauses: string[] = []
    const values: SQLInputValue[] = []
    if (filter.from !== undefined) {
      clauses.push('started_at >= ?')
      values.push(filter.from)
    }
    if (filter.to !== undefined) {
      clauses.push('started_at <= ?')
      values.push(filter.to)
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?')
      values.push(filter.status)
    }
    if (filter.source !== undefined) {
      clauses.push('source = ?')
      values.push(filter.source)
    }
    if (filter.mode !== undefined) {
      clauses.push('mode = ?')
      values.push(filter.mode)
    }
    if (filter.org_id !== undefined) {
      clauses.push('org_id = ?')
      values.push(filter.org_id)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    values.push(filter.limit ?? 200, filter.offset ?? 0)
    return db.prepare(
      `SELECT * FROM recordings ${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...values) as unknown as RecordingRow[]
  }

  /**
   * Write a recording patch; absent and `undefined` keys are skipped.
   * @throws when the patch names a column outside the whitelist.
   */
  async updateRecording(id: number, patch: RecordingPatch): Promise<void> {
    const db = await this.db()
    const update = buildUpdate('recordings', id, patch, RECORDING_PATCH_COLUMNS)
    if (update === undefined) return
    db.prepare(update.sql).run(...update.values)
  }

  /**
   * Delete one recording; segments cascade and items detach (`SET NULL`).
   * SQLite runs the segments delete triggers for the cascaded rows, so the
   * external-content FTS index is evicted by the triggers themselves — an
   * explicit eviction here would double-delete and corrupt the index.
   */
  async deleteRecording(id: number): Promise<void> {
    const db = await this.db()
    db.prepare('DELETE FROM recordings WHERE id = ?').run(id)
  }

  /**
   * Delete one segment by (recording, seq) inside one transaction. The
   * segments DELETE triggers evict the external-content FTS entry; the
   * recording's rollup counters shrink by the removed row; items referencing
   * the segment drop the id from `segment_ids` and are deleted outright once
   * their source set empties (no orphan items). Later segments keep their
   * `seq` — live capture and import resume are unaffected.
   * @returns ids of the items cascade-deleted (emptied segment_ids).
   */
  async deleteSegment(recordingId: number, seq: number): Promise<{ cascadedItemIds: number[] }> {
    const db = await this.db()
    return transaction(db, () => {
      const row = db.prepare('SELECT id, text FROM segments WHERE recording_id = ? AND seq = ?')
        .get(recordingId, seq) as { id: number; text: string } | undefined
      if (row === undefined) return { cascadedItemIds: [] }
      db.prepare('DELETE FROM segments WHERE id = ?').run(row.id)
      db.prepare(`
        UPDATE recordings SET segment_count = MAX(0, segment_count - 1), char_count = MAX(0, char_count - ?)
        WHERE id = ?
      `).run(row.text.length, recordingId)
      const cascadedItemIds: number[] = []
      const items = db.prepare('SELECT id, segment_ids FROM items WHERE recording_id = ?')
        .all(recordingId) as unknown as Array<{ id: number; segment_ids: string }>
      for (const item of items) {
        let ids: number[]
        try { ids = JSON.parse(item.segment_ids) as number[] } catch { continue }
        if (!ids.includes(row.id)) continue
        const rest = ids.filter(id => id !== row.id)
        if (rest.length === 0) {
          db.prepare('DELETE FROM items WHERE id = ?').run(item.id)
          cascadedItemIds.push(item.id)
        } else {
          db.prepare('UPDATE items SET segment_ids = ? WHERE id = ?').run(JSON.stringify(rest), item.id)
        }
      }
      return { cascadedItemIds }
    })
  }

  // ─── segments ─────────────────────────────────────────────────────────────

  /**
   * Insert one transcribed utterance and advance the recording's rollup
   * counters in the same transaction, so readers never see a segment without
   * its count contribution.
   * @returns the new segment row id.
   */
  async insertSegment(segment: SegmentInit): Promise<number> {
    const db = await this.db()
    return transaction(db, () => {
      const result = db.prepare(`
        INSERT INTO segments (recording_id, seq, start_ms, end_ms, text, peak_db, inference_ms, speaker, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        segment.recording_id, segment.seq, segment.start_ms, segment.end_ms, segment.text,
        segment.peak_db ?? null, segment.inference_ms ?? null, segment.speaker ?? null, segment.created_at ?? nowIso(),
      )
      db.prepare(
        'UPDATE recordings SET segment_count = segment_count + 1, char_count = char_count + ? WHERE id = ?',
      ).run(segment.text.length, segment.recording_id)
      return Number(result.lastInsertRowid)
    })
  }

  /** List one recording's segments in utterance order. */
  async listSegments(recordingId: number): Promise<SegmentRow[]> {
    const db = await this.db()
    return db.prepare('SELECT * FROM segments WHERE recording_id = ? ORDER BY seq').all(recordingId) as unknown as SegmentRow[]
  }

  /**
   * Write LLM-polished display texts for one recording's segments (quality
   * round Phase B). The raw `text` column is never touched — the polished
   * copy is a display-layer alternative the client can toggle against.
   * @returns how many rows were updated.
   */
  async setSegmentsPolished(recordingId: number, updates: ReadonlyArray<{ seq: number; polished: string }>): Promise<number> {
    if (updates.length === 0) return 0
    const db = await this.db()
    return transaction(db, () => {
      let applied = 0
      for (const update of updates) {
        const result = db.prepare('UPDATE segments SET polished = ? WHERE recording_id = ? AND seq = ?')
          .run(update.polished, recordingId, update.seq)
        applied += Number(result.changes)
      }
      return applied
    })
  }

  /**
   * Read one segment.
   * @returns the row, or `undefined` when the id is unknown.
   */
  async getSegment(id: number): Promise<SegmentRow | undefined> {
    const db = await this.db()
    return db.prepare('SELECT * FROM segments WHERE id = ?').get(id) as SegmentRow | undefined
  }

  /** List one recording's segments that classification has not consumed yet. */
  async listUnclassifiedSegments(recordingId: number): Promise<SegmentRow[]> {
    const db = await this.db()
    return db.prepare(
      'SELECT * FROM segments WHERE recording_id = ? AND classified = 0 ORDER BY seq',
    ).all(recordingId) as unknown as SegmentRow[]
  }

  /**
   * Highest sequence number assigned on one recording, or `0` when empty.
   * Import resume continues from the segment after this point.
   */
  async maxSegmentSeq(recordingId: number): Promise<number> {
    const db = await this.db()
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM segments WHERE recording_id = ?')
      .get(recordingId) as { seq: number }
    return row.seq
  }

  /**
   * End of the last stored segment on one recording's timeline, or `0` when
   * empty. Import resume re-transcribes only utterances starting at or after
   * this point, so stored sentences are never redone.
   */
  async maxSegmentEndMs(recordingId: number): Promise<number> {
    const db = await this.db()
    const row = db.prepare('SELECT COALESCE(MAX(end_ms), 0) AS end_ms FROM segments WHERE recording_id = ?')
      .get(recordingId) as { end_ms: number }
    return row.end_ms
  }

  /** Mark the given segments as consumed by classification. Empty ids are a no-op. */
  async markSegmentsClassified(ids: readonly number[]): Promise<void> {
    if (ids.length === 0) return
    const db = await this.db()
    const placeholders = ids.map(() => '?').join(', ')
    db.prepare(`UPDATE segments SET classified = 1 WHERE id IN (${placeholders})`).run(...ids)
  }

  // ─── items ────────────────────────────────────────────────────────────────

  /**
   * Insert one classified item and return its row id. Segment references are
   * stored as the JSON array the Remote API returns verbatim. The category
   * must exist in `categories` (the dynamic classify schema gates LLM output
   * to the live key set; this is the store-level backstop).
   * @throws when the category is unknown to the categories table.
   */
  async insertItem(item: ItemInit): Promise<number> {
    const db = await this.db()
    if (!(await this.categoryExists(item.category))) {
      throw new Error(`voice notes: unknown item category "${item.category}"`)
    }
    const createdAt = item.created_at ?? nowIso()
    // org_id inheritance: when not explicitly set, copy from the parent recording.
    let orgId = item.org_id ?? null
    if (orgId === null && item.recording_id !== null && item.recording_id !== undefined) {
      const rec = db.prepare('SELECT org_id FROM recordings WHERE id = ?').get(item.recording_id) as { org_id: number | null } | undefined
      orgId = rec?.org_id ?? null
    }
    const result = db.prepare(`
      INSERT INTO items (recording_id, segment_ids, category, title, detail, confidence, status, due_date, priority, source, created_at, org_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.recording_id ?? null, JSON.stringify([...item.segment_ids]), item.category, item.title,
      item.detail ?? null, item.confidence, item.status ?? 'auto', item.due_date ?? null,
      item.priority ?? null, item.source ?? 'llm', createdAt, orgId,
    )
    return Number(result.lastInsertRowid)
  }

  /**
   * Read one item.
   * @returns the row, or `undefined` when the id is unknown.
   */
  async getItem(id: number): Promise<ItemRow | undefined> {
    const db = await this.db()
    return db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined
  }

  /**
   * List items, newest first.
   * @param filter - category/status/recording equality plus inclusive ISO time bounds on `created_at`.
   */
  async listItems(filter: ItemFilter = {}): Promise<ItemRow[]> {
    const db = await this.db()
    const clauses: string[] = []
    const values: SQLInputValue[] = []
    if (filter.category !== undefined) {
      clauses.push('category = ?')
      values.push(filter.category)
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?')
      values.push(filter.status)
    }
    if (filter.recording_id !== undefined) {
      clauses.push('recording_id = ?')
      values.push(filter.recording_id)
    }
    if (filter.org_id !== undefined) {
      clauses.push('org_id = ?')
      values.push(filter.org_id)
    }
    if (filter.from !== undefined) {
      clauses.push('created_at >= ?')
      values.push(filter.from)
    }
    if (filter.to !== undefined) {
      clauses.push('created_at <= ?')
      values.push(filter.to)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    values.push(filter.limit ?? 200, filter.offset ?? 0)
    return db.prepare(
      `SELECT * FROM items ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...values) as unknown as ItemRow[]
  }

  /**
   * Write an item patch; absent and `undefined` keys are skipped.
   * @throws when the patch names a column outside the whitelist.
   */
  async updateItem(id: number, patch: ItemPatch): Promise<void> {
    const db = await this.db()
    if (patch.category !== undefined && !(await this.categoryExists(patch.category))) {
      throw new Error(`voice notes: unknown item category "${patch.category}"`)
    }
    const update = buildUpdate('items', id, patch, ITEM_PATCH_COLUMNS)
    if (update === undefined) return
    db.prepare(update.sql).run(...update.values)
  }

  /**
   * 质量轮 C5:置信度校准埋点——人工改判(改类/改题)按 LLM 自报置信度分桶累计。
   * buckets 形如 {"0.9-1.0":{total:N,changed:M},"0.8-0.9":{...}};存 settings 表。
   */
  async recordCalibration(bucket: string, changed: boolean): Promise<void> {
    const stored = await this.getSetting('calibrationStats') as Record<string, { total: number; changed: number }> | null
    const stats = stored ?? {}
    const slot = stats[bucket] ?? { total: 0, changed: 0 }
    slot.total += 1
    if (changed) slot.changed += 1
    stats[bucket] = slot
    await this.putSettings({ calibrationStats: stats })
  }

  /** 质量轮 C5:读校准统计(分桶改判率)。 */
  async calibrationStats(): Promise<Record<string, { total: number; changed: number }>> {
    return (await this.getSetting('calibrationStats') as Record<string, { total: number; changed: number }>) ?? {}
  }

  /**
   * 质量轮 C1:confirmed 条目动态采样(few-shot 用)——按更新时间倒序取,
   * runtime 侧按类别去重并限流(每窗 ≤3 条)。
   */
  async listConfirmedSamples(limit: number = 12): Promise<Array<{ category: string; title: string }>> {
    const db = await this.db()
    return db.prepare(`
      SELECT category, title FROM items
      WHERE status = 'confirmed' AND title != ''
      ORDER BY COALESCE(updated_at, created_at) DESC, id DESC
      LIMIT ?
    `).all(limit) as unknown as Array<{ category: string; title: string }>
  }

  /**
   * Delete one item row outright (any status). Items are not FTS-indexed —
   * the search path matches titles with `LIKE` over this table — so the row
   * delete alone removes the search hit; stats derive from the live rows and
   * re-read accordingly.
   */
  async deleteItem(id: number): Promise<void> {
    const db = await this.db()
    db.prepare('DELETE FROM items WHERE id = ?').run(id)
  }


  // ─── categories (v3) ──────────────────────────────────────────────────────

  /** Whether `key` names an existing category (builtin or custom). */
  async categoryExists(key: string): Promise<boolean> {
    const db = await this.db()
    return (db.prepare('SELECT COUNT(*) AS c FROM categories WHERE key = ?').get(key) as { c: number }).c > 0
  }

  /** List every category, builtin first then by creation order. */
  async listCategories(): Promise<CategoryRow[]> {
    const db = await this.db()
    return db.prepare('SELECT * FROM categories ORDER BY builtin DESC, created_at ASC, key ASC').all() as unknown as CategoryRow[]
  }

  /**
   * Create one custom category.
   * @throws on a reserved builtin key, a duplicate key, or a malformed key
   * (lowercase id-style keys keep the LLM enum and URL surface clean).
   */
  async createCategory(init: CategoryInit): Promise<void> {
    const db = await this.db()
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(init.key)) {
      throw new Error('voice notes: category key must match /^[a-z][a-z0-9_-]{1,31}$/')
    }
    if ((BUILTIN_ITEM_CATEGORIES as readonly string[]).includes(init.key)) {
      throw new Error(`voice notes: category key "${init.key}" is reserved for the builtin set`)
    }
    if (await this.categoryExists(init.key)) {
      throw new Error(`voice notes: category key "${init.key}" already exists`)
    }
    db.prepare('INSERT INTO categories (key, label, label_en, description, tone, builtin, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run(init.key, init.label, init.label_en ?? null, init.description ?? null, init.tone ?? null, nowIso())
  }

  /** Update one custom category's labels/description/tone; builtin rows are immutable. */
  async updateCategory(key: string, patch: CategoryPatch): Promise<void> {
    const db = await this.db()
    const row = db.prepare('SELECT builtin FROM categories WHERE key = ?').get(key) as { builtin: 0 | 1 } | undefined
    if (row === undefined) throw new Error(`voice notes: unknown category "${key}"`)
    if (row.builtin === 1) throw new Error(`voice notes: builtin category "${key}" cannot be modified`)
    const sets: string[] = []
    const values: SQLInputValue[] = []
    if (patch.label !== undefined) { sets.push('label = ?'); values.push(patch.label) }
    if (patch.label_en !== undefined) { sets.push('label_en = ?'); values.push(patch.label_en) }
    if (patch.description !== undefined) { sets.push('description = ?'); values.push(patch.description) }
    if (patch.tone !== undefined) { sets.push('tone = ?'); values.push(patch.tone) }
    if (sets.length === 0) return
    values.push(key)
    db.prepare(`UPDATE categories SET ${sets.join(', ')} WHERE key = ?`).run(...values)
  }

  /**
   * Delete one custom category; its items fall back to `other` (the builtin
   * fallback) so no item dangles. Builtin rows refuse.
   * @returns how many items were reassigned (for the client toast).
   */
  async deleteCategory(key: string): Promise<{ reassigned: number }> {
    const db = await this.db()
    const row = db.prepare('SELECT builtin FROM categories WHERE key = ?').get(key) as { builtin: 0 | 1 } | undefined
    if (row === undefined) throw new Error(`voice notes: unknown category "${key}"`)
    if (row.builtin === 1) throw new Error(`voice notes: builtin category "${key}" cannot be deleted`)
    const reassigned = transaction(db, () => {
      const result = db.prepare("UPDATE items SET category = 'other', updated_at = ? WHERE category = ?").run(nowIso(), key)
      db.prepare('DELETE FROM categories WHERE key = ?').run(key)
      return Number(result.changes)
    })
    return { reassigned }
  }


  // ─── organizations ────────────────────────────────────────────────────────

  /** Create one organization; name must be unique. */
  async createOrg(name: string, note?: string): Promise<number> {
    const db = await this.db()
    const result = db.prepare('INSERT INTO orgs (name, note, created_at) VALUES (?, ?, ?)')
      .run(name, note ?? null, nowIso())
    return Number(result.lastInsertRowid)
  }

  /** Update one organization's name/note; name must remain unique. */
  async updateOrg(id: number, patch: { name?: string; note?: string | null }): Promise<void> {
    const db = await this.db()
    const sets: string[] = []
    const values: SQLInputValue[] = []
    if (patch.name !== undefined) { sets.push('name = ?'); values.push(patch.name) }
    if (patch.note !== undefined) { sets.push('note = ?'); values.push(patch.note) }
    if (sets.length === 0) return
    values.push(id)
    db.prepare(`UPDATE orgs SET ${sets.join(', ')} WHERE id = ?`).run(...values)
  }

  /**
   * Delete one organization; recordings and items referencing it revert to
   * null (SET NULL) via the FK cascade. Returns the counts for the confirm
   * dialog (deleteWithCounts in the client).
   */
  async deleteOrg(id: number): Promise<{ recordings: number; items: number }> {
    const db = await this.db()
    const recordings = (db.prepare('SELECT COUNT(*) AS c FROM recordings WHERE org_id = ?').get(id) as { c: number }).c
    const items = (db.prepare('SELECT COUNT(*) AS c FROM items WHERE org_id = ?').get(id) as { c: number }).c
    db.prepare('DELETE FROM orgs WHERE id = ?').run(id)
    return { recordings, items }
  }

  /** List all organizations with per-org recording and item counts. */
  async listOrgs(): Promise<Array<OrgRow & { recordings: number; items: number }>> {
    const db = await this.db()
    return db.prepare(`
      SELECT o.*,
        (SELECT COUNT(*) FROM recordings r WHERE r.org_id = o.id) AS recordings,
        (SELECT COUNT(*) FROM items i WHERE i.org_id = o.id) AS items
      FROM orgs o ORDER BY o.name
    `).all() as unknown as Array<OrgRow & { recordings: number; items: number }>
  }

  /** Set the org tag on one recording. */
  async setRecordingOrg(recordingId: number, orgId: number | null): Promise<void> {
    const db = await this.db()
    db.prepare('UPDATE recordings SET org_id = ? WHERE id = ?').run(orgId, recordingId)
  }

  /** Set the org tag on a batch of items. */
  async setItemsOrg(ids: readonly number[], orgId: number | null): Promise<void> {
    if (ids.length === 0) return
    const db = await this.db()
    const placeholders = ids.map(() => '?').join(', ')
    db.prepare(`UPDATE items SET org_id = ? WHERE id IN (${placeholders})`).run(orgId, ...ids)
  }

  // ─── export & maintenance ─────────────────────────────────────────────────

  /** Export classified items as md/json/csv with optional filters. */
  async exportNotes(orgId?: number, category?: string): Promise<{ md: string; json: string; csv: string }> {
    const items = await this.listItems({
      ...(orgId !== undefined ? { org_id: orgId } : {}),
      ...(category !== undefined ? { category: category } : {}),
      limit: 5000,
    })
    // Phase-6 说话人分离: exports carry the per-item speaker set collected
    // from the item's referenced segments.
    // M3: markdown grouping follows the LIVE category table (builtin four +
    // user-defined) so custom-category items are never silently dropped.
    const categories = await this.listCategories()
    const speakers = await this.speakersForItems(items)
    const md = buildMarkdown(items, undefined, speakers, categories)
    const json = buildJson(items, speakers)
    const csv = buildCsv(items, speakers)
    return { md, json, csv }
  }

  /** Item id → sorted distinct speaker labels of its referenced segments. */
  private async speakersForItems(items: readonly ItemRow[]): Promise<Map<number, number[]>> {
    const db = await this.db()
    const ids = new Set<number>()
    for (const item of items) {
      try {
        for (const id of JSON.parse(item.segment_ids) as number[]) ids.add(id)
      } catch { /* malformed segment_ids */ }
    }
    const speakerOf = new Map<number, number | null>()
    if (ids.size > 0) {
      const list = [...ids]
      for (let offset = 0; offset < list.length; offset += 500) {
        const chunk = list.slice(offset, offset + 500)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db.prepare(`SELECT id, speaker FROM segments WHERE id IN (${placeholders})`).all(...chunk) as unknown as Array<{ id: number; speaker: number | null }>
        for (const row of rows) speakerOf.set(row.id, row.speaker)
      }
    }
    const result = new Map<number, number[]>()
    for (const item of items) {
      const speakers = new Set<number>()
      try {
        for (const id of JSON.parse(item.segment_ids) as number[]) {
          const speaker = speakerOf.get(id)
          if (speaker !== undefined && speaker !== null) speakers.add(speaker)
        }
      } catch { /* malformed segment_ids */ }
      result.set(item.id, [...speakers].sort((left, right) => left - right))
    }
    return result
  }

  /**
   * Delete ALL data rows (items/segments/recordings/orgs + custom categories).
   * DANGEROUS. Retained WAV files are swept by the Remote layer afterwards
   * (absolute-path rows are import pass-through originals and are never touched).
   */
  async deleteAllData(): Promise<void> {
    const db = await this.db()
    db.exec('DELETE FROM items')
    db.exec('DELETE FROM segments')
    db.exec('DELETE FROM recordings')
    db.exec("INSERT INTO segments_fts(segments_fts) VALUES('rebuild')")
    db.exec('DELETE FROM orgs')
    db.exec('DELETE FROM categories WHERE builtin = 0')
  }

  /** Backup the database to the given path via VACUUM INTO. */
  async backupTo(path: string): Promise<string> {
    const db = await this.db()
    db.prepare('VACUUM INTO ?').run(path)
    return path
  }

  // ─── search ───────────────────────────────────────────────────────────────

  /**
   * Search segment text and item titles. Three or more characters use the
   * trigram FTS index as a quoted phrase (substring match, Chinese included);
   * shorter queries fall back to escaped `LIKE`, which the trigram index
   * cannot serve. Items always match on title `LIKE`.
   * @param query - raw user query; empty or blank yields both lists empty.
   * @param filter - time/category/source narrowing.
   */
  async search(query: string, filter: SearchFilter = {}): Promise<VoiceSearchResult> {
    const db = await this.db()
    const trimmed = query.trim()
    if (trimmed === '') return { segments: [], items: [] }
    // UTF-16 length gates the FTS path; BMP queries (Chinese included) count identically.
    const limit = filter.limit ?? 100
    const segments = trimmed.length >= 3
      ? this.searchSegmentsFts(db, trimmed, filter, limit)
      : this.searchSegmentsLike(db, trimmed, filter, limit)
    const items = this.searchItemsByTitle(db, trimmed, filter, limit)
    return { segments, items }
  }

  private searchSegmentsFts(db: DatabaseSync, query: string, filter: SearchFilter, limit: number): SegmentRow[] {
    const phrase = `"${query.replaceAll('"', '""')}"`
    const clauses = ['segments_fts MATCH ?']
    const values: SQLInputValue[] = [phrase]
    const scoped = this.searchScopeClauses(filter, values)
    values.push(limit)
    return db.prepare(`
      SELECT s.* FROM segments_fts
      JOIN segments s ON s.id = segments_fts.rowid
      JOIN recordings r ON r.id = s.recording_id
      WHERE ${[...clauses, ...scoped].join(' AND ')}
      ORDER BY r.started_at DESC, s.seq DESC
      LIMIT ?
    `).all(...values) as unknown as SegmentRow[]
  }

  private searchSegmentsLike(db: DatabaseSync, query: string, filter: SearchFilter, limit: number): SegmentRow[] {
    const pattern = likePattern(query)
    const clauses = ["s.text LIKE ? ESCAPE '\\'"]
    const values: SQLInputValue[] = [pattern]
    const scoped = this.searchScopeClauses(filter, values)
    values.push(limit)
    return db.prepare(`
      SELECT s.* FROM segments s
      JOIN recordings r ON r.id = s.recording_id
      WHERE ${clauses.concat(scoped).join(' AND ')}
      ORDER BY r.started_at DESC, s.seq DESC
      LIMIT ?
    `).all(...values) as unknown as SegmentRow[]
  }

  private searchItemsByTitle(db: DatabaseSync, query: string, filter: SearchFilter, limit: number): ItemRow[] {
    const pattern = likePattern(query)
    const clauses = ["title LIKE ? ESCAPE '\\'"]
    const values: SQLInputValue[] = [pattern]
    if (filter.category !== undefined) {
      clauses.push('category = ?')
      values.push(filter.category)
    }
    // M2: org view — items carry their own org_id (inherited from the
    // recording, re-assignable per item), so the title path filters the
    // same dimension listItems does.
    if (filter.org_id !== undefined) {
      clauses.push('org_id = ?')
      values.push(filter.org_id)
    }
    if (filter.from !== undefined || filter.to !== undefined) {
      clauses.push('id IN (SELECT i2.id FROM items i2 JOIN recordings r2 ON r2.id = i2.recording_id '
        + 'WHERE r2.started_at >= ? AND r2.started_at <= ?)')
      values.push(filter.from ?? '', filter.to ?? '9999-12-31')
    }
    values.push(limit)
    return db.prepare(
      `SELECT * FROM items WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(...values) as unknown as ItemRow[]
  }

  /** Recording-level narrowing shared by both segment search paths. */
  private searchScopeClauses(filter: SearchFilter, values: SQLInputValue[]): string[] {
    const clauses: string[] = []
    if (filter.from !== undefined) {
      clauses.push('r.started_at >= ?')
      values.push(filter.from)
    }
    if (filter.to !== undefined) {
      clauses.push('r.started_at <= ?')
      values.push(filter.to)
    }
    if (filter.source !== undefined) {
      clauses.push('r.source = ?')
      values.push(filter.source)
    }
    // org filter via the parent recording's org_id (segments join r already)
    if (filter.org_id !== undefined) {
      clauses.push('r.org_id = ?')
      values.push(filter.org_id)
    }
    return clauses
  }

  // ─── maintenance ──────────────────────────────────────────────────────────

  /**
   * Write a consistent snapshot of the whole database to `destinationPath`
   * with SQLite's `VACUUM INTO`; the destination must not already exist.
   * @returns the destination path as written.
   */
  async backup(destinationPath: string): Promise<string> {
    const db = await this.db()
    db.prepare('VACUUM INTO ?').run(destinationPath)
    return destinationPath
  }
}

/** Build markdown export grouped by the live category table (M3: custom categories included). */
function buildMarkdown(
  items: ItemRow[], orgName?: string, speakers?: ReadonlyMap<number, number[]>, categories?: ReadonlyArray<{ key: string; label: string }>,
): string {
  const header = items.length > 0 && orgName
    ? '# ' + orgName + ' 速记\n\n'
    : '# M10 AI语音速记\n\n'
  const byCategory = new Map<string, ItemRow[]>()
  for (const item of items) {
    const list = byCategory.get(item.category) ?? []
    list.push(item)
    byCategory.set(item.category, list)
  }
  const builtinLabels: Record<string, string> = { todo: '待办', project: '项目', report: '汇报', other: '其他' }
  const labelOf = (key: string): string => categories?.find(entry => entry.key === key)?.label ?? builtinLabels[key] ?? key
  // Group order: the live category table first (builtin first, custom after),
  // then any item category the table no longer knows (defensive).
  const orderedKeys = [
    ...(categories ?? []).map(entry => entry.key),
    ...[...byCategory.keys()].filter(key => !(categories ?? []).some(entry => entry.key === key)),
  ]
  const speakerLabel = (labels: number[] | undefined): string =>
    labels === undefined || labels.length === 0 ? '' : ' （说话人 ' + labels.join('、') + '）'
  let out = header
  for (const key of orderedKeys) {
    const group = byCategory.get(key)
    if (group === undefined || group.length === 0) continue
    out += '## ' + labelOf(key) + '\n\n'
    for (const item of group) {
      out += '- **' + item.title + '**'
      if (item.due_date) out += ' （截止：' + item.due_date + '）'
      if (item.priority) out += ' [优先级：' + item.priority + ']'
      out += speakerLabel(speakers?.get(item.id))
      out += '\n'
      if (item.detail) {
        try {
          const d = JSON.parse(item.detail) as Record<string, unknown>
          if (typeof d.summary === 'string') out += '  ' + d.summary + '\n'
          if (typeof d.note === 'string') out += '  ' + d.note + '\n'
        } catch { /* plain text detail */ }
      }
      out += '\n'
    }
  }
  return out
}

/** Build JSON export (full structured data). */
function buildJson(items: ItemRow[], speakers?: ReadonlyMap<number, number[]>): string {
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    items: items.map(item => ({ ...item, ...(speakers === undefined ? {} : { speakers: speakers.get(item.id) ?? [] }) })),
  }, null, 2)
}

/** n6: cells beginning with = + - @ get a `'` prefix (spreadsheet formula-injection guard). */
function csvGuard(value: string): string {
  return /^[=+\-@]/.test(value) ? `'${value}` : value
}

/** Build CSV export (item table + speakers column). */
function buildCsv(items: ItemRow[], speakers?: ReadonlyMap<number, number[]>): string {
  const header = 'id,category,title,confidence,status,due_date,priority,source,created_at,org_id,speakers'
  const rows = items.map(item => [
    item.id, csvGuard(item.category), '"' + csvGuard(item.title).replace(/"/g, '""') + '"',
    item.confidence, item.status, csvGuard(item.due_date ?? ''), item.priority ?? '',
    item.source, item.created_at, item.org_id ?? '',
    '"' + (speakers?.get(item.id) ?? []).join('/') + '"',
  ].join(','))
  return header + '\n' + rows.join('\n') + '\n'
}

/** Escape `LIKE` wildcards so the user query matches literally. */
function likePattern(query: string): string {
  return `%${query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
}
