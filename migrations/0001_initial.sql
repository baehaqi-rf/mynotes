-- MyNotes Cloudflare Edition v2.0 — Initial D1 Schema
-- Monotonic Delta Sync, Tombstone Soft Deletes, Micro-Versioning, and Standalone FTS5

-- 0. Monotonic Counter Table for Clock-Skew-Immune Delta Sync
CREATE TABLE IF NOT EXISTS sync_counter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  current_seq INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO sync_counter (id, current_seq) VALUES (1, 0);

-- 1. Folders Table (Nested Folders + Tombstone Soft Delete)
CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,              -- UUID v4
  name TEXT NOT NULL,
  parent_id TEXT,
  sort_order INTEGER DEFAULT 0,
  sync_seq INTEGER NOT NULL,        -- Server-assigned from sync_counter
  created_at INTEGER NOT NULL,      -- Server Unix timestamp (ms)
  updated_at INTEGER NOT NULL,      -- Server Unix timestamp (ms)
  deleted_at INTEGER DEFAULT NULL,  -- Tombstone for Cross-Device Sync
  FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE SET NULL
);

-- 2. Notes Table (Hybrid Canonical JSON + Portable Markdown Mirror)
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,              -- UUID v4
  folder_id TEXT,
  title TEXT NOT NULL DEFAULT 'Untitled',
  content_json TEXT NOT NULL DEFAULT '{}', -- Canonical Tiptap JSON (preserves merged cells & data grids)
  content_md TEXT NOT NULL DEFAULT '',     -- Portable Markdown mirror & FTS5 source
  tags TEXT DEFAULT '[]',           -- JSON array string
  is_pinned INTEGER DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  sync_seq INTEGER NOT NULL,        -- Server-assigned from sync_counter
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER DEFAULT NULL,  -- Tombstone (Trash / Soft Delete)
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL
);

-- 3. Micro-Versioning Table (Max 10 Snapshots per Note)
CREATE TABLE IF NOT EXISTS note_revisions (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content_json TEXT NOT NULL,
  content_md TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
);

-- 4. Attachments Table (Cloudflare R2 Pointers)
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
);

-- 5. Indexes for Sidebar, Revisions & Monotonic Delta Sync
CREATE INDEX IF NOT EXISTS idx_folders_sync ON folders(sync_seq);
CREATE INDEX IF NOT EXISTS idx_notes_folder ON notes(folder_id);
CREATE INDEX IF NOT EXISTS idx_notes_sync ON notes(sync_seq);
CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_revisions_note ON note_revisions(note_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attachments_note ON attachments(note_id);
CREATE INDEX IF NOT EXISTS idx_attachments_r2_key ON attachments(r2_key);

-- 6. Standalone Full-Text Search (FTS5) — Immune to rowid Drift
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id UNINDEXED,
  title,
  content_md,
  tags
);

-- 7. FTS5 Synchronization Triggers (Automatically removes soft-deleted notes)
CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes WHEN new.deleted_at IS NULL BEGIN
  INSERT INTO notes_fts(note_id, title, content_md, tags)
  VALUES (new.id, new.title, new.content_md, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE note_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
  DELETE FROM notes_fts WHERE note_id = old.id;
  INSERT INTO notes_fts(note_id, title, content_md, tags)
  SELECT new.id, new.title, new.content_md, new.tags
  WHERE new.deleted_at IS NULL;
END;
