// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  TABLE_ROW_THRESHOLD,
  parseClipboardTable,
  parseTsvMatrix,
  sanitizePastedDocumentHtml,
} from '../src/editor/excelPasteParser';

describe('excelPasteParser', () => {
  it('parses standalone small HTML tables (<= 50 rows) as interactive Tiptap tables and strips XSS', () => {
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

  it('converts standalone large tables (> 50 rows) to Virtualized Data Grid', () => {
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

  it('does NOT truncate mixed documents that contain both prose and tables', () => {
    const mixedDocHtml = `
      <h1>Laporan Tahunan 2026</h1>
      <p>Paragraf pembuka yang sangat panjang sebelum tabel pertama.</p>
      <table>
        <tr><th>Quarter</th><th>Revenue</th></tr>
        <tr><td>Q1</td><td>100</td></tr>
      </table>
      <p>Paragraf lanjutan di antara dua tabel.</p>
      <table>
        <tr><th>Region</th><th>Growth</th></tr>
        <tr><td>ID</td><td>25%</td></tr>
      </table>
      <p>Paragraf penutup di bagian paling akhir dokumen.</p>
    `;
    const plain = 'Laporan Tahunan 2026\nQuarter\tRevenue\nQ1\t100\nParagraf penutup';
    expect(parseClipboardTable(mixedDocHtml, plain)).toBeNull();
  });

  it('does NOT hijack long prose documents or numbered lists containing tabs as TSV tables', () => {
    const proseWithOneTab = [
      'Bab 1 Pendahuluan',
      'Ini adalah paragraf pertama dari dokumen panjang.',
      'Ini adalah paragraf kedua dari dokumen panjang.',
      '1.\tPoin pertama dengan tab dari Word',
      'Ini adalah paragraf ketiga tanpa tab.',
      'Ini adalah paragraf keempat tanpa tab.',
    ].join('\n');
    expect(parseTsvMatrix(proseWithOneTab)).toEqual([]);

    const numberedWordList = [
      '1.\tLangkah pertama instalasi sistem',
      '2.\tLangkah kedua konfigurasi database',
      '3.\tLangkah ketiga verifikasi produksi',
    ].join('\n');
    expect(parseTsvMatrix(numberedWordList)).toEqual([]);
  });

  it('unwraps Google Docs normal-weight <b> wrapper and preserves full large HTML documents', () => {
    const sections = Array.from(
      { length: 80 },
      (_, idx) => `<h2>Bagian ${idx + 1}</h2><p>Isi paragraf lengkap ke-${idx + 1}.</p>`,
    ).join('');
    const googleDocsHtml = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-abc123">${sections}<table><tr><td>A</td><td>B</td></tr></table><p>AKHIR_DOKUMEN</p></b>`;

    const cleaned = sanitizePastedDocumentHtml(googleDocsHtml);
    expect(cleaned).not.toContain('docs-internal-guid');
    expect(cleaned).not.toContain('<b');
    expect(cleaned).toContain('Bagian 1');
    expect(cleaned).toContain('Bagian 80');
    expect(cleaned).toContain('<table>');
    expect(cleaned).toContain('AKHIR_DOKUMEN');
  });

  it('inserts an entire 100-section mixed Word/Google Docs document with multiple tables into Tiptap without truncation', async () => {
    const { Editor } = await import('@tiptap/core');
    const { default: StarterKit } = await import('@tiptap/starter-kit');
    const { default: Table } = await import('@tiptap/extension-table');
    const { default: TableRow } = await import('@tiptap/extension-table-row');
    const { default: TableHeader } = await import('@tiptap/extension-table-header');
    const { default: TableCell } = await import('@tiptap/extension-table-cell');

    const editor = new Editor({
      extensions: [StarterKit, Table, TableRow, TableHeader, TableCell],
      content: '',
    });

    const parts: string[] = ['<h1>Dokumen Lengkap</h1>'];
    for (let i = 1; i <= 100; i++) {
      parts.push(
        `<h2>Bagian ${i}</h2><p>Paragraf detail nomor ${i} dengan isi yang cukup panjang untuk memastikan tidak ada pemotongan karakter pada dokumen besar.</p>`,
      );
      if (i === 25 || i === 75) {
        parts.push(
          `<table><tr><th>Kolom A</th><th>Kolom B</th></tr><tr><td>Data ${i}</td><td>Nilai ${i * 10}</td></tr></table>`,
        );
      }
    }
    parts.push('<p>PENUTUP_AKHIR_DOKUMEN_100</p>');

    const rawHtml = `<b id="docs-internal-guid-xyz" style="font-weight:normal;">${parts.join('')}</b>`;
    expect(parseClipboardTable(rawHtml, 'Dokumen Lengkap\n1.\tItem')).toBeNull();

    const cleaned = sanitizePastedDocumentHtml(rawHtml);
    editor.commands.insertContent(cleaned, { parseOptions: { preserveWhitespace: false } });

    const text = editor.getText();
    expect(text).toContain('Dokumen Lengkap');
    expect(text).toContain('Bagian 1');
    expect(text).toContain('Bagian 50');
    expect(text).toContain('Bagian 100');
    expect(text).toContain('Data 25');
    expect(text).toContain('Data 75');
    expect(text).toContain('PENUTUP_AKHIR_DOKUMEN_100');
    expect(text.length).toBeGreaterThan(10000);

    editor.destroy();
  });
});
