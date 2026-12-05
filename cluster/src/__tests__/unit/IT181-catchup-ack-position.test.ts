/**
 * IT-181 lane B, defect 2: catchUp must resume from the last ACKNOWLEDGED
 * position, not from the last delivery.
 *
 * Written contract (src/stream/IWalStreamer.ts): "Catch-up: auto-resume from
 * last acknowledged position" and "Delivery semantics: at-least-once
 * (subscribers ack to advance position)". WalStreamer.catchUp sets the
 * subscription's lastAckedIndex to the end of the WAL after merely delivering
 * events, so a subscriber that has not acked loses the chance to be redelivered.
 *
 * Real state: an in-memory IWalStorage backed by a Map/array, no mocks.
 */

import { describe, it, expect } from 'vitest';
import { WalStreamer } from '../../stream/WalStreamer';
import type { IWalStorage } from '../../interfaces/wal/IWalStorage';
import type { LogEntry, OperationResult, SnapshotMeta } from '../../interfaces/types';
import type { StreamEvent } from '../../stream/IWalStreamer';

class InMemoryWalStorage implements IWalStorage {
  private readonly entries: LogEntry[] = [];
  private snapshot: SnapshotMeta | null = null;

  seed(count: number): void {
    for (let i = 1; i <= count; i += 1) {
      this.entries.push({ index: i, term: 1, command: 'put', data: `v${i}`, timestamp: i });
    }
  }

  async append(entry: Omit<LogEntry, 'index' | 'timestamp'>): Promise<OperationResult<number>> {
    const index = this.entries.length + 1;
    this.entries.push({ ...entry, index, timestamp: index });
    return { success: true, data: index };
  }

  async appendBatch(entries: Omit<LogEntry, 'index' | 'timestamp'>[]): Promise<OperationResult<number[]>> {
    const indexes: number[] = [];
    for (const entry of entries) {
      const result = await this.append(entry);
      indexes.push(result.data!);
    }
    return { success: true, data: indexes };
  }

  async read(index: number): Promise<OperationResult<LogEntry | null>> {
    return { success: true, data: this.entries.find((e) => e.index === index) ?? null };
  }

  async readRange(startIndex: number, endIndex: number): Promise<OperationResult<LogEntry[]>> {
    return { success: true, data: this.entries.filter((e) => e.index >= startIndex && e.index < endIndex) };
  }

  async lastEntry(): Promise<OperationResult<LogEntry | null>> {
    return { success: true, data: this.entries.at(-1) ?? null };
  }

  async length(): Promise<OperationResult<number>> {
    return { success: true, data: this.entries.length };
  }

  async truncate(lastIndex: number): Promise<OperationResult> {
    this.entries.length = lastIndex;
    return { success: true };
  }

  async deleteFrom(start: number): Promise<OperationResult> {
    this.entries.length = Math.max(0, start - 1);
    return { success: true };
  }

  async storeSnapshot(meta: SnapshotMeta): Promise<OperationResult> {
    this.snapshot = { ...meta };
    return { success: true };
  }

  async latestSnapshot(): Promise<OperationResult<SnapshotMeta | null>> {
    return { success: true, data: this.snapshot };
  }

  async close(): Promise<void> {
    this.entries.length = 0;
  }
}

describe('IT-181 catchUp resumes from the last acknowledged position', () => {
  it('redelivers unacknowledged entries on a second catchUp', async () => {
    const wal = new InMemoryWalStorage();
    wal.seed(3);
    const streamer = new WalStreamer();
    await streamer.init(wal);

    const firstDelivery: number[] = [];
    const redelivery: number[] = [];
    await streamer.subscribe('consumer', async (event: StreamEvent) => {
      firstDelivery.push(event.entry.index);
      redelivery.push(event.entry.index);
    });

    expect(await streamer.catchUp('consumer')).toBe(3);
    expect(firstDelivery).toEqual([1, 2, 3]);

    // No ack happened. The contract says catch-up starts from the last
    // acknowledged position, which is still before index 1, so all three
    // entries must be delivered again.
    expect(await streamer.catchUp('consumer')).toBe(3);
    expect(redelivery).toEqual([1, 2, 3, 1, 2, 3]);
  });

  // CONTROL: an explicit ack really does move the resume point forward.
  it('does not redeliver entries the subscriber acknowledged', async () => {
    const wal = new InMemoryWalStorage();
    wal.seed(3);
    const streamer = new WalStreamer();
    await streamer.init(wal);

    const delivered: number[] = [];
    await streamer.subscribe('consumer', async (event: StreamEvent) => {
      delivered.push(event.entry.index);
    });

    expect(await streamer.catchUp('consumer')).toBe(3);
    await streamer.ack({ subscriberId: 'consumer', sequence: 3, entryIndex: 3 });
    expect(await streamer.catchUp('consumer')).toBe(0);
    expect(delivered).toEqual([1, 2, 3]);
  });
});
