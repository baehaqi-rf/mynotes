import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Brain,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FilePlus2,
  FileText,
  Link2,
  ListTree,
  Maximize2,
  Search,
  WifiOff,
  X,
} from 'lucide-react';
import type { KnowledgeGraphResponse, NoteLinksResponse } from '@shared/types';
import { extractMarkdownOutline } from '@shared/wikilinks';
import type { LocalNote } from '@/db/dexie';
import { NeuronGraph } from '@/components/NeuronGraph';
import { GraphSettingsPanel } from '@/components/GraphSettingsPanel';
import {
  buildOutlineTree,
  DEFAULT_GLOBAL_GRAPH_SETTINGS,
  DEFAULT_LOCAL_GRAPH_SETTINGS,
  loadObsidianGraphSettings,
  saveObsidianGraphSettings,
  type ObsidianGraphSettings,
  type OutlineTreeItem,
} from '@/utils/graphSettings';

export type InspectorTab = 'graph' | 'backlinks' | 'outgoing' | 'outline';
export type NoteLinksStatus = 'loading' | 'ready' | 'offline' | 'error';

interface RightInspectorPanelProps {
  open: boolean;
  activeNote: LocalNote | null;
  graphMode?: 'local' | 'full';
  graph: KnowledgeGraphResponse;
  noteLinks: NoteLinksResponse | null;
  noteLinksStatus?: NoteLinksStatus;
  folderPaths: Map<string, string>;
  onClose: () => void;
  onSelectNote: (noteId: string) => void;
  onCreateGhostNote: (title: string) => void;
  onLinkUnlinkedMention: (sourceNoteId: string, targetTitle: string) => void;
  onJumpToHeading: (headingIndex: number) => void;
  onOpenFullNeuralMap: () => void;
}

const TAB_ORDER: InspectorTab[] = ['graph', 'backlinks', 'outgoing', 'outline'];

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function HighlightedSnippet({ text, term }: { text: string; term: string }) {
  const cleanTerm = term.trim();
  if (!cleanTerm || cleanTerm.length < 2) {
    return <>{text}</>;
  }
  const regex = new RegExp(`(\\[\\[${escapeRegex(cleanTerm)}(?:\\|[^\\]]+)?\\]\\]|${escapeRegex(cleanTerm)})`, 'gi');
  const parts = text.split(regex);
  if (parts.length === 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <mark
            key={idx}
            className="rounded-xs bg-[#8b5cf6]/20 px-0.5 text-[var(--text-primary)] dark:bg-[#a882ff]/25"
          >
            {part}
          </mark>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </>
  );
}

function OutlineNodeRow({
  item,
  depth,
  collapsedIndices,
  onToggleCollapse,
  onJumpToHeading,
}: {
  item: OutlineTreeItem;
  depth: number;
  collapsedIndices: Set<number>;
  onToggleCollapse: (idx: number) => void;
  onJumpToHeading: (idx: number) => void;
}) {
  const hasChildren = item.children.length > 0;
  const isCollapsed = collapsedIndices.has(item.heading.index);

  return (
    <div>
      <div
        className="group flex items-center gap-0.5 rounded-md py-1 pr-2 text-[12.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        style={{ paddingLeft: `${depth * 14 + 4}px` }}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={() => onToggleCollapse(item.heading.index)}
            aria-label={isCollapsed ? 'Expand heading' : 'Collapse heading'}
            aria-expanded={!isCollapsed}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <ChevronRight
              className={`h-3 w-3 transition-transform ${isCollapsed ? '' : 'rotate-90'}`}
            />
          </button>
        ) : (
          <span className="h-4 w-4 shrink-0" />
        )}
        <button
          type="button"
          onClick={() => onJumpToHeading(item.heading.index)}
          className={`min-w-0 flex-1 truncate text-left ${
            item.heading.level === 1 ? 'font-medium text-[var(--text-primary)]' : ''
          }`}
        >
          {item.heading.text}
        </button>
      </div>
      {hasChildren && !isCollapsed && (
        <div
          className="ml-3 border-l border-[var(--border-subtle)]/80"
          style={{ marginLeft: `${depth * 14 + 11}px` }}
        >
          {item.children.map((child) => (
            <OutlineNodeRow
              key={`${child.heading.index}-${child.heading.text}`}
              item={child}
              depth={0}
              collapsedIndices={collapsedIndices}
              onToggleCollapse={onToggleCollapse}
              onJumpToHeading={onJumpToHeading}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function RightInspectorPanel({
  open,
  activeNote,
  graphMode = 'local',
  graph,
  noteLinks,
  noteLinksStatus = 'ready',
  onClose,
  onSelectNote,
  onCreateGhostNote,
  onLinkUnlinkedMention,
  onJumpToHeading,
  onOpenFullNeuralMap,
}: RightInspectorPanelProps) {
  const isFullGraphMode = graphMode === 'full' || !activeNote;
  const [tab, setTab] = useState<InspectorTab>('graph');
  const [localSettings, setLocalSettings] = useState<ObsidianGraphSettings>(() =>
    loadObsidianGraphSettings('local'),
  );
  const [globalSettings, setGlobalSettings] = useState<ObsidianGraphSettings>(() =>
    loadObsidianGraphSettings('full'),
  );
  const [localSettingsOpen, setLocalSettingsOpen] = useState(false);
  const [backlinksSearchOpen, setBacklinksSearchOpen] = useState(false);
  const [backlinksQuery, setBacklinksQuery] = useState('');
  const [showBacklinkContext, setShowBacklinkContext] = useState(true);
  const [outgoingSearchOpen, setOutgoingSearchOpen] = useState(false);
  const [outgoingQuery, setOutgoingQuery] = useState('');
  const [outlineSearchOpen, setOutlineSearchOpen] = useState(false);
  const [outlineQuery, setOutlineQuery] = useState('');
  const [collapsedHeadings, setCollapsedHeadings] = useState<Set<number>>(new Set());
  const tabsIdPrefix = useId();

  useEffect(() => {
    setCollapsedHeadings(new Set());
  }, [activeNote?.id]);

  useEffect(() => {
    if (isFullGraphMode && tab !== 'graph') {
      setTab('graph');
    }
  }, [isFullGraphMode, tab]);

  const updateLocalSettings = useCallback((patch: Partial<ObsidianGraphSettings>) => {
    setLocalSettings((prev) => {
      const next = { ...prev, ...patch };
      saveObsidianGraphSettings('local', next);
      return next;
    });
  }, []);

  const resetLocalSettings = useCallback(() => {
    const next = { ...DEFAULT_LOCAL_GRAPH_SETTINGS };
    setLocalSettings(next);
    saveObsidianGraphSettings('local', next);
  }, []);

  const updateGlobalSettings = useCallback((patch: Partial<ObsidianGraphSettings>) => {
    setGlobalSettings((prev) => {
      const next = { ...prev, ...patch };
      saveObsidianGraphSettings('full', next);
      return next;
    });
  }, []);

  const resetGlobalSettings = useCallback(() => {
    const next = { ...DEFAULT_GLOBAL_GRAPH_SETTINGS };
    setGlobalSettings(next);
    saveObsidianGraphSettings('full', next);
  }, []);

  const headings = useMemo(
    () => (activeNote ? extractMarkdownOutline(activeNote.content_md) : []),
    [activeNote],
  );

  const filteredHeadings = useMemo(() => {
    const q = outlineQuery.trim().toLowerCase();
    if (!q) return headings;
    return headings.filter((h) => h.text.toLowerCase().includes(q));
  }, [headings, outlineQuery]);

  const outlineTree = useMemo(() => buildOutlineTree(filteredHeadings), [filteredHeadings]);

  // Guard against stale noteLinks from a previously selected note
  const validNoteLinks =
    activeNote && noteLinks && noteLinks.note_id === activeNote.id ? noteLinks : null;

  // Merge server backlinks/outgoing with live local graph edges so newly typed links show at 0ms
  const { liveBacklinks, liveOutgoing } = useMemo(() => {
    if (!activeNote) {
      return { liveBacklinks: [], liveOutgoing: [] };
    }
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

    const incomingEdges = graph.edges.filter(
      (e) => e.type === 'wikilink' && e.target === activeNote.id,
    );
    const serverBacklinkMap = new Map(
      (validNoteLinks?.backlinks ?? []).map((b) => [b.source_note_id, b]),
    );
    const mergedBacklinks = incomingEdges
      .map((e) => {
        const srv = serverBacklinkMap.get(e.source);
        const node = nodeById.get(e.source);
        if (!node || node.is_ghost) return null;
        return {
          source_note_id: node.id,
          source_title: node.title,
          source_folder_path: node.folder_path,
          context_snippet: e.context || srv?.context_snippet || node.excerpt,
          updated_at: node.updated_at,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const outgoingEdges = graph.edges.filter(
      (e) => e.type === 'wikilink' && e.source === activeNote.id,
    );
    const mergedOutgoing = outgoingEdges
      .map((e) => {
        const node = nodeById.get(e.target);
        if (!node) return null;
        return {
          target_note_id: node.is_ghost ? null : node.id,
          target_title: node.title,
          alias: e.label ?? null,
          is_resolved: !node.is_ghost,
          context_snippet: e.context || '',
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return {
      liveBacklinks: mergedBacklinks,
      liveOutgoing: mergedOutgoing,
    };
  }, [activeNote, graph.edges, graph.nodes, validNoteLinks]);

  const unlinkedMentions = validNoteLinks?.unlinked_mentions ?? [];

  const filteredBacklinks = useMemo(() => {
    const q = backlinksQuery.trim().toLowerCase();
    if (!q) return liveBacklinks;
    return liveBacklinks.filter(
      (b) =>
        b.source_title.toLowerCase().includes(q) ||
        b.context_snippet.toLowerCase().includes(q) ||
        b.source_folder_path.toLowerCase().includes(q),
    );
  }, [liveBacklinks, backlinksQuery]);

  const filteredUnlinked = useMemo(() => {
    const q = backlinksQuery.trim().toLowerCase();
    if (!q) return unlinkedMentions;
    return unlinkedMentions.filter(
      (m) =>
        m.source_title.toLowerCase().includes(q) ||
        m.context_snippet.toLowerCase().includes(q),
    );
  }, [unlinkedMentions, backlinksQuery]);

  const filteredOutgoing = useMemo(() => {
    const q = outgoingQuery.trim().toLowerCase();
    if (!q) return liveOutgoing;
    return liveOutgoing.filter(
      (l) =>
        l.target_title.toLowerCase().includes(q) ||
        (l.alias && l.alias.toLowerCase().includes(q)),
    );
  }, [liveOutgoing, outgoingQuery]);

  const toggleHeadingCollapse = useCallback((idx: number) => {
    setCollapsedHeadings((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);

  const toggleAllHeadings = useCallback(() => {
    const parentIndices = headings
      .filter((h, i) => {
        const next = headings[i + 1];
        return next && next.level > h.level;
      })
      .map((h) => h.index);
    setCollapsedHeadings((prev) =>
      prev.size >= parentIndices.length && parentIndices.length > 0
        ? new Set()
        : new Set(parentIndices),
    );
  }, [headings]);

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = TAB_ORDER.indexOf(tab);
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = TAB_ORDER[(idx + 1) % TAB_ORDER.length];
      setTab(next);
      document.getElementById(`${tabsIdPrefix}-tab-${next}`)?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length];
      setTab(next);
      document.getElementById(`${tabsIdPrefix}-tab-${next}`)?.focus();
    }
  };

  if (!open) return null;

  const neighborCount = liveBacklinks.length + liveOutgoing.length;

  return (
    <aside
      aria-label="Second Brain Sidebar"
      className="flex h-full w-80 max-w-[88vw] shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-sidebar)]"
    >
      {/* Obsidian-Style Compact Icon Tab Strip */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-1.5">
        {isFullGraphMode ? (
          <div className="flex items-center gap-1.5 px-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Brain className="h-3.5 w-3.5 text-[#8b5cf6]" />
            <span>Global graph</span>
          </div>
        ) : (
        <div
          role="tablist"
          aria-label="Right sidebar panels"
          onKeyDown={handleTabKeyDown}
          className="flex items-center gap-0.5"
        >
          <button
            id={`${tabsIdPrefix}-tab-graph`}
            type="button"
            role="tab"
            aria-selected={tab === 'graph'}
            aria-controls={`${tabsIdPrefix}-panel-graph`}
            tabIndex={tab === 'graph' ? 0 : -1}
            title="Local graph"
            aria-label="Local graph"
            onClick={() => setTab('graph')}
            className={`relative inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors ${
              tab === 'graph'
                ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Brain className="h-3.5 w-3.5" />
          </button>

          <button
            id={`${tabsIdPrefix}-tab-backlinks`}
            type="button"
            role="tab"
            aria-selected={tab === 'backlinks'}
            aria-controls={`${tabsIdPrefix}-panel-backlinks`}
            tabIndex={tab === 'backlinks' ? 0 : -1}
            title={`Backlinks (${liveBacklinks.length})`}
            aria-label={`Backlinks (${liveBacklinks.length})`}
            onClick={() => setTab('backlinks')}
            className={`relative inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors ${
              tab === 'backlinks'
                ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
            {liveBacklinks.length > 0 && (
              <span className="font-mono text-[10px] opacity-75">{liveBacklinks.length}</span>
            )}
          </button>

          <button
            id={`${tabsIdPrefix}-tab-outgoing`}
            type="button"
            role="tab"
            aria-selected={tab === 'outgoing'}
            aria-controls={`${tabsIdPrefix}-panel-outgoing`}
            tabIndex={tab === 'outgoing' ? 0 : -1}
            title={`Outgoing links (${liveOutgoing.length})`}
            aria-label={`Outgoing links (${liveOutgoing.length})`}
            onClick={() => setTab('outgoing')}
            className={`relative inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors ${
              tab === 'outgoing'
                ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ArrowUpRight className="h-3.5 w-3.5" />
            {liveOutgoing.length > 0 && (
              <span className="font-mono text-[10px] opacity-75">{liveOutgoing.length}</span>
            )}
          </button>

          <button
            id={`${tabsIdPrefix}-tab-outline`}
            type="button"
            role="tab"
            aria-selected={tab === 'outline'}
            aria-controls={`${tabsIdPrefix}-panel-outline`}
            tabIndex={tab === 'outline' ? 0 : -1}
            title={`Outline (${headings.length})`}
            aria-label={`Outline (${headings.length})`}
            onClick={() => setTab('outline')}
            className={`relative inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors ${
              tab === 'outline'
                ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
          </button>
        </div>
        )}

        <button
          type="button"
          onClick={onClose}
          title="Close right sidebar"
          aria-label="Close right sidebar"
          className="rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Tab Content */}
      <div
        id={`${tabsIdPrefix}-panel-${tab}`}
        role={isFullGraphMode ? 'region' : 'tabpanel'}
        aria-label={isFullGraphMode ? 'Global Second Brain graph' : undefined}
        aria-labelledby={isFullGraphMode ? undefined : `${tabsIdPrefix}-tab-${tab}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {/* 1. GRAPH TAB (Global Graph on Home, Local Graph when editing a note) */}
        {(tab === 'graph' || isFullGraphMode) && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="relative min-h-0 flex-1">
              {isFullGraphMode ? (
                <NeuronGraph
                  key="full"
                  nodes={graph.nodes}
                  edges={graph.edges}
                  activeNoteId={null}
                  mode="full"
                  settings={globalSettings}
                  settingsOpen={localSettingsOpen}
                  onToggleSettings={() => setLocalSettingsOpen((v) => !v)}
                  settingsPanel={
                    <GraphSettingsPanel
                      mode="full"
                      settings={globalSettings}
                      onChange={updateGlobalSettings}
                      onReset={resetGlobalSettings}
                      onClose={() => setLocalSettingsOpen(false)}
                    />
                  }
                  onSelectNote={onSelectNote}
                  onCreateGhostNote={onCreateGhostNote}
                  onExpandFull={onOpenFullNeuralMap}
                />
              ) : (
                <NeuronGraph
                  key="local"
                  nodes={graph.nodes}
                  edges={graph.edges}
                  activeNoteId={activeNote.id}
                  mode="local"
                  settings={localSettings}
                  settingsOpen={localSettingsOpen}
                  onToggleSettings={() => setLocalSettingsOpen((v) => !v)}
                  settingsPanel={
                    <GraphSettingsPanel
                      mode="local"
                      settings={localSettings}
                      onChange={updateLocalSettings}
                      onReset={resetLocalSettings}
                      onClose={() => setLocalSettingsOpen(false)}
                    />
                  }
                  onSelectNote={onSelectNote}
                  onCreateGhostNote={onCreateGhostNote}
                  onExpandFull={onOpenFullNeuralMap}
                />
              )}
            </div>

            {/* Minimal Obsidian Footer Strip */}
            <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-3 text-[11px] text-[var(--text-muted)]">
              <span className="truncate">
                {!isFullGraphMode && activeNote
                  ? `${neighborCount} link${neighborCount === 1 ? '' : 's'} · depth ${localSettings.depth}`
                  : `${graph.stats.total_notes} note${graph.stats.total_notes === 1 ? '' : 's'} · ${graph.stats.total_links} link${graph.stats.total_links === 1 ? '' : 's'}`}
              </span>
              <button
                type="button"
                onClick={onOpenFullNeuralMap}
                title="Open Second Brain (Ctrl+Shift+G)"
                className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <Maximize2 className="h-3 w-3" />
                <span>Second Brain</span>
              </button>
            </div>
          </div>
        )}

        {/* 2. BACKLINKS TAB (Obsidian Linked & Unlinked Mentions) */}
        {tab === 'backlinks' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
              <span className="truncate text-[11.5px] font-semibold text-[var(--text-secondary)]">
                Backlinks
              </span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => setShowBacklinkContext((v) => !v)}
                  title={showBacklinkContext ? 'Collapse context' : 'Show context'}
                  aria-label={showBacklinkContext ? 'Collapse context' : 'Show context'}
                  aria-pressed={showBacklinkContext}
                  className={`rounded p-1 transition-colors ${
                    showBacklinkContext
                      ? 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                      : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  {showBacklinkContext ? (
                    <ChevronsDownUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronsUpDown className="h-3.5 w-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBacklinksSearchOpen((v) => {
                      if (v) setBacklinksQuery('');
                      return !v;
                    });
                  }}
                  title="Filter backlinks"
                  aria-label="Filter backlinks"
                  aria-pressed={backlinksSearchOpen}
                  className={`rounded p-1 transition-colors ${
                    backlinksSearchOpen
                      ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {backlinksSearchOpen && (
              <div className="border-b border-[var(--border-subtle)] px-3 py-1.5">
                <input
                  type="text"
                  value={backlinksQuery}
                  onChange={(e) => setBacklinksQuery(e.target.value)}
                  placeholder="Filter backlinks…"
                  aria-label="Filter backlinks"
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[#8b5cf6]"
                />
              </div>
            )}

            <div className="min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
              {/* Linked Mentions Accordion */}
              <details className="obsidian-details" open>
                <summary className="obsidian-summary flex items-center justify-between px-3 py-2 text-[11.5px] font-semibold text-[var(--text-secondary)]">
                  <span className="flex-1">Linked mentions</span>
                  <span className="font-mono text-[10.5px] font-normal text-[var(--text-muted)]">
                    {filteredBacklinks.length}
                  </span>
                </summary>
                <div className="px-2 pb-2.5">
                  {filteredBacklinks.length === 0 ? (
                    <p className="px-2 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                      No backlinks found.
                    </p>
                  ) : (
                    <div className="space-y-1">
                      {filteredBacklinks.map((item) => (
                        <button
                          key={item.source_note_id}
                          type="button"
                          onClick={() => onSelectNote(item.source_note_id)}
                          className="group block w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
                        >
                          <div className="flex items-center gap-1.5">
                            <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] group-hover:text-[#8b5cf6]" />
                            <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                              {item.source_title}
                            </span>
                          </div>
                          {item.source_folder_path && (
                            <div className="pl-5 text-[10.5px] text-[var(--text-muted)] truncate">
                              {item.source_folder_path}
                            </div>
                          )}
                          {showBacklinkContext && item.context_snippet && (
                            <p className="mt-1 ml-5 rounded bg-[var(--surface-base)]/70 px-2 py-1 text-[11.5px] leading-snug text-[var(--text-secondary)] line-clamp-3">
                              <HighlightedSnippet
                                text={item.context_snippet}
                                term={activeNote?.title ?? ''}
                              />
                            </p>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </details>

              {/* Unlinked Mentions Accordion */}
              {activeNote && (
                <details className="obsidian-details" open>
                  <summary className="obsidian-summary flex items-center justify-between px-3 py-2 text-[11.5px] font-semibold text-[var(--text-secondary)]">
                    <span className="flex-1">Unlinked mentions</span>
                    <span className="font-mono text-[10.5px] font-normal text-[var(--text-muted)]">
                      {noteLinksStatus === 'ready' && validNoteLinks
                        ? filteredUnlinked.length
                        : '—'}
                    </span>
                  </summary>
                  <div className="px-2 pb-3">
                    {noteLinksStatus === 'loading' && (
                      <div className="space-y-1.5 px-2 py-1.5">
                        <div className="h-2.5 w-2/3 animate-pulse rounded bg-[var(--surface-hover)]" />
                        <div className="h-2.5 w-full animate-pulse rounded bg-[var(--surface-hover)]" />
                      </div>
                    )}

                    {noteLinksStatus === 'offline' && (
                      <div className="flex items-start gap-2 px-2 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                        <WifiOff className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>Offline — unlinked mentions load when connected.</span>
                      </div>
                    )}

                    {noteLinksStatus === 'error' && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-md bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-500"
                      >
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>Failed to load unlinked mentions.</span>
                      </div>
                    )}

                    {noteLinksStatus === 'ready' &&
                      (filteredUnlinked.length === 0 ? (
                        <p className="px-2 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                          No unlinked mentions found.
                        </p>
                      ) : (
                        <div className="space-y-1">
                          {filteredUnlinked.map((m) => (
                            <div
                              key={m.source_note_id}
                              className="group rounded-md px-2 py-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => onSelectNote(m.source_note_id)}
                                  className="flex min-w-0 items-center gap-1.5 text-left"
                                >
                                  <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                                  <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)] hover:text-[#8b5cf6]">
                                    {m.source_title}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    onLinkUnlinkedMention(m.source_note_id, activeNote.title)
                                  }
                                  className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[#8b5cf6] hover:bg-[#8b5cf6] hover:text-white"
                                >
                                  Link
                                </button>
                              </div>
                              {showBacklinkContext && m.context_snippet && (
                                <p className="mt-1 ml-5 rounded bg-[var(--surface-base)]/70 px-2 py-1 text-[11.5px] leading-snug text-[var(--text-secondary)] line-clamp-2">
                                  <HighlightedSnippet
                                    text={m.context_snippet}
                                    term={activeNote.title}
                                  />
                                </p>
                              )}
                            </div>
                          ))}
                        </div>
                      ))}
                  </div>
                </details>
              )}
            </div>
          </div>
        )}

        {/* 3. OUTGOING LINKS TAB */}
        {tab === 'outgoing' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
              <span className="truncate text-[11.5px] font-semibold text-[var(--text-secondary)]">
                Outgoing links
              </span>
              <button
                type="button"
                onClick={() => {
                  setOutgoingSearchOpen((v) => {
                    if (v) setOutgoingQuery('');
                    return !v;
                  });
                }}
                title="Filter outgoing links"
                aria-label="Filter outgoing links"
                aria-pressed={outgoingSearchOpen}
                className={`rounded p-1 transition-colors ${
                  outgoingSearchOpen
                    ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Search className="h-3.5 w-3.5" />
              </button>
            </div>

            {outgoingSearchOpen && (
              <div className="border-b border-[var(--border-subtle)] px-3 py-1.5">
                <input
                  type="text"
                  value={outgoingQuery}
                  onChange={(e) => setOutgoingQuery(e.target.value)}
                  placeholder="Filter outgoing links…"
                  aria-label="Filter outgoing links"
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[#8b5cf6]"
                />
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto">
              <details className="obsidian-details" open>
                <summary className="obsidian-summary flex items-center justify-between px-3 py-2 text-[11.5px] font-semibold text-[var(--text-secondary)]">
                  <span className="flex-1">Links</span>
                  <span className="font-mono text-[10.5px] font-normal text-[var(--text-muted)]">
                    {filteredOutgoing.length}
                  </span>
                </summary>
                <div className="px-2 pb-3">
                  {filteredOutgoing.length === 0 ? (
                    <p className="px-2 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                      No outgoing links. Type <code className="rounded bg-[var(--surface-hover)] px-1">[[</code> in the editor to link a note.
                    </p>
                  ) : (
                    <div className="space-y-0.5">
                      {filteredOutgoing.map((link, idx) => (
                        <button
                          key={`${link.target_title}-${idx}`}
                          type="button"
                          onClick={() => {
                            if (link.target_note_id) {
                              onSelectNote(link.target_note_id);
                            } else {
                              onCreateGhostNote(link.target_title);
                            }
                          }}
                          className="group flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {link.is_resolved ? (
                              <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] group-hover:text-[#8b5cf6]" />
                            ) : (
                              <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] opacity-60" />
                            )}
                            <span
                              className={`truncate text-[12.5px] ${
                                link.is_resolved
                                  ? 'text-[var(--text-primary)]'
                                  : 'italic text-[var(--text-muted)]'
                              }`}
                            >
                              {link.alias || link.target_title}
                            </span>
                          </span>
                          {!link.is_resolved && (
                            <span className="shrink-0 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] group-hover:border-[#8b5cf6] group-hover:text-[#8b5cf6]">
                              Create
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </details>
            </div>
          </div>
        )}

        {/* 4. OUTLINE TAB (Obsidian Hierarchical Collapsible Tree) */}
        {tab === 'outline' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
              <span className="truncate text-[11.5px] font-semibold text-[var(--text-secondary)]">
                Outline
              </span>
              <div className="flex items-center gap-0.5">
                {headings.length > 0 && (
                  <button
                    type="button"
                    onClick={toggleAllHeadings}
                    title="Collapse / expand headings"
                    aria-label="Collapse or expand all headings"
                    className="rounded p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <ChevronsUpDown className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOutlineSearchOpen((v) => {
                      if (v) setOutlineQuery('');
                      return !v;
                    });
                  }}
                  title="Filter outline"
                  aria-label="Filter outline"
                  aria-pressed={outlineSearchOpen}
                  className={`rounded p-1 transition-colors ${
                    outlineSearchOpen
                      ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {outlineSearchOpen && (
              <div className="border-b border-[var(--border-subtle)] px-3 py-1.5">
                <input
                  type="text"
                  value={outlineQuery}
                  onChange={(e) => setOutlineQuery(e.target.value)}
                  placeholder="Filter headings…"
                  aria-label="Filter outline headings"
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[#8b5cf6]"
                />
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
              {outlineTree.length === 0 ? (
                <p className="px-2 py-2 text-[11.5px] text-[var(--text-muted)]">
                  {headings.length === 0
                    ? 'No headings found. Add #, ##, or ### headings to build an outline.'
                    : 'No matching headings.'}
                </p>
              ) : (
                <nav aria-label="Document outline" className="space-y-0.5">
                  {outlineTree.map((item) => (
                    <OutlineNodeRow
                      key={`${item.heading.index}-${item.heading.text}`}
                      item={item}
                      depth={0}
                      collapsedIndices={collapsedHeadings}
                      onToggleCollapse={toggleHeadingCollapse}
                      onJumpToHeading={onJumpToHeading}
                    />
                  ))}
                </nav>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
