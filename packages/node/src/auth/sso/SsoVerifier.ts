/**
 * Product SSO/OIDC token verifier (issue #19, R1/R6).
 *
 * Pure verification over an injected {@link JwksSource}: parse the compact JWS,
 * enforce a mandatory algorithm allow-list before any signature work, resolve
 * the key through {@link JwksCache}, verify the signature with node:crypto,
 * enforce `exp`/`nbf`/`iss`/`aud`/`sub`, and return an immutable principal with
 * a canonical digest of the complete claim set.
 *
 * Fail-closed rules:
 *   - an empty or absent algorithm list accepts nothing;
 *   - `alg: none` and symmetric algorithms are refused as
 *     `E_ALGORITHM_NOT_ALLOWED` (they are never in the allow-list);
 *   - a key whose `kty`/`crv` cannot verify the header algorithm is refused
 *     before signature work;
 *   - a token without a numeric `exp` is malformed;
 *   - no raw token, signature or claim set appears in a refusal.
 *
 * No network I/O and no wall clock: `nowMs` is a required verification input so
 * a caller cannot accidentally depend on host time.
 */

import { createPublicKey, verify } from 'node:crypto';

import { canonicalJson, chainDigest } from '../../audit/impl/auditChain.js';
import { SsoVerificationError, type SsoFailureCode, type SsoTokenShape } from './SsoErrors.js';
import { JwksCache, type JwksSource, type SsoJwk } from './SsoJwks.js';

/** Algorithms the product verifier can check (RFC 8725 asymmetric family). */
export const SSO_ALGORITHMS = ['RS256', 'ES256', 'PS256'] as const;

export type SsoAlgorithm = (typeof SSO_ALGORITHMS)[number];

/** Domain separator for the canonical claims digest. */
const CLAIMS_DIGEST_DOMAIN = 'db-node/sso/claims/v1';

const BASE64URL = /^[A-Za-z0-9_-]*$/;

/** The immutable verified principal returned by a successful verification. */
export interface SsoPrincipal {
  /** Stable key `iss|sub`. */
  readonly principalId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly audience: string | readonly string[];
  /** Every claim the IdP asserted, verbatim and deeply frozen. */
  readonly claims: Readonly<Record<string, unknown>>;
  /** SHA-256 over the domain-separated canonical JSON of the complete claim set. */
  readonly claimsDigest: string;
  readonly verifiedWith: { readonly kid: string; readonly alg: string };
  /** Expiry in epoch milliseconds derived from the `exp` claim (seconds). */
  readonly expiresAt: number;
}

export interface SsoVerifyRequest {
  token: string;
  /** Logical clock in epoch milliseconds. */
  nowMs: number;
  expectedIssuer: string;
  expectedAudience: string;
  /** Mandatory allow-list; an empty list accepts no token. */
  algorithms: readonly string[];
  /** Clock skew tolerated for `exp`/`nbf`, in seconds (default 0). */
  clockSkewSeconds?: number;
}

/** The outcome of a verification: an immutable principal or a named refusal. */
export type SsoVerifyResult =
  | { readonly ok: true; readonly principal: SsoPrincipal }
  | { readonly ok: false; readonly error: SsoVerificationError };

export type SsoRevocationVerdict = 'active' | 'revoked' | 'unavailable';

/** What an optional revocation/introspection hook receives after a token verifies. */
export interface SsoRevocationContext {
  readonly principal: SsoPrincipal;
  readonly token: string;
}

/**
 * Optional host port for online revocation or RFC 7662 introspection.
 *
 * The verifier is stateless: every request re-checks the token and calls this
 * hook (when configured) after the signature and claims have verified. A hook
 * that throws, rejects or returns anything other than `active`/`revoked` fails
 * closed as `E_REVOCATION_UNAVAILABLE`.
 */
export type SsoRevocationHook = (context: SsoRevocationContext) => SsoRevocationVerdict | Promise<SsoRevocationVerdict>;

export interface SsoVerifierOptions {
  /** Where the JWKS document comes from. */
  jwks: JwksSource;
  /** JWKS cache TTL in milliseconds. */
  ttlMs?: number;
  /** Grace window for keys retired by rotation, in milliseconds. */
  rotationGraceMs?: number;
  /** Optional clock for cache TTL/grace; `nowMs` of a request remains explicit. */
  now?: () => number;
  /** Optional pinned JWK thumbprints. */
  pinnedThumbprints?: readonly string[];
  /** Optional online revocation/introspection hook consulted after verification. */
  revocation?: SsoRevocationHook;
}

interface ParsedJws {
  header: { alg: string; kid?: string };
  payload: Record<string, unknown>;
  signature: string;
  signingInput: string;
}

/** What a token looks like on the wire, without any of its content. */
export function describeTokenShape(token: unknown): SsoTokenShape {
  if (typeof token !== 'string') return { segments: 0, alg: null, kid: null, bytes: 0 };
  const bytes = Buffer.byteLength(token, 'utf8');
  const parts = token.split('.');
  if (parts.length !== 3) return { segments: parts.length, alg: null, kid: null, bytes };
  let alg: string | null = null;
  let kid: string | null = null;
  const headerPart = parts[0]!;
  if (headerPart.length > 0 && BASE64URL.test(headerPart)) {
    try {
      const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as unknown;
      if (header !== null && typeof header === 'object' && !Array.isArray(header)) {
        const record = header as Record<string, unknown>;
        if (typeof record['alg'] === 'string') alg = record['alg'];
        if (typeof record['kid'] === 'string') kid = record['kid'];
      }
    } catch {
      // A malformed header simply has no alg or kid to report.
    }
  }
  return { segments: 3, alg, kid, bytes };
}

function parseJws(token: string): ParsedJws | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  if (!BASE64URL.test(headerPart) || !BASE64URL.test(payloadPart) || !BASE64URL.test(signaturePart)) return null;
  if (headerPart.length === 0 || payloadPart.length === 0) return null;
  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as unknown;
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as unknown;
    if (header === null || typeof header !== 'object' || Array.isArray(header)) return null;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const alg = (header as Record<string, unknown>)['alg'];
    if (typeof alg !== 'string' || alg.length === 0) return null;
    const kid = (header as Record<string, unknown>)['kid'];
    if (kid !== undefined && typeof kid !== 'string') return null;
    return {
      header: { alg, ...(typeof kid === 'string' ? { kid } : {}) },
      payload: payload as Record<string, unknown>,
      signature: signaturePart,
      signingInput: `${headerPart}.${payloadPart}`,
    };
  } catch {
    return null;
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/** Key type fit before any cryptographic operation. */
function keyFitsAlgorithm(jwk: SsoJwk, alg: string): boolean {
  if (alg === 'ES256') return jwk.kty === 'EC' && jwk.crv === 'P-256';
  return jwk.kty === 'RSA';
}

function verifySignature(signingInput: string, signaturePart: string, alg: string, jwk: SsoJwk): boolean {
  if (signaturePart.length === 0) return false;
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey({ key: jwk as unknown as Record<string, unknown>, format: 'jwk' });
  } catch {
    return false;
  }
  const data = Buffer.from(signingInput, 'utf8');
  const signature = Buffer.from(signaturePart, 'base64url');
  // node:crypto's verify returns false for malformed signatures rather than
  // throwing; the only throwing step is loading the key, guarded above.
  if (alg === 'ES256') return verify('SHA256', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
  if (alg === 'PS256') return verify('RSA-SHA256', data, { key, padding: 6, saltLength: 32 }, signature);
  return verify('RSA-SHA256', data, key, signature);
}

/** SHA-256 over the canonical JSON of a complete claim set, under its own domain. */
export function ssoClaimsDigest(claims: Readonly<Record<string, unknown>>): string {
  return chainDigest(`${CLAIMS_DIGEST_DOMAIN}\n${canonicalJson(claims)}`);
}

function fail(code: SsoFailureCode, detail: string, shape: SsoTokenShape): SsoVerifyResult {
  return { ok: false, error: new SsoVerificationError(code, detail, shape) };
}

function audienceContains(audience: unknown, expected: string): boolean {
  if (typeof audience === 'string') return audience === expected;
  if (Array.isArray(audience)) {
    return audience.some((entry) => typeof entry === 'string' && entry === expected);
  }
  return false;
}

/**
 * Verifies OIDC/OAuth2 JWS tokens against a JWKS source.
 *
 * One instance owns one key cache; call `verify` for every authentication
 * attempt. The instance is stateless with respect to identity: it remembers no
 * decision, only the fetched keys.
 */
export class SsoVerifier {
  private readonly cache: JwksCache;
  private readonly revocation: SsoRevocationHook | undefined;

  constructor(options: SsoVerifierOptions) {
    this.revocation = options.revocation;
    this.cache = new JwksCache({
      source: options.jwks,
      ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      ...(options.rotationGraceMs === undefined ? {} : { rotationGraceMs: options.rotationGraceMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.pinnedThumbprints === undefined ? {} : { pinnedThumbprints: options.pinnedThumbprints }),
    });
  }

  async verify(request: SsoVerifyRequest): Promise<SsoVerifyResult> {
    const shape = describeTokenShape(request.token);
    if (typeof request.token !== 'string') return fail('E_MALFORMED_TOKEN', 'token is not a string', shape);
    if (typeof request.nowMs !== 'number' || !Number.isFinite(request.nowMs)) {
      return fail('E_MALFORMED_TOKEN', 'nowMs is not a finite epoch millisecond value', shape);
    }

    const parsed = parseJws(request.token);
    if (parsed === null) return fail('E_MALFORMED_TOKEN', 'token is not a compact JWS', shape);

    const allowed = Array.isArray(request.algorithms) ? request.algorithms : [];
    if (!allowed.includes(parsed.header.alg) || !(SSO_ALGORITHMS as readonly string[]).includes(parsed.header.alg)) {
      return fail('E_ALGORITHM_NOT_ALLOWED', `algorithm ${parsed.header.alg} is not in the allow-list`, shape);
    }
    const kid = parsed.header.kid;
    if (typeof kid !== 'string' || kid.length === 0) {
      return fail('E_UNKNOWN_KID', 'token header carries no kid', shape);
    }

    let jwk: SsoJwk;
    try {
      jwk = await this.cache.resolve(kid);
    } catch (error) {
      // JwksCache maps every source/validation failure to an SsoVerificationError.
      const failure = error as SsoVerificationError;
      return { ok: false, error: new SsoVerificationError(failure.code, failure.detail, shape) };
    }
    if (jwk.alg !== undefined && jwk.alg !== parsed.header.alg) {
      return fail('E_ALGORITHM_NOT_ALLOWED', `key ${kid} is not published for algorithm ${parsed.header.alg}`, shape);
    }
    if (!keyFitsAlgorithm(jwk, parsed.header.alg)) {
      return fail('E_BAD_SIGNATURE', `key ${kid} cannot verify ${parsed.header.alg}`, shape);
    }
    if (!verifySignature(parsed.signingInput, parsed.signature, parsed.header.alg, jwk)) {
      return fail('E_BAD_SIGNATURE', 'token signature does not verify', shape);
    }

    const claims = parsed.payload;
    const exp = claims['exp'];
    if (typeof exp !== 'number' || !Number.isFinite(exp)) {
      return fail('E_MALFORMED_TOKEN', 'token has no numeric exp', shape);
    }
    const skew =
      typeof request.clockSkewSeconds === 'number' &&
      Number.isFinite(request.clockSkewSeconds) &&
      request.clockSkewSeconds > 0
        ? request.clockSkewSeconds
        : 0;
    const nowSeconds = request.nowMs / 1000;
    if (nowSeconds >= exp + skew) return fail('E_TOKEN_EXPIRED', 'token has expired', shape);
    const nbf = claims['nbf'];
    if (nbf !== undefined) {
      if (typeof nbf !== 'number' || !Number.isFinite(nbf)) {
        return fail('E_MALFORMED_TOKEN', 'token nbf is not a number', shape);
      }
      if (nowSeconds + skew < nbf) return fail('E_TOKEN_NOT_YET_VALID', 'token is not valid yet', shape);
    }
    if (claims['iss'] !== request.expectedIssuer) {
      return fail('E_ISSUER_MISMATCH', 'token issuer does not match', shape);
    }
    if (!audienceContains(claims['aud'], request.expectedAudience)) {
      return fail('E_AUDIENCE_MISMATCH', 'token audience does not match', shape);
    }
    const sub = claims['sub'];
    if (typeof sub !== 'string' || sub.length === 0) {
      return fail('E_MISSING_SUBJECT', 'token carries no subject', shape);
    }

    const frozenClaims = deepFreeze(JSON.parse(JSON.stringify(claims)) as Record<string, unknown>);
    // audienceContains already proved this is a string or a string array.
    const rawAud = frozenClaims['aud'];
    const audience: string | readonly string[] = Array.isArray(rawAud)
      ? Object.freeze([...(rawAud as string[])])
      : (rawAud as string);
    const principal: SsoPrincipal = deepFreeze({
      principalId: `${request.expectedIssuer}|${sub}`,
      issuer: request.expectedIssuer,
      subject: sub,
      audience,
      claims: frozenClaims,
      claimsDigest: ssoClaimsDigest(frozenClaims),
      verifiedWith: { kid, alg: parsed.header.alg },
      expiresAt: exp * 1000,
    });
    if (this.revocation !== undefined) {
      let verdict: SsoRevocationVerdict;
      try {
        verdict = await this.revocation({ principal, token: request.token });
      } catch {
        verdict = 'unavailable';
      }
      if (verdict === 'revoked') return fail('E_TOKEN_REVOKED', 'token has been revoked', shape);
      if (verdict !== 'active') {
        return fail('E_REVOCATION_UNAVAILABLE', 'revocation check is unavailable', shape);
      }
    }
    return { ok: true, principal };
  }
}
