/**
 * C-72 — access-context decisions (blueprint §4.5, E.9).
 *
 * The control plane issues a short-lived, content-addressed access context;
 * the data plane verifies it offline. This primitive is the pure decision
 * layer: expiry (TTL capped at 300 s) and revocation. Signature verification
 * itself needs external crypto infrastructure and is intentionally NOT part of
 * this host-injected, engine-agnostic module. No I/O, no runtime dependency.
 */

/** Blueprint cap: an access context never lives longer than 300 seconds. */
export const MAX_CONTEXT_TTL_SECONDS = 300;

export interface AccessContextInput {
  principalId: string;
  tenant: string;
  digest: string;
  issuedAtMs: number;
  ttlSeconds: number;
  revoked: boolean;
  nowMs: number;
}

export interface AccessContextDecision {
  decision: 'allow' | 'deny';
  reason?: 'E_CONTEXT_EXPIRED' | 'E_CONTEXT_REVOKED';
}

/**
 * Decide whether an access context is still usable. Revocation is checked
 * before expiry so an explicitly revoked token is always named as such.
 */
export function AccessContextVerdict(input: AccessContextInput): AccessContextDecision {
  if (input.revoked) {
    return { decision: 'deny', reason: 'E_CONTEXT_REVOKED' };
  }
  const effectiveTtl = Math.min(input.ttlSeconds, MAX_CONTEXT_TTL_SECONDS);
  const expiresAtMs = input.issuedAtMs + effectiveTtl * 1_000;
  if (input.nowMs >= expiresAtMs) {
    return { decision: 'deny', reason: 'E_CONTEXT_EXPIRED' };
  }
  return { decision: 'allow' };
}
