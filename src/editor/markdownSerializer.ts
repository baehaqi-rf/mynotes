import type { JSONContent } from '@tiptap/core';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { convertWikilinksToHtmlSpans } from '@shared/wikilinks';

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

function serializeMarks(node: JSONContent): string {
  let text = node.text ?? '';
  if (!node.marks || node.marks.length === 0) {
    return text;
  }

  for (const mark of node.marks) {
    switch (mark.type) {
      case 'code': {
        const tickCount = Math.max(1, ...(text.match(/`+/g) ?? []).map((m) => m.length + 1));
        const delim = '`'.repeat(tickCount);
        text = `${delim}${text}${delim}`;
        break;
      }
      case 'bold':
        text = `**${text}**`;
        break;
      case 'italic':
        text = `*${text}*`;
        break;
      case 'strike':
        text = `~~${text}~~`;
        break;
      case 'link': {
        const href = String(mark.attrs?.href ?? '');
        text = `[${text}](${href})`;
        break;
      }
      default:
        break;
    }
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
        const alt = String(child.attrs?.alt ?? '');
        const src = String(child.attrs?.src ?? '');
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

function serializeList(node: JSONContent, indent = '', ordered = false): string {
  const items = node.content ?? [];
  const start = Number(node.attrs?.start ?? 1);

  return items
    .map((item, idx) => {
      let prefix = ordered ? `${start + idx}. ` : '- ';
      if (item.type === 'taskItem') {
        prefix = item.attrs?.checked ? '- [x] ' : '- [ ] ';
      }

      const blocks = item.content ?? [];
      const renderedBlocks = blocks.map((block, blockIdx) => {
        if (block.type === 'paragraph') {
          const line = serializeInline(block.content);
          return blockIdx === 0 ? `${indent}${prefix}${line}` : `${indent}  ${line}`;
        }
        if (block.type === 'bulletList') {
          return serializeList(block, `${indent}  `, false);
        }
        if (block.type === 'orderedList') {
          return serializeList(block, `${indent}  `, true);
        }
        if (block.type === 'taskList') {
          return serializeList(block, `${indent}  `, false);
        }
        return `${indent}  ${serializeBlock(block)}`;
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
      const lang = String(node.attrs?.language ?? '').trim();
      const code = (node.content ?? []).map((n) => n.text ?? '').join('');
      const fence = computeSafeCodeFence(code);
      return `${fence}${lang}\n${code}\n${fence}`;
    }
    case 'horizontalRule':
      return '---';
    case 'image': {
      const alt = String(node.attrs?.alt ?? '');
      const src = String(node.attrs?.src ?? '');
      return `![${alt}](${src})`;
    }
    case 'table':
      return serializeTableNode(node);
    case 'dataGrid': {
      const columns = Array.isArray(node.attrs?.columns) ? (node.attrs.columns as string[]) : [];
      const rows = Array.isArray(node.attrs?.rows) ? (node.attrs.rows as string[][]) : [];
      const title = typeof node.attrs?.title === 'string' ? node.attrs.title : '';
      // Serialize large data grids as portable Markdown tables (capped preview comment if huge, full CSV mirror)
      if (rows.length <= 200) {
        const heading = title ? `<!-- data-grid: ${title} -->\n` : '';
        return `${heading}${tableToMarkdown(columns, rows)}`;
      }
      const csv = tableToCsv(columns, rows);
      const fence = computeSafeCodeFence(csv);
      const label = title ? `<!-- data-grid: ${title} -->\n` : '';
      return `${label}${fence}csv\n${csv}\n${fence}`;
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

/**
 * Converts Markdown (from Raw Markdown mode or dragged .md files) to sanitized Tiptap-ready HTML.
 * Converts GFM task list checkboxes into Tiptap's `<ul data-type="taskList">` structure.
 */
export function parseMarkdownToTiptapHtml(markdown: string): string {
  const preprocessed = convertWikilinksToHtmlSpans(markdown || '');
  const rawHtml = marked.parse(preprocessed, {
    gfm: true,
    breaks: false,
    async: false,
  }) as string;

  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ADD_ATTR: [
      'data-type',
      'data-checked',
      'data-target',
      'data-alias',
      'data-note-id',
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

  // Upgrade standard marked task list HTML into Tiptap TaskList markup
  const parsed = new DOMParser().parseFromString(cleanHtml, 'text/html');
  const checkboxes = parsed.body.querySelectorAll('li > input[type="checkbox"]');
  checkboxes.forEach((checkbox) => {
    const li = checkbox.parentElement;
    const ul = li?.parentElement;
    if (!li || !ul) return;

    ul.setAttribute('data-type', 'taskList');
    li.setAttribute('data-type', 'taskItem');
    li.setAttribute('data-checked', checkbox.hasAttribute('checked') ? 'true' : 'false');
    checkbox.remove();

    // Wrap remaining inline text inside <p> as expected by Tiptap TaskItem
    const hasBlock = Array.from(li.children).some((el) =>
      ['P', 'UL', 'OL', 'PRE', 'BLOCKQUOTE'].includes(el.tagName),
    );
    if (!hasBlock) {
      const p = parsed.createElement('p');
      while (li.firstChild) {
        p.appendChild(li.firstChild);
      }
      li.appendChild(p);
    }
  });

  return parsed.body.innerHTML;
}
