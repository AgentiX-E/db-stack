/**
 * ExactlyOnceCDCPipeline — a restart must not leave the acks spent.
 *
 * `stop()` releases the AckTracker so a cycle blocked on an ack is answered
 * `aborted` instead of hanging the shutdown. A released tracker, by design,
 * answers every later `expect()` with `aborted` too. The owner therefore has to
 * replace it on `start()`; otherwise an in-process stop/start leaves a pipeline
 * that still sends frames but can never confirm one, so its outbox never drains
 * and its lag grows without bound while the peer keeps applying and acking.
 *
 * This mirrors the same contract on MultiLeaderReplication: a public stop/start
 * on the same instance must restore full delivery, not a permanently spent
 * acknowledgement wait.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExactlyOnceCDCPipeline, type ExactlyOnceCDCPipelineConfig } from './ExactlyOnceCDCPipeline';
import { buildAckFrame, CDC_ACK_TYPE } from './cdcAck';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { InboundMessage } from '../interfaces/transport/InboundMessage';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cdc-restart-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A real peer on an in-process transport: every change frame is applied and
 * answered with an ack frame, and acks are delivered to whoever subscribes.
 */
function peer() {
  const frames: TransportMessage[] = [];
  const handlers = new Set<(message: InboundMessage) => void>();

  const emit = (message: TransportMessage): void => {
    for (const handler of handlers) handler({ ...message, receivedAt: Date.now() });
  };

  const transport: ITransport = {
    async send(message: TransportMessage): Promise<boolean> {
      if (message.type === CDC_ACK_TYPE) {
        emit(message);
        return true;
      }
      frames.push(message);
      emit(message);
      emit(buildAckFrame(message, 'dc-b', message.timestamp));
      return true;
    },
    async broadcast(message: TransportMessage): Promise<number> {
      emit(message);
      return 1;
    },
    onMessage(callback: (message: InboundMessage) => void): () => void {
      handlers.add(callback);
      return () => {
        handlers.delete(callback);
      };
    },
    getConnectedPeers: () => [],
    getStats: () => ({
      peersConnected: 1,
      messagesSent: frames.length,
      messagesReceived: 0,
      bytesSent: 0,
      bytesReceived: 0,
      uptimeMs: 0,
    }),
  };

  return { transport, frames, handlerCount: () => handlers.size, emit };
}

function config(dir: string, transport: ITransport): ExactlyOnceCDCPipelineConfig {
  return {
    nodeId: 'dc-a',
    cdcConfig: { nodeId: 'dc-a' },
    outboxConfig: { dataDir: join(dir, 'outbox') },
    checkpointDir: join(dir, 'outbox'),
    pumpIntervalMs: 10,
    pumpBatchSize: 100,
    dedupTtlMs: 300_000,
    ackTimeoutMs: 2_000,
    transport,
    remoteNodeId: 'dc-b',
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('ExactlyOnceCDCPipeline — stop()/start() on one instance', () => {
  it('RST.1: acks settle and the outbox drains after a restart', async () => {
    const dir = makeDir();
    const remote = peer();
    const pipeline = new ExactlyOnceCDCPipeline(config(dir, remote.transport));
    cleanups.push(() => pipeline.cleanup());

    await pipeline.start();
    pipeline.watchTable('users');
    pipeline.appendChange({ tableName: 'users', operation: 'insert', oldValues: null, newValues: { id: 1 } });
    await waitFor(async () => (await pipeline.getMetrics()).outboxDelivered === 1);
    expect((await pipeline.getMetrics()).acksReceived).toBe(1);

    await pipeline.stop();

    // A second change after the restart must be confirmed just like the first.
    await pipeline.start();
    pipeline.appendChange({ tableName: 'users', operation: 'insert', oldValues: null, newValues: { id: 2 } });
    await waitFor(async () => (await pipeline.getMetrics()).outboxDelivered === 2);

    const metrics = await pipeline.getMetrics();
    expect(metrics.pendingCount).toBe(0);
    expect(metrics.outboxDelivered).toBe(2);
    // The tracker was replaced on restart, so its counter starts over: it
    // confirms the one change sent after the restart. What matters is not the
    // absolute count but that the wait settled and nothing was stranded.
    expect(metrics.acksReceived).toBe(1);
    expect(metrics.ackTimeouts).toBe(0);
  });
});
