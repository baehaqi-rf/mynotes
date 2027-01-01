import { isMermaidSyntax } from '@/editor/mermaidUtils';

export interface CodeLanguageOption {
  id: string;
  label: string;
}

export const SUPPORTED_LANGUAGES: CodeLanguageOption[] = [
  { id: 'auto', label: 'Auto-detect' },
  { id: 'mermaid', label: 'Mermaid Diagram' },
  { id: 'plaintext', label: 'Plain Text' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'tsx', label: 'TSX' },
  { id: 'jsx', label: 'JSX' },
  { id: 'sql', label: 'SQL' },
  { id: 'json', label: 'JSON' },
  { id: 'bash', label: 'Bash / Shell' },
  { id: 'python', label: 'Python' },
  { id: 'html', label: 'HTML' },
  { id: 'css', label: 'CSS' },
  { id: 'yaml', label: 'YAML' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust' },
  { id: 'java', label: 'Java' },
  { id: 'cpp', label: 'C++' },
  { id: 'php', label: 'PHP' },
  { id: 'dockerfile', label: 'Dockerfile' },
  { id: 'toml', label: 'TOML' },
  { id: 'xml', label: 'XML' },
  { id: 'diff', label: 'Diff' },
];

const LANG_ALIASES: Record<string, string> = {
  ts: 'typescript',
  js: 'javascript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  yml: 'yaml',
  md: 'markdown',
  mmd: 'mermaid',
  rs: 'rust',
  'c++': 'cpp',
  text: 'plaintext',
  txt: 'plaintext',
  '': 'plaintext',
};

export function normalizeLanguage(lang: string | null | undefined): string {
  const lower = (lang ?? '').trim().toLowerCase();
  if (!lower || lower === 'auto') return 'auto';
  return LANG_ALIASES[lower] ?? lower;
}

/**
 * Fast, zero-dependency heuristic language detector for Code Block auto-detect mode.
 */
export function detectCodeLanguage(code: string): string {
  const sample = code.trim();
  if (!sample) return 'plaintext';

  // Mermaid flowchart / sequence / ERD / state diagrams
  if (isMermaidSyntax(sample)) {
    return 'mermaid';
  }

  // JSON
  if (
    (sample.startsWith('{') && sample.endsWith('}')) ||
    (sample.startsWith('[') && sample.endsWith(']'))
  ) {
    try {
      JSON.parse(sample);
      return 'json';
    } catch {
      // Not valid JSON
    }
  }

  // SQL
  if (/^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE\s+TABLE|ALTER\s+TABLE|WITH)\b/im.test(sample)) {
    return 'sql';
  }

  // Bash / Shell
  if (
    sample.startsWith('#!/bin/') ||
    sample.startsWith('#!/usr/bin/env bash') ||
    /^\s*(\$\s+)?(curl|git|npm|pnpm|wrangler|docker|kubectl|export|chmod|sudo)\s+/m.test(sample)
  ) {
    return 'bash';
  }

  // Python
  if (
    /^\s*(def\s+\w+\(|class\s+\w+.*:|from\s+\w+\s+import|import\s+\w+|if\s+__name__\s*==)/m.test(
      sample,
    )
  ) {
    return 'python';
  }

  // HTML / XML
  if (/^\s*<!doctype\s+html|<html|<div|<section|<head>/i.test(sample)) {
    return 'html';
  }

  // Rust
  if (/^\s*(fn\s+\w+|pub\s+fn|let\s+mut\s+|impl\s+|use\s+std::)/m.test(sample)) {
    return 'rust';
  }

  // Go
  if (/^\s*(package\s+\w+|func\s+(\(\w+\s+\*?\w+\)\s+)?\w+\(|import\s+\()/m.test(sample)) {
    return 'go';
  }

  // TypeScript / JavaScript
  if (
    /\b(interface\s+\w+|type\s+\w+\s*=|:\s*(string|number|boolean|Promise<|Record<))/.test(sample)
  ) {
    return /<\w+[\s>]/.test(sample) ? 'tsx' : 'typescript';
  }
  if (/\b(const|let|var|function|async\s+function|export\s+default|import\s+.*from)\b/.test(sample)) {
    return /<\w+[\s>]/.test(sample) ? 'jsx' : 'javascript';
  }

  // CSS
  if (/^[.#@a-zA-Z][\w\s-]*\{[\s\S]*:[\s\S]*;\s*\}/m.test(sample)) {
    return 'css';
  }

  // YAML
  if (/^[a-zA-Z0-9_-]+:\s+.+$/m.test(sample) && !sample.includes(';')) {
    return 'yaml';
  }

  return 'plaintext';
}
