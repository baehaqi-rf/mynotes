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

/**
 * Parses Tab-Separated Values (TSV) pasted from Excel / Google Sheets / LibreOffice
 * with RFC4180-style quoted multiline cell handling.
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

  // Must look like a genuine table: at least 2 columns across rows
  const maxCols = rows.reduce((max, r) => Math.max(max, r.length), 0);
  if (rows.length < 1 || maxCols < 2) {
    return [];
  }

  return rows.map((r) => {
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
 * Custom Open-Source Excel/Sheets Clipboard Paste Parser (PRD §3.3):
 * 1. Reads clipboard text/html sanitized via DOMPurify (preserving colspan/rowspan for <= 50 rows).
 * 2. Falls back to text/plain TSV when HTML table is unavailable (Firefox/Safari/Excel compatibility).
 * 3. Applies Table Threshold Rule (<= 50 rows -> Tiptap Table, > 50 rows -> Virtualized Data Grid).
 */
export function parseClipboardTable(
  html: string,
  plainText: string,
  domParserFactory: () => DOMParser = () => new DOMParser(),
): ParsedClipboardTable | null {
  // Path A: Try HTML table first (preserves merged cells & headers from Excel/Sheets)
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
      ],
      ALLOWED_ATTR: ['colspan', 'rowspan', 'href'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });

    const parser = domParserFactory();
    const doc = parser.parseFromString(cleanHtml, 'text/html');
    const table = doc.querySelector('table');

    if (table) {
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
  }

  // Path B: Fallback to text/plain TSV (universal across Chrome, Firefox, Safari)
  if (plainText) {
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
