/**
 * IT-158 — an uninitialized ShardManager returns OperationResult, not a throw.
 *
 * docs/api-reference.md:1065-1067: "Shard lifecycle over a pluggable
 * IShardStrategy: assign, remove, rebalance as nodes join and leave, and answer
 * 'which shard owns this key'. Every method returns an OperationResult rather
 * than throwing."
 *
 * Nine methods called ensureInitialized(), which threw synchronously when no
 * strategy had been registered — so the very contract that promised no throws
 * broke on a fresh manager. getStrategy() is not covered by the promise (it
 * returns IShardStrategy, not OperationResult) and keeps its throw.
 */

import { describe, it, expect } from 'vitest';
import { ShardManager } from '../../shard/ShardManager.js';

describe('IT-158: uninitialized ShardManager returns an error result', () => {
  it('listShards resolves with success:false instead of rejecting', async () => {
    const m = new ShardManager();
    await expect(m.listShards()).resolves.toMatchObject({ success: false });
  });

  it('getShardForKey resolves with success:false instead of rejecting', async () => {
    const m = new ShardManager();
    await expect(m.getShardForKey('k')).resolves.toMatchObject({ success: false });
  });

  it('assignShard resolves with success:false instead of rejecting', async () => {
    const m = new ShardManager();
    await expect(m.assignShard('s0', ['n1'])).resolves.toMatchObject({ success: false });
  });

  it('rebalance resolves with success:false instead of rejecting', async () => {
    const m = new ShardManager();
    await expect(m.rebalance(['n1', 'n2'])).resolves.toMatchObject({ success: false });
  });

  it('every other OperationResult method also resolves with success:false', async () => {
    const m = new ShardManager();
    await expect(m.getShardNodes('s0')).resolves.toMatchObject({ success: false });
    await expect(m.getDistribution()).resolves.toMatchObject({ success: false });
    await expect(m.removeShard('s0')).resolves.toMatchObject({ success: false });
    await expect(m.addNode('n1')).resolves.toMatchObject({ success: false });
    await expect(m.removeNode('n1')).resolves.toMatchObject({ success: false });
  });

  it('getStrategy still throws (it does not return OperationResult)', () => {
    const m = new ShardManager();
    expect(() => m.getStrategy()).toThrow(/not initialized/);
  });
});
