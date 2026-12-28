import { unzipSync, strFromU8 } from 'fflate';
import type { DataGridPayload } from '@shared/types';

function colLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return index - 1;
}

/**
 * Lightweight zero-bloat .xlsx parser built on fflate + DOMParser.
 * Reads sharedStrings.xml and the first worksheet XML to convert dropped .xlsx files
 * directly into a Virtualized Data Grid block (PRD §3.3).
 */
export function parseXlsxArrayBuffer(
  buffer: ArrayBuffer,
  fileName?: string,
  domParserFactory: () => DOMParser = () => new DOMParser(),
): DataGridPayload {
  const files = unzipSync(new Uint8Array(buffer));
  const parser = domParserFactory();

  // 1. Parse shared strings if present
  const sharedStrings: string[] = [];
  const sharedStringsRaw = files['xl/sharedStrings.xml'];
  if (sharedStringsRaw) {
    const xml = strFromU8(sharedStringsRaw);
    const doc = parser.parseFromString(xml, 'application/xml');
    const siNodes = Array.from(doc.getElementsByTagName('si'));
    for (const si of siNodes) {
      const tNodes = Array.from(si.getElementsByTagName('t'));
      sharedStrings.push(tNodes.map((t) => t.textContent ?? '').join(''));
    }
  }

  // 2. Locate first worksheet XML
  const sheetKey =
    Object.keys(files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort()[0] ?? null;

  if (!sheetKey) {
    throw new Error('No worksheet found inside .xlsx archive');
  }

  const sheetXml = strFromU8(files[sheetKey]);
  const sheetDoc = parser.parseFromString(sheetXml, 'application/xml');
  const rowNodes = Array.from(sheetDoc.getElementsByTagName('row'));

  const rawRows: string[][] = [];
  let maxCols = 0;

  for (const rowNode of rowNodes) {
    const cells = Array.from(rowNode.getElementsByTagName('c'));
    const rowValues: string[] = [];
    let fallbackColIdx = 0;

    for (const cell of cells) {
      const ref = cell.getAttribute('r') ?? '';
      const colMatch = ref.match(/^([A-Z]+)/i);
      const colIdx = colMatch ? colLettersToIndex(colMatch[1].toUpperCase()) : fallbackColIdx;
      fallbackColIdx = colIdx + 1;

      const cellType = cell.getAttribute('t');
      let value = '';

      if (cellType === 's') {
        const vNode = cell.getElementsByTagName('v')[0];
        const idx = Number(vNode?.textContent ?? '-1');
        value = sharedStrings[idx] ?? '';
      } else if (cellType === 'inlineStr') {
        const tNodes = Array.from(cell.getElementsByTagName('t'));
        value = tNodes.map((t) => t.textContent ?? '').join('');
      } else {
        const vNode = cell.getElementsByTagName('v')[0];
        value = vNode?.textContent ?? '';
      }

      while (rowValues.length < colIdx) rowValues.push('');
      rowValues[colIdx] = value.trim();
    }

    if (rowValues.length > maxCols) maxCols = rowValues.length;
    rawRows.push(rowValues);
  }

  if (rawRows.length === 0 || maxCols === 0) {
    return {
      columns: ['Column 1'],
      rows: [],
      title: fileName,
    };
  }

  const normalized = rawRows.map((r) => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push('');
    return padded;
  });

  const [header, ...body] = normalized;
  return {
    columns: header.map((col, idx) => col || `Col ${idx + 1}`),
    rows: body,
    title: fileName,
  };
}

/**
 * Parses a CSV file string into a DataGridPayload.
 */
export function parseCsvText(csv: string, fileName?: string): DataGridPayload {
  const text = csv.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd();
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }

  const maxCols = rows.reduce((max, r) => Math.max(max, r.length), 0);
  if (rows.length === 0 || maxCols === 0) {
    return { columns: ['Column 1'], rows: [], title: fileName };
  }

  const normalized = rows.map((r) => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push('');
    return padded;
  });
  const [header, ...body] = normalized;
  return {
    columns: header.map((c, idx) => c || `Col ${idx + 1}`),
    rows: body,
    title: fileName,
  };
}
