-- MyNotes Second Brain — Active Folder Name Uniqueness & Indexing
-- Prevents concurrent races (e.g., double Alt+D or simultaneous MCP calls) from creating
-- duplicate active folders with the same name under the same parent.
-- Note: Before running against an existing live D1 database, verify there are no duplicate
-- active folder names sharing the same parent_id and deduplicate/merge them first.

CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_active_unique
  ON folders(COALESCE(parent_id, ''), LOWER(TRIM(name)))
  WHERE deleted_at IS NULL;

-- Supports deterministic revision ordering and pruning tie-breakers (created_at, version, id).
CREATE INDEX IF NOT EXISTS idx_revisions_note_order
  ON note_revisions(note_id, created_at DESC, version DESC, id DESC);
