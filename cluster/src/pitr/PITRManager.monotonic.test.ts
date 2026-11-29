/**
 * PITRManager — monotonic retention and timing tests.
 *
 * Four PITR decisions are durations on the epoch clock:
 *   - WAL retention:      `cutoff = now - maxCheckpointAgeMs`
 *   - RPO:                `now - lastCheckpointTime`
 *   - restore RTO:        `now - startTime`
 *
 * The manager used to read `now` from `Date.now()`. An NTP correction or a VM
 * migration that steps the clock backwards shrinks every one of those readings:
 * the retention cutoff moves into the past, so an expired WAL segment survives
 * forever and the log grows without bound (P1, disk exhaustion); the RPO goes
 * negative, so a monitor reads a recovery objective that cannot exist; a restore
 * reports a negative RTO for work that really took time.
 *
 * Every case injects the epoch source, pins the watermark at a real observation,
 * then steps the source back. None sleeps and none moves the host clock: a
 * passing case is evidence of the clamp, not of a cooperative fixture.
 */

import { describe, it, expect } from 'vitest';
import { PITRManager, type WALEntry } from './PITRManager';
import { createMonotonicClock } from '../consensus/helpers/MonotonicClock';

function wal(index: number, timestamp: number, data = `key-${index}=v`): WALEntry {
  return { entryId: `wal-${index}`, shardId: 's1', index, term: 1, data, timestamp };
}

describe('PITRManager — monotonic retention and timing', () => {
  it('P.1 — an expired WAL segment is reclaimed across a backwards step', () => {
    let t = 9_998_000;
    const clock = createMonotonicClock(() => t);
    const pitr = new PITRManager({ maxCheckpointAgeMs: 1_000 }, { clock });
    pitr.enable('s1');

    // Recorded while the clock read 9_998_000, so it is fresh then.
    pitr.recordWAL(wal(1, 9_998_000));

    // 2 s of real time pass and a checkpoint pins the watermark at 10_000_000.
    // The segment is now beyond the 1 s retention window.
    t = 10_000_000;
    pitr.createCheckpoint('s1', 0, 1, Buffer.from('a=1')); // reads the clock

    // The host clock jumps back before the segment was written. Under
    // Date.now() the cutoff becomes 9_993_000 - 1_000 = 8_993_000, so the stale
    // segment looks future-dated and is kept forever. The clamp holds at
    // 10_000_000, so the cutoff stays 9_999_000 and the segment is reclaimed.
    t = 9_993_000;
    pitr.recordWAL(wal(100, 10_000_000)); // triggers enforceWALRetention

    expect(pitr.getWALCount('s1')).toBe(1); // only the fresh segment survives
  });

  it('P.2 — the RPO cannot go negative after a backwards step', () => {
    let t = 20_000_000;
    const clock = createMonotonicClock(() => t);
    const pitr = new PITRManager({}, { clock });
    pitr.enable('s1');

    // A checkpoint was taken at the watermark, then 500 ms of real time passed.
    t = 20_000_000;
    pitr.createCheckpoint('s1', 1, 1, Buffer.from('a=1'));
    t = 20_000_500;
    pitr.getRPO('s1'); // pins the watermark at the observed 20_000_500

    // Backwards step below the checkpoint. Raw Date.now() would report
    // 19_990_000 - 20_000_000 = -10_000 ms: a negative recovery objective.
    t = 19_990_000;
    const rpo = pitr.getRPO('s1');

    expect(rpo).toBeGreaterThanOrEqual(0);
    // Exact: the clamp holds the observed peak, so the RPO is the 500 ms that
    // really elapsed before the step. A raw clock reads the stepped-back epoch.
    expect(rpo).toBe(500);
  });

  it('P.3 — a restore RTO cannot go negative after a backwards step', async () => {
    let t = 30_000_000;
    const clock = createMonotonicClock(() => t);
    const pitr = new PITRManager({}, { clock });
    pitr.enable('s1');
    pitr.createCheckpoint('s1', 1, 1, Buffer.from('a=1'));

    // Pin the watermark at the peak with a real observation, then step back.
    t = 30_000_200;
    pitr.getRPO('s1');
    t = 29_990_000;

    const result = await pitr.restore('s1', 30_000_000);
    // Raw Date.now(): RTO = 29_990_000 - 30_000_200 = -10_200 ms.
    expect(result.rtoMs).toBeGreaterThanOrEqual(0);
    expect(result.rtoMs).toBe(0); // clamped start and end both hold the peak
  });

  it('P.4 — a fresh WAL segment inside the window is kept through a step', () => {
    let t = 39_999_800;
    const clock = createMonotonicClock(() => t);
    const pitr = new PITRManager({ maxCheckpointAgeMs: 1_000 }, { clock });
    pitr.enable('s1');

    // 200 ms old — inside the 1 s window — then a backwards step.
    pitr.recordWAL(wal(1, 39_999_800));
    t = 40_000_000;
    pitr.createCheckpoint('s1', 0, 1, Buffer.from('a=1')); // pin at the peak
    t = 39_990_000;
    pitr.recordWAL(wal(100, 40_000_100)); // fresh segment triggers retention

    // Negative guard: both segments are still inside the window at the
    // watermark, so neither is reclaimed on either clock.
    expect(pitr.getWALCount('s1')).toBe(2);
  });
});
