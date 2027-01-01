/** Schema constants and DDL for the voice notes SQLite database. */

/**
 * The on-disk layout version stored in `PRAGMA user_version`. This database is
 * authoritative user data (not a derived index), so any other stamped version
 * rejects instead of resetting; migrations arrive with the first bump.
 *
 * v1 → v2: adds `orgs` table + `org_id` column on recordings/items (multi-org
 * dimension, 用户拍板). Data fully preserved via ALTER ADD COLUMN.
 *
 * v2 → v3: adds the `categories` table (builtin todo/project/report/other
 * seeded) and rebuilds `items` WITHOUT the four-value CHECK constraint, so
 * custom category keys are admitted; the rebuild copies every column verbatim
 * (create-new → copy → drop → rename) and the indexes re-materialize from
 * {@link INDEXES_DDL} afterwards.
 *
 * v3 → v4: `segments.speaker INTEGER` (nullable diarization label, 1-based
 * session-scoped speaker index; NULL when diarization is disabled). ALTER ADD
 * COLUMN — no rebuild, data preserved verbatim.
 *
 * v4 → v5: `settings` key-value table (plugin-owned settings storage). Each
 * row holds one settings-page field as JSON; the plugin layers these values
 * over the Config schema defaults at startup and rewrites them on every
 * configure call. Pure ADD TABLE — existing business data untouched, and the
 * previous patch-layer leftovers are deliberately not migrated (users re-set
 * them once; the README notes this).
 */
export const VOICE_NOTES_SCHEMA_VERSION = 6

/**
 * SQLite `application_id` guarding unrelated databases (`"VNS1"`).
 * A file stamped differently belongs to another application and never opens.
 */
export const VOICE_NOTES_APPLICATION_ID = 0x564e5331

/** `orgs` — user-managed organization list (公司/客户/部门). */
export const ORGS_DDL = `
  CREATE TABLE IF NOT EXISTS orgs (
    id         INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL UNIQUE,
    note       TEXT,
    created_at TEXT    NOT NULL
  ) STRICT
`

/** `categories` — classification buckets: builtin four plus user-defined. */
export const CATEGORIES_DDL = `
  CREATE TABLE IF NOT EXISTS categories (
    key         TEXT    PRIMARY KEY,
    label       TEXT    NOT NULL,
    label_en    TEXT,
    description TEXT,
    tone        TEXT,
    builtin     INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT    NOT NULL
  ) STRICT
`

/** `settings` — one settings-page field per row, JSON-encoded (v5). */
export const SETTINGS_DDL = `
  CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT
`

/** The four builtin category rows seeded on every fresh/v3 database. */
export const BUILTIN_CATEGORY_ROWS: ReadonlyArray<{
  key: 'todo' | 'project' | 'report' | 'other'
  label: string
  labelEn: string
  description: string
  tone: string
}> = [
  { key: 'todo', label: '待办', labelEn: 'Todo', description: '需要执行的具体动作', tone: 'warning' },
  { key: 'project', label: '项目', labelEn: 'Project', description: '项目/事项的进展与讨论', tone: 'info' },
  { key: 'report', label: '汇报', labelEn: 'Report', description: '需要向上级或他人汇报的内容', tone: 'success' },
  { key: 'other', label: '其他', labelEn: 'Other', description: '闲聊或无法归类的内容', tone: 'neutral' },
]

/** v2 additions to `recordings`: org_id references orgs(id) on delete SET NULL. */
export const RECORDINGS_ORG_COLUMN = 'org_id INTEGER REFERENCES orgs(id) ON DELETE SET NULL'

/** v2 additions to `items`: org_id references orgs(id) on delete SET NULL. */
export const ITEMS_ORG_COLUMN = 'org_id INTEGER REFERENCES orgs(id) ON DELETE SET NULL'

/** v2 org-related indexes. */
export const ORG_INDEXES_DDL = `
  CREATE INDEX IF NOT EXISTS idx_rec_org   ON recordings(org_id);
  CREATE INDEX IF NOT EXISTS idx_item_org  ON items(org_id)
`

/** `recordings` — one session of captured or imported audio and its rollups. */
export const RECORDINGS_DDL = `
  CREATE TABLE IF NOT EXISTS recordings (
    id            INTEGER PRIMARY KEY,
    title         TEXT     NOT NULL DEFAULT '',
    session_id    TEXT,
    mode          TEXT     NOT NULL CHECK (mode IN ('notes','dictation')),
    source        TEXT     NOT NULL DEFAULT 'live' CHECK (source IN ('live','import')),
    started_at    TEXT     NOT NULL,
    ended_at      TEXT,
    duration_ms   INTEGER  NOT NULL DEFAULT 0,
    audio_path    TEXT,
    audio_bytes   INTEGER,
    original_name TEXT,
    original_path TEXT,
    mime          TEXT,
    status        TEXT     NOT NULL DEFAULT 'recording'
                  CHECK (status IN ('recording','paused','processing','done','failed')),
    fail_reason   TEXT,
    segment_count INTEGER  NOT NULL DEFAULT 0,
    char_count    INTEGER  NOT NULL DEFAULT 0,
    peak_db       REAL,
    asr_provider  TEXT     NOT NULL,
    created_at    TEXT     NOT NULL,
    org_id        INTEGER  REFERENCES orgs(id) ON DELETE SET NULL
  ) STRICT
`

/** `segments` — one transcribed utterance on the recording's own timeline. */
export const SEGMENTS_DDL = `
  CREATE TABLE IF NOT EXISTS segments (
    id            INTEGER PRIMARY KEY,
    recording_id  INTEGER NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,
    start_ms      INTEGER NOT NULL,
    end_ms        INTEGER NOT NULL,
    text          TEXT    NOT NULL,
    peak_db       REAL,
    inference_ms  INTEGER,
    classified    INTEGER NOT NULL DEFAULT 0,
    speaker       INTEGER,
    polished      TEXT,
    created_at    TEXT    NOT NULL,
    UNIQUE(recording_id, seq)
  ) STRICT
`

/**
 * `items` — one classified note extracted from one or more segments. From v3
 * the category carries NO CHECK constraint: any `categories.key` is admitted,
 * validated at the store boundary against the live categories table instead.
 */
export const ITEMS_DDL = `
  CREATE TABLE IF NOT EXISTS items (
    id            INTEGER PRIMARY KEY,
    recording_id  INTEGER REFERENCES recordings(id) ON DELETE SET NULL,
    segment_ids   TEXT     NOT NULL,
    category      TEXT     NOT NULL,
    title         TEXT     NOT NULL,
    detail        TEXT,
    confidence    REAL     NOT NULL,
    status        TEXT     NOT NULL DEFAULT 'auto' CHECK (status IN ('auto','confirmed','edited','dismissed')),
    due_date      TEXT,
    priority      TEXT     CHECK (priority IN ('high','medium','low') OR priority IS NULL),
    source        TEXT     NOT NULL DEFAULT 'llm' CHECK (source IN ('rule','llm','manual')),
    created_at    TEXT     NOT NULL,
    updated_at    TEXT,
    org_id        INTEGER  REFERENCES orgs(id) ON DELETE SET NULL
  ) STRICT
`

/** Query-supporting indexes over the three tables. */
export const INDEXES_DDL = `
  CREATE INDEX IF NOT EXISTS idx_seg_rec     ON segments(recording_id, seq);
  CREATE INDEX IF NOT EXISTS idx_seg_open    ON segments(classified) WHERE classified = 0;
  CREATE INDEX IF NOT EXISTS idx_item_cat    ON items(category, status);
  CREATE INDEX IF NOT EXISTS idx_item_rec    ON items(recording_id);
  CREATE INDEX IF NOT EXISTS idx_rec_status  ON recordings(status);
  CREATE INDEX IF NOT EXISTS idx_rec_source  ON recordings(source, started_at);
  ${ORG_INDEXES_DDL}
`

/**
 * External-content FTS5 over `segments.text`; the `trigram` tokenizer admits
 * Chinese substring queries of three or more characters. Triggers below keep
 * the index aligned with the content table.
 */
export const SEGMENTS_FTS_DDL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
    text,
    content='segments',
    content_rowid='id',
    tokenize='trigram'
  )
`

/** FTS5 sync triggers for the external-content index. */
export const SEGMENTS_FTS_TRIGGERS_DDL = `
  CREATE TRIGGER IF NOT EXISTS segments_fts_insert AFTER INSERT ON segments BEGIN
    INSERT INTO segments_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS segments_fts_text_update AFTER UPDATE OF text ON segments BEGIN
    INSERT INTO segments_fts(segments_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO segments_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS segments_fts_delete AFTER DELETE ON segments BEGIN
    INSERT INTO segments_fts(segments_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END
`
