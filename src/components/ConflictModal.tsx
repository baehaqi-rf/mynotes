import { AlertTriangle, Cloud, CopyPlus, Laptop } from 'lucide-react';
import type { ActiveConflict } from '@/sync/syncEngine';
import { ModalDialog } from '@/components/ModalDialog';

interface ConflictModalProps {
  conflict: ActiveConflict | null;
  onResolve: (choice: 'cloud' | 'local' | 'both') => void;
}

export function ConflictModal({ conflict, onResolve }: ConflictModalProps) {
  return (
    <ModalDialog
      open={Boolean(conflict)}
      onClose={() => {
        /* Explicit choice required so data is never overwritten silently */
      }}
      lightDismiss={false}
      labelledBy="conflict-dialog-title"
      className="max-w-4xl"
    >
      {conflict && (
        <div className="flex max-h-[82vh] flex-col">
          <div className="flex items-start gap-3 border-b border-[var(--border-subtle)] bg-amber-500/10 px-5 py-4">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
            <div>
              <h2 id="conflict-dialog-title" className="text-base font-semibold">
                Sync Conflict Detected (409 Conflict)
              </h2>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                &ldquo;{conflict.localNote.title}&rdquo; was modified on another device while you had local edits. Choose how to resolve safely — nothing has been overwritten.
              </p>
            </div>
          </div>

          <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--border-subtle)] overflow-y-auto md:grid-cols-2 md:divide-x md:divide-y-0">
            <div className="flex flex-col p-4">
              <div className="mb-2 flex items-center justify-between text-xs font-semibold">
                <span className="inline-flex items-center gap-1.5 text-[var(--text-primary)]">
                  <Laptop className="h-3.5 w-3.5 text-[var(--accent)]" />
                  Versi Lokal (Perangkat Ini)
                </span>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  v{conflict.localNote.version} ·{' '}
                  {new Date(conflict.localNote.updated_at).toLocaleTimeString()}
                </span>
              </div>
              <div className="mb-2 text-xs font-medium text-[var(--text-secondary)]">
                {conflict.localNote.title}
              </div>
              <pre className="max-h-72 flex-1 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-code)] p-3 font-mono text-xs whitespace-pre-wrap text-[var(--text-secondary)]">
                {conflict.localNote.content_md || '(Empty)'}
              </pre>
            </div>

            <div className="flex flex-col p-4">
              <div className="mb-2 flex items-center justify-between text-xs font-semibold">
                <span className="inline-flex items-center gap-1.5 text-[var(--text-primary)]">
                  <Cloud className="h-3.5 w-3.5 text-emerald-500" />
                  Versi Cloud (Cloudflare D1)
                </span>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  v{conflict.serverNote.version} ·{' '}
                  {new Date(conflict.serverNote.updated_at).toLocaleTimeString()}
                </span>
              </div>
              <div className="mb-2 text-xs font-medium text-[var(--text-secondary)]">
                {conflict.serverNote.title}
              </div>
              <pre className="max-h-72 flex-1 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-code)] p-3 font-mono text-xs whitespace-pre-wrap text-[var(--text-secondary)]">
                {conflict.serverNote.content_md || '(Empty)'}
              </pre>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--surface-code-header)] px-5 py-3.5">
            <button
              type="button"
              onClick={() => onResolve('cloud')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            >
              <Cloud className="h-3.5 w-3.5 text-emerald-500" />
              Pakai Versi Cloud
            </button>
            <button
              type="button"
              onClick={() => onResolve('local')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            >
              <Laptop className="h-3.5 w-3.5 text-[var(--accent)]" />
              Pakai Versi Lokal
            </button>
            <button
              type="button"
              autoFocus
              onClick={() => onResolve('both')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90"
            >
              <CopyPlus className="h-3.5 w-3.5" />
              Simpan Keduanya (Conflict Copy)
            </button>
          </div>
        </div>
      )}
    </ModalDialog>
  );
}
