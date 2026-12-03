/**
 * IT-160 — the default failover timings match the documented constants.
 *
 * Contract (HAFailoverDetector.ts:33-35, 94, 112): "leaderlessFailoverTimeoutMs
 * = 15000ms (15 Raft election cycles)" and "Startup grace: no failover actions
 * for first 15s"; both config fields document `(default: 15000ms)`. The
 * DEFAULT_CONFIG set 8000 / 5000 instead — an external failover detector that
 * intervened before Raft's own election had finished.
 */

import { describe, it, expect } from 'vitest';
import { HAFailoverDetector } from '../../ha/HAFailoverDetector';
import { createMonotonicClock } from '../../consensus/helpers/MonotonicClock';
import type { IClusterTopology, IConsensusLayer } from '../../consensus/interfaces/interfaces';

function topology(): IClusterTopology {
  return {
    getNodeId: () => 'node-1',
    getPeerIds: () => ['node-2', 'node-3'],
    isPeerAlive: () => true,
    onTopologyChange: () => {},
  } as IClusterTopology;
}

function leaderlessConsensus(): IConsensusLayer {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    propose: () => Promise.resolve(1),
    isLeader: () => Promise.resolve(false),
    getLeader: () => Promise.resolve(null),
    getCommitIndex: () => Promise.resolve(-1),
    registerShard: () => {},
    removeShard: () => Promise.resolve(),
    notifyTopologyChange: () => Promise.resolve(),
    getHealthStatus: () => Promise.resolve([{ shardId: 's0' }]),
    campaign: () => Promise.resolve(),
    on: () => {},
    off: () => {},
    setForceLeader: () => {},
  } as unknown as IConsensusLayer;
}

describe('IT-160: documented default failover timings', () => {
  it('does not fire quorum_loss at 9s with the default leaderless timeout', async () => {
    let t = 1_000_000;
    const clock = createMonotonicClock(() => t);
    // Only the grace period is overridden; leaderlessFailoverTimeoutMs takes
    // its default, which the contract pins at 15000ms.
    const d = new HAFailoverDetector({ startupGracePeriodMs: 0 }, topology(), leaderlessConsensus(), { clock });
    const events: string[] = [];
    d.onFailover((e) => events.push(e.type));
    d.registerShard('s0');
    d.start();

    await d.checkNow(); // records the leaderless start at t=1_000_000
    expect(events).toHaveLength(0);

    t += 9_000; // 9s — past the old 8000 default, below the documented 15000
    await d.checkNow();
    expect(events).toHaveLength(0);

    d.stop();
  });

  it('does fire quorum_loss past the documented 15s default', async () => {
    let t = 2_000_000;
    const clock = createMonotonicClock(() => t);
    const d = new HAFailoverDetector({ startupGracePeriodMs: 0 }, topology(), leaderlessConsensus(), { clock });
    const events: string[] = [];
    d.onFailover((e) => events.push(e.type));
    d.registerShard('s0');
    d.start();

    await d.checkNow();
    t += 15_000; // exactly the documented threshold
    await d.checkNow();
    expect(events).toContain('quorum_loss');

    d.stop();
  });
});
