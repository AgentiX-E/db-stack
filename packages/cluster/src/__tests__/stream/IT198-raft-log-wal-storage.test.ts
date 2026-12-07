/**
 * The log this node already has, as the read-only view a stream needs.
 *
 * `WalStreamer` speaks `IWalStorage`, an interface with eleven methods of which a
 * reader calls three. Before this view the only implementations were the ones in the
 * streamer's own tests, so a host that wanted CDC had to write a WAL reader against
 * an interface whose write half it must never touch. These cases are about the two
 * halves staying apart: the reads behave like a log, and every write refuses by name
 * rather than quietly doing something to a log consensus owns.
 *
 * The last case runs the view against a real group over a real socket, which is the
 * only way to know the binding is wired to something that exists rather than to a
 * shape that type-checks.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import { RaftGroupManager } from '../../consensus/core/RaftGroupManager.js';
import { NodeTransport } from '../../consensus/transport/NodeTransport.js';
import { EngineBackedReplica } from '../../engines/EngineBackedReplica.js';
import { MemoryStorageEngine } from '../../engines/MemoryStorageEngine.js';
import { generateClusterCerts } from '../../testing/test-certs.js';
import { cleanupTempDir, createTempDir, getFreePorts } from '../../testing/test-utils.js';
import type { ApplyEntry } from '../../interfaces/IShardReplica.js';
import {
  adapterLogSource,
  RaftLogWalStorage,
  type RaftLogSource,
  type RaftLogSourceEntry,
} from '../../stream/RaftLogWalStorage.js';

const running: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.();
  }
});

/** A source whose log is an array, so every boundary is a value the case chose. */
function arraySource(entries: readonly RaftLogSourceEntry[]): RaftLogSource & { reads: number } {
  const state = {
    reads: 0,
    async readEntries(fromIndex: number, limit: number): Promise<readonly RaftLogSourceEntry[]> {
      state.reads += 1;
      return entries.filter((entry) => entry.index >= fromIndex).slice(0, limit);
    },
    async readBounds() {
      if (entries.length === 0) return null;
      return { firstIndex: entries[0]!.index, lastIndex: entries[entries.length - 1]!.index };
    },
    async readSnapshotMeta() {
      return null;
    },
  };
  return state;
}

function entryAt(index: number, term = 1): RaftLogSourceEntry {
  return { index, term, command: 'put', data: JSON.stringify({ index }) };
}

describe('the read-only view of a Raft log', () => {
  it('reads a range in order, and answers an empty range without asking the log', async () => {
    const source = arraySource([entryAt(4), entryAt(5), entryAt(6)]);
    const wal = new RaftLogWalStorage(source, 'g1');

    const range = await wal.readRange(4, 7);
    expect(range.success).toBe(true);
    expect(range.data!.map((entry) => entry.index)).toEqual([4, 5, 6]);

    const before = source.reads;
    const empty = await wal.readRange(5, 5);
    expect(empty).toEqual({ success: true, data: [] });
    // A half-open range with no width is empty by definition; reading the log to
    // discover that is a request per poll that can never have an answer.
    expect(source.reads).toBe(before);
  });

  it('reports an empty log as null rather than as index zero', async () => {
    const wal = new RaftLogWalStorage(arraySource([]), 'g1');

    expect(await wal.lastEntry()).toEqual({ success: true, data: null });
    expect(await wal.length()).toEqual({ success: true, data: 0 });
    expect(await wal.read(1)).toEqual({ success: true, data: null });
  });

  it('answers null when the log moved between the bounds and the entry read', async () => {
    // Compaction can take the head away between the two reads this view makes. The
    // honest answer is "no last entry", not a throw and not a fabricated one: a
    // stream polling the head must be able to see an empty log without treating it
    // as a failure.
    let reads = 0;
    const wal = new RaftLogWalStorage({
      readEntries: async () => {
        reads += 1;
        return [];
      },
      readBounds: async () => ({ firstIndex: 5, lastIndex: 5 }),
      readSnapshotMeta: async () => null,
    });

    expect(await wal.lastEntry()).toEqual({ success: true, data: null });
    expect(reads).toBe(1);
  });

  it('counts what is retained, not where the log ends', async () => {
    // A log compacted to 40 001 holds one entry. A stream that sized its batch from
    // the last index would ask for 40 001 entries and receive one.
    const wal = new RaftLogWalStorage(arraySource([entryAt(40_001)]), 'g1');

    expect(await wal.length()).toEqual({ success: true, data: 1 });
    expect((await wal.lastEntry()).data!.index).toBe(40_001);
  });

  it('refuses every write, so a reader cannot become a second writer', async () => {
    const wal = new RaftLogWalStorage(arraySource([]), 'g1');
    const attempts = [wal.append(), wal.appendBatch(), wal.truncate(), wal.deleteFrom(), wal.storeSnapshot()];

    for (const attempt of attempts) {
      const result = await attempt;
      expect(result.success).toBe(false);
      expect(result.error).toContain('read-only');
    }
  });

  it('rejects a position that is not one, instead of reading around it', async () => {
    const wal = new RaftLogWalStorage(arraySource([entryAt(1)]), 'g1');

    expect((await wal.read(0)).success).toBe(false);
    expect((await wal.read(-1)).success).toBe(false);
    expect((await wal.read(1.5)).success).toBe(false);
    expect((await wal.readRange(0, 3)).success).toBe(false);
    expect((await wal.readRange(1, 2.5)).success).toBe(false);
  });

  it('closes nothing on close, because the log belongs to the node', async () => {
    const source = arraySource([entryAt(1)]);
    const wal = new RaftLogWalStorage(source);
    await wal.close();

    // Still readable after the "close": a stopped relay must not take the node's
    // log with it.
    expect(await wal.length()).toEqual({ success: true, data: 1 });
  });

  it('carries the bytes through unchanged and reports an unrecorded time as zero', async () => {
    const payload = Buffer.from('a value no decoder in this layer knows');
    const wal = new RaftLogWalStorage(arraySource([{ index: 7, term: 2, command: 'put', data: payload }]), 'g1');

    const entry = (await wal.read(7)).data!;
    expect(entry.data).toBe(payload);
    // Reading is not an event: a timestamp taken here would differ on every poll.
    expect(entry.timestamp).toBe(0);
    expect((await wal.read(7)).data!.timestamp).toBe(0);
  });

  it('stamps the group onto snapshot metadata and answers null when there is none', async () => {
    const wal = new RaftLogWalStorage(
      {
        readEntries: async () => [],
        readBounds: async () => null,
        readSnapshotMeta: async () => ({ lastIncludedIndex: 12, lastIncludedTerm: 3 }),
      },
      'shard-9',
    );

    expect(await wal.latestSnapshot()).toEqual({
      success: true,
      data: { lastIncludedIndex: 12, lastIncludedTerm: 3, groupId: 'shard-9' },
    });
    expect(await new RaftLogWalStorage(arraySource([])).latestSnapshot()).toEqual({ success: true, data: null });
  });
});

describe('the view over a live group', () => {
  it('reads the entries a running node committed, in order, through a real socket', async () => {
    NodeTransport.clearAllShared();
    const certs = generateClusterCerts(1);
    const ports = await getFreePorts(1);
    const dataDir = createTempDir('wal-view');
    const transport = new NodeTransport({
      node: { id: 1, host: '127.0.0.1', port: ports[0]! },
      peers: [],
      tls: certs.nodes[0]!,
    });
    await transport.start();
    running.push(() => transport.stop());

    const outbox = {
      append: async () => undefined,
      appendBatch: async () => undefined,
      write: async () => undefined,
      getLastWrittenIndex: async () => 0,
    };
    const manager = new RaftGroupManager(outbox, 50);
    manager.setSharedTransport(transport);
    manager.registerShardWithReplica(
      1,
      new EngineBackedReplica({ shardId: 1, engine: new MemoryStorageEngine() }),
      [{ nodeId: 'node-1', raftIndex: 1 }],
      1,
      { storagePath: join(dataDir, 'shard-1.db'), useInMemoryStorage: false },
    );
    await manager.start();
    running.push(async () => {
      await manager.stop().catch(() => undefined);
      cleanupTempDir(dataDir);
    });
    await manager.waitForRaftLeaders(30_000);

    const group = manager.getGroup(1)!;
    const written: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const at = await group.proposeAt({
        command: 'put',
        data: JSON.stringify({ op: 'put', key: `k${i}`, value: 'v' }),
      } as never);
      written.push(at.index);
    }

    const wal = new RaftLogWalStorage(adapterLogSource(group.getRaftAdapter()), 'shard-1');
    const bounds = await wal.length();
    expect(bounds.success).toBe(true);
    expect(bounds.data!).toBeGreaterThanOrEqual(5);

    const last = (await wal.lastEntry()).data!;
    expect(last.index).toBeGreaterThanOrEqual(written[written.length - 1]!);

    const range = await wal.readRange(written[0]!, written[written.length - 1]! + 1);
    expect(range.success).toBe(true);
    // Every position the caller was told its write landed at is readable, in order.
    // That is the whole claim a stream makes: the acknowledgement was a promise, and
    // this is the entry that keeps it.
    expect(range.data!.map((entry) => entry.index)).toEqual(written);
    // And each entry carries the payload the write carried.
    for (const [offset, payload] of range.data!.entries()) {
      expect(String(payload.data)).toContain(`k${offset}`);
    }

    const entries: ApplyEntry[] = range.data!.map((entry) => ({
      index: entry.index,
      term: entry.term,
      command: entry.command,
      data: entry.data as string,
    }));
    expect(entries).toHaveLength(5);
  }, 120_000);
});

describe('the binding to an adapter', () => {
  it('answers "no log" as null rather than as a range of zeroes', async () => {
    const empty = adapterLogSource({
      getLogBounds: async () => null,
      getLogEntries: async () => [],
      refreshSnapshotMeta: async () => null,
    });
    expect(await empty.readBounds()).toBeNull();

    const live = adapterLogSource({
      getLogBounds: async () => ({ firstIndex: 9, lastIndex: 12, lastTerm: 4 }),
      getLogEntries: async () => [],
      refreshSnapshotMeta: async () => null,
    });
    // Narrowed to the two fields a source promises: `lastTerm` is raft's business,
    // and a view that passed it on would invite a caller to make a raft decision.
    expect(await live.readBounds()).toEqual({ firstIndex: 9, lastIndex: 12 });
  });

  it('re-reads the snapshot boundary on every call instead of caching the first', async () => {
    let calls = 0;
    const source = adapterLogSource({
      getLogBounds: async () => ({ firstIndex: 1, lastIndex: 20, lastTerm: 1 }),
      getLogEntries: async () => [],
      refreshSnapshotMeta: async () => {
        calls += 1;
        return calls === 1
          ? { lastIncludedIndex: 5, lastIncludedTerm: 1, observedAt: 1 }
          : { lastIncludedIndex: 14, lastIncludedTerm: 2, observedAt: 2 };
      },
    });

    const wal = new RaftLogWalStorage(source, 'shard-1');
    expect(await wal.latestSnapshot()).toEqual({
      success: true,
      data: { lastIncludedIndex: 5, lastIncludedTerm: 1, groupId: 'shard-1' },
    });
    // The boundary moved between the two calls; a cached one would still say 5 and
    // a stream would ask for entries that compaction has already taken away.
    expect(await wal.latestSnapshot()).toEqual({
      success: true,
      data: { lastIncludedIndex: 14, lastIncludedTerm: 2, groupId: 'shard-1' },
    });
    expect(calls).toBe(2);
  });

  it('forwards the requested width to the adapter, and answers null when it has no snapshot', async () => {
    const widths: number[] = [];
    const source = adapterLogSource({
      getLogBounds: async () => ({ firstIndex: 3, lastIndex: 9, lastTerm: 1 }),
      getLogEntries: async (fromIndex, limit) => {
        widths.push(limit ?? 0);
        return fromIndex === 3 ? [{ index: 3, term: 1, command: 'put', data: 'x' }] : [];
      },
      refreshSnapshotMeta: async () => null,
    });

    const wal = new RaftLogWalStorage(source, 'shard-1');
    expect((await wal.readRange(3, 9)).data!.map((entry) => entry.index)).toEqual([3]);
    // The read asked for six entries because the caller asked for six positions;
    // a binding that ignored `limit` would pull the whole log per poll.
    expect(widths).toContain(6);
    expect(await wal.latestSnapshot()).toEqual({ success: true, data: null });
  });
});
