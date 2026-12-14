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
  /**
   * The epoch of the class this context belongs to (a tenant or a principal
   * projection) at mint time. Optional: contexts minted before the field existed
   * carry none, and a missing epoch is not a mismatch.
   */
  epoch?: number;
  /**
   * The host's current epoch for the same class. Supplied by the verifier;
   * comparing it with `epoch` invalidates a whole class of contexts at once
   * (suspending a tenant, archiving it, moving a principal out of it) instead of
   * enumerating and revoking each context.
   */
  currentEpoch?: number;
}

export interface AccessContextDecision {
  decision: 'allow' | 'deny';
  reason?: 'E_CONTEXT_EXPIRED' | 'E_CONTEXT_REVOKED' | 'E_CONTEXT_EPOCH_MISMATCH';
}

/** What a caller supplies to mint a context: the state it seals, not the check. */
export interface AccessContextMintInput {
  principalId: string;
  tenant: string;
  digest: string;
  issuedAtMs: number;
  ttlSeconds: number;
  /** The current epoch of the tenant or principal class, if the host uses epochs. */
  epoch?: number;
}

/** The context a mint produces: the fields the verifier needs, and nothing of its own. */
export interface MintedAccessContext {
  principalId: string;
  tenant: string;
  digest: string;
  issuedAtMs: number;
  ttlSeconds: number;
  epoch?: number;
}

/**
 * Mint an access context, refusing a TTL longer than the 300-second cap.
 *
 * The cap used to be enforced only inside `AccessContextVerdict` by clamping, so
 * an issuer could mint an hour-long context that the data plane silently treated
 * as five minutes and neither side reported the disagreement. The refusal is
 * here, at the mint site, so the issuer learns immediately that the context it
 * asked for cannot exist. `AccessContextVerdict` keeps the clamp for contexts
 * minted elsewhere, so its behaviour for existing inputs is unchanged.
 */
export function mintAccessContext(input: AccessContextMintInput): MintedAccessContext {
  if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 0) {
    throw new Error(`E_CONTEXT_TTL_INVALID: ttlSeconds must be a non-negative integer, received ${input.ttlSeconds}`);
  }
  if (input.ttlSeconds > MAX_CONTEXT_TTL_SECONDS) {
    throw new Error(
      `E_CONTEXT_TTL_EXCEEDED: ttlSeconds ${input.ttlSeconds} exceeds the ${MAX_CONTEXT_TTL_SECONDS}-second cap`,
    );
  }
  return {
    principalId: input.principalId,
    tenant: input.tenant,
    digest: input.digest,
    issuedAtMs: input.issuedAtMs,
    ttlSeconds: input.ttlSeconds,
    ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
  };
}

/**
 * Decide whether an access context is still usable. Revocation is checked
 * before the class epoch and expiry so an explicitly revoked token is always
 * named as such; an epoch mismatch is named before expiry because a suspended
 * tenant's context is invalid now, not merely later.
 */
export function AccessContextVerdict(input: AccessContextInput): AccessContextDecision {
  if (input.revoked) {
    return { decision: 'deny', reason: 'E_CONTEXT_REVOKED' };
  }
  if (input.epoch !== undefined && input.currentEpoch !== undefined && input.epoch !== input.currentEpoch) {
    return { decision: 'deny', reason: 'E_CONTEXT_EPOCH_MISMATCH' };
  }
  const effectiveTtl = Math.min(input.ttlSeconds, MAX_CONTEXT_TTL_SECONDS);
  const expiresAtMs = input.issuedAtMs + effectiveTtl * 1_000;
  if (input.nowMs >= expiresAtMs) {
    return { decision: 'deny', reason: 'E_CONTEXT_EXPIRED' };
  }
  return { decision: 'allow' };
}
