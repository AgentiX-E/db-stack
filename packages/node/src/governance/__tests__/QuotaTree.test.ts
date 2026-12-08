/**
 * The quota tree, exercised through admission rather than through its map.
 *
 * Every case asks the tree a question a data face would ask — *may I run this?*,
 * *how much is in flight?* — because the numbers in the map are only interesting
 * through what they refuse.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { GovernanceError } from '../errors.js';
import { JsonFileStore } from '../impl/JsonFileStore.js';
import { QuotaTree } from '../impl/QuotaTree.js';
import type { GovernanceStore, QuotaDecision, QuotaLimits } from '../interfaces/types.js';

const root = mkdtempSync(join(tmpdir(), 'governance-quotas-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
function file(): string {
  counter += 1;
  return join(root, `${counter}.json`);
}

function limits(concurrency: number, rows = 1_000, bytes = 1_000_000): QuotaLimits {
  return { concurrency, rows, bytes };
}

/** Admit, and fail the case rather than the tree if the answer was a refusal. */
function admit(tree: QuotaTree, scope: string, rows = 1, bytes = 1): () => void {
  const decision: QuotaDecision = tree.admit(scope, { rows, bytes });
  if (!decision.admitted) throw new Error(`expected "${scope}" to admit, refused with ${decision.reason}`);
  return decision.release;
}

class RefusingStore implements GovernanceStore<{ scope: string; limits: QuotaLimits }> {
  readonly writes: string[][] = [];
  constructor(
    private readonly rows: readonly { scope: string; limits: QuotaLimits }[] | null = null,
    private readonly failFrom = 1,
  ) {}
  load(): Promise<readonly { scope: string; limits: QuotaLimits }[] | null> {
    return Promise.resolve(this.rows);
  }
  save(rows: readonly { scope: string; limits: QuotaLimits }[]): Promise<void> {
    this.writes.push(rows.map((row) => row.scope));
    if (this.writes.length >= this.failFrom) return Promise.reject(new Error('the disk is full'));
    return Promise.resolve();
  }
}

describe('a quota tree', () => {
  it('AC-G30: lists declared scopes by name, and a second declaration replaces the first', async () => {
    const tree = new QuotaTree();
    await tree.set('tenant-b', limits(1));
    await tree.set('tenant-a', limits(2));
    await tree.set('tenant-a/orders', limits(3));

    expect(Object.keys(tree.list())).toEqual(['tenant-a', 'tenant-a/orders', 'tenant-b']);

    await tree.set('tenant-a', limits(9));
    expect(tree.list()['tenant-a']).toEqual(limits(9));
  });

  it('AC-G31: a scope inherits the nearest declared ancestor, and nothing above it', async () => {
    const tree = new QuotaTree();
    await tree.set('tenant-a', limits(4, 100, 200));

    // `tenant-a/reporting/daily` was never declared. Its limits are its nearest
    // declared ancestor's, resolved at read time — so lowering `tenant-a` binds
    // it on the next admission, without a restart and without a copy to update.
    expect(tree.resolve('tenant-a/reporting/daily')).toEqual(limits(4, 100, 200));
    expect(tree.resolve('other')).toBeNull();
  });

  it('AC-G32: one unit of work larger than the nearest limit is refused by dimension', async () => {
    const tree = new QuotaTree();
    await tree.set('tenant-a', limits(8, 100, 1_000));

    expect(tree.admit('tenant-a/q', { rows: 101, bytes: 1 })).toEqual({
      admitted: false,
      reason: 'E_QUOTA_ROWS',
    });
    expect(tree.admit('tenant-a/q', { rows: 10, bytes: 1_001 })).toEqual({
      admitted: false,
      reason: 'E_QUOTA_BYTES',
    });
    // Exactly at the limit is admitted: a limit is a maximum, not an exclusive
    // bound, and an off-by-one here would refuse the query the operator sized
    // deliberately.
    expect(tree.admit('tenant-a/q', { rows: 100, bytes: 1_000 }).admitted).toBe(true);
  });

  it('AC-G33: a parent limit binds its whole subtree', async () => {
    const tree = new QuotaTree();
    await tree.set('tenant-a', limits(2));
    await tree.set('tenant-a/reporting', limits(10));

    // The child's own limit is larger, which must not let it exceed the tenant:
    // the tenant paid for two units of work, not twelve.
    const first = admit(tree, 'tenant-a/reporting');
    const second = admit(tree, 'tenant-a/other');
    expect(tree.admit('tenant-a/reporting', { rows: 1, bytes: 1 })).toEqual({
      admitted: false,
      reason: 'E_QUOTA_CONCURRENCY',
    });
    expect(tree.inFlight('tenant-a')).toBe(2);

    first();
    expect(tree.admit('tenant-a/reporting', { rows: 1, bytes: 1 }).admitted).toBe(true);
    second();
  });

  it('AC-G34: releasing twice does not hand the same slot to a second unit', async () => {
    const tree = new QuotaTree();
    await tree.set('t', limits(1));
    const release = admit(tree, 't');

    release();
    release();

    // A double release would leave the counter at −1, and this next admission
    // would be the second to hold a slot the operator allowed one of.
    expect(tree.inFlight('t')).toBe(0);
    expect(tree.admit('t', { rows: 1, bytes: 1 }).admitted).toBe(true);
  });

  it('AC-G35: a refused unit leaves the counters untouched', async () => {
    const tree = new QuotaTree();
    await tree.set('t', limits(1, 10, 100));
    admit(tree, 't');

    expect(tree.admit('t', { rows: 11, bytes: 1 })).toEqual({ admitted: false, reason: 'E_QUOTA_ROWS' });
    expect(tree.admit('t', { rows: 1, bytes: 1 })).toEqual({ admitted: false, reason: 'E_QUOTA_CONCURRENCY' });
    // Neither refusal consumed anything, so the slot the first unit holds is
    // still exactly one.
    expect(tree.inFlight('t')).toBe(1);
  });

  it('AC-G36: lowering a limit binds the next admission and does not abort work in flight', async () => {
    const tree = new QuotaTree();
    await tree.set('t', limits(3));
    const running = admit(tree, 't');

    await tree.set('t', limits(1));

    // Aborting queries because an operator edited a number turns a config change
    // into an outage; the subtree drains into the new limit instead.
    expect(tree.admit('t', { rows: 1, bytes: 1 })).toEqual({ admitted: false, reason: 'E_QUOTA_CONCURRENCY' });
    running();
    expect(tree.admit('t', { rows: 1, bytes: 1 }).admitted).toBe(true);
  });

  it('AC-G37: with nothing declared, work is admitted and the release is a no-op', async () => {
    const tree = new QuotaTree();
    const decision = tree.admit('anywhere/at/all', { rows: 1_000_000, bytes: 1_000_000 });

    expect(decision.admitted).toBe(true);
    if (decision.admitted) decision.release();
    // No declaration means no ceiling. Refusing instead would make an empty
    // quota file behave like a closed database.
    expect(tree.inFlight('anywhere/at/all')).toBe(0);
  });

  it('AC-G38: a scope a URL cannot carry is refused rather than normalised', async () => {
    const tree = new QuotaTree();
    for (const scope of ['', '/tenant', 'tenant/', 'a//b', 'a b', 'a/ b']) {
      await expect(tree.set(scope, limits(1))).rejects.toBeInstanceOf(GovernanceError);
      expect(() => tree.resolve(scope)).toThrow(GovernanceError);
    }
    await expect(tree.set(`x${'y'.repeat(256)}`, limits(1))).rejects.toThrow(/longer than 256/);
  });

  it('AC-G39: a limit that is not a quantity is refused', async () => {
    const tree = new QuotaTree();
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      await expect(tree.set('t', { concurrency: bad, rows: 1, bytes: 1 })).rejects.toBeInstanceOf(GovernanceError);
      await expect(tree.set('t', { concurrency: 1, rows: bad, bytes: 1 })).rejects.toBeInstanceOf(GovernanceError);
      await expect(tree.set('t', { concurrency: 1, rows: 1, bytes: bad })).rejects.toBeInstanceOf(GovernanceError);
    }
    await expect(tree.set('t', null as unknown as QuotaLimits)).rejects.toThrow(/must be an object/);

    // The refusal quotes the value as an operator wrote it, whatever kind of
    // value it was: a missing field, a boolean, a null, an object, a string.
    for (const [bad, quoted] of [
      [undefined, 'undefined'],
      [true, 'true'],
      [null, 'null'],
      [{}, 'object'],
      ['5', '"5"'],
    ] as const) {
      await expect(tree.set('t', { concurrency: bad, rows: 1, bytes: 1 } as unknown as QuotaLimits)).rejects.toThrow(
        new RegExp(`received ${quoted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      );
    }
    expect(tree.list()).toEqual({});
  });

  it('AC-G40: the cost of a unit is validated like a limit', () => {
    const tree = new QuotaTree();
    expect(() => tree.admit('t', { rows: -1, bytes: 1 })).toThrow(/non-negative/);
    expect(() => tree.admit('t', { rows: 1, bytes: 0.5 })).toThrow(/non-negative/);
  });

  it('AC-G41: what was declared survives a restart', async () => {
    const path = file();
    const tree = new QuotaTree({ store: new JsonFileStore(path) });
    await tree.set('tenant-a', limits(4, 10, 20));
    await tree.set('tenant-a/orders', limits(1, 5, 6));

    const restarted = new QuotaTree({ store: new JsonFileStore(path) });
    await restarted.load();

    expect(restarted.list()).toEqual({ 'tenant-a': limits(4, 10, 20), 'tenant-a/orders': limits(1, 5, 6) });
  });

  it('AC-G42: a failed write rolls the declaration back and rewrites the restored set', async () => {
    const store = new RefusingStore(null, 2);
    const tree = new QuotaTree({ store });
    await tree.set('kept', limits(1));

    await expect(tree.set('lost', limits(1))).rejects.toThrow('the disk is full');

    expect(Object.keys(tree.list())).toEqual(['kept']);
    expect(store.writes).toEqual([['kept'], ['kept', 'lost'], ['kept']]);
  });

  it('AC-G42b: a failed replacement restores the limits it replaced', async () => {
    const store = new RefusingStore([{ scope: 'tenant-a', limits: limits(4, 10, 20) }], 1);
    const tree = new QuotaTree({ store });
    await tree.load();

    await expect(tree.set('tenant-a', limits(99, 99, 99))).rejects.toThrow('the disk is full');

    // The declaration never reached the disk, so the tree must keep the limits
    // the restart will bring back — otherwise an operator who saw a failure
    // would still be enforcing the change they were told did not happen.
    expect(tree.list()['tenant-a']).toEqual(limits(4, 10, 20));
    expect(store.writes).toEqual([['tenant-a'], ['tenant-a']]);
  });

  it('AC-G43: a stored set that declares one scope twice stops the load', async () => {
    const path = file();
    const store = new JsonFileStore<{ scope: string; limits: QuotaLimits }>(path);
    await store.save([
      { scope: 't', limits: limits(1) },
      { scope: 't', limits: limits(2) },
    ]);

    await expect(new QuotaTree({ store }).load()).rejects.toThrow(/twice/);
  });

  it('AC-G44: a stored entry that is not an object stops the load', async () => {
    const path = file();
    const store = new JsonFileStore<{ scope: string; limits: QuotaLimits }>(path);
    await store.save([null as unknown as { scope: string; limits: QuotaLimits }]);

    await expect(new QuotaTree({ store }).load()).rejects.toThrow(/not an object/);
  });

  it('AC-G45: in-flight work is counted for the subtree, not only for its own scope', async () => {
    const tree = new QuotaTree();
    await tree.set('t', limits(8));
    await tree.set('t/a', limits(8));

    // A declared scope with nothing running reports zero, which is the number a
    // capacity dashboard shows before the first query arrives.
    expect(tree.inFlight('t')).toBe(0);

    const release = admit(tree, 't/a/b');

    // One unit of work, counted once in each declaration it has to pass: `t/a`
    // and `t`. A reader that asked about the leaf, or about a sibling, gets the
    // count of the declaration that binds it — which is the ceiling its next
    // admission would meet.
    expect(tree.inFlight('t')).toBe(1);
    expect(tree.inFlight('t/a')).toBe(1);
    expect(tree.inFlight('t/a/b')).toBe(1);
    expect(tree.inFlight('t/other')).toBe(1);

    release();
    expect(tree.inFlight('t')).toBe(0);
    expect(tree.inFlight('t/other')).toBe(0);
  });
});
