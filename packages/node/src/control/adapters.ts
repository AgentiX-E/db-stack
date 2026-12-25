/**
 * Reference adapters from this package's own subsystems to the host ports.
 *
 * The control surface is engine-agnostic: it asks a host what it knows and
 * expects an answer in a small, documented shape. This module supplies that
 * answer for the two subsystems in this package that already exist — the audit
 * store and the configuration watcher — so a node can be wired without writing
 * a translation layer, and so the translation itself is testable against the
 * real subsystems rather than against a description of them.
 *
 * Nothing here reaches for a socket or an engine: an adapter takes an
 * already-constructed component and returns callbacks over it.
 */

import type { IAuditStore } from '../audit/interfaces/index.js';
import type { ContractCatalog, ImplementationRecord } from '../contract/catalog.js';
import type { DecisionTrace, TraceEntry } from '../contract/trace.js';
import type { ProviderRegistry } from '../core/provider.js';
import type { IConfigWatcherV2, ReloadResult } from '../configwatcher/index.js';
import type { IExperimentRunner } from '../experiment/interfaces/index.js';
import { ExperimentError } from '../experiment/errors.js';
import type { ExtensionRegistry } from '../extension/ExtensionRegistry.js';
import { ExtensionUpgradeError } from '../extension/ExtensionUpgradeOrchestrator.js';
import type { ExtensionUpgradeOrchestrator, ExtensionUpgradeStats } from '../extension/ExtensionUpgradeOrchestrator.js';
import { ExtensionDownloadError } from '../extension/ExtensionDownloader.js';
import { ExtensionLifecycleError } from '../extension/ExtensionLifecycleManager.js';
import type { ExtensionLifecycleManager } from '../extension/ExtensionLifecycleManager.js';
import { ExtensionRolloutError } from '../extension/ExtensionRolloutCoordinator.js';
import { UpgradeControlError } from '../rollingupgrade/impl/RollingUpgradeController.js';
import type { RollingUpgradeController } from '../rollingupgrade/impl/RollingUpgradeController.js';
import type { IQuotaTree, IViewPolicyRegistry } from '../governance/interfaces/index.js';
import { GovernanceError } from '../governance/errors.js';
import type {
  AuditEventView,
  AuditPage,
  AuditPort,
  AuditQuery,
  ConfigApply,
  ConfigPort,
  ContractsPort,
  DecisionPage,
  DecisionQuery,
  DecisionSummary,
  ExperimentsPort,
  ExtensionLifecyclePort,
  ExtensionsPort,
  JsonRecord,
  PoliciesPort,
  QuotasPort,
  UpgradesPort,
} from './ports.js';
import { PortConflictError, PortRejectionError } from './server/PortRejection.js';

/** Rows the audit endpoint returns when the caller does not say. */
const DEFAULT_AUDIT_LIMIT = 100;

/** The hard ceiling, so one request cannot ask for an unbounded scan. */
const MAX_AUDIT_LIMIT = 1_000;

/** The tenant recorded on an entry, when the writer recorded one. */
function tenantOf(details: Record<string, unknown> | undefined): string | null {
  const tenant = details?.['tenant'];
  return typeof tenant === 'string' && tenant.length > 0 ? tenant : null;
}

/** Project a stored entry onto the wire shape the endpoint promises. */
function viewOf(entry: {
  id: string;
  timestamp: string;
  actor: string;
  operation: string;
  resource: string;
  result: string;
  severity: string;
  details?: Record<string, unknown>;
}): AuditEventView {
  return {
    id: entry.id,
    at: entry.timestamp,
    actor: entry.actor,
    operation: entry.operation,
    resource: entry.resource,
    result: entry.result,
    severity: entry.severity,
    tenant: tenantOf(entry.details),
  };
}

/**
 * Adapt an audit store to the control surface's audit port.
 *
 * Two filtering strategies, chosen by what the store can do:
 *
 *   - Without a tenant filter the store answers `limit`/`offset` itself, so the
 *     scan is bounded by the page size.
 *   - With a tenant filter the store has no tenant column, so the page is
 *     selected from a filtered scan. That is O(entries) in the worst case and
 *     is stated here rather than hidden: a store that indexes tenants natively
 *     should provide its own port instead of using this adapter.
 *
 * The cursor is the offset of the next entry, as a decimal string. It is opaque
 * to callers and stable under appends, which is what a cursor over an
 * append-only trail can promise.
 */
export function auditStorePort(store: IAuditStore): AuditPort {
  return {
    events: async (query: AuditQuery): Promise<AuditPage> => {
      const limit = Math.min(query.limit ?? DEFAULT_AUDIT_LIMIT, MAX_AUDIT_LIMIT);
      const offset = query.cursor === undefined ? 0 : Number(query.cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        // The cursor is opaque to callers, so the surface cannot validate it: only
        // this adapter knows the shape it issued. A refusal therefore leaves here
        // typed, and the listener answers `400 E_PROTOCOL` rather than `500`.
        throw new PortRejectionError(`the cursor "${String(query.cursor)}" is not an offset this node issued`);
      }

      if (query.tenant === undefined) {
        const entries = await store.query({ limit, offset });
        const nextCursor = entries.length === limit ? String(offset + limit) : null;
        return { events: entries.map(viewOf), nextCursor };
      }

      const entries = await store.query({});
      const matching = entries.filter((entry) => tenantOf(entry.details) === query.tenant);
      const page = matching.slice(offset, offset + limit);
      const nextCursor = offset + limit < matching.length ? String(offset + limit) : null;
      return { events: page.map(viewOf), nextCursor };
    },
  };
}

/** How a configuration watcher is adapted. */
export interface ConfigWatcherAdapterOptions {
  /** The JSON Schema document the node publishes for its configuration. */
  readonly schema?: () => JsonRecord;
  /** Keys whose change cannot take effect without a process restart. */
  readonly restartRequired?: (keys: readonly string[]) => readonly string[];
  /**
   * Refuse a patch key the published document does not declare.
   *
   * Defaults to `true` whenever a `schema` is supplied. The watcher deliberately
   * accepts an undeclared key with a warning — a schema is assembled from whatever
   * subsystems a deployment loaded, and a key can legitimately arrive before the
   * module that reads it. A *remote patch* is a different caller: an operator typing
   * `edge.upstreamnPort` gets `200 { applied: true }`, and the value waits in the
   * store for a reader that will never exist. The typo is silent at the store and
   * visible only as a setting that has no effect, which is the most expensive way
   * for a control plane to be wrong.
   *
   * A host that stages keys ahead of its schema sets this to `false` and says so in
   * its own documentation; the default is the strict reading.
   */
  readonly rejectUnknownKeys?: boolean;
}

/** Turn one failed key's validation report into a sentence an operator can act on. */
function rejectionOf(result: ReloadResult): ConfigApply['rejected'] {
  return result.failedKeys.map((key) => {
    const messages = result.validationResults[key]?.errors.map((error) => error.message) ?? [];
    return { key, reason: messages.length === 0 ? 'rejected by the configuration schema' : messages.join('; ') };
  });
}

/**
 * The keys a published document declares, or `null` when it declares no key set.
 *
 * `null` is not "nothing is allowed" — it is "this document cannot answer the
 * question", and a port that answered "nothing is allowed" for a document without a
 * `properties` object would refuse every patch a host did not expect. The check
 * belongs to the document, so a host that publishes no key set does not get one.
 */
function declaredKeys(document: JsonRecord): readonly string[] | null {
  const properties = document['properties'];
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) return null;
  return Object.keys(properties);
}

/** The sentence an operator reads when a key is not one this node declares. */
function undeclaredReason(key: string, declared: readonly string[]): string {
  return declared.length === 0
    ? `"${key}" is not a configuration key of this node, and its published schema declares none`
    : `"${key}" is not a configuration key of this node; the published schema declares ${declared.join(', ')}`;
}

/**
 * Adapt a configuration watcher to the control surface's configuration port.
 *
 * `reload(values, dryRun)` is already the contract C-04 promises — validate the
 * whole patch, apply nothing on any failure, and report the keys that failed —
 * so the adapter maps rather than reimplements. A watcher whose `reload` throws
 * is not translated into a success: the exception reaches the listener, which
 * reports `E_HANDLER_FAILED` with the message, because a configuration patch
 * that did not happen must never look like one that did.
 *
 * One check is added on top of `reload`, and it is the reason this is an adapter
 * rather than one line of delegation: a key the published document does not declare
 * is refused here, before the watcher sees the patch. The refusal names the declared
 * keys, because `"edge.upstreamnPort" is not a configuration key` leaves an operator
 * to guess the spelling while the list ends the guess.
 */
export function configWatcherPort(watcher: IConfigWatcherV2, options?: ConfigWatcherAdapterOptions): ConfigPort {
  const strict = options?.rejectUnknownKeys !== false && options?.schema !== undefined;
  return {
    read: () => watcher.snapshot(),
    apply: async (patch: JsonRecord, settings): Promise<ConfigApply> => {
      if (strict) {
        const declared = declaredKeys(options!.schema!());
        if (declared !== null) {
          const unknown = Object.keys(patch).filter((key) => !declared.includes(key));
          if (unknown.length > 0) {
            // Nothing reached the watcher, so nothing can have landed: the refusal is
            // atomic for the same reason the validator's is, by construction rather
            // than by a rollback that could fail.
            return {
              applied: false,
              rejected: unknown.map((key) => ({ key, reason: undeclaredReason(key, declared) })),
              restartRequired: [],
            };
          }
        }
      }
      const result = watcher.reload({ ...patch }, settings.dryRun);
      return {
        applied: result.success,
        rejected: rejectionOf(result),
        restartRequired: options?.restartRequired === undefined ? [] : [...options.restartRequired(result.changedKeys)],
      };
    },
    ...(options?.schema === undefined ? {} : { schema: options.schema }),
  };
}

/**
 * The error documents this listener can emit, and nothing else.
 *
 * A host that has no engine-specific dictionary can still answer C-27 honestly:
 * the answer is short, and every code in it is one a client can actually
 * receive. A host with more codes appends them.
 */
export const CONTROL_ERROR_DOCUMENTS = Object.freeze([
  { code: 'E_UNKNOWN_ENDPOINT', meaning: 'No endpoint is defined at this path.', retryable: false },
  { code: 'E_METHOD_NOT_ALLOWED', meaning: 'The path exists; the method does not apply to it.', retryable: false },
  {
    code: 'E_SCOPE_DENIED',
    meaning: 'The caller authenticated but does not hold the required scope.',
    retryable: false,
  },
  { code: 'E_NOT_FOUND', meaning: 'The resource named in the path does not exist on this node.', retryable: false },
  { code: 'E_CAPABILITY_GAP', meaning: 'The host did not supply the callback the endpoint needs.', retryable: false },
  {
    code: 'E_NOT_READY',
    meaning: 'The host supplied the callback, but the subsystem it reads from is not running.',
    retryable: true,
  },
  { code: 'E_PROTOCOL', meaning: 'The request is not the shape the endpoint accepts.', retryable: false },
  {
    code: 'E_CONFLICT',
    meaning: 'The request conflicts with an operation already running on this node.',
    retryable: true,
  },
  { code: 'E_REQUEST_TOO_LARGE', meaning: 'The request body exceeded the configured limit.', retryable: false },
  {
    code: 'E_HANDLER_FAILED',
    meaning: 'The endpoint failed while executing; the cause is in the detail.',
    retryable: true,
  },
] as const);

/**
 * An error catalogue for hosts without an engine-specific one.
 *
 * Duplicate codes are a defect, not an override: two entries with the same code
 * would make the dictionary ambiguous, so the constructor refuses.
 */
export function errorCataloguePort(additional: readonly { code: string; meaning: string; retryable: boolean }[] = []): {
  catalogue: () => readonly { code: string; meaning: string; retryable: boolean }[];
} {
  const all = [...CONTROL_ERROR_DOCUMENTS, ...additional];
  const seen = new Set<string>();
  for (const document of all) {
    if (seen.has(document.code)) {
      throw new Error(`errorCataloguePort: the code "${document.code}" is declared twice`);
    }
    seen.add(document.code);
  }
  return { catalogue: () => all };
}

/**
 * The registered views, answered from the registry that enforces them.
 *
 * The `viewId` argument wins over the one inside `view`. They cannot differ when
 * the request came through `PUT /control/policies/views/{viewId}` — the surface
 * builds the document from the path — but a host that called the port directly
 * could pass a mismatched pair, and silently registering the body's id would
 * leave the addressed resource untouched while answering `applied`. The path is
 * the address; the body describes it.
 */
export function viewPoliciesPort(registry: IViewPolicyRegistry): PoliciesPort {
  return {
    list: () => registry.list(),
    put: (viewId, view) => blameCaller(() => registry.put({ viewId, columns: view.columns, policy: view.policy })),
  };
}

/** The quota tree, answered from the tree the data path admits through. */
export function quotaScopesPort(tree: IQuotaTree): QuotasPort {
  return {
    list: () => tree.list(),
    put: (scope, limits) => blameCaller(() => tree.set(scope, limits)),
  };
}

/** Experiment runs, answered from the runner that also serves other suites. */
export function experimentRunsPort(runner: IExperimentRunner): ExperimentsPort {
  return {
    start: (request) => blameCaller(() => runner.start(request)),
    get: (runId) => runner.get(runId),
  };
}

/**
 * Re-throw a refusal that blames the caller as a `PortRejectionError`.
 *
 * `GovernanceError` and `ExperimentError` are the two vocabularies that mean
 * "the request was not one this node can honour": a view with no columns, a
 * scope with an empty segment, a suite name this node does not register. The
 * listener turns `PortRejectionError` into `400 E_PROTOCOL`, which is the answer
 * a client can act on. Anything else — a full disk, a denied file, a bug — is
 * left alone so it becomes a `500` and pages somebody, which is the whole reason
 * the two error types were separated in the first place.
 */
async function blameCaller<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GovernanceError || error instanceof ExperimentError) {
      throw new PortRejectionError(error.message);
    }
    throw error;
  }
}

/** Rows the decisions endpoint returns when the caller does not say. */
const DEFAULT_DECISION_LIMIT = 20;

/** Project one catalog implementation onto the wire shape. */
function implementationViewOf(record: ImplementationRecord): {
  token: string;
  implId: string;
  contractVersion: string;
  engineType: string | null;
  effectivePriority: number;
  prioritySource: string;
} {
  return {
    token: record.token,
    implId: record.implId,
    contractVersion: record.contractVersion,
    engineType: record.engineType,
    effectivePriority: record.effectivePriority,
    prioritySource: record.prioritySource,
  };
}

/** Project one trace entry onto the wire shape. */
function decisionViewOf(entry: TraceEntry): DecisionSummary {
  return {
    decisionId: entry.decision.decisionId,
    token: entry.token,
    catalog: entry.decision.catalog,
    contractId: entry.decision.contractId,
    contractEpoch: entry.decision.contractEpoch,
    reason: entry.decision.reason,
    selected: entry.decision.selected,
    degraded: entry.decision.degraded,
    candidates: entry.decision.candidates.map((candidate) => candidate.implId),
  };
}

/** The page shape a trace produces, with the cursor that reads further forward. */
function pageOf(entries: readonly TraceEntry[], dropped: number): DecisionPage {
  const last = entries.at(-1);
  return {
    decisions: entries.map((entry) => decisionViewOf(entry)),
    nextCursor: last === undefined ? null : String(last.ordinal),
    dropped,
  };
}

/**
 * The contract plane, answered by the catalog, the registry and the trace.
 *
 * This is the adapter that makes `C-37`–`C-42` a product rather than a port shape: a
 * node supplies the three objects it already has and the six endpoints answer from
 * state that was written by the paths that actually decide. Nothing here copies: the
 * catalog is read through its own accessors, the registry through `implementations()`
 * and `usage()`, and the trace through `recent`/`since`.
 *
 * Warnings are the catalog's own (a declaration conflict) plus one per token the
 * registry refused, because those are the two things an operator has to act on and
 * neither writes a log line anybody reads.
 */
export function contractsPort(sources: {
  readonly catalog: ContractCatalog;
  readonly registry?: ProviderRegistry;
  readonly trace?: DecisionTrace;
}): ContractsPort {
  const { catalog, registry, trace } = sources;

  return {
    contracts: (query) =>
      catalog
        .list()
        .filter((entry) => query.contractId === undefined || entry.contractId === query.contractId)
        .map((entry) => ({
          contractId: entry.contractId,
          contractVersion: entry.contractVersion,
          compatibilityLevel: entry.compatibilityLevel,
          scope: entry.scope,
          ownedBy: entry.ownedBy,
          declaredBy: entry.declaredBy,
          implementations: entry.implementations.map(implementationViewOf),
        })),

    extensions: () =>
      catalog.loadedExtensions().map((record) => ({
        extensionId: record.extensionId,
        version: record.version,
        contractId: record.contractId,
        contractVersion: record.contractVersion,
        verdict: record.verdict,
        reason: record.reason,
      })),

    implementations: (query) => {
      if (registry !== undefined) {
        return registry
          .implementations()
          .filter((row) => query.token === undefined || row.token === query.token)
          .map(implementationViewOf);
      }
      return catalog
        .list()
        .flatMap((entry) => entry.implementations)
        .filter((row) => query.token === undefined || row.token === query.token)
        .map(implementationViewOf);
    },

    decisions: (query: DecisionQuery) => {
      if (trace === undefined) return { decisions: [], nextCursor: null, dropped: 0 };
      const limit = query.limit ?? DEFAULT_DECISION_LIMIT;
      const entries = query.since === undefined ? trace.recent(limit) : trace.since(query.since, limit);
      return pageOf(entries, trace.dropped);
    },

    usage: () => (registry === undefined ? [] : registry.usage()),

    warnings: () => [
      ...catalog.contractWarnings(),
      ...(registry === undefined
        ? []
        : registry
            .usage()
            .filter((row) => row.refusals > 0)
            .map((row) => ({
              code: row.lastReason ?? 'E_DECISION_REFUSED',
              subject: row.token,
              detail:
                `"${row.token}" refused ${String(row.refusals)} of ${String(row.lookups)} lookups; ` +
                'the last decision is readable at /control/decisions',
            }))),
    ],
  };
}

/**
 * Adapt the extension upgrade orchestrator to the control surface.
 *
 * A slot this node has never heard of — neither a live lease nor a version in
 * its configuration source — is `null`, which C-47 and C-48 answer as `404`.
 * `upgrade` would happily create a slot from any name, so without this check an
 * operator's typo would become a new slot and a success response instead of a
 * refusal naming the name they typed.
 */
export function extensionUpgradesPort(sources: {
  readonly registry: ExtensionRegistry;
  readonly orchestrator: ExtensionUpgradeOrchestrator;
}): ExtensionsPort {
  const { registry, orchestrator } = sources;
  const known = (slotId: string): boolean =>
    registry.resolve(slotId) !== undefined || registry.configuredVersion(slotId) !== undefined;

  return {
    upgrade: async (slotId, request) => {
      if (!known(slotId)) return null;
      let stats: ExtensionUpgradeStats;
      try {
        stats = await orchestrator.upgrade(
          { slotId, version: request.version },
          request.retireTimeoutMs === undefined ? undefined : { retireTimeoutMs: request.retireTimeoutMs },
        );
      } catch (error) {
        if (error instanceof ExtensionUpgradeError && error.code === 'E_EXTENSION_UPGRADE_IN_PROGRESS') {
          throw new PortConflictError(error.message);
        }
        throw error;
      }
      return {
        slotId: stats.slotId,
        ...(stats.fromVersion === undefined ? {} : { fromVersion: stats.fromVersion }),
        toVersion: stats.toVersion,
        loaded: stats.loaded,
        retired: stats.retired,
        phase: stats.phase === 'retiring' ? 'retiring' : 'completed',
        ...(stats.pendingVersion === undefined ? {} : { pendingVersion: stats.pendingVersion }),
        ...(stats.reason === undefined ? {} : { reason: stats.reason }),
      };
    },

    rollback: (slotId) => {
      if (!known(slotId)) return null;
      const stats = orchestrator.rollback(slotId);
      return {
        slotId: stats.slotId,
        rolledBack: stats.rolledBack,
        ...(stats.fromVersion === undefined ? {} : { fromVersion: stats.fromVersion }),
        ...(stats.toVersion === undefined ? {} : { toVersion: stats.toVersion }),
        ...(stats.reason === undefined ? {} : { reason: stats.reason }),
      };
    },
  };
}

/**
 * Map a lifecycle or download refusal onto the listener's two port errors.
 *
 * The control plane distinguishes three answers a port can give: a value, a
 * refusal of the caller's input (`PortRejectionError` → `400`), and a conflict
 * with state the node holds (`PortConflictError` → `409`). Everything else is
 * the node's failure and is rethrown for `500 E_HANDLER_FAILED` — a failed
 * lifecycle hook is not the caller's mistake.
 */
function failLifecycle(error: unknown): never {
  if (error instanceof ExtensionLifecycleError) {
    switch (error.code) {
      // An unknown *slot* is answered `null` before the action is called, so it
      // never reaches this translation; an unknown version is a caller mistake.
      case 'E_LIFECYCLE_UNKNOWN_VERSION':
        throw new PortRejectionError(error.message);
      case 'E_LIFECYCLE_STATE':
      case 'E_LIFECYCLE_IN_PROGRESS':
      case 'E_LIFECYCLE_ROLLOUT_FAILED':
        throw new PortConflictError(error.message);
    }
    throw error;
  }
  if (error instanceof ExtensionDownloadError) {
    if (
      error.code === 'E_EXTENSION_PACKAGE_NOT_FOUND' ||
      error.code === 'E_EXTENSION_VERSION_NOT_FOUND' ||
      error.code === 'E_EXTENSION_REGISTRY_NOT_FOUND'
    ) {
      throw new PortRejectionError(error.message);
    }
    throw error;
  }
  if (error instanceof ExtensionRolloutError) {
    if (error.code === 'E_ROLLOUT_NODE_UNKNOWN' || error.code === 'E_ROLLOUT_INVALID_TARGET') {
      throw new PortRejectionError(error.message);
    }
    throw new PortConflictError(error.message);
  }
  throw error;
}

/**
 * Adapt the extension lifecycle manager to the control surface.
 *
 * Every action answers with the slot snapshot; an action on a slot the manager
 * has never seen answers `null`, which the listener turns into `404` instead of
 * letting a typo create a slot. `install` and `rollingUpdate` are the two
 * exceptions: they are how a slot comes to exist, so an unknown slot is the
 * normal first call. State conflicts and unknown versions are translated into
 * the listener's `409` and `400`; a hook failure stays a node failure.
 */
export function extensionLifecyclePort(sources: {
  readonly manager: ExtensionLifecycleManager;
}): ExtensionLifecyclePort {
  const manager = sources.manager;
  const known = (slotId: string): boolean => manager.snapshot(slotId) !== null;
  const act = async <T>(slotId: string, action: () => Promise<T>): Promise<T | null> => {
    if (!known(slotId)) return null;
    try {
      return await action();
    } catch (error) {
      return failLifecycle(error);
    }
  };

  return {
    list: () => manager.list(),
    get: (slotId) => manager.snapshot(slotId),
    install: async (slotId, request) => {
      try {
        return await manager.install(slotId, request);
      } catch (error) {
        return failLifecycle(error);
      }
    },
    load: (slotId, version) => act(slotId, () => manager.load(slotId, version)),
    start: (slotId, version) => act(slotId, () => manager.start(slotId, version)),
    stop: (slotId, version) => act(slotId, () => manager.stop(slotId, version)),
    unload: (slotId, version) => act(slotId, () => manager.unload(slotId, version)),
    restart: (slotId, version) => act(slotId, () => manager.restart(slotId, version)),
    uninstall: (slotId, version) => act(slotId, () => manager.uninstall(slotId, version)),
    rollingUpdate: async (slotId, request) => {
      try {
        return await manager.rollingUpdate(slotId, request);
      } catch (error) {
        return failLifecycle(error);
      }
    },
    rollouts: (slotId) => {
      if (!known(slotId)) return null;
      return manager.rollouts().filter((verdict) => verdict.slotId === slotId);
    },
    rollout: (slotId, version) => {
      if (!known(slotId)) return null;
      return manager.rollout(slotId, version);
    },
    reportRollout: (slotId, version, report) =>
      act(slotId, async () => manager.reportRollout(slotId, version, report.nodeId, report.ok, report.reason)),
  };
}

/**
 * Adapt the rolling-upgrade controller to the control surface.
 *
 * A second `start` while a plan is in flight is a conflict, not a bad request:
 * the body is valid and replaying it unchanged will not help until the first
 * plan finishes. The error is translated into the listener's 409 refusal rather
 * than passed through as a 500.
 */
export function rollingUpgradesPort(controller: RollingUpgradeController): UpgradesPort {
  return {
    start: (plan) => {
      try {
        return controller.start(plan);
      } catch (error) {
        if (error instanceof UpgradeControlError) throw new PortConflictError(error.message);
        throw error;
      }
    },
    status: (planId) => controller.get(planId),
    pause: (planId) => controller.pause(planId),
    resume: (planId) => controller.resume(planId),
    rollback: (planId) => controller.rollback(planId),
  };
}
