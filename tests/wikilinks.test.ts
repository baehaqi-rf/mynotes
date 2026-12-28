// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  buildDailyNoteTemplate,
  buildNoteExcerpt,
  classifyParaCategory,
  convertWikilinksToHtmlSpans,
  extractMarkdownOutline,
  extractWikilinks,
  findUnlinkedMentionSnippet,
  formatWibDate,
  formatWibTime,
  insertIntoDailyNoteSection,
  linkFirstUnlinkedMentionOutsideCode,
  replaceWikilinksOnRename,
  resolveWikiLinkTarget,
  updateTiptapJsonWikiLinksOnRename,
} from '../shared/wikilinks';
import { parseMarkdownToTiptapHtml, serializeTiptapToMarkdown } from '../src/editor/markdownSerializer';
import { buildHybridKnowledgeGraph, buildLocalFolderPathMap } from '../src/utils/localGraph';
import type { LocalFolder, LocalNote } from '../src/db/dexie';

describe('shared/wikilinks — code-block-safe Second Brain parser', () => {
  it('extracts [[Target]] and [[Target|Alias]] while strictly skipping fenced code blocks and inline code', () => {
    const md = [
      '# Project Overview',
      'See [[CHM RPA]] and [[CHM RPA/js/app.js|app.js]] for details.',
      'Inline code `arr[[0]]` and ``[[not_a_link]]`` must be ignored.',
      '```js',
      'const matrix = [[1, 2], [3, 4]];',
      'const ref = "[[Fake Code Link]]";',
      '```',
      '~~~python',
      'x = data[[0]]',
      '~~~',
      'Also connect to [[Weekly Review]].',
    ].join('\n');

    const links = extractWikilinks(md);
    expect(links.map((l) => ({ target: l.target, alias: l.alias }))).toEqual([
      { target: 'CHM RPA', alias: null },
      { target: 'CHM RPA/js/app.js', alias: 'app.js' },
      { target: 'Weekly Review', alias: null },
    ]);
  });

  it('resolves wikilinks with folder-path disambiguation, same-folder preference, and fuzzy fallback', () => {
    const candidates = [
      { id: 'n1', title: 'app.js', folder_id: 'f-chm', folder_path: '1 - Projects / CHM RPA / js' },
      { id: 'n2', title: 'app.js', folder_id: 'f-other', folder_path: '1 - Projects / Other' },
      { id: 'n3', title: 'CHM RPA', folder_id: 'f-chm', folder_path: '1 - Projects / CHM RPA' },
    ];

    expect(resolveWikiLinkTarget('CHM RPA/js/app.js', candidates)?.id).toBe('n1');
    expect(resolveWikiLinkTarget('Other/app.js', candidates)?.id).toBe('n2');
    expect(resolveWikiLinkTarget('app.js', candidates, 'f-other')?.id).toBe('n2');
    // Punctuation/hyphen-insensitive fuzzy match (prevents AI hallucinations like [[CHM-RPA]])
    expect(resolveWikiLinkTarget('CHM-RPA', candidates)?.id).toBe('n3');
  });

  it('updates wikilinks safely on rename in both Markdown and TipTap JSON without touching code blocks', () => {
    const md = [
      'Linked to [[CHM RPA]] and [[CHM RPA|Bot RPA]] and [[Projects/CHM RPA]].',
      '```js',
      'const name = "[[CHM RPA]]";',
      '```',
    ].join('\n');

    const renamedMd = replaceWikilinksOnRename(md, 'CHM RPA', 'CHM Automation');
    expect(renamedMd.changed).toBe(true);
    expect(renamedMd.updated).toContain('[[CHM Automation]]');
    expect(renamedMd.updated).toContain('[[CHM Automation|Bot RPA]]');
    expect(renamedMd.updated).toContain('[[Projects/CHM Automation]]');
    // Inside fenced JS code block must stay verbatim!
    expect(renamedMd.updated).toContain('const name = "[[CHM RPA]]";');

    const tiptapJson = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'wikiLink', attrs: { target: 'CHM RPA', alias: 'Bot', noteId: 'note-rpa' } },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'js' },
          content: [{ type: 'text', text: 'const x = "[[CHM RPA]]";' }],
        },
      ],
    });

    const renamedJson = updateTiptapJsonWikiLinksOnRename(
      tiptapJson,
      'CHM RPA',
      'CHM Automation',
      'note-rpa',
    );
    expect(renamedJson.changed).toBe(true);
    const parsed = JSON.parse(renamedJson.updated);
    expect(parsed.content[0].content[0].attrs.target).toBe('CHM Automation');
    expect(parsed.content[1].content[0].text).toBe('const x = "[[CHM RPA]]";');
  });

  it('roundtrips wikiLink nodes in markdownSerializer and converts [[...]] to HTML spans outside code blocks', () => {
    const md = serializeTiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Check ' },
            { type: 'wikiLink', attrs: { target: 'CHM RPA', alias: null } },
            { type: 'text', text: ' and ' },
            { type: 'wikiLink', attrs: { target: 'app.js', alias: 'Main Script' } },
          ],
        },
      ],
    });
    expect(md).toBe('Check [[CHM RPA]] and [[app.js|Main Script]]');

    const spanned = convertWikilinksToHtmlSpans('See [[CHM RPA]] and `[[Code]]`');
    expect(spanned).toContain('data-type="wiki-link"');
    expect(spanned).toContain('data-target="CHM RPA"');
    expect(spanned).toContain('`[[Code]]`');

    const html = parseMarkdownToTiptapHtml('See [[CHM RPA|Bot]]\n\n```js\narr[[0]]\n```');
    expect(html).toContain('data-type="wiki-link"');
    expect(html).toContain('data-target="CHM RPA"');
    expect(html).toContain('data-alias="Bot"');
    expect(html).not.toContain('data-target="0"');
  });

  it('extracts H1-H3 outline headings while skipping code blocks and classifies PARA categories', () => {
    const md = [
      '# Main Title',
      '```bash',
      '# bash comment not a heading',
      '```',
      '## Section A',
      '### Detail [[Link|Label]]',
    ].join('\n');

    expect(extractMarkdownOutline(md)).toEqual([
      { level: 1, text: 'Main Title', index: 0 },
      { level: 2, text: 'Section A', index: 1 },
      { level: 3, text: 'Detail Label', index: 2 },
    ]);

    expect(classifyParaCategory('1 - Projects / CHM RPA')).toBe('projects');
    expect(classifyParaCategory('Dev & Projects / CHM RPA')).toBe('projects');
    expect(classifyParaCategory('2 - Areas / Finance')).toBe('areas');
    expect(classifyParaCategory('3 - Resources / AI')).toBe('resources');
    expect(classifyParaCategory('4 - Archives / 2025')).toBe('archives');
    expect(classifyParaCategory('Daily Notes', '2026-12-28')).toBe('daily');
  });

  it('formats WIB dates/times and appends entries idempotently into Daily Note sections', () => {
    // 2026-12-28T17:30:00Z is 2026-12-29 00:30 WIB (UTC+7)!
    const utcEvening = new Date('2026-12-28T17:30:00Z');
    expect(formatWibDate(utcEvening)).toBe('2026-12-29');
    expect(formatWibTime(utcEvening)).toBe('00:30');

    const template = buildDailyNoteTemplate('2026-12-29');
    const step1 = insertIntoDailyNoteSection(
      template,
      'Deploy fix untuk [[CHM RPA]]',
      'Log Proyek & Tugas',
      '09:15',
    );
    expect(step1).toContain('## Log Proyek & Tugas\n- **09:15** Deploy fix untuk [[CHM RPA]]');

    const step2 = insertIntoDailyNoteSection(
      step1,
      'Follow up API [[app.js]]',
      'Log Proyek & Tugas',
      '14:40',
    );
    expect(step2).toContain('- **09:15** Deploy fix untuk [[CHM RPA]]\n- **14:40** Follow up API [[app.js]]');
  });

  it('detects unlinked mentions outside code blocks and existing wikilinks', () => {
    const md1 = 'Hari ini lanjut kerjakan CHM RPA di kantor.';
    expect(findUnlinkedMentionSnippet(md1, 'CHM RPA')).toContain('CHM RPA');

    const md2 = 'Hari ini lanjut kerjakan [[CHM RPA]] di kantor.';
    expect(findUnlinkedMentionSnippet(md2, 'CHM RPA')).toBeNull();

    const md3 = '```js\nconst project = "CHM RPA";\n```';
    expect(findUnlinkedMentionSnippet(md3, 'CHM RPA')).toBeNull();

    expect(buildNoteExcerpt('# Title\n\nIni [[CHM RPA|proyek]] penting.', 100)).toBe(
      'Title Ini proyek penting.',
    );
  });

  it('builds hybrid local + server knowledge graph preserving lazy-loaded server links and 0ms local edits', () => {
    const folders: LocalFolder[] = [
      {
        id: 'f1',
        name: '1 - Projects',
        parent_id: null,
        sort_order: 0,
        sync_seq: 1,
        created_at: 1,
        updated_at: 1,
        deleted_at: null,
      },
    ];
    const notes: LocalNote[] = [
      {
        id: 'n1',
        folder_id: 'f1',
        title: 'CHM RPA',
        content_json: '{}',
        content_md: 'Uses [[app.js]] and [[Future Feature]]',
        tags: ['rpa'],
        is_pinned: false,
        version: 1,
        sync_seq: 1,
        created_at: 1,
        updated_at: 10,
        deleted_at: null,
        is_content_loaded: true,
      },
      {
        id: 'n2',
        folder_id: 'f1',
        title: 'app.js',
        content_json: '{}',
        content_md: '',
        tags: [],
        is_pinned: false,
        version: 1,
        sync_seq: 2,
        created_at: 1,
        updated_at: 11,
        deleted_at: null,
        is_content_loaded: false, // Lazy-loaded on fresh device!
      },
    ];

    const folderPaths = buildLocalFolderPathMap(folders);
    const graph = buildHybridKnowledgeGraph(notes, folderPaths, {
      nodes: [
        {
          id: 'n2',
          title: 'app.js',
          folder_id: 'f1',
          folder_path: '1 - Projects',
          para_category: 'projects',
          tags: [],
          is_ghost: false,
          is_pinned: false,
          updated_at: 11,
          excerpt: 'Server cached excerpt',
          link_count: 1,
        },
      ],
      edges: [{ source: 'n2', target: 'n1', type: 'wikilink', context: 'back to project' }],
      stats: { total_notes: 2, total_links: 1, ghost_links: 0, orphan_count: 0 },
    });

    // Local n1 -> n2 and n1 -> ghost::future feature + Server n2 -> n1 all merged!
    expect(graph.edges.some((e) => e.source === 'n1' && e.target === 'n2')).toBe(true);
    expect(graph.edges.some((e) => e.source === 'n2' && e.target === 'n1')).toBe(true);
    expect(graph.edges.some((e) => e.source === 'n1' && e.target === 'ghost::future feature')).toBe(
      true,
    );
    expect(graph.stats.ghost_links).toBe(1);
    expect(graph.nodes.find((n) => n.id === 'n2')?.excerpt).toBe('Server cached excerpt');
  });

  it('handles CommonMark backtick info strings, unclosed multi-backtick runs, and buildNoteExcerpt closing fences (P1-12)', () => {
    const md = [
      'Here is ```inline code``` and [[After Inline]] on the same line.',
      'Unclosed ``double then `[[Inside Single]]` and [[Outside After]]',
      '```js',
      'const a = "[[Inside Fence]]";',
      '```not a closing fence',
      'const b = "[[Still Inside Fence]]";',
      '```',
      'Real link [[After Fence]].',
    ].join('\n');

    const links = extractWikilinks(md);
    expect(links.map((l) => l.target)).toEqual([
      'After Inline',
      'Outside After',
      'After Fence',
    ]);

    const excerptMd = [
      '```js',
      'secret1()',
      '```not-closing',
      'secret2()',
      '```',
      'Visible summary line.',
    ].join('\n');
    expect(buildNoteExcerpt(excerptMd, 100)).toBe('Visible summary line.');

    // Backtick info string containing backticks must not open a fence for outline extraction
    const outlineMd = [
      '```not-a-fence```',
      '## Real Heading',
      '```bash',
      '## Comment Heading',
      '```not-a-close',
      '## Still Inside Bash',
      '```',
      '## Closing Heading',
    ].join('\n');
    expect(extractMarkdownOutline(outlineMd)).toEqual([
      { level: 2, text: 'Real Heading', index: 0 },
      { level: 2, text: 'Closing Heading', index: 1 },
    ]);
  });

  it('ignores ## headings inside fenced code blocks in insertIntoDailyNoteSection (P2-6)', () => {
    const md = [
      '## Log Proyek & Tugas',
      '```md',
      '## Inbox / Ide Cepat',
      'example inside code',
      '```',
      '- Existing log item',
      '',
      '## Inbox / Ide Cepat',
      '- Real inbox item',
    ].join('\n');

    const updated = insertIntoDailyNoteSection(md, 'New idea', 'Inbox / Ide Cepat', '10:00');
    expect(updated).toContain('## Inbox / Ide Cepat\nexample inside code\n```');
    expect(updated).toContain('## Inbox / Ide Cepat\n- Real inbox item\n- **10:00** New idea');
  });

  it('respects oldFolderPath, case-only renames, conflicting noteId, and folder prefixes on rename (P0-3)', () => {
    const md = 'Compare [[Projects/Overview]], [[1 - Projects/Overview]], [[Areas/Overview]], and [[Overview]].';
    const res = replaceWikilinksOnRename(md, 'Overview', 'Summary', '1 - Projects');
    expect(res.changed).toBe(true);
    // Unrelated folder-qualified link must stay intact
    expect(res.updated).toContain('[[Areas/Overview]]');
    // Exact matching folder prefix and unqualified link are updated
    expect(res.updated).toContain('[[1 - Projects/Summary]]');
    expect(res.updated).toContain('[[Summary]]');
    // Partial non-segment folder name mismatch stays intact
    expect(res.updated).toContain('[[Projects/Overview]]');

    // Root note rename must not rewrite folder-qualified links
    const rootRes = replaceWikilinksOnRename('[[Areas/Overview]] and [[Overview]]', 'Overview', 'Summary', '');
    expect(rootRes.updated).toBe('[[Areas/Overview]] and [[Summary]]');

    // Case-only rename is skipped in both Markdown and TipTap JSON
    const tiptapDoc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            // Pinned to a DIFFERENT noteId -> must NOT be overwritten
            { type: 'wikiLink', attrs: { target: 'Overview', alias: null, noteId: 'other-id' } },
            // Pinned to the TARGET noteId with a folder prefix -> preserve prefix
            { type: 'wikiLink', attrs: { target: '1 - Projects/Overview', alias: null, noteId: 'target-id' } },
            // Unpinned wrong-folder link -> must NOT be overwritten when oldFolderPath is passed
            { type: 'wikiLink', attrs: { target: 'Areas/Overview', alias: null, noteId: null } },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Raw [[Areas/Overview]] and [[1 - Projects/Overview]]' },
          ],
        },
      ],
    });

    const caseOnly = updateTiptapJsonWikiLinksOnRename(tiptapDoc, 'Overview', 'overview', 'target-id', '1 - Projects');
    expect(caseOnly.changed).toBe(false);

    const renamed = updateTiptapJsonWikiLinksOnRename(tiptapDoc, 'Overview', 'Summary', 'target-id', '1 - Projects');
    expect(renamed.changed).toBe(true);
    const parsed = JSON.parse(renamed.updated);
    expect(parsed.content[0].content[0].attrs.target).toBe('Overview');
    expect(parsed.content[0].content[1].attrs.target).toBe('1 - Projects/Summary');
    expect(parsed.content[0].content[2].attrs.target).toBe('Areas/Overview');
    expect(parsed.content[1].content[0].text).toBe('Raw [[Areas/Overview]] and [[1 - Projects/Summary]]');
  });

  it('protects wikilinks containing * or _ from marked emphasis corruption across chips (P1-13)', () => {
    const html = parseMarkdownToTiptapHtml('Link [[Note_One]] and [[Note_Two]] plus [[A*B|C*D]] and [[X*Y]]');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const chips = Array.from(doc.querySelectorAll('span[data-type="wiki-link"]'));
    expect(chips.map((el) => el.getAttribute('data-target'))).toEqual([
      'Note_One',
      'Note_Two',
      'A*B',
      'X*Y',
    ]);
    expect(chips[2].getAttribute('data-alias')).toBe('C*D');
    expect(doc.querySelectorAll('em').length).toBe(0);

    // Aliased wikilinks inside GFM tables must not split columns
    const tableHtml = parseMarkdownToTiptapHtml('| Col |\n| --- |\n| [[Alpha|First]] |');
    expect(tableHtml).toContain('data-target="Alpha"');
    expect(tableHtml).toContain('data-alias="First"');
  });

  it('masks URLs in findUnlinkedMentionSnippet, supports Unicode fuzzyWikiKey, and links first safe mention with $ (P2-7, P2-9)', () => {
    // Non-ASCII titles must not collapse to empty string
    const candidates = [
      { id: 'jp1', title: '日本語ノート', folder_id: null },
      { id: 'ru1', title: 'Заметка дня', folder_id: null },
    ];
    expect(resolveWikiLinkTarget('日本語ノート', candidates)?.id).toBe('jp1');
    expect(resolveWikiLinkTarget('Заметка-дня', candidates)?.id).toBe('ru1');

    // URL targets and bare URLs must not produce false unlinked mention hits
    expect(findUnlinkedMentionSnippet('Check https://example.com/roadmap/alpha', 'roadmap')).toBeNull();
    expect(findUnlinkedMentionSnippet('See [docs](https://example.com/roadmap)', 'roadmap')).toBeNull();
    expect(findUnlinkedMentionSnippet('![img](https://cdn.example.com/roadmap.png)', 'roadmap')).toBeNull();
    expect(findUnlinkedMentionSnippet('See [roadmap docs](https://example.com/x)', 'roadmap')).not.toBeNull();

    // linkFirstUnlinkedMentionOutsideCode skips code, existing wikilinks, markdown links/images, bare URLs, and handles $ safely
    const md = [
      '```js',
      'const cost = "Price $100";',
      '```',
      'Inline `Price $100` and [[Price $100]] and [Price $100](https://example.com/price)',
      'Image ![Price $100](https://example.com/img.png) and https://example.com/Price$100',
      'Actual mention: the price $100 is approved, and another Price $100 later.',
    ].join('\n');

    const linked = linkFirstUnlinkedMentionOutsideCode(md, 'Price $100');
    expect(linked.changed).toBe(true);
    expect(linked.updated).toContain('const cost = "Price $100";');
    expect(linked.updated).toContain('Inline `Price $100` and [[Price $100]] and [Price $100](https://example.com/price)');
    expect(linked.updated).toContain('Image ![Price $100](https://example.com/img.png)');
    expect(linked.updated).toContain(
      'Actual mention: the [[Price $100]] is approved, and another Price $100 later.',
    );
  });

  it('re-resolves server ghost:: edges against newly created local notes in buildHybridKnowledgeGraph (P1-21)', () => {
    const folders: LocalFolder[] = [];
    const notes: LocalNote[] = [
      {
        id: 'n1',
        folder_id: null,
        title: 'Index',
        content_json: '{}',
        content_md: '',
        tags: [],
        is_pinned: false,
        version: 1,
        sync_seq: 1,
        created_at: 1,
        updated_at: 10,
        deleted_at: null,
        is_content_loaded: false,
      },
      {
        id: 'n-new',
        folder_id: null,
        title: 'Brand New Note',
        content_json: '{}',
        content_md: 'Just created locally',
        tags: [],
        is_pinned: false,
        version: 1,
        sync_seq: 2,
        created_at: 2,
        updated_at: 20,
        deleted_at: null,
        is_content_loaded: true,
      },
    ];

    const graph = buildHybridKnowledgeGraph(notes, buildLocalFolderPathMap(folders), {
      nodes: [
        {
          id: 'ghost::brand new note',
          title: 'Brand New Note',
          folder_id: null,
          folder_path: '',
          para_category: 'other',
          tags: [],
          is_ghost: true,
          is_pinned: false,
          updated_at: 1,
          excerpt: '',
          link_count: 1,
        },
      ],
      edges: [{ source: 'n1', target: 'ghost::brand new note', type: 'wikilink' }],
      stats: { total_notes: 1, total_links: 1, ghost_links: 1, orphan_count: 0 },
    });

    expect(graph.stats.ghost_links).toBe(0);
    expect(graph.nodes.some((n) => n.id.startsWith('ghost::'))).toBe(false);
    expect(graph.edges.some((e) => e.source === 'n1' && e.target === 'n-new')).toBe(true);
  });
});
