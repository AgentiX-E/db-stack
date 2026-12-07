/**
 * IT-191 — the federation control face across two datacenters, over real mTLS.
 *
 * The unit suite proves the audit's logic against real datasets in one process.
 * This one proves the *path*: two `TcpSecureTransport` instances, a real TLS 1.3
 * handshake with mutual certificate verification, and the probe and fetch frames
 * the audit depends on travelling over that socket. Nothing here is a stand-in
 * for the transport — if a frame cannot cross a real link, no case below can pass.
 *
 * Why the audit runs on A rather than on a client library
 * ------------------------------------------------------
 * `verifyConvergence('a', 'b')` reads both sides from wherever the auditor is.
 * Running it from a third process is the production shape, but two processes are
 * enough to prove the property that matters: the auditor is not one of the two
 * sides it compares, and its answer is derived from two digests fetched over the
 * wire rather than from its own store.
 *
 *   AC 191.20  two datacenters complete a mutual-TLS handshake and count each
 *              other as connected peers
 *   AC 191.21  a probe crosses the socket and returns the peer's root
 *   AC 191.22  a bucket read crosses the socket and returns the peer's entries,
 *              paged, without making the peer push anything
 *   AC 191.23  the audit names the diverging keys before a sweep and agrees after
 *              one, with both roots read over TLS
 */

import { afterEach, describe, expect, it } from 'vitest';
import { generateClusterCerts, getFreePorts, type TestClusterCerts } from '@agentix-e/db-cluster/testing';
import { TcpSecureTransport } from '../../transport/TcpSecureTransport';
import { HLC } from '../../hlc/HLC';
import { AntiEntropy, bucketPrefix, type DataEntry, type DataProvider } from '../../replication/AntiEntropy';
import { AntiEntropyProtocol } from '../../core/AntiEntropyProtocol';
import { federationControlPort } from '../../assemblers/control/FederationControlPort';

// ── Fixtures ──

class MapProvider implements DataProvider {
  readonly data = new Map<string, DataEntry>();

  async getRange(start: string, end: string): Promise<DataEntry[]> {
    return [...this.data.values()].filter((entry) => entry.key >= start && entry.key <= end).sort(byKey);
  }

  async getEntriesAfter(afterKey: string, limit: number): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((entry) => entry.key > afterKey)
      .sort(byKey)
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

  get size(): number {
    return this.data.size;
  }
}

function byKey(a: DataEntry, b: DataEntry): number {
  return a.key.localeCompare(b.key);
}

interface Dc {
  transport: TcpSecureTransport;
  provider: MapProvider;
  protocol: AntiEntropyProtocol;
  unsubscribe: () => void;
}

const running: Array<() => Promise<void> | void> = [];

async function twoDatacenters(): Promise<{ a: Dc; b: Dc; ports: [number, number] }> {
  const certs: TestClusterCerts = generateClusterCerts(2);
  const ports = (await getFreePorts(2)) as [number, number];

  const make = (
    nodeId: string,
    wireId: number,
    peerId: string,
    peerWireId: number,
    port: number,
    peerPort: number,
    cert: 0 | 1,
  ): Dc => {
    const transport = new TcpSecureTransport({
      nodeId,
      transportNodeId: wireId,
      listen: { host: '127.0.0.1', port },
      peers: [{ nodeId: peerId, host: '127.0.0.1', port: peerPort, transportNodeId: peerWireId }],
      tls: {
        cert: certs.nodes[cert]!.cert,
        key: certs.nodes[cert]!.key,
        ca: certs.caPem,
      },
      connectTimeoutMs: 2_000,
      initialRetryMs: 50,
      maxRetryMs: 300,
    });
    const provider = new MapProvider();
    const antiEntropy = new AntiEntropy({ nodeId, intervalMs: 0, merkleDepth: 4 }, provider);
    const protocol = new AntiEntropyProtocol(transport, new HLC(nodeId), antiEntropy, {
      nodeId,
      targets: [peerId],
      intervalMs: 0,
      exchangeTimeoutMs: 4_000,
      maxEntriesPerFrame: 2,
    });
    const unsubscribe = transport.onMessage((msg) => {
      void protocol.handle(msg).catch(() => undefined);
    });
    running.push(async () => {
      unsubscribe();
      protocol.stop();
      await transport.stop();
    });
    return { transport, provider, protocol, unsubscribe };
  };

  const a = make('dc-a', 1, 'dc-b', 2, ports[0], ports[1], 0);
  const b = make('dc-b', 2, 'dc-a', 1, ports[1], ports[0], 1);
  await a.transport.start();
  await b.transport.start();
  a.protocol.start();
  b.protocol.start();
  await waitFor(() => a.transport.getConnectedPeers().length === 1 && b.transport.getConnectedPeers().length === 1);
  return { a, b, ports };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

afterEach(async () => {
  while (running.length > 0) await running.pop()!();
});

describe('IT-191 — the control face over mTLS', () => {
  it('completes a mutual handshake and reads a digest across the socket', async () => {
    const { a, b } = await twoDatacenters();
    b.provider.put('orders/1', 'created');

    expect(a.transport.getConnectedPeers().map((peer) => peer.peerId)).toEqual(['dc-b']);

    const digest = await a.protocol.fetchDigest('dc-b');

    expect(digest).not.toBeNull();
    expect(digest!.total).toBe(1);
    // A read, not a reconciliation: the peer answered a probe and pushed nothing.
    expect(b.protocol.getStatus().pushesSent).toBe(0);
  });

  it('reads a bucket across the socket, in pages, without a push', async () => {
    const { a, b } = await twoDatacenters();
    const keys: string[] = [];
    for (let i = 0; keys.length < 3; i += 1) {
      const key = `k${i}`;
      if (bucketPrefix(key, 4) === '0000') keys.push(key);
    }
    for (const key of keys) b.provider.put(key, `v-${key}`);

    const entries = await a.protocol.fetchBucket('dc-b', '0000');

    expect(entries).not.toBeNull();
    expect(entries!.map((entry) => entry.key)).toEqual(keys);
    expect(a.protocol.getStatus().fetchesSent).toBe(2);
    expect(b.protocol.getStatus().fetchesAnswered).toBe(2);
    expect(b.protocol.getStatus().pushesSent).toBe(0);
  });

  it('names the diverging keys over TLS, then agrees after one sweep', async () => {
    const { a, b } = await twoDatacenters();
    a.provider.put('orders/1', 'created-in-a');
    b.provider.put('orders/2', 'created-in-b');

    const port = federationControlPort({
      manager: {
        getProtocolStatus: () => ({ antiEntropy: a.protocol.getStatus(), heartbeat: null, lsn: 1 }),
        getAntiEntropyProtocol: () => a.protocol,
        getHealth: async () => ({
          dc: 'dc-a',
          nodeId: 'dc-a',
          uptimeMs: 1,
          startedAt: 0,
          totalTargets: 1,
          healthyTargets: 1,
          warningTargets: 0,
          criticalTargets: 0,
          targets: [],
        }),
        getLocalStoreSize: () => a.provider.size,
      },
    });

    const before = await port.verifyConvergence!('dc-a', 'dc-b');

    expect(before!.agreed).toBe(false);
    expect(before!.divergedKeys).toEqual(
      expect.arrayContaining([
        { key: 'orders/1', kind: 'left-only', left: 'created-in-a', right: null },
        { key: 'orders/2', kind: 'right-only', left: null, right: 'created-in-b' },
      ]),
    );
    expect(before!.leftRoot).not.toBe(before!.rightRoot);

    // A sweep in each direction: the protocol pushes, the peer applies.
    await a.protocol.sweep();
    // The peer's answer to the digest pushes its own difference back, so `a` is
    // repaired by a frame it never waited for — hence a bounded wait on the data.
    expect(await waitFor(() => a.provider.size === 2)).toBe(true);

    const after = await port.verifyConvergence!('dc-a', 'dc-b');

    expect(after!.agreed).toBe(true);
    expect(after!.diagnosis).toBeNull();
    expect(after!.leftRoot).toBe(after!.rightRoot);
  });
});
