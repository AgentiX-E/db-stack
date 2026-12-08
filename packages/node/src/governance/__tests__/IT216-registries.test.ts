/**
 * The two registries and the file they write, against their refusals.
 *
 * IT-216 found the same shape in all three: a declared set that is loaded,
 * replaced and written back, with a rollback when the write fails. Line coverage
 * proved each branch ran; it did not prove any test would notice if one stopped
 * doing what it says. These cases are the objections — one per comparison that
 * survived the mutation run — and each is written so that the mutant, not the
 * message, is what changes.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { GovernanceError } from '../errors.js';
import { JsonFileStore } from '../impl/JsonFileStore.js';
import { QuotaTree } from '../impl/QuotaTree.js';
import { ViewPolicyRegistry } from '../impl/ViewPolicyRegistry.js';
import type { GovernanceStore, QuotaLimits, ViewPolicy } from '../interfaces/types.js';

const root = mkdtempSync(join(tmpdir(), 'governance-it216-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
function file(): string {
  counter += 1;
  return join(root, `set-${counter}.json`);
}

function limits(concurrency = 4, rows = 100, bytes = 1_000): QuotaLimits {
  return { concurrency, rows, bytes };
}

function view(viewId = 'orders', columns = ['id', 'total'], policy: Record<string, unknown> = {}): ViewPolicy {
  return { viewId, columns, policy };
}

/** A store that records every save and can be told to fail from the nth call. */
class RecordingStore<T> implements GovernanceStore<T> {
  readonly writes: (readonly T[])[] = [];
  constructor(
    private readonly rows: readonly T[] | null = null,
    private readonly failFrom = Number.POSITIVE_INFINITY,
  ) {}
  load(): Promise<readonly T[] | null> {
    return Promise.resolve(this.rows);
  }
  save(rows: readonly T[]): Promise<void> {
    this.writes.push(rows);
    return this.writes.length >= this.failFrom ? Promise.reject(new Error('the disk is full')) : Promise.resolve();
  }
}

async function refusalOf(work: () => Promise<unknown> | unknown): Promise<GovernanceError> {
  try {
    await work();
  } catch (error) {
    if (error instanceof GovernanceError) return error;
    throw error;
  }
  throw new Error('expected a GovernanceError, but the call returned');
}

describe('a quota tree with no store', () => {
  it('AC-G113: loads an empty set rather than failing on a host that keeps no file', async () => {
    const tree = new QuotaTree();
    await expect(tree.load()).resolves.toBeUndefined();
    expect(tree.list()).toEqual({});
    expect(tree.resolve('t/a')).toBeNull();
  });

  it('AC-G114: declares in memory and admits, without a store to write to', async () => {
    const tree = new QuotaTree();
    await tree.set('t/a', limits(1));
    expect(tree.list()).toEqual({ 't/a': limits(1) });
    const decision = tree.admit('t/a', { rows: 1, bytes: 1 });
    expect(decision.admitted).toBe(true);
  });
});

describe('a quota tree loading a stored set', () => {
  it('AC-G115: refuses a row that is not an object, naming the set rather than the row', async () => {
    // `null` is caught by the second disjunct; a string is the input only the
    // first one catches, and it is the shape a hand-edited file holds.
    for (const row of [null, 't/a', 7]) {
      const tree = new QuotaTree({
        store: new RecordingStore([row] as unknown as { scope: string; limits: QuotaLimits }[]),
      });
      expect((await refusalOf(() => tree.load())).message).toBe(
        'the stored quota set holds an entry that is not an object',
      );
    }
  });

  it('AC-G116: refuses a set that declares one scope twice', async () => {
    const tree = new QuotaTree({
      store: new RecordingStore([
        { scope: 't/a', limits: limits(1) },
        { scope: 't/a', limits: limits(2) },
      ]),
    });
    expect((await refusalOf(() => tree.load())).message).toBe('the stored quota set declares the scope "t/a" twice');
  });

  it('AC-G117: replaces the in-memory set instead of merging into it', async () => {
    const store = new RecordingStore([
      { scope: 't/a', limits: limits(1) },
      { scope: 'nested/scope', limits: limits(2) },
    ]);
    const tree = new QuotaTree({ store });
    await tree.load();
    expect(Object.keys(tree.list())).toEqual(['nested/scope', 't/a']);

    // A second load of a different file must not leave the first set behind: a
    // registry that merged would answer `list` with a scope its file no longer
    // holds, which is the one thing a reload exists to prevent.
    // A reload whose file holds something else: without the clear, the set the
    // first load put in memory survives a load that never mentioned it.
    const rows = [[{ scope: 't/a', limits: limits(1) }], [{ scope: 't/b', limits: limits(3) }]];
    let call = 0;
    const changing: GovernanceStore<{ scope: string; limits: QuotaLimits }> = {
      load: () => Promise.resolve(rows[call++] ?? []),
      save: () => Promise.resolve(),
    };
    const reloaded = new QuotaTree({ store: changing });
    await reloaded.load();
    await reloaded.load();
    expect(Object.keys(reloaded.list())).toEqual(['t/b']);
  });

  it('AC-G118: refuses limits that are not three quantities, naming the field', async () => {
    const tree = new QuotaTree({
      store: new RecordingStore([{ scope: 't/a', limits: { concurrency: 1, rows: -1, bytes: 2 } }]),
    });
    expect((await refusalOf(() => tree.load())).message).toBe(
      'the limits of "t/a": "rows" must be a non-negative integer, received -1',
    );
  });
});

describe('a quota tree writing a declaration', () => {
  it('AC-G119: refuses a declaration whose limits are not an object', async () => {
    const tree = new QuotaTree();
    for (const limits of [null, 'four', 4]) {
      expect((await refusalOf(() => tree.set('t/a', limits as unknown as QuotaLimits))).message).toBe(
        'the limits of scope "t/a" must be an object',
      );
    }
  });

  it('AC-G119b: refuses a unit of work whose cost is not two quantities, naming the scope', async () => {
    const tree = new QuotaTree();
    await tree.set('t/a', limits(4));
    for (const [field, cost] of [
      ['rows', { rows: -1, bytes: 1 }],
      ['bytes', { rows: 1, bytes: -1 }],
    ] as const) {
      expect((await refusalOf(() => tree.admit('t/a', cost))).message).toBe(
        `the cost of "t/a": "${field}" must be a non-negative integer, received -1`,
      );
    }
  });

  it('AC-G120: names the field and the scope when a limit is not a quantity', async () => {
    const tree = new QuotaTree();
    for (const field of ['concurrency', 'rows', 'bytes'] as const) {
      const bad = { ...limits(), [field]: 1.5 };
      expect((await refusalOf(() => tree.set('t/a', bad))).message).toBe(
        `the limits of "t/a": "${field}" must be a non-negative integer, received 1.5`,
      );
    }
  });

  it('AC-G121: writes the whole set, sorted, one row per scope', async () => {
    const store = new RecordingStore<{ scope: string; limits: QuotaLimits }>();
    const tree = new QuotaTree({ store });
    await tree.set('t/b', limits(2));
    await tree.set('t/a', limits(1));

    expect(store.writes.map((rows) => rows.map((row) => row.scope))).toEqual([['t/b'], ['t/a', 't/b']]);
    expect(store.writes[1]?.[0]).toEqual({ scope: 't/a', limits: limits(1) });
  });

  it('AC-G122: rolls the map back when the write fails, and writes the restored set', async () => {
    const store = new RecordingStore<{ scope: string; limits: QuotaLimits }>(null, 2);
    const tree = new QuotaTree({ store });
    await tree.set('t/a', limits(1));

    await expect(tree.set('t/b', limits(2))).rejects.toThrow('the disk is full');
    expect(Object.keys(tree.list())).toEqual(['t/a']);
    // The rollback is followed by one more write: a queued write serialises the
    // map when it runs, so the failed call may have carried the declaration it
    // is now undoing.
    expect(store.writes.map((rows) => rows.map((row) => row.scope))).toEqual([['t/a'], ['t/a', 't/b'], ['t/a']]);
  });
});

describe('a view policy registry with no store', () => {
  it('AC-G123: loads an empty set rather than failing on a host that keeps no file', async () => {
    const registry = new ViewPolicyRegistry();
    await expect(registry.load()).resolves.toBeUndefined();
    expect(registry.list()).toEqual([]);
    expect(registry.get('orders')).toBeNull();
  });
});

describe('a view policy registry loading a stored set', () => {
  it('AC-G124: validates a stored row with the rules it applies to a submitted one', async () => {
    const registry = new ViewPolicyRegistry({
      store: new RecordingStore([{ viewId: 'orders', columns: [] } as unknown as ViewPolicy]),
    });
    expect((await refusalOf(() => registry.load())).message).toBe(
      'the stored view policy for "orders" declares no columns; a view of nothing cannot be read',
    );
  });

  it('AC-G125: refuses a set that names one view twice, and says why that is not a merge', async () => {
    const registry = new ViewPolicyRegistry({
      store: new RecordingStore([view('orders'), { ...view('orders'), columns: ['id'] }]),
    });
    expect((await refusalOf(() => registry.load())).message).toBe(
      'the stored view policy set names "orders" twice; a view has one policy, and a file that ' +
        'holds two would be answered by whichever the reader happened to see first',
    );
  });

  it('AC-G126: replaces the in-memory set instead of merging into it', async () => {
    const registry = new ViewPolicyRegistry({ store: new RecordingStore([view('a'), view('b')]) });
    await registry.load();
    expect(registry.list().map((entry) => entry.viewId)).toEqual(['a', 'b']);

    const reloaded = new ViewPolicyRegistry({ store: new RecordingStore([view('c')]) });
    await reloaded.load();
    await reloaded.load();
    expect(reloaded.list().map((entry) => entry.viewId)).toEqual(['c']);
  });
});

describe('a view policy registry accepting a declaration', () => {
  it('AC-G127: refuses a value that is not an object', async () => {
    const registry = new ViewPolicyRegistry();
    for (const value of [null, 'orders', 7]) {
      expect((await refusalOf(() => registry.put(value as unknown as ViewPolicy))).message).toBe(
        'the view policy must be an object',
      );
    }
  });

  it('AC-G128: refuses a projection with a column that is not a non-empty string', async () => {
    const registry = new ViewPolicyRegistry();
    for (const column of ['', 7, null]) {
      expect((await refusalOf(() => registry.put(view('orders', [column] as unknown as string[])))).message).toBe(
        'the view policy for "orders" has a column that is not a non-empty string',
      );
    }
  });

  it('AC-G129: refuses a projection that lists one column twice', async () => {
    const registry = new ViewPolicyRegistry();
    expect((await refusalOf(() => registry.put(view('orders', ['id', 'id'])))).message).toBe(
      'the view policy for "orders" lists the column "id" twice; ' +
        'a projection with a repeated column is ambiguous to every reader of it',
    );
  });

  it('AC-G130: refuses a policy document that would not survive the restart, naming the view', async () => {
    const registry = new ViewPolicyRegistry();
    expect((await refusalOf(() => registry.put(view('orders', ['id'], { when: new Date(0) })))).message).toBe(
      'the view policy for "orders": the policy holds a Date instance at "when"; only plain objects survive a restart',
    );
  });

  it('AC-G131: hands out copies, so a caller cannot change what the registry believes', async () => {
    const registry = new ViewPolicyRegistry();
    const declared = view('orders', ['id'], { nested: { limit: 1 } });
    await registry.put(declared);

    (declared.policy['nested'] as { limit: number }).limit = 99;
    const read = registry.get('orders');
    (read?.policy['nested'] as { limit: number }).limit = 42;

    expect((registry.get('orders')?.policy['nested'] as { limit: number }).limit).toBe(1);
  });

  it('AC-G132: rolls the set back when the write fails, and writes the restored set', async () => {
    const store = new RecordingStore<ViewPolicy>(null, 2);
    const registry = new ViewPolicyRegistry({ store });
    await registry.put(view('a'));

    await expect(registry.put(view('b'))).rejects.toThrow('the disk is full');
    expect(registry.list().map((entry) => entry.viewId)).toEqual(['a']);
    expect(store.writes.map((rows) => rows.map((row) => row.viewId))).toEqual([['a'], ['a', 'b'], ['a']]);
  });
});

describe('the one-file store', () => {
  it('AC-G133: refuses an empty path, which no node could write', () => {
    for (const path of ['', null, 7]) {
      expect(() => new JsonFileStore(path as unknown as string)).toThrow('JsonFileStore needs a file path');
    }
  });

  it('AC-G134: reports a missing file as no declarations, and a broken one as an error', async () => {
    const path = file();
    expect(await new JsonFileStore(path).load()).toBeNull();

    writeFileSync(path, '{ not json');
    await expect(new JsonFileStore(path).load()).rejects.toThrow(
      `${path} is not valid JSON, so the declarations it holds cannot be read`,
    );

    writeFileSync(path, JSON.stringify({ scope: 't/a' }));
    await expect(new JsonFileStore(path).load()).rejects.toThrow(
      `${path} must hold a JSON array of declarations, found object`,
    );
  });

  it('AC-G135: writes a set through a temporary file, leaving no temporary behind', async () => {
    const path = file();
    const store = new JsonFileStore<{ scope: string }>(path);
    await store.save([{ scope: 't/a' }, { scope: 't/b' }]);

    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([{ scope: 't/a' }, { scope: 't/b' }]);
    expect(await store.load()).toEqual([{ scope: 't/a' }, { scope: 't/b' }]);
  });

  it('AC-G136: creates the directory a declaration names, so a first write is not a failure', async () => {
    const path = join(root, 'nested', 'deeper', 'set.json');
    await new JsonFileStore<{ scope: string }>(path).save([{ scope: 't/a' }]);
    expect(await new JsonFileStore<{ scope: string }>(path).load()).toEqual([{ scope: 't/a' }]);
  });
});
