-- MyNotes Second Brain (Phase 1) — Knowledge Graph & Wikilinks Index
-- Automatically maintained on Note CRUD & MCP writes for instant cross-device Backlinks and Neural Graph.

CREATE TABLE IF NOT EXISTS note_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_note_id TEXT NOT NULL,
  target_note_id TEXT DEFAULT NULL,   -- Resolved target UUID (NULL for unresolved / ghost links)
  target_title TEXT NOT NULL,         -- Target title or folder/title as written inside [[...]]
  target_norm TEXT NOT NULL,          -- Lowercased normalized target for fast matching & rename updates
  alias TEXT DEFAULT NULL,            -- Optional display alias from [[target|alias]]
  context_snippet TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (source_note_id) REFERENCES notes(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_note_links_source ON note_links(source_note_id);
CREATE INDEX IF NOT EXISTS idx_note_links_target ON note_links(target_note_id);
CREATE INDEX IF NOT EXISTS idx_note_links_norm ON note_links(target_norm);
