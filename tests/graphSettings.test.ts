import { describe, expect, it } from 'vitest';
import type { GraphEdge, GraphNode } from '@shared/types';
import {
  buildObsidianGraphData,
  buildOutlineTree,
  computeLabelOpacity,
  DEFAULT_GLOBAL_GRAPH_SETTINGS,
  DEFAULT_LOCAL_GRAPH_SETTINGS,
  matchesObsidianQuery,
} from '@/utils/graphSettings';

const sampleNodes: GraphNode[] = [
  {
    id: 'n1',
    title: 'Project Alpha',
    folder_id: 'f1',
    folder_path: '1 - Projects',
    para_category: 'projects',
    tags: ['prd', 'roadmap'],
    is_ghost: false,
    is_pinned: false,
    updated_at: 1000,
    excerpt: 'Alpha overview',
    link_count: 2,
  },
  {
    id: 'n2',
    title: 'Architecture Spec',
    folder_id: 'f1',
    folder_path: '1 - Projects',
    para_category: 'projects',
    tags: ['prd'],
    is_ghost: false,
    is_pinned: false,
    updated_at: 2000,
    excerpt: 'Spec details',
    link_count: 2,
  },
  {
    id: 'n3',
    title: 'Database Design',
    folder_id: 'f2',
    folder_path: '3 - Resources',
    para_category: 'resources',
    tags: ['sql'],
    is_ghost: false,
    is_pinned: false,
    updated_at: 3000,
    excerpt: 'SQL notes',
    link_count: 1,
  },
  {
    id: 'n4',
    title: 'Orphan Idea',
    folder_id: null,
    folder_path: '',
    para_category: 'other',
    tags: [],
    is_ghost: false,
    is_pinned: false,
    updated_at: 4000,
    excerpt: 'Standalone',
    link_count: 0,
  },
  {
    id: 'ghost::missing note',
    title: 'Missing Note',
    folder_id: null,
    folder_path: '',
    para_category: 'other',
    tags: [],
    is_ghost: true,
    is_pinned: false,
    updated_at: 5000,
    excerpt: 'Not created yet',
    link_count: 1,
  },
];

const sampleEdges: GraphEdge[] = [
  { source: 'n1', target: 'n2', type: 'wikilink' },
  { source: 'n2', target: 'n3', type: 'wikilink' },
  { source: 'n1', target: 'ghost::missing note', type: 'wikilink' },
];

describe('Obsidian Graph Settings & Filtering', () => {
  it('supports Obsidian search operators (path:, #tag, -exclude, quoted phrases, quoted path)', () => {
    expect(matchesObsidianQuery(sampleNodes[0], 'alpha')).toBe(true);
    expect(matchesObsidianQuery(sampleNodes[0], 'path:projects #prd')).toBe(true);
    expect(matchesObsidianQuery(sampleNodes[0], 'path:"1 - Projects"')).toBe(true);
    expect(matchesObsidianQuery(sampleNodes[0], '-path:"3 - Resources"')).toBe(true);
    expect(matchesObsidianQuery(sampleNodes[0], 'path:projects -roadmap')).toBe(false);
    expect(matchesObsidianQuery(sampleNodes[1], '"architecture spec"')).toBe(true);
    expect(matchesObsidianQuery(sampleNodes[2], 'tag:#sql')).toBe(true);
    expect(matchesObsidianQuery(sampleNodes[2], 'tag:#prd')).toBe(false);
  });

  it('hides orphans and ghost nodes when configured in global mode', () => {
    const res = buildObsidianGraphData(sampleNodes, sampleEdges, 'full', null, {
      ...DEFAULT_GLOBAL_GRAPH_SETTINGS,
      showFolders: false,
      showTags: false,
      existingOnly: true,
      showOrphans: false,
    });
    const ids = res.visibleNodes.map((n) => n.id);
    expect(ids).toEqual(['n1', 'n2', 'n3']);
    expect(res.displayEdges).toHaveLength(2);
  });

  it('synthesizes Folder Hub nodes connecting notes inside the same folder', () => {
    const res = buildObsidianGraphData(sampleNodes, sampleEdges, 'full', null, {
      ...DEFAULT_GLOBAL_GRAPH_SETTINGS,
      showFolders: true,
      showTags: false,
    });
    const folderHubs = res.visibleNodes.filter((n) => n.is_folder);
    expect(folderHubs.map((f) => f.title).sort()).toEqual(['1 - Projects', '3 - Resources']);
    const projectsHub = folderHubs.find((f) => f.title === '1 - Projects');
    expect(projectsHub?.link_count).toBe(2);
  });

  it('synthesizes #tag nodes when showTags is enabled', () => {
    const res = buildObsidianGraphData(sampleNodes, sampleEdges, 'full', null, {
      ...DEFAULT_GLOBAL_GRAPH_SETTINGS,
      showFolders: false,
      showTags: true,
    });
    const tagNodes = res.visibleNodes.filter((n) => n.is_tag);
    expect(tagNodes.map((n) => n.title).sort()).toEqual(['#prd', '#roadmap', '#sql']);
    const prdNode = tagNodes.find((n) => n.title === '#prd');
    expect(prdNode?.link_count).toBe(2);
  });

  it('traverses local graph by configurable N-hop depth and direction', () => {
    const d1 = buildObsidianGraphData(sampleNodes, sampleEdges, 'local', 'n1', {
      ...DEFAULT_LOCAL_GRAPH_SETTINGS,
      depth: 1,
    });
    expect(d1.visibleNodes.map((n) => n.id).sort()).toEqual([
      'ghost::missing note',
      'n1',
      'n2',
    ]);

    const d2 = buildObsidianGraphData(sampleNodes, sampleEdges, 'local', 'n1', {
      ...DEFAULT_LOCAL_GRAPH_SETTINGS,
      depth: 2,
    });
    expect(d2.visibleNodes.map((n) => n.id).sort()).toEqual([
      'ghost::missing note',
      'n1',
      'n2',
      'n3',
    ]);

    const incomingOnly = buildObsidianGraphData(sampleNodes, sampleEdges, 'local', 'n2', {
      ...DEFAULT_LOCAL_GRAPH_SETTINGS,
      depth: 1,
      showIncoming: true,
      showOutgoing: false,
    });
    expect(incomingOnly.visibleNodes.map((n) => n.id).sort()).toEqual(['n1', 'n2']);
    expect(incomingOnly.displayEdges).toHaveLength(1);
  });

  it('returns an empty local graph for a trashed/missing activeNoteId instead of leaking Global Graph', () => {
    const res = buildObsidianGraphData(sampleNodes, sampleEdges, 'local', 'trashed-note-id', {
      ...DEFAULT_LOCAL_GRAPH_SETTINGS,
    });
    expect(res.visibleNodes).toEqual([]);
    expect(res.displayEdges).toEqual([]);
  });

  it('keeps depth 2 tree edges when showNeighborLinks is false and keeps tag nodes when showOutgoing is false', () => {
    const d2NoPeer = buildObsidianGraphData(sampleNodes, sampleEdges, 'local', 'n1', {
      ...DEFAULT_LOCAL_GRAPH_SETTINGS,
      depth: 2,
      showNeighborLinks: false,
    });
    expect(d2NoPeer.visibleNodes.map((n) => n.id)).toContain('n3');
    expect(d2NoPeer.displayEdges.some((e) => e.source === 'n2' && e.target === 'n3')).toBe(true);

    const tagsWithoutOutgoing = buildObsidianGraphData(sampleNodes, sampleEdges, 'local', 'n1', {
      ...DEFAULT_LOCAL_GRAPH_SETTINGS,
      showTags: true,
      showOutgoing: false,
      showIncoming: true,
    });
    expect(tagsWithoutOutgoing.visibleNodes.some((n) => n.id === 'tag::prd')).toBe(true);
  });

  it('builds hierarchical outline tree cleanly', () => {
    const tree = buildOutlineTree([
      { level: 1, text: 'Intro', index: 0 },
      { level: 2, text: 'Goals', index: 1 },
      { level: 3, text: 'Metrics', index: 2 },
      { level: 2, text: 'Scope', index: 3 },
      { level: 1, text: 'Design', index: 4 },
    ]);
    expect(tree).toHaveLength(2);
    expect(tree[0].heading.text).toBe('Intro');
    expect(tree[0].children).toHaveLength(2);
    expect(tree[0].children[0].children[0].heading.text).toBe('Metrics');
    expect(tree[1].heading.text).toBe('Design');
  });

  it('computes smooth zoom-dependent label opacity', () => {
    expect(computeLabelOpacity(0.3, 0, true, false)).toBe(1);
    expect(computeLabelOpacity(0.3, -3, false, false)).toBeGreaterThan(0.8);
    expect(computeLabelOpacity(0.3, 2, false, false)).toBe(0);
    expect(computeLabelOpacity(1.6, 0, false, false)).toBeGreaterThan(0.8);
  });
});
