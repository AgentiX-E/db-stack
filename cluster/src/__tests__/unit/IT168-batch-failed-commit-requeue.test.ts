/**
 * IT-168 — a failed batch commit must not report success or drop its entries.
 *
 * `RaftGroupManager.batchAndWait` promises the caller blocks until the batch
 * is committed through Raft with "guaranteed strong consistency". Before the
 * fix, `flushBatchForShard` spliced the entries out of the buffer, swallowed a
 * `proposeBatch` rejection, then resolved every waiter — so the caller was told
 * the write had committed while the entries were gone. This suite drives the
 * real batching code with an in-memory batch sink that can refuse a commit,
 * proving the entries are re-queued, the waiter stays pending, and a later
 * successful flush commits the same entries and releases the waiter.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { RaftGroupManager } from '../../consensus/core/RaftGroupManager';

/**
 * A real RaftGroupManager whose batch transport is an in-memory sink. The
 * batching logic under test (buffer, waiters, timer, re-queue) is the inherited
 * production implementation; only the I/O seam records batches and decides
 * whether a commit is accepted. No spy and no module replacement is involved.
 */
class BatchSinkManager extends RaftGroupManager {
  readonly committed: any[][] = [];
  private readonly outcomes: boolean[] = [];

  /** Queue the outcome of the next proposeBatch call: false refuses the commit. */
  refuseNext(accepted: boolean): void {
    this.outcomes.push(accepted);
  }

  override async proposeBatch(_shardId: number, entries: any[]): Promise<void> {
    const accepted = this.outcomes.shift() ?? true;
    if (!accepted) {
      throw new Error('batch commit refused by sink');
    }
    this.committed.push(entries);
  }

  /** Expose the private flush so a test can drive a deterministic commit cycle. */
  async flush(shardId: number): Promise<void> {
    await (this as any).flushBatchForShard(shardId);
  }

  /** Buffered entries for a shard, read for assertions. */
  buffered(shardId: number): any[] {
    return (this as any)._batchBuffers.get(shardId) ?? [];
  }

  /** Clear the safety-net timer so a test never leaves work scheduled. */
  disarmTimer(): void {
    const timer = (this as any)._batchTimer;
    if (timer) clearTimeout(timer);
    (this as any)._batchTimer = null;
  }
}

function newManager(): BatchSinkManager {
  return new BatchSinkManager({ append: () => undefined });
}

function batch(sql: string): any {
  return { _batchable: true, data: { sql } };
}

function isPending(promise: Promise<void>): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => false,
      () => false,
    ),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(true))),
  ]);
}

describe('IT-168 batchAndWait failed commit', () => {
  let manager: BatchSinkManager | undefined;

  afterEach(() => {
    manager?.disarmTimer();
    manager = undefined;
  });

  it('keeps the waiter pending and re-queues the entries when a commit is refused', async () => {
    manager = newManager();
    manager.refuseNext(false);

    const pending = manager.propose(1, batch('write-1'));
    await manager.flush(1);

    expect(manager.committed).toHaveLength(0);
    expect(manager.buffered(1).map((e) => e.data.sql)).toEqual(['write-1']);
    expect(await isPending(pending)).toBe(true);
  });

  it('re-commits the re-queued entries and releases the waiter on a later successful flush', async () => {
    manager = newManager();
    manager.refuseNext(false);

    const pending = manager.propose(1, batch('write-2'));
    await manager.flush(1);
    expect(await isPending(pending)).toBe(true);

    manager.refuseNext(true);
    await manager.flush(1);

    expect(manager.committed).toHaveLength(1);
    expect(manager.committed[0]!.map((e) => e.data.sql)).toEqual(['write-2']);
    expect(manager.buffered(1)).toHaveLength(0);
    await expect(pending).resolves.toBeUndefined();
  });

  it('preserves ordering of all entries when a batch with several writes is refused', async () => {
    manager = newManager();
    manager.refuseNext(false);

    const pending: Array<Promise<void>> = [];
    for (const sql of ['a', 'b', 'c']) {
      pending.push(manager.propose(1, batch(sql)));
    }
    await manager.flush(1);

    expect(manager.buffered(1).map((e) => e.data.sql)).toEqual(['a', 'b', 'c']);
    for (const p of pending) expect(await isPending(p)).toBe(true);

    manager.refuseNext(true);
    await manager.flush(1);
    expect(manager.committed[0]!.map((e) => e.data.sql)).toEqual(['a', 'b', 'c']);
    for (const p of pending) await expect(p).resolves.toBeUndefined();
  });
});
