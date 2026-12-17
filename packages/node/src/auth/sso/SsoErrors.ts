/**
 * SSO/OIDC refusal taxonomy (issue #19, R1).
 *
 * One closed code per cause. A caller chooses a response by code, never by
 * matching an error message, and a refusal never echoes token material: the
 * carryable metadata is a {@link SsoTokenShape} — segment count, algorithm,
 * key id and byte length — none of which is a secret.
 *
 * Opt-in primitive: no I/O and no runtime dependency beyond node:crypto in the
 * verifier itself.
 */

/** Closed set of SSO verification failure codes. */
export type SsoFailureCode =
  | 'E_MALFORMED_TOKEN'
  | 'E_ALGORITHM_NOT_ALLOWED'
  | 'E_UNKNOWN_KID'
  | 'E_BAD_SIGNATURE'
  | 'E_TOKEN_EXPIRED'
  | 'E_TOKEN_NOT_YET_VALID'
  | 'E_ISSUER_MISMATCH'
  | 'E_AUDIENCE_MISMATCH'
  | 'E_MISSING_SUBJECT'
  | 'E_JWKS_UNAVAILABLE'
  | 'E_TOKEN_REVOKED'
  | 'E_REVOCATION_UNAVAILABLE';

/**
 * Non-secret metadata about the token that was refused.
 *
 * Derived before any structural validation, so it is always available for a
 * failure event. It never contains the token, its signature or its claims.
 */
export interface SsoTokenShape {
  /** Number of dot-separated segments the compact token had (0 for non-strings). */
  readonly segments: number;
  /** Header `alg`, when the header parsed and carried a string one. */
  readonly alg: string | null;
  /** Header `kid`, when the header parsed and carried a string one. */
  readonly kid: string | null;
  /** UTF-8 byte length of the token (a length, not its content). */
  readonly bytes: number;
}

/** A named SSO verification refusal carrying its closed code and token shape. */
export class SsoVerificationError extends Error {
  readonly code: SsoFailureCode;
  readonly detail: string;
  readonly shape: SsoTokenShape;

  constructor(code: SsoFailureCode, detail: string, shape?: SsoTokenShape) {
    super(`${code}: ${detail}`);
    this.name = 'SsoVerificationError';
    this.code = code;
    this.detail = detail;
    this.shape = shape ?? { segments: 0, alg: null, kid: null, bytes: 0 };
  }
}
