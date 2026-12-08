/**
 * HeartbeatProtocol mutants — the schedule, the wire body, and the one frame a
 * detector cannot do without.
 *
 * IT-223. The protocol sat at 77.91 % with 19 survivors, the lowest file in the
 * package. Its unit suite drove `beat()` and `handle()` and asserted that
 * something happened; what it never asked was what the beat *carries*, what a
 * restart does to the peer map, what a clock that steps backwards looks like,
 * and — the one that matters — whether the detector ever hears the beat at all.
 *
 * `this.detector.receiveHeartbeat(...)` mutated to `;` is a liveness signal that
 * reaches the status page and never reaches the detector: every counter says the
 * peer is alive, and a datacenter that goes silent is never declared silent. The
 * case that kills it feeds three beats from each of two datacenters through
 * `handle()` and asks the detector whether it sees the split brain, which is the
 * only thing the heartbeat exists for.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { HLC, makeHLC } from '../hlc/HLC';
import { HeartbeatProtocol, type HeartbeatProtocolConfig } from './HeartbeatProtocol';
import { DCSplitBrainDetector } from './DCSplitBrainDetector';
import { HEARTBEAT_TYPE, buildHeartbeatFrame, decodeHeartbeat } from './heartbeatFrame';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { InboundMessage } from '../interfaces/transport/InboundMessage';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';

// ── Fixtures ──

/** A transport that records what it was given and answers with `send`. */
function recording(send = true): { transport: ITransport; sent: TransportMessage[] } {
  const sent: TransportMessage[] = [];
  const transport: ITransport = {
    async send(message) {
      sent.push(message);
      return send;
    },
    async broadcast() {
      return 0;
    },
    onMessage() {
      return () => undefined;
    },
    getConnectedPeers() {
      return [];
    },
    getStats() {
      return {
        peersConnected: 0,
        messagesSent: sent.length,
        messagesReceived: 0,
        bytesSent: 0,
        bytesReceived: 0,
        uptimeMs: 0,
      };
    },
  };
  return { transport, sent };
}

function detector(overrides: { nodeId?: string; dcId?: string; autoRecover?: boolean } = {}): DCSplitBrainDetector {
  const nodeId = overrides.nodeId ?? 'node-a';
  return new DCSplitBrainDetector({
    nodeId,
    dcId: overrides.dcId ?? 'dc-a',
    // The detector builds every outgoing heartbeat from this clock, so a
    // detector constructed without one throws on the first `beat()` — the
    // fixture has to supply the thing the production wiring supplies.
    hlc: new HLC(nodeId),
    heartbeatIntervalMs: 1_000,
    missedHeartbeatThreshold: 3,
    autoRecover: overrides.autoRecover ?? false,
  });
}

function protocol(
  transport: ITransport,
  config: Partial<HeartbeatProtocolConfig> & { nodeId: string; dcId: string },
  seen?: DCSplitBrainDetector,
): HeartbeatProtocol {
  return new HeartbeatProtocol(transport, new HLC(config.nodeId), seen ?? detector(config), {
    targets: [],
    intervalMs: 0,
    ...config,
  });
}

/** An inbound heartbeat frame, as the transport would hand it over. */
function beatFrame(
  from: { nodeId: string; dcId: string },
  seq: number,
  sentAt: number,
  logical: number,
): InboundMessage {
  const frame = buildHeartbeatFrame(
    `hb-${from.nodeId}-${seq}`,
    from.nodeId,
    'node-self',
    {
      dcId: from.dcId,
      nodeId: from.nodeId,
      seq,
      sentAt,
      hlc: { wallTime: sentAt, logical, nodeId: from.nodeId },
      appliedCount: 0,
    },
    makeHLC(BigInt(sentAt), logical, from.nodeId),
  );
  return { ...frame, receivedAt: sentAt };
}

afterEach(() => {
  vi.useRealTimers();
});

// ── What a beat carries ──

describe('HeartbeatProtocol — the body on the wire', () => {
  it('sends one body to every target, with this node in it and one sequence for all', async () => {
    const { transport, sent } = recording();
    const hb = protocol(transport, { nodeId: 'node-a', dcId: 'dc-a', targets: ['node-b', 'node-c'] });

    const delivered = await hb.beat();

    expect(delivered).toBe(2);
    const bodies = sent.map((frame) => decodeHeartbeat(frame.payload));
    expect(bodies).toHaveLength(2);
    expect(sent.map((frame) => frame.targetPeerId)).toEqual(['node-b', 'node-c']);

    // One sequence for three peers, because "did I miss anything?" has one
    // answer per interval and not one per socket. The fields are read from the
    // frame rather than from the status page: an empty body reports a beat that
    // carried nothing, which is a silence the receiver cannot tell from a loss.
    expect(bodies[0]).toMatchObject({ dcId: 'dc-a', nodeId: 'node-a', seq: 1 });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[0]?.sentAt).toBeTypeOf('number');
    expect(bodies[0]?.hlc).toMatchObject({ nodeId: 'node-a' });

    await hb.beat();
    expect(decodeHeartbeat(sent[2]!.payload)?.seq).toBe(2);
    expect(hb.getStatus().selfSeq).toBe(2);
  });

  it('counts only the targets that took the frame', async () => {
    const { transport } = recording(false);
    const hb = protocol(transport, { nodeId: 'node-a', dcId: 'dc-a', targets: ['node-b'] });

    const delivered = await hb.beat();

    // A refused send is not a beat that happened: counting it hides a partition
    // behind a status page that says the datacenter is still speaking.
    expect(delivered).toBe(0);
    expect(hb.getStatus().sent).toBe(0);
    expect(hb.getStatus().lastSentAt).toBeNull();
    expect(hb.getStatus().lastError).toBe('the transport refused a heartbeat for node-b');
    // The sequence still advances: an interval this node lived through must not
    // reuse its number for the next one.
    expect(hb.getStatus().selfSeq).toBe(1);
  });
});

// ── The schedule ──

describe('HeartbeatProtocol — the schedule it owns', () => {
  it('beats on its interval, once for two starts, and stops', async () => {
    vi.useFakeTimers();
    const { transport, sent } = recording();
    const hb = protocol(transport, { nodeId: 'node-a', dcId: 'dc-a', targets: ['node-b'], intervalMs: 1_000 });

    hb.start();
    hb.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sent).toHaveLength(3);

    // A stop that clears one of two intervals leaves an orphan beating a
    // datacenter the operator has taken out of the rotation.
    hb.stop();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sent).toHaveLength(3);

    // And a stop that leaves `started` set makes every later start a no-op.
    hb.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveLength(4);
    hb.stop();
  });

  it('starts no timer for an interval of zero', async () => {
    vi.useFakeTimers();
    const { transport, sent } = recording();
    const hb = protocol(transport, { nodeId: 'node-a', dcId: 'dc-a', targets: ['node-b'], intervalMs: 0 });

    hb.start();
    await vi.advanceTimersByTimeAsync(60_000);

    // Zero is how a caller says "I will drive the beat myself". `>= 0` reads it
    // as a very fast interval and beats sixty thousand times in this window.
    expect(sent).toHaveLength(0);
    hb.stop();
  });

  it('starts under a timer implementation that has no unref', () => {
    const real = globalThis.setInterval;
    const handles: unknown[] = [];
    globalThis.setInterval = ((handler: () => void) => {
      const handle = { cleared: false };
      handles.push(handle);
      void handler;
      return handle as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;

    try {
      const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a', targets: [], intervalMs: 1_000 });
      expect(() => hb.start()).not.toThrow();
      expect(handles).toHaveLength(1);
      hb.stop();
    } finally {
      globalThis.setInterval = real;
    }
  });

  it('does not clear a timer it never set', () => {
    const real = globalThis.clearInterval;
    const cleared: unknown[] = [];
    globalThis.clearInterval = ((handle: unknown) => {
      cleared.push(handle);
    }) as unknown as typeof clearInterval;

    try {
      const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a', intervalMs: 0 });
      hb.start();
      hb.stop();

      // `stop()` guards the clear with the handle it owns. Dropping the guard
      // calls `clearInterval(null)`, which Node ignores and a timer seam that
      // has to book-keep does not — and "ignored by this runtime" is not a
      // property the class can promise on behalf of the one it was handed.
      expect(cleared).toEqual([]);
    } finally {
      globalThis.clearInterval = real;
    }
  });

  it('forgets the peers it was tracking when it stops', async () => {
    const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a' });

    await hb.handle(beatFrame({ nodeId: 'node-b', dcId: 'dc-b' }, 1, 100, 0));
    expect(Object.keys(hb.getStatus().peers)).toEqual(['node-b']);

    hb.stop();

    // A stopped protocol reports no peer liveness, because a peer map kept
    // across a stop is a status page that says a datacenter is alive on the
    // strength of a beat received before the operator turned the protocol off.
    expect(hb.getStatus().peers).toEqual({});
  });
});

// ── What it accepts, and what it refuses ──

describe('HeartbeatProtocol — the frames it takes', () => {
  it('claims a decodable heartbeat and refuses another family', async () => {
    const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a' });

    const other = { ...beatFrame({ nodeId: 'node-b', dcId: 'dc-b' }, 1, 100, 0), type: 'fed_ae_push' };
    expect(await hb.handle(other)).toBe(false);

    expect(await hb.handle(beatFrame({ nodeId: 'node-b', dcId: 'dc-b' }, 1, 100, 0))).toBe(true);
    expect(hb.getStatus().received).toBe(1);

    // A frame it cannot read is still its own: counted, reported, and not
    // handed to a neighbour that would report it twice.
    const malformed = { ...beatFrame({ nodeId: 'node-b', dcId: 'dc-b' }, 2, 200, 0), payload: new Uint8Array() };
    expect(await hb.handle(malformed)).toBe(true);
    expect(hb.getStatus().malformed).toBe(1);
    expect(hb.getStatus().received).toBe(1);
  });

  it('counts a rewritten clock as out of order without freezing the peer', async () => {
    const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a' });
    const from = { nodeId: 'node-b', dcId: 'dc-b' };

    await hb.handle(beatFrame(from, 1, 200, 0));
    // A higher sequence and an older timestamp: the sender's clock went
    // backwards — a stepped clock, or a restored backup. Refusing it would
    // freeze the peer's liveness on the last good beat, so it is accepted and
    // counted, and the count is what an operator reads to see the step.
    await hb.handle(beatFrame(from, 2, 100, 0));

    expect(hb.getStatus().received).toBe(2);
    expect(hb.getStatus().outOfOrder).toBe(1);
    expect(hb.getStatus().lastError).toMatch(/arrived out of order by sentAt \(100 < 200\)/);
    expect(hb.getStatus().peers['node-b']?.seq).toBe(2);
  });

  it('does not call an unchanged clock out of order', async () => {
    const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a' });
    const from = { nodeId: 'node-b', dcId: 'dc-b' };

    await hb.handle(beatFrame(from, 1, 200, 0));
    await hb.handle(beatFrame(from, 2, 200, 0));

    // Two beats in the same millisecond are two beats, not a clock problem.
    // `<=` here reports every peer that beats faster than the clock ticks.
    expect(hb.getStatus().outOfOrder).toBe(0);
    expect(hb.getStatus().lastError).toBeNull();
    expect(hb.getStatus().received).toBe(2);
  });

  it('counts a repeated sequence as out of order, once', async () => {
    const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a' });
    const from = { nodeId: 'node-b', dcId: 'dc-b' };

    // `true` on the rejected path as well: a frame this family has decided to
    // drop is still a frame this family owns, and handing it back as somebody
    // else's would send the same instant to the next protocol in the chain — a
    // dedup ring that counts it twice, or a router that reports an unknown
    // family for a frame it just chose not to apply.
    expect(await hb.handle(beatFrame(from, 2, 200, 0))).toBe(true);
    expect(await hb.handle(beatFrame(from, 2, 300, 0))).toBe(true);
    expect(await hb.handle(beatFrame(from, 1, 400, 0))).toBe(true);

    expect(hb.getStatus().received).toBe(1);
    expect(hb.getStatus().outOfOrder).toBe(2);
    expect(hb.getStatus().peers['node-b']?.sentAt).toBe(200);
  });
});

// ── The reason the frame exists ──

describe('HeartbeatProtocol — the beat reaches the detector', () => {
  it('feeds every accepted beat to the detector, so a split brain is found', async () => {
    const seen = detector();
    seen.start();
    const hb = protocol(recording().transport, { nodeId: 'node-a', dcId: 'dc-a' }, seen);

    // Three beats from each of two datacenters, each with its own advancing
    // logical clock: the divergence the detector is written to see. A protocol
    // that updates its own status and stops there reports two live peers and
    // finds nothing, for ever.
    for (let seq = 1; seq <= 3; seq += 1) {
      await hb.handle(beatFrame({ nodeId: 'node-b', dcId: 'dc-b' }, seq, 100 + seq, seq));
      await hb.handle(beatFrame({ nodeId: 'node-c', dcId: 'dc-c' }, seq, 100 + seq, seq));
    }

    expect(hb.getStatus().received).toBe(6);
    expect(seen.hasSplitBrain()).toBe(true);
    // The local datacenter is always named: divergence is a statement about the
    // observer's view, and an event that listed only the two peers would read as
    // "somebody else's problem" to the operator who has to fence one of them.
    expect(seen.getActiveSplitBrains()[0]?.divergedDcs).toEqual(['dc-a', 'dc-b', 'dc-c']);
    expect(seen.getActiveSplitBrains()[0]?.winningDc).toBe('dc-c');
    seen.stop();
  });
});
