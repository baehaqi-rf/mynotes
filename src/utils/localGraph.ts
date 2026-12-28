import type {
  GraphEdge,
  GraphNode,
  KnowledgeGraphResponse,
} from '@shared/types';
import {
  buildNoteExcerpt,
  classifyParaCategory,
  extractWikilinks,
  fuzzyWikiKey,
  normalizeWikiKey,
  type ExtractedWikiLink,
  type NoteResolutionCandidate,
} from '@shared/wikilinks';
import type { LocalFolder, LocalNote } from '@/db/dexie';

interface CachedNoteExtract {
  updatedAt: number;
  contentLength: number;
  links: ExtractedWikiLink[];
  excerpt: string;
}

const noteExtractCache = new Map<string, CachedNoteExtract>();
const MAX_EXTRACT_CACHE_SIZE = 2000;

function getCachedNoteExtract(note: LocalNote): CachedNoteExtract {
  const contentLength = note.content_md.length;
  const cached = noteExtractCache.get(note.id);
  if (cached && cached.updatedAt === note.updated_at && cached.contentLength === contentLength) {
    return cached;
  }

  if (noteExtractCache.size >= MAX_EXTRACT_CACHE_SIZE) {
    const oldestKey = noteExtractCache.keys().next().value;
    if (oldestKey !== undefined) {
      noteExtractCache.delete(oldestKey);
    }
  }

  const entry: CachedNoteExtract = {
    updatedAt: note.updated_at,
    contentLength,
    links: extractWikilinks(note.content_md),
    excerpt: buildNoteExcerpt(note.content_md, 140),
  };
  noteExtractCache.set(note.id, entry);
  return entry;
}

function pushCandidate(
  map: Map<string, NoteResolutionCandidate[]>,
  key: string,
  candidate: NoteResolutionCandidate,
): void {
  if (!key) return;
  const existing = map.get(key);
  if (existing) {
    existing.push(candidate);
  } else {
    map.set(key, [candidate]);
  }
}

function buildResolutionIndex(candidates: NoteResolutionCandidate[]) {
  const byFullPath = new Map<string, NoteResolutionCandidate[]>();
  const byPathSuffix = new Map<string, NoteResolutionCandidate[]>();
  const byNormTitle = new Map<string, NoteResolutionCandidate[]>();
  const byFuzzyTitle = new Map<string, NoteResolutionCandidate[]>();

  for (const c of candidates) {
    const normTitle = normalizeWikiKey(c.title);
    pushCandidate(byNormTitle, normTitle, c);

    const fuzzy = fuzzyWikiKey(c.title);
    if (fuzzy.length >= 2) {
      pushCandidate(byFuzzyTitle, fuzzy, c);
    }

    const fullPath = c.folder_path
      ? normalizeWikiKey(`${c.folder_path}/${c.title}`)
      : normTitle;
    pushCandidate(byFullPath, fullPath, c);

    if (fullPath.includes('/')) {
      const parts = fullPath.split('/');
      // Index every trailing suffix segment (e.g. "folder/title", "sub/folder/title")
      for (let i = 1; i < parts.length - 1; i++) {
        pushCandidate(byPathSuffix, parts.slice(i).join('/'), c);
      }
    }
  }

  return (target: string, sourceFolderId?: string | null): NoteResolutionCandidate | null => {
    const norm = normalizeWikiKey(target);
    if (!norm) return null;

    // 1. Folder-path disambiguation if target contains `/`
    if (norm.includes('/')) {
      const exactPath = byFullPath.get(norm);
      if (exactPath && exactPath.length > 0) return exactPath[0];
      const suffixPath = byPathSuffix.get(norm);
      if (suffixPath && suffixPath.length > 0) return suffixPath[0];
    }

    // 2. Exact normalized title match
    const exactMatches = byNormTitle.get(norm);
    if (exactMatches && exactMatches.length > 0) {
      if (exactMatches.length === 1) return exactMatches[0];
      if (sourceFolderId) {
        const sameFolder = exactMatches.find((c) => c.folder_id === sourceFolderId);
        if (sameFolder) return sameFolder;
      }
      return exactMatches[0];
    }

    // 3. Fuzzy punctuation-insensitive fallback
    const fuzzy = fuzzyWikiKey(target);
    if (fuzzy.length >= 2) {
      const fuzzyMatches = byFuzzyTitle.get(fuzzy);
      if (fuzzyMatches && fuzzyMatches.length > 0) {
        if (fuzzyMatches.length === 1) return fuzzyMatches[0];
        if (sourceFolderId) {
          const sameFolder = fuzzyMatches.find((c) => c.folder_id === sourceFolderId);
          if (sameFolder) return sameFolder;
        }
      }
    }

    return null;
  };
}

export function buildLocalFolderPathMap(folders: LocalFolder[]): Map<string, string> {
  const byId = new Map<string, LocalFolder>();
  for (const f of folders) {
    if (f.deleted_at === null) byId.set(f.id, f);
  }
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
  for (const id of byId.keys()) {
    resolve(id);
  }
  return cache;
}

/**
 * Merges the server-indexed Knowledge Graph (so lazy-loaded notes on fresh devices have 100%
 * complete edges immediately) with live local Dexie edits (for 0ms real-time updates while typing).
 */
export function buildHybridKnowledgeGraph(
  notes: LocalNote[],
  folderPaths: Map<string, string>,
  serverGraph: KnowledgeGraphResponse | null,
): KnowledgeGraphResponse {
  const activeNotes = notes.filter((n) => n.deleted_at === null);
  const activeIdSet = new Set<string>();
  const activeNoteById = new Map<string, LocalNote>();
  const candidates: NoteResolutionCandidate[] = [];
  for (const n of activeNotes) {
    activeIdSet.add(n.id);
    activeNoteById.set(n.id, n);
    candidates.push({
      id: n.id,
      title: n.title,
      folder_id: n.folder_id,
      folder_path: n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '',
    });
  }
  const resolveTarget = buildResolutionIndex(candidates);

  const serverNodeById = new Map<string, GraphNode>();
  if (serverGraph) {
    for (const sn of serverGraph.nodes) {
      serverNodeById.set(sn.id, sn);
    }
  }

  const edges: GraphEdge[] = [];
  const edgeSeen = new Set<string>();
  const ghostMap = new Map<string, GraphNode>();
  const degreeMap = new Map<string, number>();

  const addEdge = (
    source: string,
    target: string,
    label?: string,
    context?: string,
    ghostTitle?: string,
  ) => {
    if (source === target || !activeIdSet.has(source)) return;
    if (!activeIdSet.has(target) && target.startsWith('ghost::')) {
      if (!ghostMap.has(target)) {
        ghostMap.set(target, {
          id: target,
          title: ghostTitle || target.replace(/^ghost::/, ''),
          folder_id: null,
          folder_path: '',
          para_category: 'other',
          tags: [],
          is_ghost: true,
          is_pinned: false,
          updated_at: Date.now(),
          excerpt: 'Catatan belum dibuat — klik untuk langsung membuat.',
          link_count: 0,
        });
      }
    } else if (!activeIdSet.has(target)) {
      return;
    }

    const dedupe = `${source}-->${target}`;
    if (edgeSeen.has(dedupe)) return;
    edgeSeen.add(dedupe);
    edges.push({ source, target, type: 'wikilink', label, context });
    degreeMap.set(source, (degreeMap.get(source) ?? 0) + 1);
    degreeMap.set(target, (degreeMap.get(target) ?? 0) + 1);
  };

  // Track notes whose content is loaded locally so we compute fresh 0ms edges for them
  const locallyParsedIds = new Set<string>();
  const localExcerptById = new Map<string, string>();
  for (const note of activeNotes) {
    if (!note.is_content_loaded) continue;
    locallyParsedIds.add(note.id);
    const extract = getCachedNoteExtract(note);
    localExcerptById.set(note.id, extract.excerpt);
    for (const link of extract.links) {
      const resolved = resolveTarget(link.target, note.folder_id);
      if (resolved) {
        addEdge(note.id, resolved.id, link.alias ?? undefined, link.contextSnippet);
      } else {
        const ghostId = `ghost::${normalizeWikiKey(link.target)}`;
        addEdge(note.id, ghostId, link.alias ?? undefined, link.contextSnippet, link.target);
      }
    }
  }

  // Fill in server edges for notes that haven't been lazy-loaded locally yet,
  // re-resolving ghost:: targets against newly created local notes to prevent duplicate nodes.
  if (serverGraph) {
    for (const edge of serverGraph.edges) {
      if (edge.type !== 'wikilink') continue;
      if (locallyParsedIds.has(edge.source)) continue;
      if (!activeIdSet.has(edge.source)) continue;
      if (edge.target.startsWith('ghost::')) {
        const ghostNode = serverNodeById.get(edge.target);
        const ghostTarget = ghostNode?.title || edge.target.slice('ghost::'.length);
        const sourceNote = activeNoteById.get(edge.source);
        const resolved = resolveTarget(ghostTarget, sourceNote?.folder_id ?? null);
        if (resolved) {
          addEdge(edge.source, resolved.id, edge.label, edge.context);
          continue;
        }
        addEdge(edge.source, edge.target, edge.label, edge.context, ghostNode?.title);
        continue;
      }
      addEdge(edge.source, edge.target, edge.label, edge.context);
    }
  }

  const realNodes: GraphNode[] = activeNotes.map((n) => {
    const folderPath = n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '';
    const serverNode = serverNodeById.get(n.id);
    const excerpt = n.is_content_loaded
      ? localExcerptById.get(n.id) ?? ''
      : serverNode?.excerpt ?? '';
    return {
      id: n.id,
      title: n.title,
      folder_id: n.folder_id,
      folder_path: folderPath,
      para_category: classifyParaCategory(folderPath, n.title),
      tags: n.tags,
      is_ghost: false,
      is_pinned: n.is_pinned,
      updated_at: n.updated_at,
      excerpt,
      link_count: degreeMap.get(n.id) ?? 0,
    };
  });

  const ghostNodes: GraphNode[] = Array.from(ghostMap.values()).map((g) => ({
    ...g,
    link_count: degreeMap.get(g.id) ?? 0,
  }));

  return {
    nodes: [...realNodes, ...ghostNodes],
    edges,
    stats: {
      total_notes: realNodes.length,
      total_links: edges.length,
      ghost_links: ghostNodes.length,
      orphan_count: realNodes.filter((n) => n.link_count === 0).length,
    },
  };
}
