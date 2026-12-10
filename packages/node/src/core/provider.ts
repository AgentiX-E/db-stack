/**
 * provider.ts — Provider registry and lifecycle management.
 *
 * The Provider pattern is the central wiring mechanism for db-node.
 * Each interface category registers an implementation under a named key.
 * Consumers look up providers by interface token, not by import.
 *
 * This enables:
 *   1. Runtime-switchable implementations (e.g., SqlVecHealth ↔ GraphVecHealth)
 *   2. Test injection (Noop implementations registered in test setup)
 *   3. Lazy initialization (providers are created on first get())
 *   4. Lifecycle management (start/stop is orchestrated by the registry)
 *
 * @module @agentix-e/db-node/core/provider
 */

import type { ContractId, Decision, DecisionCandidate, DecisionReason, PrioritySource } from '@agentix-e/db-specs';

import {
  adjudicate,
  duplicateImplIds,
  effectivePriority,
  foreignContractEpochs,
  offerIdentity,
} from '../contract/adjudicator.js';
import type { ContractOffer } from '../contract/adjudicator.js';
import type { ContractCatalog } from '../contract/catalog.js';
import type { DecisionTrace } from '../contract/trace.js';
import type { EngineType, LifecyclePhase } from './types.js';

// ══════════════════════════════════════════════════════════════════════
//  Interface Tokens
// ══════════════════════════════════════════════════════════════════════

/**
 * A typed lookup key, keyed by a **string namespace**.
 *
 * The string is the ABI, and the instance is not. Two copies of this package hold
 * two different `InterfaceToken` classes, so a lookup that keyed on object identity
 * — or on a module-scope `Symbol()` — would find nothing in the second copy. The
 * namespace string is what lets both copies agree on which interface is being
 * asked for, which is the property the extension context depends on.
 *
 * The comment here used to say "unique symbol-based token", which was the opposite
 * of what the class does and of what it must do.
 *
 * Usage:
 * ```ts
 * const IHealthProbe = token<IHealthProbe>('health.probe');
 * const probe = registry.get(IHealthProbe);
 * ```
 */
export class InterfaceToken<T> {
  /** Human-readable namespace for debugging (e.g., 'health.probe'). */
  public readonly namespace: string;

  constructor(namespace: string) {
    this.namespace = namespace;
  }

  toString(): string {
    return `InterfaceToken(${this.namespace})`;
  }
}

/** Helper to create a typed interface token. */
export const token = <T>(namespace: string): InterfaceToken<T> => new InterfaceToken<T>(namespace);

// ══════════════════════════════════════════════════════════════════════
//  Provider Lifecycle
// ══════════════════════════════════════════════════════════════════════

/**
 * Provider lifecycle contract.
 *
 * Every provider registered in the registry optionally implements this
 * to allow the registry to orchestrate start/stop across all providers.
 */
export interface IProviderLifecycle {
  /** Unique provider identifier (e.g., 'health.graphvec'). */
  readonly providerId: string;

  /** Current lifecycle phase. */
  readonly phase: LifecyclePhase;

  /**
   * Start the provider. Called during registry.start().
   * Must be idempotent — safe to call multiple times.
   */
  start(): Promise<void>;

  /**
   * Stop the provider. Called during registry.stop().
   * Must be idempotent — safe to call multiple times.
   */
  stop(): Promise<void>;

  /**
   * Health check specific to this provider.
   * Returns null if everything is healthy.
   */
  getHealth(): { ok: boolean; message?: string } | null;
}

// ══════════════════════════════════════════════════════════════════════
//  Registration Entry
// ══════════════════════════════════════════════════════════════════════

interface RegistrationEntry<T> {
  /** The registered instance. */
  instance: T;
  /** Engine type this provider is for. */
  engineType: EngineType;
  /** Priority for conflict resolution (higher wins, default = 0). */
  priority: number;
  /** Provider name for diagnostics. */
  name: string;
  /**
   * Stable identity of this implementation inside its token.
   *
   * It is what a decision names when it picks one, and what two hosts compare when
   * they compare decisions. It defaults to the registration's `name`, then to the
   * provider's own `providerId`, then to the token — never to the registration index,
   * because an index is a property of the process and this field exists to be a
   * property of the deployment.
   */
  implId: string;
  /** The decision table this registration stated, when it stated one. */
  catalog: string | undefined;
  /** The configuration generation this registration was read at. */
  configEpoch: number;
  /** The deployment generation this implementation was built at. */
  globalEpoch: number;
  /** The contract version this implementation claims to serve. */
  contractVersion: string;
  /** The deployment generation this implementation was built against. */
  contractEpoch: number;
}

/**
 * The contract this registry's host serves.
 *
 * Extends `ContractOffer` rather than restating it: the offer is the same shape an
 * extension declares in its manifest, and a host that had two ways to say "I serve
 * `db-node.host` at 2.0.0" would eventually say two different things. The three extra
 * fields are the host's policy — which epoch it is on, how high a priority it admits,
 * and whether it will let an id break a tie.
 */
export interface ProviderHostContract extends ContractOffer {
  /** The deployment generation. A candidate at another epoch is refused, not outranked. */
  readonly contractEpoch: number;
  /**
   * The highest priority any registration may be given.
   *
   * A ceiling exists because a self-reported priority is a claim by the party being
   * ranked. A registry that has not been configured with one admits any number,
   * which is the pre-adjudication behaviour and is why the default is large rather
   * than small: adopting a ceiling is a decision a host makes, not a side effect of
   * upgrading this package.
   */
  readonly priorityCeiling: number;
  /** Whether an id may break a remaining tie. Off unless the host says otherwise. */
  readonly allowTieBreakById?: boolean;
  /** The decision table name. Defaults to the contract id. */
  readonly catalog?: string;
}

/** What a caller may say about one registration beyond the instance itself. */
export interface ProviderRegistrationOptions {
  /** Engine type this provider belongs to (default: 'custom'). */
  engineType?: EngineType;
  /** Priority for conflict resolution (default: 0, higher wins). */
  priority?: number;
  /** Human-readable name for diagnostics. */
  name?: string;
  /** Stable identity within the token (default: `name`, then the provider's id). */
  implId?: string;
  /** The decision table this registration belongs to. */
  catalog?: string;
  /** The configuration generation this registration was read at (default: 0). */
  configEpoch?: number;
  /** The deployment generation this implementation was built at (default: 0). */
  globalEpoch?: number;
  /** The contract version this implementation serves (default: the host's). */
  contractVersion?: string;
  /** The epoch this implementation was built against (default: the host's). */
  contractEpoch?: number;
}

/**
 * The span of a registration that a scoped registration must state.
 *
 * `registerScoped` exists for the caller that wants to be told when its registration
 * is ambiguous: it requires the two fields the adjudicator ranks and names by, so a
 * decision about that registration can never be a guess about which copy it was.
 */
export interface ProviderRegistrationScope extends ProviderRegistrationOptions {
  /** Stable identity within the token. Required here, optional in `register`. */
  readonly implId: string;
}

/** Options for a registry, all of them about the deployment rather than the process. */
export interface ProviderRegistryOptions {
  /** The contract this host serves. Absent means "this host states nothing". */
  readonly contract?: ProviderHostContract;
  /** Where decisions are kept, so an operator can ask what happened. */
  readonly trace?: DecisionTrace;
  /** Where declarations and implementations are described, for the control plane. */
  readonly catalog?: ContractCatalog;
}

/** One token's lookup counters, as `/control/usage` reports them. */
export interface ProviderUsage {
  readonly token: string;
  /** Lookups that produced a decision, refusals included. */
  readonly lookups: number;
  /** Lookups that answered `null` because nothing was ever registered. */
  readonly missing: number;
  /** Lookups that decided not to serve: a tie, a mismatch, or nothing registered. */
  readonly refusals: number;
  /** The reason of the last decision, or `null` before the first lookup. */
  readonly lastReason: DecisionReason | null;
  /** The id of the last decision, or `null` before the first lookup. */
  readonly lastDecisionId: string | null;
}

/** One registration as `/control/implementations` reports it. */
export interface ProviderImplementation {
  readonly token: string;
  readonly implId: string;
  readonly engineType: EngineType;
  readonly contractVersion: string;
  readonly effectivePriority: number;
  readonly prioritySource: PrioritySource;
  readonly selected: boolean;
}

interface UsageCounters {
  lookups: number;
  missing: number;
  refusals: number;
  lastReason: DecisionReason | null;
  lastDecisionId: string | null;
}

// ══════════════════════════════════════════════════════════════════════
//  Registry
// ══════════════════════════════════════════════════════════════════════

/**
 * Central provider registry for db-node.
 *
 * Manages lifecycle and lookup for all operation providers.
 * Follows the Service Locator pattern — but with typed tokens and
 * explicit lifecycle management rather than global mutable state.
 */
export class ProviderRegistry {
  /** Map of token → sorted registrations. */
  private _registrations = new Map<
    string, // token.namespace
    RegistrationEntry<unknown>[]
  >();

  /** Track lifecycle-managed providers with their registration priority. */
  private _lifecycleProviders = new Map<string, { provider: IProviderLifecycle; priority: number }>();

  /** Current registry lifecycle phase. */
  private _phase: LifecyclePhase = 'created';

  /** The contract this host serves, when it states one. */
  private _contract: ProviderHostContract | undefined;

  /** Where the decisions this registry made are kept, when a host supplied one. */
  private readonly _trace: DecisionTrace | undefined;

  /** Where declarations and implementations are described, when a host supplied one. */
  private readonly _catalog: ContractCatalog | undefined;

  /** Lookup counters per token, so `/control/usage` can answer without a trace replay. */
  private readonly _usage = new Map<string, UsageCounters>();

  constructor(options?: ProviderRegistryOptions) {
    this._contract = options?.contract;
    this._trace = options?.trace;
    this._catalog = options?.catalog;
  }

  // ── Contract ──────────────────────────────────────────────────────

  /**
   * Declare the contract this host serves.
   *
   * Late binding rather than a constructor argument in one case that matters: an
   * extension host learns its own contract while it is starting — from the manifest of
   * the copy that is running — which is after the registry it publishes to has been
   * constructed. The registry therefore has to be able to be told, once, and to refuse
   * a second, different answer, because two contracts on one registry is the state the
   * adjudicator exists to make impossible.
   */
  bindContract(contract: ProviderHostContract): this {
    if (this._contract !== undefined) {
      const current = this._contract;
      if (offerIdentity(current) !== offerIdentity(contract)) {
        throw new ProviderContractMismatchError(
          '-',
          `this registry already serves ${offerIdentity(current)}; ` +
            `it cannot also serve ${offerIdentity(contract)} — two contracts on one registry ` +
            'is the state the adjudicator exists to make impossible',
        );
      }
      return this;
    }
    this._contract = contract;
    return this;
  }

  /** The contract this host serves, or `undefined` when it states none. */
  get hostContract(): ProviderHostContract | undefined {
    return this._contract;
  }

  // ── Registration ──────────────────────────────────────────────────

  /**
   * Register a provider instance for the given interface token.
   *
   * @param iface - Interface token to register under.
   * @param instance - The provider implementation.
   * @param options - Registration options.
   */
  register<T>(iface: InterfaceToken<T>, instance: T, options?: ProviderRegistrationOptions): this {
    const namespace = iface.namespace;
    if (!this._registrations.has(namespace)) {
      this._registrations.set(namespace, []);
    }

    const entries = this._registrations.get(namespace)!;
    const providerId = this._isLifecycleManaged(instance) ? instance.providerId : undefined;
    const name = options?.name ?? providerId ?? namespace;
    const entry: RegistrationEntry<T> = {
      instance,
      engineType: options?.engineType ?? 'custom',
      priority: options?.priority ?? 0,
      name,
      implId: options?.implId ?? name,
      catalog: options?.catalog,
      configEpoch: options?.configEpoch ?? 0,
      globalEpoch: options?.globalEpoch ?? 0,
      contractVersion: options?.contractVersion ?? this._contract?.contractVersion ?? '0.0.0',
      contractEpoch: options?.contractEpoch ?? this.hostEpoch,
    };

    // Maintain descending priority order.
    entries.push(entry as RegistrationEntry<unknown>);
    entries.sort((a, b) => b.priority - a.priority);

    // If the instance is lifecycle-managed, track it with its priority so the
    // lifecycle phase can start/stop in the documented priority order.
    //
    // The id is the whole test: `providerId` is only ever set for a managed
    // instance, and a managed shape that names no id is a provider the phase
    // cannot report a failure for or stop by name. Tracking it under `undefined`
    // would start something nobody can then stop.
    if (providerId !== undefined) {
      this._lifecycleProviders.set(providerId, {
        provider: instance as unknown as IProviderLifecycle,
        priority: entry.priority,
      });
    }

    return this;
  }

  /**
   * Register a provider, refusing to shadow one that is already there.
   *
   * `register` is a lookup table's answer — it records both and returns the winner
   * from `get()` — and that is correct for a table. It is the wrong answer for a
   * caller that believes it is the only one: a second copy of a package registering
   * under the same token produces two entries, one of them unreachable, and the
   * caller never learns. This method is for that caller.
   *
   * @throws {ProviderDuplicateError} when the token already has a registration.
   */
  registerUnique<T>(
    iface: InterfaceToken<T>,
    instance: T,
    options?: {
      engineType?: EngineType;
      priority?: number;
      name?: string;
    },
  ): this {
    const existing = this._registrations.get(iface.namespace)?.[0];
    if (existing !== undefined) {
      throw new ProviderDuplicateError(iface.namespace, options?.name ?? iface.namespace, existing.name);
    }
    return this.register(iface, instance, options);
  }

  /**
   * Register a provider that states who it is.
   *
   * The difference from `register` is not the fields — it is the promise. A scoped
   * registration carries an `implId`, which is the name a decision selects and the
   * field two hosts compare; a registration that leaves it out is registered under its
   * `name`, and two unnamed registrations under one token then have one identity. That
   * is fine for a lookup table (a shadowed row is still a row) and wrong for a caller
   * that wants its refusal to say which copy of it is fighting with which.
   *
   * The runtime check is for JavaScript callers: the type already requires the field,
   * and a `undefined` reaching the decision would produce an id of `"undefined"`, which
   * is a name that names nothing.
   *
   * @throws {TypeError} when `implId` is absent or empty.
   */
  registerScoped<T>(iface: InterfaceToken<T>, instance: T, scope: ProviderRegistrationScope): this {
    if (typeof scope.implId !== 'string' || scope.implId.length === 0) {
      throw new TypeError(
        `registerScoped requires an implId for token "${iface.namespace}" — a registration that ` +
          'cannot be named cannot be selected, compared across hosts, or refused by name',
      );
    }
    return this.register(iface, instance, scope);
  }

  /**
   * Check if a registration exists for a given token.
   */
  has<T>(iface: InterfaceToken<T>): boolean {
    // The map's own question, because the map's own invariant answers it: a token
    // is present only while it has at least one registration. `register` creates
    // the list and fills it in one turn, and `unregister` removes the key rather
    // than emptying the list, so there is no empty list for a length check to
    // find — and a length check here would be asking the same question twice.
    return this._registrations.has(iface.namespace);
  }

  /**
   * The decision for a token, without throwing.
   *
   * Every lookup answers with a decision — including the refusals, which is the point:
   * a caller that catches an exception learns that something went wrong, while a caller
   * that reads a decision learns *what* went wrong, which candidates took part, and
   * which id a second host would have to reproduce to agree.
   */
  decisionFor<T>(iface: InterfaceToken<T>): Decision {
    return this.decide(iface.namespace);
  }

  /**
   * Get the instance the decision selects.
   *
   * A token with one registration answers without ranking it — a lone candidate never
   * outranked anything, and reporting it as a winner would be a small lie somebody
   * acts on. A token with two candidates at the same priority used to answer by
   * registration order, which is a property of this process; it now refuses, because
   * the only honest answer to "which of these equals" is that the deployment has not
   * said.
   *
   * @throws {ProviderNotFoundError} when nothing is registered.
   * @throws {ProviderTieError} when two candidates are equal and no tie-break was declared.
   * @throws {ProviderContractMismatchError} when a candidate is at another epoch.
   */
  get<T>(iface: InterfaceToken<T>): T {
    const { decision, winner } = this.resolveToken(iface.namespace);
    // One question, one branch: is there an entry to answer with? A decision that
    // selected something and an entry to answer with are produced together by
    // `resolveToken`, so asking about the entry is asking about both — and it is the
    // only form in which a future edit that breaks the pair fails at a refusal here
    // rather than at a caller holding a `undefined` it cannot explain. The refusal
    // itself is built in one place, from the reason the decision carries.
    if (winner !== undefined) return winner.instance as T;
    throw this.refusalFor(iface.namespace, decision);
  }

  /** The error a refused lookup deserves, chosen by the reason the decision records. */
  private refusalFor(namespace: string, decision: Decision): Error {
    if (decision.reason === 'E_TIE_BROKEN') return new ProviderTieError(namespace, decision);
    if (decision.reason === 'E_DUPLICATE_IMPL_ID') {
      return new ProviderDuplicateImplError(namespace, decision, duplicateImplIds(decision.candidates));
    }
    if (decision.reason === 'E_CONTRACT_MISMATCH') {
      return new ProviderContractMismatchError(
        namespace,
        `token "${namespace}" carries candidates at contract epoch ` +
          `${this.foreignEpochsOf(decision)}, and this host serves ${String(this.hostEpoch)}`,
        decision,
      );
    }
    return new ProviderNotFoundError(namespace);
  }

  /**
   * Every decision under one catalog name, in token order.
   *
   * A catalog is the deployment-level name a decision is filed under, and asking for
   * one is how an operator prints "what this host decided" and compares it with the
   * same print from another host. Tokens with no registration in that catalog are
   * absent rather than empty: a token that was never part of this table has no decision
   * to report, and an empty decision would claim it had one.
   */
  resolveByCatalog(catalog: string): readonly Decision[] {
    const decisions: Decision[] = [];
    for (const [namespace, entries] of this._registrations) {
      if (this.catalogOf(namespace, entries) !== catalog) continue;
      decisions.push(this.decide(namespace));
    }
    return decisions;
  }

  /**
   * Every decision under one token family, in token order.
   *
   * A "kind" is the first segment of a token's namespace — `health.probe` and
   * `health.readiness` are both `health` — so a caller can ask who serves a whole
   * family without knowing every token in it. The exact token `health` counts as its
   * own kind: a namespace with no dot is a family of one, and excluding it would make
   * `resolveByKind('health')` disagree with `resolveByCatalog` for no stated reason.
   */
  resolveByKind(kind: string): readonly Decision[] {
    const decisions: Decision[] = [];
    for (const namespace of this._registrations.keys()) {
      if (namespace !== kind && !namespace.startsWith(`${kind}.`)) continue;
      decisions.push(this.decide(namespace));
    }
    return decisions;
  }

  /**
   * The lookup counters, one row per token that has been registered.
   *
   * `missing` counts the lookups that found nothing, which is the number that matters
   * during an incident: a token looked up four hundred times and never registered is a
   * wiring defect, and a `refusals` count alone would report it as zero.
   */
  usage(): readonly ProviderUsage[] {
    const tokens = new Set<string>([...this._registrations.keys(), ...this._usage.keys()]);
    return [...tokens]
      .map((token) => [token, this.usageCounters(token)] as const)
      .map(([token, counters]) => ({
        token,
        lookups: counters.lookups,
        missing: counters.missing,
        refusals: counters.refusals,
        lastReason: counters.lastReason,
        lastDecisionId: counters.lastDecisionId,
      }));
  }

  /**
   * Get all registered instances for a token, ordered by priority (desc).
   *
   * Returns an empty array if none are registered (no throw).
   */
  getAll<T>(iface: InterfaceToken<T>): T[] {
    const entries = this._registrations.get(iface.namespace);
    if (!entries) return [];
    return entries.map((e) => e.instance as T);
  }

  /**
   * Remove all registrations for a given interface token.
   */
  unregister<T>(iface: InterfaceToken<T>): void {
    const removed = this._registrations.get(iface.namespace);
    this._registrations.delete(iface.namespace);
    // An unknown token is a no-op, and saying so once is more honest than giving
    // the loop below an empty list to walk: the two lines above already answered
    // "is there anything to remove".
    if (removed === undefined) return;

    // Lifecycle providers are tracked separately by providerId. Drop only the
    // entries whose instance is among the removed registrations — matching by
    // id could evict a still-registered provider that shares the same id.
    const removedInstances = new Set(removed.map((entry) => entry.instance));
    for (const [id, record] of this._lifecycleProviders) {
      if (removedInstances.has(record.provider)) this._lifecycleProviders.delete(id);
    }
  }

  /**
   * Clear all registrations.
   */
  clear(): void {
    this._registrations.clear();
    this._lifecycleProviders.clear();
  }

  // ── Registration helpers ──────────────────────────────────────────

  /**
   * Register multiple providers in a single call.
   * Useful for the engine bootstrap to register all its providers at once.
   */
  registerAll(
    registrations: Array<{
      token: InterfaceToken<unknown>;
      instance: unknown;
      engineType?: EngineType;
      priority?: number;
      name?: string;
    }>,
  ): this {
    for (const reg of registrations) {
      this.register(reg.token, reg.instance, {
        engineType: reg.engineType,
        priority: reg.priority,
        name: reg.name,
      });
    }
    return this;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  /**
   * Start all lifecycle-managed providers.
   * Providers are started in priority order (highest first).
   */
  async start(): Promise<void> {
    if (this._phase === 'started' || this._phase === 'starting') return;
    this._phase = 'starting';

    const errors: Array<{ id: string; error: Error }> = [];
    // A stable sort keeps registration order among equal priorities.
    const ordered = [...this._lifecycleProviders.entries()].sort((a, b) => b[1].priority - a[1].priority);
    for (const [id, record] of ordered) {
      try {
        await record.provider.start();
      } catch (err) {
        errors.push({
          id,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    }

    if (errors.length > 0) {
      // Still mark as started (partial failure) so other providers can be stopped.
      this._phase = 'started';
      throw new ProviderStartError(errors);
    }

    this._phase = 'started';
  }

  /**
   * Stop all lifecycle-managed providers.
   * Providers are stopped in reverse priority order (lowest first).
   */
  async stop(): Promise<void> {
    if (this._phase === 'stopped' || this._phase === 'stopping') return;
    this._phase = 'stopping';

    // Reverse first so equal priorities keep the historical reverse-registration
    // order; the stable sort then puts lowest priority first without disturbing ties.
    const providers = [...this._lifecycleProviders.entries()].reverse().sort((a, b) => a[1].priority - b[1].priority);
    const errors: Array<{ id: string; error: Error }> = [];
    for (const [id, record] of providers) {
      try {
        await record.provider.stop();
      } catch (err) {
        errors.push({
          id,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    }

    this._phase = 'stopped';

    if (errors.length > 0) {
      throw new ProviderStopError(errors);
    }
  }

  /**
   * Get the current lifecycle phase.
   */
  get phase(): LifecyclePhase {
    return this._phase;
  }

  /**
   * Get a summary of all registered providers.
   *
   * `shadowed` is the field a caller reads to learn that a row is not reachable:
   * `get()` returns the highest priority, and every other entry for that token is
   * still holding whatever it opened while nothing can look it up. Two rows with
   * one marked `shadowed` is the honest report; two identical rows was not.
   */
  getSummary(): Array<{ token: string; name: string; engineType: EngineType; shadowed: boolean }> {
    const result: Array<{
      token: string;
      name: string;
      engineType: EngineType;
      shadowed: boolean;
    }> = [];
    for (const [namespace, entries] of this._registrations) {
      entries.forEach((entry, index) => {
        result.push({
          token: namespace,
          name: entry.name,
          engineType: entry.engineType,
          shadowed: index > 0,
        });
      });
    }
    return result;
  }

  /**
   * Every registered implementation, with the priority it was actually given.
   *
   * This is the answer `/control/implementations` prints, and it is a *peek*: it ranks
   * the candidates without recording a lookup or a decision. An operator reading the
   * page must not change the numbers the page reports, which is what would happen if
   * reading usage went through the same counter as serving a request.
   */
  implementations(): readonly ProviderImplementation[] {
    const rows: ProviderImplementation[] = [];
    for (const [namespace, entries] of this._registrations) {
      const candidates = entries.map((entry) => this.candidateOf(entry));
      const decision = adjudicate({
        catalog: this.catalogOf(namespace, entries),
        contractId: this.contractIdForDecision(),
        contractEpoch: this._contract?.contractEpoch ?? 0,
        candidates,
        allowTieBreakById: this._contract?.allowTieBreakById === true,
      });
      entries.forEach((entry, index) => {
        const candidate = candidates[index]!;
        rows.push({
          token: namespace,
          implId: entry.implId,
          engineType: entry.engineType,
          contractVersion: entry.contractVersion,
          effectivePriority: candidate.effectivePriority,
          prioritySource: candidate.prioritySource,
          selected: decision.selected === entry.implId,
        });
      });
    }
    return rows;
  }

  // ── Private ───────────────────────────────────────────────────────

  /**
   * The decision table name.
   *
   * A host that states a contract gets its id; a host that states nothing still makes
   * decisions, and they are filed under `unstated` — a name no package can declare, so
   * a decision from such a host can never be mistaken for one from a host that did.
   */
  private get defaultCatalog(): string {
    return this._contract?.catalog ?? this._contract?.contractId ?? 'unstated';
  }

  /** The contract id a decision carries. Branded, because the type says so. */
  private contractIdForDecision(): ContractId {
    return (this._contract?.contractId ?? 'unstated') as ContractId;
  }

  /** The epoch this host serves, or `0` when it states none. */
  private get hostEpoch(): number {
    return this._contract?.contractEpoch ?? 0;
  }

  /** One decision, with its trace entry and usage counters updated. */
  private decide(namespace: string): Decision {
    return this.resolveToken(namespace).decision;
  }

  /**
   * One decision, and the registration it selected.
   *
   * The winner is answered by identity, not by name: a decision selects an id, and two
   * rows may share one — the adjudicator separates them by priority and then names the id
   * they both carry, which is why `IT251` has a case called "selects on priority even when
   * two rows share a name". Searching the token's entries for that id would then return
   * whichever row came first, so the pairing built here is what the answer is read from.
   *
   * The adjudicator's winner is the head of the order it returns, so the head *is* the
   * selected row whenever anything was selected. The map is keyed by the candidate or
   * `undefined`, and `undefined` is never a key — so a refusal needs no early return, only
   * the branch that says which candidate (if any) the decision points at.
   */
  private resolveToken(namespace: string): {
    decision: Decision;
    winner: RegistrationEntry<unknown> | undefined;
  } {
    const entries = this._registrations.get(namespace) ?? [];
    const counters = this.usageCounters(namespace);
    counters.lookups += 1;

    // One row per registration, built once: the candidate is what the adjudicator ranks,
    // the entry is what a caller receives and what the catalogue prints.
    const rows: Array<{ entry: RegistrationEntry<unknown>; candidate: DecisionCandidate }> = [];
    const owners = new Map<DecisionCandidate | undefined, RegistrationEntry<unknown>>();
    for (const entry of entries) {
      const candidate = this.candidateOf(entry);
      rows.push({ entry, candidate });
      owners.set(candidate, entry);
    }

    const decision = adjudicate({
      catalog: this.catalogOf(namespace, entries),
      contractId: this.contractIdForDecision(),
      contractEpoch: this.hostEpoch,
      candidates: rows.map((row) => row.candidate),
      allowTieBreakById: this._contract?.allowTieBreakById === true,
    });

    counters.lastReason = decision.reason;
    counters.lastDecisionId = decision.decisionId;
    if (decision.reason === 'E_NO_IMPLEMENTATION') counters.missing += 1;
    if (decision.selected === null) counters.refusals += 1;

    this._trace?.record(namespace, decision);
    this.publishImplementations(namespace, rows, decision);

    const winnerCandidate = decision.selected === null ? undefined : decision.candidates[0];
    return { decision, winner: owners.get(winnerCandidate) };
  }

  /**
   * One registration as the adjudicator sees it.
   *
   * The priority is the host's answer, not the registration's claim: `effectivePriority`
   * clamps it to the ceiling and says whether it was clamped, which is the difference
   * between a deployment that agrees on the number and two people who believe two.
   * A negative priority is admitted at zero for the same reason — a priority is a rank,
   * and there is no rank below the lowest one.
   */
  private candidateOf(entry: RegistrationEntry<unknown>): DecisionCandidate {
    const ceiling = this._contract?.priorityCeiling ?? Number.MAX_SAFE_INTEGER;
    const effective = effectivePriority({ declared: entry.priority, ceiling });
    return {
      implId: entry.implId,
      effectivePriority: effective.value,
      prioritySource: effective.source,
      configEpoch: entry.configEpoch,
      globalEpoch: entry.globalEpoch,
      contractVersion: entry.contractVersion,
      contractEpoch: entry.contractEpoch,
    };
  }

  /**
   * The decision table one token belongs to.
   *
   * A registration may file itself under a catalog, and a token whose registrations all
   * name the same one belongs to it. A token whose registrations name two different
   * tables, or none, belongs to the host's — which is a name an operator can still act
   * on, unlike a refusal to guess. Two tables under one token is a deployment mistake
   * the catalog reports as a warning rather than one this function hides.
   */
  private catalogOf(namespace: string, entries: readonly RegistrationEntry<unknown>[]): string {
    const stated = new Set<string>();
    for (const entry of entries) {
      if (entry.catalog !== undefined) stated.add(entry.catalog);
    }
    if (stated.size === 1) return [...stated][0]!;
    return this.defaultCatalog;
  }

  /** The counters for one token, created on first touch. */
  private usageCounters(namespace: string): UsageCounters {
    const existing = this._usage.get(namespace);
    if (existing !== undefined) return existing;
    const created: UsageCounters = { lookups: 0, missing: 0, refusals: 0, lastReason: null, lastDecisionId: null };
    this._usage.set(namespace, created);
    return created;
  }

  /** Keep the catalog's view of who implements what in step with the last decision. */
  private publishImplementations(
    namespace: string,
    rows: ReadonlyArray<{ entry: RegistrationEntry<unknown>; candidate: DecisionCandidate }>,
    decision: Decision,
  ): void {
    if (this._catalog === undefined) return;
    const contractId = this.contractIdForDecision();
    // Walk the pairing `resolveToken` built rather than pairing the entries with the
    // decision a second time: the entry carries `engineType`, the candidate carries the
    // priority the host actually ranked by, and they are one row. Re-deriving that here
    // meant a lookup that could miss and a fallback for a miss that could not happen.
    for (const { entry, candidate } of rows) {
      this._catalog.implement(contractId, {
        token: namespace,
        implId: candidate.implId,
        contractVersion: candidate.contractVersion,
        engineType: entry.engineType,
        effectivePriority: candidate.effectivePriority,
        prioritySource: candidate.prioritySource,
        selected: decision.selected === candidate.implId,
      });
    }
  }

  /**
   * The epochs a refused decision saw that this host does not serve.
   *
   * Listing only the foreign ones keeps the sentence readable and, more importantly,
   * keeps it about the candidates an operator has to remove: repeating the host's own
   * epoch among them suggests the host is part of the problem.
   */
  private foreignEpochsOf(decision: Decision): string {
    // Reached only for `E_CONTRACT_MISMATCH`, which a decision records only when a
    // candidate is at another epoch — so this list is never empty and the join is
    // the whole answer. A fallback here would be a second answer to a question the
    // caller already answered, and an unreachable one.
    return foreignContractEpochs(decision.candidates, this.hostEpoch).join(', ');
  }

  private _isLifecycleManaged(instance: unknown): instance is IProviderLifecycle {
    return (
      typeof instance === 'object' &&
      instance !== null &&
      'providerId' in instance &&
      'start' in instance &&
      'stop' in instance
    );
  }
}

// ══════════════════════════════════════════════════════════════════════
//  Errors
// ══════════════════════════════════════════════════════════════════════

/**
 * The brand every provider error carries, registered process-wide.
 *
 * `instanceof` is a check against a class object, and a class object belongs to one
 * copy of the module. In a deployment with two copies of this package, a
 * `ProviderNotFoundError` thrown by one copy is not an instance of the other copy's
 * class — so `err instanceof ProviderNotFoundError` is true in a one-copy install
 * and false in a two-copy one, which is the worst kind of check: it is right until
 * the day it matters.
 *
 * `Symbol.for` is a process-global registry, so both copies compute the same symbol
 * and both find the same brand. `isProviderError` is the check to use in shipped
 * code; `instanceof` remains correct inside a single module.
 */
export const PROVIDER_ERROR_BRAND: symbol = Symbol.for('@agentix-e/db-node/provider-error.v1');

/** Attach the cross-copy brand. Non-enumerable, so a JSON dump does not grow. */
function brand<T extends Error>(error: T): T {
  // `defineProperty` defaults `enumerable` to false; naming it made a property
  // that reads as a decision while the default already decided it.
  Object.defineProperty(error, PROVIDER_ERROR_BRAND, { value: true });
  return error;
}

/** Whether a thrown value is one of this package's errors, in any copy of it. */
export function isProviderError(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[PROVIDER_ERROR_BRAND] === true
  );
}

/** Base class for errors this registry throws. Branded, so identity survives copies. */
export class ProviderError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    brand(this);
  }
}

/** Thrown when get() is called for an unregistered token. */
export class ProviderNotFoundError extends ProviderError {
  constructor(namespace: string) {
    super('ProviderNotFoundError', `No provider registered for token: ${namespace}`);
  }
}

/**
 * Thrown by `registerUnique` when the token already has a registration.
 *
 * The message names all three things a reader needs: the token, who holds it, and
 * who tried. "Duplicate" on its own sends the reader to look for the wrong file.
 */
export class ProviderDuplicateError extends ProviderError {
  public readonly code = 'E_PROVIDER_DUPLICATE';

  constructor(token: string, incoming: string, existing: string) {
    super(
      'ProviderDuplicateError',
      `E_PROVIDER_DUPLICATE: "${incoming}" cannot be registered for token "${token}" — ` +
        `"${existing}" already holds it; two providers under one token means one of them ` +
        'is unreachable while still holding whatever it opened',
    );
  }
}

/**
 * Thrown by `get()` when two candidates are equal on every key the host ranks by.
 *
 * The message names the token and the tied implementations and then states the two
 * ways out, because a refusal an operator cannot act on is a bug report. It carries the
 * decision, so the caller that catches it can print the id a second host would have to
 * reproduce to agree — and so a support ticket can quote one string instead of a
 * description.
 */
export class ProviderTieError extends ProviderError {
  public readonly code = 'E_TIE_BROKEN';
  public readonly decision: Decision;

  constructor(token: string, decision: Decision) {
    const tied = decision.candidates.map((candidate) => candidate.implId).join(', ');
    super(
      'ProviderTieError',
      `E_TIE_BROKEN: "${token}" has ${String(decision.candidates.length)} implementations at the same ` +
        `priority (${tied}) and nothing separates them — give one a higher priority, or enable ` +
        '`allowTieBreakById` on this host if an id is a reason you accept; a tie resolved by ' +
        'registration order is a deployment that differs between processes',
    );
    this.decision = decision;
  }
}

/**
 * Thrown by `get()` when two registrations answer to one implementation id.
 *
 * A decision selects an id, so a candidate set with two rows under one id has no
 * selectable answer — the winner would be a row nobody could name afterwards. The usual
 * cause is two registrations of one provider left unnamed, which is why the message
 * names the id rather than the instance.
 */
export class ProviderDuplicateImplError extends ProviderError {
  public readonly code = 'E_DUPLICATE_IMPL_ID';
  public readonly decision: Decision;
  public readonly implIds: readonly string[];

  constructor(token: string, decision: Decision, implIds: readonly string[]) {
    super(
      'ProviderDuplicateImplError',
      `E_DUPLICATE_IMPL_ID: "${token}" registers ${String(implIds.length)} implementation id(s) more ` +
        `than once (${implIds.join(', ')}) — a decision selects an id, so two rows under one id leave ` +
        'no answer anybody could name; register them with distinct `name` or `implId` values',
    );
    this.decision = decision;
    this.implIds = implIds;
  }
}

/**
 * Thrown by `get()` when a candidate is at a contract epoch this host cannot rank.
 *
 * Not a tie-break: a candidate at another epoch is not a worse implementation, it is one
 * the host cannot reason about, and picking the local one would be choosing from a set
 * that does not share a contract.
 */
export class ProviderContractMismatchError extends ProviderError {
  public readonly code = 'E_CONTRACT_MISMATCH';
  public readonly decision: Decision | null;

  constructor(token: string, detail: string, decision?: Decision) {
    super('ProviderContractMismatchError', `E_CONTRACT_MISMATCH: ${token} — ${detail}`);
    this.decision = decision ?? null;
  }
}

/** Thrown when provider.start() fails for one or more providers. */ export class ProviderStartError extends ProviderError {
  public readonly failures: Array<{ id: string; error: Error }>;

  constructor(failures: Array<{ id: string; error: Error }>) {
    const msg = failures.map((f) => `[${f.id}] ${f.error.message}`).join('; ');
    super('ProviderStartError', `Provider start failed: ${msg}`);
    this.failures = failures;
  }
}

/** Thrown when provider.stop() fails for one or more providers. */
export class ProviderStopError extends ProviderError {
  public readonly failures: Array<{ id: string; error: Error }>;

  constructor(failures: Array<{ id: string; error: Error }>) {
    const msg = failures.map((f) => `[${f.id}] ${f.error.message}`).join('; ');
    super('ProviderStopError', `Provider stop failed: ${msg}`);
    this.failures = failures;
  }
}
