/**
 * IT-244 — G6: two writers, one key, and the value each of them ends up holding.
 *
 * The store's promise is that two callers agree. With one leader and one log, the log
 * orders the writes and the promise is free. Federation has no shared log: two
 * datacenters each accept the write, each then applies the other's value, and each ends
 * up holding the *other* one — the single outcome that never converges. Measured on the
 * shipped code before this iteration: `dc1="dc2" dc2="dc1"`, both `set` calls returned
 * the store, and neither reported anything.
 *
 * The fix is not a conflict menu; it is a stamp. Every row carries the pair
 * `(wall, logical)` of the writer that produced it plus the writer's identity, and a
 * row is applied only when its stamp is greater than the one held — a total order, so
 * delivery order stops mattering. Two writes that are genuinely concurrent land on
 * different stamps even inside one millisecond, because the logical counter advances
 * when the wall clock does not, and the writer id breaks the remaining tie.
 *
 * Three decisions the cases below are built to hold:
 *
 * **The clock has to be told what it lost to.** A store that applies a peer's stamp and
 * then issues a lower one of its own is a store that un-wins its own writes. So the
 * clock is two methods, `next()` and `observe(stamp)`, and the store calls `observe`
 * on every applied remote row — the same bargain `HLC` already documents.
 *
 * **A delete is a write.** Removing a row without a stamp means a peer's older copy
 * brings it back on the next hydration, which is the same defect one operation over.
 * `delete` therefore writes a tombstone, and a tombstone is a row whose value is
 * absent; `prune` is how an operator drops the ones every writer is already past.
 *
 * **A conflict is reported, not resolved silently.** Losing a write is legal — that is
 * what last-writer-wins means — but it is not something a caller should have to
 * discover by reading a number that is too small.
 *
 * @module @agentix-e/db-node/extension/__tests__/IT244-store-stamps
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { IStoreBackend, RowClock } from '../shared-store.js';
import { MirroredStore, SharedStore, compareRowStamps, rowStamp, stampClock } from '../shared-store.js';
import { FileStoreBackend } from '../file-store-backend.js';

const localStore = (): SharedStore => new SharedStore(Symbol.for(`IT244.${Math.random().toString(36).slice(2)}`));

/**
 * A backend that behaves like a shared log: every put is visible to every subscriber,
 * including the writer's own. That echo is not a quirk of this fixture — a directory,
 * a Raft log and a replication stream all do it — and a store that cannot absorb its
 * own write is a store that doubles its traffic.
 */
class TeeBackend implements IStoreBackend {
  readonly rows = new Map<string, unknown>();
  readonly calls: string[] = [];
  readonly #listeners = new Set<(key: string, value: unknown | undefined) => void>();

  async load(): Promise<Readonly<Record<string, unknown>>> {
    this.calls.push('load');
    return Object.fromEntries(this.rows);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.calls.push(`put:${key}`);
    this.rows.set(key, value);
    this.#publish(key, value);
  }

  async remove(key: string): Promise<void> {
    this.calls.push(`remove:${key}`);
    this.rows.delete(key);
    this.#publish(key, undefined);
  }

  watch(onChange: (key: string, value: unknown | undefined) => void): () => void {
    this.#listeners.add(onChange);
    return () => {
      this.#listeners.delete(onChange);
    };
  }

  get listeners(): number {
    return this.#listeners.size;
  }

  /** A row that arrived from somewhere this process cannot see. */
  deliver(key: string, value: unknown): void {
    this.rows.set(key, value);
    this.#publish(key, value);
  }

  #publish(key: string, value: unknown | undefined): void {
    for (const listener of [...this.#listeners]) listener(key, value);
  }
}

/** The value a peer would read, by hydrating a second store over the same backend. */
async function peerValue(backend: IStoreBackend, key: string): Promise<unknown> {
  const peer = new MirroredStore(localStore(), backend, { writer: 'peer' });
  await peer.hydrate();
  peer.close();
  return peer.get(key);
}

/** A clock frozen at `wall`, so two writers can land on the same millisecond on purpose. */
const frozenClock = (writer: string, wall: bigint): RowClock => stampClock(writer, () => Number(wall));

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'it244-'));
  directories.push(directory);
  return directory;
}

describe('a row carries the stamp of the write that produced it', () => {
  it('reads back the value, not the envelope the backend carries', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { writer: 'dc1' });
    await store.hydrate();

    store.set('row:1', { by: 'dc1' });
    await store.flush();

    expect(store.get('row:1')).toEqual({ by: 'dc1' });
    const carried = backend.rows.get('row:1');
    expect(carried).toMatchObject({ '$novadb.row': 1, by: 'dc1' });
    expect(carried).not.toEqual({ by: 'dc1' });
  });

  it('hands a peer the value after that peer hydrates', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { writer: 'dc1' });
    await store.hydrate();
    store.set('row:1', 'dc1').set('row:2', 2);
    await store.flush();

    expect(await peerValue(backend, 'row:1')).toBe('dc1');
    expect(await peerValue(backend, 'row:2')).toBe(2);
  });

  it('counts a row once when two writers agree on the same value', async () => {
    const backend = new TeeBackend();
    const dc1 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    const dc2 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 2_000n), writer: 'dc2' });
    await dc1.hydrate();
    await dc2.hydrate();

    dc1.set('row:1', 'same');
    await dc1.flush();
    dc2.set('row:1', 'same');
    await dc2.flush();

    expect(dc1.size).toBe(1);
    expect(dc2.size).toBe(1);
    expect(dc1.get('row:1')).toBe('same');
    expect(dc2.get('row:1')).toBe('same');
    expect(dc1.conflicts).toEqual([]);
    expect(dc2.conflicts).toEqual([]);
  });
});

describe('comparing two values', () => {
  it('reads one value written by two processes that serialised the object differently', async () => {
    const backend = new TeeBackend();
    const dc1 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    const dc2 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 2_000n), writer: 'dc2' });
    await dc1.hydrate();
    await dc2.hydrate();

    dc1.set('row:1', { a: 1, b: [2, 3] });
    await dc1.flush();
    dc2.set('row:1', { b: [2, 3], a: 1 });
    await dc2.flush();

    expect(dc1.get('row:1')).toEqual({ a: 1, b: [2, 3] });
    expect(dc1.conflicts).toEqual([]);
  });

  it('treats a different value, a different length and a different shape as different', async () => {
    const combinations: readonly (readonly [unknown, unknown])[] = [
      [{ a: 1 }, { a: 2 }],
      [{ a: [1, 2] }, { a: [1, 2, 3] }],
      [{ a: 1 }, [1]],
      [{ a: 1 }, 'a'],
    ];

    for (const [mine, theirs] of combinations) {
      const backend = new TeeBackend();
      const dc1 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
      const dc2 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 2_000n), writer: 'dc2' });
      await dc1.hydrate();
      await dc2.hydrate();
      dc1.set('row:1', mine);
      await dc1.flush();
      dc2.set('row:1', theirs);
      await dc2.flush();

      expect(dc1.conflicts).toHaveLength(1);
      expect(dc1.get('row:1')).toEqual(theirs);
    }
  });
});

describe('two writers, one key', () => {
  it('converges on the greater stamp instead of each holding the other value', async () => {
    const backend = new TeeBackend();
    const dc1 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    const dc2 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 1_000n), writer: 'dc2' });
    await dc1.hydrate();
    await dc2.hydrate();

    // The same millisecond, the same logical counter: concurrent by construction, and
    // the only thing left to order them is the writer.
    dc1.set('row:9', 'dc1');
    dc2.set('row:9', 'dc2');
    await dc1.flush();
    await dc2.flush();

    expect(dc1.get('row:9')).toBe('dc2');
    expect(dc2.get('row:9')).toBe('dc2');
  });

  it('records the displaced value on the side that lost, and what it refused on the side that won', async () => {
    const backend = new TeeBackend();
    const dc1 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    const dc2 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 1_000n), writer: 'dc2' });
    await dc1.hydrate();
    await dc2.hydrate();

    dc1.set('row:9', 'dc1');
    dc2.set('row:9', 'dc2');
    await dc1.flush();
    await dc2.flush();

    expect(dc1.conflicts).toHaveLength(1);
    expect(dc1.conflicts[0]).toMatchObject({
      key: 'row:9',
      resolution: 'remote',
      local: { value: 'dc1' },
      remote: { value: 'dc2' },
    });
    expect(dc2.conflicts).toHaveLength(1);
    expect(dc2.conflicts[0]).toMatchObject({
      key: 'row:9',
      resolution: 'local',
      local: { value: 'dc2' },
      remote: { value: 'dc1' },
    });
  });

  it('records nothing on the side that never wrote the key', async () => {
    const backend = new TeeBackend();
    const writer = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    const reader = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 1_000n), writer: 'dc2' });
    await writer.hydrate();
    await reader.hydrate();

    writer.set('row:1', 'value');
    await writer.flush();

    expect(reader.get('row:1')).toBe('value');
    expect(reader.conflicts).toEqual([]);
  });

  it('reports the conflict through the callback as well as the log', async () => {
    const backend = new TeeBackend();
    const seen: string[] = [];
    const dc1 = new MirroredStore(localStore(), backend, {
      clock: frozenClock('dc1', 1_000n),
      writer: 'dc1',
      onConflict: (conflict) => seen.push(`${conflict.key}:${conflict.resolution}`),
    });
    const dc2 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 1_000n), writer: 'dc2' });
    await dc1.hydrate();
    await dc2.hydrate();

    dc1.set('row:9', 'dc1');
    dc2.set('row:9', 'dc2');
    await dc1.flush();
    await dc2.flush();

    expect(seen).toEqual(['row:9:remote']);
  });

  it('reports one lost write once, however often the feed replays it', async () => {
    const backend = new TeeBackend();
    const dc1 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    await dc1.hydrate();
    dc1.set('row:9', 'mine');
    await dc1.flush();

    const peer = new TeeBackend();
    const dc2 = new MirroredStore(localStore(), peer, { clock: frozenClock('dc2', 2_000n), writer: 'dc2' });
    await dc2.hydrate();
    dc2.set('row:9', 'theirs');
    await dc2.flush();
    const theirs = peer.rows.get('row:9') as Record<string, unknown>;

    backend.deliver('row:9', theirs);
    await dc1.hydrate();
    await dc1.hydrate();

    expect(dc1.get('row:9')).toBe('theirs');
    expect(dc1.conflicts).toHaveLength(1);
  });

  it('converges in either delivery order', async () => {
    const one = new TeeBackend();
    const two = new TeeBackend();
    const a = new MirroredStore(localStore(), one, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    const b = new MirroredStore(localStore(), two, { clock: frozenClock('dc2', 1_000n), writer: 'dc2' });
    await a.hydrate();
    await b.hydrate();
    a.set('row:9', 'dc1');
    b.set('row:9', 'dc2');
    await a.flush();
    await b.flush();

    const dc1Row = one.rows.get('row:9') as Record<string, unknown>;
    const dc2Row = two.rows.get('row:9') as Record<string, unknown>;

    const seen = new TeeBackend();
    const observer = new MirroredStore(localStore(), seen, { writer: 'observer' });
    await observer.hydrate();

    seen.deliver('row:9', dc1Row);
    await observer.hydrate();
    expect(observer.get('row:9')).toBe('dc1');
    seen.deliver('row:9', dc2Row);
    await observer.hydrate();
    const afterLoserFirst = observer.get('row:9');

    const again = new TeeBackend();
    const other = new MirroredStore(localStore(), again, { writer: 'observer' });
    await other.hydrate();
    again.deliver('row:9', dc2Row);
    await other.hydrate();
    const afterWinnerFirst = other.get('row:9');
    again.deliver('row:9', dc1Row);
    await other.hydrate();

    expect(afterLoserFirst).toBe('dc2');
    expect(afterWinnerFirst).toBe('dc2');
    expect(other.get('row:9')).toBe('dc2');
  });

  it('names the writer it stamps with', () => {
    const store = new MirroredStore(localStore(), new TeeBackend(), { writer: 'dc7' });

    expect(store.writer).toBe('dc7');
  });

  it('advances its clock past a peer stamp, so its own next write still wins', async () => {
    const backend = new TeeBackend();
    const dc1 = new MirroredStore(localStore(), backend, { clock: stampClock('dc1', () => 5_000), writer: 'dc1' });
    const dc2 = new MirroredStore(localStore(), backend, { clock: stampClock('dc2', () => 1_000), writer: 'dc2' });
    await dc1.hydrate();
    await dc2.hydrate();

    dc1.set('counter', 1);
    await dc1.flush();
    expect(dc2.get('counter')).toBe(1);

    // dc2's wall clock is four seconds behind and it just observed dc1's stamp. A clock
    // that ignored that would issue a lower stamp and lose its own write everywhere.
    dc2.set('counter', 2);
    await dc2.flush();

    expect(dc1.get('counter')).toBe(2);
    expect(dc2.get('counter')).toBe(2);
  });
});

describe('deletes', () => {
  it('reads set(key, undefined) as a delete, because a row cannot hold undefined', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { writer: 'dc1' });
    await store.hydrate();
    store.set('row:1', 'value');
    await store.flush();

    store.set('row:1', undefined);
    await store.flush();

    expect(store.has('row:1')).toBe(false);
    expect(await peerValue(backend, 'row:1')).toBeUndefined();
  });

  it('writes a tombstone, so hydration does not bring the row back', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { writer: 'dc1' });
    await store.hydrate();
    store.set('row:1', 'value');
    await store.flush();

    expect(store.delete('row:1')).toBe(true);
    await store.flush();

    expect(store.get('row:1')).toBeUndefined();
    expect(await peerValue(backend, 'row:1')).toBeUndefined();
    expect(backend.rows.has('row:1')).toBe(true);
  });

  it('answers false and writes nothing for a key that is not there', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { writer: 'dc1' });
    await store.hydrate();
    const before = backend.calls.length;

    expect(store.delete('absent')).toBe(false);
    await store.flush();

    expect(backend.calls.slice(before)).toEqual([]);
  });

  it('does not let an older write resurrect a deleted row', async () => {
    const backend = new TeeBackend();
    const dc1 = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 2_000n), writer: 'dc1' });
    await dc1.hydrate();
    dc1.set('row:1', 'value');
    await dc1.flush();
    dc1.delete('row:1');
    await dc1.flush();

    // dc2 wrote before the delete and never saw the tombstone, so its stamp is lower.
    // Its row reaches the shared location only now, and a store that applied whatever
    // the feed delivered last would bring the row back.
    const elsewhere = new TeeBackend();
    const dc2 = new MirroredStore(localStore(), elsewhere, { clock: frozenClock('dc2', 1_000n), writer: 'dc2' });
    await dc2.hydrate();
    dc2.set('row:1', 'older');
    await dc2.flush();

    backend.deliver('row:1', elsewhere.rows.get('row:1'));
    await dc1.hydrate();

    expect(dc1.get('row:1')).toBeUndefined();
    // And the tombstone is written back over the stale row, so the next reader — or a
    // restart — does not resurrect it either.
    expect(await peerValue(backend, 'row:1')).toBeUndefined();
  });

  it('tombstones every held row on clear, so a peer copy cannot bring them back', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { writer: 'dc1' });
    await store.hydrate();
    store.set('a', 1).set('b', 2);
    await store.flush();

    store.clear();
    await store.flush();

    expect(store.size).toBe(0);
    expect(await peerValue(backend, 'a')).toBeUndefined();
    expect(await peerValue(backend, 'b')).toBeUndefined();
  });

  it('prunes tombstones every writer is past', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    await store.hydrate();
    store.set('a', 1).set('b', 2);
    await store.flush();
    store.delete('a');
    await store.flush();

    const pruned = await store.prune(rowStamp(2_000n, 0, 'dc1'));

    expect(pruned).toBe(1);
    expect(backend.calls.filter((call) => call === 'remove:a')).toHaveLength(1);
    expect(backend.rows.has('a')).toBe(false);
    expect(backend.rows.has('b')).toBe(true);
  });

  it('leaves a tombstone in place when the horizon has not passed it', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    await store.hydrate();
    store.set('a', 1);
    await store.flush();
    store.delete('a');
    await store.flush();

    expect(await store.prune(rowStamp(999n, 0, 'dc1'))).toBe(0);
    expect(backend.rows.has('a')).toBe(true);
  });
});

describe('rows written before stamps existed', () => {
  it('hydrates a bare value, and lets any stamped write beat it', async () => {
    const backend = new TeeBackend();
    backend.rows.set('legacy', 'bare');
    const store = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    await store.hydrate();

    expect(store.get('legacy')).toBe('bare');

    const peer = new MirroredStore(localStore(), backend, { clock: frozenClock('dc2', 2_000n), writer: 'dc2' });
    await peer.hydrate();
    peer.set('legacy', 'stamped');
    await peer.flush();

    expect(store.get('legacy')).toBe('stamped');
  });

  it('does not let a bare removal beat a row this process stamped', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, { clock: frozenClock('dc1', 1_000n), writer: 'dc1' });
    await store.hydrate();
    store.set('a', 'mine');
    await store.flush();

    // A backend that answers `undefined` for a row is saying "gone", not "gone as of
    // some time": without a stamp it cannot outrank a row this process wrote.
    backend.rows.delete('a');
    await store.hydrate();

    expect(store.get('a')).toBe('mine');
    expect(await peerValue(backend, 'a')).toBe('mine');
  });
});

describe('the clock', () => {
  it('keeps issuing greater stamps while the wall clock stands still', () => {
    const clock = stampClock('dc1', () => 1_000);

    const stamps = [clock.next(), clock.next(), clock.next()];

    expect(stamps.map((stamp) => stamp.logical)).toEqual([0, 1, 2]);
    expect(compareRowStamps(stamps[0]!, stamps[1]!)).toBeLessThan(0);
  });

  it('keeps issuing greater stamps when the wall clock goes backwards', () => {
    let now = 2_000;
    const clock = stampClock('dc1', () => now);
    const first = clock.next();

    now = 1_000;

    expect(compareRowStamps(first, clock.next())).toBeLessThan(0);
  });

  it('orders by wall time, then logical counter, then writer', () => {
    expect(compareRowStamps(rowStamp(1n, 0, 'a'), rowStamp(2n, 0, 'a'))).toBeLessThan(0);
    expect(compareRowStamps(rowStamp(1n, 1, 'a'), rowStamp(1n, 2, 'a'))).toBeLessThan(0);
    expect(compareRowStamps(rowStamp(1n, 0, 'a'), rowStamp(1n, 0, 'b'))).toBeLessThan(0);
    expect(compareRowStamps(rowStamp(1n, 0, 'a'), rowStamp(1n, 0, 'a'))).toBe(0);
    expect(compareRowStamps(undefined, rowStamp(0n, 0, 'a'))).toBeLessThan(0);
    expect(compareRowStamps(rowStamp(0n, 0, 'a'), undefined)).toBeGreaterThan(0);
    expect(compareRowStamps(undefined, undefined)).toBe(0);
  });

  it('advances past an observed stamp without going backwards', () => {
    const clock = stampClock('dc1', () => 1_000);

    clock.observe(rowStamp(5_000n, 7, 'dc2'));
    const next = clock.next();

    expect(compareRowStamps(next, rowStamp(5_000n, 7, 'dc2'))).toBeGreaterThan(0);
    expect(next.by).toBe('dc1');
  });
});

describe('the conflict log', () => {
  it('is bounded, and counts what it dropped instead of growing without limit', async () => {
    const backend = new TeeBackend();
    const store = new MirroredStore(localStore(), backend, {
      clock: stampClock('dc1', () => 1_000),
      writer: 'dc1',
      maxConflicts: 2,
    });
    await store.hydrate();

    for (let index = 0; index < 5; index += 1) {
      store.set(`row:${index}`, 'mine');
      await store.flush();
      // A peer overwrites each key: five lost writes, two kept.
      const peer = new MirroredStore(localStore(), backend, { clock: stampClock('dc2', () => 2_000), writer: 'dc2' });
      await peer.hydrate();
      peer.set(`row:${index}`, 'theirs');
      await peer.flush();
    }

    expect(store.conflicts).toHaveLength(2);
    expect(store.conflictsDropped).toBe(3);
    expect(store.conflicts.map((conflict) => conflict.key)).toEqual(['row:3', 'row:4']);
  });
});

describe('over a real directory', () => {
  it('converges when two hosts share a directory and write one key at once', async () => {
    const directory = await temporaryDirectory();
    const oneBackend = await FileStoreBackend.open({ directory });
    const twoBackend = await FileStoreBackend.open({ directory });
    const one = new MirroredStore(localStore(), oneBackend, {
      clock: stampClock('host-one', () => 1_000),
      writer: 'host-one',
    });
    const two = new MirroredStore(localStore(), twoBackend, {
      clock: stampClock('host-two', () => 1_000),
      writer: 'host-two',
    });
    await one.hydrate();
    await two.hydrate();

    // The shape of two datacenters partitioned from each other: each accepts the write
    // with no knowledge of the other, and only then does each read what is shared. The
    // feeds are stopped for the same reason — a feed that delivered one write before the
    // other was made would be a different scenario, one with a happens-before edge.
    one.close();
    two.close();
    one.set('row:9', 'one');
    // `set` starts the queued write eagerly, so two sets issued before either flush can
    // rename in either order. Finishing one write before queueing the other names the
    // value the shared cell must hold when the reads below start.
    await one.flush();
    two.set('row:9', 'two');
    await two.flush();

    // A directory holds one cell per key, so the shared row is whichever rename landed
    // last — and which one that is has nothing to do with which stamp is greater. One
    // read is enough to *see* the disagreement: the store that already holds the greater
    // stamp keeps it and writes it back, and the other one is still looking at its own
    // row. That repair is a write, so it has to be flushed before it can be read.
    await one.hydrate();
    one.close();
    await two.hydrate();
    two.close();
    await one.flush();
    await two.flush();
    await one.hydrate();
    one.close();
    await two.hydrate();
    two.close();

    expect(one.get('row:9')).toBe('two');
    expect(two.get('row:9')).toBe('two');
    // Neither store lost a backend call on the way: a failed write is reported in
    // `failures`, and the convergence above would otherwise be a coincidence.
    expect(one.failures).toEqual([]);
    expect(two.failures).toEqual([]);
    // One host saw the disagreement and resolved it the same way the other did.
    expect(one.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(one.conflicts[0]).toMatchObject({ resolution: 'remote', local: { value: 'one' } });

    one.close();
    two.close();
    oneBackend.close();
    twoBackend.close();
  });

  it('converges when the older row reaches the shared cell last', async () => {
    // The ordering a scheduler is free to produce and the one that used to fail: the
    // *greater* stamp is written first, and the slot is then clobbered by the lesser one.
    // Nothing about the store's order may depend on which rename came second.
    const directory = await temporaryDirectory();
    const one = new MirroredStore(localStore(), await FileStoreBackend.open({ directory }), {
      clock: stampClock('host-one', () => 1_000),
      writer: 'host-one',
    });
    const two = new MirroredStore(localStore(), await FileStoreBackend.open({ directory }), {
      clock: stampClock('host-two', () => 1_000),
      writer: 'host-two',
    });
    await one.hydrate();
    await two.hydrate();
    one.close();
    two.close();

    two.set('row:9', 'two');
    await two.flush();
    one.set('row:9', 'one');
    await one.flush();

    // The cell now holds `one`, which is the lesser stamp. `one` reads its own row and
    // has nothing to learn; `two` reads a row it has superseded and writes its own back.
    await one.hydrate();
    one.close();
    // `hydrate` re-queues this store's own written row, so `one`'s boot value is still
    // in flight. Queued writes start eagerly, so let it land before `two` reads the
    // cell: otherwise the two renames race and `two`'s repair could land first.
    await one.flush();
    await two.hydrate();
    two.close();
    expect(one.get('row:9')).toBe('one');
    expect(two.get('row:9')).toBe('two');

    // Now `two`'s repair is the only write in flight and repairs the cell.
    await two.flush();
    await one.hydrate();
    one.close();

    expect(one.get('row:9')).toBe('two');
    expect(two.get('row:9')).toBe('two');
    expect(two.conflicts).toContainEqual(
      expect.objectContaining({
        key: 'row:9',
        resolution: 'local',
        local: expect.objectContaining({ value: 'two' }),
      }),
    );
  });
});
