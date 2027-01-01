import type { Context } from 'hono';
import {
  extractAccessJwtFromRequest,
  verifyCloudflareAccessJwt,
} from '../middleware/auth';
import type { AuthVariables, Env } from '../types';
import { ALLOWED_MCP_SCOPES, parseMcpScopes, timingSafeTokenEqual } from './auth';

const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ACCESS_TOKEN_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const REFRESH_TOKEN_TTL_SEC = 365 * 24 * 60 * 60; // 1 year
const DEFAULT_SCOPE = 'notes:read notes:write';

const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LEN = 2048;
const MAX_CLIENT_NAME_LEN = 256;
const MAX_DCR_BODY_BYTES = 16 * 1024;
const MAX_CIMD_BODY_BYTES = 32 * 1024;
const CIMD_TIMEOUT_MS = 3000;

const PKCE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

const PASSCODE_FAIL_LIMIT = 5;
const PASSCODE_FAIL_WINDOW_MS = 5 * 60 * 1000;
const PASSCODE_FAIL_DELAY_MS = 150;
const AUTHORIZE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:*; frame-ancestors 'none'";

interface FailRecord {
  count: number;
  windowStart: number;
}
const passcodeFailures = new Map<string, FailRecord>();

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

interface ResolvedClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_secret_hash: string | null;
  token_endpoint_auth_method: string;
}

interface ClientAuthInfo {
  clientId: string;
  clientSecret: string | null;
  method: 'basic' | 'post' | 'none';
  malformedBasic?: boolean;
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

function normalizeRequestedScope(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_SCOPE;
  }
  const scopes = parseMcpScopes(raw);
  if (scopes.length === 0) {
    return null;
  }
  return scopes.join(' ');
}

function isAllowedRedirectUri(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_REDIRECT_URI_LEN) return false;
  try {
    const u = new URL(raw);
    // Disallow fragments and embedded userinfo in redirect URIs (RFC 6749 §3.1.2 / OAuth 2.1)
    if (u.hash || u.username || u.password) return false;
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

function isPrivateOrReservedIpv4(a: number, b: number, c: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/**
 * SSRF guard for Client ID Metadata Document (CIMD) fetches.
 * Blocks loopback, private, link-local, metadata, multicast, and internal hostnames.
 */
export function isBlockedCimdHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return true;
  }

  // Raw decimal/hex/octal single-label IP representations
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }

  // Dotted-quad IPv4
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return isPrivateOrReservedIpv4(a, b, c);
  }

  // IPv6 checks
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || host === '::0') return true;
    // Unspecified / loopback expanded forms
    if (/^(0+:){7}0*1?$/.test(host)) return true;
    // IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1)
    const mappedDotted = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mappedDotted) {
      return isPrivateOrReservedIpv4(
        Number(mappedDotted[1]),
        Number(mappedDotted[2]),
        Number(mappedDotted[3]),
      );
    }
    // IPv4-mapped IPv6 in hex form (::ffff:7f00:1)
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateOrReservedIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
    }
    // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
    if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return true;
    if (/^fe[89ab][0-9a-f]?:/.test(host)) return true;
    if (/^ff[0-9a-f]{0,2}:/.test(host)) return true;
  }

  return false;
}

async function readResponseTextWithLimit(
  res: Request | Response,
  maxBytes: number,
): Promise<string | null> {
  const contentLength = res.headers.get('Content-Length');
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }

  if (!res.body) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) return null;
    return new TextDecoder().decode(buf);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function getRateLimitKey(c: Context): string {
  return c.req.header('CF-Connecting-IP')?.trim() || 'global';
}

function isPasscodeRateLimited(key: string, now: number): boolean {
  const rec = passcodeFailures.get(key);
  if (!rec) return false;
  if (now - rec.windowStart > PASSCODE_FAIL_WINDOW_MS) {
    passcodeFailures.delete(key);
    return false;
  }
  return rec.count >= PASSCODE_FAIL_LIMIT;
}

function recordPasscodeFailure(key: string, now: number): void {
  if (passcodeFailures.size > 100) {
    for (const [k, v] of passcodeFailures.entries()) {
      if (now - v.windowStart > PASSCODE_FAIL_WINDOW_MS) passcodeFailures.delete(k);
    }
  }
  const rec = passcodeFailures.get(key);
  if (!rec || now - rec.windowStart > PASSCODE_FAIL_WINDOW_MS) {
    passcodeFailures.set(key, { count: 1, windowStart: now });
  } else {
    rec.count += 1;
  }
}

function clearPasscodeFailures(key: string): void {
  passcodeFailures.delete(key);
}

export function clearPasscodeRateLimitForTests(): void {
  passcodeFailures.clear();
}

function setOAuthCors(c: Context) {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  c.header('Cache-Control', 'no-store');
}

function isSameOriginBrowserRequest(request: Request): boolean {
  const requestOrigin = new URL(request.url).origin;
  const originHeader = request.headers.get('Origin')?.trim() || null;
  const secFetchSite = request.headers.get('Sec-Fetch-Site')?.trim().toLowerCase() || null;
  if (originHeader !== null) {
    return originHeader === requestOrigin;
  }
  return secFetchSite === 'same-origin';
}

async function checkAccessOwnerAuth(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
): Promise<{ valid: boolean; source: 'header' | 'cookie' | null }> {
  const env = c.env;
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD || !env.OWNER_EMAIL) {
    return { valid: false, source: null };
  }
  const extracted = extractAccessJwtFromRequest(c.req.raw);
  if (!extracted) return { valid: false, source: null };
  const res = await verifyCloudflareAccessJwt({
    token: extracted.token,
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    expectedAud: env.CF_ACCESS_AUD,
    expectedEmail: env.OWNER_EMAIL,
  });
  return res.valid ? { valid: true, source: extracted.source } : { valid: false, source: null };
}

async function parseBodyParams(c: Context): Promise<Record<string, string>> {
  const ct = (c.req.header('Content-Type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const json = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!json || typeof json !== 'object' || Array.isArray(json)) return {};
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
  workerOrigin?: string,
): Promise<ResolvedClient | null> {
  const row = await db
    .prepare('SELECT * FROM oauth_clients WHERE client_id = ?')
    .bind(clientId)
    .first<OAuthClientRow>();

  if (row) {
    let uris: string[] = [];
    try {
      const parsed = JSON.parse(row.redirect_uris);
      if (Array.isArray(parsed)) {
        uris = parsed.filter((u): u is string => typeof u === 'string' && isAllowedRedirectUri(u));
      }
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
      if (parsedUrl.protocol !== 'https:') return null;
      if (parsedUrl.username || parsedUrl.password || parsedUrl.hash) return null;
      if (!parsedUrl.pathname || parsedUrl.pathname === '/') return null;
      if (workerOrigin && parsedUrl.origin === workerOrigin) return null;
      if (isBlockedCimdHost(parsedUrl.hostname)) return null;

      const res = await fetch(clientId, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }

      const rawText = await readResponseTextWithLimit(res, MAX_CIMD_BODY_BYTES);
      if (rawText === null) return null;

      const meta = JSON.parse(rawText) as {
        client_id?: string;
        client_name?: string;
        redirect_uris?: unknown;
      };
      if (meta.client_id !== clientId || !Array.isArray(meta.redirect_uris)) return null;
      if (meta.redirect_uris.length === 0 || meta.redirect_uris.length > MAX_REDIRECT_URIS) {
        return null;
      }
      const uris = meta.redirect_uris.filter(
        (u): u is string => typeof u === 'string' && isAllowedRedirectUri(u),
      );
      if (uris.length === 0 || uris.length !== meta.redirect_uris.length) return null;

      return {
        client_id: clientId,
        client_name:
          typeof meta.client_name === 'string' && meta.client_name.trim()
            ? meta.client_name.trim().slice(0, 120)
            : parsedUrl.hostname,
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
  authenticatedViaAccess?: boolean;
  error?: string;
}): string {
  const errHtml = opts.error
    ? `<div class="error" role="alert">${escapeHtml(opts.error)}</div>`
    : '';
  let redirectOrigin = opts.redirectUri;
  try {
    redirectOrigin = new URL(opts.redirectUri).origin;
  } catch {
    // keep raw escaped string
  }

  const authSection = opts.authenticatedViaAccess
    ? `<div class="scope-box"><strong>Sesi terverifikasi:</strong> Anda sudah masuk sebagai pemilik melalui Cloudflare Access.</div>`
    : `<label for="passcode">Kunci Pemilik (<code>MCP_API_KEY</code>)</label>
      <input id="passcode" name="passcode" type="password" placeholder="mynotes_mcp_..." required autofocus />`;

  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Hubungkan Osmium</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1rem; background: #0f172a; color: #f8fafc; }
    @media (prefers-color-scheme: light) {
      body { background: #f8fafc; color: #0f172a; }
      .card { background: #ffffff !important; border-color: #e2e8f0 !important; }
      input { background: #ffffff !important; color: #0f172a !important; border-color: #cbd5e1 !important; }
      .muted { color: #475569 !important; }
      .meta-box { background: #f8fafc !important; border-color: #e2e8f0 !important; }
      .btn-secondary { background: #f1f5f9 !important; color: #0f172a !important; border-color: #cbd5e1 !important; }
    }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 1.5rem; box-shadow: 0 20px 50px rgba(0,0,0,0.28); }
    .badge { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; border-radius: 11px; border: 1px solid rgba(125,211,252,0.4); background: linear-gradient(135deg, #334155, #1e293b, #0f172a); color: #f8fafc; font-weight: 700; font-size: 18px; margin-bottom: 0.75rem; padding-top: 6px; box-sizing: border-box; }
    .badge .num { position: absolute; top: 4px; left: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9px; font-weight: 600; color: rgba(186,230,253,0.85); line-height: 1; }
    h1 { margin: 0 0 0.4rem; font-size: 1.15rem; font-weight: 700; }
    p { margin: 0 0 1rem; font-size: 0.875rem; line-height: 1.5; }
    .muted { color: #94a3b8; font-size: 0.8rem; }
    .scope-box { border: 1px solid rgba(15,118,110,0.35); background: rgba(15,118,110,0.1); border-radius: 10px; padding: 0.75rem; margin-bottom: 0.75rem; font-size: 0.8rem; }
    .meta-box { border: 1px solid #334155; background: rgba(15,23,42,0.55); border-radius: 10px; padding: 0.75rem; margin-bottom: 1rem; font-size: 0.76rem; word-break: break-all; }
    .meta-row { margin-bottom: 0.35rem; }
    .meta-row:last-child { margin-bottom: 0; }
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
    <div class="badge"><span class="num">76</span>Os</div>
    <h1>Izinkan Akses ke Osmium</h1>
    <p class="muted">
      Aplikasi <strong>${escapeHtml(opts.clientName)}</strong> meminta izin untuk mengakses catatan Anda di <strong>Osmium</strong>.
    </p>
    <div class="scope-box">
      <strong>Izin yang diminta:</strong> <code>${escapeHtml(opts.scope || DEFAULT_SCOPE)}</code>
    </div>
    <div class="meta-box">
      <div class="meta-row"><strong>Client ID:</strong> <code>${escapeHtml(opts.clientId)}</code></div>
      <div class="meta-row"><strong>Redirect Origin:</strong> <code>${escapeHtml(redirectOrigin)}</code></div>
      <div class="meta-row"><strong>Redirect URI:</strong> <code>${escapeHtml(opts.redirectUri)}</code></div>
    </div>
    ${errHtml}
    <form method="POST" action="/oauth/authorize" autocomplete="off">
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}" />
      <input type="hidden" name="scope" value="${escapeHtml(opts.scope || DEFAULT_SCOPE)}" />
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(opts.codeChallengeMethod)}" />
      ${authSection}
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
    scopes_supported: [...ALLOWED_MCP_SCOPES],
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
    scopes_supported: [...ALLOWED_MCP_SCOPES],
  });
}

export async function handleOAuthRegister(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  setOAuthCors(c);
  if (c.req.method === 'OPTIONS') return c.body(null, 204);

  const rawText = await readResponseTextWithLimit(c.req.raw, MAX_DCR_BODY_BYTES);
  if (rawText === null) {
    return c.json(
      { error: 'invalid_client_metadata', error_description: 'Request body exceeds 16 KB limit' },
      413,
    );
  }

  let body: {
    client_name?: unknown;
    redirect_uris?: unknown;
    token_endpoint_auth_method?: unknown;
    grant_types?: unknown;
    response_types?: unknown;
  };
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    body = parsed;
  } catch {
    return c.json({ error: 'invalid_client_metadata', error_description: 'Invalid JSON body' }, 400);
  }

  if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
    return c.json(
      { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array' },
      400,
    );
  }

  if (body.redirect_uris.length > MAX_REDIRECT_URIS) {
    return c.json(
      {
        error: 'invalid_redirect_uri',
        error_description: `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed`,
      },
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
        error_description:
          'All redirect_uris must be <= 2048 chars, use https:// (or http://localhost/127.0.0.1/[::1]), and omit fragments or userinfo',
      },
      400,
    );
  }

  if (body.client_name !== undefined && typeof body.client_name !== 'string') {
    return c.json(
      { error: 'invalid_client_metadata', error_description: 'client_name must be a string' },
      400,
    );
  }
  if (typeof body.client_name === 'string' && body.client_name.length > MAX_CLIENT_NAME_LEN) {
    return c.json(
      {
        error: 'invalid_client_metadata',
        error_description: `client_name must be <= ${MAX_CLIENT_NAME_LEN} characters`,
      },
      400,
    );
  }

  const rawAuthMethod = body.token_endpoint_auth_method;
  if (
    rawAuthMethod !== undefined &&
    rawAuthMethod !== 'none' &&
    rawAuthMethod !== 'client_secret_basic' &&
    rawAuthMethod !== 'client_secret_post'
  ) {
    return c.json(
      {
        error: 'invalid_client_metadata',
        error_description: 'Unsupported token_endpoint_auth_method',
      },
      400,
    );
  }
  const authMethod =
    rawAuthMethod === 'client_secret_basic' || rawAuthMethod === 'client_secret_post'
      ? rawAuthMethod
      : 'none';

  const clientId = `mynotes_cli_${randomBase64Url(16)}`;
  const clientSecret = authMethod === 'none' ? undefined : `mynotes_sec_${randomBase64Url(24)}`;
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null;
  const cleanedName =
    typeof body.client_name === 'string'
      ? body.client_name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120)
      : '';
  const clientName = cleanedName || 'MCP Client';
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
  c.header('Content-Security-Policy', AUTHORIZE_CSP);

  const clientId = (c.req.query('client_id') || '').trim();
  const redirectUri = (c.req.query('redirect_uri') || '').trim();
  const responseType = (c.req.query('response_type') || '').trim();
  const rawScope = c.req.query('scope');
  const state = c.req.query('state') || '';
  const codeChallenge = (c.req.query('code_challenge') || '').trim();
  const codeChallengeMethod = (c.req.query('code_challenge_method') || 'S256').trim();

  if (!clientId || !redirectUri) {
    return c.text('Missing client_id or redirect_uri', 400);
  }

  const client = await resolveClient(c.env.DB, clientId, getIssuer(c.req.url));
  if (!client || !client.redirect_uris.includes(redirectUri)) {
    return c.text('Unknown client_id or unauthorized redirect_uri', 400);
  }

  if (responseType !== 'code') {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'unsupported_response_type');
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  const scope = normalizeRequestedScope(rawScope);
  if (!scope) {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'invalid_scope');
    errUrl.searchParams.set('error_description', 'Requested scope is not supported');
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  if (!PKCE_PATTERN.test(codeChallenge) || codeChallengeMethod !== 'S256') {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'invalid_request');
    errUrl.searchParams.set(
      'error_description',
      'Valid RFC 7636 PKCE code_challenge with S256 is required',
    );
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  const accessAuth = await checkAccessOwnerAuth(c);

  return c.html(
    renderConsentPage({
      clientName: client.client_name,
      clientId,
      redirectUri,
      scope,
      state,
      codeChallenge,
      codeChallengeMethod,
      authenticatedViaAccess: accessAuth.valid,
    }),
  );
}

export async function handleOAuthAuthorizePost(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  c.header('Cache-Control', 'no-store');
  c.header('Content-Security-Policy', AUTHORIZE_CSP);

  const form = await parseBodyParams(c);
  const clientId = (form.client_id || '').trim();
  const redirectUri = (form.redirect_uri || '').trim();
  const rawScope = form.scope;
  const state = form.state || '';
  const codeChallenge = (form.code_challenge || '').trim();
  const codeChallengeMethod = (form.code_challenge_method || 'S256').trim();
  const decision = (form.decision || 'deny').trim();
  const passcode = (form.passcode || '').trim();

  if (!clientId || !redirectUri) {
    return c.text('Missing client_id or redirect_uri', 400);
  }

  const client = await resolveClient(c.env.DB, clientId, getIssuer(c.req.url));
  if (!client || !client.redirect_uris.includes(redirectUri)) {
    return c.text('Unknown client_id or unauthorized redirect_uri', 400);
  }

  if (decision !== 'allow') {
    const denyUrl = new URL(redirectUri);
    denyUrl.searchParams.set('error', 'access_denied');
    if (state) denyUrl.searchParams.set('state', state);
    return c.redirect(denyUrl.toString(), 302);
  }

  const scope = normalizeRequestedScope(rawScope);
  if (!scope) {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'invalid_scope');
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  if (!PKCE_PATTERN.test(codeChallenge) || codeChallengeMethod !== 'S256') {
    const errUrl = new URL(redirectUri);
    errUrl.searchParams.set('error', 'invalid_request');
    if (state) errUrl.searchParams.set('state', state);
    return c.redirect(errUrl.toString(), 302);
  }

  const now = Date.now();
  let ownerAuthorized = false;

  // Allow approval using an already-authenticated Cloudflare Access owner session.
  // Unconditionally enforce same-origin because Cloudflare Access injects Cf-Access-Jwt-Assertion
  // alongside CF_Authorization cookie on browser form submissions.
  const accessAuth = await checkAccessOwnerAuth(c);
  if (accessAuth.valid) {
    if (!isSameOriginBrowserRequest(c.req.raw)) {
      return c.text('Cross-origin consent approval rejected', 403);
    }
    ownerAuthorized = true;
  }

  if (!ownerAuthorized) {
    const expectedKey = c.env.MCP_API_KEY?.trim();
    if (!expectedKey) {
      return c.text('Server missing MCP_API_KEY configuration', 503);
    }

    const rateKey = getRateLimitKey(c);
    if (isPasscodeRateLimited(rateKey, now)) {
      c.header('Retry-After', String(Math.ceil(PASSCODE_FAIL_WINDOW_MS / 1000)));
      return c.html(
        renderConsentPage({
          clientName: client.client_name,
          clientId,
          redirectUri,
          scope,
          state,
          codeChallenge,
          codeChallengeMethod,
          error: 'Terlalu banyak percobaan gagal. Silakan tunggu beberapa menit lalu coba lagi.',
        }),
        429,
      );
    }

    const validPasscode = passcode.length > 0 && (await timingSafeTokenEqual(passcode, expectedKey));
    if (!validPasscode) {
      recordPasscodeFailure(rateKey, now);
      await new Promise((resolve) => setTimeout(resolve, PASSCODE_FAIL_DELAY_MS));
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
    clearPasscodeFailures(rateKey);
  }

  // Opportunistically purge expired codes and store the new single-use authorization code
  const code = `mynotes_code_${randomBase64Url(24)}`;
  const codeHash = await sha256Hex(code);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(now),
    c.env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      codeHash,
      clientId,
      redirectUri,
      scope,
      codeChallenge,
      codeChallengeMethod,
      now + CODE_TTL_MS,
      now,
    ),
  ]);

  const okUrl = new URL(redirectUri);
  okUrl.searchParams.set('code', code);
  if (state) okUrl.searchParams.set('state', state);
  okUrl.searchParams.set('iss', getIssuer(c.req.url));
  return c.redirect(okUrl.toString(), 302);
}

function extractClientAuth(c: Context, body: Record<string, string>): ClientAuthInfo {
  const auth = c.req.header('Authorization') || '';
  if (auth.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = atob(auth.slice(6).trim());
      const colonIdx = decoded.indexOf(':');
      if (colonIdx >= 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, colonIdx)),
          clientSecret: decodeURIComponent(decoded.slice(colonIdx + 1)),
          method: 'basic',
        };
      }
      return { clientId: '', clientSecret: null, method: 'basic', malformedBasic: true };
    } catch {
      return { clientId: '', clientSecret: null, method: 'basic', malformedBasic: true };
    }
  }
  const clientId = (body.client_id || '').trim();
  const hasSecret = typeof body.client_secret === 'string' && body.client_secret.length > 0;
  return {
    clientId,
    clientSecret: hasSecret ? body.client_secret : null,
    method: hasSecret ? 'post' : 'none',
  };
}

async function verifyClientAuthentication(
  client: ResolvedClient,
  auth: ClientAuthInfo,
): Promise<{ ok: boolean; description?: string }> {
  if (auth.malformedBasic) {
    return { ok: false, description: 'Malformed Basic Authorization header' };
  }

  const registered = client.token_endpoint_auth_method;
  if (registered === 'client_secret_basic' || registered === 'client_secret_post') {
    const expectedMethod = registered === 'client_secret_basic' ? 'basic' : 'post';
    if (auth.method !== expectedMethod) {
      return { ok: false, description: `Client must authenticate using ${registered}` };
    }
    if (!auth.clientSecret || !client.client_secret_hash) {
      return { ok: false, description: 'Client secret required' };
    }
    const providedHash = await sha256Hex(auth.clientSecret);
    if (!(await timingSafeTokenEqual(providedHash, client.client_secret_hash))) {
      return { ok: false, description: 'Invalid client secret' };
    }
    return { ok: true };
  }

  if (registered === 'none') {
    if (auth.method !== 'none' || auth.clientSecret !== null) {
      return { ok: false, description: 'Public client must not supply a client secret' };
    }
    return { ok: true };
  }

  return { ok: false, description: 'Unsupported client auth method' };
}

export async function handleOAuthToken(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
) {
  setOAuthCors(c);
  if (c.req.method === 'OPTIONS') return c.body(null, 204);

  const body = await parseBodyParams(c);
  const grantType = (body.grant_type || '').trim();
  const auth = extractClientAuth(c, body);
  const now = Date.now();
  const workerOrigin = getIssuer(c.req.url);

  if (grantType === 'authorization_code') {
    const code = (body.code || '').trim();
    const redirectUri = (body.redirect_uri || '').trim();
    const codeVerifier = (body.code_verifier || '').trim();
    if (!code || !redirectUri || !codeVerifier) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Missing code, redirect_uri, or code_verifier',
        },
        400,
      );
    }

    if (!PKCE_PATTERN.test(codeVerifier)) {
      return c.json(
        { error: 'invalid_request', error_description: 'Invalid PKCE code_verifier format' },
        400,
      );
    }

    // Consume authorization code atomically in a single statement (strictly single-use)
    const codeHash = await sha256Hex(code);
    const codeRow = await c.env.DB.prepare(
      'DELETE FROM oauth_codes WHERE code_hash = ? AND expires_at > ? RETURNING *',
    )
      .bind(codeHash, now)
      .first<OAuthCodeRow>();

    if (!codeRow) {
      return c.json(
        { error: 'invalid_grant', error_description: 'Authorization code expired or invalid' },
        400,
      );
    }

    if (!auth.clientId || auth.clientId !== codeRow.client_id || redirectUri !== codeRow.redirect_uri) {
      return c.json(
        { error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch' },
        400,
      );
    }

    const client = await resolveClient(c.env.DB, auth.clientId, workerOrigin);
    if (!client) {
      return c.json({ error: 'invalid_client', error_description: 'Unknown client' }, 401);
    }
    const clientCheck = await verifyClientAuthentication(client, auth);
    if (!clientCheck.ok) {
      return c.json(
        { error: 'invalid_client', error_description: clientCheck.description },
        401,
      );
    }

    // Verify PKCE S256
    const computedChallenge = await sha256Base64Url(codeVerifier);
    if (!(await timingSafeTokenEqual(computedChallenge, codeRow.code_challenge))) {
      return c.json(
        { error: 'invalid_grant', error_description: 'Invalid PKCE code_verifier' },
        400,
      );
    }

    const scope = normalizeRequestedScope(codeRow.scope);
    if (!scope) {
      return c.json({ error: 'invalid_grant', error_description: 'Invalid stored scope' }, 400);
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
        auth.clientId,
        accessHash,
        refreshHash,
        scope,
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
      scope,
    });
  }

  if (grantType === 'refresh_token') {
    const refreshToken = (body.refresh_token || '').trim();
    if (!refreshToken) {
      return c.json({ error: 'invalid_request', error_description: 'Missing refresh_token' }, 400);
    }

    const refreshHash = await sha256Hex(refreshToken);
    const tokenRow = await c.env.DB.prepare(
      'SELECT * FROM oauth_tokens WHERE refresh_token_hash = ?',
    )
      .bind(refreshHash)
      .first<OAuthTokenRow>();

    if (!tokenRow || tokenRow.refresh_expires_at <= now) {
      return c.json(
        { error: 'invalid_grant', error_description: 'Refresh token expired or revoked' },
        400,
      );
    }

    if (!auth.clientId || auth.clientId !== tokenRow.client_id) {
      return c.json({ error: 'invalid_grant', error_description: 'Client mismatch' }, 400);
    }

    const client = await resolveClient(c.env.DB, tokenRow.client_id, workerOrigin);
    if (!client) {
      return c.json({ error: 'invalid_client', error_description: 'Unknown client' }, 401);
    }
    const clientCheck = await verifyClientAuthentication(client, auth);
    if (!clientCheck.ok) {
      return c.json(
        { error: 'invalid_client', error_description: clientCheck.description },
        401,
      );
    }

    const newAccess = `mynotes_at_${randomBase64Url(32)}`;
    const newRefresh = `mynotes_rt_${randomBase64Url(32)}`;
    const [newAccessHash, newRefreshHash] = await Promise.all([
      sha256Hex(newAccess),
      sha256Hex(newRefresh),
    ]);

    // Atomic refresh token rotation (prevents concurrent replay races)
    const rotateRes = await c.env.DB.prepare(
      `UPDATE oauth_tokens
       SET access_token_hash = ?, refresh_token_hash = ?, access_expires_at = ?, refresh_expires_at = ?
       WHERE id = ? AND refresh_token_hash = ? AND refresh_expires_at > ?`,
    )
      .bind(
        newAccessHash,
        newRefreshHash,
        now + ACCESS_TOKEN_TTL_SEC * 1000,
        now + REFRESH_TOKEN_TTL_SEC * 1000,
        tokenRow.id,
        refreshHash,
        now,
      )
      .run();

    if ((rotateRes.meta?.changes ?? 0) !== 1) {
      return c.json(
        { error: 'invalid_grant', error_description: 'Refresh token already rotated or expired' },
        400,
      );
    }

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
  const auth = extractClientAuth(c, body);

  if (!auth.clientId) {
    return c.json(
      { error: 'invalid_client', error_description: 'Client authentication required' },
      401,
    );
  }

  const client = await resolveClient(c.env.DB, auth.clientId, getIssuer(c.req.url));
  if (!client) {
    return c.json({ error: 'invalid_client', error_description: 'Unknown client' }, 401);
  }
  const clientCheck = await verifyClientAuthentication(client, auth);
  if (!clientCheck.ok) {
    return c.json({ error: 'invalid_client', error_description: clientCheck.description }, 401);
  }

  const token = (body.token || '').trim();
  if (token) {
    const hash = await sha256Hex(token);
    await c.env.DB.prepare(
      'DELETE FROM oauth_tokens WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND client_id = ?',
    )
      .bind(hash, hash, auth.clientId)
      .run();
  }
  return c.body(null, 200);
}
