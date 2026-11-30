/**
 * CatastrophicFailoverManager — monotonic-clock regression tests.
 *
 * `detectDCFailure` decides a duration on a captured `lastSeen`. When the wall
 * clock steps backwards after that timestamp was pinned, a raw subtraction
 * goes negative, the timeout comparison never fires, and the DC is never
 * handed to the catastrophic-failover chain. The clock seam below injects a
 * real epoch source into `createMonotonicClock` so the clamp is exercised
 * without mocking `Date.now` or relying on fake timers.
 */

import { describe, it, expect } from 'vitest';
import { CatastrophicFailoverManager } from './CatastrophicFailoverManager';
import { createMonotonicClock, type MonotonicClock } from './MonotonicClock';
import { TopologyManager } from '../topology/TopologyManager';
import type { ReplicationTarget } from '../interfaces/replication/IMultiLeaderReplication';

const DC = 'dc-west';
const TIMEOUT_MS = 1_000;
const SILENCE_MS = 60_000;

function makeTarget(): ReplicationTarget {
  return {
    nodeId: 'node-3',
    dc: 'dc-east',
    address: '127.0.0.1:7001',
    topology: 'cross-dc',
    maxBackoffSeconds: 60,
  };
}

function makeTopology(): TopologyManager {
  return new TopologyManager({ nodeId: 'node-1', dc: DC, peers: [makeTarget()] });
}

function makeManager(source: () => number): { fm: CatastrophicFailoverManager; clock: MonotonicClock } {
  const clock = createMonotonicClock(source);
  const fm = new CatastrophicFailoverManager(makeTopology(), TIMEOUT_MS, {}, clock);
  return { fm, clock };
}

describe('CatastrophicFailoverManager — non-decreasing failure decisions', () => {
  it('still detects a failed DC after the wall clock steps backwards past its last-seen mark', () => {
    // T0 is captured from the real clock so a raw `Date.now()` read cannot
    // accidentally look like a huge elapsed time when the clock is clamped.
    const T0 = Date.now();
    let t = T0;
    const { fm, clock } = makeManager(() => t);

    // Heartbeat pins the watermark at T0.
    fm.recordHeartbeat(DC);

    // A real clamped observation of the silence that followed.
    t = T0 + SILENCE_MS;
    expect(clock.now()).toBe(T0 + SILENCE_MS);

    // NTP correction: the source moves back before the pinned heartbeat.
    t = T0 - 5_000;
    expect(clock.now()).toBe(T0 + SILENCE_MS);

    // The observed silence is still older than the timeout.
    expect(fm.detectDCFailure(DC)).toBe(true);
  });

  it('does not report a recently seen DC as failed', () => {
    const T0 = Date.now();
    const t = T0;
    const { fm } = makeManager(() => t);

    fm.recordHeartbeat(DC);

    expect(fm.detectDCFailure(DC)).toBe(false);
  });
});
