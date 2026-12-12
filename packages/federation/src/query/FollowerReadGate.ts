/**
 * Pure follower-read decision evaluators for the federation query router.
 *
 * These mirror the named semantics of the cluster `FollowerReadBarrier` on
 * already-resolved signals, so the router's synchronous single verdict seam
 * can apply the same rules without importing a consensus layer or becoming
 * async. The cross-check tests assert the two implementations agree; any
 * drift is a test failure rather than a silent divergence.
 */

import type { ConsistencyRejectReason, FollowerReadSignal } from './types.js';

/**
 * A named, engine-agnostic decision on one node's follower read.
 * A refusal always carries a named reason and a detail explaining the decisive
 * numbers, so callers never have to invent a fallback message.
 */
export type FollowerReadDecision =
  { allowed: true } | { allowed: false; reason: ConsistencyRejectReason; detail: string };

/**
 * Evaluate a `strong` follower read from resolved signals. A quorum-confirmed
 * ReadIndex is required, then the replica's appliedIndex must have caught up;
 * every absence fails closed by name.
 */
export function evaluateStrongSignal(
  _queryId: string,
  nodeId: string,
  signal: FollowerReadSignal | undefined,
): FollowerReadDecision {
  if (signal?.readIndex === undefined) {
    return { allowed: false, reason: 'E_CAPABILITY_GAP', detail: `no readIndex signal for node ${nodeId}` };
  }
  if (!signal.readIndex.quorumConfirmed) {
    return {
      allowed: false,
      reason: 'E_QUORUM_UNCONFIRMED',
      detail: `readIndex=${signal.readIndex.index} on node ${nodeId} lacks quorum confirmation`,
    };
  }
  if (signal.appliedIndex === undefined || signal.appliedIndex < signal.readIndex.index) {
    return {
      allowed: false,
      reason: 'E_FOLLOWER_BEHIND',
      detail: `appliedIndex=${String(signal.appliedIndex)} below readIndex=${signal.readIndex.index} on node ${nodeId}`,
    };
  }
  return { allowed: true };
}

/**
 * Evaluate a `bounded_stale` follower read: the group closed timestamp must cover the
 * instant the caller asked for.
 *
 * `requiredTs` is an instant on the clock — `now - maxStaleMs` — and both names say so.
 * The message used to print it as `minLsn=`, which was the unit error showing through
 * the sentence an operator had to debug from: a log position and a closed timestamp are
 * not comparable, and the comparison was satisfied by the difference in magnitude
 * rather than by freshness (IT-288).
 */
export function evaluateBoundedStaleSignal(
  _queryId: string,
  nodeId: string,
  signal: FollowerReadSignal | undefined,
  requiredTs: number,
): FollowerReadDecision {
  if (signal?.closedTs === undefined) {
    return { allowed: false, reason: 'E_NO_CLOSED_TS', detail: `no closed timestamp signal for node ${nodeId}` };
  }
  if (signal.closedTs < requiredTs) {
    return {
      allowed: false,
      reason: 'E_STALE_BOUND_EXCEEDED',
      detail: `closedTs=${signal.closedTs} below requiredTs=${requiredTs} on node ${nodeId}`,
    };
  }
  return { allowed: true };
}
