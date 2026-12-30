import { describe, expect, it } from 'vitest';
import { stripPendingBlobsFromContent } from '../src/sync/syncEngine';

describe('stripPendingBlobsFromContent', () => {
  it('removes specified pending-blob:// image placeholders from both Markdown and Tiptap JSON while preserving surrounding content and unrelated images', () => {
    const md = [
      'Limit diturunkan menjadi Rp 250 Juta per hari.',
      '',
      '![](pending-blob://e0f6eadf-7bad-4933-94ef-f3517478aa33)',
      '',
      '![Keep](/api/attachments/ok.webp)',
      '',
      'Pertanyaan :',
    ].join('\n');

    const json = JSON.stringify({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Limit diturunkan.' }] },
        {
          type: 'image',
          attrs: { src: 'pending-blob://e0f6eadf-7bad-4933-94ef-f3517478aa33', alt: '' },
        },
        {
          type: 'image',
          attrs: { src: '/api/attachments/ok.webp', alt: 'Keep' },
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'Pertanyaan :' }] },
      ],
    });

    const result = stripPendingBlobsFromContent(
      md,
      json,
      new Set(['e0f6eadf-7bad-4933-94ef-f3517478aa33']),
    );

    expect(result.changed).toBe(true);
    expect(result.contentMd).not.toContain('pending-blob://e0f6eadf-7bad-4933-94ef-f3517478aa33');
    expect(result.contentMd).toContain('![Keep](/api/attachments/ok.webp)');
    expect(result.contentMd).toContain('Pertanyaan :');

    const parsedJson = JSON.parse(result.contentJson) as { content: Array<{ type: string; attrs?: { src?: string } }> };
    expect(parsedJson.content).toHaveLength(3);
    expect(parsedJson.content.some((n) => n.attrs?.src === '/api/attachments/ok.webp')).toBe(true);
    expect(
      parsedJson.content.some((n) => n.attrs?.src?.includes('e0f6eadf-7bad-4933-94ef-f3517478aa33')),
    ).toBe(false);
  });

  it('returns changed=false when no matching blob IDs exist', () => {
    const md = 'Plain note text';
    const json = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
    const result = stripPendingBlobsFromContent(md, json, new Set(['missing-id']));
    expect(result.changed).toBe(false);
    expect(result.contentMd).toBe(md);
    expect(result.contentJson).toBe(json);
  });
});
