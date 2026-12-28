import type { Context, Next } from 'hono';
import { verifyCloudflareAccessJwt } from '../middleware/auth';
import type { AuthVariables, Env } from '../types';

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

function extractAccessJwt(request: Request): string | null {
  const headerToken = request.headers.get('Cf-Access-Jwt-Assertion');
  if (headerToken && headerToken.trim().length > 0) {
    return headerToken.trim();
  }
  const cookieHeader = request.headers.get('Cookie');
  if (cookieHeader) {
    for (const cookie of cookieHeader.split(';')) {
      const [rawName, ...rest] = cookie.trim().split('=');
      if (rawName === 'CF_Authorization') {
        const value = rest.join('=').trim();
        if (value) return value;
      }
    }
  }
  return null;
}

/**
 * Authenticates requests to `/mcp` using either:
 * 1. `Authorization: Bearer <MCP_API_KEY>` (or `X-API-Key`) verified in constant time, OR
 * 2. A valid Cloudflare Access JWT for `OWNER_EMAIL` (fallback for authenticated browser/Access clients).
 * Fails closed if neither is valid.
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

  if (env.DEV_BYPASS_AUTH === 'true') {
    c.set('userEmail', env.OWNER_EMAIL || 'local@dev.mynotes');
    await next();
    return;
  }

  const providedToken = extractBearerToken(c.req.raw);
  const expectedKey = env.MCP_API_KEY?.trim();

  if (providedToken && expectedKey) {
    const ok = await timingSafeTokenEqual(providedToken, expectedKey);
    if (ok) {
      c.set('userEmail', env.OWNER_EMAIL || 'mcp-owner');
      await next();
      return;
    }
    c.header('WWW-Authenticate', 'Bearer realm="MyNotes MCP", error="invalid_token"');
    return c.json(
      {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid MCP Bearer token' },
        id: null,
      },
      401,
    );
  }

  // Fallback: valid Cloudflare Access JWT if present
  const accessJwt = extractAccessJwt(c.req.raw);
  if (accessJwt && env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD && env.OWNER_EMAIL) {
    const result = await verifyCloudflareAccessJwt({
      token: accessJwt,
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
      expectedAud: env.CF_ACCESS_AUD,
      expectedEmail: env.OWNER_EMAIL,
    });
    if (result.valid) {
      c.set('userEmail', result.email!);
      await next();
      return;
    }
  }

  if (!expectedKey) {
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

  c.header('WWW-Authenticate', 'Bearer realm="MyNotes MCP"');
  return c.json(
    {
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Unauthorized: provide Authorization: Bearer <MCP_API_KEY>',
      },
      id: null,
    },
    401,
  );
}
