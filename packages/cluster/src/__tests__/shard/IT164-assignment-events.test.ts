/**
 * IT-164 RED: every path that changes shard assignment must fire onShardAssigned.
 *
 * Written contract (src/interfaces/shard/IShardManager.ts:64-67):
 *   "Event: fires when shard assignments change."
 *
 * assignShard/removeShard fired the callbacks, but rebalance(), addNode() and
 * removeNode() rewrote entry.nodeIds silently. Subscribers — including the
 * cluster's own routing — never learned about the most important reassignment
 * paths. These tests use a real HashShardStrategy and a real callback collector,
 * no mocks.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ShardManager } from '../../shard/ShardManager';
import { HashShardStrategy } from '../../shard/ShardStrategy';

describe('IT-164 assignment events on topology changes', () => {
  let manager: ShardManager;
  let seen: Array<{ shardId: string; nodes: string[] }>;

  beforeEach(async () => {
    manager = new ShardManager();
    await manager.initialize(new HashShardStrategy());
    await manager.assignShard('shard-a', ['n1']);
    seen = [];
    manager.onShardAssigned((shardId, nodes) => seen.push({ shardId, nodes }));
  });

  it('rebalance fires onShardAssigned when a shard moves', async () => {
    // HashShardStrategy assigns shard-a's primary to n1 when both nodes are
    // present (primaryIdx 0). Starting on n2 makes rebalance a real move.
    await manager.assignShard('shard-a', ['n2']);
    seen = [];

    const result = await manager.rebalance(['n1', 'n2']);
    expect(result.success).toBe(true);

    const dist = await manager.getDistribution();
    expect(dist.data!['shard-a']).toEqual(['n1']);
    expect(seen.some((e) => e.shardId === 'shard-a')).toBe(true);
  });

  it('addNode fires onShardAssigned for affected shards', async () => {
    const result = await manager.addNode('n2');
    expect(result.success).toBe(true);

    expect(seen.length).toBeGreaterThan(0);
  });

  it('removeNode fires onShardAssigned for affected shards', async () => {
    await manager.assignShard('shard-a', ['n1', 'n2']);
    seen = [];
    const result = await manager.removeNode('n2');
    expect(result.success).toBe(true);

    expect(seen.length).toBeGreaterThan(0);
  });

  it('a rebalance that leaves assignment unchanged fires no event (CONTROL)', async () => {
    // shard-a's primary is n1 with nodes [n1, n2]; rebalancing to the same
    // set leaves every nodeIds identical, so no assignment event is emitted.
    await manager.assignShard('shard-a', ['n1']);
    await manager.assignShard('shard-b', ['n2']);
    seen = [];

    const result = await manager.rebalance(['n1', 'n2']);
    expect(result.success).toBe(true);
    expect(seen).toHaveLength(0);
  });
});
