/**
 * IT-270 — a store can say what it believes, and a transport can send that.
 *
 * Issue #3 measured the difference between two ways to replicate: pushing **the rows in
 * the shared location**, which are records a receiving store has not decided about yet,
 * and pushing **what the store believes**. The first re-sends rows that have already lost,
 * the receiver refuses them (correctly), and the deployment pays a tick per divergence.
 *
 * `snapshot()` is the second. The cases below hold the four properties a transport relies
 * on: one row per key, the stamp that decided it, a tombstone where the store believes the
 * key is absent, and the stamp order being the one the store itself accepts — so a peer
 * that applies the snapshot reaches the same answer as the store that sent it.
 */

import { describe, expect, it } from 'vitest';

import type { IStoreBackend, StoreRow } from '../shared-store.js';
import { MirroredStore, SharedStore, compareRowStamps, rowStamp, stampClock } from '../shared-store.js';

/** A backend with no behaviour beyond storage: what the store reads and writes. */
class MemoryBackend implements IStoreBackend {
  readonly rows = new Map<string, unknown>();

  async load(): Promise<Readonly<Record<string, unknown>>> {
    return Object.fromEntries(this.rows);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.rows.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.rows.delete(key);
  }
}

const localStore = (): SharedStore => new SharedStore(Symbol.for(`IT270.${Math.random().toString(36).slice(2)}`));

/** A store whose clock is fixed, so the stamps in an assertion are arithmetic rather than time. */
const storeAt = (backend: IStoreBackend, writer: string, wall: number): MirroredStore =>
  new MirroredStore(localStore(), backend, { writer, clock: stampClock(writer, () => wall) });

describe('AC 5 — a snapshot is what the store believes, one row per key', () => {
  it('reports nothing for a store that holds nothing', () => {
    expect(storeAt(new MemoryBackend(), 'dc-a', 1_000).snapshot()).toEqual([]);
  });

  it('reports a written row with its value and the stamp the write took', () => {
    const store = storeAt(new MemoryBackend(), 'dc-a', 1_000);
    store.set('row:pool', 60);

    expect(store.snapshot()).toEqual([
      { key: 'row:pool', value: 60, stamp: rowStamp(1_000n, 0, 'dc-a'), deleted: false },
    ]);
  });

  it('sorts by key, so two stores that believe the same thing produce the same list', () => {
    const store = storeAt(new MemoryBackend(), 'dc-a', 1_000);
    // Written in reverse: an insertion-order list would put `c` first.
    store.set('c', 3).set('a', 1).set('b', 2);

    expect(store.snapshot().map((row) => row.key)).toEqual(['a', 'b', 'c']);
  });

  it('sorts across the two sets it merges, so a tombstone cannot come out after a live row', () => {
    // The cell's keys are already sorted and the stamps' keys are already sorted, but the
    // union is not: a key whose value was deleted and a key that was written live in
    // different sets, and the merge puts the cell's keys first. Without a comparison that
    // can answer "left is greater", the list comes out in insertion order and a reader
    // that diffs two beliefs sees every tombstone as a change.
    // Four keys, two of them tombstones, so the merge has to move rows in both directions:
    // the live pair (`a`, `d`) leads and the tombstones (`b`, `c`) follow, out of order.
    const store = storeAt(new MemoryBackend(), 'dc-a', 1_000);
    store.set('d', 4).set('b', 2).set('a', 1).set('c', 3);
    store.delete('b');
    store.delete('c');

    expect(store.snapshot().map((row) => [row.key, row.deleted])).toEqual([
      ['a', false],
      ['b', true],
      ['c', true],
      ['d', false],
    ]);
  });

  it('reports a delete as a row with no value, so a peer cannot resurrect it', () => {
    const store = storeAt(new MemoryBackend(), 'dc-a', 1_000);
    store.set('row:pool', 60);
    const written = store.snapshot()[0]!;
    store.delete('row:pool');

    const [removed] = store.snapshot();
    expect(removed).toMatchObject({ key: 'row:pool', value: undefined, deleted: true });
    // The tombstone is later than the write it replaces, which is what makes the peer keep
    // it rather than the value.
    expect(compareRowStamps(removed!.stamp, written.stamp)).toBeGreaterThan(0);
  });

  it('reports the winner after a peer’s greater row is applied, not the row it displaced', async () => {
    // The hazard in one case: the location still holds this store's own record, and a
    // transport that read the location would send it back. The belief is the peer's row,
    // and the stamp is the peer's, so what leaves is the row that won.
    const backend = new MemoryBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 'dc-a');
    await store.flush();

    backend.rows.set('row:pool', { '$novadb.row': 1, wall: '2000', logical: 0, by: 'dc-b', value: 'dc-b' });
    await store.hydrate();
    await store.flush();

    expect(store.snapshot()).toEqual([
      { key: 'row:pool', value: 'dc-b', stamp: rowStamp(2_000n, 0, 'dc-b'), deleted: false },
    ]);
  });

  it('keeps a row the store refused out of the snapshot', async () => {
    const backend = new MemoryBackend();
    const store = storeAt(backend, 'dc-a', 3_000);
    store.set('row:pool', 'dc-a');
    await store.flush();

    // An older stamp for the same key: the store refuses it, so its belief does not move.
    backend.rows.set('row:pool', { '$novadb.row': 1, wall: '1000', logical: 0, by: 'dc-b', value: 'stale' });
    await store.hydrate();
    await store.flush();

    expect(store.snapshot().map((row: StoreRow) => row.value)).toEqual(['dc-a']);
  });

  it('includes a row that predates stamps, with no stamp to report', async () => {
    // A location written before stamps existed holds bare values. The store adopts one and
    // has nothing to order it by — which is a fact about the row, not a reason to hide it
    // from a transport that would otherwise never send it.
    const backend = new MemoryBackend();
    backend.rows.set('legacy', 'value');
    const store = storeAt(backend, 'dc-a', 1_000);
    await store.hydrate();

    expect(store.snapshot()).toEqual([{ key: 'legacy', value: 'value', stamp: undefined, deleted: false }]);
    // `undefined` sorts first, exactly as the store's own acceptance treats it: any stamped
    // write wins over a row that cannot say when it was written.
    expect(compareRowStamps(undefined, rowStamp(0n, 0, 'dc-a'))).toBeLessThan(0);
  });

  it('carries a value the store holds in its cell today, not the one on the way out', async () => {
    // A write is queued, not awaited: the cell is the belief and the location catches up.
    // A transport reading the location would send yesterday's row; the snapshot sends the
    // one this store would answer `get` with.
    const backend = new MemoryBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 'first');
    await store.flush();
    store.set('row:pool', 'second');

    expect(store.get('row:pool')).toBe('second');
    expect(store.snapshot()).toEqual([
      { key: 'row:pool', value: 'second', stamp: rowStamp(1_000n, 1, 'dc-a'), deleted: false },
    ]);
  });
});
