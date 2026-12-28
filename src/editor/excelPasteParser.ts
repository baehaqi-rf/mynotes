import DOMPurify from 'dompurify';

/**
 * PRD §3.3 Table Threshold Rule:
 * - <= 50 rows: insert as interactive Tiptap Table (preserving merged cells colspan/rowspan)
 * - > 50 rows: convert to Virtualized Data Grid Block (TanStack Table) for 60 FPS scrolling
 */
export const TABLE_ROW_THRESHOLD = 50;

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

export function matrixToTiptapTableHtml(matrix: string[][]): string {
  if (matrix.length === 0) return '';
  const [firstRow, ...rest] = matrix;
  const headerHtml = `<tr>${firstRow.map((cell) => `<th><p>${escapeHtml(cell)}</p></th>`).join('')}</tr>`;
  const bodyHtml = rest
    .map((row) => `<tr>${row.map((cell) => `<td><p>${escapeHtml(cell)}</p></td>`).join('')}</tr>`)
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
 * Custom Open-Source Excel/Sheets Clipboard Paste Parser (PRD §3.3):
 * 1. Reads clipboard text/html ONLY when the selection is a standalone table (Excel/Sheets),
 *    preserving full mixed documents (Word/Google Docs/web pages) untouched.
 * 2. Falls back to text/plain TSV only when HTML is absent/non-document and text is genuinely tabular.
 * 3. Applies Table Threshold Rule (<= 50 rows -> Tiptap Table, > 50 rows -> Virtualized Data Grid).
 */
export function parseClipboardTable(
  html: string,
  plainText: string,
  domParserFactory: () => DOMParser = () => new DOMParser(),
): ParsedClipboardTable | null {
  // Path A: Try standalone HTML table first (preserves merged cells & headers from Excel/Sheets)
  if (html && /<table[\s>]/i.test(html)) {
    const cleanHtml = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        'table',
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
      ALLOWED_ATTR: ['colspan', 'rowspan', 'href', 'src', 'alt'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });

    const parser = domParserFactory();
    const doc = parser.parseFromString(cleanHtml, 'text/html');
    const table = extractStandaloneTable(doc);

    if (!table) {
      // Mixed document (headings/paragraphs/multiple tables) — let document paste preserve everything!
      return null;
    }

    const trNodes = Array.from(table.querySelectorAll('tr'));
    const rowCount = trNodes.length;
    if (rowCount === 0) return null;

    let colCount = 0;
    const matrix: string[][] = [];

    for (const tr of trNodes) {
      const cells = Array.from(tr.querySelectorAll('th, td'));
      const rowValues: string[] = [];
      for (const cell of cells) {
        const span = Math.max(1, Number(cell.getAttribute('colspan') || '1'));
        const text = (cell.textContent ?? '').replace(/\s+/g, ' ').trim();
        rowValues.push(text);
        for (let s = 1; s < span; s++) {
          rowValues.push('');
        }
      }
      if (rowValues.length > colCount) colCount = rowValues.length;
      matrix.push(rowValues);
    }

    if (colCount === 0) return null;

    // Threshold Rule: > 50 rows -> Virtualized Data Grid (TanStack Table)
    if (rowCount > TABLE_ROW_THRESHOLD) {
      const normalized = matrix.map((r) => {
        const padded = [...r];
        while (padded.length < colCount) padded.push('');
        return padded;
      });
      const [columns, ...rows] = normalized;
      return {
        kind: 'data-grid',
        columns: columns.map((c, idx) => c || `Col ${idx + 1}`),
        rows,
        rowCount,
        colCount,
      };
    }

    // <= 50 rows -> Interactive Tiptap Table (preserve colspan/rowspan!)
    const firstRow = trNodes[0];
    const hasAnyTh = table.querySelector('th') !== null;
    if (!hasAnyTh && firstRow) {
      // Promote first row cells to <th> so Tiptap renders a clean Excel header row
      const tds = Array.from(firstRow.querySelectorAll('td'));
      for (const td of tds) {
        const th = doc.createElement('th');
        if (td.hasAttribute('colspan')) th.setAttribute('colspan', td.getAttribute('colspan')!);
        if (td.hasAttribute('rowspan')) th.setAttribute('rowspan', td.getAttribute('rowspan')!);
        th.innerHTML = td.innerHTML;
        td.replaceWith(th);
      }
    }

    return {
      kind: 'tiptap-table',
      sanitizedHtml: table.outerHTML,
      rowCount,
      colCount,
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
