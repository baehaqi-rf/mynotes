import { strToU8, zipSync } from 'fflate';
import type { ExportBatchNote, FolderRecord } from '@shared/types';
import { db, type LocalNote } from '@/db/dexie';
import { apiClient } from '@/sync/apiClient';

function sanitizePathSegment(name: string): string {
  return name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').trim().slice(0, 80) || 'Untitled';
}

function buildFrontmatter(note: {
  title: string;
  tags: string[];
  is_pinned: boolean;
  created_at: number;
  updated_at: number;
}): string {
  const lines = [
    '---',
    `title: "${note.title.replace(/"/g, '\\"')}"`,
    `tags: [${note.tags.map((t) => `"${t.replace(/"/g, '\\"')}"`).join(', ')}]`,
    `pinned: ${note.is_pinned ? 'true' : 'false'}`,
    `created_at: ${new Date(note.created_at).toISOString()}`,
    `updated_at: ${new Date(note.updated_at).toISOString()}`,
    '---',
    '',
  ];
  return lines.join('\n');
}

function triggerBlobDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Exports a single note as a portable .md file with YAML frontmatter.
 */
export function exportNoteAsMarkdown(note: LocalNote) {
  const content = `${buildFrontmatter(note)}${note.content_md}\n`;
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const fileName = `${sanitizePathSegment(note.title)}.md`;
  triggerBlobDownload(blob, fileName);
}

function buildFolderPathMap(folders: FolderRecord[]): Map<string, string> {
  const byId = new Map<string, FolderRecord>();
  for (const f of folders) {
    byId.set(f.id, f);
  }

  const paths = new Map<string, string>();
  const resolve = (id: string, depth = 0): string => {
    if (paths.has(id)) return paths.get(id)!;
    if (depth > 20) return '';
    const folder = byId.get(id);
    if (!folder) return '';
    const seg = sanitizePathSegment(folder.name);
    const parentPath = folder.parent_id ? resolve(folder.parent_id, depth + 1) : '';
    const full = parentPath ? `${parentPath}/${seg}` : seg;
    paths.set(id, full);
    return full;
  };

  for (const f of folders) {
    resolve(f.id);
  }
  return paths;
}

/**
 * Exports the entire workspace as a .zip archive using paginated fetches
 * (`GET /api/export/batch?cursor={seq}&limit=50`) to stay safely below D1's 50 MB query limit (PRD §3.4).
 * Falls back cleanly to local IndexedDB cache when offline.
 */
export async function exportWorkspaceAsZip(
  onProgress?: (fetchedCount: number) => void,
): Promise<{ count: number; unloadedOfflineCount: number }> {
  let allNotes: ExportBatchNote[] = [];
  let allFolders: FolderRecord[] = [];
  let unloadedOfflineCount = 0;

  if (navigator.onLine) {
    let cursor = 0;
    let hasMore = true;
    while (hasMore) {
      const batch = await apiClient.getExportBatch(cursor, 50);
      if (cursor === 0 && batch.folders.length > 0) {
        allFolders = batch.folders;
      }
      allNotes.push(...batch.notes);
      onProgress?.(allNotes.length);
      cursor = batch.next_cursor;
      hasMore = batch.has_more;
    }
  } else {
    const localFolders = await db.folders.filter((f) => f.deleted_at === null).toArray();
    const localNotes = await db.notes.filter((n) => n.deleted_at === null).toArray();
    unloadedOfflineCount = localNotes.filter((n) => !n.is_content_loaded).length;
    allFolders = localFolders;
    allNotes = localNotes.map((n) => ({
      id: n.id,
      folder_id: n.folder_id,
      title: n.title,
      content_md: n.content_md,
      tags: n.tags,
      is_pinned: n.is_pinned,
      sync_seq: n.sync_seq,
      created_at: n.created_at,
      updated_at: n.updated_at,
    }));
    onProgress?.(allNotes.length);
  }

  const folderPaths = buildFolderPathMap(allFolders);
  const usedPaths = new Set<string>();
  const zipEntries: Record<string, Uint8Array> = {};

  for (const note of allNotes) {
    const folderPrefix = note.folder_id ? folderPaths.get(note.folder_id) ?? '' : '';
    const baseName = sanitizePathSegment(note.title);
    let candidate = folderPrefix ? `${folderPrefix}/${baseName}.md` : `${baseName}.md`;
    let suffix = 2;
    while (usedPaths.has(candidate.toLowerCase())) {
      candidate = folderPrefix
        ? `${folderPrefix}/${baseName}-${suffix}.md`
        : `${baseName}-${suffix}.md`;
      suffix++;
    }
    usedPaths.add(candidate.toLowerCase());

    const markdown = `${buildFrontmatter(note)}${note.content_md}\n`;
    zipEntries[candidate] = strToU8(markdown);
  }

  zipEntries['workspace-manifest.json'] = strToU8(
    JSON.stringify(
      {
        exported_at: new Date().toISOString(),
        note_count: allNotes.length,
        folder_count: allFolders.length,
        format: 'mynotes-cloudflare-v2',
      },
      null,
      2,
    ),
  );

  const zipped = zipSync(zipEntries, { level: 6 });
  const copy = new Uint8Array(zipped.byteLength);
  copy.set(zipped);
  const blob = new Blob([copy.buffer], { type: 'application/zip' });
  const dateTag = new Date().toISOString().slice(0, 10);
  triggerBlobDownload(blob, `mynotes-backup-${dateTag}.zip`);
  return { count: allNotes.length, unloadedOfflineCount };
}
