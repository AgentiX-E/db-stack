/**
 * IT-394 — Engine-agnostic extension upgrade orchestration.
 *
 * `ExtensionRegistry` owns the two-version lease but deliberately stops at the
 * primitive: the host still had to call `register`, load the module, poll its
 * own reference guard, retry `retire` and undo a failed handover. This module
 * turns those steps into one call over callbacks the host already owns:
 *
 *   - `load(slotId, version)` loads and activates the new module;
 *   - `registry` is the lease, including its guard for old references;
 *   - `sleep` is injectable so a test does not wait out a retire window.
 *
 * A failed load restores the previous active version automatically. A retire
 * that does not drain inside the window is not an error: the new version is
 * already active, the old one stays `retiring`, and `retire(slotId)` finalizes
 * it later. Nothing here knows a database engine, a transport or a filesystem.
 *
 * @module @agentix-e/db-node/extension/ExtensionUpgradeOrchestrator
 */

import type { ExtensionRegistry, RollbackResult } from './ExtensionRegistry.js';

/** A cleanup callback a loaded version exposes to release what it opened. */
export type ExtensionDisposer = () => void | Promise<void>;

/** Where a single slot's upgrade currently is. */
export type ExtensionUpgradePhase = 'idle' | 'loading' | 'loaded' | 'completed' | 'retiring' | 'rolled_back' | 'failed';

export interface ExtensionUpgradePlan {
  readonly slotId: string;
  readonly version: string;
}

export interface ExtensionUpgradeCallOptions {
  /** How long to wait for old references to drain (ms); overrides the constructor value. */
  readonly retireTimeoutMs?: number;
  /** Where the release being applied lives on disk, when the host's loader needs it. */
  readonly entry?: string;
}

/** The target location handed to the host's loader for one upgrade. */
export interface ExtensionUpgradeLoadOptions {
  readonly entry?: string;
}

/** What a load may return: nothing, or a disposer for what the activation opened. */
export interface ExtensionUpgradeLoadResult {
  readonly dispose?: ExtensionDisposer;
}

export interface ExtensionUpgradeOptions {
  /** The host's two-version lease. */
  readonly registry: ExtensionRegistry;
  /** Load and activate a version; the host supplies `loadExtension` or its own loader. */
  readonly load: (
    slotId: string,
    version: string,
    options?: ExtensionUpgradeLoadOptions,
  ) => Promise<ExtensionUpgradeLoadResult | void>;
  /** Default wait for old references to drain (ms). */
  readonly retireTimeoutMs?: number;
  /** Delay between reference checks (ms). */
  readonly retirePollMs?: number;
  /** Injectable sleep for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export type ExtensionUpgradeEventType =
  | 'upgrade_started'
  | 'version_registered'
  | 'version_loaded'
  | 'version_retired'
  | 'version_disposed'
  | 'dispose_failed'
  | 'retire_pending'
  | 'rollback_started'
  | 'rollback_completed'
  | 'upgrade_failed';

export interface ExtensionUpgradeEvent {
  readonly type: ExtensionUpgradeEventType;
  readonly timestamp: number;
  readonly slotId: string;
  readonly version?: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface ExtensionUpgradeStats {
  readonly slotId: string;
  readonly fromVersion?: string;
  readonly toVersion: string;
  readonly phase: ExtensionUpgradePhase;
  readonly loaded: boolean;
  readonly retired: boolean;
  /** The old version still draining, when `phase` is `retiring`. */
  readonly pendingVersion?: string;
  readonly reason?: string;
  readonly durationMs: number;
  readonly events: ExtensionUpgradeEvent[];
}

export interface ExtensionRollbackStats {
  readonly slotId: string;
  readonly rolledBack: boolean;
  readonly fromVersion?: string;
  readonly toVersion?: string;
  readonly reason?: string;
  readonly events: ExtensionUpgradeEvent[];
}

export interface ExtensionRetireResult {
  readonly slotId: string;
  readonly retired: boolean;
  readonly reason?: string;
}

/** Why an upgrade call was refused before it could touch a lease. */
export type ExtensionUpgradeErrorCode = 'E_EXTENSION_LOAD_FAILED' | 'E_EXTENSION_UPGRADE_IN_PROGRESS';

/**
 * A load that failed after the lease moved, or a second upgrade that arrived while
 * one for the same slot was already in flight.
 */
export class ExtensionUpgradeError extends Error {
  constructor(
    readonly code: ExtensionUpgradeErrorCode,
    readonly slotId: string,
    readonly version: string,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: slot "${slotId}" version "${version}" — ${detail}`, options);
    this.name = 'ExtensionUpgradeError';
  }
}

const DEFAULT_RETIRE_TIMEOUT_MS = 30_000;
const DEFAULT_RETIRE_POLL_MS = 100;

export class ExtensionUpgradeOrchestrator {
  private readonly registry: ExtensionRegistry;
  private readonly load: (
    slotId: string,
    version: string,
    options?: ExtensionUpgradeLoadOptions,
  ) => Promise<ExtensionUpgradeLoadResult | void>;
  private readonly retireTimeoutMs: number;
  private readonly retirePollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private events: ExtensionUpgradeEvent[] = [];
  /** Cleanup callbacks for loaded versions, keyed by slot and version. */
  private readonly disposers = new Map<string, ExtensionDisposer>();
  /** Slots with an upgrade awaiting its load, drain or rollback. */
  private readonly inFlight = new Set<string>();

  constructor(options: ExtensionUpgradeOptions) {
    this.registry = options.registry;
    this.load = options.load;
    this.retireTimeoutMs = options.retireTimeoutMs ?? DEFAULT_RETIRE_TIMEOUT_MS;
    this.retirePollMs = Math.max(1, options.retirePollMs ?? DEFAULT_RETIRE_POLL_MS);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))));
  }

  /** The event trail of the most recent upgrade or rollback. */
  getEvents(): ExtensionUpgradeEvent[] {
    return [...this.events];
  }

  /**
   * Register, load and drain one slot onto `plan.version` in one call.
   *
   * A load failure throws `ExtensionUpgradeError` after restoring the previous
   * active version. A retire timeout returns `phase: 'retiring'` with the old
   * version still present; call `retire(slotId)` when the references are gone.
   */
  /**
   * Register a cleanup callback for a version the host loaded outside `upgrade`
   * (typically at boot). It is invoked once when that version later retires.
   */
  registerDisposer(slotId: string, version: string, dispose: ExtensionDisposer): void {
    if (!slotId) throw new Error('invalid slotId');
    if (!version) throw new Error('invalid version');
    this.disposers.set(this._key(slotId, version), dispose);
  }

  async upgrade(plan: ExtensionUpgradePlan, options?: ExtensionUpgradeCallOptions): Promise<ExtensionUpgradeStats> {
    const { slotId, version } = plan;
    if (!slotId) throw new Error('invalid slotId');
    if (!version) throw new Error('invalid version');
    if (this.inFlight.has(slotId)) {
      throw new ExtensionUpgradeError(
        'E_EXTENSION_UPGRADE_IN_PROGRESS',
        slotId,
        version,
        `another upgrade for slot "${slotId}" is already in progress`,
      );
    }
    this.inFlight.add(slotId);
    try {
      return await this._upgrade(plan, options);
    } finally {
      this.inFlight.delete(slotId);
    }
  }

  private async _upgrade(
    plan: ExtensionUpgradePlan,
    options?: ExtensionUpgradeCallOptions,
  ): Promise<ExtensionUpgradeStats> {
    this.events = [];
    const startedAt = Date.now();
    const { slotId, version } = plan;
    const active = this.registry.resolve(slotId);
    if (active?.version === version) {
      this._emit('upgrade_started', slotId, version, { alreadyActive: true });
      return this._stats(slotId, version, version, 'completed', {
        loaded: false,
        retired: false,
        reason: 'already-active',
        startedAt,
      });
    }

    const evicted = this._retiringVersion(slotId);
    this._emit('upgrade_started', slotId, version);
    const registration = this.registry.register(slotId, version);
    const fromVersion = registration.fromVersion;
    this._emit('version_registered', slotId, version, {
      ...(fromVersion === undefined ? {} : { fromVersion }),
      deferred: registration.deferred,
    });
    // A third distinct version moves the older retiring lease to `revoked` inside
    // `register` without a retire call, so its disposer would otherwise leak. A
    // swap back (`evicted === version`) keeps that lease as the new active one.
    // Active and retiring are distinct by registry invariant, so `fromVersion`
    // never names the evicted lease.
    if (evicted !== undefined && evicted !== version) {
      await this._disposeVersion(slotId, evicted);
    }

    let loaded: ExtensionUpgradeLoadResult | undefined;
    try {
      loaded = (await this.load(
        slotId,
        version,
        options?.entry === undefined ? undefined : { entry: options.entry },
      )) as ExtensionUpgradeLoadResult | undefined;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this._restoreAfterFailedLoad(slotId, version, fromVersion);
      this._emit('upgrade_failed', slotId, version, { reason: detail });
      throw new ExtensionUpgradeError('E_EXTENSION_LOAD_FAILED', slotId, version, detail, { cause: error });
    }
    if (loaded?.dispose !== undefined) this.disposers.set(this._key(slotId, version), loaded.dispose);
    this._emit('version_loaded', slotId, version);

    if (fromVersion === undefined) {
      return this._stats(slotId, version, fromVersion, 'completed', { loaded: true, retired: false, startedAt });
    }

    const retired = await this._awaitRetire(slotId, version, fromVersion, options?.retireTimeoutMs);
    return this._stats(slotId, version, fromVersion, retired ? 'completed' : 'retiring', {
      loaded: true,
      retired,
      ...(retired ? {} : { pendingVersion: fromVersion, reason: 'E_EXTENSION_RETIRE_TIMEOUT' }),
      startedAt,
    });
  }

  /** Finalize a retiring lease once the guard reports its references gone. */
  retire(slotId: string, version?: string): ExtensionRetireResult {
    this.events = [];
    const retiring = this._retiringVersion(slotId);
    const result = this.registry.retire(slotId);
    if (result.reloaded) {
      this._emit('version_retired', slotId, version);
      // `retire` is synchronous: a reloaded result deleted the same retiring
      // entry `_retiringVersion` read a statement earlier, so it is defined.
      void this._disposeVersion(slotId, retiring!);
    } else {
      this._emit('retire_pending', slotId, version, { reason: result.reason });
    }
    return { slotId, retired: result.reloaded, ...(result.reason === undefined ? {} : { reason: result.reason }) };
  }

  /**
   * Withdraw the active version and make the retiring one active again.
   *
   * The withdrawn version becomes the retiring lease, so live references drain
   * through the guard instead of being revoked underneath them.
   */
  rollback(slotId: string): ExtensionRollbackStats & RollbackResult {
    this.events = [];
    this._emit('rollback_started', slotId);
    const result = this.registry.rollback(slotId);
    if (!result.rolledBack) {
      return { ...result, slotId, events: this.getEvents() };
    }
    this._emit('rollback_completed', slotId, result.toVersion, {
      fromVersion: result.fromVersion,
    });
    return { ...result, slotId, events: this.getEvents() };
  }

  // ── Internal ─────────────────────────────────────────────

  private _restoreAfterFailedLoad(slotId: string, version: string, fromVersion: string | undefined): void {
    // Only undo the lease this call created. A host that changed the slot from
    // inside `load` has already chosen the active version, and a rollback here
    // would overwrite that choice.
    if (fromVersion === undefined) return;
    // `register` above installed an active record for this slot, and no registry
    // operation removes one, so this resolve is always defined.
    const active = this.registry.resolve(slotId)!;
    if (active.version !== version) return;
    const result = this.registry.rollback(slotId);
    this._emit('rollback_completed', slotId, result.toVersion, {
      fromVersion: result.fromVersion,
      automatic: true,
    });
  }

  /**
   * Poll the guard and attempt `retire` until the old version drains or the
   * window closes. Polls are counted rather than measured against a wall clock,
   * so an injected instant sleep produces the same attempt count everywhere.
   */
  private async _awaitRetire(
    slotId: string,
    version: string,
    oldVersion: string,
    timeoutOverride: number | undefined,
  ): Promise<boolean> {
    const timeoutMs = timeoutOverride ?? this.retireTimeoutMs;
    const maxPolls = Math.max(1, Math.ceil(timeoutMs / this.retirePollMs));
    for (let poll = 0; poll < maxPolls; poll++) {
      // `retire` answers the same in-use question internally and refuses while
      // references remain; polling it directly avoids asking the guard twice.
      const result = this.registry.retire(slotId);
      if (result.reloaded) {
        this._emit('version_retired', slotId, version, {
          previousVersion: oldVersion,
          polls: poll + 1,
        });
        await this._disposeVersion(slotId, oldVersion);
        return true;
      }
      if (poll + 1 < maxPolls) await this.sleep(this.retirePollMs);
    }
    this._emit('retire_pending', slotId, oldVersion, { reason: 'E_EXTENSION_RETIRE_TIMEOUT' });
    return false;
  }

  private _key(slotId: string, version: string): string {
    return `${slotId}\u0000${version}`;
  }

  /** The version currently draining for a slot, if any. */
  private _retiringVersion(slotId: string): string | undefined {
    return this.registry.list().find((info) => info.slotId === slotId && info.state === 'retiring')?.version;
  }

  /** Release a retired version's resources; release failures are events, not undo. */
  private async _disposeVersion(slotId: string, version: string): Promise<void> {
    const key = this._key(slotId, version);
    const dispose = this.disposers.get(key);
    if (dispose === undefined) return;
    this.disposers.delete(key);
    try {
      await dispose();
      this._emit('version_disposed', slotId, version);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this._emit('dispose_failed', slotId, version, { reason });
    }
  }

  private _stats(
    slotId: string,
    version: string,
    fromVersion: string | undefined,
    phase: ExtensionUpgradePhase,
    outcome: { loaded: boolean; retired: boolean; pendingVersion?: string; reason?: string; startedAt: number },
  ): ExtensionUpgradeStats {
    return {
      slotId,
      ...(fromVersion === undefined ? {} : { fromVersion }),
      toVersion: version,
      phase,
      loaded: outcome.loaded,
      retired: outcome.retired,
      ...(outcome.pendingVersion === undefined ? {} : { pendingVersion: outcome.pendingVersion }),
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      durationMs: Date.now() - outcome.startedAt,
      events: this.getEvents(),
    };
  }

  private _emit(
    type: ExtensionUpgradeEventType,
    slotId: string,
    version?: string,
    details: Readonly<Record<string, unknown>> = {},
  ): void {
    this.events.push({
      type,
      timestamp: Date.now(),
      slotId,
      ...(version === undefined ? {} : { version }),
      details,
    });
  }
}
