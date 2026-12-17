/**
 * Product SSO/OIDC surface: verifier, JWKS sources and cache, claim
 * projection, typed audit identity block, named audit events and the shared
 * conformance vectors (issue #19).
 */

export type { SsoFailureCode, SsoTokenShape } from './SsoErrors.js';
export { SsoVerificationError } from './SsoErrors.js';
export type {
  JwksFetch,
  JwksSource,
  JwksCacheOptions,
  HttpJwksSourceOptions,
  SsoJwk,
  SsoJwksDocument,
} from './SsoJwks.js';
export {
  HttpJwksSource,
  JwksCache,
  StaticJwksSource,
  jwkThumbprint,
  matchesJwkThumbprint,
  validateJwksDocument,
} from './SsoJwks.js';
export type {
  SsoAlgorithm,
  SsoPrincipal,
  SsoRevocationContext,
  SsoRevocationHook,
  SsoRevocationVerdict,
  SsoVerifyRequest,
  SsoVerifyResult,
  SsoVerifierOptions,
} from './SsoVerifier.js';
export { SSO_ALGORITHMS, SsoVerifier, describeTokenShape, ssoClaimsDigest } from './SsoVerifier.js';
export type { SsoClaimProjectionOptions, SsoSubject } from './ClaimProjection.js';
export { RESERVED_CLAIMS, principalToSubject } from './ClaimProjection.js';
export type {
  AuditIdentityBlock,
  AuditIdentityOptions,
  IdentityAttributeChangedAuditInput,
  IdentityAuditEvent,
  IdentityAuthorizeAuditInput,
  IdentityKeyRotatedAuditInput,
  IdentityVerifyFailureInput,
  IdentityVerifySuccessInput,
  SsoAuditOperation,
} from './AuditIdentity.js';
export {
  AUDIT_IDENTITY_VERSION,
  AuditIdentityError,
  SSO_AUDIT_OPERATIONS,
  identityAttributeChangedEvent,
  identityAuthorizeEvent,
  identityBlockFromPrincipal,
  identityKeyRotatedEvent,
  identityVerifyFailureEvent,
  identityVerifySuccessEvent,
  readAuditIdentity,
  validateAuditIdentityBlock,
  withAuditIdentity,
} from './AuditIdentity.js';
export type { SsoConformanceFixture, SsoConformanceVector } from './SsoConformanceVectors.js';
export { SSO_CONFORMANCE_FIXTURE, SSO_CONFORMANCE_VECTORS, SSO_CONFORMANCE_VERSION } from './SsoConformanceVectors.js';
