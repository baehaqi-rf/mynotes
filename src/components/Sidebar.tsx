import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GripVertical,
  Loader2,
  Monitor,
  Moon,
  Pencil,
  Pin,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Sun,
  Tag,
  Trash2,
  Upload,
} from 'lucide-react';
import type { LocalFolder, LocalNote } from '@/db/dexie';
import type { SyncStateSnapshot } from '@/sync/syncEngine';

export const NOTE_DRAG_MIME = 'application/x-mynotes-note-id';

export type SidebarFilter =
  | { kind: 'all' }
  | { kind: 'pinned' }
  | { kind: 'trash' }
  | { kind: 'folder'; folderId: string }
  | { kind: 'tag'; tag: string };

export type ThemePreference = 'system' | 'light' | 'dark';

type DropTarget =
  | { kind: 'folder'; folderId: string }
  | { kind: 'root' }
  | { kind: 'pinned' }
  | { kind: 'trash' }
  | null;

interface SidebarProps {
  folders: LocalFolder[];
  notes: LocalNote[];
  activeNoteId: string | null;
  filter: SidebarFilter;
  syncState: SyncStateSnapshot;
  theme: ThemePreference;
  onChangeFilter: (filter: SidebarFilter) => void;
  onSelectNote: (noteId: string) => void;
  onCreateNote: (folderId?: string | null) => void;
  onCreateFolder: (name: string, parentId: string | null) => void;
  onRenameFolder: (folderId: string, name: string) => void;
  onDeleteFolder: (folderId: string) => void;
  onRenameNote: (noteId: string, title: string) => void;
  onMoveNoteToFolder: (noteId: string, folderId: string | null) => void;
  onDeleteNote: (noteId: string, hard?: boolean) => void;
  onRestoreNote: (noteId: string) => void;
  onTogglePin: (noteId: string) => void;
  onOpenCommandPalette: () => void;
  onImportMarkdownFiles: (files: File[], folderId?: string | null) => void;
  onExportZip: () => void;
  onManualSync: () => void;
  onChangeTheme: (theme: ThemePreference) => void;
  onOpenLockWipe: () => void;
}

export function Sidebar({
  folders,
  notes,
  activeNoteId,
  filter,
  syncState,
  theme,
  onChangeFilter,
  onSelectNote,
  onCreateNote,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onRenameNote,
  onMoveNoteToFolder,
  onDeleteNote,
  onRestoreNote,
  onTogglePin,
  onOpenCommandPalette,
  onImportMarkdownFiles,
  onExportZip,
  onManualSync,
  onChangeTheme,
  onOpenLockWipe,
}: SidebarProps) {
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null | undefined>(
    undefined,
  );
  const [newFolderName, setNewFolderName] = useState('');

  // Inline rename state for notes and folders
  const [renamingNoteId, setRenamingNoteId] = useState<string | null>(null);
  const [renamingNoteValue, setRenamingNoteValue] = useState('');
  const cancelNoteRenameRef = useRef(false);

  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renamingFolderValue, setRenamingFolderValue] = useState('');
  const cancelFolderRenameRef = useRef(false);

  // Drag-and-drop state (external .md import vs internal note-to-folder move)
  const [isExternalFileDragOver, setIsExternalFileDragOver] = useState(false);
  const [draggingNoteId, setDraggingNoteId] = useState<string | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<DropTarget>(null);
  const expandHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (expandHoverTimerRef.current) {
        clearTimeout(expandHoverTimerRef.current);
      }
    };
  }, []);

  const activeFolders = useMemo(
    () =>
      folders
        .filter((f) => f.deleted_at === null)
        .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [folders],
  );

  const folderNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of activeFolders) {
      map.set(f.id, f.name);
    }
    return map;
  }, [activeFolders]);

  const activeNotes = useMemo(
    () => notes.filter((n) => n.deleted_at === null),
    [notes],
  );

  const trashedNotes = useMemo(
    () => notes.filter((n) => n.deleted_at !== null).sort((a, b) => b.updated_at - a.updated_at),
    [notes],
  );

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of activeNotes) {
      for (const tag of note.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [activeNotes]);

  const filteredNotes = useMemo(() => {
    let list: LocalNote[];
    switch (filter.kind) {
      case 'trash':
        return trashedNotes;
      case 'pinned':
        list = activeNotes.filter((n) => n.is_pinned);
        break;
      case 'folder':
        list = activeNotes.filter((n) => n.folder_id === filter.folderId);
        break;
      case 'tag':
        list = activeNotes.filter((n) =>
          n.tags.some((t) => t.toLowerCase() === filter.tag.toLowerCase()),
        );
        break;
      default:
        list = activeNotes;
        break;
    }

    return [...list].sort((a, b) => {
      if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
      return b.updated_at - a.updated_at;
    });
  }, [activeNotes, filter, trashedNotes]);

  const draggedNote = useMemo(
    () => (draggingNoteId ? activeNotes.find((n) => n.id === draggingNoteId) ?? null : null),
    [activeNotes, draggingNoteId],
  );

  const isInternalNoteDrag = (e: React.DragEvent): boolean => {
    if (draggingNoteId) return true;
    return Array.from(e.dataTransfer.types).includes(NOTE_DRAG_MIME);
  };

  const clearDragState = () => {
    setDraggingNoteId(null);
    setDragOverTarget(null);
    setIsExternalFileDragOver(false);
    if (expandHoverTimerRef.current) {
      clearTimeout(expandHoverTimerRef.current);
      expandHoverTimerRef.current = null;
    }
  };

  const resolveDraggedNoteId = (e: React.DragEvent): string | null => {
    return draggingNoteId || e.dataTransfer.getData(NOTE_DRAG_MIME) || null;
  };

  const handleFolderCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      setCreatingFolderParent(undefined);
      return;
    }
    onCreateFolder(trimmed, creatingFolderParent ?? null);
    if (creatingFolderParent) {
      setExpandedFolders((prev) => ({ ...prev, [creatingFolderParent]: true }));
    }
    setNewFolderName('');
    setCreatingFolderParent(undefined);
  };

  const startRenameNote = (note: LocalNote) => {
    cancelNoteRenameRef.current = false;
    setRenamingNoteId(note.id);
    setRenamingNoteValue(note.title || '');
  };

  const commitRenameNote = (noteId: string) => {
    if (cancelNoteRenameRef.current) {
      cancelNoteRenameRef.current = false;
      setRenamingNoteId(null);
      return;
    }
    const trimmed = renamingNoteValue.trim();
    if (trimmed) {
      onRenameNote(noteId, trimmed);
    }
    setRenamingNoteId(null);
  };

  const startRenameFolder = (folder: LocalFolder) => {
    cancelFolderRenameRef.current = false;
    setRenamingFolderId(folder.id);
    setRenamingFolderValue(folder.name);
  };

  const commitRenameFolder = (folderId: string) => {
    if (cancelFolderRenameRef.current) {
      cancelFolderRenameRef.current = false;
      setRenamingFolderId(null);
      return;
    }
    const trimmed = renamingFolderValue.trim();
    if (trimmed) {
      onRenameFolder(folderId, trimmed);
    }
    setRenamingFolderId(null);
  };

  const handleFolderDragOver = (e: React.DragEvent, folderId: string, isExpanded: boolean, hasSubFolders: boolean) => {
    const internal = isInternalNoteDrag(e);
    const hasFiles = !internal && Array.from(e.dataTransfer.types).includes('Files');
    if (!internal && !hasFiles) return;

    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = internal ? 'move' : 'copy';

    if (dragOverTarget?.kind !== 'folder' || dragOverTarget.folderId !== folderId) {
      setDragOverTarget({ kind: 'folder', folderId });
      if (expandHoverTimerRef.current) {
        clearTimeout(expandHoverTimerRef.current);
        expandHoverTimerRef.current = null;
      }
      if (!isExpanded && hasSubFolders) {
        expandHoverTimerRef.current = setTimeout(() => {
          setExpandedFolders((prev) => ({ ...prev, [folderId]: true }));
        }, 450);
      }
    }
  };

  const handleFolderDrop = (e: React.DragEvent, folderId: string) => {
    e.preventDefault();
    e.stopPropagation();

    const noteId = resolveDraggedNoteId(e);
    if (noteId) {
      onMoveNoteToFolder(noteId, folderId);
      setExpandedFolders((prev) => ({ ...prev, [folderId]: true }));
      clearDragState();
      return;
    }

    const mdFiles = Array.from(e.dataTransfer.files).filter((f) => {
      const lower = f.name.toLowerCase();
      return lower.endsWith('.md') || lower.endsWith('.markdown');
    });
    if (mdFiles.length > 0) {
      onImportMarkdownFiles(mdFiles, folderId);
    }
    clearDragState();
  };

  const renderFolderTree = (parentId: string | null, depth = 0) => {
    const children = activeFolders.filter((f) => f.parent_id === parentId);
    if (children.length === 0) return null;

    return children.map((folder) => {
      const subFolders = activeFolders.filter((f) => f.parent_id === folder.id);
      const isExpanded = expandedFolders[folder.id] ?? true;
      const isSelected = filter.kind === 'folder' && filter.folderId === folder.id;
      const isDropHover = dragOverTarget?.kind === 'folder' && dragOverTarget.folderId === folder.id;
      const isRenaming = renamingFolderId === folder.id;
      const noteCount = activeNotes.filter((n) => n.folder_id === folder.id).length;

      return (
        <div key={folder.id}>
          <div
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onDragOver={(e) => handleFolderDragOver(e, folder.id, isExpanded, subFolders.length > 0)}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOverTarget((prev) =>
                  prev?.kind === 'folder' && prev.folderId === folder.id ? null : prev,
                );
              }
            }}
            onDrop={(e) => handleFolderDrop(e, folder.id)}
            className={`group flex items-center gap-1 rounded-lg py-1.5 pr-1.5 text-xs transition-all ${
              isDropHover
                ? 'bg-[var(--accent)]/15 font-semibold text-[var(--text-primary)] ring-2 ring-[var(--accent)]'
                : isSelected
                  ? 'bg-[var(--surface-active)] font-medium text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <button
              type="button"
              onClick={() =>
                setExpandedFolders((prev) => ({ ...prev, [folder.id]: !isExpanded }))
              }
              aria-label={isExpanded ? 'Collapse folder' : 'Expand folder'}
              className={`rounded p-0.5 text-[var(--text-muted)] ${
                subFolders.length === 0 ? 'invisible' : 'hover:text-[var(--text-primary)]'
              }`}
            >
              {isExpanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>

            {isRenaming ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  commitRenameFolder(folder.id);
                }}
                className="flex min-w-0 flex-1 items-center gap-1.5"
              >
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <input
                  type="text"
                  autoFocus
                  aria-label="Rename folder"
                  value={renamingFolderValue}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setRenamingFolderValue(e.target.value)}
                  onBlur={() => commitRenameFolder(folder.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelFolderRenameRef.current = true;
                      setRenamingFolderId(null);
                    }
                  }}
                  className="min-w-0 flex-1 rounded border border-[var(--accent)] bg-[var(--surface-base)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] outline-none"
                />
              </form>
            ) : (
              <button
                type="button"
                onClick={() => onChangeFilter({ kind: 'folder', folderId: folder.id })}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  startRenameFolder(folder);
                }}
                title={`${folder.name} (double-click to rename, drop notes here)`}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {isSelected || isDropHover ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )}
                <span className="truncate">{folder.name}</span>
                {isDropHover ? (
                  <span className="ml-auto rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    Drop
                  </span>
                ) : (
                  noteCount > 0 && (
                    <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
                      {noteCount}
                    </span>
                  )
                )}
              </button>
            )}

            {!isRenaming && (
              <div className="mynotes-reveal-actions flex items-center gap-0.5">
                <button
                  type="button"
                  title="Rename folder"
                  aria-label={`Rename folder ${folder.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    startRenameFolder(folder);
                  }}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)]"
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title="New subfolder"
                  aria-label={`Create subfolder inside ${folder.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setCreatingFolderParent(folder.id);
                    setNewFolderName('');
                  }}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)]"
                >
                  <FolderPlus className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title="Delete folder"
                  aria-label={`Delete folder ${folder.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteFolder(folder.id);
                  }}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-red-500"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>

          {creatingFolderParent === folder.id && (
            <form
              onSubmit={handleFolderCreateSubmit}
              style={{ paddingLeft: `${24 + depth * 14}px` }}
              className="my-1 pr-2"
            >
              <input
                type="text"
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onBlur={() => setCreatingFolderParent(undefined)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setCreatingFolderParent(undefined);
                  }
                }}
                placeholder="Subfolder name…"
                className="w-full rounded-md border border-[var(--accent)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none"
              />
            </form>
          )}

          {isExpanded && renderFolderTree(folder.id, depth + 1)}
        </div>
      );
    });
  };

  const handleAsideDragOver = (e: React.DragEvent) => {
    if (isInternalNoteDrag(e)) {
      return;
    }
    if (Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      setIsExternalFileDragOver(true);
    }
  };

  const handleAsideDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsExternalFileDragOver(false);
    }
  };

  const handleAsideDrop = (e: React.DragEvent) => {
    if (isInternalNoteDrag(e)) {
      clearDragState();
      return;
    }
    e.preventDefault();
    setIsExternalFileDragOver(false);
    const mdFiles = Array.from(e.dataTransfer.files).filter((f) => {
      const lower = f.name.toLowerCase();
      return lower.endsWith('.md') || lower.endsWith('.markdown');
    });
    if (mdFiles.length > 0) {
      const targetFolder = filter.kind === 'folder' ? filter.folderId : null;
      onImportMarkdownFiles(mdFiles, targetFolder);
    }
  };

  const nextTheme: ThemePreference =
    theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';

  return (
    <aside
      onDragOver={handleAsideDragOver}
      onDragLeave={handleAsideDragLeave}
      onDrop={handleAsideDrop}
      aria-label="Workspace sidebar"
      className={`relative flex h-full w-72 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--surface-sidebar)] select-none ${
        isExternalFileDragOver ? 'ring-2 ring-inset ring-[var(--accent)]' : ''
      }`}
    >
      {isExternalFileDragOver && (
        <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-[var(--accent)] bg-[var(--surface-elevated)]/92 p-4 text-center backdrop-blur-xs">
          <Upload className="mb-2 h-6 w-6 text-[var(--accent)]" />
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            Drop .md files to import
          </p>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            Creates new notes instantly in local IndexedDB
          </p>
        </div>
      )}

      {/* Brand + New Note */}
      <div className="flex items-center justify-between gap-2 px-3.5 pt-3.5 pb-2">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--text-primary)] font-display text-xs font-bold text-[var(--surface-base)]">
            M
          </span>
          <div className="leading-tight">
            <div className="font-display text-sm font-bold tracking-tight text-[var(--text-primary)]">
              MyNotes
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">Local-First · Cloudflare</div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => onCreateNote(filter.kind === 'folder' ? filter.folderId : null)}
          title="New note (Alt+N)"
          className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs font-semibold text-white shadow-2xs transition-opacity hover:opacity-90"
        >
          <FilePlus2 className="h-3.5 w-3.5" />
          <span>New</span>
        </button>
      </div>

      {/* Command Palette Trigger */}
      <div className="px-3 pb-2.5">
        <button
          type="button"
          onClick={onOpenCommandPalette}
          className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-secondary)]"
        >
          <span className="flex items-center gap-2">
            <Search className="h-3.5 w-3.5" />
            Search notes &amp; code…
          </span>
          <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-1.5 py-0.5 font-mono text-[10px]">
            ⌘K
          </kbd>
        </button>
      </div>

      {/* Navigation + Folders + Note List */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Top Views & Folders */}
        <div className="max-h-[45%] overflow-y-auto px-2.5 pb-2">
          <div className="space-y-0.5">
            <NavItem
              active={filter.kind === 'all'}
              dropHighlighted={dragOverTarget?.kind === 'root'}
              dropHint={draggedNote?.folder_id ? 'Root' : undefined}
              onClick={() => onChangeFilter({ kind: 'all' })}
              onDragOver={(e) => {
                if (!isInternalNoteDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setDragOverTarget({ kind: 'root' });
              }}
              onDragLeave={() =>
                setDragOverTarget((prev) => (prev?.kind === 'root' ? null : prev))
              }
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const noteId = resolveDraggedNoteId(e);
                if (noteId) {
                  onMoveNoteToFolder(noteId, null);
                }
                clearDragState();
              }}
              icon={<FileText className="h-3.5 w-3.5" />}
              label="All Notes"
              count={activeNotes.length}
            />
            <NavItem
              active={filter.kind === 'pinned'}
              dropHighlighted={dragOverTarget?.kind === 'pinned'}
              dropHint={dragOverTarget?.kind === 'pinned' ? 'Pin' : undefined}
              onClick={() => onChangeFilter({ kind: 'pinned' })}
              onDragOver={(e) => {
                if (!isInternalNoteDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setDragOverTarget({ kind: 'pinned' });
              }}
              onDragLeave={() =>
                setDragOverTarget((prev) => (prev?.kind === 'pinned' ? null : prev))
              }
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const noteId = resolveDraggedNoteId(e);
                if (noteId) {
                  const target = activeNotes.find((n) => n.id === noteId);
                  if (target && !target.is_pinned) {
                    onTogglePin(noteId);
                  }
                }
                clearDragState();
              }}
              icon={<Pin className="h-3.5 w-3.5" />}
              label="Pinned"
              count={activeNotes.filter((n) => n.is_pinned).length}
            />
            <NavItem
              active={filter.kind === 'trash'}
              dropHighlighted={dragOverTarget?.kind === 'trash'}
              dropHint={dragOverTarget?.kind === 'trash' ? 'Trash' : undefined}
              onClick={() => onChangeFilter({ kind: 'trash' })}
              onDragOver={(e) => {
                if (!isInternalNoteDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setDragOverTarget({ kind: 'trash' });
              }}
              onDragLeave={() =>
                setDragOverTarget((prev) => (prev?.kind === 'trash' ? null : prev))
              }
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const noteId = resolveDraggedNoteId(e);
                if (noteId) {
                  onDeleteNote(noteId, false);
                }
                clearDragState();
              }}
              icon={<Trash2 className="h-3.5 w-3.5" />}
              label="Trash"
              count={trashedNotes.length}
            />
          </div>

          {/* Folders Section */}
          <div className="mt-3">
            <div className="mb-1 flex items-center justify-between px-2">
              <span className="text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                Folders
              </span>
              <button
                type="button"
                onClick={() => {
                  setCreatingFolderParent(null);
                  setNewFolderName('');
                }}
                title="Create root folder"
                aria-label="Create root folder"
                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
            </div>

            {creatingFolderParent === null && (
              <form onSubmit={handleFolderCreateSubmit} className="mb-1 px-1">
                <input
                  type="text"
                  autoFocus
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onBlur={() => setCreatingFolderParent(undefined)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setCreatingFolderParent(undefined);
                    }
                  }}
                  placeholder="Folder name…"
                  className="w-full rounded-md border border-[var(--accent)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none"
                />
              </form>
            )}

            <div className="space-y-0.5">
              {activeFolders.length === 0 && creatingFolderParent === undefined ? (
                <p className="px-2 py-1 text-[11px] text-[var(--text-muted)]">
                  Click <FolderPlus className="inline h-3 w-3" /> to create a folder
                </p>
              ) : (
                renderFolderTree(null, 0)
              )}
            </div>
          </div>

          {/* Tags Section */}
          {allTags.length > 0 && (
            <div className="mt-3 px-1">
              <div className="mb-1.5 flex items-center gap-1 px-1 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                <Tag className="h-3 w-3" />
                <span>Tags</span>
              </div>
              <div className="flex flex-wrap gap-1 px-1">
                {allTags.slice(0, 12).map(([tag, count]) => {
                  const isActive = filter.kind === 'tag' && filter.tag === tag;
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() =>
                        onChangeFilter(isActive ? { kind: 'all' } : { kind: 'tag', tag })
                      }
                      className={`rounded-full px-2 py-0.5 text-[11px] transition-colors ${
                        isActive
                          ? 'bg-[var(--accent)] font-medium text-white'
                          : 'bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      #{tag} <span className="opacity-60">{count}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Filtered Notes List */}
        <div className="flex min-h-0 flex-1 flex-col border-t border-[var(--border-subtle)]">
          <div className="flex items-center justify-between px-3.5 py-2 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
            <span>
              {filter.kind === 'trash'
                ? 'Trash (90d GC)'
                : filter.kind === 'pinned'
                  ? 'Pinned Notes'
                  : filter.kind === 'tag'
                    ? `#${filter.tag}`
                    : filter.kind === 'folder'
                      ? activeFolders.find((f) => f.id === filter.folderId)?.name ?? 'Folder'
                      : 'Notes'}
            </span>
            <span className="font-mono">{filteredNotes.length}</span>
          </div>

          <div className="flex-1 overflow-y-auto px-2 pb-3">
            {filteredNotes.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                No notes here yet.
                <br />
                Click <strong>New</strong> or drop a <code>.md</code> file.
              </div>
            ) : (
              <div className="space-y-1">
                {filteredNotes.map((note) => {
                  const isSelected = note.id === activeNoteId;
                  const isTrashed = note.deleted_at !== null;
                  const isRenaming = renamingNoteId === note.id;
                  const isBeingDragged = draggingNoteId === note.id;
                  const noteFolderName =
                    note.folder_id && filter.kind !== 'folder'
                      ? folderNameById.get(note.folder_id)
                      : null;

                  return (
                    <div
                      key={note.id}
                      draggable={!isTrashed && !isRenaming}
                      onDragStart={(e) => {
                        if (isTrashed || isRenaming) {
                          e.preventDefault();
                          return;
                        }
                        e.dataTransfer.setData(NOTE_DRAG_MIME, note.id);
                        e.dataTransfer.setData('text/plain', note.title || 'Untitled');
                        e.dataTransfer.effectAllowed = 'move';
                        setDraggingNoteId(note.id);
                      }}
                      onDragEnd={clearDragState}
                      className={`group relative rounded-xl transition-all ${
                        isBeingDragged
                          ? 'opacity-45 ring-1 ring-dashed ring-[var(--accent)]'
                          : isSelected
                            ? 'bg-[var(--surface-active)]'
                            : 'hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      {isRenaming ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            commitRenameNote(note.id);
                          }}
                          className="px-2.5 py-2"
                        >
                          <input
                            type="text"
                            autoFocus
                            aria-label="Rename note"
                            value={renamingNoteValue}
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => setRenamingNoteValue(e.target.value)}
                            onBlur={() => commitRenameNote(note.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelNoteRenameRef.current = true;
                                setRenamingNoteId(null);
                              }
                            }}
                            placeholder="Note title…"
                            className="w-full rounded-md border border-[var(--accent)] bg-[var(--surface-base)] px-2 py-1 text-xs font-semibold text-[var(--text-primary)] outline-none"
                          />
                        </form>
                      ) : (
                        <div className="flex items-start">
                          {!isTrashed && (
                            <span
                              title="Drag to move into a folder"
                              aria-hidden="true"
                              className="mt-2.5 pl-1.5 text-[var(--text-muted)]/50 opacity-0 transition-opacity cursor-grab active:cursor-grabbing group-hover:opacity-100"
                              style={{ WebkitUserSelect: 'none', userSelect: 'none' }}
                            >
                              <GripVertical className="h-3.5 w-3.5" />
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => onSelectNote(note.id)}
                            onDoubleClick={(e) => {
                              if (isTrashed) return;
                              e.stopPropagation();
                              startRenameNote(note);
                            }}
                            title={
                              isTrashed
                                ? note.title || 'Untitled'
                                : `${note.title || 'Untitled'} (double-click to rename, drag to move to folder)`
                            }
                            className={`min-w-0 flex-1 py-2 pr-3 text-left ${
                              isTrashed ? 'pl-3' : 'pl-1'
                            }`}
                          >
                            <div className="flex items-center gap-1.5 pr-14">
                              {note.is_pinned && !isTrashed && (
                                <Pin className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                              )}
                              <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                {note.title || 'Untitled'}
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                              <span className="shrink-0">{formatRelativeTime(note.updated_at)}</span>
                              {noteFolderName && (
                                <span className="inline-flex max-w-[100px] items-center gap-0.5 truncate rounded bg-[var(--surface-base)] px-1.5 py-0 text-[10px] text-[var(--text-secondary)]">
                                  <Folder className="h-2.5 w-2.5 shrink-0" />
                                  <span className="truncate">{noteFolderName}</span>
                                </span>
                              )}
                              {note.tags.length > 0 && (
                                <span className="truncate opacity-80">#{note.tags[0]}</span>
                              )}
                            </div>
                          </button>
                        </div>
                      )}

                      {!isRenaming && (
                        <div className="mynotes-reveal-actions absolute top-2 right-1.5 flex items-center gap-0.5 rounded-md bg-[var(--surface-sidebar)]/85 backdrop-blur-xs">
                          {isTrashed ? (
                            <>
                              <button
                                type="button"
                                title="Restore note"
                                aria-label="Restore note"
                                onClick={() => onRestoreNote(note.id)}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-emerald-500"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                title="Delete permanently"
                                aria-label="Delete permanently"
                                onClick={() => onDeleteNote(note.id, true)}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-red-500"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                title="Rename note"
                                aria-label={`Rename ${note.title || 'Untitled'}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  startRenameNote(note);
                                }}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)]"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                title={note.is_pinned ? 'Unpin' : 'Pin note'}
                                aria-label={note.is_pinned ? 'Unpin' : 'Pin note'}
                                onClick={() => onTogglePin(note.id)}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-[var(--accent)]"
                              >
                                <Pin className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                title="Move to trash"
                                aria-label="Move to trash"
                                onClick={() => onDeleteNote(note.id, false)}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-red-500"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Footer: Sync Status, Backup .zip, Theme, Lock & Wipe */}
      <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-3 py-2.5">
        <div className="mb-2 flex items-center justify-between text-[11px]">
          <button
            type="button"
            onClick={onManualSync}
            title={
              syncState.status === 'error' && syncState.errorMessage
                ? `Sync error: ${syncState.errorMessage} (click to retry)`
                : 'Sync now with Cloudflare D1'
            }
            className="inline-flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {syncState.status === 'syncing' ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
            ) : syncState.status === 'offline' ? (
              <CloudOff className="h-3.5 w-3.5 shrink-0 text-amber-500" />
            ) : syncState.status === 'error' ? (
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-red-500" />
            ) : syncState.status === 'session_expired' || syncState.status === 'conflict' ? (
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" />
            ) : (
              <Cloud className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            )}
            <span
              className={`truncate font-medium ${
                syncState.status === 'error' ? 'text-red-500' : ''
              }`}
            >
              {syncState.status === 'syncing'
                ? 'Syncing…'
                : syncState.status === 'offline'
                  ? `Offline (${syncState.pendingCount} queued)`
                  : syncState.status === 'error'
                    ? `Sync failed${syncState.pendingCount > 0 ? ` (${syncState.pendingCount})` : ''}`
                    : syncState.status === 'session_expired'
                      ? 'Session expired'
                      : syncState.status === 'conflict'
                        ? 'Conflict pending'
                        : syncState.pendingCount > 0
                          ? `Saving (${syncState.pendingCount})…`
                          : 'Synced'}
            </span>
          </button>

          <button
            type="button"
            onClick={onManualSync}
            aria-label="Force sync now"
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>
        {syncState.status === 'error' && syncState.errorMessage && (
          <p
            role="alert"
            className="mb-2 truncate rounded bg-red-500/10 px-2 py-1 text-[10px] font-medium text-red-500"
            title={syncState.errorMessage}
          >
            {syncState.errorMessage}
          </p>
        )}

        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={onExportZip}
            title="Export all workspace notes to .zip"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Archive className="h-3.5 w-3.5" />
            <span>Backup .zip</span>
          </button>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onChangeTheme(nextTheme)}
              title={`Theme: ${theme} (click to switch to ${nextTheme})`}
              aria-label={`Switch theme (current: ${theme})`}
              className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              {theme === 'system' ? (
                <Monitor className="h-3.5 w-3.5" />
              ) : theme === 'light' ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
            </button>

            <button
              type="button"
              onClick={onOpenLockWipe}
              title="Lock & Wipe Local Cache (shared computer safety)"
              aria-label="Lock and Wipe Local Cache"
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-red-500 hover:bg-red-500/10"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              <span>Wipe</span>
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

function NavItem({
  active,
  dropHighlighted,
  dropHint,
  onClick,
  onDragOver,
  onDragLeave,
  onDrop,
  icon,
  label,
  count,
}: {
  active: boolean;
  dropHighlighted?: boolean;
  dropHint?: string;
  onClick: () => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: () => void;
  onDrop?: (e: React.DragEvent) => void;
  icon: React.ReactNode;
  label: string;
  count: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-all ${
        dropHighlighted
          ? 'bg-[var(--accent)]/15 font-semibold text-[var(--text-primary)] ring-2 ring-[var(--accent)]'
          : active
            ? 'bg-[var(--surface-active)] font-semibold text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
      }`}
    >
      <span className={active || dropHighlighted ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'}>
        {icon}
      </span>
      <span className="flex-1 text-left">{label}</span>
      {dropHint ? (
        <span className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-semibold text-white">
          {dropHint}
        </span>
      ) : (
        count > 0 && <span className="font-mono text-[10px] text-[var(--text-muted)]">{count}</span>
      )}
    </button>
  );
}

function formatRelativeTime(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return 'Just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
