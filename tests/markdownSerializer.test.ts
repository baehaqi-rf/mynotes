import { describe, expect, it } from 'vitest';
import {
  computeSafeCodeFence,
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
});
