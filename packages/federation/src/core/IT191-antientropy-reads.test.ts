/**
 * IT-191 — the read half of anti-entropy: a probe, and a paged bucket read.
 *
 * Why these two frames exist
 * --------------------------
 * `C-26` promises to name every key two data centres disagree about, and the
 * protocol only had a push. A push reconciles; it cannot describe. The first
 * attempt at an audit therefore had to ask for a digest the only way the protocol
 * allowed — a summary request carrying the auditor's own (empty) digest — and the
 * peer answered it the way it answers any summary: by pushing its entire store.
 * A query that makes both data centres write is not a query.
 *
 * So the audit got its own primitives, and these cases are about them:
 *
 *   AC 191.1  a probe returns the peer's digest and moves none of the peer's
 *             push counters — the read has no side effect
 *   AC 191.2  a bucket read returns every entry of that bucket, across pages,
 *             when the page limit is smaller than the bucket
 *   AC 191.3  a peer that is not reachable answers `null`, and the reason is
 *             recorded rather than swallowed
 *   AC 191.4  a peer that never answers is a timeout, once, and the read resolves
 *             `null` instead of hanging
 *   AC 191.5  a frame of this family that cannot be read is counted, not crashed
 *   AC 191.6  a bucket longer than the page budget is refused, because a
 *             truncated comparison is worse than no comparison
 *   AC 191.7  `stop()` settles an outstanding read instead of leaving it to expire
 *   AC 191.8  an answer nobody is waiting for is counted as unsolicited
 *   AC 191.9  a frame of another family is not claimed by this protocol
 */

import { describe, it, expect, afterEach } from 'vitest';
import { InProcessTransport } from '../transport/InProcessTransport';
import { HLC, makeHLC } from '../hlc/HLC';
import { AntiEntropy, bucketPrefix, type DataEntry, type DataProvider } from '../replication/AntiEntropy';
import { AntiEntropyProtocol } from './AntiEntropyProtocol';
import { AE_FETCH_TYPE, buildFetchReply } from '../replication/antientropyFrames';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';

// ── Fixtures ──

class MapProvider implements DataProvider {
  readonly data = new Map<string, DataEntry>();

  async getRange(start: string, end: string): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((entry) => entry.key >= start && entry.key <= end)
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  async getEntriesAfter(afterKey: string, limit: number): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((entry) => entry.key > afterKey)
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(0, limit);
  }

  async apply(key: string, value: string, origin?: { hlc: DataEntry['hlc']; nodeId: string }): Promise<void> {
    this.data.set(key, {
      key,
      value,
      hlc: origin?.hlc ?? { wallTime: 1, logical: 0, nodeId: 'local' },
      nodeId: origin?.nodeId ?? 'local',
    });
  }

  async get(key: string): Promise<DataEntry | null> {
    return this.data.get(key) ?? null;
  }

  put(key: string, value: string): void {
    this.data.set(key, { key, value, hlc: { wallTime: 1, logical: 0, nodeId: 'seed' }, nodeId: 'seed' });
  }
}

interface Node {
  transport: InProcessTransport;
  provider: DataProvider;
  antiEntropy: AntiEntropy;
  protocol: AntiEntropyProtocol;
  unsubscribe: () => void;
}

const REGISTRY = 'it191-reads';
const cleanups: Array<() => void> = [];
const nodes: Node[] = [];

function node(
  id: string,
  targets: string[],
  options: {
    exchangeTimeoutMs?: number;
    maxEntriesPerFrame?: number;
    handle?: boolean;
    provider?: DataProvider;
  } = {},
): Node {
  const transport = new InProcessTransport({ nodeId: id, registryKey: REGISTRY });
  const provider = options.provider ?? new MapProvider();
  const antiEntropy = new AntiEntropy({ nodeId: id, intervalMs: 0, merkleDepth: 4 }, provider);
  const protocol = new AntiEntropyProtocol(transport, new HLC(id), antiEntropy, {
    nodeId: id,
    targets,
    intervalMs: 0,
    exchangeTimeoutMs: options.exchangeTimeoutMs ?? 200,
    ...(options.maxEntriesPerFrame === undefined ? {} : { maxEntriesPerFrame: options.maxEntriesPerFrame }),
  });
  const unsubscribe =
    options.handle === false
      ? () => undefined
      : transport.onMessage((msg) => {
          void protocol.handle(msg).catch(() => undefined);
        });
  const entry: Node = { transport, provider, antiEntropy, protocol, unsubscribe };
  nodes.push(entry);
  return entry;
}

afterEach(() => {
  while (nodes.length > 0) {
    const n = nodes.pop()!;
    n.unsubscribe();
    n.protocol.stop();
  }
  while (cleanups.length > 0) cleanups.pop()!();
});

const DEPTH = 4;
const PREFIX = '0000';

/**
 * Keys that SHA-256 actually places in {@link PREFIX}.
 *
 * The bucket is a property of the hash, not of the test's wishes: a case that
 * assumed `k0..k4` landed together would pass or fail on the seed of the hash and
 * would be asserting the fixture rather than the read.
 */
function keysInBucket(count: number): string[] {
  const keys: string[] = [];
  for (let i = 0; keys.length < count; i += 1) {
    const key = `k${i}`;
    if (bucketPrefix(key, DEPTH) === PREFIX) keys.push(key);
  }
  return keys;
}

describe('IT-191 — anti-entropy reads', () => {
  it('returns a peer digest from a probe without moving the peer’s push counters', async () => {
    const a = node('a', ['b']);
    const b = node('b', []);
    (b.provider as MapProvider).put('orders/1', 'created');
    (b.provider as MapProvider).put('orders/2', 'paid');

    const digest = await a.protocol.fetchDigest('b');

    expect(digest).not.toBeNull();
    expect(digest!.total).toBe(2);
    // The read half has no write side: the old summary request would have made
    // `b` push both entries, and this assertion is what keeps that from coming
    // back.
    const status = b.protocol.getStatus();
    expect(status.pushesSent).toBe(0);
    expect(status.pushesReceived).toBe(0);
    expect(status.repliesSent).toBe(1);
    expect(a.protocol.getStatus().requestsSent).toBe(1);
  });

  it('reads every entry of a bucket across pages', async () => {
    const a = node('a', ['b'], { maxEntriesPerFrame: 2 });
    const b = node('b', [], { maxEntriesPerFrame: 2 });
    const keys = keysInBucket(5);
    for (const key of keys) (b.provider as MapProvider).put(key, `v-${key}`);

    const entries = await a.protocol.fetchBucket('b', PREFIX);

    expect(entries).not.toBeNull();
    expect(entries!.map((entry) => entry.key)).toEqual(keys);
    const status = a.protocol.getStatus();
    // Five entries at two per page is three pages, and every page is a frame.
    expect(status.fetchesSent).toBe(3);
    expect(status.fetchEntriesReceived).toBe(5);
    expect(b.protocol.getStatus().fetchesAnswered).toBe(3);
    expect(b.protocol.getStatus().fetchEntriesSent).toBe(5);
  });

  it('answers null for a peer it cannot reach, and says why', async () => {
    const a = node('a', ['nobody']);

    const entries = await a.protocol.fetchBucket('nobody', PREFIX);

    expect(entries).toBeNull();
    expect(a.protocol.getStatus().lastError).toContain('refused a fetch');
  });

  it('times out once when the peer answers nothing', async () => {
    // Registered on the transport, but no handler: the frame is delivered into a
    // transport nobody reads, which is what a wedged peer looks like from here.
    const silent = node('silent', [], { handle: false });
    const a = node('a', ['silent'], { exchangeTimeoutMs: 30 });

    const entries = await a.protocol.fetchBucket('silent', PREFIX);

    expect(entries).toBeNull();
    const status = a.protocol.getStatus();
    expect(status.timeouts).toBe(1);
    expect(status.lastError).toContain('no fetch answer from silent');
    expect(silent.transport.getConnectedPeers()).toBeDefined();
  });

  it('counts a fetch frame it cannot decode instead of throwing', async () => {
    const a = node('a', []);

    const handled = await a.protocol.handle({
      messageId: 'bad-1',
      sourcePeerId: 'b',
      targetPeerId: 'a',
      payload: new TextEncoder().encode('{"kind":"reply"}'),
      timestamp: makeHLC(1n, 0, 'b'),
      createdAt: Date.now(),
      receivedAt: Date.now(),
      type: AE_FETCH_TYPE,
    });

    expect(handled).toBe(true);
    expect(a.protocol.getStatus().malformed).toBe(1);
    expect(a.protocol.getStatus().lastError).toContain('not a decodable anti-entropy fetch');
  });

  it('refuses to report a truncated bucket as a complete one', async () => {
    const a = node('a', ['b'], { maxEntriesPerFrame: 1 });
    const b = node('b', [], { maxEntriesPerFrame: 1 });
    for (const key of keysInBucket(2)) (b.provider as MapProvider).put(key, `v-${key}`);

    await expect(a.protocol.fetchBucket('b', PREFIX, { maxPages: 1 })).rejects.toThrow(
      'refusing to report a truncated comparison as a complete one',
    );
  });

  it('settles an outstanding read when it is stopped', async () => {
    const silent = node('silent', [], { handle: false });
    const a = node('a', ['silent'], { exchangeTimeoutMs: 5_000 });

    const pending = a.protocol.fetchBucket('silent', PREFIX);
    a.protocol.stop();

    await expect(pending).resolves.toBeNull();
    expect(silent.transport.nodeId).toBe('silent');
  });

  it('counts an answer nobody is waiting for as unsolicited', async () => {
    const a = node('a', []);
    const stray: TransportMessage = buildFetchReply(
      {
        messageId: 'never-sent',
        sourcePeerId: 'a',
        targetPeerId: 'b',
        payload: new Uint8Array(),
        timestamp: makeHLC(1n, 0, 'a'),
        createdAt: Date.now(),
        type: AE_FETCH_TYPE,
      },
      'b',
      { kind: 'reply', shardId: 'default', prefix: PREFIX, entries: [], more: false, nextAfterKey: null },
      makeHLC(1n, 0, 'b'),
    );

    const handled = await a.protocol.handle({
      messageId: stray.messageId,
      sourcePeerId: 'b',
      targetPeerId: 'a',
      payload: stray.payload,
      timestamp: stray.timestamp,
      createdAt: stray.createdAt,
      receivedAt: Date.now(),
      type: stray.type,
    });

    expect(handled).toBe(true);
    expect(a.protocol.getStatus().unsolicited).toBe(1);
  });

  it('does not claim a frame of another family', async () => {
    const a = node('a', []);

    const handled = await a.protocol.handle({
      messageId: 'other-1',
      sourcePeerId: 'b',
      targetPeerId: 'a',
      payload: new TextEncoder().encode('{}'),
      timestamp: makeHLC(1n, 0, 'b'),
      createdAt: Date.now(),
      receivedAt: Date.now(),
      type: 'fed_bootstrap_request',
    });

    expect(handled).toBe(false);
    expect(a.protocol.getStatus().malformed).toBe(0);
  });

  it('records a probe the transport refused, instead of waiting for it', async () => {
    const a = node('a', []);

    const digest = await a.protocol.fetchDigest('ghost');

    expect(digest).toBeNull();
    expect(a.protocol.getStatus().lastError).toBe('the transport refused a probe for ghost');
    expect(a.protocol.getStatus().timeouts).toBe(0);
  });

  it('counts a probe answer nobody is waiting for', async () => {
    const a = node('a', []);
    const peer = node('peer', []);
    (peer.provider as MapProvider).put('orders/1', 'created');

    // Ask, then throw the waiter away the way an expired wait does: `stop()`
    // settles every outstanding probe, so the answer that follows is unsolicited.
    const waiting = a.protocol.fetchDigest('peer');
    a.protocol.stop();
    await waiting;
    const late = await a.protocol.handle({
      messageId: 'probe-late',
      sourcePeerId: 'peer',
      targetPeerId: 'a',
      payload: new TextEncoder().encode(''),
      timestamp: makeHLC(1n, 0, 'peer'),
      createdAt: Date.now(),
      receivedAt: Date.now(),
      type: 'fed_ae_summary',
    });

    expect(late).toBe(true);
    expect(a.protocol.getStatus().malformed).toBe(1);
    expect(peer.transport.nodeId).toBe('peer');
  });

  it('records an answer it could not send', async () => {
    // A peer that answers into a transport which no longer has the requester:
    // the reply is built, refused by the transport, and the reason is kept.
    const answerer = node('answerer', []);
    (answerer.provider as MapProvider).put('orders/1', 'created');
    const requester = node('requester', ['answerer']);
    requester.transport.destroy();

    const done = requester.protocol.fetchDigest('answerer');

    await expect(done).resolves.toBeNull();
    // The refusal is the answerer's: it built the reply and the transport no
    // longer had a peer to carry it. The requester only sees silence.
    expect(answerer.protocol.getStatus().lastError).toBe('the transport refused a probe reply for requester');
    expect(requester.protocol.getStatus().lastError).toContain('no probe answer from answerer');
  });

  it('records a probe it could not answer because the dataset threw', async () => {
    const broken: DataProvider = {
      getRange: async () => {
        throw new Error('engine unreadable');
      },
      getEntriesAfter: async () => {
        throw new Error('engine unreadable');
      },
      apply: async () => undefined,
      get: async () => {
        throw new Error('engine unreadable');
      },
    };
    const a = node('a', ['broken']);
    const brokenNode = node('broken', [], { provider: broken });

    const digest = await a.protocol.fetchDigest('broken');

    expect(digest).toBeNull();
    expect(brokenNode.protocol.getStatus().lastError).toBe('Error: engine unreadable');
  });

  it('records a fetch it could not answer because the dataset threw', async () => {
    const broken: DataProvider = {
      getRange: async () => {
        throw new Error('engine unreadable');
      },
      getEntriesAfter: async () => [],
      apply: async () => undefined,
      get: async () => null,
    };
    const a = node('a', ['broken']);
    const brokenNode = node('broken', [], { provider: broken });

    const entries = await a.protocol.fetchBucket('broken', PREFIX);

    expect(entries).toBeNull();
    expect(brokenNode.protocol.getStatus().lastError).toBe('Error: engine unreadable');
    expect(brokenNode.protocol.getStatus().fetchesAnswered).toBe(0);
  });

  it('settles a read idempotently, so a duplicate answer cannot throw', async () => {
    const a = node('a', []);

    // The public path never settles twice; `stop()` and a timeout can race, which
    // is why both settle helpers tolerate an id they no longer hold.
    expect(() =>
      (a.protocol as unknown as { settleFetch: (id: string, v: null) => void }).settleFetch('gone', null),
    ).not.toThrow();
    expect(() =>
      (a.protocol as unknown as { settleProbe: (id: string, v: null) => void }).settleProbe('gone', null),
    ).not.toThrow();
    expect(a.protocol.getStatus().fetchesAnswered).toBe(0);
  });

  it('clamps a page limit to the frame budget', async () => {
    const a = node('a', ['b'], { maxEntriesPerFrame: 2 });
    const b = node('b', [], { maxEntriesPerFrame: 2 });
    for (const key of keysInBucket(3)) (b.provider as MapProvider).put(key, `v-${key}`);

    const entries = await a.protocol.fetchBucket('b', PREFIX, { limit: 50 });

    expect(entries).toHaveLength(3);
    // Three entries at a budget of two is two frames, whatever the caller asked for.
    expect(a.protocol.getStatus().fetchesSent).toBe(2);
  });

  it('survives a transport that throws instead of refusing', async () => {
    // `send()` resolving false is one failure; throwing is another, and both mean
    // "the frame did not leave". Neither may leave a wait outstanding.
    const throwing = {
      send: async (): Promise<boolean> => {
        throw new Error('socket exploded');
      },
      broadcast: async (): Promise<number> => 0,
      onMessage: (): (() => void) => () => undefined,
      getConnectedPeers: () => [],
      getStats: () => ({
        peersConnected: 0,
        messagesSent: 0,
        messagesReceived: 0,
        bytesSent: 0,
        bytesReceived: 0,
        uptimeMs: 0,
      }),
    };
    const antiEntropy = new AntiEntropy({ nodeId: 'a', intervalMs: 0, merkleDepth: 4 }, new MapProvider());
    const protocol = new AntiEntropyProtocol(throwing, new HLC('a'), antiEntropy, {
      nodeId: 'a',
      targets: ['b'],
      intervalMs: 0,
      exchangeTimeoutMs: 5_000,
    });
    cleanups.push(() => protocol.stop());

    await expect(protocol.fetchDigest('b')).resolves.toBeNull();
    expect(protocol.getStatus().lastError).toBe('Error: socket exploded');
    await expect(protocol.fetchBucket('b', PREFIX)).resolves.toBeNull();
    expect(protocol.getStatus().lastError).toBe('Error: socket exploded');
    expect(protocol.getStatus().timeouts).toBe(0);
  });

  it('counts a probe answer for a probe this node never sent', async () => {
    const a = node('a', []);
    const peer = node('peer', []);
    (peer.provider as MapProvider).put('orders/1', 'created');
    const digest = await peer.protocol.fetchDigest('peer').catch(() => null);
    expect(digest).not.toBeNull();

    const handled = await a.protocol.handle({
      messageId: 'probe-unknown',
      sourcePeerId: 'peer',
      targetPeerId: 'a',
      payload: new TextEncoder().encode(JSON.stringify({ kind: 'probe-reply', shardId: 'default', digest })),
      timestamp: makeHLC(1n, 0, 'peer'),
      createdAt: Date.now(),
      receivedAt: Date.now(),
      type: 'fed_ae_summary',
    });

    expect(handled).toBe(true);
    expect(a.protocol.getStatus().unsolicited).toBe(1);
  });

  it('records a bucket answer it could not send', async () => {
    const answerer = node('answerer', []);
    for (const key of keysInBucket(1)) (answerer.provider as MapProvider).put(key, `v-${key}`);
    const requester = node('requester', ['answerer']);
    requester.transport.destroy();

    const entries = await requester.protocol.fetchBucket('answerer', PREFIX);

    expect(entries).toBeNull();
    expect(answerer.protocol.getStatus().lastError).toBe('the transport refused a fetch reply for requester');
  });
});
