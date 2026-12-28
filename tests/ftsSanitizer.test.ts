import { describe, expect, it } from 'vitest';
import { sanitizeFts5Query } from '../worker/utils/ftsSanitizer';

describe('sanitizeFts5Query', () => {
  it('wraps regular words in double quotes with prefix wildcards', () => {
    expect(sanitizeFts5Query('cloudflare workers')).toBe('"cloudflare"* "workers"*');
  });

  it('safely quotes code symbols like C++, foo-bar, and array[0]', () => {
    expect(sanitizeFts5Query('C++ foo-bar array[0]')).toBe('"C++"* "foo-bar"* "array[0]"*');
  });

  it('escapes embedded double quotes without breaking FTS5 syntax', () => {
    expect(sanitizeFts5Query('say "hello"')).toBe('"say"* """hello"""*');
  });

  it('ignores pure punctuation tokens and returns empty string for blank queries', () => {
    expect(sanitizeFts5Query('   ')).toBe('');
    expect(sanitizeFts5Query('--- *** !!!')).toBe('');
    expect(sanitizeFts5Query('SELECT * FROM notes')).toBe('"SELECT"* "FROM"* "notes"*');
  });
});
