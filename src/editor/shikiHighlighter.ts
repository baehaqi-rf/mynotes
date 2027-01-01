import { createHighlighterCore, type HighlighterCore, type LanguageRegistration } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import githubLight from 'shiki/themes/github-light.mjs';
import githubDark from 'shiki/themes/github-dark.mjs';

// Core 6 common languages preloaded eagerly (PRD §2: ts, js, sql, json, bash, python)
import langTs from 'shiki/langs/typescript.mjs';
import langJs from 'shiki/langs/javascript.mjs';
import langSql from 'shiki/langs/sql.mjs';
import langJson from 'shiki/langs/json.mjs';
import langBash from 'shiki/langs/bash.mjs';
import langPython from 'shiki/langs/python.mjs';

export interface CodeLanguageOption {
  id: string;
  label: string;
}

export const SUPPORTED_LANGUAGES: CodeLanguageOption[] = [
  { id: 'auto', label: 'Auto-detect' },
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

const LAZY_GRAMMAR_LOADERS: Record<
  string,
  () => Promise<{ default: LanguageRegistration[] | LanguageRegistration }>
> = {
  tsx: () => import('shiki/langs/tsx.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
};

const LANG_ALIASES: Record<string, string> = {
  ts: 'typescript',
  js: 'javascript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  'c++': 'cpp',
  text: 'plaintext',
  txt: 'plaintext',
  '': 'plaintext',
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLanguages = new Set<string>([
  'typescript',
  'javascript',
  'sql',
  'json',
  'bash',
  'python',
  'plaintext',
]);
const pendingLangLoads = new Map<string, Promise<void>>();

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

export async function getShikiHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [githubLight, githubDark],
      langs: [langTs, langJs, langSql, langJson, langBash, langPython],
      engine: createJavaScriptRegexEngine(),
    });
  }
  return highlighterPromise;
}

export async function ensureLanguageLoaded(lang: string): Promise<string> {
  const normalized = normalizeLanguage(lang);
  if (normalized === 'plaintext' || normalized === 'auto') {
    return 'plaintext';
  }

  const highlighter = await getShikiHighlighter();
  if (loadedLanguages.has(normalized)) {
    return normalized;
  }

  const loader = LAZY_GRAMMAR_LOADERS[normalized];
  if (!loader) {
    return 'plaintext';
  }

  let pending = pendingLangLoads.get(normalized);
  if (!pending) {
    pending = (async () => {
      const mod = await loader();
      await highlighter.loadLanguage(mod.default);
      loadedLanguages.add(normalized);
    })();
    pendingLangLoads.set(normalized, pending);
  }

  try {
    await pending;
    return normalized;
  } catch {
    return 'plaintext';
  } finally {
    pendingLangLoads.delete(normalized);
  }
}

export interface ShikiTokenSpan {
  from: number;
  to: number;
  style: string;
}

/**
 * Tokenizes a code string into flat character-offset spans with Shiki dual-theme CSS styles.
 */
export async function tokenizeCode(code: string, rawLang: string): Promise<ShikiTokenSpan[]> {
  if (!code) return [];
  const resolvedLang =
    normalizeLanguage(rawLang) === 'auto' ? detectCodeLanguage(code) : normalizeLanguage(rawLang);
  if (resolvedLang === 'mermaid') {
    return [];
  }
  const loadedLang = await ensureLanguageLoaded(resolvedLang);

  if (loadedLang === 'plaintext') {
    return [];
  }

  const highlighter = await getShikiHighlighter();
  const result = highlighter.codeToTokens(code, {
    lang: loadedLang,
    themes: {
      light: 'github-light',
      dark: 'github-dark',
    },
    defaultColor: false,
  });

  const spans: ShikiTokenSpan[] = [];
  for (const line of result.tokens) {
    for (const token of line) {
      if (!token.content || !token.htmlStyle) continue;
      const from = token.offset;
      const to = token.offset + token.content.length;
      if (to > from) {
        const styleStr =
          typeof token.htmlStyle === 'string'
            ? token.htmlStyle
            : Object.entries(token.htmlStyle)
                .map(([k, v]) => `${k}:${v}`)
                .join(';');
        if (styleStr) {
          spans.push({ from, to, style: styleStr });
        }
      }
    }
  }
  return spans;
}
