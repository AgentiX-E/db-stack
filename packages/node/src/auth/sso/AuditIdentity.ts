/**
 * Typed audit identity block and named identity audit operations (issue #19,
 * R3/R4).
 *
 * The audit chain's frozen 13-element pre-image (`db-node/audit/chain/v1`) is
 * unchanged: the identity block lives inside `AuditEntry.details.identity`,
 * which the existing pre-image already covers as `details`, so sealing and
 * verification need no format change and trails without identities stay
 * byte-identical.
 *
 * The block is versioned, strict and never contains a raw token or signature:
 * the strict validator refuses unknown top-level fields by name, so smuggling
 * token material into the block fails validation. Failure events carry only
 * the closed refusal code and non-secret token shape metadata.
 *
 * The named operations are a closed vocabulary a control plane can rely on
 * without string matching.
 */

import type { SsoTokenShape, SsoVerificationError } from './SsoErrors.js';
import type { SsoPrincipal } from './SsoVerifier.js';
import type { SamlResponseShape, SamlVerificationError } from '../saml/SamlErrors.js';

/** Layout version of the audit identity block. */
export const AUDIT_IDENTITY_VERSION = 1 as const;

/** Closed vocabulary of identity lifecycle audit operations. */
export const SSO_AUDIT_OPERATIONS = [
  'identity.verify.success',
  'identity.verify.failure',
  'identity.authorize',
  'identity.attribute.changed',
  'identity.key.rotated',
] as const;

export type SsoAuditOperation = (typeof SSO_AUDIT_OPERATIONS)[number];

/** Refusal thrown when an identity block does not match the strict schema. */
export class AuditIdentityError extends Error {
  readonly code = 'E_IDENTITY_BLOCK_INVALID' as const;
  readonly detail: string;

  constructor(detail: string) {
    super(`E_IDENTITY_BLOCK_INVALID: ${detail}`);
    this.name = 'AuditIdentityError';
    this.detail = detail;
  }
}

/** The versioned identity block stored under `AuditEntry.details.identity`. */
export interface AuditIdentityBlock {
  readonly version: 1;
  readonly principalId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly audience: string | readonly string[];
  /** The verified claims, minus any keys named in `redactedClaims`. */
  readonly claims: Readonly<Record<string, unknown>>;
  /** Digest of the complete claim set, computed before any redaction. */
  readonly claimsDigest: string;
  readonly verifiedWith: { readonly kid: string; readonly alg: string };
  /** Epoch milliseconds at which the token was verified. */
  readonly verifiedAt: number;
  /** Claim names omitted from `claims` for PII minimization, when any. */
  readonly redactedClaims?: readonly string[];
}

/** The audit entry fields a store consumes (`WriteAuditEntryOptions` compatible). */
export interface IdentityAuditEvent {
  operation: SsoAuditOperation;
  actor: string;
  resource: string;
  result: 'success' | 'failure' | 'denied';
  severity: 'info' | 'warning' | 'error';
  details: Record<string, unknown>;
  traceId?: string;
}

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const BLOCK_KEYS = new Set([
  'version',
  'principalId',
  'issuer',
  'subject',
  'audience',
  'claims',
  'claimsDigest',
  'verifiedWith',
  'verifiedAt',
  'redactedClaims',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      freezeDeep((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Validate an untrusted value as an {@link AuditIdentityBlock}.
 *
 * Strict on purpose: an unknown top-level field (including `token`,
 * `signature` or `idToken`), an unknown version, a malformed digest or a
 * missing member all raise `E_IDENTITY_BLOCK_INVALID`.
 */
export function validateAuditIdentityBlock(value: unknown): AuditIdentityBlock {
  if (!isRecord(value)) throw new AuditIdentityError('identity block is not an object');
  for (const key of Object.keys(value)) {
    if (!BLOCK_KEYS.has(key)) throw new AuditIdentityError(`identity block carries forbidden field ${key}`);
  }
  if (value['version'] !== AUDIT_IDENTITY_VERSION) {
    throw new AuditIdentityError(`unsupported identity block version ${String(value['version'])}`);
  }
  if (!isNonEmptyString(value['principalId'])) throw new AuditIdentityError('principalId must be a non-empty string');
  if (!isNonEmptyString(value['issuer'])) throw new AuditIdentityError('issuer must be a non-empty string');
  if (!isNonEmptyString(value['subject'])) throw new AuditIdentityError('subject must be a non-empty string');
  const audience = value['audience'];
  const audienceOk =
    isNonEmptyString(audience) ||
    (Array.isArray(audience) && audience.length > 0 && audience.every((entry) => isNonEmptyString(entry)));
  if (!audienceOk) throw new AuditIdentityError('audience must be a non-empty string or string array');
  if (!isRecord(value['claims'])) throw new AuditIdentityError('claims must be an object');
  if (typeof value['claimsDigest'] !== 'string' || !HEX_DIGEST.test(value['claimsDigest'])) {
    throw new AuditIdentityError('claimsDigest must be a lowercase sha-256 hex digest');
  }
  const verifiedWith = value['verifiedWith'];
  if (!isRecord(verifiedWith)) throw new AuditIdentityError('verifiedWith must be an object');
  if (!isNonEmptyString(verifiedWith['kid']) || !isNonEmptyString(verifiedWith['alg'])) {
    throw new AuditIdentityError('verifiedWith must name kid and alg');
  }
  if (typeof value['verifiedAt'] !== 'number' || !Number.isFinite(value['verifiedAt'])) {
    throw new AuditIdentityError('verifiedAt must be a finite epoch millisecond value');
  }
  const redacted = value['redactedClaims'];
  if (redacted !== undefined) {
    if (!Array.isArray(redacted) || !redacted.every((entry) => isNonEmptyString(entry))) {
      throw new AuditIdentityError('redactedClaims must be an array of non-empty strings');
    }
  }
  const copy: AuditIdentityBlock = {
    version: AUDIT_IDENTITY_VERSION,
    principalId: value['principalId'],
    issuer: value['issuer'],
    subject: value['subject'],
    audience: Array.isArray(audience) ? Object.freeze([...(audience as string[])]) : (audience as string),
    claims: freezeDeep(JSON.parse(JSON.stringify(value['claims'])) as Record<string, unknown>),
    claimsDigest: value['claimsDigest'],
    verifiedWith: Object.freeze({ kid: verifiedWith['kid'], alg: verifiedWith['alg'] }),
    verifiedAt: value['verifiedAt'],
    ...(redacted === undefined ? {} : { redactedClaims: Object.freeze([...(redacted as string[])]) }),
  };
  return Object.freeze(copy);
}

export interface AuditIdentityOptions {
  /** Epoch milliseconds at which the token was verified. */
  verifiedAt: number;
  /** Claim names to omit from the stored `claims` block (digest still covers them). */
  redactedClaims?: readonly string[];
}

/**
 * Build the audit identity block for a verified principal.
 *
 * `redactedClaims` removes the named claims from the stored `claims` object
 * while the digest remains over the complete set, so PII minimization does not
 * change identity equivalence.
 */
export function identityBlockFromPrincipal(principal: SsoPrincipal, options: AuditIdentityOptions): AuditIdentityBlock {
  if (typeof options.verifiedAt !== 'number' || !Number.isFinite(options.verifiedAt)) {
    throw new AuditIdentityError('verifiedAt must be a finite epoch millisecond value');
  }
  const claims: Record<string, unknown> = JSON.parse(JSON.stringify(principal.claims)) as Record<string, unknown>;
  const redacted = options.redactedClaims === undefined ? [] : [...options.redactedClaims];
  for (const name of redacted) {
    if (!isNonEmptyString(name)) throw new AuditIdentityError('redactedClaims must contain non-empty names');
    if (!(name in claims)) throw new AuditIdentityError(`redacted claim ${name} is not present`);
    delete claims[name];
  }
  const block: AuditIdentityBlock = {
    version: AUDIT_IDENTITY_VERSION,
    principalId: principal.principalId,
    issuer: principal.issuer,
    subject: principal.subject,
    audience: Array.isArray(principal.audience)
      ? Object.freeze([...(principal.audience as readonly string[])])
      : principal.audience,
    claims: freezeDeep(claims),
    claimsDigest: principal.claimsDigest,
    verifiedWith: Object.freeze({ kid: principal.verifiedWith.kid, alg: principal.verifiedWith.alg }),
    verifiedAt: options.verifiedAt,
    ...(redacted.length === 0 ? {} : { redactedClaims: Object.freeze(redacted.sort()) }),
  };
  return validateAuditIdentityBlock(block);
}

/** Copy `details` and attach a validated identity block under `identity`. */
export function withAuditIdentity(
  details: Record<string, unknown> | undefined,
  block: AuditIdentityBlock,
): Record<string, unknown> {
  const validated = validateAuditIdentityBlock(block);
  return { ...(details ?? {}), identity: validated };
}

/** Read and validate the identity block of an audit entry, or `null` when absent. */
export function readAuditIdentity(entry: { details?: Record<string, unknown> }): AuditIdentityBlock | null {
  const details = entry.details;
  if (details === undefined || !('identity' in details)) return null;
  return validateAuditIdentityBlock(details['identity']);
}

export interface IdentityVerifySuccessInput {
  principal: SsoPrincipal;
  verifiedAt: number;
  actor?: string;
  resource?: string;
  traceId?: string;
  redactedClaims?: readonly string[];
}

/** `identity.verify.success` — a token verified, with the typed identity block. */
export function identityVerifySuccessEvent(input: IdentityVerifySuccessInput): IdentityAuditEvent {
  const block = identityBlockFromPrincipal(input.principal, {
    verifiedAt: input.verifiedAt,
    ...(input.redactedClaims === undefined ? {} : { redactedClaims: input.redactedClaims }),
  });
  const event: IdentityAuditEvent = {
    operation: 'identity.verify.success',
    actor: input.actor ?? input.principal.principalId,
    resource: input.resource ?? 'sso:token',
    result: 'success',
    severity: 'info',
    details: withAuditIdentity(undefined, block),
  };
  if (input.traceId !== undefined) event.traceId = input.traceId;
  return event;
}

export interface IdentityVerifyFailureInput {
  error: SsoVerificationError | SamlVerificationError;
  actor?: string;
  resource?: string;
  traceId?: string;
}

/**
 * `identity.verify.failure` — carries only the closed refusal code and the
 * non-secret token shape; never claims, token text or a signature.
 */
export function identityVerifyFailureEvent(input: IdentityVerifyFailureInput): IdentityAuditEvent {
  const rawShape: SsoTokenShape | SamlResponseShape = input.error.shape;
  const shape: SsoTokenShape | SamlResponseShape =
    'assertions' in rawShape
      ? {
          bytes: rawShape.bytes,
          root: rawShape.root,
          assertions: rawShape.assertions,
          signatures: rawShape.signatures,
        }
      : {
          segments: rawShape.segments,
          alg: rawShape.alg,
          kid: rawShape.kid,
          bytes: rawShape.bytes,
        };
  const event: IdentityAuditEvent = {
    operation: 'identity.verify.failure',
    actor: input.actor ?? 'sso',
    resource: input.resource ?? 'sso:token',
    result: 'failure',
    severity: 'warning',
    details: { code: input.error.code, shape: { ...shape } },
  };
  if (input.traceId !== undefined) event.traceId = input.traceId;
  return event;
}

export interface IdentityAuthorizeAuditInput {
  actor: string;
  resource: string;
  decision: 'permit' | 'deny';
  policyIds: readonly string[];
  claimsDigest: string;
  identity?: AuditIdentityBlock;
  traceId?: string;
}

/** `identity.authorize` — a permit/deny decision with policy ids and attribute digest. */
export function identityAuthorizeEvent(input: IdentityAuthorizeAuditInput): IdentityAuditEvent {
  const details: Record<string, unknown> = {
    decision: input.decision,
    policyIds: [...input.policyIds],
    claimsDigest: input.claimsDigest,
  };
  const event: IdentityAuditEvent = {
    operation: 'identity.authorize',
    actor: input.actor,
    resource: input.resource,
    result: input.decision === 'permit' ? 'success' : 'denied',
    severity: input.decision === 'permit' ? 'info' : 'warning',
    details: input.identity === undefined ? details : withAuditIdentity(details, input.identity),
  };
  if (input.traceId !== undefined) event.traceId = input.traceId;
  return event;
}

export interface IdentityAttributeChangedAuditInput {
  subject: string;
  source: string;
  priorDigest: string;
  nextDigest: string;
  actor?: string;
  resource?: string;
  identity?: AuditIdentityBlock;
  traceId?: string;
}

/** `identity.attribute.changed` — an audit trail of IdP-driven attribute drift. */
export function identityAttributeChangedEvent(input: IdentityAttributeChangedAuditInput): IdentityAuditEvent {
  if (!isNonEmptyString(input.subject)) throw new AuditIdentityError('subject must be a non-empty string');
  if (!isNonEmptyString(input.source)) throw new AuditIdentityError('source must be a non-empty string');
  const details: Record<string, unknown> = {
    subject: input.subject,
    source: input.source,
    priorDigest: input.priorDigest,
    nextDigest: input.nextDigest,
  };
  const event: IdentityAuditEvent = {
    operation: 'identity.attribute.changed',
    actor: input.actor ?? input.subject,
    resource: input.resource ?? `principal/${input.subject}`,
    result: 'success',
    severity: 'info',
    details: input.identity === undefined ? details : withAuditIdentity(details, input.identity),
  };
  if (input.traceId !== undefined) event.traceId = input.traceId;
  return event;
}

export interface IdentityKeyRotatedAuditInput {
  actor: string;
  added: readonly string[];
  retired: readonly string[];
  resource?: string;
  traceId?: string;
}

/** `identity.key.rotated` — which key ids were added to or retired from the JWKS. */
export function identityKeyRotatedEvent(input: IdentityKeyRotatedAuditInput): IdentityAuditEvent {
  if (!isNonEmptyString(input.actor)) throw new AuditIdentityError('actor must be a non-empty string');
  const event: IdentityAuditEvent = {
    operation: 'identity.key.rotated',
    actor: input.actor,
    resource: input.resource ?? 'sso:jwks',
    result: 'success',
    severity: 'info',
    details: { added: [...input.added], retired: [...input.retired] },
  };
  if (input.traceId !== undefined) event.traceId = input.traceId;
  return event;
}
