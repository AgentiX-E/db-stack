/**
 * IT-353 — SSO mutation residuals.
 *
 * The four SSO product files joined the node mutation target and the first
 * targeted run left deterministic survivors: refusal details replaced by empty
 * strings, boundary comparisons at TTL and rotation grace, and validator
 * messages that the suites exercised without pinning. This suite names each
 * detail and each boundary explicitly so the mutants are killed by behaviour
 * rather than by threshold.
 */
import { describe, expect, it, vi } from 'vitest';
import { constants, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

import { SSO_CONFORMANCE_FIXTURE, SSO_CONFORMANCE_VECTORS, SSO_ALGORITHMS } from '../sso/index.js';
import {
  AuditIdentityError,
  HttpJwksSource,
  JwksCache,
  SsoVerificationError,
  SsoVerifier,
  StaticJwksSource,
  identityAttributeChangedEvent,
  identityBlockFromPrincipal,
  identityKeyRotatedEvent,
  jwkThumbprint,
  validateAuditIdentityBlock,
  validateJwksDocument,
  type JwksSource,
  type SsoJwk,
  type SsoJwksDocument,
  type SsoPrincipal,
} from '../sso/index.js';

const FIXTURE = SSO_CONFORMANCE_FIXTURE;
const NOW_MS = FIXTURE.nowMs;

const b64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

interface SigningKey {
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  jwk: Record<string, unknown>;
}

function generateRsa(kid: string): SigningKey {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { kty, n, e } = pair.publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
  return { privateKey: pair.privateKey, jwk: { kty, n, e, kid, use: 'sig' } };
}

const rsaKey = generateRsa('rk1');
const otherRsa = generateRsa('rk1');
const FIXTURE_KEYS = FIXTURE.jwks.keys as readonly SsoJwk[];
const staticJwks = new StaticJwksSource(FIXTURE_KEYS);
const ownJwks = new StaticJwksSource([rsaKey.jwk as SsoJwk]);

function signInput(input: string, alg: string, key: SigningKey): string {
  const data = Buffer.from(input, 'utf8');
  if (alg === 'RS256') return cryptoSign('RSA-SHA256', data, key.privateKey).toString('base64url');
  if (alg === 'PS256') {
    return cryptoSign('SHA256', data, {
      key: key.privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    }).toString('base64url');
  }
  throw new Error(`unexpected alg ${alg}`);
}

function makeToken(
  claims: Record<string, unknown>,
  options: { alg?: string; kid?: string | null; key?: SigningKey } = {},
): string {
  const alg = options.alg ?? 'RS256';
  const kid = options.kid === undefined ? 'rk1' : options.kid;
  const header: Record<string, unknown> = { alg, typ: 'JWT' };
  if (kid !== null) header['kid'] = kid;
  const key = options.key ?? rsaKey;
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${signingInput}.${signInput(signingInput, alg, key)}`;
}

function rawToken(header: Record<string, unknown>, claims: Record<string, unknown>, signature = 'x'): string {
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}.${b64url(signature)}`;
}

const BASE_CLAIMS: Record<string, unknown> = {
  iss: FIXTURE.expectedIssuer,
  aud: FIXTURE.expectedAudience,
  sub: 'user-1',
  iat: NOW_MS / 1000,
  exp: NOW_MS / 1000 + 300,
};

function request(token: unknown, overrides: Record<string, unknown> = {}): Parameters<SsoVerifier['verify']>[0] {
  return {
    token: token as string,
    nowMs: NOW_MS,
    expectedIssuer: FIXTURE.expectedIssuer,
    expectedAudience: FIXTURE.expectedAudience,
    algorithms: [...SSO_ALGORITHMS],
    ...overrides,
  } as Parameters<SsoVerifier['verify']>[0];
}

async function expectRefusal(
  verifier: SsoVerifier,
  req: Parameters<SsoVerifier['verify']>[0],
  code: string,
  detail: string,
): Promise<void> {
  const result = await verifier.verify(req);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.code).toBe(code);
  expect(result.error.detail).toBe(detail);
}

describe('SsoVerifier refusal details are pinned', () => {
  it('names each structural and claim refusal', async () => {
    const verifier = new SsoVerifier({ jwks: ownJwks });
    await expectRefusal(verifier, request(42), 'E_MALFORMED_TOKEN', 'token is not a string');
    await expectRefusal(
      verifier,
      request(makeToken(BASE_CLAIMS), { nowMs: Number.NaN }),
      'E_MALFORMED_TOKEN',
      'nowMs is not a finite epoch millisecond value',
    );
    await expectRefusal(verifier, request('not-a-jws'), 'E_MALFORMED_TOKEN', 'token is not a compact JWS');
    await expectRefusal(
      verifier,
      request(rawToken({ alg: 'HS256', kid: 'rk1' }, BASE_CLAIMS), { algorithms: ['HS256'] }),
      'E_ALGORITHM_NOT_ALLOWED',
      'algorithm HS256 is not in the allow-list',
    );
    await expectRefusal(
      verifier,
      request(makeToken(BASE_CLAIMS, { kid: null })),
      'E_UNKNOWN_KID',
      'token header carries no kid',
    );
    const noExp = { ...BASE_CLAIMS };
    delete noExp['exp'];
    await expectRefusal(verifier, request(makeToken(noExp)), 'E_MALFORMED_TOKEN', 'token has no numeric exp');
    await expectRefusal(
      verifier,
      request(makeToken({ ...BASE_CLAIMS, exp: NOW_MS / 1000 - 1 })),
      'E_TOKEN_EXPIRED',
      'token has expired',
    );
    await expectRefusal(
      verifier,
      request(makeToken({ ...BASE_CLAIMS, nbf: 'later' })),
      'E_MALFORMED_TOKEN',
      'token nbf is not a number',
    );
    await expectRefusal(
      verifier,
      request(makeToken({ ...BASE_CLAIMS, nbf: NOW_MS / 1000 + 10 })),
      'E_TOKEN_NOT_YET_VALID',
      'token is not valid yet',
    );
    await expectRefusal(
      verifier,
      request(makeToken({ ...BASE_CLAIMS, iss: 'https://other.example' })),
      'E_ISSUER_MISMATCH',
      'token issuer does not match',
    );
    await expectRefusal(
      verifier,
      request(makeToken({ ...BASE_CLAIMS, aud: 'other' })),
      'E_AUDIENCE_MISMATCH',
      'token audience does not match',
    );
    await expectRefusal(
      verifier,
      request(makeToken({ ...BASE_CLAIMS, sub: '' })),
      'E_MISSING_SUBJECT',
      'token carries no subject',
    );
  });

  it('refuses every non-compact or non-object segment before signature work', async () => {
    const verifier = new SsoVerifier({ jwks: ownJwks });
    const valid = makeToken(BASE_CLAIMS);
    const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'rk1' }));
    const payload = b64url(JSON.stringify(BASE_CLAIMS));
    await expectRefusal(
      verifier,
      request(`${b64url('{not json')}.${payload}.c2ln`),
      'E_MALFORMED_TOKEN',
      'token is not a compact JWS',
    );
    await expectRefusal(
      verifier,
      request(`${header}.${b64url('[1]')}.c2ln`),
      'E_MALFORMED_TOKEN',
      'token is not a compact JWS',
    );
    await expectRefusal(verifier, request(`${valid}.extra`), 'E_MALFORMED_TOKEN', 'token is not a compact JWS');
    await expectRefusal(
      verifier,
      request(`${valid.slice(0, valid.lastIndexOf('.'))}.!!!`),
      'E_MALFORMED_TOKEN',
      'token is not a compact JWS',
    );
  });

  it('verifies a token whose claims contain null values', async () => {
    const verifier = new SsoVerifier({ jwks: ownJwks });
    const result = await verifier.verify(request(makeToken({ ...BASE_CLAIMS, extra: null })));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.principal.claims['extra']).toBeNull();
  });

  it('names key and signature refusals', async () => {
    const verifier = new SsoVerifier({ jwks: ownJwks });
    await expectRefusal(
      verifier,
      request(makeToken(BASE_CLAIMS, { key: otherRsa })),
      'E_BAD_SIGNATURE',
      'token signature does not verify',
    );
    // A key published for a different algorithm than the token header.
    const mismatched = new SsoVerifier({
      jwks: new StaticJwksSource([{ ...(rsaKey.jwk as SsoJwk), alg: 'ES256' }]),
    });
    await expectRefusal(
      mismatched,
      request(rawToken({ alg: 'RS256', kid: 'rk1' }, BASE_CLAIMS)),
      'E_ALGORITHM_NOT_ALLOWED',
      'key rk1 is not published for algorithm RS256',
    );
    // An RSA key cannot verify an ES256 token.
    const wrongType = new SsoVerifier({
      jwks: new StaticJwksSource([{ ...(rsaKey.jwk as SsoJwk), alg: undefined } as SsoJwk]),
    });
    await expectRefusal(
      wrongType,
      request(rawToken({ alg: 'ES256', kid: 'rk1' }, BASE_CLAIMS)),
      'E_BAD_SIGNATURE',
      'key rk1 cannot verify ES256',
    );
    // A key that carries the P-256 curve name but not the EC key type is still refused.
    const misleadingCurve = new SsoVerifier({
      jwks: new StaticJwksSource([{ ...(rsaKey.jwk as SsoJwk), crv: 'P-256' }]),
    });
    await expectRefusal(
      misleadingCurve,
      request(rawToken({ alg: 'ES256', kid: 'rk1' }, BASE_CLAIMS)),
      'E_BAD_SIGNATURE',
      'key rk1 cannot verify ES256',
    );
  });

  it('names the revocation refusals', async () => {
    const revoked = new SsoVerifier({ jwks: ownJwks, revocation: () => 'revoked' });
    await expectRefusal(revoked, request(makeToken(BASE_CLAIMS)), 'E_TOKEN_REVOKED', 'token has been revoked');
    const unavailable = new SsoVerifier({
      jwks: ownJwks,
      revocation: () => {
        throw new Error('store down');
      },
    });
    await expectRefusal(
      unavailable,
      request(makeToken(BASE_CLAIMS)),
      'E_REVOCATION_UNAVAILABLE',
      'revocation check is unavailable',
    );
    const unknown = new SsoVerifier({ jwks: ownJwks, revocation: () => 'unavailable' });
    await expectRefusal(
      unknown,
      request(makeToken(BASE_CLAIMS)),
      'E_REVOCATION_UNAVAILABLE',
      'revocation check is unavailable',
    );
  });
});

describe('validateJwksDocument refusal details are pinned', () => {
  it('names each malformed document and key', () => {
    const cases: Array<[unknown, string]> = [
      [null, 'JWKS document is not an object'],
      [[], 'JWKS document is not an object'],
      [{}, 'JWKS document has no keys array'],
      [{ keys: [null] }, 'JWKS key is not an object'],
      [{ keys: [{ kty: '' }] }, 'JWKS key has no kty'],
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
    expect(() => jwkThumbprint({ kty: 'RSA', kid: 'missing-n' } as SsoJwk)).toThrowError(
      'JWK has no canonical thumbprint members',
    );
  });
});

describe('JwksCache boundaries', () => {
  it('refreshes exactly at the TTL boundary and tolerates a retired key exactly at grace', async () => {
    let clock = 10_000;
    const first: SsoJwk = { kty: 'RSA', n: 'n-one', e: 'AQAB', kid: 'k1', use: 'sig' } as SsoJwk;
    const second: SsoJwk = { kty: 'RSA', n: 'n-two', e: 'AQAB', kid: 'k2', use: 'sig' } as SsoJwk;
    const third: SsoJwk = { kty: 'RSA', n: 'n-two', e: 'AQAB', kid: 'k2', use: 'sig' } as SsoJwk;
    const documents: SsoJwk[] = [first, second, third];
    let fetches = 0;
    const source: JwksSource = {
      async fetchJwks(): Promise<SsoJwksDocument> {
        const key = documents[Math.min(fetches, documents.length - 1)]!;
        fetches += 1;
        return { keys: [key] };
      },
    };
    const cache = new JwksCache({ source, ttlMs: 1_000, rotationGraceMs: 500, now: () => clock });
    const resolved = await cache.resolve('k1');
    expect(resolved.n).toBe('n-one');
    expect(fetches).toBe(1);

    // One millisecond before TTL the cached key is reused.
    clock = 10_999;
    expect((await cache.resolve('k1')).n).toBe('n-one');
    expect(fetches).toBe(1);

    // Exactly at the TTL boundary the document refreshes and k1 enters grace.
    clock = 11_000;
    expect((await cache.resolve('k1')).n).toBe('n-one');
    expect(fetches).toBe(2);

    // k1 leaves the active set at 11_000 and stays usable through exactly 500 ms.
    clock = 11_500;
    expect((await cache.resolve('k1')).n).toBe('n-one');
    expect(fetches).toBe(3);
    // One millisecond past grace it is refused by name.
    clock = 11_501;
    await expect(cache.resolve('k1')).rejects.toMatchObject({
      code: 'E_UNKNOWN_KID',
      detail: 'key id k1 is not in the JWKS',
    });
  });

  it('keeps the grace window anchored on the original retirement instant', async () => {
    let clock = 20_000;
    let keys: SsoJwk[] = [{ kty: 'RSA', n: 'n-one', e: 'AQAB', kid: 'k1', use: 'sig' } as SsoJwk];
    const source: JwksSource = {
      async fetchJwks(): Promise<SsoJwksDocument> {
        return { keys };
      },
    };
    const cache = new JwksCache({ source, ttlMs: 100, rotationGraceMs: 1_000, now: () => clock });
    expect((await cache.resolve('k1')).kid).toBe('k1');

    // The key leaves the document and is re-seen absent during a later refresh
    // inside the grace window; that refresh must not restart the grace clock.
    keys = [];
    clock = 20_200;
    expect((await cache.resolve('k1')).kid).toBe('k1');
    clock = 20_600;
    expect((await cache.resolve('k1')).kid).toBe('k1');

    // One millisecond past the original retirement instant plus grace the key
    // is refused even though a restarted clock (20 600 + 1 000) would admit it.
    clock = 21_201;
    await expect(cache.resolve('k1')).rejects.toMatchObject({ code: 'E_UNKNOWN_KID' });
  });
});

describe('HttpJwksSource timer cleanup', () => {
  it('clears the request timeout on success and on failure', async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const source = new HttpJwksSource({
        url: 'https://idp.example/jwks',
        timeoutMs: 50,
        fetch: async (_input, init) => {
          signals.push(init.signal);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1' }] }),
          };
        },
      });
      const document = await source.fetchJwks();
      expect(document.keys[0]!.kid).toBe('k1');
      await vi.advanceTimersByTimeAsync(100);
      expect(signals[0]!.aborted).toBe(false);

      const failing = new HttpJwksSource({
        url: 'https://idp.example/jwks',
        timeoutMs: 50,
        fetch: async (_input, init) => {
          signals.push(init.signal);
          throw new Error('network down');
        },
      });
      await expect(failing.fetchJwks()).rejects.toMatchObject({
        code: 'E_JWKS_UNAVAILABLE',
        detail: 'JWKS endpoint could not be reached',
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(signals[1]!.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AuditIdentity refusal details are pinned', () => {
  const validBlock = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    version: 1,
    principalId: 'https://idp.example|user-1',
    issuer: 'https://idp.example',
    subject: 'user-1',
    audience: 'db-stack',
    claims: { sub: 'user-1' },
    claimsDigest: 'a'.repeat(64),
    verifiedWith: { kid: 'k1', alg: 'RS256' },
    verifiedAt: NOW_MS,
    ...overrides,
  });

  function expectDetail(value: unknown, detail: string): void {
    try {
      validateAuditIdentityBlock(value);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(AuditIdentityError);
      expect((error as AuditIdentityError).code).toBe('E_IDENTITY_BLOCK_INVALID');
      expect((error as AuditIdentityError).detail).toBe(detail);
    }
  }

  it('names each schema violation', () => {
    expectDetail('not-a-block', 'identity block is not an object');
    expectDetail(validBlock({ token: 'x' }), 'identity block carries forbidden field token');
    expectDetail(validBlock({ version: 2 }), 'unsupported identity block version 2');
    expectDetail(validBlock({ principalId: '' }), 'principalId must be a non-empty string');
    expectDetail(validBlock({ issuer: '' }), 'issuer must be a non-empty string');
    expectDetail(validBlock({ subject: '' }), 'subject must be a non-empty string');
    expectDetail(validBlock({ audience: [] }), 'audience must be a non-empty string or string array');
    expectDetail(validBlock({ claims: [] }), 'claims must be an object');
    expectDetail(validBlock({ claimsDigest: 'ABC' }), 'claimsDigest must be a lowercase sha-256 hex digest');
    expectDetail(
      validBlock({ claimsDigest: { toString: () => 'a'.repeat(64) } }),
      'claimsDigest must be a lowercase sha-256 hex digest',
    );
    expectDetail(validBlock({ verifiedWith: 'k1' }), 'verifiedWith must be an object');
    expectDetail(validBlock({ verifiedWith: { kid: 'k1' } }), 'verifiedWith must name kid and alg');
    expectDetail(validBlock({ verifiedAt: Number.NaN }), 'verifiedAt must be a finite epoch millisecond value');
    expectDetail(validBlock({ redactedClaims: [''] }), 'redactedClaims must be an array of non-empty strings');
  });

  it('names each builder refusal', async () => {
    const vector = SSO_CONFORMANCE_VECTORS.find((entry) => entry.id === 'valid-rs256')!;
    const verifier = new SsoVerifier({ jwks: staticJwks });
    const result = await verifier.verify({
      token: vector.token,
      nowMs: NOW_MS,
      expectedIssuer: FIXTURE.expectedIssuer,
      expectedAudience: FIXTURE.expectedAudience,
      algorithms: FIXTURE.algorithms,
    });
    if (!result.ok) throw new Error('canonical vector must verify');
    const principal: SsoPrincipal = result.principal;

    expect(() => identityBlockFromPrincipal(principal, { verifiedAt: Number.NaN })).toThrowError(
      'verifiedAt must be a finite epoch millisecond value',
    );
    expect(() => identityBlockFromPrincipal(principal, { verifiedAt: Number.NaN, redactedClaims: [''] })).toThrowError(
      'verifiedAt must be a finite epoch millisecond value',
    );
    expect(() => identityBlockFromPrincipal(principal, { verifiedAt: NOW_MS, redactedClaims: [''] })).toThrowError(
      'redactedClaims must contain non-empty names',
    );
    expect(() =>
      identityBlockFromPrincipal(principal, { verifiedAt: NOW_MS, redactedClaims: ['absent'] }),
    ).toThrowError('redacted claim absent is not present');
    expect(() =>
      identityAttributeChangedEvent({
        subject: '',
        source: 'idp',
        priorDigest: 'a'.repeat(64),
        nextDigest: 'b'.repeat(64),
      }),
    ).toThrowError('subject must be a non-empty string');
    expect(() =>
      identityAttributeChangedEvent({
        subject: 'user-1',
        source: '',
        priorDigest: 'a'.repeat(64),
        nextDigest: 'b'.repeat(64),
      }),
    ).toThrowError('source must be a non-empty string');
    expect(() => identityKeyRotatedEvent({ actor: '', added: [], retired: [] })).toThrowError(
      'actor must be a non-empty string',
    );
  });

  it('freezes nested claims and admits null claim values', () => {
    const block = validateAuditIdentityBlock(validBlock({ claims: { nested: { level: 1 }, list: [1], nil: null } }));
    expect(Object.isFrozen(block)).toBe(true);
    expect(Object.isFrozen(block.claims)).toBe(true);
    expect(Object.isFrozen(block.claims['nested'])).toBe(true);
    expect(block.claims['nil']).toBeNull();
  });
});
