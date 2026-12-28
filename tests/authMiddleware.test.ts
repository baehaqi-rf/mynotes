import { describe, expect, it } from 'vitest';
import { verifyCloudflareAccessJwt } from '../worker/middleware/auth';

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
  kid = 'test-key-1',
): Promise<{ token: string; publicJwk: JsonWebKey & { kid: string; alg: string } }> {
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
    kid: string;
    alg: string;
  };
  publicJwk.kid = kid;
  publicJwk.alg = 'RS256';

  const headerSegment = encodeJsonSegment({ alg: 'RS256', typ: 'JWT', kid });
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

  it('accepts a valid RS256 token matching exp, iss, aud, and owner email', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt(baseClaims);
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

  it('rejects a token with mismatched iss claim', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt({
      ...baseClaims,
      iss: 'https://evil-team.cloudflareaccess.com',
    });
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

  it('rejects an expired token', async () => {
    const { token, publicJwk } = await createSignedRs256Jwt({
      ...baseClaims,
      exp: now - 10,
    });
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
    const { token, publicJwk } = await createSignedRs256Jwt({
      ...baseClaims,
      aud: ['other-zero-trust-app'],
    });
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
    const { token, publicJwk } = await createSignedRs256Jwt({
      ...baseClaims,
      email: 'intruder@example.com',
    });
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
    const { token, publicJwk } = await createSignedRs256Jwt(baseClaims);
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
