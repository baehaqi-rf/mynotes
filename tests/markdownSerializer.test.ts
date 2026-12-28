// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  computeSafeCodeFence,
  parseMarkdownToTiptapHtml,
  serializeTiptapToMarkdown,
  tableToCsv,
  tableToMarkdown,
} from '../src/editor/markdownSerializer';

describe('markdownSerializer', () => {
  it('dynamically escapes code fences containing triple backticks', () => {
    expect(computeSafeCodeFence('const x = 1;')).toBe('```');
    expect(computeSafeCodeFence('```ts\nconsole.log(1)\n```')).toBe('````');
    expect(computeSafeCodeFence('````\nnested\n````')).toBe('`````');
  });

  it('serializes headings, checklists, and nested backtick code blocks cleanly', () => {
    const md = serializeTiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: 'Architecture' }],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'D1 Schema' }] }],
            },
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Deploy Worker' }] }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'markdown' },
          content: [{ type: 'text', text: '```js\nalert(1)\n```' }],
        },
      ],
    });

    expect(md).toContain('## Architecture');
    expect(md).toContain('- [x] D1 Schema');
    expect(md).toContain('- [ ] Deploy Worker');
    expect(md).toContain('````markdown\n```js\nalert(1)\n```\n````');
  });

  it('exports CSV and Markdown tables properly', () => {
    expect(tableToCsv(['Name', 'Note'], [['Alice', 'Hello, "world"']])).toBe(
      'Name,Note\nAlice,"Hello, ""world"""',
    );
    expect(tableToMarkdown(['Col A', 'Col B'], [['1|2', 'ok']])).toBe(
      '| Col A | Col B |\n| --- | --- |\n| 1\\|2 | ok |',
    );
  });

  it('keeps code mark innermost, pads backtick-edged code, trims whitespace outside emphasis, and escapes link chars (P1-16)', () => {
    const md = serializeTiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'x', marks: [{ type: 'bold' }, { type: 'code' }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: '`code`', marks: [{ type: 'code' }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: '  hi  ', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' ' },
            {
              type: 'text',
              text: 'foo]bar',
              marks: [{ type: 'link', attrs: { href: 'https://example.com/a(b)' } }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'auto' },
          content: [{ type: 'text', text: 'plain text' }],
        },
      ],
    });

    expect(md).toContain('**`x`**');
    expect(md).toContain('`` `code` ``');
    expect(md).toContain('  **hi**  ');
    expect(md).toContain('[foo\\]bar](https://example.com/a\\(b\\))');
    expect(md).toContain('```\nplain text\n```');
    expect(md).not.toContain('```auto');
  });

  it('indents multi-line blocks, non-paragraph first children, and ordered lists >= 10 properly (P1-16)', () => {
    const md = serializeTiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'codeBlock',
                  attrs: { language: 'js' },
                  content: [{ type: 'text', text: 'const a = 1;\nconst b = 2;' }],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Parent' }] },
                {
                  type: 'blockquote',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'Line 1\nLine 2' }] },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 10 },
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Tenth' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'Continuation' }] },
              ],
            },
          ],
        },
      ],
    });

    expect(md).toContain('- ```js\n  const a = 1;\n  const b = 2;\n  ```');
    expect(md).toContain('- Parent\n  > Line 1\n  > Line 2');
    expect(md).toContain('10. Tenth\n    Continuation');
  });

  it('parses loose and nested GFM task lists into Tiptap taskList markup (P1-15)', () => {
    const looseMd = [
      '- [x] First task',
      '',
      '  - [ ] Nested child',
      '',
      '- [ ] Second task',
    ].join('\n');

    const html = parseMarkdownToTiptapHtml(looseMd);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const lists = doc.querySelectorAll('ul[data-type="taskList"]');
    expect(lists.length).toBe(2);
    const items = doc.querySelectorAll('li[data-type="taskItem"]');
    expect(items.length).toBe(3);
    expect(items[0].getAttribute('data-checked')).toBe('true');
    expect(items[1].getAttribute('data-checked')).toBe('false');
    expect(items[2].getAttribute('data-checked')).toBe('false');
    // Leading text must be wrapped inside <p> even for tight nested task lists
    const tightHtml = parseMarkdownToTiptapHtml('- [x] Parent\n  - [ ] Child');
    const tightDoc = new DOMParser().parseFromString(tightHtml, 'text/html');
    const parentLi = tightDoc.querySelector('li[data-type="taskItem"]');
    expect(parentLi?.firstElementChild?.tagName).toBe('P');
    expect(parentLi?.firstElementChild?.textContent).toBe('Parent');
  });

  it('roundtrips dataGrid nodes (small table and >200-row CSV) with comment escaping (P1-15)', () => {
    const smallMd = serializeTiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'dataGrid',
          attrs: {
            title: 'Q1 --> Q2 & Summary',
            columns: ['Name', 'Score'],
            rows: [
              ['Alice', '95'],
              ['Bob', '88'],
            ],
          },
        },
      ],
    });
    expect(smallMd).toContain('<!-- data-grid: Q1 --&gt; Q2 &amp; Summary -->');

    const smallHtml = parseMarkdownToTiptapHtml(smallMd);
    const smallDoc = new DOMParser().parseFromString(smallHtml, 'text/html');
    const smallGrid = smallDoc.querySelector('div[data-type="data-grid"]');
    expect(smallGrid).not.toBeNull();
    expect(smallGrid?.getAttribute('data-title')).toBe('Q1 --> Q2 & Summary');
    expect(JSON.parse(smallGrid?.getAttribute('data-columns') ?? '[]')).toEqual(['Name', 'Score']);
    expect(JSON.parse(smallGrid?.getAttribute('data-rows') ?? '[]')).toEqual([
      ['Alice', '95'],
      ['Bob', '88'],
    ]);

    const manyRows = Array.from({ length: 205 }, (_, i) => [`Row, "${i}"`, String(i)]);
    const largeMd = serializeTiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'dataGrid',
          attrs: {
            title: 'Big Grid',
            columns: ['Label', 'Num'],
            rows: manyRows,
          },
        },
      ],
    });
    const largeHtml = parseMarkdownToTiptapHtml(largeMd);
    const largeDoc = new DOMParser().parseFromString(largeHtml, 'text/html');
    const largeGrid = largeDoc.querySelector('div[data-type="data-grid"]');
    expect(largeGrid).not.toBeNull();
    expect(largeGrid?.getAttribute('data-title')).toBe('Big Grid');
    const parsedRows = JSON.parse(largeGrid?.getAttribute('data-rows') ?? '[]');
    expect(parsedRows.length).toBe(205);
    expect(parsedRows[0]).toEqual(['Row, "0"', '0']);
  });
});
