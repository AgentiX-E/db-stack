/**
 * The view-policy registry, exercised through its public surface.
 *
 * The store is real where durability is the claim (`JsonFileStore` in a
 * temporary directory) and a two-line object where the claim is about ordering
 * or rollback, which are properties of the registry and not of the disk.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { GovernanceError } from '../errors.js';
import { JsonFileStore } from '../impl/JsonFileStore.js';
import { ViewPolicyRegistry } from '../impl/ViewPolicyRegistry.js';
import type { GovernanceStore, ViewPolicy } from '../interfaces/types.js';

const root = mkdtempSync(join(tmpdir(), 'governance-policies-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
function file(): string {
  counter += 1;
  return join(root, `${counter}.json`);
}

function view(viewId: string, columns: readonly string[] = ['id'], policy: Record<string, unknown> = {}): ViewPolicy {
  return { viewId, columns, policy };
}

/**
 * A store that keeps nothing and refuses writes from the n-th onwards.
 *
 * `failFrom` exists so a test can establish a baseline (a declaration that *was*
 * stored) before the store starts refusing; the interesting case is always the
 * write that comes after it.
 */
class RefusingStore implements GovernanceStore<ViewPolicy> {
  readonly writes: string[][] = [];
  constructor(
    private readonly rows: readonly ViewPolicy[] | null = null,
    private readonly failFrom = 1,
  ) {}
  load(): Promise<readonly ViewPolicy[] | null> {
    return Promise.resolve(this.rows);
  }
  save(rows: readonly ViewPolicy[]): Promise<void> {
    this.writes.push(rows.map((row) => row.viewId));
    if (this.writes.length >= this.failFrom) return Promise.reject(new Error('the disk is full'));
    return Promise.resolve();
  }
}

/**
 * A store whose writes are released by the test, one at a time.
 *
 * This is how serialisation is observed rather than assumed: with a save that
 * never resolves, a second save that started anyway would be visible as a second
 * entry while the first is still in flight.
 */
class GatedStore implements GovernanceStore<ViewPolicy> {
  readonly writes: string[][] = [];
  private readonly gates: (() => void)[] = [];
  load(): Promise<readonly ViewPolicy[] | null> {
    return Promise.resolve(null);
  }
  save(rows: readonly ViewPolicy[]): Promise<void> {
    this.writes.push(rows.map((row) => row.viewId));
    return new Promise<void>((resolve) => this.gates.push(resolve));
  }
  release(): void {
    (this.gates.shift() as () => void)();
  }
}

/** Let queued microtasks run. Long enough to start a save, short enough to be invisible. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

describe('the views a node publishes', () => {
  it('AC-G10: lists by view id, whatever order they were registered in', async () => {
    const registry = new ViewPolicyRegistry();
    await registry.put(view('orders'));
    await registry.put(view('accounts'));
    await registry.put(view('shipments'));

    // A list ordered by insertion would answer differently on two nodes that
    // received the same declarations in a different order, and a config diff
    // between them would show changes that never happened.
    expect(registry.list().map((entry) => entry.viewId)).toEqual(['accounts', 'orders', 'shipments']);
  });

  it('AC-G11: putting the same id replaces columns and policy wholesale', async () => {
    const registry = new ViewPolicyRegistry();
    await registry.put(view('orders', ['id', 'total'], { rowFilter: 'a' }));

    await registry.put(view('orders', ['id'], { rowFilter: 'b', masking: true }));

    expect(registry.list()).toEqual([{ viewId: 'orders', columns: ['id'], policy: { rowFilter: 'b', masking: true } }]);
  });

  it('AC-G12: a caller that mutates what it received cannot change the registry', async () => {
    const registry = new ViewPolicyRegistry();
    await registry.put(view('orders', ['id', 'total'], { rowFilter: 'a' }));

    const received = registry.get('orders') as ViewPolicy;
    (received.columns as string[]).push('secret');
    (received.policy as Record<string, unknown>)['rowFilter'] = 'none';

    // The registry holds its own copy and hands out copies. Otherwise a host
    // that annotated a view in place would change what every later reader sees
    // while the disk still held the old bytes — a node disagreeing with itself.
    expect(registry.get('orders')).toEqual({ viewId: 'orders', columns: ['id', 'total'], policy: { rowFilter: 'a' } });
  });

  it('AC-G13: an unknown view is null', () => {
    expect(new ViewPolicyRegistry().get('nope')).toBeNull();
  });

  it('AC-G14: a view with no columns is refused', async () => {
    const registry = new ViewPolicyRegistry();
    await expect(registry.put(view('orders', []))).rejects.toBeInstanceOf(GovernanceError);
    expect(registry.list()).toEqual([]);
  });

  it('AC-G15: a repeated column is refused', async () => {
    const registry = new ViewPolicyRegistry();
    // `SELECT id, id` is ambiguous to every reader of the projection: which of
    // the two is the one a filter names?
    await expect(registry.put(view('orders', ['id', 'id']))).rejects.toThrow(/twice/);
  });

  it('AC-G16: a column that is not a non-empty string is refused', async () => {
    const registry = new ViewPolicyRegistry();
    await expect(registry.put(view('orders', ['id', '']))).rejects.toThrow(/non-empty string/);
    await expect(registry.put(view('orders', ['id', 7 as unknown as string]))).rejects.toThrow(/non-empty string/);
  });

  it('AC-G17: identifiers a URL cannot carry are refused at the door', async () => {
    const registry = new ViewPolicyRegistry();
    // Storable but unreachable is the worst outcome: the view would exist and
    // no request could ever name it again.
    await expect(registry.put(view('order items'))).rejects.toThrow(/not an identifier/);
    await expect(registry.put(view('a/b'))).rejects.toThrow(/not an identifier/);
    await expect(registry.put(view(''))).rejects.toThrow(/non-empty/);
    await expect(registry.put(view(`v${'x'.repeat(128)}`))).rejects.toThrow(/longer than 128/);
  });

  it('AC-G18: a policy that would not survive a restart is refused before it is stored', async () => {
    const registry = new ViewPolicyRegistry();

    // Each of these is accepted by `JSON.stringify` in a way that changes it:
    // a Date comes back a string, a function disappears, a BigInt throws, and a
    // cycle never finishes. An operator who set one and read it back would be
    // reading a policy they did not declare.
    await expect(registry.put(view('a', ['id'], { at: new Date(0) }))).rejects.toThrow(/only plain objects/);
    await expect(registry.put(view('b', ['id'], { fn: () => undefined }))).rejects.toThrow(/function/);
    await expect(registry.put(view('c', ['id'], { big: 1n }))).rejects.toThrow(/bigint/);
    await expect(registry.put(view('d', ['id'], { nan: Number.NaN }))).rejects.toThrow(/NaN/);
    await expect(
      registry.put(view('e', ['id'], 'not an object' as unknown as Record<string, unknown>)),
    ).rejects.toThrow(/JSON object/);
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    await expect(registry.put(view('f', ['id'], cycle))).rejects.toThrow(/levels deep/);

    expect(registry.list()).toEqual([]);
  });

  it('AC-G19: a policy of scalars, arrays and objects is kept as written', async () => {
    const registry = new ViewPolicyRegistry();
    const policy = {
      mask: { 'user.email': 'hash', 'user.phone': null },
      allow: ['a', 'b'],
      flag: true,
      limit: 2.5,
    };
    await registry.put(view('orders', ['id'], policy));
    // Numbers are as much a part of a policy as strings are, and a walk that
    // refused them would make "rowLimit: 100" impossible to declare.
    expect(registry.get('orders')?.policy).toEqual(policy);
  });

  it('AC-G19b: an undefined value is refused, because it disappears on the way to disk', async () => {
    const registry = new ViewPolicyRegistry();
    // `JSON.stringify({ a: undefined })` is `{}`: the operator would set a key
    // and read back a policy without it, with nothing to explain the gap.
    await expect(registry.put(view('orders', ['id'], { a: undefined }))).rejects.toThrow(/undefined/);
  });

  it('AC-G19c: an object with no prototype at all is not JSON either, and is described as such', async () => {
    const registry = new ViewPolicyRegistry();
    // `Object.create(Object.create(null))` has a prototype that is neither
    // `Object.prototype` nor null, and no constructor to name it by.
    const odd = Object.create(Object.create(null) as object) as Record<string, unknown>;
    await expect(registry.put(view('orders', ['id'], { odd }))).rejects.toThrow(
      /an instance with no constructor at "odd"/,
    );
  });

  it('AC-G19d: a null declaration is refused rather than read as an empty view', async () => {
    const registry = new ViewPolicyRegistry();
    await expect(registry.put(null as unknown as ViewPolicy)).rejects.toThrow(/must be an object/);
  });

  it('AC-G20: what was declared survives a restart', async () => {
    const path = file();
    const first = new ViewPolicyRegistry({ store: new JsonFileStore<ViewPolicy>(path) });
    await first.load();
    await first.put(view('orders', ['id', 'total'], { rowFilter: 'tenant = current' }));

    const second = new ViewPolicyRegistry({ store: new JsonFileStore<ViewPolicy>(path) });
    await second.load();

    expect(second.list()).toEqual(first.list());
  });

  it('AC-G21: loading replaces rather than merges, so a second load answers the same as a fresh process', async () => {
    const path = file();
    const store = new JsonFileStore<ViewPolicy>(path);
    const registry = new ViewPolicyRegistry({ store });
    await registry.put(view('stale'));

    // Another process removed every declaration. A registry that merged would
    // keep serving `stale` for as long as it stayed up.
    await store.save([]);
    await registry.load();

    expect(registry.list()).toEqual([]);
  });

  it('AC-G22: a stored row the control plane would refuse stops the load', async () => {
    const path = file();
    const store = new JsonFileStore<ViewPolicy>(path);
    await store.save([view('orders', [])]);

    // A hand-edited file is not a trusted source. Admitting it would answer
    // `list` with a view no client could have created.
    await expect(new ViewPolicyRegistry({ store }).load()).rejects.toThrow(/declares no columns/);
  });

  it('AC-G23: a stored set that names one view twice stops the load', async () => {
    const path = file();
    const store = new JsonFileStore<ViewPolicy>(path);
    await store.save([view('orders', ['id']), view('orders', ['total'])]);

    await expect(new ViewPolicyRegistry({ store }).load()).rejects.toThrow(/twice/);
  });

  it('AC-G24: a failed write rolls the declaration back and reports the failure', async () => {
    const store = new RefusingStore(null, 2);
    const registry = new ViewPolicyRegistry({ store });
    await registry.put(view('kept', ['id']));

    await expect(registry.put(view('lost', ['id']))).rejects.toThrow('the disk is full');

    // The declaration never reached the disk, so it must not stay in memory:
    // the node would otherwise answer C-30 from a map its own restart will not
    // reproduce, and the policy would vanish at the worst possible moment.
    expect(registry.list().map((entry) => entry.viewId)).toEqual(['kept']);
    // The second write carried `lost` because the queue serialises the map when
    // it runs; the third is the repair, and it carries the restored set only.
    expect(store.writes).toEqual([['kept'], ['kept', 'lost'], ['kept']]);
  });

  it('AC-G25: a failed write of a replacement restores the view it replaced', async () => {
    const store = new RefusingStore([view('orders', ['id'], { rowFilter: 'old' })], 1);
    const registry = new ViewPolicyRegistry({ store });
    await registry.load();

    await expect(registry.put(view('orders', ['id'], { rowFilter: 'new' }))).rejects.toThrow('the disk is full');

    expect(registry.get('orders')?.policy).toEqual({ rowFilter: 'old' });
  });

  it('AC-G26: two overlapping puts never write at the same time, and the last write is the final set', async () => {
    const store = new GatedStore();
    const registry = new ViewPolicyRegistry({ store });

    const first = registry.put(view('a'));
    const second = registry.put(view('b'));
    await tick();

    // One save in flight. Two overlapping saves of the whole set would be
    // decided by whichever finished last, which is not the order the operator
    // submitted them in.
    expect(store.writes).toHaveLength(1);

    store.release();
    await tick();
    expect(store.writes).toHaveLength(2);

    store.release();
    await Promise.all([first, second]);

    expect(store.writes).toHaveLength(2);
    expect(store.writes[1]).toEqual(['a', 'b']);
  });

  it('AC-G27: a store that keeps nothing in memory still answers what was declared', async () => {
    const registry = new ViewPolicyRegistry({ store: new JsonFileStore<ViewPolicy>(file()) });
    await registry.put(view('orders', ['id']));
    // No `load()` was called: the declaration goes to the file and is answered
    // from memory, which is the common case for a single-process host.
    expect(registry.list()).toHaveLength(1);
  });
});
