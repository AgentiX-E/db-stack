/**
 * IT-271 — a snapshot is only half a replication protocol.
 *
 * `snapshot()` says what a store believes; nothing could take that answer. The end-to-end
 * suite worked around the gap by writing `$novadb.row` envelopes into a volume by hand and
 * hydrating again — which proved the envelope was readable, and proved nothing about
 * whether a *receiving* store applies a peer's rows by the rules it applies to its own.
 *
 * `adopt()` closes that half. The property worth holding is not "the rows arrive" but that
 * there is exactly one decision procedure: a peer cannot win a key through `adopt` that it
 * would lose through `hydrate`, because both call the same function. If that were false,
 * the two sites would disagree about one key forever and the disagreement would look like a
 * transport fault.
 *
 * The cases below therefore split in two. The first half states what `adopt` does with one
 * row — newer, older, tombstone, unstamped. The second half states what two stores do to
 * each other: converge, report the loser, and stay put on a replay.
 */

import { describe, expect, it } from 'vitest';

import type { IStoreBackend, StoreRow } from '../shared-store.js';
import { MirroredStore, SharedStore, rowStamp, stampClock } from '../shared-store.js';

/** A backend that remembers every write, so "was it forwarded?" is an assertion. */
class RecordingBackend implements IStoreBackend {
  readonly rows = new Map<string, unknown>();
  readonly puts: { key: string; value: unknown }[] = [];

  async load(): Promise<Readonly<Record<string, unknown>>> {
    return Object.fromEntries(this.rows);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.puts.push({ key, value });
    this.rows.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.rows.delete(key);
  }
}

const localStore = (): SharedStore => new SharedStore(Symbol.for(`IT271.${Math.random().toString(36).slice(2)}`));

/** A store whose clock is frozen at `wall`, so a stamp in an assertion is arithmetic. */
const storeAt = (backend: IStoreBackend, writer: string, wall: number): MirroredStore =>
  new MirroredStore(localStore(), backend, { writer, clock: stampClock(writer, () => wall) });

/** A row as a peer would send it: the belief, not the envelope that carried it. */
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

describe('AC 6.1 — one row, decided', () => {
  it('adopts a newer row and reports one adoption', () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 40);

    expect(store.adopt([peerRow('row:pool', 60, 2_000n)])).toBe(1);
    expect(store.get('row:pool')).toBe(60);
    expect(store.snapshot()).toEqual([
      { key: 'row:pool', value: 60, stamp: rowStamp(2_000n, 0, 'dc-b'), deleted: false },
    ]);
  });

  it('refuses an older row, and the value it holds is untouched', () => {
    const store = storeAt(new RecordingBackend(), 'dc-a', 2_000);
    store.set('row:pool', 60);

    expect(store.adopt([peerRow('row:pool', 40, 1_000n)])).toBe(0);
    expect(store.get('row:pool')).toBe(60);
  });

  it('refuses a row carrying the same stamp, so a replay is not a second write', () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    const rows = [peerRow('row:pool', 60, 2_000n)];

    expect(store.adopt(rows)).toBe(1);
    const writes = backend.puts.length;

    expect(store.adopt(rows)).toBe(0);
    expect(backend.puts.length).toBe(writes);
    expect(store.conflicts).toEqual([]);
  });

  it('adopts a tombstone that is newer, and the key stops being answered', () => {
    const store = storeAt(new RecordingBackend(), 'dc-a', 1_000);
    store.set('row:pool', 60);

    expect(store.adopt([peerTombstone('row:pool', 2_000n)])).toBe(1);
    expect(store.has('row:pool')).toBe(false);
    expect(store.snapshot()).toEqual([
      { key: 'row:pool', value: undefined, stamp: rowStamp(2_000n, 0, 'dc-b'), deleted: true },
    ]);
  });

  it('refuses an older tombstone, so a stale delete cannot remove a newer value', () => {
    const store = storeAt(new RecordingBackend(), 'dc-a', 2_000);
    store.set('row:pool', 60);

    expect(store.adopt([peerTombstone('row:pool', 1_000n)])).toBe(0);
    expect(store.get('row:pool')).toBe(60);
  });

  it('accepts an empty list without touching the store or the backend', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 40);
    await store.flush();
    const writes = backend.puts.length;

    expect(store.adopt([])).toBe(0);
    expect(store.get('row:pool')).toBe(40);
    expect(backend.puts.length).toBe(writes);
  });
});

describe('AC 6.2 — a row without a stamp: adopted, never forwarded', () => {
  it('adopts it into an empty store, because there is nothing to compare', () => {
    const store = storeAt(new RecordingBackend(), 'dc-a', 1_000);

    expect(store.adopt([{ key: 'row:pool', value: 40, stamp: undefined, deleted: false }])).toBe(1);
    expect(store.get('row:pool')).toBe(40);
    expect(store.snapshot()).toEqual([{ key: 'row:pool', value: 40, stamp: undefined, deleted: false }]);
  });

  it('loses to every stamped row, because a stamp is an order and it has none', () => {
    const store = storeAt(new RecordingBackend(), 'dc-a', 1_000);
    store.set('row:pool', 60);

    expect(store.adopt([{ key: 'row:pool', value: 40, stamp: undefined, deleted: false }])).toBe(0);
    expect(store.get('row:pool')).toBe(60);
  });

  it('is not written to the backend, which would put an unorderable row on the wire', () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);

    store.adopt([{ key: 'row:pool', value: 40, stamp: undefined, deleted: false }]);

    expect(backend.rows.has('row:pool')).toBe(false);
    expect(store.pendingWrites).toBe(0);
  });

  it('reads a row that says "not deleted" but carries no value as a tombstone', () => {
    // `undefined` is this package's name for "no value": `set` turns it into a delete, so a
    // peer sending one is sending a deletion whatever its flag says. Reading it the other
    // way would plant a row that `has` reports and `get` cannot answer.
    const store = storeAt(new RecordingBackend(), 'dc-a', 1_000);
    store.set('row:pool', 60);

    expect(
      store.adopt([{ key: 'row:pool', value: undefined, stamp: rowStamp(2_000n, 0, 'dc-b'), deleted: false }]),
    ).toBe(1);
    expect(store.has('row:pool')).toBe(false);
  });
});

describe('AC 6.3 — an adopted row is written to this cluster too', () => {
  it('forwards it under the peer’s stamp, not a stamp of its own', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);

    store.adopt([peerRow('row:pool', 60, 2_000n, 3, 'dc-b')]);
    await store.flush();

    expect(backend.rows.get('row:pool')).toEqual({
      '$novadb.row': 1,
      wall: '2000',
      logical: 3,
      by: 'dc-b',
      value: 60,
    });
  });

  it('forwards a tombstone as a tombstone, so the cluster cannot resurrect the row', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 1_000);
    store.set('row:pool', 60);
    await store.flush();

    store.adopt([peerTombstone('row:pool', 2_000n)]);
    await store.flush();

    expect(backend.rows.get('row:pool')).toEqual({
      '$novadb.row': 1,
      wall: '2000',
      logical: 0,
      by: 'dc-b',
      deleted: true,
    });
  });

  it('does not forward a row it refused', async () => {
    const backend = new RecordingBackend();
    const store = storeAt(backend, 'dc-a', 2_000);
    store.set('row:pool', 60);
    await store.flush();
    const writes = backend.puts.length;

    store.adopt([peerRow('row:pool', 60, 1_000n)]);
    await store.flush();

    // Same value, older stamp: refused, and read repair has nothing to repair.
    expect(backend.puts.length).toBe(writes);
  });
});

describe('AC 6.4 — the clock moves past what arrived', () => {
  it('issues its next stamp above a peer’s, so its own next write can win', () => {
    // The property the whole order rests on. `dc-a`'s wall clock is a thousand
    // milliseconds behind the peer's; if it stamped from its own clock the row it writes
    // next would lose everywhere, and the site would be silently read-only.
    const store = storeAt(new RecordingBackend(), 'dc-a', 1_000);
    store.adopt([peerRow('row:pool', 60, 2_000n)]);

    store.set('row:pool', 70);

    expect(store.snapshot()).toEqual([
      { key: 'row:pool', value: 70, stamp: rowStamp(2_000n, 1, 'dc-a'), deleted: false },
    ]);
  });

  it('still moves past a peer’s stamp when the peer’s clock is behind', () => {
    // `observe` compares stamps, not clocks: a peer at 1000 in a store already at 2000
    // changes nothing, and the local counter stays on its own sequence.
    const store = storeAt(new RecordingBackend(), 'dc-a', 2_000);
    store.set('first', 1);
    store.adopt([peerRow('second', 2, 1_000n)]);

    store.set('third', 3);

    expect(store.snapshot().map((row) => [row.key, row.stamp?.wall, row.stamp?.logical])).toEqual([
      ['first', 2_000n, 0],
      ['second', 1_000n, 0],
      ['third', 2_000n, 1],
    ]);
  });
});

describe('AC 6.5 — two stores, one answer', () => {
  it('converges on the greater stamp, and each side records the write that lost', async () => {
    const backendA = new RecordingBackend();
    const backendB = new RecordingBackend();
    const a = storeAt(backendA, 'dc-a', 1_000);
    const b = storeAt(backendB, 'dc-b', 2_000);
    // Neither sees the other: this is the partition, not a race.
    a.set('row:pool', 'a-wrote');
    b.set('row:pool', 'b-wrote');

    expect(b.adopt(a.snapshot())).toBe(0);
    expect(a.adopt(b.snapshot())).toBe(1);

    expect(a.get('row:pool')).toBe('b-wrote');
    expect(b.get('row:pool')).toBe('b-wrote');
    // The loser exists only in these logs: it was displaced, not deleted.
    expect(a.conflicts).toEqual([
      {
        key: 'row:pool',
        resolution: 'remote',
        local: { value: 'a-wrote', stamp: rowStamp(1_000n, 0, 'dc-a') },
        remote: { value: 'b-wrote', stamp: rowStamp(2_000n, 0, 'dc-b') },
      },
    ]);
    expect(b.conflicts).toEqual([
      {
        key: 'row:pool',
        resolution: 'local',
        local: { value: 'b-wrote', stamp: rowStamp(2_000n, 0, 'dc-b') },
        remote: { value: 'a-wrote', stamp: rowStamp(1_000n, 0, 'dc-a') },
      },
    ]);
    await a.flush();
    await b.flush();
  });

  it('makes the receiver’s belief equal to the sender’s, row for row', () => {
    const a = storeAt(new RecordingBackend(), 'dc-a', 1_000);
    a.set('row:pool', 60).set('row:lease', { holder: 'a', until: 5 }).set('row:doomed', 1);
    a.delete('row:doomed');

    const b = storeAt(new RecordingBackend(), 'dc-b', 1_000);
    b.adopt(a.snapshot());

    // Same rows, same stamps, same order — a third store cannot tell which is which.
    expect(b.snapshot()).toEqual(a.snapshot());
  });

  it('repairs the sender when the receiver holds a newer row, by the same rule hydrate uses', async () => {
    // The receiver's answer is the sender's new truth. A receiver that accepted the older
    // row instead would be a second opinion, and the two sites would swap values forever.
    const backendA = new RecordingBackend();
    const a = storeAt(backendA, 'dc-a', 1_000);
    a.set('row:pool', 'stale');
    await a.flush();

    const b = storeAt(new RecordingBackend(), 'dc-b', 2_000);
    b.set('row:pool', 'fresh');
    a.adopt(b.snapshot());
    await a.flush();

    expect(a.get('row:pool')).toBe('fresh');
    expect(backendA.rows.get('row:pool')).toEqual({
      '$novadb.row': 1,
      wall: '2000',
      logical: 0,
      by: 'dc-b',
      value: 'fresh',
    });
    expect(a.conflicts[0]?.resolution).toBe('remote');
  });

  it('leaves both sides alone when they already agree', () => {
    const a = storeAt(new RecordingBackend(), 'dc-a', 1_000);
    a.set('row:pool', 60);
    const b = storeAt(new RecordingBackend(), 'dc-b', 1_000);
    b.adopt(a.snapshot());

    const before = b.snapshot();

    expect(b.adopt(a.snapshot())).toBe(0);
    expect(b.snapshot()).toEqual(before);
    expect(b.conflicts).toEqual([]);
  });
});
