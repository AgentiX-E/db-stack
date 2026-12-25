/**
 * The published contract an extension author codes against.
 *
 * An extension is loaded by a host, and the host's implementation package is one an
 * extension **may not import**: a second import is a second module scope, a second
 * registry and a second store, and the loader refuses the module before evaluating
 * it. That refusal is only reasonable if the things an extension legitimately needs
 * are available somewhere else — this package.
 *
 * Three properties are deliberate:
 *
 *   - **no runtime code.** Every export is a type. The package installs nothing and
 *     evaluates nothing, so an extension cannot accidentally take a dependency on a
 *     behaviour.
 *   - **no workspace dependencies.** The contract cannot drift from a package it
 *     imports, because it imports none. The host's own types extend these, which
 *     makes the host the side that has to keep up — the correct direction.
 *   - **no engine vocabulary.** Nothing here mentions an interface token, a registry
 *     implementation or a transport. The context a host hands over carries those, and
 *     their types live with the host.
 *
 * ```ts
 * import type { ExtensionModule, ExtensionStorePort } from '@agentix-e/db-extension';
 *
 * interface HostContext {
 *   readonly host: ExtensionHostIdentity;
 *   readonly store: ExtensionStorePort;
 * }
 *
 * export const ext: ExtensionModule<HostContext> = {
 *   activate(context) {
 *     context.store.set('ext.ready', context.host.version);
 *     return { slot: 'ext.ready' };
 *   },
 * };
 * ```
 *
 * @module @agentix-e/db-extension
 */

/** Who is loading, and who is being loaded. */
export interface ExtensionHostIdentity {
  readonly name: string;
  readonly version: string;
}

/**
 * What one ordered decision came to.
 *
 * `applied` is the answer to "may this decision stand": a decision that loses a race is
 * not an error, it is a caller that has to look at `value` and decide again — and the
 * value it reads is the one the log ordered, not the one the caller computed.
 *
 * `attempts` is how many comparisons it took. One is the uncontended case; a number
 * above one is two callers that wanted the same key at the same time, which is the fact
 * a budget's operator wants in a metric rather than in a stack trace.
 */
export interface DecisionOutcome<T> {
  /** Whether the log ordered the value this call proposed. */
  readonly applied: boolean;
  /** What the log holds after the call: the proposed value when applied, the winner otherwise. */
  readonly value: T | undefined;
  /** Comparisons made. More than one means the decision was contended. */
  readonly attempts: number;
}

/**
 * A log that orders decisions, as distinct from a register that stores rows.
 *
 * The distinction is the whole of issue #4. A last-writer-wins register answers "which
 * of these two writes is the value", and two members that each read `0`, each compute
 * `60`, and each write `60` have written **one** row: the register converges, reports no
 * conflict, and the deployment has authorised 120. A budget is not a row, it is a
 * decision, and a decision needs a place that can say "this one, and not that one".
 *
 * Three rules an implementation has to keep, and the reason each one is stated here
 * rather than left to the implementer:
 *
 *   - **`compareAndSet` is atomic with respect to every other caller.** Not "eventually
 *     consistent" and not "serialised by the store's queue": two calls that overlap may
 *     not both see the same `expect` and both apply.
 *   - **A refusal is not an exception.** Losing the comparison returns
 *     `{ applied: false }` with the winning value; an exception is reserved for "this
 *     log cannot order anything right now", which is a different statement and the one a
 *     caller must not mistake for contention.
 *   - **An implementation that cannot order says so.** A member that is not the leader,
 *     or a site that has no route to the site that is, throws an error whose `code` is
 *     `E_NOT_ORDERED` — never a locally invented order, because a local order is the
 *     defect this interface exists to prevent, spelled with more confidence.
 *
 * `expect` is a value rather than a predicate on purpose: a predicate cannot cross a
 * wire, and the implementations that matter here are on the far side of one.
 */
export interface IDecisionLog {
  /**
   * The value this log has ordered for a key, read through the log.
   *
   * Not a cell read. A store's `get` answers from the copy this process holds, which is
   * what makes it fast and what makes a decision taken on it wrong; this call has to
   * reach whatever orders the log, so it is asynchronous and it may fail.
   */
  read<T>(key: string): Promise<T | undefined>;
  /**
   * Order `next` for `key` exactly when the log's current value is `expect`.
   *
   * A missing key is `undefined`, which is also what `read` returns for it, so the first
   * decision on a key compares against `undefined` rather than against a sentinel.
   */
  compareAndSet<T>(
    key: string,
    expect: T | undefined,
    next: T,
  ): Promise<DecisionOutcome<T>>;
}

/**
 * The key/value surface an extension may rely on, and nothing more.
 *
 * Synchronous by design: an extension reads and writes while a function of its own
 * is running, and an `await` on every access would turn a cache lookup into a
 * scheduling decision, putting a remote store's latency into a code path the
 * extension author never wrote.
 *
 * Synchronous does not mean per-process. A host that needs rows to agree across
 * nodes backs this port with a transport; the extension's code does not change.
 *
 * `T` is the value type the caller reads as. It is a convenience, not a guarantee:
 * the store holds what other copies put in it.
 */
export interface ExtensionStorePort {
  /**
   * What the rows are shared across: this process, or the hosts that use it.
   *
   * `process` is the default store: two copies of a package inside one process reach the
   * same cell, and nothing crosses a process boundary — so a budget of 60 kept in it is
   * 60 per member of a cluster, not 60 for the cluster. `shared` is a store a host backed
   * with a transport, where a row written by one member is a row the others read. The
   * distinction is on the port because a caller that cannot see it will read a number
   * that is too large and never learn why.
   */
  readonly scope: "process" | "shared";
  /** Number of rows currently held. */
  readonly size: number;
  /** The package versions that have written through this store, in stable order. */
  readonly writers: readonly string[];
  /**
   * Read a row from the copy this process holds. Returns `undefined` for a key that was
   * never written.
   *
   * A cell read, and the distinction matters once `scope` is `shared`: this answers with
   * the value the process last *applied* — from `hydrate`, from a feed, or from a write of
   * its own — and never reaches the shared location to ask what it holds now. A read used
   * as the input to a decision is a read that has to be fresh, and freshness here is
   * `await hydrate()` or a decision through `decide`; a budget computed from `get` without
   * either is a budget per process, whatever `scope` says.
   */
  get<T>(key: string): T | undefined;
  /**
   * Take one ordered decision about a key: read through the log, compute, compare and set.
   *
   * Present only when the host handed out a store that can order decisions — a
   * `MirroredStore` constructed with an `IDecisionLog`. Absent means this store can
   * converge rows and cannot order decisions, which is a real difference and not a
   * missing feature: `undefined` here is what the host's `storePolicy:
   * 'require-decisions'` refuses at boot rather than discovering at the first grant.
   *
   * The callback runs in this process; the comparison happens wherever the log does. That
   * split is why `compute` takes the value the log read rather than closing over
   * `store.get`: the value a decision is computed from is the log's, and a callback that
   * read the cell would reintroduce the defect with better ergonomics.
   */
  decide?<T>(
    key: string,
    compute: (current: T | undefined) => T,
  ): Promise<DecisionOutcome<T>>;
  /** Write a row and return this store, so writers can chain. */
  set<T>(key: string, value: T): this;
  /** Whether a row exists, without materialising its value. */
  has(key: string): boolean;
  /** Remove a row; `false` when there was nothing to remove. */
  delete(key: string): boolean;
  /** Every key held, in stable order. */
  keys(): readonly string[];
  /** Record that a copy at this version wrote through the store. */
  markWriter(version: string): this;
  /** Drop every row and every writer. A restarted host must not count the old ones. */
  clear(): void;
}

/**
 * The phases a host can drive an extension through after it is installed.
 *
 * `load` prepares a version in standby without serving traffic; `start` turns it
 * on; `stop` releases what serving opened; `unload` releases what standby opened
 * and leaves the installed files in place for a later load. Installation and
 * removal belong to the host's lifecycle manager, not to the module.
 */
export type ExtensionLifecyclePhase = "load" | "start" | "stop" | "unload";

/** The kinds of host resource an extension may ask the host to track and release. */
export type ExtensionResourceKind =
  "pool" | "handle" | "timer" | "subscription" | "other";

/**
 * One resource an extension opens, handed to the host so the host can close it
 * on stop, unload or restart even when the module's own cleanup path is missed.
 */
export interface ExtensionResource {
  /** Unique within one version and phase; the handle a later release names. */
  readonly name: string;
  readonly kind: ExtensionResourceKind;
  /** Close the resource. Must be safe to call once; the host calls it at most once. */
  readonly release: () => void | Promise<void>;
}

/** One resource currently held by a phase scope. */
export interface ExtensionResourceView {
  readonly name: string;
  readonly kind: ExtensionResourceKind;
  /** The lifecycle phase whose scope the resource was registered in. */
  readonly phase: ExtensionLifecyclePhase;
  /** When it was registered, on the host's clock. */
  readonly registeredAt: number;
}

/** One resource release that failed, with the reason the host recorded. */
export interface ExtensionResourceFailure {
  readonly name: string;
  readonly message: string;
}

/** The outcome of releasing every resource a scope holds. */
export interface ExtensionResourceRelease {
  readonly released: readonly string[];
  readonly failures: readonly ExtensionResourceFailure[];
}

/**
 * The resource registry a lifecycle hook closes over.
 *
 * The host binds one registry to a slot, a version and a phase. Registering a
 * resource makes the host responsible for releasing it when that phase ends, so
 * a pool, timer or handle released through this port cannot be forgotten on an
 * error path the module did not anticipate.
 */
export interface ExtensionResourceRegistryPort {
  /** Track one resource; a duplicate name or a closed scope is refused. */
  register(resource: ExtensionResource): void;
  /** Release one named resource; `false` when it was not held. */
  release(name: string): Promise<boolean>;
  /** Release every resource still held, in reverse registration order. */
  releaseAll(): Promise<ExtensionResourceRelease>;
  /** Resources currently held by this scope. */
  list(): readonly ExtensionResourceView[];
  /** How many resources this scope holds. */
  readonly size: number;
}

/**
 * What every lifecycle hook receives besides the host's context.
 *
 * `resources` belongs to the half of the lifecycle the phase names: `load` and
 * `unload` share the standby scope, `start` and `stop` share the serving scope.
 * A resource registered during `load` survives `stop` and is released by
 * `unload`; a resource registered during `start` is released by `stop` (and by
 * a restart before it registers the replacements).
 */
export interface ExtensionLifecycleScope {
  readonly slotId: string;
  readonly version: string;
  /** The phase whose hook is running. */
  readonly phase: ExtensionLifecyclePhase;
  readonly resources: ExtensionResourceRegistryPort;
}

/**
 * What an extension module exports.
 *
 * `activate` is called once per start, with the host's context, before the host
 * serves its first request. What it returns is recorded and handed back to the
 * host, which is how an extension exposes the slot it took without a second
 * registry.
 *
 * The optional hooks around it are the coarse lifecycle contract: `beforeLoad`
 * / `load` / `afterLoad` prepare a version in standby, `beforeStart` /
 * `afterStart` bracket `activate`, `beforeStop` / `afterStop` bracket
 * `deactivate`, and `beforeUnload` / `unload` / `afterUnload` release standby
 * state. A host that drives them through its lifecycle manager passes a
 * {@link ExtensionLifecycleScope} so every resource the hook opens can be
 * registered and released deterministically. A host that calls only `activate`
 * and `deactivate` remains correct: every new hook is optional.
 *
 * Generic over the context because the context carries the host's own registries,
 * whose types are implementation detail and cannot live in a package that must stay
 * dependency-free. A host publishes the context type it hands out; an author writes
 * `ExtensionModule<ThatContext>`.
 */
export interface ExtensionModule<TContext> {
  activate(context: TContext): unknown;
  /**
   * Release what `activate` opened when the host retires or stops this version.
   *
   * Optional: a version whose resources are process-lifetime has nothing to release.
   * The host calls it once, after the last live reference has drained, with the same
   * context and activation it handed out. A rejection is reported by the host as a
   * release failure; the lease has already moved on.
   */
  deactivate?(context: TContext, activation: unknown): void | Promise<void>;
  /** Run before the module's standby `load` hook. */
  beforeLoad?(
    context: TContext,
    scope: ExtensionLifecycleScope,
  ): void | Promise<void>;
  /** Prepare standby state for a loaded version. */
  load?(context: TContext, scope: ExtensionLifecycleScope): unknown;
  /** Run after the module's standby `load` hook, with what it returned. */
  afterLoad?(
    context: TContext,
    scope: ExtensionLifecycleScope,
    loaded: unknown,
  ): void | Promise<void>;
  /** Run before `activate`. */
  beforeStart?(
    context: TContext,
    scope: ExtensionLifecycleScope,
  ): void | Promise<void>;
  /** Run after `activate`, with what it returned. */
  afterStart?(
    context: TContext,
    scope: ExtensionLifecycleScope,
    activation: unknown,
  ): void | Promise<void>;
  /** Run before `deactivate`, with the activation it will release. */
  beforeStop?(
    context: TContext,
    scope: ExtensionLifecycleScope,
    activation: unknown,
  ): void | Promise<void>;
  /** Run after `deactivate`. */
  afterStop?(
    context: TContext,
    scope: ExtensionLifecycleScope,
  ): void | Promise<void>;
  /** Run before the module's `unload` hook. */
  beforeUnload?(
    context: TContext,
    scope: ExtensionLifecycleScope,
  ): void | Promise<void>;
  /** Release standby state; the installed files remain for a later load. */
  unload?(
    context: TContext,
    scope: ExtensionLifecycleScope,
  ): void | Promise<void>;
  /** Run after the module's `unload` hook. */
  afterUnload?(
    context: TContext,
    scope: ExtensionLifecycleScope,
  ): void | Promise<void>;
}
