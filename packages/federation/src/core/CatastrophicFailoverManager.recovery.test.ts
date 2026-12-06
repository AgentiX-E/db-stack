/**
 * CatastrophicFailoverManager — recovery-consultation tests.
 *
 * F-07 / P3-81: `recoverDC()` used to be `await setTimeout(0)` plus a boolean
 * flip and a clear of a `pendingEvents` counter nothing ever incremented.
 * A recovery that never asks the resource it is recovering is not a recovery.
 * These tests pin the contract that a failed DC becomes healthy only after the
 * injected, engine-agnostic recovery action resolves, and that its pending
 * work is handed to that action rather than silently discarded.
 */

import { describe, it, expect, vi } from 'vitest';
import { CatastrophicFailoverManager, type CatastrophicFailoverHooks } from './CatastrophicFailoverManager';
import { createMonotonicClock, type MonotonicClock } from './MonotonicClock';
import { TopologyManager } from '../topology/TopologyManager';
import type { ReplicationTarget } from '../interfaces/replication/IMultiLeaderReplication';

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

interface ClockedFailover {
  fm: CatastrophicFailoverManager;
  setNow: (ms: number) => void;
}

function makeClockedFailover(hooks: CatastrophicFailoverHooks = {}): ClockedFailover {
  // Drive a real clamped clock instead of spying on `Date.now`: the manager
  // anchors its watermark at construction, so a mocked wall clock pinned below
  // that anchor would be clamped away rather than observed.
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

function failDC(clocked: ClockedFailover, dc = 'dc-east'): void {
  clocked.setNow(0);
  clocked.fm.recordHeartbeat(dc);
  clocked.setNow(60_000);
  expect(clocked.fm.detectDCFailure(dc)).toBe(true);
}

describe('CatastrophicFailoverManager — recovery consults the resource', () => {
  it('marks a DC healthy only after the injected recovery action resolves', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recover = vi.fn(async () => {
      await gate;
    });
    const clocked = makeClockedFailover({ recover });
    const fm = clocked.fm;
    failDC(clocked);
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(false);

    const pending = fm.recoverDC('dc-east');
    // Before the resource confirms recovery, the DC must not be declared healthy.
    expect(recover).toHaveBeenCalledTimes(1);
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(false);

    release();
    await pending;
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(true);
  });

  it('hands the pending-event count to the recovery action and clears it on success', async () => {
    const recover = vi.fn(async () => {});
    const clocked = makeClockedFailover({ recover });
    const fm = clocked.fm;
    failDC(clocked);
    fm.recordPendingEvent('dc-east', 3);
    fm.recordPendingEvent('dc-east', 2);
    expect(fm.getDCHealth().get('dc-east')!.pendingEvents).toBe(5);

    await fm.recoverDC('dc-east');

    expect(recover).toHaveBeenCalledWith('dc-east', 5);
    expect(fm.getDCHealth().get('dc-east')!.pendingEvents).toBe(0);
  });

  it('keeps the DC unhealthy and reports through onError when recovery rejects', async () => {
    const failure = new Error('resource refused reconfiguration');
    const recover = vi.fn(async () => {
      throw failure;
    });
    const onError = vi.fn();
    const clocked = makeClockedFailover({ recover, onError });
    const fm = clocked.fm;
    failDC(clocked);
    fm.recordPendingEvent('dc-east', 4);

    await expect(fm.recoverDC('dc-east')).resolves.toBeUndefined();

    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(false);
    expect(fm.getDCHealth().get('dc-east')!.pendingEvents).toBe(4);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe('resource refused reconfiguration');
  });

  it('converts a non-Error recovery rejection into an Error for onError', async () => {
    const onError = vi.fn();
    const clocked = makeClockedFailover({
      recover: async () => {
        throw 42; // eslint-disable-line no-throw-literal
      },
      onError,
    });
    const fm = clocked.fm;
    failDC(clocked);
    await fm.recoverDC('dc-east');
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0]![0] as Error).message).toBe('42');
  });

  it('keeps the DC unhealthy on a failed recovery even when no onError hook is set', async () => {
    const clocked = makeClockedFailover({
      recover: async () => {
        throw new Error('boom');
      },
    });
    const fm = clocked.fm;
    failDC(clocked);
    await expect(fm.recoverDC('dc-east')).resolves.toBeUndefined();
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(false);
  });

  it('keeps the legacy no-callback behaviour: a plain state flip still works', async () => {
    const clocked = makeClockedFailover();
    const fm = clocked.fm;
    failDC(clocked);
    await fm.recoverDC('dc-east');
    expect(fm.getDCHealth().get('dc-east')!.healthy).toBe(true);
  });

  it('ignores pending events for an unknown DC instead of creating a phantom entry', () => {
    const fm = new CatastrophicFailoverManager(makeTopology(), 1_000);
    fm.recordPendingEvent('does-not-exist', 9);
    expect(fm.getDCHealth().has('does-not-exist')).toBe(false);
  });

  it('still throws synchronously for an unknown DC on recoverDC', async () => {
    const fm = new CatastrophicFailoverManager(makeTopology(), 1_000);
    await expect(fm.recoverDC('unknown')).rejects.toThrow('not found');
  });

  it('judges a failure against the observed silence, not the construction clock', () => {
    const clocked = makeClockedFailover();
    clocked.setNow(1_000_000);
    const fm = clocked.fm;
    // The detector watched this DC go quiet for 5 000 ms; the manager was only
    // constructed a moment ago. Feeding the real silence must create a failure
    // the manager's own clock would have refused to see.
    fm.observeSilence('dc-east', 5_000);
    expect(fm.detectDCFailure('dc-east')).toBe(true);
  });

  it('ignores an observed silence for an unknown DC instead of creating a phantom entry', () => {
    const fm = new CatastrophicFailoverManager(makeTopology(), 1_000);
    fm.observeSilence('does-not-exist', 5_000);
    expect(fm.getDCHealth().has('does-not-exist')).toBe(false);
  });
});
