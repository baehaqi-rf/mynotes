export interface FrontmatterProperty {
  key: string;
  value: string;
  kind: 'string' | 'list' | 'boolean' | 'multiline';
  items?: string[];
}

export interface SplitFrontmatterResult {
  /** Exact raw frontmatter block including opening and closing `---` delimiters (no trailing blank line). Empty string if none. */
  rawBlock: string;
  /** Raw YAML text strictly between the `---` delimiters. */
  rawYaml: string;
  /** Markdown body after the frontmatter block (leading separator newlines stripped). */
  body: string;
  /** Parsed top-level YAML properties suitable for UI display and MCP prompt metadata. */
  properties: FrontmatterProperty[];
}

const FRONTMATTER_REGEX = /^(?:\uFEFF)?(---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*)(?:\r?\n|$)/;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n');
    }
    return inner.replace(/''/g, "'");
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') {
        quote = null;
      }
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      const cleaned = unquoteYamlScalar(current);
      if (cleaned) items.push(cleaned);
      current = '';
    } else {
      current += ch;
    }
  }
  const last = unquoteYamlScalar(current);
  if (last) items.push(last);
  return items;
}

/**
 * Lightweight, edge-safe YAML frontmatter parser supporting top-level scalars,
 * quoted strings, booleans, inline `[a, b]` arrays, `- item` lists, and `|`/`>` block scalars.
 */
export function parseYamlProperties(rawYaml: string): FrontmatterProperty[] {
  if (!rawYaml.trim()) return [];
  const lines = rawYaml.split(/\r?\n/);
  const properties: FrontmatterProperty[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // Skip blank lines and comments
    if (!line.trim() || line.trimStart().startsWith('#')) {
      i++;
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z_][A-Za-z0-9_.-]*)\s*:\s*(.*)$/);
    if (!kvMatch) {
      i++;
      continue;
    }

    const key = kvMatch[1];
    const rest = kvMatch[2];
    const trimmedRest = rest.trim();

    // 1. Block scalar (`|`, `|-`, `>`, `>-`)
    if (/^[|>][+-]?$/.test(trimmedRest)) {
      const folded = trimmedRest.startsWith('>');
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          blockLines.push('');
          j++;
          continue;
        }
        if (/^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          j++;
        } else {
          break;
        }
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
        blockLines.pop();
      }
      const value = folded ? blockLines.join(' ').replace(/\s+/g, ' ').trim() : blockLines.join('\n');
      properties.push({ key, value, kind: 'multiline' });
      i = j;
      continue;
    }

    // 2. Empty value followed by YAML list items (`  - foo`) or nested indented lines
    if (trimmedRest === '') {
      const listItems: string[] = [];
      const nestedLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          j++;
          continue;
        }
        if (/^[ \t]+-\s+(.*)$/.test(nextLine)) {
          const itemMatch = nextLine.match(/^[ \t]+-\s+(.*)$/);
          if (itemMatch) listItems.push(unquoteYamlScalar(itemMatch[1]));
          j++;
        } else if (/^[ \t]+/.test(nextLine)) {
          nestedLines.push(nextLine.trim());
          j++;
        } else {
          break;
        }
      }
      if (listItems.length > 0) {
        properties.push({
          key,
          value: listItems.join(', '),
          kind: 'list',
          items: listItems,
        });
      } else {
        properties.push({
          key,
          value: nestedLines.join('\n'),
          kind: nestedLines.length > 1 ? 'multiline' : 'string',
        });
      }
      i = j;
      continue;
    }

    // 3. Inline YAML array (`tags: [a, b]`)
    const inlineArr = parseInlineYamlArray(trimmedRest);
    if (inlineArr !== null) {
      properties.push({
        key,
        value: inlineArr.join(', '),
        kind: 'list',
        items: inlineArr,
      });
      i++;
      continue;
    }

    // 4. Boolean
    if (/^(?:true|false)$/i.test(trimmedRest)) {
      properties.push({
        key,
        value: trimmedRest.toLowerCase(),
        kind: 'boolean',
      });
      i++;
      continue;
    }

    // 5. Plain or quoted scalar
    properties.push({
      key,
      value: unquoteYamlScalar(trimmedRest),
      kind: 'string',
    });
    i++;
  }

  return properties;
}

/**
 * Splits a Markdown note into its optional leading YAML frontmatter block and body.
 * Preserves `rawBlock` verbatim so round-tripping Visual <-> Raw Markdown loses zero YAML formatting.
 */
export function splitFrontmatter(markdown: string): SplitFrontmatterResult {
  if (!markdown) {
    return { rawBlock: '', rawYaml: '', body: '', properties: [] };
  }
  const match = markdown.match(FRONTMATTER_REGEX);
  if (!match) {
    return { rawBlock: '', rawYaml: '', body: markdown, properties: [] };
  }

  const rawBlock = match[1].replace(/\r\n/g, '\n');
  const rawYaml = match[2].replace(/\r\n/g, '\n');
  const body = markdown.slice(match[0].length).replace(/^(?:\r?\n)+/, '');
  const properties = parseYamlProperties(rawYaml);

  return { rawBlock, rawYaml, body, properties };
}

/**
 * Re-attaches a preserved YAML frontmatter block cleanly above a Markdown body.
 */
export function joinFrontmatter(rawBlock: string, body: string): string {
  const cleanBlock = rawBlock.trim();
  if (!cleanBlock) return body;
  const cleanBody = body.replace(/^(?:\r?\n)+/, '');
  if (!cleanBody) return `${cleanBlock}\n`;
  return `${cleanBlock}\n\n${cleanBody}`;
}

export function getFrontmatterProperty(
  properties: FrontmatterProperty[],
  key: string,
): FrontmatterProperty | undefined {
  const target = key.toLowerCase();
  return properties.find((p) => p.key.toLowerCase() === target);
}

export function extractFrontmatterTags(properties: FrontmatterProperty[]): string[] {
  const tagsProp = getFrontmatterProperty(properties, 'tags');
  if (!tagsProp) return [];
  const raw = tagsProp.items ?? tagsProp.value.split(',');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    const clean = t.trim().replace(/^#/, '').slice(0, 36);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

const TEMPLATE_VAR_REGEX = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_-]{0,48})\s*\}\}/g;

/**
 * Extracts unique `{{variable}}` placeholders from a prompt/skill template note.
 */
export function extractTemplateVariables(markdown: string): string[] {
  if (!markdown || !markdown.includes('{{')) return [];
  const seen = new Set<string>();
  const vars: string[] = [];
  TEMPLATE_VAR_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_VAR_REGEX.exec(markdown)) !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      vars.push(name);
      if (vars.length >= 20) break;
    }
  }
  return vars;
}

/**
 * Substitutes `{{variable}}` placeholders in a prompt/skill template using provided args.
 */
export function applyTemplateVariables(
  markdown: string,
  args: Record<string, unknown>,
): string {
  if (!markdown || !markdown.includes('{{')) return markdown;
  return markdown.replace(TEMPLATE_VAR_REGEX, (full, varName: string) => {
    const val = args[varName];
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    return full;
  });
}

/**
 * Builds an MCP-safe prompt identifier slug from prefix (`skill`/`prompt`) and note title.
 */
export function buildPromptSlug(kind: 'skill' | 'prompt', title: string): string {
  const base = (title || 'untitled')
    .toLowerCase()
    .replace(/^skill\s*[-–:]\s*/i, '')
    .replace(/^prompt\s*[-–:]\s*/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${kind}/${base || 'note'}`;
}
