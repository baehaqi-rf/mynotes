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
  /^\s*(?:%%\{[\s\S]*?\}%%\s*)?(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b|^\s*(?:%%\{[\s\S]*?\}%%\s*)?(?:sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|classDiagram|journey|gantt|pie(?:\s+showData)?|mindmap|gitGraph|timeline|quadrantChart|C4Context|block-beta)\b/i;

export function isMermaidSyntax(code: string): boolean {
  const sample = code.trim();
  if (!sample) return false;
  return MERMAID_HEADER_REGEX.test(sample);
}

/**
 * Sanitizes Mermaid SVG output before injecting into the DOM via dangerouslySetInnerHTML.
 * Removes scripts, event handlers, foreignObject HTML payloads, and unsafe URIs while
 * keeping crisp vector geometry, text labels, markers, and scoped Mermaid CSS rules.
 */
export function sanitizeMermaidSvg(rawSvg: string): string {
  const cleaned = DOMPurify.sanitize(rawSvg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
  });

  // Neutralize any CSS @import or external/javascript url() inside inline SVG <style> tags
  return cleaned
    .replace(/@import[^;]*;/gi, '')
    .replace(/url\(\s*['"]?\s*(?:javascript:|data:text\/html|https?:\/\/)[^)]*\)/gi, 'none');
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
