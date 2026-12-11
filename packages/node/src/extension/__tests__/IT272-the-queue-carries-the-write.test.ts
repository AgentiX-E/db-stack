/**
 * IT-272 — the queue carried a reading of the cell, not the write that was made.
 *
 * A `set` returns the store, so the backend call is queued and runs later. The closure it
 * queued read the cell at flush time and took its stamp from the write. Those are two
 * different moments, and while they agree in every case where nothing else touches the key,
 * one shape separates them: a write queued in this process, then superseded by a peer's row
 * before the flush.
 *
 * The row that reached the volume in that shape carried the *new* value under the *old*
 * stamp — a pair no store ever held. It is not a cosmetic mislabel:
 *
 *   - a reader that never saw the winning stamp accepts the wrong one, and its next honest
 *     write is stamped above a value that lost, so the write is discarded at every site
 *     that holds the winner;
 *   - the same closure turns a queued `set` into a tombstone when a peer's delete applied
 *     first, publishing a deletion at a stamp whose sender never asked for one.
 *
 * The fix is one method rather than six closures: `#enqueuePut` builds the row when the
 * write is made, so the stamp and the value travel together — which is what a stamp
 * means. These cases are the ones that can tell the two arrangements apart.
 */

import { describe, expect, it } from 'vitest';

import type { IStoreBackend, StoreRow } from '../shared-store.js';
import { MirroredStore, SharedStore, rowStamp, stampClock } from '../shared-store.js';

/** A backend that remembers every write in order, and the volume as it stood after each. */
class RecordingBackend implements IStoreBackend {
  readonly rows = new Map<string, unknown>();
  readonly puts: { key: string; value: unknown }[] = [];
  /** The whole volume after each write: a peer that read between two writes saw one of these. */
  readonly history: Array<Map<string, unknown>> = [];

  async load(): Promise<Readonly<Record<string, unknown>>> {
    return Object.fromEntries(this.rows);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.puts.push({ key, value });
    this.rows.set(key, value);
    this.history.push(new Map(this.rows));
  }

  async remove(key: string): Promise<void> {
    this.rows.delete(key);
    this.history.push(new Map(this.rows));
  }
}

/** A backend holding exactly the given rows, as a peer would find a volume it reads late. */
class SeededBackend extends RecordingBackend {
  constructor(rows: ReadonlyMap<string, unknown>) {
    super();
    for (const [key, value] of rows) this.rows.set(key, value);
  }
}

const localStore = (): SharedStore => new SharedStore(Symbol.for(`IT272.${Math.random().toString(36).slice(2)}`));

/** A store whose clock is frozen at `wall`, so a stamp in an assertion is arithmetic. */
const storeAt = (backend: IStoreBackend, writer: string, wall: number): MirroredStore =>
  new MirroredStore(localStore(), backend, { writer, clock: stampClock(writer, () => wall) });

const peerRow = (key: string, value: unknown, wall: bigint, logical = 0, by = 'dc-b'): StoreRow => ({
  key,
  value,
  stamp: rowStamp(wall, logical, by),
  deleted: false,
});

const peerTombstone = (key: string, wall: bigint, logical = 0, by = 'dc-b'): StoreRow => ({
  key,
  value: undefined,
  stamp: rowStamp(wall, logical, by),
  deleted: true,
});

describe('AC 7.1 — a write superseded before it was flushed', () => {
  it('publishes the adopted row under the peer’s stamp, not under its own older one', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    // Written here, not yet flushed: the queue holds the write, the cell holds the value.
    store.set('row:pool', 'a-wrote');

    store.adopt([peerRow('row:pool', 'b-wrote', 2_000n)]);
    await store.flush();

    expect(backend.rows.get('row:pool')).toEqual({
      '$novadb.row': 1,
      wall: '2000',
      logical: 0,
      by: 'dc-b',
      value: 'b-wrote',
    });
  });

  it('does not publish a value it did not write, which is what a re-reading queue does', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 'a-wrote');

    store.adopt([peerRow('row:pool', 'b-wrote', 2_000n)]);
    await store.flush();

    // The row the superseded write publishes is the row it wrote — `a-wrote` at 1000 — or
    // nothing at all. What is not allowed is `b-wrote` at 1000: a value the peer wrote,
    // under a stamp the peer never used, which is the pair a reader cannot recover from.
    const published = backend.puts.map((put) => put.value as Record<string, unknown>);
    expect(published.every((row) => row['wall'] !== '1000' || row['value'] === 'a-wrote')).toBe(true);
    // And the last word on the volume is the winner's, so the loser does not outlive it.
    expect(backend.rows.get('row:pool')).toMatchObject({ wall: '2000', by: 'dc-b' });
  });

  it('stays a value when a peer’s tombstone applied first, instead of becoming a delete', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 'a-wrote');

    store.adopt([peerTombstone('row:pool', 2_000n)]);
    await store.flush();

    // The peer deleted the key at 2000. A queue that read the cell at flush time would find
    // it empty and write `deleted: true` at 1000 — a deletion from a writer that never
    // asked for one — under the winner's tombstone, where it would be invisible until the
    // winner's row was pruned.
    expect(store.has('row:pool')).toBe(false);
    expect(backend.rows.get('row:pool')).toEqual({
      '$novadb.row': 1,
      wall: '2000',
      logical: 0,
      by: 'dc-b',
      deleted: true,
    });
    expect(
      backend.puts.some((put) => (put.value as Record<string, unknown>)['deleted'] === true && put.key === 'row:pool'),
    ).toBe(true);
  });

  it('stays a delete when a peer’s value applied first, instead of deleting that value', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 2_000);
    store.set('row:pool', 'a-wrote');
    await store.flush();
    store.delete('row:pool');

    // A peer at a greater stamp than the delete restores the key; the queued delete must
    // still describe the delete that was made, not the cell as it stands when it runs.
    store.adopt([peerRow('row:pool', 'b-wrote', 3_000n)]);
    await store.flush();

    expect(store.get('row:pool')).toBe('b-wrote');
    expect(backend.rows.get('row:pool')).toMatchObject({ wall: '3000', by: 'dc-b', value: 'b-wrote' });
  });
});

describe('AC 7.2 — two writes in one tick are two rows', () => {
  it('publishes each write under its own stamp and its own value', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 'first');
    store.set('row:pool', 'second');

    await store.flush();

    // Two writes happened, so the volume's history is two rows. A queue that re-read the
    // cell would publish `second` twice, and the only surviving evidence of the first write
    // would be its stamp — an order for a value that never carried it.
    expect(backend.puts.map((put) => put.value)).toEqual([
      { '$novadb.row': 1, wall: '1000', logical: 0, by: 'dc-a', value: 'first' },
      { '$novadb.row': 1, wall: '1000', logical: 1, by: 'dc-a', value: 'second' },
    ]);
    expect(backend.rows.get('row:pool')).toMatchObject({ logical: 1, value: 'second' });
  });
});

describe('AC 7.3 — the stamp on the wire is the order a reader inherits', () => {
  it('leaves a peer that read the volume between two writes with a stamp its sender issued', async () => {
    // The window is not theoretical. The queue drains one write at a time, so between the
    // superseded write and the winner's forward the volume holds the first row — and a peer
    // that hydrated there, or a process that died there, keeps whatever it read. A re-reading
    // queue leaves `b-wrote` at 1000: a value the peer wrote, under a stamp it never used,
    // which is the one row no later comparison can undo.
    const backend = new RecordingBackend();
    const writer = storeAt(backend, 'dc-a', 1_000);
    writer.set('row:pool', 'a-wrote');
    writer.adopt([peerRow('row:pool', 'b-wrote', 2_000n)]);
    await writer.flush();

    // The volume after the first write of the drain: a peer that read here, and no further.
    const between = new SeededBackend(backend.history[0]!);
    const reader = storeAt(between, 'dc-c', 1_500);
    expect(await reader.hydrate()).toBe(1);

    expect(reader.snapshot()).toEqual([
      { key: 'row:pool', value: 'a-wrote', stamp: rowStamp(1_000n, 0, 'dc-a'), deleted: false },
    ]);
  });
});
