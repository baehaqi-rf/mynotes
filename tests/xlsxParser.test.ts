// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { parseCsvText, parseXlsxArrayBuffer } from '../src/editor/xlsxParser';

describe('xlsxParser', () => {
  it('parses RFC4180 CSV with quoted commas and multiline values', () => {
    const csv = 'Name,Notes,Amount\n"Alice, A.","Line 1\nLine 2",1200\nBob,"Said ""hi""",500';
    const parsed = parseCsvText(csv, 'budget.csv');
    expect(parsed.title).toBe('budget.csv');
    expect(parsed.columns).toEqual(['Name', 'Notes', 'Amount']);
    expect(parsed.rows).toEqual([
      ['Alice, A.', 'Line 1\nLine 2', '1200'],
      ['Bob', 'Said "hi"', '500'],
    ]);
  });

  it('parses minimal .xlsx workbook with sharedStrings and sparse column refs', () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
      <sst><si><t>Product</t></si><si><t>Price</t></si><si><t>Coffee</t></si></sst>`;
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>35000</v></c></row>
      </sheetData></worksheet>`;

    const zipped = zipSync({
      'xl/sharedStrings.xml': strToU8(sharedStringsXml),
      'xl/worksheets/sheet1.xml': strToU8(sheetXml),
    });
    const buffer = zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);

    const parsed = parseXlsxArrayBuffer(buffer, 'sales.xlsx');
    expect(parsed.title).toBe('sales.xlsx');
    expect(parsed.columns).toEqual(['Product', 'Col 2', 'Price']);
    expect(parsed.rows).toEqual([['Coffee', '', '35000']]);
  });
});
