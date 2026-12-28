import { useEffect, useMemo, useRef, useState } from 'react';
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
  const [search, setSearch] = useState('');
  const [paraFilter, setParaFilter] = useState<ParaCategory | 'all'>('all');
  const [showImplicitClusters, setShowImplicitClusters] = useState(true);
  const [showOrphans, setShowOrphans] = useState(true);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const filteredGraph = useMemo(() => {
    if (paraFilter === 'all') {
      return { nodes: graph.nodes, edges: graph.edges };
    }
    const matchingIds = new Set(
      graph.nodes
        .filter((n) => n.para_category === paraFilter || n.is_ghost)
        .map((n) => n.id),
    );
    const nodes = graph.nodes.filter((n) => matchingIds.has(n.id));
    const edges = graph.edges.filter((e) => matchingIds.has(e.source) && matchingIds.has(e.target));
    return { nodes, edges };
  }, [graph.edges, graph.nodes, paraFilter]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="m-auto h-[90vh] w-[94vw] max-w-6xl overflow-hidden rounded-2xl border border-indigo-500/25 bg-[#090c17] p-0 text-slate-100 shadow-2xl"
    >
      <div className="flex h-full flex-col">
        {/* Top Neural Control Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-slate-950/80 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-500/20 text-indigo-400 ring-1 ring-indigo-400/30">
              <Brain className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white">Neural Knowledge Map</h2>
              <p className="text-[11px] text-slate-400">
                {graph.stats.total_notes} catatan • {graph.stats.total_links} sinapsis wikilink
                {graph.stats.ghost_links > 0 ? ` • ${graph.stats.ghost_links} ghost` : ''}
                {graph.stats.orphan_count > 0 ? ` • ${graph.stats.orphan_count} orphan` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari neuron / folder / #tag…"
                className="w-48 rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-2.5 text-xs text-white placeholder-slate-400 outline-none focus:border-indigo-400 sm:w-56"
              />
            </div>

            <button
              type="button"
              onClick={() => setShowImplicitClusters((v) => !v)}
              title="Tampilkan koneksi cluster folder PARA & tag bersama"
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                showImplicitClusters
                  ? 'border-indigo-400/40 bg-indigo-500/20 text-indigo-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-slate-200'
              }`}
            >
              <Network className="h-3.5 w-3.5" />
              Cluster Folder/Tag
            </button>

            <button
              type="button"
              onClick={() => setShowOrphans((v) => !v)}
              title="Tampilkan atau sembunyikan catatan yang belum memiliki wikilink"
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                showOrphans
                  ? 'border-white/15 bg-white/10 text-slate-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-slate-200'
              }`}
            >
              {showOrphans ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              Orphans
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Tutup Neural Map"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* PARA Filter Pills + Legend */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-slate-950/55 px-4 py-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {PARA_FILTER_OPTIONS.map((opt) => {
              const active = paraFilter === opt.value;
              const color = opt.value === 'all' ? null : PARA_COLORS[opt.value];
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setParaFilter(opt.value)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium transition ${
                    active
                      ? 'bg-indigo-500/25 text-white ring-1 ring-indigo-400/50'
                      : 'bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200'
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
          <span className="hidden items-center gap-1.5 text-[10px] text-slate-400 md:inline-flex">
            <Sparkles className="h-3 w-3 text-indigo-400" />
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
    </dialog>
  );
}
