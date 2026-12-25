/**
 * IT-396 — the host-side lifecycle manager for installed extensions.
 *
 * `ExtensionUpgradeOrchestrator` moves one slot between two versions and
 * `ExtensionDownloader` puts bytes on disk; neither owns the whole journey a
 * version takes from an npm registry to serving traffic. This module does, and
 * it drives the lifecycle contract from `@agentix-e/db-extension` in the order
 * the contract names:
 *
 *   install   download, verify and unpack one version (no hooks)
 *   load      beforeLoad → load → afterLoad            (standby resource scope)
 *   start     beforeStart → activate → afterStart      (serving resource scope)
 *   stop      beforeStop → deactivate → afterStop      (releases serving scope)
 *   unload    beforeUnload → unload → afterUnload      (releases standby scope)
 *   uninstall remove the installed directory once nothing is loaded
 *
 * Every hook receives an {@link ExtensionLifecycleScope} whose resource registry
 * is owned by {@link ExtensionResourceTracker}. A hook that fails leaves its
 * scope released, so a pool registered before the failure cannot leak into the
 * next start. A restart reuses the same module namespace — JavaScript has no
 * unload for an evaluated ESM module — but hands the hooks a fresh scope so the
 * resources they open are new objects, not the ones the previous run released.
 *
 * `RollingUpdate` coordinates nodes through {@link IExtensionRolloutCoordinator}:
 * every named node loads the new version in standby and reports, and only when
 * the policy is satisfied does the manager promote it — start the new version,
 * then stop and unload the old one. A node whose load fails reports that too, so
 * the rollout fails instead of leaving half the fleet on a version that did not
 * load.
 *
 * The lifecycle manager names no database engine and opens no socket. The
 * downloader, the rollout coordinator and the module I/O are ports; the defaults
 * are the native fetch, an in-process confirmation ledger and Node's ESM loader.
 *
 * @module @agentix-e/db-node/extension
 */

import { rm } from 'node:fs/promises';

import type { ExtensionLifecyclePhase, ExtensionLifecycleScope } from '@agentix-e/db-extension';

import type { ExtensionDownloader, ExtensionFetch, NpmRegistryConfig } from './ExtensionDownloader.js';
import { NpmExtensionDownloader } from './ExtensionDownloader.js';
import type { ExtensionContext, IExtensionIo } from './ExtensionContext.js';
import { importExtension } from './ExtensionContext.js';
import type { ExtensionTrackedResource, ExtensionResourceTracker } from './ExtensionResourceTracker.js';
import { ExtensionResourceTracker as ResourceTracker } from './ExtensionResourceTracker.js';
import type {
  ExtensionRolloutPolicy,
  ExtensionRolloutVerdict,
  IExtensionRolloutCoordinator,
} from './ExtensionRolloutCoordinator.js';
import { ExtensionRolloutCoordinator as RolloutCoordinator } from './ExtensionRolloutCoordinator.js';

/** The lifecycle actions a caller may drive. */
export type ExtensionLifecycleAction =
  'install' | 'load' | 'start' | 'stop' | 'unload' | 'restart' | 'uninstall' | 'rollingUpdate';

/** The coarse state of one slot, derived from what is installed, loaded and active. */
export type ExtensionLifecycleState = 'absent' | 'installed' | 'loaded' | 'active';

/** Events the manager appends to its trail. */
export type ExtensionLifecycleEventType =
  | 'install_started'
  | 'installed'
  | 'install_failed'
  | 'load_started'
  | 'loaded'
  | 'load_failed'
  | 'start_started'
  | 'started'
  | 'start_failed'
  | 'stop_started'
  | 'stopped'
  | 'stop_failed'
  | 'unload_started'
  | 'unloaded'
  | 'unload_failed'
  | 'uninstall_started'
  | 'uninstalled'
  | 'uninstall_failed'
  | 'resource_release_failed'
  | 'rollout_opened'
  | 'rollout_reported'
  | 'rollout_promoted'
  | 'rollout_failed';

/** One entry in the manager's event trail. */
export interface ExtensionLifecycleEvent {
  readonly type: ExtensionLifecycleEventType;
  readonly timestamp: number;
  readonly slotId: string;
  readonly nodeId: string;
  readonly version: string;
  readonly details: Readonly<Record<string, unknown>>;
}

/** What the manager knows about one slot right now. */
export interface ExtensionLifecycleSnapshot {
  readonly slotId: string;
  readonly state: ExtensionLifecycleState;
  /** The version the state refers to: active, else standby, else most recently installed. */
  readonly version?: string;
  readonly activeVersion?: string;
  readonly standbyVersion?: string;
  readonly installedVersions: readonly string[];
  /** Resources currently held by every version and phase of this slot. */
  readonly resources: readonly ExtensionTrackedResource[];
  readonly busy: boolean;
}

/** What `install` needs to know about the version to fetch. */
export interface ExtensionInstallRequest {
  readonly version: string;
  /** npm package name; the downloader defaults it to the slot id. */
  readonly packageName?: string;
  /** Registry name or URL; the downloader's default applies when omitted. */
  readonly registry?: string;
  /** Entry file relative to the package root. */
  readonly entry?: string;
}

/** What `rollingUpdate` needs beyond a version. */
export interface ExtensionRollingUpdateRequest {
  readonly version: string;
  readonly nodes: readonly string[];
  readonly policy?: ExtensionRolloutPolicy;
  readonly packageName?: string;
  readonly registry?: string;
  readonly entry?: string;
}

/** The outcome of one `rollingUpdate` call on this node. */
export interface ExtensionLifecycleRollingUpdateResult {
  readonly slotId: string;
  readonly version: string;
  readonly verdict: ExtensionRolloutVerdict;
  readonly promoted: boolean;
  readonly snapshot: ExtensionLifecycleSnapshot;
}

/** Why a lifecycle action was refused or failed. */
export type ExtensionLifecycleErrorCode =
  | 'E_LIFECYCLE_UNKNOWN_SLOT'
  | 'E_LIFECYCLE_UNKNOWN_VERSION'
  | 'E_LIFECYCLE_STATE'
  | 'E_LIFECYCLE_IN_PROGRESS'
  | 'E_LIFECYCLE_HOOK_FAILED'
  | 'E_LIFECYCLE_ROLLOUT_FAILED';

/** A lifecycle refusal, a failed hook, or a rollout that could not advance. */
export class ExtensionLifecycleError extends Error {
  readonly code: ExtensionLifecycleErrorCode;
  readonly slotId: string;
  declare readonly version?: string;
  declare readonly phase?: ExtensionLifecyclePhase;
  declare readonly hook?: string;

  constructor(
    code: ExtensionLifecycleErrorCode,
    slotId: string,
    message: string,
    options: {
      readonly cause?: unknown;
      readonly version?: string;
      readonly phase?: ExtensionLifecyclePhase;
      readonly hook?: string;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ExtensionLifecycleError';
    this.code = code;
    this.slotId = slotId;
    if (options.version !== undefined) this.version = options.version;
    if (options.phase !== undefined) this.phase = options.phase;
    if (options.hook !== undefined) this.hook = options.hook;
  }
}

/** What the manager needs from its host. */
export interface ExtensionLifecycleManagerOptions {
  /** This node's identity in rollout confirmations. */
  readonly nodeId: string;
  /** The context every extension hook receives. */
  readonly context: ExtensionContext;
  /** Directory the default downloader installs into. */
  readonly rootDirectory: string;
  /** Replaces the default npm downloader when supplied. */
  readonly downloader?: ExtensionDownloader;
  /** Registries for the default downloader; ignored when `downloader` is given. */
  readonly registries?: readonly NpmRegistryConfig[];
  /** Name or URL of the default registry for the default downloader. */
  readonly defaultRegistry?: string;
  /** Fetch used by the default downloader; replaced in tests or by a proxy. */
  readonly fetch?: ExtensionFetch;
  /** Replaces the in-process rollout confirmation ledger. */
  readonly coordinator?: IExtensionRolloutCoordinator;
  /** Replaces the manager's own resource tracker. */
  readonly tracker?: ExtensionResourceTracker;
  /** Clock used for event timestamps and `registeredAt`. */
  readonly now?: () => number;
  /** Module I/O for tests; the loader's own Node I/O is used when omitted. */
  readonly io?: Partial<IExtensionIo>;
}

type ExtensionHook = (...args: unknown[]) => unknown;

interface InstalledExtension {
  readonly slotId: string;
  readonly version: string;
  readonly packageName: string;
  readonly directory: string;
  readonly entry: string;
}

interface VersionRuntime {
  readonly module: Record<string, unknown>;
  activation: unknown;
}

interface SlotRecord {
  readonly slotId: string;
  readonly installed: Map<string, InstalledExtension>;
  readonly runtimes: Map<string, VersionRuntime>;
  standbyVersion?: string;
  activeVersion?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The hook a namespace exports, or `undefined` when the module does not implement it. */
function hookOf(module: Record<string, unknown>, name: string): ExtensionHook | undefined {
  const value = module[name];
  return typeof value === 'function' ? (value as ExtensionHook) : undefined;
}

/**
 * Drives install, load, start, stop, unload, restart, uninstall and rolling
 * updates for the extensions a node hosts.
 */
export class ExtensionLifecycleManager {
  /** This node's identity in rollout confirmations. */
  readonly nodeId: string;

  private readonly context: ExtensionContext;
  private readonly rootDirectory: string;
  private readonly downloader: ExtensionDownloader;
  private readonly coordinator: IExtensionRolloutCoordinator;
  private readonly tracker: ExtensionResourceTracker;
  private readonly clock: () => number;
  private readonly io: Partial<IExtensionIo>;
  private readonly slots = new Map<string, SlotRecord>();
  private readonly busySlots = new Set<string>();
  private readonly eventTrail: ExtensionLifecycleEvent[] = [];

  constructor(options: ExtensionLifecycleManagerOptions) {
    this.nodeId = options.nodeId;
    this.context = options.context;
    this.rootDirectory = options.rootDirectory;
    this.downloader =
      options.downloader ??
      new NpmExtensionDownloader({
        registries: options.registries ?? [],
        defaultRegistry: options.defaultRegistry,
        fetch: options.fetch,
      });
    this.coordinator = options.coordinator ?? new RolloutCoordinator();
    this.tracker = options.tracker ?? new ResourceTracker({ now: options.now });
    this.clock = options.now ?? Date.now;
    this.io = options.io ?? {};
  }

  // ── Observation ──────────────────────────────────────────

  /** What this node knows about one slot, or `null` when the slot was never touched. */
  snapshot(slotId: string): ExtensionLifecycleSnapshot | null {
    const record = this.slots.get(slotId);
    return record === undefined ? null : this.snapshotOf(record);
  }

  /** Every slot this manager has seen, in first-touch order. */
  list(): readonly ExtensionLifecycleSnapshot[] {
    return [...this.slots.values()].map((record) => this.snapshotOf(record));
  }

  /** Resources currently held, optionally narrowed by slot and version. */
  resources(slotId?: string, version?: string): readonly ExtensionTrackedResource[] {
    return this.tracker.list(slotId, version);
  }

  /** The manager's event trail, oldest first. */
  events(): readonly ExtensionLifecycleEvent[] {
    return [...this.eventTrail];
  }

  /** The current verdict of one rollout, or `null` when none is open. */
  rollout(slotId: string, version: string): ExtensionRolloutVerdict | null {
    return this.coordinator.verdict(slotId, version);
  }

  /** Every rollout this node's coordinator holds. */
  rollouts(): readonly ExtensionRolloutVerdict[] {
    return this.coordinator.list();
  }

  // ── Install and remove ───────────────────────────────────

  /** Download, verify and unpack one version into the slot's directory. */
  async install(slotId: string, request: ExtensionInstallRequest): Promise<ExtensionLifecycleSnapshot> {
    return this.exclusive(slotId, async () => {
      const record = this.record(slotId);
      await this.doInstall(record, request);
      return this.settled(record);
    });
  }

  /** Remove one installed version; it must be neither loaded nor active. */
  async uninstall(slotId: string, version: string): Promise<ExtensionLifecycleSnapshot> {
    return this.exclusive(slotId, async () => {
      const record = this.requireSlot(slotId);
      const installed = this.requireInstalled(record, version);
      if (record.runtimes.has(version)) {
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_STATE',
          slotId,
          `"${version}" is still loaded or active on slot "${slotId}"; stop and unload it before uninstalling`,
          { version },
        );
      }
      this.emit('uninstall_started', slotId, version, { directory: installed.directory });
      try {
        if (this.downloader.remove !== undefined) await this.downloader.remove(installed.directory);
        else await rm(installed.directory, { recursive: true, force: true });
        record.installed.delete(version);
        this.emit('uninstalled', slotId, version);
      } catch (error) {
        this.emit('uninstall_failed', slotId, version, { reason: messageOf(error) });
        throw error;
      }
      return this.settled(record);
    });
  }

  // ── Standby lifecycle ────────────────────────────────────

  /** Run `beforeLoad`/`load`/`afterLoad`, preparing the version in standby. */
  async load(slotId: string, version: string): Promise<ExtensionLifecycleSnapshot> {
    return this.exclusive(slotId, async () => {
      const record = this.requireSlot(slotId);
      const installed = this.requireInstalled(record, version);
      await this.doLoad(record, installed);
      return this.settled(record);
    });
  }

  /** Release what standby opened, leaving the installed files in place. */
  async unload(slotId: string, version: string): Promise<ExtensionLifecycleSnapshot> {
    return this.exclusive(slotId, async () => {
      const record = this.requireSlot(slotId);
      this.requireInstalled(record, version);
      if (record.activeVersion === version) {
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_STATE',
          slotId,
          `"${version}" is active on slot "${slotId}"; stop it before unloading`,
          { version },
        );
      }
      const runtime = record.runtimes.get(version);
      if (runtime === undefined) return this.settled(record);
      await this.doUnload(record, version, runtime);
      return this.settled(record);
    });
  }

  // ── Serving lifecycle ────────────────────────────────────

  /** Start a version; loads it first when it is not already in standby. */
  async start(slotId: string, version: string): Promise<ExtensionLifecycleSnapshot> {
    return this.exclusive(slotId, async () => {
      const record = this.requireSlot(slotId);
      const installed = this.requireInstalled(record, version);
      if (record.activeVersion === version) return this.settled(record);
      if (record.activeVersion !== undefined) {
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_STATE',
          slotId,
          `slot "${slotId}" is serving "${record.activeVersion}"; stop it or use rollingUpdate to switch to "${version}"`,
          { version },
        );
      }
      await this.doLoad(record, installed);
      await this.doStart(record, installed, record.runtimes.get(version)!);
      return this.settled(record);
    });
  }

  /** Release what serving opened and return the version to standby. */
  async stop(slotId: string, version: string): Promise<ExtensionLifecycleSnapshot> {
    return this.exclusive(slotId, async () => {
      const record = this.requireSlot(slotId);
      this.requireInstalled(record, version);
      if (record.activeVersion !== version) {
        if (record.standbyVersion === version) return this.settled(record);
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_STATE',
          slotId,
          `"${version}" is neither active nor loaded on slot "${slotId}", so there is nothing to stop`,
          { version },
        );
      }
      try {
        await this.stopVersion(record, version, record.runtimes.get(version)!);
      } finally {
        record.activeVersion = undefined;
      }
      return this.settled(record);
    });
  }

  /** Re-run the hooks of the current state with a fresh resource scope. */
  async restart(slotId: string, version?: string): Promise<ExtensionLifecycleSnapshot> {
    return this.exclusive(slotId, async () => {
      const record = this.requireSlot(slotId);
      const target = version ?? record.activeVersion ?? record.standbyVersion ?? lastInstalled(record);
      if (target === undefined) {
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_UNKNOWN_VERSION',
          slotId,
          `slot "${slotId}" has no installed version to restart`,
        );
      }
      const installed = this.requireInstalled(record, target);
      if (record.activeVersion === target) {
        try {
          await this.stopVersion(record, target, record.runtimes.get(target)!);
        } finally {
          record.activeVersion = undefined;
        }
        await this.doStart(record, installed, record.runtimes.get(target)!);
      } else if (record.standbyVersion === target) {
        await this.doUnload(record, target, record.runtimes.get(target)!);
        await this.doLoad(record, installed);
      } else {
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_STATE',
          slotId,
          `"${target}" is installed on slot "${slotId}" but neither loaded nor active`,
          { version: target },
        );
      }
      return this.settled(record);
    });
  }

  // ── Rolling update ───────────────────────────────────────

  /**
   * Load `version` in standby on this node, report the outcome to the rollout
   * ledger, and promote only when the policy is satisfied.
   *
   * Calling this again on another node joins the same rollout; calling it after
   * promotion is a no-op that returns the promoted verdict. A load failure is
   * reported as `ok: false`, marks the rollout failed when the target can no
   * longer be confirmed, and throws `E_LIFECYCLE_ROLLOUT_FAILED`.
   */
  async rollingUpdate(
    slotId: string,
    request: ExtensionRollingUpdateRequest,
  ): Promise<ExtensionLifecycleRollingUpdateResult> {
    return this.exclusive(slotId, async () => {
      const record = this.record(slotId);
      const version = request.version;
      const existing = this.coordinator.verdict(slotId, version);
      if (existing !== null && existing.phase === 'failed') {
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_ROLLOUT_FAILED',
          slotId,
          `the rollout for "${slotId}@${version}" already failed${existing.reason === undefined ? '' : `: ${existing.reason}`}`,
          { version },
        );
      }
      if (existing !== null && existing.phase === 'promoted') {
        if (record.activeVersion !== version) {
          const installed = await this.ensureInstalled(record, request);
          await this.doLoad(record, installed);
          await this.promote(record, installed);
        }
        return {
          slotId,
          version,
          verdict: existing,
          promoted: true,
          snapshot: this.settled(record),
        };
      }
      const installed = await this.ensureInstalled(record, request);
      let verdict = existing;
      if (verdict === null) {
        verdict = this.coordinator.open({
          slotId,
          version,
          nodes: [...request.nodes],
          policy: request.policy,
        });
        this.emit('rollout_opened', slotId, version, { nodes: [...request.nodes], policy: verdict.policy });
      }
      try {
        await this.doLoad(record, installed);
      } catch (error) {
        const reason = messageOf(error);
        this.coordinator.report(slotId, version, this.nodeId, false, reason);
        this.emit('rollout_reported', slotId, version, { nodeId: this.nodeId, ok: false, reason });
        this.emit('rollout_failed', slotId, version, { nodeId: this.nodeId, reason });
        throw new ExtensionLifecycleError(
          'E_LIFECYCLE_ROLLOUT_FAILED',
          slotId,
          `node "${this.nodeId}" could not load "${slotId}@${version}": ${reason}`,
          { version, cause: error },
        );
      }
      verdict = this.coordinator.report(slotId, version, this.nodeId, true);
      this.emit('rollout_reported', slotId, version, { nodeId: this.nodeId, ok: true });
      if (verdict.phase === 'ready') {
        try {
          await this.promote(record, installed);
        } catch (error) {
          const reason = messageOf(error);
          this.coordinator.fail(slotId, version, reason);
          this.emit('rollout_failed', slotId, version, { reason });
          throw new ExtensionLifecycleError(
            'E_LIFECYCLE_ROLLOUT_FAILED',
            slotId,
            `promoting "${slotId}@${version}" failed: ${reason}`,
            { version, cause: error },
          );
        }
        verdict = this.coordinator.promote(slotId, version);
        this.emit('rollout_promoted', slotId, version, { confirmed: verdict.confirmed.length });
      }
      return { slotId, version, verdict, promoted: verdict.phase === 'promoted', snapshot: this.settled(record) };
    });
  }

  /** Record one node's confirmation without driving its local lifecycle. */
  reportRollout(
    slotId: string,
    version: string,
    nodeId: string,
    ok: boolean,
    reason?: string,
  ): ExtensionRolloutVerdict {
    const verdict = this.coordinator.report(slotId, version, nodeId, ok, reason);
    this.emit('rollout_reported', slotId, version, {
      nodeId,
      ok,
      ...(reason === undefined ? {} : { reason }),
    });
    return verdict;
  }

  // ── Internal lifecycle steps ─────────────────────────────

  private async ensureInstalled(record: SlotRecord, request: ExtensionInstallRequest): Promise<InstalledExtension> {
    await this.doInstall(record, request);
    return this.requireInstalled(record, request.version);
  }

  private async doInstall(record: SlotRecord, request: ExtensionInstallRequest): Promise<void> {
    const slotId = record.slotId;
    if (record.installed.has(request.version)) return;
    this.emit('install_started', slotId, request.version);
    try {
      const downloaded = await this.downloader.download(
        {
          slotId,
          version: request.version,
          ...(request.packageName === undefined ? {} : { packageName: request.packageName }),
          ...(request.registry === undefined ? {} : { registry: request.registry }),
          ...(request.entry === undefined ? {} : { entry: request.entry }),
        },
        { rootDirectory: this.rootDirectory },
      );
      record.installed.set(request.version, {
        slotId,
        version: request.version,
        packageName: downloaded.packageName,
        directory: downloaded.directory,
        entry: downloaded.entry,
      });
      this.emit('installed', slotId, request.version, {
        directory: downloaded.directory,
        packageName: downloaded.packageName,
      });
    } catch (error) {
      this.emit('install_failed', slotId, request.version, { reason: messageOf(error) });
      throw error;
    }
  }

  private async doLoad(record: SlotRecord, installed: InstalledExtension): Promise<void> {
    const slotId = record.slotId;
    const version = installed.version;
    if (record.standbyVersion === version) return;
    const previousStandby = record.standbyVersion;
    if (previousStandby !== undefined && previousStandby !== record.activeVersion) {
      await this.doUnload(record, previousStandby, record.runtimes.get(previousStandby)!);
    }
    this.emit('load_started', slotId, version);
    const scope = this.scopeOf(slotId, version, 'load');
    let runtime: VersionRuntime | undefined;
    let loadCompleted = false;
    try {
      const module = await importExtension(installed.entry, this.context, this.io);
      runtime = { module, activation: undefined };
      await this.invoke(module, 'beforeLoad', slotId, version, 'load', [this.context, scope]);
      const loaded = await this.invoke(module, 'load', slotId, version, 'load', [this.context, scope]);
      loadCompleted = true;
      await this.invoke(module, 'afterLoad', slotId, version, 'load', [this.context, scope, loaded]);
      record.runtimes.set(version, runtime);
      record.standbyVersion = version;
      this.emit('loaded', slotId, version);
    } catch (error) {
      if (loadCompleted) {
        const unload = hookOf(runtime!.module, 'unload') ?? (() => undefined);
        try {
          await unload(this.context, scope);
        } catch {
          // The load already failed; the original refusal is the error the caller acts on.
        }
      }
      const release = await this.tracker.release(slotId, version, 'load');
      if (release.failures.length > 0) {
        this.emit('resource_release_failed', slotId, version, { phase: 'load', failures: release.failures });
      }
      this.emit('load_failed', slotId, version, { reason: messageOf(error) });
      throw error;
    }
  }

  private async doUnload(record: SlotRecord, version: string, runtime: VersionRuntime): Promise<void> {
    const slotId = record.slotId;
    const scope = this.scopeOf(slotId, version, 'load');
    this.emit('unload_started', slotId, version);
    let failure: unknown;
    try {
      await this.invoke(runtime.module, 'beforeUnload', slotId, version, 'unload', [this.context, scope]);
      await this.invoke(runtime.module, 'unload', slotId, version, 'unload', [this.context, scope]);
      await this.invoke(runtime.module, 'afterUnload', slotId, version, 'unload', [this.context, scope]);
    } catch (error) {
      failure = error;
    }
    const release = await this.tracker.release(slotId, version, 'load');
    if (release.failures.length > 0) {
      this.emit('resource_release_failed', slotId, version, { phase: 'load', failures: release.failures });
    }
    record.runtimes.delete(version);
    if (record.standbyVersion === version) record.standbyVersion = undefined;
    if (failure !== undefined) {
      this.emit('unload_failed', slotId, version, { reason: messageOf(failure) });
      throw failure;
    }
    this.emit('unloaded', slotId, version, { released: release.released });
  }

  private async doStart(record: SlotRecord, installed: InstalledExtension, runtime: VersionRuntime): Promise<void> {
    const slotId = record.slotId;
    const version = installed.version;
    const scope = this.scopeOf(slotId, version, 'start');
    this.emit('start_started', slotId, version);
    let activation: unknown;
    let activated = false;
    try {
      await this.invoke(runtime.module, 'beforeStart', slotId, version, 'start', [this.context, scope]);
      const activate = runtime.module['activate'] as (context: ExtensionContext) => unknown;
      try {
        activation = await activate(this.context);
      } catch (cause) {
        throw this.hookFailure(slotId, version, 'start', 'activate', cause);
      }
      activated = true;
      runtime.activation = activation;
      await this.invoke(runtime.module, 'afterStart', slotId, version, 'start', [this.context, scope, activation]);
      record.activeVersion = version;
      this.emit('started', slotId, version);
    } catch (error) {
      if (activated) {
        const deactivate = hookOf(runtime.module, 'deactivate') ?? (() => undefined);
        try {
          await deactivate(this.context, activation);
        } catch {
          // The start already failed; releasing the serving scope below is what the caller relies on.
        }
        runtime.activation = undefined;
      }
      const release = await this.tracker.release(slotId, version, 'start');
      if (release.failures.length > 0) {
        this.emit('resource_release_failed', slotId, version, { phase: 'start', failures: release.failures });
      }
      this.emit('start_failed', slotId, version, { reason: messageOf(error) });
      throw error;
    }
  }

  private async stopVersion(record: SlotRecord, version: string, runtime: VersionRuntime): Promise<void> {
    const slotId = record.slotId;
    const scope = this.scopeOf(slotId, version, 'start');
    this.emit('stop_started', slotId, version);
    try {
      await this.invoke(runtime.module, 'beforeStop', slotId, version, 'stop', [
        this.context,
        scope,
        runtime.activation,
      ]);
      await this.invoke(runtime.module, 'deactivate', slotId, version, 'stop', [this.context, runtime.activation]);
      await this.invoke(runtime.module, 'afterStop', slotId, version, 'stop', [this.context, scope]);
      runtime.activation = undefined;
      const release = await this.tracker.release(slotId, version, 'start');
      if (release.failures.length > 0) {
        this.emit('resource_release_failed', slotId, version, { phase: 'start', failures: release.failures });
      }
      this.emit('stopped', slotId, version, { released: release.released });
    } catch (error) {
      const release = await this.tracker.release(slotId, version, 'start');
      if (release.failures.length > 0) {
        this.emit('resource_release_failed', slotId, version, { phase: 'start', failures: release.failures });
      }
      runtime.activation = undefined;
      this.emit('stop_failed', slotId, version, { reason: messageOf(error) });
      throw error;
    }
  }

  /** Start the new version, then stop and unload the one it replaces. */
  private async promote(record: SlotRecord, installed: InstalledExtension): Promise<void> {
    const previous = record.activeVersion;
    if (previous === installed.version) return;
    await this.doStart(record, installed, record.runtimes.get(installed.version)!);
    if (previous === undefined) return;
    try {
      await this.stopVersion(record, previous, record.runtimes.get(previous)!);
      await this.doUnload(record, previous, record.runtimes.get(previous)!);
    } catch (error) {
      const release = await this.tracker.releaseAll(record.slotId, previous);
      if (release.failures.length > 0) {
        this.emit('resource_release_failed', record.slotId, previous, {
          phase: 'unload',
          failures: release.failures,
        });
      }
      record.runtimes.delete(previous);
      throw error;
    }
  }

  // ── Helpers ──────────────────────────────────────────────

  private async exclusive<T>(slotId: string, action: () => Promise<T>): Promise<T> {
    if (this.busySlots.has(slotId)) {
      throw new ExtensionLifecycleError(
        'E_LIFECYCLE_IN_PROGRESS',
        slotId,
        `another lifecycle action for slot "${slotId}" is already in progress`,
      );
    }
    this.busySlots.add(slotId);
    try {
      return await action();
    } finally {
      this.busySlots.delete(slotId);
    }
  }

  private record(slotId: string): SlotRecord {
    const existing = this.slots.get(slotId);
    if (existing !== undefined) return existing;
    const created: SlotRecord = { slotId, installed: new Map(), runtimes: new Map() };
    this.slots.set(slotId, created);
    return created;
  }

  private requireSlot(slotId: string): SlotRecord {
    const record = this.slots.get(slotId);
    if (record === undefined) {
      throw new ExtensionLifecycleError(
        'E_LIFECYCLE_UNKNOWN_SLOT',
        slotId,
        `no lifecycle record exists for slot "${slotId}"`,
      );
    }
    return record;
  }

  private requireInstalled(record: SlotRecord, version: string): InstalledExtension {
    const installed = record.installed.get(version);
    if (installed === undefined) {
      throw new ExtensionLifecycleError(
        'E_LIFECYCLE_UNKNOWN_VERSION',
        record.slotId,
        `slot "${record.slotId}" has no installed version "${version}"`,
        { version },
      );
    }
    return installed;
  }

  private scopeOf(slotId: string, version: string, phase: ExtensionLifecyclePhase): ExtensionLifecycleScope {
    return { slotId, version, phase, resources: this.tracker.scope(slotId, version, phase) };
  }

  private async invoke(
    module: Record<string, unknown>,
    hook: string,
    slotId: string,
    version: string,
    phase: ExtensionLifecyclePhase,
    args: readonly unknown[],
  ): Promise<unknown> {
    const fn = hookOf(module, hook);
    if (fn === undefined) return undefined;
    try {
      return await fn(...args);
    } catch (cause) {
      throw this.hookFailure(slotId, version, phase, hook, cause);
    }
  }

  private hookFailure(
    slotId: string,
    version: string,
    phase: ExtensionLifecyclePhase,
    hook: string,
    cause: unknown,
  ): ExtensionLifecycleError {
    return new ExtensionLifecycleError(
      'E_LIFECYCLE_HOOK_FAILED',
      slotId,
      `extension "${slotId}@${version}" hook "${hook}" failed during ${phase}: ${messageOf(cause)}`,
      { version, phase, hook, cause },
    );
  }

  /** A snapshot returned by a completing action: the action itself has finished. */
  private settled(record: SlotRecord): ExtensionLifecycleSnapshot {
    return { ...this.snapshotOf(record), busy: false };
  }

  private snapshotOf(record: SlotRecord): ExtensionLifecycleSnapshot {
    let state: ExtensionLifecycleState = 'absent';
    let version: string | undefined;
    if (record.activeVersion !== undefined) {
      state = 'active';
      version = record.activeVersion;
    } else if (record.standbyVersion !== undefined) {
      state = 'loaded';
      version = record.standbyVersion;
    } else {
      version = lastInstalled(record);
      if (version !== undefined) state = 'installed';
    }
    return {
      slotId: record.slotId,
      state,
      ...(version === undefined ? {} : { version }),
      ...(record.activeVersion === undefined ? {} : { activeVersion: record.activeVersion }),
      ...(record.standbyVersion === undefined ? {} : { standbyVersion: record.standbyVersion }),
      installedVersions: [...record.installed.keys()],
      resources: this.tracker.list(record.slotId),
      busy: this.busySlots.has(record.slotId),
    };
  }

  private emit(
    type: ExtensionLifecycleEventType,
    slotId: string,
    version: string,
    details: Readonly<Record<string, unknown>> = {},
  ): void {
    this.eventTrail.push({
      type,
      timestamp: this.clock(),
      slotId,
      nodeId: this.nodeId,
      version,
      details,
    });
  }
}

/** The most recently installed version of a slot, by installation order. */
function lastInstalled(record: SlotRecord): string | undefined {
  const versions = [...record.installed.keys()];
  return versions[versions.length - 1];
}
