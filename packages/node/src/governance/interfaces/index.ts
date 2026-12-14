/**
 * The ports a governance component offers its host.
 *
 * Both are callback surfaces, not HTTP shapes: `packages/node` never assumes it
 * is the only caller. A data face asks the quota tree `admit` before it runs a
 * query; the control plane asks the same tree `list` and `set`. One object, two
 * audiences, and no possibility of the two disagreeing about what the limits are
 * — which is exactly the defect a second, parallel copy of the numbers produces.
 *
 * @module @agentix-e/db-node/governance
 */

export type {
  GovernanceOptions,
  GovernanceStore,
  PolicyDocument,
  QuotaAdmissionGuard,
  QuotaAdmissionGuardDecision,
  QuotaCost,
  QuotaDecision,
  QuotaLimits,
  QuotaRefusal,
  QuotaRefusalReason,
  ViewPolicy,
} from './types.js';

import type { QuotaCost, QuotaDecision, QuotaLimits, ViewPolicy } from './types.js';

/** The registered views of a node, and the policy attached to each. */
export interface IViewPolicyRegistry {
  /**
   * Read the store, replacing whatever is in memory.
   *
   * Called once by a host at start-up. Replacing rather than merging is
   * deliberate: a second call must produce the same set as a fresh process,
   * otherwise the answer to `GET /control/policies/views` would depend on how
   * many times the host happened to load.
   */
  load(): Promise<void>;
  /** Register a view, or replace the one already registered under that id. */
  put(view: ViewPolicy): Promise<{ readonly applied: true }>;
  /** Every registered view, ordered by `viewId`. */
  list(): readonly ViewPolicy[];
  /** One view, or `null`. */
  get(viewId: string): ViewPolicy | null;
}

/**
 * A tree of quota scopes.
 *
 * Scopes are `/`-separated paths, and a scope inherits from its nearest declared
 * ancestor, so `tenant-a/orders` sits inside `tenant-a` without restating its
 * numbers. Inheritance is resolved at read time, never copied at write time: a
 * parent whose limit is lowered through the control plane must bind its children
 * on the next admission, and a child that copied the numbers at start-up would
 * keep running on the old ones until it was restarted.
 */
export interface IQuotaTree {
  load(): Promise<void>;
  /** Declare or replace the limits of one scope. */
  set(scope: string, limits: QuotaLimits): Promise<{ readonly applied: true }>;
  /** Every declared scope, ordered by name. Inherited scopes are not listed. */
  list(): Readonly<Record<string, QuotaLimits>>;
  /** The limits that bind `scope`: its own, else the nearest declared ancestor's. */
  resolve(scope: string): QuotaLimits | null;
  /**
   * How much of the limit that binds `scope` is in use.
   *
   * Counted against the nearest declaration at or above `scope` — the ceiling an
   * admission through it would meet — so the answer for a leaf equals the answer
   * for the scope that actually carries its declaration. A scope with no
   * declaration anywhere above it reports zero: nothing is counted for it.
   */
  inFlight(scope: string): number;
  /**
   * Ask to run one unit of work.
   *
   * The answer is final: a refused unit has not touched the counters, so the
   * caller can retry without leaking a slot.
   */
  admit(scope: string, cost: QuotaCost): QuotaDecision;
}
