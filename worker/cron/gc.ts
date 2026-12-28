import type { Env } from '../types';

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export interface GcSummary {
  purgedNotes: number;
  purgedFolders: number;
  purgedUnusedAttachmentRows: number;
  deletedR2Orphans: number;
}

/**
 * Weekly Cron Garbage Collection (PRD §7.2):
 * 1. Tombstone Purge (D1): permanently delete rows in notes and folders with deleted_at > 90 days old.
 * 2. Unreferenced Attachment Cleanup (D1): remove attachment rows older than 30 days whose r2_key
 *    is no longer referenced in any active note or revision.
 * 3. Orphan Attachment GC (R2): scan R2 objects older than 30 days not referenced in D1 attachments table.
 */
export async function runWeeklyGarbageCollection(
  env: Env,
  nowMs: number = Date.now(),
): Promise<GcSummary> {
  const tombstoneCutoff = nowMs - NINETY_DAYS_MS;
  const r2OrphanCutoff = nowMs - THIRTY_DAYS_MS;

  // 1. Tombstone Purge in D1 (ON DELETE CASCADE removes note_revisions & attachments rows)
  const deletedNotesRes = await env.DB.prepare(
    'DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?',
  )
    .bind(tombstoneCutoff)
    .run();

  const deletedFoldersRes = await env.DB.prepare(
    'DELETE FROM folders WHERE deleted_at IS NOT NULL AND deleted_at < ?',
  )
    .bind(tombstoneCutoff)
    .run();

  // 2. Prune D1 attachment rows > 30 days old that were removed from note bodies & revisions
  let purgedUnusedAttachmentRows = 0;
  const oldAttachments = await env.DB.prepare(
    'SELECT id, note_id, r2_key FROM attachments WHERE created_at < ?',
  )
    .bind(r2OrphanCutoff)
    .all<{ id: string; note_id: string; r2_key: string }>();

  for (const att of oldAttachments.results ?? []) {
    const encodedKey = encodeURIComponent(att.r2_key);
    const refInNote = await env.DB.prepare(
      `SELECT 1 AS found FROM notes
       WHERE id = ? AND (instr(content_md, ?) > 0 OR instr(content_md, ?) > 0 OR instr(content_json, ?) > 0 OR instr(content_json, ?) > 0)
       LIMIT 1`,
    )
      .bind(att.note_id, att.r2_key, encodedKey, att.r2_key, encodedKey)
      .first<{ found: number }>();

    if (refInNote) continue;

    const refInRev = await env.DB.prepare(
      `SELECT 1 AS found FROM note_revisions
       WHERE note_id = ? AND (instr(content_md, ?) > 0 OR instr(content_md, ?) > 0 OR instr(content_json, ?) > 0 OR instr(content_json, ?) > 0)
       LIMIT 1`,
    )
      .bind(att.note_id, att.r2_key, encodedKey, att.r2_key, encodedKey)
      .first<{ found: number }>();

    if (!refInRev) {
      const delRes = await env.DB.prepare('DELETE FROM attachments WHERE id = ?')
        .bind(att.id)
        .run();
      purgedUnusedAttachmentRows += delRes.meta.changes ?? 0;
    }
  }

  // 3. Orphan Attachment GC in R2
  // Load all active attachment keys from D1 (for single-tenant personal workspace, this stays very small)
  const activeKeys = new Set<string>();
  const rows = await env.DB.prepare('SELECT r2_key FROM attachments').all<{ r2_key: string }>();
  for (const row of rows.results) {
    activeKeys.add(row.r2_key);
  }

  let deletedR2Orphans = 0;
  let cursor: string | undefined = undefined;
  let truncated = true;

  while (truncated) {
    const listed = await env.R2_BUCKET.list({
      cursor,
      limit: 500,
    });

    const orphanKeys: string[] = [];
    for (const obj of listed.objects) {
      const uploadedMs = obj.uploaded.getTime();
      if (uploadedMs < r2OrphanCutoff && !activeKeys.has(obj.key)) {
        orphanKeys.push(obj.key);
      }
    }

    if (orphanKeys.length > 0) {
      await env.R2_BUCKET.delete(orphanKeys);
      deletedR2Orphans += orphanKeys.length;
    }

    truncated = listed.truncated;
    cursor = listed.truncated ? listed.cursor : undefined;
  }

  return {
    purgedNotes: deletedNotesRes.meta.changes ?? 0,
    purgedFolders: deletedFoldersRes.meta.changes ?? 0,
    purgedUnusedAttachmentRows,
    deletedR2Orphans,
  };
}
