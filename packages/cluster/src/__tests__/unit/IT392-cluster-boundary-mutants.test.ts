/**
 * IT-392 — the last cluster boundaries: equal deadlines, equal watermarks, the
 * empty unplanned list and the unref that keeps a waiter from pinning a process.
 *
 * Each case here is the edge a relational survivor sat on: `>` versus `>=` or a
 * branch whose effect was the same because the fallback matched the boundary.
 * The assertions read the exact position, the exact list and the timer handle so
 * the edge is decided by behaviour rather than by the shape of the expression.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaftAdapter } from '../../consensus/core/RaftAdapter';
import { raftAdapterAuditPort } from '../../audit/ClusterAuditTrail';
import { raftAdapterArtifactPort } from '../../tiering/ClusterArtifactStore';
import { DecisionRegister } from '../../consensus/decisions/DecisionRegister';
import { ArtifactRegister } from '../../tiering/ArtifactRegister';
import { ClusterRolloutPlanner } from '../../assemblers/rollout/ClusterRolloutPlanner';
import type { ClusterMember } from '../../assemblers/interfaces/index.js';
import { EngineBackedReplica, decodeSnapshotEnvelope } from '../../engines/EngineBackedReplica';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IT-392 — waitForApplied at the exact deadline', () => {
  it('refuses the audit wait when the clock reads exactly the deadline', async () => {
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return calls >= 3 ? 1001 : 1000;
    });
    const adapter = {
      getAppliedIndex: async () => 0,
    } as unknown as RaftAdapter;
    const port = raftAdapterAuditPort(adapter, { appliedTimeoutMs: 0 });

    await expect(port.waitForApplied(5)).rejects.toThrow(
      'audit entry 5 committed but this replica stopped applying short of it',
    );
    expect(calls).toBe(2);
  });

  it('refuses the artifact wait when the clock reads exactly the deadline', async () => {
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return calls >= 3 ? 1001 : 1000;
    });
    const adapter = {
      getAppliedIndex: async () => 0,
    } as unknown as RaftAdapter;
    const port = raftAdapterArtifactPort(adapter, { appliedTimeoutMs: 0 });

    await expect(port.waitForApplied(5)).rejects.toThrow(
      'artifact entry 5 committed but this replica stopped applying short of it',
    );
    expect(calls).toBe(2);
  });
});

describe('IT-392 — proposed payloads that are not commands', () => {
  it('leaves the decision register alone when a proposal is not a decision envelope', () => {
    const register = new DecisionRegister();
    const absorb = vi.spyOn(register, 'absorb');
    expect(register.absorbProposed('{"key":"v"}', 1)).toBe(false);
    expect(register.absorbProposed('"text"', 2)).toBe(false);
    expect(register.absorbProposed('{"command":"extension-decision","type":"extension-decision","data":7}', 3)).toBe(
      false,
    );
    expect(absorb).not.toHaveBeenCalled();
  });

  it('leaves the artifact register alone when a proposal is not an artifact envelope', () => {
    const register = new ArtifactRegister();
    const absorb = vi.spyOn(register, 'absorb');
    expect(register.absorbProposed('{"key":"v"}', 1)).toBe(false);
    expect(register.absorbProposed('"text"', 2)).toBe(false);
    expect(register.absorbProposed('{"command":"cluster-artifact","type":"cluster-artifact","data":7}', 3)).toBe(false);
    expect(absorb).not.toHaveBeenCalled();
  });

  it('unrefs the artifact waiter timer', () => {
    const register = new ArtifactRegister();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: any[]) => void,
      ms?: number,
      ...args: any[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...args) as any;
      const original = handle.unref.bind(handle);
      handle.unref = () => {
        unref();
        return original();
      };
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const pending = register.expect('waiter', 25);
      expect(unref).toHaveBeenCalledTimes(1);
      pending.abandon();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('IT-392 — rollout planning boundaries', () => {
  const planner = new ClusterRolloutPlanner();
  const members = (...specs: Array<[string, ClusterMember['role'], string?]>): ClusterMember[] =>
    specs.map(([id, role, zone]) => (zone === undefined ? { id, role } : { id, role, zone }));

  it('answers an empty unplanned list when every planned node is a member', () => {
    const clean = planner.plan({
      nodes: ['n2'],
      members: members(['n1', 'leader'], ['n2', 'follower']),
      batchStrategy: 'one_by_one',
    });
    expect(clean.unplanned).toEqual([]);

    const empty = planner.plan({
      nodes: [],
      members: members(['n1', 'leader']),
      batchStrategy: 'one_by_one',
    });
    expect(empty.unplanned).toEqual([]);
    expect(empty.note).toBe('nothing to upgrade');
  });

  it('treats a NaN, a fractional and a one-node fixed batch size as at least one', () => {
    const specs: ClusterMember[] = [
      { id: 'n1', role: 'leader' },
      { id: 'n2', role: 'follower' },
      { id: 'n3', role: 'follower' },
    ];
    for (const batchSize of [Number.NaN, 0.5, 1]) {
      const plan = planner.plan({
        nodes: ['n2', 'n3'],
        members: specs,
        batchStrategy: 'fixed_size',
        batchSize,
      });
      expect(plan.requestedBatchSize).toBe(1);
      expect(plan.effectiveBatchSize).toBe(1);
      expect(plan.batches.map((batch) => batch.nodes)).toEqual([['n2'], ['n3']]);
    }
  });
});

describe('IT-392 — engine snapshot boundary watermark', () => {
  it('frames the boundary index and never moves the applied watermark back', async () => {
    const replica = new EngineBackedReplica({ shardId: 0, engine: new MemoryStorageEngine() });

    const first = decodeSnapshotEnvelope(await replica.snapshot(7), 0);
    expect(first.index).toBe(7);
    expect(replica.lastAppliedIndex()).toBe(7);

    const lower = decodeSnapshotEnvelope(await replica.snapshot(3), 0);
    expect(lower.index).toBe(3);
    expect(replica.lastAppliedIndex()).toBe(7);
  });
});
