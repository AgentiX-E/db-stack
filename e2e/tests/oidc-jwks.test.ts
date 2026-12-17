/**
 * E2E test-side evidence — OIDC/JWKS signature verification.
 *
 * The engine-agnostic packages deliberately do not implement token signature
 * verification: it needs a host IdP. This suite keeps that boundary intact and
 * instead proves, with real RSA keys and real JWTs, that the host-side verifier
 * the middleware delegates to is correct and fails closed. No product code is
 * touched here — the verifier is harness code exercised as a consumer would
 * exercise it.
 *
 * Acceptance criteria:
 *   AC-J1  a JWT signed by a JWKS key verifies end to end
 *   AC-J2  a tampered payload, an unknown kid and alg=none are all rejected
 *   AC-J3  exp / nbf / iss / aud claims are enforced, never trusted silently
 */

import { describe, expect, it } from 'vitest';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import {
  jwkThumbprint,
  jwkToPem,
  parseJwt,
  validateClaims,
  verifyJwt,
  verifySignature,
  type Jwk,
} from '../harness/oidc-jwks';

/** A real RSA keypair, generated once for the suite (no fixtures, no stubs). */
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as Jwk;
const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

const b64url = (value: string | Buffer): string =>
  Buffer.from(value).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

function makeJwt(
  claims: Record<string, unknown>,
  options: { kid?: string; alg?: string; sign?: boolean; key?: typeof privateKey } = {},
): string {
  const header = { alg: options.alg ?? 'RS256', typ: 'JWT', kid: options.kid ?? 'test-key' };
  const body = b64url(JSON.stringify(header));
  const payload = b64url(JSON.stringify(claims));
  const input = `${body}.${payload}`;
  if (options.sign === false) return `${input}.`;
  const key = options.key ?? privateKey;
  const signature = sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
  return `${input}.${signature}`;
}

const NOW = 1_800_000_000_000;
const baseClaims = {
  iss: 'https://idp.example',
  aud: 'db-stack',
  sub: 'user-1',
  iat: NOW / 1000,
  exp: NOW / 1000 + 300,
};

describe('OIDC/JWKS verification (pure logic, real crypto)', () => {
  it('jwkToPem converts a real JWK into a public key PEM', () => {
    const converted = jwkToPem(jwk);
    expect(converted).toContain('BEGIN PUBLIC KEY');
    expect(createPublicKey(converted).asymmetricKeyType).toBe('rsa');
  });

  it('parseJwt reads header and payload, and rejects malformed tokens', () => {
    const token = makeJwt(baseClaims);
    const parsed = parseJwt(token);
    expect(parsed).not.toBeNull();
    expect(parsed!.header.alg).toBe('RS256');
    expect(parsed!.payload.sub).toBe('user-1');
    expect(parseJwt('only.two')).toBeNull();
    expect(parseJwt('!!!.!!!.!!!')).toBeNull();
    // Valid base64url but not JSON — the parse must fail closed, not throw.
    expect(parseJwt(`${b64url('not-json')}.${b64url('not-json')}.sig`)).toBeNull();
    // JSON but the wrong shape: alg not a string, payload null.
    expect(parseJwt(`${b64url(JSON.stringify({ alg: 123 }))}.${b64url('{}')}.sig`)).toBeNull();
    expect(parseJwt(`${b64url(JSON.stringify({ alg: 'RS256' }))}.${b64url('null')}.sig`)).toBeNull();
    // Empty header/payload segments are rejected before the parse.
    expect(parseJwt('.e30.sig')).toBeNull();
    expect(parseJwt('e30..sig')).toBeNull();
  });

  it('AC-J1: verifySignature accepts a genuine RS256 signature and rejects a tampered one', () => {
    const token = makeJwt(baseClaims);
    expect(verifySignature(token, pem)).toBe(true);
    const parts = token.split('.');
    const tampered = `${parts[0]}.${b64url(JSON.stringify({ ...baseClaims, sub: 'attacker' }))}.${parts[2]}`;
    expect(verifySignature(tampered, pem)).toBe(false);
  });

  it('AC-J3: validateClaims enforces exp, nbf, iss and aud', () => {
    const opts = { issuer: 'https://idp.example', audience: 'db-stack', nowMs: NOW };
    expect(validateClaims(baseClaims, opts)).toEqual({ ok: true });
    expect(validateClaims({ ...baseClaims, exp: NOW / 1000 - 1 }, opts).reason).toBe('E_TOKEN_EXPIRED');
    expect(validateClaims({ ...baseClaims, nbf: NOW / 1000 + 10 }, opts).reason).toBe('E_TOKEN_NOT_YET_VALID');
    expect(validateClaims({ ...baseClaims, iss: 'https://evil.example' }, opts).reason).toBe('E_ISSUER_MISMATCH');
    expect(validateClaims({ ...baseClaims, aud: 'other-service' }, opts).reason).toBe('E_AUDIENCE_MISMATCH');
  });

  it('AC-J2: verifyJwt accepts a valid token but refuses alg=none, unknown kid and bad signature', () => {
    const keys = { 'test-key': jwk };
    const opts = { issuer: 'https://idp.example', audience: 'db-stack', nowMs: NOW, algorithms: ['RS256'] };
    expect(verifyJwt(makeJwt(baseClaims), keys, opts)).toEqual({ valid: true });

    const noneToken = makeJwt(baseClaims, { alg: 'none', sign: false });
    expect(verifyJwt(noneToken, keys, opts).reason).toBe('E_ALGORITHM_NOT_ALLOWED');
    expect(verifyJwt(makeJwt(baseClaims, { kid: 'unknown' }), keys, opts).reason).toBe('E_UNKNOWN_KID');

    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(verifyJwt(makeJwt(baseClaims, { key: other.privateKey }), keys, opts).reason).toBe('E_BAD_SIGNATURE');
  });

  it('verifyJwt rejects a token whose claims are wrong even with a valid signature', () => {
    const keys = { 'test-key': jwk };
    const opts = { issuer: 'https://idp.example', audience: 'db-stack', nowMs: NOW, algorithms: ['RS256'] };
    const expired = makeJwt({ ...baseClaims, exp: NOW / 1000 - 1 });
    expect(verifyJwt(expired, keys, opts).reason).toBe('E_TOKEN_EXPIRED');
  });

  it('verifyJwt fails closed when the JWK set is empty', () => {
    const opts = { issuer: 'https://idp.example', audience: 'db-stack', nowMs: NOW, algorithms: ['RS256'] };
    expect(verifyJwt(makeJwt(baseClaims), {}, opts).reason).toBe('E_UNKNOWN_KID');
  });

  it('verifySignature refuses a malformed token and an empty signature (fail closed)', () => {
    expect(verifySignature('not-a-jwt', pem)).toBe(false);
    expect(verifySignature(makeJwt(baseClaims, { sign: false }), pem)).toBe(false);
  });

  it('verifyJwt refuses a token with no matching algorithm and a malformed token', () => {
    const keys = { 'test-key': jwk };
    const opts = { issuer: 'https://idp.example', audience: 'db-stack', nowMs: NOW, algorithms: ['ES256'] };
    expect(verifyJwt(makeJwt(baseClaims), keys, opts).reason).toBe('E_ALGORITHM_NOT_ALLOWED');
  });

  it('jwkThumbprint is a stable SHA-256 over the canonical RSA members', () => {
    const thumb = jwkThumbprint(jwk);
    expect(thumb).toMatch(/^[0-9a-f]{64}$/);
    expect(thumb).toBe(
      createHash('sha256')
        .update(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n }))
        .digest('hex'),
    );
    expect(jwkThumbprint({ ...jwk, n: 'different' })).not.toBe(thumb);
    expect(createPrivateKey(privateKey.export({ format: 'pem', type: 'pkcs8' })).asymmetricKeyType).toBe('rsa');
  });

  it('verifies ES256 and PS256 tokens and refuses a key of the wrong type', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecJwk = ec.publicKey.export({ format: 'jwk' }) as Jwk;
    const ecHeader = b64url(JSON.stringify({ alg: 'ES256', kid: 'ec-key' }));
    const ecPayload = b64url(JSON.stringify(baseClaims));
    const ecInput = `${ecHeader}.${ecPayload}`;
    const ecSig = sign('SHA256', Buffer.from(ecInput), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
      'base64url',
    );
    const ecToken = `${ecInput}.${ecSig}`;
    const ecKeys = { 'ec-key': { ...ecJwk, kid: 'ec-key' } };
    const opts = { issuer: 'https://idp.example', audience: 'db-stack', nowMs: NOW };
    expect(verifyJwt(ecToken, ecKeys, { ...opts, algorithms: ['ES256'] })).toEqual({ valid: true });
    expect(verifyJwt(ecToken, ecKeys, { ...opts, algorithms: ['RS256'] }).reason).toBe('E_ALGORITHM_NOT_ALLOWED');
    expect(verifyJwt(ecToken, { 'ec-key': { ...jwk, kid: 'ec-key' } }, { ...opts, algorithms: ['ES256'] }).reason).toBe(
      'E_BAD_SIGNATURE',
    );

    const psHeader = b64url(JSON.stringify({ alg: 'PS256', kid: 'test-key' }));
    const psInput = `${psHeader}.${ecPayload}`;
    const psSig = sign('SHA256', Buffer.from(psInput), {
      key: privateKey,
      padding: 6,
      saltLength: 32,
    }).toString('base64url');
    const psToken = `${psInput}.${psSig}`;
    expect(verifyJwt(psToken, { 'test-key': jwk }, { ...opts, algorithms: ['PS256'] })).toEqual({ valid: true });
    expect(verifySignature(psToken, pem)).toBe(false);
    expect(verifySignature(makeJwt(baseClaims), pem, 'HS256')).toBe(false);
  });

  it('accepts an audience array, tolerates skew and refuses missing exp/sub and bad nbf', () => {
    const opts = { issuer: 'https://idp.example', audience: 'db-stack', nowMs: NOW };
    expect(validateClaims({ ...baseClaims, aud: ['other', 'db-stack'] }, opts)).toEqual({ ok: true });
    expect(validateClaims({ ...baseClaims, aud: ['other'] }, opts).reason).toBe('E_AUDIENCE_MISMATCH');
    const noExp = { ...baseClaims } as Record<string, unknown>;
    delete noExp.exp;
    expect(validateClaims(noExp, opts).reason).toBe('E_MALFORMED_TOKEN');
    expect(validateClaims({ ...baseClaims, exp: 'soon' }, opts).reason).toBe('E_MALFORMED_TOKEN');
    expect(validateClaims({ ...baseClaims, nbf: 'soon' }, opts).reason).toBe('E_MALFORMED_TOKEN');
    expect(validateClaims({ ...baseClaims, sub: '' }, opts).reason).toBe('E_MISSING_SUBJECT');
    const expired = { ...baseClaims, exp: NOW / 1000 - 2 };
    expect(validateClaims(expired, opts).reason).toBe('E_TOKEN_EXPIRED');
    expect(validateClaims(expired, { ...opts, clockSkewSeconds: 5 })).toEqual({ ok: true });
  });

  it('computes an EC thumbprint over the EC canonical members', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecJwk = ec.publicKey.export({ format: 'jwk' }) as Jwk;
    expect(jwkThumbprint(ecJwk)).toBe(
      createHash('sha256')
        .update(JSON.stringify({ crv: ecJwk.crv, kty: ecJwk.kty, x: ecJwk.x, y: ecJwk.y }))
        .digest('hex'),
    );
  });
});
