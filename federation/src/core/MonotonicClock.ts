/**
 * MonotonicClock — federation's copy of the epoch-anchored, non-decreasing clock.
 *
 * Federation judges two durations with the wall clock: a heartbeat's silence
 * (`now - heartbeat.timestamp > timeout`) in `DCSplitBrainDetector`, and a
 * message ID's dedup window (`now - addedAt < ttlMs`) in `DedupRing`. Both
 * subtract two epoch timestamps. An NTP correction or a VM migration steps the
 * clock backwards, the subtraction goes negative, and the comparison silently
 * stops firing: a silent datacenter is never reported and an expired message ID
 * is never purged, so a legitimate replay is dropped as a duplicate.
 *
 * The fix clamps the reading rather than replacing the epoch domain. Callers
 * keep handing epoch timestamps across nodes; only the clock that produces
 * `now()` is made monotonic, so every duration is non-negative. The source is
 * injected so the clamp is testable without sleeping or touching the host
 * clock. This module knows nothing about Raft, engines, stores or transports —
 * a generic callback seam any engine can supply. It mirrors the node and
 * cluster copies deliberately; the packages stay dependency-independent.
 *
 * @module @agentix-e/db-federation
 */

/** A clock whose `now()` never decreases, in the epoch-millisecond domain. */
export interface MonotonicClock {
  now(): number;
}

/** Options that let a caller supply its own clock to a timing decision. */
export interface MonotonicClockOptions {
  /** Epoch source; defaults to the host clock. */
  clock?: MonotonicClock;
}

/**
 * Wrap an epoch source so its reading never moves backwards. The first read
 * anchors the high-water mark; a later value is used only when it exceeds it.
 * Even an injected source is clamped, so a caller's raw wall clock cannot
 * reopen the defect.
 */
export function createMonotonicClock(source: () => number = Date.now): MonotonicClock {
  let watermark = source();
  return {
    now(): number {
      const observed = source();
      // Stryker disable next-line EqualityOperator -- in the epoch-millisecond
      // domain `observed === watermark` assigns the same number either way, so
      // `>=` is an equivalent mutant with no observable behaviour to assert.
      watermark = observed > watermark ? observed : watermark;
      return watermark;
    },
  };
}
