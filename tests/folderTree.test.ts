import { describe, expect, it } from 'vitest';
import type { LocalFolder, LocalNote } from '@/db/dexie';
import {
  buildFolderSelectOptions,
  countNotesInFolderSubtree,
  getDescendantFolderIds,
  wouldCreateFolderCycle,
} from '@/utils/folderTree';

function makeFolder(
  id: string,
  name: string,
  parent_id: string | null = null,
  deleted_at: number | null = null,
): LocalFolder {
  return {
    id,
    name,
    parent_id,
    sort_order: 0,
    sync_seq: 1,
    created_at: 1000,
    updated_at: 1000,
    deleted_at,
  };
}

function makeNote(
  id: string,
  folder_id: string | null,
  deleted_at: number | null = null,
): LocalNote {
  return {
    id,
    folder_id,
    title: id,
    content_json: '{}',
    content_md: '',
    tags: [],
    is_pinned: false,
    version: 1,
    sync_seq: 1,
    created_at: 1000,
    updated_at: 1000,
    deleted_at,
    is_content_loaded: true,
  };
}

describe('folderTree utilities', () => {
  const folders: LocalFolder[] = [
    makeFolder('root-a', 'Work', null),
    makeFolder('sub-b', 'Projects', 'root-a'),
    makeFolder('sub-c', 'Q1', 'sub-b'),
    makeFolder('deleted-sub', 'Archived', 'root-a', 9999),
    makeFolder('root-d', 'Personal', null),
  ];

  const notes: LocalNote[] = [
    makeNote('n1', 'root-a'),
    makeNote('n2', 'sub-b'),
    makeNote('n3', 'sub-c'),
    makeNote('n4', 'sub-c', 8888), // trashed note should not count
    makeNote('n5', 'root-d'),
    makeNote('n6', null),
  ];

  it('collects recursive descendant folder IDs while skipping deleted folders', () => {
    const ids = getDescendantFolderIds(folders, 'root-a');
    expect(Array.from(ids).sort()).toEqual(['root-a', 'sub-b', 'sub-c']);
  });

  it('counts active notes across a folder and all nested subfolders', () => {
    expect(countNotesInFolderSubtree(folders, notes, 'root-a')).toBe(3);
    expect(countNotesInFolderSubtree(folders, notes, 'sub-b')).toBe(2);
    expect(countNotesInFolderSubtree(folders, notes, 'sub-c')).toBe(1);
    expect(countNotesInFolderSubtree(folders, notes, 'root-d')).toBe(1);
  });

  it('detects direct and multi-level folder cycles', () => {
    expect(wouldCreateFolderCycle(folders, 'root-a', 'root-a')).toBe(true);
    expect(wouldCreateFolderCycle(folders, 'root-a', 'sub-b')).toBe(true);
    expect(wouldCreateFolderCycle(folders, 'root-a', 'sub-c')).toBe(true);
    expect(wouldCreateFolderCycle(folders, 'sub-c', 'root-d')).toBe(false);
    expect(wouldCreateFolderCycle(folders, 'sub-c', null)).toBe(false);
  });

  it('builds hierarchical labels for folder dropdowns and handles orphaned parents gracefully', () => {
    const withOrphan = [...folders, makeFolder('orphan', 'Orphaned', 'missing-parent')];
    const options = buildFolderSelectOptions(withOrphan);
    expect(options.map((o) => o.label)).toEqual([
      'Orphaned',
      'Personal',
      'Work',
      'Work / Projects',
      'Work / Projects / Q1',
    ]);
  });
});
