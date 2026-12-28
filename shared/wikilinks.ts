import type { ParaCategory } from './types';

export interface ExtractedWikiLink {
  raw: string;
  target: string;
  alias: string | null;
  normalizedTarget: string;
  contextSnippet: string;
}

export interface OutlineHeading {
  level: 1 | 2 | 3;
  text: string;
  index: number;
}

export interface NoteResolutionCandidate {
  id: string;
  title: string;
  folder_id: string | null;
  folder_path?: string;
}

export const PARA_FOLDER_NAMES = [
  '1 - Projects',
  '2 - Areas',
  '3 - Resources',
  '4 - Archives',
  'Daily Notes',
] as const;

export const DAILY_NOTES_FOLDER_NAME = 'Daily Notes';

export const PARA_COLORS: Record<
  ParaCategory,
  { fill: string; glow: string; badgeBg: string; badgeText: string; label: string }
> = {
  projects: {
    fill: '#6366f1', // Indigo
    glow: 'rgba(99, 102, 241, 0.55)',
    badgeBg: 'rgba(99, 102, 241, 0.14)',
    badgeText: '#818cf8',
    label: 'Projects',
  },
  areas: {
    fill: '#10b981', // Emerald
    glow: 'rgba(16, 185, 129, 0.52)',
    badgeBg: 'rgba(16, 185, 129, 0.14)',
    badgeText: '#34d399',
    label: 'Areas',
  },
  resources: {
    fill: '#f59e0b', // Amber
    glow: 'rgba(245, 158, 11, 0.52)',
    badgeBg: 'rgba(245, 158, 11, 0.14)',
    badgeText: '#fbbf24',
    label: 'Resources',
  },
  archives: {
    fill: '#64748b', // Slate
    glow: 'rgba(100, 116, 139, 0.45)',
    badgeBg: 'rgba(100, 116, 139, 0.16)',
    badgeText: '#94a3b8',
    label: 'Archives',
  },
  daily: {
    fill: '#06b6d4', // Cyan
    glow: 'rgba(6, 182, 212, 0.55)',
    badgeBg: 'rgba(6, 182, 212, 0.14)',
    badgeText: '#22d3ee',
    label: 'Daily Notes',
  },
  other: {
    fill: '#a855f7', // Violet
    glow: 'rgba(168, 85, 247, 0.50)',
    badgeBg: 'rgba(168, 85, 247, 0.14)',
    badgeText: '#c084fc',
    label: 'General',
  },
};

export function normalizeWikiKey(raw: string): string {
  return raw
    .trim()
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function fuzzyWikiKey(raw: string): string {
  return normalizeWikiKey(raw).replace(/[^\p{L}\p{N}/]+/gu, '');
}

export function classifyParaCategory(folderPath: string, title = ''): ParaCategory {
  const path = folderPath.toLowerCase();
  const normTitle = title.trim();
  if (
    /daily\s*notes?/i.test(path) ||
    /^\d{4}-\d{2}-\d{2}(?:\b|$)/.test(normTitle)
  ) {
    return 'daily';
  }
  if (/(^|\/)\s*(1\s*[-–.]?\s*)?projects?\b|dev\s*&\s*projects/i.test(path)) {
    return 'projects';
  }
  if (/(^|\/)\s*(2\s*[-–.]?\s*)?areas?\b/i.test(path)) {
    return 'areas';
  }
  if (/(^|\/)\s*(3\s*[-–.]?\s*)?resources?\b/i.test(path)) {
    return 'resources';
  }
  if (/(^|\/)\s*(4\s*[-–.]?\s*)?archives?\b/i.test(path)) {
    return 'archives';
  }
  return 'other';
}

interface FenceState {
  char: '`' | '~';
  length: number;
}

/**
 * Matches a CommonMark §4.5 opening code fence (0–3 leading spaces, >=3 backticks or tildes).
 * Backtick opening fences cannot contain backticks in their info string.
 */
function matchOpeningFence(line: string): FenceState | null {
  const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
  if (!fenceMatch) return null;
  const char = fenceMatch[1][0] as '`' | '~';
  const info = line.slice(fenceMatch[0].length);
  if (char === '`' && info.includes('`')) {
    return null;
  }
  return {
    char,
    length: fenceMatch[1].length,
  };
}

/**
 * Matches a CommonMark §4.5 closing code fence (same char, >= opening length, trailing whitespace only).
 */
function isClosingFence(line: string, fence: FenceState): boolean {
  const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
  if (!fenceMatch) return false;
  if (fenceMatch[1][0] !== fence.char || fenceMatch[1].length < fence.length) {
    return false;
  }
  return line.slice(fenceMatch[0].length).trim() === '';
}

function findClosingBacktickRun(line: string, fromIndex: number, length: number): number {
  let pos = fromIndex;
  while (pos < line.length) {
    const start = line.indexOf('`', pos);
    if (start === -1) return -1;
    let end = start;
    while (end < line.length && line[end] === '`') {
      end++;
    }
    if (end - start === length) {
      return start;
    }
    pos = end;
  }
  return -1;
}

/**
 * Splits a Markdown string into segments outside vs inside fenced code blocks and inline code spans,
 * allowing wikilink parsing and replacement without EVER touching source code (e.g. `arr[[0]]`).
 */
function transformOutsideCode(
  markdown: string,
  onPlainLine: (line: string, lineIndex: number) => string,
): string {
  const lines = markdown.split('\n');
  let fence: FenceState | null = null;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (fence) {
      out.push(line);
      if (isClosingFence(line, fence)) {
        fence = null;
      }
      continue;
    }

    const open = matchOpeningFence(line);
    if (open) {
      fence = open;
      out.push(line);
      continue;
    }

    out.push(processInlineCodeSegments(line, (segment) => onPlainLine(segment, i)));
  }

  return out.join('\n');
}

function processInlineCodeSegments(line: string, transform: (plain: string) => string): string {
  if (!line.includes('`')) {
    return transform(line);
  }

  let result = '';
  let plainBuffer = '';
  let cursor = 0;

  while (cursor < line.length) {
    const tickStart = line.indexOf('`', cursor);
    if (tickStart === -1) {
      plainBuffer += line.slice(cursor);
      break;
    }

    plainBuffer += line.slice(cursor, tickStart);

    // Count backtick delimiter length
    let tickEnd = tickStart;
    while (tickEnd < line.length && line[tickEnd] === '`') {
      tickEnd++;
    }
    const delimLen = tickEnd - tickStart;
    const closeIdx = findClosingBacktickRun(line, tickEnd, delimLen);

    if (closeIdx === -1) {
      // Unclosed backtick run — emit delimiter as literal plain text and keep scanning
      plainBuffer += line.slice(tickStart, tickEnd);
      cursor = tickEnd;
      continue;
    }

    if (plainBuffer) {
      result += transform(plainBuffer);
      plainBuffer = '';
    }
    // Preserve inline code verbatim
    result += line.slice(tickStart, closeIdx + delimLen);
    cursor = closeIdx + delimLen;
  }

  if (plainBuffer) {
    result += transform(plainBuffer);
  }

  return result;
}

const WIKILINK_REGEX = /\[\[([^\[\]\r\n|]+?)(?:\|([^\[\]\r\n]+?))?\]\]/g;

function cleanSnippet(line: string, maxLen = 140): string {
  const cleaned = line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+\[[ xX]\]\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Extracts all unique `[[Target]]` and `[[Target|Alias]]` wikilinks from Markdown,
 * strictly ignoring fenced code blocks and inline code spans.
 */
export function extractWikilinks(markdown: string): ExtractedWikiLink[] {
  if (!markdown || !markdown.includes('[[')) return [];

  const found: ExtractedWikiLink[] = [];
  const seen = new Set<string>();
  const lines = markdown.split('\n');

  transformOutsideCode(markdown, (segment, lineIndex) => {
    WIKILINK_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = WIKILINK_REGEX.exec(segment)) !== null) {
      const target = match[1].trim();
      const alias = match[2]?.trim() || null;
      if (!target || target.length > 200) continue;

      const normalizedTarget = normalizeWikiKey(target);
      if (!normalizedTarget) continue;

      const dedupeKey = `${normalizedTarget}::${(alias ?? '').toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      found.push({
        raw: match[0],
        target,
        alias,
        normalizedTarget,
        contextSnippet: cleanSnippet(lines[lineIndex] ?? segment),
      });
    }
    return segment;
  });

  return found;
}

/**
 * Resolves a wikilink target string against candidate notes.
 * Resolution priority:
 * 1. Exact folder/title path match (e.g. `CHM RPA/js/app.js`)
 * 2. Exact case-insensitive title match (preferring same folder when duplicates exist)
 * 3. Punctuation/hyphen-insensitive fuzzy title match (e.g. `CHM-RPA` -> `CHM RPA`)
 */
export function resolveWikiLinkTarget<T extends NoteResolutionCandidate>(
  target: string,
  candidates: T[],
  sourceFolderId?: string | null,
): T | null {
  const norm = normalizeWikiKey(target);
  if (!norm) return null;

  // 1. Folder-path disambiguation if target contains `/`
  if (norm.includes('/')) {
    const pathMatches = candidates.filter((c) => {
      const fullPath = c.folder_path
        ? normalizeWikiKey(`${c.folder_path}/${c.title}`)
        : normalizeWikiKey(c.title);
      return fullPath === norm || fullPath.endsWith(`/${norm}`);
    });
    if (pathMatches.length > 0) {
      return pathMatches[0];
    }
  }

  // 2. Exact normalized title match
  const exactMatches = candidates.filter((c) => normalizeWikiKey(c.title) === norm);
  if (exactMatches.length === 1) {
    return exactMatches[0];
  }
  if (exactMatches.length > 1) {
    if (sourceFolderId) {
      const sameFolder = exactMatches.find((c) => c.folder_id === sourceFolderId);
      if (sameFolder) return sameFolder;
    }
    return exactMatches[0];
  }

  // 3. Fuzzy punctuation-insensitive fallback (only if unambiguous or exact normalized stem)
  const fuzzy = fuzzyWikiKey(target);
  if (fuzzy.length >= 2) {
    const fuzzyMatches = candidates.filter((c) => fuzzyWikiKey(c.title) === fuzzy);
    if (fuzzyMatches.length === 1) {
      return fuzzyMatches[0];
    }
    if (fuzzyMatches.length > 1 && sourceFolderId) {
      const sameFolder = fuzzyMatches.find((c) => c.folder_id === sourceFolderId);
      if (sameFolder) return sameFolder;
    }
  }

  return null;
}

function doesFolderPrefixMatch(prefix: string, oldFolderPath: string): boolean {
  const normPrefix = normalizeWikiKey(prefix).replace(/^\/+|\/+$/g, '');
  const normOldFolder = normalizeWikiKey(oldFolderPath).replace(/^\/+|\/+$/g, '');
  if (!normPrefix || !normOldFolder) return false;
  return normPrefix === normOldFolder || normOldFolder.endsWith(`/${normPrefix}`);
}

/**
 * Replaces `[[oldTitle]]` / `[[oldTitle|alias]]` with `[[newTitle]]` / `[[newTitle|alias]]`
 * in Markdown, strictly outside fenced code blocks and inline code.
 * When `oldFolderPath` is provided, folder-qualified links (`[[Folder/Title]]`) are only rewritten
 * if their folder prefix matches `oldFolderPath`.
 */
export function replaceWikilinksOnRename(
  markdown: string,
  oldTitle: string,
  newTitle: string,
  oldFolderPath?: string,
): { updated: string; changed: boolean } {
  const oldNorm = normalizeWikiKey(oldTitle);
  const trimmedNew = newTitle.trim();
  if (!oldNorm || !trimmedNew || oldNorm === normalizeWikiKey(trimmedNew)) {
    return { updated: markdown, changed: false };
  }

  let changed = false;
  const updated = transformOutsideCode(markdown, (segment) => {
    WIKILINK_REGEX.lastIndex = 0;
    return segment.replace(WIKILINK_REGEX, (full, rawTarget: string, rawAlias?: string) => {
      const targetTrim = rawTarget.trim();
      const targetNorm = normalizeWikiKey(targetTrim);

      if (targetNorm === oldNorm) {
        changed = true;
        return rawAlias ? `[[${trimmedNew}|${rawAlias.trim()}]]` : `[[${trimmedNew}]]`;
      }

      // Handle folder-qualified path links like [[Projects/Old Title]]
      if (targetNorm.endsWith(`/${oldNorm}`)) {
        const slashIdx = targetTrim.lastIndexOf('/');
        const prefix = targetTrim.slice(0, slashIdx);
        if (oldFolderPath !== undefined && !doesFolderPrefixMatch(prefix, oldFolderPath)) {
          return full;
        }
        const prefixWithSlash = targetTrim.slice(0, slashIdx + 1);
        changed = true;
        return rawAlias
          ? `[[${prefixWithSlash}${trimmedNew}|${rawAlias.trim()}]]`
          : `[[${prefixWithSlash}${trimmedNew}]]`;
      }

      return full;
    });
  });

  return { updated, changed };
}

/**
 * Updates TipTap JSON `wikiLink` nodes (and raw text wikilinks outside code blocks/marks)
 * when a referenced note is renamed.
 * - Skips case-only renames consistently with `replaceWikilinksOnRename`.
 * - Never overwrites a `wikiLink` node explicitly pinned to a different `noteId`.
 * - Preserves existing folder prefixes on folder-qualified links (including when matched by `targetNoteId`).
 * - When `oldFolderPath` is provided, unpinned folder-qualified links are only rewritten if their prefix matches.
 */
export function updateTiptapJsonWikiLinksOnRename(
  contentJson: string,
  oldTitle: string,
  newTitle: string,
  targetNoteId?: string,
  oldFolderPath?: string,
): { updated: string; changed: boolean } {
  const oldNorm = normalizeWikiKey(oldTitle);
  const trimmedNew = newTitle.trim();
  if (
    !contentJson ||
    contentJson === '{}' ||
    !oldNorm ||
    !trimmedNew ||
    oldNorm === normalizeWikiKey(trimmedNew)
  ) {
    return { updated: contentJson, changed: false };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(contentJson) as Record<string, unknown>;
  } catch {
    return { updated: contentJson, changed: false };
  }

  let changed = false;

  const walk = (node: Record<string, unknown>) => {
    if (node.type === 'codeBlock') return;

    if (node.type === 'wikiLink') {
      const attrs = (node.attrs ?? {}) as Record<string, unknown>;
      const target = typeof attrs.target === 'string' ? attrs.target : '';
      const targetTrim = target.trim();
      const nodeId = typeof attrs.noteId === 'string' && attrs.noteId.trim() ? attrs.noteId.trim() : null;
      const targetNorm = normalizeWikiKey(targetTrim);

      // Never overwrite a link explicitly pinned to a different note ID
      if (targetNoteId && nodeId && nodeId !== targetNoteId) {
        return;
      }

      const matchesById = Boolean(targetNoteId && nodeId === targetNoteId);
      const matchesByExactTitle = !matchesById && targetNorm === oldNorm;
      const matchesByFolderTitle =
        !matchesById &&
        targetNorm.endsWith(`/${oldNorm}`) &&
        (oldFolderPath === undefined ||
          doesFolderPrefixMatch(targetTrim.slice(0, targetTrim.lastIndexOf('/')), oldFolderPath));

      if (matchesById || matchesByExactTitle || matchesByFolderTitle) {
        const slashIdx = targetTrim.lastIndexOf('/');
        const nextTarget =
          slashIdx !== -1 ? `${targetTrim.slice(0, slashIdx + 1)}${trimmedNew}` : trimmedNew;
        if (nextTarget !== target) {
          attrs.target = nextTarget;
          node.attrs = attrs;
          changed = true;
        }
      }
      return;
    }

    if (node.type === 'text' && typeof node.text === 'string') {
      const marks = Array.isArray(node.marks) ? (node.marks as Array<{ type?: string }>) : [];
      if (!marks.some((m) => m.type === 'code')) {
        const replaced = replaceWikilinksOnRename(node.text, oldTitle, trimmedNew, oldFolderPath);
        if (replaced.changed) {
          node.text = replaced.updated;
          changed = true;
        }
      }
      return;
    }

    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        if (child && typeof child === 'object') {
          walk(child as Record<string, unknown>);
        }
      }
    }
  };

  walk(parsed);
  return {
    updated: changed ? JSON.stringify(parsed) : contentJson,
    changed,
  };
}

/**
 * Extracts H1–H3 outline headings from Markdown, skipping fenced code blocks.
 */
export function extractMarkdownOutline(markdown: string): OutlineHeading[] {
  if (!markdown) return [];
  const headings: OutlineHeading[] = [];
  const lines = markdown.split('\n');
  let fence: FenceState | null = null;
  let idx = 0;

  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence)) {
        fence = null;
      }
      continue;
    }
    const open = matchOpeningFence(line);
    if (open) {
      fence = open;
      continue;
    }

    const headingMatch = line.match(/^(#{1,3})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3;
      const text = headingMatch[2]
        .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
        .replace(/\[\[([^\]]+)\]\]/g, '$1')
        .replace(/[*_`~]/g, '')
        .trim();
      if (text) {
        headings.push({ level, text, index: idx++ });
      }
    }
  }

  return headings;
}

/**
 * Produces a clean plain-text excerpt for hover preview cards.
 */
export function buildNoteExcerpt(markdown: string, maxLen = 160): string {
  if (!markdown) return '';
  const plainLines: string[] = [];
  let fence: FenceState | null = null;

  for (const line of markdown.split('\n')) {
    if (fence) {
      if (isClosingFence(line, fence)) {
        fence = null;
      }
      continue;
    }
    const open = matchOpeningFence(line);
    if (open) {
      fence = open;
      continue;
    }

    const stripped = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/[*_`~>]/g, '')
      .trim();

    if (stripped) {
      plainLines.push(stripped);
      if (plainLines.join(' ').length >= maxLen + 20) break;
    }
  }

  const joined = plainLines.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Formats a Date as YYYY-MM-DD in Asia/Jakarta (WIB, UTC+7).
 */
export function formatWibDate(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

/**
 * Formats a Date as HH:MM in Asia/Jakarta (WIB, UTC+7).
 */
export function formatWibTime(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hour}:${minute}`;
}

export function buildDailyNoteTemplate(dateStr: string): string {
  return [
    `# Daily Note — ${dateStr}`,
    '',
    '## Fokus Hari Ini',
    '- [ ] ',
    '',
    '## Log Proyek & Tugas',
    '- ',
    '',
    '## Inbox / Ide Cepat',
    '- ',
    '',
    '## Refleksi Singkat',
    '- ',
  ].join('\n');
}

/**
 * Appends a timestamped bullet entry into a Daily Note section (idempotent & non-destructive).
 * Ignores `## ` headings that appear inside fenced code blocks.
 */
export function insertIntoDailyNoteSection(
  existingMd: string,
  entry: string,
  sectionHint?: string,
  wibTime?: string,
): string {
  const cleanEntry = entry.trim();
  if (!cleanEntry) return existingMd;

  const formattedLine = wibTime ? `- **${wibTime}** ${cleanEntry}` : `- ${cleanEntry}`;
  const targetSection = (sectionHint?.trim() || 'Inbox / Ide Cepat').toLowerCase();

  const lines = existingMd.split('\n');
  let matchedHeadingIdx = -1;
  let fence: FenceState | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (fence) {
      if (isClosingFence(lines[i], fence)) {
        fence = null;
      }
      continue;
    }
    const open = matchOpeningFence(lines[i]);
    if (open) {
      fence = open;
      continue;
    }

    const headingMatch = lines[i].match(/^##\s+(.+)$/);
    if (!headingMatch) continue;
    const headingText = headingMatch[1].trim().toLowerCase();
    if (
      headingText === targetSection ||
      headingText.includes(targetSection) ||
      (targetSection === 'inbox' && headingText.includes('inbox')) ||
      (targetSection === 'log' && headingText.includes('log')) ||
      (targetSection === 'fokus' && headingText.includes('fokus')) ||
      (targetSection === 'refleksi' && headingText.includes('refleksi'))
    ) {
      matchedHeadingIdx = i;
      break;
    }
  }

  if (matchedHeadingIdx === -1) {
    const headingTitle = sectionHint?.trim() || 'Inbox / Ide Cepat';
    const trimmed = existingMd.trimEnd();
    return trimmed
      ? `${trimmed}\n\n## ${headingTitle}\n${formattedLine}`
      : `## ${headingTitle}\n${formattedLine}`;
  }

  // Find end of this section (before next `## ` heading outside fenced code blocks)
  let insertAt = lines.length;
  fence = null;
  for (let i = matchedHeadingIdx + 1; i < lines.length; i++) {
    if (fence) {
      if (isClosingFence(lines[i], fence)) {
        fence = null;
      }
      continue;
    }
    const open = matchOpeningFence(lines[i]);
    if (open) {
      fence = open;
      continue;
    }

    if (/^##\s+/.test(lines[i])) {
      insertAt = i;
      break;
    }
  }

  // Replace empty placeholder bullet (`- ` or `- [ ] `) if it is the only line in the section
  const sectionSlice = lines.slice(matchedHeadingIdx + 1, insertAt);
  const nonEmptyIndices: number[] = [];
  for (let j = 0; j < sectionSlice.length; j++) {
    if (sectionSlice[j].trim() !== '') {
      nonEmptyIndices.push(matchedHeadingIdx + 1 + j);
    }
  }

  if (
    nonEmptyIndices.length === 1 &&
    /^-\s*(\[\s*\])?$/.test(lines[nonEmptyIndices[0]].trim())
  ) {
    lines[nonEmptyIndices[0]] = formattedLine;
    return lines.join('\n');
  }

  // Insert right after the last non-empty line in the section
  const insertionPoint =
    nonEmptyIndices.length > 0 ? nonEmptyIndices[nonEmptyIndices.length - 1] + 1 : matchedHeadingIdx + 1;
  lines.splice(insertionPoint, 0, formattedLine);
  return lines.join('\n');
}

function escapeHtmlAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatWikiLinkHtmlSpan(target: string, alias?: string | null): string {
  const cleanTarget = target.trim();
  const cleanAlias = alias?.trim() || '';
  const label = escapeHtmlAttr(cleanAlias || cleanTarget);
  return `<span data-type="wiki-link" data-target="${escapeHtmlAttr(cleanTarget)}"${
    cleanAlias ? ` data-alias="${escapeHtmlAttr(cleanAlias)}"` : ''
  } class="wiki-link-chip">${label}</span>`;
}

export interface TokenizedWikilinks {
  markdown: string;
  restore: (html: string) => string;
}

/**
 * Replaces `[[target]]` / `[[target|alias]]` outside code blocks/inline code with opaque
 * alphanumeric tokens so `marked.parse()` cannot interpret `*`/`_`/`|` inside targets or aliases
 * across chip boundaries.
 */
export function tokenizeWikilinksOutsideCode(markdown: string): TokenizedWikilinks {
  if (!markdown || !markdown.includes('[[')) {
    return { markdown, restore: (html) => html };
  }

  const tokens: Array<{ token: string; html: string }> = [];
  let nonce = 'MYNOTESWL';
  while (markdown.includes(nonce)) {
    nonce += 'X';
  }

  const tokenized = transformOutsideCode(markdown, (segment) => {
    WIKILINK_REGEX.lastIndex = 0;
    return segment.replace(WIKILINK_REGEX, (full, rawTarget: string, rawAlias?: string) => {
      const target = rawTarget.trim();
      const alias = rawAlias?.trim() || '';
      if (!target) return full;
      const token = `${nonce}${tokens.length}END`;
      tokens.push({ token, html: formatWikiLinkHtmlSpan(target, alias) });
      return token;
    });
  });

  if (tokens.length === 0) {
    return { markdown, restore: (html) => html };
  }

  const restore = (html: string): string => {
    let out = html;
    for (const entry of tokens) {
      out = out.replace(entry.token, () => entry.html);
    }
    return out;
  };

  return { markdown: tokenized, restore };
}

/**
 * Escapes raw `[[target]]` / `[[target|alias]]` occurrences in Markdown outside code blocks
 * into inline HTML `<span data-type="wiki-link" ...>` elements.
 */
export function convertWikilinksToHtmlSpans(markdown: string): string {
  if (!markdown || !markdown.includes('[[')) return markdown;
  return transformOutsideCode(markdown, (segment) => {
    WIKILINK_REGEX.lastIndex = 0;
    return segment.replace(WIKILINK_REGEX, (full, rawTarget: string, rawAlias?: string) => {
      const target = rawTarget.trim();
      const alias = rawAlias?.trim() || '';
      if (!target) return full;
      return formatWikiLinkHtmlSpan(target, alias);
    });
  });
}

const SKIP_MENTION_SOURCE = [
  /\[\[[^\[\]\r\n]+?\]\]/.source,
  /!?\[[^\]\r\n]*\]\((?:[^()\s]|\([^()\s]*\))*\)/.source,
  /!?\[[^\]\r\n]*\]\[[^\]\r\n]*\]/.source,
  /<https?:\/\/[^>\s]+>/.source,
  /(?:https?:\/\/|www\.)[^\s<>()]+/i.source,
].join('|');

const MASK_URL_TARGET_SOURCE = [
  /\[\[[^\[\]\r\n]+?\]\]/.source,
  /(!?\[[^\]\r\n]*\])\((?:[^()\s]|\([^()\s]*\))*\)/.source,
  /<https?:\/\/[^>\s]+>/.source,
  /(?:https?:\/\/|www\.)[^\s<>()]+/i.source,
].join('|');

/**
 * Finds unlinked plain-text mentions of `noteTitle` inside another note's Markdown
 * (strictly outside code blocks, inline code, existing `[[...]]` wikilinks, link/image URL targets, and bare URLs).
 */
export function findUnlinkedMentionSnippet(
  sourceMarkdown: string,
  noteTitle: string,
): string | null {
  const trimmed = noteTitle.trim();
  if (trimmed.length < 3 || !sourceMarkdown) return null;

  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
  const lines = sourceMarkdown.split('\n');
  let foundSnippet: string | null = null;

  transformOutsideCode(sourceMarkdown, (segment, lineIndex) => {
    if (foundSnippet) return segment;
    const maskRegex = new RegExp(MASK_URL_TARGET_SOURCE, 'gi');
    const masked = segment.replace(maskRegex, (match, linkLabel?: string) => {
      if (linkLabel) {
        return `${linkLabel}(${' '.repeat(Math.max(0, match.length - linkLabel.length - 2))})`;
      }
      return ' '.repeat(match.length);
    });
    if (pattern.test(masked)) {
      foundSnippet = cleanSnippet(lines[lineIndex] ?? segment);
    }
    return segment;
  });

  return foundSnippet;
}

/**
 * Converts the first unlinked plain-text mention of `targetTitle` into `[[targetTitle]]`
 * strictly outside fenced code blocks, inline code spans, existing `[[...]]` wikilinks,
 * Markdown links/images, and bare URLs. Uses a callback replacer so `$` in titles is safe.
 */
export function linkFirstUnlinkedMentionOutsideCode(
  markdown: string,
  targetTitle: string,
): { updated: string; changed: boolean } {
  const trimmed = targetTitle.trim();
  if (!markdown || !trimmed) {
    return { updated: markdown, changed: false };
  }

  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
  let changed = false;

  const updated = transformOutsideCode(markdown, (segment) => {
    if (changed) return segment;

    const skipRegex = new RegExp(SKIP_MENTION_SOURCE, 'gi');
    let out = '';
    let cursor = 0;
    let match: RegExpExecArray | null;

    while ((match = skipRegex.exec(segment)) !== null) {
      if (!changed && match.index > cursor) {
        const plain = segment.slice(cursor, match.index);
        if (pattern.test(plain)) {
          changed = true;
          out += plain.replace(pattern, () => `[[${trimmed}]]`);
        } else {
          out += plain;
        }
      } else if (match.index > cursor) {
        out += segment.slice(cursor, match.index);
      }

      out += match[0];
      cursor = match.index + match[0].length;
    }

    if (cursor < segment.length) {
      const tail = segment.slice(cursor);
      if (!changed && pattern.test(tail)) {
        changed = true;
        out += tail.replace(pattern, () => `[[${trimmed}]]`);
      } else {
        out += tail;
      }
    }

    return out;
  });

  return { updated, changed };
}
