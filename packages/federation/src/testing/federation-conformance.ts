/**
 * Federation conformance suite — the executable definition of the three
 * seams a database engine or cluster plugs into federation.
 *
 * The storage, capture and transport contracts are documented in
 * `docs/user-guide/engine-adapters.md`, and until now only this repository's
 * own suites checked them. An adapter author had to infer them from the
 * middleware's behaviour, and a middleware change could silently weaken one
 * seam for every adapter at once. This suite is the executable form of those
 * contracts:
 *
 *   - **capture** (`ICDCEngine`): watched tables, ordered `onChange` delivery,
 *     and an unsubscribe that actually stops callbacks;
 *   - **outbox** (`IOutboxStore`): assigned ids, zeroed attempt state, FIFO
 *     fetch, idempotent delivery, batch writes when offered, failure/dead-letter
 *     consistency, per-target lag and the retention windows the store runs with;
 *   - **transport** (`ITransport`): connected peers, targeted delivery and its
 *     false answer for an absent peer, broadcast fan-out, unsubscribe, counters
 *     and the optional incarnation stamp.
 *
 * The suite is framework-neutral: it needs only `describe`/`it`, and assertions
 * are plain `node:assert`, so it runs unchanged under vitest, jest, mocha or
 * `node:test`.
 *
 * ```ts
 * import { describe, it } from 'vitest';
 * import { runFederationConformance } from '@agentix-e/db-federation/testing';
 *
 * runFederationConformance({
 *   label: 'my-engine',
 *   framework: { describe, it },
 *   capture: { create: () => new MyKDCEngine(), produce: (engine, change) => engine.inject(change) },
 *   outbox: { create: () => new MyOutbox(), dispose: (store) => store.close() },
 *   transport: {
 *     create: async (count) => {
 *       const peers = await connectPeers(count);
 *       return { peers, dispose: () => disconnectPeers(peers) };
 *     },
 *   },
 * });
 * ```
 *
 * Each section is optional because an adapter may implement only one seam;
 * a suite that names all three requires all three to pass.
 *
 * @module testing/federation-conformance
 */

import assert from 'node:assert/strict';
import type { CDCChangeEvent, ICDCEngine } from '../interfaces/replication/ICDCManager';
import type { OutboxEntryInput } from '../interfaces/outbox/OutboxEntry';
import type { IOutboxStore } from '../interfaces/outbox/IOutboxStore';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { InboundMessage } from '../interfaces/transport/InboundMessage';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';
import { HLC } from '../hlc/HLC';

/** The minimum test-framework surface the suite needs. */
export interface ConformanceFramework {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => void | Promise<void>): void;
}

/** One change the suite asks a capture adapter to produce. */
export interface ConformanceChange {
  tableName: string;
  operation: CDCChangeEvent['operation'];
  oldValues: Record<string, unknown> | null;
  newValues: Record<string, unknown> | null;
}

/** Options for the capture section of the suite. */
export interface CaptureConformance {
  /** Produce a fresh, empty cadence engine for one check. */
  create(): ICDCEngine | Promise<ICDCEngine>;
  /**
   * Feed one change through the adapter's own ingestion path.
   *
   * The suite cannot know how an engine emits changes; the adapter author does.
   * The callback must not call `onChange` directly — it must make the engine
   * produce an event the way production would (append to a WAL tail, write to
   * the backing store, inject into the change stream).
   */
  produce(engine: ICDCEngine, change: ConformanceChange): CDCChangeEvent | void | Promise<CDCChangeEvent | void>;
  /** Release anything the adapter holds after one check. */
  dispose?(engine: ICDCEngine): void | Promise<void>;
}

/** Options for the outbox section of the suite. */
export interface OutboxConformance {
  /** Produce a fresh, empty outbox store for one check. */
  create(): IOutboxStore | Promise<IOutboxStore>;
  dispose?(store: IOutboxStore): void | Promise<void>;
}

/** One transport peer handed to the suite. */
export interface TransportPeer {
  peerId: string;
  transport: ITransport;
}

/** Options for the transport section of the suite. */
export interface TransportConformance {
  /**
   * Create `count` peers that can already reach each other.
   *
   * The factory owns connection establishment because the public `ITransport`
   * interface has no `connect`; an in-process pair, a TLS mesh and a partition
   * harness can all satisfy the same suite through this seam.
   */
  create(
    count: number,
  ):
    | { peers: TransportPeer[]; dispose?(): void | Promise<void> }
    | Promise<{ peers: TransportPeer[]; dispose?(): void | Promise<void> }>;
}

export interface FederationConformanceOptions {
  /** Adapter label used in suite titles and failure messages. */
  label: string;
  /** Test framework primitives (`{ describe, it }` from any of them). */
  framework: ConformanceFramework;
  capture?: CaptureConformance;
  outbox?: OutboxConformance;
  transport?: TransportConformance;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`conformance: timed out waiting for ${what}`);
    await sleep(5);
  }
}

function timestamp(): ReturnType<HLC['now']> {
  return new HLC('conformance').now();
}

function outboxInput(
  payload: string,
  targetPeerIds: string[] = ['peer-b'],
  overrides: Partial<OutboxEntryInput> = {},
): OutboxEntryInput {
  return {
    msgId: overrides.msgId ?? `msg-${payload}`,
    targetPeerIds,
    payload: new TextEncoder().encode(payload),
    timestamp: timestamp(),
    type: 'conformance',
    ...overrides,
  };
}

function transportMessage(
  messageId: string,
  sourcePeerId: string,
  targetPeerId: string,
  payload: string,
): TransportMessage {
  return {
    messageId,
    sourcePeerId,
    targetPeerId,
    payload: new TextEncoder().encode(payload),
    timestamp: timestamp(),
    createdAt: Date.now(),
    type: 'conformance',
  };
}

function registerCapture(options: FederationConformanceOptions, capture: CaptureConformance): void {
  const { framework, label } = options;

  framework.describe(`${label} · capture (ICDCEngine)`, () => {
    framework.it('watches and unwatches tables through start and stop', async () => {
      const engine = await capture.create();
      try {
        await engine.start();
        engine.watchTable('orders');
        engine.watchTable('orders');
        engine.watchTable('users');
        assert.deepEqual([...engine.getWatchedTables()].sort(), ['orders', 'users']);
        engine.unwatchTable('orders');
        assert.deepEqual([...engine.getWatchedTables()].sort(), ['users']);
        engine.unwatchTable('never-watched');
        assert.deepEqual([...engine.getWatchedTables()].sort(), ['users']);
        await engine.stop();
      } finally {
        await capture.dispose?.(engine);
      }
    });

    framework.it('emits changes in commit order and unsubscribes a listener', async () => {
      const engine = await capture.create();
      try {
        await engine.start();
        engine.watchTable('orders');
        const observed: CDCChangeEvent[] = [];
        const unsubscribe = engine.onChange((event) => observed.push(event));

        const changes: ConformanceChange[] = [
          {
            tableName: 'orders',
            operation: 'insert',
            oldValues: null,
            newValues: { id: 1, stage: 'first' },
          },
          {
            tableName: 'orders',
            operation: 'update',
            oldValues: { id: 1, stage: 'first' },
            newValues: { id: 1, stage: 'second' },
          },
          {
            tableName: 'orders',
            operation: 'delete',
            oldValues: { id: 1, stage: 'second' },
            newValues: null,
          },
        ];

        for (let index = 0; index < changes.length; index += 1) {
          await capture.produce(engine, changes[index]!);
          await waitFor(() => observed.length > index, 3_000, `change ${index} to be delivered`);
        }

        assert.deepEqual(
          observed.map((event) => [event.tableName, event.operation]),
          changes.map((change) => [change.tableName, change.operation]),
        );
        assert.deepEqual(observed[0]!.newValues, changes[0]!.newValues);
        assert.deepEqual(observed[1]!.oldValues, changes[1]!.oldValues);
        assert.deepEqual(observed[2]!.oldValues, changes[2]!.oldValues);
        for (const event of observed) {
          assert.equal(typeof event.lsn, 'string');
          assert.ok(event.lsn.length > 0, 'lsn must name the position of the change');
          assert.equal(typeof event.txId, 'string');
          assert.ok(event.txId.length > 0, 'txId must identify the transaction');
          assert.equal(typeof event.timestamp.compare, 'function');
          assert.equal(event.timestamp.compare(event.timestamp), 0);
        }

        unsubscribe();
        await capture.produce(engine, {
          tableName: 'orders',
          operation: 'insert',
          oldValues: null,
          newValues: { id: 2, stage: 'after-unsubscribe' },
        });
        await sleep(50);
        assert.equal(observed.length, changes.length, 'an unsubscribed listener must not be called again');
      } finally {
        await capture.dispose?.(engine);
      }
    });
  });
}

function registerOutbox(options: FederationConformanceOptions, outbox: OutboxConformance): void {
  const { framework, label } = options;

  framework.describe(`${label} · outbox (IOutboxStore)`, () => {
    framework.it('adds a pending entry with an assigned id and zeroed attempt state', async () => {
      const store = await outbox.create();
      try {
        const before = Date.now();
        const input = outboxInput('persist', ['peer-a'], { msgId: 'msg-persist' });
        const created = await store.add(input);

        assert.equal(typeof created.id, 'string');
        assert.ok(created.id.length > 0, 'the store must assign an id');
        assert.equal(created.status, 'pending');
        assert.equal(created.msgId, 'msg-persist');
        assert.deepEqual(created.targetPeerIds, ['peer-a']);
        assert.deepEqual([...created.payload], [...input.payload]);
        assert.equal(created.type, 'conformance');
        assert.equal(created.attemptCount, 0);
        assert.equal(created.lastAttemptAt, null);
        assert.equal(created.lastError, null);
        assert.equal(typeof created.createdAt, 'number');
        assert.ok(created.createdAt >= before && created.createdAt <= Date.now());
        assert.equal(created.timestamp.serialize(), input.timestamp.serialize());
        assert.equal(await store.getPendingCount(), 1);

        const fetched = await store.fetchOldestPending(10);
        assert.deepEqual(
          fetched.map((entry) => entry.id),
          [created.id],
        );

        const stats = await store.getStats();
        assert.equal(stats.pendingCount, 1);
        assert.equal(stats.deliveredCount, 0);
        assert.equal(stats.totalEntries, 1);
        assert.equal(stats.oldestPendingTimestamp, created.createdAt);

        const perTarget = store.getPendingStats();
        assert.deepEqual(perTarget['peer-a'], { count: 1, oldestCreatedAt: created.createdAt });
      } finally {
        await outbox.dispose?.(store);
      }
    });

    framework.it('fetches pending entries oldest first and honours count and limit', async () => {
      const store = await outbox.create();
      try {
        const first = await store.add(outboxInput('first', ['peer-a'], { createdAt: 1_000 }));
        const second = await store.add(outboxInput('second', ['peer-a'], { createdAt: 2_000 }));
        const third = await store.add(outboxInput('third', ['peer-a'], { createdAt: 3_000 }));
        assert.equal(first.createdAt, 1_000);
        assert.equal(await store.getPendingCount(), 3);

        assert.deepEqual(
          (await store.fetchOldestPending(2)).map((entry) => entry.id),
          [first.id, second.id],
        );
        assert.deepEqual(
          (await store.fetchOldestPending(10)).map((entry) => entry.id),
          [first.id, second.id, third.id],
        );
        assert.deepEqual(await store.fetchOldestPending(0), []);
        assert.deepEqual(
          (await store.fetchOldestPending(10, 1)).map((entry) => entry.id),
          [first.id],
        );

        const perTarget = store.getPendingStats();
        assert.deepEqual(perTarget['peer-a'], { count: 3, oldestCreatedAt: 1_000 });
      } finally {
        await outbox.dispose?.(store);
      }
    });

    framework.it('marks entries delivered idempotently', async () => {
      const store = await outbox.create();
      try {
        const first = await store.add(outboxInput('one'));
        const second = await store.add(outboxInput('two'));

        await store.markDelivered(first.id);
        assert.equal(await store.getPendingCount(), 1);
        assert.deepEqual(
          (await store.fetchOldestPending(10)).map((entry) => entry.id),
          [second.id],
        );

        await store.markDelivered(first.id);
        assert.equal(await store.getPendingCount(), 1);
        const stats = await store.getStats();
        assert.equal(stats.pendingCount, 1);
        assert.equal(stats.deliveredCount, 1);
      } finally {
        await outbox.dispose?.(store);
      }
    });

    framework.it('writes a batch when the store offers addBatch', async () => {
      const store = await outbox.create();
      try {
        if (typeof store.addBatch !== 'function') return;
        const batch = store.addBatch([outboxInput('batch-one', ['peer-a']), outboxInput('batch-two', ['peer-b'])]);
        assert.equal(batch.length, 2);
        for (const entry of batch) {
          assert.ok(entry.id.length > 0);
          assert.equal(entry.status, 'pending');
        }
        assert.notEqual(batch[0]!.id, batch[1]!.id);
        assert.equal(await store.getPendingCount(), 2);
        const fetched = await store.fetchOldestPending(10);
        assert.deepEqual(
          fetched.map((entry) => entry.id),
          [batch[0]!.id, batch[1]!.id],
        );
        const perTarget = store.getPendingStats();
        assert.equal(perTarget['peer-a']?.count, 1);
        assert.equal(perTarget['peer-b']?.count, 1);
      } finally {
        await outbox.dispose?.(store);
      }
    });

    framework.it('keeps dead-letter answers consistent with markFailed', async () => {
      const store = await outbox.create();
      try {
        const entry = await store.add(outboxInput('failing'));
        const moved = store.markFailed(entry.id, 'conformance failure');
        assert.equal(typeof moved, 'boolean');
        if (moved) {
          assert.equal(await store.getPendingCount(), 0);
          assert.ok(store.getDeadLetterEntries().some((dead) => dead.id === entry.id));
        } else {
          assert.equal(await store.getPendingCount(), 1);
          const fetched = await store.fetchOldestPending(10);
          assert.equal(fetched[0]?.id, entry.id);
          assert.ok(fetched[0]!.attemptCount >= 1);
          assert.equal(fetched[0]?.lastError, 'conformance failure');
        }
        const housekeeping = store.housekeeping();
        assert.equal(typeof housekeeping.delivered, 'number');
        assert.equal(typeof housekeeping.deadLettered, 'number');
      } finally {
        await outbox.dispose?.(store);
      }
    });

    framework.it('reports retention windows that contain each other', async () => {
      const store = await outbox.create();
      try {
        const retention = store.getRetention();
        for (const field of [
          'dedupMs',
          'ackTimeoutMs',
          'retryWindowMs',
          'retryBackoffMaxMs',
          'deadLetterTtlMs',
          'entryTtlMs',
          'deliveryIndexMs',
        ] as const) {
          const value = retention[field];
          assert.equal(typeof value, 'number');
          assert.ok(value === Number.POSITIVE_INFINITY || value >= 0);
        }
        assert.equal(retention.deliveryIndexMs, retention.entryTtlMs);
        if (retention.retryWindowMs !== 0) {
          assert.ok(retention.retryBackoffMaxMs <= retention.retryWindowMs);
        }
        assert.ok(retention.dedupMs >= retention.retryWindowMs + retention.ackTimeoutMs);
      } finally {
        await outbox.dispose?.(store);
      }
    });
  });
}

function registerTransport(options: FederationConformanceOptions, transport: TransportConformance): void {
  const { framework, label } = options;

  framework.describe(`${label} · transport (ITransport)`, () => {
    framework.it('lists peers, delivers a targeted message and refuses an absent peer', async () => {
      const harness = await transport.create(2);
      try {
        const [sender, receiver] = harness.peers;
        assert.ok(sender && receiver, 'transport factory must return two peers');
        const receiverPeers = receiver.transport.getConnectedPeers().map((peer) => peer.peerId);
        assert.ok(receiverPeers.includes(sender.peerId), 'peers must see each other as connected');

        const received: InboundMessage[] = [];
        receiver.transport.onMessage((message) => received.push(message));
        const beforeSender = sender.transport.getStats();
        const beforeReceiver = receiver.transport.getStats();

        const message = transportMessage('targeted-1', sender.peerId, receiver.peerId, 'hello');
        assert.equal(await sender.transport.send(message), true);
        await waitFor(() => received.length === 1, 3_000, 'targeted message');

        const inbound = received[0]!;
        assert.equal(inbound.messageId, 'targeted-1');
        assert.equal(inbound.sourcePeerId, sender.peerId);
        assert.equal(inbound.targetPeerId, receiver.peerId);
        assert.equal(new TextDecoder().decode(inbound.payload), 'hello');
        assert.equal(typeof inbound.receivedAt, 'number');

        if (typeof sender.transport.getEpoch === 'function') {
          assert.equal(inbound.sourceEpoch, sender.transport.getEpoch());
        }

        const afterSender = sender.transport.getStats();
        const afterReceiver = receiver.transport.getStats();
        assert.ok(afterSender.messagesSent >= beforeSender.messagesSent + 1);
        assert.ok(afterSender.bytesSent >= beforeSender.bytesSent + message.payload.byteLength);
        assert.ok(afterReceiver.messagesReceived >= beforeReceiver.messagesReceived + 1);
        assert.ok(afterReceiver.bytesReceived >= beforeReceiver.bytesReceived + message.payload.byteLength);
        assert.ok(afterSender.peersConnected >= 1);
        assert.ok(afterSender.uptimeMs >= 0);

        const absent = await sender.transport.send(
          transportMessage('absent-1', sender.peerId, 'peer-that-does-not-exist', 'nobody'),
        );
        assert.equal(absent, false);
        await sleep(20);
        assert.equal(received.length, 1);
      } finally {
        await harness.dispose?.();
      }
    });

    framework.it('broadcasts to every other peer and stops calling an unsubscribed listener', async () => {
      const harness = await transport.create(3);
      try {
        const [sender, first, second] = harness.peers;
        assert.ok(sender && first && second, 'transport factory must return three peers');
        const firstReceived: string[] = [];
        const secondReceived: string[] = [];
        const unsubscribeFirst = first.transport.onMessage((message) => firstReceived.push(message.messageId));
        second.transport.onMessage((message) => secondReceived.push(message.messageId));

        const firstSend = await sender.transport.broadcast(transportMessage('broadcast-1', sender.peerId, '', 'all'));
        assert.equal(firstSend, 2);
        await waitFor(() => firstReceived.length === 1 && secondReceived.length === 1, 3_000, 'broadcast');
        assert.equal(firstReceived[0], 'broadcast-1');
        assert.equal(secondReceived[0], 'broadcast-1');

        unsubscribeFirst();
        const secondSend = await sender.transport.broadcast(
          transportMessage('broadcast-2', sender.peerId, '', 'all-again'),
        );
        assert.equal(secondSend, 2);
        await waitFor(() => secondReceived.length === 2, 3_000, 'second broadcast');
        await sleep(30);
        assert.deepEqual(firstReceived, ['broadcast-1']);
        assert.deepEqual(secondReceived, ['broadcast-1', 'broadcast-2']);
      } finally {
        await harness.dispose?.();
      }
    });
  });
}

/**
 * Register the conformance suite for the seams named in `options`.
 *
 * Synchronous: the framework's `describe` runs immediately and registers its
 * cases with the framework passed in.
 */
export function runFederationConformance(options: FederationConformanceOptions): void {
  options.framework.describe(`${options.label} — federation conformance`, () => {
    if (options.capture) registerCapture(options, options.capture);
    if (options.outbox) registerOutbox(options, options.outbox);
    if (options.transport) registerTransport(options, options.transport);
  });
}
