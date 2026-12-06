/**
 * IT-156 — dropping a publication keeps tables a live subscription still reads.
 *
 * CDCPublicationRegistry.ts:6: "dropPublication: remove a publication,
 * unwatching tables nobody else reads". "Nobody else" includes a subscription
 * still attached to those tables. The old implementation computed stillWatched
 * from other publications only, so dropping a publication unwatched a table a
 * live subscription depended on; a real engine (WalTailCDCEngine) then stopped
 * delivering changes and the subscription's pump went silent.
 */
import { describe, it, expect } from 'vitest';
import { CDCEngine } from '../CDCEngine';
import { CDCPublicationRegistry } from '../CDCPublicationRegistry';

describe('IT-156 — dropPublication keeps subscription-watched tables', () => {
  it('does not unwatch a table a live subscription still reads', async () => {
    const engine = new CDCEngine({ nodeId: 'dc-a' });
    const manager = new CDCPublicationRegistry({ nodeId: 'dc-a', engine });

    await manager.createPublication('pub', ['orders']);
    await manager.createSubscription('sub-orders', 'pub', 'postgres://downstream/db');
    expect(engine.getWatchedTables()).toContain('orders');

    await manager.dropPublication('pub');

    // The publication is gone, but the subscription still needs the table.
    expect(engine.getWatchedTables()).toContain('orders');
    const subs = await manager.getSubscriptions();
    expect(subs).toHaveLength(1);
  });

  it('still unwatches a table nobody reads after the subscription is gone', async () => {
    const engine = new CDCEngine({ nodeId: 'dc-a' });
    const manager = new CDCPublicationRegistry({ nodeId: 'dc-a', engine });

    await manager.createPublication('pub', ['orders']);
    await manager.createSubscription('sub-orders', 'pub', 'postgres://downstream/db');
    await manager.dropSubscription('sub-orders');
    await manager.dropPublication('pub');

    expect(engine.getWatchedTables()).not.toContain('orders');
  });
});
