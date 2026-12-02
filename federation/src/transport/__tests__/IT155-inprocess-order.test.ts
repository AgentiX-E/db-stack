/**
 * IT-155 — InProcessTransport preserves per-peer send order under jitter.
 *
 * docs/api-reference.md:63: "the frames of one peer reach onMessage in the
 * order send() was called." The pipeline applies changes in delivery order, so
 * a frame overtaking its predecessor is an out-of-order change in the receiver
 * DC. InProcessTransport gave every frame an independent
 * setTimeout(latency + random * jitter); with jitter, a later frame could be
 * scheduled with a shorter delay and delivered first. The jitter magnitude is
 * kept, but scheduled delivery instants must be monotonic per recipient.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InProcessTransport } from '../InProcessTransport';
import type { TransportMessage } from '../../interfaces/transport/TransportMessage';
import { HLC } from '../../hlc/HLC';

const hlc = new HLC('it155');

function frame(target: string, id: string): TransportMessage {
  return {
    messageId: id,
    sourcePeerId: 'a',
    targetPeerId: target,
    payload: new TextEncoder().encode(id),
    timestamp: hlc.now(),
    createdAt: 0,
    type: 'test',
  };
}

describe('IT-155 — InProcessTransport keeps send order under jitter', () => {
  afterEach(() => vi.restoreAllMocks());

  it('delivers two jittered sends in the order they were sent', async () => {
    // Fixed random sequence: the first frame draws the largest jitter (0.99)
    // and the second the smallest (0.01) — the classic reordering setup.
    let i = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => [0.99, 0.01][i++] ?? 0);

    const key = 'it155-order';
    const a = new InProcessTransport({ nodeId: 'a', registryKey: key, latencyMs: 1, jitterMs: 100 });
    const b = new InProcessTransport({ nodeId: 'b', registryKey: key });
    const received: string[] = [];
    b.onMessage((m) => received.push(m.messageId));

    await a.send(frame('b', 'FIRST'));
    await a.send(frame('b', 'SECOND'));

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(received).toEqual(['FIRST', 'SECOND']);
  });

  it('keeps order across a broadcast to the same recipient', async () => {
    let i = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => [0.99, 0.01][i++] ?? 0);

    const key = `it155-bcast`;
    const a = new InProcessTransport({ nodeId: 'a', registryKey: key, latencyMs: 1, jitterMs: 100 });
    const b = new InProcessTransport({ nodeId: 'b', registryKey: key });
    const received: string[] = [];
    b.onMessage((m) => received.push(m.messageId));

    await a.broadcast(frame('', 'FIRST'));
    await a.broadcast(frame('', 'SECOND'));

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(received).toEqual(['FIRST', 'SECOND']);
  });
});
