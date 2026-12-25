/**
 * D2 Rolling Upgrade types — production-grade orchestration for
 * zero-downtime upgrades: batch strategies, canary deployment,
 * health gating, and automatic rollback.
 *
 * @module @agentix-e/db-node/rollingupgrade/interfaces
 */

import type { MonotonicClock } from '../../core/index.js';

// ── Health ──────────────────────────────────────────────────

/** Health check result for a single node or service. */
export interface HealthStatus {
  /** Whether the check passed. */
  healthy: boolean;
  /** Named check outputs (e.g. "latency": "12ms", "errors": "0"). */
  details: Record<string, string | number | boolean>;
  /** Timestamp of the check (ms since epoch). */
  checkedAt: number;
}

/** Aggregated health of a candidate (canary or batch). */
export interface BatchHealth {
  /** Aggregate healthy? (all checks passed). */
  healthy: boolean;
  /** Per-node health snapshots. */
  nodes: HealthStatus[];
  /** Evaluation timestamp. */
  evaluatedAt: number;
}

// ── Strategy ────────────────────────────────────────────────

/** Rolling upgrade batch strategy. */
export type BatchStrategy =
  | 'fixed_size' // Fixed node count per batch
  | 'percentage' // Percentage of remaining nodes
  | 'one_by_one' // Serial, one node at a time
  | 'all_at_once'; // Immediate full rollout (no batches)

/** Canary deployment strategy. */
export interface CanaryConfig {
  /** Fraction of nodes (0-1) promoted to canary phase first. */
  fraction: number;
  /** How long the canary runs before promotion (ms). */
  bakeTimeMs: number;
  /** Health checks that must pass before full rollout. */
  requiredChecks: string[];
  /** Maximum canary nodes (absolute cap). */
  maxCanaryNodes?: number;
}

/** Rollback trigger policy. */
export type RollbackTrigger =
  | 'on_first_failure' // Any single node failure
  | 'on_batch_threshold' // >N% of batch fails
  | 'on_canary_failure' // Canary health check fails
  | 'on_degradation' // SLO degradation detected
  | 'manual_only'; // Only manual rollback

/**
 * What an upgrading node reports about itself.
 *
 * The orchestrator can drain a node, change its state label and start a timer
 * without knowing anything about the database. What it cannot do without a probe
 * is answer the only question an upgrade exists to answer: *is this node running
 * the target version now?* Before this interface the orchestrator simulated the
 * upgrade with a zero-length sleep and then marked the node `completed`, so
 * `upgradedNodes` counted nodes it had relabelled rather than nodes it had
 * verified — and a node that failed to come up was reported as upgraded.
 *
 * The probe is the engine adapter's job, which is why it is two methods and no
 * types from any engine: a PostgreSQL adapter reads `SHOW server_version`, a
 * key-value store reads its build string, and neither is visible here.
 */
export interface IVersionProbe {
  /**
   * The version the node reports it is running, or `null` when it cannot answer
   * yet.
   *
   * `null` is not failure. A node that is shutting down to be replaced, or that
   * has not finished starting, has no version to report — that is the expected
   * state in the middle of an upgrade, and the orchestrator waits for it to
   * become a version rather than treating silence as a verdict.
   */
  reportedVersion(nodeId: string): Promise<string | null>;

  /**
   * Ask the node to restart onto `version`.
   *
   * Optional, because the restart is often not the middleware's to command: a
   * caller whose deployment tool replaces the process leaves this out and lets
   * {@link reportedVersion} report the outcome. A probe that implements it lets
   * the orchestrator drive the whole upgrade, and a rejection here fails the node
   * with the probe's own reason — a request that could not be delivered is not an
   * upgrade that is merely slow.
   *
   * The returned `fromVersion` is optional evidence the host already knows which
   * version it is replacing; when omitted, the orchestrator records any old
   * version it observes during polling.
   */
  requestUpgrade?(nodeId: string, version: string): Promise<void | UpgradeRequestResult>;

  /**
   * Ask the node to return to a previous version during rollback.
   *
   * Optional. When absent, the orchestrator records the rollback state and the
   * host restores the version with its own deployment tooling. When present,
   * `rollback()` and the failure policies call it with the version the node
   * reported before its upgrade started (or `undefined` when no old version was
   * observable); a rejection marks the node failed and is recorded in the event
   * trail instead of being hidden behind `rolled_back`.
   */
  rollback?(nodeId: string, version: string | undefined): Promise<void>;
}

/** Optional evidence returned by `requestUpgrade`. */
export interface UpgradeRequestResult {
  readonly fromVersion?: string;
}

/** Input a batch planner sees: the node list and the strategy the plan asked for. */
export interface BatchPlanInput {
  readonly nodes: readonly string[];
  readonly batchStrategy: BatchStrategy;
  readonly batchSize?: number;
}

/** One ordered batch a planner produced. */
export interface PlannedRolloutBatch {
  readonly nodes: readonly string[];
}

/**
 * What a planner returns.
 *
 * `feasible: false` means the topology cannot run the rollout without losing
 * quorum or crossing another safety boundary. The orchestrator refuses such a
 * plan unless `allowInfeasible` is set, so an unsafe rollout needs an explicit
 * operator decision rather than a silently dropped batch.
 */
export interface BatchPlanResult {
  readonly batches: readonly PlannedRolloutBatch[];
  readonly feasible?: boolean;
  readonly note?: string;
  readonly unplanned?: readonly { readonly id: string; readonly reason: string }[];
}

/**
 * Engine-agnostic batch planner port.
 *
 * The node package owns the plan shape; a topology-aware adapter (for example
 * the cluster package's `ClusterBatchPlanner`) owns the sequence: quorum budget,
 * learners first, leader last, zones spread.
 */
export interface IBatchPlanner {
  plan(input: BatchPlanInput): BatchPlanResult | Promise<BatchPlanResult>;
}

/** The context a pre/post hook receives. */
export interface UpgradeHookContext {
  readonly planId: string;
  readonly targetVersion: string;
  readonly batchIndex?: number;
  readonly nodeId?: string;
}

/** A named hook the plan can reference through `preScript` / `postScript`. */
export type UpgradeHook = (context: UpgradeHookContext) => void | Promise<void>;

/** What a real drain callback reports for one node. */
export interface DrainNodeResult {
  readonly drained: boolean;
  readonly inFlight?: number;
  readonly queueDepth?: number;
}

/** Optional constructor seam for the rolling upgrade orchestrator. */
export interface RollingUpgradeOrchestratorOptions {
  /** Override the minimum canary bake time (default 10 000 ms). */
  minBakeMs?: number;
  /** Injectable sleep for testing; defaults to real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** The node's own account of the version it is running. */
  probe?: IVersionProbe;
  /**
   * Monotonic epoch clock for the `maxDurationMs` budget; a backwards step
   * cannot erase elapsed time. The orchestrator wraps even an injected source.
   */
  clock?: MonotonicClock;
  /**
   * Topology-aware batch planner. When supplied, its order and batch boundaries
   * replace the strategy's plain chunking; `feasible: false` refuses the plan
   * unless the plan sets `allowInfeasible`.
   */
  planner?: IBatchPlanner;
  /** Named hooks a plan can reference through `preScript` and `postScript`. */
  hooks?: Readonly<Record<string, UpgradeHook>>;
}

/** Graceful drain configuration for nodes being replaced. */
export interface DrainConfig {
  /**
   * Drain timeout (ms). A graceful window (`connectionDrainMs`) longer than
   * this budget is a drain timeout, not a wait that simply continues.
   */
  timeoutMs: number;
  /** Whether to wait for in-flight requests to complete. */
  waitForInflight: boolean;
  /** Connection draining delay before shutdown (ms). */
  connectionDrainMs: number;
  /**
   * Real drain callback (for example the control plane's `C-08` face drain).
   *
   * When supplied, the orchestrator calls it instead of sleeping for
   * `connectionDrainMs`: `{ drained: true }` lets the upgrade proceed, and
   * `{ drained: false }` follows the timeout path (`forceStop`, or abort). The
   * callback owns waiting for in-flight work; the orchestrator owns the verdict.
   */
  drainNode?: (nodeId: string, options: { timeoutMs: number }) => Promise<DrainNodeResult>;
  /**
   * Engine-agnostic port that forcibly stops a node whose drain exceeded its
   * budget. The framework cannot own a kill signal for every engine, so the
   * caller supplies it. When a drain times out and this port is absent, the
   * orchestrator fails fast instead of silently pretending the drain finished.
   */
  forceStop?: (nodeId: string) => Promise<void>;
}

// ── Plan ────────────────────────────────────────────────────

/** Full rolling upgrade plan. */
export interface RollingUpgradePlan {
  /** Unique plan identifier. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Target version or build identifier. */
  targetVersion: string;
  /** Node identifiers to upgrade. */
  nodes: string[];
  /** Batch strategy. */
  batchStrategy: BatchStrategy;
  /** Batch size (used with fixed_size and percentage strategies). */
  batchSize?: number;
  /** Canary configuration (if nil, no canary). */
  canary?: CanaryConfig;
  /** Rollback trigger policy. */
  rollbackTrigger: RollbackTrigger;
  /** Batch failure threshold (0-1) for on_batch_threshold. */
  batchFailureThreshold?: number;
  /** Drain configuration for nodes. */
  drain?: DrainConfig;
  /** Pre-upgrade script / hook identifier. */
  preScript?: string;
  /** Post-upgrade script / hook identifier. */
  postScript?: string;
  /**
   * Execute a plan a planner marked infeasible.
   *
   * Defaults to false: a topology that cannot afford the rollout is an outage
   * window, not a rolling upgrade, and running it requires saying so.
   */
  allowInfeasible?: boolean;
  /** Health checks required before promoting a batch. */
  healthCheckNames: string[];
  /** Maximum total duration (ms) before auto-abort. */
  maxDurationMs?: number;
  /**
   * How long a node may take to report `targetVersion` (ms, default 30 000).
   *
   * Counted in polls rather than against a wall clock, so a caller that injects
   * an instant sleep still gets a deterministic number of attempts instead of a
   * spin whose length depends on the machine.
   */
  upgradeTimeoutMs?: number;
  /** Delay between version polls (ms, default 250). */
  upgradePollIntervalMs?: number;
}

// ── Batch & Phase ───────────────────────────────────────────

/** State of a single node during the upgrade. */
export interface NodeUpgradeState {
  nodeId: string;
  status: 'pending' | 'draining' | 'upgrading' | 'health_check' | 'completed' | 'failed' | 'rolled_back';
  startedAt?: number;
  completedAt?: number;
  /**
   * The version the node said it was running, once it said the target one.
   *
   * Absent while the node is in flight and absent on a node that failed to reach
   * the target: this is the evidence, not the intention, so a node nobody
   * confirmed carries no version at all.
   */
  reportedVersion?: string;
  /** The version reported before the node was asked to upgrade, when observable. */
  fromVersion?: string;
  error?: string;
}

/** A batch of nodes progressing through the rollout. */
export interface UpgradeBatch {
  /** 1-based batch index. */
  index: number;
  /** Node states in this batch. */
  nodes: NodeUpgradeState[];
  /** Overall batch status. */
  status: 'pending' | 'running' | 'completed' | 'failed' | 'rolled_back';
  /** If this is the canary batch. */
  isCanary: boolean;
}

/** Overall phase of the upgrade orchestration. */
export type UpgradePhase =
  | 'idle'
  | 'validating'
  | 'canary'
  | 'rolling'
  | 'health_checking'
  | 'completing'
  | 'rolling_back'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'paused';

// ── Events ──────────────────────────────────────────────────

/** Event emitted during a rolling upgrade lifecycle. */
export interface RollingUpgradeEvent {
  type:
    | 'plan_validated'
    | 'batch_started'
    | 'node_drained'
    | 'drain_timeout'
    | 'force_stop_applied'
    | 'batch_health_checked'
    | 'batch_promoted'
    | 'node_version_confirmed'
    | 'node_rollback_started'
    | 'node_rollback_completed'
    | 'node_rollback_failed'
    | 'batch_failed'
    | 'canary_started'
    | 'canary_health_checked'
    | 'canary_promoted'
    | 'canary_failed'
    | 'rollback_triggered'
    | 'rollback_completed'
    | 'hook_started'
    | 'hook_completed'
    | 'upgrade_completed'
    | 'upgrade_aborted'
    | 'paused'
    | 'resumed';
  timestamp: number;
  batchIndex?: number;
  nodeId?: string;
  details: Record<string, unknown>;
}

/** Aggregate statistics after upgrade. */
export interface RollingUpgradeStats {
  planId: string;
  totalNodes: number;
  upgradedNodes: number;
  failedNodes: number;
  rolledBackNodes: number;
  totalBatches: number;
  completedBatches: number;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  phase: UpgradePhase;
  events: RollingUpgradeEvent[];
}

/** A live view of one orchestrated rollout, as the control plane reports it. */
export interface RollingUpgradeStatus {
  planId: string;
  phase: UpgradePhase;
  totalNodes: number;
  upgradedNodes: number;
  failedNodes: number;
  rolledBackNodes: number;
  totalBatches: number;
  completedBatches: number;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  error?: string;
  batches: UpgradeBatch[];
  events: RollingUpgradeEvent[];
}
