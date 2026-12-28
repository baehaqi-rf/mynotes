import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { FilePlus2, Folder, Link2 } from 'lucide-react';
import type { LocalNote } from '@/db/dexie';
import { classifyParaCategory, normalizeWikiKey, PARA_COLORS } from '@shared/wikilinks';

interface WikiLinkSuggestionOverlayProps {
  editor: Editor | null;
  currentNoteId: string;
  notes: LocalNote[];
  folderPaths: Map<string, string>;
}

interface TriggerState {
  query: string;
  from: number;
  to: number;
  left: number;
  top?: number;
  bottom?: number;
}

const TRIGGER_REGEX = /\[\[([^\[\]\r\n|\ufffc]*)$/;
const ESTIMATED_POPUP_HEIGHT = 290;

export function WikiLinkSuggestionOverlay({
  editor,
  currentNoteId,
  notes,
  folderPaths,
}: WikiLinkSuggestionOverlayProps) {
  const [trigger, setTrigger] = useState<TriggerState | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const listboxRef = useRef<HTMLDivElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeNotes = useMemo(
    () => notes.filter((n) => n.deleted_at === null && n.id !== currentNoteId),
    [notes, currentNoteId],
  );

  // Detect duplicate titles so autocomplete can disambiguate with folder path
  const duplicateTitleSet = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of activeNotes) {
      const k = normalizeWikiKey(n.title);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [k, count] of counts) {
      if (count > 1) dups.add(k);
    }
    return dups;
  }, [activeNotes]);

  const matches = useMemo(() => {
    if (!trigger) return [];
    const q = trigger.query.trim().toLowerCase();
    const scored = activeNotes
      .map((n) => {
        const path = n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '';
        const titleLower = n.title.toLowerCase();
        const pathLower = path.toLowerCase();
        let score = 0;
        if (!q) {
          score = 1;
        } else if (titleLower === q) {
          score = 100;
        } else if (titleLower.startsWith(q)) {
          score = 60;
        } else if (titleLower.includes(q)) {
          score = 40;
        } else if (pathLower.includes(q)) {
          score = 20;
        }
        return { note: n, path, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || b.note.updated_at - a.note.updated_at)
      .slice(0, 8);

    return scored;
  }, [activeNotes, folderPaths, trigger]);

  const trimmedQuery = trigger?.query.trim() ?? '';
  const hasExactMatch = useMemo(() => {
    if (!trimmedQuery) return true;
    const norm = normalizeWikiKey(trimmedQuery);
    return activeNotes.some((n) => normalizeWikiKey(n.title) === norm);
  }, [activeNotes, trimmedQuery]);

  const showCreateOption = Boolean(trimmedQuery && !hasExactMatch);
  const totalOptions = matches.length + (showCreateOption ? 1 : 0);

  useEffect(() => {
    setSelectedIdx(0);
  }, [trigger?.query]);

  useEffect(() => {
    setTrigger(null);
  }, [currentNoteId]);

  useEffect(() => {
    if (!trigger || totalOptions === 0) return;
    const activeOption = listScrollRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeOption?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx, trigger, totalOptions]);

  useEffect(() => {
    if (!editor) return;

    const clearBlurTimer = () => {
      if (blurTimerRef.current) {
        clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
    };

    const updateTrigger = () => {
      if (!editor.isFocused) {
        setTrigger(null);
        return;
      }
      const { selection } = editor.state;
      if (!selection.empty) {
        setTrigger(null);
        return;
      }

      const $from = selection.$from;
      // Never trigger inside code blocks or inline code marks
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.name === 'codeBlock') {
          setTrigger(null);
          return;
        }
      }
      if ($from.marks().some((m) => m.type.name === 'code')) {
        setTrigger(null);
        return;
      }

      const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
      const match = textBefore.match(TRIGGER_REGEX);
      if (!match) {
        setTrigger(null);
        return;
      }

      const query = match[1];
      const from = selection.from - match[0].length;
      const to = selection.from;

      try {
        const coords = editor.view.coordsAtPos(selection.from);
        const left = Math.max(12, Math.min(coords.left, window.innerWidth - 332));
        const spaceBelow = window.innerHeight - coords.bottom - 12;
        const spaceAbove = coords.top - 12;
        const openAbove = spaceBelow < ESTIMATED_POPUP_HEIGHT && spaceAbove > spaceBelow;
        if (openAbove) {
          setTrigger({
            query,
            from,
            to,
            left,
            bottom: Math.max(12, window.innerHeight - coords.top + 6),
          });
        } else {
          setTrigger({
            query,
            from,
            to,
            left,
            top: Math.max(12, coords.bottom + 6),
          });
        }
      } catch {
        setTrigger(null);
      }
    };

    const handleBlur = () => {
      clearBlurTimer();
      // Defer slightly so mouse interactions using onMouseDown preventDefault don't lose the option
      blurTimerRef.current = setTimeout(() => {
        blurTimerRef.current = null;
        if (!editor.isFocused) {
          setTrigger(null);
        }
      }, 120);
    };

    const handleFocus = () => {
      clearBlurTimer();
    };

    editor.on('selectionUpdate', updateTrigger);
    editor.on('update', updateTrigger);
    editor.on('blur', handleBlur);
    editor.on('focus', handleFocus);
    return () => {
      clearBlurTimer();
      editor.off('selectionUpdate', updateTrigger);
      editor.off('update', updateTrigger);
      editor.off('blur', handleBlur);
      editor.off('focus', handleFocus);
    };
  }, [editor]);

  useEffect(() => {
    if (!trigger) return;
    const handleScroll = (event: Event) => {
      if (
        listboxRef.current &&
        event.target instanceof Node &&
        listboxRef.current.contains(event.target)
      ) {
        return;
      }
      setTrigger(null);
    };
    const handleResize = () => {
      setTrigger(null);
    };
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [trigger]);

  const insertWikiLink = useCallback(
    (target: string, alias: string | null, noteId: string | null) => {
      if (!editor || !trigger) return;
      editor
        .chain()
        .focus()
        .deleteRange({ from: trigger.from, to: trigger.to })
        .insertContent([
          {
            type: 'wikiLink',
            attrs: { target, alias, noteId },
          },
          { type: 'text', text: ' ' },
        ])
        .run();
      setTrigger(null);
    },
    [editor, trigger],
  );

  useEffect(() => {
    if (!trigger || totalOptions === 0) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIdx((idx) => (idx + 1) % totalOptions);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIdx((idx) => (idx - 1 + totalOptions) % totalOptions);
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        if (selectedIdx < matches.length) {
          const chosen = matches[selectedIdx];
          const isDup = duplicateTitleSet.has(normalizeWikiKey(chosen.note.title));
          const target =
            isDup && chosen.path ? `${chosen.path}/${chosen.note.title}` : chosen.note.title;
          const alias = isDup && chosen.path ? chosen.note.title : null;
          insertWikiLink(target, alias, chosen.note.id);
        } else if (showCreateOption && trimmedQuery) {
          insertWikiLink(trimmedQuery, null, null);
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setTrigger(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    trigger,
    totalOptions,
    selectedIdx,
    matches,
    duplicateTitleSet,
    showCreateOption,
    trimmedQuery,
    insertWikiLink,
  ]);

  if (!trigger || totalOptions === 0) return null;

  return (
    <div
      ref={listboxRef}
      role="listbox"
      aria-label="Wikilink note suggestions"
      style={{
        left: trigger.left,
        top: trigger.top,
        bottom: trigger.bottom,
        width: 'min(20rem, calc(100vw - 24px))',
      }}
      className="fixed z-50 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
        <span className="inline-flex items-center gap-1.5">
          <Link2 className="h-3 w-3 text-[var(--accent)]" />
          Tautkan Catatan (Wikilink)
        </span>
        <span>↵ Pilih</span>
      </div>
      <div ref={listScrollRef} className="max-h-64 overflow-y-auto p-1">
        {matches.map((item, idx) => {
          const category = classifyParaCategory(item.path, item.note.title);
          const color = PARA_COLORS[category];
          const isSelected = idx === selectedIdx;
          const isDup = duplicateTitleSet.has(normalizeWikiKey(item.note.title));
          const target =
            isDup && item.path ? `${item.path}/${item.note.title}` : item.note.title;
          const alias = isDup && item.path ? item.note.title : null;

          return (
            <button
              key={item.note.id}
              type="button"
              role="option"
              aria-selected={isSelected}
              onMouseDown={(e) => {
                e.preventDefault();
                insertWikiLink(target, alias, item.note.id);
              }}
              onMouseEnter={() => setSelectedIdx(idx)}
              className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                isSelected
                  ? 'bg-[var(--accent)]/15 text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              <span
                className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: color.fill, boxShadow: `0 0 8px ${color.glow}` }}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                  {item.note.title || 'Untitled'}
                </div>
                {item.path && (
                  <div className="mt-0.5 flex items-center gap-1 truncate text-[10px] text-[var(--text-muted)]">
                    <Folder className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{item.path}</span>
                  </div>
                )}
              </div>
            </button>
          );
        })}

        {showCreateOption && (
          <button
            type="button"
            role="option"
            aria-selected={selectedIdx === matches.length}
            onMouseDown={(e) => {
              e.preventDefault();
              insertWikiLink(trimmedQuery, null, null);
            }}
            onMouseEnter={() => setSelectedIdx(matches.length)}
            className={`mt-0.5 flex w-full items-center gap-2 rounded-lg border-t border-[var(--border-subtle)] px-2.5 py-2 text-left text-xs font-medium transition-colors ${
              selectedIdx === matches.length
                ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="truncate">
              Tautkan catatan baru: <strong className="text-[var(--text-primary)]">[[{trimmedQuery}]]</strong>
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
