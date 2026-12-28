import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Brain,
  CalendarDays,
  FileCode2,
  FilePlus2,
  FileText,
  FolderKanban,
  PanelLeft,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { SearchResultItem } from '@shared/types';
import { db } from '@/db/dexie';
import { apiClient } from '@/sync/apiClient';
import { ModalDialog } from '@/components/ModalDialog';

interface CommandPaletteModalProps {
  open: boolean;
  onClose: () => void;
  onSelectNote: (noteId: string) => void;
  onCreateNote: () => void;
  onOpenDailyNote: () => void;
  onOpenNeuralMap: () => void;
  onSetupParaFolders: () => void;
  onToggleSidebar: () => void;
  onToggleRawMode: () => void;
  onExportZip: () => void;
  onRequestLockWipe: () => void;
}

function renderHighlightedSnippet(snippet: string) {
  const parts = snippet.split(/(\[\[HIGHLIGHT\]\].*?\[\[\/HIGHLIGHT\]\])/g);
  return parts.map((part, idx) => {
    if (part.startsWith('[[HIGHLIGHT]]') && part.endsWith('[[/HIGHLIGHT]]')) {
      const inner = part.slice('[[HIGHLIGHT]]'.length, -'[[/HIGHLIGHT]]'.length);
      return (
        <mark
          key={idx}
          className="rounded bg-[var(--accent)]/20 px-0.5 font-medium text-[var(--text-primary)]"
        >
          {inner}
        </mark>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function CommandPaletteModal({
  open,
  onClose,
  onSelectNote,
  onCreateNote,
  onOpenDailyNote,
  onOpenNeuralMap,
  onSetupParaFolders,
  onToggleSidebar,
  onToggleRawMode,
  onExportZip,
  onRequestLockWipe,
}: CommandPaletteModalProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setResults([]);
      setActiveIndex(0);
      return;
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  // Debounced search against FTS5 backend (/api/search?q=...) with instant IndexedDB offline fallback
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        if (navigator.onLine) {
          const res = await apiClient.search(trimmed);
          if (!cancelled) {
            setResults(res.results);
            setActiveIndex(0);
          }
        } else {
          throw new Error('offline');
        }
      } catch {
        // Offline / fallback search directly over local IndexedDB
        const q = trimmed.toLowerCase();
        const localNotes = await db.notes.filter((n) => n.deleted_at === null).toArray();
        const matched: SearchResultItem[] = localNotes
          .filter(
            (n) =>
              n.title.toLowerCase().includes(q) ||
              n.content_md.toLowerCase().includes(q) ||
              n.tags.some((t) => t.toLowerCase().includes(q)),
          )
          .slice(0, 20)
          .map((n) => {
            const idx = n.content_md.toLowerCase().indexOf(q);
            const start = Math.max(0, idx - 40);
            const rawSnippet =
              idx >= 0 ? n.content_md.slice(start, idx + trimmed.length + 70) : n.content_md.slice(0, 110);
            return {
              note_id: n.id,
              title: n.title,
              snippet: rawSnippet,
              tags: n.tags,
              folder_id: n.folder_id,
              updated_at: n.updated_at,
            };
          });
        if (!cancelled) {
          setResults(matched);
          setActiveIndex(0);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 140);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

  const quickActions = useMemo(
    () => [
      {
        id: 'daily-note',
        label: "Open Today's Daily Note (WIB)",
        shortcut: 'Alt+D',
        icon: CalendarDays,
        run: () => {
          onClose();
          onOpenDailyNote();
        },
      },
      {
        id: 'neural-map',
        label: 'Open Neural Knowledge Map',
        shortcut: 'Ctrl+Shift+G',
        icon: Brain,
        run: () => {
          onClose();
          onOpenNeuralMap();
        },
      },
      {
        id: 'setup-para',
        label: 'Setup PARA Folders (Projects / Areas / Resources / Archives)',
        shortcut: '',
        icon: FolderKanban,
        run: () => {
          onClose();
          onSetupParaFolders();
        },
      },
      {
        id: 'new-note',
        label: 'Create New Note',
        shortcut: 'Alt+N',
        icon: FilePlus2,
        run: () => {
          onClose();
          onCreateNote();
        },
      },
      {
        id: 'toggle-sidebar',
        label: 'Toggle Sidebar',
        shortcut: 'Ctrl+\\',
        icon: PanelLeft,
        run: () => {
          onClose();
          onToggleSidebar();
        },
      },
      {
        id: 'toggle-raw',
        label: 'Toggle Visual / Raw Markdown Mode',
        shortcut: '',
        icon: FileCode2,
        run: () => {
          onClose();
          onToggleRawMode();
        },
      },
      {
        id: 'export-zip',
        label: 'Export All Workspace (.zip)',
        shortcut: '',
        icon: Archive,
        run: () => {
          onClose();
          onExportZip();
        },
      },
      {
        id: 'lock-wipe',
        label: 'Lock & Wipe Local Cache',
        shortcut: '',
        icon: ShieldAlert,
        run: () => {
          onClose();
          onRequestLockWipe();
        },
      },
    ],
    [
      onClose,
      onCreateNote,
      onExportZip,
      onOpenDailyNote,
      onOpenNeuralMap,
      onRequestLockWipe,
      onSetupParaFolders,
      onToggleRawMode,
      onToggleSidebar,
    ],
  );

  const totalItems = query.trim() ? results.length : quickActions.length;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (totalItems > 0 ? (prev + 1) % totalItems : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (totalItems > 0 ? (prev - 1 + totalItems) % totalItems : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (query.trim()) {
        const hit = results[activeIndex];
        if (hit) {
          onSelectNote(hit.note_id);
          onClose();
        }
      } else {
        const act = quickActions[activeIndex];
        act?.run();
      }
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel="Command Palette and Full-Text Search"
      className="max-w-xl"
    >
      <div className="flex flex-col" onKeyDown={handleKeyDown}>
        <div className="flex items-center gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search notes, code blocks (e.g. C++, foo-bar), or run a command…"
            className="w-full bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close command palette"
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2">
          {query.trim() ? (
            loading ? (
              <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                Searching FTS5 index…
              </div>
            ) : results.length === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-[var(--text-muted)]">
                No matching notes for <span className="font-mono text-[var(--text-primary)]">{query}</span>
              </div>
            ) : (
              <div role="listbox" aria-label="Search results" className="space-y-1">
                <div className="px-2 py-1 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                  Search Results ({results.length})
                </div>
                {results.map((item, idx) => (
                  <button
                    key={item.note_id}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    onClick={() => {
                      onSelectNote(item.note_id);
                      onClose();
                    }}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={`flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                      idx === activeIndex
                        ? 'bg-[var(--surface-active)]'
                        : 'hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <FileText className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-[var(--text-primary)]">
                        {item.title || 'Untitled'}
                      </div>
                      {item.snippet && (
                        <div className="mt-0.5 line-clamp-2 font-mono text-xs text-[var(--text-secondary)]">
                          {renderHighlightedSnippet(item.snippet)}
                        </div>
                      )}
                      {item.tags.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {item.tags.map((t) => (
                            <span
                              key={t}
                              className="rounded bg-[var(--surface-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                            >
                              #{t}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            )
          ) : (
            <div role="listbox" aria-label="Quick commands" className="space-y-1">
              <div className="px-2 py-1 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                Quick Commands
              </div>
              {quickActions.map((act, idx) => {
                const Icon = act.icon;
                return (
                  <button
                    key={act.id}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    onClick={act.run}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left transition-colors ${
                      idx === activeIndex
                        ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 text-sm font-medium">
                      <Icon className="h-4 w-4 text-[var(--text-muted)]" />
                      {act.label}
                    </span>
                    {act.shortcut && (
                      <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                        {act.shortcut}
                      </kbd>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--surface-code-header)]/50 px-4 py-2 text-[11px] text-[var(--text-muted)]">
          <span>FTS5 Sanitized Search · Safe for code symbols</span>
          <span>↑↓ Navigate · ↵ Select · Esc Close</span>
        </div>
      </div>
    </ModalDialog>
  );
}
