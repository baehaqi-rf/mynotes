// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  TABLE_ROW_THRESHOLD,
  parseClipboardTable,
  parseTsvMatrix,
} from '../src/editor/excelPasteParser';

describe('excelPasteParser', () => {
  it('parses small HTML tables (<= 50 rows) as interactive Tiptap tables and strips XSS', () => {
    const maliciousHtml = `
      <table>
        <tr><th colspan="2">Summary</th></tr>
        <tr><td>Revenue</td><td>$1,200<script>alert("xss")</script><img src=x onerror=alert(1)></td></tr>
      </table>
    `;
    const parsed = parseClipboardTable(maliciousHtml, '');
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe('tiptap-table');
    if (parsed?.kind === 'tiptap-table') {
      expect(parsed.sanitizedHtml).not.toContain('<script');
      expect(parsed.sanitizedHtml).not.toContain('onerror');
      expect(parsed.sanitizedHtml).toContain('colspan="2"');
      expect(parsed.rowCount).toBe(2);
    }
  });

  it('converts large tables (> 50 rows) to Virtualized Data Grid', () => {
    const rows: string[] = ['ID\tName\tAmount'];
    for (let i = 1; i <= TABLE_ROW_THRESHOLD + 10; i++) {
      rows.push(`${i}\tItem ${i}\t${i * 100}`);
    }
    const parsed = parseClipboardTable('', rows.join('\n'));
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe('data-grid');
    if (parsed?.kind === 'data-grid') {
      expect(parsed.columns).toEqual(['ID', 'Name', 'Amount']);
      expect(parsed.rows.length).toBe(TABLE_ROW_THRESHOLD + 10);
    }
  });

  it('falls back to TSV parsing with quoted multiline cells', () => {
    const tsv = 'Col1\tCol2\n"Hello\nWorld"\t42';
    const matrix = parseTsvMatrix(tsv);
    expect(matrix).toEqual([
      ['Col1', 'Col2'],
      ['Hello\nWorld', '42'],
    ]);
  });
});
