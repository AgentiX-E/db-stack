/**
 * IT-394 — the cluster's rollout sequence behind the node orchestrator's port.
 *
 * `ClusterRolloutPlanner` already knows which node order keeps quorum and puts
 * the leader last, but the host had to call it, hand its batches to the node
 * package and then prove the plan was safe. This adapter implements the node
 * package's `IBatchPlanner` port over a live member snapshot, so a host wires
 * one line — `planner: new ClusterBatchPlanner(() => group.members())` — and the
 * orchestrator refuses an infeasible plan before touching a node.
 *
 * Engine-agnostic: the snapshot is a list of ids, roles and zones; nothing here
 * knows a database driver, a transport or a deployment tool.
 *
 * @module @agentix-e/db-cluster/assemblers/rollout
 */

import type { BatchPlanInput, BatchPlanResult, IBatchPlanner } from '@agentix-e/db-node/rollingupgrade';
import type { ClusterMember } from '../interfaces/index.js';
import { ClusterRolloutPlanner } from './ClusterRolloutPlanner.js';

/** Where the live member snapshot comes from. */
export type ClusterMemberSource = () => Promise<readonly ClusterMember[]> | readonly ClusterMember[];

export class ClusterBatchPlanner implements IBatchPlanner {
  private readonly planner = new ClusterRolloutPlanner();

  constructor(private readonly members: ClusterMemberSource) {}

  async plan(input: BatchPlanInput): Promise<BatchPlanResult> {
    const members = await this.members();
    const result = this.planner.plan({
      nodes: [...input.nodes],
      members,
      batchStrategy: input.batchStrategy,
      // The planner applies each strategy's own default for an absent size.
      batchSize: input.batchSize,
    });
    return {
      batches: result.batches.map((batch) => ({ nodes: batch.nodes })),
      feasible: result.feasible,
      note: result.note,
      unplanned: result.unplanned,
    };
  }
}
