/**
 * IT-154 — a heartbeat must not revive a DC whose recovery never resolved.
 *
 * The manager's contract is that a failed DC "is not declared healthy until
 * `recover` resolves, and a rejection leaves it failed". A heartbeat is only
 * evidence that the transport reached the DC — it is not the reconfiguration
 * the recover hook stands for. When a recover hook is configured, allowing a
 * heartbeat to flip `healthy` back to true silently routes writes into a DC
 * whose resources were never reconfigured and whose pending events were never
 * replayed. Without a hook the historical state-only flip still applies.
 */
import { describe, it, expect, vi } from 'vitest';
import { CatastrophicFailoverManager, type CatastrophicFailoverHooks } from '../CatastrophicFailoverManager';
import { createMonotonicClock, type MonotonicClock } from '../MonotonicClock';
import { TopologyManager } from '../../topology/TopologyManager';
import type { ReplicationTarget } from '../../interfaces/replication/IMultiLeaderReplication';

function makeTarget(overrides: Partial<ReplicationTarget> & { nodeId: string }): ReplicationTarget {
  return {
    dc: overrides.dc ?? 'dc-east',
    address: overrides.address ?? '127.0.0.1:7001',
    topology: overrides.topology ?? 'cross-dc',
    maxBackoffSeconds: overrides.maxBackoffSeconds ?? 60,
    ...overrides,
  };
}

function makeTopology(): TopologyManager {
  return new TopologyManager({
    nodeId: 'node-1',
    dc: 'dc-west',
    peers: [makeTarget({ nodeId: 'node-3', dc: 'dc-east' })],
  });
}

function makeClockedFailover(hooks: CatastrophicFailoverHooks = {}): {
  fm: CatastrophicFailoverManager;
  setNow: (ms: number) => void;
} {
  let t = 0;
  const clock: MonotonicClock = createMonotonicClock(() => t);
  const fm = new CatastrophicFailoverManager(makeTopology(), 1_000, hooks, clock);
  return {
    fm,
    setNow: (ms: number) => {
      t = ms;
    },
  };
}

function failDC(clocked: ReturnType<typeof makeClockedFailover>, dc = 'dc-east'): void {
  clocked.setNow(0);
  clocked.fm.recordHeartbeat(dc);
  clocked.setNow(60_000);
  expect(clocked.fm.detectDCFailure(dc)).toBe(true);
}

describe('IT-154 — heartbeat respects an injected recover boundary', () => {
  it('keeps a DC unhealthy when a heartbeat arrives after a rejected recovery', async () => {
    const recover = vi.fn(async () => {
      throw new Error('resource refused reconfiguration');
    });
    const clocked = makeClockedFailover({ recover });
    const fm = clocked.fm;
    failDC(clocked);

    await fm.recoverDC('dc-east');
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(false);

    // A transport heartbeat reached the DC, but recover never resolved. The DC
    // must stay failed with its pending work intact until recoverDC succeeds.
    fm.recordHeartbeat('dc-east');
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(false);
  });

  it('still updates lastSeen on the heartbeat without flipping health', async () => {
    const recover = vi.fn(async () => {
      throw new Error('not ready');
    });
    const clocked = makeClockedFailover({ recover });
    const fm = clocked.fm;
    failDC(clocked);
    await fm.recoverDC('dc-east');

    const before = fm.getDCHealth().get('dc-east')!.lastSeen;
    clocked.setNow(70_000);
    fm.recordHeartbeat('dc-east');
    const after = fm.getDCHealth().get('dc-east')!.lastSeen;

    expect(after).toBeGreaterThan(before);
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(false);
  });

  it('keeps the no-hook state-only flip on heartbeat', () => {
    const clocked = makeClockedFailover();
    const fm = clocked.fm;
    failDC(clocked);
    fm.recordHeartbeat('dc-east');
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(true);
  });
});
