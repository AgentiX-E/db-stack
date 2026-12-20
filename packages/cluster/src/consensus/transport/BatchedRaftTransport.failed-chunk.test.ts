/**
 * BatchedRaftTransport — a failed chunk response must end the transfer.
 *
 * `settleSnapshotTransfer` documents that "a failed chunk means the accepted
 * transfer is over — raft-core aborts the whole transfer on a failed response
 * or a thrown send — so the next attempt must be free to start from offset 0
 * immediately." But `send()` set `answered = true` for any response and the
 * settle routine released the slot only for `done` or an unanswered send. A
 * follower that answered `success: false` therefore kept the leader's slot
 * until the lease expired (30s), refusing every retry at offset 0 in between.
 *
 * These cases inject a controlled response through the mocked peer, with no
 * sleeps and no clock movement: the only explanation for a passed case is that
 * the failed response freed the slot.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RPCMessage } from '../../raft-core/index.js';
import { createMonotonicClock, type MonotonicClock } from '../helpers/MonotonicClock';

const mockSendToPeer = vi.fn();
let mockHandlers: Array<(msg: any, fromPeerId: string) => void> = [];

vi.mock('./RaftTcpTransport', () => ({
  RaftTcpTransport: class {
    sendToPeer = mockSendToPeer;
    register = vi.fn();
    unregister = vi.fn();
    awaitPeerConnection = vi.fn().mockResolvedValue(true);
    on(event: string, cb: any) {
      if (event === 'message') mockHandlers.push(cb);
    }
    start = vi.fn().mockResolvedValue(undefined);
    stop = vi.fn().mockResolvedValue(undefined);
    waitForConnections = vi.fn().mockResolvedValue(undefined);
  },
}));

import { BatchedRaftTransport } from './BatchedRaftTransport';

const CONFIG = {
  node: { id: 1, host: '127.0.0.1', port: 0 },
  peers: [{ id: 2, host: '127.0.0.1', port: 0 }],
  tls: { cert: '', key: '', ca: '' },
};

const T0 = 1_700_000_000_000;
const REQUEST_TIMEOUT_MS = 200;
const LEASE_MS = 2 * REQUEST_TIMEOUT_MS;

function snapshotChunk(offset: number, done: boolean): RPCMessage {
  return {
    type: 'InstallSnapshot',
    direction: 'request',
    payload: {
      term: 1,
      leaderId: '1',
      lastIncludedIndex: 12,
      lastIncludedTerm: 1,
      offset,
      done,
      data: Buffer.alloc(4, offset % 256),
      config: { voters: [], learners: [] },
    },
  } as unknown as RPCMessage;
}

function parseRequestId(call: any): string {
  const payload: Buffer = call[1];
  return JSON.parse(payload.subarray(5).toString('utf-8')).requestId;
}

/** Answer with an explicit success value so both the happy and failed paths are driven. */
function answer(requestId: string, success: boolean): void {
  for (const h of mockHandlers) {
    h(
      {
        requestId,
        msg: {
          type: 'InstallSnapshot',
          direction: 'response',
          payload: { term: 1, success },
        },
      },
      '2',
    );
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('BatchedRaftTransport — failed chunk releases the snapshot slot', () => {
  let t: number;
  let clock: MonotonicClock;
  let transport: BatchedRaftTransport;

  beforeEach(async () => {
    t = T0;
    clock = createMonotonicClock(() => t);
    mockHandlers = [];
    mockSendToPeer.mockClear();
    transport = new BatchedRaftTransport(CONFIG, REQUEST_TIMEOUT_MS, { clock });
    await transport.start();
  });

  afterEach(async () => {
    try {
      await transport.stop();
    } catch {
      /* pending cleanup rejections are expected when a case ends early */
    }
  });

  it('a success:false chunk frees the slot so a new transfer can start at offset 0 within the lease', async () => {
    const failed = transport.send('2', snapshotChunk(0, false));
    await tick();
    answer(parseRequestId(mockSendToPeer.mock.calls[0]!), false);
    await expect(failed).resolves.toBeDefined();
    expect(mockSendToPeer).toHaveBeenCalledTimes(1);

    // No clock movement: the slot must be free purely because the response failed.
    const fresh = transport.send('2', snapshotChunk(0, true)).catch((err) => err);
    await tick();

    expect(mockSendToPeer).toHaveBeenCalledTimes(2);
    answer(parseRequestId(mockSendToPeer.mock.calls[1]!), true);
    await expect(fresh).resolves.toBeDefined();
  });

  it('CONTROL: a successful unfinished chunk still holds the slot until done', async () => {
    // A chunk that the follower accepted but is not the last one keeps the
    // single-flight claim; an overlapping offset 0 is still refused.
    const first = transport.send('2', snapshotChunk(0, false));
    await tick();
    answer(parseRequestId(mockSendToPeer.mock.calls[0]!), true);
    await expect(first).resolves.toBeDefined();

    const overlap = transport.send('2', snapshotChunk(0, true)).catch((err) => err);
    const err = await overlap;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('second snapshot transfer');
    expect(mockSendToPeer).toHaveBeenCalledTimes(1);
  });
});
