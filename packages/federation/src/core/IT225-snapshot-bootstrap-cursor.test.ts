/**
 * SnapshotBootstrap — the two survivors a resume cursor can still reach.
 *
 * IT-225. The suite that judged this file was strong about *what* a cursor may
 * say (a negative index is not a position, a cursor at zero is a cursor, another
 * process's cursor needs the caller's promise) and silent about the type of the
 * number. Two holes were left:
 *
 *   - `nextChunk: "2"` — a cursor written by a host that stringified its integer.
 *     The file's `typeof` guard refuses it; without that guard the string travels
 *     into the request frame, where the sender's decoder refuses the *frame*, so
 *     the transfer never starts and the receiver waits for chunks nobody sends.
 *   - `nextChunk: 1e999` — valid JSON text, `Infinity` after `JSON.parse`. With
 *     the "is it a number, is it an integer" pair joined by `&&` the overflow is
 *     accepted and the request names chunk infinity.
 *
 * And one that is not about the cursor's content at all: `persistResume` guards
 * on a configured path. Without the guard, a node that keeps no cursor file tries
 * to write one, fails, and reports the failure on the status page of a transfer
 * that succeeded — an operator reads `ENOENT` beside a completed snapshot.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InProcessTransport } from '../transport/InProcessTransport';
import { HLC } from '../hlc/HLC';
import { AntiEntropy, type DataEntry, type DataProvider } from '../replication/AntiEntropy';
import { SnapshotBootstrap, type BootstrapSource } from './SnapshotBootstrap';

class MapProvider implements DataProvider {
  readonly data = new Map<string, DataEntry>();

  async getRange(start: string, end: string): Promise<DataEntry[]> {
    return [...this.data.values()].filter((entry) => entry.key >= start && entry.key <= end);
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

class MemoryLog implements BootstrapSource {
  private readonly records: Array<{ lsn: number; entry: DataEntry }> = [];

  append(key: string, value: string): number {
    const lsn = this.records.length + 1;
    this.records.push({ lsn, entry: { key, value, hlc: { wallTime: 1, logical: 0, nodeId: 'seed' }, nodeId: 'seed' } });
    return lsn;
  }

  async currentLsn(): Promise<number> {
    return this.records.length;
  }

  async entriesAfter(lsn: number, limit: number): Promise<Array<{ lsn: number; entry: DataEntry }>> {
    return this.records.filter((record) => record.lsn > lsn).slice(0, limit);
  }
}

interface Peer {
  transport: InProcessTransport;
  provider: MapProvider;
  bootstrap: SnapshotBootstrap;
  unsubscribe: () => void;
}

function peer(
  id: string,
  registryKey: string,
  source: BootstrapSource,
  options: { chunkSize?: number; resumeStatePath?: string; resumeAcrossRestarts?: boolean } = {},
): Peer {
  const transport = new InProcessTransport({ nodeId: id, registryKey });
  const provider = new MapProvider();
  const antiEntropy = new AntiEntropy({ nodeId: id, intervalMs: 60_000, merkleDepth: 4 }, provider);
  const bootstrap = new SnapshotBootstrap(transport, new HLC(id), antiEntropy, source, {
    nodeId: id,
    chunkSize: options.chunkSize ?? 1,
    resumeStatePath: options.resumeStatePath,
    resumeAcrossRestarts: options.resumeAcrossRestarts,
  });
  const unsubscribe = transport.onMessage((msg) => {
    void bootstrap.handle(msg).catch(() => undefined);
  });
  return { transport, provider, bootstrap, unsubscribe };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

const open: Peer[] = [];
const keep = (p: Peer): Peer => {
  open.push(p);
  return p;
};

afterEach(() => {
  for (const p of open) p.unsubscribe();
  open.length = 0;
});

describe('SnapshotBootstrap — a cursor whose number is not a position', () => {
  /**
   * A receiver that trusts another process's cursor, so the only thing that can
   * refuse the file below is the shape of the number itself. `resumeAcrossRestarts`
   * is the caller's promise that the store outlives the process; without it the
   * refusal would happen one check earlier and prove nothing about this one.
   */
  async function receiverOverCursor(contents: string): Promise<{ dir: string; receiver: Peer }> {
    const key = `bs-cursor-${Math.random().toString(36).slice(2)}`;
    const dir = mkdtempSync(join(tmpdir(), 'dbstack-bootstrap-'));
    const resumePath = join(dir, 'bootstrap.json');
    writeFileSync(resumePath, contents);

    const source = keep(peer('dc-a', key, new MemoryLog(), { chunkSize: 1 }));
    source.provider.put('k0', 'v0');
    source.provider.put('k1', 'v1');

    const receiver = keep(
      peer('dc-b', key, new MemoryLog(), { chunkSize: 1, resumeStatePath: resumePath, resumeAcrossRestarts: true }),
    );
    return { dir, receiver };
  }

  it('refuses a cursor whose chunk index is written as text', async () => {
    // A host that serialised its integer as `"2"`. Refused, the transfer starts
    // from zero and finishes. Accepted, the string travels into the request frame
    // and the sender refuses the *frame* — so the receiver waits for chunks that
    // nobody will send, and the transfer never completes at all.
    const { dir, receiver } = await receiverOverCursor(
      JSON.stringify({ 'dc-a': { transferId: 'stringly', nextChunk: '2', instanceId: 'other-process' } }),
    );

    const transferId = await receiver.bootstrap.begin('dc-a');
    await waitFor(() => receiver.bootstrap.getStatus().completed.length === 1, 3_000, 'the whole snapshot');

    expect(transferId).not.toBe('stringly');
    expect(receiver.bootstrap.getStatus().chunksReceived).toBe(2);
    expect([...receiver.provider.data.keys()].sort()).toEqual(['k0', 'k1']);

    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a cursor whose chunk index overflowed into infinity', async () => {
    // `1e999` is JSON text that parses to `Infinity`. A finiteness-and-integer
    // pair joined by `&&` accepts it, because "is it a number" is true for an
    // infinity; the request then names chunk infinity, and a sender that slices
    // entries by that index serves nothing for ever.
    const { dir, receiver } = await receiverOverCursor(
      '{"dc-a":{"transferId":"overflow","nextChunk":1e999,"instanceId":"other-process"}}',
    );

    const transferId = await receiver.bootstrap.begin('dc-a');
    await waitFor(() => receiver.bootstrap.getStatus().completed.length === 1, 3_000, 'the whole snapshot');

    expect(transferId).not.toBe('overflow');
    expect(receiver.bootstrap.getStatus().chunksReceived).toBe(2);
    expect(receiver.provider.data.size).toBe(2);

    rmSync(dir, { recursive: true, force: true });
  });
});

describe('SnapshotBootstrap — a node that keeps no cursor', () => {
  it('records no error and writes no file when no path is configured', async () => {
    const key = `bs-nopath-${Math.random().toString(36).slice(2)}`;
    const source = keep(peer('dc-a', key, new MemoryLog(), { chunkSize: 1 }));
    for (let i = 0; i < 3; i += 1) source.provider.put(`k${i}`, `v${i}`);
    // No `resumeStatePath`: this node takes the whole snapshot every time and
    // says so. A `persistResume` that tries anyway fails on an absent path and
    // reports that failure beside a transfer that succeeded — an operator reads
    // `ENOENT` on the status page of the one operation that worked.
    const receiver = keep(peer('dc-b', key, new MemoryLog(), { chunkSize: 1 }));

    await receiver.bootstrap.begin('dc-a');
    await waitFor(() => receiver.bootstrap.getStatus().completed.length === 1, 3_000, 'the whole snapshot');

    const status = receiver.bootstrap.getStatus();
    expect(status.chunksReceived).toBe(3);
    expect(status.completed).toHaveLength(1);
    expect(status.lastError).toBeNull();
  });
});
