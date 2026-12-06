/**
 * DedupRing — monotonic TTL tests.
 *
 * The dedup window is a duration: an entry is a duplicate only while
 * `now - addedAt < ttlMs`. The ring used to read `now` from `Date.now()` in
 * `put`, `sweep` and `sweepIfDue`. A backwards clock step made the cutoff move
 * earlier and `now - _lastSweepAt` go negative, so:
 *   - an already-expired message ID was never purged, and a legitimate replay
 *     of that ID (after a restart, or from a re-sent frame) was dropped as a
 *     duplicate — silent data loss;
 *   - the periodic sweep was suppressed indefinitely, so capacity eviction and
 *     TTL eviction both stopped.
 *
 * Every case injects the epoch source. None sleeps or moves the host clock: a
 * passing case is evidence of the clamp, not of a cooperative fixture.
 */

import { describe, it, expect } from 'vitest';
import { DedupRing } from './DedupRing';
import { createMonotonicClock } from '../core/MonotonicClock';

describe('DedupRing — monotonic dedup window', () => {
  it('DR.1 — an entry past its TTL is purged across a backwards step', () => {
    let t = 1_000_000;
    const clock = createMonotonicClock(() => t);
    const ring = new DedupRing({ ttlMs: 1000, clock });

    ring.put('msg-1');

    // 1.5 s of normal operation passes; a later message pins the clock's
    // watermark at the peak, as it would under real traffic.
    t = 1_001_500;
    ring.put('msg-2');

    // Then the host clock steps back before the ID was added. Under Date.now()
    // the cutoff becomes 949_000 - 1000 and the entry (added at 1_000_000) is
    // never old enough to purge. The clamp keeps the clock at 1_001_500.
    t = 949_000;
    ring.sweep();

    expect(ring.contains('msg-1')).toBe(false);
  });

  it('DR.2 — a legitimate replay after a backwards step is accepted', () => {
    let t = 2_000_000;
    const clock = createMonotonicClock(() => t);
    const ring = new DedupRing({ ttlMs: 1000, clock });

    expect(ring.put('msg-7')).toBe(true);
    // Real traffic advances the clock past the ID's 1 s TTL.
    t = 2_001_500;
    ring.put('msg-8');
    // Then the host clock steps back before msg-7 was added.
    t = 1_990_000;

    // The ID's TTL elapsed in real time; a re-delivered frame must be accepted,
    // not answered as a duplicate. contains() triggers the amortised sweep.
    expect(ring.contains('msg-7')).toBe(false);
    expect(ring.put('msg-7')).toBe(true);
  });

  it('DR.3 — a recent entry stays deduped across a backwards step', () => {
    let t = 3_000_000;
    const clock = createMonotonicClock(() => t);
    const ring = new DedupRing({ ttlMs: 10_000, clock });

    ring.put('msg-9');
    // 1 s of silence, then a large backwards step: the entry is still inside
    // its 10 s window and must not be purged or accepted twice.
    t = 3_001_000;
    t = 2_990_000;
    ring.sweep();

    expect(ring.contains('msg-9')).toBe(true);
    expect(ring.put('msg-9')).toBe(false);
  });

  it('DR.4 — the amortised sweep is not suppressed after a backwards step', () => {
    let t = 4_000_000;
    const clock = createMonotonicClock(() => t);
    const ring = new DedupRing({ ttlMs: 1000, clock });

    // Establish a last-sweep mark, then advance past TTL after a backwards step.
    ring.put('old');
    t = 4_000_050;
    ring.sweep(); // records _lastSweepAt at the watermark
    t = 3_990_000; // host steps back 10 s
    t = 4_001_600; // real time resumes past TTL

    // contains() calls sweepIfDue(); under a raw clock, now - lastSweep would
    // be dominated by the backwards step and the sweep would not fire.
    expect(ring.contains('old')).toBe(false);
  });
});
