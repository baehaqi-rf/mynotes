import type { LocalFolder, LocalNote } from '@/db/dexie';

/**
 * Returns the set containing `folderId` plus all active descendant subfolder IDs.
 * Protected against cyclic parent_id graphs via visited tracking.
 */
export function getDescendantFolderIds(
  folders: LocalFolder[],
  folderId: string,
): Set<string> {
  const result = new Set<string>([folderId]);
  const childrenByParent = new Map<string, string[]>();

  for (const f of folders) {
    if (f.deleted_at !== null || !f.parent_id) continue;
    const list = childrenByParent.get(f.parent_id);
    if (list) {
      list.push(f.id);
    } else {
      childrenByParent.set(f.parent_id, [f.id]);
    }
  }

  const queue: string[] = [folderId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current);
    if (!children) continue;
    for (const childId of children) {
      if (!result.has(childId)) {
        result.add(childId);
        queue.push(childId);
      }
    }
  }

  return result;
}

/**
 * Checks whether moving `folderId` under `targetParentId` would create a cycle
 * (including dropping a folder onto itself or any of its descendants).
 */
export function wouldCreateFolderCycle(
  folders: LocalFolder[],
  folderId: string,
  targetParentId: string | null,
): boolean {
  if (!targetParentId) return false;
  if (folderId === targetParentId) return true;
  const descendants = getDescendantFolderIds(folders, folderId);
  return descendants.has(targetParentId);
}

/**
 * Counts all active notes inside `folderId` and any of its active descendant subfolders.
 */
export function countNotesInFolderSubtree(
  folders: LocalFolder[],
  notes: LocalNote[],
  folderId: string,
): number {
  const validFolderIds = getDescendantFolderIds(folders, folderId);
  let count = 0;
  for (const note of notes) {
    if (note.deleted_at === null && note.folder_id && validFolderIds.has(note.folder_id)) {
      count++;
    }
  }
  return count;
}

/**
 * Builds sorted hierarchical display paths for folder `<select>` dropdowns (e.g. "Work / Q1").
 */
export function buildFolderSelectOptions(
  folders: LocalFolder[],
): Array<{ id: string; label: string; depth: number }> {
  const active = folders
    .filter((f) => f.deleted_at === null)
    .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));

  const activeIds = new Set(active.map((f) => f.id));
  const options: Array<{ id: string; label: string; depth: number }> = [];
  const visited = new Set<string>();

  const walk = (parentId: string | null, prefix: string, depth: number) => {
    const children = active.filter((f) => {
      const effectiveParent = f.parent_id && activeIds.has(f.parent_id) ? f.parent_id : null;
      return effectiveParent === parentId;
    });
    for (const folder of children) {
      if (visited.has(folder.id)) continue;
      visited.add(folder.id);
      const label = prefix ? `${prefix} / ${folder.name}` : folder.name;
      options.push({ id: folder.id, label, depth });
      walk(folder.id, label, depth + 1);
    }
  };

  walk(null, '', 0);
  return options;
}
