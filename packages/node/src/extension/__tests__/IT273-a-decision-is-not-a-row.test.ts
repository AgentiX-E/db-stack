/**
 * IT-273 — a decision is not a row, and a register cannot take one.
 *
 * Issue #4 measured the shape with three real processes and TLS between them: three
 * members, one `MirroredStore` over one shared location, and a budget of 60 written as an
 * ordinary read-modify-write. Each member read `taken = 0`, each computed `granted = 60`,
 * each wrote `taken = 60`. The store did what a last-writer-wins register does — it picked
 * one of three equal values — so the rows converged, `conflicts` was `0/0/0` on all three
 * members, and the deployment had authorised **180**. Convergence is not exclusion.
 *
 * The missing piece is a place that can say "this decision, and not that one", so this
 * iteration adds one: `IDecisionLog`, a port with `read` and an atomic `compareAndSet`, and
 * `MirroredStore.decide`, which reads *through the log*, computes, compares and sets, and
 * retries on a lost comparison. The cases below are the ones that can tell it from the
 * arrangement it replaces:
 *
 *   - a decision computed from a stale cell must produce the log's value, not the cell's —
 *     the single most direct way to fail if `decide` ever reads `get`;
 *   - two concurrent grants must total the cap, not twice it;
 *   - a log that cannot order must be reported as `E_NOT_ORDERED`, never replaced by a
 *     locally invented order;
 *   - a store without a log must not have `decide` at all, because "absent" is what the
 *     host's `storePolicy: 'require-decisions'` refuses a boot over.
 *
 * The log in these cases is a real implementation — a JSON-keyed map with one atomic
 * comparison — rather than a stub that answers what the case expects. It is 20 lines, and
 * every assertion below is about what the store does with it, not about what the case told
 * it to say.
 */

import { describe, expect, it, vi } from 'vitest';

import type { DecisionOutcome, IDecisionLog } from '@agentix-e/db-extension';

import type { IExtensionStore, IStoreBackend } from '../shared-store.js';
import {
  DecisionNotOrderedError,
  ExtensionHostError,
  MirroredStore,
  NOT_ORDERED,
  SharedStore,
  startExtensionHost,
} from '../index.js';

/** Structural equality over the JSON a log would carry, which is what a log compares. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * A log that orders decisions, with the semantics the port asks for.
 *
 * Values are serialised on the way in and parsed on the way out, because that is what any
 * log that is not this process's memory does — and it is what makes the comparison below
 * one between two *values* rather than two references.
 */
class OrderedLog implements IDecisionLog {
  readonly rows = new Map<string, string>();
  /** Every comparison, as `key: expect -> next`, so a case can read the loop it caused. */
  readonly comparisons: string[] = [];

  async read<T>(key: string): Promise<T | undefined> {
    const held = this.rows.get(key);
    return held === undefined ? undefined : (JSON.parse(held) as T);
  }

  async compareAndSet<T>(key: string, expect: T | undefined, next: T): Promise<DecisionOutcome<T>> {
    const held = this.rows.get(key);
    const current = held === undefined ? undefined : (JSON.parse(held) as T);
    this.comparisons.push(`${key}: ${JSON.stringify(current)} -> ${JSON.stringify(next)}`);
    if (!same(current, expect)) return { applied: false, value: current, attempts: 1 };
    this.rows.set(key, JSON.stringify(next));
    return { applied: true, value: next, attempts: 1 };
  }
}

/** A log that never accepts a comparison: the case for a bounded attempt budget. */
class AlwaysLoses implements IDecisionLog {
  calls = 0;

  async read<T>(): Promise<T | undefined> {
    return 0 as T;
  }

  async compareAndSet<T>(): Promise<DecisionOutcome<T>> {
    this.calls += 1;
    return { applied: false, value: 0 as T, attempts: 1 };
  }
}

/** A member that is not the place ordering happens: the code the port requires it to use. */
class FollowerLog implements IDecisionLog {
  async read<T>(): Promise<T | undefined> {
    throw Object.assign(new Error('member 2 is not the leader'), { code: NOT_ORDERED });
  }

  async compareAndSet<T>(): Promise<DecisionOutcome<T>> {
    throw Object.assign(new Error('member 2 is not the leader'), { code: NOT_ORDERED });
  }
}

/** A member that could read and lost the election before it could write: the other half. */
class DemotedLog implements IDecisionLog {
  async read<T>(): Promise<T | undefined> {
    return undefined;
  }

  async compareAndSet<T>(): Promise<DecisionOutcome<T>> {
    throw Object.assign(new Error('quorum lost between the read and the write'), { code: NOT_ORDERED });
  }
}

/** A refusal thrown as a plain object, which a transport written in a hurry will do. */
class PlainRefusalLog implements IDecisionLog {
  async read<T>(): Promise<T | undefined> {
    return undefined;
  }

  async compareAndSet<T>(): Promise<DecisionOutcome<T>> {
    // eslint-disable-next-line no-throw-literal -- the branch under test is the one that has to survive a refusal that is not an Error
    throw { code: NOT_ORDERED, message: 'not the ordering member' };
  }
}

/** A transport that fell over: not a refusal to order, and not this store's to relabel. */
class BrokenLog implements IDecisionLog {
  async read<T>(): Promise<T | undefined> {
    throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  }

  async compareAndSet<T>(): Promise<DecisionOutcome<T>> {
    throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  }
}

const privateStore = (): SharedStore => new SharedStore(Symbol.for(`IT273.${Math.random().toString(36).slice(2)}`));

/** A backend with nothing in it: these cases are about the log, not about rows. */
const backend = (rows = new Map<string, unknown>()): IStoreBackend => ({
  load: async () => Object.fromEntries(rows),
  put: async (key, value) => {
    rows.set(key, value);
  },
  remove: async (key) => {
    rows.delete(key);
  },
});

const storeWith = (log: IDecisionLog, attempts?: number): MirroredStore =>
  new MirroredStore(privateStore(), backend(), {
    writer: 'node-a',
    clock: { next: () => ({ wall: 1000n, logical: 0, by: 'node-a' }), observe: () => undefined },
    log,
    ...(attempts === undefined ? {} : { decisionAttempts: attempts }),
  });

describe('AC 4 — the capability is the log, and a store without one has no decision path', () => {
  it('a store built without a log has no decide, and a store built with one has it', () => {
    const plain = new MirroredStore(privateStore(), backend());
    const ordered = storeWith(new OrderedLog());

    // Not "a method that throws": `undefined` is the answer the boot policy reads, and a
    // method that threw would make every store look capable until the first grant.
    expect(plain.decide).toBeUndefined();
    expect(typeof ordered.decide).toBe('function');
  });

  it('refuses a boot that requires ordered decisions when the store has no log', async () => {
    const importModule = vi.fn(async () => ({ activate: () => 'activated' }));
    const attempt = startExtensionHost({
      host: { name: 'node-1', version: '1.0.0' },
      extensions: [{ name: 'ext-budget', entry: '/app/ext/index.js' }],
      memberOf: { kind: 'cluster', name: 'orders' },
      storePolicy: 'require-decisions',
      store: new MirroredStore(privateStore(), backend()),
      io: { readSource: async () => 'exports.activate = () => 1;', importModule },
    });

    await expect(attempt).rejects.toBeInstanceOf(ExtensionHostError);
    await expect(attempt).rejects.toMatchObject({ code: 'E_SHARED_STORE_NOT_ORDERED' });
    await expect(attempt).rejects.toThrow(/IDecisionLog/);
    expect(importModule).not.toHaveBeenCalled();
  });

  it('refuses a process store too, and names the missing log rather than the scope', async () => {
    const attempt = startExtensionHost({
      host: { name: 'node-1', version: '1.0.0' },
      extensions: [{ name: 'ext-budget', entry: '/app/ext/index.js' }],
      memberOf: { kind: 'cluster', name: 'orders' },
      storePolicy: 'require-decisions',
      store: new SharedStore(Symbol.for(`IT273.policy.${Math.random().toString(36).slice(2)}`)),
      io: { readSource: async () => 'exports.activate = () => 1;', importModule: async () => ({}) },
    });

    await expect(attempt).rejects.toMatchObject({ code: 'E_SHARED_STORE_NOT_ORDERED' });
  });

  it('boots a member whose store can order, and hands the extension a decide it can call', async () => {
    const log = new OrderedLog();
    const started = await startExtensionHost({
      host: { name: 'node-1', version: '1.0.0' },
      extensions: [{ name: 'ext-budget', entry: '/app/ext/index.js' }],
      memberOf: { kind: 'cluster', name: 'orders' },
      storePolicy: 'require-decisions',
      store: storeWith(log),
      io: {
        readSource: async () => 'exports.activate = () => 1;',
        importModule: async () => ({
          activate: async (context: { store: IExtensionStore }) => {
            const outcome = await context.store.decide!<number>('quota', (held) => (held ?? 0) + 4);
            return outcome.value;
          },
        }),
      },
    });

    expect((started.started[0]?.activation as number | undefined) ?? 0).toBe(4);
    expect(log.rows.get('quota')).toBe('4');
  });
});

describe('AC 3 — the decision is computed from the log, not from the cell', () => {
  it('reads the log even when this process holds an older row', async () => {
    const log = new OrderedLog();
    log.rows.set('quota:taken', '100');
    const store = storeWith(log);
    // The cell says 7. A decision computed from it would grant 4 against a cap that is 96
    // short; the log says 100, and the decision has to be the log's.
    store.set('quota:taken', 7);
    await store.flush();

    const outcome = await store.decide!<number>('quota:taken', (held) => (held ?? 0) + 4);

    expect(outcome).toMatchObject({ applied: true, value: 104, attempts: 1 });
    expect(log.rows.get('quota:taken')).toBe('104');
    // A decision is not a row: the cell is untouched, because writing the decided value
    // there would make two members' cells agree by accident and disagree for real.
    expect(store.get('quota:taken')).toBe(7);
  });

  it('two concurrent grants of the cap total the cap, not twice it', async () => {
    const log = new OrderedLog();
    const store = storeWith(log);
    // What the deployment told each client, carried inside the decision so the answer to
    // "how much was issued" is the log's ordered value rather than a local tally.
    interface Ledger {
      readonly taken: number;
      readonly give: number;
    }
    const grant = (n: number): Promise<DecisionOutcome<Ledger>> =>
      store.decide!<Ledger>('quota:taken', (held) => {
        const taken = held?.taken ?? 0;
        const give = Math.max(0, Math.min(n, 60 - taken));
        return { taken: taken + give, give };
      });

    const outcomes = await Promise.all([grant(60), grant(60)]);
    const issued = outcomes.reduce((total, outcome) => total + (outcome.applied ? (outcome.value?.give ?? 0) : 0), 0);

    // Both members read `undefined` and both computed 60. The first comparison ordered it;
    // the second lost, re-read the winner, and computed a grant of 0 — issued is 60, and
    // the second client is told so rather than being handed a second budget.
    expect(issued).toBe(60);
    expect(outcomes.map((outcome) => outcome.attempts)).toEqual([1, 2]);
    expect(log.comparisons).toEqual([
      'quota:taken: undefined -> {"taken":60,"give":60}',
      // The second member's proposal, compared against a value it never saw and refused:
      // this line is the 180 the register used to authorise, now visible as a lost compare.
      'quota:taken: {"taken":60,"give":60} -> {"taken":60,"give":60}',
      'quota:taken: {"taken":60,"give":60} -> {"taken":60,"give":0}',
    ]);
  });

  it('calls compute with the winning value after a lost comparison', async () => {
    const log = new OrderedLog();
    log.rows.set('quota:taken', '10');
    const store = storeWith(log);
    const seen: Array<number | undefined> = [];

    // A log whose first comparison loses to a peer's write that landed between the read
    // and the compare — the interleaving this loop exists for.
    let lost = false;
    const interleaved: IDecisionLog = {
      read: <T>(key: string) => log.read<T>(key),
      compareAndSet: async <T>(key: string, expect: T | undefined, next: T): Promise<DecisionOutcome<T>> => {
        if (!lost) {
          lost = true;
          log.comparisons.push(`${key}: disputed`);
          log.rows.set(key, '20');
          return { applied: false, value: 20 as T, attempts: 1 };
        }
        return log.compareAndSet(key, expect, next);
      },
    };
    const contested = new MirroredStore(privateStore(), backend(), { log: interleaved });

    const outcome = await contested.decide!<number>('quota:taken', (held) => {
      seen.push(held);
      return (held ?? 0) + 1;
    });

    expect(seen).toEqual([10, 20]);
    expect(outcome).toMatchObject({ applied: true, value: 21, attempts: 2 });
  });
});

describe('AC 3/6 — a log that cannot order says so, and one that is broken is not relabelled', () => {
  it('reports E_NOT_ORDERED as a typed error that keeps the cause and the key', async () => {
    const store = storeWith(new FollowerLog());

    const attempt = store.decide!<number>('quota:taken', (held) => (held ?? 0) + 1);

    await expect(attempt).rejects.toBeInstanceOf(DecisionNotOrderedError);
    await expect(attempt).rejects.toMatchObject({ code: NOT_ORDERED, key: 'quota:taken' });
    await expect(attempt).rejects.toThrow(/member 2 is not the leader/);
  });

  it('forwards the leader and the site a refusal names, so a caller retries in a field', async () => {
    // The two shapes a deployment produces: a cluster names the member that orders, and a
    // federation names the site that owns the key. Issue #5 measured both living one level
    // down on `cause`, where a retry loop cannot read them.
    const cluster = storeWith({
      read: async <T>() => undefined as T | undefined,
      compareAndSet: async <T>() => {
        throw Object.assign(new Error('this member does not order decisions; the leader is 7'), {
          code: NOT_ORDERED,
          leaderId: 7,
        });
      },
    } as IDecisionLog);
    const federation = storeWith({
      read: async <T>() => undefined as T | undefined,
      compareAndSet: async <T>() => {
        throw Object.assign(new Error("not ordered: site 'dc-b' owns 'quota:taken'"), {
          code: NOT_ORDERED,
          site: 'dc-b',
        });
      },
    } as IDecisionLog);

    await expect(cluster.decide!<number>('quota:taken', () => 1)).rejects.toMatchObject({ leaderId: 7, site: null });
    await expect(federation.decide!<number>('quota:taken', () => 1)).rejects.toMatchObject({
      leaderId: null,
      site: 'dc-b',
    });
  });

  it('answers null for both fields when the refusal is not an object at all', () => {
    // A class a caller can construct, so its own guard is asserted rather than assumed: a
    // cause that is not an object names nothing, and "absent" is null rather than a string.
    const error = new DecisionNotOrderedError('quota:taken', 'a refusal carried as text', { cause: 'not ordered' });

    expect(error.leaderId).toBeNull();
    expect(error.site).toBeNull();
  });

  it('reports a refusal that arrives at the comparison, not only at the read', async () => {
    const store = storeWith(new DemotedLog());

    const attempt = store.decide!<number>('quota:taken', () => 1);

    // A member that could read and lost its quorum before the write is the shape a real
    // deployment produces, and the refusal has to reach the caller as the same error.
    await expect(attempt).rejects.toBeInstanceOf(DecisionNotOrderedError);
    await expect(attempt).rejects.toThrow(/quorum lost between the read and the write/);
  });

  it('describes a refusal that was not thrown as an Error, rather than printing [object Object]', async () => {
    const store = storeWith(new PlainRefusalLog());

    const attempt = store.decide!<number>('quota:taken', () => 1);

    await expect(attempt).rejects.toBeInstanceOf(DecisionNotOrderedError);
    await expect(attempt).rejects.toThrow(/not the ordering member/);
    await expect(attempt).rejects.not.toThrow(/\[object Object\]/);
  });

  it('falls back to the value itself when the refusal carries no message at all', async () => {
    const store = storeWith({
      read: async <T>() => undefined as T | undefined,
      compareAndSet: async <T>() => {
        // eslint-disable-next-line no-throw-literal -- same branch, and this one has no message to fall back on
        throw { code: NOT_ORDERED };
      },
    } as IDecisionLog);

    await expect(store.decide!<number>('quota:taken', () => 1)).rejects.toThrow(/refused: \[object Object\]/);
  });

  it('lets a transport failure through unchanged, because it is the transport', async () => {
    const store = storeWith(new BrokenLog());

    const attempt = store.decide!<number>('quota:taken', (held) => (held ?? 0) + 1);

    await expect(attempt).rejects.toMatchObject({ code: 'ECONNRESET' });
    await expect(attempt).rejects.not.toBeInstanceOf(DecisionNotOrderedError);
  });

  it('gives up after the attempt budget and reports the value that won', async () => {
    const log = new AlwaysLoses();
    const store = storeWith(log, 3);

    const outcome = await store.decide!<number>('quota:taken', (held) => (held ?? 0) + 1);

    expect(outcome).toEqual({ applied: false, value: 0, attempts: 3 });
    expect(log.calls).toBe(3);
  });
});
