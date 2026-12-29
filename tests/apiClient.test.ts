import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeTransportPayload, isEncodedPayloadEnvelope } from '../shared/payloadCodec';
import { ApiError, apiClient, SessionExpiredError } from '../src/sync/apiClient';

describe('src/sync/apiClient', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('sends updateNote via POST /api/notes/:id/update with a gzip+base64 opaque envelope', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedBody = '';

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedMethod = init?.method ?? 'GET';
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          id: 'note-js',
          folder_id: null,
          title: 'app.js',
          content_json: '{}',
          content_md: 'window.CHNA = 1;',
          tags: [],
          is_pinned: false,
          version: 5,
          sync_seq: 80,
          created_at: 1,
          updated_at: 2,
          deleted_at: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await apiClient.updateNote('note-js', {
      title: 'app.js',
      content_md: 'document.addEventListener("DOMContentLoaded", () => {});',
      content_json: '{"type":"doc"}',
      version: 4,
    });

    expect(result.version).toBe(5);
    expect(capturedUrl).toBe('/api/notes/note-js/update');
    expect(capturedMethod).toBe('POST');
    expect(capturedBody).not.toContain('DOMContentLoaded');

    const parsedEnvelope = JSON.parse(capturedBody);
    expect(isEncodedPayloadEnvelope(parsedEnvelope)).toBe(true);
    const decoded = await decodeTransportPayload<{ title: string; version: number }>(parsedEnvelope);
    expect(decoded.title).toBe('app.js');
    expect(decoded.version).toBe(4);
  });

  it('throws ApiError (NOT SessionExpiredError) when a write gets 403 from a proxy while /api/health is 200 OK', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ ok: true, user_email: 'owner@example.com', timestamp: Date.now() }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // Simulated corporate proxy / WAF HTML 403 block page
      return new Response('<html><body>Blocked by Corporate Firewall</body></html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      });
    }) as typeof fetch;

    await expect(
      apiClient.updateNote('note-1', { title: 'app.js', content_md: 'code', version: 1 }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiError &&
        !(err instanceof SessionExpiredError) &&
        err.status === 403 &&
        /sesi login masih aktif/i.test(err.message)
      );
    });
  });

  it('throws ApiError (NOT SessionExpiredError) when a write gets opaqueredirect while /api/health is 200 OK', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ ok: true, user_email: 'owner@example.com', timestamp: Date.now() }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return {
        type: 'opaqueredirect',
        status: 0,
        ok: false,
        headers: new Headers(),
      } as unknown as Response;
    }) as typeof fetch;

    await expect(
      apiClient.updateNote('note-1', { title: 'app.js', content_md: 'code', version: 1 }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it('throws SessionExpiredError when both the API call and /api/health fail with opaqueredirect/401', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        type: 'opaqueredirect',
        status: 0,
        ok: false,
        headers: new Headers(),
      } as unknown as Response;
    }) as typeof fetch;

    await expect(
      apiClient.updateNote('note-1', { title: 'app.js', content_md: 'code', version: 1 }),
    ).rejects.toBeInstanceOf(SessionExpiredError);
  });

  it('throws descriptive ApiError(413) when server returns 413 Payload Too Large', async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: 'payload_too_large', message: 'Note content exceeds D1 row size limit' }),
        { status: 413, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    await expect(
      apiClient.updateNote('note-1', { title: 'huge.txt', content_md: 'x', version: 1 }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApiError && err.status === 413);
  });

  it('throws SessionExpiredError when a 200 response returns HTML and /api/health is expired/non-JSON', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response('<html><body>Cloudflare Access Login</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response('<html><body>Intercepted Login Page</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }) as typeof fetch;

    await expect(apiClient.getWorkspace()).rejects.toBeInstanceOf(SessionExpiredError);
  });

  it('throws descriptive ApiError (NOT SessionExpiredError) when a 200 response returns non-JSON HTML while /api/health is 200 JSON OK', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ ok: true, user_email: 'owner@example.com', timestamp: Date.now() }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('<html><body>Proxy Warning</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }) as typeof fetch;

    await expect(apiClient.getWorkspace()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiError &&
        !(err instanceof SessionExpiredError) &&
        err.status === 200 &&
        /non-JSON/i.test(err.message)
      );
    });
  });

  it('throws ApiError(409) instead of SyntaxError when a 409 response is non-JSON', async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response('<html><body>Conflict</body></html>', {
        status: 409,
        headers: { 'Content-Type': 'text/html' },
      });
    }) as typeof fetch;

    await expect(
      apiClient.updateNote('note-1', { title: 'a', content_md: 'b', version: 1 }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApiError && err.status === 409);
  });

  it('attaches a default AbortSignal timeout and respects caller-supplied signal on getNoteLinks', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response(
        JSON.stringify({
          note_id: 'note-1',
          backlinks: [],
          outgoing: [],
          unlinked_mentions: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    await apiClient.getNoteLinks('note-1');
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);

    const callerController = new AbortController();
    callerController.abort(new Error('cancelled'));
    await apiClient.getNoteLinks('note-1', callerController.signal);
    expect(signals[1]).toBeInstanceOf(AbortSignal);
    expect(signals[1]?.aborted).toBe(true);
  });

  it('uses proxy-safe POST endpoints with Content-Type: application/json for deleteNote, updateFolder, and deleteFolder', async () => {
    const captured: Array<{ url: string; method: string; contentType?: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      captured.push({
        url: String(input),
        method: init?.method ?? 'GET',
        contentType: headers['Content-Type'],
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(JSON.stringify({ deleted: true, id: 'x' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await apiClient.deleteNote('note-1', true);
    await apiClient.updateFolder('folder-1', { name: 'Renamed' });
    await apiClient.deleteFolder('folder-1', false);

    expect(captured[0]).toEqual({
      url: '/api/notes/note-1/delete',
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ hard: true }),
    });
    expect(captured[1]).toEqual({
      url: '/api/folders/folder-1/update',
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ name: 'Renamed' }),
    });
    expect(captured[2]).toEqual({
      url: '/api/folders/folder-1/delete',
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ hard: false }),
    });
  });

  it('returns propagated_count from updateNote, optional folder from openOrCreateDailyNote, and calls POST /api/graph/reindex', async () => {
    const captured: Array<{ url: string; method: string; contentType?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      captured.push({ url, method: init?.method ?? 'GET', contentType: headers['Content-Type'] });

      if (url.endsWith('/update')) {
        return new Response(
          JSON.stringify({
            id: 'note-rename',
            folder_id: null,
            title: 'Renamed Title',
            content_json: '{}',
            content_md: 'body',
            tags: [],
            is_pinned: false,
            version: 3,
            sync_seq: 12,
            created_at: 1,
            updated_at: 2,
            deleted_at: null,
            propagated_count: 2,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/daily-note') {
        return new Response(
          JSON.stringify({
            note: {
              id: 'daily-1',
              folder_id: 'folder-daily',
              title: '2026-12-28',
              content_json: '{}',
              content_md: '# 2026-12-28',
              tags: ['daily-note'],
              is_pinned: false,
              version: 1,
              sync_seq: 13,
              created_at: 1,
              updated_at: 1,
              deleted_at: null,
            },
            created: true,
            date: '2026-12-28',
            folder_id: 'folder-daily',
            folder: {
              id: 'folder-daily',
              name: 'Daily Notes',
              parent_id: null,
              sort_order: 4,
              sync_seq: 12,
              created_at: 1,
              updated_at: 1,
              deleted_at: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ ok: true, indexed: 5 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const updated = await apiClient.updateNote('note-rename', {
      title: 'Renamed Title',
      version: 2,
    });
    expect(updated.propagated_count).toBe(2);

    const daily = await apiClient.openOrCreateDailyNote('2026-12-28');
    expect(daily.created).toBe(true);
    expect(daily.folder?.id).toBe('folder-daily');
    expect(daily.folder?.name).toBe('Daily Notes');

    const reindex = await apiClient.reindexGraph();
    expect(reindex.ok).toBe(true);
    expect(captured.some((c) => c.url === '/api/graph/reindex' && c.method === 'POST')).toBe(true);
  });
});
