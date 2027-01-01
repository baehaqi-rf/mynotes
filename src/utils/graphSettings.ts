import type { GraphEdge, GraphNode, ParaCategory } from '@shared/types';
import type { OutlineHeading } from '@shared/wikilinks';

export interface ObsidianGraphNode extends GraphNode {
  is_tag?: boolean;
  is_folder?: boolean;
}

export interface ObsidianGraphSettings {
  // Filters
  searchQuery: string;
  showFolders: boolean;
  showTags: boolean;
  existingOnly: boolean;
  showOrphans: boolean;
  showFolderClusters: boolean;
  // Local-only filters
  depth: 1 | 2 | 3;
  showIncoming: boolean;
  showOutgoing: boolean;
  showNeighborLinks: boolean;
  // Groups
  colorByPara: boolean;
  paraFilter: ParaCategory | 'all';
  // Display
  showArrows: boolean;
  textFadeThreshold: number; // -3 (always show) to 3 (only zoomed in)
  nodeSize: number; // 0.5 to 2.2
  linkThickness: number; // 0.5 to 2.5
  // Forces
  centerForce: number; // 0.05 to 1.0
  repelForce: number; // 0.2 to 2.0
  linkForce: number; // 0.1 to 1.0
  linkDistance: number; // 40 to 240
}

export const DEFAULT_GLOBAL_GRAPH_SETTINGS: ObsidianGraphSettings = {
  searchQuery: '',
  showFolders: true,
  showTags: true,
  existingOnly: false,
  showOrphans: true,
  showFolderClusters: false,
  depth: 1,
  showIncoming: true,
  showOutgoing: true,
  showNeighborLinks: true,
  colorByPara: true,
  paraFilter: 'all',
  showArrows: false,
  textFadeThreshold: -0.5,
  nodeSize: 1.05,
  linkThickness: 1.0,
  centerForce: 0.48,
  repelForce: 1.05,
  linkForce: 0.58,
  linkDistance: 96,
};

export const DEFAULT_LOCAL_GRAPH_SETTINGS: ObsidianGraphSettings = {
  searchQuery: '',
  showFolders: false,
  showTags: false,
  existingOnly: false,
  showOrphans: true,
  showFolderClusters: false,
  depth: 1,
  showIncoming: true,
  showOutgoing: true,
  showNeighborLinks: true,
  colorByPara: true,
  paraFilter: 'all',
  showArrows: false,
  textFadeThreshold: -1.5,
  nodeSize: 1.05,
  linkThickness: 1.0,
  centerForce: 0.65,
  repelForce: 0.9,
  linkForce: 0.65,
  linkDistance: 84,
};

const GLOBAL_SETTINGS_KEY = 'osmium-second-brain-global-v2';
const LOCAL_SETTINGS_KEY = 'osmium-second-brain-local-v2';

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}

export function loadObsidianGraphSettings(mode: 'local' | 'full'): ObsidianGraphSettings {
  const defaults =
    mode === 'local' ? DEFAULT_LOCAL_GRAPH_SETTINGS : DEFAULT_GLOBAL_GRAPH_SETTINGS;
  const key = mode === 'local' ? LOCAL_SETTINGS_KEY : GLOBAL_SETTINGS_KEY;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { ...defaults };
    const parsed = JSON.parse(raw) as Partial<ObsidianGraphSettings>;
    const rawDepth = parsed.depth;
    const depth: 1 | 2 | 3 = rawDepth === 2 || rawDepth === 3 ? rawDepth : 1;
    const validPara = new Set<string>([
      'all',
      'projects',
      'areas',
      'resources',
      'archives',
      'daily',
      'other',
    ]);
    return {
      searchQuery: '',
      showFolders:
        typeof parsed.showFolders === 'boolean' ? parsed.showFolders : defaults.showFolders,
      showTags: typeof parsed.showTags === 'boolean' ? parsed.showTags : defaults.showTags,
      existingOnly:
        typeof parsed.existingOnly === 'boolean' ? parsed.existingOnly : defaults.existingOnly,
      showOrphans:
        typeof parsed.showOrphans === 'boolean' ? parsed.showOrphans : defaults.showOrphans,
      showFolderClusters:
        typeof parsed.showFolderClusters === 'boolean'
          ? parsed.showFolderClusters
          : defaults.showFolderClusters,
      depth,
      showIncoming:
        typeof parsed.showIncoming === 'boolean' ? parsed.showIncoming : defaults.showIncoming,
      showOutgoing:
        typeof parsed.showOutgoing === 'boolean' ? parsed.showOutgoing : defaults.showOutgoing,
      showNeighborLinks:
        typeof parsed.showNeighborLinks === 'boolean'
          ? parsed.showNeighborLinks
          : defaults.showNeighborLinks,
      colorByPara:
        typeof parsed.colorByPara === 'boolean' ? parsed.colorByPara : defaults.colorByPara,
      paraFilter:
        typeof parsed.paraFilter === 'string' && validPara.has(parsed.paraFilter)
          ? (parsed.paraFilter as ParaCategory | 'all')
          : defaults.paraFilter,
      showArrows:
        typeof parsed.showArrows === 'boolean' ? parsed.showArrows : defaults.showArrows,
      textFadeThreshold: clampNumber(
        parsed.textFadeThreshold,
        -3,
        3,
        defaults.textFadeThreshold,
      ),
      nodeSize: clampNumber(parsed.nodeSize, 0.5, 2.2, defaults.nodeSize),
      linkThickness: clampNumber(parsed.linkThickness, 0.5, 2.5, defaults.linkThickness),
      centerForce: clampNumber(parsed.centerForce, 0.05, 1.0, defaults.centerForce),
      repelForce: clampNumber(parsed.repelForce, 0.2, 2.0, defaults.repelForce),
      linkForce: clampNumber(parsed.linkForce, 0.1, 1.0, defaults.linkForce),
      linkDistance: clampNumber(parsed.linkDistance, 40, 240, defaults.linkDistance),
    };
  } catch {
    return { ...defaults };
  }
}

export function saveObsidianGraphSettings(
  mode: 'local' | 'full',
  settings: ObsidianGraphSettings,
): void {
  const key = mode === 'local' ? LOCAL_SETTINGS_KEY : GLOBAL_SETTINGS_KEY;
  try {
    const { searchQuery: _ignoreSearch, ...persistable } = settings;
    localStorage.setItem(key, JSON.stringify(persistable));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Obsidian-style graph search syntax:
 * - Plain terms match title, folder path, or tags
 * - `path:<text>` or `path:"1 - Projects"` matches folder path
 * - `tag:#<name>` or `#<name>` matches tags
 * - `-<term>` excludes matching nodes
 * - Quoted strings `"foo bar"` match as a single token
 */
export function matchesObsidianQuery(node: ObsidianGraphNode, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;

  const tokens: string[] = [];
  const tokenRegex = /(-?(?:(?:path|tag):)?(?:"[^"]*"|\S+))/gi;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(trimmed)) !== null) {
    tokens.push(m[1]);
  }
  if (tokens.length === 0) return true;

  const titleLower = node.title.toLowerCase();
  const pathLower = node.folder_path.toLowerCase();
  const tagsLower = node.tags.map((t) => t.toLowerCase());

  for (const rawToken of tokens) {
    const negated = rawToken.startsWith('-') && rawToken.length > 1;
    const unprefixed = (negated ? rawToken.slice(1) : rawToken).toLowerCase();
    if (!unprefixed) continue;

    let matched = false;
    if (unprefixed.startsWith('path:')) {
      const target = unprefixed.slice(5).replace(/^"|"$/g, '');
      matched = target.length > 0 ? pathLower.includes(target) : true;
    } else if (unprefixed.startsWith('tag:')) {
      const target = unprefixed.slice(4).replace(/^"|"$/g, '').replace(/^#/, '');
      matched = node.is_tag
        ? titleLower.replace(/^#/, '').includes(target)
        : tagsLower.some((t) => t.includes(target));
    } else if (unprefixed.startsWith('#')) {
      const target = unprefixed.slice(1).replace(/^"|"$/g, '');
      matched = node.is_tag
        ? titleLower.replace(/^#/, '').includes(target)
        : tagsLower.some((t) => t.includes(target));
    } else {
      const token = unprefixed.replace(/^"|"$/g, '');
      matched =
        titleLower.includes(token) ||
        pathLower.includes(token) ||
        tagsLower.some((t) => t.includes(token));
    }

    if (negated ? matched : !matched) {
      return false;
    }
  }

  return true;
}

export interface ObsidianGraphBuildResult {
  visibleNodes: ObsidianGraphNode[];
  displayEdges: GraphEdge[];
  adjacency: Map<string, Set<string>>;
}

/**
 * Computes the Obsidian-filtered graph dataset for both Global and Local Second Brain modes.
 */
export function buildObsidianGraphData(
  nodes: GraphNode[],
  edges: GraphEdge[],
  mode: 'local' | 'full',
  activeNoteId: string | null | undefined,
  settings: ObsidianGraphSettings,
): ObsidianGraphBuildResult {
  let workingNodes: ObsidianGraphNode[] = nodes.map((n) => ({ ...n }));
  let workingEdges: GraphEdge[] = edges.filter((e) => e.source !== e.target);

  // 1. Existing files only (hide ghost/unresolved links)
  if (settings.existingOnly) {
    workingNodes = workingNodes.filter((n) => !n.is_ghost);
  }

  // 2. Synthesize Folder Hub nodes when Folders toggle is enabled (connects notes to their folder constellation)
  if (settings.showFolders) {
    const folderNodesMap = new Map<
      string,
      { label: string; fullPath: string; para: ParaCategory; count: number }
    >();
    const folderEdges: GraphEdge[] = [];
    const seenFolderPairs = new Set<string>();

    for (const n of workingNodes) {
      if (n.is_ghost || n.is_tag || !n.folder_path) continue;
      const segments = n.folder_path
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      if (segments.length === 0) continue;

      let prevFolderNodeId: string | null = null;
      let accPath = '';
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        accPath = accPath ? `${accPath} / ${seg}` : seg;
        const folderNodeId = `folder::${accPath.toLowerCase()}`;
        const existing = folderNodesMap.get(folderNodeId);
        if (existing) {
          if (i === segments.length - 1) existing.count += 1;
        } else {
          folderNodesMap.set(folderNodeId, {
            label: seg,
            fullPath: accPath,
            para: n.para_category,
            count: i === segments.length - 1 ? 1 : 0,
          });
        }
        if (prevFolderNodeId) {
          const pairKey = `${prevFolderNodeId}->${folderNodeId}`;
          if (!seenFolderPairs.has(pairKey)) {
            seenFolderPairs.add(pairKey);
            folderEdges.push({ source: prevFolderNodeId, target: folderNodeId, type: 'folder' });
          }
        }
        prevFolderNodeId = folderNodeId;
      }

      if (prevFolderNodeId) {
        folderEdges.push({ source: prevFolderNodeId, target: n.id, type: 'folder' });
      }
    }

    const folderHubNodes: ObsidianGraphNode[] = [];
    for (const [folderNodeId, info] of folderNodesMap.entries()) {
      folderHubNodes.push({
        id: folderNodeId,
        title: info.label,
        folder_id: null,
        folder_path: info.fullPath,
        para_category: info.para,
        tags: [],
        is_ghost: false,
        is_folder: true,
        is_pinned: false,
        updated_at: 0,
        excerpt: `Folder ${info.fullPath}`,
        link_count: info.count,
      });
    }

    workingNodes = [...workingNodes, ...folderHubNodes];
    workingEdges = [...workingEdges, ...folderEdges];
  }

  // 3. Synthesize Obsidian #tag nodes when Tags filter is enabled
  if (settings.showTags) {
    const tagCounts = new Map<string, number>();
    const tagEdges: GraphEdge[] = [];
    for (const n of workingNodes) {
      if (n.is_ghost || n.is_folder) continue;
      const seenTags = new Set<string>();
      for (const rawTag of n.tags) {
        const clean = rawTag.trim().replace(/^#/, '');
        if (!clean) continue;
        const norm = clean.toLowerCase();
        if (seenTags.has(norm)) continue;
        seenTags.add(norm);
        const tagId = `tag::${norm}`;
        tagCounts.set(tagId, (tagCounts.get(tagId) ?? 0) + 1);
        tagEdges.push({ source: n.id, target: tagId, type: 'tag', label: `#${clean}` });
      }
    }
    const tagNodes: ObsidianGraphNode[] = [];
    for (const [tagId, count] of tagCounts.entries()) {
      const label = tagId.slice('tag::'.length);
      tagNodes.push({
        id: tagId,
        title: `#${label}`,
        folder_id: null,
        folder_path: '',
        para_category: 'other',
        tags: [label],
        is_ghost: false,
        is_tag: true,
        is_pinned: false,
        updated_at: 0,
        excerpt: `Tag #${label} · ${count} catatan`,
        link_count: count,
      });
    }
    workingNodes = [...workingNodes, ...tagNodes];
    workingEdges = [...workingEdges, ...tagEdges];
  }

  // 4. Optional subtle folder cluster links (star topology when Folders hub nodes are off)
  if (settings.showFolderClusters && !settings.showFolders) {
    const existingPairs = new Set<string>();
    for (const e of workingEdges) {
      const k = e.source < e.target ? `${e.source}::${e.target}` : `${e.target}::${e.source}`;
      existingPairs.add(k);
    }
    const byFolder = new Map<string, ObsidianGraphNode[]>();
    for (const n of workingNodes) {
      if (n.is_ghost || n.is_tag || n.is_folder || !n.folder_id) continue;
      const list = byFolder.get(n.folder_id);
      if (list) list.push(n);
      else byFolder.set(n.folder_id, [n]);
    }
    for (const members of byFolder.values()) {
      if (members.length < 2) continue;
      members.sort((a, b) => b.link_count - a.link_count || b.updated_at - a.updated_at);
      const hub = members[0];
      for (let i = 1; i < Math.min(members.length, 24); i++) {
        const m = members[i];
        const k = hub.id < m.id ? `${hub.id}::${m.id}` : `${m.id}::${hub.id}`;
        if (existingPairs.has(k)) continue;
        existingPairs.add(k);
        workingEdges.push({ source: hub.id, target: m.id, type: 'folder' });
      }
    }
  }

  // 5. Filter edges to currently surviving node IDs
  const nodeById = new Map(workingNodes.map((n) => [n.id, n]));
  workingEdges = workingEdges.filter(
    (e) => nodeById.has(e.source) && nodeById.has(e.target),
  );

  // 6. Local Graph mode: always stay scoped to activeNoteId (return empty if note is missing/trashed)
  if (mode === 'local') {
    if (!activeNoteId || !nodeById.has(activeNoteId)) {
      return { visibleNodes: [], displayEdges: [], adjacency: new Map() };
    }

    const outgoing = new Map<string, GraphEdge[]>();
    const incoming = new Map<string, GraphEdge[]>();
    for (const e of workingEdges) {
      const outList = outgoing.get(e.source);
      if (outList) outList.push(e);
      else outgoing.set(e.source, [e]);
      const inList = incoming.get(e.target);
      if (inList) inList.push(e);
      else incoming.set(e.target, [e]);
    }

    const nodeDepth = new Map<string, number>([[activeNoteId, 0]]);
    let frontier = [activeNoteId];
    const maxDepth = settings.depth;

    for (let step = 0; step < maxDepth && frontier.length > 0; step++) {
      const nextFrontier: string[] = [];
      for (const cur of frontier) {
        for (const e of outgoing.get(cur) ?? []) {
          const allowEdge =
            e.type === 'tag' || e.type === 'folder' || settings.showOutgoing;
          if (!allowEdge) continue;
          if (!nodeDepth.has(e.target)) {
            nodeDepth.set(e.target, step + 1);
            nextFrontier.push(e.target);
          }
        }
        for (const e of incoming.get(cur) ?? []) {
          const allowEdge =
            e.type === 'tag' || e.type === 'folder' || settings.showIncoming;
          if (!allowEdge) continue;
          if (!nodeDepth.has(e.source)) {
            nodeDepth.set(e.source, step + 1);
            nextFrontier.push(e.source);
          }
        }
      }
      frontier = nextFrontier;
    }

    workingNodes = workingNodes.filter((n) => nodeDepth.has(n.id));
    workingEdges = workingEdges.filter((e) => {
      const dSource = nodeDepth.get(e.source);
      const dTarget = nodeDepth.get(e.target);
      if (dSource === undefined || dTarget === undefined) return false;
      if (e.type === 'wikilink') {
        if (e.source === activeNoteId && !settings.showOutgoing) return false;
        if (e.target === activeNoteId && !settings.showIncoming) return false;
      }
      if (!settings.showNeighborLinks && dSource > 0 && dTarget > 0 && dSource === dTarget) {
        return false;
      }
      return true;
    });
  } else {
    // Global mode filters
    // 6a. PARA group filter (O(N + E) via nodeById Map)
    if (settings.paraFilter !== 'all') {
      const matched = new Set(
        workingNodes
          .filter(
            (n) =>
              !n.is_ghost &&
              !n.is_tag &&
              !n.is_folder &&
              n.para_category === settings.paraFilter,
          )
          .map((n) => n.id),
      );
      const keep = new Set(matched);
      for (const e of workingEdges) {
        if (matched.has(e.source)) {
          const targetNode = nodeById.get(e.target);
          if (targetNode && (targetNode.is_ghost || targetNode.is_tag || targetNode.is_folder)) {
            keep.add(e.target);
          }
        } else if (matched.has(e.target)) {
          const sourceNode = nodeById.get(e.source);
          if (sourceNode && (sourceNode.is_ghost || sourceNode.is_tag || sourceNode.is_folder)) {
            keep.add(e.source);
          }
        }
      }
      workingNodes = workingNodes.filter((n) => keep.has(n.id));
      workingEdges = workingEdges.filter((e) => keep.has(e.source) && keep.has(e.target));
    }

    // 6b. Obsidian search filter
    if (settings.searchQuery.trim()) {
      const matchedIds = new Set(
        workingNodes
          .filter((n) => matchesObsidianQuery(n, settings.searchQuery))
          .map((n) => n.id),
      );
      workingNodes = workingNodes.filter((n) => matchedIds.has(n.id));
      workingEdges = workingEdges.filter(
        (e) => matchedIds.has(e.source) && matchedIds.has(e.target),
      );
    }

    // 6c. Orphans filter (nodes with 0 visible edges)
    if (!settings.showOrphans) {
      const connected = new Set<string>();
      for (const e of workingEdges) {
        connected.add(e.source);
        connected.add(e.target);
      }
      workingNodes = workingNodes.filter(
        (n) => connected.has(n.id) || n.id === activeNoteId,
      );
    }
  }

  // Recompute visible degree & adjacency map cleanly
  const adjacency = new Map<string, Set<string>>();
  for (const e of workingEdges) {
    let sa = adjacency.get(e.source);
    if (!sa) {
      sa = new Set();
      adjacency.set(e.source, sa);
    }
    sa.add(e.target);
    let ta = adjacency.get(e.target);
    if (!ta) {
      ta = new Set();
      adjacency.set(e.target, ta);
    }
    ta.add(e.source);
  }

  const finalNodes = workingNodes.map((n) => ({
    ...n,
    link_count: adjacency.get(n.id)?.size ?? 0,
  }));

  return {
    visibleNodes: finalNodes,
    displayEdges: workingEdges,
    adjacency,
  };
}

export interface OutlineTreeItem {
  heading: OutlineHeading;
  children: OutlineTreeItem[];
}

export function buildOutlineTree(headings: OutlineHeading[]): OutlineTreeItem[] {
  const roots: OutlineTreeItem[] = [];
  const stack: OutlineTreeItem[] = [];

  for (const heading of headings) {
    const item: OutlineTreeItem = { heading, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].heading.level >= heading.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(item);
    } else {
      stack[stack.length - 1].children.push(item);
    }
    stack.push(item);
  }

  return roots;
}

export function computeLabelOpacity(
  scale: number,
  textFadeThreshold: number,
  isEmphasized: boolean,
  isLocal: boolean,
): number {
  if (isEmphasized) return 1;
  if (textFadeThreshold <= -2.9) return 0.92;
  const baseCutoff = isLocal ? 0.5 : 0.72;
  const cutoff = Math.max(0.18, baseCutoff + textFadeThreshold * 0.36);
  const fadeBand = 0.42;
  const t = (scale - (cutoff - fadeBand * 0.5)) / fadeBand;
  return Math.max(0, Math.min(0.94, t));
}
