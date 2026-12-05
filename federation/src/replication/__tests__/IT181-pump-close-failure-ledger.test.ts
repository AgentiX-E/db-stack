/**
 * IT-181-C — the pump ledger when a subscription closes mid-refusal.
 *
 * The documented identity is `accepted = delivered + failed + dropped + pending`.
 * When stop() closes a subscription while an emit is in flight, close() already
 * counts that change as dropped. If the in-flight emit then rejects, the
 * outcome is still outside the window the pump reports on: counting it as
 * failed as well would account for one change twice and break the identity.
 *
 * No mocks: the sink is a real in-memory implementation with a gate that holds
 * an emit until the test releases it with a rejection.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { CDCEngine } from '../CDCEngine';
import { CDCPublicationRegistry } from '../CDCPublicationRegistry';
import { CDCSubscriptionPump } from '../CDCSubscriptionPump';
import { pumpConservation } from '../../monitoring/cdc-metrics';
import type { ICDCSink, CDCSinkEvent } from '../../interfaces/replication/ICDCSink';

const pumps: CDCSubscriptionPump[] = [];

afterEach(async () => {
  while (pumps.length > 0) await pumps.pop()!.stop();
});

/** Holds one emit open, then rejects it when the test releases the gate. */
class DeferredRejectSink implements ICDCSink {
  readonly name = 'deferred-reject';
  private release!: (error: Error) => void;
  private readonly gate = new Promise<never>((_resolve, reject) => {
    this.release = reject;
  });
  started = false;
  attempts = 0;

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async emit(_events: CDCSinkEvent[]): Promise<void> {
    this.attempts += 1;
    if (this.started) throw new Error('the receiver is down');
    this.started = true;
    await this.gate;
  }

  reject(error: Error): void {
    this.release(error);
  }
}

async function settle(rounds = 16): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('IT-181-C pump ledger on close during a refusing emit', () => {
  it('does not count an in-flight refusal as failed after stop() counted it as dropped', async () => {
    const sink = new DeferredRejectSink();
    const engine = new CDCEngine({ nodeId: 'pump-node' });
    const registry = new CDCPublicationRegistry({ nodeId: 'pump-node', engine });
    await registry.createPublication('pub', ['orders']);
    await registry.createSubscription('sub', 'pub', 'test://sink');

    const pump = new CDCSubscriptionPump({
      engine,
      registry,
      resolveSink: () => sink,
      maxEmitAttempts: 1,
      retryBaseMs: 1,
    });
    pumps.push(pump);
    await pump.start();

    engine.appendChange({
      tableName: 'orders',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 1 },
    });
    await settle(4);
    expect(sink.started).toBe(true);

    await pump.stop();
    sink.reject(new Error('the receiver is down'));
    await settle(8);

    const status = pump.getStatus();
    expect(status.accepted).toBe(1);
    // stop() already retired the one queued change and named it as dropped.
    expect(status.dropped).toBe(1);
    expect(status.delivered).toBe(0);
    expect(status.failed).toBe(0);
    expect(pumpConservation(status)).toMatchObject({ unaccounted: 0, balanced: true });
  });
});
