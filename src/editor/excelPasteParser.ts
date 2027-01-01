import DOMPurify from 'dompurify';

/**
 * Interactive Table vs Virtualized Data Grid Threshold:
 * - <= 250 rows: insert as interactive Tiptap Table (preserving native merged cells colspan/rowspan,
 *   multiline paragraphs, and Excel column width proportions)
 * - > 250 rows: convert to Virtualized Data Grid Block (TanStack Table) for 60 FPS scrolling,
 *   using a 2D occupancy grid so cells beneath merged rows stay locked to their true columns.
 */
export const TABLE_ROW_THRESHOLD = 250;

const MIN_COL_WIDTH_PX = 56;
const MAX_COL_WIDTH_PX = 480;

export type ParsedClipboardTable =
  | {
      kind: 'tiptap-table';
      sanitizedHtml: string;
      rowCount: number;
      colCount: number;
    }
  | {
      kind: 'data-grid';
      columns: string[];
      rows: string[][];
      rowCount: number;
      colCount: number;
    };

const LIST_MARKER_REGEX = /^(?:[-•*–—·o]|(?:\d+|[a-zA-Z])[.)]|\([a-zA-Z0-9]+\))$/;

/**
 * Parses Tab-Separated Values (TSV) pasted from Excel / Google Sheets / LibreOffice
 * with RFC4180-style quoted multiline cell handling.
 *
 * Guarded against false positives on rich prose documents or Word/PDF numbered lists
 * that happen to contain occasional tab characters (e.g. "1.\tIntroduction").
 */
export function parseTsvMatrix(tsv: string): string[][] {
  const text = tsv.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd();
  if (!text.includes('\t')) {
    return [];
  }

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
    } else if (ch === '"' && currentCell.length === 0) {
      inQuotes = true;
    } else if (ch === '\t') {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if (ch === '\n') {
      currentRow.push(currentCell.trim());
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    rows.push(currentRow);
  }

  const nonEmptyRows = rows.filter((r) => r.some((cell) => cell.length > 0));
  if (nonEmptyRows.length === 0) {
    return [];
  }

  // Must look like a genuine table: at least 2 columns across rows
  const maxCols = nonEmptyRows.reduce((max, r) => Math.max(max, r.length), 0);
  if (maxCols < 2) {
    return [];
  }

  const multiColRows = nonEmptyRows.filter((r) => r.length >= 2);
  const tabularRatio = multiColRows.length / nonEmptyRows.length;

  // Reject prose documents where only a minority of lines contain a tab
  if (nonEmptyRows.length >= 2 && tabularRatio < 0.7) {
    return [];
  }

  // Reject single-line prose with a single tab and very long text (e.g. indented paragraph)
  if (nonEmptyRows.length === 1 && maxCols === 2) {
    const [first, second] = nonEmptyRows[0];
    if (LIST_MARKER_REGEX.test(first) || first.length > 200 || second.length > 200) {
      return [];
    }
  }

  // Reject Word/PDF bulleted or numbered lists formatted as "1.\tParagraph text"
  if (
    maxCols === 2 &&
    multiColRows.length > 0 &&
    multiColRows.every((r) => LIST_MARKER_REGEX.test(r[0]))
  ) {
    return [];
  }

  return nonEmptyRows.map((r) => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push('');
    return padded;
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function textToCellParagraphsHtml(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized) return '<p></p>';
  const lines = normalized.split('\n');
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
}

export function matrixToTiptapTableHtml(matrix: string[][]): string {
  if (matrix.length === 0) return '';
  const [firstRow, ...rest] = matrix;
  const headerHtml = `<tr>${firstRow.map((cell) => `<th>${textToCellParagraphsHtml(cell)}</th>`).join('')}</tr>`;
  const bodyHtml = rest
    .map((row) => `<tr>${row.map((cell) => `<td>${textToCellParagraphsHtml(cell)}</td>`).join('')}</tr>`)
    .join('');
  return `<table><tbody>${headerHtml}${bodyHtml}</tbody></table>`;
}

/**
 * Checks whether an HTML fragment represents ONLY a single standalone table
 * (such as cells copied from Excel or Google Sheets), versus a full/mixed document
 * that contains headings, paragraphs, lists, or multiple tables.
 */
function extractStandaloneTable(doc: Document): HTMLTableElement | null {
  const allTables = Array.from(doc.body.querySelectorAll('table'));
  // Only top-level tables (ignore tables nested inside another table)
  const topLevelTables = allTables.filter((tbl) => !tbl.parentElement?.closest('table'));
  if (topLevelTables.length !== 1) {
    return null;
  }

  const table = topLevelTables[0];
  const clone = doc.body.cloneNode(true) as HTMLElement;
  const cloneTables = Array.from(clone.querySelectorAll('table')).filter(
    (tbl) => !tbl.parentElement?.closest('table'),
  );
  cloneTables[0]?.remove();

  // Strip non-visual metadata tags before checking for surrounding content
  clone.querySelectorAll('style, script, meta, link, title').forEach((el) => el.remove());

  const remainingText = (clone.textContent ?? '').replace(/\u00a0/g, ' ').trim();
  if (remainingText.length > 0) {
    return null;
  }

  if (clone.querySelector('img, pre, hr')) {
    return null;
  }

  return table;
}

/**
 * Detects whether HTML contains non-table rich document structure so we do not
 * mistakenly convert a copied Word/Docs/webpage document into TSV.
 */
function hasRichDocumentHtml(html: string): boolean {
  if (!html) return false;
  return /<(?:h[1-6]|p|ul|ol|li|pre|blockquote|article|section)[\s>]/i.test(html);
}

/**
 * Parses a CSS/HTML pixel or point dimension (e.g. "64", "64px", "48pt", "width:120pt")
 * into rounded pixels, or null if absent/invalid.
 */
function parsePixelSize(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  const match = cleaned.match(/^([0-9]+(?:\.[0-9]+)?)\s*(px|pt)?$/);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;
  const unit = match[2] || 'px';
  return Math.round(unit === 'pt' ? num * (4 / 3) : num);
}

function getInlineStyleProp(el: Element, propName: string): string | null {
  const style = el.getAttribute('style');
  if (!style) return null;
  const target = propName.toLowerCase();
  const declarations = style.split(';');
  for (const decl of declarations) {
    const colonIdx = decl.indexOf(':');
    if (colonIdx === -1) continue;
    const key = decl.slice(0, colonIdx).trim().toLowerCase();
    if (key === target) {
      return decl.slice(colonIdx + 1).trim();
    }
  }
  return null;
}

function isElementHiddenTrack(el: Element, dimensionAttr: 'height' | 'width'): boolean {
  if (el.hasAttribute('hidden')) return true;
  const display = getInlineStyleProp(el, 'display')?.toLowerCase();
  if (display === 'none') return true;
  const visibility = getInlineStyleProp(el, 'visibility')?.toLowerCase();
  if (visibility === 'collapse') return true;

  const styleDim = parsePixelSize(getInlineStyleProp(el, dimensionAttr));
  if (styleDim !== null && styleDim === 0) return true;
  const attrDim = parsePixelSize(el.getAttribute(dimensionAttr));
  if (attrDim !== null && attrDim === 0) return true;

  return false;
}

function clampColWidth(px: number): number {
  return Math.max(MIN_COL_WIDTH_PX, Math.min(MAX_COL_WIDTH_PX, Math.round(px)));
}

/**
 * Reads column widths and hidden column indices from Excel's `<colgroup><col ...>`
 * (handling `span="N"`, `width`, and `style="width: ...; display: none"`).
 */
function extractColMetadata(table: HTMLTableElement): {
  widths: Array<number | null>;
  hiddenCols: Set<number>;
} {
  const widths: Array<number | null> = [];
  const hiddenCols = new Set<number>();

  const cols = Array.from(table.querySelectorAll('col')).filter(
    (col) => col.closest('table') === table,
  );

  let colIdx = 0;
  for (const col of cols) {
    const span = Math.max(1, Math.min(200, Number.parseInt(col.getAttribute('span') || '1', 10) || 1));
    const hidden = isElementHiddenTrack(col, 'width');
    const styleWidth = parsePixelSize(getInlineStyleProp(col, 'width'));
    const attrWidth = parsePixelSize(col.getAttribute('width'));
    const rawWidth = styleWidth ?? attrWidth;
    const widthPx = rawWidth !== null && rawWidth > 0 ? clampColWidth(rawWidth) : null;

    for (let s = 0; s < span; s++) {
      widths[colIdx] = widthPx;
      if (hidden) hiddenCols.add(colIdx);
      colIdx++;
    }
  }

  return { widths, hiddenCols };
}

/**
 * Extracts readable cell text while preserving intentional Excel `Alt+Enter` / `<br>`
 * and paragraph line breaks instead of flattening them into a single unreadable line.
 */
export function extractCellTextPreservingNewlines(cell: Element): string {
  const parts: string[] = [];

  const walk = (node: Node) => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const raw = (node.textContent ?? '').replace(/\u00a0/g, ' ');
      // In HTML, raw newlines inside text nodes are source pretty-printing (Excel wraps at ~76 chars),
      // while intentional Excel Alt+Enter line breaks are emitted as <br> or block tags (<p>, <div>, <li>).
      const normalized = raw.replace(/\s+/g, ' ');
      parts.push(normalized);
      return;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === 'br') {
      parts.push('\n');
      return;
    }

    const isBlock =
      tag === 'p' || tag === 'div' || tag === 'li' || /^h[1-6]$/.test(tag) || tag === 'blockquote';
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n');
    }

    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }

    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n');
    }
  };

  walk(cell);

  return parts
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Sanitizes an individual cell's inner HTML for Tiptap Table insertion while preserving
 * Excel `Alt+Enter` line breaks (`<br>` as Tiptap HardBreak) and safe inline formatting
 * without risking unbalanced tags.
 */
function sanitizeCellInnerHtmlForTiptap(cell: Element): string {
  const safeHtml = DOMPurify.sanitize(cell.innerHTML, {
    ALLOWED_TAGS: ['p', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'code', 'a', 'ul', 'ol', 'li', 'span'],
    ALLOWED_ATTR: ['href'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  }).trim();

  if (!safeHtml) {
    return '<p></p>';
  }

  // If cell contains no structural block tags, wrap inline content (including <br>, <b>, <a>)
  // inside a single <p> so Tiptap parses HardBreak (<br>) and inline marks cleanly.
  if (!/<(?:p|ul|ol|li)\b/i.test(safeHtml)) {
    const cleaned = safeHtml.replace(/\r\n?/g, ' ').replace(/^(?:<br\s*\/?>\s*)+|(?:<br\s*\/?>\s*)+$/gi, '').trim();
    return cleaned ? `<p>${cleaned}</p>` : '<p></p>';
  }

  return safeHtml;
}

interface PlacedCell {
  id: number;
  tag: 'th' | 'td';
  startRow: number;
  startCol: number;
  rowspan: number;
  colspan: number;
  text: string;
  innerHtml: string;
}

interface NormalizedTableGrid {
  rowCount: number;
  colCount: number;
  colWidths: Array<number | null>;
  /** Strictly rectangular 2D matrix for DataGrid (cells under rowspan/colspan stay aligned at true columns) */
  matrix: string[][];
  /** Reconstructed clean HTML table preserving true rowspan/colspan/colwidth with hidden tracks removed */
  html: string;
}

/**
 * Builds a true 2D occupancy grid from an HTML table (Excel / Google Sheets / Word):
 * 1. Tracks both `rowspan` AND `colspan` coordinates so cells beneath vertically merged
 *    rows never shift left into the wrong column.
 * 2. Excludes hidden/filtered Excel rows and columns while adjusting spanning cells cleanly.
 * 3. Preserves cell line-breaks (`Alt+Enter` / `<br>`) and Excel `<col>` widths.
 * 4. Produces a strictly rectangular grid (zero ragged rows) for both Tiptap Table and DataGrid.
 */
function buildNormalizedTableGrid(table: HTMLTableElement): NormalizedTableGrid | null {
  const trNodes = Array.from(table.querySelectorAll('tr')).filter(
    (tr) => tr.closest('table') === table,
  );
  if (trNodes.length === 0) return null;

  const { widths: rawColWidths, hiddenCols } = extractColMetadata(table);
  const rawRowCount = trNodes.length;
  const hiddenRows = new Set<number>();

  // Occupancy matrix: grid[r][c] stores the PlacedCell occupying coordinate (r, c)
  const grid: Array<Array<PlacedCell | null>> = Array.from({ length: rawRowCount }, () => []);
  const allCells: PlacedCell[] = [];
  let maxRawCols = rawColWidths.length;
  let nextCellId = 1;

  for (let r = 0; r < rawRowCount; r++) {
    const tr = trNodes[r];
    if (isElementHiddenTrack(tr, 'height')) {
      hiddenRows.add(r);
    }

    const domCells = Array.from(tr.children).filter(
      (child) => child.tagName === 'TD' || child.tagName === 'TH',
    );

    let c = 0;
    for (const domCell of domCells) {
      while (grid[r][c] != null) {
        c++;
      }

      const rawColspan = Math.min(
        200,
        Math.max(1, Number.parseInt(domCell.getAttribute('colspan') || '1', 10) || 1),
      );
      const rawRowspan = Math.max(1, Number.parseInt(domCell.getAttribute('rowspan') || '1', 10) || 1);
      // Clamp rowspan so malformed HTML never overflows past the bottom of the table
      const clampedRowspan = Math.min(rawRowspan, rawRowCount - r);

      // Fallback column width from cell attribute/style when <col> wasn't provided
      if (rawColspan === 1 && rawColWidths[c] == null) {
        const cellStyleW = parsePixelSize(getInlineStyleProp(domCell, 'width'));
        const cellAttrW = parsePixelSize(domCell.getAttribute('width'));
        const cw = cellStyleW ?? cellAttrW;
        if (cw !== null && cw > 0) {
          rawColWidths[c] = clampColWidth(cw);
        }
      }

      const placed: PlacedCell = {
        id: nextCellId++,
        tag: domCell.tagName === 'TH' ? 'th' : 'td',
        startRow: r,
        startCol: c,
        rowspan: clampedRowspan,
        colspan: rawColspan,
        text: extractCellTextPreservingNewlines(domCell),
        innerHtml: sanitizeCellInnerHtmlForTiptap(domCell),
      };
      allCells.push(placed);

      for (let dr = 0; dr < clampedRowspan; dr++) {
        for (let dc = 0; dc < rawColspan; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (!grid[rr][cc]) {
            grid[rr][cc] = placed;
          }
        }
      }

      if (c + rawColspan > maxRawCols) {
        maxRawCols = c + rawColspan;
      }
      c += rawColspan;
    }
  }

  // Filter out hidden rows and columns
  const visibleRowIndices: number[] = [];
  for (let r = 0; r < rawRowCount; r++) {
    if (!hiddenRows.has(r)) visibleRowIndices.push(r);
  }
  const visibleColIndices: number[] = [];
  for (let c = 0; c < maxRawCols; c++) {
    if (!hiddenCols.has(c)) visibleColIndices.push(c);
  }

  if (visibleRowIndices.length === 0 || visibleColIndices.length === 0) {
    return null;
  }

  const rowCount = visibleRowIndices.length;
  const colCount = visibleColIndices.length;
  const colWidths = visibleColIndices.map((rawC) => rawColWidths[rawC] ?? null);

  // Build compacted visible grid referencing the same PlacedCell objects
  const visibleGrid: Array<Array<PlacedCell | null>> = visibleRowIndices.map((rawR) =>
    visibleColIndices.map((rawC) => grid[rawR]?.[rawC] ?? null),
  );

  // Determine whether the table already contains any <th>
  const hasAnyTh = allCells.some((cell) => cell.tag === 'th');

  // Build 2D DataGrid string matrix + clean Tiptap Table HTML in lockstep
  const matrix: string[][] = Array.from({ length: rowCount }, () => Array(colCount).fill(''));
  const emittedCellIds = new Set<number>();
  const trHtmlParts: string[] = [];

  for (let r = 0; r < rowCount; r++) {
    const tdParts: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const cell = visibleGrid[r][c];
      if (!cell) {
        // Pad missing ragged cell with an empty cell so columns stay strictly aligned
        const tag = !hasAnyTh && r === 0 ? 'th' : 'td';
        const cw = colWidths[c];
        const cwAttr = cw ? ` colwidth="${cw}"` : '';
        tdParts.push(`<${tag}${cwAttr}><p></p></${tag}>`);
        matrix[r][c] = '';
        continue;
      }

      if (emittedCellIds.has(cell.id)) {
        // Slot is covered by an earlier cell's rowspan or colspan -> keep matrix[r][c] = ''
        // so subsequent cells on this row stay locked to their true column index!
        continue;
      }

      emittedCellIds.add(cell.id);
      matrix[r][c] = cell.text;

      // Measure exact visible colspan and rowspan of this cell in the compacted grid
      let effColspan = 1;
      while (c + effColspan < colCount && visibleGrid[r][c + effColspan]?.id === cell.id) {
        effColspan++;
      }
      let effRowspan = 1;
      while (r + effRowspan < rowCount && visibleGrid[r + effRowspan][c]?.id === cell.id) {
        effRowspan++;
      }

      const tag: 'th' | 'td' = hasAnyTh ? cell.tag : r === 0 ? 'th' : 'td';
      const attrs: string[] = [];
      if (effColspan > 1) attrs.push(`colspan="${effColspan}"`);
      if (effRowspan > 1) attrs.push(`rowspan="${effRowspan}"`);

      // Emit Tiptap `colwidth` attribute (comma-separated px widths for each spanned column)
      const spanWidths = colWidths.slice(c, c + effColspan);
      if (spanWidths.some((w) => w !== null)) {
        const serializedWidths = spanWidths.map((w) => String(w ?? 120)).join(',');
        attrs.push(`colwidth="${serializedWidths}"`);
      }

      const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
      tdParts.push(`<${tag}${attrStr}>${cell.innerHtml}</${tag}>`);
    }
    trHtmlParts.push(`<tr>${tdParts.join('')}</tr>`);
  }

  return {
    rowCount,
    colCount,
    colWidths,
    matrix,
    html: `<table><tbody>${trHtmlParts.join('')}</tbody></table>`,
  };
}

/**
 * Custom Open-Source Excel/Sheets Clipboard Paste Parser:
 * 1. Reads clipboard text/html ONLY when the selection is a standalone table (Excel/Sheets),
 *    preserving full mixed documents (Word/Google Docs/web pages) untouched.
 * 2. Uses a 2D occupancy grid to respect both `rowspan` and `colspan`, strip hidden/filtered
 *    Excel rows & columns, preserve `Alt+Enter` line breaks, and carry Excel column widths.
 * 3. Falls back to text/plain TSV only when HTML is absent/non-document and text is genuinely tabular.
 * 4. Applies Table Threshold Rule (<= 250 rows -> Tiptap Table, > 250 rows -> Virtualized Data Grid).
 */
export function parseClipboardTable(
  html: string,
  plainText: string,
  domParserFactory: () => DOMParser = () => new DOMParser(),
): ParsedClipboardTable | null {
  // Path A: Try standalone HTML table first (preserves merged cells, widths & headers from Excel/Sheets)
  if (html && /<table[\s>]/i.test(html)) {
    // Pass 1: Safe DOMPurify keeping structural attributes (col, colgroup, style, width, height, span, hidden)
    // so we can read Excel hidden rows/cols and column widths before stripping styles from output HTML.
    const structuralHtml = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        'table',
        'colgroup',
        'col',
        'thead',
        'tbody',
        'tfoot',
        'tr',
        'th',
        'td',
        'p',
        'br',
        'b',
        'strong',
        'i',
        'em',
        'u',
        's',
        'code',
        'a',
        'span',
        'div',
        'h1',
        'h2',
        'h3',
        'h4',
        'h5',
        'h6',
        'ul',
        'ol',
        'li',
        'blockquote',
        'pre',
        'img',
        'hr',
      ],
      ALLOWED_ATTR: ['colspan', 'rowspan', 'span', 'width', 'height', 'style', 'hidden', 'href', 'src', 'alt'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });

    const parser = domParserFactory();
    const doc = parser.parseFromString(structuralHtml, 'text/html');
    const table = extractStandaloneTable(doc);

    if (!table) {
      // Mixed document (headings/paragraphs/multiple tables) — let document paste preserve everything!
      return null;
    }

    const normalizedGrid = buildNormalizedTableGrid(table);
    if (!normalizedGrid) return null;

    // Threshold Rule: > 250 rows -> Virtualized Data Grid (TanStack Table)
    if (normalizedGrid.rowCount > TABLE_ROW_THRESHOLD) {
      const [columns, ...rows] = normalizedGrid.matrix;
      return {
        kind: 'data-grid',
        columns: columns.map((c, idx) => c || `Col ${idx + 1}`),
        rows,
        rowCount: normalizedGrid.rowCount,
        colCount: normalizedGrid.colCount,
      };
    }

    return {
      kind: 'tiptap-table',
      sanitizedHtml: normalizedGrid.html,
      rowCount: normalizedGrid.rowCount,
      colCount: normalizedGrid.colCount,
    };
  }

  // Path B: Fallback to text/plain TSV only if HTML is not a rich prose document
  if (plainText && !hasRichDocumentHtml(html)) {
    const matrix = parseTsvMatrix(plainText);
    if (matrix.length > 0) {
      const rowCount = matrix.length;
      const colCount = matrix[0].length;

      if (rowCount > TABLE_ROW_THRESHOLD) {
        const [columns, ...rows] = matrix;
        return {
          kind: 'data-grid',
          columns: columns.map((c, idx) => c || `Col ${idx + 1}`),
          rows,
          rowCount,
          colCount,
        };
      }

      return {
        kind: 'tiptap-table',
        sanitizedHtml: matrixToTiptapTableHtml(matrix),
        rowCount,
        colCount,
      };
    }
  }

  return null;
}

/**
 * Cleans pasted rich document HTML (from Word, Google Docs, Notion, web pages):
 * - Unwraps Google Docs' synthetic `<b style="font-weight:normal">` wrapper so entire docs don't turn bold
 * - Removes Office/Word noise (`<style>`, `<meta>`, `<xml>`, `<script>`)
 * - Preserves all headings, paragraphs, lists, links, code blocks, images, and tables intact
 */
export function sanitizePastedDocumentHtml(
  html: string,
  domParserFactory: () => DOMParser = () => new DOMParser(),
): string {
  const clean = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['colspan', 'rowspan', 'data-type', 'data-checked', 'style', 'id'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'meta', 'link', 'title'],
  });

  const parser = domParserFactory();
  const doc = parser.parseFromString(clean, 'text/html');

  // Unwrap Google Docs' top-level <b id="docs-internal-guid-..." style="font-weight:normal;">
  const bogusBoldWrappers = Array.from(doc.body.querySelectorAll('b')).filter((el) => {
    const style = (el.getAttribute('style') ?? '').replace(/\s+/g, '').toLowerCase();
    const id = el.getAttribute('id') ?? '';
    return style.includes('font-weight:normal') || id.startsWith('docs-internal-guid-');
  });
  for (const wrapper of bogusBoldWrappers) {
    const parent = wrapper.parentNode;
    if (!parent) continue;
    while (wrapper.firstChild) {
      parent.insertBefore(wrapper.firstChild, wrapper);
    }
    wrapper.remove();
  }

  // Strip inline style/id attributes after unwrapping so pasted docs adopt MyNotes typography cleanly
  doc.body.querySelectorAll('[style]').forEach((el) => el.removeAttribute('style'));
  doc.body.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));

  return doc.body.innerHTML;
}
