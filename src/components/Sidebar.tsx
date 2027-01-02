import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GripVertical,
  Monitor,
  Moon,
  MoreVertical,
  Pencil,
  Pin,
  RotateCcw,
  Search,
  Sun,
  Tag,
  Trash2,
  Upload,
  User,
} from 'lucide-react';
import type { LocalFolder, LocalNote } from '@/db/dexie';
import type { SyncStateSnapshot } from '@/sync/syncEngine';
import {
  countNotesInFolderSubtree,
  getDescendantFolderIds,
  wouldCreateFolderCycle,
} from '@/utils/folderTree';

export const NOTE_DRAG_MIME = 'application/x-mynotes-note-id';
export const FOLDER_DRAG_MIME = 'application/x-mynotes-folder-id';

export type SidebarFilter =
  | { kind: 'all' }
  | { kind: 'pinned' }
  | { kind: 'trash' }
  | { kind: 'folder'; folderId: string }
  | { kind: 'tag'; tag: string };

export type ThemePreference = 'system' | 'light' | 'dark';

type DropTarget =
  | { kind: 'folder'; folderId: string }
  | { kind: 'folders_root' }
  | { kind: 'root' }
  | { kind: 'pinned' }
  | { kind: 'trash' }
  | null;

interface SidebarProps {
  folders: LocalFolder[];
  notes: LocalNote[];
  activeNoteId: string | null;
  homeOpen: boolean;
  filter: SidebarFilter;
  syncState: SyncStateSnapshot;
  theme: ThemePreference;
  onChangeFilter: (filter: SidebarFilter) => void;
  onSelectNote: (noteId: string) => void;
  onOpenHome: () => void;
  onCreateNote: (folderId?: string | null) => void;
  onCreateFolder: (name: string, parentId: string | null) => void;
  onRenameFolder: (folderId: string, name: string) => void;
  onMoveFolder: (folderId: string, parentId: string | null) => void;
  onDeleteFolder: (folderId: string) => void;
  onRenameNote: (noteId: string, title: string) => void;
  onMoveNoteToFolder: (noteId: string, folderId: string | null) => void;
  onDeleteNote: (noteId: string, hard?: boolean) => void;
  onRestoreNote: (noteId: string) => void;
  onDuplicateNote: (noteId: string) => void;
  onExportNote: (note: LocalNote) => void;
  onTogglePin: (noteId: string) => void;
  onOpenCommandPalette: () => void;
  onOpenDailyNote: () => void;
  onOpenNeuralMap: () => void;
  onImportMarkdownFiles: (files: File[], folderId?: string | null) => void;
  onManualSync: () => void;
  onChangeTheme: (theme: ThemePreference) => void;
}

export function Sidebar({
  folders,
  notes,
  activeNoteId,
  homeOpen,
  filter,
  syncState,
  theme,
  onChangeFilter,
  onSelectNote,
  onOpenHome,
  onCreateNote,
  onCreateFolder,
  onRenameFolder,
  onMoveFolder,
  onDeleteFolder,
  onRenameNote,
  onMoveNoteToFolder,
  onDeleteNote,
  onRestoreNote,
  onDuplicateNote,
  onExportNote,
  onTogglePin,
  onOpenCommandPalette,
  onOpenDailyNote,
  onOpenNeuralMap,
  onImportMarkdownFiles,
  onManualSync,
  onChangeTheme,
}: SidebarProps) {
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null | undefined>(
    undefined,
  );
  const [newFolderName, setNewFolderName] = useState('');
  const cancelCreateFolderRef = useRef(false);

  // Inline rename state for notes and folders
  const [renamingNoteId, setRenamingNoteId] = useState<string | null>(null);
  const [renamingNoteSource, setRenamingNoteSource] = useState<'tree' | 'list' | null>(null);
  const [renamingNoteValue, setRenamingNoteValue] = useState('');
  const cancelNoteRenameRef = useRef(false);

  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renamingFolderValue, setRenamingFolderValue] = useState('');
  const cancelFolderRenameRef = useRef(false);

  // Drag-and-drop state (external .md import vs internal note/folder move)
  const [isExternalFileDragOver, setIsExternalFileDragOver] = useState(false);
  const [draggingNoteId, setDraggingNoteId] = useState<string | null>(null);
  const [draggingFolderId, setDraggingFolderId] = useState<string | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<DropTarget>(null);
  const expandHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [actionMenu, setActionMenu] = useState<{
    kind: 'folder' | 'note';
    id: string;
    source?: 'tree' | 'list';
    rect?: DOMRect;
    point?: { x: number; y: number };
  } | null>(null);
  const actionMenuRef = useRef<HTMLDivElement>(null);

  // Resizable vertical split between Folders tree (top) and Notes list (bottom)
  const SPLIT_STORAGE_KEY = 'mynotes-sidebar-folder-split-pct';
  const DEFAULT_SPLIT_PCT = 62;
  const MIN_SPLIT_PCT = 25;
  const MAX_SPLIT_PCT = 88;
  const [folderSplitPct, setFolderSplitPct] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(SPLIT_STORAGE_KEY));
      if (Number.isFinite(saved) && saved >= MIN_SPLIT_PCT && saved <= MAX_SPLIT_PCT) {
        return saved;
      }
    } catch {
      // Ignore storage restrictions
    }
    return DEFAULT_SPLIT_PCT;
  });
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const resizePointerIdRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(folderSplitPct)));
    } catch {
      // Ignore storage restrictions
    }
  }, [folderSplitPct]);

  const updateSplitFromClientY = (clientY: number) => {
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.height <= 0) return;
    const pct = ((clientY - rect.top) / rect.height) * 100;
    const clamped = Math.min(MAX_SPLIT_PCT, Math.max(MIN_SPLIT_PCT, pct));
    setFolderSplitPct(clamped);
  };

  useEffect(() => {
    return () => {
      if (expandHoverTimerRef.current) {
        clearTimeout(expandHoverTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!actionMenu) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (actionMenuRef.current && target && actionMenuRef.current.contains(target)) {
        return;
      }
      if (
        target instanceof Element &&
        target.closest('[data-action-menu-trigger="true"]')
      ) {
        return;
      }
      setActionMenu(null);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setActionMenu(null);
      }
    };

    const handleDismiss = () => setActionMenu(null);

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('resize', handleDismiss);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
    };
  }, [actionMenu]);

  const activeFolders = useMemo(
    () =>
      folders
        .filter((f) => f.deleted_at === null)
        .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [folders],
  );

  const activeFolderIds = useMemo(
    () => new Set(activeFolders.map((f) => f.id)),
    [activeFolders],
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
      case 'folder': {
        const subtreeIds = getDescendantFolderIds(activeFolders, filter.folderId);
        list = activeNotes.filter((n) => n.folder_id !== null && subtreeIds.has(n.folder_id));
        break;
      }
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
  }, [activeFolders, activeNotes, filter, trashedNotes]);

  const draggedNote = useMemo(
    () => (draggingNoteId ? activeNotes.find((n) => n.id === draggingNoteId) ?? null : null),
    [activeNotes, draggingNoteId],
  );

  const isInternalNoteDrag = (e: React.DragEvent): boolean => {
    if (draggingNoteId) return true;
    return Array.from(e.dataTransfer.types).includes(NOTE_DRAG_MIME);
  };

  const isInternalFolderDrag = (e: React.DragEvent): boolean => {
    if (draggingFolderId) return true;
    return Array.from(e.dataTransfer.types).includes(FOLDER_DRAG_MIME);
  };

  const clearDragState = () => {
    setDraggingNoteId(null);
    setDraggingFolderId(null);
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

  const resolveDraggedFolderId = (e: React.DragEvent): string | null => {
    return draggingFolderId || e.dataTransfer.getData(FOLDER_DRAG_MIME) || null;
  };

  const commitFolderCreate = () => {
    if (cancelCreateFolderRef.current) {
      cancelCreateFolderRef.current = false;
      setCreatingFolderParent(undefined);
      setNewFolderName('');
      return;
    }
    const parentId = creatingFolderParent;
    const trimmed = newFolderName.trim();
    setNewFolderName('');
    setCreatingFolderParent(undefined);
    if (!trimmed || parentId === undefined) {
      return;
    }
    onCreateFolder(trimmed, parentId);
    if (parentId) {
      setExpandedFolders((prev) => ({ ...prev, [parentId]: true }));
    }
  };

  const handleFolderCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    commitFolderCreate();
  };

  const openContextMenu = (
    e: React.MouseEvent,
    kind: 'folder' | 'note',
    id: string,
    source?: 'tree' | 'list',
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setActionMenu({ kind, id, source, point: { x: e.clientX, y: e.clientY } });
  };

  const startRenameNote = (note: LocalNote, source: 'tree' | 'list' = 'list') => {
    cancelNoteRenameRef.current = false;
    setRenamingNoteSource(source);
    setRenamingNoteId(note.id);
    setRenamingNoteValue(note.title || '');
  };

  const commitRenameNote = (noteId: string) => {
    if (cancelNoteRenameRef.current) {
      cancelNoteRenameRef.current = false;
      setRenamingNoteId(null);
      setRenamingNoteSource(null);
      return;
    }
    const trimmed = renamingNoteValue.trim();
    if (trimmed) {
      onRenameNote(noteId, trimmed);
    }
    setRenamingNoteId(null);
    setRenamingNoteSource(null);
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

  const handleFolderDragOver = (
    e: React.DragEvent,
    folderId: string,
    isExpanded: boolean,
    hasExpandableChildren: boolean,
  ) => {
    const internalNote = isInternalNoteDrag(e);
    const internalFolder = !internalNote && isInternalFolderDrag(e);
    const hasFiles = !internalNote && !internalFolder && Array.from(e.dataTransfer.types).includes('Files');
    if (!internalNote && !internalFolder && !hasFiles) return;

    if (internalFolder) {
      const sourceFolderId = draggingFolderId;
      if (sourceFolderId && wouldCreateFolderCycle(activeFolders, sourceFolderId, folderId)) {
        return;
      }
    }

    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = internalNote || internalFolder ? 'move' : 'copy';

    if (dragOverTarget?.kind !== 'folder' || dragOverTarget.folderId !== folderId) {
      setDragOverTarget({ kind: 'folder', folderId });
      if (expandHoverTimerRef.current) {
        clearTimeout(expandHoverTimerRef.current);
        expandHoverTimerRef.current = null;
      }
      if (!isExpanded && hasExpandableChildren) {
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

    const draggedFolder = resolveDraggedFolderId(e);
    if (draggedFolder) {
      if (!wouldCreateFolderCycle(activeFolders, draggedFolder, folderId)) {
        onMoveFolder(draggedFolder, folderId);
        setExpandedFolders((prev) => ({ ...prev, [folderId]: true }));
      }
      clearDragState();
      return;
    }

    const mdFiles = Array.from(e.dataTransfer.files).filter((f) => {
      const lower = f.name.toLowerCase();
      return lower.endsWith('.md') || lower.endsWith('.markdown');
    });
    if (mdFiles.length > 0) {
      onImportMarkdownFiles(mdFiles, folderId);
      setExpandedFolders((prev) => ({ ...prev, [folderId]: true }));
    }
    clearDragState();
  };

  const renderFolderTree = (parentId: string | null, depth = 0, visited = new Set<string>()) => {
    const children = activeFolders.filter((f) => {
      // Treat folders whose parent was deleted/missing as root so they never disappear
      const effectiveParent =
        f.parent_id && activeFolderIds.has(f.parent_id) ? f.parent_id : null;
      return effectiveParent === parentId && !visited.has(f.id);
    });
    if (children.length === 0) return null;

    return children.map((folder) => {
      const nextVisited = new Set(visited);
      nextVisited.add(folder.id);

      const subFolders = activeFolders.filter(
        (f) => f.parent_id === folder.id && !nextVisited.has(f.id),
      );
      const directNotes = activeNotes
        .filter((n) => n.folder_id === folder.id)
        .sort((a, b) =>
          a.is_pinned !== b.is_pinned ? (a.is_pinned ? -1 : 1) : b.updated_at - a.updated_at,
        );
      const totalNoteCount = countNotesInFolderSubtree(activeFolders, activeNotes, folder.id);
      const hasExpandableChildren = subFolders.length > 0 || directNotes.length > 0;
      const isExpanded = expandedFolders[folder.id] ?? true;
      const isSelected = filter.kind === 'folder' && filter.folderId === folder.id;
      const isDropHover = dragOverTarget?.kind === 'folder' && dragOverTarget.folderId === folder.id;
      const isRenaming = renamingFolderId === folder.id;
      const isFolderBeingDragged = draggingFolderId === folder.id;

      return (
        <div key={folder.id}>
          <div
            draggable={!isRenaming}
            onDragStart={(e) => {
              if (isRenaming) {
                e.preventDefault();
                return;
              }
              e.stopPropagation();
              e.dataTransfer.setData(FOLDER_DRAG_MIME, folder.id);
              e.dataTransfer.setData('text/plain', folder.name);
              e.dataTransfer.effectAllowed = 'move';
              setDraggingFolderId(folder.id);
            }}
            onDragEnd={clearDragState}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onDragOver={(e) =>
              handleFolderDragOver(e, folder.id, isExpanded, hasExpandableChildren)
            }
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOverTarget((prev) =>
                  prev?.kind === 'folder' && prev.folderId === folder.id ? null : prev,
                );
              }
            }}
            onDrop={(e) => handleFolderDrop(e, folder.id)}
            onContextMenu={(e) => {
              if (isRenaming) return;
              openContextMenu(e, 'folder', folder.id);
            }}
            className={`group relative flex items-center gap-1 rounded-lg py-1.5 pr-2 text-xs transition-all ${
              isFolderBeingDragged
                ? 'opacity-45 ring-1 ring-dashed ring-[var(--accent)]'
                : isDropHover
                  ? 'bg-[var(--accent)]/15 font-semibold text-[var(--text-primary)] ring-2 ring-[var(--accent)]'
                  : isSelected
                    ? 'bg-[var(--surface-active)] font-medium text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpandedFolders((prev) => ({ ...prev, [folder.id]: !isExpanded }));
              }}
              aria-label={isExpanded ? `Collapse folder ${folder.name}` : `Expand folder ${folder.name}`}
              aria-expanded={hasExpandableChildren ? isExpanded : undefined}
              className={`shrink-0 rounded p-0.5 text-[var(--text-muted)] ${
                !hasExpandableChildren ? 'invisible' : 'hover:text-[var(--text-primary)]'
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
                onClick={() => {
                  if (isSelected) {
                    setExpandedFolders((prev) => ({ ...prev, [folder.id]: !isExpanded }));
                  } else {
                    setExpandedFolders((prev) => ({ ...prev, [folder.id]: true }));
                    onChangeFilter({ kind: 'folder', folderId: folder.id });
                  }
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  startRenameFolder(folder);
                }}
                title={`${folder.name} (click to open, right-click for actions, drop notes here)`}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {isSelected || isDropHover || (isExpanded && hasExpandableChildren) ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )}
                <span className="truncate">{folder.name}</span>
                {isDropHover ? (
                  <span className="ml-auto shrink-0 rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    Drop
                  </span>
                ) : (
                  totalNoteCount > 0 && (
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                      {totalNoteCount}
                    </span>
                  )
                )}
              </button>
            )}

            {!isRenaming && (
              <button
                type="button"
                data-action-menu-trigger="true"
                title={`Actions for folder ${folder.name}`}
                aria-label={`Actions for folder ${folder.name}`}
                aria-haspopup="menu"
                aria-expanded={actionMenu?.kind === 'folder' && actionMenu.id === folder.id}
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setActionMenu((prev) =>
                    prev?.kind === 'folder' && prev.id === folder.id
                      ? null
                      : { kind: 'folder', id: folder.id, rect },
                  );
                }}
                className={`ml-0.5 shrink-0 rounded-md p-1 transition-all ${
                  actionMenu?.kind === 'folder' && actionMenu.id === folder.id
                    ? 'bg-[var(--surface-base)] text-[var(--text-primary)] opacity-100'
                    : 'text-[var(--text-muted)] opacity-100 hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)] [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100'
                }`}
              >
                <MoreVertical className="h-3.5 w-3.5" />
              </button>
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
                aria-label="Subfolder name"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onBlur={commitFolderCreate}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelCreateFolderRef.current = true;
                    setCreatingFolderParent(undefined);
                    setNewFolderName('');
                  }
                }}
                placeholder="Subfolder name…"
                className="w-full rounded-md border border-[var(--accent)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none"
              />
            </form>
          )}

          {isExpanded && (
            <>
              {renderFolderTree(folder.id, depth + 1, nextVisited)}
              {directNotes.map((note) => {
                const isNoteSelected = note.id === activeNoteId;
                const isNoteDragged = draggingNoteId === note.id;
                const isNoteRenamingHere =
                  renamingNoteId === note.id && renamingNoteSource === 'tree';
                const isNoteMenuOpen =
                  actionMenu?.kind === 'note' &&
                  actionMenu.id === note.id &&
                  actionMenu.source === 'tree';
                return (
                  <div
                    key={note.id}
                    draggable={!isNoteRenamingHere}
                    onDragStart={(e) => {
                      if (isNoteRenamingHere) {
                        e.preventDefault();
                        return;
                      }
                      e.stopPropagation();
                      e.dataTransfer.setData(NOTE_DRAG_MIME, note.id);
                      e.dataTransfer.setData('text/plain', note.title || 'Untitled');
                      e.dataTransfer.effectAllowed = 'move';
                      setDraggingNoteId(note.id);
                    }}
                    onDragEnd={clearDragState}
                    onContextMenu={(e) => {
                      if (isNoteRenamingHere) return;
                      openContextMenu(e, 'note', note.id, 'tree');
                    }}
                    style={{ paddingLeft: `${24 + depth * 14}px` }}
                    className={`group relative flex items-center gap-1 rounded-lg py-1 pr-2 text-xs transition-colors ${
                      isNoteDragged
                        ? 'opacity-45 ring-1 ring-dashed ring-[var(--accent)]'
                        : isNoteSelected
                          ? 'bg-[var(--surface-active)] font-medium text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {isNoteRenamingHere ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          commitRenameNote(note.id);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1.5"
                      >
                        <FileText className="h-3 w-3 shrink-0 text-[var(--accent)]" />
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
                              setRenamingNoteSource(null);
                            }
                          }}
                          placeholder="Note title…"
                          className="min-w-0 flex-1 rounded border border-[var(--accent)] bg-[var(--surface-base)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] outline-none"
                        />
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => onSelectNote(note.id)}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            startRenameNote(note, 'tree');
                          }}
                          title={`${note.title || 'Untitled'} (click to open, right-click for actions, drag to move)`}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <FileText
                            className={`h-3 w-3 shrink-0 ${
                              isNoteSelected ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'
                            }`}
                          />
                          {note.is_pinned && (
                            <Pin className="h-2.5 w-2.5 shrink-0 text-[var(--accent)]" />
                          )}
                          <span className="truncate">{note.title || 'Untitled'}</span>
                        </button>
                        <button
                          type="button"
                          data-action-menu-trigger="true"
                          title={`Actions for ${note.title || 'Untitled'}`}
                          aria-label={`Actions for ${note.title || 'Untitled'}`}
                          aria-haspopup="menu"
                          aria-expanded={isNoteMenuOpen}
                          onClick={(e) => {
                            e.stopPropagation();
                            const rect = e.currentTarget.getBoundingClientRect();
                            setActionMenu((prev) =>
                              prev?.kind === 'note' &&
                              prev.id === note.id &&
                              prev.source === 'tree'
                                ? null
                                : { kind: 'note', id: note.id, source: 'tree', rect },
                            );
                          }}
                          className={`shrink-0 rounded p-0.5 transition-opacity ${
                            isNoteMenuOpen
                              ? 'bg-[var(--surface-base)] text-[var(--text-primary)] opacity-100'
                              : 'text-[var(--text-muted)] opacity-0 hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus:opacity-100'
                          }`}
                        >
                          <MoreVertical className="h-3 w-3" />
                        </button>
                      </>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>
      );
    });
  };

  const handleAsideDragOver = (e: React.DragEvent) => {
    if (isInternalNoteDrag(e) || isInternalFolderDrag(e)) {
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
    if (isInternalNoteDrag(e) || isInternalFolderDrag(e)) {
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
      <div className="flex items-center justify-between gap-2 px-3 pt-3.5 pb-2">
        <button
          type="button"
          onClick={onOpenHome}
          title="Open Osmium Home"
          aria-label="Open Osmium Home"
          aria-current={homeOpen ? 'page' : undefined}
          className={`flex min-w-0 items-center gap-2.5 rounded-xl px-1.5 py-1 text-left transition-colors ${
            homeOpen
              ? 'bg-[var(--surface-elevated)] ring-1 ring-[var(--accent)]/40'
              : 'hover:bg-[var(--surface-hover)]'
          }`}
        >
          <span
            aria-hidden="true"
            className="relative flex h-8 w-8 shrink-0 flex-col items-center justify-center rounded-lg border border-sky-300/35 bg-gradient-to-br from-slate-700 via-slate-800 to-slate-950 text-slate-50 shadow-2xs"
          >
            <span className="absolute top-[2.5px] left-[4px] font-mono text-[6.5px] leading-none font-semibold text-sky-200/85">
              76
            </span>
            <span className="mt-1 font-display text-[13px] leading-none font-bold tracking-tight">
              Os
            </span>
          </span>
          <div className="min-w-0 leading-tight">
            <div className="font-display text-sm font-bold tracking-tight text-[var(--text-primary)]">
              Osmium
            </div>
            <div className="truncate text-[10px] text-[var(--text-muted)]">
              76 Os · Second Brain
            </div>
          </div>
        </button>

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
        <div className="mt-2 grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={onOpenDailyNote}
            title="Buka atau buat Daily Note hari ini WIB (Alt+D)"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-cyan-500/45 hover:bg-cyan-500/10 hover:text-cyan-600 dark:hover:text-cyan-300"
          >
            <CalendarDays className="h-3.5 w-3.5 text-cyan-500" />
            <span>Daily Note</span>
          </button>
          <button
            type="button"
            onClick={onOpenNeuralMap}
            title="Open Second Brain (Ctrl+Shift+G)"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[#8b5cf6]/45 hover:bg-[#8b5cf6]/10 hover:text-[#7c3aed] dark:hover:text-[#a882ff]"
          >
            <Brain className="h-3.5 w-3.5 text-[#8b5cf6]" />
            <span>Second Brain</span>
          </button>
        </div>
      </div>

      {/* Navigation + Folders + Resizable Divider + Note List */}
      <div
        ref={splitContainerRef}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {/* Top Views & Folders */}
        <div
          style={{ flex: `0 0 ${folderSplitPct}%` }}
          className="min-h-0 overflow-y-auto px-2.5 pb-2"
        >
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
            <div
              onDragOver={(e) => {
                if (!isInternalFolderDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setDragOverTarget({ kind: 'folders_root' });
              }}
              onDragLeave={() =>
                setDragOverTarget((prev) => (prev?.kind === 'folders_root' ? null : prev))
              }
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const draggedFolder = resolveDraggedFolderId(e);
                if (draggedFolder) {
                  onMoveFolder(draggedFolder, null);
                }
                clearDragState();
              }}
              className={`mb-1 flex items-center justify-between rounded-md px-2 py-0.5 transition-colors ${
                dragOverTarget?.kind === 'folders_root'
                  ? 'bg-[var(--accent)]/15 ring-2 ring-[var(--accent)]'
                  : ''
              }`}
            >
              <span className="text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                Folders
                {dragOverTarget?.kind === 'folders_root' && (
                  <span className="ml-1.5 rounded bg-[var(--accent)] px-1 py-0.2 text-[9px] font-semibold text-white">
                    Root
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  cancelCreateFolderRef.current = false;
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
                  aria-label="Folder name"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onBlur={commitFolderCreate}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelCreateFolderRef.current = true;
                      setCreatingFolderParent(undefined);
                      setNewFolderName('');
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

        {/* Draggable Horizontal Resize Handle (mouse & touch) */}
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label="Atur tinggi daftar folder"
          aria-valuemin={MIN_SPLIT_PCT}
          aria-valuemax={MAX_SPLIT_PCT}
          aria-valuenow={Math.round(folderSplitPct)}
          title="Tarik ke atas/bawah untuk mengubah tinggi folder (klik 2x untuk reset)"
          onDoubleClick={() => setFolderSplitPct(DEFAULT_SPLIT_PCT)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setFolderSplitPct((p) => Math.min(MAX_SPLIT_PCT, p + 5));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setFolderSplitPct((p) => Math.max(MIN_SPLIT_PCT, p - 5));
            }
          }}
          onPointerDown={(e) => {
            e.preventDefault();
            resizePointerIdRef.current = e.pointerId;
            setIsResizingSplit(true);
            e.currentTarget.setPointerCapture(e.pointerId);
            updateSplitFromClientY(e.clientY);
          }}
          onPointerMove={(e) => {
            if (resizePointerIdRef.current !== e.pointerId) return;
            updateSplitFromClientY(e.clientY);
          }}
          onPointerUp={(e) => {
            if (resizePointerIdRef.current !== e.pointerId) return;
            resizePointerIdRef.current = null;
            setIsResizingSplit(false);
          }}
          onPointerCancel={(e) => {
            if (resizePointerIdRef.current !== e.pointerId) return;
            resizePointerIdRef.current = null;
            setIsResizingSplit(false);
          }}
          className={`group/resize relative flex h-3.5 shrink-0 touch-none select-none cursor-row-resize items-center justify-center border-y transition-colors ${
            isResizingSplit
              ? 'border-[var(--accent)]/50 bg-[var(--accent)]/12'
              : 'border-[var(--border-subtle)] bg-[var(--surface-sidebar)] hover:bg-[var(--surface-hover)]'
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-1 w-10 rounded-full transition-colors ${
              isResizingSplit
                ? 'bg-[var(--accent)]'
                : 'bg-[var(--text-muted)]/35 group-hover/resize:bg-[var(--text-muted)]/70'
            }`}
          />
        </div>

        {/* Filtered Notes List */}
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-3.5 py-2 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
            <span className="truncate">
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
                <p>
                  {filter.kind === 'trash'
                    ? 'Trash is empty.'
                    : filter.kind === 'pinned'
                      ? 'No pinned notes yet.'
                      : 'No notes here yet.'}
                </p>
                {filter.kind !== 'trash' && (
                  <button
                    type="button"
                    onClick={() =>
                      onCreateNote(filter.kind === 'folder' ? filter.folderId : null)
                    }
                    className="mt-2.5 inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                  >
                    <FilePlus2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>
                      {filter.kind === 'folder' ? 'New note in folder' : 'Create a note'}
                    </span>
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-1">
                {filteredNotes.map((note) => {
                  const isSelected = note.id === activeNoteId;
                  const isTrashed = note.deleted_at !== null;
                  const isRenaming = renamingNoteId === note.id && renamingNoteSource !== 'tree';
                  const isBeingDragged = draggingNoteId === note.id;
                  const noteFolderName =
                    note.folder_id &&
                    (filter.kind !== 'folder' || note.folder_id !== filter.folderId)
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
                      onContextMenu={(e) => {
                        if (isRenaming) return;
                        openContextMenu(e, 'note', note.id, 'list');
                      }}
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
                                setRenamingNoteSource(null);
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
                              startRenameNote(note, 'list');
                            }}
                            title={
                              isTrashed
                                ? note.title || 'Untitled'
                                : `${note.title || 'Untitled'} (right-click for actions, double-click to rename, drag to move)`
                            }
                            className={`min-w-0 flex-1 py-2 pr-1 text-left ${
                              isTrashed ? 'pl-3' : 'pl-1'
                            }`}
                          >
                            <div className="flex items-center gap-1.5">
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
                          <button
                            type="button"
                            data-action-menu-trigger="true"
                            title={`Actions for ${note.title || 'Untitled'}`}
                            aria-label={`Actions for ${note.title || 'Untitled'}`}
                            aria-haspopup="menu"
                            aria-expanded={
                              actionMenu?.kind === 'note' &&
                              actionMenu.id === note.id &&
                              actionMenu.source !== 'tree'
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              const rect = e.currentTarget.getBoundingClientRect();
                              setActionMenu((prev) =>
                                prev?.kind === 'note' &&
                                prev.id === note.id &&
                                prev.source !== 'tree'
                                  ? null
                                  : { kind: 'note', id: note.id, source: 'list', rect },
                              );
                            }}
                            className={`mt-1.5 mr-1 shrink-0 rounded-md p-1 transition-all ${
                              actionMenu?.kind === 'note' &&
                              actionMenu.id === note.id &&
                              actionMenu.source !== 'tree'
                                ? 'bg-[var(--surface-base)] text-[var(--text-primary)] opacity-100'
                                : 'text-[var(--text-muted)] opacity-100 hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)] [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100'
                            }`}
                          >
                            <MoreVertical className="h-3.5 w-3.5" />
                          </button>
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

      {/* Footer: Signed-In User Account & Theme */}
      <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-3 py-2">
        {syncState.status === 'error' && syncState.errorMessage && (
          <p
            role="alert"
            className="mb-1.5 truncate rounded bg-red-500/10 px-2 py-1 text-[10px] font-medium text-red-500"
            title={syncState.errorMessage}
          >
            {syncState.errorMessage}
          </p>
        )}

        {(() => {
          const email = syncState.userEmail?.trim() || '';
          const displayName = email ? email.split('@')[0] : 'Personal Account';
          const initial = email ? email[0].toUpperCase() : '';
          const dotColor =
            syncState.status === 'error'
              ? 'bg-red-500'
              : syncState.status === 'offline' ||
                  syncState.status === 'session_expired' ||
                  syncState.status === 'conflict'
                ? 'bg-amber-500'
                : syncState.status === 'syncing' || syncState.pendingCount > 0
                  ? 'bg-[var(--accent)] animate-pulse'
                  : 'bg-emerald-500';
          const syncTooltip =
            syncState.status === 'error' && syncState.errorMessage
              ? `Sync error: ${syncState.errorMessage} (klik untuk coba lagi)`
              : syncState.status === 'offline'
                ? `Offline (${syncState.pendingCount} tertunda)`
                : syncState.status === 'syncing' || syncState.pendingCount > 0
                  ? 'Menyinkronkan ke Cloudflare D1…'
                  : `${email || 'Akun aktif'} · Terhubung (klik untuk sinkronisasi manual)`;

          return (
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={onManualSync}
                title={syncTooltip}
                aria-label={syncTooltip}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-[var(--surface-hover)]"
              >
                <span className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--accent)]/15 text-xs font-semibold text-[var(--accent)]">
                  {initial || <User className="h-3.5 w-3.5" />}
                  <span
                    aria-hidden="true"
                    className={`absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--surface-sidebar)] ${dotColor}`}
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-semibold text-[var(--text-primary)]">
                    {displayName}
                  </span>
                  {email && (
                    <span className="block truncate text-[10px] text-[var(--text-muted)]">
                      {email}
                    </span>
                  )}
                </span>
              </button>

              <button
                type="button"
                onClick={() => onChangeTheme(nextTheme)}
                title={`Theme: ${theme} (click to switch to ${nextTheme})`}
                aria-label={`Switch theme (current: ${theme})`}
                className="shrink-0 rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                {theme === 'system' ? (
                  <Monitor className="h-3.5 w-3.5" />
                ) : theme === 'light' ? (
                  <Sun className="h-3.5 w-3.5" />
                ) : (
                  <Moon className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          );
        })()}
      </div>

      {/* Floating Context / Three-Dot Action Menu (fixed to avoid overflow clipping on scrollable lists) */}
      {actionMenu && (() => {
        const menuWidth = 192;
        const estimatedHeight = actionMenu.kind === 'folder' ? 168 : 220;
        const posStyle: React.CSSProperties = actionMenu.point
          ? (() => {
              const left = Math.max(
                8,
                Math.min(actionMenu.point.x, window.innerWidth - menuWidth - 8),
              );
              const openUpward =
                actionMenu.point.y + estimatedHeight + 12 > window.innerHeight &&
                actionMenu.point.y > estimatedHeight + 12;
              return openUpward
                ? { left, bottom: window.innerHeight - actionMenu.point.y + 4, width: menuWidth }
                : { left, top: Math.max(8, actionMenu.point.y + 4), width: menuWidth };
            })()
          : (() => {
              const rect = actionMenu.rect!;
              const left = Math.max(
                8,
                Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8),
              );
              const openUpward =
                rect.bottom + estimatedHeight + 12 > window.innerHeight &&
                rect.top > estimatedHeight + 12;
              return openUpward
                ? { left, bottom: window.innerHeight - rect.top + 4, width: menuWidth }
                : { left, top: rect.bottom + 4, width: menuWidth };
            })();

        if (actionMenu.kind === 'folder') {
          const folder = activeFolders.find((f) => f.id === actionMenu.id);
          if (!folder) return null;
          return (
            <div
              ref={actionMenuRef}
              role="menu"
              aria-label={`Folder menu for ${folder.name}`}
              style={posStyle}
              className="fixed z-50 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-1 shadow-xl"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setActionMenu(null);
                  setExpandedFolders((prev) => ({ ...prev, [folder.id]: true }));
                  onCreateNote(folder.id);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <FilePlus2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>New Note</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setActionMenu(null);
                  startRenameFolder(folder);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <Pencil className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>Rename</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setActionMenu(null);
                  cancelCreateFolderRef.current = false;
                  setExpandedFolders((prev) => ({ ...prev, [folder.id]: true }));
                  setCreatingFolderParent(folder.id);
                  setNewFolderName('');
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <FolderPlus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>New Subfolder</span>
              </button>
              <div className="my-1 border-t border-[var(--border-subtle)]" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setActionMenu(null);
                  onDeleteFolder(folder.id);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-red-500 hover:bg-red-500/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete Folder</span>
              </button>
            </div>
          );
        }

        const note = notes.find((n) => n.id === actionMenu.id);
        if (!note) return null;
        const isTrashed = note.deleted_at !== null;
        const renameSource = actionMenu.source ?? 'list';
        return (
          <div
            ref={actionMenuRef}
            role="menu"
            aria-label={`Note menu for ${note.title || 'Untitled'}`}
            style={posStyle}
            className="fixed z-50 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-1 shadow-xl"
          >
            {isTrashed ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActionMenu(null);
                    onRestoreNote(note.id);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Restore</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActionMenu(null);
                    onDeleteNote(note.id, true);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-red-500 hover:bg-red-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete Permanently</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActionMenu(null);
                    startRenameNote(note, renameSource);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                >
                  <Pencil className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>Rename</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActionMenu(null);
                    onTogglePin(note.id);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                >
                  <Pin className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{note.is_pinned ? 'Unpin' : 'Pin Note'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActionMenu(null);
                    onDuplicateNote(note.id);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                >
                  <Copy className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>Duplicate</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActionMenu(null);
                    onExportNote(note);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                >
                  <Download className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>Export .md</span>
                </button>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActionMenu(null);
                    onDeleteNote(note.id, false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-red-500 hover:bg-red-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Move to Trash</span>
                </button>
              </>
            )}
          </div>
        );
      })()}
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
