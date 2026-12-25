/**
 * IT-394 — the cluster adapters behind the node rolling-upgrade ports:
 * `ClusterBatchPlanner` supplies order and feasibility; `quorumHealthCheck`
 * proves a majority and a live leader after every batch.
 */

import { describe, expect, it } from 'vitest';
import type { ClusterMember } from '../../interfaces/index.js';
import { ClusterBatchPlanner } from '../ClusterBatchPlanner.js';
import { quorumHealthCheck } from '../QuorumHealthCheck.js';

const members: readonly ClusterMember[] = [
  { id: 'leader', role: 'leader', zone: 'a' },
  { id: 'f1', role: 'follower', zone: 'a' },
  { id: 'f2', role: 'follower', zone: 'b' },
];

describe('IT-394 · ClusterBatchPlanner', () => {
  it('adapts a live snapshot and strategy to the orchestrator batch plan', async () => {
    const planner = new ClusterBatchPlanner(async () => members);
    const result = await planner.plan({
      nodes: ['leader', 'f1', 'f2'],
      batchStrategy: 'fixed_size',
      batchSize: 1,
    });
    expect(result.feasible).toBe(true);
    expect(result.note).toContain('leader last');
    expect(result.unplanned).toEqual([]);
    expect(result.batches.map((batch) => batch.nodes)).toEqual([['f1'], ['f2'], ['leader']]);
  });

  it('supports a synchronous source and an omitted batch size', async () => {
    const planner = new ClusterBatchPlanner(() => members);
    const result = await planner.plan({ nodes: ['f1', 'f2'], batchStrategy: 'one_by_one' });
    expect(result.batches.map((batch) => batch.nodes)).toEqual([['f1'], ['f2']]);
  });

  it('forwards the requested fixed batch size to the planner', async () => {
    const five: readonly ClusterMember[] = [
      { id: 'leader', role: 'leader', zone: 'a' },
      { id: 'f1', role: 'follower', zone: 'a' },
      { id: 'f2', role: 'follower', zone: 'b' },
      { id: 'f3', role: 'follower', zone: 'a' },
      { id: 'f4', role: 'follower', zone: 'b' },
    ];
    const nodes = ['f1', 'f2', 'f3', 'f4'];
    const planner = new ClusterBatchPlanner(() => five);
    const sized = await planner.plan({ nodes, batchStrategy: 'fixed_size', batchSize: 2 });
    expect(sized.batches.map((batch) => batch.nodes.length)).toEqual([2, 2]);
    const defaulted = await planner.plan({ nodes, batchStrategy: 'fixed_size' });
    expect(defaulted.batches.map((batch) => batch.nodes.length)).toEqual([1, 1, 1, 1]);
  });

  it('reports an infeasible snapshot without hiding the planned nodes', async () => {
    const planner = new ClusterBatchPlanner(() => [{ id: 'only', role: 'leader' }]);
    const result = await planner.plan({ nodes: ['only'], batchStrategy: 'one_by_one' });
    expect(result.feasible).toBe(false);
    expect(result.batches).toEqual([{ nodes: ['only'] }]);
  });

  it('names planned nodes the topology does not contain', async () => {
    const planner = new ClusterBatchPlanner(() => members);
    const result = await planner.plan({ nodes: ['f1', 'ghost'], batchStrategy: 'one_by_one' });
    expect(result.unplanned).toEqual([{ id: 'ghost', reason: 'not a member of this group' }]);
  });
});

describe('IT-394 · quorumHealthCheck', () => {
  it('treats the snapshot as live when no isAlive probe is supplied', async () => {
    const check = quorumHealthCheck({ members: () => members });
    const health = await check('f1');
    expect(health.healthy).toBe(true);
    expect(health.nodes).toHaveLength(3);
    expect(health.nodes[0]).toMatchObject({
      healthy: true,
      details: { nodeId: 'leader', role: 'leader', alive: true },
    });
  });

  it('passes with a live majority that includes the leader', async () => {
    const check = quorumHealthCheck({
      members: async () => members,
      isAlive: async (member) => member.id !== 'f2',
    });
    const health = await check('f1');
    expect(health.healthy).toBe(true);
    expect(health.nodes.map((node) => node.healthy)).toEqual([true, true, false]);
  });

  it('fails without the leader even when two followers are alive', async () => {
    const check = quorumHealthCheck({
      members: () => members,
      isAlive: (member) => member.role !== 'leader',
    });
    const health = await check('f1');
    expect(health.healthy).toBe(false);
    expect(health.nodes.map((node) => node.healthy)).toEqual([false, true, true]);
  });

  it('fails when fewer than a majority of voters answer', async () => {
    const check = quorumHealthCheck({
      members: () => members,
      isAlive: (member) => member.id === 'leader',
    });
    expect((await check('leader')).healthy).toBe(false);
  });

  it('fails an empty or learner-only group', async () => {
    expect((await quorumHealthCheck({ members: () => [] })('x')).healthy).toBe(false);
    expect(
      (
        await quorumHealthCheck({
          members: () => [{ id: 'l1', role: 'learner' }],
        })('l1')
      ).healthy,
    ).toBe(false);
  });

  it('counts learners out of the voter majority', async () => {
    const withLearners: readonly ClusterMember[] = [
      ...members,
      { id: 'l1', role: 'learner' },
      { id: 'l2', role: 'learner' },
    ];
    const check = quorumHealthCheck({
      members: () => withLearners,
      isAlive: (member) => member.role !== 'learner',
    });
    const health = await check('f1');
    expect(health.healthy).toBe(true);
    expect(health.nodes).toHaveLength(3);
  });
});
