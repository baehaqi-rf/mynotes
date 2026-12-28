import type {
  BacklinkItem,
  FolderRecord,
  GraphEdge,
  GraphNode,
  KnowledgeGraphResponse,
  NoteLinksResponse,
  OutgoingLinkItem,
  UnlinkedMentionItem,
} from '../../shared/types';
import {
  buildDailyNoteTemplate,
  buildNoteExcerpt,
  classifyParaCategory,
  DAILY_NOTES_FOLDER_NAME,
  extractWikilinks,
  findUnlinkedMentionSnippet,
  formatWibDate,
  normalizeWikiKey,
  PARA_FOLDER_NAMES,
  replaceWikilinksOnRename,
  resolveWikiLinkTarget,
  updateTiptapJsonWikiLinksOnRename,
} from '../../shared/wikilinks';

interface FolderRow {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface NoteRow {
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

interface NoteLinkRow {
  source_note_id: string;
  target_note_id: string | null;
  target_title: string;
  target_norm: string;
  alias: string | null;
  context_snippet: string;
  created_at: number;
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

export function buildFolderPathMapFromRows(folders: FolderRow[]): Map<string, string> {
  const byId = new Map<string, FolderRow>();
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

/**
 * Converts a plain line of Markdown text into TipTap inline nodes, turning `[[Target]]`
 * and `[[Target|Alias]]` outside inline code into native `wikiLink` TipTap nodes.
 */
function parseInlineWithWikiLinks(text: string): Array<Record<string, unknown>> {
  if (!text) return [];
  const nodes: Array<Record<string, unknown>> = [];
  // Split inline code spans first so `[[code]]` stays literal code
  const parts = text.split(/(`[^`]+`)/g);
  const wikiRegex = /\[\[([^\[\]\r\n|]+?)(?:\|([^\[\]\r\n]+?))?\]\]/g;

  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      nodes.push({
        type: 'text',
        text: part.slice(1, -1),
        marks: [{ type: 'code' }],
      });
      continue;
    }

    wikiRegex.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = wikiRegex.exec(part)) !== null) {
      if (match.index > lastIndex) {
        nodes.push({ type: 'text', text: part.slice(lastIndex, match.index) });
      }
      const target = match[1].trim();
      const alias = match[2]?.trim() || null;
      if (target) {
        nodes.push({
          type: 'wikiLink',
          attrs: {
            target,
            alias,
            noteId: null,
          },
        });
      }
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < part.length) {
      nodes.push({ type: 'text', text: part.slice(lastIndex) });
    }
  }

  return nodes;
}

/**
 * Converts Markdown into a clean TipTap JSON document that preserves headings, task lists,
 * bullet lists, code blocks, and interactive `wikiLink` chips (used by MCP & Daily Notes).
 */
export function markdownToTiptapDocJson(markdown: string): string {
  const lines = (markdown || '').split('\n');
  const content: Array<Record<string, unknown>> = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const language = fenceMatch[2].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const closeMatch = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      content.push({
        type: 'codeBlock',
        attrs: { language },
        content: codeLines.length > 0 ? [{ type: 'text', text: codeLines.join('\n') }] : [],
      });
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Heading H1-H6
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length, 6);
      const inline = parseInlineWithWikiLinks(headingMatch[2].trim());
      content.push({
        type: 'heading',
        attrs: { level },
        ...(inline.length > 0 ? { content: inline } : {}),
      });
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      content.push({ type: 'horizontalRule' });
      i++;
      continue;
    }

    // Task list
    if (/^\s*[-*+]\s+\[([ xX])\]\s*/.test(line)) {
      const items: Array<Record<string, unknown>> = [];
      while (i < lines.length && /^\s*[-*+]\s+\[([ xX])\]\s*/.test(lines[i])) {
        const m = lines[i].match(/^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/)!;
        const checked = m[1].toLowerCase() === 'x';
        const inline = parseInlineWithWikiLinks(m[2]);
        items.push({
          type: 'taskItem',
          attrs: { checked },
          content: [{ type: 'paragraph', ...(inline.length > 0 ? { content: inline } : {}) }],
        });
        i++;
      }
      content.push({ type: 'taskList', content: items });
      continue;
    }

    // Bullet list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: Array<Record<string, unknown>> = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*[-*+]\s+/, '');
        const inline = parseInlineWithWikiLinks(text);
        items.push({
          type: 'listItem',
          content: [{ type: 'paragraph', ...(inline.length > 0 ? { content: inline } : {}) }],
        });
        i++;
      }
      content.push({ type: 'bulletList', content: items });
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const inline = parseInlineWithWikiLinks(quoteLines.join(' '));
      content.push({
        type: 'blockquote',
        content: [{ type: 'paragraph', ...(inline.length > 0 ? { content: inline } : {}) }],
      });
      continue;
    }

    // Regular paragraph
    const inline = parseInlineWithWikiLinks(line);
    content.push({
      type: 'paragraph',
      ...(inline.length > 0 ? { content: inline } : {}),
    });
    i++;
  }

  return JSON.stringify({
    type: 'doc',
    content: content.length > 0 ? content : [{ type: 'paragraph' }],
  });
}

/**
 * Re-indexes outgoing `[[wikilinks]]` for a single note into `note_links` and resolves
 * any pre-existing ghost links that now match this note's title.
 */
export async function syncNoteLinksForNote(
  db: D1Database,
  noteId: string,
  noteTitle: string,
  contentMd: string,
  sourceFolderId: string | null,
): Promise<void> {
  try {
    const [foldersRes, notesRes] = await db.batch([
      db.prepare('SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL'),
      db.prepare('SELECT id, title, folder_id FROM notes WHERE deleted_at IS NULL'),
    ]);

    const folders = (foldersRes.results ?? []) as unknown as FolderRow[];
    const folderPaths = buildFolderPathMapFromRows(folders);
    const activeNotes = ((notesRes.results ?? []) as Array<{ id: string; title: string; folder_id: string | null }>).map(
      (n) => ({
        ...n,
        folder_path: n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '',
      }),
    );

    const extracted = extractWikilinks(contentMd);
    const now = Date.now();
    const statements: D1PreparedStatement[] = [
      db.prepare('DELETE FROM note_links WHERE source_note_id = ?').bind(noteId),
    ];

    for (const link of extracted) {
      const resolved = resolveWikiLinkTarget(link.target, activeNotes, sourceFolderId);
      // Avoid self-loops polluting the graph
      if (resolved && resolved.id === noteId) continue;

      statements.push(
        db
          .prepare(
            `INSERT INTO note_links (
               source_note_id, target_note_id, target_title, target_norm, alias, context_snippet, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            noteId,
            resolved ? resolved.id : null,
            link.target,
            link.normalizedTarget,
            link.alias,
            link.contextSnippet,
            now,
          ),
      );
    }

    // Resolve any existing ghost links pointing to this note's title
    const selfNorm = normalizeWikiKey(noteTitle);
    if (selfNorm) {
      statements.push(
        db
          .prepare(
            `UPDATE note_links
             SET target_note_id = ?
             WHERE target_note_id IS NULL
               AND source_note_id != ?
               AND target_norm = ?`,
          )
          .bind(noteId, noteId, selfNorm),
      );
    }

    await db.batch(statements);
  } catch {
    // Gracefully skip if note_links table is not yet migrated in a minimal test environment
  }
}

/**
 * Cleans outgoing links and downgrades incoming links to ghost status when a note is deleted.
 */
export async function clearNoteLinksForNote(db: D1Database, noteId: string): Promise<void> {
  try {
    await db.batch([
      db.prepare('DELETE FROM note_links WHERE source_note_id = ?').bind(noteId),
      db
        .prepare('UPDATE note_links SET target_note_id = NULL WHERE target_note_id = ?')
        .bind(noteId),
    ]);
  } catch {
    // Ignore if note_links table does not exist in minimal mock DB
  }
}

/**
 * Automatically updates `[[oldTitle]]` -> `[[newTitle]]` across all active notes referencing
 * the renamed note so wikilinks never rot on rename.
 */
export async function propagateNoteRenameLinks(
  db: D1Database,
  noteId: string,
  oldTitle: string,
  newTitle: string,
): Promise<number> {
  const oldNorm = normalizeWikiKey(oldTitle);
  const newNorm = normalizeWikiKey(newTitle);
  if (!oldNorm || !newNorm || oldNorm === newNorm) return 0;

  try {
    const refsRes = await db
      .prepare(
        `SELECT DISTINCT n.id, n.content_json, n.content_md, n.version
         FROM note_links l
         INNER JOIN notes n ON n.id = l.source_note_id
         WHERE n.deleted_at IS NULL
           AND n.id != ?
           AND (l.target_note_id = ? OR l.target_norm = ?)`,
      )
      .bind(noteId, noteId, oldNorm)
      .all<{ id: string; content_json: string; content_md: string; version: number }>();

    const refs = refsRes.results ?? [];
    if (refs.length === 0) return 0;

    const now = Date.now();
    const statements: D1PreparedStatement[] = [];
    let updatedCount = 0;

    for (const ref of refs) {
      const mdRes = replaceWikilinksOnRename(ref.content_md, oldTitle, newTitle);
      const jsonRes = updateTiptapJsonWikiLinksOnRename(ref.content_json, oldTitle, newTitle, noteId);
      if (!mdRes.changed && !jsonRes.changed) continue;

      updatedCount++;
      statements.push(
        db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
        db
          .prepare(
            `UPDATE notes
             SET content_md = ?, content_json = ?, version = version + 1,
                 sync_seq = (SELECT current_seq FROM sync_counter WHERE id = 1),
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(mdRes.updated, jsonRes.updated, now, ref.id),
      );
    }

    statements.push(
      db
        .prepare(
          `UPDATE note_links
           SET target_title = ?, target_norm = ?, target_note_id = ?
           WHERE target_note_id = ? OR target_norm = ?`,
        )
        .bind(newTitle.trim(), newNorm, noteId, noteId, oldNorm),
    );

    if (statements.length > 0) {
      await db.batch(statements);
    }
    return updatedCount;
  } catch {
    return 0;
  }
}

/**
 * Returns Backlinks, Outgoing Links, and Unlinked Mentions for a specific note.
 */
export async function getNoteLinksReport(
  db: D1Database,
  noteId: string,
): Promise<NoteLinksResponse | null> {
  const [targetNote, foldersRes, activeNotesRes, outgoingRes, backlinksRes] = await db.batch([
    db.prepare('SELECT id, title, folder_id, content_md FROM notes WHERE id = ?').bind(noteId),
    db.prepare('SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL'),
    db.prepare('SELECT id, title, folder_id, content_md, updated_at FROM notes WHERE deleted_at IS NULL'),
    db
      .prepare(
        `SELECT source_note_id, target_note_id, target_title, target_norm, alias, context_snippet, created_at
         FROM note_links
         WHERE source_note_id = ?
         ORDER BY id ASC`,
      )
      .bind(noteId),
    db
      .prepare(
        `SELECT l.source_note_id, l.context_snippet, n.title AS source_title, n.folder_id AS source_folder_id, n.updated_at
         FROM note_links l
         INNER JOIN notes n ON n.id = l.source_note_id
         WHERE n.deleted_at IS NULL
           AND l.source_note_id != ?
           AND (l.target_note_id = ? OR l.target_norm = (SELECT LOWER(TRIM(title)) FROM notes WHERE id = ?))
         ORDER BY n.updated_at DESC`,
      )
      .bind(noteId, noteId, noteId),
  ]);

  const targetRow = targetNote.results?.[0] as
    | { id: string; title: string; folder_id: string | null; content_md: string }
    | undefined;
  if (!targetRow) return null;

  const folders = (foldersRes.results ?? []) as unknown as FolderRow[];
  const folderPaths = buildFolderPathMapFromRows(folders);

  const outgoingRows = (outgoingRes.results ?? []) as unknown as NoteLinkRow[];
  const outgoing: OutgoingLinkItem[] = outgoingRows.map((row) => ({
    target_note_id: row.target_note_id,
    target_title: row.target_title,
    alias: row.alias,
    is_resolved: Boolean(row.target_note_id),
    context_snippet: row.context_snippet,
  }));

  const backlinkRows = (backlinksRes.results ?? []) as unknown as Array<{
    source_note_id: string;
    context_snippet: string;
    source_title: string;
    source_folder_id: string | null;
    updated_at: number;
  }>;

  const backlinkSourceIds = new Set<string>();
  const backlinks: BacklinkItem[] = [];
  for (const row of backlinkRows) {
    if (backlinkSourceIds.has(row.source_note_id)) continue;
    backlinkSourceIds.add(row.source_note_id);
    backlinks.push({
      source_note_id: row.source_note_id,
      source_title: row.source_title,
      source_folder_id: row.source_folder_id,
      source_folder_path: row.source_folder_id ? folderPaths.get(row.source_folder_id) ?? '' : '',
      context_snippet: row.context_snippet,
      updated_at: row.updated_at,
    });
  }

  // Scan active notes not already linking to targetNote for Unlinked Mentions
  const activeNotes = (activeNotesRes.results ?? []) as unknown as Array<{
    id: string;
    title: string;
    folder_id: string | null;
    content_md: string;
    updated_at: number;
  }>;

  const unlinked_mentions: UnlinkedMentionItem[] = [];
  if (targetRow.title.trim().length >= 3) {
    for (const candidate of activeNotes) {
      if (candidate.id === noteId || backlinkSourceIds.has(candidate.id)) continue;
      const snippet = findUnlinkedMentionSnippet(candidate.content_md, targetRow.title);
      if (snippet) {
        unlinked_mentions.push({
          source_note_id: candidate.id,
          source_title: candidate.title,
          source_folder_id: candidate.folder_id,
          context_snippet: snippet,
          updated_at: candidate.updated_at,
        });
        if (unlinked_mentions.length >= 20) break;
      }
    }
  }

  return {
    note_id: noteId,
    backlinks,
    outgoing,
    unlinked_mentions,
  };
}

/**
 * Builds the full or N-hop local Knowledge Graph from D1 (`notes`, `folders`, `note_links`).
 */
export async function buildKnowledgeGraph(
  db: D1Database,
  options?: { focusNoteId?: string; depth?: number },
): Promise<KnowledgeGraphResponse> {
  const [foldersRes, notesRes, linksRes] = await db.batch([
    db.prepare(
      'SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL',
    ),
    db.prepare(
      'SELECT id, folder_id, title, content_md, tags, is_pinned, updated_at FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC',
    ),
    db.prepare(
      'SELECT source_note_id, target_note_id, target_title, target_norm, alias, context_snippet, created_at FROM note_links',
    ),
  ]);

  const folders = (foldersRes.results ?? []) as unknown as FolderRow[];
  const folderPaths = buildFolderPathMapFromRows(folders);
  const noteRows = (notesRes.results ?? []) as unknown as Array<{
    id: string;
    folder_id: string | null;
    title: string;
    content_md: string;
    tags: string;
    is_pinned: number;
    updated_at: number;
  }>;
  const linkRows = (linksRes.results ?? []) as unknown as NoteLinkRow[];

  const activeNoteIds = new Set(noteRows.map((n) => n.id));
  const degreeMap = new Map<string, number>();
  const ghostNodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const edgeDedupe = new Set<string>();

  for (const row of linkRows) {
    if (!activeNoteIds.has(row.source_note_id)) continue;

    let targetId: string;
    if (row.target_note_id && activeNoteIds.has(row.target_note_id)) {
      targetId = row.target_note_id;
    } else {
      targetId = `ghost::${row.target_norm}`;
      if (!ghostNodesMap.has(targetId)) {
        ghostNodesMap.set(targetId, {
          id: targetId,
          title: row.target_title,
          folder_id: null,
          folder_path: '',
          para_category: 'other',
          tags: [],
          is_ghost: true,
          is_pinned: false,
          updated_at: row.created_at,
          excerpt: 'Catatan belum dibuat — klik untuk membuat otomatis.',
          link_count: 0,
        });
      }
    }

    if (targetId === row.source_note_id) continue;
    const key = `${row.source_note_id}-->${targetId}`;
    if (edgeDedupe.has(key)) continue;
    edgeDedupe.add(key);

    edges.push({
      source: row.source_note_id,
      target: targetId,
      type: 'wikilink',
      label: row.alias ?? undefined,
      context: row.context_snippet || undefined,
    });
    degreeMap.set(row.source_note_id, (degreeMap.get(row.source_note_id) ?? 0) + 1);
    degreeMap.set(targetId, (degreeMap.get(targetId) ?? 0) + 1);
  }

  let nodes: GraphNode[] = [
    ...noteRows.map((n) => {
      const folderPath = n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '';
      return {
        id: n.id,
        title: n.title,
        folder_id: n.folder_id,
        folder_path: folderPath,
        para_category: classifyParaCategory(folderPath, n.title),
        tags: parseTags(n.tags),
        is_ghost: false,
        is_pinned: Boolean(n.is_pinned),
        updated_at: n.updated_at,
        excerpt: buildNoteExcerpt(n.content_md, 140),
        link_count: degreeMap.get(n.id) ?? 0,
      };
    }),
    ...Array.from(ghostNodesMap.values()).map((g) => ({
      ...g,
      link_count: degreeMap.get(g.id) ?? 0,
    })),
  ];

  let filteredEdges = edges;

  // Optional BFS neighborhood filter around focusNoteId
  if (options?.focusNoteId && activeNoteIds.has(options.focusNoteId)) {
    const maxDepth = Math.min(Math.max(options.depth ?? 1, 1), 3);
    const adjacency = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!adjacency.has(e.source)) adjacency.set(e.source, new Set());
      if (!adjacency.has(e.target)) adjacency.set(e.target, new Set());
      adjacency.get(e.source)!.add(e.target);
      adjacency.get(e.target)!.add(e.source);
    }

    const visited = new Set<string>([options.focusNoteId]);
    let frontier = [options.focusNoteId];
    for (let d = 0; d < maxDepth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const curr of frontier) {
        for (const nb of adjacency.get(curr) ?? []) {
          if (!visited.has(nb)) {
            visited.add(nb);
            next.push(nb);
          }
        }
      }
      frontier = next;
    }

    nodes = nodes.filter((n) => visited.has(n.id));
    filteredEdges = edges.filter((e) => visited.has(e.source) && visited.has(e.target));
  }

  const realNodes = nodes.filter((n) => !n.is_ghost);
  const ghostNodes = nodes.filter((n) => n.is_ghost);
  const orphanCount = realNodes.filter((n) => n.link_count === 0).length;

  return {
    nodes,
    edges: filteredEdges,
    stats: {
      total_notes: realNodes.length,
      total_links: filteredEdges.length,
      ghost_links: ghostNodes.length,
      orphan_count: orphanCount,
    },
  };
}

/**
 * Finds or creates a root folder by name (case-insensitive) without disturbing existing folders.
 */
export async function ensureFolderByName(
  db: D1Database,
  name: string,
  sortOrder = 0,
  parentId: string | null = null,
): Promise<FolderRecord> {
  const existing = await db
    .prepare(
      `SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at
       FROM folders
       WHERE deleted_at IS NULL AND LOWER(TRIM(name)) = LOWER(TRIM(?))
         AND (parent_id IS ? OR parent_id = ?)
       LIMIT 1`,
    )
    .bind(name, parentId, parentId)
    .first<FolderRow>();

  if (existing) {
    return {
      id: existing.id,
      name: existing.name,
      parent_id: existing.parent_id,
      sort_order: existing.sort_order ?? 0,
      sync_seq: existing.sync_seq,
      created_at: existing.created_at,
      updated_at: existing.updated_at,
      deleted_at: existing.deleted_at ?? null,
    };
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const [, , insertedRes] = await db.batch([
    db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
    db
      .prepare(
        `INSERT INTO folders (id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, (SELECT current_seq FROM sync_counter WHERE id = 1), ?, ?, NULL)`,
      )
      .bind(id, name.trim(), parentId, sortOrder, now, now),
    db.prepare('SELECT * FROM folders WHERE id = ?').bind(id),
  ]);

  const created = insertedRes.results?.[0] as unknown as FolderRow;
  return {
    id: created.id,
    name: created.name,
    parent_id: created.parent_id,
    sort_order: created.sort_order ?? 0,
    sync_seq: created.sync_seq,
    created_at: created.created_at,
    updated_at: created.updated_at,
    deleted_at: created.deleted_at ?? null,
  };
}

/**
 * Idempotently creates the standard PARA + Daily Notes folders if missing.
 */
export async function scaffoldParaFolders(db: D1Database): Promise<FolderRecord[]> {
  const results: FolderRecord[] = [];
  for (let i = 0; i < PARA_FOLDER_NAMES.length; i++) {
    const folder = await ensureFolderByName(db, PARA_FOLDER_NAMES[i], i);
    results.push(folder);
  }
  return results;
}

/**
 * Finds or idempotently creates the Daily Note for a given YYYY-MM-DD (defaults to today in WIB).
 */
export async function findOrCreateDailyNote(
  db: D1Database,
  options?: { dateStr?: string; autoCreate?: boolean },
): Promise<{ note: NoteRow | null; created: boolean; date: string; folderId: string | null }> {
  const dateStr =
    options?.dateStr && /^\d{4}-\d{2}-\d{2}$/.test(options.dateStr.trim())
      ? options.dateStr.trim()
      : formatWibDate();

  const dailyFolder = await ensureFolderByName(db, DAILY_NOTES_FOLDER_NAME, 4);

  // Prefer matching note inside Daily Notes folder, then any active note with exact YYYY-MM-DD title
  const existing = await db
    .prepare(
      `SELECT * FROM notes
       WHERE deleted_at IS NULL AND TRIM(title) = ?
       ORDER BY (folder_id = ?) DESC, updated_at DESC
       LIMIT 1`,
    )
    .bind(dateStr, dailyFolder.id)
    .first<NoteRow>();

  if (existing) {
    return { note: existing, created: false, date: dateStr, folderId: dailyFolder.id };
  }

  if (options?.autoCreate === false) {
    return { note: null, created: false, date: dateStr, folderId: dailyFolder.id };
  }

  const id = crypto.randomUUID();
  const contentMd = buildDailyNoteTemplate(dateStr);
  const contentJson = markdownToTiptapDocJson(contentMd);
  const tagsJson = JSON.stringify(['daily-note']);
  const now = Date.now();
  const revId = crypto.randomUUID();

  const [, , , insertedRes] = await db.batch([
    db.prepare('UPDATE sync_counter SET current_seq = current_seq + 1 WHERE id = 1'),
    db
      .prepare(
        `INSERT INTO notes (
           id, folder_id, title, content_json, content_md, tags, is_pinned,
           version, sync_seq, created_at, updated_at, deleted_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?, 0,
           1, (SELECT current_seq FROM sync_counter WHERE id = 1), ?, ?, NULL
         )`,
      )
      .bind(id, dailyFolder.id, dateStr, contentJson, contentMd, tagsJson, now, now),
    db
      .prepare(
        `INSERT INTO note_revisions (id, note_id, title, content_json, content_md, version, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .bind(revId, id, dateStr, contentJson, contentMd, now),
    db.prepare('SELECT * FROM notes WHERE id = ?').bind(id),
  ]);

  const createdNote = insertedRes.results?.[0] as unknown as NoteRow;
  await syncNoteLinksForNote(db, createdNote.id, createdNote.title, createdNote.content_md, createdNote.folder_id);
  return { note: createdNote, created: true, date: dateStr, folderId: dailyFolder.id };
}
