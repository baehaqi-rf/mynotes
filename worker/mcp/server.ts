import type { Context } from 'hono';
import {
  applyTemplateVariables,
  buildPromptSlug,
  extractTemplateVariables,
  getFrontmatterProperty,
  splitFrontmatter,
} from '../../shared/frontmatter';
import {
  buildNoteExcerpt,
  classifyParaCategory,
  formatWibDate,
  formatWibTime,
  insertIntoDailyNoteSection,
} from '../../shared/wikilinks';
import type { AuthVariables, Env } from '../types';
import { sanitizeFts5Query } from '../utils/ftsSanitizer';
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
  syncNoteLinksForNote,
} from '../utils/noteLinks';
import { MAX_REVISIONS_PER_NOTE, shouldCreateRevision } from '../utils/revisions';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_JSON_RPC_BATCH_SIZE = 20;
const BASE64_IMAGE_REGEX =
  /data:image\/[a-z0-9.+-]+(?:;[^;,]+)*;base64,[A-Za-z0-9+/=]{100,}/i;
const MUTATING_MCP_TOOLS = new Set([
  'create_note',
  'update_note',
  'append_to_note',
  'delete_note',
  'restore_note',
  'create_folder',
  'update_folder',
  'delete_folder',
  'append_daily_note',
]);

class McpUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpUserError';
  }
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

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

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeTagsInput(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of tags) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().replace(/^#/, '').slice(0, 48);
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      seen.add(trimmed.toLowerCase());
      out.push(trimmed);
    }
  }
  return out.slice(0, 20);
}

function buildFolderPathMap(folders: RawFolderRow[]): Map<string, string> {
  const byId = new Map<string, RawFolderRow>();
  for (const f of folders) {
    if (f.deleted_at === null) byId.set(f.id, f);
  }
  const cache = new Map<string, string>();
  const resolve = (id: string, seen = new Set<string>()): string => {
    if (cache.has(id)) return cache.get(id)!;
    const row = byId.get(id);
    if (!row || seen.has(id)) return '';
    seen.add(id);
    const parentPath = row.parent_id ? resolve(row.parent_id, seen) : '';
    const full = parentPath ? `${parentPath} / ${row.name}` : row.name;
    cache.set(id, full);
    return full;
  };
  for (const id of byId.keys()) {
    resolve(id);
  }
  return cache;
}

function collectDescendantFolderIds(folders: RawFolderRow[], rootId: string): Set<string> {
  const result = new Set<string>([rootId]);
  const childrenMap = new Map<string, string[]>();
  for (const f of folders) {
    if (f.deleted_at !== null || !f.parent_id) continue;
    const list = childrenMap.get(f.parent_id);
    if (list) list.push(f.id);
    else childrenMap.set(f.parent_id, [f.id]);
  }
  const queue = [rootId];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const childId of childrenMap.get(curr) ?? []) {
      if (!result.has(childId)) {
        result.add(childId);
        queue.push(childId);
      }
    }
  }
  return result;
}

async function resolveValidFolderId(
  db: D1Database,
  folderId: string | null | undefined,
  folderName?: string,
): Promise<string | null> {
  if (folderId && folderId.trim()) {
    const row = await db
      .prepare('SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL')
      .bind(folderId.trim())
      .first<{ id: string }>();
    return row ? row.id : null;
  }
  if (folderName && folderName.trim()) {
    const row = await db
      .prepare('SELECT id FROM folders WHERE lower(name) = lower(?) AND deleted_at IS NULL LIMIT 1')
      .bind(folderName.trim())
      .first<{ id: string }>();
    return row ? row.id : null;
  }
  return null;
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

export const MCP_TOOLS = [
  {
    name: 'list_notes',
    description:
      'List notes in MyNotes with optional filters by folder, tag, pinned status, or trash. Returns metadata and short excerpts.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        folder_id: {
          type: 'string',
          description: 'Filter notes inside this folder ID (pass "root" for notes with no folder)',
        },
        include_subfolders: {
          type: 'boolean',
          description: 'When folder_id is set, also include notes in nested subfolders (default true)',
        },
        tag: {
          type: 'string',
          description: 'Filter notes having this tag (case-insensitive, e.g. "skill" or "prompt")',
        },
        pinned_only: {
          type: 'boolean',
          description: 'Only return pinned notes',
        },
        include_trash: {
          type: 'boolean',
          description: 'Include soft-deleted notes in Trash (default false)',
        },
        limit: {
          type: 'number',
          description: 'Max notes to return (1-200, default 50)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_note',
    description:
      'Get the full Markdown content, metadata, folder path, version, and attachments of a single note by its ID.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'UUID of the note to read' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_notes',
    description:
      'Full-text search across note titles, Markdown content, code blocks, and tags using SQLite FTS5. Safe for code symbols like C++, foo-bar, or URLs.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search query string' },
        limit: { type: 'number', description: 'Max search results (1-50, default 25)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_note',
    description:
      'Create a new Markdown note in Osmium. Automatically syncs to the web UI via monotonic sync_seq. Inline base64 images are forbidden. When saving reusable AI instructions/SKILL.md or prompt templates, tag them "skill" or "prompt" (and optionally place in a "Skills" or "Prompts" folder) and use optional YAML frontmatter (name, description, tags) plus {{var_name}} placeholders so they are exposed via MCP prompts/list & prompts/get.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'Note title (max 300 chars)' },
        content_md: {
          type: 'string',
          description:
            'Markdown body of the note (headings, lists, checklists, tables, Mermaid fenced code blocks, [[Wikilinks]]). Optional leading YAML frontmatter (`---` with name, description, tags) is preserved verbatim as Osmium Properties. Use `{{var_name}}` placeholders in skill/prompt notes to expose MCP prompt arguments.',
        },
        folder_id: {
          type: ['string', 'null'],
          description: 'Optional target folder ID (null for root)',
        },
        folder_name: {
          type: 'string',
          description:
            'Optional existing folder name to place the note into if folder_id is not supplied (e.g. "Skills", "Prompts", "1 - Projects", "2 - Areas", "3 - Resources").',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of tags (without leading #). Include "skill" for AI SKILL.md/instructions or "prompt" for reusable prompt templates so MCP prompts/list exposes them automatically.',
        },
        is_pinned: {
          type: 'boolean',
          description: 'Whether to pin this note (default false)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_note',
    description:
      'Update an existing note (title, Markdown content, folder, tags, or pinned state). Only fields provided are changed. Pass expected_version for optimistic locking. Preserve any leading YAML frontmatter (Properties) when editing SKILL.md or prompt notes, and keep "skill"/"prompt" tags for notes exposed via MCP prompts.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'UUID of the note to update' },
        title: { type: 'string', description: 'New note title' },
        content_md: {
          type: 'string',
          description:
            'Replacement full Markdown body (resets rich JSON mirror so web UI renders updated Markdown). Preserve leading YAML frontmatter (`--- ... ---`) if the note has Properties; `{{var_name}}` placeholders in skill/prompt notes become MCP prompt arguments.',
        },
        folder_id: {
          type: ['string', 'null'],
          description: 'New folder ID, or null to move to root (No Folder)',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Replacement tag list (without leading #). Keep or add "skill" for AI SKILL.md notes or "prompt" for reusable prompt templates.',
        },
        is_pinned: { type: 'boolean', description: 'Pin or unpin the note' },
        expected_version: {
          type: 'number',
          description: 'Optional optimistic concurrency version check; fails if server version differs',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'append_to_note',
    description:
      'Append Markdown text to the end of an existing note without rewriting the entire note. Ideal for adding logs, meeting notes, or checklist items.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['note_id', 'markdown'],
      properties: {
        note_id: { type: 'string', description: 'UUID of the note to append to' },
        markdown: { type: 'string', description: 'Markdown snippet to append to the end of the note' },
        separator: {
          type: 'string',
          description: 'Separator inserted between existing content and appended markdown (default "\\n\\n")',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'delete_note',
    description:
      'Move a note to Trash (soft delete, recoverable for 90 days) or permanently delete it when permanent=true.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'UUID of the note to delete' },
        permanent: {
          type: 'boolean',
          description: 'If true, permanently deletes note and its R2 attachments (irreversible). Default false (Trash).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'restore_note',
    description: 'Restore a soft-deleted note from Trash back to active notes.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'UUID of the trashed note to restore' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_note_revisions',
    description: 'List up to 10 historical revision snapshots of a note.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'UUID of the note' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_folders',
    description: 'List all active folders with their hierarchy paths and direct/recursive note counts.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'create_folder',
    description: 'Create a new folder at root or inside a parent folder.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Folder name (max 120 chars)' },
        parent_id: {
          type: ['string', 'null'],
          description: 'Optional parent folder ID for creating a subfolder',
        },
        sort_order: { type: 'number', description: 'Optional sort order integer' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_folder',
    description: 'Rename a folder or move it to another parent folder (with cycle protection).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['folder_id'],
      properties: {
        folder_id: { type: 'string', description: 'UUID of the folder to update' },
        name: { type: 'string', description: 'New folder name' },
        parent_id: {
          type: ['string', 'null'],
          description: 'New parent folder ID, or null to move to root',
        },
        sort_order: { type: 'number', description: 'Optional sort order integer' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'delete_folder',
    description:
      'Soft-delete a folder. Direct subfolders are moved up to the deleted folder parent, and notes inside are safely moved to root (not deleted).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['folder_id'],
      properties: {
        folder_id: { type: 'string', description: 'UUID of the folder to delete' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_daily_note',
    description:
      'Open or auto-create a Daily Note (YYYY-MM-DD in Asia/Jakarta WIB timezone) inside the "Daily Notes" folder using the PARA daily template.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'Optional YYYY-MM-DD date string. Defaults to today in WIB (Asia/Jakarta).',
        },
        auto_create: {
          type: 'boolean',
          description: 'If true (default), creates the daily note with the PARA template if it does not exist yet.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'append_daily_note',
    description:
      'Idempotently append a timestamped WIB entry (e.g. "- **21:15** ...") into today\'s (or a specified date\'s) Daily Note under a PARA section. Automatically creates the Daily Note if missing. Supports [[Wikilinks]] to connect related notes.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      required: ['entry'],
      properties: {
        entry: {
          type: 'string',
          description:
            'Markdown text to log in the Daily Note. You may include [[Note Title]] wikilinks to link relevant project or topic notes.',
        },
        section: {
          type: 'string',
          description:
            'Target section heading (e.g. "Fokus Hari Ini", "Log Proyek & Tugas", "Inbox / Ide Cepat", "Refleksi Singkat"). Defaults to "Inbox / Ide Cepat".',
        },
        date: {
          type: 'string',
          description: 'Optional YYYY-MM-DD date. Defaults to today in WIB (Asia/Jakarta).',
        },
        include_timestamp: {
          type: 'boolean',
          description: 'Prefix the bullet with current WIB time (HH:MM). Defaults to true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_recent_daily_notes',
    description:
      'Fetch the most recent Daily Notes (default last 7 days) for PARA Weekly Reviews, progress summaries, and trend analysis.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'number',
          description: 'Number of recent daily notes to fetch (1-30, default 7).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_note_links',
    description:
      'Inspect a note\'s Second Brain connections: incoming Backlinks (notes linking to it), Outgoing [[wikilinks]] (resolved and ghost), and Unlinked Mentions.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      required: ['note_id'],
      properties: {
        note_id: { type: 'string', description: 'UUID of the note to inspect' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_knowledge_graph',
    description:
      'Retrieve the Second Brain Knowledge Graph (nodes with PARA category, excerpts, link counts, wikilink edges, ghost links, and stats). Pass focus_note_id + depth to traverse a local N-hop neighborhood around a project or topic.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        focus_note_id: {
          type: 'string',
          description: 'Optional note UUID to return only its local N-hop neighborhood',
        },
        depth: {
          type: 'number',
          description: 'Neighborhood hop depth when focus_note_id is provided (1-3, default 1)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'find_orphan_notes',
    description:
      'Find active notes that have zero incoming and zero outgoing [[wikilinks]] so you can suggest links or organize them into PARA folders.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum orphan notes to return (default 30)' },
      },
      additionalProperties: false,
    },
  },
] as const;

interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function toolOk(data: unknown): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function toolError(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

async function callMcpTool(
  env: Env,
  name: string,
  args: Record<string, unknown>,
  mcpScopes?: string[],
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const db = env.DB;

  if (Array.isArray(mcpScopes)) {
    const requiresWrite =
      MUTATING_MCP_TOOLS.has(name) ||
      (name === 'get_daily_note' && args.auto_create !== false);
    if (requiresWrite && !mcpScopes.includes('notes:write')) {
      return toolError('Insufficient scope: notes:write required');
    }
    if (!requiresWrite && !mcpScopes.includes('notes:read')) {
      return toolError('Insufficient scope: notes:read required');
    }
  }

  switch (name) {
    case 'list_notes': {
      const includeTrash = Boolean(args.include_trash);
      const pinnedOnly = Boolean(args.pinned_only);
      const folderIdArg = typeof args.folder_id === 'string' ? args.folder_id.trim() : '';
      const includeSubfolders = args.include_subfolders !== false;
      const tagArg = typeof args.tag === 'string' ? args.tag.trim().replace(/^#/, '').toLowerCase() : '';
      const limitRaw = typeof args.limit === 'number' ? args.limit : 50;
      const limit = Math.min(Math.max(Math.floor(limitRaw), 1), 200);

      const [foldersRes, notesRes] = await db.batch([
        db.prepare(
          'SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL',
        ),
        db.prepare(
          `SELECT id, folder_id, title, SUBSTR(content_md, 1, 600) AS content_md, tags, is_pinned, version, sync_seq, created_at, updated_at, deleted_at
           FROM notes
           ${includeTrash ? '' : 'WHERE deleted_at IS NULL'}
           ORDER BY (deleted_at IS NOT NULL) ASC, is_pinned DESC, updated_at DESC`,
        ),
      ]);

      const folders = (foldersRes.results ?? []) as unknown as RawFolderRow[];
      const folderPaths = buildFolderPathMap(folders);
      const allNotes = (notesRes.results ?? []) as unknown as RawNoteRow[];

      const allowedFolderIds =
        folderIdArg && folderIdArg !== 'root'
          ? includeSubfolders
            ? collectDescendantFolderIds(folders, folderIdArg)
            : new Set([folderIdArg])
          : null;

      const filtered = allNotes
        .filter((n) => {
          if (pinnedOnly && !n.is_pinned) return false;
          if (folderIdArg === 'root' && n.folder_id !== null) return false;
          if (allowedFolderIds && (!n.folder_id || !allowedFolderIds.has(n.folder_id))) {
            return false;
          }
          if (tagArg) {
            const noteTags = parseTags(n.tags);
            if (!noteTags.some((t) => t.toLowerCase() === tagArg)) return false;
          }
          return true;
        })
        .slice(0, limit)
        .map((n) => ({
          id: n.id,
          title: n.title,
          folder_id: n.folder_id,
          folder_path: n.folder_id ? folderPaths.get(n.folder_id) ?? null : null,
          tags: parseTags(n.tags),
          is_pinned: Boolean(n.is_pinned),
          version: n.version,
          created_at: n.created_at,
          updated_at: n.updated_at,
          deleted_at: n.deleted_at ?? null,
          excerpt: (n.content_md || '').slice(0, 180),
        }));

      return toolOk({ count: filtered.length, notes: filtered });
    }

    case 'get_note': {
      const noteId = typeof args.note_id === 'string' ? args.note_id.trim() : '';
      if (!noteId) return toolError('note_id is required');

      const [noteRes, attachmentsRes, foldersRes] = await db.batch([
        db.prepare('SELECT * FROM notes WHERE id = ?').bind(noteId),
        db
          .prepare(
            'SELECT id, file_name, mime_type, size_bytes, r2_key, created_at FROM attachments WHERE note_id = ? ORDER BY created_at DESC',
          )
          .bind(noteId),
        db.prepare(
          'SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL',
        ),
      ]);

      const raw = noteRes.results?.[0] as unknown as RawNoteRow | undefined;
      if (!raw) return toolError(`Note not found: ${noteId}`);

      const folderPaths = buildFolderPathMap(
        (foldersRes.results ?? []) as unknown as RawFolderRow[],
      );

      return toolOk({
        id: raw.id,
        title: raw.title,
        folder_id: raw.folder_id,
        folder_path: raw.folder_id ? folderPaths.get(raw.folder_id) ?? null : null,
        tags: parseTags(raw.tags),
        is_pinned: Boolean(raw.is_pinned),
        version: raw.version,
        sync_seq: raw.sync_seq,
        created_at: raw.created_at,
        updated_at: raw.updated_at,
        deleted_at: raw.deleted_at ?? null,
        content_md: raw.content_md,
        attachments: attachmentsRes.results ?? [],
      });
    }

    case 'search_notes': {
      const rawQuery = typeof args.query === 'string' ? args.query : '';
      const ftsQuery = sanitizeFts5Query(rawQuery);
      if (!ftsQuery) {
        return toolOk({ query: rawQuery, count: 0, results: [] });
      }
      const limitRaw = typeof args.limit === 'number' ? args.limit : 25;
      const limit = Math.min(Math.max(Math.floor(limitRaw), 1), 50);

      const rows = await db
        .prepare(
          `SELECT
             notes_fts.note_id AS note_id,
             notes.title AS title,
             snippet(notes_fts, 2, '**', '**', '…', 24) AS snippet,
             notes.tags AS tags,
             notes.folder_id AS folder_id,
             notes.updated_at AS updated_at
           FROM notes_fts
           INNER JOIN notes ON notes.id = notes_fts.note_id
           WHERE notes_fts MATCH ?
             AND notes.deleted_at IS NULL
           ORDER BY bm25(notes_fts, 0.0, 10.0, 2.0, 5.0)
           LIMIT ?`,
        )
        .bind(ftsQuery, limit)
        .all<{
          note_id: string;
          title: string;
          snippet: string;
          tags: string;
          folder_id: string | null;
          updated_at: number;
        }>();

      const results = (rows.results ?? []).map((r) => ({
        note_id: r.note_id,
        title: r.title,
        snippet: r.snippet || '',
        tags: parseTags(r.tags),
        folder_id: r.folder_id,
        updated_at: r.updated_at,
      }));

      return toolOk({ query: rawQuery, count: results.length, results });
    }

    case 'create_note': {
      const rawTitle = typeof args.title === 'string' ? args.title : '';
      const title = rawTitle.trim().slice(0, 300) || 'Untitled';
      const contentMd = typeof args.content_md === 'string' ? args.content_md : '';
      if (BASE64_IMAGE_REGEX.test(contentMd)) {
        return toolError(
          'Inline base64 images are prohibited to protect D1 row limits. Use external URLs or upload attachments via /api/attachments.',
        );
      }

      const explicitFolderId =
        typeof args.folder_id === 'string' && args.folder_id.trim()
          ? args.folder_id.trim()
          : null;
      const explicitFolderName =
        !explicitFolderId && typeof args.folder_name === 'string' && args.folder_name.trim()
          ? args.folder_name.trim()
          : undefined;

      const folderId = await resolveValidFolderId(db, explicitFolderId, explicitFolderName);
      if (explicitFolderId && !folderId) {
        return toolError(`Folder not found: ${explicitFolderId}`);
      }
      if (explicitFolderName && !folderId) {
        return toolError(`Folder not found: ${explicitFolderName}`);
      }

      const tags = normalizeTagsInput(args.tags);
      const tagsJson = JSON.stringify(tags);
      const isPinned = args.is_pinned ? 1 : 0;
      const now = Date.now();
      const id = crypto.randomUUID();
      const initialRevisionId = crypto.randomUUID();

      // Store content_json as '{}' so NoteEditor automatically parses content_md into rich Tiptap nodes
      const [, , , insertedRes] = await db.batch([
        db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        db
          .prepare(
            `INSERT INTO notes (
               id, folder_id, title, content_json, content_md, tags, is_pinned,
               version, sync_seq, created_at, updated_at, deleted_at
             ) VALUES (
               ?, ?, ?, '{}', ?, ?, ?,
               1, (SELECT current_seq FROM sync_counter WHERE id = 1), ?, ?, NULL
             )`,
          )
          .bind(id, folderId, title, contentMd, tagsJson, isPinned, now, now),
        db
          .prepare(
            `INSERT INTO note_revisions (id, note_id, title, content_json, content_md, version, created_at)
             VALUES (?, ?, ?, '{}', ?, 1, ?)`,
          )
          .bind(initialRevisionId, id, title, contentMd, now),
        db.prepare('SELECT * FROM notes WHERE id = ?').bind(id),
      ]);

      const created = insertedRes.results?.[0] as unknown as RawNoteRow;
      if (created) {
        await syncNoteLinksForNote(
          db,
          created.id,
          created.title,
          created.content_md,
          created.folder_id,
        );
      }
      return toolOk({
        created: true,
        note: {
          id: created.id,
          title: created.title,
          folder_id: created.folder_id,
          tags: parseTags(created.tags),
          is_pinned: Boolean(created.is_pinned),
          version: created.version,
          sync_seq: created.sync_seq,
          created_at: created.created_at,
          updated_at: created.updated_at,
        },
      });
    }

    case 'update_note': {
      const noteId = typeof args.note_id === 'string' ? args.note_id.trim() : '';
      if (!noteId) return toolError('note_id is required');

      const existing = await db
        .prepare('SELECT * FROM notes WHERE id = ?')
        .bind(noteId)
        .first<RawNoteRow>();
      if (!existing) return toolError(`Note not found: ${noteId}`);

      const enforceVersion = typeof args.expected_version === 'number';
      if (enforceVersion && args.expected_version !== existing.version) {
        return toolError(
          `Version conflict: expected v${args.expected_version}, but server is at v${existing.version}. Read the latest note with get_note first.`,
        );
      }

      const contentMdProvided = typeof args.content_md === 'string';
      const nextContentMd = contentMdProvided ? (args.content_md as string) : existing.content_md;
      if (BASE64_IMAGE_REGEX.test(nextContentMd)) {
        return toolError('Inline base64 images are prohibited to protect D1 row limits.');
      }

      // Reset content_json to '{}' ONLY when content_md actually changed so web UI renders fresh Markdown;
      // preserve existing rich content_json (e.g. DataGrid) on metadata-only or no-op content_md edits.
      const contentMdChanged = contentMdProvided && nextContentMd !== existing.content_md;
      const nextContentJson = contentMdChanged ? '{}' : existing.content_json;
      const nextTitle =
        typeof args.title === 'string'
          ? args.title.trim().slice(0, 300) || 'Untitled'
          : existing.title;

      let nextFolderId = existing.folder_id;
      if (args.folder_id !== undefined) {
        if (args.folder_id === null) {
          nextFolderId = null;
        } else if (typeof args.folder_id === 'string' && args.folder_id.trim()) {
          const resolved = await resolveValidFolderId(db, args.folder_id.trim());
          if (!resolved) {
            return toolError(`Folder not found: ${args.folder_id.trim()}`);
          }
          nextFolderId = resolved;
        } else {
          nextFolderId = null;
        }
      }

      const nextTagsJson =
        args.tags !== undefined ? JSON.stringify(normalizeTagsInput(args.tags)) : existing.tags;
      const nextIsPinned =
        typeof args.is_pinned === 'boolean' ? (args.is_pinned ? 1 : 0) : existing.is_pinned;

      const now = Date.now();
      const nextVersion = existing.version + 1;

      const updateSql = enforceVersion
        ? `UPDATE notes
           SET folder_id = ?, title = ?, content_json = ?, content_md = ?, tags = ?,
               is_pinned = ?, version = ?,
               sync_seq = (SELECT current_seq + 1 FROM sync_counter WHERE id = 1),
               updated_at = ?
           WHERE id = ? AND version = ?`
        : `UPDATE notes
           SET folder_id = ?, title = ?, content_json = ?, content_md = ?, tags = ?,
               is_pinned = ?, version = ?,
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
        now,
        noteId,
      ];
      if (enforceVersion) {
        updateBind.push(args.expected_version);
      }

      const [updateRes, , fetchRes] = await db.batch([
        db.prepare(updateSql).bind(...updateBind),
        db.prepare(
          'UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1 AND changes() = 1',
        ),
        db.prepare('SELECT * FROM notes WHERE id = ?').bind(noteId),
      ]);

      const changedRows = updateRes.meta?.changes ?? 0;
      const updated = fetchRes.results?.[0] as unknown as RawNoteRow | undefined;

      if (changedRows !== 1) {
        if (!updated) return toolError(`Note not found: ${noteId}`);
        return toolError(
          `Version conflict: expected v${args.expected_version}, but server is at v${updated.version}. Read the latest note with get_note first.`,
        );
      }

      // Create revision snapshots ONLY after the conditional UPDATE succeeds
      const lastRevision = await db
        .prepare(
          `SELECT title, content_md, created_at
           FROM note_revisions
           WHERE note_id = ?
           ORDER BY created_at DESC, version DESC, id DESC
           LIMIT 1`,
        )
        .bind(noteId)
        .first<{ title: string; content_md: string; created_at: number }>();

      const needsPreEditSafetySnapshot =
        contentMdChanged && (!lastRevision || lastRevision.content_md !== existing.content_md);

      const preTimestamp = Math.max(now - 1, (lastRevision?.created_at ?? 0) + 1);
      const postTimestamp = Math.max(now, preTimestamp + 1);

      const effectiveLatestRevision = needsPreEditSafetySnapshot
        ? { title: existing.title, content_md: existing.content_md, created_at: preTimestamp }
        : lastRevision;
      const createSnapshot = shouldCreateRevision(
        effectiveLatestRevision,
        nextContentMd,
        nextTitle,
        postTimestamp,
      );

      if (needsPreEditSafetySnapshot || createSnapshot) {
        const revStatements: D1PreparedStatement[] = [];
        if (needsPreEditSafetySnapshot) {
          revStatements.push(
            db
              .prepare(
                `INSERT INTO note_revisions (id, note_id, title, content_json, content_md, version, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              )
              .bind(
                crypto.randomUUID(),
                noteId,
                existing.title,
                existing.content_json,
                existing.content_md,
                existing.version,
                preTimestamp,
              ),
          );
        }
        if (createSnapshot) {
          revStatements.push(
            db
              .prepare(
                `INSERT INTO note_revisions (id, note_id, title, content_json, content_md, version, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              )
              .bind(
                crypto.randomUUID(),
                noteId,
                nextTitle,
                nextContentJson,
                nextContentMd,
                nextVersion,
                postTimestamp,
              ),
          );
        }
        revStatements.push(
          db
            .prepare(
              `DELETE FROM note_revisions
               WHERE note_id = ?
                 AND id NOT IN (
                   SELECT id FROM note_revisions
                   WHERE note_id = ?
                   ORDER BY created_at DESC, version DESC, id DESC
                   LIMIT ?
                 )`,
            )
            .bind(noteId, noteId, MAX_REVISIONS_PER_NOTE),
        );
        await db.batch(revStatements);
      }

      const finalNote = updated ?? existing;
      let updatedReferencingNotes = 0;
      if (finalNote.deleted_at === null) {
        await syncNoteLinksForNote(
          db,
          finalNote.id,
          finalNote.title,
          finalNote.content_md,
          finalNote.folder_id,
        );
        if (existing.title.trim().toLowerCase() !== finalNote.title.trim().toLowerCase()) {
          const oldFolderPath = await getFolderPathById(db, existing.folder_id);
          updatedReferencingNotes = await propagateNoteRenameLinks(
            db,
            finalNote.id,
            existing.title,
            finalNote.title,
            oldFolderPath,
          );
        }
      } else {
        await clearNoteLinksForNote(db, finalNote.id);
      }

      return toolOk({
        updated: true,
        updated_referencing_notes: updatedReferencingNotes,
        note: {
          id: finalNote.id,
          title: finalNote.title,
          folder_id: finalNote.folder_id,
          tags: parseTags(finalNote.tags),
          is_pinned: Boolean(finalNote.is_pinned),
          version: finalNote.version,
          sync_seq: finalNote.sync_seq,
          updated_at: finalNote.updated_at,
        },
      });
    }

    case 'append_to_note': {
      const noteId = typeof args.note_id === 'string' ? args.note_id.trim() : '';
      const markdown = typeof args.markdown === 'string' ? args.markdown : '';
      const separator = typeof args.separator === 'string' ? args.separator : '\n\n';
      if (!noteId) return toolError('note_id is required');
      if (!markdown.trim()) return toolError('markdown is required and cannot be empty');
      if (BASE64_IMAGE_REGEX.test(markdown)) {
        return toolError('Inline base64 images are prohibited to protect D1 row limits.');
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        const existing = await db
          .prepare('SELECT * FROM notes WHERE id = ?')
          .bind(noteId)
          .first<RawNoteRow>();
        if (!existing) return toolError(`Note not found: ${noteId}`);

        const combinedMd =
          existing.content_md.trim().length > 0
            ? `${existing.content_md.trimEnd()}${separator}${markdown}`
            : markdown;

        const updateRes = await callMcpTool(
          env,
          'update_note',
          {
            note_id: noteId,
            content_md: combinedMd,
            expected_version: existing.version,
          },
          mcpScopes,
        );
        if (!updateRes.isError) return updateRes;
        if (!updateRes.content[0]?.text.includes('Version conflict') || attempt === 2) {
          return updateRes;
        }
      }
      return toolError('Failed to append due to concurrent edits. Please retry.');
    }

    case 'delete_note': {
      const noteId = typeof args.note_id === 'string' ? args.note_id.trim() : '';
      const permanent = Boolean(args.permanent);
      if (!noteId) return toolError('note_id is required');

      const existing = await db
        .prepare('SELECT * FROM notes WHERE id = ?')
        .bind(noteId)
        .first<RawNoteRow>();
      if (!existing) return toolError(`Note not found: ${noteId}`);

      if (permanent) {
        const attRows = await db
          .prepare('SELECT r2_key FROM attachments WHERE note_id = ?')
          .bind(noteId)
          .all<{ r2_key: string }>();
        const candidateKeys = (attRows.results ?? []).map((r) => r.r2_key);

        await clearNoteLinksForNote(db, noteId);
        await db.prepare('DELETE FROM notes WHERE id = ?').bind(noteId).run();

        const unreferencedKeys: string[] = [];
        for (const key of candidateKeys) {
          const encoded = encodeURIComponent(key);
          const [noteRef, revRef] = await db.batch([
            db
              .prepare(
                'SELECT id FROM notes WHERE instr(content_md, ?) > 0 OR instr(content_md, ?) > 0 OR instr(content_json, ?) > 0 OR instr(content_json, ?) > 0 LIMIT 1',
              )
              .bind(key, encoded, key, encoded),
            db
              .prepare(
                'SELECT id FROM note_revisions WHERE instr(content_md, ?) > 0 OR instr(content_md, ?) > 0 OR instr(content_json, ?) > 0 OR instr(content_json, ?) > 0 LIMIT 1',
              )
              .bind(key, encoded, key, encoded),
          ]);
          if ((noteRef.results?.length ?? 0) === 0 && (revRef.results?.length ?? 0) === 0) {
            unreferencedKeys.push(key);
          }
        }
        for (let i = 0; i < unreferencedKeys.length; i += 1000) {
          await env.R2_BUCKET.delete(unreferencedKeys.slice(i, i + 1000));
        }
        return toolOk({ deleted: true, permanent: true, note_id: noteId });
      }

      const now = Date.now();
      const [, , updatedRes] = await db.batch([
        db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        db
          .prepare(
            `UPDATE notes
             SET deleted_at = ?, updated_at = ?,
                 sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
             WHERE id = ?`,
          )
          .bind(now, now, noteId),
        db.prepare('SELECT * FROM notes WHERE id = ?').bind(noteId),
      ]);

      await clearNoteLinksForNote(db, noteId);
      const updated = updatedRes.results?.[0] as unknown as RawNoteRow;
      return toolOk({
        deleted: true,
        permanent: false,
        note_id: updated.id,
        deleted_at: updated.deleted_at,
        sync_seq: updated.sync_seq,
      });
    }

    case 'restore_note': {
      const noteId = typeof args.note_id === 'string' ? args.note_id.trim() : '';
      if (!noteId) return toolError('note_id is required');

      const existing = await db
        .prepare('SELECT * FROM notes WHERE id = ?')
        .bind(noteId)
        .first<RawNoteRow>();
      if (!existing) return toolError(`Note not found: ${noteId}`);

      const safeFolderId = await resolveValidFolderId(db, existing.folder_id);
      const now = Date.now();
      const [, , updatedRes] = await db.batch([
        db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        db
          .prepare(
            `UPDATE notes
             SET deleted_at = NULL, folder_id = ?, updated_at = ?,
                 sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
             WHERE id = ?`,
          )
          .bind(safeFolderId, now, noteId),
        db.prepare('SELECT * FROM notes WHERE id = ?').bind(noteId),
      ]);

      const updated = updatedRes.results?.[0] as unknown as RawNoteRow;
      if (updated) {
        await syncNoteLinksForNote(
          db,
          updated.id,
          updated.title,
          updated.content_md,
          updated.folder_id,
        );
      }
      return toolOk({
        restored: true,
        note_id: updated.id,
        title: updated.title,
        folder_id: updated.folder_id,
        sync_seq: updated.sync_seq,
      });
    }

    case 'get_note_revisions': {
      const noteId = typeof args.note_id === 'string' ? args.note_id.trim() : '';
      if (!noteId) return toolError('note_id is required');

      const res = await db
        .prepare(
          `SELECT id, note_id, title, content_md, version, created_at
           FROM note_revisions
           WHERE note_id = ?
           ORDER BY created_at DESC, version DESC, id DESC
           LIMIT ?`,
        )
        .bind(noteId, MAX_REVISIONS_PER_NOTE)
        .all();

      return toolOk({ note_id: noteId, revisions: res.results ?? [] });
    }

    case 'list_folders': {
      const [foldersRes, notesRes] = await db.batch([
        db.prepare(
          `SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at
           FROM folders
           WHERE deleted_at IS NULL
           ORDER BY sort_order ASC, name ASC`,
        ),
        db.prepare('SELECT id, folder_id FROM notes WHERE deleted_at IS NULL'),
      ]);

      const folders = (foldersRes.results ?? []) as unknown as RawFolderRow[];
      const activeNotes = (notesRes.results ?? []) as unknown as Array<{
        id: string;
        folder_id: string | null;
      }>;
      const pathMap = buildFolderPathMap(folders);

      // O(F + N) direct and recursive note counts
      const directCounts = new Map<string, number>();
      for (const n of activeNotes) {
        if (n.folder_id) {
          directCounts.set(n.folder_id, (directCounts.get(n.folder_id) ?? 0) + 1);
        }
      }
      const childrenMap = new Map<string, string[]>();
      for (const f of folders) {
        if (!f.parent_id) continue;
        const list = childrenMap.get(f.parent_id);
        if (list) list.push(f.id);
        else childrenMap.set(f.parent_id, [f.id]);
      }
      const totalMemo = new Map<string, number>();
      const computeTotal = (id: string, visiting = new Set<string>()): number => {
        if (totalMemo.has(id)) return totalMemo.get(id)!;
        if (visiting.has(id)) return 0;
        visiting.add(id);
        let total = directCounts.get(id) ?? 0;
        for (const childId of childrenMap.get(id) ?? []) {
          total += computeTotal(childId, visiting);
        }
        totalMemo.set(id, total);
        return total;
      };

      const mapped = folders.map((f) => ({
        id: f.id,
        name: f.name,
        parent_id: f.parent_id,
        path: pathMap.get(f.id) ?? f.name,
        sort_order: f.sort_order,
        direct_note_count: directCounts.get(f.id) ?? 0,
        total_note_count: computeTotal(f.id),
      }));

      return toolOk({ count: mapped.length, folders: mapped });
    }

    case 'create_folder': {
      const rawName = typeof args.name === 'string' ? args.name : '';
      const name = rawName.trim().slice(0, 120);
      if (!name) return toolError('name is required');

      const explicitParentId =
        typeof args.parent_id === 'string' && args.parent_id.trim()
          ? args.parent_id.trim()
          : null;
      const parentId = await resolveValidFolderId(db, explicitParentId);
      if (explicitParentId && !parentId) {
        return toolError(`Parent folder not found: ${explicitParentId}`);
      }

      const sortOrder =
        typeof args.sort_order === 'number' && Number.isFinite(args.sort_order)
          ? args.sort_order
          : 0;
      const now = Date.now();
      const id = crypto.randomUUID();

      let insertedRes: D1Result<Record<string, unknown>>;
      try {
        [, , insertedRes] = await db.batch([
          db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
          db
            .prepare(
              `INSERT INTO folders (id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at)
               VALUES (?, ?, ?, ?, (SELECT current_seq FROM sync_counter WHERE id = 1), ?, ?, NULL)`,
            )
            .bind(id, name, parentId, sortOrder, now, now),
          db.prepare('SELECT * FROM folders WHERE id = ?').bind(id),
        ]);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return toolError(`Folder "${name}" already exists in this parent folder`);
        }
        throw err;
      }

      const created = insertedRes.results?.[0] as unknown as RawFolderRow;
      return toolOk({ created: true, folder: created });
    }

    case 'update_folder': {
      const folderId = typeof args.folder_id === 'string' ? args.folder_id.trim() : '';
      if (!folderId) return toolError('folder_id is required');

      const existing = await db
        .prepare('SELECT * FROM folders WHERE id = ? AND deleted_at IS NULL')
        .bind(folderId)
        .first<RawFolderRow>();
      if (!existing) return toolError(`Folder not found: ${folderId}`);

      const nextName =
        typeof args.name === 'string'
          ? args.name.trim().slice(0, 120) || existing.name
          : existing.name;
      let nextParentId = existing.parent_id;
      if (args.parent_id !== undefined) {
        if (args.parent_id === null) {
          nextParentId = null;
        } else if (typeof args.parent_id === 'string' && args.parent_id.trim()) {
          const explicitParentId = args.parent_id.trim();
          const candidate = await resolveValidFolderId(db, explicitParentId);
          if (!candidate) {
            return toolError(`Parent folder not found: ${explicitParentId}`);
          }
          if (await isDescendantFolder(db, folderId, candidate)) {
            return toolError('Cannot move a folder into itself or one of its descendants');
          }
          nextParentId = candidate;
        } else {
          nextParentId = null;
        }
      }
      const nextSortOrder =
        typeof args.sort_order === 'number' && Number.isFinite(args.sort_order)
          ? args.sort_order
          : existing.sort_order;
      const now = Date.now();

      let updatedRes: D1Result<Record<string, unknown>>;
      try {
        [, , updatedRes] = await db.batch([
          db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
          db
            .prepare(
              `UPDATE folders
               SET name = ?, parent_id = ?, sort_order = ?,
                   sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1),
                   updated_at = ?
               WHERE id = ?`,
            )
            .bind(nextName, nextParentId, nextSortOrder, now, folderId),
          db.prepare('SELECT * FROM folders WHERE id = ?').bind(folderId),
        ]);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return toolError(`Folder "${nextName}" already exists in the target parent folder`);
        }
        throw err;
      }

      const updated = updatedRes.results?.[0] as unknown as RawFolderRow;
      return toolOk({ updated: true, folder: updated });
    }

    case 'delete_folder': {
      const folderId = typeof args.folder_id === 'string' ? args.folder_id.trim() : '';
      if (!folderId) return toolError('folder_id is required');

      const existing = await db
        .prepare('SELECT * FROM folders WHERE id = ? AND deleted_at IS NULL')
        .bind(folderId)
        .first<RawFolderRow>();
      if (!existing) return toolError(`Folder not found: ${folderId}`);

      const now = Date.now();
      const safeTargetParentId = await resolveValidFolderId(db, existing.parent_id);

      const [childFoldersRes, folderNotesRes, targetSiblingsRes] = await db.batch([
        db
          .prepare('SELECT id, name FROM folders WHERE parent_id = ? AND deleted_at IS NULL')
          .bind(folderId),
        db.prepare('SELECT id FROM notes WHERE folder_id = ?').bind(folderId),
        safeTargetParentId === null
          ? db.prepare('SELECT id, name FROM folders WHERE parent_id IS NULL AND deleted_at IS NULL')
          : db
              .prepare('SELECT id, name FROM folders WHERE parent_id = ? AND deleted_at IS NULL')
              .bind(safeTargetParentId),
      ]);
      const childFolders = (childFoldersRes.results ?? []) as Array<{ id: string; name: string }>;
      const affectedNoteIds = ((folderNotesRes.results ?? []) as Array<{ id: string }>).map(
        (r) => r.id,
      );
      const takenSiblingNames = new Set(
        ((targetSiblingsRes.results ?? []) as Array<{ id: string; name: string }>)
          .filter((s) => s.id !== folderId)
          .map((s) => s.name.trim().toLowerCase()),
      );

      const statements: D1PreparedStatement[] = [
        db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        db
          .prepare(
            `UPDATE folders
             SET deleted_at = ?, updated_at = ?,
                 sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
             WHERE id = ?`,
          )
          .bind(now, now, folderId),
      ];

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
        statements.push(
          db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
          db
            .prepare(
              `UPDATE folders
               SET name = ?, parent_id = ?, updated_at = ?,
                   sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
               WHERE id = ?`,
            )
            .bind(nextChildName, safeTargetParentId, now, child.id),
        );
      }

      for (const noteId of affectedNoteIds) {
        statements.push(
          db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
          db
            .prepare(
              `UPDATE notes
               SET folder_id = NULL, updated_at = ?,
                   sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1)
               WHERE id = ?`,
            )
            .bind(now, noteId),
        );
      }

      await executeChunkedBatch(db, statements, DEFAULT_D1_BATCH_CHUNK_SIZE);
      return toolOk({
        deleted: true,
        folder_id: folderId,
        reparented_subfolders: childFolders.length,
        moved_notes_to_root: affectedNoteIds.length,
      });
    }

    case 'get_daily_note': {
      const dateArg = typeof args.date === 'string' ? args.date.trim() : undefined;
      const autoCreate = args.auto_create !== false;
      const res = await findOrCreateDailyNote(db, { dateStr: dateArg, autoCreate });
      if (!res.note) {
        return toolOk({
          exists: false,
          date: res.date,
          folder_id: res.folderId,
          note: null,
        });
      }
      return toolOk({
        exists: true,
        created: res.created,
        date: res.date,
        note: {
          id: res.note.id,
          title: res.note.title,
          folder_id: res.note.folder_id,
          tags: parseTags(res.note.tags),
          content_md: res.note.content_md,
          version: res.note.version,
          updated_at: res.note.updated_at,
        },
      });
    }

    case 'append_daily_note': {
      const entry = typeof args.entry === 'string' ? args.entry.trim() : '';
      if (!entry) return toolError('entry is required and cannot be empty');
      if (BASE64_IMAGE_REGEX.test(entry)) {
        return toolError('Inline base64 images are prohibited to protect D1 row limits.');
      }
      const dateArg = typeof args.date === 'string' ? args.date.trim() : undefined;
      const section = typeof args.section === 'string' ? args.section.trim() : undefined;
      const includeTimestamp = args.include_timestamp !== false;
      const wibTime = includeTimestamp ? formatWibTime() : undefined;

      for (let attempt = 0; attempt < 3; attempt++) {
        const daily = await findOrCreateDailyNote(db, { dateStr: dateArg, autoCreate: true });
        if (!daily.note) {
          return toolError('Failed to locate or create daily note');
        }

        const nextMd = insertIntoDailyNoteSection(daily.note.content_md, entry, section, wibTime);
        const updateRes = await callMcpTool(
          env,
          'update_note',
          {
            note_id: daily.note.id,
            content_md: nextMd,
            expected_version: daily.note.version,
          },
          mcpScopes,
        );
        if (!updateRes.isError) {
          return toolOk({
            appended: true,
            date: daily.date,
            section: section || 'Inbox / Ide Cepat',
            timestamp_wib: wibTime ?? null,
            note_id: daily.note.id,
            title: daily.note.title,
          });
        }
        if (!updateRes.content[0]?.text.includes('Version conflict') || attempt === 2) {
          return updateRes;
        }
      }
      return toolError('Failed to append to daily note due to concurrent edits. Please retry.');
    }

    case 'get_recent_daily_notes': {
      const daysRaw = typeof args.days === 'number' ? args.days : 7;
      const days = Math.min(Math.max(Math.floor(daysRaw), 1), 30);

      const dailyRows = await db
        .prepare(
          `SELECT id, folder_id, title, content_md, tags, version, updated_at
           FROM notes
           WHERE deleted_at IS NULL
             AND TRIM(title) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
           ORDER BY title DESC
           LIMIT ?`,
        )
        .bind(days)
        .all<RawNoteRow>();

      const items = (dailyRows.results ?? []).map((n) => ({
        id: n.id,
        date: n.title,
        folder_id: n.folder_id,
        tags: parseTags(n.tags),
        content_md: n.content_md,
        updated_at: n.updated_at,
      }));

      return toolOk({
        today_wib: formatWibDate(),
        count: items.length,
        daily_notes: items,
      });
    }

    case 'get_note_links': {
      const noteId = typeof args.note_id === 'string' ? args.note_id.trim() : '';
      if (!noteId) return toolError('note_id is required');
      const report = await getNoteLinksReport(db, noteId);
      if (!report) return toolError(`Note not found: ${noteId}`);
      return toolOk(report);
    }

    case 'get_knowledge_graph': {
      const focusNoteId =
        typeof args.focus_note_id === 'string' && args.focus_note_id.trim()
          ? args.focus_note_id.trim()
          : undefined;
      const depth = typeof args.depth === 'number' ? args.depth : 1;
      const graph = await buildKnowledgeGraph(db, { focusNoteId, depth });
      return toolOk(graph);
    }

    case 'find_orphan_notes': {
      const limitRaw = typeof args.limit === 'number' ? args.limit : 30;
      const limit = Math.min(Math.max(Math.floor(limitRaw), 1), 100);

      const [foldersRes, countRes, orphanRowsRes] = await db.batch([
        db.prepare(
          'SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL',
        ),
        db.prepare(
          `SELECT COUNT(*) AS total
           FROM notes n
           WHERE n.deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM note_links l
               WHERE l.source_note_id = n.id
                  OR l.target_note_id = n.id
                  OR (l.target_note_id IS NULL AND l.target_norm = LOWER(TRIM(n.title)))
             )`,
        ),
        db
          .prepare(
            `SELECT id, folder_id, title, SUBSTR(content_md, 1, 600) AS content_md, tags, updated_at
             FROM notes n
             WHERE n.deleted_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM note_links l
                 WHERE l.source_note_id = n.id
                    OR l.target_note_id = n.id
                    OR (l.target_note_id IS NULL AND l.target_norm = LOWER(TRIM(n.title)))
               )
             ORDER BY n.updated_at DESC
             LIMIT ?`,
          )
          .bind(limit),
      ]);

      const folders = (foldersRes.results ?? []) as unknown as RawFolderRow[];
      const folderPaths = buildFolderPathMap(folders);
      const totalOrphans = Number(
        (countRes.results?.[0] as { total?: number } | undefined)?.total ?? 0,
      );
      const orphanRows = (orphanRowsRes.results ?? []) as unknown as Array<{
        id: string;
        folder_id: string | null;
        title: string;
        content_md: string;
        tags: string;
        updated_at: number;
      }>;

      const orphans = orphanRows.map((n) => {
        const folderPath = n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '';
        return {
          id: n.id,
          title: n.title,
          folder_path: folderPath,
          para_category: classifyParaCategory(folderPath, n.title),
          tags: parseTags(n.tags),
          excerpt: buildNoteExcerpt(n.content_md, 140),
          updated_at: n.updated_at,
        };
      });

      return toolOk({
        total_orphans: totalOrphans,
        returned: orphans.length,
        orphans,
      });
    }

    default:
      return toolError(`Unknown tool: ${name}`);
  }
}

async function listMcpResources(env: Env) {
  const notesRes = await env.DB.prepare(
    `SELECT id, title, updated_at
     FROM notes
     WHERE deleted_at IS NULL
     ORDER BY is_pinned DESC, updated_at DESC
     LIMIT 50`,
  ).all<{ id: string; title: string; updated_at: number }>();

  const noteResources = (notesRes.results ?? []).map((n) => ({
    uri: `mynotes://notes/${n.id}`,
    name: n.title || 'Untitled',
    description: `Markdown note (updated ${new Date(n.updated_at).toISOString()})`,
    mimeType: 'text/markdown',
  }));

  return [
    {
      uri: 'mynotes://workspace/summary',
      name: 'Workspace Summary',
      description: 'Overview of MyNotes folders, tags, and note counts',
      mimeType: 'application/json',
    },
    ...noteResources,
  ];
}

async function readMcpResource(env: Env, uri: string) {
  if (uri === 'mynotes://workspace/summary') {
    const [foldersRes, notesRes] = await env.DB.batch([
      env.DB.prepare(
        'SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL ORDER BY sort_order ASC, name ASC',
      ),
      env.DB.prepare(
        'SELECT id, folder_id, title, tags, is_pinned, updated_at, deleted_at FROM notes ORDER BY updated_at DESC',
      ),
    ]);
    const folders = (foldersRes.results ?? []) as unknown as RawFolderRow[];
    const notes = (notesRes.results ?? []) as unknown as RawNoteRow[];
    const activeNotes = notes.filter((n) => n.deleted_at === null);
    const trashedCount = notes.length - activeNotes.length;
    const tagCounts: Record<string, number> = {};
    for (const n of activeNotes) {
      for (const t of parseTags(n.tags)) {
        tagCounts[t] = (tagCounts[t] ?? 0) + 1;
      }
    }
    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              active_notes: activeNotes.length,
              trashed_notes: trashedCount,
              folders: folders.map((f) => ({ id: f.id, name: f.name, parent_id: f.parent_id })),
              tags: tagCounts,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  const noteMatch = uri.match(/^mynotes:\/\/notes\/([^/?#]+)$/);
  if (noteMatch) {
    let noteId: string;
    try {
      noteId = decodeURIComponent(noteMatch[1]);
    } catch {
      throw new McpUserError('Invalid resource URI encoding');
    }
    const row = await env.DB.prepare('SELECT * FROM notes WHERE id = ?')
      .bind(noteId)
      .first<RawNoteRow>();
    if (!row) {
      throw new McpUserError(`Note not found: ${noteId}`);
    }
    const tags = parseTags(row.tags);
    const frontmatter = [
      '---',
      `id: ${row.id}`,
      `title: ${JSON.stringify(row.title)}`,
      `folder_id: ${row.folder_id ?? 'null'}`,
      `tags: ${JSON.stringify(tags)}`,
      `version: ${row.version}`,
      `updated_at: ${new Date(row.updated_at).toISOString()}`,
      '---',
      '',
    ].join('\n');
    return {
      contents: [
        {
          uri,
          mimeType: 'text/markdown',
          text: `${frontmatter}${row.content_md || ''}`,
        },
      ],
    };
  }

  throw new McpUserError(`Unknown resource URI: ${uri}`);
}

interface ResolvedMcpPrompt {
  name: string;
  title: string;
  description: string;
  kind: 'skill' | 'prompt';
  note: RawNoteRow;
  body: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

const PROMPT_FOLDER_REGEX = /\b(?:ai\s*)?(?:skills?|prompts?)\b/i;

function buildFolderPathLookup(folders: RawFolderRow[]): Map<string, string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const cache = new Map<string, string>();
  const resolve = (id: string, seen = new Set<string>()): string => {
    if (cache.has(id)) return cache.get(id)!;
    const f = byId.get(id);
    if (!f || seen.has(id)) return '';
    seen.add(id);
    const parent = f.parent_id ? resolve(f.parent_id, seen) : '';
    const full = parent ? `${parent} / ${f.name}` : f.name;
    cache.set(id, full);
    return full;
  };
  for (const id of byId.keys()) resolve(id);
  return cache;
}

async function loadPromptCandidates(env: Env): Promise<ResolvedMcpPrompt[]> {
  const [foldersRes, notesRes] = await env.DB.batch([
    env.DB.prepare(
      'SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL',
    ),
    env.DB.prepare(
      `SELECT id, folder_id, title, content_md, tags, is_pinned, version, updated_at, created_at, deleted_at
       FROM notes
       WHERE deleted_at IS NULL
       ORDER BY is_pinned DESC, updated_at DESC
       LIMIT 200`,
    ),
  ]);

  const folders = (foldersRes.results ?? []) as unknown as RawFolderRow[];
  const notes = (notesRes.results ?? []) as unknown as RawNoteRow[];
  const folderPaths = buildFolderPathLookup(folders);

  const usedNames = new Set<string>();
  const out: ResolvedMcpPrompt[] = [];

  for (const note of notes) {
    const tags = parseTags(note.tags).map((t) => t.toLowerCase());
    const folderPath = note.folder_id ? folderPaths.get(note.folder_id) ?? '' : '';
    const hasSkillTag = tags.includes('skill') || tags.includes('skills');
    const hasPromptTag = tags.includes('prompt') || tags.includes('prompts');
    const inSkillFolder = /\bskills?\b/i.test(folderPath);
    const inPromptFolder = PROMPT_FOLDER_REGEX.test(folderPath);

    if (!hasSkillTag && !hasPromptTag && !inPromptFolder) {
      continue;
    }

    const kind: 'skill' | 'prompt' = hasSkillTag || (inSkillFolder && !hasPromptTag) ? 'skill' : 'prompt';
    const { body, properties } = splitFrontmatter(note.content_md || '');
    const fmName = getFrontmatterProperty(properties, 'name')?.value.trim();
    const fmDesc = getFrontmatterProperty(properties, 'description')?.value.trim();

    let slug = buildPromptSlug(kind, fmName || note.title || 'note');
    if (usedNames.has(slug)) {
      slug = `${slug}-${note.id.slice(0, 6)}`;
    }
    usedNames.add(slug);

    const vars = extractTemplateVariables(body);
    const description =
      fmDesc ||
      buildNoteExcerpt(body || note.content_md || '', 140) ||
      `${kind === 'skill' ? 'AI Skill' : 'Prompt template'} from Osmium (${note.title})`;

    out.push({
      name: slug,
      title: note.title || fmName || slug,
      description,
      kind,
      note,
      body,
      arguments: vars.map((v) => ({
        name: v,
        description: `Value for {{${v}}}`,
        required: false,
      })),
    });

    if (out.length >= 100) break;
  }

  return out;
}

async function listMcpPrompts(env: Env) {
  const candidates = await loadPromptCandidates(env);
  return candidates.map((p) => ({
    name: p.name,
    title: p.title,
    description: p.description,
    ...(p.arguments.length > 0 ? { arguments: p.arguments } : {}),
  }));
}

async function getMcpPrompt(env: Env, name: string, args: Record<string, unknown>) {
  const target = name.trim();
  if (!target) {
    throw new McpUserError('Invalid params: prompt name is required');
  }
  const candidates = await loadPromptCandidates(env);
  const lower = target.toLowerCase();
  const matched =
    candidates.find((p) => p.name.toLowerCase() === lower) ??
    candidates.find((p) => p.note.id === target) ??
    candidates.find((p) => p.title.toLowerCase() === lower);

  if (!matched) {
    throw new McpUserError(`Prompt not found: ${target}`);
  }

  const rawText = matched.body || matched.note.content_md || '';
  const rendered = applyTemplateVariables(rawText, args);

  return {
    description: matched.description,
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `# ${matched.title}\n\n${rendered}`.trim(),
        },
      },
    ],
  };
}

async function handleJsonRpcMessage(
  env: Env,
  req: JsonRpcRequest,
  mcpScopes?: string[],
): Promise<JsonRpcResponse | null> {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }

  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }

  // Notifications require no JSON-RPC response body
  if (req.method.startsWith('notifications/')) {
    return null;
  }

  const params = req.params && typeof req.params === 'object' ? req.params : {};

  try {
    switch (req.method) {
      case 'initialize': {
        const clientVersion =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion)
          ? clientVersion
          : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: {
              name: 'mynotes-mcp',
              version: '1.0.0',
            },
            instructions:
              'Osmium [76 Os] Second Brain MCP server (PARA + Obsidian-style [[Wikilinks]] + Knowledge Graph + Properties + MCP Prompts). Use list_folders, list_notes, search_notes, get_note, get_note_links, get_knowledge_graph, and find_orphan_notes to read and traverse connected notes. Use create_note, update_note, append_to_note, get_daily_note, append_daily_note, and get_recent_daily_notes to capture and organize knowledge. Actively connect related notes using [[Note Title]] or [[Note Title|Alias]] wikilinks (outside code blocks) so the Neural Knowledge Graph stays rich and accurate. When saving reusable AI instructions/SKILL.md or prompt templates, tag them "skill" or "prompt" (without #) and place them in a "Skills" or "Prompts" folder when available; optional leading YAML frontmatter (`---` with name, description, tags) is preserved verbatim as Osmium Properties, and `{{var_name}}` placeholders are automatically exposed via MCP prompts/list and substituted in prompts/get. Preserve existing YAML frontmatter on edits. All changes sync automatically to the web app with pre-edit revision snapshots for safe rollback.',
          },
        };
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };

      case 'tools/call': {
        const toolName = typeof params.name === 'string' ? params.name : '';
        const toolArgs =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!toolName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tool name is required' },
          };
        }
        const result = await callMcpTool(env, toolName, toolArgs, mcpScopes);
        return { jsonrpc: '2.0', id, result };
      }

      case 'resources/list': {
        if (Array.isArray(mcpScopes) && !mcpScopes.includes('notes:read')) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: 'Insufficient scope: notes:read required' },
          };
        }
        const resources = await listMcpResources(env);
        return { jsonrpc: '2.0', id, result: { resources } };
      }

      case 'resources/templates/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resourceTemplates: [
              {
                uriTemplate: 'mynotes://notes/{note_id}',
                name: 'MyNotes Markdown Note',
                description: 'Read any note by ID as Markdown with YAML frontmatter',
                mimeType: 'text/markdown',
              },
            ],
          },
        };

      case 'resources/read': {
        if (Array.isArray(mcpScopes) && !mcpScopes.includes('notes:read')) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: 'Insufficient scope: notes:read required' },
          };
        }
        const uri = typeof params.uri === 'string' ? params.uri : '';
        if (!uri) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: uri is required' },
          };
        }
        const readRes = await readMcpResource(env, uri);
        return { jsonrpc: '2.0', id, result: readRes };
      }

      case 'prompts/list': {
        if (Array.isArray(mcpScopes) && !mcpScopes.includes('notes:read')) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: 'Insufficient scope: notes:read required' },
          };
        }
        const prompts = await listMcpPrompts(env);
        return { jsonrpc: '2.0', id, result: { prompts } };
      }

      case 'prompts/get': {
        if (Array.isArray(mcpScopes) && !mcpScopes.includes('notes:read')) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: 'Insufficient scope: notes:read required' },
          };
        }
        const promptName = typeof params.name === 'string' ? params.name : '';
        const promptArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const prompt = await getMcpPrompt(env, promptName, promptArgs);
        return { jsonrpc: '2.0', id, result: prompt };
      }

      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  } catch (err) {
    if (isNotification) return null;
    if (err instanceof McpUserError) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: err.message },
      };
    }
    console.error('[MyNotes MCP Error]', err);
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: 'Internal MCP error',
      },
    };
  }
}

function setMcpCorsHeaders(c: Context) {
  const origin = c.req.header('Origin');
  if (origin) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
  }
  c.header('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
  c.header(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version',
  );
  c.header('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  c.header('Cache-Control', 'no-store');
}

export async function handleMcpRequest(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
): Promise<Response> {
  setMcpCorsHeaders(c);

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 204);
  }

  if (c.req.method === 'DELETE') {
    return c.body(null, 204);
  }

  if (c.req.method === 'GET') {
    c.header('Allow', 'POST, DELETE, OPTIONS');
    return c.json(
      {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Stateless Streamable HTTP MCP endpoint: send JSON-RPC requests via POST /mcp',
        },
        id: null,
      },
      405,
    );
  }

  if (c.req.method !== 'POST') {
    c.header('Allow', 'POST, DELETE, OPTIONS');
    return c.text('Method Not Allowed', 405);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error: invalid JSON body' },
        id: null,
      },
      400,
    );
  }

  const mcpScopes = c.get('mcpScopes');

  // Handle JSON-RPC batch array
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return c.json(
        {
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' },
          id: null,
        },
        400,
      );
    }
    if (body.length > MAX_JSON_RPC_BATCH_SIZE) {
      return c.json(
        {
          jsonrpc: '2.0',
          error: {
            code: -32600,
            message: `Invalid Request: JSON-RPC batch exceeds max size of ${MAX_JSON_RPC_BATCH_SIZE}`,
          },
          id: null,
        },
        400,
      );
    }
    const responses: JsonRpcResponse[] = [];
    for (const entry of body) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        responses.push({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        continue;
      }
      const res = await handleJsonRpcMessage(c.env, entry as JsonRpcRequest, mcpScopes);
      if (res) responses.push(res);
    }
    if (responses.length === 0) {
      return c.body(null, 202);
    }
    return c.json(responses, 200);
  }

  if (!body || typeof body !== 'object') {
    return c.json(
      {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Invalid Request' },
        id: null,
      },
      400,
    );
  }

  const response = await handleJsonRpcMessage(c.env, body as JsonRpcRequest, mcpScopes);
  if (!response) {
    return c.body(null, 202);
  }
  return c.json(response, 200);
}
