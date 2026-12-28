import { useMemo, useRef, useState } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useReactTable,
  type SortingState,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDownUp,
  Check,
  Copy,
  Download,
  Plus,
  Search,
  Table2,
  Trash2,
} from 'lucide-react';
import { tableToCsv, tableToMarkdown } from '@/editor/markdownSerializer';

interface IndexedRow {
  __rowIdx: number;
  cells: string[];
}

function DataGridView({ node, updateAttributes, deleteNode, extension }: NodeViewProps) {
  const columns: string[] = Array.isArray(node.attrs.columns)
    ? (node.attrs.columns as string[])
    : ['Column 1', 'Column 2', 'Column 3'];
  const rows: string[][] = Array.isArray(node.attrs.rows) ? (node.attrs.rows as string[][]) : [];
  const title: string = typeof node.attrs.title === 'string' ? node.attrs.title : 'Data Grid';

  const [globalFilter, setGlobalFilter] = useState('');
  const [sorting, setSorting] = useState<SortingState>([]);
  const [copiedMd, setCopiedMd] = useState(false);
  const [editingCell, setEditingCell] = useState<{ rowIdx: number; colIdx: number } | null>(null);
  const [editValue, setEditValue] = useState('');

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const onToast = extension.options.onToast as ((msg: string) => void) | undefined;

  const data = useMemo<IndexedRow[]>(
    () => rows.map((cells, idx) => ({ __rowIdx: idx, cells })),
    [rows],
  );

  const columnHelper = createColumnHelper<IndexedRow>();

  const tableColumns = useMemo(
    () => [
      columnHelper.display({
        id: '__rownum',
        header: '#',
        size: 54,
        cell: (info) => (
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            {info.row.original.__rowIdx + 1}
          </span>
        ),
      }),
      ...columns.map((colName, colIdx) =>
        columnHelper.accessor((row) => row.cells[colIdx] ?? '', {
          id: `col_${colIdx}`,
          header: colName || `Col ${colIdx + 1}`,
          size: 170,
          cell: (info) => {
            const rowIdx = info.row.original.__rowIdx;
            const value = info.getValue();
            const isEditing =
              editingCell?.rowIdx === rowIdx && editingCell?.colIdx === colIdx;

            if (isEditing) {
              return (
                <input
                  type="text"
                  autoFocus
                  value={editValue}
                  onChange={(e) => setEditValue(e.target.value)}
                  onBlur={() => {
                    const nextRows = rows.map((r, idx) => {
                      if (idx !== rowIdx) return r;
                      const copy = [...r];
                      copy[colIdx] = editValue;
                      return copy;
                    });
                    updateAttributes({ rows: nextRows });
                    setEditingCell(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      (e.target as HTMLInputElement).blur();
                    } else if (e.key === 'Escape') {
                      setEditingCell(null);
                    }
                  }}
                  className="w-full rounded bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-xs text-[var(--text-primary)] outline-1 outline-[var(--accent)]"
                />
              );
            }

            return (
              <div
                onDoubleClick={() => {
                  setEditingCell({ rowIdx, colIdx });
                  setEditValue(value);
                }}
                title={value}
                className="truncate font-mono text-xs text-[var(--text-primary)]"
              >
                {value}
              </div>
            );
          },
        }),
      ),
    ],
    [columnHelper, columns, editValue, editingCell, rows, updateAttributes],
  );

  const table = useReactTable({
    data,
    columns: tableColumns,
    state: {
      globalFilter,
      sorting,
    },
    onGlobalFilterChange: setGlobalFilter,
    onSortingChange: setSorting,
    globalFilterFn: (row, _columnId, filterValue: string) => {
      const q = filterValue.toLowerCase();
      return row.original.cells.some((c) => (c ?? '').toLowerCase().includes(q));
    },
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  });

  const tableRows = table.getRowModel().rows;

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 34,
    overscan: 12,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  const handleCopyMarkdown = async () => {
    try {
      const md = tableToMarkdown(columns, rows);
      await navigator.clipboard.writeText(md);
      setCopiedMd(true);
      onToast?.('Copied table as Markdown');
      setTimeout(() => setCopiedMd(false), 1800);
    } catch {
      onToast?.('Failed to copy Markdown table');
    }
  };

  const handleDownloadCsv = () => {
    const csv = tableToCsv(columns, rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(title || 'table').replace(/[^a-zA-Z0-9._-]/g, '_')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onToast?.('Downloaded CSV file');
  };

  const handleAddRow = () => {
    const emptyRow = columns.map(() => '');
    updateAttributes({ rows: [...rows, emptyRow] });
  };

  return (
    <NodeViewWrapper
      contentEditable={false}
      className="mynotes-datagrid my-5 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] shadow-xs"
    >
      {/* Data Grid Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-code-header)] px-3 py-2">
        <div className="flex items-center gap-2">
          <Table2 className="h-4 w-4 text-[var(--accent)]" />
          <input
            type="text"
            aria-label="Data grid title"
            value={title}
            onChange={(e) => updateAttributes({ title: e.target.value })}
            className="w-40 bg-transparent text-xs font-semibold text-[var(--text-primary)] outline-none focus:underline sm:w-52"
          />
          <span className="rounded-full bg-[var(--surface-active)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
            {tableRows.length.toLocaleString()} / {rows.length.toLocaleString()} rows × {columns.length} cols
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="search"
              placeholder="Filter rows…"
              value={globalFilter}
              onChange={(e) => setGlobalFilter(e.target.value)}
              className="w-36 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] py-1 pr-2 pl-7 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)] sm:w-44"
            />
          </div>

          <button
            type="button"
            onClick={handleAddRow}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3.5 w-3.5" />
            Row
          </button>

          <button
            type="button"
            onClick={handleCopyMarkdown}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {copiedMd ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>Markdown</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadCsv}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Download className="h-3.5 w-3.5" />
            <span>.csv</span>
          </button>

          <button
            type="button"
            onClick={deleteNode}
            title="Remove data grid"
            aria-label="Remove data grid"
            className="inline-flex items-center rounded-md p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-red-500"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Virtualized 60 FPS Scrollable Grid Container */}
      <div
        ref={scrollContainerRef}
        className="relative max-h-[460px] overflow-auto bg-[var(--surface-base)]"
      >
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 z-10 bg-[var(--surface-code-header)] shadow-2xs">
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map((header) => {
                  const canSort = header.column.getCanSort();
                  return (
                    <th
                      key={header.id}
                      style={{ minWidth: header.getSize() }}
                      onClick={canSort ? header.column.getToggleSortingHandler() : undefined}
                      className={`border-r border-b border-[var(--border-subtle)] px-2.5 py-2 font-mono text-[11px] font-semibold tracking-wide text-[var(--text-secondary)] uppercase ${
                        canSort ? 'cursor-pointer select-none hover:bg-[var(--surface-hover)]' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate">
                          {flexRender(header.column.columnDef.header, header.getContext())}
                        </span>
                        {canSort && (
                          <ArrowDownUp className="h-3 w-3 shrink-0 opacity-50" />
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>

          <tbody>
            {virtualItems.length > 0 && virtualItems[0].start > 0 && (
              <tr>
                <td
                  colSpan={tableColumns.length}
                  style={{ height: `${virtualItems[0].start}px`, padding: 0 }}
                />
              </tr>
            )}

            {virtualItems.map((virtualRow) => {
              const row = tableRows[virtualRow.index];
              return (
                <tr
                  key={row.id}
                  style={{ height: `${virtualRow.size}px` }}
                  className="border-b border-[var(--border-subtle)]/60 transition-colors hover:bg-[var(--surface-hover)]/60"
                >
                  {row.getVisibleCells().map((cell) => (
                    <td
                      key={cell.id}
                      className="max-w-[260px] border-r border-[var(--border-subtle)]/60 px-2.5 py-1.5"
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              );
            })}

            {virtualItems.length > 0 &&
              totalHeight - virtualItems[virtualItems.length - 1].end > 0 && (
                <tr>
                  <td
                    colSpan={tableColumns.length}
                    style={{
                      height: `${totalHeight - virtualItems[virtualItems.length - 1].end}px`,
                      padding: 0,
                    }}
                  />
                </tr>
              )}
          </tbody>
        </table>
      </div>

      <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-code-header)]/60 px-3 py-1 text-[11px] text-[var(--text-muted)]">
        Virtualized 60 FPS Grid · Double-click any cell to edit · Click column headers to sort
      </div>
    </NodeViewWrapper>
  );
}

export interface DataGridExtensionOptions {
  onToast?: (msg: string) => void;
}

export const DataGridNode = Node.create<DataGridExtensionOptions>({
  name: 'dataGrid',
  group: 'block',
  atom: true,
  draggable: true,

  addOptions() {
    return {
      onToast: undefined,
    };
  },

  addAttributes() {
    return {
      title: {
        default: 'Imported Spreadsheet',
      },
      columns: {
        default: ['Column A', 'Column B', 'Column C'],
      },
      rows: {
        default: [['', '', '']],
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
    return ReactNodeViewRenderer(DataGridView);
  },
});
