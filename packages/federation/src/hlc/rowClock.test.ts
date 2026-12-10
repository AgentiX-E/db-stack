/**
 * The adapter that makes the shared store's order the datacenter's order.
 *
 * Two cases matter and only two: a stamp the store issues is a stamp the DC's clock
 * issued, and a stamp the store applied puts the DC's clock past it. Everything else
 * about `MirroredStore` is tested where the store lives.
 */

import { describe, expect, it } from 'vitest';

import { MirroredStore, SharedStore, compareRowStamps } from '@agentix-e/db-node/extension';
import type { IStoreBackend } from '@agentix-e/db-node/extension';

import { HLC } from './HLC';
import { hlcRowClock } from './rowClock';

/** A backend both stores share, and the rows it holds. */
class SharedRows implements IStoreBackend {
  readonly rows = new Map<string, unknown>();
  readonly #listeners = new Set<(key: string, value: unknown | undefined) => void>();

  async load(): Promise<Readonly<Record<string, unknown>>> {
    return Object.fromEntries(this.rows);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.rows.set(key, value);
    for (const listener of [...this.#listeners]) listener(key, value);
  }

  async remove(key: string): Promise<void> {
    this.rows.delete(key);
    for (const listener of [...this.#listeners]) listener(key, undefined);
  }

  watch(onChange: (key: string, value: unknown | undefined) => void): () => void {
    this.#listeners.add(onChange);
    return () => {
      this.#listeners.delete(onChange);
    };
  }
}

/** A clock pinned at a wall time of the caller's choosing, so no test depends on the day. */
const atWall = (nodeId: string, wall: bigint): HLC => new HLC(nodeId, wall);

/**
 * A millisecond count a JSON number cannot hold exactly (2^53 + 1).
 *
 * `HLC.now()` takes the maximum of the wall clock and the last observed stamp, so a
 * stamp only stays put if it is in the future — and a future wall is also the case where
 * a stamp stops being an integer a JSON number can carry.
 */
const BEYOND_NOW = 9_007_199_254_740_993n;

const store = (backend: IStoreBackend, clock: HLC): MirroredStore =>
  new MirroredStore(new SharedStore(Symbol(`fed-${clock.nodeId}-${Math.random().toString(36).slice(2)}`)), backend, {
    clock: hlcRowClock(clock),
    writer: clock.nodeId,
  });

describe('an HLC as a row clock', () => {
  it('issues the stamps the clock issues, under the clock’s own writer', () => {
    // A wall in the future is what makes two consecutive `next()` calls share one wall:
    // with a wall in the past `now()` would take `Date.now()` instead, and two calls a
    // millisecond apart would land on different walls — a test of the machine, not of the
    // adapter.
    const clock = atWall('dc1', BEYOND_NOW);
    const rows = hlcRowClock(clock);

    const first = rows.next();
    const second = rows.next();

    expect(first.by).toBe('dc1');
    expect(second.wall).toBe(first.wall);
    expect(compareRowStamps(first, second)).toBeLessThan(0);
  });

  it('puts the clock past a stamp the store applied', () => {
    const clock = atWall('dc1', 1_000n);
    const rows = hlcRowClock(clock);

    const observed = { wall: BEYOND_NOW, logical: 4, by: 'dc2' };
    rows.observe(observed);
    const next = rows.next();

    expect(next.wall).toBe(BEYOND_NOW);
    expect(next.by).toBe('dc1');
    expect(compareRowStamps(next, observed)).toBeGreaterThan(0);
  });
});

describe('two datacenters, one shared row', () => {
  it('converges on the greater stamp and reports the write that lost', async () => {
    const backend = new SharedRows();
    // dc2's clock runs ahead of dc1's, which is the ordinary state of two datacenters.
    const dc1 = store(backend, atWall('dc1', 1_000n));
    const dc2 = store(backend, atWall('dc2', BEYOND_NOW));
    await dc1.hydrate();
    await dc2.hydrate();

    dc1.set('row:9', 'dc1');
    dc2.set('row:9', 'dc2');
    await dc1.flush();
    await dc2.flush();

    expect(dc1.get('row:9')).toBe('dc2');
    expect(dc2.get('row:9')).toBe('dc2');
    expect(dc1.conflicts).toHaveLength(1);
    expect(dc1.conflicts[0]).toMatchObject({ key: 'row:9', resolution: 'remote', local: { value: 'dc1' } });
  });

  it('keeps a wall time that a JSON number could not hold', async () => {
    const backend = new SharedRows();
    const wall = BEYOND_NOW;
    const dc1 = store(backend, atWall('dc1', wall));
    await dc1.hydrate();
    dc1.set('row:1', 'v');
    await dc1.flush();

    const dc2 = store(backend, atWall('dc2', 1n));
    await dc2.hydrate();

    expect(dc2.get('row:1')).toBe('v');
    // The stamp arrived as a decimal string, and the ordering still used the whole value.
    const stored = backend.rows.get('row:1') as Record<string, unknown>;
    expect(stored['wall']).toBe(wall.toString());
  });
});
