// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  MERMAID_TEMPLATES,
  isMermaidSyntax,
  sanitizeMermaidSvg,
} from '../src/editor/mermaidUtils';
import { serializeTiptapToMarkdown } from '../src/editor/markdownSerializer';
import { detectCodeLanguage, normalizeLanguage } from '../src/editor/supportedLanguages';

describe('Mermaid flowchart & diagram support', () => {
  it('recognizes all common Mermaid diagram headers and avoids false positives', () => {
    expect(isMermaidSyntax('flowchart LR\n  A[Mulai] --> B[Selesai]')).toBe(true);
    expect(isMermaidSyntax('graph TD\n  A --> B')).toBe(true);
    expect(isMermaidSyntax('sequenceDiagram\n  User->>API: POST')).toBe(true);
    expect(isMermaidSyntax('stateDiagram-v2\n  [*] --> Draft')).toBe(true);
    expect(isMermaidSyntax('erDiagram\n  USER ||--o{ ORDER : places')).toBe(true);
    expect(isMermaidSyntax('mindmap\n  root((PRD))')).toBe(true);
    expect(isMermaidSyntax('const x = 1;')).toBe(false);
    expect(isMermaidSyntax('SELECT * FROM notes;')).toBe(false);
  });

  it('normalizes mmd alias and auto-detects mermaid in supportedLanguages', () => {
    expect(normalizeLanguage('mmd')).toBe('mermaid');
    expect(normalizeLanguage('MERMAID')).toBe('mermaid');
    expect(detectCodeLanguage(MERMAID_TEMPLATES[0].code)).toBe('mermaid');
    expect(detectCodeLanguage(MERMAID_TEMPLATES[1].code)).toBe('mermaid');
    expect(detectCodeLanguage(MERMAID_TEMPLATES[2].code)).toBe('mermaid');
    expect(detectCodeLanguage(MERMAID_TEMPLATES[3].code)).toBe('mermaid');
  });

  it('sanitizes Mermaid SVG output against scripts, foreignObject, event handlers, and unsafe URLs', () => {
    const dirty = `<svg viewBox="0 0 100 100" onload="alert(1)">
      <style>@import url("https://evil.test/x.css"); .node { fill: url(javascript:alert(1)); }</style>
      <script>alert("xss")</script>
      <foreignObject><div>evil</div></foreignObject>
      <g onclick="alert(2)"><rect x="0" y="0" width="50" height="30" /><text x="10" y="20">Mulai</text></g>
    </svg>`;
    const clean = sanitizeMermaidSvg(dirty);
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('<foreignObject');
    expect(clean).not.toContain('onload=');
    expect(clean).not.toContain('onclick=');
    expect(clean).not.toContain('@import');
    expect(clean).not.toContain('javascript:');
    expect(clean).toContain('<rect');
    expect(clean).toContain('Mulai');
  });

  it('round-trips mermaid codeBlocks to standard fenced Markdown for MCP compatibility', () => {
    const md = serializeTiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'mermaid' },
          content: [{ type: 'text', text: MERMAID_TEMPLATES[0].code }],
        },
      ],
    });
    expect(md).toContain('```mermaid');
    expect(md).toContain('flowchart LR');
    expect(md).toContain('A[Mulai] --> B[User Input]');
  });
});
