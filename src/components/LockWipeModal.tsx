import { ShieldAlert } from 'lucide-react';
import { ModalDialog } from '@/components/ModalDialog';

interface LockWipeModalProps {
  open: boolean;
  pendingCount: number;
  onClose: () => void;
  onConfirmWipe: () => void;
}

export function LockWipeModal({
  open,
  pendingCount,
  onClose,
  onConfirmWipe,
}: LockWipeModalProps) {
  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy="lock-wipe-title"
      className="max-w-md"
    >
      <div className="p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-500/12 text-red-500">
            <ShieldAlert className="h-5 w-5" />
          </div>
          <div>
            <h1 id="lock-wipe-title" className="text-base font-semibold text-[var(--text-primary)]">
              Lock &amp; Wipe Local Cache?
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
              This will permanently delete the local IndexedDB database, clear localStorage, close multi-tab sync channels, and sign you out of Cloudflare Access. Safe for shared or office computers.
            </p>
            {pendingCount > 0 && (
              <p className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs font-medium text-amber-600 dark:text-amber-300">
                Warning: You have {pendingCount} unsynced local change(s) in the outbox that will be wiped if not synced first.
              </p>
            )}
          </div>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            autoFocus
            onClick={onClose}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirmWipe}
            className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-700"
          >
            Wipe &amp; Sign Out
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
