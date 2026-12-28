import { describe, expect, it } from 'vitest';
import { shouldCreateRevision } from '../worker/utils/revisions';

describe('micro-versioning shouldCreateRevision', () => {
  const baseTime = 1_700_000_000_000;

  it('creates a revision if none exists yet', () => {
    expect(shouldCreateRevision(null, 'Hello', 'Title', baseTime)).toBe(true);
  });

  it('skips creating a revision for tiny edits within 15 minutes', () => {
    const prev = {
      title: 'Project Plan',
      content_md: 'A'.repeat(1000),
      created_at: baseTime,
    };
    expect(shouldCreateRevision(prev, 'A'.repeat(1000) + ' minor', 'Project Plan', baseTime + 60_000)).toBe(false);
  });

  it('creates a revision when > 15 minutes have elapsed', () => {
    const prev = {
      title: 'Project Plan',
      content_md: 'Hello world',
      created_at: baseTime,
    };
    expect(
      shouldCreateRevision(prev, 'Hello world!', 'Project Plan', baseTime + 16 * 60 * 1000),
    ).toBe(true);
  });

  it('creates a revision when > 20% of content changes even within 15 minutes', () => {
    const prev = {
      title: 'Doc',
      content_md: 'A'.repeat(200),
      created_at: baseTime,
    };
    expect(shouldCreateRevision(prev, 'A'.repeat(100), 'Doc', baseTime + 30_000)).toBe(true);
  });
});
