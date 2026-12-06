/**
 * IT-160 — a throwing lifecycle callback must not reject the operation.
 *
 * Contract (docs/api-reference.md:1065-1067): "Every method returns an
 * OperationResult rather than throwing." A callback registered through
 * onShardAssigned/onShardRemoved that throws made assignShard()/removeShard()
 * reject their promise, breaking that contract. Sibling HAFailoverDetector.fireEvent()
 * isolates each handler; ShardManager did not.
 */

import { describe, it, expect } from 'vitest';
import { ShardManager } from '../../shard/ShardManager';
import { HashShardStrategy } from '../../shard/ShardStrategy';

async function readyManager(): Promise<ShardManager> {
  const m = new ShardManager();
  await m.initialize(new HashShardStrategy());
  return m;
}

describe('IT-160: shard lifecycle callbacks are isolated', () => {
  it('assignShard resolves an OperationResult even when a callback throws', async () => {
    const manager = await readyManager();
    manager.onShardAssigned(() => {
      throw new Error('cb-boom');
    });
    const result = await manager.assignShard('s0', ['n1']);
    expect(result.success).toBe(true);
    expect(manager.hasShard('s0')).toBe(true);
  });

  it('removeShard resolves an OperationResult even when a callback throws', async () => {
    const manager = await readyManager();
    await manager.assignShard('s0', ['n1']);
    manager.onShardRemoved(() => {
      throw new Error('cb-boom');
    });
    const result = await manager.removeShard('s0');
    expect(result.success).toBe(true);
    expect(manager.hasShard('s0')).toBe(false);
  });

  it('a throwing callback does not stop later callbacks (CONTROL)', async () => {
    const manager = await readyManager();
    const seen: string[] = [];
    manager.onShardAssigned(() => {
      throw new Error('cb-boom');
    });
    manager.onShardAssigned((id) => seen.push(id));
    await manager.assignShard('s0', ['n1']);
    expect(seen).toEqual(['s0']);
  });
});
