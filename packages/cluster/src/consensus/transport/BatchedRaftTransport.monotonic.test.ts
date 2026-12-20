/**
 * BatchedRaftTransport — monotonic snapshot-lease regression.
 *
 * `claimSnapshotTransfer` decides whether a peer's snapshot slot is stale with
 * `now - lastChunkAt <= leaseMs`. Both stamps came from `Date.now()`, which is
 * an epoch reading, not a duration source. An NTP correction or a VM migration
 * that steps the clock backwards makes the subtraction negative, so the lease
 * is never considered expired: an answered-but-unfinished chunk left by a
 * leader that stepped down holds the peer's slot forever, and a new leader's
 * `offset === 0` chunk is refused on every later heartbeat. That peer can
 * never install a snapshot and never converges — an availability defect in
 * the consensus transport.
 *
 * This case injects a controlled epoch source through the constructor's
 * optional clock, pins the watermark with real observations, then steps the
 * source back. It neither sleeps nor moves the host clock, so a passing case
 * is evidence of the clamp rather than of a cooperative fixture.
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
import { MessageCodec } from './MessageCodec';

const CONFIG = {
  node: { id: 1, host: '127.0.0.1', port: 0 },
  peers: [{ id: 2, host: '127.0.0.1', port: 0 }],
  tls: { cert: '', key: '', ca: '' },
};

/** A realistic epoch, so a backwards step stays positive and the clamp is the only explanation. */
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

function answer(requestId: string): void {
  for (const h of mockHandlers) {
    h(
      {
        requestId,
        msg: {
          type: 'InstallSnapshot',
          direction: 'response',
          payload: { term: 1, success: true },
        },
      },
      '2',
    );
  }
}

/** Let `send` register its frame and the response settle. */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('BatchedRaftTransport — snapshot lease under a backwards clock', () => {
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

  it('a backwards wall-clock step must not strand a peer behind an abandoned snapshot', async () => {
    // An answered but unfinished chunk leaves the claim in place: settle()
    // only deletes it for `done` or an unanswered (failed) send.
    const abandoned = transport.send('2', snapshotChunk(0, false));
    await tick();
    answer(parseRequestId(mockSendToPeer.mock.calls[0]!));
    await expect(abandoned).resolves.toBeDefined();
    expect(mockSendToPeer).toHaveBeenCalledTimes(1);

    // Real time is still inside the lease. Only the injected source crosses it,
    // and the watermark must actually observe the crossing before it can hold.
    t = T0 + LEASE_MS + 1_000;
    expect(clock.now()).toBe(T0 + LEASE_MS + 1_000);

    // The host clock steps back before the first observation. Under Date.now()
    // the elapsed time is negative, so `<= leaseMs` stays true forever and the
    // new leader's first chunk is refused on every heartbeat.
    t = T0 - 10_000;
    expect(clock.now()).toBe(T0 + LEASE_MS + 1_000);

    const fresh = transport.send('2', snapshotChunk(0, true)).catch((err) => err);
    await tick();

    // A new transfer must be accepted: the wire sees a second frame, and the
    // send resolves with the follower's response instead of being fenced off.
    expect(mockSendToPeer).toHaveBeenCalledTimes(2);
    answer(parseRequestId(mockSendToPeer.mock.calls[1]!));
    await expect(fresh).resolves.toBeDefined();
  }, 5000);
});
