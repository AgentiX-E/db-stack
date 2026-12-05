/**
 * Load-aware Multi-Raft leader balancing, decoupled from leader election.
 *
 * This is a pure decision module: it reads a snapshot of group leadership and
 * per-node load signals supplied by the host, then returns the transfers the
 * host should execute. It never performs a transfer, opens a socket or knows
 * anything about a consensus implementation or storage engine.
 *
 * Every signal arrives through the {@link ILeaderLoadSource} port. `undefined`
 * or a non-finite number means "no signal" and is skipped rather than treated
 * as an idle node; with no signals registered the plan is a safe no-op.
 */

/** One group's current leadership and replica membership. */
export interface GroupLeaderInfo {
  groupId: string;
  leaderId: string;
  followerIds: string[];
}

/** An opaque host-defined load value for one node; lower is preferable. */
export interface NodeLoadSignal {
  nodeId: string;
  load: number;
}

/** Tuning knobs for one planning tick. */
export interface LeaderBalancerConfig {
  /** Minimum leader-minus-follower delta that justifies a transfer; default 10. */
  maxImbalance?: number;
  /** Maximum proposals per tick; absent means no cap. */
  maxTransfersPerTick?: number;
}

/** A leadership change the host should carry out. */
export interface LeaderTransfer {
  groupId: string;
  fromNodeId: string;
  toNodeId: string;
}

/**
 * The load-signal port. A node with no signal is not a candidate: the balancer
 * never assumes an unreported node is idle.
 */
export interface ILeaderLoadSource {
  load(nodeId: string): number | undefined;
}

interface Candidate {
  transfer: LeaderTransfer;
  delta: number;
}

/** `undefined` and non-finite values both mean "no usable signal". */
function usableLoad(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

/**
 * Plan leader transfers for one tick.
 *
 * Each group contributes at most one proposal, aimed at its least-loaded
 * eligible follower. Proposals are ordered by descending load delta, ties are
 * broken by group id, then stampede protection keeps each target node unique
 * and the configured per-tick cap is applied. A repeated target is resolved in
 * that sorted order, so equal-delta conflicts go to the lowest group id.
 */
export function planLeaderTransfers(
  groups: GroupLeaderInfo[],
  config: LeaderBalancerConfig,
  load: ILeaderLoadSource,
): LeaderTransfer[] {
  const maxImbalance = config.maxImbalance ?? 10;
  const maxTransfers = config.maxTransfersPerTick ?? Number.POSITIVE_INFINITY;
  const candidates: Candidate[] = [];

  for (const g of groups) {
    if (g.groupId.length === 0) {
      throw new Error('invalid groupId');
    }
    const leaderLoad = load?.load?.(g.leaderId);
    if (!usableLoad(leaderLoad)) continue;

    let bestFollower: { nodeId: string; load: number } | undefined;
    for (const followerId of g.followerIds) {
      const followerLoad = load?.load?.(followerId);
      if (!usableLoad(followerLoad)) continue;
      if (bestFollower === undefined || followerLoad < bestFollower.load) {
        bestFollower = { nodeId: followerId, load: followerLoad };
      }
    }
    if (bestFollower === undefined) continue;

    const delta = leaderLoad - bestFollower.load;
    if (delta > maxImbalance) {
      candidates.push({
        transfer: { groupId: g.groupId, fromNodeId: g.leaderId, toNodeId: bestFollower.nodeId },
        delta,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      b.delta - a.delta ||
      (a.transfer.groupId < b.transfer.groupId ? -1 : a.transfer.groupId > b.transfer.groupId ? 1 : 0),
  );

  const transfers: LeaderTransfer[] = [];
  const plannedGroups = new Set<string>();
  const targetedNodes = new Set<string>();
  for (const candidate of candidates) {
    if (transfers.length >= maxTransfers) break;
    if (plannedGroups.has(candidate.transfer.groupId)) continue;
    plannedGroups.add(candidate.transfer.groupId);
    if (targetedNodes.has(candidate.transfer.toNodeId)) continue;
    targetedNodes.add(candidate.transfer.toNodeId);
    transfers.push(candidate.transfer);
  }
  return transfers;
}

/** Stateful facade that keeps the config and signal port across ticks. */
export class LeaderBalancer {
  constructor(
    private readonly config: LeaderBalancerConfig,
    private readonly load: ILeaderLoadSource,
  ) {}

  plan(groups: GroupLeaderInfo[]): LeaderTransfer[] {
    return planLeaderTransfers(groups, this.config, this.load);
  }
}
