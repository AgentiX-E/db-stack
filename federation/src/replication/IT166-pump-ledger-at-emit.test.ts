/**
 * IT-166 — the pump conservation identity must hold at the instant an event
 * is emitted, not only after the queue settles.
 *
 * Contract (docs/api-reference.md:1084):
 *   // accepted = delivered + failed + dropped + Σ pending, always
 *
 * "always" includes the synchronous onEvent callback window. The current
 * deliver()/recordFailure() increment the delivered/failed counter and emit
 * the event *before* drain() shifts the head off the queue. A listener that
 * asks pumpConservation(pump.getStatus()) inside the delivered/delivery_failed
 * callback therefore sees the same change counted twice — once as delivered,
 * once as still-pending — so unaccounted = -1 and balanced = false.
 *
 * These cases use the real CDCEngine, CDCPublicationRegistry,
 * CDCSubscriptionPump and real sinks; no mocks.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { CDCEngine } from './CDCEngine';
import { CDCPublicationRegistry } from './CDCPublicationRegistry';
import { CDCSubscriptionPump, type CDCPumpEvent } from './CDCSubscriptionPump';
import { InMemoryCDCSink } from './InMemoryCDCSink';
import { pumpConservation } from '../monitoring/cdc-metrics';
import type { ICDCSink, CDCSinkEvent } from '../interfaces/replication/ICDCSink';

const pumps: CDCSubscriptionPump[] = [];

afterEach(async () => {
  while (pumps.length > 0) await pumps.pop()!.stop();
});

async function settle(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

class RefusingSink implements ICDCSink {
  readonly name = 'refusing';
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async emit(_events: CDCSinkEvent[]): Promise<void> {
    throw new Error('the receiver is down');
  }
}

async function makePump(
  makeSink: () => ICDCSink,
  maxEmitAttempts = 3,
): Promise<{ engine: CDCEngine; pump: CDCSubscriptionPump }> {
  const engine = new CDCEngine({ nodeId: 'pump-node' });
  const registry = new CDCPublicationRegistry({ nodeId: 'pump-node', engine });
  await registry.createPublication('pub', ['orders']);
  await registry.createSubscription('sub', 'pub', 'test://sink');
  const pump = new CDCSubscriptionPump({
    engine,
    registry,
    resolveSink: () => makeSink(),
    maxEmitAttempts,
    retryBaseMs: 1,
  });
  pumps.push(pump);
  await pump.start();
  return { engine, pump };
}

const change = () => ({
  tableName: 'orders',
  operation: 'insert' as const,
  oldValues: null,
  newValues: { id: 1 },
});

describe('IT-166: conservation holds inside the event callback', () => {
  it('balanced inside the delivered callback', async () => {
    const { engine, pump } = await makePump(() => new InMemoryCDCSink());
    const observed: Array<ReturnType<typeof pumpConservation>> = [];
    pump.onEvent((event: CDCPumpEvent) => {
      if (event.type === 'delivered') observed.push(pumpConservation(pump.getStatus()));
    });

    engine.appendChange(change());
    await settle();

    expect(observed).toHaveLength(1);
    expect(observed[0]!).toMatchObject({ unaccounted: 0, balanced: true });
  });

  it('balanced inside the delivery_failed callback', async () => {
    const { engine, pump } = await makePump(() => new RefusingSink(), 2);
    const observed: Array<ReturnType<typeof pumpConservation>> = [];
    pump.onEvent((event: CDCPumpEvent) => {
      if (event.type === 'delivery_failed') observed.push(pumpConservation(pump.getStatus()));
    });

    engine.appendChange(change());
    await settle(32);

    expect(observed).toHaveLength(1);
    expect(observed[0]!).toMatchObject({ unaccounted: 0, balanced: true });
  });
});
