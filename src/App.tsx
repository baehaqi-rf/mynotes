import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  AlertTriangle,
  Brain,
  Download,
  FilePlus2,
  Folder as FolderIcon,
  History,
  Home,
  PanelLeft,
  Pin,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type {
  KnowledgeGraphResponse,
  NoteLinksResponse,
  NoteRevisionRecord,
} from '@shared/types';
import {
  extractFrontmatterTags,
  getFrontmatterProperty,
  joinFrontmatter,
  splitFrontmatter,
} from '@shared/frontmatter';
import {
  buildDailyNoteTemplate,
  DAILY_NOTES_FOLDER_NAME,
  formatWibDate,
  formatWibTime,
  insertIntoDailyNoteSection,
  linkFirstUnlinkedMentionOutsideCode,
  PARA_FOLDER_NAMES,
  resolveWikiLinkTarget,
} from '@shared/wikilinks';
import { db, type LocalFolder, type LocalNote } from '@/db/dexie';
import { apiClient } from '@/sync/apiClient';
import { syncEngine, type SyncStateSnapshot } from '@/sync/syncEngine';
import { NoteEditor } from '@/editor/NoteEditor';
import { OsmiumHomeHub } from '@/components/OsmiumHomeHub';
import { Sidebar, type SidebarFilter, type ThemePreference } from '@/components/Sidebar';
import {
  buildFolderSelectOptions,
  getDescendantFolderIds,
  wouldCreateFolderCycle,
} from '@/utils/folderTree';
import { buildHybridKnowledgeGraph, buildLocalFolderPathMap } from '@/utils/localGraph';

const RightInspectorPanel = lazy(() =>
  import('@/components/RightInspectorPanel').then((m) => ({ default: m.RightInspectorPanel })),
);
const FullNeuralMapModal = lazy(() =>
  import('@/components/FullNeuralMapModal').then((m) => ({ default: m.FullNeuralMapModal })),
);
const CommandPaletteModal = lazy(() =>
  import('@/components/CommandPaletteModal').then((m) => ({ default: m.CommandPaletteModal })),
);
const RevisionHistoryModal = lazy(() =>
  import('@/components/RevisionHistoryModal').then((m) => ({ default: m.RevisionHistoryModal })),
);
const ConflictModal = lazy(() =>
  import('@/components/ConflictModal').then((m) => ({ default: m.ConflictModal })),
);
const LockWipeModal = lazy(() =>
  import('@/components/LockWipeModal').then((m) => ({ default: m.LockWipeModal })),
);

const THEME_STORAGE_KEY = 'mynotes-theme-pref';
const LAST_VIEW_STORAGE_KEY = 'osmium-last-view';
const EMPTY_FOLDERS: LocalFolder[] = [];
const EMPTY_NOTES: LocalNote[] = [];

function readLastView(): string | null {
  try {
    return localStorage.getItem(LAST_VIEW_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function App() {
  const rawFolders = useLiveQuery(() => db.folders.toArray());
  const rawNotes = useLiveQuery(() => db.notes.toArray());
  const isNotesQueryReady = rawNotes !== undefined;
  const folders = rawFolders ?? EMPTY_FOLDERS;
  const notes = rawNotes ?? EMPTY_NOTES;

  const [syncState, setSyncState] = useState<SyncStateSnapshot>(() => syncEngine.getSnapshot());
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  );
  const [inspectorOpen, setInspectorOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1280 : false,
  );
  const [neuralMapOpen, setNeuralMapOpen] = useState(false);
  const [neuralMapMounted, setNeuralMapMounted] = useState(false);
  const [serverGraph, setServerGraph] = useState<KnowledgeGraphResponse | null>(null);
  const [noteLinks, setNoteLinks] = useState<NoteLinksResponse | null>(null);
  const [noteLinksStatus, setNoteLinksStatus] = useState<'loading' | 'ready' | 'offline' | 'error'>(
    'ready',
  );
  const scrollToHeadingRef = useRef<((headingIndex: number) => void) | null>(null);
  const dailyNoteOpeningRef = useRef(false);
  const paraScaffoldingRef = useRef(false);
  const noteLinksReqSeqRef = useRef(0);
  const noteLinksAbortRef = useRef<AbortController | null>(null);
  const lastGraphSyncAtRef = useRef<number | null>(null);
  const wasOfflineRef = useRef(syncState.status === 'offline');
  const [filter, setFilter] = useState<SidebarFilter>({ kind: 'all' });
  const [activeNoteId, setActiveNoteId] = useState<string | null>(() => {
    const saved = readLastView();
    return saved && saved !== 'home' ? saved : null;
  });
  const [optimisticNote, setOptimisticNote] = useState<LocalNote | null>(null);
  const [homeOpen, setHomeOpen] = useState<boolean>(() => readLastView() === 'home');
  const [contentLoadFailedId, setContentLoadFailedId] = useState<string | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteMounted, setCommandPaletteMounted] = useState(false);
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [revisionsMounted, setRevisionsMounted] = useState(false);
  const [lockWipeOpen, setLockWipeOpen] = useState(false);
  const [lockWipeMounted, setLockWipeMounted] = useState(false);
  const [conflictMounted, setConflictMounted] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  useEffect(() => {
    if (neuralMapOpen) setNeuralMapMounted(true);
  }, [neuralMapOpen]);
  useEffect(() => {
    if (commandPaletteOpen) setCommandPaletteMounted(true);
  }, [commandPaletteOpen]);
  useEffect(() => {
    if (revisionsOpen) setRevisionsMounted(true);
  }, [revisionsOpen]);
  useEffect(() => {
    if (lockWipeOpen) setLockWipeMounted(true);
  }, [lockWipeOpen]);
  useEffect(() => {
    if (syncState.conflict) setConflictMounted(true);
  }, [syncState.conflict]);
  const [theme, setTheme] = useState<ThemePreference>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // Ignore storage access error
    }
    return 'system';
  });

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
  }, []);

  useEffect(() => {
    if (!toastMessage) return;
    const t = setTimeout(() => setToastMessage(null), 2600);
    return () => clearTimeout(t);
  }, [toastMessage]);

  // Apply color-scheme preference cleanly on :root
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', theme);
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore
    }
  }, [theme]);

  // Start Sync Engine on mount
  useEffect(() => {
    const unsub = syncEngine.subscribe(setSyncState);
    void syncEngine.start();
    return () => {
      unsub();
      noteLinksAbortRef.current?.abort();
      syncEngine.stop();
    };
  }, []);

  const hasActiveNotes = useMemo(() => notes.some((n) => n.deleted_at === null), [notes]);
  const activeNote =
    notes.find((n) => n.id === activeNoteId) ??
    (optimisticNote && optimisticNote.id === activeNoteId ? optimisticNote : null);
  const isResolvingWorkspace =
    !isNotesQueryReady ||
    (!hasActiveNotes && !syncState.hydrated && syncState.status !== 'session_expired') ||
    (!activeNote && hasActiveNotes);

  // Remember whether the user was on Osmium Home or a specific note across refreshes
  useEffect(() => {
    try {
      if (homeOpen) {
        localStorage.setItem(LAST_VIEW_STORAGE_KEY, 'home');
      } else if (activeNoteId) {
        localStorage.setItem(LAST_VIEW_STORAGE_KEY, activeNoteId);
      }
    } catch {
      // Ignore storage access errors
    }
  }, [homeOpen, activeNoteId]);

  // Clear optimistic fallback once Dexie useLiveQuery emits the persisted note
  useEffect(() => {
    if (optimisticNote && notes.some((n) => n.id === optimisticNote.id)) {
      setOptimisticNote(null);
    }
  }, [notes, optimisticNote]);

  // Auto-select most recent active note once hydrated (never override Home or a newly created optimistic note)
  useEffect(() => {
    if (
      activeNoteId &&
      (notes.some((n) => n.id === activeNoteId) || optimisticNote?.id === activeNoteId)
    ) {
      return;
    }
    if (homeOpen || !isNotesQueryReady) return;
    const firstActive = notes
      .filter((n) => n.deleted_at === null)
      .sort((a, b) => (a.is_pinned === b.is_pinned ? b.updated_at - a.updated_at : a.is_pinned ? -1 : 1))[0];
    if (firstActive) {
      setActiveNoteId(firstActive.id);
    }
  }, [notes, activeNoteId, homeOpen, isNotesQueryReady, optimisticNote?.id]);

  const loadActiveNoteContent = useCallback(async (noteId: string) => {
    setContentLoadFailedId((prev) => (prev === noteId ? null : prev));
    const loaded = await syncEngine.ensureNoteContentLoaded(noteId);
    if (!loaded || !loaded.is_content_loaded) {
      setContentLoadFailedId(noteId);
    }
  }, []);

  // Lazy-load content when opening a note whose body isn't cached yet (and retry when back online)
  useEffect(() => {
    if (!activeNoteId) return;
    const target = notes.find((n) => n.id === activeNoteId);
    if (!target) return;
    if (target.is_content_loaded) {
      wasOfflineRef.current = syncState.status === 'offline';
      setContentLoadFailedId((prev) => (prev === activeNoteId ? null : prev));
      return;
    }
    if (syncState.status === 'offline') {
      wasOfflineRef.current = true;
      setContentLoadFailedId(activeNoteId);
      return;
    }
    const cameBackOnline = wasOfflineRef.current;
    wasOfflineRef.current = false;
    if (!cameBackOnline && contentLoadFailedId === activeNoteId) {
      return;
    }
    void loadActiveNoteContent(activeNoteId);
  }, [activeNoteId, notes, syncState.status, contentLoadFailedId, loadActiveNoteContent]);

  const handleOpenHome = useCallback(() => {
    setHomeOpen(true);
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      setSidebarOpen(false);
    }
  }, []);

  const openCreatedNote = useCallback((note: LocalNote) => {
    setOptimisticNote(note);
    setHomeOpen(false);
    setActiveNoteId(note.id);
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      setSidebarOpen(false);
    }
  }, []);

  // Flush pending edits cleanly before switching away from a note
  const handleSelectNote = useCallback(
    (noteId: string) => {
      setHomeOpen(false);
      setOptimisticNote((prev) => (prev && prev.id !== noteId ? null : prev));
      if (noteId !== activeNoteId) {
        void syncEngine.flushOutbox();
        syncEngine.pullIfStale();
        setActiveNoteId(noteId);
      }
      if (typeof window !== 'undefined' && window.innerWidth < 768) {
        setSidebarOpen(false);
      }
    },
    [activeNoteId],
  );

  // When selecting a folder/tag/pinned/trash filter, auto-select the most recent note in that view
  // if the currently open note does not belong to it, so the user immediately sees the folder's contents.
  const handleChangeFilter = useCallback(
    (nextFilter: SidebarFilter) => {
      setFilter(nextFilter);
      setHomeOpen(false);
      const sortNotes = (list: LocalNote[]) =>
        [...list].sort((a, b) =>
          a.is_pinned !== b.is_pinned ? (a.is_pinned ? -1 : 1) : b.updated_at - a.updated_at,
        );

      let candidates: LocalNote[] = [];
      if (nextFilter.kind === 'folder') {
        const subtreeIds = getDescendantFolderIds(folders, nextFilter.folderId);
        candidates = sortNotes(
          notes.filter(
            (n) => n.deleted_at === null && n.folder_id !== null && subtreeIds.has(n.folder_id),
          ),
        );
      } else if (nextFilter.kind === 'pinned') {
        candidates = sortNotes(notes.filter((n) => n.deleted_at === null && n.is_pinned));
      } else if (nextFilter.kind === 'tag') {
        candidates = sortNotes(
          notes.filter(
            (n) =>
              n.deleted_at === null &&
              n.tags.some((t) => t.toLowerCase() === nextFilter.tag.toLowerCase()),
          ),
        );
      } else if (nextFilter.kind === 'trash') {
        candidates = [...notes.filter((n) => n.deleted_at !== null)].sort(
          (a, b) => b.updated_at - a.updated_at,
        );
      } else {
        candidates = sortNotes(notes.filter((n) => n.deleted_at === null));
      }

      if (candidates.length > 0 && !candidates.some((n) => n.id === activeNoteId)) {
        void syncEngine.flushOutbox();
        setOptimisticNote(null);
        setActiveNoteId(candidates[0].id);
      }
    },
    [activeNoteId, folders, notes],
  );

  const handleCreateNote = useCallback(
    async (folderId?: string | null) => {
      const now = Date.now();
      const id = crypto.randomUUID();
      const resolvedFolderId =
        folderId !== undefined ? folderId : filter.kind === 'folder' ? filter.folderId : null;
      const newNote: LocalNote = {
        id,
        folder_id: resolvedFolderId,
        title: 'Untitled',
        content_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }),
        content_md: '',
        tags: filter.kind === 'tag' ? [filter.tag] : [],
        is_pinned: filter.kind === 'pinned',
        version: 1,
        sync_seq: 0,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        is_content_loaded: true,
      };
      await syncEngine.saveNoteLocal(newNote, 'create');
      if (filter.kind === 'trash') {
        setFilter({ kind: 'all' });
      }
      openCreatedNote(newNote);
    },
    [filter, openCreatedNote],
  );

  const handleImportMarkdownFiles = useCallback(
    async (files: File[], targetFolderId?: string | null) => {
      let lastImportedNote: LocalNote | null = null;
      for (const file of files) {
        const rawText = await file.text();
        const { rawBlock, body, properties } = splitFrontmatter(rawText);
        const fmTitle =
          getFrontmatterProperty(properties, 'title')?.value.trim() ||
          getFrontmatterProperty(properties, 'name')?.value.trim();
        const fmTags = extractFrontmatterTags(properties);
        const headingMatch = body.match(/^#\s+(.+)$/m);
        const derivedTitle =
          fmTitle || headingMatch?.[1]?.trim() || file.name.replace(/\.(md|markdown)$/i, '');

        const now = Date.now();
        const id = crypto.randomUUID();
        const note: LocalNote = {
          id,
          folder_id:
            targetFolderId !== undefined
              ? targetFolderId
              : filter.kind === 'folder'
                ? filter.folderId
                : null,
          title: derivedTitle || 'Imported Note',
          content_json: '{}', // Parsed seamlessly into Tiptap on mount
          content_md: rawBlock ? joinFrontmatter(rawBlock, body.trim()) : body.trim(),
          tags: fmTags,
          is_pinned: false,
          version: 1,
          sync_seq: 0,
          created_at: now,
          updated_at: now,
          deleted_at: null,
          is_content_loaded: true,
        };
        await syncEngine.saveNoteLocal(note, 'create');
        lastImportedNote = note;
      }

      if (lastImportedNote) {
        openCreatedNote(lastImportedNote);
        showToast(`Imported ${files.length} Markdown file(s)`);
      }
    },
    [filter, openCreatedNote, showToast],
  );

  const handleCreateFolder = useCallback(
    async (name: string, parentId: string | null) => {
      const now = Date.now();
      const folder: LocalFolder = {
        id: crypto.randomUUID(),
        name,
        parent_id: parentId,
        sort_order: folders.length,
        sync_seq: 0,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
      await syncEngine.saveFolderLocal(folder, 'create');
      setFilter({ kind: 'folder', folderId: folder.id });
      showToast(`Created folder "${name}"`);
    },
    [folders.length, showToast],
  );

  const handleRenameFolder = useCallback(
    async (folderId: string, name: string) => {
      const current = await db.folders.get(folderId);
      if (!current) return;
      const trimmed = name.trim().slice(0, 120);
      if (!trimmed || trimmed === current.name) return;
      await syncEngine.saveFolderLocal(
        { ...current, name: trimmed, updated_at: Date.now() },
        'update',
      );
      showToast(`Renamed folder to "${trimmed}"`);
    },
    [showToast],
  );

  const handleMoveFolder = useCallback(
    async (folderId: string, targetParentId: string | null) => {
      const current = await db.folders.get(folderId);
      if (!current || current.parent_id === targetParentId) return;
      const allFolders = await db.folders.toArray();
      if (wouldCreateFolderCycle(allFolders, folderId, targetParentId)) {
        showToast('Cannot move a folder inside itself');
        return;
      }
      await syncEngine.saveFolderLocal(
        { ...current, parent_id: targetParentId, updated_at: Date.now() },
        'update',
      );
      if (targetParentId) {
        const parent = allFolders.find((f) => f.id === targetParentId);
        showToast(`Moved folder "${current.name}" into "${parent?.name ?? 'folder'}"`);
      } else {
        showToast(`Moved folder "${current.name}" to root`);
      }
    },
    [showToast],
  );

  const handleDeleteFolder = useCallback(
    async (folderId: string) => {
      await syncEngine.deleteFolderLocal(folderId);
      if (filter.kind === 'folder' && filter.folderId === folderId) {
        setFilter({ kind: 'all' });
      }
      showToast('Folder moved to trash');
    },
    [filter, showToast],
  );

  const handleNoteChange = useCallback(
    async (
      noteId: string,
      patch: {
        title?: string;
        content_json?: string;
        content_md?: string;
        tags?: string[];
        folder_id?: string | null;
        is_pinned?: boolean;
      },
    ) => {
      await syncEngine.patchNoteLocal(noteId, patch);
    },
    [],
  );

  const handleRenameNote = useCallback(
    async (noteId: string, title: string) => {
      const current = await db.notes.get(noteId);
      if (!current) return;
      const trimmed = title.trim().slice(0, 300);
      if (!trimmed || trimmed === current.title) return;
      await syncEngine.patchNoteLocal(noteId, { title: trimmed });
      showToast(`Renamed to "${trimmed}"`);
    },
    [showToast],
  );

  const handleMoveNoteToFolder = useCallback(
    async (noteId: string, folderId: string | null) => {
      const current = await db.notes.get(noteId);
      if (!current) return;
      if (current.folder_id === folderId) return;

      await syncEngine.patchNoteLocal(noteId, { folder_id: folderId });
      if (folderId) {
        const folder = await db.folders.get(folderId);
        showToast(`Moved "${current.title || 'Untitled'}" to "${folder?.name ?? 'folder'}"`);
      } else {
        showToast(`Removed "${current.title || 'Untitled'}" from folder`);
      }
    },
    [showToast],
  );

  const handleDeleteNote = useCallback(
    async (noteId: string, hard = false) => {
      await syncEngine.deleteNoteLocal(noteId, hard);
      setOptimisticNote((prev) => (prev?.id === noteId ? null : prev));
      if (activeNoteId === noteId) {
        setActiveNoteId(null);
      }
      showToast(hard ? 'Note permanently deleted' : 'Note moved to Trash');
    },
    [activeNoteId, showToast],
  );

  const handleRestoreNote = useCallback(
    async (noteId: string) => {
      await syncEngine.restoreNoteLocal(noteId);
      showToast('Note restored from Trash');
    },
    [showToast],
  );

  const handleTogglePin = useCallback(
    async (noteId: string) => {
      const target = await db.notes.get(noteId);
      if (!target) return;
      await syncEngine.patchNoteLocal(noteId, { is_pinned: !target.is_pinned });
    },
    [],
  );

  const handleRestoreRevision = useCallback(
    async (rev: NoteRevisionRecord) => {
      if (!activeNote) return;
      await syncEngine.patchNoteLocal(activeNote.id, {
        title: rev.title,
        content_json: rev.content_json || '{}',
        content_md: rev.content_md,
      });
      void syncEngine.flushOutbox();
      showToast(`Restored snapshot v${rev.version}`);
    },
    [activeNote, showToast],
  );

  const handleExportZip = useCallback(async () => {
    try {
      showToast('Exporting workspace archive…');
      const { exportWorkspaceAsZip } = await import('@/utils/exportZip');
      const { count, unloadedOfflineCount } = await exportWorkspaceAsZip();
      if (unloadedOfflineCount > 0) {
        showToast(
          `Exported ${count} note(s) offline (${unloadedOfflineCount} uncached note(s) had empty bodies)`,
        );
      } else {
        showToast(`Exported ${count} note(s) to .zip backup`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Export failed');
    }
  }, [showToast]);

  const handleDuplicateNote = useCallback(
    async (noteId: string) => {
      const source =
        (await syncEngine.ensureNoteContentLoaded(noteId)) ?? (await db.notes.get(noteId));
      if (!source) {
        showToast('Note not found');
        return;
      }
      if (!source.is_content_loaded) {
        showToast('Cannot duplicate uncached note while offline');
        return;
      }
      const now = Date.now();
      const id = crypto.randomUUID();
      const baseTitle = (source.title || 'Untitled').trim();
      const copyTitle = `${baseTitle.slice(0, 293)} (Copy)`;
      const copy: LocalNote = {
        id,
        folder_id: source.folder_id,
        title: copyTitle,
        content_json: source.content_json,
        content_md: source.content_md,
        tags: [...source.tags],
        is_pinned: false,
        version: 1,
        sync_seq: 0,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        is_content_loaded: true,
      };
      await syncEngine.saveNoteLocal(copy, 'create');
      openCreatedNote(copy);
      showToast(`Duplicated "${baseTitle}"`);
    },
    [openCreatedNote, showToast],
  );

  const handleExportSingleMarkdown = useCallback(
    async (note: LocalNote) => {
      const target = note.is_content_loaded
        ? note
        : (await syncEngine.ensureNoteContentLoaded(note.id)) ?? note;
      if (!target.is_content_loaded) {
        showToast('Note content is not cached offline yet');
        return;
      }
      const { exportNoteAsMarkdown } = await import('@/utils/exportZip');
      exportNoteAsMarkdown(target);
      showToast('Exported note as .md');
    },
    [showToast],
  );

  const folderPaths = useMemo(() => buildLocalFolderPathMap(folders), [folders]);

  const hybridGraph = useMemo(
    () => buildHybridKnowledgeGraph(notes, folderPaths, serverGraph),
    [notes, folderPaths, serverGraph],
  );

  const activeNoteLinkCount = useMemo(() => {
    if (!activeNoteId) return 0;
    const node = hybridGraph.nodes.find((n) => n.id === activeNoteId);
    return node?.link_count ?? 0;
  }, [activeNoteId, hybridGraph.nodes]);

  // Refresh server-indexed knowledge graph so lazy-loaded notes have full edges on fresh devices
  const refreshServerGraph = useCallback(async () => {
    if (!navigator.onLine || syncState.status === 'session_expired') return;
    try {
      const g = await apiClient.getKnowledgeGraph();
      setServerGraph(g);
    } catch {
      // Hybrid local graph still works offline seamlessly
    }
  }, [syncState.status]);

  useEffect(() => {
    if (!syncState.hydrated || syncState.status !== 'idle') return;
    const changeStamp = syncState.lastDataChangedAt ?? 0;
    if (lastGraphSyncAtRef.current === changeStamp) {
      return;
    }
    lastGraphSyncAtRef.current = changeStamp;
    void refreshServerGraph();
  }, [syncState.hydrated, syncState.status, syncState.lastDataChangedAt, refreshServerGraph]);

  // Clear stale note links immediately when switching notes
  useEffect(() => {
    noteLinksAbortRef.current?.abort();
    noteLinksReqSeqRef.current += 1;
    setNoteLinks((prev) => (prev?.note_id === activeNoteId ? prev : null));
    const currentStatus = syncEngine.getSnapshot().status;
    if (!activeNoteId) {
      setNoteLinksStatus('ready');
    } else if (
      !navigator.onLine ||
      currentStatus === 'offline' ||
      currentStatus === 'session_expired'
    ) {
      setNoteLinksStatus('offline');
    } else {
      setNoteLinksStatus('loading');
    }
  }, [activeNoteId]);

  const noteLinksRef = useRef(noteLinks);
  useEffect(() => {
    noteLinksRef.current = noteLinks;
  }, [noteLinks]);

  // Fetch backlinks + unlinked mentions for the active note when inspector is open
  const refreshActiveNoteLinks = useCallback(async () => {
    noteLinksAbortRef.current?.abort();
    const reqId = ++noteLinksReqSeqRef.current;

    if (!activeNoteId) {
      setNoteLinks(null);
      setNoteLinksStatus('ready');
      return;
    }

    if (
      !navigator.onLine ||
      syncState.status === 'offline' ||
      syncState.status === 'session_expired'
    ) {
      setNoteLinks(null);
      setNoteLinksStatus('offline');
      return;
    }

    const controller = new AbortController();
    noteLinksAbortRef.current = controller;
    // Avoid flashing loading skeleton during background refreshes when data for this note is already shown
    if (noteLinksRef.current?.note_id !== activeNoteId) {
      setNoteLinksStatus('loading');
    }

    try {
      const report = await apiClient.getNoteLinks(activeNoteId, controller.signal);
      if (reqId !== noteLinksReqSeqRef.current || controller.signal.aborted) return;
      setNoteLinks(report);
      setNoteLinksStatus('ready');
    } catch {
      if (reqId !== noteLinksReqSeqRef.current || controller.signal.aborted) return;
      setNoteLinks(null);
      setNoteLinksStatus(!navigator.onLine ? 'offline' : 'error');
    }
  }, [activeNoteId, syncState.status]);

  useEffect(() => {
    if (inspectorOpen && activeNoteId) {
      void refreshActiveNoteLinks();
    }
  }, [inspectorOpen, activeNoteId, syncState.lastDataChangedAt, refreshActiveNoteLinks]);

  const handleCreateNoteWithTitle = useCallback(
    async (rawTitle: string, targetFolderId?: string | null) => {
      const cleanTitle = rawTitle.trim().slice(0, 300) || 'Untitled';
      const now = Date.now();
      const id = crypto.randomUUID();
      const resolvedFolderId =
        targetFolderId !== undefined ? targetFolderId : activeNote?.folder_id ?? null;
      const newNote: LocalNote = {
        id,
        folder_id: resolvedFolderId,
        title: cleanTitle,
        content_json: JSON.stringify({
          type: 'doc',
          content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: cleanTitle }] }, { type: 'paragraph' }],
        }),
        content_md: `# ${cleanTitle}\n\n`,
        tags: [],
        is_pinned: false,
        version: 1,
        sync_seq: 0,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        is_content_loaded: true,
      };
      await syncEngine.saveNoteLocal(newNote, 'create');
      if (filter.kind === 'trash') {
        setFilter({ kind: 'all' });
      }
      openCreatedNote(newNote);
      showToast(`Catatan baru dibuat: ${cleanTitle}`);
      return id;
    },
    [activeNote?.folder_id, filter.kind, openCreatedNote, showToast],
  );

  const handleOpenWikiLink = useCallback(
    async (target: string, noteId: string | null) => {
      const activeList = notes.filter((n) => n.deleted_at === null);
      if (noteId) {
        const direct = activeList.find((n) => n.id === noteId);
        if (direct) {
          handleSelectNote(direct.id);
          return;
        }
      }

      const candidates = activeList.map((n) => ({
        id: n.id,
        title: n.title,
        folder_id: n.folder_id,
        folder_path: n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '',
      }));
      const matched = resolveWikiLinkTarget(target, candidates, activeNote?.folder_id ?? null);
      if (matched) {
        handleSelectNote(matched.id);
        return;
      }

      // Unresolved ghost link -> create note automatically
      const cleanName = target.includes('/') ? target.split('/').pop()?.trim() || target : target;
      await handleCreateNoteWithTitle(cleanName);
    },
    [activeNote?.folder_id, folderPaths, handleCreateNoteWithTitle, handleSelectNote, notes],
  );

  const handleLinkUnlinkedMention = useCallback(
    async (sourceNoteId: string, targetTitle: string) => {
      const trimmedTitle = targetTitle.trim();
      const loaded = await syncEngine.ensureNoteContentLoaded(sourceNoteId);
      if (!loaded || !trimmedTitle) return;

      const { updated: nextMd, changed } = linkFirstUnlinkedMentionOutsideCode(
        loaded.content_md,
        trimmedTitle,
      );
      if (!changed) {
        showToast('Penyebutan tidak lagi ditemukan di catatan tersebut.');
        return;
      }

      await syncEngine.patchNoteLocal(sourceNoteId, {
        content_md: nextMd,
        content_json: '{}', // Re-parse fresh Markdown with wikilink chip on open
      });
      showToast(`Ditautkan ke [[${trimmedTitle}]]`);
      await syncEngine.flushOutbox();
      void refreshActiveNoteLinks();
      void refreshServerGraph();
    },
    [refreshActiveNoteLinks, refreshServerGraph, showToast],
  );

  const handleOpenDailyNote = useCallback(async () => {
    if (dailyNoteOpeningRef.current) return;
    dailyNoteOpeningRef.current = true;

    try {
      const todayWib = formatWibDate();
      // Prefer matching note inside the Daily Notes folder first for instant local open
      const existingDailyFolder = folders.find(
        (f) =>
          f.deleted_at === null &&
          f.name.trim().toLowerCase() === DAILY_NOTES_FOLDER_NAME.toLowerCase(),
      );
      const existingLocal =
        (existingDailyFolder
          ? notes.find(
              (n) =>
                n.deleted_at === null &&
                n.folder_id === existingDailyFolder.id &&
                n.title.trim() === todayWib,
            )
          : undefined) ??
        notes.find((n) => n.deleted_at === null && n.title.trim() === todayWib);
      if (existingLocal) {
        handleSelectNote(existingLocal.id);
        if (filter.kind === 'trash') setFilter({ kind: 'all' });
        return;
      }

      if (navigator.onLine && syncState.status !== 'session_expired') {
        try {
          const res = await apiClient.openOrCreateDailyNote(todayWib);
          // Upsert returned folder directly so it exists locally even if pullDelta returns early
          if (res.folder) {
            await db.folders.put(res.folder);
          }
          await syncEngine.pullDelta();
          const loadedDailyNote: LocalNote = {
            ...res.note,
            is_content_loaded: true,
          };
          await db.notes.put(loadedDailyNote);
          if (filter.kind === 'trash') setFilter({ kind: 'all' });
          openCreatedNote(loadedDailyNote);
          showToast(
            res.created ? `Daily Note ${res.date} dibuat` : `Membuka Daily Note ${res.date}`,
          );
          void refreshServerGraph();
          return;
        } catch (err) {
          // Only fall back to offline creation on actual offline / network TypeError;
          // never create duplicates on SessionExpiredError or server ApiError.
          if (navigator.onLine && !(err instanceof TypeError)) {
            showToast(err instanceof Error ? err.message : 'Gagal membuka Daily Note');
            return;
          }
        }
      }

      // Offline fallback: create Daily Notes folder & today's note locally
      let dailyFolder = existingDailyFolder;
      const now = Date.now();
      if (!dailyFolder) {
        dailyFolder = {
          id: crypto.randomUUID(),
          name: DAILY_NOTES_FOLDER_NAME,
          parent_id: null,
          sort_order: 4,
          sync_seq: 0,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        };
        await syncEngine.saveFolderLocal(dailyFolder, 'create');
      }

      const md = buildDailyNoteTemplate(todayWib);
      const id = crypto.randomUUID();
      const dailyNote: LocalNote = {
        id,
        folder_id: dailyFolder.id,
        title: todayWib,
        content_json: '{}',
        content_md: md,
        tags: ['daily-note'],
        is_pinned: false,
        version: 1,
        sync_seq: 0,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        is_content_loaded: true,
      };
      await syncEngine.saveNoteLocal(dailyNote, 'create');
      if (filter.kind === 'trash') setFilter({ kind: 'all' });
      openCreatedNote(dailyNote);
      showToast(`Daily Note ${todayWib} dibuat (offline)`);
    } finally {
      dailyNoteOpeningRef.current = false;
    }
  }, [filter.kind, folders, handleSelectNote, notes, openCreatedNote, refreshServerGraph, showToast, syncState.status]);

  const handleSetupParaFolders = useCallback(async () => {
    if (paraScaffoldingRef.current) return;
    paraScaffoldingRef.current = true;

    try {
      if (navigator.onLine && syncState.status !== 'session_expired') {
        try {
          const res = await apiClient.scaffoldParaFolders();
          if (res.folders.length > 0) {
            await db.folders.bulkPut(res.folders);
          }
          showToast('Struktur folder PARA + Daily Notes siap!');
          void refreshServerGraph();
          return;
        } catch (err) {
          // Only fall back to offline creation on actual offline / network TypeError;
          // never create duplicate folders on SessionExpiredError or server ApiError.
          if (navigator.onLine && !(err instanceof TypeError)) {
            showToast(err instanceof Error ? err.message : 'Gagal menyiapkan folder PARA');
            return;
          }
        }
      }

      const now = Date.now();
      for (let i = 0; i < PARA_FOLDER_NAMES.length; i++) {
        const name = PARA_FOLDER_NAMES[i];
        const exists = folders.some(
          (f) => f.deleted_at === null && f.name.trim().toLowerCase() === name.toLowerCase(),
        );
        if (!exists) {
          await syncEngine.saveFolderLocal(
            {
              id: crypto.randomUUID(),
              name,
              parent_id: null,
              sort_order: i,
              sync_seq: 0,
              created_at: now,
              updated_at: now,
              deleted_at: null,
            },
            'create',
          );
        }
      }
      showToast('Struktur folder PARA + Daily Notes siap!');
    } finally {
      paraScaffoldingRef.current = false;
    }
  }, [folders, refreshServerGraph, showToast, syncState.status]);

  const handleQuickCapture = useCallback(
    async (entry: string): Promise<boolean> => {
      const cleanEntry = entry.trim();
      if (!cleanEntry) return false;
      const todayWib = formatWibDate();
      const timeWib = formatWibTime();

      const existingDailyFolder = folders.find(
        (f) =>
          f.deleted_at === null &&
          f.name.trim().toLowerCase() === DAILY_NOTES_FOLDER_NAME.toLowerCase(),
      );
      let targetNote: LocalNote | null =
        (existingDailyFolder
          ? notes.find(
              (n) =>
                n.deleted_at === null &&
                n.folder_id === existingDailyFolder.id &&
                n.title.trim() === todayWib,
            )
          : undefined) ??
        notes.find((n) => n.deleted_at === null && n.title.trim() === todayWib) ??
        null;

      if (targetNote && !targetNote.is_content_loaded) {
        targetNote = (await syncEngine.ensureNoteContentLoaded(targetNote.id)) ?? null;
      }

      if (!targetNote && navigator.onLine && syncState.status !== 'session_expired') {
        try {
          const res = await apiClient.openOrCreateDailyNote(todayWib);
          if (res.folder) {
            await db.folders.put(res.folder);
          }
          targetNote = { ...res.note, is_content_loaded: true };
          await db.notes.put(targetNote);
        } catch (err) {
          if (navigator.onLine && !(err instanceof TypeError)) {
            showToast(err instanceof Error ? err.message : 'Failed to save to Daily Note');
            return false;
          }
        }
      }

      if (!targetNote) {
        let dailyFolder = existingDailyFolder;
        const now = Date.now();
        if (!dailyFolder) {
          dailyFolder = {
            id: crypto.randomUUID(),
            name: DAILY_NOTES_FOLDER_NAME,
            parent_id: null,
            sort_order: 4,
            sync_seq: 0,
            created_at: now,
            updated_at: now,
            deleted_at: null,
          };
          await syncEngine.saveFolderLocal(dailyFolder, 'create');
        }
        const newDailyId = crypto.randomUUID();
        const createdMd = insertIntoDailyNoteSection(
          buildDailyNoteTemplate(todayWib),
          cleanEntry,
          'Inbox / Ide Cepat',
          timeWib,
        );
        await syncEngine.saveNoteLocal(
          {
            id: newDailyId,
            folder_id: dailyFolder.id,
            title: todayWib,
            content_json: '{}',
            content_md: createdMd,
            tags: ['daily-note'],
            is_pinned: false,
            version: 1,
            sync_seq: 0,
            created_at: now,
            updated_at: now,
            deleted_at: null,
            is_content_loaded: true,
          },
          'create',
        );
        showToast(`Added to Daily Note ${todayWib}`);
        void syncEngine.flushOutbox();
        void refreshServerGraph();
        return true;
      }

      const nextMd = insertIntoDailyNoteSection(
        targetNote.content_md || buildDailyNoteTemplate(todayWib),
        cleanEntry,
        'Inbox / Ide Cepat',
        timeWib,
      );
      await syncEngine.patchNoteLocal(targetNote.id, {
        content_md: nextMd,
        content_json: '{}',
      });
      showToast(`Added to Daily Note ${todayWib}`);
      void syncEngine.flushOutbox();
      void refreshServerGraph();
      return true;
    },
    [folders, notes, refreshServerGraph, showToast, syncState.status],
  );

  const handleCreateTemplateNote = useCallback(
    async (kind: 'skill' | 'prompt') => {
      const now = Date.now();
      const id = crypto.randomUUID();
      const matchingFolder = folders.find(
        (f) =>
          f.deleted_at === null &&
          (kind === 'skill' ? /\bskills?\b/i.test(f.name) : /\bprompts?\b/i.test(f.name)),
      );
      const isSkill = kind === 'skill';
      const title = isSkill ? 'New AI Skill' : 'New Prompt Template';
      const contentMd = isSkill
        ? [
            '---',
            'name: new-ai-skill',
            'description: Concise workflow guide so AI agents can run this skill.',
            'tags: [skill]',
            '---',
            '',
            '# Goal',
            'Describe the role, rules, and expected output for {{topic}}.',
            '',
            '## Steps',
            '1. Review related notes via `[[Wikilinks]]`.',
            '2. Produce a clear, structured final output.',
          ].join('\n')
        : [
            '---',
            'name: new-prompt',
            'description: Reusable prompt template exposed via MCP prompts/get.',
            'tags: [prompt]',
            '---',
            '',
            'Help me complete {{task}} with context {{context}} clearly and concisely.',
          ].join('\n');

      const templateNote: LocalNote = {
        id,
        folder_id: matchingFolder?.id ?? null,
        title,
        content_json: '{}',
        content_md: contentMd,
        tags: [kind],
        is_pinned: false,
        version: 1,
        sync_seq: 0,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        is_content_loaded: true,
      };
      await syncEngine.saveNoteLocal(templateNote, 'create');
      setFilter({ kind: 'all' });
      openCreatedNote(templateNote);
      showToast(isSkill ? 'AI Skill template created' : 'Prompt template created');
    },
    [folders, openCreatedNote, showToast],
  );

  const handleOpenFolderFilter = useCallback(
    (folderId: string) => {
      handleChangeFilter({ kind: 'folder', folderId });
      setSidebarOpen(true);
    },
    [handleChangeFilter],
  );

  // Global keyboard shortcuts: Ctrl+K, Ctrl+\, Alt+N, Alt+D (Daily Note), Ctrl+Shift+G (Graph View)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const target = e.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      );
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        setNeuralMapOpen((prev) => !prev);
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        setSidebarOpen((prev) => !prev);
      } else if (!isEditable && e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        void handleCreateNote();
      } else if (!isEditable && e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        void handleOpenDailyNote();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleCreateNote, handleOpenDailyNote]);

  const folderSelectOptions = useMemo(() => buildFolderSelectOptions(folders), [folders]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--surface-base)] text-[var(--text-primary)]">
      {/* Graceful Session Expiry Banner (PRD §3.6) */}
      {syncState.status === 'session_expired' && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/15 px-4 py-2 text-xs font-medium text-amber-800 dark:text-amber-200"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
            Sesi Login Habis — Draft Aman di Lokal, Klik untuk Login Ulang
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                window.location.assign(`/api/auth/relogin?t=${Date.now()}`);
              }}
              className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-700"
            >
              <RefreshCw className="h-3 w-3" />
              Login Ulang
            </button>
            <button
              type="button"
              onClick={() => {
                window.location.assign('/cdn-cgi/access/logout');
              }}
              title="Hapus cookie Cloudflare Access yang bermasalah tanpa menghapus draft lokal"
              className="inline-flex items-center gap-1 rounded-md border border-amber-600/40 bg-transparent px-2.5 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-600/15 dark:text-amber-200"
            >
              Reset Sesi
            </button>
          </div>
        </div>
      )}

      {/* Sync Error Banner (non-auth push/network/size errors — draft remains safe in IndexedDB) */}
      {syncState.status === 'error' && syncState.errorMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-red-500/30 bg-red-500/12 px-4 py-2 text-xs font-medium text-red-700 dark:text-red-200"
        >
          <span className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-red-500" />
            <span className="break-words">
              Gagal sinkronisasi ke cloud (draft tetap aman di lokal): {syncState.errorMessage}
            </span>
          </span>
          <button
            type="button"
            onClick={() => {
              void syncEngine.syncNow();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700"
          >
            <RefreshCw className="h-3 w-3" />
            Coba Lagi
          </button>
        </div>
      )}

      {/* Isolated Blocked Attachment Banner (text notes still sync normally) */}
      {syncState.blockedAttachmentCount > 0 &&
        syncState.status !== 'session_expired' &&
        syncState.status !== 'error' && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/12 px-4 py-2 text-xs font-medium text-amber-800 dark:text-amber-200"
          >
            <span className="flex min-w-0 items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
              <span className="truncate">
                Teks catatan sudah tersinkron. {syncState.blockedAttachmentCount} gambar lampiran
                {syncState.blockedAttachmentNoteTitles.length > 0
                  ? ` (${syncState.blockedAttachmentNoteTitles.slice(0, 2).join(', ')})`
                  : ''}{' '}
                ditolak upload oleh proxy jaringan (HTTP 403) — tersimpan lokal.
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  void syncEngine.syncNow();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-xs font-semibold hover:bg-amber-500/25"
              >
                <RefreshCw className="h-3 w-3" />
                Coba Upload
              </button>
              <button
                type="button"
                onClick={() => {
                  void syncEngine.discardPendingAttachments().then((removed) => {
                    if (removed > 0) {
                      showToast(`Antrean ${removed} gambar lampiran dibersihkan`);
                    }
                  });
                }}
                className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-700"
              >
                <Trash2 className="h-3 w-3" />
                Hapus Antrean Gambar
              </button>
            </div>
          </div>
        )}

      {/* Main 2-Pane Workspace (Overlay drawer on < md screens, persistent 2-pane on >= md) */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <>
            <div
              aria-hidden="true"
              onClick={() => setSidebarOpen(false)}
              className="fixed inset-0 z-30 bg-black/45 backdrop-blur-[1px] md:hidden"
            />
            <div className="fixed inset-y-0 left-0 z-40 flex h-full md:static md:z-auto">
              <Sidebar
                folders={folders}
                notes={notes}
                activeNoteId={homeOpen ? null : activeNoteId}
                homeOpen={homeOpen}
                filter={filter}
                syncState={syncState}
                theme={theme}
                onChangeFilter={handleChangeFilter}
                onSelectNote={handleSelectNote}
                onOpenHome={handleOpenHome}
                onCreateNote={handleCreateNote}
                onCreateFolder={handleCreateFolder}
                onRenameFolder={handleRenameFolder}
                onMoveFolder={handleMoveFolder}
                onDeleteFolder={handleDeleteFolder}
                onRenameNote={handleRenameNote}
                onMoveNoteToFolder={handleMoveNoteToFolder}
                onDeleteNote={handleDeleteNote}
                onRestoreNote={handleRestoreNote}
                onDuplicateNote={(noteId) => void handleDuplicateNote(noteId)}
                onExportNote={(note) => void handleExportSingleMarkdown(note)}
                onTogglePin={handleTogglePin}
                onOpenCommandPalette={() => setCommandPaletteOpen(true)}
                onOpenDailyNote={() => void handleOpenDailyNote()}
                onOpenNeuralMap={() => setNeuralMapOpen(true)}
                onImportMarkdownFiles={handleImportMarkdownFiles}
                onManualSync={() => void syncEngine.syncNow()}
                onChangeTheme={setTheme}
              />
            </div>
          </>
        )}

        {/* Right Pane: Editor Header + Writing Canvas */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <header className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--surface-base)] px-2.5 sm:gap-2 sm:px-3.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden sm:gap-2">
              <button
                type="button"
                onClick={() => setSidebarOpen((prev) => !prev)}
                title="Toggle sidebar (Ctrl+\)"
                aria-label="Toggle sidebar"
                aria-expanded={sidebarOpen}
                className="shrink-0 rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <PanelLeft className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => {
                  if (homeOpen && activeNote) {
                    setHomeOpen(false);
                  } else {
                    handleOpenHome();
                  }
                }}
                title={
                  homeOpen && activeNote
                    ? 'Back to active note'
                    : 'Osmium Home'
                }
                aria-label="Osmium Home"
                aria-pressed={homeOpen}
                className={`shrink-0 rounded-lg p-1.5 transition-colors ${
                  homeOpen
                    ? 'bg-[var(--accent)]/14 text-[var(--accent)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Home className="h-4 w-4" />
              </button>

              {homeOpen ? (
                <div className="flex min-w-0 items-center gap-1.5 truncate text-xs font-semibold text-[var(--text-primary)]">
                  <span>Osmium Home</span>
                </div>
              ) : (
                activeNote && (
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs text-[var(--text-secondary)]">
                    <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    <select
                      aria-label="Note folder"
                      value={activeNote.folder_id ?? ''}
                      onChange={(e) =>
                        void handleMoveNoteToFolder(
                          activeNote.id,
                          e.target.value ? e.target.value : null,
                        )
                      }
                      className="w-full min-w-0 max-w-56 truncate rounded-md bg-transparent py-1 pr-1 text-xs font-medium text-[var(--text-secondary)] outline-none hover:bg-[var(--surface-hover)]"
                    >
                      <option value="">No Folder</option>
                      {folderSelectOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )
              )}
            </div>

            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
              {!homeOpen && activeNote && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleTogglePin(activeNote.id)}
                    title={activeNote.is_pinned ? 'Unpin note' : 'Pin note'}
                    aria-label={activeNote.is_pinned ? 'Unpin note' : 'Pin note'}
                    className={`rounded-lg p-1.5 transition-colors ${
                      activeNote.is_pinned
                        ? 'bg-[var(--accent)]/12 text-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Pin className="h-4 w-4" />
                  </button>

                  <button
                    type="button"
                    onClick={() => setRevisionsOpen(true)}
                    title="Revision history (last 10 snapshots)"
                    aria-label="Revision history"
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <History className="h-4 w-4" />
                    <span className="hidden sm:inline">History</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleExportSingleMarkdown(activeNote)}
                    title="Export note as .md"
                    aria-label="Export note as Markdown"
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Download className="h-4 w-4" />
                    <span className="hidden sm:inline">Export .md</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      void handleDeleteNote(activeNote.id, activeNote.deleted_at !== null)
                    }
                    title={activeNote.deleted_at ? 'Delete permanently' : 'Move to Trash'}
                    aria-label="Delete note"
                    className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-red-500"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => setInspectorOpen((prev) => !prev)}
                title="Toggle Second Brain Sidebar (Local Graph, Backlinks, Outgoing Links, Outline)"
                aria-label="Toggle Second Brain Sidebar"
                aria-expanded={inspectorOpen}
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors ${
                  inspectorOpen
                    ? 'bg-[#8b5cf6]/15 text-[#7c3aed] dark:text-[#a882ff]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Brain className="h-4 w-4" />
                <span className="hidden sm:inline">Second Brain</span>
                {!homeOpen && activeNoteLinkCount > 0 && (
                  <span className="rounded-full bg-[#8b5cf6]/15 px-1.5 font-mono text-[10px] font-semibold text-[#7c3aed] dark:text-[#a882ff]">
                    {activeNoteLinkCount}
                  </span>
                )}
              </button>
            </div>
          </header>

          {!homeOpen && activeNote && activeNote.deleted_at !== null && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/12 px-4 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              <span className="flex items-center gap-2 font-medium">
                <Trash2 className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                Catatan ini berada di Trash (dihapus permanen otomatis setelah 90 hari).
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleRestoreNote(activeNote.id)}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-semibold text-white hover:opacity-90"
                >
                  <RotateCcw className="h-3 w-3" />
                  Restore
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteNote(activeNote.id, true)}
                  className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-xs font-semibold text-red-600 hover:bg-red-500/20 dark:text-red-400"
                >
                  <Trash2 className="h-3 w-3" />
                  Delete Permanently
                </button>
              </div>
            </div>
          )}

          {homeOpen ? (
            <OsmiumHomeHub
              folders={folders}
              notes={notes}
              folderPaths={folderPaths}
              graph={hybridGraph}
              userEmail={syncState.userEmail}
              onSelectNote={handleSelectNote}
              onCreateNote={(folderId) => void handleCreateNote(folderId)}
              onCreateTemplateNote={(kind) => void handleCreateTemplateNote(kind)}
              onOpenDailyNote={() => void handleOpenDailyNote()}
              onQuickCapture={handleQuickCapture}
              onOpenCommandPalette={() => setCommandPaletteOpen(true)}
              onOpenNeuralMap={() => setNeuralMapOpen(true)}
              onOpenFolderFilter={handleOpenFolderFilter}
              onSetupParaFolders={() => void handleSetupParaFolders()}
            />
          ) : activeNote ? (
            <div className="min-h-0 flex-1">
              <NoteEditor
                note={activeNote}
                rawMode={rawMode}
                contentLoadFailed={contentLoadFailedId === activeNote.id}
                isOffline={syncState.status === 'offline'}
                allNotes={notes}
                folderPaths={folderPaths}
                onOpenWikiLink={(target, noteId) => void handleOpenWikiLink(target, noteId)}
                scrollToHeadingRef={scrollToHeadingRef}
                onRetryLoadContent={() => void loadActiveNoteContent(activeNote.id)}
                onToggleRawMode={() => setRawMode((prev) => !prev)}
                onChangeNote={(noteId, patch) => void handleNoteChange(noteId, patch)}
                onToast={showToast}
                onMarkdownFileDrop={(file) => void handleImportMarkdownFiles([file])}
              />
            </div>
          ) : isResolvingWorkspace ? (
            <div
              role="status"
              aria-label="Memuat catatan..."
              className="mx-auto w-full max-w-3xl flex-1 px-6 py-10 sm:px-10"
            >
              <div className="mb-4 h-9 w-2/3 animate-pulse rounded-lg bg-[var(--surface-hover)] sm:h-10" />
              <div className="mb-8 flex gap-2">
                <div className="h-5 w-16 animate-pulse rounded-full bg-[var(--surface-hover)]" />
                <div className="h-5 w-20 animate-pulse rounded-full bg-[var(--surface-hover)]" />
              </div>
              <div className="space-y-3">
                <div className="h-4 w-3/4 animate-pulse rounded bg-[var(--surface-hover)]" />
                <div className="h-4 w-1/2 animate-pulse rounded bg-[var(--surface-hover)]" />
                <div className="h-4 w-5/6 animate-pulse rounded bg-[var(--surface-hover)]" />
              </div>
            </div>
          ) : (
            <div
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                const mdFiles = Array.from(e.dataTransfer.files).filter((f) =>
                  /\.(md|markdown)$/i.test(f.name),
                );
                if (mdFiles.length > 0) void handleImportMarkdownFiles(mdFiles);
              }}
              className="flex flex-1 flex-col items-center justify-center p-8 text-center"
            >
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-sidebar)] text-[var(--accent)]">
                <FilePlus2 className="h-6 w-6" />
              </div>
              <h1 className="font-display text-xl font-bold tracking-tight text-[var(--text-primary)]">
                Osmium Second Brain Workspace
              </h1>
              <p className="mt-2 max-w-md text-sm leading-relaxed text-[var(--text-secondary)]">
                Zero-latency typing stored in IndexedDB, synced monotonically to Cloudflare D1, with
                [[Wikilinks]], Obsidian-style Graph View, PARA Daily Notes, and MCP AI integration.
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleCreateNote()}
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-white shadow-xs hover:opacity-90"
                >
                  <FilePlus2 className="h-4 w-4" />
                  Create First Note
                </button>
                <button
                  type="button"
                  onClick={() => void handleOpenDailyNote()}
                  className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 py-2.5 text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                >
                  Open Daily Note (Alt+D)
                </button>
              </div>
            </div>
          )}
        </main>

        {/* Right Inspector Panel: Local Neuron Graph, Backlinks & Outline */}
        {inspectorOpen && (
          <>
            <div
              aria-hidden="true"
              onClick={() => setInspectorOpen(false)}
              className="fixed inset-0 z-30 bg-black/40 backdrop-blur-[1px] xl:hidden"
            />
            <div className="fixed inset-y-0 right-0 z-40 flex h-full xl:static xl:z-auto">
              <Suspense fallback={null}>
                <RightInspectorPanel
                  open={inspectorOpen}
                  activeNote={homeOpen ? null : activeNote}
                  graphMode={homeOpen ? 'full' : 'local'}
                  graph={hybridGraph}
                  noteLinks={noteLinks}
                  noteLinksStatus={noteLinksStatus}
                  folderPaths={folderPaths}
                  onClose={() => setInspectorOpen(false)}
                  onSelectNote={handleSelectNote}
                  onCreateGhostNote={(title) => void handleCreateNoteWithTitle(title)}
                  onLinkUnlinkedMention={(sourceId, targetTitle) =>
                    void handleLinkUnlinkedMention(sourceId, targetTitle)
                  }
                  onJumpToHeading={(idx) => scrollToHeadingRef.current?.(idx)}
                  onOpenFullNeuralMap={() => setNeuralMapOpen(true)}
                />
              </Suspense>
            </div>
          </>
        )}
      </div>

      {/* Modals (Native <dialog>, lazy-loaded and kept mounted after first open for focus restoration) */}
      <Suspense fallback={null}>
        {(neuralMapMounted || neuralMapOpen) && (
          <FullNeuralMapModal
            open={neuralMapOpen}
            graph={hybridGraph}
            activeNoteId={activeNoteId}
            onClose={() => setNeuralMapOpen(false)}
            onSelectNote={handleSelectNote}
            onCreateGhostNote={(title) => void handleCreateNoteWithTitle(title)}
          />
        )}

        {(commandPaletteMounted || commandPaletteOpen) && (
          <CommandPaletteModal
            open={commandPaletteOpen}
            onClose={() => setCommandPaletteOpen(false)}
            onSelectNote={handleSelectNote}
            onCreateNote={() => void handleCreateNote()}
            onOpenDailyNote={() => void handleOpenDailyNote()}
            onOpenNeuralMap={() => setNeuralMapOpen(true)}
            onSetupParaFolders={() => void handleSetupParaFolders()}
            onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
            onToggleRawMode={() => setRawMode((prev) => !prev)}
            onExportZip={() => void handleExportZip()}
            onRequestLockWipe={() => setLockWipeOpen(true)}
          />
        )}

        {(revisionsMounted || revisionsOpen) && (
          <RevisionHistoryModal
            open={revisionsOpen}
            noteId={activeNote?.id ?? null}
            noteTitle={activeNote?.title ?? 'Untitled'}
            onClose={() => setRevisionsOpen(false)}
            onRestoreRevision={(rev) => void handleRestoreRevision(rev)}
          />
        )}

        {(conflictMounted || syncState.conflict !== null) && (
          <ConflictModal
            conflict={syncState.conflict}
            onResolve={async (choice) => {
              const targetId = await syncEngine.resolveConflict(choice);
              if (targetId) {
                const resolvedNote = await db.notes.get(targetId);
                if (resolvedNote) {
                  openCreatedNote(resolvedNote);
                } else {
                  setActiveNoteId(targetId);
                }
                showToast(
                  choice === 'cloud'
                    ? 'Applied cloud version'
                    : choice === 'local'
                      ? 'Overwrote cloud with local version'
                      : 'Saved both versions (Conflict Copy created)',
                );
              }
            }}
          />
        )}

        {(lockWipeMounted || lockWipeOpen) && (
          <LockWipeModal
            open={lockWipeOpen}
            pendingCount={syncState.pendingCount}
            onClose={() => setLockWipeOpen(false)}
            onConfirmWipe={() => void syncEngine.lockAndWipeLocalCache()}
          />
        )}
      </Suspense>

      {/* Non-blocking Toast */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed right-5 bottom-5 z-50 rounded-xl border border-[var(--border-subtle)] bg-[var(--text-primary)] px-4 py-2.5 text-xs font-medium text-[var(--surface-base)] shadow-lg"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}
export default App;
