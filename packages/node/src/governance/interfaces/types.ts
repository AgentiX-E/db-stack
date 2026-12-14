/**
 * The vocabulary of the declarative governance plane.
 *
 * A running node has two kinds of state. Most of it the node owns: buffers,
 * log positions, caches. Two kinds a *human* owns — which views exist and what
 * may be read through them, and how much work each scope may do at once — and
 * those two are declared through the control plane and read by the data path on
 * every request. They live here rather than in `control/ports.ts` because the
 * control plane only *exposes* them: the definition has to survive the removal
 * of HTTP, so that a host that calls the registry directly and a client that
 * calls `PUT /control/policies/views` are talking about the same object.
 *
 * `control/ports.ts` re-exports these types for its port signatures, so there is
 * one `ViewPolicy` in the build rather than a copy per layer.
 *
 * @module @agentix-e/db-node/governance
 */

/**
 * An operator-supplied policy document.
 *
 * Deliberately opaque: this package carries policies, it does not interpret
 * them. What a row filter means is the data face's business. What this package
 * does insist on is that the document *is* JSON, because the document has to
 * survive a restart through a file, and a value that cannot be serialised would
 * be silently dropped on the way out — an operator would set a policy, see it
 * accepted, and get a different one back after a restart.
 */
export type PolicyDocument = Readonly<Record<string, unknown>>;

/** One view, the columns it projects, and the policy attached to it. */
export interface ViewPolicy {
  /** Stable identifier, addressed by `PUT /control/policies/views/{viewId}`. */
  readonly viewId: string;
  /** The projected columns, in the order the view declares them. */
  readonly columns: readonly string[];
  /** Opaque policy document, as supplied. */
  readonly policy: PolicyDocument;
}

/**
 * The three limits one quota scope declares.
 *
 * All three are required together. A scope that named only `rows` would leave a
 * reader guessing whether the missing `concurrency` meant "unlimited" or "ask my
 * parent", and the two answers differ by an outage.
 */
export interface QuotaLimits {
  /** Units of work this scope may run at once, summed over its subtree. */
  readonly concurrency: number;
  /** Largest single unit of work, in rows, admitted through this scope. */
  readonly rows: number;
  /** Largest single unit of work, in bytes, admitted through this scope. */
  readonly bytes: number;
}

/** What one unit of work costs. */
export interface QuotaCost {
  readonly rows: number;
  readonly bytes: number;
}

/**
 * Which limit a unit of work exceeded.
 *
 * The three are separate because the operator's next move differs: rows means
 * "narrow the query", bytes means "project fewer columns", and concurrency means
 * "wait" — the only one of the three that clears on its own.
 */
export type QuotaRefusal = 'E_QUOTA_CONCURRENCY' | 'E_QUOTA_ROWS' | 'E_QUOTA_BYTES';

/**
 * A refusal reason: one of the built-in limits, a host guard's own code (for
 * example `E_TENANT_SUSPENDED`), or `E_QUOTA_GUARD` when the guard refuses
 * without naming one.
 */
export type QuotaRefusalReason = QuotaRefusal | string;

/**
 * What an admission guard answers for one root scope.
 *
 * `reason` is carried into the refusal unchanged so a host can name the
 * tenancy state the caller met; omitted, the refusal is `E_QUOTA_GUARD`.
 */
export interface QuotaAdmissionGuardDecision {
  readonly admitted: boolean;
  readonly reason?: string;
}

/**
 * A host-injected tenancy check, consulted once per `admit()` with the root
 * segment of the scope before any limits are read.
 *
 * `QuotaTree` is registry-free: it knows limits, not tenants. Without this port a
 * suspended tenant and a tenant that never existed were admitted whenever no
 * declaration refused them, which left the tenancy answer to every call site.
 */
export type QuotaAdmissionGuard = (rootScope: string) => QuotaAdmissionGuardDecision;

/**
 * The answer to `admit`.
 *
 * An admitted unit carries its own `release`. The caller must call it exactly
 * once when the work finishes; calling it twice is a no-op rather than a second
 * refund, because a double release would hand the same slot to two units of work
 * and quietly admit one more than the operator allowed.
 */
export type QuotaDecision =
  | { readonly admitted: true; readonly release: () => void }
  | { readonly admitted: false; readonly reason: QuotaRefusalReason };

/**
 * A whole-set snapshot store.
 *
 * Deliberately not per-row. A registry whose rows are written one at a time can
 * be caught between two of them, and the artifact of that is a policy set that
 * never existed — the same shape as the torn snapshot that four independent
 * durable commits produced in the cluster package. Saving the whole set in one
 * call makes the tear impossible by construction rather than by care: the store
 * is free to implement it as a single rename, and the two shipped stores do.
 *
 * `load()` answers `null` for "nothing was ever stored", which is a different
 * thing from "the stored set is empty": the first is a fresh node, the second is
 * an operator who removed every declaration, and a node that conflated them
 * would be unable to tell a lost file from an empty one.
 */
export interface GovernanceStore<T> {
  load(): Promise<readonly T[] | null>;
  save(rows: readonly T[]): Promise<void>;
}

/** Constructor options shared by the two registries. */
export interface GovernanceOptions<T> {
  /** Where the declarations live across restarts. Absent means memory only. */
  readonly store?: GovernanceStore<T>;
}
