/**
 * ExactlyOnceCDCPipeline Tests — AC 47.x
 *
 * AC 47.1 — Pipeline start/stop lifecycle
 * AC 47.2 — CDC event → outbox persistence (G1: at-least-once)
 * AC 47.3 — Outbox pump → transport deliver
 * AC 47.4 — Inbound dedup via DedupRing (G2: at-most-once)
 * AC 47.5 — Checkpoint persistence and recovery (G3: crash-recoverable LSN)
 * AC 47.6 — Consumer ack before checkpoint advance (G4)
 * AC 47.7 — Backpressure when pending queue exceeds maxPending (G5)
 * AC 47.8 — Dead letter after max retries
 * AC 47.9 — webhook subscription delivery
 * AC 47.10 — a refused send stays pending (at-least-once, not at-most-once)
 * E2E.1 — Full round-trip: produce → outbox → pump → transport → receive → dedup
 * E2E.2 — Crash recovery test: simulate crash, verify checkpoint resume
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { ExactlyOnceCDCPipeline, type ExactlyOnceCDCPipelineConfig } from '../../replication/ExactlyOnceCDCPipeline';
import { existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import type { ITransport } from '../../interfaces/transport/ITransport';
import type { TransportMessage } from '../../interfaces/transport/TransportMessage';
import { HLC } from '../../hlc/HLC';

// ── Test data dir ──────────────────────────────────────────

/**
 * Scoped to this process, not to the machine.
 *
 * The suite writes real LMDB files and wipes them in `beforeEach`. With a fixed
 * path, a second run on the same machine — a second worktree, or a second job on
 * a self-hosted runner — deleted the first run's outbox mid-test, and the damage
 * read as `ENOENT … cdc-checkpoint.json` or LMDB's `Attempting to setup locks`.
 * Both look like product bugs and neither is one.
 */
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'db-federation-cdc-'));

function cleanDir(): void {
  // `force` rather than a check: the directory is this process's own and always
  // there, so an existence test would only add a window before the removal.
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(TEST_DIR, { recursive: true });
}

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

// ── Mock transport ─────────────────────────────────────────

function createMockTransport(): {
  transport: ITransport;
  sentMessages: TransportMessage[];
  enableSendFailure: () => void;
} {
  const sentMessages: TransportMessage[] = [];
  let shouldFail = false;

  const transport: ITransport = {
    send: vi.fn(async (msg: TransportMessage): Promise<boolean> => {
      if (shouldFail) throw new Error('Transport send failed');
      sentMessages.push(msg);
      return true;
    }),
    broadcast: vi.fn(async (_msg: TransportMessage): Promise<number> => {
      sentMessages.push(_msg);
      return 1;
    }),
    onMessage: vi.fn(() => vi.fn()),
    getConnectedPeers: vi.fn(() => [
      {
        peerId: 'remote-1',
        address: '127.0.0.1:7001',
        connectedAt: Date.now(),
        latencyMs: 0,
      },
    ]),
    getStats: vi.fn(() => ({
      peersConnected: 1,
      messagesSent: 0,
      messagesReceived: 0,
      bytesSent: 0,
      bytesReceived: 0,
      uptimeMs: 0,
    })),
  };

  return {
    transport,
    sentMessages,
    enableSendFailure: () => {
      shouldFail = true;
    },
  };
}

// ── Config factory ─────────────────────────────────────────

function makePipelineConfig(overrides?: Partial<ExactlyOnceCDCPipelineConfig>): ExactlyOnceCDCPipelineConfig {
  return {
    nodeId: 'n1',
    cdcConfig: { nodeId: 'n1' },
    outboxConfig: { dataDir: path.join(TEST_DIR, 'outbox') },
    pumpIntervalMs: 50,
    pumpBatchSize: 100,
    maxPending: 1000,
    dedupTtlMs: 300_000,
    // These cases are about the outbox, the pump and the checkpoint. They use a
    // transport that never answers, so they run under the weaker contract on
    // purpose: `ACK 47.12+` (the acknowledged path) has its own suite, and `e2e`
    // proves it between two real processes.
    acknowledgement: 'none',
    ...overrides,
  };
}

// ── Suite ──────────────────────────────────────────────────

describe('ExactlyOnceCDCPipeline — AC 47.x: Exactly-Once CDC Pipeline', () => {
  let pipeline: ExactlyOnceCDCPipeline;
  let transport: ITransport;
  let sentMessages: TransportMessage[];
  let enableSendFailure: () => void;

  beforeEach(() => {
    cleanDir();
    const mock = createMockTransport();
    transport = mock.transport;
    sentMessages = mock.sentMessages;
    enableSendFailure = mock.enableSendFailure;
  });

  afterEach(async () => {
    try {
      await pipeline.cleanup();
    } catch {
      /* ignore */
    }
  });

  // AC 47.1: Lifecycle
  it('AC 47.1: should start and stop pipeline', async () => {
    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig(),
      transport,
      remoteNodeId: 'remote-1',
    });

    const CHECKPOINT_PATH = path.join(TEST_DIR, 'outbox', 'cdc-checkpoint.json');
    expect(existsSync(CHECKPOINT_PATH)).toBe(false);

    await pipeline.start();

    // Checkpoint should exist
    expect(existsSync(CHECKPOINT_PATH)).toBe(true);
    const cp = JSON.parse(readFileSync(CHECKPOINT_PATH, 'utf-8'));
    expect(cp.version).toBe(1);
    expect(cp.lastConfirmedLSN).toEqual({});

    await pipeline.stop();
  });

  // AC 47.2: G1 — At-least-once persistence
  it('AC 47.2: CDC events persist to outbox before return', async () => {
    pipeline = new ExactlyOnceCDCPipeline(makePipelineConfig());

    await pipeline.start();
    pipeline.watchTable('users');

    const event = pipeline.appendChange({
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 1, name: 'Alice' },
    });

    // Event has LSN already assigned by CDCEngine
    expect(event.lsn).toBeTruthy();
    expect(event.txId).toBeTruthy();

    // Pipeline metrics show produced count
    const metrics = await pipeline.getMetrics();
    expect(metrics.totalProduced).toBe(1);

    await pipeline.stop();
  });

  // AC 47.3: Outbox pump → transport deliver
  it('AC 47.3: should pump CDC events through transport', async () => {
    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({ pumpIntervalMs: 50 }),
      transport,
      remoteNodeId: 'remote-1',
    });

    await pipeline.start();
    pipeline.watchTable('users');
    pipeline.appendChange({
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 1 },
    });

    // Wait for pump cycle
    await new Promise((r) => setTimeout(r, 200));
    await pipeline.stop();

    // Event should have been sent via transport
    expect(sentMessages.length).toBeGreaterThanOrEqual(1);
    const msg = sentMessages[0]!;
    expect(msg.sourcePeerId).toBe('n1');
    expect(msg.targetPeerId).toBe('remote-1');
    expect(msg.type).toContain('cdc_event');
  });

  // AC 47.10: a refused send must not be recorded as a delivery
  it('AC 47.10: a refused send keeps the entry pending instead of marking it delivered', async () => {
    // `send()` returning false is the transport saying "I could not reach the
    // peer". The pump used to ignore that answer and call `markDelivered`
    // anyway: the entry disappeared from the outbox, the checkpoint advanced, and
    // the change was never replicated. The comment two lines above promised
    // at-least-once; the code delivered at-most-once.
    const refusing: ITransport = {
      ...transport,
      send: vi.fn(async (): Promise<boolean> => false),
    };

    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({ pumpIntervalMs: 30 }),
      transport: refusing,
      remoteNodeId: 'remote-1',
    });

    await pipeline.start();
    pipeline.watchTable('users');
    pipeline.appendChange({
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 7 },
    });

    await new Promise((r) => setTimeout(r, 250));
    const metrics = await pipeline.getMetrics();
    await pipeline.stop();

    expect(refusing.send).toHaveBeenCalled();
    // Not delivered — and still accounted for. Once the retry budget is spent the
    // outbox moves the entry to the dead-letter queue, which is the designed
    // terminal state: an operator can see it and replay it. What must never
    // happen is the third possibility, where the entry is gone and nothing was
    // sent.
    expect(metrics.totalDelivered).toBe(0);
    expect(metrics.pendingCount + metrics.deadLetterCount).toBeGreaterThanOrEqual(1);
  });

  // AC 47.11: a refused entry must not be overtaken by the entries behind it
  it('AC 47.11: an entry whose send was refused is not overtaken by the next entry', async () => {
    // `e2e` AC-C15 caught this once, on a loaded runner: the applied log at the
    // far end read 1, 2, 3, 5, 6, 4, 7 … — one record out of place. The pump
    // walked the rest of the batch after a refusal: entry 4's send failed, 5 and
    // 6 were sent, and 4's retry landed after them. FIFO in the outbox is not
    // FIFO on the wire unless the loop stops at the first refusal.
    const attempts: Array<{ lsn: string; accepted: boolean }> = [];
    let refuseFirst = true;
    const refusingOnce: ITransport = {
      ...transport,
      send: vi.fn(async (msg: TransportMessage): Promise<boolean> => {
        const accepted = !refuseFirst;
        refuseFirst = false;
        attempts.push({ lsn: (msg.type ?? '').replace(/^cdc_event:/, ''), accepted });
        return accepted;
      }),
    };

    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({ pumpIntervalMs: 20 }),
      transport: refusingOnce,
      remoteNodeId: 'remote-1',
    });

    await pipeline.start();
    pipeline.watchTable('users');
    const first = pipeline.appendChange({
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 1 },
    });
    pipeline.appendChange({
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 2 },
    });

    await new Promise((r) => setTimeout(r, 400));
    await pipeline.stop();

    const accepted = attempts.filter((a) => a.accepted).map((a) => a.lsn);
    expect(accepted).toHaveLength(2);
    // The first accepted send is the entry that was refused, not the one behind it.
    expect(accepted[0]).toBe(first.lsn);
    expect([...accepted].sort()).toEqual(accepted);
  });

  // AC 47.4: G2 — At-most-once delivery via DedupRing
  it('AC 47.4: dedup prevents duplicate processing', async () => {
    pipeline = new ExactlyOnceCDCPipeline(makePipelineConfig());
    await pipeline.start();

    // Create a fake transport message (as if received from remote). The
    // payload is the JSON form of a CDCChangeEvent: wallTime travels as a
    // number on the wire (the producer stringifies bigint).
    const changeEvent = {
      lsn: '0/12345678',
      timestamp: { wallTime: Date.now(), logical: 0, nodeId: 'n1' },
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 1, name: 'Alice' },
      txId: 'tx-001',
    };

    const encoder = new TextEncoder();
    const msg: TransportMessage = {
      messageId: `0/12345678:tx-001`,
      sourcePeerId: 'n2',
      targetPeerId: 'n1',
      payload: encoder.encode(JSON.stringify(changeEvent)),
      timestamp: new HLC('n2').now(),
      createdAt: Date.now(),
      type: 'cdc_event:users',
    };

    // First delivery: accepted
    const r1 = pipeline.processInbound(msg);
    expect(r1.accepted).toBe(true);
    expect(r1.event).toBeDefined();
    expect(r1.event!.tableName).toBe('users');

    // Second delivery: deduped (same messageId)
    const r2 = pipeline.processInbound(msg);
    expect(r2.accepted).toBe(false);
    expect(r2.event).toBeUndefined();

    const metrics = await pipeline.getMetrics();
    expect(metrics.totalDeduped).toBeGreaterThanOrEqual(1);

    await pipeline.stop();
  });

  // AC 47.5: G3 — Checkpoint persistence & recovery
  it('AC 47.5: checkpoint persists LSN and recovers after restart', async () => {
    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig(),
      transport,
      remoteNodeId: 'remote-1',
    });

    await pipeline.start();
    pipeline.watchTable('orders');

    // Simulate checkpoint advance
    pipeline.advanceCheckpoint('orders', '0/DEADBEEF');
    pipeline.advanceCheckpoint('users', '0/CAFEBABE');

    const cp1 = pipeline.getCheckpoint();
    expect(cp1.lastConfirmedLSN['orders']).toBe('0/DEADBEEF');
    expect(cp1.lastConfirmedLSN['users']).toBe('0/CAFEBABE');

    await pipeline.stop();

    // Simulate restart: create new pipeline with same data dir
    const pipeline2 = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig(),
      transport,
      remoteNodeId: 'remote-1',
    });
    await pipeline2.start();

    // G3: Should have recovered LSNs from checkpoint
    expect(pipeline2.getLastConfirmedLSN('orders')).toBe('0/DEADBEEF');
    expect(pipeline2.getLastConfirmedLSN('users')).toBe('0/CAFEBABE');

    await pipeline2.cleanup();
  });

  // AC 47.6: G4 — monotonic LSN (no regress)
  it('AC 47.6: should reject non-monotonic checkpoint advance', async () => {
    pipeline = new ExactlyOnceCDCPipeline(makePipelineConfig());
    await pipeline.start();

    pipeline.advanceCheckpoint('users', '0/BEEF0001');
    expect(pipeline.getLastConfirmedLSN('users')).toBe('0/BEEF0001');

    // Stale LSN: should be ignored
    pipeline.advanceCheckpoint('users', '0/BEEF0000');
    expect(pipeline.getLastConfirmedLSN('users')).toBe('0/BEEF0001');

    await pipeline.stop();
  });

  // AC 47.7: G5 — Backpressure detection
  it('AC 47.7: should emit backpressure when pending exceeds threshold', async () => {
    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({ maxPending: 5 }),
      transport,
      remoteNodeId: 'remote-1',
    });

    const bpEvents: string[] = [];
    pipeline.onEvent((event) => {
      if (event.type === 'backpressure') bpEvents.push(event.error || '');
    });

    await pipeline.start();

    // inject many events quickly (transport fails = stays pending)
    pipeline.watchTable('users');
    enableSendFailure();
    for (let i = 0; i < 10; i++) {
      pipeline.appendChange({
        tableName: 'users',
        operation: 'insert',
        oldValues: null,
        newValues: { id: i },
      });
    }

    await new Promise((r) => setTimeout(r, 500));

    expect(bpEvents.length).toBeGreaterThanOrEqual(1);

    await pipeline.stop();
  });

  // AC 47.8: Dead letter queue
  it('AC 47.8: should move entries to dead letter after max retries', async () => {
    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({
        outboxConfig: { dataDir: path.join(TEST_DIR, 'outbox'), maxRetries: 2 },
      }),
      transport,
      remoteNodeId: 'remote-1',
    });

    await pipeline.start();
    pipeline.watchTable('users');

    // Transport fails = entries stay pending, retry, move to DLQ
    enableSendFailure();
    pipeline.appendChange({
      tableName: 'users',
      operation: 'update',
      oldValues: { id: 1, name: 'Alice' },
      newValues: { id: 1, name: 'Bob' },
    });

    // Wait for pump cycles + retries
    await new Promise((r) => setTimeout(r, 1000));
    await pipeline.stop();

    // Check dead letter
    const dlq = pipeline.getDeadLetterEntries();
    expect(dlq.length).toBeGreaterThanOrEqual(1);
  });

  // AC 47.9: Retry from dead letter
  it('AC 47.9: should retry dead letter entry after recover', async () => {
    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({
        outboxConfig: { dataDir: path.join(TEST_DIR, 'outbox'), maxRetries: 1 },
      }),
      transport,
      remoteNodeId: 'remote-1',
    });

    await pipeline.start();
    pipeline.watchTable('users');

    enableSendFailure();
    pipeline.appendChange({
      tableName: 'users',
      operation: 'delete',
      oldValues: { id: 1 },
      newValues: null,
    });

    await new Promise((r) => setTimeout(r, 400));

    // Retry from dead letter
    const dlq = pipeline.getDeadLetterEntries();
    for (const entry of dlq) {
      pipeline.retryDeadLetter(entry.id);
    }

    await pipeline.stop();
  });

  // E2E.1: Full round-trip
  it('E2E.1: full round-trip produce → outbox → pump → transport → receive → dedup', async () => {
    // Sender side
    const pipelineSender = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({
        nodeId: 'n1',
        outboxConfig: { dataDir: path.join(TEST_DIR, 'sender-outbox') },
        pumpIntervalMs: 100,
      }),
      transport,
      remoteNodeId: 'n2',
    });

    // Receiver side (same process, separate DedupRing)
    const pipelineReceiver = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({
        nodeId: 'n2',
        outboxConfig: { dataDir: path.join(TEST_DIR, 'receiver-outbox') },
      }),
    });

    await pipelineSender.start();
    await pipelineReceiver.start();

    pipelineSender.watchTable('products');
    pipelineSender.appendChange({
      tableName: 'products',
      operation: 'insert',
      oldValues: null,
      newValues: { sku: 'ABC', qty: 100 },
    });

    // Wait for pump
    await new Promise((r) => setTimeout(r, 300));

    // Process on receiver side
    let receiverAccepted = 0;
    let receiverDeduped = 0;
    for (const msg of sentMessages) {
      const result = pipelineReceiver.processInbound(msg);
      if (result.accepted && result.event) {
        receiverAccepted++;
        // Confirm: advance checkpoint
        pipelineReceiver.advanceCheckpoint(result.event.tableName, result.event.lsn);
      } else {
        receiverDeduped++;
      }
    }

    expect(receiverAccepted).toBe(1);
    expect(receiverDeduped).toBe(0);

    const senderMetrics = await pipelineSender.getMetrics();
    expect(senderMetrics.totalProduced).toBe(1);

    await pipelineSender.cleanup();
    await pipelineReceiver.cleanup();
  });

  // E2E.2: Crash recovery
  it('E2E.2: should resume from checkpoint after simulated crash', async () => {
    pipeline = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({
        outboxConfig: { dataDir: path.join(TEST_DIR, 'crash-outbox') },
      }),
      transport,
      remoteNodeId: 'remote-1',
    });

    await pipeline.start();

    // Simulate processing and checkpoint
    pipeline.advanceCheckpoint('users', '0/LSN0001');
    pipeline.advanceCheckpoint('orders', '0/LSN0002');

    // Crash (simulated)
    await pipeline.stop();

    // Restart
    const pipeline2 = new ExactlyOnceCDCPipeline({
      ...makePipelineConfig({
        outboxConfig: { dataDir: path.join(TEST_DIR, 'crash-outbox') },
      }),
      transport,
      remoteNodeId: 'remote-1',
    });

    await pipeline2.start();

    // G3: Resume from checkpoint
    expect(pipeline2.getLastConfirmedLSN('users')).toBe('0/LSN0001');
    expect(pipeline2.getLastConfirmedLSN('orders')).toBe('0/LSN0002');

    // Continue from where we left off
    pipeline2.watchTable('users');
    pipeline2.appendChange({
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 2, name: 'Bob' },
    });

    await new Promise((r) => setTimeout(r, 200));

    const metrics = await pipeline2.getMetrics();
    expect(metrics.totalProduced).toBeGreaterThanOrEqual(1);

    await pipeline2.cleanup();
  });
});

describe('ExactlyOnceCDCPipeline — AC 48.23: an option passed as undefined', () => {
  it('keeps the default instead of overwriting it with undefined', async () => {
    // `{ ...defaults, ...config }` cannot tell "absent" from "explicitly
    // undefined", and TypeScript lets a caller write the latter for an optional
    // field. `checkpointDir: undefined` used to reach `path.join` and throw at
    // construction; the same trap turned `dedupTtlMs` into `undefined` inside
    // `DedupRing`, where a default that is missing is a ring that never expires.
    cleanDir();

    const config: ExactlyOnceCDCPipelineConfig = {
      ...makePipelineConfig(),
      checkpointDir: undefined,
      dedupTtlMs: undefined,
      pumpIntervalMs: undefined,
      pumpBatchSize: undefined,
      maxPending: undefined,
    };

    const pipeline = new ExactlyOnceCDCPipeline(config);
    await pipeline.start();

    expect(existsSync(path.join(TEST_DIR, 'outbox', 'cdc-checkpoint.json'))).toBe(true);
    pipeline.watchTable('users');
    const event = pipeline.appendChange({
      tableName: 'users',
      operation: 'insert',
      oldValues: null,
      newValues: { id: 1 },
    });
    expect(event.lsn).toBeTruthy();

    await pipeline.cleanup();
  });
});
