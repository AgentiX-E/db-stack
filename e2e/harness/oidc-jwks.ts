/**
 * Host-side OIDC/JWKS verification primitives (test-side evidence only).
 *
 * The engine-agnostic packages do not verify token signatures: that needs a
 * host IdP. These functions are the verifier a host would call, built from
 * node:crypto with real RSA and P-256 keys. They are kept in the harness so the
 * product boundary stays intact while the Runner can still prove, with real
 * JWTs, that verification fails closed. No fixtures, no mocks, no product
 * imports: the shared conformance vectors are data passed in by the caller.
 */

import { createHash, createPublicKey, verify } from 'node:crypto';

/** The subset of a JSON Web Key this host verifier needs (RSA or EC public key). */
export interface Jwk {
  kty: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  kid?: string;
  alg?: string;
  use?: string;
}

export interface ParsedJwt {
  header: { alg: string; typ?: string; kid?: string };
  payload: Record<string, unknown>;
  signature: string;
  signingInput: string;
}

export interface ClaimOptions {
  issuer: string;
  audience: string;
  nowMs: number;
  /** Clock skew tolerated for exp/nbf, in seconds (default 0). */
  clockSkewSeconds?: number;
}

export interface VerifyOptions extends ClaimOptions {
  algorithms: readonly string[];
}

export type ClaimResult = { ok: boolean; reason?: ClaimFailure };
export type ClaimFailure =
  | 'E_MALFORMED_TOKEN'
  | 'E_TOKEN_EXPIRED'
  | 'E_TOKEN_NOT_YET_VALID'
  | 'E_ISSUER_MISMATCH'
  | 'E_AUDIENCE_MISMATCH'
  | 'E_MISSING_SUBJECT';

export type VerifyResult = { valid: boolean; reason?: VerifyFailure };
export type VerifyFailure =
  'E_MALFORMED_TOKEN' | 'E_ALGORITHM_NOT_ALLOWED' | 'E_UNKNOWN_KID' | 'E_BAD_SIGNATURE' | ClaimFailure;

const BASE64URL = /^[A-Za-z0-9_-]*$/;

/** Parse a compact JWS into its three parts, rejecting anything not in base64url. */
export function parseJwt(token: string): ParsedJwt | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  if (!BASE64URL.test(headerPart) || !BASE64URL.test(payloadPart) || !BASE64URL.test(signaturePart)) return null;
  if (headerPart.length === 0 || payloadPart.length === 0) return null;

  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as ParsedJwt['header'];
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (header === null || typeof header !== 'object' || Array.isArray(header)) return null;
    if (typeof header.alg !== 'string' || typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return null;
    }
    return { header, payload, signature: signaturePart, signingInput: `${headerPart}.${payloadPart}` };
  } catch {
    return null;
  }
}

/** Convert an RSA or EC JWK to a SPKI PEM public key a verifier can load. */
export function jwkToPem(jwk: Jwk): string {
  const key =
    jwk.kty === 'EC' ? { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } : { kty: jwk.kty, n: jwk.n, e: jwk.e };
  return createPublicKey({ key, format: 'jwk' }).export({ format: 'pem', type: 'spki' }).toString();
}

/**
 * Verify the signature over the signing input for the named algorithm (default
 * RS256). Never trusts claims here, and never throws on malformed input.
 */
export function verifySignature(token: string, pem: string, alg = 'RS256'): boolean {
  const parsed = parseJwt(token);
  if (parsed === null || parsed.signature.length === 0) return false;
  if (parsed.header.alg !== alg) return false;
  const data = Buffer.from(parsed.signingInput, 'utf8');
  const signature = Buffer.from(parsed.signature, 'base64url');
  try {
    const key = createPublicKey(pem);
    if (alg === 'RS256') return verify('RSA-SHA256', data, key, signature);
    if (alg === 'PS256') return verify('RSA-SHA256', data, { key, padding: 6, saltLength: 32 }, signature);
    if (alg === 'ES256') return verify('SHA256', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
    return false;
  } catch {
    return false;
  }
}

/** Enforce exp / nbf / iss / aud / sub against a caller-supplied clock. */
export function validateClaims(payload: Record<string, unknown>, options: ClaimOptions): ClaimResult {
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return { ok: false, reason: 'E_MALFORMED_TOKEN' };
  }
  const skew =
    typeof options.clockSkewSeconds === 'number' &&
    Number.isFinite(options.clockSkewSeconds) &&
    options.clockSkewSeconds > 0
      ? options.clockSkewSeconds
      : 0;
  const nowSeconds = options.nowMs / 1000;
  if (nowSeconds >= payload.exp + skew) return { ok: false, reason: 'E_TOKEN_EXPIRED' };
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      return { ok: false, reason: 'E_MALFORMED_TOKEN' };
    }
    if (nowSeconds + skew < payload.nbf) return { ok: false, reason: 'E_TOKEN_NOT_YET_VALID' };
  }
  if (payload.iss !== options.issuer) return { ok: false, reason: 'E_ISSUER_MISMATCH' };
  const audience = payload.aud;
  const audienceOk =
    typeof audience === 'string'
      ? audience === options.audience
      : Array.isArray(audience) && audience.some((entry) => entry === options.audience);
  if (!audienceOk) return { ok: false, reason: 'E_AUDIENCE_MISMATCH' };
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    return { ok: false, reason: 'E_MISSING_SUBJECT' };
  }
  return { ok: true };
}

/**
 * Full fail-closed verification: algorithm allow-list, known kid, genuine
 * signature, then claims. Every rejection names its reason; nothing is
 * silently accepted. A JWK thumbprint is available to callers for pinning.
 */
export function verifyJwt(token: string, keys: Record<string, Jwk>, options: VerifyOptions): VerifyResult {
  const parsed = parseJwt(token);
  if (parsed === null) return { valid: false, reason: 'E_MALFORMED_TOKEN' };
  if (!options.algorithms.includes(parsed.header.alg)) {
    return { valid: false, reason: 'E_ALGORITHM_NOT_ALLOWED' };
  }
  const kid = parsed.header.kid;
  if (typeof kid !== 'string' || keys[kid] === undefined) return { valid: false, reason: 'E_UNKNOWN_KID' };
  if (!verifySignature(token, jwkToPem(keys[kid]!), parsed.header.alg)) {
    return { valid: false, reason: 'E_BAD_SIGNATURE' };
  }

  const claims = validateClaims(parsed.payload, options);
  if (!claims.ok) return { valid: false, reason: claims.reason };
  return { valid: true };
}

/** RFC 7638-style thumbprint over the required public members, for key pinning. */
export function jwkThumbprint(jwk: Jwk): string {
  const canonical =
    jwk.kty === 'EC'
      ? JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
      : JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n });
  return createHash('sha256').update(canonical).digest('hex');
}
