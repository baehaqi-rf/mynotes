import { describe, expect, it } from 'vitest';
import { createApp } from '../worker/index';
import { runWeeklyGarbageCollection } from '../worker/cron/gc';
import type { Env } from '../worker/types';

function createMockEnv(overrides?: {
  r2Objects?: Map<string, { body: string; contentType: string; uploaded?: Date }>;
  onDbPrepare?: (sql: string, args: unknown[]) => unknown;
}): { env: Env; deletedR2Keys: string[] } {
  const r2Objects =
    overrides?.r2Objects ??
    new Map<string, { body: string; contentType: string; uploaded?: Date }>();
  const deletedR2Keys: string[] = [];

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement =>
    ({
      bind(...args: unknown[]) {
        return makeStmt(sql, args);
      },
      async first<T>() {
        const res = overrides?.onDbPrepare?.(sql, bound);
        if (res && typeof res === 'object' && 'first' in (res as Record<string, unknown>)) {
          return (res as { first: T | null }).first;
        }
        return null;
      },
      async all<T>() {
        const res = overrides?.onDbPrepare?.(sql, bound);
        if (res && typeof res === 'object' && 'results' in (res as Record<string, unknown>)) {
          return {
            success: true,
            results: (res as { results: T[] }).results,
            meta: { changes: 0 },
          };
        }
        return { success: true, results: [] as T[], meta: { changes: 0 } };
      },
      async run() {
        const res = overrides?.onDbPrepare?.(sql, bound);
        const changes =
          res && typeof res === 'object' && 'changes' in (res as Record<string, unknown>)
            ? Number((res as { changes: number }).changes)
            : 1;
        return { success: true, results: [], meta: { changes } };
      },
    }) as unknown as D1PreparedStatement;

  const mockDb = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: D1PreparedStatement[]) {
      const results = [];
      for (const s of stmts) {
        results.push(await s.all());
      }
      return results;
    },
  } as unknown as D1Database;

  const mockR2 = {
    async get(key: string) {
      const entry = r2Objects.get(key);
      if (!entry) return null;
      return {
        body: new TextEncoder().encode(entry.body),
        httpEtag: '"mock-etag"',
        writeHttpMetadata(headers: Headers) {
          headers.set('content-type', entry.contentType);
        },
      };
    },
    async list() {
      const objects = Array.from(r2Objects.entries()).map(([key, val]) => ({
        key,
        uploaded: val.uploaded ?? new Date(0),
      }));
      return { objects, truncated: false };
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        deletedR2Keys.push(k);
        r2Objects.delete(k);
      }
    },
  } as unknown as R2Bucket;

  const env: Env = {
    DB: mockDb,
    R2_BUCKET: mockR2,
    DEV_BYPASS_AUTH: 'true',
    OWNER_EMAIL: 'owner@example.com',
  };

  return { env, deletedR2Keys };
}

describe('Worker API security & resilience', () => {
  it('sets baseline security headers on responses', async () => {
    const app = createApp();
    const { env } = createMockEnv();
    const res = await app.request('/api/health', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('forces attachment download and sandbox CSP for image/svg+xml while serving image/webp inline', async () => {
    const app = createApp();
    const r2Objects = new Map([
      [
        'note-1/xss.svg',
        { body: '<svg><script>alert(1)</script></svg>', contentType: 'image/svg+xml' },
      ],
      ['note-1/photo.webp', { body: 'RIFF....WEBP', contentType: 'image/webp' }],
    ]);
    const { env } = createMockEnv({ r2Objects });

    const svgRes = await app.request('/api/attachments/note-1%2Fxss.svg', {}, env);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('Content-Disposition')).toBe('attachment');
    expect(svgRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");

    const webpRes = await app.request('/api/attachments/note-1%2Fphoto.webp', {}, env);
    expect(webpRes.status).toBe(200);
    expect(webpRes.headers.get('Content-Disposition')).toBeNull();
  });

  it('rejects path traversal and malformed URI encoding in attachment key with 400', async () => {
    const app = createApp();
    const { env } = createMockEnv();

    const badEncoding = await app.request('/api/attachments/%E0%A4%A', {}, env);
    expect(badEncoding.status).toBe(400);

    const traversal = await app.request('/api/attachments/..%2Fsecret.txt', {}, env);
    expect(traversal.status).toBe(400);
  });

  it('rejects inline base64 SVG data URIs in POST /api/notes with 400', async () => {
    const app = createApp();
    const { env } = createMockEnv();
    const fakeSvgBase64 = `data:image/svg+xml;base64,${'A'.repeat(140)}`;

    const res = await app.request(
      '/api/notes',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Bad note',
          content_md: `![](${fakeSvgBase64})`,
          content_json: '{}',
        }),
      },
      env,
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe('base64_image_forbidden');
  });

  it('returns structured 400 JSON error on malformed request JSON', async () => {
    const app = createApp();
    const { env } = createMockEnv();
    const res = await app.request(
      '/api/notes',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not valid json',
      },
      env,
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe('bad_request');
  });

  it('prunes unreferenced stale attachments and deletes orphan R2 objects during weekly Cron GC', async () => {
    const now = 1_800_000_000_000;
    const oldDate = new Date(now - 45 * 24 * 60 * 60 * 1000);
    const r2Objects = new Map([
      ['note-1/kept.webp', { body: 'ok', contentType: 'image/webp', uploaded: oldDate }],
      ['note-1/removed.webp', { body: 'old', contentType: 'image/webp', uploaded: oldDate }],
    ]);
    const deletedAttachmentIds = new Set<string>();

    const { env, deletedR2Keys } = createMockEnv({
      r2Objects,
      onDbPrepare(sql, args) {
        if (sql.startsWith('DELETE FROM notes')) return { changes: 2 };
        if (sql.startsWith('DELETE FROM folders')) return { changes: 1 };
        if (sql.startsWith('SELECT id, note_id, r2_key FROM attachments')) {
          return {
            results: [
              { id: 'att-kept', note_id: 'note-1', r2_key: 'note-1/kept.webp' },
              { id: 'att-removed', note_id: 'note-1', r2_key: 'note-1/removed.webp' },
            ],
          };
        }
        if (sql.includes('FROM notes') && sql.includes('instr(')) {
          return { first: args[1] === 'note-1/kept.webp' ? { found: 1 } : null };
        }
        if (sql.includes('FROM note_revisions') && sql.includes('instr(')) {
          return { first: null };
        }
        if (sql.startsWith('DELETE FROM attachments WHERE id = ?')) {
          deletedAttachmentIds.add(String(args[0]));
          return { changes: 1 };
        }
        if (sql === 'SELECT r2_key FROM attachments') {
          const remaining = [];
          if (!deletedAttachmentIds.has('att-kept')) remaining.push({ r2_key: 'note-1/kept.webp' });
          if (!deletedAttachmentIds.has('att-removed'))
            remaining.push({ r2_key: 'note-1/removed.webp' });
          return { results: remaining };
        }
        return undefined;
      },
    });

    const summary = await runWeeklyGarbageCollection(env, now);
    expect(summary.purgedNotes).toBe(2);
    expect(summary.purgedFolders).toBe(1);
    expect(summary.purgedUnusedAttachmentRows).toBe(1);
    expect(summary.deletedR2Orphans).toBe(1);
    expect(deletedR2Keys).toEqual(['note-1/removed.webp']);
  });

  it('rejects multi-level circular folder reparenting in PUT /api/folders/:id with 400', async () => {
    const app = createApp();
    const folderRows: Record<string, { id: string; name: string; parent_id: string | null }> = {
      'f-a': { id: 'f-a', name: 'A', parent_id: null },
      'f-b': { id: 'f-b', name: 'B', parent_id: 'f-a' },
      'f-c': { id: 'f-c', name: 'C', parent_id: 'f-b' },
    };

    const { env } = createMockEnv({
      onDbPrepare(sql, args) {
        const id = String(args[0] ?? '');
        const row = folderRows[id];
        if (sql.startsWith('SELECT * FROM folders WHERE id = ?')) {
          return {
            first: row
              ? {
                  ...row,
                  sort_order: 0,
                  sync_seq: 1,
                  created_at: 1000,
                  updated_at: 1000,
                  deleted_at: null,
                }
              : null,
          };
        }
        if (sql.startsWith('SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL')) {
          return { first: row ? { id: row.id } : null };
        }
        if (sql.startsWith('SELECT parent_id FROM folders WHERE id = ?')) {
          return { first: row ? { parent_id: row.parent_id } : null };
        }
        return undefined;
      },
    });

    const res = await app.request(
      '/api/folders/f-a',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent_id: 'f-c' }),
      },
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('invalid_parent');
  });

  it('redirects /api/auth/relogin to / with no-store when authenticated, and to /cdn-cgi/access/logout when unauthenticated', async () => {
    const app = createApp();
    const { env } = createMockEnv();

    const okRes = await app.request('/api/auth/relogin?t=123', {}, env);
    expect(okRes.status).toBe(302);
    expect(okRes.headers.get('Location')).toBe('/');
    expect(okRes.headers.get('Cache-Control')).toContain('no-store');

    const unauthEnv: Env = {
      ...env,
      DEV_BYPASS_AUTH: undefined,
      CF_ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com',
      CF_ACCESS_AUD: 'test-aud',
      OWNER_EMAIL: 'owner@example.com',
    };
    const logoutRes = await app.request('/api/auth/relogin?t=123', {}, unauthEnv);
    expect(logoutRes.status).toBe(302);
    expect(logoutRes.headers.get('Location')).toBe('/cdn-cgi/access/logout');
    expect(logoutRes.headers.get('Cache-Control')).toContain('no-store');
  });
});
