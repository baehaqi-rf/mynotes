import type { JSONContent } from '@tiptap/core';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { tokenizeWikilinksOutsideCode } from '@shared/wikilinks';

/**
 * Computes the minimal safe backtick fence length for a code block (PRD §3.1):
 * If the code contains N consecutive backticks (e.g. ```), wraps it with max(3, N + 1) backticks
 * so exported Markdown never breaks.
 */
export function computeSafeCodeFence(code: string): string {
  let maxRun = 0;
  const matches = code.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) {
        maxRun = run.length;
      }
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

export function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function tableToCsv(columns: string[], rows: string[][]): string {
  const lines: string[] = [];
  if (columns.length > 0) {
    lines.push(columns.map(escapeCsvCell).join(','));
  }
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvCell(cell ?? '')).join(','));
  }
  return lines.join('\n');
}

function escapeMdTableCell(value: string): string {
  return (value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function tableToMarkdown(columns: string[], rows: string[][]): string {
  const colCount = Math.max(
    columns.length,
    rows.reduce((max, r) => Math.max(max, r.length), 0),
  );
  if (colCount === 0) return '';

  const header = Array.from({ length: colCount }, (_, i) =>
    escapeMdTableCell(columns[i] ?? `Column ${i + 1}`),
  );
  const sep = Array.from({ length: colCount }, () => '---');
  const bodyLines = rows.map((r) =>
    `| ${Array.from({ length: colCount }, (_, i) => escapeMdTableCell(r[i] ?? '')).join(' | ')} |`,
  );

  return [`| ${header.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...bodyLines].join('\n');
}

function escapeLinkLabel(label: string): string {
  return label.replace(/\]/g, '\\]');
}

function escapeLinkUrl(url: string): string {
  return url.replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function escapeHtmlComment(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/-->/g, '--&gt;');
}

function unescapeHtmlComment(value: string): string {
  return value.replace(/--&gt;/g, '-->').replace(/&amp;/g, '&');
}

function wrapOutsideWhitespace(str: string, marker: string): string {
  if (!str || !str.trim()) return str;
  const match = str.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!match) return `${marker}${str}${marker}`;
  const [, leading, core, trailing] = match;
  return `${leading}${marker}${core}${marker}${trailing}`;
}

function serializeMarks(node: JSONContent): string {
  let text = node.text ?? '';
  if (!node.marks || node.marks.length === 0) {
    return text;
  }

  const hasCode = node.marks.some((m) => m.type === 'code');
  const linkMark = node.marks.find((m) => m.type === 'link');
  const formatMarks = node.marks.filter(
    (m) => m.type === 'strike' || m.type === 'italic' || m.type === 'bold',
  );

  // Escape `]` in non-code link labels (code spans take precedence over brackets in CommonMark)
  if (linkMark && !hasCode) {
    text = escapeLinkLabel(text);
  }

  // 1. Always wrap `code` innermost (CommonMark §6.1), space-padding backtick- or space-edged content
  if (hasCode) {
    const runs = text.match(/`+/g) ?? [];
    const tickCount = Math.max(1, ...runs.map((m) => m.length + 1));
    const delim = '`'.repeat(tickCount);
    const needsPad =
      text.startsWith('`') ||
      text.endsWith('`') ||
      (text.length > 0 && text.trim().length > 0 && text.startsWith(' ') && text.endsWith(' '));
    text = needsPad ? `${delim} ${text} ${delim}` : `${delim}${text}${delim}`;
  }

  // 2. Wrap emphasis/strike markers outside leading/trailing whitespace
  for (const mark of formatMarks) {
    switch (mark.type) {
      case 'bold':
        text = wrapOutsideWhitespace(text, '**');
        break;
      case 'italic':
        text = wrapOutsideWhitespace(text, '*');
        break;
      case 'strike':
        text = wrapOutsideWhitespace(text, '~~');
        break;
      default:
        break;
    }
  }

  // 3. Wrap `link` outermost
  if (linkMark) {
    const href = escapeLinkUrl(String(linkMark.attrs?.href ?? ''));
    text = `[${text}](${href})`;
  }

  return text;
}

function serializeInline(nodes?: JSONContent[]): string {
  if (!nodes || nodes.length === 0) return '';
  return nodes
    .map((child) => {
      if (child.type === 'text') return serializeMarks(child);
      if (child.type === 'hardBreak') return '  \n';
      if (child.type === 'wikiLink') {
        const target = String(child.attrs?.target ?? '').trim();
        const alias = typeof child.attrs?.alias === 'string' ? child.attrs.alias.trim() : '';
        if (!target) return '';
        return alias && alias !== target ? `[[${target}|${alias}]]` : `[[${target}]]`;
      }
      if (child.type === 'image') {
        const alt = escapeLinkLabel(String(child.attrs?.alt ?? ''));
        const src = escapeLinkUrl(String(child.attrs?.src ?? ''));
        return `![${alt}](${src})`;
      }
      return serializeInline(child.content);
    })
    .join('');
}

function serializeTableNode(node: JSONContent): string {
  const rows = node.content ?? [];
  if (rows.length === 0) return '';

  const matrix: string[][] = rows.map((row) =>
    (row.content ?? []).map((cell) => {
      const cellText = (cell.content ?? [])
        .map((p) => serializeInline(p.content))
        .join(' ')
        .trim();
      return cellText;
    }),
  );

  const [header, ...body] = matrix;
  return tableToMarkdown(header ?? [], body);
}

function indentLines(text: string, continuationIndent: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? '' : `${continuationIndent}${line}`))
    .join('\n');
}

function serializeList(node: JSONContent, indent = '', ordered = false): string {
  const items = node.content ?? [];
  const start = Number(node.attrs?.start ?? 1);

  return items
    .map((item, idx) => {
      let prefix = ordered ? `${start + idx}. ` : '- ';
      if (item.type === 'taskItem') {
        prefix = item.attrs?.checked ? '- [x] ' : '- [ ] ';
      }
      // Match continuation indent to marker width (2 for `- ` / task items, prefix.length for ordered lists >= 10)
      const markerWidth = item.type === 'taskItem' ? 2 : prefix.length;
      const contIndent = `${indent}${' '.repeat(markerWidth)}`;

      const blocks = item.content ?? [];
      if (blocks.length === 0) {
        return `${indent}${prefix}`.trimEnd();
      }

      const renderedBlocks = blocks.map((block, blockIdx) => {
        const isFirst = blockIdx === 0;
        if (block.type === 'paragraph') {
          const line = serializeInline(block.content);
          if (isFirst) {
            return `${indent}${prefix}${indentLines(line, contIndent).slice(contIndent.length)}`;
          }
          return indentLines(line, contIndent);
        }
        if (block.type === 'bulletList') {
          const nested = serializeList(block, contIndent, false);
          return isFirst ? `${indent}${prefix}${nested.slice(contIndent.length)}` : nested;
        }
        if (block.type === 'orderedList') {
          const nested = serializeList(block, contIndent, true);
          return isFirst ? `${indent}${prefix}${nested.slice(contIndent.length)}` : nested;
        }
        if (block.type === 'taskList') {
          const nested = serializeList(block, contIndent, false);
          return isFirst ? `${indent}${prefix}${nested.slice(contIndent.length)}` : nested;
        }

        const rendered = serializeBlock(block);
        if (isFirst) {
          return rendered
            .split('\n')
            .map((l, li) => (li === 0 ? `${indent}${prefix}${l}` : l === '' ? '' : `${contIndent}${l}`))
            .join('\n');
        }
        return indentLines(rendered, contIndent);
      });

      return renderedBlocks.join('\n');
    })
    .join('\n');
}

function serializeBlock(node: JSONContent): string {
  switch (node.type) {
    case 'heading': {
      const level = Math.min(Math.max(Number(node.attrs?.level ?? 1), 1), 6);
      return `${'#'.repeat(level)} ${serializeInline(node.content)}`;
    }
    case 'paragraph':
      return serializeInline(node.content);
    case 'bulletList':
      return serializeList(node, '', false);
    case 'orderedList':
      return serializeList(node, '', true);
    case 'taskList':
      return serializeList(node, '', false);
    case 'blockquote': {
      const inner = (node.content ?? []).map(serializeBlock).join('\n\n');
      return inner
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    }
    case 'codeBlock': {
      const rawLang = String(node.attrs?.language ?? '').trim();
      const lang = rawLang.toLowerCase() === 'auto' ? '' : rawLang;
      const code = (node.content ?? []).map((n) => n.text ?? '').join('');
      const fence = computeSafeCodeFence(code);
      return `${fence}${lang}\n${code}\n${fence}`;
    }
    case 'horizontalRule':
      return '---';
    case 'image': {
      const alt = escapeLinkLabel(String(node.attrs?.alt ?? ''));
      const src = escapeLinkUrl(String(node.attrs?.src ?? ''));
      return `![${alt}](${src})`;
    }
    case 'table':
      return serializeTableNode(node);
    case 'dataGrid': {
      const columns = Array.isArray(node.attrs?.columns) ? (node.attrs.columns as string[]) : [];
      const rows = Array.isArray(node.attrs?.rows) ? (node.attrs.rows as string[][]) : [];
      const title = typeof node.attrs?.title === 'string' ? node.attrs.title : '';
      const marker = title ? `<!-- data-grid: ${escapeHtmlComment(title)} -->\n` : '<!-- data-grid -->\n';
      // Serialize large data grids as portable Markdown tables (full CSV mirror when > 200 rows)
      if (rows.length <= 200) {
        return `${marker}${tableToMarkdown(columns, rows)}`;
      }
      const csv = tableToCsv(columns, rows);
      const fence = computeSafeCodeFence(csv);
      return `${marker}${fence}csv\n${csv}\n${fence}`;
    }
    default:
      if (node.content) {
        return node.content.map(serializeBlock).join('\n\n');
      }
      return '';
  }
}

/**
 * Serializes canonical Tiptap JSON into a clean, portable Markdown mirror for FTS5 & .md export.
 */
export function serializeTiptapToMarkdown(doc: JSONContent | null | undefined): string {
  if (!doc || !Array.isArray(doc.content)) {
    return '';
  }
  return doc.content
    .map((block) => serializeBlock(block))
    .filter((segment, idx, arr) => segment !== '' || (idx > 0 && arr[idx - 1] !== ''))
    .join('\n\n')
    .trim();
}

function parseCsvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell === '') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (csv[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

interface ExtractedDataGridPayload {
  title: string;
  columns: string[];
  rows: string[][];
}

/**
 * Extracts `<!-- data-grid: ... -->` markers followed by a Markdown `<table>` or fenced CSV `<pre><code>`
 * into an alphanumeric-keyed Map and replaces them with safe placeholder divs BEFORE DOMPurify strips comments.
 */
function extractDataGridComments(doc: Document, seed: string): Map<string, ExtractedDataGridPayload> {
  const grids = new Map<string, ExtractedDataGridPayload>();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_COMMENT);
  const commentNodes: Comment[] = [];
  let current: Node | null;
  while ((current = walker.nextNode())) {
    commentNodes.push(current as Comment);
  }

  let nonce = 'MYNOTESDG';
  while (seed.includes(nonce)) {
    nonce += 'X';
  }

  for (const comment of commentNodes) {
    const raw = comment.data.trim();
    const markerMatch = raw.match(/^data-grid(?::\s*([\s\S]*))?$/);
    if (!markerMatch) continue;

    const title = unescapeHtmlComment((markerMatch[1] ?? '').trim()) || 'Imported Spreadsheet';

    let next = comment.nextSibling;
    while (next && next.nodeType === 3 && !(next.textContent ?? '').trim()) {
      next = next.nextSibling;
    }
    if (!next || next.nodeType !== 1) continue;
    const nextEl = next as Element;

    let columns: string[] = [];
    let rows: string[][] = [];

    if (nextEl.tagName === 'TABLE') {
      const headerCells = nextEl.querySelectorAll('thead th, thead td');
      if (headerCells.length > 0) {
        columns = Array.from(headerCells).map((c) => (c.textContent ?? '').trim());
      }
      const bodyRows = nextEl.querySelectorAll('tbody tr');
      rows = Array.from(bodyRows).map((tr) =>
        Array.from(tr.querySelectorAll('td, th')).map((c) => (c.textContent ?? '').trim()),
      );
    } else if (nextEl.tagName === 'PRE') {
      const codeEl = nextEl.querySelector('code');
      const isCsv = !codeEl?.className || /\blanguage-csv\b/i.test(codeEl.className);
      if (!codeEl || !isCsv) continue;
      const csvText = (codeEl.textContent ?? '').replace(/\n$/, '');
      const matrix = parseCsvRows(csvText);
      if (matrix.length > 0) {
        columns = matrix[0];
        rows = matrix.slice(1);
      }
    } else {
      continue;
    }

    const token = `${nonce}${grids.size}END`;
    grids.set(token, { title, columns, rows });

    const div = doc.createElement('div');
    div.setAttribute('data-type', 'data-grid');
    div.setAttribute('data-grid-token', token);
    comment.parentNode?.replaceChild(div, comment);
    nextEl.remove();
  }

  return grids;
}

/**
 * Converts Markdown (from Raw Markdown mode or dragged .md files) to sanitized Tiptap-ready HTML.
 * - Tokenizes `[[wikilinks]]` outside code before `marked.parse()` so `*`/`_` cannot break DOM across chips.
 * - Preserves `<!-- data-grid -->` tables / CSV blocks across DOMPurify (including titles/cells with `-->`).
 * - Converts tight and loose GFM task list checkboxes (including nested sub-lists) into Tiptap's `<ul data-type="taskList">`.
 */
export function parseMarkdownToTiptapHtml(markdown: string): string {
  const { markdown: tokenized, restore } = tokenizeWikilinksOutsideCode(markdown || '');
  const rawHtml = marked.parse(tokenized, {
    gfm: true,
    breaks: false,
    async: false,
  }) as string;

  let restoredHtml = restore(rawHtml);

  // Extract data-grid markers BEFORE DOMPurify strips HTML comments (or drops attributes containing `-->`).
  // Wrap in <body> so HTML5 parsing keeps leading comments inside preParsed.body.
  let extractedGrids: Map<string, ExtractedDataGridPayload> | null = null;
  if (typeof DOMParser !== 'undefined' && restoredHtml.includes('<!-- data-grid')) {
    const preParsed = new DOMParser().parseFromString(`<body>${restoredHtml}</body>`, 'text/html');
    extractedGrids = extractDataGridComments(preParsed, restoredHtml);
    if (extractedGrids.size > 0) {
      restoredHtml = preParsed.body.innerHTML;
    }
  }

  const cleanHtml = DOMPurify.sanitize(restoredHtml, {
    USE_PROFILES: { html: true },
    ADD_ATTR: [
      'data-type',
      'data-checked',
      'data-target',
      'data-alias',
      'data-note-id',
      'data-title',
      'data-columns',
      'data-rows',
      'data-grid-token',
      'class',
      'checked',
      'type',
      'colspan',
      'rowspan',
    ],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
  });

  if (typeof DOMParser === 'undefined') {
    return cleanHtml;
  }

  const parsed = new DOMParser().parseFromString(cleanHtml, 'text/html');

  // Restore extracted data-grid payloads via DOM setAttribute (safe for `-->`, quotes, and `<script>` text)
  if (extractedGrids && extractedGrids.size > 0) {
    parsed.body.querySelectorAll('div[data-type="data-grid"][data-grid-token]').forEach((el) => {
      const token = el.getAttribute('data-grid-token');
      el.removeAttribute('data-grid-token');
      const payload = token ? extractedGrids?.get(token) : undefined;
      if (!payload) return;
      el.setAttribute('data-title', payload.title);
      el.setAttribute('data-columns', JSON.stringify(payload.columns));
      el.setAttribute('data-rows', JSON.stringify(payload.rows));
    });
  }

  // Upgrade standard marked task list HTML (tight AND loose) into Tiptap TaskList markup
  const blockTags = new Set(['P', 'UL', 'OL', 'PRE', 'BLOCKQUOTE', 'TABLE', 'DIV']);
  const checkboxes = parsed.body.querySelectorAll(
    'li > input[type="checkbox"], li > p:first-child > input[type="checkbox"]',
  );
  checkboxes.forEach((checkbox) => {
    const parent = checkbox.parentElement;
    const li = parent?.tagName === 'P' ? parent.parentElement : parent;
    const ul = li?.parentElement;
    if (!li || !ul || li.tagName !== 'LI' || ul.tagName !== 'UL') return;

    ul.setAttribute('data-type', 'taskList');
    li.setAttribute('data-type', 'taskItem');
    li.setAttribute('data-checked', checkbox.hasAttribute('checked') ? 'true' : 'false');
    checkbox.remove();

    // Trim leading whitespace left immediately after the removed checkbox
    const textContainer = parent?.tagName === 'P' ? parent : li;
    if (textContainer.firstChild && textContainer.firstChild.nodeType === 3) {
      const trimmedStart = (textContainer.firstChild.textContent ?? '').replace(/^\s+/, '');
      if (trimmedStart) {
        textContainer.firstChild.textContent = trimmedStart;
      } else {
        textContainer.removeChild(textContainer.firstChild);
      }
    }

    const hasBlock = Array.from(li.children).some((el) => blockTags.has(el.tagName));
    if (!hasBlock) {
      const p = parsed.createElement('p');
      while (li.firstChild) {
        p.appendChild(li.firstChild);
      }
      li.appendChild(p);
    } else if (parent?.tagName !== 'P') {
      // Tight task item with nested sub-list: wrap leading inline nodes before the first block into <p>
      const leadingInline: ChildNode[] = [];
      for (const child of Array.from(li.childNodes)) {
        if (child.nodeType === 1 && blockTags.has((child as Element).tagName)) {
          break;
        }
        leadingInline.push(child);
      }
      if (leadingInline.some((n) => n.nodeType !== 3 || (n.textContent ?? '').trim() !== '')) {
        const p = parsed.createElement('p');
        li.insertBefore(p, leadingInline[0]);
        for (const n of leadingInline) {
          p.appendChild(n);
        }
      }
    }
  });

  return parsed.body.innerHTML;
}
