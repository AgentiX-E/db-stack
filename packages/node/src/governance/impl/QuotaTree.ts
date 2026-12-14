/**
 * A tree of quota scopes with inheritance and concurrency accounting.
 *
 * ## What "tree" buys over a flat map
 *
 * An operator declares `tenant-a` once with the capacity the tenant paid for,
 * and `tenant-a/reporting` with the smaller share that a reporting workload may
 * take. A flat map would force every scope to restate its ancestors' numbers,
 * and the first time somebody lowered `tenant-a` the children would keep running
 * on the old figure.
 *
 * Inheritance therefore happens at *read* time, per dimension, nearest ancestor
 * first. Nothing is copied into a child, so a parent's new limit binds its whole
 * subtree on the very next admission.
 *
 * ## Two kinds of limit
 *
 *  - `rows` and `bytes` bound one unit of work. Exceeding either is a property
 *    of the request, and the caller fixes it by asking for less.
 *  - `concurrency` bounds the subtree: a unit admitted through `tenant-a/x`
 *    occupies a slot in `tenant-a/x` *and* in `tenant-a`. That is what makes a
 *    parent limit a real ceiling rather than a suggestion, and it is why the
 *    counters are incremented along the ancestor chain rather than at the leaf.
 *
 * ## What it refuses to do
 *
 * Lowering a limit does not touch work already admitted. Aborting queries in
 * flight because an operator edited a number would turn a configuration change
 * into an outage that is much larger than the one the change was trying to
 * prevent. The new limit binds the next admission, and the subtree drains into it
 * by finishing what it started.
 *
 * @module @agentix-e/db-node/governance
 */

import type {
  GovernanceStore,
  QuotaAdmissionGuard,
  QuotaCost,
  QuotaDecision,
  QuotaLimits,
} from '../interfaces/types.js';
import type { IQuotaTree } from '../interfaces/index.js';
import { GovernanceError } from '../errors.js';
import { WriteQueue, ancestorsOf, assertLimit, assertScope, copy } from './support.js';

/** One declared scope, in the shape the store writes. */
interface Declaration {
  readonly scope: string;
  readonly limits: QuotaLimits;
}

/** The answer given when no scope on the chain declares anything. */
const UNLIMITED: QuotaDecision = { admitted: true, release: () => undefined };

export class QuotaTree implements IQuotaTree {
  private readonly scopes = new Map<string, QuotaLimits>();
  private readonly counters = new Map<string, number>();
  private readonly store: GovernanceStore<Declaration> | undefined;
  private readonly admissionGuard: QuotaAdmissionGuard | undefined;
  private readonly writes = new WriteQueue();

  constructor(
    options: { readonly store?: GovernanceStore<Declaration>; readonly admissionGuard?: QuotaAdmissionGuard } = {},
  ) {
    this.store = options.store;
    this.admissionGuard = options.admissionGuard;
  }

  async load(): Promise<void> {
    const rows = (await this.store?.load()) ?? [];
    const loaded = new Map<string, QuotaLimits>();
    for (const row of rows) {
      if (typeof row !== 'object' || row === null) {
        throw new GovernanceError('the stored quota set holds an entry that is not an object');
      }
      const scope = assertScope(row.scope);
      if (loaded.has(scope)) {
        throw new GovernanceError(`the stored quota set declares the scope "${scope}" twice`);
      }
      loaded.set(scope, acceptLimits(row.limits, scope));
    }
    this.scopes.clear();
    for (const [scope, limits] of loaded) this.scopes.set(scope, limits);
  }

  async set(scope: string, limits: QuotaLimits): Promise<{ readonly applied: true }> {
    const name = assertScope(scope);
    const accepted = acceptLimits(limits, name);
    const previous = this.scopes.get(name);
    this.scopes.set(name, accepted);
    try {
      await this.persist();
    } catch (error) {
      if (previous === undefined) this.scopes.delete(name);
      else this.scopes.set(name, previous);
      // A queued write serialises the map when it runs, so the write that failed
      // may have carried a later declaration that included this one. Rewriting
      // the restored set is what makes the file agree with the node again.
      void this.persist().catch(() => undefined);
      throw error;
    }
    return { applied: true };
  }

  list(): Readonly<Record<string, QuotaLimits>> {
    // Default comparator: code-unit order, so two nodes list the same scopes in
    // the same order whatever their locale is.
    const ordered: Record<string, QuotaLimits> = {};
    for (const scope of [...this.scopes.keys()].sort()) {
      ordered[scope] = copy(this.scopes.get(scope) as QuotaLimits);
    }
    return ordered;
  }

  resolve(scope: string): QuotaLimits | null {
    for (const candidate of ancestorsOf(assertScope(scope))) {
      const limits = this.scopes.get(candidate);
      if (limits !== undefined) return copy(limits);
    }
    return null;
  }

  inFlight(scope: string): number {
    // The number counted against the declaration that *binds* this scope, which
    // is the one an admission would be checked against. Reading `t/a/b` answers
    // with `t/a`'s count because that is the ceiling a request on `t/a/b` would
    // meet; reading a scope with no declaration above it answers zero, because
    // nothing is being counted for it at all.
    for (const candidate of ancestorsOf(assertScope(scope))) {
      if (this.scopes.has(candidate)) return this.counters.get(candidate) ?? 0;
    }
    return 0;
  }

  admit(scope: string, cost: QuotaCost): QuotaDecision {
    const name = assertScope(scope);
    const rows = assertLimit(cost.rows, 'rows', `the cost of "${name}"`);
    const bytes = assertLimit(cost.bytes, 'bytes', `the cost of "${name}"`);
    // The tenancy answer comes before any limits are read: a suspended tenant
    // must be refused even when it declared nothing (or declared room), and the
    // guard is asked once per admission with the root segment only.
    if (this.admissionGuard !== undefined) {
      const slash = name.indexOf('/');
      const root = slash === -1 ? name : name.slice(0, slash);
      const verdict = this.admissionGuard(root);
      if (!verdict.admitted) {
        return { admitted: false, reason: verdict.reason ?? 'E_QUOTA_GUARD' };
      }
    }
    const chain: ChainEntry[] = [];
    for (const candidate of ancestorsOf(name)) {
      const limits = this.scopes.get(candidate);
      if (limits !== undefined) chain.push({ scope: candidate, limits });
    }
    if (chain.length === 0) return UNLIMITED;

    // The nearest declaration bounds one unit of work...
    const nearest = chain[0] as ChainEntry;
    if (rows > nearest.limits.rows) return { admitted: false, reason: 'E_QUOTA_ROWS' };
    if (bytes > nearest.limits.bytes) return { admitted: false, reason: 'E_QUOTA_BYTES' };
    // ...and every declaration on the chain bounds the subtree's concurrency.
    for (const { scope: candidate, limits } of chain) {
      if ((this.counters.get(candidate) ?? 0) + 1 > limits.concurrency) {
        return { admitted: false, reason: 'E_QUOTA_CONCURRENCY' };
      }
    }

    // Validate, then take the slots. Every refusal above returned before this
    // loop ran, which is what lets a caller retry a refused unit without
    // leaking the capacity it never received.
    for (const { scope: candidate } of chain) {
      this.counters.set(candidate, (this.counters.get(candidate) ?? 0) + 1);
    }
    let holding = true;
    return {
      admitted: true,
      release: () => {
        if (!holding) return;
        holding = false;
        for (const { scope: candidate } of chain) {
          // Every candidate was incremented when this unit was admitted, so the
          // entry exists; reading it as a number rather than with a fallback
          // keeps a double release from being silently absorbed.
          this.counters.set(candidate, (this.counters.get(candidate) as number) - 1);
        }
      },
    };
  }

  private persist(): Promise<void> {
    const store = this.store;
    if (store === undefined) return Promise.resolve();
    // Read the set when the write runs, not when it is queued. Queuing an eager
    // snapshot would let a later declaration carry an earlier one that had
    // already been rolled back: the file would hold a scope this node had
    // refused, and the next restart would believe it.
    return this.writes.run(() =>
      store.save(
        [...this.scopes.keys()].sort().map((scope) => ({ scope, limits: copy(this.scopes.get(scope) as QuotaLimits) })),
      ),
    );
  }
}

/** One declared scope on an admission's ancestor chain, with the limits bound to it. */
interface ChainEntry {
  readonly scope: string;
  readonly limits: QuotaLimits;
}

function acceptLimits(limits: QuotaLimits, scope: string): QuotaLimits {
  if (typeof limits !== 'object' || limits === null) {
    throw new GovernanceError(`the limits of scope "${scope}" must be an object`);
  }
  return {
    concurrency: assertLimit(limits.concurrency, 'concurrency', `the limits of "${scope}"`),
    rows: assertLimit(limits.rows, 'rows', `the limits of "${scope}"`),
    bytes: assertLimit(limits.bytes, 'bytes', `the limits of "${scope}"`),
  };
}
