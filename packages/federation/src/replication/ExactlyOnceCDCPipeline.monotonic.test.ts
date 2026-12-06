/**
 * ExactlyOnceCDCPipeline — the pump's backoff decision against a stepping clock.
 *
 * The outbox stamps `nextAttemptAt` from its clamped clock. The pump used to
 * compare that stamp with a raw `Date.now()`, so a wall-clock step backwards
 * left `earliest > Date.now()` true for ever: the pump broke at the head entry
 * and the target DC received nothing, even though the retry deadline had
 * already passed in the domain the store used to stamp it.
 *
 * The source here sits ahead of the host clock, which is the same state as a
 * backward step after the stamp: only the injected epoch source moves. No test
 * mocks the global clock, so a passing case is evidence of the seam itself.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExactlyOnceCDCPipeline } from './ExactlyOnceCDCPipeline';
import { OutboxStore } from '../storage/OutboxStore';
import type { MonotonicClock } from '../core/MonotonicClock';
import { makeHLC } from '../hlc/HLC';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cdc-pump-monotonic-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A port that refuses the first frame and accepts everything after it. */
function refusingOnce(): { transport: ITransport; sent: TransportMessage[] } {
  const sent: TransportMessage[] = [];
  return {
    sent,
    transport: {
      async send(message: TransportMessage): Promise<boolean> {
        sent.push(message);
        return sent.length > 1;
      },
      async broadcast(): Promise<number> {
        return 1;
      },
      onMessage(): () => void {
        return () => undefined;
      },
      getConnectedPeers: () => [],
      getStats: () => ({
        peersConnected: 1,
        messagesSent: sent.length,
        messagesReceived: 0,
        bytesSent: 0,
        bytesReceived: 0,
        uptimeMs: 0,
      }),
    },
  };
}

describe('ExactlyOnceCDCPipeline — the backoff deadline uses the store clock domain', () => {
  it('CDC-MONO.1 — a pump waits out the stamped backoff and then sends again', async () => {
    const dir = makeDir();
    // A minute ahead of the host clock: by the time the outbox stamps a
    // deadline in this domain, a raw read is still behind it.
    const t0 = Date.now() + 60_000;
    let t = t0;
    const source: MonotonicClock = { now: () => t };

    const producer = new OutboxStore({
      dataDir: dir,
      clock: source,
      retryWindowMs: 60_000,
      retryBackoffMs: 50,
    });
    await producer.add({
      msgId: '0/00000001:tx-1',
      targetPeerIds: ['dc-b'],
      payload: new TextEncoder().encode(
        JSON.stringify({ lsn: '0/00000001', tableName: 'orders', operation: 'insert' }),
      ),
      timestamp: makeHLC(1n, 0, 'dc-a'),
      type: 'cdc:0/00000001',
    });
    producer.close();

    const { transport, sent } = refusingOnce();
    const pipeline = new ExactlyOnceCDCPipeline({
      nodeId: 'dc-a',
      cdcConfig: { nodeId: 'dc-a' },
      outboxConfig: {
        dataDir: dir,
        clock: source,
        retryWindowMs: 60_000,
        retryBackoffMs: 50,
      },
      checkpointDir: dir,
      clock: source,
      transport,
      remoteNodeId: 'dc-b',
      acknowledgement: 'none',
      // The pump is driven one cycle at a time below; no timer races the test.
      pumpIntervalMs: 1_000,
    });
    cleanups.push(() => pipeline.cleanup());
    await pipeline.start();
    pipeline['stopPump']();

    await pipeline['pumpCycle']();
    expect(sent).toHaveLength(1);
    const failed = (await pipeline['outbox'].fetchOldestPending(1))[0]!;
    expect(failed.nextAttemptAt).toBe(t0 + 50);

    // The source moves past the deadline; the host clock is where it was.
    t = t0 + 5_000;
    await pipeline['pumpCycle']();
    expect(sent, 'the raw wall clock froze a deadline the store had already passed').toHaveLength(2);
  });
});
