/**
 * IT-164 RED: an injected epoch source in DedupRing must be clamped too.
 *
 * Written contract (src/replication/DedupRing.ts:36-38):
 *   "Defaults to a monotonic clamp over Date.now(), so a backwards wall-clock
 *    step cannot keep an expired ID suppressed as a duplicate. An engine may
 *    inject its own epoch source; it is clamped too."
 *
 * The clamp was applied only on the default `??` branch. Callers using the
 * documented injection seam with a raw source got no clamp, so after a
 * backwards step an expired id was still reported as a duplicate. Injects a
 * raw `{ now() }` object — the exact seam the contract names — no mocks.
 *
 * The timing is deliberate: `m1` is added just before the peak and a sweep at
 * the peak leaves it alive (addedAt == cutoff is not expired). The final sweep
 * happens only after the clock has stepped backwards. On a raw clock the
 * cutoff collapses to 948_000 and m1 survives; on a clamped clock the
 * watermark stays at 1_001_500, the cutoff is 1_000_500 and m1 is purged.
 */

import { describe, it, expect } from 'vitest';
import { DedupRing } from './DedupRing';

describe('IT-164 DedupRing clamps an injected epoch source', () => {
  it('purges an expired id across a backwards step of the injected source', () => {
    let t = 1_000_000;
    const rawClock = { now: () => t };
    const ring = new DedupRing({ ttlMs: 1000, clock: rawClock });

    ring.put('anchor'); // establishes _lastSweepAt = 1_000_000

    t = 1_000_400;
    ring.put('m1'); // m1.addedAt = 1_000_400; sweep leaves anchor alive

    t = 1_001_400;
    ring.sweep(); // cutoff 1_000_400: anchor removed, m1 (== cutoff) kept

    t = 1_001_500;
    ring.put('m2'); // peak watermark; no sweep (100 <= ttl/10)

    t = 949_000; // host steps back before m1 was added
    ring.sweep();

    // m1's TTL elapsed in real time. The clamped clock holds at 1_001_500 so
    // cutoff is 1_000_500 > 1_000_400 and m1 is gone. Without the clamp the
    // cutoff is 948_000 and m1 is still reported as a duplicate.
    expect(ring.contains('m1')).toBe(false);
    expect(ring.put('m1')).toBe(true);
  });
});
