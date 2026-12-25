/**
 * IT-395 — apply a release manifest to live extension slots without a host loop.
 *
 * `ExtensionUpgradeOrchestrator` upgrades one slot when a host calls it. A host
 * that deploys extension packages by replacing files still had to poll for a
 * change, compare versions, call the orchestrator per slot and retry failures.
 * This watcher owns that loop over one declared file:
 *
 * ```json
 * { "slots": { "billing": { "version": "2.0.0", "entry": "/srv/ext/billing/2.0.0/index.js" } } }
 * ```
 *
 * The manifest is authoritative and shared by every process watching it, which
 * is the cross-process coordination: each process applies the same declared
 * version to its own in-process copy of the module. A slot already active at
 * the declared version is skipped; a failed slot is recorded and leaves the
 * previous active version serving. The file is read at `intervalMs` until
 * `stop()`, so a host does not have to know when the file changed.
 *
 * The watcher knows a path and two objects. It does not know an engine, a
 * transport, or where the host's loader should look for a module — the entry
 * is passed to the orchestrator and reaches the loader through its load
 * options.
 *
 * @module @agentix-e/db-node/extension/ExtensionReleaseWatcher
 */

import { readFile as readFileText } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import type { ExtensionRegistry } from './ExtensionRegistry.js';
import type {
  ExtensionUpgradeOrchestrator,
  ExtensionUpgradePhase,
  ExtensionUpgradeStats,
} from './ExtensionUpgradeOrchestrator.js';

/** One slot's declared release in the manifest. */
export interface ExtensionRelease {
  /** Version the slot should run. */
  readonly version: string;
  /** Entry file for that version; relative paths resolve beside the manifest. */
  readonly entry: string;
}

/** The parsed manifest: slot id to declared release. */
export interface ExtensionReleaseManifest {
  readonly slots: Readonly<Record<string, ExtensionRelease>>;
}

export type ExtensionReleaseManifestErrorCode = 'E_EXTENSION_MANIFEST_UNREADABLE' | 'E_EXTENSION_MANIFEST_INVALID';

/** A manifest that could not be read or did not have the declared shape. */
export class ExtensionReleaseManifestError extends Error {
  constructor(
    readonly code: ExtensionReleaseManifestErrorCode,
    readonly path: string,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${path} — ${detail}`, options);
    this.name = 'ExtensionReleaseManifestError';
  }
}

export type ExtensionReleaseEventType =
  'manifest_applied' | 'manifest_rejected' | 'slot_upgraded' | 'slot_skipped' | 'slot_failed';

export interface ExtensionReleaseEvent {
  readonly type: ExtensionReleaseEventType;
  readonly timestamp: number;
  readonly slotId?: string;
  readonly version?: string;
  readonly details: Readonly<Record<string, unknown>>;
}

/** What one slot in one manifest pass came to. */
export interface ExtensionReleaseSlotOutcome {
  readonly slotId: string;
  readonly version: string;
  readonly entry: string;
  readonly action: 'upgraded' | 'skipped' | 'failed';
  readonly phase?: ExtensionUpgradePhase;
  readonly stats?: ExtensionUpgradeStats;
  readonly reason?: string;
}

/** What one manifest pass did. `changed` is false when the file text was seen before. */
export interface ExtensionReleaseApplyResult {
  readonly path: string;
  readonly changed: boolean;
  readonly outcomes: readonly ExtensionReleaseSlotOutcome[];
}

export interface ExtensionReleaseWatcherOptions {
  /** Path of the JSON manifest. */
  readonly manifest: string;
  /** The lease the watcher compares against; `resolve(slotId)` answers the active version. */
  readonly registry: ExtensionRegistry;
  /** The one-call upgrade flow the watcher drives. */
  readonly orchestrator: ExtensionUpgradeOrchestrator;
  /** How often to re-read the manifest (ms, default 500). */
  readonly intervalMs?: number;
  /** Read a file as UTF-8; injectable so a test can feed a manifest. */
  readonly readFile?: (path: string) => Promise<string>;
  /** Called for every manifest and slot event. */
  readonly onChange?: (event: ExtensionReleaseEvent) => void;
}

const DEFAULT_INTERVAL_MS = 500;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Parse a manifest and resolve each `entry` against the manifest's directory.
 *
 * Exported so a deployment can validate what it is about to write with the same
 * reader the watcher uses, rather than discovering a typo from a slot failure.
 */
export function parseExtensionReleaseManifest(text: string, path: string): ExtensionReleaseManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new ExtensionReleaseManifestError(
      'E_EXTENSION_MANIFEST_INVALID',
      path,
      // `JSON.parse` throws a `SyntaxError` and nothing else, so there is no second
      // shape of cause to report — a branch for one would be a line no test can reach.
      `is not valid JSON (${(cause as Error).message})`,
      { cause },
    );
  }
  if (!isRecord(raw) || !isRecord(raw['slots'])) {
    throw new ExtensionReleaseManifestError(
      'E_EXTENSION_MANIFEST_INVALID',
      path,
      'must be a JSON object with a "slots" object',
    );
  }

  const base = dirname(path);
  const slots: Record<string, ExtensionRelease> = {};
  for (const slotId of Object.keys(raw['slots']).sort()) {
    if (slotId.length === 0) {
      throw new ExtensionReleaseManifestError('E_EXTENSION_MANIFEST_INVALID', path, 'contains an empty slot id');
    }
    const release = raw['slots'][slotId];
    if (!isRecord(release) || !isNonEmptyString(release['version']) || !isNonEmptyString(release['entry'])) {
      throw new ExtensionReleaseManifestError(
        'E_EXTENSION_MANIFEST_INVALID',
        path,
        `slot "${slotId}" must have non-empty string "version" and "entry" fields`,
      );
    }
    slots[slotId] = {
      version: release['version'],
      entry: resolve(base, release['entry']),
    };
  }
  return { slots };
}

/**
 * Poll one release manifest and apply each changed slot through the orchestrator.
 *
 * `start()` performs the first pass and then polls; `refresh()` runs one pass
 * on demand (serialized behind an in-flight pass); `stop()` ends polling. A
 * manifest that cannot be parsed is rejected and leaves every slot serving what
 * it had, so a half-written file cannot take an extension down.
 */
export class ExtensionReleaseWatcher {
  private readonly manifestPath: string;
  private readonly registry: ExtensionRegistry;
  private readonly orchestrator: ExtensionUpgradeOrchestrator;
  private readonly intervalMs: number;
  private readonly readFile: (path: string) => Promise<string>;
  private readonly onChange: ((event: ExtensionReleaseEvent) => void) | undefined;
  private lastText: string | undefined;
  private timer: ReturnType<typeof setInterval> | null = null;
  private events: ExtensionReleaseEvent[] = [];
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: ExtensionReleaseWatcherOptions) {
    this.manifestPath = options.manifest;
    this.registry = options.registry;
    this.orchestrator = options.orchestrator;
    this.intervalMs = Math.max(1, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.readFile = options.readFile ?? ((path) => readFileText(path, 'utf8'));
    this.onChange = options.onChange;
  }

  /** Events emitted since construction, oldest first. */
  getEvents(): ExtensionReleaseEvent[] {
    return [...this.events];
  }

  /** Whether the polling timer is active. */
  isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Apply the current manifest once and begin polling on the declared interval.
   *
   * A manifest that is missing or invalid rejects the first `start()` call; the
   * host sees the error instead of a watcher that silently does nothing. Calling
   * `start()` again refreshes without installing a second timer.
   */
  async start(): Promise<ExtensionReleaseApplyResult> {
    const result = await this.refresh();
    if (this.timer === null) {
      this.timer = setInterval(() => {
        void this.refresh().catch(() => undefined);
      }, this.intervalMs);
      this.timer.unref?.();
    }
    return result;
  }

  /** Stop polling. Idempotent; rows already applied stay applied. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Read the manifest and apply every slot whose active version differs.
   *
   * `force` re-applies a manifest whose text was already processed; without it an
   * unchanged file is a no-op so a failed slot is not retried on every poll and a
   * manual rollback is not immediately undone by the same declaration.
   */
  refresh(force = false): Promise<ExtensionReleaseApplyResult> {
    // `this.tail` always settles resolved, so the next pass only needs the
    // fulfilled arm; chaining keeps two concurrent refreshes in arrival order.
    const run = this.tail.then(() => this._refresh(force));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ── Internal ─────────────────────────────────────────────

  private async _refresh(force: boolean): Promise<ExtensionReleaseApplyResult> {
    const text = await this._readManifest();
    if (!force && text === this.lastText) {
      return { path: this.manifestPath, changed: false, outcomes: [] };
    }

    let manifest: ExtensionReleaseManifest;
    try {
      manifest = parseExtensionReleaseManifest(text, this.manifestPath);
    } catch (error) {
      const rejection = error as ExtensionReleaseManifestError;
      this._emit('manifest_rejected', undefined, undefined, {
        path: this.manifestPath,
        code: rejection.code,
        reason: rejection.message,
      });
      throw error;
    }
    this.lastText = text;

    const slotIds = Object.keys(manifest.slots);
    this._emit('manifest_applied', undefined, undefined, { path: this.manifestPath, slots: slotIds });

    const outcomes: ExtensionReleaseSlotOutcome[] = [];
    for (const slotId of slotIds) {
      const release = manifest.slots[slotId]!;
      const active = this.registry.resolve(slotId);
      if (active?.version === release.version) {
        outcomes.push({
          slotId,
          version: release.version,
          entry: release.entry,
          action: 'skipped',
          reason: 'already-active',
        });
        this._emit('slot_skipped', slotId, release.version, { reason: 'already-active' });
        continue;
      }
      try {
        const stats = await this.orchestrator.upgrade({ slotId, version: release.version }, { entry: release.entry });
        outcomes.push({
          slotId,
          version: release.version,
          entry: release.entry,
          action: 'upgraded',
          phase: stats.phase,
          stats,
        });
        this._emit('slot_upgraded', slotId, release.version, { phase: stats.phase });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        outcomes.push({
          slotId,
          version: release.version,
          entry: release.entry,
          action: 'failed',
          reason,
        });
        this._emit('slot_failed', slotId, release.version, { reason });
      }
    }
    return { path: this.manifestPath, changed: true, outcomes };
  }

  private async _readManifest(): Promise<string> {
    try {
      return await this.readFile(this.manifestPath);
    } catch (cause) {
      const error = new ExtensionReleaseManifestError(
        'E_EXTENSION_MANIFEST_UNREADABLE',
        this.manifestPath,
        `could not be read (${cause instanceof Error ? cause.message : String(cause)})`,
        { cause },
      );
      this._emit('manifest_rejected', undefined, undefined, {
        path: this.manifestPath,
        code: error.code,
        reason: error.message,
      });
      throw error;
    }
  }

  private _emit(
    type: ExtensionReleaseEventType,
    slotId: string | undefined,
    version: string | undefined,
    details: Readonly<Record<string, unknown>>,
  ): void {
    const event: ExtensionReleaseEvent = {
      type,
      timestamp: Date.now(),
      ...(slotId === undefined ? {} : { slotId }),
      ...(version === undefined ? {} : { version }),
      details,
    };
    this.events.push(event);
    this.onChange?.(event);
  }
}
