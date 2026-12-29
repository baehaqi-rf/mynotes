import { describe, expect, it } from 'vitest';
import type { NoteRecord } from '@shared/types';
import {
  areNotesSemanticallyEqual,
  computeFastContentHash,
  createOutboxNoteBase,
  tryAutoMergeNoteConflict,
} from '@shared/noteEquality';

function makeNote(overrides: Partial<NoteRecord> = {}): NoteRecord {
  return {
    id: 'note-1',
    folder_id: 'folder-a',
    title: 'app.js',
    content_json: '{"type":"doc","content":[]}',
    content_md: '```\nwindow.CHMA = {};\n```',
    tags: ['js'],
    is_pinned: false,
    version: 10,
    sync_seq: 90,
    created_at: 1000,
    updated_at: 2000,
    deleted_at: null,
    ...overrides,
  };
}

describe('Conflict prevention & zero-data-loss 3-way auto-merge', () => {
  it('treats CRLF/trailing-newline differences as semantically identical', () => {
    const a = makeNote({ content_md: 'line 1\r\nline 2\r\n\r\n' });
    const b = makeNote({ content_md: 'line 1\nline 2', version: 11 });
    expect(areNotesSemanticallyEqual(a, b)).toBe(true);
    expect(computeFastContentHash(a.content_md)).toBe(computeFastContentHash(b.content_md));
  });

  it('silently adopts server note when local and server have identical content & metadata (e.g. Wrap toggle or duplicate push)', () => {
    const local = makeNote({ version: 10, content_json: '{"wordWrap":true}' });
    const server = makeNote({ version: 11, content_json: '{"wordWrap":false}' });
    const res = tryAutoMergeNoteConflict(local, server, createOutboxNoteBase(local), {
      title: local.title,
      content_md: local.content_md,
      version: 10,
    });
    expect(res).toEqual({ kind: 'adopt_server' });
  });

  it('auto-rebases when local only changed metadata (pin/folder/tags) while cloud edited body', () => {
    const baseNote = makeNote({ version: 10, is_pinned: false, content_md: 'old body' });
    const base = createOutboxNoteBase(baseNote);
    const local = makeNote({ ...baseNote, is_pinned: true });
    const server = makeNote({
      ...baseNote,
      version: 11,
      content_md: 'new body from mobile',
      content_json: '{"type":"doc","content":[{"type":"paragraph"}]}',
    });

    const res = tryAutoMergeNoteConflict(local, server, base, {
      id: local.id,
      is_pinned: true,
      content_md: local.content_md,
      version: 10,
    });
    expect(res.kind).toBe('rebase');
    if (res.kind === 'rebase') {
      expect(res.mergedNote.content_md).toBe('new body from mobile');
      expect(res.mergedNote.is_pinned).toBe(true);
      expect(res.mergedPayload.version).toBe(11);
    }
  });

  it('auto-rebases when local edited body while cloud only moved folder or changed tags', () => {
    const baseNote = makeNote({ version: 10, folder_id: 'folder-a', content_md: 'v10 code' });
    const base = createOutboxNoteBase(baseNote);
    const local = makeNote({ ...baseNote, content_md: 'v10 code + local edit' });
    const server = makeNote({ ...baseNote, version: 11, folder_id: 'folder-b', tags: ['js', 'rpa'] });

    const res = tryAutoMergeNoteConflict(local, server, base, {
      id: local.id,
      content_md: local.content_md,
      content_json: local.content_json,
      version: 10,
    });
    expect(res.kind).toBe('rebase');
    if (res.kind === 'rebase') {
      expect(res.mergedNote.content_md).toBe('v10 code + local edit');
      expect(res.mergedNote.folder_id).toBe('folder-b');
      expect(res.mergedNote.tags).toEqual(['js', 'rpa']);
      expect(res.mergedPayload.version).toBe(11);
    }
  });

  it('auto-rebases metadata-only outbox edits when note body was not loaded locally', () => {
    const local = makeNote({ version: 10, folder_id: 'folder-b', content_md: '' });
    const server = makeNote({ version: 12, folder_id: 'folder-a', content_md: 'real cloud body' });
    const res = tryAutoMergeNoteConflict(local, server, undefined, {
      id: local.id,
      folder_id: 'folder-b',
      version: 10,
    });
    expect(res.kind).toBe('rebase');
    if (res.kind === 'rebase') {
      expect(res.mergedNote.folder_id).toBe('folder-b');
      expect(res.mergedNote.content_md).toBe('real cloud body');
      expect(res.mergedPayload.content_md).toBeUndefined();
      expect(res.mergedPayload.version).toBe(12);
    }
  });

  it('still surfaces manual conflict when both devices edited the body to genuinely different text', () => {
    const baseNote = makeNote({ version: 10, content_md: 'original text' });
    const base = createOutboxNoteBase(baseNote);
    const local = makeNote({ ...baseNote, content_md: 'edited on laptop' });
    const server = makeNote({ ...baseNote, version: 11, content_md: 'edited on mobile' });

    const res = tryAutoMergeNoteConflict(local, server, base, {
      id: local.id,
      content_md: local.content_md,
      version: 10,
    });
    expect(res).toEqual({ kind: 'conflict' });
  });
});
