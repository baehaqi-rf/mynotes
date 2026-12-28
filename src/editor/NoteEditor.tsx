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
  X,
} from 'lucide-react';
import {
  buildNoteExcerpt,
  classifyParaCategory,
  PARA_COLORS,
  resolveWikiLinkTarget,
} from '@shared/wikilinks';
import type { LocalNote } from '@/db/dexie';
import { ShikiCodeBlock } from '@/editor/CodeBlockNode';
import { DataGridNode } from '@/editor/DataGridNode';
import { ExcelAndMediaExtension } from '@/editor/ExcelAndMediaPlugin';
import { PendingAwareImage } from '@/editor/PendingImageNode';
import { SlashCommandOverlay } from '@/editor/SlashCommandMenu';
import { WikiLinkNode, type WikiLinkHoverPayload } from '@/editor/WikiLinkExtension';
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
} | null {
  if (!editor) return null;
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name === 'table') {
      const matrix: string[][] = [];
      node.forEach((rowNode) => {
        const rowCells: string[] = [];
        rowNode.forEach((cellNode) => {
          rowCells.push(cellNode.textContent.trim());
        });
        matrix.push(rowCells);
      });
      if (matrix.length === 0) return null;
      const [header, ...body] = matrix;
      return { columns: header, rows: body };
    }
  }
  return null;
}

const EMPTY_FOLDER_PATHS = new Map<string, string>();
const EMPTY_NOTES: LocalNote[] = [];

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

  const noteIdRef = useRef<string>(note.id);
  const noteFolderIdRef = useRef<string | null>(note.folder_id);
  const allNotesRef = useRef<LocalNote[]>(allNotes);
  const folderPathsRef = useRef<Map<string, string>>(folderPaths);
  const onOpenWikiLinkRef = useRef(onOpenWikiLink);
  const onChangeNoteRef = useRef(onChangeNote);
  const onToastRef = useRef(onToast);
  const onMarkdownFileDropRef = useRef(onMarkdownFileDrop);
  const isApplyingExternalRef = useRef(false);
  const isTitleFocusedRef = useRef(false);
  const lastLoadedNoteIdRef = useRef<string | null>(null);
  const lastLoadedContentFlagRef = useRef<boolean>(false);
  const lastEmittedJsonRef = useRef<string>(note.content_json);
  const lastEmittedTitleRef = useRef<string>(note.title);
  const rawDirtyRef = useRef(false);
  const rawSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    noteIdRef.current = note.id;
    noteFolderIdRef.current = note.folder_id;
  }, [note.id, note.folder_id]);

  useEffect(() => {
    allNotesRef.current = allNotes;
  }, [allNotes]);

  useEffect(() => {
    folderPathsRef.current = folderPaths;
  }, [folderPaths]);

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
        cellMinWidth: 120,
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
          const active = allNotesRef.current.filter((n) => n.deleted_at === null);
          if (noteId && active.some((n) => n.id === noteId)) return true;
          const candidates = active.map((n) => ({
            id: n.id,
            title: n.title,
            folder_id: n.folder_id,
            folder_path: n.folder_id ? folderPathsRef.current.get(n.folder_id) ?? '' : '',
          }));
          return Boolean(resolveWikiLinkTarget(target, candidates, noteFolderIdRef.current));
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
      const contentMd = serializeTiptapToMarkdown(json);
      lastEmittedJsonRef.current = contentJson;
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

  // Expose smooth scroll-to-heading for the Right Inspector Outline tab
  useEffect(() => {
    if (!scrollToHeadingRef) return;
    scrollToHeadingRef.current = (headingIndex: number) => {
      if (!editor) return;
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
      rawDirtyRef.current = false;
      setTitle(note.title);
      setRawMarkdown(note.content_md);

      // Do NOT mark refs as loaded until Tiptap editor instance exists so setContent is never skipped on mount
      if (!editor) return;

      lastLoadedNoteIdRef.current = note.id;
      lastLoadedContentFlagRef.current = note.is_content_loaded;
      lastEmittedTitleRef.current = note.title;
      lastEmittedJsonRef.current = note.content_json;

      if (!note.is_content_loaded) return;

      isApplyingExternalRef.current = true;
      const parsedJson = parseSafeJson(note.content_json);
      if (parsedJson) {
        editor.commands.setContent(parsedJson, false);
        checkWideContent(parsedJson);
      } else if (note.content_md) {
        editor.commands.setContent(parseMarkdownToTiptapHtml(note.content_md), false);
        checkWideContent(editor.getJSON());
      } else {
        editor.commands.setContent('', false);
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

    // Same note: only re-apply Tiptap content if cloud/revision restore actually changed content_json
    if (editor && note.is_content_loaded && note.content_json !== lastEmittedJsonRef.current) {
      const currentEditorJson = JSON.stringify(editor.getJSON());
      if (note.content_json !== currentEditorJson) {
        lastEmittedJsonRef.current = note.content_json;
        setRawMarkdown(note.content_md);
        rawDirtyRef.current = false;
        isApplyingExternalRef.current = true;
        const parsedJson = parseSafeJson(note.content_json);
        if (parsedJson) {
          editor.commands.setContent(parsedJson, false);
          checkWideContent(parsedJson);
        } else if (note.content_md) {
          editor.commands.setContent(parseMarkdownToTiptapHtml(note.content_md), false);
          checkWideContent(editor.getJSON());
        }
        setIsInTable(editor.isActive('table'));
        queueMicrotask(() => {
          isApplyingExternalRef.current = false;
        });
      }
    }
  }, [note.id, note.version, note.is_content_loaded, note.title, note.content_json, note.content_md, editor, checkWideContent]);

  // Apply edits made in Raw Markdown mode back into Tiptap only when actually modified
  const prevRawModeRef = useRef(rawMode);
  useEffect(() => {
    if (prevRawModeRef.current && !rawMode && editor && rawDirtyRef.current) {
      if (rawSyncTimerRef.current) {
        clearTimeout(rawSyncTimerRef.current);
        rawSyncTimerRef.current = null;
      }
      rawDirtyRef.current = false;
      isApplyingExternalRef.current = true;
      const html = parseMarkdownToTiptapHtml(rawMarkdown);
      editor.commands.setContent(html, false);
      const json = editor.getJSON();
      const contentJson = JSON.stringify(json);
      lastEmittedJsonRef.current = contentJson;
      checkWideContent(json);
      onChangeNoteRef.current(noteIdRef.current, {
        content_json: contentJson,
        content_md: rawMarkdown,
      });
      queueMicrotask(() => {
        isApplyingExternalRef.current = false;
      });
    }
    prevRawModeRef.current = rawMode;
  }, [rawMode, rawMarkdown, editor, checkWideContent]);

  const handleTitleChange = (nextTitle: string) => {
    setTitle(nextTitle);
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

  const handleRawMarkdownChange = (nextMd: string) => {
    setRawMarkdown(nextMd);
    rawDirtyRef.current = true;
    const targetNoteId = noteIdRef.current;
    onChangeNoteRef.current(targetNoteId, { content_md: nextMd });

    if (rawSyncTimerRef.current) {
      clearTimeout(rawSyncTimerRef.current);
    }
    if (editor) {
      // Debounce Tiptap JSON mirror rebuild so typing in large Raw .md docs stays 60 FPS
      rawSyncTimerRef.current = setTimeout(() => {
        rawSyncTimerRef.current = null;
        if (noteIdRef.current !== targetNoteId || !rawDirtyRef.current) return;
        const html = parseMarkdownToTiptapHtml(nextMd);
        isApplyingExternalRef.current = true;
        editor.commands.setContent(html, false);
        const json = editor.getJSON();
        const contentJson = JSON.stringify(json);
        lastEmittedJsonRef.current = contentJson;
        isApplyingExternalRef.current = false;
        onChangeNoteRef.current(targetNoteId, { content_md: nextMd, content_json: contentJson });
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

    onToast('Compressing image to WebP…');
    const result = await uploadOrQueueImage(note.id, file, file.name);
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
  };

  const handleCopySmallTableMd = async () => {
    const extracted = extractCurrentTableMatrix(editor);
    if (!extracted) return;
    await navigator.clipboard.writeText(tableToMarkdown(extracted.columns, extracted.rows));
    onToast('Table copied as Markdown');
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
            onClick={() => editor.chain().focus().deleteTable().run()}
            className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-red-500 hover:bg-red-500/10"
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete Table
          </button>
        </div>
      )}

      {/* Main Scrollable Writing Canvas (860px default, auto-expands full-width for wide tables/code) */}
      <div className="flex-1 overflow-y-auto px-5 py-8 sm:px-10">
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
            }}
            onBlur={() => {
              isTitleFocusedRef.current = false;
              const normalized = title.trim() || 'Untitled';
              if (normalized !== title) {
                setTitle(normalized);
                lastEmittedTitleRef.current = normalized;
                onChangeNoteRef.current(noteIdRef.current, { title: normalized });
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
                    allNotes={allNotes}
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
  allNotes,
  folderPaths,
  currentFolderId,
}: {
  payload: WikiLinkHoverPayload;
  allNotes: LocalNote[];
  folderPaths: Map<string, string>;
  currentFolderId: string | null;
}) {
  const activeNotes = useMemo(() => allNotes.filter((n) => n.deleted_at === null), [allNotes]);
  const resolved = useMemo(() => {
    if (payload.noteId) {
      const byId = activeNotes.find((n) => n.id === payload.noteId);
      if (byId) return byId;
    }
    const candidates = activeNotes.map((n) => ({
      ...n,
      folder_path: n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '',
    }));
    return resolveWikiLinkTarget(payload.target, candidates, currentFolderId);
  }, [activeNotes, currentFolderId, folderPaths, payload.noteId, payload.target]);

  const folderPath = resolved?.folder_id ? folderPaths.get(resolved.folder_id) ?? '' : '';
  const para = classifyParaCategory(folderPath, resolved?.title ?? payload.target);
  const color = PARA_COLORS[para];
  const excerpt = resolved
    ? resolved.is_content_loaded
      ? buildNoteExcerpt(resolved.content_md, 170) || 'Catatan masih kosong.'
      : 'Klik untuk membuka catatan ini.'
    : 'Catatan belum dibuat — klik tautan untuk langsung membuatnya.';

  const left = Math.min(Math.max(payload.rect.left, 12), window.innerWidth - 310);
  const top =
    payload.rect.bottom + 140 > window.innerHeight
      ? Math.max(12, payload.rect.top - 128)
      : payload.rect.bottom + 8;

  return (
    <div
      style={{ left, top }}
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
