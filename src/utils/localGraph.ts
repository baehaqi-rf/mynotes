import type {
  GraphEdge,
  GraphNode,
  KnowledgeGraphResponse,
} from '@shared/types';
import {
  buildNoteExcerpt,
  classifyParaCategory,
  extractWikilinks,
  normalizeWikiKey,
  resolveWikiLinkTarget,
} from '@shared/wikilinks';
import type { LocalFolder, LocalNote } from '@/db/dexie';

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
  const activeIdSet = new Set(activeNotes.map((n) => n.id));
  const candidates = activeNotes.map((n) => ({
    id: n.id,
    title: n.title,
    folder_id: n.folder_id,
    folder_path: n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '',
  }));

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
  for (const note of activeNotes) {
    if (!note.is_content_loaded) continue;
    locallyParsedIds.add(note.id);
    const links = extractWikilinks(note.content_md);
    for (const link of links) {
      const resolved = resolveWikiLinkTarget(link.target, candidates, note.folder_id);
      if (resolved) {
        addEdge(note.id, resolved.id, link.alias ?? undefined, link.contextSnippet);
      } else {
        const ghostId = `ghost::${normalizeWikiKey(link.target)}`;
        addEdge(note.id, ghostId, link.alias ?? undefined, link.contextSnippet, link.target);
      }
    }
  }

  // Fill in server edges for notes that haven't been lazy-loaded locally yet
  if (serverGraph) {
    for (const edge of serverGraph.edges) {
      if (edge.type !== 'wikilink') continue;
      if (locallyParsedIds.has(edge.source)) continue;
      if (!activeIdSet.has(edge.source)) continue;
      const ghostNode = edge.target.startsWith('ghost::')
        ? serverNodeById.get(edge.target)
        : undefined;
      addEdge(edge.source, edge.target, edge.label, edge.context, ghostNode?.title);
    }
  }

  const realNodes: GraphNode[] = activeNotes.map((n) => {
    const folderPath = n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '';
    const serverNode = serverNodeById.get(n.id);
    const excerpt = n.is_content_loaded
      ? buildNoteExcerpt(n.content_md, 140)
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
