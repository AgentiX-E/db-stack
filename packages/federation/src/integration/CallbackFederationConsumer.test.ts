/**
 * CallbackFederationConsumer — the engine-neutral consumer seam.
 *
 * The two engine-branded adapters it replaces serialised a fixed JSON envelope
 * around every entry. These cases pin the opposite contract: the host callback
 * receives the manager's structured entry object unchanged, the optional clock
 * observes the remote timestamp before that callback runs, and a rejecting
 * callback rejects the call verbatim so the manager can fail the write.
 */

import { describe, expect, it, vi } from 'vitest';
import type { ConflictEntry, IFederationConsumer, ReplicatedEntry } from '../core/FederationManager';
import type { IHLCTimestamp } from '../interfaces/hlc/IHLCTimestamp';
import { HLC } from '../hlc/HLC';
import { CallbackFederationConsumer, type CallbackFederationConsumerConfig } from './CallbackFederationConsumer';

const REMOTE_STAMP: IHLCTimestamp = new HLC('remote-node').now();
const LOCAL_STAMP: IHLCTimestamp = new HLC('local-node').now();

function entry(overrides: Partial<ReplicatedEntry> = {}): ReplicatedEntry {
  return {
    key: 'orders/1',
    data: '{"status":"paid"}',
    type: 'update',
    sourceDc: 'dc-east',
    sourceNodeId: 'remote-node',
    hlcTimestamp: REMOTE_STAMP,
    ...overrides,
  };
}

function conflict(): ConflictEntry {
  return {
    key: 'orders/1',
    localValue: '{"status":"pending"}',
    remoteValue: '{"status":"paid"}',
    localHlc: LOCAL_STAMP,
    remoteHlc: REMOTE_STAMP,
    sourceDc: 'dc-east',
  };
}

function config(overrides: Partial<CallbackFederationConsumerConfig> = {}): CallbackFederationConsumerConfig {
  return {
    onReplicated: vi.fn(),
    onConflict: vi.fn(),
    ...overrides,
  };
}

describe('CallbackFederationConsumer', () => {
  it('is an IFederationConsumer and hands the exact entry object to onReplicated', async () => {
    const seen: ReplicatedEntry[] = [];
    const consumer: IFederationConsumer = new CallbackFederationConsumer(
      config({ onReplicated: (replicated) => void seen.push(replicated) }),
    );
    const replicated = entry({ key: 'k', data: 'raw-bytes', type: 'insert' });

    await consumer.proposeReplicated(replicated);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(replicated);
    expect(seen[0]).toMatchObject({ key: 'k', data: 'raw-bytes', type: 'insert' });
  });

  it('awaits an asynchronous onReplicated before resolving', async () => {
    const order: string[] = [];
    const consumer = new CallbackFederationConsumer(
      config({
        onReplicated: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push('callback-done');
        },
      }),
    );

    await consumer.proposeReplicated(entry());
    order.push('caller-resumed');

    expect(order).toEqual(['callback-done', 'caller-resumed']);
  });

  it('accepts a synchronous callback', async () => {
    const onReplicated = vi.fn();
    const consumer = new CallbackFederationConsumer(config({ onReplicated }));

    await expect(consumer.proposeReplicated(entry())).resolves.toBeUndefined();
    expect(onReplicated).toHaveBeenCalledTimes(1);
  });

  it('observes the remote timestamp before onReplicated runs and advances the local clock', async () => {
    const clock = new HLC('local-node');
    const order: string[] = [];
    const consumer = new CallbackFederationConsumer(
      config({
        hlc: {
          observe: (stamp) => {
            order.push('observe');
            clock.observe(stamp);
          },
        },
        onReplicated: () => {
          order.push('callback');
        },
      }),
    );

    await consumer.proposeReplicated(entry());

    expect(order).toEqual(['observe', 'callback']);
    expect(clock.now().wallTime >= REMOTE_STAMP.wallTime).toBe(true);
  });

  it('runs without a clock and forwards the entry unchanged', async () => {
    const onReplicated = vi.fn();
    const consumer = new CallbackFederationConsumer(config({ onReplicated }));
    const replicated = entry();

    await consumer.proposeReplicated(replicated);

    expect(onReplicated).toHaveBeenCalledWith(replicated);
  });

  it('hands the exact conflict object to onConflict', async () => {
    const seen: ConflictEntry[] = [];
    const consumer = new CallbackFederationConsumer(config({ onConflict: (reported) => void seen.push(reported) }));
    const reported = conflict();

    await consumer.onConflict(reported);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(reported);
    expect(seen[0]?.remoteValue).toBe('{"status":"paid"}');
  });

  it('propagates a rejection from onReplicated verbatim and still records the timestamp first', async () => {
    const failure = new Error('local engine refused the entry');
    const order: string[] = [];
    const consumer = new CallbackFederationConsumer(
      config({
        hlc: {
          observe: () => {
            order.push('observe');
          },
        },
        onReplicated: () => {
          order.push('callback');
          return Promise.reject(failure);
        },
      }),
    );

    await expect(consumer.proposeReplicated(entry())).rejects.toBe(failure);
    expect(order).toEqual(['observe', 'callback']);
  });

  it('propagates a synchronous throw from onReplicated', async () => {
    const failure = new Error('synchronous refusal');
    const consumer = new CallbackFederationConsumer(
      config({
        onReplicated: () => {
          throw failure;
        },
      }),
    );

    await expect(consumer.proposeReplicated(entry())).rejects.toBe(failure);
  });

  it('propagates a rejection from onConflict verbatim', async () => {
    const failure = new Error('conflict store unavailable');
    const consumer = new CallbackFederationConsumer(
      config({
        onConflict: () => Promise.reject(failure),
      }),
    );

    await expect(consumer.onConflict(conflict())).rejects.toBe(failure);
  });

  it('delivers consecutive entries in call order', async () => {
    const keys: string[] = [];
    const consumer = new CallbackFederationConsumer(
      config({
        onReplicated: async (replicated) => {
          await new Promise((resolve) => setTimeout(resolve, replicated.key === 'first' ? 5 : 0));
          keys.push(replicated.key);
        },
      }),
    );

    await consumer.proposeReplicated(entry({ key: 'first' }));
    await consumer.proposeReplicated(entry({ key: 'second' }));

    expect(keys).toEqual(['first', 'second']);
  });
});
