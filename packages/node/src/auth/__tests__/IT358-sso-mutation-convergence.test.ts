/**
 * IT-358 — SsoVerifier and SsoJwks mutation convergence.
 *
 * The IT-353 targeted run left deterministic survivors in the two SSO files:
 * duplicated guards that a malformed shape satisfied twice, numeric predicates
 * applied to JSON that can carry `1e999` as Infinity, an audience matcher whose
 * string check was redundant, and cache branches (empty kid, multi-pin lists,
 * retirement clock) that no case exercised. This suite kills those survivors
 * by behaviour and pins the shapes the simplified guards now answer.
 */
import { describe, expect, it } from 'vitest';
import { constants, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

import { SSO_ALGORITHMS } from '../sso/index.js';
import {
  JwksCache,
  SsoVerificationError,
  SsoVerifier,
  StaticJwksSource,
  describeTokenShape,
  jwkThumbprint,
  matchesJwkThumbprint,
  validateJwksDocument,
  type JwksSource,
  type SsoJwk,
  type SsoJwksDocument,
} from '../sso/index.js';

const ISSUER = 'https://idp.example';
const AUDIENCE = 'db-stack';
const NOW_MS = 1_800_000_000_000;

const b64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaPublic = rsaPair.publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
const rsaJwk: SsoJwk = { ...rsaPublic, kid: 'rk1', use: 'sig' };
const rsaKeys = new StaticJwksSource([rsaJwk]);

function signRsa(signingInput: string): string {
  return cryptoSign('RSA-SHA256', Buffer.from(signingInput), rsaPair.privateKey).toString('base64url');
}

function tokenFromParts(header: Record<string, unknown>, claims: Record<string, unknown>): string {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${input}.${signRsa(input)}`;
}

function tokenFromRawPayload(header: Record<string, unknown>, payloadJson: string): string {
  const input = `${b64url(JSON.stringify(header))}.${b64url(payloadJson)}`;
  return `${input}.${signRsa(input)}`;
}

const BASE_CLAIMS = {
  iss: ISSUER,
  aud: AUDIENCE,
  sub: 'user-1',
  exp: NOW_MS / 1000 + 300,
};

function request(token: string, overrides: Record<string, unknown> = {}) {
  return {
    token,
    nowMs: NOW_MS,
    expectedIssuer: ISSUER,
    expectedAudience: AUDIENCE,
    algorithms: [...SSO_ALGORITHMS],
    ...overrides,
  } as Parameters<SsoVerifier['verify']>[0];
}

function verifierFor(keys: readonly SsoJwk[] = [rsaJwk]): SsoVerifier {
  return new SsoVerifier({ jwks: new StaticJwksSource(keys) });
}

async function refusal(
  token: string,
  overrides: Record<string, unknown> = {},
  verifier: SsoVerifier = verifierFor(),
): Promise<{ code: string; detail: string }> {
  const result = await verifier.verify(request(token, overrides));
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('expected a refusal');
  return { code: result.error.code, detail: result.error.detail };
}

describe('SsoVerifier malformed header and payload shapes', () => {
  it('reports null header members for every non-object JSON value and padded segments', () => {
    for (const header of ['"text"', '5', 'true', 'null', '[]']) {
      expect(describeTokenShape(`${b64url(header)}.e30.sig`)).toMatchObject({ segments: 3, alg: null, kid: null });
    }
    const padded = `${b64url(JSON.stringify({ alg: 'RS256', kid: 'rk1' }))}==`;
    expect(describeTokenShape(`${padded}.e30.sig`)).toMatchObject({ alg: null, kid: null });
    expect(describeTokenShape(`${b64url(JSON.stringify({ alg: 'RS256', kid: 'rk1' }))}.e30.sig`)).toMatchObject({
      alg: 'RS256',
      kid: 'rk1',
    });
  });

  it('refuses primitive header and payload values as malformed tokens', async () => {
    const validHeader = { alg: 'RS256', kid: 'rk1' };
    const validPayload = b64url(JSON.stringify(BASE_CLAIMS));
    for (const header of ['"text"', '5', 'true', 'null', '[]']) {
      const token = `${b64url(header)}.${validPayload}.sig`;
      expect((await refusal(token)).code).toBe('E_MALFORMED_TOKEN');
    }
    for (const payload of ['"text"', '5', 'true', 'null', '[]']) {
      const token = `${b64url(JSON.stringify(validHeader))}.${b64url(payload)}.sig`;
      expect((await refusal(token)).code).toBe('E_MALFORMED_TOKEN');
    }
  });

  it('refuses segments with characters outside the base64url alphabet, including padding', async () => {
    const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'rk1' }));
    const payload = b64url(JSON.stringify(BASE_CLAIMS));
    for (const token of [`${header}==.${payload}.sig`, `${header}.${payload}==.sig`, `${header}.${payload}.sig!`]) {
      expect((await refusal(token)).code).toBe('E_MALFORMED_TOKEN');
    }
  });

  it('refuses an empty kid after the header parsed', async () => {
    const token = tokenFromParts({ alg: 'RS256', kid: '' }, BASE_CLAIMS);
    expect(await refusal(token)).toEqual({
      code: 'E_UNKNOWN_KID',
      detail: 'token header carries no kid',
    });
  });

  it('treats a numeric Infinity exp or nbf (1e999 in JSON) as malformed', async () => {
    const header = { alg: 'RS256', kid: 'rk1' };
    const payload = JSON.stringify(BASE_CLAIMS).replace(String(BASE_CLAIMS.exp), '1e999');
    expect(await refusal(tokenFromRawPayload(header, payload))).toEqual({
      code: 'E_MALFORMED_TOKEN',
      detail: 'token has no numeric exp',
    });
    const nbfPayload = `${JSON.stringify(BASE_CLAIMS).slice(0, -1)},"nbf":1e999}`;
    expect(await refusal(tokenFromRawPayload(header, nbfPayload))).toEqual({
      code: 'E_MALFORMED_TOKEN',
      detail: 'token nbf is not a number',
    });
  });

  it('ignores non-finite, negative and non-numeric clock skew while honouring positive skew', async () => {
    const expired = tokenFromParts({ alg: 'RS256', kid: 'rk1' }, { ...BASE_CLAIMS, exp: NOW_MS / 1000 });
    for (const skew of [Number.POSITIVE_INFINITY, Number.NaN, -5, '5', null]) {
      expect((await refusal(expired, { clockSkewSeconds: skew })).code).toBe('E_TOKEN_EXPIRED');
    }
    const skewed = await verifierFor().verify(request(expired, { clockSkewSeconds: Infinity }));
    expect(skewed.ok).toBe(false);
    expect((await verifierFor().verify(request(expired, { clockSkewSeconds: 5 }))).ok).toBe(true);
  });

  it('refuses an EC key whose curve is not P-256 with the key-fit detail', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const jwk = pair.publicKey.export({ format: 'jwk' }) as SsoJwk;
    const verifyKey = new StaticJwksSource([{ ...jwk, kid: 'ek1' }]);
    const verifier = new SsoVerifier({ jwks: verifyKey });
    const input = `${b64url(JSON.stringify({ alg: 'ES256', kid: 'ek1' }))}.${b64url(JSON.stringify(BASE_CLAIMS))}`;
    const token = `${input}.${b64url('sig')}`;
    expect(await refusal(token, {}, verifier)).toEqual({
      code: 'E_BAD_SIGNATURE',
      detail: 'key ek1 cannot verify ES256',
    });
  });

  it('refuses audience arrays that contain no matching string', async () => {
    for (const aud of [['other', 'third'], [7, 'db-stack-other'], []]) {
      const token = tokenFromParts({ alg: 'RS256', kid: 'rk1' }, { ...BASE_CLAIMS, aud });
      expect((await refusal(token)).code).toBe('E_AUDIENCE_MISMATCH');
    }
  });
});

describe('SsoJwks thumbprint, validation and cache branches', () => {
  it('refuses EC keys with missing or non-string canonical members', () => {
    const cases: SsoJwk[] = [
      { kty: 'OKP', crv: 'Ed25519', x: 'x', y: 'y' } as unknown as SsoJwk,
      { kty: 'EC', crv: 1, x: 'x', y: 'y' } as unknown as SsoJwk,
      { kty: 'EC', crv: 'P-256', x: 1, y: 'y' } as unknown as SsoJwk,
      { kty: 'EC', crv: 'P-256', x: 'x', y: 1 } as unknown as SsoJwk,
      { kty: 'EC', x: 'x', y: 'y' },
      { kty: 'EC', crv: 'P-256', y: 'y' },
      { kty: 'EC', crv: 'P-256', x: 'x' },
    ];
    for (const jwk of cases) {
      expect(() => jwkThumbprint(jwk)).toThrowError('JWK has no canonical thumbprint members');
      expect(matchesJwkThumbprint(jwk, 'x')).toBe(false);
    }
  });

  it('names the exact refusal for primitive documents and every malformed key shape', () => {
    const cases: Array<[unknown, string]> = [
      ['string', 'JWKS document is not an object'],
      [42, 'JWKS document is not an object'],
      [null, 'JWKS document is not an object'],
      [[], 'JWKS document is not an object'],
      [{ keys: 'not-array' }, 'JWKS document has no keys array'],
      [{ keys: ['key'] }, 'JWKS key is not an object'],
      [{ keys: [[]] }, 'JWKS key is not an object'],
      [{ keys: [{ kty: 'RSA', kid: 7 }] }, 'JWKS key field kid is not a string'],
      [{ keys: [{ kty: 7 }] }, 'JWKS key has no kty'],
    ];
    for (const [value, detail] of cases) {
      try {
        validateJwksDocument(value);
        throw new Error('expected a refusal');
      } catch (error) {
        expect(error).toBeInstanceOf(SsoVerificationError);
        expect((error as SsoVerificationError).code).toBe('E_JWKS_UNAVAILABLE');
        expect((error as SsoVerificationError).detail).toBe(detail);
      }
    }
  });

  it('keeps a key whose thumbprint matches any pin in a multi-pin list', async () => {
    const k1: SsoJwk = { kty: 'RSA', n: 'n-one', e: 'AQAB', kid: 'k1', use: 'sig' };
    const k2: SsoJwk = { kty: 'RSA', n: 'n-two', e: 'AQAB', kid: 'k2', use: 'sig' };
    const source: JwksSource = {
      async fetchJwks(): Promise<SsoJwksDocument> {
        return { keys: [k1, k2] };
      },
    };
    const cache = new JwksCache({
      source,
      pinnedThumbprints: [jwkThumbprint(k1), jwkThumbprint(k2)],
    });
    expect((await cache.resolve('k2')).kid).toBe('k2');
  });

  it('skips an empty kid and refuses resolving it', async () => {
    const k1: SsoJwk = { kty: 'RSA', n: 'n-one', e: 'AQAB', kid: 'k1', use: 'sig' };
    const empty: SsoJwk = { kty: 'RSA', n: 'n-two', e: 'AQAB', kid: '', use: 'sig' };
    const source: JwksSource = {
      async fetchJwks(): Promise<SsoJwksDocument> {
        return { keys: [k1, empty] };
      },
    };
    const cache = new JwksCache({ source });
    expect((await cache.resolve('k1')).kid).toBe('k1');
    await expect(cache.resolve('')).rejects.toMatchObject({ code: 'E_UNKNOWN_KID' });
  });

  it('starts the retirement clock when a key leaves the active set, not while it stays active', async () => {
    let now = 1_000;
    let doc: SsoJwk[] = [
      { kty: 'RSA', n: 'n-one', e: 'AQAB', kid: 'k1', use: 'sig' },
      { kty: 'RSA', n: 'n-two', e: 'AQAB', kid: 'k2', use: 'sig' },
    ];
    const source: JwksSource = {
      async fetchJwks(): Promise<SsoJwksDocument> {
        return { keys: doc };
      },
    };
    const cache = new JwksCache({ source, ttlMs: 100, rotationGraceMs: 50, now: () => now });
    await cache.resolve('k1');
    // k1 stays active across a refresh; its retirement is not recorded yet.
    now = 1_101;
    await cache.resolve('k2');
    // k1 leaves at 1_201 and keeps a full 50 ms grace from that moment.
    doc = doc.filter((key) => key.kid !== 'k1');
    now = 1_201;
    expect((await cache.resolve('k1')).kid).toBe('k1');
    now = 1_251;
    expect((await cache.resolve('k1')).kid).toBe('k1');
    now = 1_252;
    await expect(cache.resolve('k1')).rejects.toMatchObject({ code: 'E_UNKNOWN_KID' });
  });
});
