import { useEffect, useMemo, useRef, useState } from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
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
  Columns3,
  Copy,
  Download,
  Pencil,
  Plus,
  Search,
  Table as TableIcon,
  Table2,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import { TABLE_ROW_THRESHOLD, matrixToTiptapTableHtml } from '@/editor/excelPasteParser';
import { tableToCsv, tableToMarkdown } from '@/editor/markdownSerializer';

interface IndexedRow {
  __rowIdx: number;
  cells: string[];
}

function EditableCellInput({
  initialValue,
  wrapCells,
  onCommit,
  onCancel,
  onNavigate,
}: {
  initialValue: string;
  wrapCells: boolean;
  onCommit: (value: string) => void;
  onCancel: () => void;
  onNavigate: (value: string, dir: 'down' | 'next' | 'prev') => void;
}) {
  const [draft, setDraft] = useState(initialValue);
  const doneRef = useRef(false);

  const commitOnce = (val: string) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCommit(val);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (doneRef.current) return;
      doneRef.current = true;
      onNavigate(draft, 'down');
    } else if (e.key === 'Tab') {
      e.preventDefault();
      if (doneRef.current) return;
      doneRef.current = true;
      onNavigate(draft, e.shiftKey ? 'prev' : 'next');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      doneRef.current = true;
      onCancel();
    }
  };

  if (wrapCells || draft.includes('\n')) {
    return (
      <textarea
        autoFocus
        rows={Math.min(6, Math.max(2, draft.split('\n').length))}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commitOnce(draft)}
        onKeyDown={handleKeyDown}
        className="w-full resize-y rounded bg-[var(--surface-base)] px-1.5 py-1 font-mono text-xs leading-relaxed text-[var(--text-primary)] outline-2 outline-[var(--accent)]"
      />
    );
  }

  return (
    <input
      type="text"
      autoFocus
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => commitOnce(draft)}
      onKeyDown={handleKeyDown}
      className="w-full rounded bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-xs text-[var(--text-primary)] outline-2 outline-[var(--accent)]"
    />
  );
}

export function DataGridView({
  node,
  updateAttributes,
  deleteNode,
  extension,
  editor,
  getPos,
}: NodeViewProps) {
  const columns: string[] = Array.isArray(node.attrs.columns)
    ? (node.attrs.columns as string[])
    : ['Column 1', 'Column 2', 'Column 3'];
  const rows: string[][] = Array.isArray(node.attrs.rows) ? (node.attrs.rows as string[][]) : [];
  const title: string = typeof node.attrs.title === 'string' ? node.attrs.title : 'Data Grid';

  const hasMultilineOrLongCell = useMemo(
    () => rows.some((r) => r.some((c) => typeof c === 'string' && (c.includes('\n') || c.length > 80))),
    [rows],
  );

  const [globalFilter, setGlobalFilter] = useState('');
  const [sorting, setSorting] = useState<SortingState>([]);
  const [copiedMd, setCopiedMd] = useState(false);
  const [wrapCells, setWrapCells] = useState(hasMultilineOrLongCell);
  const [editingCell, setEditingCell] = useState<{ rowIdx: number; colIdx: number } | null>(null);
  const [editingHeaderCol, setEditingHeaderCol] = useState<number | null>(null);
  const [editHeaderValue, setEditHeaderValue] = useState('');

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tableRowsRef = useRef<Array<{ original: IndexedRow }>>([]);
  const onToast = extension.options.onToast as ((msg: string) => void) | undefined;

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const data = useMemo<IndexedRow[]>(
    () => rows.map((cells, idx) => ({ __rowIdx: idx, cells })),
    [rows],
  );

  const commitCellEdit = (rowIdx: number, colIdx: number, value: string) => {
    const nextRows = rows.map((r, idx) => {
      if (idx !== rowIdx) return r;
      const copy = Array.from({ length: Math.max(columns.length, r.length) }, (_, i) => r[i] ?? '');
      copy[colIdx] = value;
      return copy;
    });
    updateAttributes({ rows: nextRows });
    setEditingCell(null);
  };

  const startCellEdit = (rowIdx: number, colIdx: number) => {
    setEditingHeaderCol(null);
    setEditingCell({ rowIdx, colIdx });
  };

  const navigateFromCell = (
    rowIdx: number,
    colIdx: number,
    value: string,
    dir: 'down' | 'next' | 'prev',
  ) => {
    commitCellEdit(rowIdx, colIdx, value);
    const visible = tableRowsRef.current;
    const visIdx = visible.findIndex((r) => r.original.__rowIdx === rowIdx);
    if (visIdx === -1) return;

    if (dir === 'down') {
      const nextRow = visible[visIdx + 1];
      if (nextRow) startCellEdit(nextRow.original.__rowIdx, colIdx);
    } else if (dir === 'next') {
      if (colIdx + 1 < columns.length) {
        startCellEdit(rowIdx, colIdx + 1);
      } else if (visIdx + 1 < visible.length) {
        startCellEdit(visible[visIdx + 1].original.__rowIdx, 0);
      }
    } else {
      if (colIdx - 1 >= 0) {
        startCellEdit(rowIdx, colIdx - 1);
      } else if (visIdx - 1 >= 0) {
        startCellEdit(visible[visIdx - 1].original.__rowIdx, columns.length - 1);
      }
    }
  };

  const commitHeaderEdit = (colIdx: number, value: string) => {
    const trimmed = value.trim() || `Column ${colIdx + 1}`;
    const nextColumns = columns.map((c, idx) => (idx === colIdx ? trimmed : c));
    updateAttributes({ columns: nextColumns });
    setEditingHeaderCol(null);
  };

  const handleDeleteRow = (rowIdx: number) => {
    const nextRows = rows.filter((_, idx) => idx !== rowIdx);
    updateAttributes({ rows: nextRows });
    if (editingCell?.rowIdx === rowIdx) {
      setEditingCell(null);
    }
  };

  const handleAddColumn = () => {
    const nextName = `Column ${columns.length + 1}`;
    const nextColumns = [...columns, nextName];
    const nextRows = rows.map((r) => [...r, '']);
    updateAttributes({ columns: nextColumns, rows: nextRows });
  };

  const handleDeleteColumn = (colIdx: number) => {
    if (columns.length <= 1) return;
    const nextColumns = columns.filter((_, idx) => idx !== colIdx);
    const nextRows = rows.map((r) => r.filter((_, idx) => idx !== colIdx));
    updateAttributes({ columns: nextColumns, rows: nextRows });
    if (editingCell?.colIdx === colIdx) setEditingCell(null);
    if (editingHeaderCol === colIdx) setEditingHeaderCol(null);
  };

  const handleConvertToTable = () => {
    if (typeof getPos !== 'function') return;
    const pos = getPos();
    if (typeof pos !== 'number') return;
    const html = matrixToTiptapTableHtml([columns, ...rows]);
    if (!html) return;
    editor
      .chain()
      .focus()
      .deleteRange({ from: pos, to: pos + node.nodeSize })
      .insertContentAt(pos, html)
      .run();
    onToast?.('Converted Data Grid to interactive table');
  };

  const columnHelper = createColumnHelper<IndexedRow>();

  const tableColumns = useMemo(
    () => [
      columnHelper.display({
        id: '__rownum',
        header: '#',
        size: 58,
        cell: (info) => {
          const rowIdx = info.row.original.__rowIdx;
          return (
            <div className="group flex items-center justify-between gap-1">
              <span className="font-mono text-[11px] text-[var(--text-muted)]">{rowIdx + 1}</span>
              <button
                type="button"
                title="Delete row"
                aria-label={`Delete row ${rowIdx + 1}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleDeleteRow(rowIdx);
                }}
                className="mynotes-reveal-actions rounded p-0.5 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-red-500"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        },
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
                <EditableCellInput
                  initialValue={value}
                  wrapCells={wrapCells}
                  onCommit={(val) => commitCellEdit(rowIdx, colIdx, val)}
                  onCancel={() => setEditingCell(null)}
                  onNavigate={(val, dir) => navigateFromCell(rowIdx, colIdx, val, dir)}
                />
              );
            }

            return (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  startCellEdit(rowIdx, colIdx);
                }}
                title={value || 'Click to edit cell'}
                className={`flex min-h-[24px] w-full cursor-text rounded px-1 py-0.5 text-left font-mono text-xs text-[var(--text-primary)] hover:bg-[var(--surface-active)]/50 focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
                  wrapCells ? 'items-start whitespace-pre-wrap break-words leading-relaxed' : 'items-center truncate'
                }`}
              >
                {value ? (
                  <span className={wrapCells ? 'whitespace-pre-wrap break-words' : 'truncate'}>
                    {value}
                  </span>
                ) : (
                  <span className="text-[var(--text-muted)]/35 select-none">—</span>
                )}
              </button>
            );
          },
        }),
      ),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, editingCell, rows, wrapCells],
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
  tableRowsRef.current = tableRows;

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => (wrapCells ? 52 : 36),
    overscan: 12,
  });

  useEffect(() => {
    rowVirtualizer.measure();
  }, [wrapCells, rowVirtualizer]);

  const virtualItems = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  const handleCopyMarkdown = async () => {
    try {
      const md = tableToMarkdown(columns, rows);
      await navigator.clipboard.writeText(md);
      setCopiedMd(true);
      onToast?.('Copied table as Markdown');
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedMd(false), 1800);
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
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    onToast?.('Downloaded CSV file');
  };

  const handleAddRow = () => {
    const emptyRow = columns.map(() => '');
    const nextIdx = rows.length;
    updateAttributes({ rows: [...rows, emptyRow] });
    queueMicrotask(() => {
      setEditingCell({ rowIdx: nextIdx, colIdx: 0 });
    });
  };

  return (
    <NodeViewWrapper
      contentEditable={false}
      onMouseDown={(e: React.MouseEvent) => e.stopPropagation()}
      onKeyDown={(e: React.KeyboardEvent) => e.stopPropagation()}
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
            onClick={handleAddColumn}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Columns3 className="h-3.5 w-3.5" />
            +Col
          </button>

          <button
            type="button"
            onClick={() => setWrapCells((prev) => !prev)}
            title="Toggle multiline cell wrap"
            aria-pressed={wrapCells}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
              wrapCells
                ? 'border-[var(--accent)]/50 bg-[var(--accent)]/12 text-[var(--accent)]'
                : 'border-[var(--border-subtle)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <WrapText className="h-3.5 w-3.5" />
            <span>Wrap</span>
          </button>

          {rows.length + 1 <= TABLE_ROW_THRESHOLD && (
            <button
              type="button"
              onClick={handleConvertToTable}
              title="Convert Data Grid to interactive Tiptap Table"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            >
              <TableIcon className="h-3.5 w-3.5" />
              <span>Table</span>
            </button>
          )}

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
        className="relative max-h-[520px] overflow-auto bg-[var(--surface-base)]"
      >
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 z-10 bg-[var(--surface-code-header)] shadow-2xs">
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map((header, headerIdx) => {
                  const canSort = header.column.getCanSort();
                  const colIdx = headerIdx - 1;
                  const isDataCol = colIdx >= 0;
                  const isEditingHeader = isDataCol && editingHeaderCol === colIdx;
                  return (
                    <th
                      key={header.id}
                      style={{ minWidth: header.getSize() }}
                      className="group/col border-r border-b border-[var(--border-subtle)] px-2.5 py-2 font-mono text-[11px] font-semibold tracking-wide text-[var(--text-secondary)]"
                    >
                      {isEditingHeader ? (
                        <input
                          type="text"
                          autoFocus
                          value={editHeaderValue}
                          onChange={(e) => setEditHeaderValue(e.target.value)}
                          onBlur={() => commitHeaderEdit(colIdx, editHeaderValue)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitHeaderEdit(colIdx, editHeaderValue);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingHeaderCol(null);
                            }
                          }}
                          className="w-full rounded bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-primary)] outline-2 outline-[var(--accent)]"
                        />
                      ) : (
                        <div className="flex items-center justify-between gap-1">
                          <button
                            type="button"
                            onClick={
                              canSort
                                ? header.column.getToggleSortingHandler()
                                : undefined
                            }
                            onDoubleClick={
                              isDataCol
                                ? (e) => {
                                    e.stopPropagation();
                                    setEditingCell(null);
                                    setEditingHeaderCol(colIdx);
                                    setEditHeaderValue(columns[colIdx] ?? '');
                                  }
                                : undefined
                            }
                            className={`flex min-w-0 flex-1 items-center gap-1 truncate text-left uppercase ${
                              canSort ? 'cursor-pointer hover:text-[var(--text-primary)]' : ''
                            }`}
                          >
                            <span className="truncate">
                              {flexRender(header.column.columnDef.header, header.getContext())}
                            </span>
                            {canSort && <ArrowDownUp className="h-3 w-3 shrink-0 opacity-50" />}
                          </button>

                          {isDataCol && (
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/col:opacity-100 focus-within:opacity-100">
                              <button
                                type="button"
                                title="Rename column"
                                aria-label={`Rename column ${columns[colIdx]}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEditingCell(null);
                                  setEditingHeaderCol(colIdx);
                                  setEditHeaderValue(columns[colIdx] ?? '');
                                }}
                                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-base)] hover:text-[var(--text-primary)]"
                              >
                                <Pencil className="h-2.5 w-2.5" />
                              </button>
                              {columns.length > 1 && (
                                <button
                                  type="button"
                                  title="Delete column"
                                  aria-label={`Delete column ${columns[colIdx]}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteColumn(colIdx);
                                  }}
                                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-red-500"
                                >
                                  <X className="h-2.5 w-2.5" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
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
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  className="border-b border-[var(--border-subtle)]/60 transition-colors hover:bg-[var(--surface-hover)]/60"
                >
                  {row.getVisibleCells().map((cell) => (
                    <td
                      key={cell.id}
                      className={`border-r border-[var(--border-subtle)]/60 px-2 py-1 align-top ${
                        wrapCells ? 'max-w-[360px]' : 'max-w-[260px]'
                      }`}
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
        Virtualized 60 FPS Grid · Click any cell to edit (Tab / Enter to move) · Double-click column header to rename
      </div>
    </NodeViewWrapper>
  );
}
