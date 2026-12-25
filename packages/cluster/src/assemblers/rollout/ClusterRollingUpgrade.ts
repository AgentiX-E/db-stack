/**
 * IT-395 — a rolling-upgrade profile that reads the live Raft membership and quorum.
 *
 * `ClusterBatchPlanner` and `quorumHealthCheck` closed the planning half of the
 * host's wiring but still asked the host to produce the member snapshot and the
 * liveness proof. This module reads both from a live Raft group:
 *
 *   - members from `getRaftAdapter().getMembership()` and `getLeader()`, with the
 *     host's names and optional zones;
 *   - quorum from `majorityEvidence()`, so a node handed to the profile checks the
 *     same majority ledger it uses for reads;
 *   - the planner and the health check assembled together, registered on one
 *     orchestrator, and a `planFor()` that fills the node set and quorum gate so the
 *     host only supplies what it uniquely owns: version reporting and replacement,
 *     graceful drain and rollback.
 *
 * Engine-agnostic: a Raft group is an ID list, a leader and a majority answer. No
 * database driver, transport or deployment tool is named here.
 *
 * @module @agentix-e/db-cluster/assemblers/rollout
 */

import {
  RollingUpgradeController,
  RollingUpgradeOrchestrator,
  type BatchHealth,
  type BatchStrategy,
  type CanaryConfig,
  type DrainConfig,
  type HealthStatus,
  type IBatchPlanner,
  type RollingUpgradeOrchestratorOptions,
  type RollingUpgradePlan,
  type RollbackTrigger,
} from '@agentix-e/db-node/rollingupgrade';

import type { ClusterMember } from '../interfaces/index.js';
import { quorumOf, votersOf } from '../membership/quorum.js';
import { ClusterBatchPlanner, type ClusterMemberSource } from './ClusterBatchPlanner.js';

/** The membership shape the Raft group exposes to this adapter. */
export interface RaftRolloutMembership {
  /** Committed voters and learners, ascending raft ids. */
  getMembership(): Promise<{ readonly voters: readonly number[]; readonly learners: readonly number[] }>;
}

/** The live group slice the profile reads. */
export interface RaftRolloutGroup {
  /** The adapter that owns the committed configuration. */
  getRaftAdapter(): RaftRolloutMembership;
  /** The leader raft id, or `null` before one is elected. */
  getLeader(): Promise<number | null>;
  /** The node's own majority evidence; `inMajority` is read only when `known`. */
  majorityEvidence(): { readonly known: boolean; readonly inMajority: boolean };
}

/** How raft ids become node ids, and where each node sits. */
export interface RaftRolloutNaming {
  /** Map a raft id to the node id the host knows; default `node-<raftId>`. */
  readonly nameOf?: (raftId: number) => string;
  /** Failure domain (zone, rack, host) for a member, when the host knows it. */
  readonly zoneOf?: (raftId: number, name: string) => string | undefined;
}

export interface RaftRolloutOptions extends RaftRolloutNaming {
  /** The live group to read. */
  readonly group: RaftRolloutGroup;
}

const DEFAULT_NAME_PREFIX = 'node-';

function nameOf(options: RaftRolloutNaming, raftId: number): string {
  const named = options.nameOf?.(raftId);
  return named === undefined || named.length === 0 ? `${DEFAULT_NAME_PREFIX}${raftId}` : named;
}

function memberOf(options: RaftRolloutNaming, raftId: number, role: ClusterMember['role']): ClusterMember {
  const id = nameOf(options, raftId);
  const zone = options.zoneOf?.(raftId, id);
  return zone === undefined ? { id, role } : { id, role, zone };
}

async function readMembers(options: RaftRolloutOptions): Promise<ClusterMember[]> {
  const adapter = options.group.getRaftAdapter();
  const [membership, leader] = await Promise.all([adapter.getMembership(), options.group.getLeader()]);
  const members: ClusterMember[] = [];
  for (const raftId of membership.voters) {
    members.push(memberOf(options, raftId, raftId === leader ? 'leader' : 'follower'));
  }
  for (const raftId of membership.learners) {
    members.push(memberOf(options, raftId, 'learner'));
  }
  return members;
}

/**
 * A `ClusterMemberSource` over the group's committed configuration and leader.
 *
 * Read on every call so a promotion or a removed member between two plans is
 * reflected without rebuilding the adapter.
 */
export function raftGroupMemberSource(options: RaftRolloutOptions): ClusterMemberSource {
  return () => readMembers(options);
}

export interface RaftQuorumHealthOptions extends RaftRolloutOptions {
  /**
   * Per-member liveness probe; omitted treats the snapshot as live, as
   * `quorumHealthCheck` does. The verdict still requires live `majorityEvidence()`
   * and a leader, so an isolated node cannot pass on a snapshot alone.
   */
  readonly isAlive?: (member: ClusterMember) => Promise<boolean> | boolean;
}

/**
 * Build the health check a profile registers under `cluster-quorum`.
 *
 * Healthy means: the live group reports known majority evidence in the majority,
 * the membership has a leader, and the alive voters still reach a strict majority
 * (learners do not count toward it).
 */
export function raftQuorumHealthCheck(options: RaftQuorumHealthOptions): (nodeId: string) => Promise<BatchHealth> {
  return async () => {
    const members = await readMembers(options);
    const evidence = options.group.majorityEvidence();
    const nodes: HealthStatus[] = [];
    let aliveVoters = 0;
    for (const member of members) {
      const alive = options.isAlive === undefined ? true : await options.isAlive(member);
      if (alive && member.role !== 'learner') aliveVoters += 1;
      nodes.push({
        healthy: alive,
        details: { nodeId: member.id, role: member.role, alive },
        checkedAt: Date.now(),
      });
    }
    const hasLeader = members.some((member) => member.role === 'leader');
    const required = quorumOf(votersOf(members).length);
    return {
      healthy: evidence.known && evidence.inMajority && hasLeader && aliveVoters >= required,
      nodes,
      evaluatedAt: Date.now(),
    };
  };
}

/** The health-check name the profile registers on its orchestrator. */
export const CLUSTER_QUORUM_CHECK = 'cluster-quorum';

/** What the host asks the profile to turn into a plan. */
export interface ClusterRolloutRequest {
  readonly id: string;
  readonly name: string;
  readonly targetVersion: string;
  /** Nodes to include; omitted means every live member, ordered by the planner. */
  readonly nodes?: readonly string[];
  /** Batch shape; default `one_by_one`. */
  readonly batchStrategy?: BatchStrategy;
  /** Batch size or percentage, per the chosen strategy. */
  readonly batchSize?: number;
  readonly canary?: CanaryConfig;
  /** Default `on_first_failure`. */
  readonly rollbackTrigger?: RollbackTrigger;
  readonly batchFailureThreshold?: number;
  /** Overrides the profile-level drain for this plan. */
  readonly drain?: DrainConfig;
  readonly preScript?: string;
  readonly postScript?: string;
  readonly allowInfeasible?: boolean;
  readonly maxDurationMs?: number;
  readonly upgradeTimeoutMs?: number;
  readonly upgradePollIntervalMs?: number;
  /** Extra health checks to run after `cluster-quorum`; duplicates are removed. */
  readonly healthCheckNames?: readonly string[];
}

/** Everything the profile assembled, ready for the host or the control plane. */
export interface ClusterRollingUpgrade {
  readonly orchestrator: RollingUpgradeOrchestrator;
  readonly controller: RollingUpgradeController;
  readonly planner: IBatchPlanner;
  readonly healthCheckName: string;
  readonly healthCheck: (nodeId: string) => Promise<BatchHealth>;
  /** Live members, read on each call. */
  members(): Promise<ClusterMember[]>;
  /** Build a complete plan with the node set and quorum gate already filled in. */
  planFor(request: ClusterRolloutRequest): Promise<RollingUpgradePlan>;
}

/**
 * Profile options: the node orchestrator's own options minus the planner, plus
 * the live group, its naming and an optional plan-level drain.
 */
export interface ClusterRollingUpgradeOptions extends Omit<RollingUpgradeOrchestratorOptions, 'planner'> {
  /** The live Raft group whose membership and quorum are read. */
  readonly group: RaftRolloutGroup;
  readonly nameOf?: (raftId: number) => string;
  readonly zoneOf?: (raftId: number, name: string) => string | undefined;
  readonly isAlive?: (member: ClusterMember) => Promise<boolean> | boolean;
  /** Default drain applied to every `planFor()` result unless the request overrides it. */
  readonly drain?: DrainConfig;
}

/**
 * Build the orchestrator, controller, planner and quorum check in one call.
 *
 * The host still supplies the probe (what version a node reports and how a
 * replacement is requested), the drain callback (which face a node must drain)
 * and any rollback callback — the process-level operations this package does not
 * own. Membership, batch order, quorum proof and the health-check registration are
 * read from the live group.
 */
export function createClusterRollingUpgrade(options: ClusterRollingUpgradeOptions): ClusterRollingUpgrade {
  // Pass the host's choices straight through: the consumers read every one of
  // these with `?.` / `??`, so an explicit `undefined` and an omitted key are
  // the same and no conditional spread has to be kept in step with the types.
  const rollout: RaftRolloutOptions = {
    group: options.group,
    nameOf: options.nameOf,
    zoneOf: options.zoneOf,
  };
  const members = raftGroupMemberSource(rollout);
  const planner = new ClusterBatchPlanner(members);
  const healthCheck = raftQuorumHealthCheck({
    group: options.group,
    nameOf: options.nameOf,
    zoneOf: options.zoneOf,
    isAlive: options.isAlive,
  });
  const orchestrator = new RollingUpgradeOrchestrator({
    minBakeMs: options.minBakeMs,
    sleep: options.sleep,
    probe: options.probe,
    clock: options.clock,
    hooks: options.hooks,
    planner,
  });
  orchestrator.registerHealthCheck(CLUSTER_QUORUM_CHECK, healthCheck);

  return {
    orchestrator,
    controller: new RollingUpgradeController(orchestrator),
    planner,
    healthCheckName: CLUSTER_QUORUM_CHECK,
    healthCheck,
    members: async () => [...(await members())],
    planFor: async (request) => {
      const live = await members();
      const nodes = request.nodes === undefined ? live.map((member) => member.id) : [...request.nodes];
      const requestedChecks = request.healthCheckNames ?? [];
      const healthCheckNames = [
        CLUSTER_QUORUM_CHECK,
        ...new Set(requestedChecks.filter((name) => name !== CLUSTER_QUORUM_CHECK)),
      ];
      const drain = request.drain ?? options.drain;
      return {
        id: request.id,
        name: request.name,
        targetVersion: request.targetVersion,
        nodes,
        batchStrategy: request.batchStrategy ?? 'one_by_one',
        rollbackTrigger: request.rollbackTrigger ?? 'on_first_failure',
        healthCheckNames,
        ...(request.batchSize === undefined ? {} : { batchSize: request.batchSize }),
        ...(request.canary === undefined ? {} : { canary: request.canary }),
        ...(request.batchFailureThreshold === undefined
          ? {}
          : { batchFailureThreshold: request.batchFailureThreshold }),
        ...(drain === undefined ? {} : { drain }),
        ...(request.preScript === undefined ? {} : { preScript: request.preScript }),
        ...(request.postScript === undefined ? {} : { postScript: request.postScript }),
        ...(request.allowInfeasible === undefined ? {} : { allowInfeasible: request.allowInfeasible }),
        ...(request.maxDurationMs === undefined ? {} : { maxDurationMs: request.maxDurationMs }),
        ...(request.upgradeTimeoutMs === undefined ? {} : { upgradeTimeoutMs: request.upgradeTimeoutMs }),
        ...(request.upgradePollIntervalMs === undefined
          ? {}
          : { upgradePollIntervalMs: request.upgradePollIntervalMs }),
      };
    },
  };
}
