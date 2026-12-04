/**
 * IT-166 — IWalStreamer.stop() must close every subscription.
 *
 * Contract (src/stream/IWalStreamer.ts): "Stop streaming and close all
 * subscriptions." A closed subscription is observable through the public
 * StreamSubscription.active flag returned by getSubscriptions(). The current
 * stop() only drains the buffers and stops polling, leaving every subscription
 * marked active — a stopped stream still advertises live subscriptions.
 *
 * This uses the real WalStreamer and a real in-memory WAL storage; no mocks.
 */

import { describe, expect, it } from 'vitest';
import { WalStreamer } from '../../stream/WalStreamer';
import type { IWalStorage } from '../../interfaces/wal/IWalStorage';
import type { LogEntry, OperationResult, SnapshotMeta } from '../../interfaces/types';

/** Minimal real in-memory WAL storage: keeps entries in an array, answers every read. */
class ArrayWalStorage implements IWalStorage {
  private readonly entries: LogEntry[] = [];

  seed(entries: LogEntry[]): void {
    this.entries.push(...entries);
  }

  async append(entry: Omit<LogEntry, 'index' | 'timestamp'>): Promise<OperationResult<number>> {
    const idx = this.entries.length + 1;
    this.entries.push({ ...entry, index: idx, timestamp: Date.now() } as LogEntry);
    return { success: true, data: idx };
  }

  async appendBatch(entries: Omit<LogEntry, 'index' | 'timestamp'>[]): Promise<OperationResult<number[]>> {
    const indices: number[] = [];
    for (const e of entries) indices.push((await this.append(e)).data!);
    return { success: true, data: indices };
  }

  async read(index: number): Promise<OperationResult<LogEntry | null>> {
    return { success: true, data: this.entries[index - 1] ?? null };
  }

  async readRange(startIndex: number, endIndex: number): Promise<OperationResult<LogEntry[]>> {
    return { success: true, data: this.entries.slice(startIndex - 1, endIndex - 1) };
  }

  async lastEntry(): Promise<OperationResult<LogEntry | null>> {
    return { success: true, data: this.entries.length ? this.entries[this.entries.length - 1]! : null };
  }

  async length(): Promise<OperationResult<number>> {
    return { success: true, data: this.entries.length };
  }

  async truncate(_lastIndex: number): Promise<OperationResult> {
    return { success: true };
  }

  async deleteFrom(_start: number): Promise<OperationResult> {
    return { success: true };
  }

  async storeSnapshot(_meta: SnapshotMeta): Promise<OperationResult> {
    return { success: true };
  }

  async latestSnapshot(): Promise<OperationResult<SnapshotMeta | null>> {
    return { success: true, data: null };
  }

  async close(): Promise<void> {
    /* nothing to release */
  }
}

function logEntry(index: number): LogEntry {
  return {
    index,
    term: 1,
    command: 'set',
    data: Buffer.from(`k${index}=v${index}`),
    timestamp: Date.now(),
  } as LogEntry;
}

describe('IT-166: stop() closes every subscription', () => {
  it('marks all subscriptions inactive after stop()', async () => {
    const storage = new ArrayWalStorage();
    storage.seed([logEntry(1), logEntry(2), logEntry(3)]);
    const streamer = new WalStreamer();
    await streamer.init(storage, { pollIntervalMs: 10_000 });

    await streamer.subscribe('s1', async () => {});
    await streamer.subscribe('s2', async () => {});
    await streamer.start();

    expect((await streamer.getSubscriptions()).map((s) => s.active)).toEqual([true, true]);

    await streamer.stop();

    // Contract: a stopped stream has no live subscriptions.
    expect((await streamer.getSubscriptions()).map((s) => s.active)).toEqual([false, false]);
  });

  it('a subscription created before start is closed by stop() as well', async () => {
    const storage = new ArrayWalStorage();
    const streamer = new WalStreamer();
    await streamer.init(storage);

    const sub = await streamer.subscribe('solo', async () => {});
    expect(sub.active).toBe(true);

    await streamer.stop();

    const after = await streamer.getSubscriptions();
    expect(after).toHaveLength(1);
    expect(after[0]!.active).toBe(false);
  });
});
