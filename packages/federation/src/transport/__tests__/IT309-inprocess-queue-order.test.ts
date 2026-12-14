/**
 * IT-309 — InProcessTransport schedules per-peer delivery in queue order.
 *
 * IT155 asserted per-peer send order with two real timers and passed 25/25
 * alone, then inverted once on a runner (`['SECOND','FIRST']`). The clamp in
 * `_deliveryDelay` kept the *wall-clock* delivery instants monotonic, but
 * `setTimeout` resolves its delay against the event loop's cached time:
 *
 *   const now = Date.now();                       // real clock
 *   const deliveryAt = Math.max(now + latency + jitter, earliest + 1);
 *   return deliveryAt - now;                      // relative delay
 *
 * When the wall clock advances by more than 1 ms between two sends inside one
 * loop turn (preemption, or a clock step), the second frame's relative delay
 * is *smaller* than the first's, and both timers are measured from the same
 * cached loop time — so the second expires first. Ordering was arithmetic over
 * a clock the timer does not use, and on a loaded runner that arithmetic is
 * not enough.
 *
 * The cases below make the clock step deterministic (the wall clock jumps
 * between sends while the event loop's time does not move), so the inversion
 * is a fact rather than a race. The fix schedules one timer per recipient and
 * delivers frames from a FIFO, which makes order a property of the structure
 * instead of a property of two clocks agreeing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InProcessTransport } from '../InProcessTransport';
import type { TransportMessage } from '../../interfaces/transport/TransportMessage';
import { HLC } from '../../hlc/HLC';

const hlc = new HLC('it309');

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

function resetRegistry(): void {
  InProcessTransport.resetRegistry('it309-send');
  InProcessTransport.resetRegistry('it309-bcast');
  InProcessTransport.resetRegistry('it309-burst');
}

afterEach(() => {
  vi.restoreAllMocks();
  resetRegistry();
});

describe('IT-309 — a wall-clock step does not reorder a recipient', () => {
  it('send(): a later send whose wall clock stepped 5 ms still arrives second', async () => {
    let seq = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => [0.99, 0.01][seq++] ?? 0);
    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);

    const key = 'it309-send';
    const a = new InProcessTransport({ nodeId: 'a', registryKey: key, latencyMs: 1, jitterMs: 100 });
    const b = new InProcessTransport({ nodeId: 'b', registryKey: key });
    const received: string[] = [];
    b.onMessage((m) => received.push(m.messageId));

    await a.send(frame('b', 'FIRST'));
    offset += 5;
    await a.send(frame('b', 'SECOND'));

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(received).toEqual(['FIRST', 'SECOND']);

    a.destroy();
    b.destroy();
  });

  it('broadcast(): the same step keeps parent and sibling order', async () => {
    let seq = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => [0.99, 0.01][seq++] ?? 0);
    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);

    const key = 'it309-bcast';
    const a = new InProcessTransport({ nodeId: 'a', registryKey: key, latencyMs: 1, jitterMs: 100 });
    const b = new InProcessTransport({ nodeId: 'b', registryKey: key });
    const c = new InProcessTransport({ nodeId: 'c', registryKey: key });
    const atB: string[] = [];
    const atC: string[] = [];
    b.onMessage((m) => atB.push(m.messageId));
    c.onMessage((m) => atC.push(m.messageId));

    await a.broadcast(frame('', 'FIRST'));
    offset += 5;
    await a.broadcast(frame('', 'SECOND'));

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(atB).toEqual(['FIRST', 'SECOND']);
    expect(atC).toEqual(['FIRST', 'SECOND']);

    a.destroy();
    b.destroy();
    c.destroy();
  });

  it('a burst with a forward clock step on every send arrives in send order', async () => {
    // Adversarial jitter: each later frame draws less jitter than the last.
    let seq = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => {
      const next = seq++;
      return Math.max(0, 0.99 - next * 0.07);
    });
    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);

    const key = 'it309-burst';
    const a = new InProcessTransport({ nodeId: 'a', registryKey: key, latencyMs: 1, jitterMs: 100 });
    const b = new InProcessTransport({ nodeId: 'b', registryKey: key });
    const received: string[] = [];
    b.onMessage((m) => received.push(m.messageId));

    const sent: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = `F-${String(i).padStart(2, '0')}`;
      sent.push(id);
      await a.send(frame('b', id));
      offset += 3;
    }

    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(received).toEqual(sent);

    a.destroy();
    b.destroy();
  });
});
