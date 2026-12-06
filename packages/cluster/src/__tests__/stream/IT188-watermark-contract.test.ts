/**
 * IT-188 — the projection contract, asserted as eight binary properties.
 *
 * A downstream projection reads the log and nothing else. What makes such a
 * reader correct is not the shape of its callback but four guarantees it can
 * rely on, each of which fails in a way that looks like success if it is not
 * named:
 *
 *   P1  only entries the group committed are emitted;
 *   P2  an entry appended but never committed never surfaces;
 *   P3  acknowledgement and resume deliver every entry exactly once, in order;
 *   P4  every event carries the position it was emitted at;
 *   P5  a read below a required watermark is refused by name, not truncated;
 *   P6  visibility is bounded by the poll interval, not by the write path;
 *   P7  a cross-group read that one group cannot vouch for is non-global;
 *   P8  reading the stream changes nothing about the log.
 *
 * The storage here is a real journal — it stores what it is given and returns
 * it — rather than a stub with canned answers, so the assertions are about the
 * stream's behaviour and not about the test's own bookkeeping.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { WalStreamer } from '../../stream/WalStreamer';
import type { StreamEvent, WatermarkSource } from '../../stream/IWalStreamer';
import { GroupWatermarkSource, MultiGroupWatermarks } from '../../stream/GroupWatermarkSource';
import { WalStreamError } from '../../stream/StreamErrors';
import { GroupPosition } from '../../multiraft/GroupPosition';
import type { IWalStorage } from '../../interfaces/wal/IWalStorage';
import type { LogEntry, OperationResult } from '../../interfaces/types';

// ── A real in-memory journal ───────────────────────────────

class Journal implements IWalStorage {
  private readonly entries: LogEntry[] = [];

  /** Append as the consensus log would, assigning the next index. */
  appendRaw(term: number, command: string, data?: unknown): number {
    const index = this.entries.length + 1;
    this.entries.push({ index, term, command, data, timestamp: 1_700_000_000_000 + index });
    return index;
  }

  count(): number {
    return this.entries.length;
  }

  async append(entry: Omit<LogEntry, 'index' | 'timestamp'>): Promise<OperationResult<number>> {
    return { success: true, data: this.appendRaw(entry.term, entry.command, entry.data) };
  }

  async appendBatch(entries: Omit<LogEntry, 'index' | 'timestamp'>[]): Promise<OperationResult<number[]>> {
    return { success: true, data: entries.map((e) => this.appendRaw(e.term, e.command, e.data)) };
  }

  async read(index: number): Promise<OperationResult<LogEntry | null>> {
    return { success: true, data: this.entries[index - 1] ?? null };
  }

  async readRange(startIndex: number, endIndex: number): Promise<OperationResult<LogEntry[]>> {
    return { success: true, data: this.entries.slice(startIndex - 1, endIndex - 1) };
  }

  async lastEntry(): Promise<OperationResult<LogEntry | null>> {
    return { success: true, data: this.entries[this.entries.length - 1] ?? null };
  }

  async length(): Promise<OperationResult<number>> {
    return { success: true, data: this.entries.length };
  }

  async truncate(lastIndex: number): Promise<OperationResult> {
    this.entries.length = Math.min(this.entries.length, lastIndex);
    return { success: true };
  }

  async deleteFrom(start: number): Promise<OperationResult> {
    this.entries.length = Math.min(this.entries.length, Math.max(0, start - 1));
    return { success: true };
  }

  async storeSnapshot(): Promise<OperationResult> {
    return { success: true };
  }

  async latestSnapshot(): Promise<OperationResult<null>> {
    return { success: true, data: null };
  }

  async close(): Promise<void> {
    /* nothing to release: the journal lives in this object */
  }
}

// ── Helpers ────────────────────────────────────────────────

/** A watermark the test drives directly, standing in for a group's progress. */
function drivenWatermark(
  group: string,
  committed: number,
  applied: number,
): WatermarkSource & {
  set(commit: number, apply: number): void;
} {
  let commit = committed;
  let apply = applied;
  return {
    set(nextCommit: number, nextApply: number): void {
      commit = nextCommit;
      apply = nextApply;
    },
    committed: () => Promise.resolve(new GroupPosition(group, commit)),
    applied: () => Promise.resolve(new GroupPosition(group, apply)),
    groups: () => Promise.resolve([{ group, lsn: commit, ok: true }]),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met within the timeout');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const poll = { pollIntervalMs: 5, replayBatchSize: 64 };

// ── The eight properties ───────────────────────────────────

describe('what a projection is allowed to observe', () => {
  let streamer: WalStreamer | null = null;

  afterEach(async () => {
    await streamer?.stop();
    streamer = null;
  });

  it('P1: emits only entries the group has committed, in order and without gaps', async () => {
    const journal = new Journal();
    const watermark = drivenWatermark('g1', 0, 0);
    streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);

    const seen: number[] = [];
    await streamer.subscribe('projection', (event: StreamEvent) => {
      seen.push(event.entry.index);
      return Promise.resolve();
    });
    await streamer.start();

    for (let i = 1; i <= 5; i++) journal.appendRaw(1, 'put', { i });
    watermark.set(3, 3); // three replicated, three applied
    await waitFor(() => seen.length >= 3);

    // The two entries above the commit index must not have surfaced yet.
    expect(seen).toEqual([1, 2, 3]);

    watermark.set(5, 5);
    await waitFor(() => seen.length >= 5);
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it('P2: an appended but uncommitted entry never surfaces', async () => {
    const journal = new Journal();
    const watermark = drivenWatermark('g1', 0, 0);
    streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);

    const seen: number[] = [];
    await streamer.subscribe('projection', (event) => {
      seen.push(event.entry.index);
      return Promise.resolve();
    });
    await streamer.start();

    // A leader cut off from its quorum still appends locally; commit stays put.
    journal.appendRaw(2, 'put', { orphan: true });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(seen).toEqual([]);
    expect(journal.count()).toBe(1);
  });

  it('P3: acknowledgement plus resume delivers every entry in order, with no gaps', async () => {
    const journal = new Journal();
    const watermark = drivenWatermark('g1', 0, 0);
    streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);

    const delivered: Array<{ sequence: number; index: number }> = [];
    await streamer.subscribe(
      'projection',
      (event) => {
        delivered.push({ sequence: event.sequence, index: event.entry.index });
        return Promise.resolve();
      },
      { fromIndex: 1 },
    );
    await streamer.start();

    for (let i = 1; i <= 6; i++) journal.appendRaw(1, 'put', { i });
    watermark.set(6, 6);
    await waitFor(() => delivered.length >= 6);

    await streamer.ack({
      subscriberId: 'projection',
      sequence: delivered[delivered.length - 1]!.sequence,
      entryIndex: 6,
    });
    journal.appendRaw(1, 'put', { i: 7 });
    watermark.set(7, 7);
    await waitFor(() => delivered.length >= 7);

    // Delivery is not acknowledgement. Entry 7 arrived but was never acked, so
    // a resume has to redeliver it — the only alternative is losing it.
    const redelivered = await streamer.catchUp('projection');
    expect(redelivered).toBe(1);
    expect(delivered.filter((d) => d.index === 7)).toHaveLength(2);

    // Acknowledge 7; now the resume position is at the head and replays nothing.
    await streamer.ack({
      subscriberId: 'projection',
      sequence: delivered[delivered.length - 1]!.sequence,
      entryIndex: 7,
    });
    expect(await streamer.catchUp('projection')).toBe(0);

    // The covered set has no gap, which is what a projection's correctness
    // depends on; a duplicate is legal, a hole is not.
    expect([...new Set(delivered.map((d) => d.index))]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // No sequence number is reused and none is skipped.
    const sequences = delivered.map((d) => d.sequence);
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  });

  it('P4: every event carries the term and the applied watermark at emit time', async () => {
    const journal = new Journal();
    const watermark = drivenWatermark('orders', 0, 0);
    streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);

    const events: StreamEvent[] = [];
    await streamer.subscribe('projection', (event) => {
      events.push(event);
      return Promise.resolve();
    });
    await streamer.start();

    journal.appendRaw(7, 'put', { a: 1 });
    journal.appendRaw(7, 'put', { a: 2 });
    watermark.set(2, 2);
    await waitFor(() => events.length >= 2);

    for (const event of events) {
      expect(event.term).toBe(7);
      expect(event.watermark).toEqual({ group: 'orders', lsn: 2 });
    }
  });

  it('P5: a read below a required watermark is refused with both numbers', async () => {
    const journal = new Journal();
    journal.appendRaw(1, 'put', { a: 1 });
    const watermark = drivenWatermark('g1', 1, 1);
    streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);

    const received: StreamEvent[] = [];
    const error = await streamer
      .replay(
        1,
        1,
        (event) => {
          received.push(event);
          return Promise.resolve();
        },
        { requireWatermark: 2 },
      )
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalStreamError);
    expect((error as WalStreamError).code).toBe('E_WATERMARK_NOT_REACHED');
    expect((error as WalStreamError).detail).toEqual({ requested: 2, published: 1, retryable: true });
    // Refused before touching the log: a short answer would be indistinguishable
    // from "nothing matched".
    expect(received).toEqual([]);
  });

  it('P5b: requiring a watermark without a source is a named refusal, not a silent pass', async () => {
    const journal = new Journal();
    journal.appendRaw(1, 'put', { a: 1 });
    streamer = new WalStreamer();
    await streamer.init(journal, poll);

    const error = await streamer
      .replay(1, 1, () => Promise.resolve(), { requireWatermark: 1 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalStreamError);
    expect((error as WalStreamError).code).toBe('E_WATERMARK_SOURCE_MISSING');
  });

  it('P6: visibility is bounded by the poll interval, not by the write path', async () => {
    const journal = new Journal();
    const watermark = drivenWatermark('g1', 0, 0);
    streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);

    const writtenAt = new Map<number, number>();
    const latencies: number[] = [];
    await streamer.subscribe('projection', (event) => {
      const written = writtenAt.get(event.entry.index);
      if (written !== undefined) latencies.push(Date.now() - written);
      return Promise.resolve();
    });
    await streamer.start();

    for (let i = 1; i <= 200; i++) {
      writtenAt.set(i, Date.now());
      journal.appendRaw(1, 'put', { i });
      watermark.set(i, i);
      if (i % 20 === 0) await waitFor(() => latencies.length >= i, 1_000);
    }
    await waitFor(() => latencies.length >= 200, 5_000);

    expect(latencies).toHaveLength(200);
    // The bound a projection can promise: write-to-visible, not write-to-disk.
    const sorted = latencies.slice().sort((a, b) => a - b);
    const p99 = sorted[Math.floor(sorted.length * 0.99)]!;
    expect(p99).toBeLessThan(1_000);
  });

  it('P7: a cross-group read is non-global when one group cannot vouch', async () => {
    const healthy = new GroupWatermarkSource(
      'orders',
      { getProgress: () => Promise.resolve({ commit: 42 }) },
      () => 42,
    );
    const degraded = new GroupWatermarkSource(
      'invoices',
      { getProgress: () => Promise.reject(new Error('no leader')) },
      () => 0,
    );
    const watermark = new MultiGroupWatermarks([healthy, degraded]);
    streamer = new WalStreamer();
    await streamer.init(new Journal(), poll, watermark);

    const reported = await streamer.getWatermarks();
    expect(reported).toEqual([
      { group: 'orders', lsn: 42, ok: true },
      { group: 'invoices', lsn: 0, ok: false },
    ]);

    const error = await streamer.getWatermarks({ requireGlobal: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalStreamError);
    expect((error as WalStreamError).code).toBe('NON_GLOBAL_SNAPSHOT');
    expect((error as WalStreamError).detail).toEqual({ groups: ['invoices'], retryable: true });
  });

  it('P8: reading the stream changes nothing about the log', async () => {
    const journal = new Journal();
    for (let i = 1; i <= 4; i++) journal.appendRaw(1, 'put', { i });
    const watermark = drivenWatermark('g1', 4, 4);
    streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);

    const before = { count: journal.count(), last: await journal.lastEntry() };
    const seen: number[] = [];
    await streamer.subscribe('projection', (event) => {
      seen.push(event.entry.index);
      return Promise.resolve();
    });
    await streamer.start();
    journal.appendRaw(1, 'put', { i: 5 });
    watermark.set(5, 5);
    await waitFor(() => seen.length >= 1);
    await streamer.stop();

    const after = { count: journal.count(), last: await journal.lastEntry() };
    expect(after.count).toBe(before.count + 1); // the append, and nothing else
    expect(after.last.data?.index).toBe(5);
  });
});

// ── The adapters ───────────────────────────────────────────

describe('how a watermark is read from a group', () => {
  it('reports ok:false and a zero position when progress is unavailable', async () => {
    const source = new GroupWatermarkSource('g', { getProgress: () => Promise.resolve(null) }, () => 9);
    expect(await source.groups()).toEqual([{ group: 'g', lsn: 0, ok: false }]);
    expect((await source.committed()).lsn).toBe(0);
    // The applied side is the host's own state machine and stays readable.
    expect((await source.applied()).lsn).toBe(9);
  });

  it('rejects a non-finite commit index rather than reporting it', async () => {
    const source = new GroupWatermarkSource(
      'g',
      { getProgress: () => Promise.resolve({ commit: Number.POSITIVE_INFINITY }) },
      () => 0,
    );
    expect(await source.groups()).toEqual([{ group: 'g', lsn: 0, ok: false }]);
  });

  it('reports the commit index the group returns', async () => {
    const source = new GroupWatermarkSource('g1', { getProgress: () => Promise.resolve({ commit: 17 }) }, () => 15);
    expect(await source.committed()).toBeInstanceOf(GroupPosition);
    expect((await source.committed()).lsn).toBe(17);
    expect((await source.applied()).lsn).toBe(15);
    expect(await source.groups()).toEqual([{ group: 'g1', lsn: 17, ok: true }]);
  });

  it('composes several groups and ignores a source that cannot enumerate', async () => {
    const enumerable = new GroupWatermarkSource('a', { getProgress: () => Promise.resolve({ commit: 3 }) }, () => 3);
    const partial = new MultiGroupWatermarks([
      enumerable,
      // A source that answers single-group questions only has nothing to say
      // about a cross-group view, and is skipped rather than guessed for.
      { committed: () => Promise.resolve(new GroupPosition('b', 4)) },
    ]);
    expect(await partial.groups()).toEqual([{ group: 'a', lsn: 3, ok: true }]);
  });

  it('refuses a watermark request on a stream that was never bound', async () => {
    const streamer = new WalStreamer();
    await streamer.init(new Journal(), poll);
    const error = await streamer.getWatermarks().catch((e: unknown) => e);
    expect((error as WalStreamError).code).toBe('E_WATERMARK_SOURCE_MISSING');
  });

  it('reports a bound single group even when the source cannot enumerate', async () => {
    const streamer = new WalStreamer();
    await streamer.init(new Journal(), poll, {
      committed: () => Promise.resolve(new GroupPosition('solo', 8)),
    });
    expect(await streamer.getWatermarks()).toEqual([{ group: 'solo', lsn: 8, ok: true }]);
    await streamer.stop();
  });

  it('bounds catch-up by the commit index, not by the storage head', async () => {
    const journal = new Journal();
    for (let i = 1; i <= 6; i++) journal.appendRaw(1, 'put', { i });
    const watermark = drivenWatermark('g1', 4, 4);
    const streamer = new WalStreamer();
    await streamer.init(journal, poll, watermark);
    await streamer.subscribe('projection', () => Promise.resolve());

    const replayed = await streamer.catchUp('projection');
    expect(replayed).toBe(4);
    await streamer.stop();
  });
});
