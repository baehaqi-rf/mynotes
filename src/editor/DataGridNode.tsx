import { Suspense, lazy } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';

const LazyDataGridView = lazy(() =>
  import('@/editor/DataGridView').then((mod) => ({ default: mod.DataGridView })),
);

function DataGridViewShell(props: NodeViewProps) {
  const title = typeof props.node.attrs.title === 'string' ? props.node.attrs.title : 'Data Grid';
  const rowCount = Array.isArray(props.node.attrs.rows) ? props.node.attrs.rows.length : 0;

  return (
    <Suspense
      fallback={
        <NodeViewWrapper
          contentEditable={false}
          className="mynotes-datagrid my-5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-4 text-xs text-[var(--text-muted)] shadow-xs"
        >
          <div className="flex items-center gap-2">
            <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--border-subtle)] border-t-[var(--accent)]" />
            <span>
              Loading Data Grid ({title}, {rowCount.toLocaleString()} rows)…
            </span>
          </div>
        </NodeViewWrapper>
      }
    >
      <LazyDataGridView {...props} />
    </Suspense>
  );
}

export interface DataGridExtensionOptions {
  onToast?: (msg: string) => void;
}

const DEFAULT_COLUMNS = ['Column A', 'Column B', 'Column C'];
const DEFAULT_ROWS = [['', '', '']];

function parseStringArrayAttr(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item ?? ''));
    }
  } catch {
    // Ignore malformed JSON and fall back to default
  }
  return null;
}

function parseRowMatrixAttr(raw: string | null): string[][] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((row): row is unknown[] => Array.isArray(row))
        .map((row) => row.map((cell) => String(cell ?? '')));
    }
  } catch {
    // Ignore malformed JSON and fall back to default
  }
  return null;
}

export const DataGridNode = Node.create<DataGridExtensionOptions>({
  name: 'dataGrid',
  group: 'block',
  atom: true,
  draggable: false,

  addOptions() {
    return {
      onToast: undefined,
    };
  },

  addAttributes() {
    return {
      title: {
        default: 'Imported Spreadsheet',
        parseHTML: (el) => el.getAttribute('data-title')?.trim() || 'Imported Spreadsheet',
        renderHTML: (attrs) => ({
          'data-title': typeof attrs.title === 'string' ? attrs.title : 'Imported Spreadsheet',
        }),
      },
      columns: {
        default: DEFAULT_COLUMNS,
        parseHTML: (el) =>
          parseStringArrayAttr(el.getAttribute('data-columns')) ?? [...DEFAULT_COLUMNS],
        renderHTML: (attrs) => ({
          'data-columns': JSON.stringify(
            Array.isArray(attrs.columns) ? attrs.columns : DEFAULT_COLUMNS,
          ),
        }),
      },
      rows: {
        default: DEFAULT_ROWS,
        parseHTML: (el) =>
          parseRowMatrixAttr(el.getAttribute('data-rows')) ?? DEFAULT_ROWS.map((r) => [...r]),
        renderHTML: (attrs) => ({
          'data-rows': JSON.stringify(Array.isArray(attrs.rows) ? attrs.rows : DEFAULT_ROWS),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="data-grid"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'data-grid' })];
  },

  addNodeView() {
    return ReactNodeViewRenderer(DataGridViewShell, {
      stopEvent: () => true,
      ignoreMutation: () => true,
    });
  },
});
