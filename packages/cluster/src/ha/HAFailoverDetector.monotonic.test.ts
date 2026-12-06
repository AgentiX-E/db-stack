/**
 * HAFailoverDetector — monotonic failover timing tests.
 *
 * Every failover decision in this detector is a duration:
 *   - startup grace: `now - startTimestamp < startupGracePeriodMs`
 *   - quorum loss:   `now - leaderlessSince >= leaderlessFailoverTimeoutMs`
 *   - leader stall:  `now - lastCommitTime >= leaderStagnationTimeoutMs`
 *
 * The detector used to read `now` from `Date.now()`. An NTP correction or a VM
 * migration that steps the host clock backwards makes every one of those
 * subtractions negative, so no comparison ever becomes true: a recovered
 * quorum is never fenced, a stalled leader is never replaced and the startup
 * grace period never expires. All failover events are silently suppressed —
 * P0 availability loss, with no counter and no error.
 *
 * Every case injects the epoch source through the monotonic clock, pins the
 * watermark at a real observation, then steps the source back. None sleeps and
 * none moves the host clock: a passing case is evidence of the clamp, not of a
 * cooperative fixture. Event timestamps are asserted exactly — the old code
 * reads the host epoch (~1.7e12) instead of the injected peak, so an exact
 * assertion fails on the broken implementation and a lower bound would not.
 */

import { describe, it, expect } from 'vitest';

import { HAFailoverDetector, type FailoverEvent } from './HAFailoverDetector';
import { createMonotonicClock } from '../consensus/helpers/MonotonicClock';
import type { IConsensusLayer, IClusterTopology } from '../consensus/interfaces/interfaces';

function topology(nodeId = 'node-1', peerIds: string[] = ['node-2', 'node-3']): IClusterTopology {
  return {
    getNodeId: () => nodeId,
    getPeerIds: () => peerIds,
    isPeerAlive: () => true,
    onTopologyChange: () => {},
  };
}

function consensus(overrides: {
  getLeader?: (shardId: string) => string | null;
  getCommitIndex?: (shardId: string) => number;
}): IConsensusLayer {
  const getLeader = overrides.getLeader ?? (() => 'node-1');
  const getCommitIndex = overrides.getCommitIndex ?? (() => 42);
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    propose: () => Promise.resolve(1),
    isLeader: () => Promise.resolve(true),
    getLeader: (s: string) => Promise.resolve(getLeader(s)),
    getCommitIndex: (s: string) => Promise.resolve(getCommitIndex(s)),
    registerShard: () => {},
    removeShard: () => Promise.resolve(),
    notifyTopologyChange: () => Promise.resolve(),
    getHealthStatus: () => Promise.resolve([{ shardId: 's0' }]),
    campaign: () => Promise.resolve(),
    on: () => {},
    off: () => {},
    setForceLeader: () => {},
  };
}

describe('HAFailoverDetector — monotonic failover timing', () => {
  it('HA.1 — a quorum loss past a backwards step still fires, at the pinned watermark', async () => {
    let t = 1_000_000;
    const clock = createMonotonicClock(() => t);
    const d = new HAFailoverDetector(
      {
        checkIntervalMs: 10,
        leaderlessFailoverTimeoutMs: 1_000,
        startupGracePeriodMs: 5_000,
      },
      topology(),
      consensus({ getLeader: () => null }),
      { clock },
    );
    const events: FailoverEvent[] = [];
    d.onFailover((e) => events.push(e));
    d.registerShard('s0');

    // start() anchors both the wall clock and the detector's start timestamp.
    d.start();

    // First check records the start of the leaderless period at 1_000_000.
    await d.checkNow();
    expect(events).toHaveLength(0);

    // Real time advances 6 s — past both the 5 s grace and the 1 s leaderless
    // timeout. An inStartupGrace() read pins the watermark at 1_006_000 without
    // running a detection cycle, mirroring how a live detector sees the clock
    // on other ticks before the step.
    t = 1_006_000;
    expect(d['inStartupGrace']()).toBe(false);

    // The host clock jumps back before the leaderless period even started.
    // Raw Date.now(): 950_000 - 1_000_000 = -50_000, so neither grace nor
    // leaderless timeout can ever fire. The clamp holds at 1_006_000.
    t = 950_000;
    await d.checkNow();

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('quorum_loss');
    expect(events[0]!.shardId).toBe('s0');
    // Exact: the old wall clock publishes its epoch, not the injected peak.
    expect(events[0]!.timestamp).toBe(1_006_000);
    d.stop();
  });

  it('HA.2 — a stalled leader fires after a backwards step, not frozen by a negative stall', async () => {
    let t = 2_000_000;
    const clock = createMonotonicClock(() => t);
    const d = new HAFailoverDetector(
      {
        checkIntervalMs: 10,
        leaderStagnationTimeoutMs: 100,
        startupGracePeriodMs: 0,
      },
      topology(),
      consensus({ getLeader: () => 'node-1', getCommitIndex: () => 42 }),
      { clock },
    );
    const events: FailoverEvent[] = [];
    d.onFailover((e) => events.push(e));
    d.registerShard('s0');
    d.start();

    // First check initializes lastCommitTime at 2_000_000 with a fixed index.
    await d.checkNow();
    expect(events).toHaveLength(0);

    // Advance 150 ms past the 100 ms stagnation timeout and pin the watermark.
    t = 2_000_150;
    expect(d['inStartupGrace']()).toBe(false);

    // Backwards step: a raw now - lastCommitTime is negative, so the stall is
    // invisible forever. The clamp keeps the 150 ms of observed progress.
    t = 1_900_000;
    await d.checkNow();

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('leader_failure');
    expect(events[0]!.suspectedLeaderId).toBe('node-1');
    expect(events[0]!.timestamp).toBe(2_000_150);
    d.stop();
  });

  it('HA.3 — a grace period still holding is not broken open by a backwards step', async () => {
    let t = 3_000_000;
    const clock = createMonotonicClock(() => t);
    const d = new HAFailoverDetector(
      {
        checkIntervalMs: 10,
        leaderlessFailoverTimeoutMs: 100,
        startupGracePeriodMs: 10_000,
      },
      topology(),
      consensus({ getLeader: () => null }),
      { clock },
    );
    const events: FailoverEvent[] = [];
    d.onFailover((e) => events.push(e));
    d.registerShard('s0');
    d.start();

    await d.checkNow();
    // 150 ms clears the leaderless timeout but stays inside the 10 s grace.
    t = 3_000_150;
    expect(d['inStartupGrace']()).toBe(true);
    t = 2_900_000;
    await d.checkNow();

    // Negative guard: no event before grace expires, on either clock.
    expect(events).toHaveLength(0);
    d.stop();
  });

  it('HA.4 — a node-failure event timestamp holds the watermark through a step', async () => {
    let t = 4_000_000;
    const clock = createMonotonicClock(() => t);
    const topo = topology('node-1', ['node-2']);
    topo.isPeerAlive = () => false; // peer already dead
    const d = new HAFailoverDetector(
      {
        checkIntervalMs: 10,
        missedHeartbeatThreshold: 1,
        startupGracePeriodMs: 0,
      },
      topo,
      consensus({ getLeader: () => 'node-1' }),
      { clock },
    );
    const events: FailoverEvent[] = [];
    d.onFailover((e) => events.push(e));
    d.registerShard('s0');
    d.start();

    // Pin the watermark above the source before the step, then step back.
    t = 4_000_500;
    expect(d['inStartupGrace']()).toBe(false);
    t = 3_900_000;
    await d.checkNow();

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('node_failure');
    expect(events[0]!.affectedNodeId).toBe('node-2');
    // The stamp is the clamped epoch, never the host epoch after a step back.
    expect(events[0]!.timestamp).toBe(4_000_500);
    d.stop();
  });
});
