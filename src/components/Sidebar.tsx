import { useMemo, useState } from 'react';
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
  Loader2,
  Monitor,
  Moon,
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

export type SidebarFilter =
  | { kind: 'all' }
  | { kind: 'pinned' }
  | { kind: 'trash' }
  | { kind: 'folder'; folderId: string }
  | { kind: 'tag'; tag: string };

export type ThemePreference = 'system' | 'light' | 'dark';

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
  onDeleteFolder: (folderId: string) => void;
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
  onDeleteFolder,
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
  const [isDragOver, setIsDragOver] = useState(false);

  const activeFolders = useMemo(
    () =>
      folders
        .filter((f) => f.deleted_at === null)
        .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [folders],
  );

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

  const renderFolderTree = (parentId: string | null, depth = 0) => {
    const children = activeFolders.filter((f) => f.parent_id === parentId);
    if (children.length === 0) return null;

    return children.map((folder) => {
      const subFolders = activeFolders.filter((f) => f.parent_id === folder.id);
      const isExpanded = expandedFolders[folder.id] ?? true;
      const isSelected = filter.kind === 'folder' && filter.folderId === folder.id;
      const noteCount = activeNotes.filter((n) => n.folder_id === folder.id).length;

      return (
        <div key={folder.id}>
          <div
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className={`group flex items-center gap-1 rounded-lg py-1.5 pr-1.5 text-xs transition-colors ${
              isSelected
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

            <button
              type="button"
              onClick={() => onChangeFilter({ kind: 'folder', folderId: folder.id })}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {isSelected ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
              <span className="truncate">{folder.name}</span>
              {noteCount > 0 && (
                <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
                  {noteCount}
                </span>
              )}
            </button>

            <div className="hidden items-center gap-0.5 group-hover:flex">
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

  const handleDragOver = (e: React.DragEvent) => {
    if (Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      setIsDragOver(true);
    }
  };

  const handleDragLeave = () => {
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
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
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      aria-label="Workspace sidebar"
      className={`relative flex h-full w-72 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--surface-sidebar)] select-none ${
        isDragOver ? 'ring-2 ring-inset ring-[var(--accent)]' : ''
      }`}
    >
      {isDragOver && (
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
        <div className="max-h-[42%] overflow-y-auto px-2.5 pb-2">
          <div className="space-y-0.5">
            <NavItem
              active={filter.kind === 'all'}
              onClick={() => onChangeFilter({ kind: 'all' })}
              icon={<FileText className="h-3.5 w-3.5" />}
              label="All Notes"
              count={activeNotes.length}
            />
            <NavItem
              active={filter.kind === 'pinned'}
              onClick={() => onChangeFilter({ kind: 'pinned' })}
              icon={<Pin className="h-3.5 w-3.5" />}
              label="Pinned"
              count={activeNotes.filter((n) => n.is_pinned).length}
            />
            <NavItem
              active={filter.kind === 'trash'}
              onClick={() => onChangeFilter({ kind: 'trash' })}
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
                  placeholder="Folder name…"
                  className="w-full rounded-md border border-[var(--accent)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none"
                />
              </form>
            )}

            <div className="space-y-0.5">{renderFolderTree(null, 0)}</div>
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
                  return (
                    <div
                      key={note.id}
                      className={`group relative rounded-xl transition-colors ${
                        isSelected
                          ? 'bg-[var(--surface-active)]'
                          : 'hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectNote(note.id)}
                        className="w-full px-3 py-2 text-left"
                      >
                        <div className="flex items-center gap-1.5 pr-10">
                          {note.is_pinned && !isTrashed && (
                            <Pin className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                          )}
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {note.title || 'Untitled'}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                          <span>{formatRelativeTime(note.updated_at)}</span>
                          {note.tags.length > 0 && (
                            <span className="truncate opacity-80">#{note.tags[0]}</span>
                          )}
                        </div>
                      </button>

                      <div className="absolute top-2 right-1.5 hidden items-center gap-0.5 group-hover:flex">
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
            title="Sync now with Cloudflare D1"
            className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {syncState.status === 'syncing' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            ) : syncState.status === 'offline' ? (
              <CloudOff className="h-3.5 w-3.5 text-amber-500" />
            ) : syncState.status === 'session_expired' || syncState.status === 'conflict' ? (
              <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
            ) : (
              <Cloud className="h-3.5 w-3.5 text-emerald-500" />
            )}
            <span className="truncate font-medium">
              {syncState.status === 'syncing'
                ? 'Syncing…'
                : syncState.status === 'offline'
                  ? `Offline (${syncState.pendingCount} queued)`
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
  onClick,
  icon,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  count: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors ${
        active
          ? 'bg-[var(--surface-active)] font-semibold text-[var(--text-primary)]'
          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
      }`}
    >
      <span className={active ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'}>{icon}</span>
      <span className="flex-1 text-left">{label}</span>
      {count > 0 && <span className="font-mono text-[10px] text-[var(--text-muted)]">{count}</span>}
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
