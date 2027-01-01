import Dexie from 'dexie';
import type { FolderRecord, NoteRecord } from '@shared/types';
import {
  areStringArraysEqual,
  createOutboxNoteBase,
  tryAutoMergeNoteConflict,
  type OutboxNoteBase,
} from '@shared/noteEquality';
import {
  DB_NAME,
  db,
  getLastSyncSeq,
  getSyncMetaString,
  setLastSyncSeq,
  setSyncMetaString,
  type LocalFolder,
  type LocalNote,
  type OutboxItem,
} from '@/db/dexie';
import { ApiError, apiClient, ConflictError, SessionExpiredError } from '@/sync/apiClient';
import {
  broadcastSyncEvent,
  closeSyncBroadcast,
  subscribeSyncBroadcast,
} from '@/sync/broadcast';
import {
  revokeAllPendingBlobPreviews,
  revokePendingBlobPreview,
} from '@/sync/imageUpload';

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'session_expired' | 'conflict' | 'error';

export interface ActiveConflict {
  noteId: string;
  localNote: LocalNote;
  serverNote: NoteRecord;
  outboxId?: number;
}

export interface SyncStateSnapshot {
  status: SyncStatus;
  pendingCount: number;
  blockedAttachmentCount: number;
  blockedAttachmentNoteTitles: string[];
  blockedAttachmentError: string | null;
  lastSyncedAt: number | null;
  lastDataChangedAt: number | null;
  userEmail: string;
  conflict: ActiveConflict | null;
  errorMessage: string | null;
  hydrated: boolean;
}

const DEBOUNCE_PUSH_MS = 1500;
const BACKGROUND_PULL_INTERVAL_MS = 25_000;
const STALE_PULL_THRESHOLD_MS = 4_000;
const FLUSH_LOCK_NAME = 'osmium-sync-flush';

export function stripPendingBlobsFromContent(
  contentMd: string,
  contentJson: string,
  blobIds: ReadonlySet<string>,
): { contentMd: string; contentJson: string; changed: boolean } {
  if (blobIds.size === 0) {
    return { contentMd, contentJson, changed: false };
  }

  let nextMd = contentMd;
  for (const id of blobIds) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    nextMd = nextMd.replace(new RegExp(`!\\[[^\\]]*\\]\\(pending-blob://${escaped}\\)\\n?`, 'g'), '');
    nextMd = nextMd.split(`pending-blob://${id}`).join('');
  }

  let nextJson = contentJson;
  if (contentJson && contentJson !== '{}') {
    try {
      const parsed = JSON.parse(contentJson) as unknown;
      const filterNode = (node: unknown): unknown => {
        if (!node || typeof node !== 'object') return node;
        if (Array.isArray(node)) {
          return node.map(filterNode).filter((n) => n !== null);
        }
        const rec = node as Record<string, unknown>;
        if (rec.type === 'image' && rec.attrs && typeof rec.attrs === 'object') {
          const src = (rec.attrs as Record<string, unknown>).src;
          if (typeof src === 'string' && src.startsWith('pending-blob://')) {
            const id = src.slice('pending-blob://'.length);
            if (blobIds.has(id)) {
              return null;
            }
          }
        }
        if (Array.isArray(rec.content)) {
          return {
            ...rec,
            content: rec.content.map(filterNode).filter((n) => n !== null),
          };
        }
        return rec;
      };
      const cleaned = filterNode(parsed);
      nextJson = JSON.stringify(cleaned);
    } catch {
      // Fall back to empty JSON so Tiptap re-hydrates cleanly from cleaned Markdown
      nextJson = '{}';
    }
  }

  return {
    contentMd: nextMd,
    contentJson: nextJson,
    changed: nextMd !== contentMd || nextJson !== contentJson,
  };
}

class SyncEngine {
  private state: SyncStateSnapshot = {
    status: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'idle',
    pendingCount: 0,
    blockedAttachmentCount: 0,
    blockedAttachmentNoteTitles: [],
    blockedAttachmentError: null,
    lastSyncedAt: null,
    lastDataChangedAt: null,
    userEmail: '',
    conflict: null,
    errorMessage: null,
    hydrated: false,
  };

  private listeners = new Set<(state: SyncStateSnapshot) => void>();
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private pullInterval: ReturnType<typeof setInterval> | null = null;
  private lastPullAt = 0;
  private isFlushing = false;
  private isPulling = false;
  private started = false;
  private inFlightCreateIds = new Set<string>();
  private blockedBlobIds = new Set<string>();
  private lastBlockedBlobError: string | null = null;
  private unsubBroadcast: (() => void) | null = null;

  subscribe(listener: (state: SyncStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): SyncStateSnapshot {
    return this.state;
  }

  private setState(partial: Partial<SyncStateSnapshot>) {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  async refreshPendingCount() {
    const [outboxCount, blobs] = await Promise.all([
      db.outbox.count(),
      db.pending_blobs.toArray(),
    ]);

    const existingBlobIds = new Set(blobs.map((b) => b.id));
    for (const id of Array.from(this.blockedBlobIds)) {
      if (!existingBlobIds.has(id)) {
        this.blockedBlobIds.delete(id);
      }
    }

    const blockedBlobs = blobs.filter((b) => this.blockedBlobIds.has(b.id));
    const titles: string[] = [];
    if (blockedBlobs.length > 0) {
      const seenNoteIds = new Set<string>();
      for (const blob of blockedBlobs) {
        if (seenNoteIds.has(blob.note_id)) continue;
        seenNoteIds.add(blob.note_id);
        const note = await db.notes.get(blob.note_id);
        titles.push(note?.title?.trim() || 'Untitled');
      }
    } else {
      this.lastBlockedBlobError = null;
    }

    this.setState({
      pendingCount: outboxCount + blobs.length,
      blockedAttachmentCount: blockedBlobs.length,
      blockedAttachmentNoteTitles: titles,
      blockedAttachmentError: blockedBlobs.length > 0 ? this.lastBlockedBlobError : null,
    });
  }

  markAttachmentBlocked(blobId: string, errorMessage: string) {
    this.blockedBlobIds.add(blobId);
    this.lastBlockedBlobError = errorMessage;
    void this.refreshPendingCount();
  }

  async start() {
    if (this.started) return;
    this.started = true;

    const cachedEmail = await getSyncMetaString('user_email');
    if (cachedEmail) {
      this.setState({ userEmail: cachedEmail });
    }
    await this.refreshPendingCount();

    // Multi-tab coordination via BroadcastChannel (<5ms latency)
    this.unsubBroadcast = subscribeSyncBroadcast((msg) => {
      if (msg.type === 'session_expired') {
        this.setState({ status: 'session_expired' });
      } else if (msg.type === 'wiped') {
        window.location.href = '/cdn-cgi/access/logout';
      } else if (msg.type === 'note_changed' || msg.type === 'folder_changed') {
        // Refresh outbox count when another tab mutates local IndexedDB
        void this.refreshPendingCount();
      } else if (msg.type === 'sync_completed') {
        void this.refreshPendingCount();
        this.setState({
          lastSyncedAt: Date.now(),
          status: this.state.conflict
            ? 'conflict'
            : navigator.onLine
              ? 'idle'
              : 'offline',
          errorMessage: this.state.conflict ? this.state.errorMessage : null,
        });
        void getLastSyncSeq().then((localSeq) => {
          if (msg.latestSeq > localSeq && navigator.onLine) {
            void this.pullDelta();
          }
        });
      }
    });

    window.addEventListener('online', this.handleOnline);
    window.addEventListener('offline', this.handleOffline);
    window.addEventListener('focus', this.handleFocusOrVisible);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('beforeunload', this.handleBeforeUnload);
    window.addEventListener('pagehide', this.handleBeforeUnload);

    this.pullInterval = setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        navigator.onLine &&
        !this.isFlushing &&
        !this.isPulling &&
        !this.state.conflict &&
        this.state.status !== 'session_expired'
      ) {
        void this.pullDelta();
      }
    }, BACKGROUND_PULL_INTERVAL_MS);

    await this.initialHydrateAndSync();
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (this.pullInterval) {
      clearInterval(this.pullInterval);
      this.pullInterval = null;
    }
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('offline', this.handleOffline);
    window.removeEventListener('focus', this.handleFocusOrVisible);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('beforeunload', this.handleBeforeUnload);
    window.removeEventListener('pagehide', this.handleBeforeUnload);
    this.unsubBroadcast?.();
    this.unsubBroadcast = null;
  }

  pullIfStale(minAgeMs = STALE_PULL_THRESHOLD_MS) {
    if (
      !navigator.onLine ||
      this.isFlushing ||
      this.isPulling ||
      this.state.conflict ||
      this.state.status === 'session_expired'
    ) {
      return;
    }
    if (Date.now() - this.lastPullAt >= minAgeMs) {
      void this.pullDelta();
    }
  }

  private handleOnline = () => {
    this.blockedBlobIds.clear();
    this.lastBlockedBlobError = null;
    if (this.state.status === 'offline' || this.state.status === 'error') {
      this.setState({ status: 'idle', errorMessage: null });
    }
    void this.syncNow();
  };

  private handleOffline = () => {
    this.setState({ status: 'offline' });
  };

  private handleFocusOrVisible = () => {
    if (!navigator.onLine) return;
    if (this.state.status === 'session_expired') {
      void this.syncNow();
      return;
    }
    void this.pullDelta();
  };

  private handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      this.handleFocusOrVisible();
    } else if (document.visibilityState === 'hidden') {
      void this.flushOutbox();
    }
  };

  private handleBeforeUnload = () => {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    void this.flushOutbox();
  };

  /**
   * Initial Hydration (PRD §3.6):
   * On a fresh device (last_sync_seq === 0), pull all active folders and note metadata
   * (without content_json/content_md), then lazy-load note bodies when opened.
   */
  async initialHydrateAndSync() {
    if (!navigator.onLine) {
      this.setState({ status: 'offline', hydrated: true });
      return;
    }

    const lastSeq = await getLastSyncSeq();
    const localNoteCount = await db.notes.count();

    if (lastSeq === 0 && localNoteCount === 0) {
      this.setState({ status: 'syncing', errorMessage: null });
      try {
        const workspace = await apiClient.getWorkspace();
        await db.transaction('rw', [db.folders, db.notes, db.sync_meta], async () => {
          if (workspace.folders.length > 0) {
            await db.folders.bulkPut(workspace.folders);
          }
          if (workspace.notes.length > 0) {
            const metaNotes: LocalNote[] = workspace.notes.map((n) => ({
              ...n,
              content_json: '{}',
              content_md: '',
              is_content_loaded: false,
            }));
            await db.notes.bulkPut(metaNotes);
          }
          await setLastSyncSeq(workspace.latest_sync_seq);
          await setSyncMetaString('user_email', workspace.user_email);
        });

        this.setState({
          status: 'idle',
          userEmail: workspace.user_email,
          lastSyncedAt: Date.now(),
          hydrated: true,
        });
        broadcastSyncEvent({ type: 'sync_completed', latestSeq: workspace.latest_sync_seq });
        return;
      } catch (err) {
        this.handleSyncError(err);
        this.setState({ hydrated: true });
        return;
      }
    }

    this.setState({ hydrated: true });
    await this.syncNow();
    if (!this.state.userEmail && navigator.onLine && this.state.status !== 'session_expired') {
      void apiClient
        .checkHealth()
        .then(async (health) => {
          if (health.user_email) {
            await setSyncMetaString('user_email', health.user_email);
            this.setState({ userEmail: health.user_email });
          }
        })
        .catch(() => {
          // Non-critical metadata lookup
        });
    }
  }

  /**
   * Lazy-load a note's full content_json and content_md when opened if not yet cached locally.
   * Preserves unsynced local metadata (e.g. sidebar rename or folder move) if queued in outbox.
   */
  async ensureNoteContentLoaded(noteId: string): Promise<LocalNote | undefined> {
    const local = await db.notes.get(noteId);
    if (!local) return undefined;
    if (local.is_content_loaded || !navigator.onLine) {
      return local;
    }

    try {
      const fullNote = await apiClient.getNote(noteId);
      const pendingLocal = await db.outbox
        .where('entity_id')
        .equals(noteId)
        .filter((o) => o.entity_type === 'note')
        .first();

      const updated: LocalNote = pendingLocal
        ? {
            ...local,
            content_json: fullNote.content_json,
            content_md: fullNote.content_md,
            is_content_loaded: true,
          }
        : {
            id: fullNote.id,
            folder_id: fullNote.folder_id,
            title: fullNote.title,
            content_json: fullNote.content_json,
            content_md: fullNote.content_md,
            tags: fullNote.tags,
            is_pinned: fullNote.is_pinned,
            version: fullNote.version,
            sync_seq: fullNote.sync_seq,
            created_at: fullNote.created_at,
            updated_at: fullNote.updated_at,
            deleted_at: fullNote.deleted_at,
            is_content_loaded: true,
          };

      await db.notes.put(updated);
      broadcastSyncEvent({ type: 'note_changed', noteId });
      return updated;
    } catch (err) {
      this.handleSyncError(err);
      return local;
    }
  }

  schedulePush() {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
    }
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.flushOutbox();
    }, DEBOUNCE_PUSH_MS);
  }

  async syncNow() {
    if (!navigator.onLine) {
      this.setState({ status: 'offline' });
      return;
    }
    this.blockedBlobIds.clear();
    this.lastBlockedBlobError = null;
    if (this.state.status === 'session_expired') {
      try {
        const health = await apiClient.checkHealth();
        this.setState({
          status: 'idle',
          userEmail: health.user_email || this.state.userEmail,
          errorMessage: null,
        });
      } catch (err) {
        this.handleSyncError(err);
        return;
      }
    }
    await this.flushOutbox();
    const afterPush = this.state;
    if (afterPush.status === 'session_expired' || afterPush.status === 'conflict') {
      return;
    }
    const preservedError = afterPush.status === 'error' ? afterPush.errorMessage : null;
    await this.pullDelta();
    if (preservedError && this.state.status === 'idle') {
      this.setState({ status: 'error', errorMessage: preservedError });
    }
  }

  // --- Local-First Mutations (0ms write to IndexedDB + Outbox Queue) ---

  private async nextOutboxTimestamp(existingCreatedAt?: number): Promise<number> {
    const now = Date.now();
    const latest = await db.outbox.orderBy('created_at').last();
    const maxSeen = Math.max(existingCreatedAt ?? 0, latest?.created_at ?? 0);
    return Math.max(now, maxSeen + 1);
  }

  private async upsertNoteOutboxInTx(
    note: LocalNote,
    operation: 'create' | 'update',
    baseNote?: LocalNote,
  ) {
    const existingOutbox = await db.outbox
      .where('entity_id')
      .equals(note.id)
      .filter(
        (item) =>
          item.entity_type === 'note' &&
          item.operation !== 'delete' &&
          item.operation !== 'hard_delete',
      )
      .first();

    const payload: Record<string, unknown> = {
      id: note.id,
      folder_id: note.folder_id,
      title: note.title,
      tags: note.tags,
      is_pinned: note.is_pinned,
      version: note.version,
    };
    if (operation === 'create' || note.is_content_loaded) {
      payload.content_json = note.content_json;
      payload.content_md = note.content_md;
    }

    const createdAt = await this.nextOutboxTimestamp(existingOutbox?.created_at);
    if (existingOutbox && existingOutbox.id !== undefined) {
      await db.outbox.update(existingOutbox.id, {
        // Preserve 'create' if the note hasn't been created on the server yet
        operation: existingOutbox.operation === 'create' ? 'create' : operation,
        payload: {
          ...existingOutbox.payload,
          ...payload,
        },
        base: existingOutbox.base ?? (baseNote ? createOutboxNoteBase(baseNote) : undefined),
        created_at: createdAt,
      });
    } else {
      const base: OutboxNoteBase | undefined =
        operation === 'update' ? createOutboxNoteBase(baseNote ?? note) : undefined;
      await db.outbox.add({
        entity_type: 'note',
        entity_id: note.id,
        operation,
        payload,
        base,
        created_at: createdAt,
      });
    }
  }

  async saveNoteLocal(note: LocalNote, operation: 'create' | 'update') {
    await db.transaction('rw', [db.notes, db.outbox], async () => {
      const existing = operation === 'update' ? await db.notes.get(note.id) : undefined;
      await db.notes.put(note);
      await this.upsertNoteOutboxInTx(note, operation, existing);
    });

    broadcastSyncEvent({ type: 'note_changed', noteId: note.id });
    await this.refreshPendingCount();
    this.schedulePush();
  }

  async patchNoteLocal(
    noteId: string,
    patch: {
      title?: string;
      content_json?: string;
      content_md?: string;
      tags?: string[];
      folder_id?: string | null;
      is_pinned?: boolean;
    },
  ): Promise<LocalNote | undefined> {
    let updated: LocalNote | undefined;
    let didMutate = false;
    await db.transaction('rw', [db.notes, db.outbox], async () => {
      const current = await db.notes.get(noteId);
      if (!current) return;

      const hasChange =
        (patch.title !== undefined && patch.title !== current.title) ||
        (patch.folder_id !== undefined && patch.folder_id !== current.folder_id) ||
        (patch.is_pinned !== undefined && patch.is_pinned !== current.is_pinned) ||
        (patch.content_md !== undefined && patch.content_md !== current.content_md) ||
        (patch.content_json !== undefined && patch.content_json !== current.content_json) ||
        (patch.tags !== undefined && !areStringArraysEqual(patch.tags, current.tags));

      if (!hasChange) {
        updated = current;
        return;
      }

      didMutate = true;
      const contentChanged =
        patch.content_json !== undefined || patch.content_md !== undefined;
      updated = {
        ...current,
        ...patch,
        updated_at: Date.now(),
        is_content_loaded: contentChanged ? true : current.is_content_loaded,
      };
      await db.notes.put(updated);
      await this.upsertNoteOutboxInTx(updated, 'update', current);
    });

    if (!updated || !didMutate) return updated;
    broadcastSyncEvent({ type: 'note_changed', noteId });
    await this.refreshPendingCount();
    this.schedulePush();
    return updated;
  }

  async deleteNoteLocal(noteId: string, hard = false) {
    const now = Date.now();
    await db.transaction('rw', [db.notes, db.outbox, db.pending_blobs], async () => {
      if (hard) {
        await db.notes.delete(noteId);
        // Clean up any offline blobs queued for a permanently deleted note
        const orphanBlobs = await db.pending_blobs.where('note_id').equals(noteId).toArray();
        for (const blob of orphanBlobs) {
          await db.pending_blobs.delete(blob.id);
        }
      } else {
        await db.notes.update(noteId, { deleted_at: now, updated_at: now });
      }
      // Collapse prior pending updates for this note if deleting
      const existing = await db.outbox
        .where('entity_id')
        .equals(noteId)
        .filter((item) => item.entity_type === 'note')
        .toArray();

      const wasOnlyLocalCreate =
        existing.some((i) => i.operation === 'create') && !this.inFlightCreateIds.has(noteId);
      for (const item of existing) {
        if (item.id !== undefined) await db.outbox.delete(item.id);
      }

      // If note was never created on the server (and no create is in flight), no server call needed
      if (!wasOnlyLocalCreate) {
        const createdAt = await this.nextOutboxTimestamp();
        await db.outbox.add({
          entity_type: 'note',
          entity_id: noteId,
          operation: hard ? 'hard_delete' : 'delete',
          payload: { id: noteId },
          created_at: createdAt,
        });
      }
    });

    broadcastSyncEvent({ type: 'note_changed', noteId });
    await this.refreshPendingCount();
    void this.flushOutbox();
  }

  async restoreNoteLocal(noteId: string) {
    let didRestore = false;
    await db.transaction('rw', [db.notes, db.outbox], async () => {
      const existing = await db.notes.get(noteId);
      if (!existing) return;
      didRestore = true;

      const restored: LocalNote = {
        ...existing,
        deleted_at: null,
        updated_at: Date.now(),
      };
      await db.notes.put(restored);

      // Collapse prior outbox entries for this note so stale delete/update ops don't replay
      const prior = await db.outbox
        .where('entity_id')
        .equals(noteId)
        .filter((item) => item.entity_type === 'note')
        .toArray();
      for (const item of prior) {
        if (item.id !== undefined) await db.outbox.delete(item.id);
      }

      const createdAt = await this.nextOutboxTimestamp();
      await db.outbox.add({
        entity_type: 'note',
        entity_id: noteId,
        operation: 'update',
        payload: {
          restore: true,
          version: existing.version,
        },
        created_at: createdAt,
      });
    });

    if (!didRestore) return;
    broadcastSyncEvent({ type: 'note_changed', noteId });
    await this.refreshPendingCount();
    void this.flushOutbox();
  }

  async saveFolderLocal(folder: LocalFolder, operation: 'create' | 'update') {
    await db.transaction('rw', [db.folders, db.outbox], async () => {
      await db.folders.put(folder);
      const existingOutbox = await db.outbox
        .where('entity_id')
        .equals(folder.id)
        .filter((item) => item.entity_type === 'folder' && item.operation !== 'delete')
        .first();

      const payload = {
        id: folder.id,
        name: folder.name,
        parent_id: folder.parent_id,
        sort_order: folder.sort_order,
      };

      const createdAt = await this.nextOutboxTimestamp(existingOutbox?.created_at);
      if (existingOutbox && existingOutbox.id !== undefined) {
        await db.outbox.update(existingOutbox.id, {
          operation: existingOutbox.operation === 'create' ? 'create' : operation,
          payload,
          created_at: createdAt,
        });
      } else {
        await db.outbox.add({
          entity_type: 'folder',
          entity_id: folder.id,
          operation,
          payload,
          created_at: createdAt,
        });
      }
    });

    broadcastSyncEvent({ type: 'folder_changed', folderId: folder.id });
    await this.refreshPendingCount();
    void this.flushOutbox();
  }

  async deleteFolderLocal(folderId: string) {
    const now = Date.now();
    await db.transaction('rw', [db.folders, db.notes, db.outbox], async () => {
      const targetFolder = await db.folders.get(folderId);
      const fallbackParentId = targetFolder?.parent_id ?? null;

      await db.folders.update(folderId, { deleted_at: now, updated_at: now });

      // Reparent direct child subfolders so they remain visible in the folder tree
      const childFolders = await db.folders.where('parent_id').equals(folderId).toArray();
      for (const child of childFolders) {
        if (child.deleted_at === null) {
          await db.folders.update(child.id, { parent_id: fallbackParentId, updated_at: now });
        }
      }

      // Move notes in deleted folder to root locally to match server soft-delete behavior
      const folderNotes = await db.notes.where('folder_id').equals(folderId).toArray();
      for (const n of folderNotes) {
        await db.notes.update(n.id, { folder_id: null, updated_at: now });
        const pendingNoteOutbox = await db.outbox
          .where('entity_id')
          .equals(n.id)
          .filter((o) => o.entity_type === 'note' && o.payload.folder_id === folderId)
          .toArray();
        for (const pending of pendingNoteOutbox) {
          if (pending.id !== undefined) {
            await db.outbox.update(pending.id, {
              payload: { ...pending.payload, folder_id: null },
            });
          }
        }
      }

      const existing = await db.outbox
        .where('entity_id')
        .equals(folderId)
        .filter((item) => item.entity_type === 'folder')
        .toArray();
      const wasOnlyLocalCreate = existing.some((i) => i.operation === 'create');
      for (const item of existing) {
        if (item.id !== undefined) await db.outbox.delete(item.id);
      }

      if (!wasOnlyLocalCreate) {
        const createdAt = await this.nextOutboxTimestamp();
        await db.outbox.add({
          entity_type: 'folder',
          entity_id: folderId,
          operation: 'delete',
          payload: { id: folderId },
          created_at: createdAt,
        });
      }
    });

    broadcastSyncEvent({ type: 'folder_changed', folderId });
    await this.refreshPendingCount();
    void this.flushOutbox();
  }

  /**
   * Flush offline image blobs to R2 and replace `pending-blob://<id>` references inside notes.
   * Auto-prunes orphaned blobs whose note was deleted or no longer references the placeholder,
   * and isolates HTTP 403 proxy upload rejections so text notes continue syncing cleanly.
   */
  private async flushPendingBlobs(): Promise<{
    hadFatalError: boolean;
    firstError: string | null;
  }> {
    let firstError: string | null = null;
    const blobs = await db.pending_blobs.orderBy('created_at').toArray();

    for (const item of blobs) {
      const placeholder = `pending-blob://${item.id}`;
      const noteExists = await db.notes.get(item.note_id);
      if (!noteExists) {
        await db.pending_blobs.delete(item.id);
        this.blockedBlobIds.delete(item.id);
        revokePendingBlobPreview(item.id);
        continue;
      }
      if (noteExists.deleted_at !== null) {
        // Keep pending blob while note is soft-deleted in Trash so restoring the note preserves the image
        continue;
      }

      if (
        noteExists.is_content_loaded &&
        !noteExists.content_json.includes(placeholder) &&
        !noteExists.content_md.includes(placeholder)
      ) {
        // Blob placeholder was already removed from the note — prune stale local blob
        await db.pending_blobs.delete(item.id);
        this.blockedBlobIds.delete(item.id);
        revokePendingBlobPreview(item.id);
        continue;
      }

      if (this.blockedBlobIds.has(item.id)) {
        // Already rejected with HTTP 403 by network proxy in this session — avoid spamming on every keystroke
        continue;
      }

      const pendingCreate = await db.outbox
        .where('entity_id')
        .equals(item.note_id)
        .filter((o) => o.entity_type === 'note' && o.operation === 'create')
        .first();
      if (pendingCreate) {
        continue;
      }

      try {
        const uploaded = await apiClient.uploadAttachment(item.note_id, item.blob, item.file_name);

        await db.transaction('rw', [db.notes, db.outbox, db.pending_blobs], async () => {
          const note = await db.notes.get(item.note_id);
          if (note) {
            const nextJson = note.content_json.split(placeholder).join(uploaded.url);
            const nextMd = note.content_md.split(placeholder).join(uploaded.url);
            if (nextJson !== note.content_json || nextMd !== note.content_md) {
              const now = Date.now();
              await db.notes.update(note.id, {
                content_json: nextJson,
                content_md: nextMd,
                updated_at: now,
              });
              const outboxItem = await db.outbox
                .where('entity_id')
                .equals(note.id)
                .filter(
                  (o) =>
                    o.entity_type === 'note' &&
                    o.operation !== 'delete' &&
                    o.operation !== 'hard_delete',
                )
                .first();
              const createdAt = await this.nextOutboxTimestamp(outboxItem?.created_at);
              if (outboxItem && outboxItem.id !== undefined) {
                await db.outbox.update(outboxItem.id, {
                  payload: {
                    ...outboxItem.payload,
                    content_json: nextJson,
                    content_md: nextMd,
                  },
                  created_at: createdAt,
                });
              } else {
                await db.outbox.add({
                  entity_type: 'note',
                  entity_id: note.id,
                  operation: 'update',
                  payload: {
                    id: note.id,
                    folder_id: note.folder_id,
                    title: note.title,
                    content_json: nextJson,
                    content_md: nextMd,
                    tags: note.tags,
                    is_pinned: note.is_pinned,
                    version: note.version,
                  },
                  base: createOutboxNoteBase(note),
                  created_at: createdAt,
                });
              }
            }
          }
          await db.pending_blobs.delete(item.id);
        });
        this.blockedBlobIds.delete(item.id);
        revokePendingBlobPreview(item.id);
      } catch (err) {
        if (err instanceof SessionExpiredError) {
          this.handleSyncError(err);
          return { hadFatalError: true, firstError: err.message };
        }
        if (err instanceof ApiError) {
          if (err.status === 403) {
            // Isolate proxy/DLP attachment upload rejection from text note sync
            this.blockedBlobIds.add(item.id);
            this.lastBlockedBlobError = err.message;
            continue;
          }
          firstError ??= err.message;
          continue;
        }
        this.handleSyncError(err);
        return {
          hadFatalError: true,
          firstError: err instanceof Error ? err.message : 'Network error',
        };
      }
    }

    return { hadFatalError: false, firstError };
  }

  /**
   * Discards stuck local pending image uploads (e.g. when the current network proxy
   * blocks multipart file uploads with HTTP 403) and removes their broken `pending-blob://`
   * placeholders from the affected notes cleanly.
   */
  async discardPendingAttachments(): Promise<number> {
    const blobs = await db.pending_blobs.toArray();
    if (blobs.length === 0) {
      this.blockedBlobIds.clear();
      this.lastBlockedBlobError = null;
      revokeAllPendingBlobPreviews();
      await this.refreshPendingCount();
      return 0;
    }

    const byNote = new Map<string, Set<string>>();
    for (const blob of blobs) {
      let set = byNote.get(blob.note_id);
      if (!set) {
        set = new Set<string>();
        byNote.set(blob.note_id, set);
      }
      set.add(blob.id);
    }

    const updatedNoteIds: string[] = [];
    await db.transaction('rw', [db.notes, db.outbox, db.pending_blobs], async () => {
      await db.pending_blobs.clear();
      revokeAllPendingBlobPreviews();

      for (const [noteId, blobIds] of byNote.entries()) {
        const note = await db.notes.get(noteId);
        if (!note || !note.is_content_loaded) continue;
        const cleaned = stripPendingBlobsFromContent(note.content_md, note.content_json, blobIds);
        if (!cleaned.changed) continue;

        const nextNote: LocalNote = {
          ...note,
          content_md: cleaned.contentMd,
          content_json: cleaned.contentJson,
          updated_at: Date.now(),
        };
        await db.notes.put(nextNote);
        await this.upsertNoteOutboxInTx(nextNote, 'update', note);
        updatedNoteIds.push(noteId);
      }
    });

    this.blockedBlobIds.clear();
    this.lastBlockedBlobError = null;
    if (this.state.status === 'error' && this.state.errorMessage?.includes('/api/attachments')) {
      this.setState({ status: 'idle', errorMessage: null });
    }
    for (const noteId of updatedNoteIds) {
      broadcastSyncEvent({ type: 'note_changed', noteId });
    }
    await this.refreshPendingCount();
    if (updatedNoteIds.length > 0 && navigator.onLine) {
      void this.flushOutbox();
    }
    return blobs.length;
  }

  /**
   * Safely deletes an outbox entry only if it was NOT modified by newer user edits
   * while the network request was in flight. If newer edits arrived, preserves the
   * entry, advances its version/operation, and requests a follow-up push.
   */
  private async finalizeOutboxItem(
    item: OutboxItem,
    syncedVersion?: number,
  ): Promise<boolean> {
    if (item.id === undefined) return false;
    const latest = await db.outbox.get(item.id);
    if (!latest) return false;

    if (latest.created_at === item.created_at) {
      await db.outbox.delete(item.id);
      return false;
    }

    // User edited the same entity while the previous push was in flight — keep the newer changes!
    const nextPayload: Record<string, unknown> = { ...latest.payload };
    if (typeof syncedVersion === 'number') {
      nextPayload.version = syncedVersion;
    }
    await db.outbox.update(item.id, {
      operation: item.operation === 'create' ? 'update' : latest.operation,
      payload: nextPayload,
    });
    return true;
  }

  private async processOutboxBatch(items: OutboxItem[]): Promise<{
    hadFatalError: boolean;
    firstError: string | null;
    needsFollowUp: boolean;
    needsPull: boolean;
  }> {
    let firstError: string | null = null;
    let needsFollowUp = false;
    let needsPull = false;

    for (const item of items) {
      try {
        let syncedVersion: number | undefined;
        if (item.entity_type === 'folder') {
          await this.pushFolderOutboxItem(item);
        } else {
          const pushRes = await this.pushNoteOutboxItem(item);
          syncedVersion = pushRes.syncedVersion;
          if (pushRes.needsPull) needsPull = true;
        }
        const followUp = await this.finalizeOutboxItem(item, syncedVersion);
        if (followUp) needsFollowUp = true;
      } catch (err) {
        if (err instanceof SessionExpiredError) {
          this.handleSyncError(err);
          return { hadFatalError: true, firstError: err.message, needsFollowUp, needsPull };
        }
        if (err instanceof ConflictError) {
          // Conflict modal state is set in pushNoteOutboxItem; continue syncing unrelated items
          firstError ??= err.message;
          continue;
        }
        if (err instanceof ApiError) {
          // Non-network API rejection (e.g. 400/413): record error and continue unrelated items
          firstError ??= err.message;
          continue;
        }
        // Network failure / offline: stop batch cleanly
        this.handleSyncError(err);
        return {
          hadFatalError: true,
          firstError: err instanceof Error ? err.message : 'Network error',
          needsFollowUp,
          needsPull,
        };
      }
    }

    return { hadFatalError: false, firstError, needsFollowUp, needsPull };
  }

  async flushOutbox(): Promise<void> {
    if (this.isFlushing || !navigator.onLine) return;
    if (this.state.status === 'session_expired') return;

    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      await navigator.locks.request(FLUSH_LOCK_NAME, async () => {
        await this.flushOutboxInternal();
      });
      return;
    }

    await this.flushOutboxInternal();
  }

  private async flushOutboxInternal(): Promise<void> {
    if (this.isFlushing || !navigator.onLine) return;
    if (this.state.status === 'session_expired') return;

    const [outboxCount, blobs] = await Promise.all([
      db.outbox.count(),
      db.pending_blobs.toArray(),
    ]);
    const actionableBlobs = blobs.filter((b) => !this.blockedBlobIds.has(b.id));
    if (outboxCount === 0 && actionableBlobs.length === 0) return;

    this.isFlushing = true;
    this.setState({ status: 'syncing', errorMessage: null });

    let needsFollowUp = false;
    let needsPull = false;
    let firstError: string | null = null;
    let hadFatalError = false;

    try {
      // Phase 1: Push folder creates/updates & note creates FIRST so D1 foreign keys exist
      // before uploading offline image blobs to /api/attachments.
      const initialItems = await db.outbox.orderBy('id').toArray();
      const createPhase = initialItems.filter(
        (i) =>
          (i.entity_type === 'folder' && i.operation !== 'delete') ||
          (i.entity_type === 'note' && i.operation === 'create'),
      );
      const attemptedPhase1Ids = new Set<number>();
      for (const item of createPhase) {
        if (item.id !== undefined) attemptedPhase1Ids.add(item.id);
      }

      if (createPhase.length > 0) {
        const res1 = await this.processOutboxBatch(createPhase);
        needsFollowUp = needsFollowUp || res1.needsFollowUp;
        needsPull = needsPull || res1.needsPull;
        firstError ??= res1.firstError;
        if (res1.hadFatalError) {
          hadFatalError = true;
          return;
        }
      }

      // Phase 2: Upload offline pending image blobs (now safe against D1 attachments.note_id FK)
      const blobRes = await this.flushPendingBlobs();
      firstError ??= blobRes.firstError;
      if (blobRes.hadFatalError) {
        hadFatalError = true;
        return;
      }

      // Phase 3: Push remaining note updates, deletes, and folder deletes (including URL swaps from Phase 2),
      // excluding items already attempted in Phase 1 so failures are not sent twice in one flush.
      const remainingItems = (await db.outbox.orderBy('id').toArray()).filter(
        (i) => i.id === undefined || !attemptedPhase1Ids.has(i.id),
      );
      if (remainingItems.length > 0) {
        const res2 = await this.processOutboxBatch(remainingItems);
        needsFollowUp = needsFollowUp || res2.needsFollowUp;
        needsPull = needsPull || res2.needsPull;
        firstError ??= res2.firstError;
        if (res2.hadFatalError) {
          hadFatalError = true;
          return;
        }
      }

      await this.refreshPendingCount();
      if (this.state.conflict) {
        this.setState({ status: 'conflict' });
      } else if (firstError) {
        this.setState({ status: 'error', errorMessage: firstError });
      } else {
        const now = Date.now();
        this.setState({
          status: 'idle',
          lastSyncedAt: now,
          lastDataChangedAt: now,
          errorMessage: null,
        });
        const seq = await getLastSyncSeq();
        broadcastSyncEvent({ type: 'sync_completed', latestSeq: seq });
      }
    } catch (err) {
      hadFatalError = true;
      this.handleSyncError(err);
    } finally {
      this.isFlushing = false;
      await this.refreshPendingCount();
    }

    // If a note rename propagated wikilink updates to other notes on the server,
    // pull the delta immediately so local Dexie gets the updated [[New Title]] and bumped versions.
    if (
      !hadFatalError &&
      needsPull &&
      navigator.onLine &&
      !this.state.conflict &&
      this.getSnapshot().status !== 'session_expired'
    ) {
      const preservedError = this.state.status === 'error' ? this.state.errorMessage : null;
      await this.pullDelta();
      if (preservedError && this.state.status === 'idle') {
        this.setState({ status: 'error', errorMessage: preservedError });
      }
    }

    if (needsFollowUp && navigator.onLine && this.getSnapshot().status !== 'session_expired') {
      this.schedulePush();
    }
  }

  private async pushFolderOutboxItem(item: {
    entity_id: string;
    operation: string;
    payload: Record<string, unknown>;
  }) {
    if (item.operation === 'create') {
      const created = await apiClient.createFolder(
        item.payload as { id: string; name: string; parent_id: string | null; sort_order: number },
      );
      await db.folders.put(created);
    } else if (item.operation === 'update') {
      const updated = await apiClient.updateFolder(
        item.entity_id,
        item.payload as { name?: string; parent_id?: string | null; sort_order?: number },
      );
      await db.folders.put(updated);
    } else if (item.operation === 'delete') {
      const deleted = await apiClient.deleteFolder(item.entity_id, false);
      if ('sync_seq' in deleted) {
        await db.folders.put(deleted as FolderRecord);
      }
    }
  }

  private async pushNoteOutboxItem(
    item: {
      id?: number;
      entity_id: string;
      operation: string;
      payload: Record<string, unknown>;
      base?: OutboxNoteBase;
      created_at?: number;
    },
    attempt = 0,
  ): Promise<{ syncedVersion?: number; needsPull?: boolean }> {
    if (item.operation === 'create') {
      this.inFlightCreateIds.add(item.entity_id);
      try {
        const created = await apiClient.createNote(
          item.payload as {
            id: string;
            folder_id: string | null;
            title: string;
            content_json: string;
            content_md: string;
            tags: string[];
            is_pinned: boolean;
          },
        );
        await db.notes.update(created.id, {
          version: created.version,
          sync_seq: created.sync_seq,
          updated_at: created.updated_at,
          created_at: created.created_at,
        });
        return { syncedVersion: created.version };
      } finally {
        this.inFlightCreateIds.delete(item.entity_id);
      }
    }

    if (item.operation === 'update') {
      try {
        const updated = await apiClient.updateNote(item.entity_id, item.payload);
        const currentLocal = await db.notes.get(updated.id);
        const preserveLocalDelete =
          Boolean(currentLocal && currentLocal.deleted_at !== null) &&
          updated.deleted_at === null &&
          !item.payload.restore;
        await db.notes.update(updated.id, {
          version: updated.version,
          sync_seq: updated.sync_seq,
          updated_at: updated.updated_at,
          ...(preserveLocalDelete ? {} : { deleted_at: updated.deleted_at }),
        });
        return {
          syncedVersion: updated.version,
          needsPull: Boolean(updated.propagated_count && updated.propagated_count > 0),
        };
      } catch (err) {
        if (err instanceof ConflictError) {
          const localNote = await db.notes.get(item.entity_id);
          if (!localNote) {
            await db.notes.put({ ...err.serverNote, is_content_loaded: true });
            broadcastSyncEvent({ type: 'note_changed', noteId: err.serverNote.id });
            return { syncedVersion: err.serverNote.version };
          }

          const hasNewerLocalTyping = async (): Promise<boolean> => {
            if (item.id === undefined || item.created_at === undefined) return false;
            const latestOutbox = await db.outbox.get(item.id);
            return Boolean(latestOutbox && latestOutbox.created_at !== item.created_at);
          };

          const resolution = tryAutoMergeNoteConflict(
            localNote,
            err.serverNote,
            item.base,
            item.payload,
          );

          if (resolution.kind === 'adopt_server') {
            if (await hasNewerLocalTyping()) {
              await db.notes.update(item.entity_id, {
                version: err.serverNote.version,
                sync_seq: err.serverNote.sync_seq,
                updated_at: err.serverNote.updated_at,
              });
            } else {
              await db.notes.put({ ...err.serverNote, is_content_loaded: true });
            }
            broadcastSyncEvent({ type: 'note_changed', noteId: err.serverNote.id });
            return { syncedVersion: err.serverNote.version };
          }

          if (resolution.kind === 'rebase' && attempt === 0) {
            const rebased = await this.pushNoteOutboxItem(
              {
                ...item,
                payload: resolution.mergedPayload,
                base: createOutboxNoteBase(err.serverNote),
              },
              attempt + 1,
            );
            if (!(await hasNewerLocalTyping())) {
              await db.notes.update(item.entity_id, {
                folder_id: resolution.mergedNote.folder_id,
                title: resolution.mergedNote.title,
                content_json: resolution.mergedNote.content_json,
                content_md: resolution.mergedNote.content_md,
                tags: resolution.mergedNote.tags,
                is_pinned: resolution.mergedNote.is_pinned,
                deleted_at: resolution.mergedNote.deleted_at,
                is_content_loaded: true,
              });
            }
            broadcastSyncEvent({ type: 'note_changed', noteId: item.entity_id });
            return rebased;
          }

          this.setState({
            status: 'conflict',
            conflict: {
              noteId: item.entity_id,
              localNote,
              serverNote: err.serverNote,
              outboxId: item.id,
            },
          });
          throw err;
        }
        throw err;
      }
    }

    if (item.operation === 'delete') {
      const deleted = await apiClient.deleteNote(item.entity_id, false);
      if ('sync_seq' in deleted) {
        await db.notes.update(item.entity_id, {
          deleted_at: deleted.deleted_at,
          sync_seq: deleted.sync_seq,
          updated_at: deleted.updated_at,
        });
      }
      return {};
    }

    if (item.operation === 'hard_delete') {
      await apiClient.deleteNote(item.entity_id, true);
    }
    return {};
  }

  /**
   * Paginated Monotonic Delta Sync Pull (PRD §3.6):
   * Calls GET /api/sync?cursor={last_sync_seq}&limit=100 until has_more === false.
   */
  async pullDelta(): Promise<void> {
    if (this.isPulling || !navigator.onLine) return;
    if (this.state.status === 'session_expired' || this.state.conflict) return;

    this.isPulling = true;
    this.setState({ status: 'syncing', errorMessage: null });

    try {
      let cursor = await getLastSyncSeq();
      let hasMore = true;
      let receivedChanges = false;

      while (hasMore) {
        const delta = await apiClient.syncDelta(cursor, 100);
        if (delta.notes.length > 0 || delta.folders.length > 0) {
          receivedChanges = true;
        }

        await db.transaction('rw', [db.folders, db.notes, db.outbox, db.sync_meta], async () => {
          // Read fresh outbox snapshot INSIDE the transaction so edits made during the fetch aren't clobbered
          const outboxRows = await db.outbox.toArray();
          const pendingOutboxNotes = new Set<string>();
          const pendingOutboxFolders = new Set<string>();
          for (const o of outboxRows) {
            if (o.entity_type === 'note') pendingOutboxNotes.add(o.entity_id);
            else if (o.entity_type === 'folder') pendingOutboxFolders.add(o.entity_id);
          }

          for (const folder of delta.folders) {
            if (!pendingOutboxFolders.has(folder.id)) {
              await db.folders.put(folder);
            }
          }

          for (const note of delta.notes) {
            if (!pendingOutboxNotes.has(note.id)) {
              await db.notes.put({
                ...note,
                is_content_loaded: true,
              });
            }
          }

          if (delta.next_cursor > cursor) {
            cursor = delta.next_cursor;
            await setLastSyncSeq(cursor);
          }
        });

        hasMore = delta.has_more;
      }

      this.lastPullAt = Date.now();
      this.setState({
        status: 'idle',
        lastSyncedAt: this.lastPullAt,
        ...(receivedChanges ? { lastDataChangedAt: this.lastPullAt } : {}),
        errorMessage: null,
      });
      if (receivedChanges) {
        broadcastSyncEvent({ type: 'sync_completed', latestSeq: cursor });
      }
    } catch (err) {
      this.handleSyncError(err);
    } finally {
      this.isPulling = false;
    }
  }

  /**
   * Resolves a 409 Conflict via one of 3 explicit user choices (PRD §3.6):
   * - 'cloud': discard local edits and keep cloud version
   * - 'local': force-overwrite cloud with local draft
   * - 'both': keep cloud version on original note AND create a Conflict Copy with local draft
   */
  async resolveConflict(choice: 'cloud' | 'local' | 'both'): Promise<string | null> {
    const active = this.state.conflict;
    if (!active) return null;

    const { localNote, serverNote, outboxId } = active;

    if (choice === 'cloud') {
      await db.transaction('rw', [db.notes, db.outbox], async () => {
        await db.notes.put({ ...serverNote, is_content_loaded: true });
        if (outboxId !== undefined) await db.outbox.delete(outboxId);
      });
      this.setState({ conflict: null, status: 'idle', errorMessage: null });
      broadcastSyncEvent({ type: 'note_changed', noteId: serverNote.id });
      await this.refreshPendingCount();
      return serverNote.id;
    }

    // Re-read the latest local draft so edits typed while the conflict modal was open are preserved
    const latestLocal = (await db.notes.get(localNote.id)) ?? localNote;

    if (choice === 'local') {
      try {
        const overwritten = await apiClient.updateNote(latestLocal.id, {
          folder_id: latestLocal.folder_id,
          title: latestLocal.title,
          content_json: latestLocal.content_json,
          content_md: latestLocal.content_md,
          tags: latestLocal.tags,
          is_pinned: latestLocal.is_pinned,
          force: true,
        });
        await db.transaction('rw', [db.notes, db.outbox], async () => {
          await db.notes.put({ ...overwritten, is_content_loaded: true });
          if (outboxId !== undefined) await db.outbox.delete(outboxId);
        });
        this.setState({ conflict: null, status: 'idle', lastSyncedAt: Date.now(), errorMessage: null });
        broadcastSyncEvent({ type: 'note_changed', noteId: overwritten.id });
        await this.refreshPendingCount();
        return overwritten.id;
      } catch (err) {
        this.handleSyncError(err);
        return null;
      }
    }

    // choice === 'both' (Conflict Copy)
    const copyId = crypto.randomUUID();
    const now = Date.now();
    const copyTitle = `${latestLocal.title} (Conflict Copy)`;
    const conflictCopy: LocalNote = {
      ...latestLocal,
      id: copyId,
      title: copyTitle,
      version: 1,
      sync_seq: 0,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      is_content_loaded: true,
    };

    await db.transaction('rw', [db.notes, db.outbox], async () => {
      // Restore original note to cloud version
      await db.notes.put({ ...serverNote, is_content_loaded: true });
      if (outboxId !== undefined) await db.outbox.delete(outboxId);
      // Save local draft as brand-new Conflict Copy
      await db.notes.put(conflictCopy);
      const createdAt = await this.nextOutboxTimestamp();
      await db.outbox.add({
        entity_type: 'note',
        entity_id: copyId,
        operation: 'create',
        payload: {
          id: conflictCopy.id,
          folder_id: conflictCopy.folder_id,
          title: conflictCopy.title,
          content_json: conflictCopy.content_json,
          content_md: conflictCopy.content_md,
          tags: conflictCopy.tags,
          is_pinned: conflictCopy.is_pinned,
        },
        created_at: createdAt,
      });
    });

    this.setState({ conflict: null, status: 'idle', errorMessage: null });
    broadcastSyncEvent({ type: 'note_changed', noteId: serverNote.id });
    broadcastSyncEvent({ type: 'note_changed', noteId: copyId });
    await this.refreshPendingCount();
    void this.flushOutbox();
    return copyId;
  }

  /**
   * Lock & Wipe Local Cache (PRD §7.1.4):
   * Deletes IndexedDB, clears localStorage, disconnects BroadcastChannel, and redirects to Cloudflare Access logout.
   */
  async lockAndWipeLocalCache(): Promise<void> {
    this.stop();
    broadcastSyncEvent({ type: 'wiped' });
    closeSyncBroadcast();
    db.close();
    await Dexie.delete(DB_NAME);
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      // Ignore storage access restrictions
    }
    window.location.href = '/cdn-cgi/access/logout';
  }

  private handleSyncError(err: unknown) {
    if (err instanceof SessionExpiredError) {
      this.setState({ status: 'session_expired', errorMessage: err.message });
      broadcastSyncEvent({ type: 'session_expired' });
      return;
    }
    if (err instanceof ConflictError) {
      return;
    }
    if (!navigator.onLine) {
      this.setState({ status: 'offline' });
      return;
    }
    this.setState({
      status: 'error',
      errorMessage: err instanceof Error ? err.message : 'Sync failed',
    });
  }
}

export const syncEngine = new SyncEngine();
