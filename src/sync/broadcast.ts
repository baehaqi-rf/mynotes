export type SyncBroadcastMessage =
  | { type: 'folder_changed'; folderId: string; senderId: string }
  | { type: 'note_changed'; noteId: string; senderId: string }
  | { type: 'sync_completed'; latestSeq: number; senderId: string }
  | { type: 'session_expired'; senderId: string }
  | { type: 'wiped'; senderId: string };

const CHANNEL_NAME = 'mynotes-sync-v2';
const tabId =
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}`;

let channel: BroadcastChannel | null = null;
const listeners = new Set<(msg: SyncBroadcastMessage) => void>();

function ensureChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') {
    return null;
  }
  if (!channel) {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent<SyncBroadcastMessage>) => {
      const msg = event.data;
      if (!msg || msg.senderId === tabId) return;
      for (const listener of listeners) {
        listener(msg);
      }
    };
  }
  return channel;
}

export function broadcastSyncEvent(
  event:
    | { type: 'folder_changed'; folderId: string }
    | { type: 'note_changed'; noteId: string }
    | { type: 'sync_completed'; latestSeq: number }
    | { type: 'session_expired' }
    | { type: 'wiped' },
): void {
  const ch = ensureChannel();
  if (!ch) return;
  try {
    ch.postMessage({ ...event, senderId: tabId } as SyncBroadcastMessage);
  } catch {
    // Channel may already be closed during Lock & Wipe
  }
}

export function subscribeSyncBroadcast(
  listener: (msg: SyncBroadcastMessage) => void,
): () => void {
  ensureChannel();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function closeSyncBroadcast(): void {
  if (channel) {
    try {
      channel.close();
    } catch {
      // Ignore close errors
    }
    channel = null;
  }
  listeners.clear();
}
