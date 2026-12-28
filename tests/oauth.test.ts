import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWeeklyGarbageCollection } from '../worker/cron/gc';
import { createApp } from '../worker/index';
import { clearPasscodeRateLimitForTests, isBlockedCimdHost } from '../worker/mcp/oauth';
import { clearJwksCacheForTests } from '../worker/middleware/auth';
import type { Env } from '../worker/types';

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createAccessCookieToken(email: string, aud: string, teamDomain: string) {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey & {
    kid: string;
    alg: string;
    use: string;
  };
  publicJwk.kid = 'oauth-access-kid';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const nowSec = Math.floor(Date.now() / 1000);
  const h = toBase64Url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: publicJwk.kid })));
  const p = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ aud: [aud], email, iss: `https://${teamDomain}`, exp: nowSec + 3600 }),
    ),
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return { token: `${h}.${p}.${toBase64Url(new Uint8Array(sig))}`, publicJwk };
}

function createOAuthMockEnv(extra?: Partial<Env>) {
  const clients = new Map<string, Record<string, unknown>>();
  const codes = new Map<string, Record<string, unknown>>();
  const tokens = new Map<string, Record<string, unknown>>();

  const execSql = (sql: string, bound: unknown[]) => {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s.startsWith('INSERT INTO oauth_clients')) {
      const [client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at] = bound;
      clients.set(String(client_id), {
        client_id,
        client_secret_hash,
        client_name,
        redirect_uris,
        token_endpoint_auth_method,
        created_at,
      });
      return { results: [], changes: 1 };
    }

    if (s.startsWith('SELECT * FROM oauth_clients WHERE client_id = ?')) {
      return { first: clients.get(String(bound[0])) ?? null, results: [] };
    }

    if (s.startsWith('DELETE FROM oauth_codes WHERE expires_at < ?')) {
      const cutoff = Number(bound[0]);
      let changes = 0;
      for (const [k, v] of codes.entries()) {
        if (Number(v.expires_at) < cutoff) {
          codes.delete(k);
          changes++;
        }
      }
      return { results: [], changes };
    }

    if (s.startsWith('INSERT INTO oauth_codes')) {
      const [code_hash, client_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, created_at] = bound;
      codes.set(String(code_hash), {
        code_hash,
        client_id,
        redirect_uri,
        scope,
        code_challenge,
        code_challenge_method,
        expires_at,
        created_at,
      });
      return { results: [], changes: 1 };
    }

    // Atomic single-use code consumption
    if (s.startsWith('DELETE FROM oauth_codes WHERE code_hash = ? AND expires_at > ? RETURNING *')) {
      const key = String(bound[0]);
      const now = Number(bound[1]);
      const row = codes.get(key);
      if (row && Number(row.expires_at) > now) {
        codes.delete(key);
        return { first: row, results: [row], changes: 1 };
      }
      return { first: null, results: [], changes: 0 };
    }

    if (s.startsWith('INSERT INTO oauth_tokens')) {
      const [id, client_id, access_token_hash, refresh_token_hash, scope, access_expires_at, refresh_expires_at, created_at] = bound;
      tokens.set(String(id), {
        id,
        client_id,
        access_token_hash,
        refresh_token_hash,
        scope,
        access_expires_at,
        refresh_expires_at,
        created_at,
      });
      return { results: [], changes: 1 };
    }

    if (s.startsWith('SELECT id, access_expires_at, scope FROM oauth_tokens WHERE access_token_hash = ?')) {
      const found = Array.from(tokens.values()).find((t) => t.access_token_hash === bound[0]);
      return { first: found ?? null, results: [] };
    }

    if (s.startsWith('SELECT * FROM oauth_tokens WHERE refresh_token_hash = ?')) {
      const found = Array.from(tokens.values()).find((t) => t.refresh_token_hash === bound[0]);
      return { first: found ?? null, results: [] };
    }

    // Atomic refresh token rotation
    if (s.startsWith('UPDATE oauth_tokens SET access_token_hash = ?')) {
      const [access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, id, oldRefreshHash, now] = bound;
      const row = tokens.get(String(id));
      if (row && row.refresh_token_hash === oldRefreshHash && Number(row.refresh_expires_at) > Number(now)) {
        row.access_token_hash = access_token_hash;
        row.refresh_token_hash = refresh_token_hash;
        row.access_expires_at = access_expires_at;
        row.refresh_expires_at = refresh_expires_at;
        return { results: [], changes: 1 };
      }
      return { results: [], changes: 0 };
    }

    if (s.startsWith('DELETE FROM oauth_tokens WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND client_id = ?')) {
      let changes = 0;
      for (const [k, v] of tokens.entries()) {
        if ((v.access_token_hash === bound[0] || v.refresh_token_hash === bound[1]) && v.client_id === bound[2]) {
          tokens.delete(k);
          changes++;
        }
      }
      return { results: [], changes };
    }

    return { first: null, results: [], changes: 0 };
  };

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement =>
    ({
      bind(...args: unknown[]) {
        return makeStmt(sql, args);
      },
      async first<T>() {
        return (execSql(sql, bound).first ?? null) as T | null;
      },
      async all<T>() {
        const res = execSql(sql, bound);
        return { success: true, results: (res.results ?? []) as T[], meta: { changes: res.changes ?? 0 } };
      },
      async run() {
        const res = execSql(sql, bound);
        return { success: true, results: [], meta: { changes: res.changes ?? 0 } };
      },
    }) as unknown as D1PreparedStatement;

  const env: Env = {
    DB: {
      prepare: (sql: string) => makeStmt(sql),
      batch: async (stmts: D1PreparedStatement[]) => Promise.all(stmts.map((s) => s.all())),
    } as unknown as D1Database,
    R2_BUCKET: {} as unknown as R2Bucket,
    MCP_API_KEY: 'owner_secret_key_123',
    OWNER_EMAIL: 'owner@example.com',
    ...extra,
  };

  return { env, clients, codes, tokens };
}

describe('OAuth 2.1 + PKCE + DCR for Gemini Connected Apps', () => {
  afterEach(() => {
    clearPasscodeRateLimitForTests();
    clearJwksCacheForTests();
    vi.restoreAllMocks();
  });

  it('exposes RFC 9728 protected resource and RFC 8414 authorization server metadata', async () => {
    const app = createApp();
    const { env } = createOAuthMockEnv();

    const prRes = await app.request('https://notes.test/.well-known/oauth-protected-resource/mcp', {}, env);
    expect(prRes.status).toBe(200);
    const pr = (await prRes.json()) as { resource: string; authorization_servers: string[] };
    expect(pr.resource).toBe('https://notes.test/mcp');
    expect(pr.authorization_servers).toEqual(['https://notes.test']);

    const asRes = await app.request('https://notes.test/.well-known/oauth-authorization-server', {}, env);
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.registration_endpoint).toBe('https://notes.test/oauth/register');
    expect(asMeta.authorization_endpoint).toBe('https://notes.test/oauth/authorize');
    expect(asMeta.token_endpoint).toBe('https://notes.test/oauth/token');
    expect(asMeta.code_challenge_methods_supported).toEqual(['S256']);

    const mcp401 = await app.request(
      'https://notes.test/mcp',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' },
      env,
    );
    expect(mcp401.status).toBe(401);
    expect(mcp401.headers.get('WWW-Authenticate')).toContain('resource_metadata="https://notes.test/.well-known/oauth-protected-resource/mcp"');
    expect(mcp401.headers.get('Access-Control-Expose-Headers')).toContain('WWW-Authenticate');
  });

  it('completes full DCR -> Authorize -> PKCE Token -> /mcp -> Refresh -> Revoke flow', async () => {
    const app = createApp();
    const { env } = createOAuthMockEnv();

    // 1. Dynamic Client Registration (RFC 7591)
    const regRes = await app.request(
      'https://notes.test/oauth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Google Gemini <script>alert(1)</script>',
          redirect_uris: ['https://gemini.google.com/oauth/callback'],
          token_endpoint_auth_method: 'none',
        }),
      },
      env,
    );
    expect(regRes.status).toBe(201);
    const client = (await regRes.json()) as { client_id: string };

    // 2. PKCE challenge
    const codeVerifier = 'super-random-pkce-code-verifier-value-1234567890';
    const codeChallenge = await sha256Base64Url(codeVerifier);

    // 3. Consent screen renders escaped client_id, redirect_uri origin, and localhost CSP form-action
    const consentGet = await app.request(
      `https://notes.test/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('https://gemini.google.com/oauth/callback')}&response_type=code&scope=notes%3Aread+notes%3Awrite+unknown%3Ascope&state=abc123&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      {},
      env,
    );
    expect(consentGet.status).toBe(200);
    const csp = consentGet.headers.get('Content-Security-Policy') || '';
    expect(csp).toContain('http://localhost:*');
    expect(csp).toContain('http://127.0.0.1:*');
    expect(csp).toContain('http://[::1]:*');

    const html = await consentGet.text();
    expect(html).toContain('Google Gemini');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain(client.client_id);
    expect(html).toContain('https://gemini.google.com');
    expect(html).toContain('https://gemini.google.com/oauth/callback');
    expect(html).not.toContain('unknown:scope');
    expect(html).toContain('MCP_API_KEY');

    // 4. Wrong owner passcode -> 401
    const badPost = await app.request(
      'https://notes.test/oauth/authorize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: 'https://gemini.google.com/oauth/callback',
          scope: 'notes:read notes:write',
          state: 'abc123',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          decision: 'allow',
          passcode: 'wrong-key',
        }).toString(),
      },
      env,
    );
    expect(badPost.status).toBe(401);

    // 5. Correct owner passcode -> 302 with single-use authorization code
    const okPost = await app.request(
      'https://notes.test/oauth/authorize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: 'https://gemini.google.com/oauth/callback',
          scope: 'notes:read notes:write',
          state: 'abc123',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          decision: 'allow',
          passcode: 'owner_secret_key_123',
        }).toString(),
      },
      env,
    );
    expect(okPost.status).toBe(302);
    const redirectUrl = new URL(okPost.headers.get('Location')!);
    expect(redirectUrl.searchParams.get('state')).toBe('abc123');
    const code = redirectUrl.searchParams.get('code')!;
    expect(code).toMatch(/^mynotes_code_/);

    // 6. Exchange code with valid PKCE verifier -> tokens (concurrent race yields exactly one 200)
    const [tokenRes, replayRes] = await Promise.all([
      app.request(
        'https://notes.test/oauth/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: client.client_id,
            redirect_uri: 'https://gemini.google.com/oauth/callback',
            code,
            code_verifier: codeVerifier,
          }).toString(),
        },
        env,
      ),
      app.request(
        'https://notes.test/oauth/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: client.client_id,
            redirect_uri: 'https://gemini.google.com/oauth/callback',
            code,
            code_verifier: codeVerifier,
          }).toString(),
        },
        env,
      ),
    ]);
    const statuses = [tokenRes.status, replayRes.status].sort();
    expect(statuses).toEqual([200, 400]);

    const okTokenRes = tokenRes.status === 200 ? tokenRes : replayRes;
    const tokenData = (await okTokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    expect(tokenData.token_type).toBe('Bearer');
    expect(tokenData.access_token).toMatch(/^mynotes_at_/);

    // 7. Access /mcp using OAuth access_token
    const pingRes = await app.request(
      'https://notes.test/mcp',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenData.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      },
      env,
    );
    expect(pingRes.status).toBe(200);

    // 8. Refresh rotates access_token & concurrent refresh replay fails atomically
    const [refreshA, refreshB] = await Promise.all([
      app.request(
        'https://notes.test/oauth/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: client.client_id,
            refresh_token: tokenData.refresh_token,
          }).toString(),
        },
        env,
      ),
      app.request(
        'https://notes.test/oauth/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: client.client_id,
            refresh_token: tokenData.refresh_token,
          }).toString(),
        },
        env,
      ),
    ]);
    expect([refreshA.status, refreshB.status].sort()).toEqual([200, 400]);
    const okRefresh = refreshA.status === 200 ? refreshA : refreshB;
    const rotated = (await okRefresh.json()) as { access_token: string; refresh_token: string };
    expect(rotated.access_token).not.toBe(tokenData.access_token);

    // Old access token rejected
    const oldPing = await app.request(
      'https://notes.test/mcp',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenData.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      },
      env,
    );
    expect(oldPing.status).toBe(401);

    // 9. Revoke without client auth -> 401
    const unauthRevoke = await app.request(
      'https://notes.test/oauth/revoke',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: rotated.access_token }).toString(),
      },
      env,
    );
    expect(unauthRevoke.status).toBe(401);

    // 10. Revoke with owning client_id invalidates rotated token
    const revokeRes = await app.request(
      'https://notes.test/oauth/revoke',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: client.client_id,
          token: rotated.access_token,
        }).toString(),
      },
      env,
    );
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await app.request(
      'https://notes.test/mcp',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotated.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      },
      env,
    );
    expect(afterRevoke.status).toBe(401);
  });

  it('validates DCR limits, redirect URIs, scopes, PKCE, and client auth methods', async () => {
    const app = createApp();
    const { env } = createOAuthMockEnv();

    // >5 redirect_uris rejected
    const tooMany = await app.request(
      'https://notes.test/oauth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          redirect_uris: [
            'https://a.test/1',
            'https://a.test/2',
            'https://a.test/3',
            'https://a.test/4',
            'https://a.test/5',
            'https://a.test/6',
          ],
        }),
      },
      env,
    );
    expect(tooMany.status).toBe(400);

    // Fragment & userinfo rejected
    for (const badUri of ['https://a.test/cb#frag', 'https://user:pass@a.test/cb', 'javascript:alert(1)']) {
      const r = await app.request(
        'https://notes.test/oauth/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ redirect_uris: [badUri] }),
        },
        env,
      );
      expect(r.status).toBe(400);
    }

    // Overlong client_name rejected
    const longName = await app.request(
      'https://notes.test/oauth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'x'.repeat(300),
          redirect_uris: ['https://a.test/cb'],
        }),
      },
      env,
    );
    expect(longName.status).toBe(400);

    // Invalid scope redirects with invalid_scope
    const reg = await app.request(
      'https://notes.test/oauth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Confidential Client',
          redirect_uris: ['https://a.test/cb'],
          token_endpoint_auth_method: 'client_secret_basic',
        }),
      },
      env,
    );
    expect(reg.status).toBe(201);
    const confClient = (await reg.json()) as { client_id: string; client_secret: string };

    const codeVerifier = 'valid-pkce-verifier-string-0123456789-abcdefg';
    const codeChallenge = await sha256Base64Url(codeVerifier);

    const badScope = await app.request(
      `https://notes.test/oauth/authorize?client_id=${confClient.client_id}&redirect_uri=${encodeURIComponent('https://a.test/cb')}&response_type=code&scope=admin%3Aall&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      {},
      env,
    );
    expect(badScope.status).toBe(302);
    expect(badScope.headers.get('Location')).toContain('error=invalid_scope');

    // Invalid PKCE code_challenge rejected
    const badPkce = await app.request(
      `https://notes.test/oauth/authorize?client_id=${confClient.client_id}&redirect_uri=${encodeURIComponent('https://a.test/cb')}&response_type=code&scope=notes%3Aread&code_challenge=short&code_challenge_method=S256`,
      {},
      env,
    );
    expect(badPkce.status).toBe(302);
    expect(badPkce.headers.get('Location')).toContain('error=invalid_request');

    // Issue code and test confidential client auth enforcement
    const authOk = await app.request(
      'https://notes.test/oauth/authorize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: confClient.client_id,
          redirect_uri: 'https://a.test/cb',
          scope: 'notes:read',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          decision: 'allow',
          passcode: 'owner_secret_key_123',
        }).toString(),
      },
      env,
    );
    const code = new URL(authOk.headers.get('Location')!).searchParams.get('code')!;

    // Wrong auth method (client_secret_post instead of registered basic) -> 401
    const wrongMethod = await app.request(
      'https://notes.test/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: confClient.client_id,
          client_secret: confClient.client_secret,
          redirect_uri: 'https://a.test/cb',
          code,
          code_verifier: codeVerifier,
        }).toString(),
      },
      env,
    );
    expect(wrongMethod.status).toBe(401);

    // Rate limit after 5 failed passcode attempts -> 429
    for (let i = 0; i < 5; i++) {
      const fail = await app.request(
        'https://notes.test/oauth/authorize',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'CF-Connecting-IP': '203.0.113.10',
          },
          body: new URLSearchParams({
            client_id: confClient.client_id,
            redirect_uri: 'https://a.test/cb',
            scope: 'notes:read',
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
            decision: 'allow',
            passcode: 'bad',
          }).toString(),
        },
        env,
      );
      expect(fail.status).toBe(401);
    }
    const limited = await app.request(
      'https://notes.test/oauth/authorize',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '203.0.113.10',
        },
        body: new URLSearchParams({
          client_id: confClient.client_id,
          redirect_uri: 'https://a.test/cb',
          scope: 'notes:read',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          decision: 'allow',
          passcode: 'owner_secret_key_123',
        }).toString(),
      },
      env,
    );
    expect(limited.status).toBe(429);
  });

  it('supports CSRF-guarded Cloudflare Access owner cookie approval on /oauth/authorize', async () => {
    const teamDomain = 'team.cloudflareaccess.com';
    const aud = 'oauth-aud';
    const { token, publicJwk } = await createAccessCookieToken('owner@example.com', aud, teamDomain);
    const app = createApp();
    const { env } = createOAuthMockEnv({
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
      OWNER_EMAIL: 'owner@example.com',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })),
    );

    const reg = await app.request(
      'https://notes.test/oauth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://gemini.google.com/oauth/callback'] }),
      },
      env,
    );
    const client = (await reg.json()) as { client_id: string };
    const codeChallenge = await sha256Base64Url('cookie-flow-pkce-verifier-0123456789-abcdef');

    // Cross-origin cookie POST -> 403
    const crossPost = await app.request(
      'https://notes.test/oauth/authorize',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `CF_Authorization=${token}`,
          Origin: 'https://evil.test',
        },
        body: new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: 'https://gemini.google.com/oauth/callback',
          scope: 'notes:read',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          decision: 'allow',
        }).toString(),
      },
      env,
    );
    expect(crossPost.status).toBe(403);

    // Same-origin cookie POST -> 302 with code (no passcode required)
    const okPost = await app.request(
      'https://notes.test/oauth/authorize',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `CF_Authorization=${token}`,
          Origin: 'https://notes.test',
        },
        body: new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: 'https://gemini.google.com/oauth/callback',
          scope: 'notes:read',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          decision: 'allow',
        }).toString(),
      },
      env,
    );
    expect(okPost.status).toBe(302);
    expect(okPost.headers.get('Location')).toContain('code=mynotes_code_');
  });

  it('blocks SSRF targets, redirects, and oversized bodies for CIMD client_id fetches', async () => {
    expect(isBlockedCimdHost('localhost')).toBe(true);
    expect(isBlockedCimdHost('127.0.0.1')).toBe(true);
    expect(isBlockedCimdHost('10.0.0.5')).toBe(true);
    expect(isBlockedCimdHost('169.254.169.254')).toBe(true);
    expect(isBlockedCimdHost('192.168.1.1')).toBe(true);
    expect(isBlockedCimdHost('172.16.0.1')).toBe(true);
    expect(isBlockedCimdHost('[::1]')).toBe(true);
    expect(isBlockedCimdHost('[::ffff:127.0.0.1]')).toBe(true);
    expect(isBlockedCimdHost('metadata.google.internal')).toBe(true);
    expect(isBlockedCimdHost('client.example.com')).toBe(false);

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      const huge = JSON.stringify({
        client_id: 'https://client.example.com/meta.json',
        redirect_uris: ['https://client.example.com/cb'],
        pad: 'a'.repeat(40_000),
      });
      return new Response(huge, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const app = createApp();
    const { env } = createOAuthMockEnv();
    const challenge = await sha256Base64Url('cimd-pkce-verifier-value-0123456789-abcdef');

    // Blocked own origin — fetch must NOT be called
    const ownOrigin = await app.request(
      `https://notes.test/oauth/authorize?client_id=${encodeURIComponent('https://notes.test/meta.json')}&redirect_uri=${encodeURIComponent('https://notes.test/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      {},
      env,
    );
    expect(ownOrigin.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    // Blocked private IP — fetch must NOT be called
    const privIp = await app.request(
      `https://notes.test/oauth/authorize?client_id=${encodeURIComponent('https://169.254.169.254/latest/meta-data/')}&redirect_uri=${encodeURIComponent('https://evil.test/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      {},
      env,
    );
    expect(privIp.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    // Oversized CIMD response (>32 KB) rejected
    const oversized = await app.request(
      `https://notes.test/oauth/authorize?client_id=${encodeURIComponent('https://client.example.com/meta.json')}&redirect_uri=${encodeURIComponent('https://client.example.com/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      {},
      env,
    );
    expect(oversized.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('runWeeklyGarbageCollection cross-note R2 safety & OAuth cleanup', () => {
  it('preserves attachments referenced in another active note or revision and purges expired OAuth rows', async () => {
    const now = 1_800_000_000_000;
    const oldDate = new Date(now - 45 * 24 * 60 * 60 * 1000);
    const r2Objects = new Map<string, { uploaded: Date }>([
      ['note-1/cross-note.webp', { uploaded: oldDate }],
      ['note-1/in-revision.webp', { uploaded: oldDate }],
      ['note-1/unused.webp', { uploaded: oldDate }],
    ]);
    const deletedR2: string[] = [];
    const deletedAttIds: string[] = [];

    const env = {
      DB: {
        prepare(sql: string) {
          const s = sql.replace(/\s+/g, ' ').trim();
          const stmt = (bound: unknown[] = []): D1PreparedStatement =>
            ({
              bind: (...args: unknown[]) => stmt(args),
              async all() {
                if (s.startsWith('SELECT id, note_id, r2_key FROM attachments')) {
                  return {
                    success: true,
                    results: [
                      { id: 'att-cross', note_id: 'note-1', r2_key: 'note-1/cross-note.webp' },
                      { id: 'att-rev', note_id: 'note-1', r2_key: 'note-1/in-revision.webp' },
                      { id: 'att-unused', note_id: 'note-1', r2_key: 'note-1/unused.webp' },
                    ],
                    meta: { changes: 0 },
                  };
                }
                if (s.startsWith('SELECT id, content_md, content_json FROM notes WHERE deleted_at IS NULL')) {
                  return {
                    success: true,
                    results: [
                      {
                        id: 'note-2', // Different note from att.note_id!
                        content_md: `![img](/api/attachments/${encodeURIComponent('note-1/cross-note.webp')})`,
                        content_json: '{}',
                      },
                    ],
                    meta: { changes: 0 },
                  };
                }
                if (s.startsWith('SELECT id, content_md, content_json FROM note_revisions')) {
                  return {
                    success: true,
                    results: [
                      {
                        id: 'rev-9',
                        content_md: 'restored later: note-1/in-revision.webp',
                        content_json: '{}',
                      },
                    ],
                    meta: { changes: 0 },
                  };
                }
                if (s === 'SELECT r2_key FROM attachments') {
                  const all = [
                    { id: 'att-cross', r2_key: 'note-1/cross-note.webp' },
                    { id: 'att-rev', r2_key: 'note-1/in-revision.webp' },
                    { id: 'att-unused', r2_key: 'note-1/unused.webp' },
                  ].filter((a) => !deletedAttIds.includes(a.id));
                  return { success: true, results: all, meta: { changes: 0 } };
                }
                return { success: true, results: [], meta: { changes: 0 } };
              },
              async run() {
                if (s.startsWith('DELETE FROM notes')) return { success: true, results: [], meta: { changes: 1 } };
                if (s.startsWith('DELETE FROM folders')) return { success: true, results: [], meta: { changes: 0 } };
                if (s.startsWith('DELETE FROM attachments WHERE id IN')) {
                  for (const id of bound) deletedAttIds.push(String(id));
                  return { success: true, results: [], meta: { changes: bound.length } };
                }
                if (s.startsWith('DELETE FROM oauth_codes')) return { success: true, results: [], meta: { changes: 3 } };
                if (s.startsWith('DELETE FROM oauth_tokens')) return { success: true, results: [], meta: { changes: 2 } };
                if (s.startsWith('DELETE FROM oauth_clients')) return { success: true, results: [], meta: { changes: 1 } };
                return { success: true, results: [], meta: { changes: 0 } };
              },
            }) as unknown as D1PreparedStatement;
          return stmt();
        },
      } as unknown as D1Database,
      R2_BUCKET: {
        list: async () => ({
          objects: Array.from(r2Objects.entries()).map(([key, v]) => ({ key, uploaded: v.uploaded })),
          truncated: false,
        }),
        delete: async (keys: string[]) => {
          deletedR2.push(...keys);
        },
      } as unknown as R2Bucket,
    } as Env;

    const summary = await runWeeklyGarbageCollection(env, now);
    expect(summary.purgedUnusedAttachmentRows).toBe(1);
    expect(deletedAttIds).toEqual(['att-unused']);
    expect(summary.deletedR2Orphans).toBe(1);
    expect(deletedR2).toEqual(['note-1/unused.webp']);
    expect(summary.purgedOAuthCodes).toBe(3);
    expect(summary.purgedOAuthTokens).toBe(2);
    expect(summary.purgedOAuthClients).toBe(1);
  });
});
