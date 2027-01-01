import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { GitFork, X } from 'lucide-react';
import type { KnowledgeGraphResponse } from '@shared/types';
import { NeuronGraph } from '@/components/NeuronGraph';
import { GraphSettingsPanel } from '@/components/GraphSettingsPanel';
import {
  DEFAULT_GLOBAL_GRAPH_SETTINGS,
  loadObsidianGraphSettings,
  saveObsidianGraphSettings,
  type ObsidianGraphSettings,
} from '@/utils/graphSettings';

interface FullNeuralMapModalProps {
  open: boolean;
  graph: KnowledgeGraphResponse;
  activeNoteId: string | null;
  onClose: () => void;
  onSelectNote: (noteId: string) => void;
  onCreateGhostNote: (title: string) => void;
}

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

  const [settings, setSettings] = useState<ObsidianGraphSettings>(() =>
    loadObsidianGraphSettings('full'),
  );
  const [settingsOpen, setSettingsOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : false,
  );
  const [isAnimating, setIsAnimating] = useState(false);

  useEffect(() => {
    openRef.current = open;
    onCloseRef.current = onClose;
    if (!open) {
      setIsAnimating(false);
      setSettings((prev) => (prev.searchQuery ? { ...prev, searchQuery: '' } : prev));
    }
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

  // Keep <dialog> mounted so dialog.close() restores native focus & supports light-dismiss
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

  const updateSettings = useCallback((patch: Partial<ObsidianGraphSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveObsidianGraphSettings('full', next);
      return next;
    });
  }, []);

  const resetSettings = useCallback(() => {
    const next = { ...DEFAULT_GLOBAL_GRAPH_SETTINGS };
    setSettings(next);
    saveObsidianGraphSettings('full', next);
    setIsAnimating(false);
  }, []);

  const handleSelectTag = useCallback(
    (tagLabel: string) => {
      const normalized = tagLabel.startsWith('#') ? tagLabel : `#${tagLabel}`;
      updateSettings({
        searchQuery: settings.searchQuery.trim() === normalized ? '' : normalized,
      });
    },
    [settings.searchQuery, updateSettings],
  );

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="m-auto h-[93vh] w-[96vw] max-w-[1440px] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-base)] p-0 text-[var(--text-primary)] shadow-2xl"
    >
      {open ? (
        <div className="flex h-full flex-col">
          {/* Minimal Single-Row Obsidian Graph Header */}
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-3">
            <div className="flex min-w-0 items-center gap-2">
              <GitFork className="h-3.5 w-3.5 shrink-0 text-[#8b5cf6]" />
              <h2
                id={headingId}
                className="truncate text-xs font-semibold tracking-tight text-[var(--text-primary)]"
              >
                Graph view
              </h2>
              <span className="hidden text-[11px] text-[var(--text-muted)] sm:inline">
                · {graph.stats.total_notes} notes · {graph.stats.total_links} links
                {graph.stats.orphan_count > 0 ? ` · ${graph.stats.orphan_count} orphans` : ''}
              </span>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close graph view"
              title="Close (Esc)"
              className="rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Full-Bleed Obsidian Graph Canvas with Floating Settings Drawer */}
          <div className="relative min-h-0 flex-1">
            <NeuronGraph
              nodes={graph.nodes}
              edges={graph.edges}
              activeNoteId={activeNoteId}
              mode="full"
              settings={settings}
              isAnimating={isAnimating}
              onAnimationEnd={() => setIsAnimating(false)}
              settingsOpen={settingsOpen}
              onToggleSettings={() => setSettingsOpen((v) => !v)}
              settingsPanel={
                <GraphSettingsPanel
                  mode="full"
                  settings={settings}
                  onChange={updateSettings}
                  onReset={resetSettings}
                  onClose={() => setSettingsOpen(false)}
                  isAnimating={isAnimating}
                  onToggleAnimate={() => setIsAnimating((v) => !v)}
                />
              }
              onSelectTag={handleSelectTag}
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
