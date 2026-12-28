import type { Context, Next } from 'hono';
import type { AuthVariables, Env } from '../types';

export interface JwkKey extends JsonWebKey {
  kid?: string;
  alg?: string;
  kty?: string;
}

interface JwksResponse {
  keys: JwkKey[];
}

interface AccessJwtPayload {
  aud?: string | string[];
  email?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  iss?: string;
  sub?: string;
}

interface CachedJwks {
  keys: JwkKey[];
  fetchedAt: number;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes in-memory cache per Worker isolate
const jwksCache = new Map<string, CachedJwks>();

function base64UrlToUint8Array(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const bytes = base64UrlToUint8Array(segment);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as T;
}

async function fetchJwks(teamDomain: string, forceRefresh = false): Promise<JwkKey[]> {
  const normalizedDomain = teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const now = Date.now();
  const cached = jwksCache.get(normalizedDomain);

  if (!forceRefresh && cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cached.keys;
  }

  const certsUrl = `https://${normalizedDomain}/cdn-cgi/access/certs`;
  const res = await fetch(certsUrl, {
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch Cloudflare Access certs: HTTP ${res.status}`);
  }

  const data = (await res.json()) as JwksResponse;
  if (!Array.isArray(data.keys)) {
    throw new Error('Invalid JWKS payload from Cloudflare Access certs endpoint');
  }

  jwksCache.set(normalizedDomain, { keys: data.keys, fetchedAt: now });
  return data.keys;
}

async function importVerificationKey(jwk: JwkKey, alg: string): Promise<CryptoKey> {
  if (alg === 'RS256' || jwk.kty === 'RSA') {
    return crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  }
  if (alg === 'ES256' || jwk.kty === 'EC') {
    return crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
  }
  throw new Error(`Unsupported JWT algorithm: ${alg}`);
}

export interface VerifyAccessJwtOptions {
  token: string;
  teamDomain: string;
  expectedAud: string;
  expectedEmail: string;
  nowSeconds?: number;
  getJwks?: (teamDomain: string, forceRefresh?: boolean) => Promise<JwkKey[]>;
}

export interface VerifyAccessJwtResult {
  valid: boolean;
  email?: string;
  reason?: string;
}

export async function verifyCloudflareAccessJwt(
  options: VerifyAccessJwtOptions,
): Promise<VerifyAccessJwtResult> {
  const {
    token,
    teamDomain,
    expectedAud,
    expectedEmail,
    nowSeconds = Math.floor(Date.now() / 1000),
    getJwks = fetchJwks,
  } = options;

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'Malformed JWT' };
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  let header: { alg?: string; kid?: string };
  let payload: AccessJwtPayload;
  try {
    header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
    payload = decodeBase64UrlJson<AccessJwtPayload>(payloadB64);
  } catch {
    return { valid: false, reason: 'Invalid JWT encoding' };
  }

  const alg = header.alg;
  if (alg !== 'RS256' && alg !== 'ES256') {
    return { valid: false, reason: `Unsupported JWT alg: ${alg ?? 'missing'}` };
  }

  // 1. Validate expiration (exp) and not-before (nbf)
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
    return { valid: false, reason: 'JWT expired' };
  }
  if (typeof payload.nbf === 'number' && payload.nbf > nowSeconds + 60) {
    return { valid: false, reason: 'JWT not yet valid' };
  }

  // 2. Validate issuer (iss === https://<teamDomain>) when present
  const normalizedDomain = teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '').toLowerCase();
  if (typeof payload.iss === 'string' && payload.iss.trim().length > 0) {
    const normalizedIss = payload.iss.trim().replace(/\/+$/, '').toLowerCase();
    if (normalizedIss !== `https://${normalizedDomain}`) {
      return { valid: false, reason: 'JWT issuer mismatch' };
    }
  }

  // 3. Validate audience (aud === env.CF_ACCESS_AUD)
  if (!expectedAud) {
    return { valid: false, reason: 'Server missing CF_ACCESS_AUD configuration' };
  }
  const audiences = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === 'string'
      ? [payload.aud]
      : [];
  if (!audiences.includes(expectedAud)) {
    return { valid: false, reason: 'JWT audience mismatch' };
  }

  // 4. Validate owner email (email === env.OWNER_EMAIL)
  if (!expectedEmail || typeof payload.email !== 'string') {
    return { valid: false, reason: 'Missing email claim or OWNER_EMAIL' };
  }
  if (payload.email.toLowerCase() !== expectedEmail.toLowerCase()) {
    return { valid: false, reason: 'JWT email does not match owner' };
  }

  // 5. Verify cryptographic signature against Cloudflare Access public keys
  let keys = await getJwks(teamDomain, false);
  let matchingKey = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];

  if (!matchingKey) {
    // Key rotation fallback: refresh JWKS once
    keys = await getJwks(teamDomain, true);
    matchingKey = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];
  }

  if (!matchingKey) {
    return { valid: false, reason: 'No matching JWK found for kid' };
  }

  try {
    const cryptoKey = await importVerificationKey(matchingKey, alg);
    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signatureBytes = base64UrlToUint8Array(signatureB64);

    const verifyAlgorithm: AlgorithmIdentifier | EcdsaParams =
      alg === 'ES256'
        ? { name: 'ECDSA', hash: 'SHA-256' }
        : { name: 'RSASSA-PKCS1-v1_5' };

    const verified = await crypto.subtle.verify(
      verifyAlgorithm,
      cryptoKey,
      signatureBytes,
      signingInput,
    );

    if (!verified) {
      return { valid: false, reason: 'Invalid JWT signature' };
    }
  } catch (err) {
    return {
      valid: false,
      reason: `Signature verification error: ${err instanceof Error ? err.message : 'unknown'}`,
    };
  }

  return { valid: true, email: payload.email };
}

function extractJwtFromRequest(request: Request): string | null {
  const headerToken = request.headers.get('Cf-Access-Jwt-Assertion');
  if (headerToken && headerToken.trim().length > 0) {
    return headerToken.trim();
  }

  const cookieHeader = request.headers.get('Cookie');
  if (cookieHeader) {
    const cookies = cookieHeader.split(';');
    for (const cookie of cookies) {
      const [rawName, ...rest] = cookie.trim().split('=');
      if (rawName === 'CF_Authorization') {
        const value = rest.join('=').trim();
        if (value) return value;
      }
    }
  }

  return null;
}

export async function cfAccessAuthMiddleware(
  c: Context<{ Bindings: Env; Variables: AuthVariables }>,
  next: Next,
) {
  const env = c.env;

  // Local development bypass — ONLY active when DEV_BYPASS_AUTH=true in .dev.vars
  if (env.DEV_BYPASS_AUTH === 'true') {
    c.set('userEmail', env.OWNER_EMAIL || 'local@dev.mynotes');
    await next();
    return;
  }

  const isReloginRoute = c.req.path === '/api/auth/relogin';
  const token = extractJwtFromRequest(c.req.raw);
  if (!token) {
    if (isReloginRoute) {
      c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
      return c.redirect('/cdn-cgi/access/logout', 302);
    }
    return c.json({ error: 'unauthorized', message: 'Missing Cloudflare Access JWT' }, 401);
  }

  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD || !env.OWNER_EMAIL) {
    return c.json(
      {
        error: 'server_misconfigured',
        message: 'CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, and OWNER_EMAIL must be configured',
      },
      500,
    );
  }

  const result = await verifyCloudflareAccessJwt({
    token,
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    expectedAud: env.CF_ACCESS_AUD,
    expectedEmail: env.OWNER_EMAIL,
  });

  if (!result.valid) {
    if (isReloginRoute) {
      c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
      return c.redirect('/cdn-cgi/access/logout', 302);
    }
    const status = result.reason === 'JWT email does not match owner' ? 403 : 401;
    return c.json({ error: 'unauthorized', message: result.reason }, status);
  }

  c.set('userEmail', result.email!);
  await next();
}

export function clearJwksCacheForTests() {
  jwksCache.clear();
}
