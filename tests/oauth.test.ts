import { describe, expect, it } from 'vitest';
import { createApp } from '../worker/index';
import type { Env } from '../worker/types';

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createOAuthMockEnv() {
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
      for (const [k, v] of codes.entries()) {
        if (Number(v.expires_at) < cutoff) codes.delete(k);
      }
      return { results: [], changes: 1 };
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

    if (s.startsWith('SELECT * FROM oauth_codes WHERE code_hash = ?')) {
      return { first: codes.get(String(bound[0])) ?? null, results: [] };
    }

    if (s.startsWith('DELETE FROM oauth_codes WHERE code_hash = ?')) {
      codes.delete(String(bound[0]));
      return { results: [], changes: 1 };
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

    if (s.startsWith('SELECT id, access_expires_at FROM oauth_tokens WHERE access_token_hash = ?')) {
      const found = Array.from(tokens.values()).find((t) => t.access_token_hash === bound[0]);
      return { first: found ?? null, results: [] };
    }

    if (s.startsWith('SELECT * FROM oauth_tokens WHERE refresh_token_hash = ?')) {
      const found = Array.from(tokens.values()).find((t) => t.refresh_token_hash === bound[0]);
      return { first: found ?? null, results: [] };
    }

    if (s.startsWith('UPDATE oauth_tokens SET access_token_hash = ?')) {
      const [access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, id] = bound;
      const row = tokens.get(String(id));
      if (row) {
        row.access_token_hash = access_token_hash;
        row.refresh_token_hash = refresh_token_hash;
        row.access_expires_at = access_expires_at;
        row.refresh_expires_at = refresh_expires_at;
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('DELETE FROM oauth_tokens WHERE access_token_hash = ?')) {
      for (const [k, v] of tokens.entries()) {
        if (v.access_token_hash === bound[0] || v.refresh_token_hash === bound[1]) {
          tokens.delete(k);
        }
      }
      return { results: [], changes: 1 };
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
  };

  return { env };
}

describe('OAuth 2.1 + PKCE + DCR for Gemini Connected Apps', () => {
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

    // Unauthenticated /mcp returns WWW-Authenticate with resource_metadata pointer
    const mcp401 = await app.request(
      'https://notes.test/mcp',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' },
      env,
    );
    expect(mcp401.status).toBe(401);
    expect(mcp401.headers.get('WWW-Authenticate')).toContain('resource_metadata="https://notes.test/.well-known/oauth-protected-resource/mcp"');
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
          client_name: 'Google Gemini',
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

    // 3. Consent screen renders cleanly on GET
    const consentGet = await app.request(
      `https://notes.test/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('https://gemini.google.com/oauth/callback')}&response_type=code&scope=notes%3Aread+notes%3Awrite&state=abc123&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      {},
      env,
    );
    expect(consentGet.status).toBe(200);
    const html = await consentGet.text();
    expect(html).toContain('Google Gemini');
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

    // 6. Exchange code with valid PKCE verifier -> tokens
    const tokenRes = await app.request(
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
    );
    expect(tokenRes.status).toBe(200);
    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    expect(tokenData.token_type).toBe('Bearer');
    expect(tokenData.access_token).toMatch(/^mynotes_at_/);

    // Reusing the same authorization code fails
    const replayRes = await app.request(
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
    );
    expect(replayRes.status).toBe(400);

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

    // 8. Refresh rotates access_token & invalidates old one
    const refreshRes = await app.request(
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
    );
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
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

    // 9. Revoke invalidates rotated token
    const revokeRes = await app.request(
      'https://notes.test/oauth/revoke',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: rotated.access_token }).toString(),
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
});
