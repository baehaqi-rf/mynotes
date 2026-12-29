import Dexie, { type Table } from 'dexie';
import type { FolderRecord, NoteRecord } from '@shared/types';
import type { OutboxNoteBase } from '@shared/noteEquality';

export interface LocalFolder extends FolderRecord {}

export interface LocalNote extends NoteRecord {
  is_content_loaded: boolean;
}

export type OutboxEntityType = 'folder' | 'note';
export type OutboxOperation = 'create' | 'update' | 'delete' | 'hard_delete';

export interface OutboxItem {
  id?: number;
  entity_type: OutboxEntityType;
  entity_id: string;
  operation: OutboxOperation;
  payload: Record<string, unknown>;
  base?: OutboxNoteBase;
  created_at: number;
}

export interface PendingBlobItem {
  id: string;
  note_id: string;
  file_name: string;
  mime_type: string;
  blob: Blob;
  created_at: number;
}

export interface SyncMetaItem {
  key: string;
  value: string | number;
}

export const DB_NAME = 'mynotes-local-v2';

export class MyNotesDatabase extends Dexie {
  folders!: Table<LocalFolder, string>;
  notes!: Table<LocalNote, string>;
  outbox!: Table<OutboxItem, number>;
  pending_blobs!: Table<PendingBlobItem, string>;
  sync_meta!: Table<SyncMetaItem, string>;

  constructor() {
    super(DB_NAME);
    this.version(1).stores({
      folders: 'id, parent_id, sort_order, sync_seq, updated_at, deleted_at',
      notes: 'id, folder_id, title, is_pinned, sync_seq, updated_at, deleted_at, is_content_loaded',
      outbox: '++id, entity_type, entity_id, operation, created_at',
      pending_blobs: 'id, note_id, created_at',
      sync_meta: 'key',
    });
  }
}

export const db = new MyNotesDatabase();

export async function getLastSyncSeq(): Promise<number> {
  const row = await db.sync_meta.get('last_sync_seq');
  return typeof row?.value === 'number' ? row.value : 0;
}

export async function setLastSyncSeq(seq: number): Promise<void> {
  await db.sync_meta.put({ key: 'last_sync_seq', value: seq });
}

export async function getSyncMetaString(key: string): Promise<string | null> {
  const row = await db.sync_meta.get(key);
  return typeof row?.value === 'string' ? row.value : null;
}

export async function setSyncMetaString(key: string, value: string): Promise<void> {
  await db.sync_meta.put({ key, value });
}
