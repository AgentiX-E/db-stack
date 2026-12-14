/**
 * How old a follower's answer is allowed to be, as a number the caller can read.
 *
 * A follower read has two honest forms. One asks the leader for a lease or a
 * ReadIndex, which costs a round trip and returns state that is current as of that
 * round trip. The other answers from whatever the replica happens to hold — and until
 * this file existed, "whatever it happens to hold" was the whole specification: a node
 * cut off an hour ago answered exactly like one that heard from the leader a
 * millisecond ago, and nothing in the reply told the two apart.
 *
 * The fact that turns the second form into a bounded one is cheap: a follower receives
 * the leader's `AppendEntries` and heartbeats, each carrying the leader's commit index,
 * and the moment of arrival is a moment at which that much of the log was already
 * committed. So the follower can say
 *
 *     everything committed before `observedAt - marginMs` is in my applied state
 *
 * where the margin covers the interval between the leader sending and this node
 * noticing: one heartbeat for the message the leader had not sent yet, one for the
 * delay. That is {@link ClosedTimestamp}: an index, the moment this node learned it,
 * and the margin that makes the claim sound. It requires no clock synchronisation
 * between nodes — both timestamps are this node's own clock — no wire format change,
 * and no entry in the log.
 *
 * What it does not claim: freshness. A read served under this file is *bounded*
 * stale, not linearizable, and the bound is reported in the witness so a caller can
 * decide whether it is good enough, retry against the leader, or fail its own
 * contract. The margin is a floor on the bound, not a ceiling on the error: a
 * deployment that wants answers younger than two heartbeats cannot have them from a
 * follower, and is told so instead of being given a number that looks small.
 */

import type { FollowerReadRejectReason, FollowerReadWitness } from '../../multiraft/FollowerReadBarrier';

/** The newest index this node can prove was committed, and when it proved it. */
export interface ClosedTimestamp {
  /** The leader's commit index at the moment of observation. */
  readonly index: number;
  /** This node's clock when the leader's message carrying that index arrived. */
  readonly observedAt: number;
  /** `observedAt - marginMs`: every write committed before this is applied at `index`. */
  readonly ts: number;
  /** The margin subtracted, kept in the answer so a caller can see the assumption. */
  readonly marginMs: number;
}

/**
 * The observations themselves, without a policy attached.
 *
 * Deliberately a description rather than a judgement: the margin is a configuration
 * fact resolved by the adapter, and the decision about whether a given bound is
 * satisfied belongs to `FollowerReadBarrier`. Keeping the three apart is what lets the
 * tracker be tested as arithmetic and the policy be tested as policy.
 *
 * Monotonic in the index, and *not* monotonic in the timestamp: a repeated index is
 * fresh evidence — the leader was still there, and it had committed that much by the
 * later moment — so it refreshes `observedAt`. A lower index is ignored: it is a
 * message from a leader that is behind this node's own knowledge, which can happen
 * across a term change and must not rewind the proof.
 */
export class ClosedTimestampTracker {
  private newest: { readonly index: number; readonly observedAt: number } | null = null;

  /**
   * Record one leader message. Returns whether it changed the answer.
   *
   * `at` is the moment the transport delivered the message, not the moment this
   * method ran: a caller that batches inbound frames still knows when they arrived,
   * and using the later moment would claim freshness the message does not support.
   */
  observe(index: number, at: number = Date.now()): boolean {
    if (!Number.isSafeInteger(index) || index < 0) return false;
    if (!Number.isFinite(at)) return false;
    const current = this.newest;
    if (current !== null) {
      if (index < current.index) return false;
      if (index === current.index && at <= current.observedAt) return false;
    }
    this.newest = { index, observedAt: at };
    return true;
  }

  /** What this node knows, or `null` before it has heard from a leader. */
  latest(): { readonly index: number; readonly observedAt: number } | null {
    return this.newest;
  }
}

/**
 * The closed timestamp an observation supports, or `undefined` when there is none.
 *
 * A negative margin is clamped to zero rather than allowed to *extend* the claim: a
 * margin exists to make the proof conservative, and a caller that passes a negative one
 * is asking for the unsafe direction.
 */
export function closedTimestampFrom(
  latest: { readonly index: number; readonly observedAt: number } | null,
  marginMs: number,
): ClosedTimestamp | undefined {
  if (latest === null) return undefined;
  // `Math.max` rather than a comparison: a negative margin would *extend* the claim past
  // its evidence, and a branch that returned zero for `marginMs === 0` as well would be a
  // mutant no case could distinguish from the original.
  const margin = Number.isFinite(marginMs) ? Math.max(0, marginMs) : 0;
  return {
    index: latest.index,
    observedAt: latest.observedAt,
    ts: latest.observedAt - margin,
    marginMs: margin,
  };
}

/**
 * The smallest margin this package will use, in milliseconds.
 *
 * Two heartbeats at a 10 ms interval is 20 ms, which is below the resolution of an
 * idle event loop on a busy host. Twenty is a floor rather than a measurement: below
 * it the margin stops covering the scheduling delay it exists for.
 */
export const MINIMUM_CLOSED_TIMESTAMP_MARGIN_MS = 40;

/**
 * The margin for a given heartbeat interval: two intervals, floored.
 *
 * One interval because the leader may not have sent the message that would prove the
 * read's freshness yet; one more because this node learns of a commit only when the
 * message arrives. Anything less is a claim about a round trip that has not happened.
 */
export function resolveClosedTimestampMarginMs(heartbeatIntervalMs: number): number {
  const doubled = 2 * heartbeatIntervalMs;
  if (!Number.isFinite(doubled)) return MINIMUM_CLOSED_TIMESTAMP_MARGIN_MS;
  return Math.max(MINIMUM_CLOSED_TIMESTAMP_MARGIN_MS, doubled);
}

/**
 * The numbers a bounded-stale read was served at.
 *
 * Reported rather than logged, because this is the only form in which a caller can
 * honour a staleness contract of its own: `stalenessMs` is the age of the answer,
 * `closedIndex` is the log position it is complete at, and `marginMs` is the assumption
 * the claim rests on. A read that returned rows alone would leave the caller unable to
 * tell a fresh answer from a five-minute-old one — which is the defect this iteration
 * removes.
 */
export interface StalenessWitness {
  readonly mode: 'bounded_stale';
  /** This node's clock when the read was decided. */
  readonly nowMs: number;
  /** The oldest state the caller's bound allows: `nowMs - maxStaleMs`. */
  readonly requiredTs: number;
  /** The newest state this node can prove it has. */
  readonly closedTs: number;
  /** The log index whose apply the proof rests on. */
  readonly closedIndex: number;
  /** `nowMs - closedTs`: how much older than "now" the answer may be. */
  readonly stalenessMs: number;
  /** The margin subtracted from the observation; `0` on a leader. */
  readonly marginMs: number;
  /**
   * The caller's stated clock minus this node's, when the caller stated one.
   *
   * Reported rather than acted on: the verdict is derived from this node's clock alone,
   * and a caller that can see its own drift can correct it at the source instead of
   * discovering it as a freshness it was never promised (IT-304 at the frame, IT-308
   * here). Absent — not zero — when the caller said nothing, because "no clock was
   * stated" and "the caller is in step" are different facts.
   */
  readonly clockSkewMs?: number;
}

/**
 * A bounded-stale read that could not be served, with the reason the policy gave.
 *
 * The reason is the barrier's wire value rather than free text: a caller retries on
 * `E_STALE_BOUND_EXCEEDED` (the node is behind but would catch up), and fixes a
 * configuration on `E_NO_CLOSED_TS` (no leader has been heard) or `E_CAPABILITY_GAP`
 * (no bound was stated). The detail carries both numbers, because "too stale" without
 * them leaves the caller guessing which of the two to change.
 */
export class BoundedStaleReadError extends Error {
  readonly code = 'E_STALE_READ_REFUSED';

  constructor(
    readonly shardId: number,
    readonly reason: FollowerReadRejectReason,
    readonly detail?: string,
    /**
     * The numbers the refusal was decided on, as data rather than prose.
     *
     * Present whenever the barrier compared two numbers (`closedTs`, `requiredTs`,
     * the clock they were judged on, and the caller's skew when stated) and absent
     * when there was nothing to compare (`E_CAPABILITY_GAP`, `E_NO_CLOSED_TS`). The
     * fields are the same ones a served read reports in its witness, so a caller
     * that branches on a refusal can act on the numbers without parsing the message.
     */
    readonly witness?: FollowerReadWitness,
  ) {
    // Assembled from parts rather than concatenated with an empty string: the sentence is
    // the same, and there is no `''` for a mutator to replace with an equivalent one.
    super(
      [
        `shard ${shardId} cannot serve a bounded-stale read (${reason})`,
        ...(detail === undefined ? [] : [detail]),
        'read from the leader, or widen the bound',
      ].join('; '),
    );
    this.name = 'BoundedStaleReadError';
  }
}
