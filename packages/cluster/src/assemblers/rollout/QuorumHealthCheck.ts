/**
 * IT-394 — a quorum-proof health check for the node rolling-upgrade orchestrator.
 *
 * `RollingUpgradeOrchestrator` gates every batch on a host-supplied health check
 * and has no membership view. A cluster host had to write the same check each
 * time: read the member snapshot, ask which voters answer, and pass only when a
 * majority of voters and the leader are alive. This helper writes it once over
 * two callbacks — a snapshot and an optional liveness probe — and returns a
 * `BatchHealth` the orchestrator already understands.
 *
 * Without `isAlive` the snapshot is treated as the set of live voters; supply
 * `isAlive` (a control-plane request, a ping, a Raft connection state) to prove
 * liveness rather than assume it.
 *
 * @module @agentix-e/db-cluster/assemblers/rollout
 */

import type { BatchHealth, HealthStatus } from '@agentix-e/db-node/rollingupgrade';
import type { ClusterMember } from '../interfaces/index.js';
import { leaderOf, quorumOf, votersOf } from '../membership/quorum.js';
import type { ClusterMemberSource } from './ClusterBatchPlanner.js';

export interface QuorumHealthOptions {
  /** The live member snapshot. */
  readonly members: ClusterMemberSource;
  /** Whether one voter is alive; omitted means the snapshot is already live. */
  readonly isAlive?: (member: ClusterMember) => Promise<boolean> | boolean;
}

/**
 * Build a `(nodeId) => BatchHealth` check that proves a voter majority and a
 * live leader. The returned check ignores `nodeId`: quorum is a property of the
 * group, and every node in the batch is gated on the same proof.
 */
export function quorumHealthCheck(options: QuorumHealthOptions): (nodeId: string) => Promise<BatchHealth> {
  return async () => {
    const members = await options.members();
    const voters = votersOf(members);
    const nodes: HealthStatus[] = [];
    const alive: ClusterMember[] = [];
    for (const voter of voters) {
      const ok = options.isAlive === undefined ? true : await options.isAlive(voter);
      if (ok) alive.push(voter);
      nodes.push({
        healthy: ok,
        details: { nodeId: voter.id, role: voter.role, alive: ok },
        checkedAt: Date.now(),
      });
    }
    const quorum = quorumOf(voters.length);
    // An empty snapshot has no leader either, so the leader test refuses it
    // without a separate non-empty guard.
    const healthy = alive.length >= quorum && leaderOf(alive) !== null;
    return { healthy, nodes, evaluatedAt: Date.now() };
  };
}
