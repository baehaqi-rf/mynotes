import type { NoteRecord } from './types';

export interface NoteComparableFields {
  folder_id: string | null;
  title: string;
  content_md: string;
  tags: readonly string[];
  is_pinned: boolean;
  deleted_at: number | null;
}

export interface OutboxNoteBase {
  folder_id: string | null;
  title: string;
  content_md_hash: string;
  tags: string[];
  is_pinned: boolean;
  deleted_at: number | null;
}

export function normalizeMarkdownForCompare(md: string): string {
  return md.replace(/\r\n?/g, '\n').trimEnd();
}

export function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function areNotesSemanticallyEqual(
  a: NoteComparableFields,
  b: NoteComparableFields,
): boolean {
  return (
    a.folder_id === b.folder_id &&
    a.title.trim() === b.title.trim() &&
    normalizeMarkdownForCompare(a.content_md) === normalizeMarkdownForCompare(b.content_md) &&
    areStringArraysEqual(a.tags, b.tags) &&
    Boolean(a.is_pinned) === Boolean(b.is_pinned) &&
    (a.deleted_at === null) === (b.deleted_at === null)
  );
}

/**
 * Deterministic 64-bit dual-FNV1a fingerprint of normalized Markdown content.
 * Compact enough (~24 chars) to store in IndexedDB outbox items without duplicating large notes.
 */
export function computeFastContentHash(md: string): string {
  const normalized = normalizeMarkdownForCompare(md);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${normalized.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function createOutboxNoteBase(note: NoteComparableFields): OutboxNoteBase {
  return {
    folder_id: note.folder_id,
    title: note.title,
    content_md_hash: computeFastContentHash(note.content_md),
    tags: [...note.tags],
    is_pinned: Boolean(note.is_pinned),
    deleted_at: note.deleted_at,
  };
}

export type ConflictAutoResolution =
  | { kind: 'adopt_server' }
  | {
      kind: 'rebase';
      mergedPayload: Record<string, unknown>;
      mergedNote: NoteRecord;
    }
  | { kind: 'conflict' };

/**
 * Zero-data-loss 3-way conflict classifier:
 * 1. If local and server are semantically identical -> adopt server silently.
 * 2. If outbox was metadata-only (no content payload, e.g. restore / unloaded folder move or pin)
 *    -> safely rebase metadata onto server's latest content & version.
 * 3. If base snapshot is known and at most one side changed content_md AND at most one side
 *    changed title (or both changed to the same title) -> field-level 3-way merge.
 * 4. Otherwise (genuine simultaneous edits to different text) -> surface manual ConflictModal.
 */
export function tryAutoMergeNoteConflict(
  local: NoteRecord,
  server: NoteRecord,
  base: OutboxNoteBase | undefined,
  payload: Record<string, unknown>,
): ConflictAutoResolution {
  if (areNotesSemanticallyEqual(local, server)) {
    return { kind: 'adopt_server' };
  }

  const payloadHasContent = payload.content_md !== undefined;
  const isRestoreOnly = Boolean(payload.restore) && !payloadHasContent;

  if (isRestoreOnly) {
    const mergedNote: NoteRecord = {
      ...server,
      deleted_at: null,
    };
    return {
      kind: 'rebase',
      mergedPayload: {
        restore: true,
        version: server.version,
      },
      mergedNote,
    };
  }

  // Metadata-only edit on a note whose body wasn't even loaded locally
  if (!payloadHasContent) {
    const localTitleChanged = base
      ? local.title.trim() !== base.title.trim()
      : payload.title !== undefined && String(payload.title).trim() !== server.title.trim();
    const serverTitleChanged = base ? server.title.trim() !== base.title.trim() : false;
    if (localTitleChanged && serverTitleChanged && local.title.trim() !== server.title.trim()) {
      return { kind: 'conflict' };
    }

    const nextFolderId = base
      ? local.folder_id !== base.folder_id
        ? local.folder_id
        : server.folder_id
      : payload.folder_id !== undefined
        ? (payload.folder_id as string | null)
        : server.folder_id;

    const nextTitle = localTitleChanged ? local.title : server.title;

    const nextTags = base
      ? !areStringArraysEqual(local.tags, base.tags)
        ? [...local.tags]
        : [...server.tags]
      : Array.isArray(payload.tags)
        ? [...local.tags]
        : [...server.tags];

    const nextIsPinned = base
      ? Boolean(local.is_pinned) !== Boolean(base.is_pinned)
        ? Boolean(local.is_pinned)
        : Boolean(server.is_pinned)
      : payload.is_pinned !== undefined
        ? Boolean(payload.is_pinned)
        : Boolean(server.is_pinned);

    const mergedNote: NoteRecord = {
      ...server,
      folder_id: nextFolderId,
      title: nextTitle,
      tags: nextTags,
      is_pinned: nextIsPinned,
    };

    if (areNotesSemanticallyEqual(mergedNote, server)) {
      return { kind: 'adopt_server' };
    }

    return {
      kind: 'rebase',
      mergedPayload: {
        id: server.id,
        folder_id: nextFolderId,
        title: nextTitle,
        tags: nextTags,
        is_pinned: nextIsPinned,
        version: server.version,
      },
      mergedNote,
    };
  }

  // Full 3-way merge when base snapshot is available
  if (!base) {
    return { kind: 'conflict' };
  }

  const localContentHash = computeFastContentHash(local.content_md);
  const serverContentHash = computeFastContentHash(server.content_md);
  const localContentChanged = localContentHash !== base.content_md_hash;
  const serverContentChanged = serverContentHash !== base.content_md_hash;

  // Both sides edited the body to different text -> genuine conflict
  if (localContentChanged && serverContentChanged && localContentHash !== serverContentHash) {
    return { kind: 'conflict' };
  }

  const localTitleChanged = local.title.trim() !== base.title.trim();
  const serverTitleChanged = server.title.trim() !== base.title.trim();

  // Both sides renamed the note to different titles -> genuine conflict
  if (localTitleChanged && serverTitleChanged && local.title.trim() !== server.title.trim()) {
    return { kind: 'conflict' };
  }

  const mergedFolderId =
    local.folder_id !== base.folder_id ? local.folder_id : server.folder_id;
  const mergedTitle = localTitleChanged ? local.title : server.title;
  const mergedTags = !areStringArraysEqual(local.tags, base.tags)
    ? [...local.tags]
    : [...server.tags];
  const mergedIsPinned =
    Boolean(local.is_pinned) !== Boolean(base.is_pinned)
      ? Boolean(local.is_pinned)
      : Boolean(server.is_pinned);
  const mergedContentMd = localContentChanged ? local.content_md : server.content_md;
  const mergedContentJson = localContentChanged ? local.content_json : server.content_json;

  const mergedNote: NoteRecord = {
    ...server,
    folder_id: mergedFolderId,
    title: mergedTitle,
    content_md: mergedContentMd,
    content_json: mergedContentJson,
    tags: mergedTags,
    is_pinned: mergedIsPinned,
  };

  if (areNotesSemanticallyEqual(mergedNote, server)) {
    return { kind: 'adopt_server' };
  }

  return {
    kind: 'rebase',
    mergedPayload: {
      id: server.id,
      folder_id: mergedFolderId,
      title: mergedTitle,
      content_json: mergedContentJson,
      content_md: mergedContentMd,
      tags: mergedTags,
      is_pinned: mergedIsPinned,
      version: server.version,
    },
    mergedNote,
  };
}
