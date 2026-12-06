/**
 * Host-side OIDC/JWKS verification primitives (test-side evidence only).
 *
 * The engine-agnostic packages do not verify token signatures: that needs a
 * host IdP. These functions are the verifier a host would call, built from
 * node:crypto with real RSA keys. They are kept in the harness so the product
 * boundary stays intact while the Runner can still prove, with real JWTs, that
 * verification fails closed. No fixtures, no mocks, no product imports.
 */

import { createHash, createPublicKey, verify } from 'node:crypto';

/** The subset of a JSON Web Key this host verifier needs (RSA public key). */
export interface Jwk {
  kty: string;
  n: string;
  e: string;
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
}

export interface VerifyOptions extends ClaimOptions {
  algorithms: readonly string[];
}

export type ClaimResult = { ok: boolean; reason?: ClaimFailure };
export type ClaimFailure = 'E_TOKEN_EXPIRED' | 'E_TOKEN_NOT_YET_VALID' | 'E_ISSUER_MISMATCH' | 'E_AUDIENCE_MISMATCH';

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
    if (typeof header.alg !== 'string' || typeof payload !== 'object' || payload === null) return null;
    return { header, payload, signature: signaturePart, signingInput: `${headerPart}.${payloadPart}` };
  } catch {
    return null;
  }
}

/** Convert an RSA JWK to a SPKI PEM public key a verifier can load. */
export function jwkToPem(jwk: Jwk): string {
  return createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' })
    .export({ format: 'pem', type: 'spki' })
    .toString();
}

/** Verify the RS256 signature over the signing input. Never trusts claims here. */
export function verifySignature(token: string, pem: string): boolean {
  const parsed = parseJwt(token);
  if (parsed === null || parsed.signature.length === 0) return false;
  if (parsed.header.alg !== 'RS256') return false;
  const signature = Buffer.from(parsed.signature, 'base64url');
  return verify('RSA-SHA256', Buffer.from(parsed.signingInput), createPublicKey(pem), signature);
}

/** Enforce exp / nbf / iss / aud against a caller-supplied clock. */
export function validateClaims(payload: Record<string, unknown>, options: ClaimOptions): ClaimResult {
  const nowSeconds = options.nowMs / 1000;
  if (typeof payload.exp === 'number' && nowSeconds >= payload.exp) return { ok: false, reason: 'E_TOKEN_EXPIRED' };
  if (typeof payload.nbf === 'number' && nowSeconds < payload.nbf) {
    return { ok: false, reason: 'E_TOKEN_NOT_YET_VALID' };
  }
  if (payload.iss !== options.issuer) return { ok: false, reason: 'E_ISSUER_MISMATCH' };
  if (payload.aud !== options.audience) return { ok: false, reason: 'E_AUDIENCE_MISMATCH' };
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
  if (!verifySignature(token, jwkToPem(keys[kid]!))) return { valid: false, reason: 'E_BAD_SIGNATURE' };

  const claims = validateClaims(parsed.payload, options);
  if (!claims.ok) return { valid: false, reason: claims.reason };
  return { valid: true };
}

/** RFC 7638-style thumbprint over the required RSA members, for key pinning. */
export function jwkThumbprint(jwk: Jwk): string {
  const canonical = JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n });
  return createHash('sha256').update(canonical).digest('hex');
}
