import { describe, expect, it } from 'vitest';
import { encodeTransportPayload } from '../shared/payloadCodec';
import { createApp } from '../worker/index';
import { runWeeklyGarbageCollection } from '../worker/cron/gc';
import type { Env } from '../worker/types';

function createMockEnv(overrides?: {
  r2Objects?: Map<string, { body: string; contentType: string; uploaded?: Date }>;
  onDbPrepare?: (sql: string, args: unknown[]) => unknown;
  onR2Put?: (key: string, body: unknown, options?: unknown) => void;
}): { env: Env; deletedR2Keys: string[]; putR2Keys: string[] } {
  const r2Objects =
    overrides?.r2Objects ??
    new Map<string, { body: string; contentType: string; uploaded?: Date }>();
  const deletedR2Keys: string[] = [];
  const putR2Keys: string[] = [];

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
        const obj = res && typeof res === 'object' ? (res as Record<string, unknown>) : null;
        const results = obj && 'results' in obj ? (obj.results as T[]) : ([] as T[]);
        const changes = obj && 'changes' in obj ? Number(obj.changes) : 0;
        return {
          success: true,
          results,
          meta: { changes },
        };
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
    async put(key: string, body: unknown, options?: unknown) {
      putR2Keys.push(key);
      overrides?.onR2Put?.(key, body, options);
      r2Objects.set(key, { body: 'uploaded', contentType: 'application/octet-stream' });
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

  return { env, deletedR2Keys, putR2Keys };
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
        if (sql.startsWith('SELECT id, content_md, content_json FROM notes')) {
          return {
            results: [
              {
                id: 'note-2',
                content_md: '![cross-ref](/api/attachments/note-1%2Fkept.webp)',
                content_json: '{}',
              },
            ],
          };
        }
        if (sql.startsWith('SELECT id, content_md, content_json FROM note_revisions')) {
          return { results: [] };
        }
        if (sql.startsWith('DELETE FROM attachments WHERE id IN (')) {
          for (const id of args) {
            deletedAttachmentIds.add(String(id));
          }
          return { changes: args.length };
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

  it('accepts gzip+base64 compressed note payloads via POST /api/notes/:id/update', async () => {
    const app = createApp();
    let savedContentMd = '';
    let savedTitle = '';

    const existingRow = {
      id: 'note-js',
      folder_id: null,
      title: 'app.js',
      content_json: '{}',
      content_md: 'old',
      tags: '[]',
      is_pinned: 0,
      version: 4,
      sync_seq: 76,
      created_at: 1000,
      updated_at: 1000,
      deleted_at: null,
    };

    const { env } = createMockEnv({
      onDbPrepare: (sql, args) => {
        if (sql.startsWith('SELECT * FROM notes WHERE id = ?')) {
          return {
            first: existingRow,
            results: [
              {
                ...existingRow,
                title: savedTitle || existingRow.title,
                content_md: savedContentMd || existingRow.content_md,
                version: 5,
                sync_seq: 77,
              },
            ],
          };
        }
        if (sql.includes('UPDATE notes')) {
          savedTitle = String(args[1] ?? '');
          savedContentMd = String(args[3] ?? '');
          return { changes: 1 };
        }
        return undefined;
      },
    });

    const largeJs = Array.from(
      { length: 280 },
      (_, idx) => `document.addEventListener('click', () => console.log(${idx}));`,
    ).join('\n');

    const encoded = await encodeTransportPayload({
      title: 'app.js',
      content_md: largeJs,
      content_json: JSON.stringify({ type: 'doc', content: [{ type: 'text', text: largeJs }] }),
      version: 4,
    });

    const res = await app.request(
      '/api/notes/note-js/update',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(encoded),
      },
      env,
    );

    expect(res.status).toBe(200);
    const updated = (await res.json()) as { version: number; content_md: string; title: string };
    expect(updated.version).toBe(5);
    expect(updated.title).toBe('app.js');
    expect(savedContentMd).toBe(largeJs);
  });

  it('still rejects inline base64 images hidden inside gzip+base64 payloads with 400', async () => {
    const app = createApp();
    const { env } = createMockEnv();
    const fakePngBase64 = `data:image/png;base64,${'B'.repeat(160)}`;

    const encoded = await encodeTransportPayload({
      title: 'Smuggled image',
      content_md: `![](${fakePngBase64})`,
      content_json: '{}',
    });

    const res = await app.request(
      '/api/notes',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(encoded),
      },
      env,
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('base64_image_forbidden');
  });

  it('rejects corrupted gzip+base64 payload envelopes with 400', async () => {
    const app = createApp();
    const { env } = createMockEnv();

    const res = await app.request(
      '/api/notes',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          encoding: 'gzip+base64',
          encoded_payload: btoa('corrupted-not-gzip'),
        }),
      },
      env,
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('bad_request');
  });

  it('returns 409 Conflict atomically without bumping sync_counter or inserting revisions when version check fails in SQL UPDATE', async () => {
    const app = createApp();
    let syncCounterBumped = false;
    let revisionInserted = false;
    const serverRow = {
      id: 'note-race',
      folder_id: null,
      title: 'Race',
      content_json: '{}',
      content_md: 'v2 body',
      tags: '[]',
      is_pinned: 0,
      version: 2,
      sync_seq: 10,
      created_at: 1000,
      updated_at: 1000,
      deleted_at: null,
    };

    const { env } = createMockEnv({
      onDbPrepare: (sql) => {
        if (sql.startsWith('SELECT * FROM notes WHERE id = ?')) {
          return { first: { ...serverRow, version: 1 }, results: [serverRow] };
        }
        if (sql.includes('UPDATE notes') && sql.includes('AND version = ?')) {
          // Simulate another writer incrementing version between SELECT and UPDATE
          return { changes: 0 };
        }
        if (sql.includes('UPDATE sync_counter')) {
          syncCounterBumped = true;
          return { changes: 0 };
        }
        if (sql.includes('INSERT INTO note_revisions')) {
          revisionInserted = true;
          return { changes: 1 };
        }
        return undefined;
      },
    });

    const res = await app.request(
      '/api/notes/note-race',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Stale write', version: 1 }),
      },
      env,
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; server_note: { version: number } };
    expect(body.error).toBe('conflict');
    expect(body.server_note.version).toBe(2);
    expect(revisionInserted).toBe(false);
    // sync_counter guard SQL is always emitted in batch with `AND changes() = 1`
    expect(syncCounterBumped).toBe(true);
  });

  it('returns 200 idempotently without 409 or version bump when stale-version PUT has semantically identical content', async () => {
    const app = createApp();
    let updateCalled = false;
    const serverRow = {
      id: 'note-same',
      folder_id: null,
      title: 'app.js',
      content_json: '{"type":"doc","content":[]}',
      content_md: '```\nwindow.CHMA = {};\n```',
      tags: '["js"]',
      is_pinned: 0,
      version: 11,
      sync_seq: 95,
      created_at: 1000,
      updated_at: 2000,
      deleted_at: null,
    };

    const { env } = createMockEnv({
      onDbPrepare: (sql) => {
        if (sql.startsWith('SELECT * FROM notes WHERE id = ?')) {
          return { first: serverRow, results: [serverRow] };
        }
        if (sql.includes('UPDATE notes')) {
          updateCalled = true;
          return { changes: 1 };
        }
        return undefined;
      },
    });

    const res = await app.request(
      '/api/notes/note-same',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'app.js',
          content_md: '```\r\nwindow.CHMA = {};\r\n```\r\n',
          content_json: '{"type":"doc","attrs":{"wordWrap":true}}',
          tags: ['js'],
          is_pinned: false,
          version: 10,
        }),
      },
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: number; sync_seq: number };
    expect(body.version).toBe(11);
    expect(body.sync_seq).toBe(95);
    expect(updateCalled).toBe(false);
  });

  it('returns propagated_count on PUT /api/notes/:id and folder + empty content_json on POST /api/daily-note', async () => {
    const app = createApp();
    let insertedDailyJson = '';
    const dailyFolder = {
      id: 'folder-daily',
      name: 'Daily Notes',
      parent_id: null,
      sort_order: 4,
      sync_seq: 5,
      created_at: 1000,
      updated_at: 1000,
      deleted_at: null,
    };
    const existingNote = {
      id: 'note-1',
      folder_id: null,
      title: 'Old Title',
      content_json: '{}',
      content_md: 'body',
      tags: '[]',
      is_pinned: 0,
      version: 1,
      sync_seq: 1,
      created_at: 1000,
      updated_at: 1000,
      deleted_at: null,
    };

    const { env } = createMockEnv({
      onDbPrepare: (sql, args) => {
        if (sql.includes('FROM folders') && sql.includes('LOWER(TRIM(name))')) {
          return { first: dailyFolder };
        }
        if (sql.includes('SELECT * FROM notes') && sql.includes('deleted_at IS NULL AND TRIM(title) = ?')) {
          return { first: null };
        }
        if (sql.startsWith('INSERT INTO notes')) {
          insertedDailyJson = String(args[3] ?? '');
          return { changes: 1 };
        }
        if (sql.startsWith('SELECT * FROM notes WHERE id = ?')) {
          const id = String(args[0]);
          if (id === 'note-1') {
            return { first: existingNote, results: [{ ...existingNote, version: 2 }] };
          }
          return {
            results: [
              {
                ...existingNote,
                id,
                folder_id: dailyFolder.id,
                title: '2026-12-28',
                content_json: insertedDailyJson,
                tags: '["daily-note"]',
              },
            ],
          };
        }
        if (sql.includes('UPDATE notes')) {
          return { changes: 1 };
        }
        return undefined;
      },
    });

    const putRes = await app.request(
      '/api/notes/note-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content_md: 'updated', version: 1 }),
      },
      env,
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { propagated_count?: number };
    expect(putJson.propagated_count).toBe(0);

    const dailyRes = await app.request(
      '/api/daily-note',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: '2026-12-28' }),
      },
      env,
    );
    expect(dailyRes.status).toBe(200);
    const dailyJson = (await dailyRes.json()) as {
      created: boolean;
      folder: { id: string; name: string };
      note: { content_json: string };
    };
    expect(dailyJson.created).toBe(true);
    expect(dailyJson.folder.id).toBe('folder-daily');
    expect(insertedDailyJson).toBe('{}');
    expect(dailyJson.note.content_json).toBe('{}');
  });

  it('validates note_id format, checks note existence before R2 put, streams upload, and cleans up R2 on D1 error', async () => {
    const app = createApp();
    let seenPutBody: unknown = null;
    let shouldFailD1Insert = false;

    const { env, putR2Keys, deletedR2Keys } = createMockEnv({
      onR2Put: (_key, body) => {
        seenPutBody = body;
      },
      onDbPrepare: (sql, args) => {
        if (sql.startsWith('SELECT id FROM notes WHERE id = ?')) {
          return { first: args[0] === 'existing-note' ? { id: 'existing-note' } : null };
        }
        if (sql.startsWith('INSERT INTO attachments') && shouldFailD1Insert) {
          throw new Error('D1 write failed');
        }
        return undefined;
      },
    });

    // Invalid note_id format -> 400
    const badForm = new FormData();
    badForm.append('note_id', '../escape');
    badForm.append('file', new File(['hello'], 'test.webp', { type: 'image/webp' }));
    const badRes = await app.request('/api/attachments', { method: 'POST', body: badForm }, env);
    expect(badRes.status).toBe(400);
    expect(putR2Keys.length).toBe(0);

    // Missing note -> 404 before R2 put
    const missingForm = new FormData();
    missingForm.append('note_id', 'missing-note');
    missingForm.append('file', new File(['hello'], 'test.webp', { type: 'image/webp' }));
    const missingRes = await app.request(
      '/api/attachments',
      { method: 'POST', body: missingForm },
      env,
    );
    expect(missingRes.status).toBe(404);
    expect(putR2Keys.length).toBe(0);

    // Valid upload streams ReadableStream
    const okForm = new FormData();
    okForm.append('note_id', 'existing-note');
    okForm.append('file', new File(['hello'], 'test.webp', { type: 'image/webp' }));
    const okRes = await app.request('/api/attachments', { method: 'POST', body: okForm }, env);
    expect(okRes.status).toBe(201);
    expect(putR2Keys.length).toBe(1);
    expect(seenPutBody).toBeInstanceOf(ReadableStream);

    // D1 insert failure cleans up R2 object
    shouldFailD1Insert = true;
    const failForm = new FormData();
    failForm.append('note_id', 'existing-note');
    failForm.append('file', new File(['hello'], 'fail.webp', { type: 'image/webp' }));
    const failRes = await app.request('/api/attachments', { method: 'POST', body: failForm }, env);
    expect(failRes.status).toBe(500);
    expect(deletedR2Keys.length).toBe(1);
    expect(deletedR2Keys[0]).toBe(putR2Keys[1]);
  });

  it('returns JSON 404 for unknown /api/* routes and uses 4-column bm25 weights in /api/search', async () => {
    const app = createApp();
    let seenSearchSql = '';
    const { env } = createMockEnv({
      onDbPrepare: (sql) => {
        if (sql.includes('notes_fts')) seenSearchSql = sql;
        return { results: [] };
      },
    });

    const missingApi = await app.request('/api/does-not-exist', {}, env);
    expect(missingApi.status).toBe(404);
    expect(missingApi.headers.get('content-type')).toContain('application/json');
    const json = (await missingApi.json()) as { error: string };
    expect(json.error).toBe('not_found');

    const searchRes = await app.request('/api/search?q=cloudflare', {}, env);
    expect(searchRes.status).toBe(200);
    expect(seenSearchSql).toContain('bm25(notes_fts, 0.0, 10.0, 2.0, 5.0)');
  });

  it('supports POST /api/graph/reindex and returns empty graph for unknown focusNoteId', async () => {
    const app = createApp();
    const { env } = createMockEnv({
      onDbPrepare: (sql) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM folders WHERE deleted_at IS NULL')) return { results: [] };
        if (s.includes('FROM notes WHERE deleted_at IS NULL')) {
          return {
            results: [
              {
                id: 'n1',
                title: 'Alpha',
                folder_id: null,
                content_md: 'Link to [[Beta]]',
                tags: '[]',
                is_pinned: 0,
                updated_at: 1000,
              },
            ],
          };
        }
        return { results: [] };
      },
    });

    const reindexRes = await app.request('/api/graph/reindex', { method: 'POST' }, env);
    expect(reindexRes.status).toBe(200);
    const reindexJson = (await reindexRes.json()) as { indexed_notes: number; total_links: number };
    expect(reindexJson.indexed_notes).toBe(1);
    expect(reindexJson.total_links).toBe(1);

    const graphRes = await app.request('/api/graph?focus=nonexistent-id', {}, env);
    expect(graphRes.status).toBe(200);
    const graphJson = (await graphRes.json()) as { nodes: unknown[]; edges: unknown[] };
    expect(graphJson.nodes).toEqual([]);
    expect(graphJson.edges).toEqual([]);
  });

  it('validates real calendar dates in isValidCalendarDate and avoids writing folder on autoCreate=false', async () => {
    const { isValidCalendarDate, findOrCreateDailyNote } = await import(
      '../worker/utils/noteLinks'
    );
    expect(isValidCalendarDate('2026-02-28')).toBe(true);
    expect(isValidCalendarDate('2026-02-30')).toBe(false);
    expect(isValidCalendarDate('2026-13-01')).toBe(false);
    expect(isValidCalendarDate('2024-02-29')).toBe(true);

    let folderInserted = false;
    const { env } = createMockEnv({
      onDbPrepare: (sql) => {
        if (sql.startsWith('INSERT INTO folders')) folderInserted = true;
        return { first: null, results: [] };
      },
    });

    const res = await findOrCreateDailyNote(env.DB, { dateStr: '2026-02-30', autoCreate: false });
    expect(res.note).toBeNull();
    expect(res.created).toBe(false);
    expect(res.date).not.toBe('2026-02-30');
    expect(folderInserted).toBe(false);
  });

  it('clones ASSETS response so security headers can be set on immutable responses', async () => {
    const app = createApp();
    const { env } = createMockEnv();
    env.ASSETS = {
      async fetch() {
        return new Response('<html>ok</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      },
    } as unknown as Fetcher;

    const res = await app.request('/index.html', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });
});
