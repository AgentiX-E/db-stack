/**
 * IT-396 — per-scope tracking of the resources an extension opens.
 *
 * A lifecycle hook opens pools, handles, timers or subscriptions and registers
 * each with the scope it was handed. The host then owns the release: `stop`
 * releases the serving scope, `unload` releases the standby scope, and a failed
 * hook releases whatever it registered before the failure reached the caller.
 * Registrations are released in reverse order, once each, and a release that
 * throws becomes a failure entry instead of stopping the remaining releases.
 *
 * Pure in-process state: no timers, no sockets, no engine vocabulary.
 *
 * @module @agentix-e/db-node/extension
 */

import type {
  ExtensionLifecyclePhase,
  ExtensionResource,
  ExtensionResourceFailure,
  ExtensionResourceRegistryPort,
  ExtensionResourceRelease,
  ExtensionResourceView,
} from '@agentix-e/db-extension';

/** Why a registration was refused. */
export type ExtensionResourceErrorCode = 'E_RESOURCE_SCOPE_CLOSED' | 'E_RESOURCE_DUPLICATE';

/** A resource could not be registered on the scope it named. */
export class ExtensionResourceError extends Error {
  readonly code: ExtensionResourceErrorCode;
  readonly slotId: string;
  declare readonly resourceName?: string;

  constructor(
    code: ExtensionResourceErrorCode,
    slotId: string,
    message: string,
    options: { readonly cause?: unknown; readonly resourceName?: string } = {},
  ) {
    super(message, options);
    this.name = 'ExtensionResourceError';
    this.code = code;
    this.slotId = slotId;
    if (options.resourceName !== undefined) this.resourceName = options.resourceName;
  }
}

/** One resource as the host reports it: the extension's fields plus the version. */
export interface ExtensionTrackedResource extends ExtensionResourceView {
  readonly version: string;
}

interface TrackedResource {
  readonly view: ExtensionResourceView;
  readonly release: () => void | Promise<void>;
}

/** One (slot, version, phase) registry handed to a lifecycle hook. */
class PhaseScope implements ExtensionResourceRegistryPort {
  private readonly entries = new Map<string, TrackedResource>();
  private closed = false;

  constructor(
    readonly slotId: string,
    readonly version: string,
    readonly phase: ExtensionLifecyclePhase,
    private readonly clock: () => number,
  ) {}

  register(resource: ExtensionResource): void {
    if (this.closed) {
      throw new ExtensionResourceError(
        'E_RESOURCE_SCOPE_CLOSED',
        this.slotId,
        `cannot register "${resource.name}" on a released ${this.phase} scope of ${this.slotId}@${this.version}`,
        { resourceName: resource.name },
      );
    }
    if (this.entries.has(resource.name)) {
      throw new ExtensionResourceError(
        'E_RESOURCE_DUPLICATE',
        this.slotId,
        `resource "${resource.name}" is already registered on the ${this.phase} scope of ${this.slotId}@${this.version}`,
        { resourceName: resource.name },
      );
    }
    this.entries.set(resource.name, {
      view: { name: resource.name, kind: resource.kind, phase: this.phase, registeredAt: this.clock() },
      release: resource.release,
    });
  }

  list(): readonly ExtensionResourceView[] {
    return [...this.entries.values()].map((entry) => entry.view);
  }

  get size(): number {
    return this.entries.size;
  }

  async release(name: string): Promise<boolean> {
    const entry = this.entries.get(name);
    if (entry === undefined) return false;
    this.entries.delete(name);
    await entry.release();
    return true;
  }

  async releaseAll(): Promise<ExtensionResourceRelease> {
    return this.close();
  }

  /** Stop accepting registrations and release everything still held, newest first. */
  async close(): Promise<ExtensionResourceRelease> {
    this.closed = true;
    const pending = [...this.entries.entries()].reverse();
    this.entries.clear();
    const released: string[] = [];
    const failures: ExtensionResourceFailure[] = [];
    for (const [name, entry] of pending) {
      try {
        await entry.release();
        released.push(name);
      } catch (cause) {
        failures.push({ name, message: cause instanceof Error ? cause.message : String(cause) });
      }
    }
    return { released, failures };
  }

  tracked(): readonly ExtensionTrackedResource[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.view, version: this.version }));
  }
}

export interface ExtensionResourceTrackerOptions {
  /** Clock used for `registeredAt`; `Date.now` when omitted. */
  readonly now?: () => number;
}

/**
 * Tracks live extension resources per slot, version and phase.
 *
 * A scope is created on first use and removed when released; asking for the
 * same `(slot, version, phase)` after a release yields a fresh, open scope so a
 * restart registers its replacements instead of failing against a closed one.
 */
export class ExtensionResourceTracker {
  private readonly scopes = new Map<string, PhaseScope>();
  private readonly clock: () => number;

  constructor(options: ExtensionResourceTrackerOptions = {}) {
    this.clock = options.now ?? Date.now;
  }

  private key(slotId: string, version: string, phase: ExtensionLifecyclePhase): string {
    return `${slotId}\u0000${version}\u0000${phase}`;
  }

  /** The registry for one phase of one version; open until released. */
  scope(slotId: string, version: string, phase: ExtensionLifecyclePhase): ExtensionResourceRegistryPort {
    const key = this.key(slotId, version, phase);
    const existing = this.scopes.get(key);
    if (existing !== undefined) return existing;
    const scope = new PhaseScope(slotId, version, phase, this.clock);
    this.scopes.set(key, scope);
    return scope;
  }

  /** Release one phase scope; an absent scope releases nothing. */
  async release(slotId: string, version: string, phase: ExtensionLifecyclePhase): Promise<ExtensionResourceRelease> {
    const key = this.key(slotId, version, phase);
    const scope = this.scopes.get(key);
    if (scope === undefined) return { released: [], failures: [] };
    this.scopes.delete(key);
    return scope.close();
  }

  /** Release both halves of one version, serving scope first. */
  async releaseAll(slotId: string, version: string): Promise<ExtensionResourceRelease> {
    const serving = await this.release(slotId, version, 'start');
    const standby = await this.release(slotId, version, 'load');
    return {
      released: [...serving.released, ...standby.released],
      failures: [...serving.failures, ...standby.failures],
    };
  }

  /** Every resource currently held, optionally narrowed by slot and version. */
  list(slotId?: string, version?: string): readonly ExtensionTrackedResource[] {
    const out: ExtensionTrackedResource[] = [];
    for (const scope of this.scopes.values()) {
      if (slotId !== undefined && scope.slotId !== slotId) continue;
      if (version !== undefined && scope.version !== version) continue;
      out.push(...scope.tracked());
    }
    return out;
  }

  /** Total number of resources currently held across all scopes. */
  get size(): number {
    let total = 0;
    for (const scope of this.scopes.values()) total += scope.size;
    return total;
  }
}
