/**
 * Canonical claim-to-subject projection (issue #19, R2).
 *
 * A verified principal carries every claim the IdP asserted. This module turns
 * that principal into a subject a policy decision point can evaluate without
 * losing a single attribute: reserved OIDC claims are named explicitly, every
 * other claim is copied verbatim with its type preserved (numbers, booleans and
 * arrays included), and the digest of the complete claim set travels with the
 * subject so decisions and audit entries can reference it without copying raw
 * claims into every record.
 */

import type { SsoPrincipal } from './SsoVerifier.js';

/** Registered claims excluded from `attributes` unless a caller overrides the list. */
export const RESERVED_CLAIMS = ['iss', 'aud', 'sub', 'exp', 'iat', 'nbf', 'jti'] as const;

export interface SsoClaimProjectionOptions {
  /** Claims excluded from `attributes`; defaults to {@link RESERVED_CLAIMS}. */
  reservedClaims?: readonly string[];
  /** Claim carrying the tenant id (default `tenant`). */
  tenantClaim?: string;
  /** Claim carrying group membership (default `groups`). */
  groupsClaim?: string;
  /** Claim carrying role names (default `roles`). */
  rolesClaim?: string;
}

/**
 * The projected subject shape. It is structurally assignable to
 * `DecisionRequest['subject']` while carrying the extra `principalId`, `roles`
 * and `claimsDigest` fields a decision log and audit block need.
 */
export interface SsoSubject {
  type: 'principal';
  id: string;
  principalId: string;
  /** Every non-reserved claim, verbatim with its original JSON type. */
  attributes: Record<string, unknown>;
  groups: string[];
  roles: string[];
  tenant?: string;
  claimsDigest: string;
}

function extractList(value: unknown): string[] {
  if (typeof value === 'string' && value.length > 0) return [value];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  return [];
}

/**
 * Project a verified principal onto a decision subject.
 *
 * Deterministic: equal claim sets with keys in any order produce the same
 * subject and the same `claimsDigest`. Unknown and custom claims are never
 * dropped silently — they appear in `attributes` unless the caller declares
 * them reserved.
 */
export function principalToSubject(principal: SsoPrincipal, options: SsoClaimProjectionOptions = {}): SsoSubject {
  const reserved = new Set(options.reservedClaims ?? RESERVED_CLAIMS);
  const attributes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(principal.claims)) {
    if (reserved.has(key)) continue;
    attributes[key] = value;
  }
  const groups = extractList(principal.claims[options.groupsClaim ?? 'groups']);
  const roles = extractList(principal.claims[options.rolesClaim ?? 'roles']);
  const tenantValue = principal.claims[options.tenantClaim ?? 'tenant'];
  const subject: SsoSubject = {
    type: 'principal',
    id: principal.principalId,
    principalId: principal.principalId,
    attributes,
    groups,
    roles,
    claimsDigest: principal.claimsDigest,
  };
  if (typeof tenantValue === 'string' && tenantValue.length > 0) subject.tenant = tenantValue;
  return subject;
}
