import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/core';
import {
  CheckSquare,
  Code2,
  GitBranch,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  List,
  ListOrdered,
  Minus,
  Quote,
  Sheet,
  Table,
  Workflow,
} from 'lucide-react';
import { MERMAID_TEMPLATES } from '@/editor/mermaidUtils';

export interface SlashCommandItem {
  id: string;
  title: string;
  description: string;
  keywords: string[];
  icon: React.ComponentType<{ className?: string }>;
  action: (editor: Editor, triggerImageUpload: () => void) => void;
}

function insertMermaidTemplate(editor: Editor, templateId: string) {
  const tpl = MERMAID_TEMPLATES.find((t) => t.id === templateId) ?? MERMAID_TEMPLATES[0];
  editor
    .chain()
    .focus()
    .insertContent([
      {
        type: 'codeBlock',
        attrs: { language: 'mermaid' },
        content: [{ type: 'text', text: tpl.code }],
      },
      { type: 'paragraph' },
    ])
    .run();
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: 'h1',
    title: 'Heading 1',
    description: 'Large section heading',
    keywords: ['h1', 'title', 'heading'],
    icon: Heading1,
    action: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run(),
  },
  {
    id: 'h2',
    title: 'Heading 2',
    description: 'Medium subsection heading',
    keywords: ['h2', 'subtitle', 'heading'],
    icon: Heading2,
    action: (editor) => editor.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  {
    id: 'h3',
    title: 'Heading 3',
    description: 'Small heading',
    keywords: ['h3', 'heading'],
    icon: Heading3,
    action: (editor) => editor.chain().focus().toggleHeading({ level: 3 }).run(),
  },
  {
    id: 'checklist',
    title: 'Checklist',
    description: 'Interactive to-do list (- [ ])',
    keywords: ['todo', 'task', 'check', 'checkbox'],
    icon: CheckSquare,
    action: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
  {
    id: 'bullet',
    title: 'Bullet List',
    description: 'Simple unordered list',
    keywords: ['ul', 'list', 'bullet'],
    icon: List,
    action: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    id: 'ordered',
    title: 'Numbered List',
    description: 'Ordered list with numbers',
    keywords: ['ol', 'number', 'list'],
    icon: ListOrdered,
    action: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    id: 'flowchart',
    title: 'Flowchart (Mermaid)',
    description: 'Diagram alur kotak & panah untuk PRD',
    keywords: ['mermaid', 'flowchart', 'flow', 'diagram', 'alur', 'prd', 'kotak'],
    icon: Workflow,
    action: (editor) => insertMermaidTemplate(editor, 'flowchart'),
  },
  {
    id: 'sequence',
    title: 'Sequence Diagram (Mermaid)',
    description: 'Alur interaksi user, API, dan database',
    keywords: ['sequence', 'mermaid', 'api', 'diagram', 'alur'],
    icon: GitBranch,
    action: (editor) => insertMermaidTemplate(editor, 'sequence'),
  },
  {
    id: 'erd',
    title: 'ERD Diagram (Mermaid)',
    description: 'Diagram relasi tabel database',
    keywords: ['erd', 'database', 'schema', 'mermaid', 'diagram'],
    icon: Table,
    action: (editor) => insertMermaidTemplate(editor, 'erd'),
  },
  {
    id: 'code',
    title: 'Code Block',
    description: 'Syntax-highlighted code with Shiki',
    keywords: ['code', 'snippet', 'shiki', 'pre'],
    icon: Code2,
    action: (editor) => editor.chain().focus().toggleCodeBlock({ language: 'auto' }).run(),
  },
  {
    id: 'table',
    title: 'Table (≤ 250 rows)',
    description: 'Interactive 3×3 Markdown table',
    keywords: ['table', 'excel', 'grid'],
    icon: Table,
    action: (editor) =>
      editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: 'datagrid',
    title: 'Virtualized Data Grid',
    description: '60 FPS TanStack Table for large datasets',
    keywords: ['datagrid', 'spreadsheet', 'xlsx', 'csv', 'big table'],
    icon: Sheet,
    action: (editor) =>
      editor
        .chain()
        .focus()
        .insertContent([
          {
            type: 'dataGrid',
            attrs: {
              title: 'Data Grid',
              columns: ['Column A', 'Column B', 'Column C', 'Column D'],
              rows: [
                ['', '', '', ''],
                ['', '', '', ''],
                ['', '', '', ''],
              ],
            },
          },
          { type: 'paragraph' },
        ])
        .run(),
  },
  {
    id: 'quote',
    title: 'Blockquote',
    description: 'Highlighted quote or callout',
    keywords: ['quote', 'blockquote', 'callout'],
    icon: Quote,
    action: (editor) => editor.chain().focus().toggleBlockquote().run(),
  },
  {
    id: 'divider',
    title: 'Divider',
    description: 'Horizontal rule separator',
    keywords: ['hr', 'line', 'divider', 'separator'],
    icon: Minus,
    action: (editor) => editor.chain().focus().setHorizontalRule().run(),
  },
  {
    id: 'image',
    title: 'Upload Image (WebP → R2)',
    description: 'Compress to WebP and store in Cloudflare R2',
    keywords: ['image', 'img', 'photo', 'picture', 'upload'],
    icon: ImageIcon,
    action: (_editor, triggerImageUpload) => triggerImageUpload(),
  },
];

interface SlashMenuProps {
  editor: Editor;
  triggerImageUpload: () => void;
}

export function SlashCommandOverlay({ editor, triggerImageUpload }: SlashMenuProps) {
  const [menuState, setMenuState] = useState<{
    open: boolean;
    query: string;
    rangeFrom: number;
    rangeTo: number;
    top: number;
    left: number;
  }>({
    open: false,
    query: '',
    rangeFrom: 0,
    rangeTo: 0,
    top: 0,
    left: 0,
  });
  const [selectedIndex, setSelectedIndex] = useState(0);

  const filtered = SLASH_COMMANDS.filter((item) => {
    if (!menuState.query) return true;
    const q = menuState.query.toLowerCase();
    return (
      item.title.toLowerCase().includes(q) ||
      item.keywords.some((kw) => kw.includes(q))
    );
  });

  const executeItem = (item: SlashCommandItem) => {
    editor
      .chain()
      .focus()
      .deleteRange({ from: menuState.rangeFrom, to: menuState.rangeTo })
      .run();
    item.action(editor, triggerImageUpload);
    setMenuState((prev) => ({ ...prev, open: false }));
  };

  useEffect(() => {
    const updateMenu = () => {
      const { state, view } = editor;
      const { selection } = state;
      if (!selection.empty) {
        setMenuState((prev) => (prev.open ? { ...prev, open: false } : prev));
        return;
      }

      const $from = selection.$from;
      // Do not trigger inside code blocks
      if ($from.parent.type.name === 'codeBlock') {
        setMenuState((prev) => (prev.open ? { ...prev, open: false } : prev));
        return;
      }

      const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
      const match = textBefore.match(/(?:^|\s)\/([a-zA-Z0-9_-]*)$/);

      if (!match) {
        setMenuState((prev) => (prev.open ? { ...prev, open: false } : prev));
        return;
      }

      const query = match[1] ?? '';
      const slashOffset = match[0].lastIndexOf('/');
      const matchStart = textBefore.length - match[0].length + slashOffset;
      const rangeFrom = $from.start() + matchStart;
      const rangeTo = selection.from;

      try {
        const coords = view.coordsAtPos(selection.from);
        setMenuState({
          open: true,
          query,
          rangeFrom,
          rangeTo,
          top: Math.min(coords.bottom + 6, window.innerHeight - 320),
          left: Math.min(coords.left, window.innerWidth - 290),
        });
        setSelectedIndex(0);
      } catch {
        setMenuState((prev) => ({ ...prev, open: false }));
      }
    };

    editor.on('update', updateMenu);
    editor.on('selectionUpdate', updateMenu);
    return () => {
      editor.off('update', updateMenu);
      editor.off('selectionUpdate', updateMenu);
    };
  }, [editor]);

  useEffect(() => {
    if (!menuState.open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) =>
          filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
        );
      } else if (e.key === 'Enter' && filtered[selectedIndex]) {
        e.preventDefault();
        executeItem(filtered[selectedIndex]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setMenuState((prev) => ({ ...prev, open: false }));
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [menuState.open, filtered, selectedIndex]);

  if (!menuState.open || filtered.length === 0) {
    return null;
  }

  return (
    <div
      role="listbox"
      aria-label="Insert block commands"
      style={{ top: `${menuState.top}px`, left: `${menuState.left}px` }}
      className="fixed z-50 w-72 max-h-80 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-1.5 shadow-xl"
    >
      <div className="px-2 py-1 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
        Insert Block
      </div>
      {filtered.map((item, idx) => {
        const Icon = item.icon;
        const isSelected = idx === selectedIndex;
        return (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={isSelected}
            onMouseDown={(e) => {
              e.preventDefault();
              executeItem(item);
            }}
            onMouseEnter={() => setSelectedIndex(idx)}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
              isSelected
                ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)]">
              <Icon className="h-4 w-4 text-[var(--text-primary)]" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                {item.title}
              </div>
              <div className="truncate text-[11px] text-[var(--text-muted)]">
                {item.description}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
