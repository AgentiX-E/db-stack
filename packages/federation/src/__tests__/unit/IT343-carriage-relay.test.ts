/**
 * IT-343 — the outbox carriage relay over a transport.
 *
 * Unit acceptance for publishing carried records through the outbox, the
 * acknowledgement path that carries both acceptance and named refusal, timeout
 * and transport failures, inbound refusals, and the status counters an operator
 * reads.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeDigest } from '@agentix-e/db-cluster';
import type { AuditEnvelope } from '@agentix-e/db-cluster';

import {
  CARRIAGE_ACK_TIMEOUT,
  CARRIAGE_DELIVERY_REFUSED,
  CARRIAGE_ENTRY_TYPE,
  CARRIAGE_WIRE,
  CarriageInbox,
  CarriageRelay,
  decodeCarriedRecord,
  type CarriedArtifact,
} from '../../carriage/index';
import { HLC } from '../../hlc/HLC';
import type { InboundMessage } from '../../interfaces/transport/InboundMessage';
import type { IOutboxStore } from '../../interfaces/outbox/IOutboxStore';
import type { ITransport } from '../../interfaces/transport/ITransport';
import type { TransportMessage } from '../../interfaces/transport/TransportMessage';
import { CDC_ACK_TYPE } from '../../replication/cdcAck';
import { OutboxStore } from '../../storage/OutboxStore';
import { InProcessTransport } from '../../transport/InProcessTransport';

const dirs: string[] = [];
const stores: OutboxStore[] = [];
const relays: CarriageRelay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.stop();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let registrySequence = 0;
let portSequence = 0;

function makeStore(maxRetries = 3): OutboxStore {
  const dir = mkdtempSync(join(tmpdir(), `carriage-${registrySequence++}-`));
  dirs.push(dir);
  const store = new OutboxStore({
    dataDir: dir,
    ttlMs: 60_000,
    maxRetries,
    deadLetterTtlMs: 60_000,
    mapSize: 16 * 1024 * 1024,
  });
  stores.push(store);
  return store;
}

function envelope(lsn: number): AuditEnvelope {
  return {
    lsn,
    epoch: 0,
    idempotencyKey: `key-${lsn}`,
    causalParentHash: null,
    entry: {
      id: `entry-${lsn}`,
      timestamp: '2026-12-17T00:00:00.000Z',
      operation: 'write',
      actor: 'tester',
      resource: 'table',
      result: 'success',
      severity: 'info',
    },
  } as unknown as AuditEnvelope;
}

function artifactOf(content: string): CarriedArtifact {
  const bytes = Buffer.from(content, 'utf8');
  return { digest: computeDigest(bytes), sizeBytes: bytes.byteLength, content: bytes.toString('base64') };
}

async function waitFor<T>(probe: () => T | Promise<T>, what: string, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await probe();
    if (answer) return answer;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface FakeTransport {
  readonly transport: ITransport;
  readonly sent: TransportMessage[];
  emit(message: InboundMessage): void;
}

function fakeTransport(options: {
  send?: (message: TransportMessage, emit: (inbound: InboundMessage) => void) => Promise<boolean> | boolean;
}): FakeTransport {
  const handlers = new Set<(message: InboundMessage) => void>();
  const sent: TransportMessage[] = [];
  const emit = (message: InboundMessage): void => {
    for (const handler of [...handlers]) handler(message);
  };
  const transport = {
    async send(message: TransportMessage): Promise<boolean> {
      sent.push(message);
      return options.send ? await options.send(message, emit) : true;
    },
    async broadcast(): Promise<number> {
      return 0;
    },
    onMessage(callback: (message: InboundMessage) => void): () => void {
      handlers.add(callback);
      return () => {
        handlers.delete(callback);
      };
    },
    getConnectedPeers() {
      return [];
    },
    getStats() {
      return { peersConnected: 0, messagesSent: 0, messagesReceived: 0, bytesSent: 0, bytesReceived: 0 };
    },
  } as unknown as ITransport;
  return { transport, sent, emit };
}

function messageOf(overrides: Partial<TransportMessage> & { payload: Uint8Array }): TransportMessage {
  return {
    messageId: `m-${portSequence++}`,
    sourcePeerId: 'east',
    targetPeerId: 'west',
    timestamp: new HLC('test').now(),
    createdAt: Date.now(),
    type: CARRIAGE_ENTRY_TYPE,
    ...overrides,
  };
}

function inboundOf(message: TransportMessage): InboundMessage {
  return { ...message, receivedAt: Date.now() };
}

describe('carriage relay over the outbox and a transport', () => {
  it('carries audit envelopes and artifacts across the wire with acknowledgements', async () => {
    const key = `carriage-happy-${registrySequence++}`;
    const eastTransport = new InProcessTransport({ nodeId: 'east', registryKey: key });
    const westTransport = new InProcessTransport({ nodeId: 'west', registryKey: key });
    const eastOutbox = makeStore();
    const westOutbox = makeStore();
    const eastInbox = new CarriageInbox({ home: 'east', epoch: 0 });
    const westInbox = new CarriageInbox({ home: 'east', epoch: 0 });
    const east = new CarriageRelay({
      transport: eastTransport,
      outbox: eastOutbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: eastInbox,
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
      ackTimeoutMs: 2_000,
    });
    const west = new CarriageRelay({
      transport: westTransport,
      outbox: westOutbox,
      nodeId: 'west',
      targets: ['east'],
      inbox: westInbox,
      hlc: new HLC('west'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
    });
    relays.push(east, west);
    east.start();
    west.start();

    const audit = await east.publish({ kind: 'audit', envelope: envelope(1) });
    expect(audit.verdicts.west).toEqual({ ok: true });
    expect(audit.msgId).toMatch(/^carriage:/);
    await waitFor(() => westInbox.state().audits === 1, 'the audit mirror');
    expect(westInbox.auditEntries()).toEqual([envelope(1)]);

    const artifact = artifactOf('carried bytes');
    const second = await east.publish({ kind: 'artifact', artifact }, { targets: ['west'] });
    expect(second.verdicts.west).toEqual({ ok: true });
    await waitFor(() => westInbox.state().artifacts === 1, 'the artifact mirror');
    expect(westInbox.artifacts()).toEqual([artifact]);

    const status = east.status();
    expect(status).toMatchObject({
      nodeId: 'east',
      home: 'east',
      epoch: 0,
      published: 2,
      delivered: 2,
      refused: 0,
      pending: 0,
      lastError: null,
    });
    expect(status.connectedPeers).toEqual(['west']);
    expect(status.inbox).toMatchObject({ audits: 0, artifacts: 0 });
    expect(west.status()).toMatchObject({ received: 2, refused: 0 });
    expect(westInbox.state()).toMatchObject({ applied: 2, duplicates: 0, refused: 0 });
  });

  it('returns the peer named refusal and charges the outbox entry when the fence refuses', async () => {
    const key = `carriage-refusal-${registrySequence++}`;
    const eastTransport = new InProcessTransport({ nodeId: 'east', registryKey: key });
    const westTransport = new InProcessTransport({ nodeId: 'west', registryKey: key });
    const eastOutbox = makeStore(1);
    const westInbox = new CarriageInbox({ home: 'west', epoch: 1 });
    const east = new CarriageRelay({
      transport: eastTransport,
      outbox: eastOutbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
      ackTimeoutMs: 2_000,
    });
    const west = new CarriageRelay({
      transport: westTransport,
      outbox: makeStore(),
      nodeId: 'west',
      targets: ['east'],
      inbox: westInbox,
      hlc: new HLC('west'),
      home: 'west',
      epoch: 1,
      tickMs: 10,
    });
    relays.push(east, west);
    east.start();
    west.start();

    const result = await east.publish({ kind: 'audit', envelope: envelope(1) });
    expect(result.verdicts.west).toMatchObject({ ok: false });
    expect((result.verdicts.west as { error: string }).error).toContain('E_CARRIAGE_NOT_HOME');
    expect(westInbox.state()).toMatchObject({ audits: 0, refused: 1 });
    expect(west.status().lastError).toContain('E_CARRIAGE_NOT_HOME');
    expect(east.status()).toMatchObject({ published: 1, delivered: 0, refused: 1 });
    expect(east.status().lastError).toContain('E_CARRIAGE_NOT_HOME');
    // The entry was marked failed rather than left pending.
    expect(await eastOutbox.getPendingCount()).toBe(0);
    expect(eastOutbox.getDeadLetterEntries()).toHaveLength(1);

    // A stale epoch for the new home is refused as stale once the relay stamps it.
    east.setHome('west', 0);
    const stale = await east.publish({ kind: 'artifact', artifact: artifactOf('stale') });
    expect((stale.verdicts.west as { error: string }).error).toContain('E_CARRIAGE_EPOCH_STALE');
    expect(westInbox.state()).toMatchObject({ refused: 2 });
  });

  it('acknowledges a bad frame with the wire refusal and ignores unrelated frames', async () => {
    const key = `carriage-wire-${registrySequence++}`;
    const westTransport = new InProcessTransport({ nodeId: 'west', registryKey: key });
    const eastTransport = new InProcessTransport({ nodeId: 'east', registryKey: key });
    const inbox = new CarriageInbox({ home: 'east', epoch: 0 });
    const west = new CarriageRelay({
      transport: westTransport,
      outbox: makeStore(),
      nodeId: 'west',
      targets: ['east'],
      inbox,
      hlc: new HLC('west'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
    });
    relays.push(west);
    west.start();

    await eastTransport.send(messageOf({ payload: new TextEncoder().encode('not carriage') }));
    await waitFor(() => west.status().received === 1, 'the malformed frame');
    await waitFor(() => west.status().lastError !== null, 'the wire refusal');
    expect(west.status().lastError).toContain(CARRIAGE_WIRE);

    // A frame of another type is ignored before decoding.
    await eastTransport.send(messageOf({ type: 'unrelated', payload: new Uint8Array(0) }));
    // An acknowledgement with no outstanding waiter is ignored.
    await eastTransport.send(messageOf({ type: CDC_ACK_TYPE, payload: new Uint8Array(0) }));
    expect(west.status().received).toBe(1);
  });

  it('reports sink refusals with and without a code, including non-Error throws', async () => {
    const key = `carriage-sink-${registrySequence++}`;
    const eastTransport = new InProcessTransport({ nodeId: 'east', registryKey: key });
    const westTransport = new InProcessTransport({ nodeId: 'west', registryKey: key });
    const failures: unknown[] = [
      Object.assign(new Error('coded failure'), { code: 'E_SINK_CODE' }),
      new Error('plain failure'),
      'raw failure',
    ];
    const inbox = new CarriageInbox({
      home: 'east',
      epoch: 0,
      sink: {
        applyAudit: async () => {
          await Promise.resolve();
          throw failures.shift();
        },
      },
    });
    const east = new CarriageRelay({
      transport: eastTransport,
      outbox: makeStore(1),
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
      ackTimeoutMs: 2_000,
    });
    const west = new CarriageRelay({
      transport: westTransport,
      outbox: makeStore(),
      nodeId: 'west',
      targets: ['east'],
      inbox,
      hlc: new HLC('west'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
    });
    relays.push(east, west);
    east.start();
    west.start();

    const first = await east.publish({ kind: 'audit', envelope: envelope(1) });
    expect((first.verdicts.west as { error: string }).error).toContain('E_SINK_CODE: coded failure');
    const second = await east.publish({ kind: 'audit', envelope: envelope(1) });
    expect((second.verdicts.west as { error: string }).error).toBe('plain failure');
    const third = await east.publish({ kind: 'audit', envelope: envelope(1) });
    expect((third.verdicts.west as { error: string }).error).toBe('raw failure');
    expect(inbox.state()).toMatchObject({ applied: 0, refused: 3 });
  });

  it('refuses a frame the transport rejects or throws on, and times out an unanswered one', async () => {
    const rejected = fakeTransport({ send: () => false });
    const outbox = makeStore(1);
    const relay = new CarriageRelay({
      transport: rejected.transport,
      outbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
      ackTimeoutMs: 2_000,
    });
    relays.push(relay);
    relay.start();
    const verdict = await relay.publish({ kind: 'audit', envelope: envelope(1) });
    expect(verdict.verdicts.west).toEqual({
      ok: false,
      error: `${CARRIAGE_DELIVERY_REFUSED}: transport refused carriage frame to west`,
    });
    expect(relay.status()).toMatchObject({ refused: 1, delivered: 0, pending: 0 });
    expect(outbox.getDeadLetterEntries()).toHaveLength(1);

    const throwing = fakeTransport({
      send: () => {
        throw new Error('socket gone');
      },
    });
    const thrown = new CarriageRelay({
      transport: throwing.transport,
      outbox: makeStore(),
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
      ackTimeoutMs: 2_000,
    });
    relays.push(thrown);
    thrown.start();
    const threw = await thrown.publish({ kind: 'audit', envelope: envelope(2) });
    expect(threw.verdicts.west).toEqual({
      ok: false,
      error: `${CARRIAGE_DELIVERY_REFUSED}: transport refused carriage frame to west: socket gone`,
    });
    expect(thrown.status()).toMatchObject({ refused: 1, pending: 0 });
    expect(throwing.sent).toHaveLength(1);

    const raw = fakeTransport({
      send: () => {
        // The transport contract says `Error`, and a real transport may still throw a
        // primitive; the relay has to name that refusal instead of dereferencing it.
        const rawRefusal: unknown = 'raw refusal';
        throw rawRefusal;
      },
    });
    const rawRelay = new CarriageRelay({
      transport: raw.transport,
      outbox: makeStore(),
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
      ackTimeoutMs: 2_000,
    });
    relays.push(rawRelay);
    rawRelay.start();
    const rawVerdict = await rawRelay.publish({ kind: 'audit', envelope: envelope(4) });
    expect(rawVerdict.verdicts.west).toEqual({
      ok: false,
      error: `${CARRIAGE_DELIVERY_REFUSED}: transport refused carriage frame to west`,
    });
    expect(rawRelay.status()).toMatchObject({ refused: 1, pending: 0 });

    const silent = fakeTransport({ send: () => true });
    const timed = new CarriageRelay({
      transport: silent.transport,
      outbox: makeStore(),
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
      ackTimeoutMs: 25,
    });
    relays.push(timed);
    timed.start();
    const timeout = await timed.publish({ kind: 'audit', envelope: envelope(3) });
    expect(timeout.verdicts.west).toEqual({
      ok: false,
      error: expect.stringMatching(new RegExp(`^${CARRIAGE_ACK_TIMEOUT}: peer did not acknowledge .* within 25ms$`)),
    });
    expect(timed.status()).toMatchObject({
      refused: 1,
      pending: 0,
      lastError: expect.stringContaining(CARRIAGE_ACK_TIMEOUT),
    });
  });

  it('skips unrelated outbox entries and addresses entries without a msgId by their id', async () => {
    const outbox = makeStore();
    const sent: TransportMessage[] = [];
    let onMessage: ((message: InboundMessage) => void) | undefined;
    const transport = {
      async send(message: TransportMessage): Promise<boolean> {
        sent.push(message);
        setTimeout(() => {
          onMessage?.({ ...message, type: CDC_ACK_TYPE, payload: new Uint8Array(0), receivedAt: Date.now() });
        }, 0);
        return true;
      },
      async broadcast(): Promise<number> {
        return 0;
      },
      onMessage(callback: (message: InboundMessage) => void): () => void {
        onMessage = callback;
        return () => {
          onMessage = undefined;
        };
      },
      getConnectedPeers() {
        return [{ peerId: 'west', address: '127.0.0.1:1', connectedAt: 0, latencyMs: 0 }];
      },
      getStats() {
        return { peersConnected: 1, messagesSent: 0, messagesReceived: 0, bytesSent: 0, bytesReceived: 0 };
      },
    } as unknown as ITransport;
    const relay = new CarriageRelay({
      transport,
      outbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
    });
    relays.push(relay);
    relay.start();

    const hlc = new HLC('east');
    await outbox.add({
      targetPeerIds: ['west'],
      payload: new TextEncoder().encode('other'),
      timestamp: hlc.now(),
      type: 'other-protocol',
    });
    await outbox.add({
      msgId: 'ghost-entry',
      targetPeerIds: ['ghost'],
      payload: new TextEncoder().encode('ghost'),
      timestamp: hlc.now(),
      type: CARRIAGE_ENTRY_TYPE,
    });
    const entry = await outbox.add({
      targetPeerIds: ['west'],
      payload: new TextEncoder().encode('carried-anyway'),
      timestamp: hlc.now(),
      type: CARRIAGE_ENTRY_TYPE,
    });
    await waitFor(() => relay.status().delivered === 1, 'the msgId-less entry to deliver');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messageId).toBe(entry.id);
    expect(relay.status().connectedPeers).toEqual(['west']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(relay.status().lastError).toBeNull();
  });

  it('cancels a publish when the outbox refuses the entry and does not double-pump', async () => {
    const failingOutbox = {
      add: async () => {
        throw new Error('disk full');
      },
    } as unknown as IOutboxStore;
    const failing = new CarriageRelay({
      transport: fakeTransport({}).transport,
      outbox: failingOutbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      ackTimeoutMs: 20,
    });
    await expect(failing.publish({ kind: 'audit', envelope: envelope(1) })).rejects.toThrow('disk full');
    expect(failing.status().pending).toBe(0);

    // Stopping before start is a no-op, and two concurrent publishes share one pump.
    failing.stop();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetches = 0;
    const added: Array<Record<string, unknown>> = [];
    const gatedOutbox = {
      fetchOldestPending: async () => {
        fetches += 1;
        await gate;
        return added.splice(0);
      },
      add: async (entry: Record<string, unknown>) => {
        const stored = { ...entry, id: `id-${added.length + 1}`, status: 'pending', createdAt: Date.now() };
        added.push(stored);
        return stored;
      },
      markFailed: () => false,
      markDelivered: async () => undefined,
    } as unknown as IOutboxStore;
    const autoAck = fakeTransport({
      send: (message, emit) => {
        setTimeout(() => {
          emit({
            ...message,
            type: CDC_ACK_TYPE,
            payload: new TextEncoder().encode(JSON.stringify({ ok: true })),
            receivedAt: Date.now(),
          });
        }, 0);
        return true;
      },
    });
    const gated = new CarriageRelay({
      transport: autoAck.transport,
      outbox: gatedOutbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 1_000,
      ackTimeoutMs: 500,
    });
    gated.start();
    setTimeout(() => release?.(), 20);
    const [one, two] = await Promise.all([
      gated.publish({ kind: 'audit', envelope: envelope(1) }),
      gated.publish({ kind: 'audit', envelope: envelope(2) }),
    ]);
    expect(one.verdicts.west).toEqual({ ok: true });
    expect(two.verdicts.west).toEqual({ ok: true });
    expect(autoAck.sent).toHaveLength(2);
    expect(fetches).toBe(1);
  });

  it('parks a backed-off entry until its next attempt and delivers once the window passes', async () => {
    const dir = mkdtempSync(join(tmpdir(), `carriage-${registrySequence++}-`));
    dirs.push(dir);
    const outbox = new OutboxStore({
      dataDir: dir,
      ttlMs: 60_000,
      maxRetries: 3,
      deadLetterTtlMs: 60_000,
      mapSize: 16 * 1024 * 1024,
      retryBackoffMs: 60_000,
      retryBackoffMaxMs: 60_000,
      retryWindowMs: 120_000,
    });
    stores.push(outbox);
    const transport = fakeTransport({
      send: (message, emit) => {
        setTimeout(() => {
          emit({
            ...message,
            type: CDC_ACK_TYPE,
            payload: new TextEncoder().encode(JSON.stringify({ ok: true })),
            receivedAt: Date.now(),
          });
        }, 0);
        return true;
      },
    });
    const relay = new CarriageRelay({
      transport: transport.transport,
      outbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 10,
    });
    relays.push(relay);
    relay.start();
    const hlc = new HLC('east');
    const parked = await outbox.add({
      msgId: 'backed-off',
      targetPeerIds: ['west'],
      payload: new TextEncoder().encode('later'),
      timestamp: hlc.now(),
      type: CARRIAGE_ENTRY_TYPE,
    });
    expect(outbox.markFailed(parked.id, 'first failure')).toBe(false);
    await outbox.add({
      msgId: 'due',
      targetPeerIds: ['west'],
      payload: new TextEncoder().encode('now'),
      timestamp: hlc.now(),
      type: CARRIAGE_ENTRY_TYPE,
    });
    await waitFor(() => relay.status().delivered === 1, 'the due entry');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(transport.sent.map((message) => message.messageId)).toEqual(['due']);
  });
});

describe('IT-392 carriage relay timers, kinds and delivery boundaries', () => {
  it('publishes artifacts under the artifact kind, with the relay home and epoch on the wire', async () => {
    const transport = fakeTransport({
      send: (message, emit) => {
        setTimeout(() => {
          emit({
            ...message,
            type: CDC_ACK_TYPE,
            payload: new TextEncoder().encode(JSON.stringify({ ok: true })),
            receivedAt: Date.now(),
          });
        }, 0);
        return true;
      },
    });
    const relay = new CarriageRelay({
      transport: transport.transport,
      outbox: makeStore(),
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 4,
      tickMs: 10,
      ackTimeoutMs: 500,
    });
    relays.push(relay);
    relay.start();
    const artifact = artifactOf('artifact-kind');
    const result = await relay.publish({ kind: 'artifact', artifact });
    expect(result.verdicts.west).toEqual({ ok: true });
    expect(relay.status()).toMatchObject({ published: 1, delivered: 1, refused: 0, pending: 0 });
    expect(decodeCarriedRecord(new TextDecoder().decode(transport.sent[0]!.payload))).toEqual({
      kind: 'artifact',
      home: 'east',
      epoch: 4,
      artifact,
    });
  });

  it('uses the documented tick and batch defaults, unrefs the pump and clears one timer on stop', async () => {
    const handles: Array<{ unref: ReturnType<typeof vi.fn> }> = [];
    const delays: number[] = [];
    let tick: (() => void) | undefined;
    const setSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms: number) => {
      tick = fn;
      delays.push(ms);
      const handle = { unref: vi.fn() };
      handles.push(handle);
      return handle as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
    let batch: number | undefined;
    const fetch = vi.fn(async (size: number) => {
      batch = size;
      return [];
    });
    const relay = new CarriageRelay({
      transport: fakeTransport({}).transport,
      outbox: { fetchOldestPending: fetch } as unknown as IOutboxStore,
      nodeId: 'east',
      targets: [],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
    });
    try {
      relay.start();
      expect(delays).toEqual([20]);
      expect(handles[0]!.unref).toHaveBeenCalledTimes(1);
      tick!();
      await waitFor(() => fetch.mock.calls.length === 1, 'the stub tick to pump');
      expect(batch).toBe(50);
      relay.stop();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(clearSpy).toHaveBeenCalledWith(handles[0]);
      relay.stop();
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      relay.stop();
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('counts both waiting sides in flight and unrefs then clears the acknowledgement deadline', async () => {
    const transport = fakeTransport({
      send: () => true,
    });
    const relay = new CarriageRelay({
      transport: transport.transport,
      outbox: makeStore(),
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 60_000,
      ackTimeoutMs: 5_000,
    });
    relays.push(relay);
    const deadlines: Array<ReturnType<typeof vi.spyOn>> = [];
    const realSetTimeout = globalThis.setTimeout;
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const handle = (realSetTimeout as (...args: unknown[]) => ReturnType<typeof setTimeout>)(fn, ms, ...rest);
      deadlines.push(vi.spyOn(handle, 'unref'));
      return handle;
    }) as unknown as typeof setTimeout);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      relay.start();
      const published = relay.publish({ kind: 'audit', envelope: envelope(1) });
      await waitFor(() => transport.sent.length === 1, 'the frame to reach the transport');
      expect(relay.status().pending).toBe(2);
      expect(deadlines.some((spy) => spy.mock.calls.length === 1)).toBe(true);
      const frame = transport.sent[0]!;
      transport.emit({
        ...frame,
        type: CDC_ACK_TYPE,
        payload: new TextEncoder().encode(JSON.stringify({ ok: true })),
        receivedAt: Date.now(),
      });
      await expect(published).resolves.toMatchObject({ verdicts: { west: { ok: true } } });
      expect(relay.status().pending).toBe(0);
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('records a pump failure as the last error instead of dropping it', async () => {
    const relay = new CarriageRelay({
      transport: fakeTransport({}).transport,
      outbox: {
        fetchOldestPending: async () => {
          throw new Error('outbox fetch failed');
        },
      } as unknown as IOutboxStore,
      nodeId: 'east',
      targets: [],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc: new HLC('east'),
      home: 'east',
      epoch: 0,
      tickMs: 60_000,
    });
    relays.push(relay);
    relay.start();
    await relay.publish({ kind: 'audit', envelope: envelope(1) }, { targets: [] });
    await waitFor(() => relay.status().lastError !== null, 'the pump failure', 500);
    expect(relay.status().lastError).toBe('outbox fetch failed');
  });

  it('sends expired and exactly-due backoff entries while parking only the future', async () => {
    const now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const hlc = new HLC('east');
    const entry = (id: string, nextAttemptAt: unknown) => ({
      id,
      msgId: id,
      targetPeerIds: ['west'],
      payload: new Uint8Array(0),
      timestamp: hlc.now(),
      createdAt: now,
      type: CARRIAGE_ENTRY_TYPE,
      nextAttemptAt,
    });
    const entries = [
      entry('past', now - 5),
      entry('equal', now),
      entry('string', String(now + 60_000)),
      entry('future', now + 60_000),
    ];
    let served = false;
    const outbox = {
      fetchOldestPending: async () => {
        if (served) return [];
        served = true;
        return entries;
      },
      markDelivered: vi.fn(async () => undefined),
      markFailed: vi.fn(() => false),
    } as unknown as IOutboxStore;
    const transport = fakeTransport({
      send: (message, emit) => {
        setTimeout(() => {
          emit({
            ...message,
            type: CDC_ACK_TYPE,
            payload: new TextEncoder().encode(JSON.stringify({ ok: true })),
            receivedAt: now,
          });
        }, 0);
        return true;
      },
    });
    const relay = new CarriageRelay({
      transport: transport.transport,
      outbox,
      nodeId: 'east',
      targets: ['west'],
      inbox: new CarriageInbox({ home: 'east', epoch: 0 }),
      hlc,
      home: 'east',
      epoch: 0,
      tickMs: 60_000,
      ackTimeoutMs: 500,
    });
    relays.push(relay);
    try {
      relay.start();
      await relay.publish({ kind: 'audit', envelope: envelope(1) }, { targets: [] });
      for (let attempt = 0; attempt < 100 && relay.status().delivered < 3; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(relay.status()).toMatchObject({ delivered: 3, refused: 0, pending: 0 });
      expect(transport.sent.map((message) => message.messageId)).toEqual(['past', 'equal', 'string']);
      expect(relay.status().lastError).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
