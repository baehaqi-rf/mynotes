import type { Context, Next } from 'hono';
import {
  extractAccessJwtFromRequest,
  isLocalDevBypassAllowed,
  requiresBrowserCsrfCheck,
  validateCsrfForCookieRequest,
  verifyCloudflareAccessJwt,
} from '../middleware/auth';
import type { AuthVariables, Env } from '../types';

export const ALLOWED_MCP_SCOPES = ['notes:read', 'notes:write'] as const;
const ALLOWED_MCP_SCOPE_SET = new Set<string>(ALLOWED_MCP_SCOPES);

export function parseMcpScopes(raw: string | null | undefined): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const seen = new Set<string>();
  for (const part of raw.trim().split(/\s+/)) {
    if (ALLOWED_MCP_SCOPE_SET.has(part)) {
      seen.add(part);
    }
  }
  return Array.from(seen);
}

/**
 * Constant-time token comparison using SHA-256 digests so token length and bytes
 * are never leaked via timing side-channels.
 */
export async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get('Authorization');
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  const apiKeyHeader = request.headers.get('X-API-Key');
  if (apiKeyHeader && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }
  return null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function buildWwwAuthenticate(requestUrl: string, error?: string): string {
  const origin = new URL(requestUrl).origin;
  const parts = [
    'realm="MyNotes MCP"',
    `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    'scope="notes:read notes:write"',
  ];
  if (error) parts.push(`error="${error}"`);
  return `Bearer ${parts.join(', ')}`;
}

function setMcpAuthCorsHeaders(c: Context) {
  const origin = c.req.header('Origin');
  if (origin) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
  } else {
    c.header('Access-Control-Allow-Origin', '*');
  }
  c.header('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
  c.header(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version',
  );
  c.header('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  c.header('Cache-Control', 'no-store');
}

/**
 * Authenticates requests to `/mcp` using either:
 * 1. `Authorization: Bearer <MCP_API_KEY>` (or `X-API-Key`) verified in constant time (full access),
 * 2. A valid, non-expired OAuth 2.1 access token stored hashed in D1 (`oauth_tokens`, scoped via `mcpScopes`), OR
 * 3. A valid Cloudflare Access JWT for `OWNER_EMAIL` (with CSRF check when cookie-authenticated).
 * Fails closed and advertises RFC 9728 `resource_metadata` for OAuth auto-discovery.
 */
export async function mcpAuthMiddleware(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
  next: Next,
) {
  // Allow CORS preflight cleanly for browser-based MCP inspectors
  if (c.req.method === 'OPTIONS') {
    await next();
    return;
  }

  const env = c.env;

  if (isLocalDevBypassAllowed(env, c.req.url)) {
    c.set('userEmail', env.OWNER_EMAIL || 'local@dev.mynotes');
    await next();
    return;
  }

  const providedToken = extractBearerToken(c.req.raw);
  const expectedKey = env.MCP_API_KEY?.trim();

  if (providedToken) {
    // 1. Static owner MCP_API_KEY (constant-time SHA-256 check) — full access (mcpScopes left undefined)
    if (expectedKey && (await timingSafeTokenEqual(providedToken, expectedKey))) {
      c.set('userEmail', env.OWNER_EMAIL || 'mcp-owner');
      await next();
      return;
    }

    // 2. OAuth 2.1 access token (for Gemini Connected Apps, Claude, etc.) — propagates allowed scopes
    if (providedToken.startsWith('mynotes_at_')) {
      try {
        const tokenHash = await sha256Hex(providedToken);
        const row = await env.DB.prepare(
          'SELECT id, access_expires_at, scope FROM oauth_tokens WHERE access_token_hash = ?',
        )
          .bind(tokenHash)
          .first<{ id: string; access_expires_at: number; scope?: string }>();
        if (row && row.access_expires_at > Date.now()) {
          const scopes = parseMcpScopes(row.scope);
          if (scopes.length > 0) {
            c.set('mcpScopes', scopes);
            c.set('userEmail', env.OWNER_EMAIL || 'mcp-oauth');
            await next();
            return;
          }
        }
      } catch {
        // Fall through to 401 if table not migrated or query fails
      }
    }

    setMcpAuthCorsHeaders(c);
    c.header('WWW-Authenticate', buildWwwAuthenticate(c.req.url, 'invalid_token'));
    return c.json(
      {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid or expired MCP Bearer token' },
        id: null,
      },
      401,
    );
  }

  // 3. Fallback: valid Cloudflare Access JWT if present (full access; CSRF-checked when via cookie)
  const extracted = extractAccessJwtFromRequest(c.req.raw);
  if (extracted && env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD && env.OWNER_EMAIL) {
    const result = await verifyCloudflareAccessJwt({
      token: extracted.token,
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
      expectedAud: env.CF_ACCESS_AUD,
      expectedEmail: env.OWNER_EMAIL,
    });
    if (result.valid) {
      if (requiresBrowserCsrfCheck(c.req.raw, extracted.source)) {
        const csrf = validateCsrfForCookieRequest(c.req.raw, c.req.path);
        if (!csrf.valid) {
          setMcpAuthCorsHeaders(c);
          return c.json(
            {
              jsonrpc: '2.0',
              error: { code: -32003, message: `Forbidden: ${csrf.reason}` },
              id: null,
            },
            403,
          );
        }
      }
      c.set('userEmail', result.email!);
      await next();
      return;
    }
  }

  if (!expectedKey) {
    setMcpAuthCorsHeaders(c);
    return c.json(
      {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'MCP server is not configured (missing MCP_API_KEY secret)',
        },
        id: null,
      },
      503,
    );
  }

  setMcpAuthCorsHeaders(c);
  c.header('WWW-Authenticate', buildWwwAuthenticate(c.req.url));
  return c.json(
    {
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Unauthorized: provide Authorization: Bearer <token> or authenticate via OAuth 2.1',
      },
      id: null,
    },
    401,
  );
}
