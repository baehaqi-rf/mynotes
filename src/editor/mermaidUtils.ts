import DOMPurify from 'dompurify';

export interface MermaidTemplate {
  id: string;
  label: string;
  code: string;
}

export const MERMAID_TEMPLATES: MermaidTemplate[] = [
  {
    id: 'flowchart',
    label: 'Flowchart PRD',
    code: `flowchart LR
    A[Mulai] --> B[User Input]
    B --> C{Valid?}
    C -- Ya --> D[Simpan Data]
    C -- Tidak --> E[Tampilkan Error]
    E --> B
    D --> F[Selesai]`,
  },
  {
    id: 'sequence',
    label: 'Sequence API',
    code: `sequenceDiagram
    actor User
    participant App as Osmium UI
    participant API as Backend API
    participant DB as Database

    User->>App: Submit form
    App->>API: POST /api/submit
    API->>DB: Simpan data
    DB-->>API: OK
    API-->>App: 200 Success
    App-->>User: Tampilkan konfirmasi`,
  },
  {
    id: 'state',
    label: 'State Alur',
    code: `stateDiagram-v2
    [*] --> Draft
    Draft --> Review: Ajukan
    Review --> Revisi: Perlu Perbaikan
    Revisi --> Review: Ajukan Ulang
    Review --> Disetujui: Approve
    Disetujui --> [*]`,
  },
  {
    id: 'erd',
    label: 'ERD Database',
    code: `erDiagram
    USER ||--o{ ORDER : membuat
    ORDER ||--|{ ORDER_ITEM : berisi
    PRODUCT ||--o{ ORDER_ITEM : dipilih`,
  },
];

const MERMAID_HEADER_REGEX =
  /^(?:flowchart(?:\s+(?:TB|TD|BT|RL|LR))?|graph\s+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|classDiagram|journey|gantt|pie(?:\s+showData)?|mindmap|gitGraph|timeline|quadrantChart|C4Context|C4Container|C4Component|block-beta|xychart-beta|sankey-beta|architecture-beta|kanban|packet-beta)\b/i;

function stripLeadingMermaidPreamble(code: string): string {
  let rest = code.trimStart();
  // Optional YAML frontmatter block
  if (rest.startsWith('---')) {
    const fmMatch = rest.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    if (fmMatch) {
      rest = rest.slice(fmMatch[0].length).trimStart();
    }
  }
  // Strip any leading %%{init:...}%% directives or %% line comments
  while (rest.startsWith('%%')) {
    if (rest.startsWith('%%{')) {
      const endIdx = rest.indexOf('}%%');
      if (endIdx === -1) break;
      rest = rest.slice(endIdx + 3).trimStart();
    } else {
      const nl = rest.indexOf('\n');
      if (nl === -1) return '';
      rest = rest.slice(nl + 1).trimStart();
    }
  }
  return rest;
}

export function isMermaidSyntax(code: string): boolean {
  const body = stripLeadingMermaidPreamble(code);
  if (!body) return false;
  return MERMAID_HEADER_REGEX.test(body);
}

/**
 * Sanitizes Mermaid SVG output before rendering.
 * Removes scripts, event handlers, foreignObject HTML payloads, CSS @import rules,
 * and any external/data/javascript url() references inside inline SVG <style> tags
 * while keeping internal SVG fragment references like `url(#arrowhead)`.
 */
export function sanitizeMermaidSvg(rawSvg: string): string {
  const cleaned = DOMPurify.sanitize(rawSvg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
  });

  return cleaned
    .replace(/@import[^\n;]*;?/gi, '')
    .replace(/url\(\s*['"]?\s*(?!#)[^)]*\)/gi, 'none');
}

export function detectIsDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'dark') return true;
  if (attr === 'light') return false;
  return Boolean(
    typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches,
  );
}
