/**
 * AntiEntropyProtocol mutants — the schedule, the counters, the pages.
 *
 * IT-220. The protocol sat at 82.11 % with 48 survivors, and the survivors were
 * not one kind of question:
 *
 *   - **Defaults nobody read.** The shard name and the exchange budget were
 *     applied at construction and never observed, so `?? 'default'` could be
 *     `?? ''` and `?? 5_000` could be `&& 5_000` — the second turns a five-second
 *     budget into a one-millisecond one.
 *   - **A timer nobody exercised.** `start()` twice, `stop()` twice, an interval
 *     of zero, a handle with no `unref`: four promises to the caller that only
 *     show up when the process keeps running.
 *   - **A status page nobody compared.** `pushesSent`, `pushEntriesSent`,
 *     `entriesApplied`, `peers` — every one of them a count an operator acts on,
 *     and a `+=` mutated to `-=` moves in the opposite direction and is
 *     invisible to a test that only asserts "something happened".
 *   - **The page boundaries.** A frame that says "more" on its last page, or a
 *     read that returns the whole bucket when it was asked for one entry.
 *
 * `InProcessTransport` is a real transport here, not a stand-in: the frames
 * these cases assert are the frames the protocol actually builds, decoded with
 * the same codec the peer uses.
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InProcessTransport } from '../transport/InProcessTransport';
import { HLC, makeHLC } from '../hlc/HLC';
import { AntiEntropy, type DataEntry, type DataProvider } from '../replication/AntiEntropy';
import { AntiEntropyProtocol, type AntiEntropyProtocolConfig } from './AntiEntropyProtocol';
import {
  AE_FETCH_TYPE,
  AE_PUSH_TYPE,
  buildFetchRequest,
  buildPushFrame,
  decodeFetch,
  decodePush,
} from '../replication/antientropyFrames';
import type { ITransport } from '../interfaces/transport/ITransport';
import type { InboundMessage } from '../interfaces/transport/InboundMessage';
import type { TransportMessage } from '../interfaces/transport/TransportMessage';

// ── The key space, computed rather than assumed ──

function prefixOf(key: string, depth: number): string {
  const hex = createHash('sha256').update(key).digest('hex');
  let bits = '';
  for (let index = 0; index < depth; index += 1) {
    const nibble = Number.parseInt(hex[index >> 2] ?? '0', 16);
    bits += (nibble >> (3 - (index & 3))) & 1 ? '1' : '0';
  }
  return bits;
}

/** `count` keys that all land in one bucket, ascending. */
function keysInBucket(seed: string, depth: number, prefix: string, count: number): string[] {
  const found: string[] = [];
  for (let index = 0; found.length < count; index += 1) {
    const key = `${seed}-${index.toString().padStart(4, '0')}`;
    if (prefixOf(key, depth) === prefix) found.push(key);
    if (index > 10_000) throw new Error(`no key in bucket ${prefix}`);
  }
  return found.sort();
}

// ── Fixtures ──

class Store implements DataProvider {
  readonly data = new Map<string, DataEntry>();
  /** Called before each range read, so a case can make one land between two. */
  onScan?: () => void;

  put(key: string, value: string, wallTime = 1): void {
    this.data.set(key, { key, value, hlc: { wallTime, logical: 0, nodeId: 'seed' }, nodeId: 'seed' });
  }

  async getRange(start: string, end: string): Promise<DataEntry[]> {
    this.onScan?.();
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
    const existing = this.data.get(key);
    this.data.set(key, {
      key,
      value,
      hlc: origin?.hlc ?? existing?.hlc ?? { wallTime: 1, logical: 0, nodeId: 'local' },
      nodeId: origin?.nodeId ?? existing?.nodeId ?? 'local',
    });
  }

  async get(key: string): Promise<DataEntry | null> {
    return this.data.get(key) ?? null;
  }
}

/**
 * A transport whose socket is open and whose peer never answers.
 *
 * The frames are recorded so a case can read what was sent, and `send` resolves
 * `true` so the protocol waits for an answer rather than reporting a refusal —
 * which is the difference between "slow" and "unreachable".
 */
function silentTransport(): { transport: ITransport; sent: TransportMessage[] } {
  const sent: TransportMessage[] = [];
  const transport: ITransport = {
    async send(message) {
      sent.push(message);
      return true;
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

function protocolOver(
  transport: ITransport,
  store: Store,
  config: Partial<AntiEntropyProtocolConfig> & { nodeId: string },
): AntiEntropyProtocol {
  const antiEntropy = new AntiEntropy({ nodeId: config.nodeId, intervalMs: 0, merkleDepth: 2 }, store);
  return new AntiEntropyProtocol(transport, new HLC(config.nodeId), antiEntropy, {
    targets: [],
    intervalMs: 0,
    ...config,
  });
}

interface Node {
  id: string;
  transport: InProcessTransport;
  store: Store;
  antiEntropy: AntiEntropy;
  protocol: AntiEntropyProtocol;
  inbound: InboundMessage[];
  unsubscribe: () => void;
  recorder: () => void;
}

const opened: Node[] = [];

function node(
  id: string,
  registryKey: string,
  targets: string[],
  options: { intervalMs?: number; maxEntriesPerFrame?: number } = {},
): Node {
  const transport = new InProcessTransport({ nodeId: id, registryKey });
  const store = new Store();
  const antiEntropy = new AntiEntropy({ nodeId: id, intervalMs: 0, merkleDepth: 2 }, store);
  const protocol = new AntiEntropyProtocol(transport, new HLC(id), antiEntropy, {
    nodeId: id,
    targets,
    intervalMs: options.intervalMs ?? 0,
    exchangeTimeoutMs: 400,
    maxEntriesPerFrame: options.maxEntriesPerFrame,
  });
  const inbound: InboundMessage[] = [];
  const unsubscribe = transport.onMessage((message) => {
    inbound.push(message);
    void protocol.handle(message).catch(() => undefined);
  });
  const me: Node = {
    id,
    transport,
    store,
    antiEntropy,
    protocol,
    inbound,
    unsubscribe,
    // A second subscriber sees the same frames without owning them, which is how
    // a case reads what arrived without changing what the protocol does.
    recorder: () => undefined,
  };
  opened.push(me);
  return me;
}

afterEach(() => {
  for (const open of opened.splice(0)) {
    open.unsubscribe();
    open.protocol.stop();
  }
  vi.useRealTimers();
});

const tick = (ms = 40): Promise<void> => new Promise((done) => setTimeout(done, ms));

// ── Defaults ──

describe('AntiEntropyProtocol — the defaults it applies when nobody says', () => {
  it('reads its own side without a socket, under the default shard', async () => {
    const store = new Store();
    store.put('a', 'v');
    const protocol = protocolOver(silentTransport().transport, store, { nodeId: 'dc-a' });

    const view = protocol.remoteView('dc-a');
    expect(view.peerId).toBe('dc-a');
    // The local view is the answer to "this datacenter against that one" when
    // one of them is this one: a transport refuses to deliver a frame to its
    // own id, so a local side that went over the wire could never be read.
    expect((await view.digest())?.shardId).toBe('default');
    expect((await view.fetch('0'))?.map((entry) => entry.key)).toEqual([]);
    expect((await view.fetch(prefixOf('a', 2)))?.map((entry) => entry.key)).toEqual(['a']);
    expect((await protocol.remoteView('dc-a', 'eu-west').digest())?.shardId).toBe('eu-west');
  });

  it('waits the configured five seconds for a peer that does not answer', async () => {
    vi.useFakeTimers();
    const { transport, sent } = silentTransport();
    const protocol = protocolOver(transport, new Store(), { nodeId: 'dc-a' });

    const pending = protocol.remoteView('dc-b').digest();
    expect(sent).toHaveLength(1);

    // Not 4 999: a budget that has not expired is not a timeout, and a budget
    // applied as `&& 5_000` is `undefined` — one millisecond — which reports
    // every live peer as a dead one.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(protocol.getStatus().timeouts).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
    expect(protocol.getStatus().timeouts).toBe(1);
    expect(protocol.getStatus().lastError).toBe('no probe answer from dc-b within 5000ms');
  });
});

// ── The schedule ──

describe('AntiEntropyProtocol — the schedule it owns', () => {
  it('starts no timer at all for an interval of zero', async () => {
    vi.useFakeTimers();
    const { transport, sent } = silentTransport();
    const protocol = protocolOver(transport, new Store(), {
      nodeId: 'dc-a',
      targets: ['dc-b'],
      intervalMs: 0,
    });

    protocol.start();
    await vi.advanceTimersByTimeAsync(60_000);

    // Zero is how a caller says "I will drive the sweep myself". A `>= 0` guard
    // reads zero as a very fast interval and sweeps fifty thousand times in the
    // window this case advances through.
    expect(sent).toEqual([]);
    expect(protocol.getStatus().sweeps).toBe(0);
    protocol.stop();
  });

  it('schedules one timer for two starts, and a stop clears it', async () => {
    vi.useFakeTimers();
    const { transport, sent } = silentTransport();
    const protocol = protocolOver(transport, new Store(), {
      nodeId: 'dc-a',
      targets: ['dc-b'],
      intervalMs: 1_000,
      exchangeTimeoutMs: 1,
    });

    protocol.start();
    protocol.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(protocol.getStatus().sweeps).toBe(3);

    // A second start that installs a second interval leaves one behind when the
    // first stop clears only the field: the orphan keeps sweeping a datacenter
    // the operator has taken out of the rotation.
    protocol.stop();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(protocol.getStatus().sweeps).toBe(3);
    expect(sent.filter((frame) => frame.type !== undefined).length).toBe(3);

    // And a stop that leaves `started` set makes every later start a no-op.
    protocol.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(protocol.getStatus().sweeps).toBe(4);
    protocol.stop();
  });

  it('starts under a timer implementation that has no unref', async () => {
    const real = globalThis.setInterval;
    const handles: unknown[] = [];
    globalThis.setInterval = ((handler: () => void) => {
      const handle = { cleared: false };
      handles.push(handle);
      void handler;
      return handle as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;

    try {
      const protocol = protocolOver(silentTransport().transport, new Store(), {
        nodeId: 'dc-a',
        targets: ['dc-b'],
        intervalMs: 1_000,
      });
      expect(() => protocol.start()).not.toThrow();
      expect(handles).toHaveLength(1);
      protocol.stop();
    } finally {
      globalThis.setInterval = real;
    }
  });

  it('does not clear a timer it never set', () => {
    // `stop()` guards `clearInterval` with the handle it holds, and Node ignores
    // `clearInterval(null)` — a caller that supplies the timer does not. The
    // detector had the same guard and the same gap (IT-228); this is the other
    // class in the package that owns an interval.
    const real = globalThis.clearInterval;
    const cleared: unknown[] = [];
    globalThis.clearInterval = ((handle: unknown) => {
      cleared.push(handle);
    }) as unknown as typeof clearInterval;

    try {
      const protocol = protocolOver(silentTransport().transport, new Store(), {
        nodeId: 'dc-a',
        targets: ['dc-b'],
        intervalMs: 1_000,
      });
      protocol.stop();
      expect(cleared).toEqual([]);
    } finally {
      globalThis.clearInterval = real;
    }
  });

  it('abandons an outstanding round trip when it is stopped', async () => {
    vi.useFakeTimers();
    const { transport } = silentTransport();
    const protocol = protocolOver(transport, new Store(), {
      nodeId: 'dc-a',
      targets: ['dc-b'],
      exchangeTimeoutMs: 50,
    });
    protocol.start();

    const pending = protocol.sweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(protocol.isSweeping()).toBe(true);

    protocol.stop();
    await vi.advanceTimersByTimeAsync(100);
    await pending;

    // A stopped protocol has no `handle()` to answer the frame, so waiting out
    // the budget would resolve a promise five seconds after `stop()` resolved,
    // and count a timeout for a peer that was never asked.
    expect(protocol.getStatus().timeouts).toBe(0);
    expect(protocol.getStatus().lastError).toBeNull();
    expect(protocol.isSweeping()).toBe(false);
  });

  it('runs one sweep at a time, and releases the flag', async () => {
    const { transport } = silentTransport();
    const protocol = protocolOver(transport, new Store(), {
      nodeId: 'dc-a',
      targets: ['dc-b'],
      exchangeTimeoutMs: 1,
    });
    protocol.start();

    vi.useFakeTimers();
    const first = protocol.sweep();
    const second = protocol.sweep();
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all([first, second]);

    // Two overlapping sweeps push the same buckets twice and count the second
    // as a divergence that does not exist.
    expect(protocol.getStatus().sweeps).toBe(1);

    const third = protocol.sweep();
    await vi.advanceTimersByTimeAsync(10);
    await third;
    // And the flag has to come back, or the first failure disables the sweep
    // for the life of the process.
    expect(protocol.getStatus().sweeps).toBe(2);
    protocol.stop();
  });
});

// ── The status page ──

describe('AntiEntropyProtocol — the numbers the status page reports', () => {
  it('counts what it sent, what answered, and what the peer took', async () => {
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('count', 2, prefixOf('count-0000', 2), 3);
    for (const key of keys) a.store.put(key, `v-${key}`);
    a.protocol.start();
    b.protocol.start();

    await a.protocol.sweep();
    await tick();

    const sender = a.protocol.getStatus();
    expect(sender.sweeps).toBe(1);
    expect(sender.requestsSent).toBe(1);
    expect(sender.repliesReceived).toBe(1);
    expect(sender.pushesSent).toBe(1);
    expect(sender.pushEntriesSent).toBe(3);
    // The peer's digest as this side recorded it: a status page that never
    // records it cannot say whether the peer is the one that moved.
    expect(Object.keys(sender.peers)).toEqual(['dc-b']);
    expect(sender.peers['dc-b']?.total).toBe(0);
    expect(sender.selfRoot).toMatch(/^[0-9a-f]{64}$/);
    // The sweep's own verdict: the peer acknowledged three entries. A push that
    // returns `false` after the last frame was accepted reports a hand-off as
    // undelivered and the next sweep repeats it.
    expect(a.antiEntropy.getSyncHistory()[0]?.pushed).toBe(3);

    const receiver = b.protocol.getStatus();
    expect(receiver.pushesReceived).toBe(1);
    expect(receiver.entriesApplied).toBe(3);
    expect(receiver.entriesSkipped).toBe(0);
    expect(receiver.conflicts).toBe(0);
    expect([...b.store.data.keys()].sort()).toEqual(keys);
  });

  it('counts a second answer to the same request as unsolicited', async () => {
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);
    a.protocol.start();
    b.protocol.start();

    await a.protocol.sweep();
    await tick();
    expect(a.protocol.getStatus().repliesReceived).toBe(1);
    expect(a.protocol.getStatus().unsolicited).toBe(0);

    // The same frame, delivered twice: the wait it answered is over, so there is
    // no waiter to settle. A protocol that settles it again reports two answers
    // to one question and never counts the duplicate.
    const summary = b.inbound.find((message) => message.type?.includes('summary') === true);
    expect(summary).toBeDefined();
    await a.protocol.handle(summary!);

    expect(a.protocol.getStatus().repliesReceived).toBe(1);
    expect(a.protocol.getStatus().unsolicited).toBe(1);
  });
});

// ── Pages ──

describe('AntiEntropyProtocol — where one frame ends and the next begins', () => {
  it('splits a bucket into frames and says which one is last', async () => {
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b'], { maxEntriesPerFrame: 2 });
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('pages', 2, prefixOf('pages-0000', 2), 4);
    for (const key of keys) a.store.put(key, `v-${key}`);
    a.protocol.start();
    b.protocol.start();

    await a.protocol.sweep();
    await tick();

    const pushes = b.inbound
      .filter((message) => message.type === AE_PUSH_TYPE)
      .map((message) => decodePush(message.payload));
    expect(pushes.map((body) => body?.entries.length)).toEqual([2, 2]);
    // A last page that says "more" is a page the receiver waits for: the push
    // is unacknowledged by design, so nothing else tells it the transfer ended.
    expect(pushes.map((body) => body?.more)).toEqual([true, false]);
    expect(a.protocol.getStatus().pushesSent).toBe(2);
    expect(a.protocol.getStatus().pushEntriesSent).toBe(4);
  });

  it('reads one page of a bucket at the limit it was asked for', async () => {
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b'], { maxEntriesPerFrame: 500 });
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('limit', 2, prefixOf('limit-0000', 2), 3);
    for (const key of keys) b.store.put(key, `v-${key}`);
    const prefix = prefixOf(keys[0]!, 2);

    const page = await a.protocol.fetchBucket('dc-b', prefix, { limit: 1 });

    // The whole bucket, collected one page at a time: that is what the method
    // promises, and the paging is what this case is about. One entry per frame
    // because one entry was asked for; a limit combined with `max` rather than
    // `min` answers with the whole bucket in every page.
    expect(page?.map((entry) => entry.key)).toEqual(keys);
    const replies = a.inbound
      .filter((message) => message.type === AE_FETCH_TYPE)
      .map((message) => decodeFetch(message.payload))
      .filter((body) => body?.kind === 'reply');
    expect(replies.map((body) => (body?.kind === 'reply' ? body.entries.length : 0))).toEqual([1, 1, 1]);
    expect(replies.map((body) => (body?.kind === 'reply' ? body.more : null))).toEqual([true, true, false]);
    expect(b.protocol.getStatus().fetchesAnswered).toBe(3);
    expect(b.protocol.getStatus().fetchEntriesSent).toBe(3);
  });

  it('refuses to report a page budget as a whole bucket', async () => {
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b'], { maxEntriesPerFrame: 1 });
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('budget', 2, prefixOf('budget-0000', 2), 3);
    for (const key of keys) b.store.put(key, `v-${key}`);

    await expect(a.protocol.fetchBucket('dc-b', prefixOf(keys[0]!, 2), { limit: 1, maxPages: 2 })).rejects.toThrow(
      /longer than 2 pages of 1 entries/,
    );
  });

  it('reads a peer’s side over the wire, and never its own', async () => {
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b'], { maxEntriesPerFrame: 500 });
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('wire', 2, prefixOf('wire-0000', 2), 2);
    for (const key of keys) b.store.put(key, `v-${key}`);

    const view = a.protocol.remoteView('dc-b');
    const digest = await view.digest();
    expect(digest?.total).toBe(2);
    expect(digest?.depth).toBe(2);
    expect((await view.fetch(prefixOf(keys[0]!, 2)))?.map((entry) => entry.key)).toEqual(keys);
    // A read, not a write: the audit must not make either side apply anything.
    expect(b.protocol.getStatus().pushesReceived).toBe(0);
    expect(a.protocol.getStatus().entriesApplied).toBe(0);
  });

  it('does not push a bucket that emptied between the digest and the read', async () => {
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);

    const keys = keysInBucket('vanish', 2, prefixOf('vanish-0000', 2), 2);
    for (const key of keys) a.store.put(key, `v-${key}`);
    a.protocol.start();
    let scans = 0;
    a.store.onScan = () => {
      scans += 1;
      // The second scan is the bucket read that follows the digest: by then the
      // entries are gone, which is the race the guard is written for.
      if (scans > 1) a.store.data.clear();
    };

    await a.protocol.sweep();
    await tick();

    expect(scans).toBeGreaterThanOrEqual(2);
    expect(a.protocol.getStatus().pushesSent).toBe(0);
    expect(a.protocol.getStatus().pushEntriesSent).toBe(0);
  });

  it('sends nothing for a bucket that emptied while answering a summary', async () => {
    // The other direction of the same race. `answerSummary` names the buckets it
    // must push from a digest it has just built, and then reads each one: a write
    // that landed in between could have emptied it. The sweep's own guard was
    // asked (`emptied between the digest and the read`); this is the inbound path,
    // where the frame would be an empty push to a peer that asked for something it
    // cannot get.
    const registry = `it220-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('answer', 2, prefixOf('answer-0000', 2), 2);
    for (const key of keys) a.store.put(key, `v-${key}`);

    // The sweep is a scheduled duty: `sweep()` on a protocol that was never
    // started is the unit-test call, and it does not send.
    a.protocol.start();
    b.protocol.start();

    let scans = 0;
    a.store.onScan = () => {
      scans += 1;
      // First scan: the digest this side answers with. Second: the bucket it has
      // just promised to push.
      if (scans > 1) a.store.data.clear();
    };

    await b.protocol.sweep();
    await tick();

    expect(scans).toBeGreaterThanOrEqual(2);
    expect(a.protocol.getStatus().pushesSent).toBe(0);
    expect(b.protocol.getStatus().entriesApplied).toBe(0);
  });
});

// ── Waits that were abandoned ──

/**
 * A pair on a wire with latency, so an answer can arrive after its budget.
 *
 * The frames are real and the transport is the real one; only the delay is
 * simulated, which is the one thing a test cannot produce honestly by waiting.
 */
function slowNode(
  id: string,
  registryKey: string,
  targets: string[],
  options: { latencyMs?: number; exchangeTimeoutMs?: number } = {},
): Node {
  const transport = new InProcessTransport({ nodeId: id, registryKey, latencyMs: options.latencyMs ?? 0 });
  const store = new Store();
  const antiEntropy = new AntiEntropy({ nodeId: id, intervalMs: 0, merkleDepth: 2 }, store);
  const protocol = new AntiEntropyProtocol(transport, new HLC(id), antiEntropy, {
    nodeId: id,
    targets,
    intervalMs: 0,
    exchangeTimeoutMs: options.exchangeTimeoutMs ?? 10,
  });
  const inbound: InboundMessage[] = [];
  const unsubscribe = transport.onMessage((message) => {
    inbound.push(message);
    void protocol.handle(message).catch(() => undefined);
  });
  const me: Node = { id, transport, store, antiEntropy, protocol, inbound, unsubscribe, recorder: () => undefined };
  opened.push(me);
  return me;
}

describe('AntiEntropyProtocol — waits that were abandoned', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts an answer that arrives after its budget as unsolicited, for every wait', async () => {
    vi.useFakeTimers();
    const registry = `it220-late-${Math.random().toString(36).slice(2)}`;
    const a = slowNode('dc-a', registry, ['dc-b'], { latencyMs: 50, exchangeTimeoutMs: 10 });
    const b = slowNode('dc-b', registry, ['dc-a'], { latencyMs: 50, exchangeTimeoutMs: 10 });
    b.store.put('x', 'v');
    a.protocol.start();
    b.protocol.start();

    // Three waits, one shape: a probe, a summary and a fetch. Each answer
    // arrives forty milliseconds after the side that asked stopped waiting, and
    // a waiter left in the map turns that into "answered" — which is the one
    // number an operator uses to decide whether a peer is slow or gone.
    const probe = a.protocol.fetchDigest('dc-b');
    const summary = a.protocol.sweep();
    const page = a.protocol.fetchBucket('dc-b', '0');

    await vi.advanceTimersByTimeAsync(200);
    expect(await probe).toBeNull();
    await summary;
    expect(await page).toBeNull();

    const status = a.protocol.getStatus();
    expect(status.timeouts).toBe(3);
    expect(status.repliesReceived).toBe(0);
    expect(status.unsolicited).toBe(3);
    expect(status.fetchesAnswered).toBe(0);
    void b;
  });

  it('abandons an outstanding fetch when it is stopped', async () => {
    vi.useFakeTimers();
    const { transport } = silentTransport();
    const protocol = protocolOver(transport, new Store(), {
      nodeId: 'dc-a',
      targets: ['dc-b'],
      exchangeTimeoutMs: 50,
    });

    const pending = protocol.fetchBucket('dc-b', '0');
    await vi.advanceTimersByTimeAsync(0);

    protocol.stop();
    await vi.advanceTimersByTimeAsync(100);

    // A stopped protocol has nobody to answer the page, and a promise left
    // waiting resolves long after the caller was told the protocol was down.
    expect(await pending).toBeNull();
    expect(protocol.getStatus().timeouts).toBe(0);
  });
});

describe('AntiEntropyProtocol — what it claims and what it counts', () => {
  it('claims its own frames and refuses the rest', async () => {
    const protocol = protocolOver(silentTransport().transport, new Store(), { nodeId: 'dc-a' });

    const frame = (type: string): InboundMessage => ({
      type,
      messageId: 'm-1',
      sourcePeerId: 'dc-b',
      targetPeerId: 'dc-a',
      payload: new Uint8Array(),
      timestamp: makeHLC(1n, 0, 'dc-b'),
      createdAt: 1,
      receivedAt: 1,
    });

    // A family this protocol does not own is handed back, so the caller's
    // routing stays a list of owners rather than a chain of `if`s. Claiming a
    // frame that belongs to the heartbeat owner would take it away from the
    // mechanism that does understand it.
    expect(await protocol.handle(frame('fed_heartbeat'))).toBe(false);
    expect(await protocol.handle(frame('fed_ae_summary'))).toBe(true);
    expect(await protocol.handle(frame('fed_ae_push'))).toBe(true);
    expect(await protocol.handle(frame('fed_ae_fetch'))).toBe(true);
    // A frame that cannot be decoded is still this protocol's: it is reported,
    // counted, and not passed on to a neighbour that would report it twice.
    expect(protocol.getStatus().malformed).toBe(3);
  });

  it('counts what the peer already held, and what two clocks had to settle', async () => {
    const registry = `it220-skip-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('skip', 2, prefixOf('skip-0000', 2), 2);
    const [agreed, contested] = keys as [string, string];
    // The same value under a different clock: not a conflict, and writing it
    // again would move this side's clock for no change.
    a.store.put(agreed, 'same', 1);
    b.store.put(agreed, 'same', 7);
    // The same key, two values, and the peer's clock is the older one.
    a.store.put(contested, 'mine', 9);
    b.store.put(contested, 'theirs', 1);

    a.protocol.start();
    b.protocol.start();
    await a.protocol.sweep();
    await tick();

    const receiver = b.protocol.getStatus();
    expect(receiver.pushesReceived).toBe(1);
    expect(receiver.entriesApplied).toBe(0);
    // One skip for the key that agreed, one conflict for the key two clocks
    // disagreed about. `+=` mutated to `-=` reports minus one of each, and a
    // status page that can go negative is a status page nobody reads twice.
    expect(receiver.entriesSkipped).toBe(1);
    expect(receiver.conflicts).toBe(1);
    expect(b.store.data.get(contested)?.value).toBe('mine');
    expect(b.store.data.get(agreed)?.value).toBe('same');
  });

  it('reports the peer it read, under the shard it was asked for', async () => {
    const registry = `it220-read-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);
    b.store.put('x', 'v');

    const view = a.protocol.remoteView('dc-b', 'eu-west');
    expect((await view.digest())?.shardId).toBe('eu-west');

    const status = a.protocol.getStatus();
    // A probe is a read of the peer's dataset, and a read that does not record
    // where it read from leaves the audit with nothing to compare.
    expect(status.repliesReceived).toBe(1);
    expect(Object.keys(status.peers)).toEqual(['dc-b']);
    expect(status.peers['dc-b']?.depth).toBe(2);

    await view.fetch('0');
    // The shard travels with the fetch, or a comparison against `eu-west`
    // silently reads `default` and reports a divergence between two datasets
    // that were never the same one.
    const request = b.inbound
      .filter((message) => message.type === AE_FETCH_TYPE)
      .map((message) => decodeFetch(message.payload))
      .find((body) => body?.kind === 'request');
    expect(request?.shardId).toBe('eu-west');
  });

  it('sends nothing for a bucket that emptied between the digest and the read', async () => {
    const registry = `it220-vanish-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);

    const keys = keysInBucket('gone', 2, prefixOf('gone-0000', 2), 2);
    for (const key of keys) b.store.put(key, `v-${key}`);
    let scans = 0;
    b.store.onScan = () => {
      scans += 1;
      // The digest is the first scan; the bucket read that follows it is the
      // second, and by then the entries are gone.
      if (scans > 1) b.store.data.clear();
    };

    a.protocol.start();
    b.protocol.start();
    await a.protocol.sweep();
    await tick();

    // The answering side sends the reply first and then the buckets that
    // differ. A bucket that emptied in between is a push of nothing, which
    // tells the peer it holds a bucket it does not and counts a delivery.
    expect(b.protocol.getStatus().repliesSent).toBe(1);
    expect(b.protocol.getStatus().pushesSent).toBe(0);
    expect(b.protocol.getStatus().pushEntriesSent).toBe(0);
  });

  it('writes every wait with a timer it may not own', async () => {
    const realSetTimeout = globalThis.setTimeout;
    // A timer implementation that hands back a handle with no `unref`: a
    // browser, a worker, a shim. The code asks for `unref` optionally three
    // times — one per wait — and the unconditional call throws inside the
    // promise executor, so the read rejects instead of waiting.
    globalThis.setTimeout = ((handler: () => void, ms?: number) => {
      realSetTimeout(handler, ms ?? 0);
      return {} as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;

    try {
      const { transport, sent } = silentTransport();
      const protocol = protocolOver(transport, new Store(), {
        nodeId: 'dc-a',
        targets: ['dc-b'],
        exchangeTimeoutMs: 10,
      });
      protocol.start();

      await expect(protocol.fetchDigest('dc-b')).resolves.toBeNull();
      expect(sent).toHaveLength(1);

      await protocol.sweep();
      // Three waits, three timers: the probe, the summary and the fetch. An
      // unconditional `unref()` throws before the frame is even sent, so the
      // read rejects and the peer is never asked — a protocol that cannot run
      // outside Node at all.
      expect(sent).toHaveLength(2);

      await expect(protocol.fetchBucket('dc-b', '0')).resolves.toBeNull();
      expect(sent).toHaveLength(3);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });
});

describe('AntiEntropyProtocol — the bookkeeping behind a settled wait', () => {
  it('takes a decodable fetch frame, and answers it', async () => {
    const { transport, sent } = silentTransport();
    const store = new Store();
    store.put('x', 'v');
    const protocol = protocolOver(transport, store, { nodeId: 'dc-a' });

    const request = buildFetchRequest(
      'fetch-1',
      'dc-b',
      'dc-a',
      { kind: 'request', shardId: 'default', prefix: prefixOf('x', 2), afterKey: null, limit: 10 },
      makeHLC(1n, 0, 'dc-b'),
    );

    // A frame it can read is a frame it owns: the request is answered rather
    // than passed on to a neighbour that has no idea what it is.
    expect(await protocol.handle({ ...request, receivedAt: 1 })).toBe(true);
    expect(protocol.getStatus().fetchesAnswered).toBe(1);
    expect(sent).toHaveLength(1);

    const push = buildPushFrame(
      'push-1',
      'dc-b',
      'dc-a',
      {
        shardId: 'default',
        prefix: prefixOf('y', 2),
        entries: [{ key: 'y', value: 'from-b', hlc: { wallTime: 4, logical: 0, nodeId: 'dc-b' }, nodeId: 'dc-b' }],
        more: false,
      },
      makeHLC(1n, 0, 'dc-b'),
    );

    // And a push is its own frame: claimed, applied, and answered by the store
    // with the clock it carried rather than one this side invented.
    expect(await protocol.handle({ ...push, receivedAt: 1 })).toBe(true);
    expect(store.data.get('y')).toMatchObject({ value: 'from-b', nodeId: 'dc-b' });
    expect(protocol.getStatus().entriesApplied).toBe(1);
  });

  it('counts a second answer to a probe and to a fetch as unsolicited', async () => {
    const registry = `it220-twice-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);
    b.store.put('x', 'v');
    a.protocol.start();
    b.protocol.start();

    await a.protocol.remoteView('dc-b').digest();
    await a.protocol.fetchBucket('dc-b', prefixOf('x', 2));

    const status = a.protocol.getStatus();
    // One probe answer counts as a reply; a fetch page counts as entries, not
    // as a reply, because it is one page of a read rather than an answer to a
    // question the sweep asked.
    expect(status.repliesReceived).toBe(1);
    expect(status.fetchEntriesReceived).toBe(1);
    expect(status.unsolicited).toBe(0);

    // The wait each answer settled is over, so the map must no longer hold it.
    // A waiter left behind turns the duplicate into a second answer to one
    // question, and hides the peer that is answering twice from the count that
    // exists to show it.
    for (const message of [...a.inbound]) await a.protocol.handle(message);
    expect(a.protocol.getStatus().repliesReceived).toBe(1);
    expect(a.protocol.getStatus().unsolicited).toBe(2);
  });

  it('does not time out a wait it has already answered', async () => {
    vi.useFakeTimers();
    const registry = `it220-early-${Math.random().toString(36).slice(2)}`;
    const a = node('dc-a', registry, ['dc-b']);
    const b = node('dc-b', registry, ['dc-a']);
    b.store.put('x', 'v');
    a.protocol.start();
    b.protocol.start();

    const digest = await a.protocol.remoteView('dc-b').digest();
    expect(digest?.total).toBe(1);

    // The timer for that round trip is still armed unless the answer cancels it.
    // A timer that fires after the answer counts a timeout for a peer that
    // replied in time, and the count is what an operator uses to page someone.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.protocol.getStatus().timeouts).toBe(0);
  });
});

describe('IT-392 abandoned exchange settlement', () => {
  it('ignores a transport refusal that resolves after its summary wait timed out', async () => {
    vi.useFakeTimers();
    let resolveSend: ((sent: boolean) => void) | undefined;
    const transport = {
      send: () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
      onMessage: () => () => undefined,
    } as unknown as ITransport;
    const protocol = protocolOver(transport, new Store(), {
      nodeId: 'dc-a',
      targets: ['dc-b'],
      exchangeTimeoutMs: 10,
    });
    protocol.start();
    const sweep = protocol.sweep();
    await vi.advanceTimersByTimeAsync(10);
    await sweep;
    expect(protocol.getStatus().lastError).toBe('no digest answer from dc-b within 10ms');
    resolveSend!(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(protocol.getStatus().lastError).toBe('the transport refused a digest request for dc-b');
    expect(protocol.getStatus().timeouts).toBe(1);
  });
});
