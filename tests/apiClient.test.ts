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
});
