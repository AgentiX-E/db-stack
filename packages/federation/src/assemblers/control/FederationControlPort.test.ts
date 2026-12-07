/**
 * IT-191 — the federation control port, over a real protocol and a real outbox.
 *
 * The port is the system under test; the manager behind it is the host. What the
 * host is made of here is deliberately real: two `AntiEntropyProtocol` instances
 * over an `InProcessTransport` (a real transport, not a mock of one), real
 * datasets, and a real LMDB-backed `OutboxStore`. The only hand-written object is
 * the manager façade, and it holds nothing but getters — if the port read state
 * from anywhere else, these cases could not pass.
 *
 * What each case pins down:
 *
 *   AC 191.10  a node with no protocol reports `null`, which the endpoint turns
 *              into `503`, rather than an empty success
 *   AC 191.11  status merges the three observers — anti-entropy roots, heartbeats
 *              and outbox debt — into one row per peer
 *   AC 191.12  `agrees` is `null` until both sides have spoken
 *   AC 191.13  a host without an outbox reports `outbox: null`, not a queue of zero
 *   AC 191.14  positions list every peer with a claim or a debt
 *   AC 191.15  a sweep reports the counters' delta across the round, and the data
 *              really converges
 *   AC 191.16  a sweep declined because one is running says so instead of
 *              reporting the previous round's counters
 *   AC 191.17  convergence names the key before the sweep and agrees after it
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InProcessTransport } from '../../transport/InProcessTransport';
import { HLC, makeHLC } from '../../hlc/HLC';
import { AntiEntropy, type DataEntry, type DataProvider } from '../../replication/AntiEntropy';
import { AntiEntropyProtocol } from '../../core/AntiEntropyProtocol';
import { OutboxStore } from '../../storage/OutboxStore';
import { federationControlPort, type FederationControlManager } from './FederationControlPort';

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

  get size(): number {
    return this.data.size;
  }

  put(key: string, value: string): void {
    this.data.set(key, { key, value, hlc: { wallTime: 1, logical: 0, nodeId: 'seed' }, nodeId: 'seed' });
  }
}

const REGISTRY = 'it191-port';

/**
 * Let the frames a sweep started finish landing.
 *
 * A sweep awaits its own pushes, but the *peer's* pushes are answers it never
 * waits for — that is the protocol's design, not a test artefact. On an
 * in-process transport they are already queued as microtasks, so one turn of the
 * event loop is enough; nothing here waits on a clock.
 */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
const cleanups: Array<() => void | Promise<void>> = [];

interface Node {
  provider: MapProvider;
  protocol: AntiEntropyProtocol;
}

function node(id: string, targets: string[]): Node {
  const transport = new InProcessTransport({ nodeId: id, registryKey: REGISTRY });
  const provider = new MapProvider();
  const antiEntropy = new AntiEntropy({ nodeId: id, intervalMs: 0, merkleDepth: 4 }, provider);
  const protocol = new AntiEntropyProtocol(transport, new HLC(id), antiEntropy, {
    nodeId: id,
    targets,
    intervalMs: 0,
    exchangeTimeoutMs: 200,
  });
  const unsubscribe = transport.onMessage((msg) => {
    void protocol.handle(msg).catch(() => undefined);
  });
  // `start()` is what binds a target to a peer; without it a sweep has nowhere to
  // send and reports a quiet zero, which is exactly the shape a test must not
  // mistake for convergence.
  protocol.start();
  cleanups.push(() => {
    unsubscribe();
    protocol.stop();
  });
  return { provider, protocol };
}

/** The host façade: getters over the real components, and nothing else. */
function manager(
  target: Node,
  options: {
    lsn?: number;
    heartbeat?: FederationControlManager['getProtocolStatus'] extends never ? never : unknown;
  } = {},
): FederationControlManager {
  return {
    getProtocolStatus: () => ({
      antiEntropy: target.protocol.getStatus(),
      heartbeat: (options.heartbeat ?? null) as ReturnType<FederationControlManager['getProtocolStatus']>['heartbeat'],
      lsn: options.lsn ?? 7,
    }),
    getAntiEntropyProtocol: () => target.protocol,
    getHealth: async () => ({
      dc: 'dc-a',
      nodeId: 'node-a',
      uptimeMs: 1,
      startedAt: 0,
      totalTargets: 1,
      healthyTargets: 1,
      warningTargets: 0,
      criticalTargets: 0,
      targets: [],
    }),
    getLocalStoreSize: () => target.provider.size,
  };
}

function outbox(): OutboxStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it191-outbox-'));
  const store = new OutboxStore({ dataDir: dir, ttlMs: 60_000, maxRetries: 3, deadLetterTtlMs: 60_000 });
  cleanups.push(async () => {
    await (store as unknown as { close?: () => Promise<void> }).close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('IT-191 — federation control port', () => {
  it('reports null when the node runs no protocol', async () => {
    const port = federationControlPort({
      manager: {
        getProtocolStatus: () => ({ antiEntropy: null, heartbeat: null, lsn: 0 }),
        getAntiEntropyProtocol: () => {
          throw new Error('AntiEntropyProtocol not started. Call start() first.');
        },
        getHealth: async () => {
          throw new Error('not reached');
        },
      },
    });

    await expect(port.status?.()).resolves.toBeNull();
    await expect(port.positions?.()).resolves.toBeNull();
    await expect(port.sweep?.()).resolves.toBeNull();
    await expect(port.verifyConvergence?.('a', 'b')).resolves.toBeNull();
  });

  it('merges roots, heartbeats and outbox debt into one row per peer', async () => {
    const a = node('a', ['b']);
    const b = node('b', []);
    b.provider.put('orders/1', 'created');
    // Learn b's root the way production does: one sweep.
    await a.protocol.sweep();

    const store = outbox();
    await store.add({
      targetPeerIds: ['b'],
      payload: new TextEncoder().encode('pending'),
      timestamp: makeHLC(1n, 0, 'a'),
      type: 'replication',
    });
    await store.add({
      targetPeerIds: ['c'],
      payload: new TextEncoder().encode('other'),
      timestamp: makeHLC(1n, 0, 'a'),
      type: 'replication',
    });

    const port = federationControlPort({
      manager: manager(a, {
        lsn: 11,
        heartbeat: {
          sent: 3,
          received: 2,
          outOfOrder: 0,
          malformed: 0,
          expired: 0,
          selfSeq: 3,
          lastSentAt: 10,
          lastReceivedAt: 9,
          peers: { b: { seq: 4, sentAt: 8, appliedCount: 12, at: Date.now() - 5 } },
          lastError: null,
        },
      }),
      outbox: store,
      now: () => Date.now(),
    });

    const report = await port.status!();

    expect(report).not.toBeNull();
    expect(report!.nodeId).toBe('node-a');
    expect(report!.dc).toBe('dc-a');
    expect(report!.lsn).toBe(11);
    expect(report!.selfRoot).not.toBeNull();
    expect(report!.selfEntries).toBe(1);
    expect(report!.counters.requestsSent).toBe(1);
    expect(report!.outbox).toMatchObject({ pending: 2, delivered: 0, dead: 0 });
    expect(report!.outbox!.oldestPendingAgeMs).toBeGreaterThanOrEqual(0);

    const peers = new Map(report!.peers.map((peer) => [peer.peerId, peer]));
    expect([...peers.keys()]).toEqual(['b', 'c']);
    expect(peers.get('b')).toMatchObject({
      root: expect.any(String),
      entries: 1,
      backlog: 1,
      agrees: expect.any(Boolean),
      heartbeatSeq: 4,
      heartbeatAppliedCount: 12,
    });
    expect(peers.get('b')!.heartbeatAgeMs).toBeGreaterThanOrEqual(5);
    // `c` owes nothing and has never been heard from: nulls, not zeros.
    expect(peers.get('c')).toMatchObject({
      root: null,
      entries: null,
      heardAt: null,
      backlog: 1,
      agrees: null,
      heartbeatSeq: null,
      heartbeatAppliedCount: null,
      heartbeatAgeMs: null,
    });
    expect(peers.get('c')!.oldestBacklogAgeMs).toBeGreaterThanOrEqual(0);
  });

  it('reports agrees as null before either side has spoken', async () => {
    const a = node('a', ['b']);

    const port = federationControlPort({ manager: manager(a) });
    const report = await port.status!();

    expect(report!.selfRoot).toBeNull();
    expect(report!.peers).toEqual([]);
  });

  it('reports outbox as null for a host that runs none', async () => {
    const a = node('a', ['b']);

    const report = await federationControlPort({ manager: manager(a) }).status!();

    expect(report!.outbox).toBeNull();
  });

  it('lists a peer position for every claim and every debt', async () => {
    const a = node('a', ['b']);
    const b = node('b', []);
    a.provider.put('orders/1', 'created');
    b.provider.put('orders/1', 'created');
    await a.protocol.sweep();

    const store = outbox();
    await store.add({
      targetPeerIds: ['c'],
      payload: new TextEncoder().encode('owed'),
      timestamp: makeHLC(1n, 0, 'a'),
      type: 'replication',
    });

    const positions = await federationControlPort({ manager: manager(a), outbox: store }).positions!();

    expect(positions).not.toBeNull();
    expect(positions!.map((position) => position.peerId)).toEqual(['b', 'c']);
    expect(positions![0]).toMatchObject({ entries: 1, backlog: 0 });
    expect(positions![1]).toMatchObject({ root: null, backlog: 1 });
  });

  it('runs a sweep, reports the delta, and converges the datasets', async () => {
    const a = node('a', ['b']);
    const b = node('b', []);
    b.provider.put('orders/1', 'created');
    b.provider.put('orders/2', 'paid');

    const port = federationControlPort({ manager: manager(a) });
    const receipt = await port.sweep!();

    expect(receipt).toMatchObject({ swept: true, peersAsked: 1, answered: 1 });
    // `a` is the empty side of this round: it pushes nothing. What it *receives*
    // arrives as the peer's answer to the digest, which is a frame this round
    // does not wait for — the receipt says what was sent, and the data is read
    // back from the store to prove the round repaired it.
    expect(receipt!.bucketsPushed).toBe(0);
    expect(receipt!.entriesPushed).toBe(0);
    expect(receipt!.selfRoot).not.toBeNull();
    await settle();
    await settle();
    expect(a.provider.size).toBe(2);

    // A second round has nothing to repair, which is the shape a delta takes.
    const second = await port.sweep!();
    expect(second).toMatchObject({
      swept: true,
      peersAsked: 1,
      answered: 1,
      bucketsPushed: 0,
      entriesPushed: 0,
    });
  });

  it('declines a second sweep and says it was declined', async () => {
    const a = node('a', ['b']);
    node('b', []);
    const port = federationControlPort({ manager: manager(a) });

    const first = port.sweep!();
    const second = await port.sweep!();
    await first;

    expect(second).toMatchObject({
      swept: false,
      peersAsked: 0,
      answered: 0,
      bucketsPushed: 0,
      entriesPushed: 0,
      elapsedMs: 0,
    });
  });

  it('names the diverging key before a sweep and agrees after it', async () => {
    const a = node('a', ['b']);
    const b = node('b', ['a']);
    // Both sides have learned each other's existence; only `b` holds the key.
    await b.protocol.sweep();
    a.provider.put('orders/1', 'created');
    b.provider.put('orders/2', 'paid');

    const port = federationControlPort({ manager: manager(a) });
    const before = await port.verifyConvergence!('a', 'b');

    expect(before).not.toBeNull();
    expect(before!.agreed).toBe(false);
    expect(before!.divergedKeys.map((entry) => `${entry.kind}:${entry.key}`).sort()).toEqual([
      'left-only:orders/1',
      'right-only:orders/2',
    ]);
    expect(before!.leftRoot).not.toBe(before!.rightRoot);

    await port.sweep!();
    const after = await port.verifyConvergence!('a', 'b');

    expect(after!.agreed).toBe(true);
    expect(after!.diagnosis).toBeNull();
    expect(after!.divergedKeys).toEqual([]);
  });

  it('reports a side it cannot reach instead of agreeing', async () => {
    const a = node('a', ['b']);
    node('b', []);

    const report = await federationControlPort({ manager: manager(a) }).verifyConvergence!('a', 'nobody');

    expect(report!.agreed).toBe(false);
    expect(report!.rightRoot).toBeNull();
    expect(report!.diagnosis).toBe('no digest could be read from nobody');
  });

  it('reports an empty outbox as zero owed and no age', async () => {
    const a = node('a', ['b']);

    const report = await federationControlPort({ manager: manager(a), outbox: outbox() }).status!();

    // A queue with nothing in it has no oldest entry: `0` would read as "one
    // entry just arrived".
    expect(report!.outbox).toEqual({ pending: 0, delivered: 0, dead: 0, oldestPendingAgeMs: null });
  });

  it('reports what it cannot count as null, and falls back for the error', async () => {
    const a = node('a', ['b']);
    const host: FederationControlManager = {
      getProtocolStatus: () => ({ antiEntropy: a.protocol.getStatus(), heartbeat: null, lsn: 1 }),
      getAntiEntropyProtocol: () => a.protocol,
      getHealth: async () => ({
        dc: 'dc-a',
        nodeId: 'node-a',
        uptimeMs: 1,
        startedAt: 0,
        totalTargets: 0,
        healthyTargets: 0,
        warningTargets: 0,
        criticalTargets: 0,
        targets: [],
      }),
      getLastInboundError: () => 'a frame no protocol consumed',
    };

    const report = await federationControlPort({ manager: host }).status!();

    // No `getLocalStoreSize` is "this host cannot count", not "zero entries".
    expect(report!.selfEntries).toBeNull();
    expect(report!.lastError).toBe('a frame no protocol consumed');
  });

  it('lists positions for a host without an outbox', async () => {
    const a = node('a', ['b']);

    const positions = await federationControlPort({ manager: manager(a) }).positions!();

    expect(positions).toEqual([]);
  });

  it('reports null when the host says the protocol is missing but hands one over', async () => {
    const a = node('a', ['b']);
    const host: FederationControlManager = {
      // A host that disagrees with itself: `getProtocolStatus()` is the authority,
      // and a sweep it cannot account for is not run.
      getProtocolStatus: () => ({ antiEntropy: null, heartbeat: null, lsn: 0 }),
      getAntiEntropyProtocol: () => a.protocol,
      getHealth: async () => {
        throw new Error('not reached');
      },
    };

    await expect(federationControlPort({ manager: host }).sweep!()).resolves.toBeNull();
  });

  it('reports the pre-sweep counters when the host stops answering after the round', async () => {
    const a = node('a', ['b']);
    node('b', []);
    let calls = 0;
    const host: FederationControlManager = {
      getProtocolStatus: () => {
        calls += 1;
        if (calls === 1) {
          const status = a.protocol.getStatus();
          return { antiEntropy: status, heartbeat: null, lsn: 1 };
        }
        // A host that shut its protocol down while the round ran. The receipt
        // describes the round that happened, from the counters read before it.
        return { antiEntropy: null, heartbeat: null, lsn: 1 };
      },
      getAntiEntropyProtocol: () => a.protocol,
      getHealth: async () => {
        throw new Error('not reached');
      },
    };

    const receipt = await federationControlPort({ manager: host }).sweep!();

    expect(receipt!.swept).toBe(true);
    expect(receipt!.peersAsked).toBe(0);
    expect(receipt!.selfRoot).toBeNull();
  });
});
