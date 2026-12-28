import Dexie from 'dexie';
import type { FolderRecord, NoteRecord } from '@shared/types';
import {
  DB_NAME,
  db,
  getLastSyncSeq,
  getSyncMetaString,
  setLastSyncSeq,
  setSyncMetaString,
  type LocalFolder,
  type LocalNote,
} from '@/db/dexie';
import { apiClient, ConflictError, SessionExpiredError } from '@/sync/apiClient';
import {
  broadcastSyncEvent,
  closeSyncBroadcast,
  subscribeSyncBroadcast,
} from '@/sync/broadcast';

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
  lastSyncedAt: number | null;
  userEmail: string;
  conflict: ActiveConflict | null;
  errorMessage: string | null;
  hydrated: boolean;
}

const DEBOUNCE_PUSH_MS = 1500;

class SyncEngine {
  private state: SyncStateSnapshot = {
    status: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    userEmail: '',
    conflict: null,
    errorMessage: null,
    hydrated: false,
  };

  private listeners = new Set<(state: SyncStateSnapshot) => void>();
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private isFlushing = false;
  private isPulling = false;
  private started = false;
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
    const [outboxCount, blobCount] = await Promise.all([
      db.outbox.count(),
      db.pending_blobs.count(),
    ]);
    this.setState({ pendingCount: outboxCount + blobCount });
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
      } else if (msg.type === 'sync_completed') {
        void this.refreshPendingCount();
        this.setState({ lastSyncedAt: Date.now(), status: navigator.onLine ? 'idle' : 'offline' });
      }
    });

    window.addEventListener('online', this.handleOnline);
    window.addEventListener('offline', this.handleOffline);
    window.addEventListener('focus', this.handleFocusOrVisible);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('beforeunload', this.handleBeforeUnload);
    window.addEventListener('pagehide', this.handleBeforeUnload);

    await this.initialHydrateAndSync();
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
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

  private handleOnline = () => {
    if (this.state.status === 'offline') {
      this.setState({ status: 'idle' });
    }
    void this.syncNow();
  };

  private handleOffline = () => {
    this.setState({ status: 'offline' });
  };

  private handleFocusOrVisible = () => {
    if (navigator.onLine && this.state.status !== 'session_expired') {
      void this.pullDelta();
    }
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
  }

  /**
   * Lazy-load a note's full content_json and content_md when opened if not yet cached locally.
   */
  async ensureNoteContentLoaded(noteId: string): Promise<LocalNote | undefined> {
    const local = await db.notes.get(noteId);
    if (!local) return undefined;
    if (local.is_content_loaded || !navigator.onLine) {
      return local;
    }

    try {
      const fullNote = await apiClient.getNote(noteId);
      const updated: LocalNote = {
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
    await this.flushOutbox();
    await this.pullDelta();
  }

  // --- Local-First Mutations (0ms write to IndexedDB + Outbox Queue) ---

  async saveNoteLocal(note: LocalNote, operation: 'create' | 'update') {
    await db.transaction('rw', [db.notes, db.outbox], async () => {
      await db.notes.put(note);
      const existingOutbox = await db.outbox
        .where('entity_id')
        .equals(note.id)
        .filter((item) => item.entity_type === 'note' && item.operation !== 'delete' && item.operation !== 'hard_delete')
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

      if (existingOutbox && existingOutbox.id !== undefined) {
        await db.outbox.update(existingOutbox.id, {
          // Preserve 'create' if the note hasn't been created on the server yet
          operation: existingOutbox.operation === 'create' ? 'create' : operation,
          payload: {
            ...existingOutbox.payload,
            ...payload,
          },
          created_at: Date.now(),
        });
      } else {
        await db.outbox.add({
          entity_type: 'note',
          entity_id: note.id,
          operation,
          payload,
          created_at: Date.now(),
        });
      }
    });

    broadcastSyncEvent({ type: 'note_changed', noteId: note.id });
    await this.refreshPendingCount();
    this.schedulePush();
  }

  async deleteNoteLocal(noteId: string, hard = false) {
    const now = Date.now();
    await db.transaction('rw', [db.notes, db.outbox], async () => {
      if (hard) {
        await db.notes.delete(noteId);
      } else {
        await db.notes.update(noteId, { deleted_at: now, updated_at: now });
      }
      // Collapse prior pending updates for this note if deleting
      const existing = await db.outbox
        .where('entity_id')
        .equals(noteId)
        .filter((item) => item.entity_type === 'note')
        .toArray();

      const wasOnlyLocalCreate = existing.some((i) => i.operation === 'create');
      for (const item of existing) {
        if (item.id !== undefined) await db.outbox.delete(item.id);
      }

      // If note was never created on the server and is being deleted, no server call needed
      if (!wasOnlyLocalCreate) {
        await db.outbox.add({
          entity_type: 'note',
          entity_id: noteId,
          operation: hard ? 'hard_delete' : 'delete',
          payload: { id: noteId },
          created_at: now,
        });
      }
    });

    broadcastSyncEvent({ type: 'note_changed', noteId });
    await this.refreshPendingCount();
    void this.flushOutbox();
  }

  async restoreNoteLocal(noteId: string) {
    const existing = await db.notes.get(noteId);
    if (!existing) return;
    const restored: LocalNote = {
      ...existing,
      deleted_at: null,
      updated_at: Date.now(),
    };
    await db.transaction('rw', [db.notes, db.outbox], async () => {
      await db.notes.put(restored);
      await db.outbox.add({
        entity_type: 'note',
        entity_id: noteId,
        operation: 'update',
        payload: {
          restore: true,
          version: existing.version,
        },
        created_at: Date.now(),
      });
    });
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

      if (existingOutbox && existingOutbox.id !== undefined) {
        await db.outbox.update(existingOutbox.id, {
          operation: existingOutbox.operation === 'create' ? 'create' : operation,
          payload,
          created_at: Date.now(),
        });
      } else {
        await db.outbox.add({
          entity_type: 'folder',
          entity_id: folder.id,
          operation,
          payload,
          created_at: Date.now(),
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
      await db.folders.update(folderId, { deleted_at: now, updated_at: now });
      // Move notes in deleted folder to root locally to match ON DELETE SET NULL semantics
      const folderNotes = await db.notes.where('folder_id').equals(folderId).toArray();
      for (const n of folderNotes) {
        await db.notes.update(n.id, { folder_id: null });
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
        await db.outbox.add({
          entity_type: 'folder',
          entity_id: folderId,
          operation: 'delete',
          payload: { id: folderId },
          created_at: now,
        });
      }
    });

    broadcastSyncEvent({ type: 'folder_changed', folderId });
    await this.refreshPendingCount();
    void this.flushOutbox();
  }

  /**
   * Flush offline image blobs to R2 and replace `pending-blob://<id>` references inside notes.
   */
  private async flushPendingBlobs(): Promise<void> {
    const blobs = await db.pending_blobs.orderBy('created_at').toArray();
    for (const item of blobs) {
      const uploaded = await apiClient.uploadAttachment(item.note_id, item.blob, item.file_name);
      const placeholder = `pending-blob://${item.id}`;

      await db.transaction('rw', [db.notes, db.outbox, db.pending_blobs], async () => {
        const note = await db.notes.get(item.note_id);
        if (note) {
          const nextJson = note.content_json.split(placeholder).join(uploaded.url);
          const nextMd = note.content_md.split(placeholder).join(uploaded.url);
          if (nextJson !== note.content_json || nextMd !== note.content_md) {
            await db.notes.update(note.id, { content_json: nextJson, content_md: nextMd });
            const outboxItem = await db.outbox
              .where('entity_id')
              .equals(note.id)
              .filter((o) => o.entity_type === 'note')
              .first();
            if (outboxItem && outboxItem.id !== undefined) {
              await db.outbox.update(outboxItem.id, {
                payload: {
                  ...outboxItem.payload,
                  content_json: nextJson,
                  content_md: nextMd,
                },
              });
            }
          }
        }
        await db.pending_blobs.delete(item.id);
      });
    }
  }

  async flushOutbox(): Promise<void> {
    if (this.isFlushing || !navigator.onLine) return;
    if (this.state.status === 'session_expired' || this.state.conflict) return;

    const [outboxCount, blobCount] = await Promise.all([
      db.outbox.count(),
      db.pending_blobs.count(),
    ]);
    if (outboxCount === 0 && blobCount === 0) return;

    this.isFlushing = true;
    this.setState({ status: 'syncing', errorMessage: null });

    try {
      await this.flushPendingBlobs();

      const items = await db.outbox.orderBy('id').toArray();
      for (const item of items) {
        if (item.entity_type === 'folder') {
          await this.pushFolderOutboxItem(item);
        } else {
          await this.pushNoteOutboxItem(item);
        }
        if (item.id !== undefined) {
          await db.outbox.delete(item.id);
        }
      }

      await this.refreshPendingCount();
      this.setState({ status: 'idle', lastSyncedAt: Date.now() });
      const seq = await getLastSyncSeq();
      broadcastSyncEvent({ type: 'sync_completed', latestSeq: seq });
    } catch (err) {
      this.handleSyncError(err);
    } finally {
      this.isFlushing = false;
      await this.refreshPendingCount();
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

  private async pushNoteOutboxItem(item: {
    id?: number;
    entity_id: string;
    operation: string;
    payload: Record<string, unknown>;
  }) {
    if (item.operation === 'create') {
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
    } else if (item.operation === 'update') {
      try {
        const updated = await apiClient.updateNote(item.entity_id, item.payload);
        await db.notes.update(updated.id, {
          version: updated.version,
          sync_seq: updated.sync_seq,
          updated_at: updated.updated_at,
          deleted_at: updated.deleted_at,
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          const localNote = await db.notes.get(item.entity_id);
          if (localNote) {
            this.setState({
              status: 'conflict',
              conflict: {
                noteId: item.entity_id,
                localNote,
                serverNote: err.serverNote,
                outboxId: item.id,
              },
            });
          }
          throw err;
        }
        throw err;
      }
    } else if (item.operation === 'delete') {
      const deleted = await apiClient.deleteNote(item.entity_id, false);
      if ('sync_seq' in deleted) {
        await db.notes.update(item.entity_id, {
          deleted_at: deleted.deleted_at,
          sync_seq: deleted.sync_seq,
          updated_at: deleted.updated_at,
        });
      }
    } else if (item.operation === 'hard_delete') {
      await apiClient.deleteNote(item.entity_id, true);
    }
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

      // Avoid clobbering notes currently queued in local outbox
      const pendingOutboxNotes = new Set(
        (await db.outbox.where('entity_type').equals('note').toArray()).map((o) => o.entity_id),
      );
      const pendingOutboxFolders = new Set(
        (await db.outbox.where('entity_type').equals('folder').toArray()).map((o) => o.entity_id),
      );

      while (hasMore) {
        const delta = await apiClient.syncDelta(cursor, 100);

        await db.transaction('rw', [db.folders, db.notes, db.sync_meta], async () => {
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

      this.setState({ status: 'idle', lastSyncedAt: Date.now() });
      broadcastSyncEvent({ type: 'sync_completed', latestSeq: cursor });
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
      this.setState({ conflict: null, status: 'idle' });
      broadcastSyncEvent({ type: 'note_changed', noteId: serverNote.id });
      await this.refreshPendingCount();
      return serverNote.id;
    }

    if (choice === 'local') {
      try {
        const overwritten = await apiClient.updateNote(localNote.id, {
          folder_id: localNote.folder_id,
          title: localNote.title,
          content_json: localNote.content_json,
          content_md: localNote.content_md,
          tags: localNote.tags,
          is_pinned: localNote.is_pinned,
          force: true,
        });
        await db.transaction('rw', [db.notes, db.outbox], async () => {
          await db.notes.put({ ...overwritten, is_content_loaded: true });
          if (outboxId !== undefined) await db.outbox.delete(outboxId);
        });
        this.setState({ conflict: null, status: 'idle', lastSyncedAt: Date.now() });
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
    const copyTitle = `${localNote.title} (Conflict Copy)`;
    const conflictCopy: LocalNote = {
      ...localNote,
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
        created_at: now,
      });
    });

    this.setState({ conflict: null, status: 'idle' });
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
      this.setState({
        status: 'session_expired',
        errorMessage: err.message,
      });
      broadcastSyncEvent({ type: 'session_expired' });
      return;
    }
    if (err instanceof ConflictError) {
      // Already handled in pushNoteOutboxItem
      return;
    }
    if (!navigator.onLine) {
      this.setState({ status: 'offline' });
      return;
    }
    this.setState({
      status: 'error',
      errorMessage: err instanceof Error ? err.message : 'Sync error',
    });
  }
}

export const syncEngine = new SyncEngine();
