import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpAuthMiddleware, parseMcpScopes } from '../worker/mcp/auth';
import {
  cfAccessAuthMiddleware,
  clearJwksCacheForTests,
  isLocalDevBypassAllowed,
  verifyCloudflareAccessJwt,
} from '../worker/middleware/auth';
import type { AuthVariables, Env } from '../worker/types';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeJsonSegment(obj: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

async function createSignedRs256Jwt(
  payload: Record<string, unknown>,
  kid?: string,
  headerOverrides?: Record<string, unknown>,
): Promise<{ token: string; publicJwk: JsonWebKey & { kid?: string; alg?: string; use?: string } }> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );

  const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  if (kid !== undefined) publicJwk.kid = kid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT', ...headerOverrides };
  if (kid !== undefined) header.kid = kid;

  const headerSegment = encodeJsonSegment(header);
  const payloadSegment = encodeJsonSegment(payload);
  const signingInput = new TextEncoder().encode(`${headerSegment}.${payloadSegment}`);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, signingInput);
  const signatureSegment = toBase64Url(new Uint8Array(signature));

  return {
    token: `${headerSegment}.${payloadSegment}.${signatureSegment}`,
    publicJwk,
  };
}

describe('verifyCloudflareAccessJwt', () => {
  const now = 1_800_000_000;
  const baseClaims = {
    aud: ['test-aud-123'],
    email: 'owner@example.com',
    iss: 'https://team.cloudflareaccess.com',
    exp: now + 3600,
    iat: now - 60,
  };

  afterEach(() => {
    clearJwksCacheForTests();
    vi.restoreAllMocks();
  });

  it('accepts a valid RS256 token matching exp, iss, aud, and owner email', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(baseClaims, 'test-key-1');
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'OWNER@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(true);
    expect(result.email).toBe('owner@example.com');
  });

  it('rejects a token with missing iss claim unconditionally', async () => {
    const { iss: _omitted, ...withoutIss } = baseClaims;
    const { token, publicJwk } = await createSignedRs256Jwt(withoutIss, 'test-key-1');
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(false);
    expect(result.reason?.toLowerCase()).toContain('issuer');
  });

  it('rejects a token with mismatched iss claim', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(
      {
        ...baseClaims,
        iss: 'https://evil-team.cloudflareaccess.com',
      },
      'test-key-1',
    );
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('issuer');
  });

  it('rejects a token missing kid header instead of falling back to keys[0]', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(baseClaims, undefined);
    publicJwk.kid = 'only-key';
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(false);
    expect(result.reason?.toLowerCase()).toContain('kid');
  });

  it('rejects a token when JWK alg or use mismatches', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(baseClaims, 'k1');
    const badAlg = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [{ ...publicJwk, alg: 'ES256' }],
    });
    expect(badAlg.valid).toBe(false);
    expect(badAlg.reason).toContain('alg');

    const badUse = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [{ ...publicJwk, use: 'enc' }],
    });
    expect(badUse.valid).toBe(false);
    expect(badUse.reason).toContain('use');
  });

  it('rejects algorithm/kty mismatch (ES256 header with RSA JWK)', async () => {
    const { publicJwk } = await createSignedRs256Jwt(baseClaims, 'k-rsa');
    const token = `${encodeJsonSegment({ alg: 'ES256', typ: 'JWT', kid: 'k-rsa' })}.${encodeJsonSegment(baseClaims)}.sig`;
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [{ ...publicJwk, alg: undefined }],
    });
    expect(result.valid).toBe(false);
  });

  it('returns invalid instead of throwing when JWKS fetch fails', async () => {
    const { token } = await createSignedRs256Jwt(baseClaims, 'k-fail');
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => {
        throw new Error('network down');
      },
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('JWKS');
  });

  it('rejects an expired token', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(
      { ...baseClaims, exp: now - 10 },
      'test-key-1',
    );
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('expired');
  });

  it('rejects a token with mismatched aud claim', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(
      { ...baseClaims, aud: ['other-zero-trust-app'] },
      'test-key-1',
    );
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('audience');
  });

  it('rejects a token with non-owner email', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(
      { ...baseClaims, email: 'intruder@example.com' },
      'test-key-1',
    );
    const result = await verifyCloudflareAccessJwt({
      token,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('email');
  });

  it('rejects a token with tampered payload signature', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(baseClaims, 'test-key-1');
    const [h, , s] = token.split('.');
    const tamperedPayload = encodeJsonSegment({ ...baseClaims, sub: 'tampered' });
    const result = await verifyCloudflareAccessJwt({
      token: `${h}.${tamperedPayload}.${s}`,
      teamDomain: 'team.cloudflareaccess.com',
      expectedAud: 'test-aud-123',
      expectedEmail: 'owner@example.com',
      nowSeconds: now,
      getJwks: async () => [publicJwk],
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('signature');
  });
});

describe('DEV_BYPASS_AUTH localhost guard & CSRF protection', () => {
  afterEach(() => {
    clearJwksCacheForTests();
    vi.restoreAllMocks();
  });

  it('only honors DEV_BYPASS_AUTH on localhost, 127.0.0.1, or ::1', () => {
    const env = { DEV_BYPASS_AUTH: 'true' } as Env;
    expect(isLocalDevBypassAllowed(env, 'http://localhost:8787/api/notes')).toBe(true);
    expect(isLocalDevBypassAllowed(env, 'http://127.0.0.1:8787/api/notes')).toBe(true);
    expect(isLocalDevBypassAllowed(env, 'http://[::1]:8787/api/notes')).toBe(true);
    expect(isLocalDevBypassAllowed(env, 'https://mynotes.example.com/api/notes')).toBe(false);
    expect(isLocalDevBypassAllowed(env, 'https://localhost.evil.com/api/notes')).toBe(false);
  });

  it('enforces CSRF protection on cookie-authenticated mutating requests in cfAccessAuthMiddleware', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { token, publicJwk } = await createSignedRs256Jwt(
      {
        aud: ['test-aud'],
        email: 'owner@example.com',
        iss: 'https://team.cloudflareaccess.com',
        exp: nowSec + 3600,
      },
      'csrf-kid',
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })),
    );

    const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();
    app.use('/api/*', cfAccessAuthMiddleware);
    app.post('/api/notes', (c) => c.json({ ok: true }));
    app.post('/api/attachments', (c) => c.json({ ok: true }));
    app.delete('/api/notes/:id', (c) => c.json({ ok: true }));

    const env: Env = {
      DB: {} as D1Database,
      R2_BUCKET: {} as R2Bucket,
      CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      CF_ACCESS_AUD: 'test-aud',
      OWNER_EMAIL: 'owner@example.com',
      DEV_BYPASS_AUTH: 'true', // Must be ignored on non-localhost!
    };

    const cookie = `CF_Authorization=${token}`;

    // Cross-origin POST -> 403
    const crossOrigin = await app.request(
      'https://notes.example.com/api/notes',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
      env,
    );
    expect(crossOrigin.status).toBe(403);

    // Missing Origin and Sec-Fetch-Site -> 403
    const missingOrigin = await app.request(
      'https://notes.example.com/api/notes',
      {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: '{}',
      },
      env,
    );
    expect(missingOrigin.status).toBe(403);

    // Same-origin POST with wrong Content-Type -> 403
    const badCt = await app.request(
      'https://notes.example.com/api/notes',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://notes.example.com',
          'Content-Type': 'text/plain',
        },
        body: 'hi',
      },
      env,
    );
    expect(badCt.status).toBe(403);

    // Same-origin POST with application/json -> 200
    const goodOrigin = await app.request(
      'https://notes.example.com/api/notes',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://notes.example.com',
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
      env,
    );
    expect(goodOrigin.status).toBe(200);

    // Sec-Fetch-Site: same-origin POST with application/json -> 200
    const goodFetchSite = await app.request(
      'https://notes.example.com/api/notes',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
      env,
    );
    expect(goodFetchSite.status).toBe(200);

    // multipart/form-data allowed on /api/attachments only with same-origin
    const goodUpload = await app.request(
      'https://notes.example.com/api/attachments',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://notes.example.com',
          'Content-Type': 'multipart/form-data; boundary=abc',
        },
        body: '--abc--',
      },
      env,
    );
    expect(goodUpload.status).toBe(200);

    const badUpload = await app.request(
      'https://notes.example.com/api/attachments',
      {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://evil.example.com',
          'Content-Type': 'multipart/form-data; boundary=abc',
        },
        body: '--abc--',
      },
      env,
    );
    expect(badUpload.status).toBe(403);

    // Pure non-browser header-authenticated (Cf-Access-Jwt-Assertion without cookie/Origin/Sec-Fetch-Site) passes
    const headerAuthed = await app.request(
      'https://notes.example.com/api/notes',
      {
        method: 'POST',
        headers: {
          'Cf-Access-Jwt-Assertion': token,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
      env,
    );
    expect(headerAuthed.status).toBe(200);

    // P0-1 regression: behind Cloudflare Access, edge injects Cf-Access-Jwt-Assertion alongside browser Cookie/Origin —
    // cross-origin requests MUST still be rejected with 403!
    const edgeInjectedCrossOrigin = await app.request(
      'https://notes.example.com/api/notes',
      {
        method: 'POST',
        headers: {
          'Cf-Access-Jwt-Assertion': token,
          Cookie: cookie,
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
      env,
    );
    expect(edgeInjectedCrossOrigin.status).toBe(403);

    // Cookie-authed DELETE without Content-Type -> 403; with JSON + Origin -> 200
    const delNoCt = await app.request(
      'https://notes.example.com/api/notes/123',
      {
        method: 'DELETE',
        headers: { Cookie: cookie, Origin: 'https://notes.example.com' },
      },
      env,
    );
    expect(delNoCt.status).toBe(403);

    const delGood = await app.request(
      'https://notes.example.com/api/notes/123',
      {
        method: 'DELETE',
        headers: {
          Cookie: cookie,
          Origin: 'https://notes.example.com',
          'Content-Type': 'application/json',
        },
      },
      env,
    );
    expect(delGood.status).toBe(200);

    // DEV_BYPASS_AUTH on non-localhost does NOT bypass missing credentials
    const bypassDenied = await app.request('https://notes.example.com/api/notes', { method: 'POST' }, env);
    expect(bypassDenied.status).toBe(401);
  });

  it('propagates mcpScopes for OAuth tokens, leaves undefined for API key, and exposes CORS headers on 401', async () => {
    expect(parseMcpScopes('notes:read unknown notes:write notes:read')).toEqual([
      'notes:read',
      'notes:write',
    ]);
    expect(parseMcpScopes('bogus')).toEqual([]);

    const oauthToken = 'mynotes_at_test_read_only';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(oauthToken));
    const tokenHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');

    const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();
    app.use('/mcp', mcpAuthMiddleware);
    app.post('/mcp', (c) => c.json({ email: c.get('userEmail'), scopes: c.get('mcpScopes') ?? null }));

    const env: Env = {
      DB: {
        prepare: () => ({
          bind: (hash: string) => ({
            first: async () =>
              hash === tokenHash
                ? { id: 'tok-1', access_expires_at: Date.now() + 60_000, scope: 'notes:read' }
                : null,
          }),
        }),
      } as unknown as D1Database,
      R2_BUCKET: {} as R2Bucket,
      MCP_API_KEY: 'master_key_xyz',
      OWNER_EMAIL: 'owner@example.com',
      DEV_BYPASS_AUTH: 'true',
    };

    // OAuth read-only token sets mcpScopes=['notes:read']
    const oauthRes = await app.request(
      'https://notes.example.com/mcp',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${oauthToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      },
      env,
    );
    expect(oauthRes.status).toBe(200);
    expect(await oauthRes.json()).toEqual({ email: 'owner@example.com', scopes: ['notes:read'] });

    // Static MCP_API_KEY leaves mcpScopes undefined
    const keyRes = await app.request(
      'https://notes.example.com/mcp',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer master_key_xyz', 'Content-Type': 'application/json' },
        body: '{}',
      },
      env,
    );
    expect(keyRes.status).toBe(200);
    expect(await keyRes.json()).toEqual({ email: 'owner@example.com', scopes: null });

    // 401 exposes WWW-Authenticate and Mcp-Session-Id via Access-Control-Expose-Headers
    const unauthRes = await app.request(
      'https://notes.example.com/mcp',
      {
        method: 'POST',
        headers: { Origin: 'https://inspector.example.com', 'Content-Type': 'application/json' },
        body: '{}',
      },
      env,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('Access-Control-Expose-Headers')).toContain('WWW-Authenticate');
    expect(unauthRes.headers.get('Access-Control-Expose-Headers')).toContain('Mcp-Session-Id');
    expect(unauthRes.headers.get('Access-Control-Allow-Origin')).toBe('https://inspector.example.com');
  });
});
