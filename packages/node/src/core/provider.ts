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

  // ── Registration ──────────────────────────────────────────────────

  /**
   * Register a provider instance for the given interface token.
   *
   * @param iface - Interface token to register under.
   * @param instance - The provider implementation.
   * @param options - Registration options.
   */
  register<T>(
    iface: InterfaceToken<T>,
    instance: T,
    options?: {
      /** Engine type this provider belongs to (default: 'custom'). */
      engineType?: EngineType;
      /** Priority for conflict resolution (default: 0, higher wins). */
      priority?: number;
      /** Human-readable name for diagnostics. */
      name?: string;
    },
  ): this {
    const namespace = iface.namespace;
    if (!this._registrations.has(namespace)) {
      this._registrations.set(namespace, []);
    }

    const entries = this._registrations.get(namespace)!;
    const entry: RegistrationEntry<T> = {
      instance,
      engineType: options?.engineType ?? 'custom',
      priority: options?.priority ?? 0,
      name: options?.name ?? namespace,
    };

    // Maintain descending priority order.
    entries.push(entry as RegistrationEntry<unknown>);
    entries.sort((a, b) => b.priority - a.priority);

    // If the instance is lifecycle-managed, track it with its priority so the
    // lifecycle phase can start/stop in the documented priority order.
    if (this._isLifecycleManaged(instance)) {
      const lifecycle = instance as unknown as IProviderLifecycle;
      this._lifecycleProviders.set(lifecycle.providerId, {
        provider: lifecycle,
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
   * Check if a registration exists for a given token.
   */
  has<T>(iface: InterfaceToken<T>): boolean {
    const entries = this._registrations.get(iface.namespace);
    return entries !== undefined && entries.length > 0;
  }

  /**
   * Get the highest-priority registered instance for the token.
   *
   * @throws {ProviderNotFoundError} if no registration exists.
   */
  get<T>(iface: InterfaceToken<T>): T {
    const entries = this._registrations.get(iface.namespace);
    if (!entries || entries.length === 0) {
      throw new ProviderNotFoundError(iface.namespace);
    }
    // Highest priority is first (sorted descending).
    return entries[0]!.instance as T;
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
    const removed = this._registrations.get(iface.namespace) ?? [];
    this._registrations.delete(iface.namespace);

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

  // ── Private ───────────────────────────────────────────────────────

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
  Object.defineProperty(error, PROVIDER_ERROR_BRAND, { value: true, enumerable: false });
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

/** Thrown when provider.start() fails for one or more providers. */
export class ProviderStartError extends ProviderError {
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
