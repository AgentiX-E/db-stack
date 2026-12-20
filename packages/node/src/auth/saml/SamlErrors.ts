/**
 * SAML 2.0 verification refusal taxonomy.
 *
 * Mirrors the OIDC verifier's contract: one closed code per cause, a refusal
 * never echoes assertion XML, signature values or claim material, and the
 * carryable metadata is a {@link SamlResponseShape} — byte length, root
 * element name, assertion count and signature count — none of which is secret.
 */

/** Closed set of SAML 2.0 verification failure codes. */
export type SamlFailureCode =
  | 'E_SAML_MALFORMED'
  | 'E_SAML_UNSAFE_XML'
  | 'E_SAML_SIGNATURE_MISSING'
  | 'E_SAML_ALGORITHM_NOT_ALLOWED'
  | 'E_SAML_SIGNATURE_INVALID'
  | 'E_SAML_STATUS_FAILURE'
  | 'E_SAML_ISSUER_MISMATCH'
  | 'E_SAML_AUDIENCE_MISMATCH'
  | 'E_SAML_DESTINATION_MISMATCH'
  | 'E_SAML_RECIPIENT_MISMATCH'
  | 'E_SAML_IN_RESPONSE_TO_MISMATCH'
  | 'E_SAML_NOT_YET_VALID'
  | 'E_SAML_EXPIRED'
  | 'E_SAML_MISSING_SUBJECT'
  | 'E_SAML_METADATA_UNAVAILABLE'
  | 'E_SAML_ASSERTION_REPLAYED'
  | 'E_SAML_REPLAY_UNAVAILABLE';

/**
 * Non-secret metadata about the response that was refused.
 *
 * Derived before structural validation, so it is always available for a
 * failure audit event. It never contains the response text, assertion XML,
 * signature or claims.
 */
export interface SamlResponseShape {
  /** UTF-8 byte length of the response string as submitted (0 for non-strings). */
  readonly bytes: number;
  /** Root element local name once the XML parsed, otherwise null. */
  readonly root: string | null;
  /** Number of SAML Assertion elements observed in the document. */
  readonly assertions: number;
  /** Number of XMLDSig Signature elements observed in the document. */
  readonly signatures: number;
}

/** Default shape for a refusal that happened before any parsing. */
export const EMPTY_SAML_RESPONSE_SHAPE: SamlResponseShape = Object.freeze({
  bytes: 0,
  root: null,
  assertions: 0,
  signatures: 0,
});

/** A named SAML verification refusal carrying its closed code and response shape. */
export class SamlVerificationError extends Error {
  readonly code: SamlFailureCode;
  readonly detail: string;
  readonly shape: SamlResponseShape;

  constructor(code: SamlFailureCode, detail: string, shape?: SamlResponseShape) {
    super(`${code}: ${detail}`);
    this.name = 'SamlVerificationError';
    this.code = code;
    this.detail = detail;
    this.shape = shape === undefined ? EMPTY_SAML_RESPONSE_SHAPE : Object.freeze({ ...shape });
  }
}
