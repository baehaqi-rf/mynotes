import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Brain, Eye, EyeOff, Network, Search, Sparkles, X } from 'lucide-react';
import type { KnowledgeGraphResponse, ParaCategory } from '@shared/types';
import { PARA_COLORS } from '@shared/wikilinks';
import { NeuronGraph } from '@/components/NeuronGraph';

interface FullNeuralMapModalProps {
  open: boolean;
  graph: KnowledgeGraphResponse;
  activeNoteId: string | null;
  onClose: () => void;
  onSelectNote: (noteId: string) => void;
  onCreateGhostNote: (title: string) => void;
}

const PARA_FILTER_OPTIONS: Array<{ value: ParaCategory | 'all'; label: string }> = [
  { value: 'all', label: 'Semua' },
  { value: 'projects', label: 'Projects' },
  { value: 'areas', label: 'Areas' },
  { value: 'resources', label: 'Resources' },
  { value: 'archives', label: 'Archives' },
  { value: 'daily', label: 'Daily' },
  { value: 'other', label: 'Lainnya' },
];

export function FullNeuralMapModal({
  open,
  graph,
  activeNoteId,
  onClose,
  onSelectNote,
  onCreateGhostNote,
}: FullNeuralMapModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const openRef = useRef(open);
  const onCloseRef = useRef(onClose);
  const [search, setSearch] = useState('');
  const [paraFilter, setParaFilter] = useState<ParaCategory | 'all'>('all');
  const [showImplicitClusters, setShowImplicitClusters] = useState(true);
  const [showOrphans, setShowOrphans] = useState(true);

  useEffect(() => {
    openRef.current = open;
    onCloseRef.current = onClose;
  }, [open, onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Keep <dialog> mounted so dialog.close() restores native focus & support light-dismiss
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      if (openRef.current) {
        onCloseRef.current();
      }
    };

    dialog.addEventListener('close', handleClose);

    // Fallback for browsers without native `closedby="any"` (Safari)
    let cleanupPointer: (() => void) | undefined;
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = isOutside(e);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pressedOutside && isOutside(e)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupPointer = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      cleanupPointer?.();
    };
  }, []);

  const filteredGraph = useMemo(() => {
    if (paraFilter === 'all') {
      return { nodes: graph.nodes, edges: graph.edges };
    }
    const categoryIds = new Set(
      graph.nodes
        .filter((n) => !n.is_ghost && n.para_category === paraFilter)
        .map((n) => n.id),
    );
    const ghostIds = new Set(
      graph.nodes.filter((n) => n.is_ghost).map((n) => n.id),
    );
    const matchingIds = new Set(categoryIds);
    // Keep only ghost nodes connected to at least one matching PARA node
    for (const e of graph.edges) {
      if (categoryIds.has(e.source) && ghostIds.has(e.target)) {
        matchingIds.add(e.target);
      } else if (categoryIds.has(e.target) && ghostIds.has(e.source)) {
        matchingIds.add(e.source);
      }
    }
    const nodes = graph.nodes.filter((n) => matchingIds.has(n.id));
    const edges = graph.edges.filter((e) => matchingIds.has(e.source) && matchingIds.has(e.target));
    return { nodes, edges };
  }, [graph.edges, graph.nodes, paraFilter]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="m-auto h-[90vh] w-[94vw] max-w-6xl overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-0 text-[var(--text-primary)] shadow-2xl"
    >
      {open ? (
        <div className="flex h-full flex-col">
          {/* Top Neural Control Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-4 py-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent)]/15 text-[var(--accent)] ring-1 ring-[var(--accent)]/30">
                <Brain className="h-4 w-4" />
              </div>
              <div>
                <h2 id={headingId} className="text-sm font-semibold text-[var(--text-primary)]">
                  Neural Knowledge Map
                </h2>
                <p className="text-[11px] text-[var(--text-muted)]">
                  {graph.stats.total_notes} catatan • {graph.stats.total_links} sinapsis wikilink
                  {graph.stats.ghost_links > 0 ? ` • ${graph.stats.ghost_links} ghost` : ''}
                  {graph.stats.orphan_count > 0 ? ` • ${graph.stats.orphan_count} orphan` : ''}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label="Cari neuron, folder, atau tag"
                  placeholder="Cari neuron / folder / #tag…"
                  className="w-48 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)] sm:w-56"
                />
              </div>

              <button
                type="button"
                aria-pressed={showImplicitClusters}
                onClick={() => setShowImplicitClusters((v) => !v)}
                title="Tampilkan koneksi cluster folder PARA & tag bersama"
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  showImplicitClusters
                    ? 'border-[var(--accent)]/40 bg-[var(--accent)]/15 text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Network className="h-3.5 w-3.5" />
                Cluster Folder/Tag
              </button>

              <button
                type="button"
                aria-pressed={showOrphans}
                onClick={() => setShowOrphans((v) => !v)}
                title="Tampilkan atau sembunyikan catatan yang belum memiliki wikilink"
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  showOrphans
                    ? 'border-[var(--border-strong)] bg-[var(--surface-active)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                {showOrphans ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                Orphans
              </button>

              <button
                type="button"
                onClick={onClose}
                aria-label="Tutup Neural Map"
                className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* PARA Filter Pills + Legend */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 py-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-1.5">
              {PARA_FILTER_OPTIONS.map((opt) => {
                const active = paraFilter === opt.value;
                const color = opt.value === 'all' ? null : PARA_COLORS[opt.value];
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setParaFilter(opt.value)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium transition ${
                      active
                        ? 'bg-[var(--accent)]/15 text-[var(--text-primary)] ring-1 ring-[var(--accent)]/50'
                        : 'bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:bg-[var(--surface-active)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {color && (
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: color.fill, boxShadow: `0 0 6px ${color.glow}` }}
                      />
                    )}
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <span className="hidden items-center gap-1.5 text-[10px] text-[var(--text-muted)] md:inline-flex">
              <Sparkles className="h-3 w-3 text-[var(--accent)]" />
              Klik neuron untuk buka • Drag untuk geser • Scroll/Pinch untuk zoom
            </span>
          </div>

          {/* Interactive Neural Canvas */}
          <div className="relative min-h-0 flex-1">
            <NeuronGraph
              nodes={filteredGraph.nodes}
              edges={filteredGraph.edges}
              activeNoteId={activeNoteId}
              mode="full"
              showImplicitClusters={showImplicitClusters}
              showOrphans={showOrphans}
              searchQuery={search}
              onSelectNote={(noteId) => {
                onSelectNote(noteId);
                onClose();
              }}
              onCreateGhostNote={(title) => {
                onCreateGhostNote(title);
                onClose();
              }}
            />
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
