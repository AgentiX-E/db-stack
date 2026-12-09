/**
 * IT-234 — the store that leaves the process, without the extension knowing.
 *
 * `sharedStore()` agrees across copies of the package inside one process, because
 * `Symbol.for` is a process-global registry. It agrees across two hosts only if the
 * host supplies the agreement. `MirroredStore` is that supply: a local cell, and a
 * backend the host implements.
 *
 * The cases below are about the places a mirrored store is usually wrong. A
 * synchronous setter cannot report a remote failure, so the failure has to be kept
 * somewhere. Hydration must not overwrite the row this process already wrote. And a
 * change that arrives from the backend must not be written back to it, or the queue
 * grows with the traffic it is trying to carry.
 *
 * The backend here is an in-memory implementation of the port — a real one, not a
 * stub: it records the calls it received, which is what the assertions read.
 */

import { describe, expect, it } from 'vitest';

import type { IStoreBackend } from '../shared-store.js';
import { MirroredStore, SharedStore, rowStamp, stampClock } from '../shared-store.js';

/** A real backend: a `Map`, and a log of what it was asked to do. */
class MemoryBackend implements IStoreBackend {
  readonly rows = new Map<string, unknown>();
  readonly calls: string[] = [];
  failure: { readonly mode: 'reject' | 'throw'; readonly error: Error } | null;
  #listeners: ((key: string, value: unknown | undefined) => void)[] = [];
  readonly loads: number[] = [];

  constructor(options: { fail?: { mode: 'reject' | 'throw'; error: Error } } = {}) {
    this.failure = options.fail ?? null;
  }

  async load(): Promise<Readonly<Record<string, unknown>>> {
    this.calls.push('load');
    this.loads.push(this.rows.size);
    return Object.fromEntries(this.rows);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.calls.push(`put:${key}`);
    if (this.failure?.mode === 'reject') throw this.failure.error;
    this.rows.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.calls.push(`remove:${key}`);
    if (this.failure?.mode === 'reject') throw this.failure.error;
    this.rows.delete(key);
  }

  /** A backend that throws before it awaits, which is a different failure shape. */
  watch(onChange: (key: string, value: unknown | undefined) => void): () => void {
    if (this.failure?.mode === 'throw') throw this.failure.error;
    this.#listeners.push(onChange);
    return () => {
      this.#listeners = this.#listeners.filter((listener) => listener !== onChange);
    };
  }

  remotePut(key: string, value: unknown): void {
    this.rows.set(key, value);
    for (const listener of this.#listeners) listener(key, value);
  }

  remoteDelete(key: string): void {
    this.rows.delete(key);
    for (const listener of this.#listeners) listener(key, undefined);
  }

  get listeners(): number {
    return this.#listeners.length;
  }
}

const localStore = (): SharedStore => new SharedStore(Symbol.for(`IT234.${Math.random().toString(36).slice(2)}`));

/**
 * The value a peer would read.
 *
 * The backend carries a stamped envelope rather than the bare value, because a row that
 * does not say when it was written cannot be ordered against a peer's row for the same
 * key. A test that wants to know what the shared location holds asks the product, not
 * the fixture.
 */
async function peerValue(backend: IStoreBackend, key: string): Promise<unknown> {
  const peer = new MirroredStore(localStore(), backend, { writer: 'peer' });
  await peer.hydrate();
  peer.close();
  return peer.get(key);
}

describe('hydrating from the backend', () => {
  it('takes the shared rows and reports how many it took', async () => {
    const backend = new MemoryBackend();
    backend.rows.set('a', 1);
    backend.rows.set('b', 2);
    const store = new MirroredStore(localStore(), backend);

    const applied = await store.hydrate();

    expect(applied).toBe(2);
    expect(store.get('a')).toBe(1);
    expect(store.get('b')).toBe(2);
    expect(store.size).toBe(2);
  });

  it('reports zero for a fresh deployment instead of pretending it was not called', async () => {
    const store = new MirroredStore(localStore(), new MemoryBackend());

    expect(await store.hydrate()).toBe(0);
    expect(store.size).toBe(0);
  });

  it('keeps a boot value this process wrote, and pushes it back to the backend', async () => {
    const backend = new MemoryBackend();
    backend.rows.set('role', 'replica');
    const store = new MirroredStore(localStore(), backend);

    store.set('role', 'primary');
    await store.flush();
    backend.rows.set('role', 'replica');

    expect(await store.hydrate()).toBe(0);
    await store.flush();

    expect(store.get('role')).toBe('primary');
    expect(await peerValue(backend, 'role')).toBe('primary');
  });

  it('does not follow remote changes when it never hydrated', async () => {
    const backend = new MemoryBackend();
    const store = new MirroredStore(localStore(), backend);

    backend.remotePut('a', 1);

    expect(store.get('a')).toBeUndefined();
    expect(backend.listeners).toBe(0);
  });
});

describe('writing through', () => {
  it('answers locally before the backend has been asked', async () => {
    const backend = new MemoryBackend();
    const store = new MirroredStore(localStore(), backend);

    store.set('a', 1);

    expect(store.get('a')).toBe(1);
    expect(store.size).toBe(1);
    expect(backend.rows.has('a')).toBe(false);
    expect(store.pendingWrites).toBe(1);

    await store.flush();

    expect(await peerValue(backend, 'a')).toBe(1);
    expect(store.pendingWrites).toBe(0);
  });

  it('removes a row remotely, and asks for nothing when there was nothing to remove', async () => {
    const backend = new MemoryBackend();
    backend.rows.set('a', 1);
    const store = new MirroredStore(localStore(), backend);
    await store.hydrate();

    expect(store.delete('a')).toBe(true);
    expect(store.delete('a')).toBe(false);
    await store.flush();

    expect(await peerValue(backend, 'a')).toBeUndefined();
    // One tombstone for the one delete; the second call had nothing to say.
    expect(backend.calls.filter((call) => call === 'put:a')).toHaveLength(1);
  });

  it('removes every held row when it is cleared, and lets the tombstones be pruned', async () => {
    const backend = new MemoryBackend();
    backend.rows.set('a', 1);
    backend.rows.set('b', 2);
    const store = new MirroredStore(localStore(), backend);
    await store.hydrate();

    store.clear();
    await store.flush();

    expect(store.size).toBe(0);
    expect(await peerValue(backend, 'a')).toBeUndefined();
    expect(await peerValue(backend, 'b')).toBeUndefined();

    // A tombstone is a row, so the shared location still holds two of them until an
    // operator says the horizon has passed.
    expect(await store.prune(rowStamp(BigInt(Date.now()) + 60_000n, 0, 'operator'))).toBe(2);
    expect([...backend.rows.keys()]).toEqual([]);
  });

  it('waits for a write that a backend call queued while it was flushing', async () => {
    const backend = new MemoryBackend();
    const store = new MirroredStore(localStore(), backend);
    let reentered = false;

    const original = backend.put.bind(backend);
    backend.put = async (key: string, value: unknown): Promise<void> => {
      await original(key, value);
      if (!reentered && key === 'first') {
        reentered = true;
        store.set('second', 2);
      }
    };

    store.set('first', 1);
    await store.flush();

    expect(reentered).toBe(true);
    expect(await peerValue(backend, 'second')).toBe(2);
    expect(store.pendingWrites).toBe(0);
  });
});

describe('a backend that refuses', () => {
  it('records a rejected write with its key and error instead of throwing from set', async () => {
    const refused = new Error('quorum unavailable');
    const store = new MirroredStore(localStore(), new MemoryBackend({ fail: { mode: 'reject', error: refused } }));

    expect(() => store.set('a', 1)).not.toThrow();
    await store.flush();

    expect(store.get('a')).toBe(1);
    expect(store.failures).toHaveLength(1);
    expect(store.failures[0]).toMatchObject({ operation: 'put', key: 'a', error: refused });
  });

  it('records a removal the backend refused, and keeps the local row gone', async () => {
    const refused = new Error('quorum unavailable');
    const backend = new MemoryBackend();
    backend.rows.set('a', 1);
    const store = new MirroredStore(localStore(), backend);
    await store.hydrate();
    backend.failure = { mode: 'reject', error: refused };

    store.delete('a');
    await store.flush();

    expect(store.get('a')).toBeUndefined();
    // The delete is a tombstone, so the write the backend refused is a put — the port
    // has no "remove" to refuse any more, because a removal cannot carry a stamp.
    expect(store.failures[0]).toMatchObject({ operation: 'put', key: 'a', error: refused });
  });

  it('surfaces a backend whose watch throws, and keeps the rows it hydrated', async () => {
    const refused = new Error('no watch on this transport');
    const backend = new MemoryBackend();
    backend.rows.set('a', 1);
    const store = new MirroredStore(localStore(), backend);
    backend.failure = { mode: 'throw', error: refused };

    await expect(store.hydrate()).rejects.toBe(refused);
    expect(store.get('a')).toBe(1);
  });
});

describe('following the backend', () => {
  it('applies a remote write and a remote delete without echoing them back', async () => {
    const backend = new MemoryBackend();
    const store = new MirroredStore(localStore(), backend);
    await store.hydrate();
    const before = backend.calls.length;

    backend.remotePut('a', 1);
    backend.remoteDelete('a');

    expect(store.get('a')).toBeUndefined();
    await store.flush();
    expect(backend.calls.slice(before)).toEqual([]);
  });

  it('stops following once it is closed, and can follow again after another hydrate', async () => {
    const backend = new MemoryBackend();
    const store = new MirroredStore(localStore(), backend);
    await store.hydrate();

    store.close();
    expect(backend.listeners).toBe(0);
    backend.remotePut('a', 1);
    expect(store.get('a')).toBeUndefined();

    await store.hydrate();
    expect(backend.listeners).toBe(1);
    backend.remotePut('b', 2);
    expect(store.get('b')).toBe(2);
  });

  it('lets a newer write by another process replace a key this one wrote', async () => {
    const backend = new MemoryBackend();
    const store = new MirroredStore(localStore(), backend, { clock: stampClock('mine', () => 1_000) });
    await store.hydrate();
    store.set('a', 'mine');
    await store.flush();

    const peer = new MirroredStore(localStore(), backend, { clock: stampClock('theirs', () => 2_000) });
    await peer.hydrate();
    peer.set('a', 'theirs');
    await peer.flush();

    await store.hydrate();

    expect(store.get('a')).toBe('theirs');
  });

  it('keeps its own value when the row that arrives is older than the one it wrote', async () => {
    const backend = new MemoryBackend();
    const store = new MirroredStore(localStore(), backend, { clock: stampClock('mine', () => 2_000) });
    await store.hydrate();
    store.set('a', 'mine');
    await store.flush();

    // The peer wrote while it could not see this store's row, so it never observed that
    // stamp: its write is concurrent, and loses on the clock rather than on arrival.
    const elsewhere = new MemoryBackend();
    const peer = new MirroredStore(localStore(), elsewhere, { clock: stampClock('theirs', () => 1_000) });
    await peer.hydrate();
    peer.set('a', 'theirs');
    await peer.flush();
    backend.rows.set('a', elsewhere.rows.get('a'));

    await store.hydrate();

    expect(store.get('a')).toBe('mine');
    expect(store.conflicts).toHaveLength(1);
  });
});

describe('the surface it delegates', () => {
  it('reports size, keys and writers from the local cell', () => {
    const store = new MirroredStore(localStore(), new MemoryBackend());

    store.set('b', 1).set('a', 2).markWriter('2.0.0').markWriter('1.0.0').markWriter('2.0.0');

    expect(store.keys()).toEqual(['a', 'b']);
    expect(store.writers).toEqual(['1.0.0', '2.0.0']);
    expect(store.has('a')).toBe(true);
    expect(store.size).toBe(2);
  });

  it('hydrates from a backend that cannot push changes, and simply stops there', async () => {
    const rows = new Map<string, unknown>([['a', 1]]);
    const store = new MirroredStore(localStore(), {
      load: async () => Object.fromEntries(rows),
      put: async (key, value) => void rows.set(key, value),
      remove: async (key) => void rows.delete(key),
    });

    expect(await store.hydrate()).toBe(1);
    store.set('b', 2);
    await store.flush();

    expect(store.get('b')).toBe(2);
    const peer = new MirroredStore(localStore(), {
      load: async () => Object.fromEntries(rows),
      put: async (key, value) => void rows.set(key, value),
      remove: async (key) => void rows.delete(key),
    });
    await peer.hydrate();
    expect(peer.get('b')).toBe(2);
  });

  it('starts with no failures and none pending', () => {
    const store = new MirroredStore(localStore(), new MemoryBackend());

    expect(store.failures).toEqual([]);
    expect(store.pendingWrites).toBe(0);
  });
});
