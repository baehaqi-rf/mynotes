import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import Typography from '@tiptap/extension-typography';
import type { JSONContent } from '@tiptap/core';
import {
  Bold,
  CheckSquare,
  ChevronsLeft,
  ChevronsRight,
  Code2,
  Columns3,
  Copy,
  Download,
  FileCode2,
  Heading1,
  Heading2,
  Image as ImageIcon,
  Italic,
  List,
  Maximize2,
  Minimize2,
  Plus,
  Quote,
  Rows3,
  Sheet,
  Table as TableIcon,
  Tag,
  Trash2,
  Workflow,
  X,
} from 'lucide-react';
import {
  joinFrontmatter,
  splitFrontmatter,
  type FrontmatterProperty,
} from '@shared/frontmatter';
import {
  buildNoteExcerpt,
  classifyParaCategory,
  fuzzyWikiKey,
  normalizeWikiKey,
  PARA_COLORS,
  resolveWikiLinkTarget,
} from '@shared/wikilinks';
import type { LocalNote } from '@/db/dexie';
import { ShikiCodeBlock } from '@/editor/CodeBlockNode';
import { DataGridNode } from '@/editor/DataGridNode';
import { ExcelAndMediaExtension } from '@/editor/ExcelAndMediaPlugin';
import { FrontmatterProperties } from '@/editor/FrontmatterProperties';
import { MERMAID_TEMPLATES } from '@/editor/mermaidUtils';
import { PendingAwareImage } from '@/editor/PendingImageNode';
import { ScrollbarGuardExtension } from '@/editor/ScrollbarGuardExtension';
import { SlashCommandOverlay } from '@/editor/SlashCommandMenu';
import {
  WikiLinkNode,
  wikiLinkResolutionPluginKey,
  type WikiLinkHoverPayload,
} from '@/editor/WikiLinkExtension';
import { WikiLinkSuggestionOverlay } from '@/editor/WikiLinkSuggestionOverlay';
import {
  parseMarkdownToTiptapHtml,
  serializeTiptapToMarkdown,
  tableToCsv,
  tableToMarkdown,
} from '@/editor/markdownSerializer';
import { uploadOrQueueImage } from '@/sync/imageUpload';

interface NoteEditorProps {
  note: LocalNote;
  rawMode: boolean;
  contentLoadFailed?: boolean;
  isOffline?: boolean;
  allNotes?: LocalNote[];
  folderPaths?: Map<string, string>;
  onOpenWikiLink?: (target: string, noteId: string | null) => void;
  scrollToHeadingRef?: MutableRefObject<((headingIndex: number) => void) | null>;
  onRetryLoadContent?: () => void;
  onToggleRawMode: () => void;
  onChangeNote: (
    noteId: string,
    patch: {
      title?: string;
      content_json?: string;
      content_md?: string;
      tags?: string[];
    },
  ) => void;
  onToast: (msg: string) => void;
  onMarkdownFileDrop: (file: File) => void;
}

function parseSafeJson(raw: string): JSONContent | null {
  if (!raw || raw === '{}') return null;
  try {
    const parsed = JSON.parse(raw) as JSONContent;
    if (parsed && parsed.type === 'doc') return parsed;
    return null;
  } catch {
    return null;
  }
}

function extractCurrentTableMatrix(editor: ReturnType<typeof useEditor>): {
  columns: string[];
  rows: string[][];
  from: number;
  to: number;
} | null {
  if (!editor) return null;
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name === 'table') {
      const from = $from.before(depth);
      const to = $from.after(depth);
      const rawRows: typeof node[] = [];
      node.forEach((rowNode) => {
        rawRows.push(rowNode);
      });
      const rowCount = rawRows.length;
      if (rowCount === 0) return null;

      // 2D occupancy grid so merged rowspan/colspan cells stay aligned on export/conversion
      const occupied: boolean[][] = Array.from({ length: rowCount }, () => []);
      const matrix: string[][] = Array.from({ length: rowCount }, () => []);
      let maxCols = 0;

      for (let r = 0; r < rowCount; r++) {
        let c = 0;
        rawRows[r].forEach((cellNode) => {
          while (occupied[r][c]) c++;
          const colspan = Math.max(1, Number(cellNode.attrs.colspan ?? 1));
          const rowspan = Math.min(Math.max(1, Number(cellNode.attrs.rowspan ?? 1)), rowCount - r);

          const lines: string[] = [];
          cellNode.forEach((block) => {
            lines.push(block.textContent.trim());
          });
          const text = lines.filter((l, idx) => l.length > 0 || (idx > 0 && idx < lines.length - 1)).join('\n').trim();

          matrix[r][c] = text;
          for (let dr = 0; dr < rowspan; dr++) {
            for (let dc = 0; dc < colspan; dc++) {
              occupied[r + dr][c + dc] = true;
              if (dr !== 0 || dc !== 0) {
                matrix[r + dr][c + dc] = '';
              }
            }
          }
          if (c + colspan > maxCols) maxCols = c + colspan;
          c += colspan;
        });
      }

      if (maxCols === 0) return null;
      const normalized = matrix.map((row) =>
        Array.from({ length: maxCols }, (_, idx) => row[idx] ?? ''),
      );
      const [header, ...body] = normalized;
      return {
        columns: header.map((h, idx) => h || `Col ${idx + 1}`),
        rows: body,
        from,
        to,
      };
    }
  }
  return null;
}

const EMPTY_FOLDER_PATHS = new Map<string, string>();
const EMPTY_NOTES: LocalNote[] = [];

interface WikiLinkIndex {
  activeById: Map<string, LocalNote>;
  pathKeys: Set<string>;
  titleKeys: Set<string>;
  fuzzyKeys: Set<string>;
  activeCandidates: Array<LocalNote & { folder_path: string }>;
}

export function NoteEditor({
  note,
  rawMode,
  contentLoadFailed = false,
  isOffline = false,
  allNotes = EMPTY_NOTES,
  folderPaths = EMPTY_FOLDER_PATHS,
  onOpenWikiLink,
  scrollToHeadingRef,
  onRetryLoadContent,
  onToggleRawMode,
  onChangeNote,
  onToast,
  onMarkdownFileDrop,
}: NoteEditorProps) {
  const [title, setTitle] = useState(note.title);
  const [rawMarkdown, setRawMarkdown] = useState(note.content_md);
  const [tagInput, setTagInput] = useState('');
  const [manualWide, setManualWide] = useState<boolean | null>(null);
  const [hasWideContent, setHasWideContent] = useState(false);
  const [isInTable, setIsInTable] = useState(false);
  const [hoverPreview, setHoverPreview] = useState<WikiLinkHoverPayload | null>(null);
  const [frontmatterProps, setFrontmatterProps] = useState<FrontmatterProperty[]>(
    () => splitFrontmatter(note.content_md).properties,
  );

  const wikiLinkIndex = useMemo<WikiLinkIndex>(() => {
    const activeById = new Map<string, LocalNote>();
    const pathKeys = new Set<string>();
    const titleKeys = new Set<string>();
    const fuzzyKeys = new Set<string>();
    const activeCandidates: Array<LocalNote & { folder_path: string }> = [];

    for (const n of allNotes) {
      if (n.deleted_at !== null) continue;
      activeById.set(n.id, n);
      const folderPath = n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '';
      activeCandidates.push({ ...n, folder_path: folderPath });

      const normTitle = normalizeWikiKey(n.title);
      if (normTitle) {
        titleKeys.add(normTitle);
      }
      const fz = fuzzyWikiKey(n.title);
      if (fz.length >= 2) {
        fuzzyKeys.add(fz);
      }
      const fullPath = folderPath ? normalizeWikiKey(`${folderPath}/${n.title}`) : normTitle;
      if (fullPath) {
        pathKeys.add(fullPath);
        if (fullPath.includes('/')) {
          const parts = fullPath.split('/');
          for (let i = 1; i < parts.length; i++) {
            pathKeys.add(parts.slice(i).join('/'));
          }
        }
      }
    }

    return { activeById, pathKeys, titleKeys, fuzzyKeys, activeCandidates };
  }, [allNotes, folderPaths]);

  const noteIdRef = useRef<string>(note.id);
  const rawModeRef = useRef<boolean>(rawMode);
  const wikiLinkIndexRef = useRef<WikiLinkIndex>(wikiLinkIndex);
  const onOpenWikiLinkRef = useRef(onOpenWikiLink);
  const onChangeNoteRef = useRef(onChangeNote);
  const onToastRef = useRef(onToast);
  const onMarkdownFileDropRef = useRef(onMarkdownFileDrop);
  const isApplyingExternalRef = useRef(false);
  const isTitleFocusedRef = useRef(false);
  const titleFocusNoteIdRef = useRef<string | null>(null);
  const lastLoadedNoteIdRef = useRef<string | null>(null);
  const lastLoadedContentFlagRef = useRef<boolean>(false);
  const lastAppliedRawJsonRef = useRef<string>(note.content_json);
  const lastAppliedRawMdRef = useRef<string>(note.content_md);
  const lastEmittedJsonRef = useRef<string>(note.content_json);
  const lastEmittedMdRef = useRef<string>(note.content_md);
  const lastEmittedTitleRef = useRef<string>(note.title);
  const frontmatterBlockRef = useRef<string>(splitFrontmatter(note.content_md).rawBlock);
  const rawMarkdownRef = useRef<string>(note.content_md);
  const rawDirtyRef = useRef(false);
  const rawSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const syncFrontmatter = useCallback((markdown: string) => {
    const parsed = splitFrontmatter(markdown);
    frontmatterBlockRef.current = parsed.rawBlock;
    setFrontmatterProps(parsed.properties);
    return parsed;
  }, []);

  useEffect(() => {
    noteIdRef.current = note.id;
  }, [note.id]);

  useEffect(() => {
    rawModeRef.current = rawMode;
  }, [rawMode]);

  useEffect(() => {
    onOpenWikiLinkRef.current = onOpenWikiLink;
  }, [onOpenWikiLink]);

  useEffect(() => {
    onChangeNoteRef.current = onChangeNote;
  }, [onChangeNote]);

  useEffect(() => {
    onToastRef.current = onToast;
  }, [onToast]);

  useEffect(() => {
    onMarkdownFileDropRef.current = onMarkdownFileDrop;
  }, [onMarkdownFileDrop]);

  useEffect(() => {
    return () => {
      if (rawSyncTimerRef.current) {
        clearTimeout(rawSyncTimerRef.current);
        rawSyncTimerRef.current = null;
      }
      if (rawDirtyRef.current) {
        const targetId = lastLoadedNoteIdRef.current ?? noteIdRef.current;
        rawDirtyRef.current = false;
        if (targetId) {
          onChangeNoteRef.current(targetId, {
            content_md: rawMarkdownRef.current,
            content_json: '{}',
          });
        }
      }
    };
  }, []);

  const checkWideContent = useCallback((doc: JSONContent) => {
    let wide = false;
    const visit = (node: JSONContent) => {
      if (node.type === 'dataGrid' || node.type === 'table') {
        wide = true;
        return;
      }
      if (node.type === 'codeBlock') {
        const text = (node.content ?? []).map((c) => c.text ?? '').join('');
        if (text.split('\n').some((line) => line.length > 90)) {
          wide = true;
          return;
        }
      }
      if (node.content) {
        for (const child of node.content) {
          visit(child);
          if (wide) return;
        }
      }
    };
    visit(doc);
    setHasWideContent(wide);
  }, []);

  const editor = useEditor({
    extensions: [
      ScrollbarGuardExtension,
      StarterKit.configure({
        codeBlock: false,
        heading: { levels: [1, 2, 3] },
      }),
      ShikiCodeBlock.configure({ onToast: (msg) => onToastRef.current(msg) }),
      DataGridNode.configure({ onToast: (msg) => onToastRef.current(msg) }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({
        resizable: true,
        cellMinWidth: 56,
        HTMLAttributes: { class: 'mynotes-table' },
      }),
      TableRow,
      TableHeader,
      TableCell,
      PendingAwareImage.configure({
        allowBase64: false, // Enforce PRD §3.4 Strict Ban on Base64 Images
      }),
      Link.configure({
        openOnClick: true,
        autolink: true,
        HTMLAttributes: {
          rel: 'noopener noreferrer nofollow',
          target: '_blank',
        },
      }),
      Placeholder.configure({
        placeholder: 'Start writing, type "/" for blocks or "[[" to link notes…',
      }),
      Typography,
      WikiLinkNode.configure({
        onNavigate: (target, noteId) => {
          onOpenWikiLinkRef.current?.(target, noteId);
        },
        onHover: (payload) => {
          setHoverPreview(payload);
        },
        isResolved: (target, noteId) => {
          const idx = wikiLinkIndexRef.current;
          if (noteId && idx.activeById.has(noteId)) return true;
          const norm = normalizeWikiKey(target);
          if (!norm) return false;
          if (norm.includes('/') && idx.pathKeys.has(norm)) return true;
          if (idx.titleKeys.has(norm)) return true;
          const fuzzy = fuzzyWikiKey(target);
          if (fuzzy.length >= 2 && idx.fuzzyKeys.has(fuzzy)) return true;
          return false;
        },
      }),
      ExcelAndMediaExtension.configure({
        getNoteId: () => noteIdRef.current,
        onToast: (msg) => onToastRef.current(msg),
        onMarkdownFileDrop: (file) => onMarkdownFileDropRef.current(file),
      }),
    ],
    editorProps: {
      attributes: {
        class: 'mynotes-prose outline-none min-h-[55vh] pb-24',
      },
    },
    onUpdate({ editor: ed }) {
      if (isApplyingExternalRef.current) return;
      const json = ed.getJSON();
      const contentJson = JSON.stringify(json);
      const bodyMd = serializeTiptapToMarkdown(json);
      const contentMd = joinFrontmatter(frontmatterBlockRef.current, bodyMd);
      if (contentJson === lastEmittedJsonRef.current && contentMd === lastEmittedMdRef.current) {
        setIsInTable(ed.isActive('table'));
        return;
      }
      lastEmittedJsonRef.current = contentJson;
      lastEmittedMdRef.current = contentMd;
      rawMarkdownRef.current = contentMd;
      rawDirtyRef.current = false;
      setRawMarkdown(contentMd);
      setIsInTable(ed.isActive('table'));
      checkWideContent(json);
      onChangeNoteRef.current(noteIdRef.current, {
        content_json: contentJson,
        content_md: contentMd,
      });
    },
    onSelectionUpdate({ editor: ed }) {
      setIsInTable(ed.isActive('table'));
    },
    onTransaction({ editor: ed }) {
      setIsInTable(ed.isActive('table'));
    },
  });

  // Refresh WikiLink resolved/ghost decorations whenever the note/folder index changes
  useEffect(() => {
    wikiLinkIndexRef.current = wikiLinkIndex;
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(
      editor.state.tr
        .setMeta(wikiLinkResolutionPluginKey, wikiLinkIndex)
        .setMeta('addToHistory', false),
    );
  }, [editor, wikiLinkIndex]);

  // Clear hover preview card on note switch or raw mode toggle
  useEffect(() => {
    setHoverPreview(null);
  }, [note.id, rawMode]);

  // Clear hover preview card on editor scroll container scroll or window resize
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !hoverPreview) return;
    const clearHover = () => setHoverPreview(null);
    el.addEventListener('scroll', clearHover, { passive: true });
    window.addEventListener('resize', clearHover);
    return () => {
      el.removeEventListener('scroll', clearHover);
      window.removeEventListener('resize', clearHover);
    };
  }, [hoverPreview]);

  // Clear hover preview card if the hovered wikilink chip is removed during an editor update
  useEffect(() => {
    if (!editor || !hoverPreview) return;
    const handleEditorUpdate = () => {
      let found = false;
      editor.state.doc.descendants((node) => {
        if (found) return false;
        if (node.type.name === 'wikiLink') {
          const nodeTarget = String(node.attrs.target ?? '').trim();
          const nodeNoteId = typeof node.attrs.noteId === 'string' ? node.attrs.noteId : null;
          if (
            nodeTarget === hoverPreview.target &&
            (!hoverPreview.noteId || nodeNoteId === hoverPreview.noteId)
          ) {
            found = true;
            return false;
          }
        }
        return true;
      });
      if (!found) {
        setHoverPreview(null);
      }
    };
    editor.on('update', handleEditorUpdate);
    return () => {
      editor.off('update', handleEditorUpdate);
    };
  }, [editor, hoverPreview]);

  // Expose smooth scroll-to-heading for the Right Inspector Outline tab
  useEffect(() => {
    if (!scrollToHeadingRef) return;
    scrollToHeadingRef.current = (headingIndex: number) => {
      if (!editor || editor.isDestroyed) return;
      if (rawModeRef.current) {
        onToastRef.current('Switch to Visual mode to jump to a heading');
        return;
      }
      const headings = editor.view.dom.querySelectorAll('h1, h2, h3');
      const targetEl = headings[headingIndex] as HTMLElement | undefined;
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    };
    return () => {
      scrollToHeadingRef.current = null;
    };
  }, [editor, scrollToHeadingRef]);

  // Sync editor content only when switching notes, finishing lazy-load, or receiving genuine external updates (revision restore / cloud conflict resolution / sidebar rename)
  useEffect(() => {
    const isNoteSwitch = lastLoadedNoteIdRef.current !== note.id;
    const justFinishedLoading =
      lastLoadedNoteIdRef.current === note.id &&
      !lastLoadedContentFlagRef.current &&
      note.is_content_loaded;

    if (isNoteSwitch || justFinishedLoading) {
      if (rawSyncTimerRef.current) {
        clearTimeout(rawSyncTimerRef.current);
        rawSyncTimerRef.current = null;
      }
      if (isNoteSwitch) {
        const prevNoteId = lastLoadedNoteIdRef.current;
        if (rawDirtyRef.current && prevNoteId) {
          const dirtyMd = rawMarkdownRef.current;
          rawDirtyRef.current = false;
          onChangeNoteRef.current(prevNoteId, {
            content_md: dirtyMd,
            content_json: '{}',
          });
        }
        setManualWide(null);
        setHoverPreview(null);
      }
      rawDirtyRef.current = false;
      rawMarkdownRef.current = note.content_md;
      const { body: initialBody } = syncFrontmatter(note.content_md);
      setTitle(note.title);
      setRawMarkdown(note.content_md);

      // Do NOT mark refs as loaded until Tiptap editor instance exists so setContent is never skipped on mount
      if (!editor) return;

      lastLoadedNoteIdRef.current = note.id;
      lastLoadedContentFlagRef.current = note.is_content_loaded;
      lastEmittedTitleRef.current = note.title;
      lastAppliedRawJsonRef.current = note.content_json;
      lastAppliedRawMdRef.current = note.content_md;
      lastEmittedJsonRef.current = note.content_json;
      lastEmittedMdRef.current = note.content_md;

      if (!note.is_content_loaded) return;

      isApplyingExternalRef.current = true;
      const parsedJson = parseSafeJson(note.content_json);
      if (parsedJson) {
        editor.commands.setContent(parsedJson, false);
        lastEmittedJsonRef.current = JSON.stringify(editor.getJSON());
        checkWideContent(parsedJson);
      } else if (note.content_md) {
        editor.commands.setContent(initialBody ? parseMarkdownToTiptapHtml(initialBody) : '', false);
        const hydratedJson = editor.getJSON();
        lastEmittedJsonRef.current = JSON.stringify(hydratedJson);
        checkWideContent(hydratedJson);
      } else {
        editor.commands.setContent('', false);
        lastEmittedJsonRef.current = JSON.stringify(editor.getJSON());
        setHasWideContent(false);
      }
      setIsInTable(editor.isActive('table'));
      queueMicrotask(() => {
        isApplyingExternalRef.current = false;
      });
      return;
    }

    // Same note: sync external title rename (e.g., from Sidebar) without clobbering active typing
    if (!isTitleFocusedRef.current && note.title !== lastEmittedTitleRef.current) {
      lastEmittedTitleRef.current = note.title;
      setTitle(note.title);
    }

    // Same note: never clobber active unsaved raw Markdown edits on external sync
    if (rawDirtyRef.current || !editor || !note.is_content_loaded) return;

    const jsonChangedExternally =
      note.content_json !== lastAppliedRawJsonRef.current &&
      note.content_json !== lastEmittedJsonRef.current;
    const mdChangedWithEmptyJson =
      (!note.content_json || note.content_json === '{}') &&
      note.content_md !== lastEmittedMdRef.current;
    const mdChangedExternally =
      note.content_md !== lastAppliedRawMdRef.current &&
      note.content_md !== lastEmittedMdRef.current;

    // Same note: re-apply content if cloud/revision restore changed content_json or updated content_md with empty JSON
    if (jsonChangedExternally || mdChangedWithEmptyJson) {
      const currentEditorJson = JSON.stringify(editor.getJSON());
      if (mdChangedWithEmptyJson || note.content_json !== currentEditorJson) {
        lastAppliedRawJsonRef.current = note.content_json;
        lastAppliedRawMdRef.current = note.content_md;
        lastEmittedJsonRef.current = note.content_json;
        lastEmittedMdRef.current = note.content_md;
        rawMarkdownRef.current = note.content_md;
        const { body: externalBody } = syncFrontmatter(note.content_md);
        setRawMarkdown(note.content_md);
        isApplyingExternalRef.current = true;
        const parsedJson = parseSafeJson(note.content_json);
        if (parsedJson) {
          editor.commands.setContent(parsedJson, false);
          lastEmittedJsonRef.current = JSON.stringify(editor.getJSON());
          checkWideContent(parsedJson);
        } else if (note.content_md) {
          editor.commands.setContent(externalBody ? parseMarkdownToTiptapHtml(externalBody) : '', false);
          const hydratedJson = editor.getJSON();
          lastEmittedJsonRef.current = JSON.stringify(hydratedJson);
          checkWideContent(hydratedJson);
        } else {
          editor.commands.setContent('', false);
          lastEmittedJsonRef.current = JSON.stringify(editor.getJSON());
          setHasWideContent(false);
        }
        setIsInTable(editor.isActive('table'));
        queueMicrotask(() => {
          isApplyingExternalRef.current = false;
        });
      } else if (mdChangedExternally) {
        lastAppliedRawMdRef.current = note.content_md;
        lastEmittedMdRef.current = note.content_md;
        rawMarkdownRef.current = note.content_md;
        syncFrontmatter(note.content_md);
        setRawMarkdown(note.content_md);
      }
    } else if (mdChangedExternally) {
      // External frontmatter-only update (e.g. MCP agent updated YAML while body JSON stayed identical)
      lastAppliedRawMdRef.current = note.content_md;
      lastEmittedMdRef.current = note.content_md;
      rawMarkdownRef.current = note.content_md;
      syncFrontmatter(note.content_md);
      setRawMarkdown(note.content_md);
    }
  }, [note.id, note.version, note.is_content_loaded, note.title, note.content_json, note.content_md, editor, checkWideContent, syncFrontmatter]);

  // Apply edits made in Raw Markdown mode back into Tiptap only when actually modified
  const prevRawModeRef = useRef(rawMode);
  useEffect(() => {
    if (prevRawModeRef.current && !rawMode && editor && !editor.isDestroyed && rawDirtyRef.current) {
      if (rawSyncTimerRef.current) {
        clearTimeout(rawSyncTimerRef.current);
        rawSyncTimerRef.current = null;
      }
      const latestMd = rawMarkdownRef.current;
      const { body: rawBody } = syncFrontmatter(latestMd);
      rawDirtyRef.current = false;
      isApplyingExternalRef.current = true;
      const html = rawBody ? parseMarkdownToTiptapHtml(rawBody) : '';
      editor.commands.setContent(html, false);
      const json = editor.getJSON();
      const contentJson = JSON.stringify(json);
      lastAppliedRawMdRef.current = latestMd;
      lastEmittedJsonRef.current = contentJson;
      lastEmittedMdRef.current = latestMd;
      checkWideContent(json);
      onChangeNoteRef.current(noteIdRef.current, {
        content_json: contentJson,
        content_md: latestMd,
      });
      queueMicrotask(() => {
        isApplyingExternalRef.current = false;
      });
    }
    prevRawModeRef.current = rawMode;
  }, [rawMode, editor, checkWideContent, syncFrontmatter]);

  const handleTitleChange = (nextTitle: string) => {
    setTitle(nextTitle);
    if (nextTitle === lastEmittedTitleRef.current) return;
    lastEmittedTitleRef.current = nextTitle;
    onChangeNoteRef.current(noteIdRef.current, { title: nextTitle });
  };

  const handleInsertTable = useCallback(() => {
    if (!editor) return;
    if (editor.isActive('table')) {
      // Cannot nest a table inside another table — insert at end of document instead
      editor
        .chain()
        .focus('end')
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .run();
      return;
    }
    const ok = editor
      .chain()
      .focus()
      .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
      .run();
    if (!ok) {
      editor
        .chain()
        .focus('end')
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .run();
    }
  }, [editor]);

  const handleInsertDataGrid = useCallback(() => {
    if (!editor) return;
    editor
      .chain()
      .focus()
      .insertContent([
        {
          type: 'dataGrid',
          attrs: {
            title: 'Data Grid',
            columns: ['Column A', 'Column B', 'Column C'],
            rows: [
              ['', '', ''],
              ['', '', ''],
            ],
          },
        },
        { type: 'paragraph' },
      ])
      .run();
  }, [editor]);

  const handleInsertFlowchart = useCallback(() => {
    if (!editor) return;
    editor
      .chain()
      .focus()
      .insertContent([
        {
          type: 'codeBlock',
          attrs: { language: 'mermaid' },
          content: [{ type: 'text', text: MERMAID_TEMPLATES[0].code }],
        },
        { type: 'paragraph' },
      ])
      .run();
    onToast('Inserted Flowchart (Mermaid) diagram');
  }, [editor, onToast]);

  const handleRawMarkdownChange = (nextMd: string) => {
    setRawMarkdown(nextMd);
    rawMarkdownRef.current = nextMd;
    rawDirtyRef.current = true;
    const targetNoteId = noteIdRef.current;
    // Immediately invalidate content_json so switching notes or closing tab within 900ms never loads stale Visual JSON
    lastEmittedJsonRef.current = '{}';
    lastEmittedMdRef.current = nextMd;
    onChangeNoteRef.current(targetNoteId, { content_md: nextMd, content_json: '{}' });

    if (rawSyncTimerRef.current) {
      clearTimeout(rawSyncTimerRef.current);
    }
    if (editor) {
      // Debounce Tiptap JSON mirror rebuild so typing in large Raw .md docs stays 60 FPS
      rawSyncTimerRef.current = setTimeout(() => {
        rawSyncTimerRef.current = null;
        if (noteIdRef.current !== targetNoteId || !rawDirtyRef.current || editor.isDestroyed) {
          return;
        }
        const latestMd = rawMarkdownRef.current;
        const { body: rawBody } = syncFrontmatter(latestMd);
        const html = rawBody ? parseMarkdownToTiptapHtml(rawBody) : '';
        isApplyingExternalRef.current = true;
        editor.commands.setContent(html, false);
        const json = editor.getJSON();
        const contentJson = JSON.stringify(json);
        lastAppliedRawMdRef.current = latestMd;
        lastEmittedJsonRef.current = contentJson;
        lastEmittedMdRef.current = latestMd;
        rawDirtyRef.current = false;
        checkWideContent(json);
        onChangeNoteRef.current(targetNoteId, { content_md: latestMd, content_json: contentJson });
        queueMicrotask(() => {
          isApplyingExternalRef.current = false;
        });
      }, 900);
    }
  };

  const handleAddTag = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = tagInput.trim().replace(/^#/, '').slice(0, 36);
    if (!cleaned) return;
    if (!note.tags.some((t) => t.toLowerCase() === cleaned.toLowerCase())) {
      onChangeNoteRef.current(noteIdRef.current, { tags: [...note.tags, cleaned] });
    }
    setTagInput('');
  };

  const handleRemoveTag = (tagToRemove: string) => {
    onChangeNoteRef.current(noteIdRef.current, {
      tags: note.tags.filter((t) => t !== tagToRemove),
    });
  };

  const handleTriggerImageUpload = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !editor) return;

    const targetNoteId = note.id;
    onToast('Compressing image to WebP…');
    try {
      const result = await uploadOrQueueImage(targetNoteId, file, file.name);
      if (noteIdRef.current !== targetNoteId || editor.isDestroyed) {
        onToast(
          result.isPending
            ? 'Image queued offline for previous note'
            : 'Image uploaded for previous note',
        );
        return;
      }
      editor
        .chain()
        .focus()
        .setImage({ src: result.src, alt: file.name.replace(/\.[^/.]+$/, '') })
        .run();
      onToast(
        result.isPending
          ? 'Image queued offline (WebP) for R2 upload'
          : 'Image uploaded as WebP to R2',
      );
    } catch (err) {
      console.error('[NoteEditor] Image upload failed:', err);
      onToast(
        err instanceof Error && err.message
          ? `Image upload failed: ${err.message}`
          : 'Failed to upload image',
      );
    }
  };

  const handleCopySmallTableMd = async () => {
    const extracted = extractCurrentTableMatrix(editor);
    if (!extracted) return;
    try {
      await navigator.clipboard.writeText(tableToMarkdown(extracted.columns, extracted.rows));
      onToast('Table copied as Markdown');
    } catch (err) {
      console.error('[NoteEditor] Copy table Markdown failed:', err);
      onToast('Failed to copy table as Markdown');
    }
  };

  const handleDownloadSmallTableCsv = () => {
    const extracted = extractCurrentTableMatrix(editor);
    if (!extracted) return;
    const csv = tableToCsv(extracted.columns, extracted.rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(title || 'table').replace(/[^a-zA-Z0-9._-]/g, '_')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onToast('Table downloaded as .csv');
  };

  const wordCount = useMemo(() => {
    const trimmed = rawMarkdown.trim();
    if (!trimmed) return 0;
    return trimmed.split(/\s+/).length;
  }, [rawMarkdown]);

  const isExpandedWidth = manualWide !== null ? manualWide : hasWideContent;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Hidden file picker for WebP image upload */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handleFileInputChange}
        className="hidden"
      />

      {/* Compact Formatting & Mode Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-base)]/80 px-4 py-1.5 backdrop-blur-xs">
        <div className="flex flex-wrap items-center gap-0.5">
          {!rawMode && editor && (
            <>
              <ToolbarButton
                active={editor.isActive('heading', { level: 1 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
                label="Heading 1"
              >
                <Heading1 className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive('heading', { level: 2 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
                label="Heading 2"
              >
                <Heading2 className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarDivider />
              <ToolbarButton
                active={editor.isActive('bold')}
                onClick={() => editor.chain().focus().toggleBold().run()}
                label="Bold"
              >
                <Bold className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive('italic')}
                onClick={() => editor.chain().focus().toggleItalic().run()}
                label="Italic"
              >
                <Italic className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarDivider />
              <ToolbarButton
                active={editor.isActive('bulletList')}
                onClick={() => editor.chain().focus().toggleBulletList().run()}
                label="Bullet list"
              >
                <List className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive('taskList')}
                onClick={() => editor.chain().focus().toggleTaskList().run()}
                label="Checklist"
              >
                <CheckSquare className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive('blockquote')}
                onClick={() => editor.chain().focus().toggleBlockquote().run()}
                label="Blockquote"
              >
                <Quote className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarDivider />
              <ToolbarButton
                active={editor.isActive('codeBlock')}
                onClick={() => editor.chain().focus().toggleCodeBlock({ language: 'auto' }).run()}
                label="Code block (Shiki)"
              >
                <Code2 className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive('codeBlock', { language: 'mermaid' })}
                onClick={handleInsertFlowchart}
                label="Insert Flowchart (Mermaid diagram)"
              >
                <Workflow className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive('table')}
                onClick={handleInsertTable}
                label="Insert interactive table"
              >
                <TableIcon className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={false}
                onClick={handleInsertDataGrid}
                label="Insert Virtualized Data Grid (60 FPS)"
              >
                <Sheet className="h-4 w-4" />
              </ToolbarButton>
              <ToolbarButton
                active={false}
                onClick={handleTriggerImageUpload}
                label="Upload image (WebP to R2)"
              >
                <ImageIcon className="h-4 w-4" />
              </ToolbarButton>
            </>
          )}

          {rawMode && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
              <FileCode2 className="h-4 w-4 text-[var(--accent)]" />
              Raw Markdown Editor
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="hidden font-mono text-[11px] text-[var(--text-muted)] md:inline">
            {wordCount.toLocaleString()} words · v{note.version}
          </span>

          <button
            type="button"
            onClick={() => setManualWide((prev) => !(prev ?? hasWideContent))}
            title={isExpandedWidth ? 'Center reading width (860px)' : 'Expand full width'}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {isExpandedWidth ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={onToggleRawMode}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
              rawMode
                ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--accent)]'
                : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            <span>{rawMode ? 'Visual' : 'Raw .md'}</span>
          </button>
        </div>
      </div>

      {/* Contextual Table Action Bar when cursor is inside a Tiptap Table (<= 50 rows) */}
      {!rawMode && editor && isInTable && (
        <div
          onMouseDown={(e) => e.preventDefault()}
          className="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--surface-code-header)] px-4 py-1.5 text-xs"
        >
          <span className="mr-1 font-medium text-[var(--text-muted)]">Table:</span>
          <button
            type="button"
            onClick={() => editor.chain().focus().addRowAfter().run()}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Rows3 className="h-3.5 w-3.5" /> +Row
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().deleteRow().run()}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            -Row
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().addColumnAfter().run()}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Columns3 className="h-3.5 w-3.5" /> +Col
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().deleteColumn().run()}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            -Col
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().toggleHeaderRow().run()}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            Toggle Header
          </button>
          <div className="mx-1 h-4 w-px bg-[var(--border-subtle)]" />
          <button
            type="button"
            title="Scroll to first column"
            onClick={() => {
              const { $from } = editor.state.selection;
              const domAt = editor.view.domAtPos($from.pos);
              const base =
                domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
              const wrapper = base?.closest('.tableWrapper') as HTMLElement | null;
              wrapper?.scrollTo({ left: 0, behavior: 'smooth' });
            }}
            className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronsLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Start</span>
          </button>
          <button
            type="button"
            title="Scroll to last column"
            onClick={() => {
              const { $from } = editor.state.selection;
              const domAt = editor.view.domAtPos($from.pos);
              const base =
                domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
              const wrapper = base?.closest('.tableWrapper') as HTMLElement | null;
              if (wrapper) {
                wrapper.scrollTo({ left: wrapper.scrollWidth, behavior: 'smooth' });
              }
            }}
            className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <span className="hidden sm:inline">End</span>
            <ChevronsRight className="h-3.5 w-3.5" />
          </button>
          <div className="mx-1 h-4 w-px bg-[var(--border-subtle)]" />
          <button
            type="button"
            onClick={handleCopySmallTableMd}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Copy className="h-3.5 w-3.5" /> Copy Markdown
          </button>
          <button
            type="button"
            onClick={handleDownloadSmallTableCsv}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Download className="h-3.5 w-3.5" /> .csv
          </button>
          <button
            type="button"
            title="Convert table to filterable Data Grid"
            onClick={() => {
              const extracted = extractCurrentTableMatrix(editor);
              if (!extracted) return;
              editor
                .chain()
                .focus()
                .deleteRange({ from: extracted.from, to: extracted.to })
                .insertContentAt(extracted.from, {
                  type: 'dataGrid',
                  attrs: {
                    title: `${title || 'Table'} (${extracted.rows.length} rows)`,
                    columns: extracted.columns,
                    rows: extracted.rows,
                  },
                })
                .run();
              onToast('Converted table to filterable Data Grid');
            }}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Sheet className="h-3.5 w-3.5" /> Grid
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().deleteTable().run()}
            className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-red-500 hover:bg-red-500/10"
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete Table
          </button>
        </div>
      )}

      {/* Main Scrollable Writing Canvas (860px default, auto-expands full-width for wide tables/code) */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-5 py-8 sm:px-10">
        <div
          className={`mx-auto w-full transition-[max-width] duration-200 ${
            isExpandedWidth ? 'max-w-full' : 'max-w-[860px]'
          }`}
        >
          {/* Note Title */}
          <input
            type="text"
            value={title}
            onFocus={() => {
              isTitleFocusedRef.current = true;
              titleFocusNoteIdRef.current = note.id;
            }}
            onBlur={(e) => {
              isTitleFocusedRef.current = false;
              const targetNoteId = titleFocusNoteIdRef.current ?? note.id;
              titleFocusNoteIdRef.current = null;
              if (noteIdRef.current !== targetNoteId) return;
              const currentValue = e.currentTarget.value;
              const normalized = currentValue.trim() || 'Untitled';
              if (normalized !== currentValue) {
                setTitle(normalized);
                lastEmittedTitleRef.current = normalized;
                onChangeNoteRef.current(targetNoteId, { title: normalized });
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                editor?.commands.focus('start');
              }
            }}
            onChange={(e) => handleTitleChange(e.target.value)}
            placeholder="Untitled note"
            aria-label="Note title"
            className="mb-3 w-full bg-transparent font-display text-3xl font-bold tracking-tight text-[var(--text-primary)] placeholder:text-[var(--text-muted)]/60 outline-none sm:text-4xl"
          />

          {/* Tags Strip */}
          <div className="mb-6 flex flex-wrap items-center gap-1.5">
            <Tag className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            {note.tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2.5 py-0.5 text-xs font-medium text-[var(--text-secondary)]"
              >
                #{tag}
                <button
                  type="button"
                  onClick={() => handleRemoveTag(tag)}
                  aria-label={`Remove tag ${tag}`}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            <form onSubmit={handleAddTag} className="inline-flex items-center">
              <input
                type="text"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                placeholder="Add tag…"
                aria-label="Add tag"
                className="w-24 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:w-32"
              />
              {tagInput.trim() && (
                <button
                  type="submit"
                  aria-label="Confirm tag"
                  className="rounded p-0.5 text-[var(--accent)] hover:bg-[var(--surface-hover)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              )}
            </form>
          </div>

          {!rawMode && note.is_content_loaded && frontmatterProps.length > 0 && (
            <FrontmatterProperties
              properties={frontmatterProps}
              onEditRaw={onToggleRawMode}
            />
          )}

          {!note.is_content_loaded ? (
            contentLoadFailed ? (
              <div
                role="alert"
                className="my-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-sidebar)] p-5 text-center text-xs text-[var(--text-secondary)]"
              >
                <p className="font-medium text-[var(--text-primary)]">
                  {isOffline
                    ? 'Anda sedang offline dan isi catatan ini belum tersimpan di perangkat ini.'
                    : 'Gagal memuat isi catatan dari server.'}
                </p>
                {onRetryLoadContent && (
                  <button
                    type="button"
                    onClick={onRetryLoadContent}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"
                  >
                    Coba Muat Ulang
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-3 py-8">
                <div className="h-4 w-3/4 animate-pulse rounded bg-[var(--surface-hover)]" />
                <div className="h-4 w-1/2 animate-pulse rounded bg-[var(--surface-hover)]" />
                <div className="h-4 w-5/6 animate-pulse rounded bg-[var(--surface-hover)]" />
              </div>
            )
          ) : rawMode ? (
            <textarea
              value={rawMarkdown}
              onChange={(e) => handleRawMarkdownChange(e.target.value)}
              spellCheck={false}
              aria-label="Raw Markdown content"
              placeholder="# Write raw Markdown here…"
              className="min-h-[65vh] w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-code)] p-5 font-mono text-[13.5px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          ) : (
            editor && (
              <>
                <EditorContent editor={editor} />
                <SlashCommandOverlay
                  editor={editor}
                  triggerImageUpload={handleTriggerImageUpload}
                />
                <WikiLinkSuggestionOverlay
                  editor={editor}
                  currentNoteId={note.id}
                  notes={allNotes}
                  folderPaths={folderPaths}
                />
                {hoverPreview && (
                  <WikiLinkHoverCard
                    payload={hoverPreview}
                    wikiLinkIndex={wikiLinkIndex}
                    folderPaths={folderPaths}
                    currentFolderId={note.folder_id}
                  />
                )}
              </>
            )
          )}
        </div>
      </div>
    </div>
  );
}

function WikiLinkHoverCard({
  payload,
  wikiLinkIndex,
  folderPaths,
  currentFolderId,
}: {
  payload: WikiLinkHoverPayload;
  wikiLinkIndex: WikiLinkIndex;
  folderPaths: Map<string, string>;
  currentFolderId: string | null;
}) {
  const resolved = useMemo(() => {
    if (payload.noteId) {
      const byId = wikiLinkIndex.activeById.get(payload.noteId);
      if (byId) return byId;
    }
    return resolveWikiLinkTarget(payload.target, wikiLinkIndex.activeCandidates, currentFolderId);
  }, [wikiLinkIndex, currentFolderId, payload.noteId, payload.target]);

  const folderPath = resolved?.folder_id ? folderPaths.get(resolved.folder_id) ?? '' : '';
  const para = classifyParaCategory(folderPath, resolved?.title ?? payload.target);
  const color = PARA_COLORS[para];
  const excerpt = resolved
    ? resolved.is_content_loaded
      ? buildNoteExcerpt(resolved.content_md, 170) || 'Catatan masih kosong.'
      : 'Klik untuk membuka catatan ini.'
    : 'Catatan belum dibuat — klik tautan untuk langsung membuatnya.';

  const left = Math.max(12, Math.min(payload.rect.left, window.innerWidth - 300));
  const flipAbove = payload.rect.bottom + 140 > window.innerHeight && payload.rect.top > 120;
  const positionStyle: React.CSSProperties = flipAbove
    ? { left, bottom: Math.max(12, window.innerHeight - payload.rect.top + 8) }
    : { left, top: Math.max(12, payload.rect.bottom + 8) };

  return (
    <div
      style={positionStyle}
      className="pointer-events-none fixed z-50 w-72 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-3 shadow-2xl"
    >
      <div className="flex items-center gap-2">
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{
            backgroundColor: resolved ? color.fill : 'transparent',
            border: resolved ? 'none' : '1.5px dashed var(--text-muted)',
            boxShadow: resolved ? `0 0 8px ${color.glow}` : 'none',
          }}
        />
        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
          {resolved?.title || payload.target}
        </span>
      </div>
      {folderPath && (
        <div className="mt-1 truncate text-[10px] font-medium text-[var(--text-muted)]">
          {folderPath}
        </div>
      )}
      <p className="mt-1.5 line-clamp-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
        {excerpt}
      </p>
      {resolved && resolved.tags.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {resolved.tags.slice(0, 4).map((t) => (
            <span
              key={t}
              className="rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--text-muted)]"
            >
              #{t}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function ToolbarButton({
  active,
  onClick,
  label,
  children,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={`rounded-md p-1.5 transition-colors ${
        active
          ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
      }`}
    >
      {children}
    </button>
  );
}

function ToolbarDivider() {
  return <span className="mx-1 h-4 w-px bg-[var(--border-subtle)]" aria-hidden="true" />;
}
