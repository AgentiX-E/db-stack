/**
 * IT-352 — product SSO/OIDC verification surface (issue #19, R1/R2/R5).
 *
 * The verifier is exercised against the shared conformance vectors, which are
 * signed with real RSA-2048 and P-256 keys, and against tokens minted by real
 * keys generated in this suite. The JWKS HTTP adapter runs against a real local
 * HTTP server: no stubbed fetch, no fake clock hidden inside the verifier.
 *
 * Acceptance criteria:
 *   AC-S1  every shared vector returns its named outcome (22/22)
 *   AC-S2  the refusal code set is closed and a refusal never echoes a token
 *   AC-S3  JWKS rotation honours TTL, grace, single-flight, pinning and fail-closed
 *   AC-S4  the claim projection keeps every non-reserved claim with its type
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { constants, generateKeyPairSync, sign as cryptoSign, createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { DecisionRequest } from '../identity/DecisionEngine.js';
import {
  HttpJwksSource,
  JwksCache,
  RESERVED_CLAIMS,
  SSO_ALGORITHMS,
  SSO_CONFORMANCE_FIXTURE,
  SSO_CONFORMANCE_VERSION,
  SSO_CONFORMANCE_VECTORS,
  SsoVerificationError,
  SsoVerifier,
  StaticJwksSource,
  describeTokenShape,
  jwkThumbprint,
  matchesJwkThumbprint,
  principalToSubject,
  ssoClaimsDigest,
  validateJwksDocument,
  type JwksSource,
  type SsoJwk,
  type SsoJwksDocument,
  type SsoPrincipal,
  type SsoRevocationContext,
} from '../sso/index.js';

const FIXTURE = SSO_CONFORMANCE_FIXTURE;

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

function generateEc(kid: string): SigningKey {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { kty, x, y, crv } = pair.publicKey.export({ format: 'jwk' }) as {
    kty: string;
    x: string;
    y: string;
    crv: string;
  };
  return { privateKey: pair.privateKey, jwk: { kty, x, y, crv, kid, use: 'sig' } };
}

const rsaKey = generateRsa('rk1');
const ecKey = generateEc('ek1');

function signInput(input: string, alg: string, key: SigningKey): string {
  const data = Buffer.from(input, 'utf8');
  if (alg === 'ES256') {
    return cryptoSign('SHA256', data, { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  }
  if (alg === 'PS256') {
    return cryptoSign('SHA256', data, {
      key: key.privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    }).toString('base64url');
  }
  if (alg === 'RS256') return cryptoSign('RSA-SHA256', data, key.privateKey).toString('base64url');
  return 'not-a-signature';
}

function makeToken(
  claims: Record<string, unknown>,
  options: { alg?: string; kid?: string | null; key?: SigningKey; header?: Record<string, unknown> } = {},
): string {
  const alg = options.alg ?? 'RS256';
  const kid = options.kid === undefined ? 'rk1' : options.kid;
  const header: Record<string, unknown> = { alg, typ: 'JWT', ...(options.header ?? {}) };
  if (kid !== null) header['kid'] = kid;
  const key = options.key ?? (alg === 'ES256' ? ecKey : rsaKey);
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${signingInput}.${signInput(signingInput, alg, key)}`;
}

const NOW_MS = FIXTURE.nowMs;
const BASE_CLAIMS: Record<string, unknown> = {
  iss: FIXTURE.expectedIssuer,
  aud: FIXTURE.expectedAudience,
  sub: 'user-1',
  iat: FIXTURE.nowMs / 1000,
  exp: FIXTURE.nowMs / 1000 + 300,
};

function verifyingRequest(token: string, overrides: Record<string, unknown> = {}) {
  return {
    token,
    nowMs: NOW_MS,
    expectedIssuer: FIXTURE.expectedIssuer,
    expectedAudience: FIXTURE.expectedAudience,
    algorithms: [...SSO_ALGORITHMS],
    ...overrides,
  };
}

function verifierFor(keys: readonly Record<string, unknown>[], options: Record<string, unknown> = {}) {
  return new SsoVerifier({ jwks: new StaticJwksSource(keys as readonly SsoJwk[]), ...options });
}

const RSA_KEYS = [rsaKey.jwk, ecKey.jwk];

/** A JwksSource whose behaviour each case scripts; it is a port, not a mock of crypto. */
class ScriptedSource implements JwksSource {
  calls = 0;
  constructor(private readonly handler: (call: number) => Promise<SsoJwksDocument>) {}
  async fetchJwks(): Promise<SsoJwksDocument> {
    this.calls += 1;
    return this.handler(this.calls);
  }
}

describe('SsoVerificationError', () => {
  it('carries its closed code, detail and a non-secret shape', () => {
    const shape = { segments: 3, alg: 'RS256', kid: 'k1', bytes: 120 };
    const error = new SsoVerificationError('E_BAD_SIGNATURE', 'nope', shape);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SsoVerificationError');
    expect(error.code).toBe('E_BAD_SIGNATURE');
    expect(error.detail).toBe('nope');
    expect(error.shape).toEqual(shape);
    expect(error.message).toBe('E_BAD_SIGNATURE: nope');
  });

  it('defaults the shape when none is supplied', () => {
    const error = new SsoVerificationError('E_JWKS_UNAVAILABLE', 'down');
    expect(error.shape).toEqual({ segments: 0, alg: null, kid: null, bytes: 0 });
  });
});

describe('JWK thumbprints', () => {
  it('computes the RFC 7638-style thumbprint over the canonical members', () => {
    const expectedRsa = createHash('sha256')
      .update(JSON.stringify({ e: rsaKey.jwk['e'], kty: 'RSA', n: rsaKey.jwk['n'] }))
      .digest('hex');
    const expectedEc = createHash('sha256')
      .update(JSON.stringify({ crv: 'P-256', kty: 'EC', x: ecKey.jwk['x'], y: ecKey.jwk['y'] }))
      .digest('hex');
    expect(jwkThumbprint(rsaKey.jwk as SsoJwk)).toBe(expectedRsa);
    expect(jwkThumbprint(ecKey.jwk as SsoJwk)).toBe(expectedEc);
  });

  it('ignores members outside the canonical set and property order', () => {
    const base = jwkThumbprint(rsaKey.jwk as SsoJwk);
    const reordered = {
      use: 'sig',
      n: rsaKey.jwk['n'],
      kid: 'other',
      e: rsaKey.jwk['e'],
      kty: 'RSA',
      alg: 'RS256',
    };
    expect(jwkThumbprint(reordered as SsoJwk)).toBe(base);
  });

  it('refuses a JWK that lacks the members its key type requires', () => {
    for (const bad of [
      { kty: 'oct', k: 'secret' },
      { kty: 'RSA', e: 'AQAB' },
      { kty: 'RSA', n: 'abc' },
      { kty: 'EC', crv: 'P-256', x: 'x' },
      { kty: 'EC', y: 'y' },
    ]) {
      expect(() => jwkThumbprint(bad as SsoJwk)).toThrowError(SsoVerificationError);
      try {
        jwkThumbprint(bad as SsoJwk);
      } catch (error) {
        expect((error as SsoVerificationError).code).toBe('E_JWKS_UNAVAILABLE');
      }
    }
  });

  it('compares thumbprints in constant time, failing closed on malformed input', () => {
    const thumb = jwkThumbprint(rsaKey.jwk as SsoJwk);
    expect(matchesJwkThumbprint(rsaKey.jwk as SsoJwk, thumb)).toBe(true);
    const altered = `${thumb.slice(0, 63)}${thumb.endsWith('0') ? '1' : '0'}`;
    expect(matchesJwkThumbprint(rsaKey.jwk as SsoJwk, altered)).toBe(false);
    expect(matchesJwkThumbprint(rsaKey.jwk as SsoJwk, 'short')).toBe(false);
    expect(matchesJwkThumbprint(ecKey.jwk as SsoJwk, thumb)).toBe(false);
    expect(matchesJwkThumbprint({ kty: 'oct' } as SsoJwk, thumb)).toBe(false);
  });
});

describe('validateJwksDocument', () => {
  it('accepts a well-formed document, preserving extra members in a frozen copy', () => {
    const input = { keys: [{ kty: 'RSA', n: 'n', e: 'e', kid: 'k1', x5t: 'extra' }] };
    const doc = validateJwksDocument(input);
    expect(doc.keys).toHaveLength(1);
    expect(doc.keys[0]!['x5t']).toBe('extra');
    expect(Object.isFrozen(doc)).toBe(true);
    expect(Object.isFrozen(doc.keys)).toBe(true);
    expect(Object.isFrozen(doc.keys[0])).toBe(true);
    expect(validateJwksDocument({ keys: [] }).keys).toEqual([]);
  });

  it('rejects every malformed document shape with E_JWKS_UNAVAILABLE', () => {
    const bad: unknown[] = [
      null,
      'string',
      42,
      [],
      {},
      { keys: 'not-array' },
      { keys: [null] },
      { keys: ['key'] },
      { keys: [[]] },
      { keys: [{}] },
      { keys: [{ kty: '' }] },
      { keys: [{ kty: 7 }] },
    ];
    for (const value of bad) {
      expect(() => validateJwksDocument(value)).toThrowError(SsoVerificationError);
      try {
        validateJwksDocument(value);
      } catch (error) {
        expect((error as SsoVerificationError).code).toBe('E_JWKS_UNAVAILABLE');
      }
    }
    for (const field of ['kid', 'alg', 'use', 'crv', 'n', 'e', 'x', 'y']) {
      expect(() => validateJwksDocument({ keys: [{ kty: 'RSA', [field]: 3 }] })).toThrowError(/not a string/);
    }
  });
});

describe('StaticJwksSource', () => {
  it('publishes a frozen snapshot of the keys it was given', async () => {
    const keys: SsoJwk[] = [{ kty: 'RSA', n: 'n', e: 'e', kid: 'k1' }];
    const source = new StaticJwksSource(keys);
    keys[0] = { kty: 'RSA', n: 'mutated', e: 'e', kid: 'k1' };
    const doc = await source.fetchJwks();
    expect(doc.keys).toHaveLength(1);
    expect(doc.keys[0]!.n).toBe('n');
    expect(Object.isFrozen(doc.keys)).toBe(true);
    expect(Object.isFrozen(doc.keys[0])).toBe(true);
  });
});

describe('HttpJwksSource over a real local HTTP server', () => {
  let server: Server;
  let baseUrl: string;
  const seenHeaders: IncomingMessage['headers'][] = [];

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      seenHeaders.push(req.headers);
      const url = req.url ?? '/';
      if (url === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(FIXTURE.jwks));
        return;
      }
      if (url === '/status500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
        return;
      }
      if (url === '/notjson') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('not json at all');
        return;
      }
      if (url === '/baddoc') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: 'nope' }));
        return;
      }
      if (url === '/slow') {
        const timer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(FIXTURE.jwks));
          }
        }, 500);
        timer.unref();
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('fetches and validates a JWKS document through the default fetch path', async () => {
    const source = new HttpJwksSource({ url: `${baseUrl}/jwks` });
    const doc = await source.fetchJwks();
    expect(doc.keys.map((key) => key['kid'])).toEqual(['k1', 'e1']);
  });

  it('passes custom headers and honours an injected fetch implementation', async () => {
    const source = new HttpJwksSource({
      url: `${baseUrl}/jwks`,
      fetch: globalThis.fetch as unknown as ConstructorParameters<typeof HttpJwksSource>[0]['fetch'],
      headers: { 'x-db-stack': 'jwks-test' },
    });
    const doc = await source.fetchJwks();
    expect(doc.keys.length).toBeGreaterThan(0);
    expect(seenHeaders.some((headers) => headers['x-db-stack'] === 'jwks-test')).toBe(true);
  });

  it('maps a non-2xx response to E_JWKS_UNAVAILABLE naming the status', async () => {
    const source = new HttpJwksSource({ url: `${baseUrl}/status500` });
    await expect(source.fetchJwks()).rejects.toMatchObject({
      code: 'E_JWKS_UNAVAILABLE',
      detail: 'JWKS endpoint answered HTTP 500',
    });
  });

  it('maps a non-JSON body to E_JWKS_UNAVAILABLE', async () => {
    const source = new HttpJwksSource({ url: `${baseUrl}/notjson` });
    await expect(source.fetchJwks()).rejects.toMatchObject({
      code: 'E_JWKS_UNAVAILABLE',
      detail: 'JWKS endpoint did not return JSON',
    });
  });

  it('propagates a document validation refusal as E_JWKS_UNAVAILABLE', async () => {
    const source = new HttpJwksSource({ url: `${baseUrl}/baddoc` });
    await expect(source.fetchJwks()).rejects.toMatchObject({
      code: 'E_JWKS_UNAVAILABLE',
      detail: 'JWKS document has no keys array',
    });
  });

  it('aborts a slow endpoint after the configured timeout and fails closed', async () => {
    const source = new HttpJwksSource({ url: `${baseUrl}/slow`, timeoutMs: 25 });
    await expect(source.fetchJwks()).rejects.toMatchObject({
      code: 'E_JWKS_UNAVAILABLE',
      detail: 'JWKS endpoint could not be reached',
    });
  });

  it('fails closed when the endpoint refuses the connection', async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const source = new HttpJwksSource({ url: `http://127.0.0.1:${port}/jwks` });
    await expect(source.fetchJwks()).rejects.toMatchObject({
      code: 'E_JWKS_UNAVAILABLE',
      detail: 'JWKS endpoint could not be reached',
    });
  });
});

describe('JwksCache lifecycle', () => {
  const key = (kid: string): SsoJwk => ({ kty: 'RSA', n: 'n', e: 'e', kid, use: 'sig' });

  it('uses defaults when constructed with only a source', async () => {
    const source = new ScriptedSource(async () => ({ keys: [key('k1')] }));
    const cache = new JwksCache({ source });
    const resolved = await cache.resolve('k1');
    expect(resolved.kid).toBe('k1');
  });

  it('caches a resolved key for the TTL and refreshes after expiry', async () => {
    let now = 1_000;
    const source = new ScriptedSource(async (call) => ({
      keys: [{ ...key('k1'), n: call === 1 ? 'n1' : 'n2' }],
    }));
    const cache = new JwksCache({ source, ttlMs: 100, now: () => now });
    expect((await cache.resolve('k1')).n).toBe('n1');
    expect((await cache.resolve('k1')).n).toBe('n1');
    expect(source.calls).toBe(1);
    now += 101;
    expect((await cache.resolve('k1')).n).toBe('n2');
    expect(source.calls).toBe(2);
  });

  it('refreshes on an unknown kid and refuses it after the refresh', async () => {
    const source = new ScriptedSource(async () => ({ keys: [key('k1')] }));
    const cache = new JwksCache({ source });
    await expect(cache.resolve('missing')).rejects.toMatchObject({
      code: 'E_UNKNOWN_KID',
      detail: 'key id missing is not in the JWKS',
    });
    expect(source.calls).toBe(1);
  });

  it('honours the rotation grace window and drops a retired key once it expires', async () => {
    let now = 1_000;
    let doc: SsoJwk[] = [key('k1')];
    const source = new ScriptedSource(async () => ({ keys: doc }));
    const cache = new JwksCache({ source, ttlMs: 100, rotationGraceMs: 200, now: () => now });
    expect((await cache.resolve('k1')).kid).toBe('k1');
    doc = [key('k2')];
    now += 101;
    expect((await cache.resolve('k2')).kid).toBe('k2');
    expect(source.calls).toBe(2);
    // Inside the grace window the retired key still resolves.
    expect((await cache.resolve('k1')).kid).toBe('k1');
    expect(source.calls).toBe(3);
    // Repeated refreshes do not restart the grace clock for the retired key.
    now += 50;
    expect((await cache.resolve('k1')).kid).toBe('k1');
    now += 160;
    await expect(cache.resolve('k1')).rejects.toMatchObject({ code: 'E_UNKNOWN_KID' });
  });

  it('keeps the original retirement time across a refresh while the key stays retired', async () => {
    let now = 1_000;
    let doc: SsoJwk[] = [key('k1')];
    const source = new ScriptedSource(async () => ({ keys: doc }));
    const cache = new JwksCache({ source, ttlMs: 100, rotationGraceMs: 200, now: () => now });
    await cache.resolve('k1');
    doc = [key('k2')];
    now += 101;
    await cache.resolve('k2');
    // TTL refresh while k1 is still retired: retiredAt must not move forward.
    now += 101;
    await cache.resolve('k2');
    now = 1_000 + 101 + 201;
    await expect(cache.resolve('k1')).rejects.toMatchObject({ code: 'E_UNKNOWN_KID' });
  });

  it('returns a re-added key to the active set and forgets its retirement', async () => {
    let now = 1_000;
    let doc: SsoJwk[] = [key('k1')];
    const source = new ScriptedSource(async () => ({ keys: doc }));
    const cache = new JwksCache({ source, ttlMs: 100, rotationGraceMs: 150, now: () => now });
    await cache.resolve('k1');
    doc = [key('k2')];
    now += 101;
    await cache.resolve('k2');
    doc = [key('k2'), key('k1')];
    now += 101;
    expect((await cache.resolve('k1')).kid).toBe('k1');
    // Retire it again: the fresh retirement grants a full grace window.
    doc = [key('k2')];
    now += 101;
    await cache.resolve('k2');
    expect((await cache.resolve('k1')).kid).toBe('k1');
  });

  it('shares one in-flight fetch between concurrent resolve calls', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source = new ScriptedSource(async () => {
      await gate;
      return { keys: [key('k1')] };
    });
    const cache = new JwksCache({ source });
    const first = cache.resolve('k1');
    const second = cache.resolve('k1');
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((jwk) => jwk.kid)).toEqual(['k1', 'k1']);
    expect(source.calls).toBe(1);
  });

  it('wraps a non-SSO source failure as E_JWKS_UNAVAILABLE and retries later', async () => {
    const source = new ScriptedSource(async (call) => {
      if (call === 1) throw new Error('network down');
      return { keys: [key('k1')] };
    });
    const cache = new JwksCache({ source });
    await expect(cache.resolve('k1')).rejects.toMatchObject({
      code: 'E_JWKS_UNAVAILABLE',
      detail: 'JWKS source failed',
    });
    expect((await cache.resolve('k1')).kid).toBe('k1');
    expect(source.calls).toBe(2);
  });

  it('preserves the detail of a source that already throws SsoVerificationError', async () => {
    const source = new ScriptedSource(async () => {
      throw new SsoVerificationError('E_JWKS_UNAVAILABLE', 'upstream refused');
    });
    const cache = new JwksCache({ source });
    await expect(cache.resolve('k1')).rejects.toMatchObject({
      code: 'E_JWKS_UNAVAILABLE',
      detail: 'upstream refused',
    });
  });

  it('filters non-signature keys, keyless entries and unpinned keys', async () => {
    const pinned = jwkThumbprint(key('k1'));
    const source = new ScriptedSource(async () => ({
      keys: [
        key('k1'),
        { kty: 'RSA', n: 'n', e: 'e', kid: 'enc', use: 'enc' },
        { kty: 'RSA', n: 'n', e: 'e' },
        { kty: 'RSA', n: 'n', e: 'e', kid: '' },
        { ...key('k2'), n: 'unpinned-n' },
      ],
    }));
    const cache = new JwksCache({ source, pinnedThumbprints: [pinned] });
    expect((await cache.resolve('k1')).kid).toBe('k1');
    await expect(cache.resolve('enc')).rejects.toMatchObject({ code: 'E_UNKNOWN_KID' });
    await expect(cache.resolve('k2')).rejects.toMatchObject({ code: 'E_UNKNOWN_KID' });
  });
});

describe('SsoVerifier shared conformance vectors', () => {
  it('ships version 1 with a unique, complete vector set', () => {
    expect(SSO_CONFORMANCE_VERSION).toBe(1);
    expect(SSO_CONFORMANCE_VECTORS.length).toBeGreaterThanOrEqual(22);
    const ids = SSO_CONFORMANCE_VECTORS.map((vector) => vector.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(FIXTURE.identityClaims).toMatchObject({
      iss: FIXTURE.expectedIssuer,
      aud: FIXTURE.expectedAudience,
      sub: 'user-1',
    });
  });

  for (const vector of SSO_CONFORMANCE_VECTORS) {
    it(`vector ${vector.id}: ${vector.description}`, async () => {
      const jwks = vector.jwks === 'rotated' ? FIXTURE.rotatedJwks : FIXTURE.jwks;
      const verifier = verifierFor(jwks.keys);
      const result = await verifier.verify({
        token: vector.token,
        nowMs: FIXTURE.nowMs,
        expectedIssuer: FIXTURE.expectedIssuer,
        expectedAudience: FIXTURE.expectedAudience,
        algorithms: vector.algorithms ?? FIXTURE.algorithms,
        ...(vector.clockSkewSeconds === undefined ? {} : { clockSkewSeconds: vector.clockSkewSeconds }),
      });
      if (vector.expect.ok) {
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.principal.principalId).toBe(`${FIXTURE.expectedIssuer}|user-1`);
        expect(result.principal.subject).toBe('user-1');
        expect(result.principal.issuer).toBe(FIXTURE.expectedIssuer);
        const decoded = JSON.parse(Buffer.from(vector.token.split('.')[1]!, 'base64url').toString('utf8')) as Record<
          string,
          unknown
        >;
        expect(result.principal.claims).toEqual(decoded);
        expect(result.principal.claimsDigest).toBe(ssoClaimsDigest(decoded));
        expect(result.principal.expiresAt).toBe((decoded['exp'] as number) * 1000);
        const header = JSON.parse(Buffer.from(vector.token.split('.')[0]!, 'base64url').toString('utf8')) as {
          alg: string;
          kid: string;
        };
        expect(result.principal.verifiedWith).toEqual({ kid: header.kid, alg: header.alg });
      } else {
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toBeInstanceOf(SsoVerificationError);
        expect(result.error.code).toBe(vector.expect.code);
      }
    });
  }

  it('returns the complete 14-claim principal for the canonical RS256 token', async () => {
    const vector = SSO_CONFORMANCE_VECTORS.find((entry) => entry.id === 'valid-rs256')!;
    const result = await verifierFor(FIXTURE.jwks.keys).verify(verifyingRequest(vector.token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.principal.claims).toEqual(FIXTURE.identityClaims);
    expect(Object.keys(result.principal.claims)).toHaveLength(14);
    expect(result.principal.claimsDigest).toBe(ssoClaimsDigest(FIXTURE.identityClaims));
    expect(result.principal.claimsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(result.principal)).toBe(true);
    expect(Object.isFrozen(result.principal.claims)).toBe(true);
    expect(Object.isFrozen(result.principal.verifiedWith)).toBe(true);
  });

  it('freezes the audience array of a multi-audience principal', async () => {
    const vector = SSO_CONFORMANCE_VECTORS.find((entry) => entry.id === 'valid-aud-array')!;
    const result = await verifierFor(FIXTURE.jwks.keys).verify(verifyingRequest(vector.token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Array.isArray(result.principal.audience)).toBe(true);
    expect(result.principal.audience).toContain(FIXTURE.expectedAudience);
    expect(Object.isFrozen(result.principal.audience)).toBe(true);
  });
});

describe('SsoVerifier edge refusals', () => {
  const validToken = (claims: Record<string, unknown> = BASE_CLAIMS) => makeToken(claims);

  it('refuses a non-string token and reports an empty shape', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const result = await verifier.verify(verifyingRequest(42 as unknown as string));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('E_MALFORMED_TOKEN');
    expect(result.error.shape).toEqual({ segments: 0, alg: null, kid: null, bytes: 0 });
  });

  it('refuses a non-finite or non-numeric clock', async () => {
    const verifier = verifierFor(RSA_KEYS);
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, '1000' as unknown as number]) {
      const result = await verifier.verify(verifyingRequest(validToken(), { nowMs }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe('E_MALFORMED_TOKEN');
      expect(result.error.shape.segments).toBe(3);
    }
  });

  it('refuses every malformed compact JWS shape', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'rk1' }));
    const payload = b64url(JSON.stringify(BASE_CLAIMS));
    const badTokens: string[] = [
      'two.parts',
      'a.b.c.d',
      `${header}.${payload}.sig$bad`,
      `.${payload}.sig`,
      `${header}..sig`,
      `${b64url('{not json')}.${payload}.sig`,
      `${header}.${b64url('{not json')}.sig`,
      `${b64url(JSON.stringify(['array']))}.${payload}.sig`,
      `${b64url(JSON.stringify(null))}.${payload}.sig`,
      `${header}.${b64url(JSON.stringify(['array']))}.sig`,
      `${header}.${b64url('null')}.sig`,
      `${b64url(JSON.stringify({ typ: 'JWT' }))}.${payload}.sig`,
      `${b64url(JSON.stringify({ alg: 5 }))}.${payload}.sig`,
      `${b64url(JSON.stringify({ alg: '' }))}.${payload}.sig`,
      `${b64url(JSON.stringify({ alg: 'RS256', kid: 9 }))}.${payload}.sig`,
    ];
    for (const token of badTokens) {
      const result = await verifier.verify(verifyingRequest(token));
      expect(result.ok, token).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe('E_MALFORMED_TOKEN');
    }
  });

  it('refuses a token when the request has no algorithm allow-list', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const result = await verifier.verify(verifyingRequest(validToken(), { algorithms: undefined }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('E_ALGORITHM_NOT_ALLOWED');
  });

  it('refuses symmetric and unsigned algorithms even if a caller lists them', async () => {
    const verifier = verifierFor(RSA_KEYS);
    for (const alg of ['HS256', 'none', 'RS512']) {
      const token = makeToken(BASE_CLAIMS, { alg });
      const result = await verifier.verify(verifyingRequest(token, { algorithms: [alg] }));
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe('E_ALGORITHM_NOT_ALLOWED');
    }
  });

  it('refuses a token without a kid and one whose kid is unknown', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const noKid = await verifier.verify(verifyingRequest(makeToken(BASE_CLAIMS, { kid: null })));
    expect(noKid.ok).toBe(false);
    if (!noKid.ok) {
      expect(noKid.error.code).toBe('E_UNKNOWN_KID');
      expect(noKid.error.shape.kid).toBeNull();
    }
    const unknown = await verifier.verify(verifyingRequest(makeToken(BASE_CLAIMS, { kid: 'nope' })));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('E_UNKNOWN_KID');
      expect(unknown.error.shape.kid).toBe('nope');
    }
  });

  it('maps a failing JWKS source to E_JWKS_UNAVAILABLE while keeping the token shape', async () => {
    const source: JwksSource = {
      async fetchJwks() {
        throw new Error('down');
      },
    };
    const verifier = new SsoVerifier({ jwks: source });
    const token = validToken();
    const result = await verifier.verify(verifyingRequest(token));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('E_JWKS_UNAVAILABLE');
    expect(result.error.shape).toEqual({
      segments: 3,
      alg: 'RS256',
      kid: 'rk1',
      bytes: Buffer.byteLength(token, 'utf8'),
    });
  });

  it('refuses a key published for another algorithm and accepts a matching one', async () => {
    const token = validToken();
    const mismatched = verifierFor([{ ...rsaKey.jwk, alg: 'PS256' }]);
    const bad = await mismatched.verify(verifyingRequest(token));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('E_ALGORITHM_NOT_ALLOWED');
    const matching = verifierFor([{ ...rsaKey.jwk, alg: 'RS256' }]);
    expect((await matching.verify(verifyingRequest(token))).ok).toBe(true);
  });

  it('refuses a key whose type cannot verify the algorithm', async () => {
    const rsaForEs = verifierFor(RSA_KEYS);
    const esToken = makeToken(BASE_CLAIMS, { alg: 'ES256', kid: 'rk1', key: rsaKey });
    const esResult = await rsaForEs.verify(verifyingRequest(esToken));
    expect(esResult.ok).toBe(false);
    if (!esResult.ok) expect(esResult.error.code).toBe('E_BAD_SIGNATURE');

    const ecForRs = verifierFor([ecKey.jwk]);
    const rsToken = makeToken(BASE_CLAIMS, { kid: 'ek1', key: ecKey });
    const rsResult = await ecForRs.verify(verifyingRequest(rsToken));
    expect(rsResult.ok).toBe(false);
    if (!rsResult.ok) expect(rsResult.error.code).toBe('E_BAD_SIGNATURE');
  });

  it('refuses an empty signature, a wrong signature and an unloadable JWK', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const token = validToken();
    const [h, p] = token.split('.');
    const emptySignature = `${h}.${p}.`;
    const emptyResult = await verifier.verify(verifyingRequest(emptySignature));
    expect(emptyResult.ok).toBe(false);
    if (!emptyResult.ok) expect(emptyResult.error.code).toBe('E_BAD_SIGNATURE');

    const otherRsa = generateRsa('rk1');
    const foreign = makeToken(BASE_CLAIMS, { key: otherRsa });
    const foreignResult = await verifier.verify(verifyingRequest(foreign));
    expect(foreignResult.ok).toBe(false);
    if (!foreignResult.ok) expect(foreignResult.error.code).toBe('E_BAD_SIGNATURE');

    const unloadable = verifierFor([{ kty: 'RSA', kid: 'rk1', n: '!!!', e: 'AQAB' }]);
    const unloadableResult = await unloadable.verify(verifyingRequest(token));
    expect(unloadableResult.ok).toBe(false);
    if (!unloadableResult.ok) expect(unloadableResult.error.code).toBe('E_BAD_SIGNATURE');

    const malformedEc = verifierFor([{ kty: 'EC', crv: 'P-256', kid: 'ek1', x: 'AA', y: 'AA' }]);
    const esToken = makeToken(BASE_CLAIMS, { alg: 'ES256', kid: 'ek1' });
    const malformedEcResult = await malformedEc.verify(verifyingRequest(esToken));
    expect(malformedEcResult.ok).toBe(false);
    if (!malformedEcResult.ok) expect(malformedEcResult.error.code).toBe('E_BAD_SIGNATURE');
  });

  it('enforces exp as a numeric claim and honours the clock skew', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const noExp = { ...BASE_CLAIMS } as Record<string, unknown>;
    delete noExp['exp'];
    const missing = await verifier.verify(verifyingRequest(makeToken(noExp)));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('E_MALFORMED_TOKEN');

    const stringExp = makeToken({ ...BASE_CLAIMS, exp: '1800000300' });
    const badExp = await verifier.verify(verifyingRequest(stringExp));
    expect(badExp.ok).toBe(false);
    if (!badExp.ok) expect(badExp.error.code).toBe('E_MALFORMED_TOKEN');

    const atExpiry = makeToken({ ...BASE_CLAIMS, exp: NOW_MS / 1000 });
    const expired = await verifier.verify(verifyingRequest(atExpiry));
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error.code).toBe('E_TOKEN_EXPIRED');

    const skewed = await verifier.verify(verifyingRequest(atExpiry, { clockSkewSeconds: 5 }));
    expect(skewed.ok).toBe(true);

    const negativeSkew = await verifier.verify(verifyingRequest(atExpiry, { clockSkewSeconds: -5 }));
    expect(negativeSkew.ok).toBe(false);
    if (!negativeSkew.ok) expect(negativeSkew.error.code).toBe('E_TOKEN_EXPIRED');

    const nonNumericSkew = await verifier.verify(
      verifyingRequest(atExpiry, { clockSkewSeconds: '5' as unknown as number }),
    );
    expect(nonNumericSkew.ok).toBe(false);
    if (!nonNumericSkew.ok) expect(nonNumericSkew.error.code).toBe('E_TOKEN_EXPIRED');
  });

  it('enforces nbf as an optional numeric claim within skew', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const future = makeToken({ ...BASE_CLAIMS, nbf: NOW_MS / 1000 + 60 });
    const notYet = await verifier.verify(verifyingRequest(future));
    expect(notYet.ok).toBe(false);
    if (!notYet.ok) expect(notYet.error.code).toBe('E_TOKEN_NOT_YET_VALID');

    const withinSkew = await verifier.verify(verifyingRequest(future, { clockSkewSeconds: 60 }));
    expect(withinSkew.ok).toBe(true);

    const malformedNbf = makeToken({ ...BASE_CLAIMS, nbf: 'soon' });
    const malformed = await verifier.verify(verifyingRequest(malformedNbf));
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error.code).toBe('E_MALFORMED_TOKEN');
  });

  it('enforces issuer, audience and subject claims', async () => {
    const verifier = verifierFor(RSA_KEYS);
    const wrongIssuer = await verifier.verify(
      verifyingRequest(makeToken({ ...BASE_CLAIMS, iss: 'https://evil.example' })),
    );
    expect(wrongIssuer.ok).toBe(false);
    if (!wrongIssuer.ok) expect(wrongIssuer.error.code).toBe('E_ISSUER_MISMATCH');

    for (const aud of ['other', ['other', 'third'], ['db-stack', 7], ['other', 'db-stack'], 42, undefined]) {
      const token = makeToken({ ...BASE_CLAIMS, aud });
      const result = await verifier.verify(verifyingRequest(token));
      if (Array.isArray(aud) && aud.includes('db-stack')) {
        expect(result.ok).toBe(true);
      } else {
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('E_AUDIENCE_MISMATCH');
      }
    }

    for (const sub of [undefined, '', 42]) {
      const claims = { ...BASE_CLAIMS, sub };
      if (sub === undefined) delete claims['sub'];
      const token = makeToken(claims);
      const result = await verifier.verify(verifyingRequest(token));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('E_MISSING_SUBJECT');
    }
  });

  it('freezes nested claim structures', async () => {
    const nestedClaims = {
      ...BASE_CLAIMS,
      profile: { name: 'Alice', tags: ['one', { deep: true }] },
    };
    const verifier = verifierFor(RSA_KEYS);
    const result = await verifier.verify(verifyingRequest(makeToken(nestedClaims)));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const profile = result.principal.claims['profile'] as { tags: unknown[]; name: string };
    expect(profile.name).toBe('Alice');
    expect(Object.isFrozen(profile)).toBe(true);
    expect(Object.isFrozen(profile.tags)).toBe(true);
    expect(Object.isFrozen(profile.tags[1])).toBe(true);
  });

  it('reuses the cached JWKS across verification calls', async () => {
    let calls = 0;
    const source: JwksSource = {
      async fetchJwks() {
        calls += 1;
        return { keys: RSA_KEYS as SsoJwk[] };
      },
    };
    const verifier = new SsoVerifier({ jwks: source });
    const token = validToken();
    expect((await verifier.verify(verifyingRequest(token))).ok).toBe(true);
    expect((await verifier.verify(verifyingRequest(token))).ok).toBe(true);
    expect(calls).toBe(1);
  });

  it('forwards every cache option to the JWKS cache', async () => {
    let now = NOW_MS;
    const source = new ScriptedSource(async () => ({ keys: RSA_KEYS as SsoJwk[] }));
    const verifier = new SsoVerifier({
      jwks: source,
      ttlMs: 100,
      rotationGraceMs: 50,
      now: () => now,
      pinnedThumbprints: [jwkThumbprint(rsaKey.jwk as SsoJwk)],
    });
    const token = validToken();
    expect((await verifier.verify(verifyingRequest(token))).ok).toBe(true);
    expect((await verifier.verify(verifyingRequest(token))).ok).toBe(true);
    expect(source.calls).toBe(1);
    now += 101;
    expect((await verifier.verify(verifyingRequest(token))).ok).toBe(true);
    expect(source.calls).toBe(2);
  });

  it('consults an optional revocation hook and fails closed when it is unavailable', async () => {
    const token = validToken();
    const seen: Array<{ principalId: string; token: string }> = [];
    const active = verifierFor(RSA_KEYS, {
      revocation: async (context: SsoRevocationContext) => {
        seen.push({ principalId: context.principal.principalId, token: context.token });
        return 'active';
      },
    });
    expect((await active.verify(verifyingRequest(token))).ok).toBe(true);
    expect(seen).toEqual([{ principalId: `${FIXTURE.expectedIssuer}|user-1`, token }]);

    const revoked = verifierFor(RSA_KEYS, { revocation: () => 'revoked' });
    const revokedResult = await revoked.verify(verifyingRequest(token));
    expect(revokedResult.ok).toBe(false);
    if (!revokedResult.ok) {
      expect(revokedResult.error.code).toBe('E_TOKEN_REVOKED');
      expect(revokedResult.error.shape).toEqual({
        segments: 3,
        alg: 'RS256',
        kid: 'rk1',
        bytes: Buffer.byteLength(token, 'utf8'),
      });
    }

    const unavailable = verifierFor(RSA_KEYS, { revocation: () => 'unavailable' });
    const unavailableResult = await unavailable.verify(verifyingRequest(token));
    expect(unavailableResult.ok).toBe(false);
    if (!unavailableResult.ok) expect(unavailableResult.error.code).toBe('E_REVOCATION_UNAVAILABLE');

    const throwing = verifierFor(RSA_KEYS, {
      revocation: async () => {
        throw new Error('introspection endpoint down');
      },
    });
    const throwingResult = await throwing.verify(verifyingRequest(token));
    expect(throwingResult.ok).toBe(false);
    if (!throwingResult.ok) expect(throwingResult.error.code).toBe('E_REVOCATION_UNAVAILABLE');

    const malformed = verifierFor(RSA_KEYS, {
      revocation: () => 'maybe' as unknown as 'active',
    });
    const malformedResult = await malformed.verify(verifyingRequest(token));
    expect(malformedResult.ok).toBe(false);
    if (!malformedResult.ok) expect(malformedResult.error.code).toBe('E_REVOCATION_UNAVAILABLE');
  });

  it('computes a canonical claims digest independent of member order', () => {
    const a = { z: 1, a: { y: true, b: [1, 2] }, m: 'x' };
    const b = { m: 'x', a: { b: [1, 2], y: true }, z: 1 };
    expect(ssoClaimsDigest(a)).toBe(ssoClaimsDigest(b));
    expect(ssoClaimsDigest(a)).not.toBe(ssoClaimsDigest({ ...a, z: 2 }));
    expect(ssoClaimsDigest(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('describeTokenShape', () => {
  it('describes the wire shape without exposing content', () => {
    const token = makeToken(BASE_CLAIMS);
    const shape = describeTokenShape(token);
    expect(shape.segments).toBe(3);
    expect(shape.alg).toBe('RS256');
    expect(shape.kid).toBe('rk1');
    expect(shape.bytes).toBe(Buffer.byteLength(token, 'utf8'));
    expect(Object.keys(shape).sort()).toEqual(['alg', 'bytes', 'kid', 'segments']);
  });

  it('falls back to nulls for non-strings, wrong segment counts and bad headers', () => {
    expect(describeTokenShape(undefined)).toEqual({ segments: 0, alg: null, kid: null, bytes: 0 });
    expect(describeTokenShape(123)).toEqual({ segments: 0, alg: null, kid: null, bytes: 0 });
    expect(describeTokenShape('a.b')).toEqual({ segments: 2, alg: null, kid: null, bytes: 3 });
    expect(describeTokenShape('!!.e30.sig')).toEqual({ segments: 3, alg: null, kid: null, bytes: 10 });
    expect(describeTokenShape(`${b64url('not json')}.e30.sig`)).toEqual({
      segments: 3,
      alg: null,
      kid: null,
      bytes: Buffer.byteLength(`${b64url('not json')}.e30.sig`, 'utf8'),
    });
    expect(describeTokenShape(`${b64url('[]')}.e30.sig`).alg).toBeNull();
    expect(describeTokenShape(`${b64url(JSON.stringify({ alg: 1, kid: 2 }))}.e30.sig`)).toMatchObject({
      alg: null,
      kid: null,
    });
    expect(describeTokenShape(`${b64url(JSON.stringify({ alg: 'RS256' }))}.e30.sig`)).toMatchObject({
      alg: 'RS256',
      kid: null,
    });
    expect(describeTokenShape('').segments).toBe(1);
  });
});

describe('principalToSubject claim projection', () => {
  async function verifiedPrincipal(): Promise<SsoPrincipal> {
    const vector = SSO_CONFORMANCE_VECTORS.find((entry) => entry.id === 'valid-rs256')!;
    const result = await verifierFor(FIXTURE.jwks.keys).verify(verifyingRequest(vector.token));
    if (!result.ok) throw new Error('canonical vector must verify');
    return result.principal;
  }

  it('keeps every non-reserved claim with its original type and projects groups/roles', async () => {
    const principal = await verifiedPrincipal();
    const subject = principalToSubject(principal);
    expect(subject.type).toBe('principal');
    expect(subject.id).toBe(principal.principalId);
    expect(subject.principalId).toBe(principal.principalId);
    expect(subject.claimsDigest).toBe(principal.claimsDigest);
    expect(subject.groups).toEqual(['platform', 'secops']);
    expect(subject.roles).toEqual(['admin', 'auditor']);
    expect('tenant' in subject).toBe(false);
    expect(Object.keys(subject.attributes).sort()).toEqual(
      ['clearance', 'costCenter', 'department', 'email', 'employeeId', 'manager', 'region', 'roles', 'groups'].sort(),
    );
    expect(subject.attributes).toMatchObject({
      email: 'alice@example.test',
      department: 'platform',
      region: 'eu',
      clearance: 'restricted',
      employeeId: 'E-1042',
      costCenter: 'CC-77',
      manager: 'user-0',
      roles: ['admin', 'auditor'],
      groups: ['platform', 'secops'],
    });
    for (const claim of RESERVED_CLAIMS) {
      expect(subject.attributes).not.toHaveProperty(claim);
    }
  });

  it('honours caller-supplied reserved, tenant, groups and roles claims', async () => {
    const principal = await verifiedPrincipal();
    const subject = principalToSubject(principal, {
      reservedClaims: ['email', 'department'],
      tenantClaim: 'region',
      groupsClaim: 'roles',
      rolesClaim: 'groups',
    });
    expect(subject.attributes).not.toHaveProperty('email');
    expect(subject.attributes).not.toHaveProperty('department');
    expect(subject.attributes['region']).toBe('eu');
    expect(subject.groups).toEqual(['admin', 'auditor']);
    expect(subject.roles).toEqual(['platform', 'secops']);
    expect(subject.tenant).toBe('eu');
  });

  it('normalises list claims: strings, mixed arrays, empty and non-list values', async () => {
    const principal = await verifiedPrincipal();
    const withClaims = (claims: Record<string, unknown>): SsoPrincipal => ({
      ...principal,
      claims,
      claimsDigest: ssoClaimsDigest(claims),
    });

    const stringGroups = principalToSubject(withClaims({ groups: 'single', roles: '' }));
    expect(stringGroups.groups).toEqual(['single']);
    expect(stringGroups.roles).toEqual([]);

    const mixed = principalToSubject(withClaims({ groups: ['a', 42, 'b', null], roles: 7 }));
    expect(mixed.groups).toEqual(['a', 'b']);
    expect(mixed.roles).toEqual([]);

    const emptyTenant = principalToSubject(withClaims({ tenant: '' }));
    expect('tenant' in emptyTenant).toBe(false);
    const numericTenant = principalToSubject(withClaims({ tenant: 12 }));
    expect('tenant' in numericTenant).toBe(false);
    const explicitTenant = principalToSubject(withClaims({ tenant: 'tenant-9' }));
    expect(explicitTenant.tenant).toBe('tenant-9');
  });

  it('is deterministic for claim sets with different member order', async () => {
    const principal = await verifiedPrincipal();
    const reversed: Record<string, unknown> = {};
    for (const key of Object.keys(principal.claims).reverse()) reversed[key] = principal.claims[key];
    const first = principalToSubject(principal);
    const second = principalToSubject({
      ...principal,
      claims: reversed,
      claimsDigest: ssoClaimsDigest(reversed),
    });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(second.attributes).not.toBe(first.attributes);
  });

  it('is assignable to a DecisionRequest subject', async () => {
    const principal = await verifiedPrincipal();
    const subject = principalToSubject(principal);
    const request: DecisionRequest = {
      subject,
      resource: { type: 'novadb.table', id: 'orders', attributes: {} },
      action: 'novadb.table:read',
      context: {},
    };
    expect(request.subject.attributes['department']).toBe('platform');
    expect(request.subject.groups).toContain('platform');
  });
});
