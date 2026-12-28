import type { Context } from 'hono';
import type { AuthVariables, Env } from '../types';
import { timingSafeTokenEqual } from './auth';

const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ACCESS_TOKEN_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const REFRESH_TOKEN_TTL_SEC = 365 * 24 * 60 * 60; // 1 year
const DEFAULT_SCOPE = 'notes:read notes:write';

interface OAuthClientRow {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string;
  redirect_uris: string;
  token_endpoint_auth_method: string;
  created_at: number;
}

interface OAuthCodeRow {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: number;
  created_at: number;
}

interface OAuthTokenRow {
  id: string;
  client_id: string;
  access_token_hash: string;
  refresh_token_hash: string | null;
  scope: string;
  access_expires_at: number;
  refresh_expires_at: number;
  created_at: number;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  let binary = '';
  for (const byte of new Uint8Array(digest)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function getIssuer(requestUrl: string): string {
  return new URL(requestUrl).origin;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isAllowedRedirectUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    if (
      u.protocol === 'http:' &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function setOAuthCors(c: Context) {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  c.header('Cache-Control', 'no-store');
}

async function parseBodyParams(c: Context): Promise<Record<string, string>> {
  const ct = (c.req.header('Content-Type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const json = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  }
  const text = await c.req.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

async function resolveClient(
  db: D1Database,
  clientId: string,
): Promise<{
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_secret_hash: string | null;
  token_endpoint_auth_method: string;
} | null> {
  const row = await db
    .prepare('SELECT * FROM oauth_clients WHERE client_id = ?')
    .bind(clientId)
    .first<OAuthClientRow>();

  if (row) {
    let uris: string[] = [];
    try {
      const parsed = JSON.parse(row.redirect_uris);
      if (Array.isArray(parsed)) uris = parsed.filter((u): u is string => typeof u === 'string');
    } catch {
      uris = [];
    }
    return {
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_uris: uris,
      client_secret_hash: row.client_secret_hash,
      token_endpoint_auth_method: row.token_endpoint_auth_method,
    };
  }

  // Optional Client ID Metadata Document (CIMD) support per MCP OAuth 2.1 spec
  if (clientId.startsWith('https://')) {
    try {
      const parsedUrl = new URL(clientId);
      if (!parsedUrl.pathname || parsedUrl.pathname === '/') return null;
      const res = await fetch(clientId, { headers: { Accept: 'application/json' } });
      if (!res.ok) return null;
      const meta = (await res.json()) as {
        client_id?: string;
        client_name?: string;
        redirect_uris?: unknown;
      };
      if (meta.client_id !== clientId || !Array.isArray(meta.redirect_uris)) return null;
      const uris = meta.redirect_uris.filter(
        (u): u is string => typeof u === 'string' && isAllowedRedirectUri(u),
      );
      if (uris.length === 0) return null;
      return {
        client_id: clientId,
        client_name: typeof meta.client_name === 'string' ? meta.client_name.slice(0, 120) : parsedUrl.hostname,
        redirect_uris: uris,
        client_secret_hash: null,
        token_endpoint_auth_method: 'none',
      };
    } catch {
      return null;
    }
  }

  return null;
}

function renderConsentPage(opts: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  error?: string;
}): string {
  const errHtml = opts.error
    ? `<div class="error" role="alert">${escapeHtml(opts.error)}</div>`
    : '';
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Hubungkan Personal Notes (MyNotes)</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1rem; background: #0f172a; color: #f8fafc; }
    @media (prefers-color-scheme: light) {
      body { background: #f8fafc; color: #0f172a; }
      .card { background: #ffffff !important; border-color: #e2e8f0 !important; }
      input { background: #ffffff !important; color: #0f172a !important; border-color: #cbd5e1 !important; }
      .muted { color: #475569 !important; }
      .btn-secondary { background: #f1f5f9 !important; color: #0f172a !important; border-color: #cbd5e1 !important; }
    }
    .card { width: 100%; max-width: 420px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 1.5rem; box-shadow: 0 20px 50px rgba(0,0,0,0.28); }
    .badge { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: 10px; background: #0f766e; color: #fff; font-weight: 700; font-size: 16px; margin-bottom: 0.75rem; }
    h1 { margin: 0 0 0.4rem; font-size: 1.15rem; font-weight: 700; }
    p { margin: 0 0 1rem; font-size: 0.875rem; line-height: 1.5; }
    .muted { color: #94a3b8; font-size: 0.8rem; }
    .scope-box { border: 1px solid rgba(15,118,110,0.35); background: rgba(15,118,110,0.1); border-radius: 10px; padding: 0.75rem; margin-bottom: 1rem; font-size: 0.8rem; }
    label { display: block; font-size: 0.8rem; font-weight: 600; margin-bottom: 0.35rem; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem; border-radius: 10px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.9rem; margin-bottom: 1rem; }
    input[type="password"]:focus { outline: 2px solid #0f766e; border-color: #0f766e; }
    .error { background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.45); color: #ef4444; padding: 0.6rem 0.75rem; border-radius: 10px; font-size: 0.8rem; margin-bottom: 1rem; }
    .actions { display: flex; gap: 0.5rem; }
    button { flex: 1; padding: 0.65rem 0.9rem; border-radius: 10px; font-size: 0.85rem; font-weight: 600; cursor: pointer; border: 1px solid transparent; }
    .btn-primary { background: #0f766e; color: #ffffff; }
    .btn-primary:hover { background: #0d9488; }
    .btn-secondary { background: #334155; color: #f8fafc; border-color: #475569; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">M</div>
    <h1>Izinkan Akses ke Personal Notes</h1>
    <p class="muted">
      Aplikasi <strong>${escapeHtml(opts.clientName)}</strong> meminta izin untuk membaca, mencari, membuat, mengedit, dan mengatur catatan serta folder Anda di <strong>MyNotes</strong>.
    </p>
    <div class="scope-box">
      <strong>Izin yang diminta:</strong> <code>${escapeHtml(opts.scope || DEFAULT_SCOPE)}</code>
    </div>
    ${errHtml}
    <form method="POST" action="/oauth/authorize" autocomplete="off">
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}" />
      <input type="hidden" name="scope" value="${escapeHtml(opts.scope || DEFAULT_SCOPE)}" />
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(opts.codeChallengeMethod)}" />
      <label for="passcode">Kunci Pemilik (<code>MCP_API_KEY</code>)</label>
      <input id="passcode" name="passcode" type="password" placeholder="mynotes_mcp_..." required autofocus />
      <div class="actions">
        <button type="submit" name="decision" value="deny" formnovalidate class="btn-secondary">Tolak</button>
        <button type="submit" name="decision" value="allow" class="btn-primary">Setujui &amp; Hubungkan</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

export function handleProtectedResourceMetadata(c: Context) {
  setOAuthCors(c);
  if (c.req.method === 'OPTIONS') return c.body(null, 204);
  const issuer = getIssuer(c.req.url);
  return c.json({
    resource: `${issuer}/mcp`,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: ['notes:read', 'notes:write'],
    resource_documentation: issuer,
  });
}

export function handleAuthServerMetadata(c: Context) {
  setOAuthCors(c);
  if (c.req.method === 'OPTIONS') return c.body(null, 204);
  const issuer = getIssuer(c.req.url);
  return c.json({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['notes:read', 'notes:write'],
  });
}

export async function handleOAuthRegister(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  setOAuthCors(c);
  if (c.req.method === 'OPTIONS') return c.body(null, 204);

  let body: {
    client_name?: string;
    redirect_uris?: unknown;
    token_endpoint_auth_method?: string;
    grant_types?: unknown;
    response_types?: unknown;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_client_metadata', error_description: 'Invalid JSON body' }, 400);
  }

  if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
    return c.json(
      { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array' },
      400,
    );
  }

  const validUris = body.redirect_uris.filter(
    (u): u is string => typeof u === 'string' && isAllowedRedirectUri(u),
  );
  if (validUris.length !== body.redirect_uris.length) {
    return c.json(
      {
        error: 'invalid_redirect_uri',
        error_description: 'All redirect_uris must use https:// (or http://localhost for local dev)',
      },
      400,
    );
  }

  const authMethod =
    body.token_endpoint_auth_method === 'client_secret_basic' ||
    body.token_endpoint_auth_method === 'client_secret_post'
      ? body.token_endpoint_auth_method
      : 'none';

  const clientId = `mynotes_cli_${randomBase64Url(16)}`;
  const clientSecret = authMethod === 'none' ? undefined : `mynotes_sec_${randomBase64Url(24)}`;
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null;
  const clientName =
    typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : 'MCP Client';
  const now = Date.now();

  await c.env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(clientId, clientSecretHash, clientName, JSON.stringify(validUris), authMethod, now)
    .run();

  return c.json(
    {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_id_issued_at: Math.floor(now / 1000),
      client_secret_expires_at: 0,
      client_name: clientName,
      redirect_uris: validUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      scope: DEFAULT_SCOPE,
    },
    201,
  );
}

export async function handleOAuthAuthorizeGet(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  c.header('Cache-Control', 'no-store');
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'");

  const clientId = (c.req.query('client_id') || '').trim();
  const redirectUri = (c.req.query('redirect_uri') || '').trim();
  const responseType = (c.req.query('response_type') || '').trim();
  const scope = (c.req.query('scope') || DEFAULT_SCOPE).trim();
  const state = c.req.query('state') || '';
  const codeChallenge = (c.req.query('code_challenge') || '').trim();
  const codeChallengeMethod = (c.req.query('code_challenge_method') || 'S256').trim();

  if (!clientId || !redirectUri) {
    return c.text('Missing client_id or redirect_uri', 400);
  }

  const client = await resolveClient(c.env.DB, clientId);
  if (!client || !client.redirect_uris.includes(redirectUri)) {
    return c.text('Unknown client_id or unauthorized redirect_uri', 400);
  }

  if (responseType !== 'code') {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'unsupported_response_type');
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'invalid_request');
    errUrl.searchParams.set('error_description', 'PKCE code_challenge with S256 is required');
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  return c.html(
    renderConsentPage({
      clientName: client.client_name,
      clientId,
      redirectUri,
      scope,
      state,
      codeChallenge,
      codeChallengeMethod,
    }),
  );
}

export async function handleOAuthAuthorizePost(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  c.header('Cache-Control', 'no-store');
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'");

  const form = await parseBodyParams(c);
  const clientId = (form.client_id || '').trim();
  const redirectUri = (form.redirect_uri || '').trim();
  const scope = (form.scope || DEFAULT_SCOPE).trim();
  const state = form.state || '';
  const codeChallenge = (form.code_challenge || '').trim();
  const codeChallengeMethod = (form.code_challenge_method || 'S256').trim();
  const decision = (form.decision || 'deny').trim();
  const passcode = (form.passcode || '').trim();

  if (!clientId || !redirectUri) {
    return c.text('Missing client_id or redirect_uri', 400);
  }

  const client = await resolveClient(c.env.DB, clientId);
  if (!client || !client.redirect_uris.includes(redirectUri)) {
    return c.text('Unknown client_id or unauthorized redirect_uri', 400);
  }

  if (decision !== 'allow') {
    const denyUrl = new URL(redirectUri);
    denyUrl.searchParams.set('error', 'access_denied');
    if (state) denyUrl.searchParams.set('state', state);
    return c.redirect(denyUrl.toString(), 302);
  }

  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'invalid_request');
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  const expectedKey = c.env.MCP_API_KEY?.trim();
  if (!expectedKey) {
    return c.text('Server missing MCP_API_KEY configuration', 503);
  }

  const validPasscode = await timingSafeTokenEqual(passcode, expectedKey);
  if (!validPasscode) {
    return c.html(
      renderConsentPage({
        clientName: client.client_name,
        clientId,
        redirectUri,
        scope,
        state,
        codeChallenge,
        codeChallengeMethod,
        error: 'Kunci pemilik (MCP_API_KEY) tidak cocok. Silakan coba lagi.',
      }),
      401,
    );
  }

  // Opportunistically purge expired codes
  const now = Date.now();
  const code = `mynotes_code_${randomBase64Url(24)}`;
  const codeHash = await sha256Hex(code);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(now),
    c.env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(codeHash, clientId, redirectUri, scope, codeChallenge, codeChallengeMethod, now + CODE_TTL_MS, now),
  ]);

  const okUrl = new URL(redirectUri);
  okUrl.searchParams.set('code', code);
  if (state) okUrl.searchParams.set('state', state);
  okUrl.searchParams.set('iss', getIssuer(c.req.url));
  return c.redirect(okUrl.toString(), 302);
}

function extractClientAuth(
  c: Context,
  body: Record<string, string>,
): { clientId: string; clientSecret: string | null } {
  const auth = c.req.header('Authorization') || '';
  if (auth.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = atob(auth.slice(6).trim());
      const colonIdx = decoded.indexOf(':');
      if (colonIdx >= 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, colonIdx)),
          clientSecret: decodeURIComponent(decoded.slice(colonIdx + 1)),
        };
      }
    } catch {
      // Fall through to body credentials
    }
  }
  return {
    clientId: (body.client_id || '').trim(),
    clientSecret: body.client_secret ? body.client_secret : null,
  };
}

export async function handleOAuthToken(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  setOAuthCors(c);
  if (c.req.method === 'OPTIONS') return c.body(null, 204);

  const body = await parseBodyParams(c);
  const grantType = (body.grant_type || '').trim();
  const { clientId, clientSecret } = extractClientAuth(c, body);
  const now = Date.now();

  if (grantType === 'authorization_code') {
    const code = (body.code || '').trim();
    const redirectUri = (body.redirect_uri || '').trim();
    const codeVerifier = (body.code_verifier || '').trim();
    if (!code || !redirectUri || !codeVerifier) {
      return c.json(
        { error: 'invalid_request', error_description: 'Missing code, redirect_uri, or code_verifier' },
        400,
      );
    }

    const codeHash = await sha256Hex(code);
    const codeRow = await c.env.DB.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?')
      .bind(codeHash)
      .first<OAuthCodeRow>();

    if (!codeRow || codeRow.expires_at <= now) {
      return c.json({ error: 'invalid_grant', error_description: 'Authorization code expired or invalid' }, 400);
    }

    // Consume code immediately (single-use)
    await c.env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').bind(codeHash).run();

    const effectiveClientId = clientId || codeRow.client_id;
    if (effectiveClientId !== codeRow.client_id || redirectUri !== codeRow.redirect_uri) {
      return c.json({ error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch' }, 400);
    }

    const client = await resolveClient(c.env.DB, effectiveClientId);
    if (client?.client_secret_hash) {
      if (!clientSecret) {
        return c.json({ error: 'invalid_client', error_description: 'Client secret required' }, 401);
      }
      const providedHash = await sha256Hex(clientSecret);
      if (!(await timingSafeTokenEqual(providedHash, client.client_secret_hash))) {
        return c.json({ error: 'invalid_client', error_description: 'Invalid client secret' }, 401);
      }
    }

    // Verify PKCE S256
    const computedChallenge = await sha256Base64Url(codeVerifier);
    if (!(await timingSafeTokenEqual(computedChallenge, codeRow.code_challenge))) {
      return c.json({ error: 'invalid_grant', error_description: 'Invalid PKCE code_verifier' }, 400);
    }

    const accessToken = `mynotes_at_${randomBase64Url(32)}`;
    const refreshToken = `mynotes_rt_${randomBase64Url(32)}`;
    const [accessHash, refreshHash] = await Promise.all([
      sha256Hex(accessToken),
      sha256Hex(refreshToken),
    ]);

    await c.env.DB.prepare(
      `INSERT INTO oauth_tokens (id, client_id, access_token_hash, refresh_token_hash, scope, access_expires_at, refresh_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        effectiveClientId,
        accessHash,
        refreshHash,
        codeRow.scope,
        now + ACCESS_TOKEN_TTL_SEC * 1000,
        now + REFRESH_TOKEN_TTL_SEC * 1000,
        now,
      )
      .run();

    return c.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: codeRow.scope,
    });
  }

  if (grantType === 'refresh_token') {
    const refreshToken = (body.refresh_token || '').trim();
    if (!refreshToken) {
      return c.json({ error: 'invalid_request', error_description: 'Missing refresh_token' }, 400);
    }

    const refreshHash = await sha256Hex(refreshToken);
    const tokenRow = await c.env.DB.prepare('SELECT * FROM oauth_tokens WHERE refresh_token_hash = ?')
      .bind(refreshHash)
      .first<OAuthTokenRow>();

    if (!tokenRow || tokenRow.refresh_expires_at <= now) {
      return c.json({ error: 'invalid_grant', error_description: 'Refresh token expired or revoked' }, 400);
    }

    if (clientId && clientId !== tokenRow.client_id) {
      return c.json({ error: 'invalid_grant', error_description: 'Client mismatch' }, 400);
    }

    const client = await resolveClient(c.env.DB, tokenRow.client_id);
    if (client?.client_secret_hash) {
      if (!clientSecret) {
        return c.json({ error: 'invalid_client', error_description: 'Client secret required' }, 401);
      }
      const providedHash = await sha256Hex(clientSecret);
      if (!(await timingSafeTokenEqual(providedHash, client.client_secret_hash))) {
        return c.json({ error: 'invalid_client', error_description: 'Invalid client secret' }, 401);
      }
    }

    const newAccess = `mynotes_at_${randomBase64Url(32)}`;
    const newRefresh = `mynotes_rt_${randomBase64Url(32)}`;
    const [newAccessHash, newRefreshHash] = await Promise.all([
      sha256Hex(newAccess),
      sha256Hex(newRefresh),
    ]);

    await c.env.DB.prepare(
      `UPDATE oauth_tokens
       SET access_token_hash = ?, refresh_token_hash = ?, access_expires_at = ?, refresh_expires_at = ?
       WHERE id = ?`,
    )
      .bind(
        newAccessHash,
        newRefreshHash,
        now + ACCESS_TOKEN_TTL_SEC * 1000,
        now + REFRESH_TOKEN_TTL_SEC * 1000,
        tokenRow.id,
      )
      .run();

    return c.json({
      access_token: newAccess,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: newRefresh,
      scope: tokenRow.scope,
    });
  }

  return c.json({ error: 'unsupported_grant_type' }, 400);
}

export async function handleOAuthRevoke(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  setOAuthCors(c);
  if (c.req.method === 'OPTIONS') return c.body(null, 204);

  const body = await parseBodyParams(c);
  const token = (body.token || '').trim();
  if (token) {
    const hash = await sha256Hex(token);
    await c.env.DB.prepare(
      'DELETE FROM oauth_tokens WHERE access_token_hash = ? OR refresh_token_hash = ?',
    )
      .bind(hash, hash)
      .run();
  }
  return c.body(null, 200);
}
