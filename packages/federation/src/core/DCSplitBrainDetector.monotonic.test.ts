/**
 * DCSplitBrainDetector — monotonic expiry tests.
 *
 * Heartbeat expiry is a duration: `now - heartbeat.timestamp > timeout`. The
 * detector used to read `now` from `Date.now()`, so an NTP correction or a VM
 * migration that steps the clock backwards made that subtraction negative and
 * every `> timeout` comparison silently false. A datacenter that had gone quiet
 * for hours was never reported missing, and a split-brain that needed fencing
 * stayed invisible (MA6/MA7). `detectedAt` and a broadcast heartbeat's
 * `timestamp` moved backwards too, corrupting the event record and the peer's
 * view of time.
 *
 * Every case injects the epoch source and drives the real `broadcastHeartbeat`
 * expiry scan. None sleeps and none moves the host clock: a passing case is
 * evidence of the clamp, not of a cooperative fixture.
 */

import { describe, it, expect } from 'vitest';
import { DCSplitBrainDetector, type DCHeartbeat } from './DCSplitBrainDetector';
import { createMonotonicClock } from './MonotonicClock';
import { HLC } from '../hlc/HLC';

function heartbeat(dcId: string, timestamp: number): DCHeartbeat {
  return {
    dcId,
    nodeId: `${dcId}/node-1`,
    hlc: { wallTime: timestamp, logical: 1, nodeId: `${dcId}/node-1` },
    appliedCount: 0,
    timestamp,
  };
}

function makeDetector(clock: ReturnType<typeof createMonotonicClock>): DCSplitBrainDetector {
  return new DCSplitBrainDetector({
    nodeId: 'dc-0/node-1',
    dcId: 'dc-0',
    hlc: new HLC('dc-0/node-1'),
    heartbeatIntervalMs: 100,
    missedHeartbeatThreshold: 2, // 200 ms timeout
    autoRecover: false,
    clock,
  });
}

describe('DCSplitBrainDetector — monotonic heartbeat expiry', () => {
  it('SB.1 — a silence crossing a backwards step is still reported', () => {
    let t = 1_000_000;
    const clock = createMonotonicClock(() => t);
    const d = makeDetector(clock);
    d.start();
    const expired: { dcId: string; silenceMs: number }[] = [];
    d.onHeartbeatExpired((e) => expired.push(e));

    // The peer spoke at the watermark.
    d.receiveHeartbeat(heartbeat('dc-2', 1_000_000));

    // Real time advances 500 ms past the 200 ms timeout. The running detector
    // observes the clock on every broadcast; here generateHeartbeat stands in
    // for that tick and pins the watermark at 1_000_500.
    t = 1_000_500;
    d.generateHeartbeat();

    // Now the host clock steps back to before the heartbeat. Under Date.now()
    // the scan sees 950_000 - 1_000_000 = -50_000, never > 200: the silence
    // vanishes. The clamp holds at 1_000_500, so it is still reported.
    t = 950_000;
    d['broadcastHeartbeat']();

    expect(expired).toHaveLength(1);
    expect(expired[0]!.dcId).toBe('dc-2');
    // The clamp holds at 1_000_500, so the reported silence is exactly 500 ms.
    // Asserting the exact duration (not merely `> timeout`) is what makes this
    // a regression: a raw Date.now() reads the host epoch (~1.7e12), so its
    // silence is enormous rather than 500, and this case fails on the old code.
    expect(expired[0]!.silenceMs).toBe(500);
    d.stop();
  });

  it('SB.2 — a heartbeat timestamp cannot move backwards', () => {
    let t = 2_000_000;
    const clock = createMonotonicClock(() => t);
    const d = makeDetector(clock);

    const first = d.generateHeartbeat().timestamp;
    t = 1_900_000; // NTP steps back 100 s
    const second = d.generateHeartbeat().timestamp;

    expect(first).toBe(2_000_000);
    expect(second).toBe(2_000_000);
    expect(second).toBeGreaterThanOrEqual(first);
  });

  it('SB.3 — a silence fully inside the window is not reported even after a step', () => {
    let t = 3_000_000;
    const clock = createMonotonicClock(() => t);
    const d = makeDetector(clock);
    d.start();
    const expired: string[] = [];
    d.onHeartbeatExpired((e) => expired.push(e.dcId));

    d.receiveHeartbeat(heartbeat('dc-2', 3_000_000));
    // 100 ms of real silence — inside the 200 ms window — then a backwards step.
    t = 3_000_100;
    t = 2_990_000;
    d['broadcastHeartbeat']();

    expect(expired).toHaveLength(0);
    d.stop();
  });

  it('SB.4 — detectedAt holds the watermark through a backwards step', () => {
    let t = 4_000_000;
    const clock = createMonotonicClock(() => t);
    const d = makeDetector(clock);
    d.start();
    const seen: number[] = [];
    d.onSplitBrainDetected((e) => seen.push(e.detectedAt));

    // Advance the watermark, then step back before feeding two diverged chains.
    // generateHeartbeat observes the clock, so the watermark stays pinned at
    // the peak once the source steps back.
    t = 4_000_500;
    d.generateHeartbeat();
    t = 3_990_000;

    const feed = (dcId: string, wallTime: number) => {
      for (let i = 0; i < 5; i++) {
        d.receiveHeartbeat({
          dcId,
          nodeId: `${dcId}/node-1`,
          hlc: { wallTime, logical: 4 - (4 - i), nodeId: `${dcId}/node-1` },
          appliedCount: 0,
          timestamp: t,
        });
      }
    };
    feed('dc-A', 101);
    feed('dc-B', 100);

    expect(seen.length).toBeGreaterThan(0);
    // Exact, not a lower bound: every detectedAt is produced by the clamped
    // clock at the pinned watermark. A raw Date.now() would publish the host
    // epoch (~1.7e12) instead, so an exact assertion fails on the old code and
    // a `>= watermark` assertion would let it through.
    for (const at of seen) {
      expect(at).toBe(4_000_500);
    }
    d.stop();
  });
});
