/**
 * IT-154 — each TransferReport describes only its own transfer.
 *
 * TransferReport.handoffApplied is documented as "what one finished transfer
 * did, kept so a test or a status page can see it". Writing the class-level
 * cumulative counter into it makes the second completed transfer report the sum
 * of both, so a status page credits a transfer with handoff entries it never
 * applied. The top-level status.handoffApplied is a separate, cumulative figure
 * and stays as it is.
 */
import { describe, it, expect } from 'vitest';
import { InProcessTransport } from '../../transport/InProcessTransport';
import { HLC } from '../../hlc/HLC';
import { AntiEntropy, type DataEntry, type DataProvider } from '../../replication/AntiEntropy';
import { SnapshotBootstrap, type BootstrapSource } from '../SnapshotBootstrap';

class MapProvider implements DataProvider {
  readonly data = new Map<string, DataEntry>();
  async getRange(start: string, end: string): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((e) => e.key >= start && e.key <= end)
      .sort((a, b) => a.key.localeCompare(b.key));
  }
  async getEntriesAfter(afterKey: string, limit: number): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((e) => e.key > afterKey)
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(0, limit);
  }
  async apply(key: string, value: string, origin?: { hlc: DataEntry['hlc']; nodeId: string }): Promise<void> {
    this.data.set(key, {
      key,
      value,
      hlc: origin?.hlc ?? { wallTime: 1, logical: 0, nodeId: 'seed' },
      nodeId: origin?.nodeId ?? 'seed',
    });
  }
  async get(key: string): Promise<DataEntry | null> {
    return this.data.get(key) ?? null;
  }
  put(key: string, value: string): void {
    this.data.set(key, { key, value, hlc: { wallTime: 1, logical: 0, nodeId: 'seed' }, nodeId: 'seed' });
  }
}

/** A log whose snapshot position is one behind its single post-snapshot entry. */
class OneHandoffLog implements BootstrapSource {
  async currentLsn(): Promise<number> {
    return 1;
  }
  async entriesAfter(lsn: number, limit: number): Promise<Array<{ lsn: number; entry: DataEntry }>> {
    const all = [
      { lsn: 1, entry: { key: 'base', value: 'v', hlc: { wallTime: 1, logical: 0, nodeId: 's' }, nodeId: 's' } },
      {
        lsn: 2,
        entry: { key: `after-${this.tag}`, value: 'v', hlc: { wallTime: 2, logical: 0, nodeId: 's' }, nodeId: 's' },
      },
    ];
    return all.filter((r) => r.lsn > lsn).slice(0, limit);
  }
  constructor(private readonly tag: string) {}
}

function seededProvider(): MapProvider {
  const p = new MapProvider();
  p.put('base', 'v');
  return p;
}

interface Peer {
  transport: InProcessTransport;
  provider: MapProvider;
  bootstrap: SnapshotBootstrap;
  unsubscribe: () => void;
}

function peer(id: string, registryKey: string, provider = new MapProvider()): Peer {
  const transport = new InProcessTransport({ nodeId: id, registryKey });
  const antiEntropy = new AntiEntropy({ nodeId: id, intervalMs: 60_000, merkleDepth: 4 }, provider);
  const bootstrap = new SnapshotBootstrap(transport, new HLC(id), antiEntropy, new OneHandoffLog(id), {
    nodeId: id,
    chunkSize: 10,
  });
  const unsubscribe = transport.onMessage((msg) => {
    void bootstrap.handle(msg).catch(() => undefined);
  });
  return { transport, provider, bootstrap, unsubscribe };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}

describe('IT-154 — TransferReport.handoffApplied is per transfer', () => {
  it('reports one handoff per transfer, not the running total', async () => {
    const registryKey = `it154-${Math.random().toString(36).slice(2)}`;
    const sourceA = peer('dc-a', registryKey, seededProvider());
    const sourceC = peer('dc-c', registryKey, seededProvider());
    const receiver = peer('dc-b', registryKey);
    const open = [sourceA, sourceC, receiver];
    try {
      // Each source's snapshot is at position 1 with one entry after it, so each
      // finished transfer applies exactly one handoff entry.
      await receiver.bootstrap.begin('dc-a');
      await waitFor(() => receiver.bootstrap.getStatus().completed.length === 1);
      await receiver.bootstrap.begin('dc-c');
      await waitFor(() => receiver.bootstrap.getStatus().completed.length === 2);

      const status = receiver.bootstrap.getStatus();
      expect(status.completed).toHaveLength(2);
      // The cumulative figure is the sum of both transfers.
      expect(status.handoffApplied).toBe(2);
      // Each report must describe only its own transfer.
      expect(status.completed[0]!.handoffApplied).toBe(1);
      expect(status.completed[1]!.handoffApplied).toBe(1);
    } finally {
      for (const p of open) p.unsubscribe();
    }
  });
});
