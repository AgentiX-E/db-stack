/**
 * MultiLeaderReplication — a restart must not disable acknowledged delivery.
 *
 * `FederationManager.stop()` and `start()` are called in pairs on the same
 * instance. `stop()` releases the AckTracker to abort the waits it owns, but a
 * released tracker answers every later `expect()` with `aborted` for ever. A
 * restarted replication therefore kept sending frames while nothing could be
 * marked delivered: the outbox never drained and its lag grew without bound.
 *
 * These cases use the real OutboxStore and a transport that records every frame
 * and answers it like an in-process peer, so the assertion is about entries
 * actually leaving the store — not about a mock's call list.
 */

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MultiLeaderReplication } from './MultiLeaderReplication';
import { OutboxStore } from '../storage/OutboxStore';
import { buildAckFrame } from './cdcAck';
import { HLC } from '../hlc/HLC';
import type { ReplicationConfig } from '../interfaces/replication/IMultiLeaderReplication';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { InboundMessage } from '../interfaces/transport/InboundMessage';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';

const hlc = new HLC('restart-tester');

/** A peer that confirms every frame it is offered, on the same tick. */
function recordingTransport(sent: TransportMessage[]): ITransport {
  const handlers: Array<(message: InboundMessage) => void> = [];
  return {
    send: vi.fn().mockImplementation(async (message: TransportMessage) => {
      sent.push(message);
      const ack = buildAckFrame(message, 'peer-b', hlc.now());
      const inbound: InboundMessage = { ...ack, receivedAt: Date.now() };
      for (const handler of handlers) handler(inbound);
      return true;
    }),
    broadcast: vi.fn().mockResolvedValue(1),
    onMessage: vi.fn().mockImplementation((handler: (message: InboundMessage) => void) => {
      handlers.push(handler);
      return () => {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
      };
    }),
    getConnectedPeers: vi.fn().mockReturnValue([]),
    getStats: vi.fn().mockReturnValue({
      peersConnected: 1,
      messagesSent: 0,
      messagesReceived: 0,
      bytesSent: 0,
      bytesReceived: 0,
      uptimeMs: 0,
    }),
  };
}

function makeConfig(): ReplicationConfig {
  return {
    nodeId: 'peer-a',
    dc: 'dc-east',
    curveDir: '/tmp/restart-tests',
    tickMs: 5,
    batchSize: 100,
    ackTimeoutMs: 2_000,
    targets: [
      {
        nodeId: 'peer-b',
        dc: 'dc-west',
        address: 'inproc://restart/peer-b',
        topology: 'cross-dc',
        maxBackoffSeconds: 0,
      },
    ],
  };
}

/** Poll the durable store until every entry written so far has been retired. */
async function waitForDelivered(outbox: OutboxStore, count: number, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stats = await outbox.getStats();
    if (stats.deliveredCount >= count && stats.pendingCount === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const stats = await outbox.getStats();
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify(stats)}`);
}

describe('MultiLeaderReplication — restart keeps the ack path alive', () => {
  it('MA-R.1 — entries are still retired after stop() followed by start()', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlr-restart-'));
    const outbox = new OutboxStore({ dataDir, maxRetries: 3 });
    const sent: TransportMessage[] = [];
    const transport = recordingTransport(sent);
    const replication = new MultiLeaderReplication({ transport, outbox, config: makeConfig() });

    try {
      await replication.start();
      for (let i = 0; i < 12; i++) await replication.replicate(0, `before:${i}`);
      await waitForDelivered(outbox, 12, 'the first batch to be delivered');

      expect(replication.getAckStats().unsolicited).toBe(0);
      await replication.stop();

      await replication.start();
      for (let i = 0; i < 12; i++) await replication.replicate(0, `after:${i}`);
      await waitForDelivered(outbox, 24, 'the post-restart batch to be delivered');

      const stats = await outbox.getStats();
      expect(stats.deliveredCount).toBe(24);
      expect(stats.pendingCount).toBe(0);
      // A confirmation for a frame nobody is waiting for is the signature of a
      // still-released tracker: the new frames went out, but nothing could wait.
      expect(replication.getAckStats().unsolicited).toBe(0);
      expect(sent).toHaveLength(24);
    } finally {
      await replication.stop();
      outbox.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('MA-R.2 — a second start() without a stop() keeps the same tracker', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlr-restart-idempotent-'));
    const outbox = new OutboxStore({ dataDir, maxRetries: 3 });
    const transport = recordingTransport([]);
    const replication = new MultiLeaderReplication({ transport, outbox, config: makeConfig() });

    try {
      await replication.start();
      await replication.start();
      await replication.replicate(0, 'one-change');
      await waitForDelivered(outbox, 1, 'the entry to be delivered');

      expect(replication.getAckStats().unsolicited).toBe(0);
      expect(replication.getAckStats().received).toBe(1);
    } finally {
      await replication.stop();
      outbox.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
