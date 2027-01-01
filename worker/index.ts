import { Hono, type Context } from 'hono';
import { areNotesSemanticallyEqual } from '../shared/noteEquality';
import {
  decodeTransportPayload,
  InvalidEncodedPayloadError,
  PayloadTooLargeError,
} from '../shared/payloadCodec';
import type {
  AttachmentRecord,
  ExportBatchNote,
  FolderRecord,
  NoteMetaRecord,
  NoteRecord,
  NoteRevisionRecord,
  SearchResultItem,
} from '../shared/types';
import { runWeeklyGarbageCollection } from './cron/gc';
import { mcpAuthMiddleware } from './mcp/auth';
import {
  handleAuthServerMetadata,
  handleOAuthAuthorizeGet,
  handleOAuthAuthorizePost,
  handleOAuthRegister,
  handleOAuthRevoke,
  handleOAuthToken,
  handleProtectedResourceMetadata,
} from './mcp/oauth';
import { handleMcpRequest } from './mcp/server';
import { cfAccessAuthMiddleware } from './middleware/auth';
import type { AuthVariables, Env } from './types';
import { sanitizeFts5Query } from './utils/ftsSanitizer';
import {
  buildKnowledgeGraph,
  clearNoteLinksForNote,
  DEFAULT_D1_BATCH_CHUNK_SIZE,
  executeChunkedBatch,
  findOrCreateDailyNote,
  getFolderPathById,
  getNoteLinksReport,
  isUniqueConstraintError,
  propagateNoteRenameLinks,
  reindexAllNoteLinks,
  scaffoldParaFolders,
  syncNoteLinksForNote,
} from './utils/noteLinks';
import { MAX_REVISIONS_PER_NOTE, shouldCreateRevision } from './utils/revisions';

interface RawFolderRow {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface RawNoteRow {
  id: string;
  folder_id: string | null;
  title: string;
  content_json: string;
  content_md: string;
  tags: string;
  is_pinned: number;
  version: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface RawNoteMetaRow {
  id: string;
  folder_id: string | null;
  title: string;
  tags: string;
  is_pinned: number;
  version: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const BASE64_IMAGE_REGEX =
  /data:image\/[a-z0-9.+-]+(?:;[^;,]+)*;base64,[A-Za-z0-9+/=]{100,}/i;
const NOTE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB limit per attachment
const INLINE_SAFE_IMAGE_TYPES = new Set([
  'image/webp',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/avif',
]);

async function resolveValidFolderId(
  db: D1Database,
  folderId: string | null | undefined,
): Promise<string | null> {
  if (!folderId) return null;
  const row = await db
    .prepare('SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL')
    .bind(folderId)
    .first<{ id: string }>();
  return row ? row.id : null;
}

async function isDescendantFolder(
  db: D1Database,
  ancestorId: string,
  candidateParentId: string | null,
): Promise<boolean> {
  let cursor = candidateParentId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === ancestorId) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    const row = await db
      .prepare('SELECT parent_id FROM folders WHERE id = ?')
      .bind(cursor)
      .first<{ parent_id: string | null }>();
    cursor = row?.parent_id ?? null;
  }
  return false;
}

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((t): t is string => typeof t === 'string');
    }
    return [];
  } catch {
    return [];
  }
}

function mapFolderRow(row: RawFolderRow): FolderRecord {
  return {
    id: row.id,
    name: row.name,
    parent_id: row.parent_id,
    sort_order: row.sort_order ?? 0,
    sync_seq: row.sync_seq,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at ?? null,
  };
}

function mapNoteMetaRow(row: RawNoteMetaRow): NoteMetaRecord {
  return {
    id: row.id,
    folder_id: row.folder_id,
    title: row.title,
    tags: parseTags(row.tags),
    is_pinned: Boolean(row.is_pinned),
    version: row.version,
    sync_seq: row.sync_seq,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at ?? null,
  };
}

function mapNoteRow(row: RawNoteRow): NoteRecord {
  return {
    ...mapNoteMetaRow(row),
    content_json: row.content_json,
    content_md: row.content_md,
  };
}

function normalizeTagsInput(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of tags) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 48);
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      seen.add(trimmed.toLowerCase());
      out.push(trimmed);
    }
  }
  return out.slice(0, 20);
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file';
}

export function createApp() {
  const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();

  // Global baseline security headers
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('X-Frame-Options', 'DENY');
  });

  // Structured global error handler
  app.onError((err, c) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    if (err instanceof PayloadTooLargeError) {
      return c.json({ error: 'payload_too_large', message }, 413);
    }
    if (err instanceof InvalidEncodedPayloadError) {
      return c.json({ error: 'bad_request', message }, 400);
    }
    if (err instanceof SyntaxError) {
      return c.json({ error: 'bad_request', message: 'Invalid JSON request body' }, 400);
    }
    if (/SQLITE_TOOBIG|too big|string or blob too big/i.test(message)) {
      return c.json(
        { error: 'payload_too_large', message: 'Note content exceeds D1 row size limit' },
        413,
      );
    }
    console.error('[MyNotes API Error]', message);
    return c.json({ error: 'internal_error', message: 'Unexpected server error' }, 500);
  });

  // OAuth 2.1 discovery & endpoints for Gemini Connected Apps and remote MCP clients
  app.on(['GET', 'OPTIONS'], '/.well-known/oauth-protected-resource', handleProtectedResourceMetadata);
  app.on(['GET', 'OPTIONS'], '/.well-known/oauth-protected-resource/mcp', handleProtectedResourceMetadata);
  app.on(['GET', 'OPTIONS'], '/.well-known/oauth-authorization-server', handleAuthServerMetadata);
  app.on(['GET', 'OPTIONS'], '/.well-known/openid-configuration', handleAuthServerMetadata);
  app.on(['POST', 'OPTIONS'], '/oauth/register', handleOAuthRegister);
  app.get('/oauth/authorize', handleOAuthAuthorizeGet);
  app.post('/oauth/authorize', handleOAuthAuthorizePost);
  app.on(['POST', 'OPTIONS'], '/oauth/token', handleOAuthToken);
  app.on(['POST', 'OPTIONS'], '/oauth/revoke', handleOAuthRevoke);

  // Streamable HTTP Model Context Protocol (MCP) endpoint for AI agents (Bearer MCP_API_KEY, OAuth 2.1, or Access JWT)
  app.use('/mcp', mcpAuthMiddleware);
  app.use('/mcp/*', mcpAuthMiddleware);
  app.all('/mcp', handleMcpRequest);
  app.all('/mcp/*', handleMcpRequest);

  // Protect all /api/* routes with Cloudflare Access JWT verification
  app.use('/api/*', cfAccessAuthMiddleware);

  // Health / Auth Verification endpoint
  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      user_email: c.get('userEmail'),
      timestamp: Date.now(),
    });
  });

  // Top-level re-authentication bounce: never cached, triggers Cloudflare Access login if expired,
  // then redirects cleanly back to the SPA root once authenticated.
  app.get('/api/auth/relogin', (c) => {
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return c.redirect('/', 302);
  });

  // 1. GET /api/workspace — Initial Hydration (metadata only, includes Trash notes so they stay recoverable across devices)
  app.get('/api/workspace', async (c) => {
    const [foldersRes, notesRes, seqRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        `SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at
         FROM folders
         WHERE deleted_at IS NULL
         ORDER BY sort_order ASC, name ASC`,
      ),
      c.env.DB.prepare(
        `SELECT id, folder_id, title, tags, is_pinned, version, sync_seq, created_at, updated_at, deleted_at
         FROM notes
         ORDER BY (deleted_at IS NOT NULL) ASC, is_pinned DESC, updated_at DESC`,
      ),
      c.env.DB.prepare('SELECT current_seq FROM sync_counter WHERE id = 1'),
    ]);

    const folders = ((foldersRes.results ?? []) as unknown as RawFolderRow[]).map(mapFolderRow);
    const notes = ((notesRes.results ?? []) as unknown as RawNoteMetaRow[]).map(mapNoteMetaRow);
    const seqRow = (seqRes.results?.[0] as { current_seq?: number } | undefined) ?? {};

    return c.json({
      folders,
      notes,
      latest_sync_seq: seqRow.current_seq ?? 0,
      user_email: c.get('userEmail'),
    });
  });

  // 2. GET /api/sync?cursor={seq}&limit=100 — Paginated Monotonic Delta Sync (includes tombstones)
  app.get('/api/sync', async (c) => {
    const cursorRaw = Number(c.req.query('cursor') ?? '0');
    const limitRaw = Number(c.req.query('limit') ?? '100');
    const cursor = Number.isFinite(cursorRaw) && cursorRaw >= 0 ? Math.floor(cursorRaw) : 0;
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 200) : 100;
    const fetchLimit = limit + 1;

    const [foldersRes, notesRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        `SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at
         FROM folders
         WHERE sync_seq > ?
         ORDER BY sync_seq ASC
         LIMIT ?`,
      ).bind(cursor, fetchLimit),
      c.env.DB.prepare(
        `SELECT id, folder_id, title, content_json, content_md, tags, is_pinned, version, sync_seq, created_at, updated_at, deleted_at
         FROM notes
         WHERE sync_seq > ?
         ORDER BY sync_seq ASC
         LIMIT ?`,
      ).bind(cursor, fetchLimit),
    ]);

    const allFolders = ((foldersRes.results ?? []) as unknown as RawFolderRow[]).map(mapFolderRow);
    const allNotes = ((notesRes.results ?? []) as unknown as RawNoteRow[]).map(mapNoteRow);

    // Merge by monotonic sync_seq so pagination never skips records across tables
    const timeline: Array<{ seq: number; kind: 'folder' | 'note' }> = [
      ...allFolders.map((f) => ({ seq: f.sync_seq, kind: 'folder' as const })),
      ...allNotes.map((n) => ({ seq: n.sync_seq, kind: 'note' as const })),
    ].sort((a, b) => a.seq - b.seq);

    const hasMore = timeline.length > limit;
    const pageTimeline = hasMore ? timeline.slice(0, limit) : timeline;
    const cutoffSeq = pageTimeline.length > 0 ? pageTimeline[pageTimeline.length - 1].seq : cursor;

    const folders = allFolders.filter((f) => f.sync_seq <= cutoffSeq);
    const notes = allNotes.filter((n) => n.sync_seq <= cutoffSeq);

    return c.json({
      folders,
      notes,
      next_cursor: cutoffSeq,
      has_more: hasMore,
    });
  });

  // 3. Folder CRUD (Atomic sync_counter increment via D1 batch)
  app.post('/api/folders', async (c) => {
    const body = await c.req.json<{
      id?: unknown;
      name?: unknown;
      parent_id?: unknown;
      sort_order?: unknown;
    }>();

    if (body.id !== undefined && typeof body.id !== 'string') {
      return c.json({ error: 'bad_request', message: 'id must be a string' }, 400);
    }
    if (body.name !== undefined && typeof body.name !== 'string') {
      return c.json({ error: 'bad_request', message: 'name must be a string' }, 400);
    }
    if (body.parent_id !== undefined && body.parent_id !== null && typeof body.parent_id !== 'string') {
      return c.json({ error: 'bad_request', message: 'parent_id must be a string or null' }, 400);
    }

    const id = (body.id as string | undefined)?.trim() || crypto.randomUUID();
    const name = ((body.name as string | undefined) ?? 'New Folder').trim().slice(0, 120) || 'New Folder';
    const parentId = await resolveValidFolderId(c.env.DB, body.parent_id as string | null | undefined);
    const sortOrder =
      typeof body.sort_order === 'number' && Number.isFinite(body.sort_order) ? body.sort_order : 0;
    const now = Date.now();

    const existing = await c.env.DB.prepare('SELECT * FROM folders WHERE id = ?')
      .bind(id)
      .first<RawFolderRow>();
    if (existing) {
      return c.json(mapFolderRow(existing), 200);
    }

    let insertedRes: D1Result<Record<string, unknown>>;
    try {
      [, , insertedRes] = await c.env.DB.batch([
        c.env.DB.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        c.env.DB.prepare(
          `INSERT INTO folders (id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, (SELECT current_seq FROM sync_counter WHERE id = 1), ?, ?, NULL)`,
        ).bind(id, name, parentId, sortOrder, now, now),
        c.env.DB.prepare('SELECT * FROM folders WHERE id = ?').bind(id),
      ]);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return c.json(
          { error: 'folder_name_conflict', message: `Folder "${name}" already exists in this location` },
          409,
        );
      }
      throw err;
    }

    const created = insertedRes.results?.[0] as unknown as RawFolderRow;
    return c.json(mapFolderRow(created), 201);
  });

  const handleUpdateFolder = async (c: Context<{ Bindings: Env; Variables: AuthVariables }>) => {
    const id = c.req.param('id') ?? '';
    if (!id) return c.json({ error: 'bad_request', message: 'Missing folder id' }, 400);
    const body = await c.req.json<{
      name?: unknown;
      parent_id?: unknown;
      sort_order?: unknown;
      restore?: unknown;
    }>();

    if (body.name !== undefined && typeof body.name !== 'string') {
      return c.json({ error: 'bad_request', message: 'name must be a string' }, 400);
    }
    if (body.parent_id !== undefined && body.parent_id !== null && typeof body.parent_id !== 'string') {
      return c.json({ error: 'bad_request', message: 'parent_id must be a string or null' }, 400);
    }

    const existing = await c.env.DB.prepare('SELECT * FROM folders WHERE id = ?')
      .bind(id)
      .first<RawFolderRow>();
    if (!existing) {
      return c.json({ error: 'not_found', message: 'Folder not found' }, 404);
    }

    const name =
      body.name !== undefined
        ? (body.name as string).trim().slice(0, 120) || existing.name
        : existing.name;
    let safeParentId = existing.parent_id;
    if (body.parent_id !== undefined) {
      const candidate = await resolveValidFolderId(c.env.DB, body.parent_id as string | null);
      if (candidate && (await isDescendantFolder(c.env.DB, id, candidate))) {
        return c.json(
          {
            error: 'invalid_parent',
            message: 'Cannot move a folder into itself or one of its descendants',
          },
          400,
        );
      }
      safeParentId = candidate;
    } else if (body.restore) {
      // Re-validate parent_id on restore in case the parent folder was deleted
      safeParentId = await resolveValidFolderId(c.env.DB, existing.parent_id);
      if (safeParentId && (await isDescendantFolder(c.env.DB, id, safeParentId))) {
        safeParentId = null;
      }
    }
    const sortOrder =
      typeof body.sort_order === 'number' && Number.isFinite(body.sort_order)
        ? body.sort_order
        : existing.sort_order;
    const deletedAt = body.restore ? null : existing.deleted_at;
    const now = Date.now();

    let updatedRes: D1Result<Record<string, unknown>>;
    try {
      [, , updatedRes] = await c.env.DB.batch([
        c.env.DB.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        c.env.DB.prepare(
          `UPDATE folders
           SET name = ?, parent_id = ?, sort_order = ?, deleted_at = ?,
               sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1),
               updated_at = ?
           WHERE id = ?`,
        ).bind(name, safeParentId, sortOrder, deletedAt, now, id),
        c.env.DB.prepare('SELECT * FROM folders WHERE id = ?').bind(id),
      ]);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return c.json(
          { error: 'folder_name_conflict', message: `Folder "${name}" already exists in target parent` },
          409,
        );
      }
      throw err;
    }

    const updated = updatedRes.results?.[0] as unknown as RawFolderRow;
    return c.json(mapFolderRow(updated));
  };

  app.put('/api/folders/:id', handleUpdateFolder);
  app.post('/api/folders/:id/update', handleUpdateFolder);

  const handleDeleteFolder = async (c: Context<{ Bindings: Env; Variables: AuthVariables }>) => {
    const id = c.req.param('id') ?? '';
    if (!id) return c.json({ error: 'bad_request', message: 'Missing folder id' }, 400);
    let hard = c.req.query('hard') === 'true';
    if (!hard && c.req.method === 'POST') {
      try {
        const body = await c.req.json<{ hard?: unknown }>();
        hard = body?.hard === true;
      } catch {
        // Optional empty JSON body
      }
    }

    const existing = await c.env.DB.prepare('SELECT * FROM folders WHERE id = ?')
      .bind(id)
      .first<RawFolderRow>();
    if (!existing) {
      return c.json({ error: 'not_found', message: 'Folder not found' }, 404);
    }

    const now = Date.now();
    // Ensure target parent for reparented child folders is still active (not deleted)
    const safeTargetParentId = await resolveValidFolderId(c.env.DB, existing.parent_id);

    const [childFoldersRes, folderNotesRes, targetSiblingsRes] = await c.env.DB.batch([
      c.env.DB.prepare('SELECT id, name FROM folders WHERE parent_id = ? AND deleted_at IS NULL').bind(id),
      c.env.DB.prepare('SELECT id FROM notes WHERE folder_id = ?').bind(id),
      safeTargetParentId === null
        ? c.env.DB.prepare('SELECT id, name FROM folders WHERE parent_id IS NULL AND deleted_at IS NULL')
        : c.env.DB.prepare('SELECT id, name FROM folders WHERE parent_id = ? AND deleted_at IS NULL').bind(
            safeTargetParentId,
          ),
    ]);
    const childFolders = (childFoldersRes.results ?? []) as Array<{ id: string; name: string }>;
    const affectedNoteIds = ((folderNotesRes.results ?? []) as Array<{ id: string }>).map(
      (r) => r.id,
    );
    const takenSiblingNames = new Set(
      ((targetSiblingsRes.results ?? []) as Array<{ id: string; name: string }>)
        .filter((s) => s.id !== id)
        .map((s) => s.name.trim().toLowerCase()),
    );

    const reparentStatements: D1PreparedStatement[] = [];
    for (const child of childFolders) {
      let nextChildName = child.name.trim() || 'Folder';
      if (takenSiblingNames.has(nextChildName.toLowerCase())) {
        let suffix = 2;
        while (takenSiblingNames.has(`${nextChildName} (${suffix})`.toLowerCase())) {
          suffix++;
        }
        nextChildName = `${nextChildName} (${suffix})`.slice(0, 120);
      }
      takenSiblingNames.add(nextChildName.toLowerCase());
      reparentStatements.push(
        c.env.DB.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        c.env.DB.prepare(
          `UPDATE folders
           SET name = ?, parent_id = ?, updated_at = ?, sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
           WHERE id = ?`,
        ).bind(nextChildName, safeTargetParentId, now, child.id),
      );
    }
    for (const noteId of affectedNoteIds) {
      reparentStatements.push(
        c.env.DB.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        c.env.DB.prepare(
          `UPDATE notes
           SET folder_id = NULL, updated_at = ?, sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
           WHERE id = ?`,
        ).bind(now, noteId),
      );
    }

    if (hard) {
      if (reparentStatements.length > 0) {
        await executeChunkedBatch(c.env.DB, reparentStatements, DEFAULT_D1_BATCH_CHUNK_SIZE);
      }
      await c.env.DB.prepare('DELETE FROM folders WHERE id = ?').bind(id).run();
      return c.json({ deleted: true, hard: true, id });
    }

    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
      c.env.DB.prepare(
        `UPDATE folders
         SET deleted_at = ?, updated_at = ?, sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
         WHERE id = ?`,
      ).bind(now, now, id),
      ...reparentStatements,
    ];

    await executeChunkedBatch(c.env.DB, statements, DEFAULT_D1_BATCH_CHUNK_SIZE);
    const updated = await c.env.DB.prepare('SELECT * FROM folders WHERE id = ?')
      .bind(id)
      .first<RawFolderRow>();
    return c.json(updated ? mapFolderRow(updated) : { ...mapFolderRow(existing), deleted_at: now });
  };

  app.delete('/api/folders/:id', handleDeleteFolder);
  app.post('/api/folders/:id/delete', handleDeleteFolder);

  // 4. GET /api/notes/:id — Full note + attachments
  app.get('/api/notes/:id', async (c) => {
    const id = c.req.param('id');
    const [noteRes, attachmentsRes] = await c.env.DB.batch([
      c.env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id),
      c.env.DB.prepare(
        'SELECT id, note_id, file_name, mime_type, size_bytes, r2_key, created_at FROM attachments WHERE note_id = ? ORDER BY created_at DESC',
      ).bind(id),
    ]);

    const rawNote = noteRes.results?.[0] as unknown as RawNoteRow | undefined;
    if (!rawNote) {
      return c.json({ error: 'not_found', message: 'Note not found' }, 404);
    }

    const attachments = (attachmentsRes.results ?? []) as unknown as AttachmentRecord[];
    return c.json({
      ...mapNoteRow(rawNote),
      attachments,
    });
  });

  // 5. POST /api/notes — Create note (or imported .md) with atomic sync_counter increment
  app.post('/api/notes', async (c) => {
    const rawBody = await c.req.json<unknown>();
    const body = await decodeTransportPayload<{
      id?: unknown;
      folder_id?: unknown;
      title?: unknown;
      content_json?: unknown;
      content_md?: unknown;
      tags?: unknown;
      is_pinned?: unknown;
    }>(rawBody);

    if (body.id !== undefined && typeof body.id !== 'string') {
      return c.json({ error: 'bad_request', message: 'id must be a string' }, 400);
    }
    if (body.folder_id !== undefined && body.folder_id !== null && typeof body.folder_id !== 'string') {
      return c.json({ error: 'bad_request', message: 'folder_id must be a string or null' }, 400);
    }
    if (body.title !== undefined && typeof body.title !== 'string') {
      return c.json({ error: 'bad_request', message: 'title must be a string' }, 400);
    }

    const id = (body.id as string | undefined)?.trim() || crypto.randomUUID();
    const folderId = await resolveValidFolderId(c.env.DB, body.folder_id as string | null | undefined);
    const title = ((body.title as string | undefined) ?? 'Untitled').trim().slice(0, 300) || 'Untitled';
    const contentJson = typeof body.content_json === 'string' ? body.content_json : '{}';
    const contentMd = typeof body.content_md === 'string' ? body.content_md : '';

    if (BASE64_IMAGE_REGEX.test(contentJson) || BASE64_IMAGE_REGEX.test(contentMd)) {
      return c.json(
        {
          error: 'base64_image_forbidden',
          message: 'Inline base64 images are prohibited to protect D1 row limits. Upload images to R2 via /api/attachments.',
        },
        400,
      );
    }

    // Idempotent retry support for offline outbox
    const existing = await c.env.DB.prepare('SELECT * FROM notes WHERE id = ?')
      .bind(id)
      .first<RawNoteRow>();
    if (existing) {
      return c.json(mapNoteRow(existing), 200);
    }

    const tagsJson = JSON.stringify(normalizeTagsInput(body.tags));
    const isPinned = body.is_pinned ? 1 : 0;
    const now = Date.now();
    const initialRevisionId = crypto.randomUUID();

    const [, , , insertedRes] = await c.env.DB.batch([
      c.env.DB.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
      c.env.DB.prepare(
        `INSERT INTO notes (
           id, folder_id, title, content_json, content_md, tags, is_pinned,
           version, sync_seq, created_at, updated_at, deleted_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?,
           1, (SELECT current_seq FROM sync_counter WHERE id = 1), ?, ?, NULL
         )`,
      ).bind(id, folderId, title, contentJson, contentMd, tagsJson, isPinned, now, now),
      c.env.DB.prepare(
        `INSERT INTO note_revisions (id, note_id, title, content_json, content_md, version, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      ).bind(initialRevisionId, id, title, contentJson, contentMd, now),
      c.env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id),
    ]);

    const created = insertedRes.results?.[0] as unknown as RawNoteRow;
    if (created && created.deleted_at === null) {
      await syncNoteLinksForNote(
        c.env.DB,
        created.id,
        created.title,
        created.content_md,
        created.folder_id,
      );
    }
    return c.json(mapNoteRow(created), 201);
  });

  // 6. PUT /api/notes/:id & POST /api/notes/:id/update — Update note with Atomic Optimistic Concurrency (409 Conflict) & Micro-Versioning
  const handleUpdateNote = async (c: Context<{ Bindings: Env; Variables: AuthVariables }>) => {
    const id = c.req.param('id');
    const rawBody = await c.req.json<unknown>();
    const body = await decodeTransportPayload<{
      folder_id?: unknown;
      title?: unknown;
      content_json?: unknown;
      content_md?: unknown;
      tags?: unknown;
      is_pinned?: unknown;
      version?: unknown;
      force?: unknown;
      restore?: unknown;
    }>(rawBody);

    if (body.folder_id !== undefined && body.folder_id !== null && typeof body.folder_id !== 'string') {
      return c.json({ error: 'bad_request', message: 'folder_id must be a string or null' }, 400);
    }
    if (body.title !== undefined && typeof body.title !== 'string') {
      return c.json({ error: 'bad_request', message: 'title must be a string' }, 400);
    }
    if (body.content_json !== undefined && typeof body.content_json !== 'string') {
      return c.json({ error: 'bad_request', message: 'content_json must be a string' }, 400);
    }
    if (body.content_md !== undefined && typeof body.content_md !== 'string') {
      return c.json({ error: 'bad_request', message: 'content_md must be a string' }, 400);
    }

    const existing = await c.env.DB.prepare('SELECT * FROM notes WHERE id = ?')
      .bind(id)
      .first<RawNoteRow>();
    if (!existing) {
      return c.json({ error: 'not_found', message: 'Note not found' }, 404);
    }

    const existingMapped = mapNoteRow(existing);
    let nextFolderId = existing.folder_id;
    if (body.folder_id !== undefined) {
      nextFolderId = await resolveValidFolderId(c.env.DB, body.folder_id as string | null);
    } else if (body.restore) {
      // Re-validate folder_id on restore in case the folder was deleted
      nextFolderId = await resolveValidFolderId(c.env.DB, existing.folder_id);
    }
    const nextTitle =
      body.title !== undefined
        ? (body.title as string).trim().slice(0, 300) || 'Untitled'
        : existing.title;
    const nextContentJson =
      body.content_json !== undefined ? (body.content_json as string) : existing.content_json;
    const nextContentMd =
      body.content_md !== undefined ? (body.content_md as string) : existing.content_md;
    const nextTags =
      body.tags !== undefined ? normalizeTagsInput(body.tags) : existingMapped.tags;
    const nextTagsJson = body.tags !== undefined ? JSON.stringify(nextTags) : existing.tags;
    const nextIsPinned =
      body.is_pinned !== undefined ? (body.is_pinned ? 1 : 0) : existing.is_pinned;
    const nextDeletedAt = body.restore ? null : existing.deleted_at;

    if (BASE64_IMAGE_REGEX.test(nextContentJson) || BASE64_IMAGE_REGEX.test(nextContentMd)) {
      return c.json(
        {
          error: 'base64_image_forbidden',
          message: 'Inline base64 images are prohibited to protect D1 row limits.',
        },
        400,
      );
    }

    const candidateComparable = {
      folder_id: nextFolderId,
      title: nextTitle,
      content_md: nextContentMd,
      tags: nextTags,
      is_pinned: nextIsPinned === 1,
      deleted_at: nextDeletedAt,
    };
    const isSemanticNoOp = areNotesSemanticallyEqual(candidateComparable, existingMapped);

    const enforceVersion = !body.force && typeof body.version === 'number';
    if (enforceVersion && body.version !== existing.version) {
      if (isSemanticNoOp) {
        return c.json({ ...existingMapped, propagated_count: 0 });
      }
      return c.json(
        {
          error: 'conflict',
          message: `Version mismatch: expected ${body.version}, server is at ${existing.version}`,
          server_note: existingMapped,
        },
        409,
      );
    }

    // Skip redundant write + version bump if nothing actually changed
    if (isSemanticNoOp && nextContentJson === existing.content_json) {
      return c.json({ ...existingMapped, propagated_count: 0 });
    }

    const now = Date.now();
    const nextVersion = existing.version + 1;

    // Atomic conditional UPDATE + guarded sync_counter increment (never bumps seq on conflict)
    const updateSql = enforceVersion
      ? `UPDATE notes
         SET folder_id = ?, title = ?, content_json = ?, content_md = ?, tags = ?,
             is_pinned = ?, version = ?, deleted_at = ?,
             sync_seq = (SELECT current_seq + 1 FROM sync_counter WHERE id = 1),
             updated_at = ?
         WHERE id = ? AND version = ?`
      : `UPDATE notes
         SET folder_id = ?, title = ?, content_json = ?, content_md = ?, tags = ?,
             is_pinned = ?, version = ?, deleted_at = ?,
             sync_seq = (SELECT current_seq + 1 FROM sync_counter WHERE id = 1),
             updated_at = ?
         WHERE id = ?`;

    const updateBind: unknown[] = [
      nextFolderId,
      nextTitle,
      nextContentJson,
      nextContentMd,
      nextTagsJson,
      nextIsPinned,
      nextVersion,
      nextDeletedAt,
      now,
      id,
    ];
    if (enforceVersion) {
      updateBind.push(body.version);
    }

    const [updateRes, , fetchRes] = await c.env.DB.batch([
      c.env.DB.prepare(updateSql).bind(...updateBind),
      c.env.DB.prepare(
        'UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1 AND changes() = 1',
      ),
      c.env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id),
    ]);

    const changedRows = updateRes.meta?.changes ?? 0;
    const latestRow = fetchRes.results?.[0] as unknown as RawNoteRow | undefined;

    if (changedRows !== 1) {
      if (!latestRow) {
        return c.json({ error: 'not_found', message: 'Note not found' }, 404);
      }
      const latestMapped = mapNoteRow(latestRow);
      if (areNotesSemanticallyEqual(candidateComparable, latestMapped)) {
        return c.json({ ...latestMapped, propagated_count: 0 });
      }
      return c.json(
        {
          error: 'conflict',
          message: `Version mismatch: expected ${body.version}, server is at ${latestRow.version}`,
          server_note: latestMapped,
        },
        409,
      );
    }

    // Check micro-versioning rule (> 15 min since last snapshot or > 20% char delta)
    const lastRevision = await c.env.DB.prepare(
      `SELECT title, content_md, created_at
       FROM note_revisions
       WHERE note_id = ?
       ORDER BY created_at DESC, version DESC, id DESC
       LIMIT 1`,
    )
      .bind(id)
      .first<{ title: string; content_md: string; created_at: number }>();

    const createSnapshot = shouldCreateRevision(lastRevision, nextContentMd, nextTitle, now);
    if (createSnapshot) {
      const revId = crypto.randomUUID();
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO note_revisions (id, note_id, title, content_json, content_md, version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(revId, id, nextTitle, nextContentJson, nextContentMd, nextVersion, now),
        c.env.DB.prepare(
          `DELETE FROM note_revisions
           WHERE note_id = ?
             AND id NOT IN (
               SELECT id FROM note_revisions
               WHERE note_id = ?
               ORDER BY created_at DESC, version DESC, id DESC
               LIMIT ?
             )`,
        ).bind(id, id, MAX_REVISIONS_PER_NOTE),
      ]);
    }

    const updatedRow = latestRow ?? existing;
    let propagatedCount = 0;
    if (updatedRow.deleted_at === null) {
      await syncNoteLinksForNote(
        c.env.DB,
        updatedRow.id,
        updatedRow.title,
        updatedRow.content_md,
        updatedRow.folder_id,
      );
      if (existing.title.trim().toLowerCase() !== updatedRow.title.trim().toLowerCase()) {
        const oldFolderPath = await getFolderPathById(c.env.DB, existing.folder_id);
        propagatedCount = await propagateNoteRenameLinks(
          c.env.DB,
          updatedRow.id,
          existing.title,
          updatedRow.title,
          oldFolderPath,
        );
      }
    } else {
      await clearNoteLinksForNote(c.env.DB, updatedRow.id);
    }

    return c.json({
      ...mapNoteRow(updatedRow),
      propagated_count: propagatedCount,
    });
  };

  app.put('/api/notes/:id', handleUpdateNote);
  app.post('/api/notes/:id/update', handleUpdateNote);

  // 7. DELETE /api/notes/:id & POST /api/notes/:id/delete — Soft Delete (Tombstone) or Hard Delete (?hard=true or { hard: true })
  const handleDeleteNote = async (c: Context<{ Bindings: Env; Variables: AuthVariables }>) => {
    const id = c.req.param('id') ?? '';
    if (!id) return c.json({ error: 'bad_request', message: 'Missing note id' }, 400);
    let hard = c.req.query('hard') === 'true';
    if (!hard && c.req.method === 'POST') {
      try {
        const body = await c.req.json<{ hard?: unknown }>();
        hard = body?.hard === true;
      } catch {
        // Optional empty JSON body
      }
    }

    const existing = await c.env.DB.prepare('SELECT * FROM notes WHERE id = ?')
      .bind(id)
      .first<RawNoteRow>();
    if (!existing) {
      return c.json({ error: 'not_found', message: 'Note not found' }, 404);
    }

    if (hard) {
      const attRows = await c.env.DB.prepare('SELECT r2_key FROM attachments WHERE note_id = ?')
        .bind(id)
        .all<{ r2_key: string }>();
      const candidateKeys = (attRows.results ?? []).map((r) => r.r2_key);

      await clearNoteLinksForNote(c.env.DB, id);
      await c.env.DB.prepare('DELETE FROM notes WHERE id = ?').bind(id).run();

      // Only delete R2 blobs after D1 succeeds AND after verifying zero other notes/revisions reference them
      const unreferencedKeys: string[] = [];
      for (const key of candidateKeys) {
        const encoded = encodeURIComponent(key);
        const [noteRef, revRef] = await c.env.DB.batch([
          c.env.DB.prepare(
            'SELECT id FROM notes WHERE instr(content_md, ?) > 0 OR instr(content_md, ?) > 0 OR instr(content_json, ?) > 0 OR instr(content_json, ?) > 0 LIMIT 1',
          ).bind(key, encoded, key, encoded),
          c.env.DB.prepare(
            'SELECT id FROM note_revisions WHERE instr(content_md, ?) > 0 OR instr(content_md, ?) > 0 OR instr(content_json, ?) > 0 OR instr(content_json, ?) > 0 LIMIT 1',
          ).bind(key, encoded, key, encoded),
        ]);
        if ((noteRef.results?.length ?? 0) === 0 && (revRef.results?.length ?? 0) === 0) {
          unreferencedKeys.push(key);
        }
      }
      for (let i = 0; i < unreferencedKeys.length; i += 1000) {
        await c.env.R2_BUCKET.delete(unreferencedKeys.slice(i, i + 1000));
      }
      return c.json({ deleted: true, hard: true, id });
    }

    const now = Date.now();
    const [, , updatedRes] = await c.env.DB.batch([
      c.env.DB.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
      c.env.DB.prepare(
        `UPDATE notes
         SET deleted_at = ?, updated_at = ?,
             sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
         WHERE id = ?`,
      ).bind(now, now, id),
      c.env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id),
    ]);

    await clearNoteLinksForNote(c.env.DB, id);
    const updated = updatedRes.results?.[0] as unknown as RawNoteRow;
    return c.json(mapNoteRow(updated));
  };

  app.delete('/api/notes/:id', handleDeleteNote);
  app.post('/api/notes/:id/delete', handleDeleteNote);

  // 8. GET /api/notes/:id/revisions — Up to 10 latest snapshots
  app.get('/api/notes/:id/revisions', async (c) => {
    const id = c.req.param('id');
    const res = await c.env.DB.prepare(
      `SELECT id, note_id, title, content_json, content_md, version, created_at
       FROM note_revisions
       WHERE note_id = ?
       ORDER BY created_at DESC, version DESC, id DESC
       LIMIT ?`,
    )
      .bind(id, MAX_REVISIONS_PER_NOTE)
      .all<NoteRevisionRecord>();

    return c.json({ revisions: res.results ?? [] });
  });

  // 8b. GET /api/notes/:id/links — Backlinks, Outgoing Links, and Unlinked Mentions
  app.get('/api/notes/:id/links', async (c) => {
    const id = c.req.param('id');
    const report = await getNoteLinksReport(c.env.DB, id);
    if (!report) {
      return c.json({ error: 'not_found', message: 'Note not found' }, 404);
    }
    return c.json(report);
  });

  // 8c. GET /api/graph — Full or N-hop Local Knowledge Graph (for UI Neuron)
  app.get('/api/graph', async (c) => {
    const focus = c.req.query('focus')?.trim() || undefined;
    const depthRaw = Number(c.req.query('depth') ?? '1');
    const depth = Number.isFinite(depthRaw) ? Math.min(Math.max(Math.floor(depthRaw), 1), 3) : 1;
    const graph = await buildKnowledgeGraph(c.env.DB, {
      focusNoteId: focus,
      depth,
    });
    return c.json(graph);
  });

  // 8c2. POST /api/graph/reindex — Backfill note_links for all active notes in chunks
  app.post('/api/graph/reindex', async (c) => {
    const summary = await reindexAllNoteLinks(c.env.DB);
    return c.json(summary);
  });

  // 8d. POST /api/daily-note — Open or create today's WIB Daily Note (idempotent)
  app.post('/api/daily-note', async (c) => {
    let dateStr: string | undefined;
    try {
      const body = (await c.req.json<{ date?: unknown }>()) ?? {};
      if (typeof body.date === 'string') {
        dateStr = body.date;
      }
    } catch {
      // Optional empty body defaults to today in WIB
    }
    const result = await findOrCreateDailyNote(c.env.DB, { dateStr, autoCreate: true });
    if (!result.note) {
      return c.json({ error: 'internal_error', message: 'Failed to create daily note' }, 500);
    }
    return c.json({
      note: mapNoteRow(result.note),
      created: result.created,
      date: result.date,
      folder_id: result.folderId,
      folder: result.folder,
    });
  });

  // 8e. POST /api/para/scaffold — Idempotently create PARA + Daily Notes root folders
  app.post('/api/para/scaffold', async (c) => {
    const folders = await scaffoldParaFolders(c.env.DB);
    return c.json({ folders });
  });

  // 9. GET /api/search?q=... — Sanitized FTS5 Full-Text Search
  app.get('/api/search', async (c) => {
    const rawQuery = c.req.query('q') ?? '';
    const ftsQuery = sanitizeFts5Query(rawQuery);
    if (!ftsQuery) {
      return c.json({ results: [] as SearchResultItem[] });
    }

    const rows = await c.env.DB.prepare(
      `SELECT
         notes_fts.note_id AS note_id,
         notes.title AS title,
         snippet(notes_fts, 2, '[[HIGHLIGHT]]', '[[/HIGHLIGHT]]', '…', 24) AS snippet,
         notes.tags AS tags,
         notes.folder_id AS folder_id,
         notes.updated_at AS updated_at
       FROM notes_fts
       INNER JOIN notes ON notes.id = notes_fts.note_id
       WHERE notes_fts MATCH ?
         AND notes.deleted_at IS NULL
       ORDER BY bm25(notes_fts, 0.0, 10.0, 2.0, 5.0)
       LIMIT 25`,
    )
      .bind(ftsQuery)
      .all<{
        note_id: string;
        title: string;
        snippet: string;
        tags: string;
        folder_id: string | null;
        updated_at: number;
      }>();

    const results: SearchResultItem[] = (rows.results ?? []).map((row) => ({
      note_id: row.note_id,
      title: row.title,
      snippet: row.snippet || '',
      tags: parseTags(row.tags),
      folder_id: row.folder_id,
      updated_at: row.updated_at,
    }));

    return c.json({ results });
  });

  // 10. POST /api/attachments — Upload WebP image / file to R2 and record in D1
  app.post('/api/attachments', async (c) => {
    const formData = await c.req.formData();
    const file = formData.get('file');
    const noteId = String(formData.get('note_id') ?? '').trim();

    if (!noteId || !NOTE_ID_REGEX.test(noteId)) {
      return c.json({ error: 'bad_request', message: 'Valid note_id is required' }, 400);
    }

    if (!(file instanceof File)) {
      return c.json({ error: 'bad_request', message: 'file upload is required' }, 400);
    }

    if (file.size <= 0 || file.size > MAX_ATTACHMENT_SIZE_BYTES) {
      return c.json(
        {
          error: 'file_too_large',
          message: `Attachment must be between 1 byte and ${MAX_ATTACHMENT_SIZE_BYTES / (1024 * 1024)} MB`,
        },
        400,
      );
    }

    const noteExists = await c.env.DB.prepare('SELECT id FROM notes WHERE id = ?')
      .bind(noteId)
      .first<{ id: string }>();
    if (!noteExists) {
      return c.json({ error: 'not_found', message: 'Note not found' }, 404);
    }

    const attachmentId = crypto.randomUUID();
    const safeName = sanitizeFileName(file.name || 'attachment.webp');
    const r2Key = `${noteId}/${attachmentId}-${safeName}`;
    const mimeType = file.type || 'application/octet-stream';
    const now = Date.now();

    await c.env.R2_BUCKET.put(r2Key, file.stream(), {
      httpMetadata: {
        contentType: mimeType,
      },
      customMetadata: {
        noteId,
        attachmentId,
        originalName: safeName,
      },
    });

    try {
      await c.env.DB.prepare(
        `INSERT INTO attachments (id, note_id, file_name, mime_type, size_bytes, r2_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(attachmentId, noteId, safeName, mimeType, file.size, r2Key, now)
        .run();
    } catch (err) {
      // Roll back orphaned R2 object if metadata insert fails
      try {
        await c.env.R2_BUCKET.delete(r2Key);
      } catch (cleanupErr) {
        console.error('[MyNotes API] Failed to clean up orphaned R2 object:', r2Key, cleanupErr);
      }
      throw err;
    }

    const record: AttachmentRecord = {
      id: attachmentId,
      note_id: noteId,
      file_name: safeName,
      mime_type: mimeType,
      size_bytes: file.size,
      r2_key: r2Key,
      created_at: now,
    };

    return c.json(
      {
        ...record,
        url: `/api/attachments/${encodeURIComponent(r2Key)}`,
      },
      201,
    );
  });

  // 11. GET /api/attachments/:key{.+} — Stream private file from R2
  app.get('/api/attachments/:key{.+}', async (c) => {
    const rawKey = c.req.param('key');
    let key: string;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      return c.json({ error: 'bad_request', message: 'Malformed attachment key encoding' }, 400);
    }

    if (!key || key.includes('..') || key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
      return c.json({ error: 'bad_request', message: 'Invalid attachment key' }, 400);
    }

    const object = await c.env.R2_BUCKET.get(key);
    if (!object) {
      return c.json({ error: 'not_found', message: 'Attachment not found' }, 404);
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    headers.set('Cache-Control', 'private, max-age=31536000, immutable');
    headers.set('X-Content-Type-Options', 'nosniff');

    const rawContentType = headers.get('content-type') || 'application/octet-stream';
    const normalizedType = rawContentType.split(';')[0].trim().toLowerCase();
    if (!INLINE_SAFE_IMAGE_TYPES.has(normalizedType)) {
      // Force download + sandbox CSP for SVGs, HTML, PDFs, and arbitrary files to prevent same-origin Stored XSS
      headers.set('Content-Disposition', 'attachment');
      headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    }

    return new Response(object.body, { headers });
  });

  // 12. GET /api/export/batch?cursor={seq}&limit=50 — Paginated Export for .zip Backup
  app.get('/api/export/batch', async (c) => {
    const cursorRaw = Number(c.req.query('cursor') ?? '0');
    const limitRaw = Number(c.req.query('limit') ?? '50');
    const cursor = Number.isFinite(cursorRaw) && cursorRaw >= 0 ? Math.floor(cursorRaw) : 0;
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 100) : 50;

    const [notesRes, foldersRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        `SELECT id, folder_id, title, content_md, tags, is_pinned, sync_seq, created_at, updated_at
         FROM notes
         WHERE deleted_at IS NULL AND sync_seq > ?
         ORDER BY sync_seq ASC
         LIMIT ?`,
      ).bind(cursor, limit + 1),
      cursor === 0
        ? c.env.DB.prepare(
            `SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at
             FROM folders
             WHERE deleted_at IS NULL
             ORDER BY sort_order ASC, name ASC`,
          )
        : c.env.DB.prepare('SELECT id FROM folders WHERE 1 = 0'),
    ]);

    const rawNotes = (notesRes.results ?? []) as unknown as Array<{
      id: string;
      folder_id: string | null;
      title: string;
      content_md: string;
      tags: string;
      is_pinned: number;
      sync_seq: number;
      created_at: number;
      updated_at: number;
    }>;

    const hasMore = rawNotes.length > limit;
    const pageRows = hasMore ? rawNotes.slice(0, limit) : rawNotes;

    const notes: ExportBatchNote[] = pageRows.map((row) => ({
      id: row.id,
      folder_id: row.folder_id,
      title: row.title,
      content_md: row.content_md,
      tags: parseTags(row.tags),
      is_pinned: Boolean(row.is_pinned),
      sync_seq: row.sync_seq,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));

    const folders =
      cursor === 0
        ? ((foldersRes.results ?? []) as unknown as RawFolderRow[]).map(mapFolderRow)
        : [];

    const nextCursor = notes.length > 0 ? notes[notes.length - 1].sync_seq : cursor;

    return c.json({
      notes,
      folders,
      next_cursor: nextCursor,
      has_more: hasMore,
    });
  });

  // Explicit JSON 404 for unmatched /api/* routes so clients never receive SPA HTML
  app.all('/api/*', (c) => c.json({ error: 'not_found', message: 'API route not found' }, 404));

  // Fallback for non-API requests: serve Static Assets (SPA) with mutable headers
  app.all('*', async (c) => {
    if (c.env.ASSETS) {
      const assetRes = await c.env.ASSETS.fetch(c.req.raw);
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers: new Headers(assetRes.headers),
      });
    }
    return c.text('Not Found', 404);
  });

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      runWeeklyGarbageCollection(env, controller.scheduledTime || Date.now())
        .then((summary) => {
          console.log('[MyNotes Cron GC] Completed:', JSON.stringify(summary));
        })
        .catch((err) => {
          console.error('[MyNotes Cron GC] Failed:', err);
        }),
    );
  },
};
