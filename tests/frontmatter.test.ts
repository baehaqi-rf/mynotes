import { describe, expect, it } from 'vitest';
import {
  applyTemplateVariables,
  buildPromptSlug,
  extractFrontmatterTags,
  extractTemplateVariables,
  getFrontmatterProperty,
  joinFrontmatter,
  splitFrontmatter,
} from '../shared/frontmatter';

describe('shared/frontmatter', () => {
  it('parses scalars, quotes, booleans, inline arrays, block lists, and multiline scalars', () => {
    const md = [
      '---',
      '# Skill metadata',
      'name: "prd-writer"',
      "title: 'PRD Writer''s Guide'",
      'enabled: true',
      'draft: false',
      'tags: [skill, "ai, agent", prd]',
      'owners:',
      '  - alice',
      '  - "bob"',
      'description: >-',
      '  Helps draft clear',
      '  product requirements.',
      'notes: |',
      '  Line one',
      '  Line two',
      '---',
      '',
      '# Heading',
      'Body text',
    ].join('\n');

    const res = splitFrontmatter(md);
    expect(res.body).toBe('# Heading\nBody text');
    expect(res.rawBlock.startsWith('---')).toBe(true);
    expect(res.rawBlock.endsWith('---')).toBe(true);

    expect(getFrontmatterProperty(res.properties, 'name')?.value).toBe('prd-writer');
    expect(getFrontmatterProperty(res.properties, 'TITLE')?.value).toBe("PRD Writer's Guide");
    expect(getFrontmatterProperty(res.properties, 'enabled')).toEqual({
      key: 'enabled',
      value: 'true',
      kind: 'boolean',
    });
    expect(getFrontmatterProperty(res.properties, 'draft')).toEqual({
      key: 'draft',
      value: 'false',
      kind: 'boolean',
    });
    expect(getFrontmatterProperty(res.properties, 'tags')?.items).toEqual([
      'skill',
      'ai, agent',
      'prd',
    ]);
    expect(getFrontmatterProperty(res.properties, 'owners')?.items).toEqual(['alice', 'bob']);
    expect(getFrontmatterProperty(res.properties, 'description')).toEqual({
      key: 'description',
      value: 'Helps draft clear product requirements.',
      kind: 'multiline',
    });
    expect(getFrontmatterProperty(res.properties, 'notes')).toEqual({
      key: 'notes',
      value: 'Line one\nLine two',
      kind: 'multiline',
    });
  });

  it('handles UTF-8 BOM, CRLF endings, frontmatter-only docs, and ignores markdown horizontal rules', () => {
    const bomCrlf = '\uFEFF---\r\nname: demo\r\n---\r\n\r\nHello world';
    const parsedBom = splitFrontmatter(bomCrlf);
    expect(parsedBom.rawBlock).toBe('---\nname: demo\n---');
    expect(parsedBom.body).toBe('Hello world');

    const fmOnly = '---\nname: empty-body\n---\n';
    const parsedOnly = splitFrontmatter(fmOnly);
    expect(parsedOnly.rawBlock).toBe('---\nname: empty-body\n---');
    expect(parsedOnly.body).toBe('');
    expect(joinFrontmatter(parsedOnly.rawBlock, '')).toBe('---\nname: empty-body\n---\n');

    const hrDoc = 'Intro paragraph\n\n---\n\nAfter rule';
    const parsedHr = splitFrontmatter(hrDoc);
    expect(parsedHr.rawBlock).toBe('');
    expect(parsedHr.body).toBe(hrDoc);
    expect(parsedHr.properties).toEqual([]);

    expect(splitFrontmatter('')).toEqual({
      rawBlock: '',
      rawYaml: '',
      body: '',
      properties: [],
    });
  });

  it('losslessly round-trips YAML frontmatter via joinFrontmatter', () => {
    const rawBlock = '---\n# preserve comment\nname: "custom-skill"\ntags: [skill, ops]\n---';
    const body = '# Updated Body\n\nNew content.';
    const joined = joinFrontmatter(rawBlock, body);
    expect(joined).toBe(`${rawBlock}\n\n${body}`);

    const resplit = splitFrontmatter(joined);
    expect(resplit.rawBlock).toBe(rawBlock);
    expect(resplit.body).toBe(body);

    expect(joinFrontmatter('', body)).toBe(body);
  });

  it('extracts and deduplicates tags from frontmatter', () => {
    const { properties } = splitFrontmatter('---\ntags: ["#Skill", skill, Prompt, ""]\n---\n');
    expect(extractFrontmatterTags(properties)).toEqual(['Skill', 'Prompt']);

    const { properties: blockTags } = splitFrontmatter(
      '---\ntags:\n  - #code\n  - review\n---\n',
    );
    expect(extractFrontmatterTags(blockTags)).toEqual(['code', 'review']);
  });

  it('extracts and applies {{variable}} template placeholders', () => {
    const template = 'Review {{ repo }} PR #{{pr_num}} for {{repo}} with focus={{focus}} ({{unset}}).';
    expect(extractTemplateVariables(template)).toEqual(['repo', 'pr_num', 'focus', 'unset']);
    expect(
      applyTemplateVariables(template, { repo: 'osmium', pr_num: 42, focus: 'security' }),
    ).toBe('Review osmium PR #42 for osmium with focus=security ({{unset}}).');
  });

  it('builds MCP-safe prompt slugs', () => {
    expect(buildPromptSlug('skill', 'Skill: Code Reviewer!')).toBe('skill/code-reviewer');
    expect(buildPromptSlug('prompt', 'Prompt - Daily Standup')).toBe('prompt/daily-standup');
    expect(buildPromptSlug('prompt', '')).toBe('prompt/untitled');
  });
});
