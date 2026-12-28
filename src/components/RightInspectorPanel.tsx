import { useId, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Brain,
  FilePlus2,
  Folder,
  Link2,
  ListTree,
  Maximize2,
  Network,
  Sparkles,
  WifiOff,
  X,
} from 'lucide-react';
import type { KnowledgeGraphResponse, NoteLinksResponse } from '@shared/types';
import {
  classifyParaCategory,
  extractMarkdownOutline,
  PARA_COLORS,
} from '@shared/wikilinks';
import type { LocalNote } from '@/db/dexie';
import { NeuronGraph } from '@/components/NeuronGraph';

export type InspectorTab = 'neuron' | 'links' | 'outline';
export type NoteLinksStatus = 'loading' | 'ready' | 'offline' | 'error';

interface RightInspectorPanelProps {
  open: boolean;
  activeNote: LocalNote | null;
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

const TAB_ORDER: InspectorTab[] = ['neuron', 'links', 'outline'];

export function RightInspectorPanel({
  open,
  activeNote,
  graph,
  noteLinks,
  noteLinksStatus = 'ready',
  folderPaths,
  onClose,
  onSelectNote,
  onCreateGhostNote,
  onLinkUnlinkedMention,
  onJumpToHeading,
  onOpenFullNeuralMap,
}: RightInspectorPanelProps) {
  const [tab, setTab] = useState<InspectorTab>('neuron');
  const [showLocalClusters, setShowLocalClusters] = useState(true);
  const tabsIdPrefix = useId();

  const headings = useMemo(
    () => (activeNote ? extractMarkdownOutline(activeNote.content_md) : []),
    [activeNote],
  );

  // Guard against stale noteLinks from a previously selected note
  const validNoteLinks =
    activeNote && noteLinks && noteLinks.note_id === activeNote.id ? noteLinks : null;

  // Merge server backlinks/outgoing with live local graph edges so newly typed links show immediately
  const { liveBacklinks, liveOutgoing } = useMemo(() => {
    if (!activeNote) {
      return { liveBacklinks: [], liveOutgoing: [] };
    }
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

    // Backlinks from hybrid graph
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

    // Outgoing links from hybrid graph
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

  const activeFolderPath = activeNote?.folder_id
    ? folderPaths.get(activeNote.folder_id) ?? ''
    : '';
  const activePara = activeNote
    ? classifyParaCategory(activeFolderPath, activeNote.title)
    : 'other';
  const paraColor = PARA_COLORS[activePara];

  return (
    <aside
      aria-label="Second Brain Inspector"
      className="flex h-full w-80 shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-sidebar)]"
    >
      {/* Inspector Header + Tabs */}
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
        <div
          role="tablist"
          aria-label="Inspector tabs"
          onKeyDown={handleTabKeyDown}
          className="flex items-center gap-1"
        >
          <button
            id={`${tabsIdPrefix}-tab-neuron`}
            type="button"
            role="tab"
            aria-selected={tab === 'neuron'}
            aria-controls={`${tabsIdPrefix}-panel-neuron`}
            tabIndex={tab === 'neuron' ? 0 : -1}
            onClick={() => setTab('neuron')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              tab === 'neuron'
                ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Brain className="h-3.5 w-3.5" />
            <span>Neuron</span>
          </button>
          <button
            id={`${tabsIdPrefix}-tab-links`}
            type="button"
            role="tab"
            aria-selected={tab === 'links'}
            aria-controls={`${tabsIdPrefix}-panel-links`}
            tabIndex={tab === 'links' ? 0 : -1}
            onClick={() => setTab('links')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              tab === 'links'
                ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
            <span>Links</span>
            {liveBacklinks.length + liveOutgoing.length > 0 && (
              <span className="rounded-full bg-[var(--surface-hover)] px-1.5 text-[10px] font-semibold">
                {liveBacklinks.length + liveOutgoing.length}
              </span>
            )}
          </button>
          <button
            id={`${tabsIdPrefix}-tab-outline`}
            type="button"
            role="tab"
            aria-selected={tab === 'outline'}
            aria-controls={`${tabsIdPrefix}-panel-outline`}
            tabIndex={tab === 'outline' ? 0 : -1}
            onClick={() => setTab('outline')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              tab === 'outline'
                ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
            <span>Outline</span>
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Tutup panel Second Brain"
          className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Tab Content */}
      <div
        id={`${tabsIdPrefix}-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`${tabsIdPrefix}-tab-${tab}`}
        className="min-h-0 flex-1 overflow-y-auto p-3"
      >
        {tab === 'neuron' && (
          <div className="space-y-3">
            {activeNote && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor: paraColor.fill,
                        boxShadow: `0 0 8px ${paraColor.glow}`,
                      }}
                    />
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {activeNote.title || 'Untitled'}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                    {paraColor.label}
                    {activeFolderPath ? ` • ${activeFolderPath}` : ''}
                  </div>
                </div>
                <span className="shrink-0 rounded-md bg-[var(--surface-hover)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]">
                  {liveBacklinks.length + liveOutgoing.length} link
                </span>
              </div>
            )}

            {activeNote ? (
              <NeuronGraph
                nodes={graph.nodes}
                edges={graph.edges}
                activeNoteId={activeNote.id}
                mode="local"
                showImplicitClusters={showLocalClusters}
                onSelectNote={onSelectNote}
                onCreateGhostNote={onCreateGhostNote}
                onExpandFull={onOpenFullNeuralMap}
              />
            ) : (
              <div className="flex h-56 w-full flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 text-center">
                <Brain className="mb-2 h-6 w-6 text-[var(--text-muted)]" />
                <p className="text-xs font-medium text-[var(--text-secondary)]">
                  Pilih catatan untuk melihat graph lokal
                </p>
                <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                  Atau buka Full Neural Map untuk menjelajahi seluruh catatan.
                </p>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-pressed={showLocalClusters}
                onClick={() => setShowLocalClusters((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                  showLocalClusters
                    ? 'border-[var(--accent)]/40 bg-[var(--accent)]/15 text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                <Network className="h-3.5 w-3.5" />
                Cluster Folder/Tag
              </button>

              <button
                type="button"
                onClick={onOpenFullNeuralMap}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:opacity-90"
              >
                <Maximize2 className="h-3 w-3" />
                Full Neural Map
              </button>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-3 text-[11px] text-[var(--text-secondary)]">
              <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                Statistik Second Brain
              </div>
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="rounded-lg bg-[var(--surface-hover)]/60 px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Total Catatan</div>
                  <div className="font-semibold text-[var(--text-primary)]">
                    {graph.stats.total_notes}
                  </div>
                </div>
                <div className="rounded-lg bg-[var(--surface-hover)]/60 px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Sinapsis Wikilink</div>
                  <div className="font-semibold text-[var(--text-primary)]">
                    {graph.stats.total_links}
                  </div>
                </div>
              </div>
              <p className="mt-2 text-[10px] leading-relaxed text-[var(--text-muted)]">
                Ketik <code className="rounded bg-[var(--surface-hover)] px-1">[[</code> di editor
                untuk menghubungkan catatan ke jaringan neuron ini.
              </p>
            </div>
          </div>
        )}

        {tab === 'links' && (
          <div className="space-y-4">
            {/* Backlinks (Linked Mentions) */}
            <section>
              <h3 className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                <span>Backlinks ({liveBacklinks.length})</span>
              </h3>
              {liveBacklinks.length === 0 ? (
                <p className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2.5 text-xs text-[var(--text-muted)]">
                  Belum ada catatan lain yang menautkan ke catatan ini.
                </p>
              ) : (
                <div className="space-y-1.5">
                  {liveBacklinks.map((item) => (
                    <button
                      key={item.source_note_id}
                      type="button"
                      onClick={() => onSelectNote(item.source_note_id)}
                      className="block w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-2.5 text-left transition hover:border-[var(--accent)]/50 hover:bg-[var(--surface-hover)]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {item.source_title}
                        </span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      </div>
                      {item.source_folder_path && (
                        <div className="mt-0.5 flex items-center gap-1 truncate text-[10px] text-[var(--text-muted)]">
                          <Folder className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">{item.source_folder_path}</span>
                        </div>
                      )}
                      {item.context_snippet && (
                        <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          {item.context_snippet}
                        </p>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Outgoing Links */}
            <section>
              <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Outgoing Links ({liveOutgoing.length})
              </h3>
              {liveOutgoing.length === 0 ? (
                <p className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2.5 text-xs text-[var(--text-muted)]">
                  Ketik <code>[[Judul Catatan]]</code> untuk membuat tautan keluar.
                </p>
              ) : (
                <div className="space-y-1">
                  {liveOutgoing.map((link, idx) => (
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
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2.5 py-2 text-left text-xs transition hover:border-[var(--accent)]/50 hover:bg-[var(--surface-hover)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {link.is_resolved ? (
                          <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        ) : (
                          <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {link.alias || link.target_title}
                        </span>
                      </span>
                      {!link.is_resolved && (
                        <span className="shrink-0 rounded bg-[var(--surface-hover)] px-1.5 py-0.5 text-[9px] font-semibold text-[var(--text-muted)]">
                          Buat
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Unlinked Mentions */}
            {activeNote && (
              <section>
                <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Unlinked Mentions
                  {noteLinksStatus === 'ready' && validNoteLinks
                    ? ` (${unlinkedMentions.length})`
                    : ''}
                </h3>

                {noteLinksStatus === 'loading' && (
                  <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-2.5">
                    <div className="h-3 w-2/3 animate-pulse rounded bg-[var(--surface-hover)]" />
                    <div className="h-2.5 w-full animate-pulse rounded bg-[var(--surface-hover)]" />
                    <p className="text-[10px] text-[var(--text-muted)]">
                      Memuat penyebutan tak tertaut…
                    </p>
                  </div>
                )}

                {noteLinksStatus === 'offline' && (
                  <div className="flex items-start gap-2 rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2.5 text-[11px] text-[var(--text-muted)]">
                    <WifiOff className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>Offline — penyebutan tak tertaut akan dimuat saat kembali terhubung.</span>
                  </div>
                )}

                {noteLinksStatus === 'error' && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-[11px] text-rose-500"
                  >
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>Gagal memuat penyebutan tak tertaut dari server.</span>
                  </div>
                )}

                {noteLinksStatus === 'ready' &&
                  (unlinkedMentions.length === 0 ? (
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Tidak ada penyebutan tak tertaut ditemukan.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {unlinkedMentions.map((m) => (
                        <div
                          key={m.source_note_id}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => onSelectNote(m.source_note_id)}
                              className="truncate text-left text-xs font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                            >
                              {m.source_title}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onLinkUnlinkedMention(m.source_note_id, activeNote.title)
                              }
                              className="shrink-0 rounded-md bg-[var(--accent)]/15 px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white"
                            >
                              + Link
                            </button>
                          </div>
                          <p className="mt-1 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                            {m.context_snippet}
                          </p>
                        </div>
                      ))}
                    </div>
                  ))}
              </section>
            )}
          </div>
        )}

        {tab === 'outline' && (
          <div>
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Daftar Isi ({headings.length})
            </h3>
            {headings.length === 0 ? (
              <p className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-3 text-xs text-[var(--text-muted)]">
                Tambahkan Heading (<code>#</code>, <code>##</code>, <code>###</code>) di catatan ini
                untuk menampilkan Outline otomatis.
              </p>
            ) : (
              <nav aria-label="Document outline" className="space-y-0.5">
                {headings.map((h) => (
                  <button
                    key={`${h.index}-${h.text}`}
                    type="button"
                    onClick={() => onJumpToHeading(h.index)}
                    style={{ paddingLeft: `${(h.level - 1) * 12 + 10}px` }}
                    className="block w-full truncate rounded-lg py-1.5 pr-2 text-left text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span className="mr-1.5 text-[10px] text-[var(--text-muted)]">
                      H{h.level}
                    </span>
                    {h.text}
                  </button>
                ))}
              </nav>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
