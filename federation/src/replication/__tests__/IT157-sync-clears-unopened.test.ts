/**
 * IT-157 — sync() reconciles unopened subscriptions with the catalogue too.
 *
 * docs/api-reference.md:762-763: "sync() also opens subscriptions created
 * after start() and closes ones dropped from the catalogue." The JSDoc says
 * "Reconcile the opened set with the catalogue: open what is new, close what
 * was dropped, retry what failed."
 *
 * sync() closed dropped subscriptions from `opened` but left their ids in
 * `unopened`, so a subscription that failed to open and was then dropped kept
 * showing up in getStatus().unopened forever — a phantom failure that never
 * cleared and made the failure count disagree with the catalogue.
 */

import { describe, it, expect } from 'vitest';
import { CDCEngine } from '../CDCEngine';
import { CDCPublicationRegistry } from '../CDCPublicationRegistry';
import { CDCSubscriptionPump } from '../CDCSubscriptionPump';

describe('IT-157: sync() clears unopened ids dropped from the catalogue', () => {
  it('removes an unopened subscription once it is dropped and sync runs', async () => {
    const engine = new CDCEngine({ nodeId: 'n' });
    const registry = new CDCPublicationRegistry({ nodeId: 'n', engine });
    await registry.createPublication('pub', ['orders']);
    await registry.createSubscription('sub-bad', 'pub', 'bogus://nothing');

    const pump = new CDCSubscriptionPump({
      engine,
      registry,
      resolveSink: () => {
        throw new Error('unknown scheme');
      },
    });

    await pump.start();
    expect(pump.getStatus().unopened).toEqual(['sub-bad']);

    await registry.dropSubscription('sub-bad');
    await pump.sync();

    expect(pump.getStatus().unopened).toEqual([]);

    await pump.stop();
  });
});
