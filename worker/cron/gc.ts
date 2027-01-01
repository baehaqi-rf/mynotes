import type { Env } from '../types';

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const SCAN_PAGE_SIZE = 20;
const DELETE_BATCH_SIZE = 50;

export interface GcSummary {
  purgedNotes: number;
  purgedFolders: number;
  purgedUnusedAttachmentRows: number;
  deletedR2Orphans: number;
  purgedOAuthCodes: number;
  purgedOAuthTokens: number;
  purgedOAuthClients: number;
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes('no such table');
}

interface CandidateAttachment {
  id: string;
  r2_key: string;
  encodedKey: string;
}

function markReferencedAttachments(
  rows: Array<{ content_md?: string | null; content_json?: string | null }>,
  unreferenced: Map<string, CandidateAttachment>,
): void {
  if (unreferenced.size === 0 || rows.length === 0) return;

  for (const row of rows) {
    const md = row.content_md ?? '';
    const json = row.content_json ?? '';
    if (!md && !json) continue;

    for (const [id, att] of unreferenced.entries()) {
      if (
        (md && (md.includes(att.r2_key) || md.includes(att.encodedKey))) ||
        (json && (json.includes(att.r2_key) || json.includes(att.encodedKey)))
      ) {
        unreferenced.delete(id);
      }
    }
    if (unreferenced.size === 0) return;
  }
}

/**
 * Weekly Cron Garbage Collection (PRD §7.2):
 * 1. Tombstone Purge (D1): permanently delete rows in notes and folders with deleted_at > 90 days old.
 * 2. Cross-note Unreferenced Attachment Cleanup (D1): remove attachment rows older than 30 days
 *    whose r2_key (raw or URL-encoded) is no longer referenced in ANY active note or ANY revision,
 *    using paginated batch scans instead of N+1 per-attachment queries.
 * 3. Orphan Attachment GC (R2): scan R2 objects older than 30 days not referenced in D1 attachments table.
 * 4. OAuth Cleanup (D1): purge expired oauth_codes, expired oauth_tokens, and stale unused oauth_clients (>90d).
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

  // 2. Cross-note & revision set-based check for D1 attachments > 30 days old
  let purgedUnusedAttachmentRows = 0;
  const oldAttachments = await env.DB.prepare(
    'SELECT id, note_id, r2_key FROM attachments WHERE created_at < ?',
  )
    .bind(r2OrphanCutoff)
    .all<{ id: string; note_id: string; r2_key: string }>();

  const unreferenced = new Map<string, CandidateAttachment>();
  for (const att of oldAttachments.results ?? []) {
    unreferenced.set(att.id, {
      id: att.id,
      r2_key: att.r2_key,
      encodedKey: encodeURIComponent(att.r2_key),
    });
  }

  if (unreferenced.size > 0) {
    // Scan ALL surviving notes (including soft-deleted notes still recoverable in Trash)
    // and pre-filter to rows referencing attachments so large attachment-free notes are never loaded into memory.
    let lastNoteId = '';
    while (unreferenced.size > 0) {
      const page = await env.DB.prepare(
        `SELECT id, content_md, content_json FROM notes
         WHERE id > ?
           AND (instr(content_md, '/api/attachments/') > 0 OR instr(content_json, '/api/attachments/') > 0)
         ORDER BY id ASC LIMIT ?`,
      )
        .bind(lastNoteId, SCAN_PAGE_SIZE)
        .all<{ id?: string; content_md?: string | null; content_json?: string | null }>();
      const rows = page.results ?? [];
      if (rows.length === 0) break;

      markReferencedAttachments(rows, unreferenced);

      const nextId = rows[rows.length - 1]?.id;
      if (!nextId || nextId === lastNoteId || rows.length < SCAN_PAGE_SIZE) break;
      lastNoteId = nextId;
    }

    // Scan ALL note_revisions referencing attachments in small memory-safe pages
    let lastRevId = '';
    while (unreferenced.size > 0) {
      const page = await env.DB.prepare(
        `SELECT id, content_md, content_json FROM note_revisions
         WHERE id > ?
           AND (instr(content_md, '/api/attachments/') > 0 OR instr(content_json, '/api/attachments/') > 0)
         ORDER BY id ASC LIMIT ?`,
      )
        .bind(lastRevId, SCAN_PAGE_SIZE)
        .all<{ id?: string; content_md?: string | null; content_json?: string | null }>();
      const rows = page.results ?? [];
      if (rows.length === 0) break;

      markReferencedAttachments(rows, unreferenced);

      const nextId = rows[rows.length - 1]?.id;
      if (!nextId || nextId === lastRevId || rows.length < SCAN_PAGE_SIZE) break;
      lastRevId = nextId;
    }

    // Delete truly unreferenced attachment rows in batches
    const idsToDelete = Array.from(unreferenced.keys());
    for (let i = 0; i < idsToDelete.length; i += DELETE_BATCH_SIZE) {
      const chunk = idsToDelete.slice(i, i + DELETE_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const delRes = await env.DB.prepare(`DELETE FROM attachments WHERE id IN (${placeholders})`)
        .bind(...chunk)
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

  // 4. OAuth cleanup: expired codes, expired tokens, and stale unused clients (>90d)
  let purgedOAuthCodes = 0;
  let purgedOAuthTokens = 0;
  let purgedOAuthClients = 0;

  try {
    const codesRes = await env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?')
      .bind(nowMs)
      .run();
    purgedOAuthCodes = codesRes.meta.changes ?? 0;

    const tokensRes = await env.DB.prepare('DELETE FROM oauth_tokens WHERE refresh_expires_at < ?')
      .bind(nowMs)
      .run();
    purgedOAuthTokens = tokensRes.meta.changes ?? 0;

    const clientsRes = await env.DB.prepare(
      `DELETE FROM oauth_clients
       WHERE created_at < ?
         AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oauth_clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.client_id = oauth_clients.client_id)`,
    )
      .bind(tombstoneCutoff)
      .run();
    purgedOAuthClients = clientsRes.meta.changes ?? 0;
  } catch (err) {
    if (!isMissingTableError(err)) {
      throw err;
    }
  }

  return {
    purgedNotes: deletedNotesRes.meta.changes ?? 0,
    purgedFolders: deletedFoldersRes.meta.changes ?? 0,
    purgedUnusedAttachmentRows,
    deletedR2Orphans,
    purgedOAuthCodes,
    purgedOAuthTokens,
    purgedOAuthClients,
  };
}
