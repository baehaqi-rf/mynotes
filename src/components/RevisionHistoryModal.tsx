import { useEffect, useState } from 'react';
import { Clock, History, RotateCcw, X } from 'lucide-react';
import type { NoteRevisionRecord } from '@shared/types';
import { apiClient } from '@/sync/apiClient';
import { ModalDialog } from '@/components/ModalDialog';

interface RevisionHistoryModalProps {
  open: boolean;
  noteId: string | null;
  noteTitle: string;
  onClose: () => void;
  onRestoreRevision: (revision: NoteRevisionRecord) => void;
}

export function RevisionHistoryModal({
  open,
  noteId,
  noteTitle,
  onClose,
  onRestoreRevision,
}: RevisionHistoryModalProps) {
  const [revisions, setRevisions] = useState<NoteRevisionRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !noteId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    apiClient
      .getRevisions(noteId)
      .then((res) => {
        if (cancelled) return;
        setRevisions(res.revisions);
        setSelectedId(res.revisions[0]?.id ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Unable to load revision history');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, noteId]);

  const selected = revisions.find((r) => r.id === selectedId) ?? revisions[0] ?? null;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy="revisions-dialog-title"
      className="max-w-4xl"
    >
      <div className="flex h-[75vh] flex-col">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <History className="h-4 w-4 text-[var(--accent)]" />
            <h2 id="revisions-dialog-title" className="text-sm font-semibold">
              Revision History — {noteTitle || 'Untitled'}
            </h2>
            <span className="rounded-full bg-[var(--surface-active)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
              Up to 10 snapshots
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close revision history"
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Snapshot List */}
          <div className="w-full shrink-0 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--surface-sidebar)] p-2 sm:w-64 sm:border-r sm:border-b-0">
            {loading ? (
              <div className="p-4 text-xs text-[var(--text-muted)]">Loading snapshots…</div>
            ) : error ? (
              <div className="p-4 text-xs text-red-500">{error}</div>
            ) : revisions.length === 0 ? (
              <div className="p-4 text-xs text-[var(--text-muted)]">
                No snapshots recorded yet. Snapshots are created automatically after &gt;15 minutes or &gt;20% content changes.
              </div>
            ) : (
              <div className="space-y-1">
                {revisions.map((rev, idx) => (
                  <button
                    key={rev.id}
                    type="button"
                    onClick={() => setSelectedId(rev.id)}
                    className={`w-full rounded-lg px-3 py-2.5 text-left transition-colors ${
                      selected?.id === rev.id
                        ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs font-medium">
                      <span>Version {rev.version}</span>
                      {idx === 0 && (
                        <span className="rounded bg-[var(--accent)]/15 px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                          Latest
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                      <Clock className="h-3 w-3" />
                      <span>{new Date(rev.created_at).toLocaleString()}</span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Snapshot Preview */}
          <div className="flex min-h-0 flex-1 flex-col bg-[var(--surface-base)]">
            {selected ? (
              <>
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3">
                  <div>
                    <div className="text-sm font-semibold text-[var(--text-primary)]">
                      {selected.title}
                    </div>
                    <div className="text-xs text-[var(--text-muted)]">
                      Snapshot v{selected.version} · {new Date(selected.created_at).toLocaleString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onRestoreRevision(selected);
                      onClose();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Restore This Version
                  </button>
                </div>
                <pre className="flex-1 overflow-auto p-5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
                  {selected.content_md || '(Empty note)'}
                </pre>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
                Select a snapshot to inspect its Markdown content
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
