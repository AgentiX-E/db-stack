/**
 * C5 Federated Query Router — production-grade distributed query engine.
 *
 * Features:
 *   - 6 routing strategies: round_robin, least_connections, weighted, geo_affinity,
 *     cost_based, leader_only
 *   - Intelligent node selection with health gating, load filtering, and geo-preference
 *   - Fan-out/fan-in execution with partial result merging
 *   - Automatic failover with configurable retry + backoff
 *   - Weighted node ranking with composite scoring
 *   - Cost-based routing with multi-dimensional load thresholds
 *   - Query plan cache for inspection and replay
 *
 * @module @agentix-e/db-federation/impl
 */

import type {
  IFederatedQueryRouter,
  FederatedNode,
  NodeLoad,
  NodeHealth,
  FederatedQuery,
  QueryPlan,
  NodeAssignment,
  RoutingPolicy,
  RoutingStrategy,
  FederatedResult,
  NodeResult,
  NodeExecutor,
  FailoverEvent,
  RouterStats,
  NodeFreshness,
  FreshnessProvider,
  ConsistencyVerdict,
  ConsistencyRejectReason,
  RoutingDecision,
  FollowerReadGate,
  FollowerReadSignal,
} from './types.js';
import { evaluateStrongSignal, evaluateBoundedStaleSignal, type FollowerReadDecision } from './FollowerReadGate.js';

// ── Router Implementation ────────────────────────────────────

/**
 * The reason most blocked nodes gave, ties broken by the reason's own name.
 *
 * `reason` used to be the *first* blocked node's, taken in registration order. The same query
 * over the same facts therefore named `E_NO_CLOSED_TS` on one run and `E_STALE_BOUND_EXCEEDED`
 * on the next — whichever member the election made leader had been registered first — and a
 * caller diffing two boots of one deployment saw two sentences for one state.
 *
 * A vote rather than a severity order: a severity table is a policy somebody has to keep in
 * step with the reason union, while a majority is a statement about the facts that holds
 * whatever order they arrived in. A tie goes to the first reason by name — arbitrary, but
 * stated, and stable. The label is one of several either way, which is why `detail` still
 * carries every node's comparison.
 */
function dominantReason(counts: ReadonlyMap<ConsistencyRejectReason, number>): ConsistencyRejectReason | undefined {
  let best: ConsistencyRejectReason | undefined;
  let bestCount = 0;
  for (const reason of [...counts.keys()].sort()) {
    const count = counts.get(reason) ?? 0;
    if (count > bestCount) {
      best = reason;
      bestCount = count;
    }
  }
  return best;
}

export class FederatedQueryRouter implements IFederatedQueryRouter {
  private nodes = new Map<string, FederatedNode>();
  private policy: RoutingPolicy = DEFAULT_POLICY;
  private planCache = new Map<string, QueryPlan>();
  private failoverHistory: FailoverEvent[] = [];
  private totalQueries = 0;
  private successfulQueries = 0;
  private failedQueries = 0;
  private totalFailovers = 0;
  private totalPlanTimeNs = 0;
  private totalExecTimeMs = 0;
  private lastQueryTimestamp: number | null = null;
  private roundRobinCounter = 0;
  private _freshnessProvider: FreshnessProvider | undefined;
  private _followerReadGate: FollowerReadGate | undefined;
  private _lastConsistencyVerdict: ConsistencyVerdict | undefined;

  // Injectable clock for deterministic timing. Defaults to the real monotonic
  // nanosecond clock (`_nowNs`) and wall-clock milliseconds (`Date.now`).
  // Tests inject a fake clock so elapsed-time arithmetic (`-`) and average
  // division (`/`) become precisely assertable.
  private readonly _clock: { nowNs: () => number; nowMs: () => number };

  constructor(clock?: { nowNs?: () => number; nowMs?: () => number }, freshnessProvider?: FreshnessProvider) {
    this._clock = {
      nowNs: clock?.nowNs ?? _nowNs,
      nowMs: clock?.nowMs ?? Date.now,
    };
    this._freshnessProvider = freshnessProvider;
  }

  // ── Node Management ───────────────────────────────────────

  registerNode(node: FederatedNode): void {
    this.nodes.set(node.id, { ...node });
  }

  deregisterNode(nodeId: string): void {
    this.nodes.delete(nodeId);
  }

  updateNodeLoad(nodeId: string, load: NodeLoad): void {
    const node = this.nodes.get(nodeId);
    if (node) node.load = { ...load };
  }

  updateNodeHealth(nodeId: string, health: NodeHealth): void {
    const node = this.nodes.get(nodeId);
    if (node) node.health = health;
  }

  // ── Policy ────────────────────────────────────────────────

  setRoutingPolicy(policy: Partial<RoutingPolicy>): void {
    // Merge into the current policy, not the defaults: a partial update must
    // not discard fields an earlier call set. The initial value is already
    // DEFAULT_POLICY, so the first call still overlays the documented defaults.
    this.policy = { ...this.policy, ...policy };
  }

  // ── Consistency gate ──────────────────────────────────────

  setFreshnessProvider(provider: FreshnessProvider): void {
    this._freshnessProvider = provider;
  }

  setFollowerReadGate(gate: FollowerReadGate): void {
    this._followerReadGate = gate;
  }

  getLastConsistencyVerdict(): ConsistencyVerdict | undefined {
    return this._lastConsistencyVerdict;
  }

  /**
   * Inspect the decision the router would make for a read: consistency level,
   * chosen replica, and the age/LSN of the data that replica would return.
   *
   * Inspection-only. It derives the choice from the consistency verdict's
   * eligible set rather than from `planQuery`, so it never advances the
   * round-robin counter, mutates node health, or records failover history —
   * an operator can call it as often as needed without changing a route. When
   * the gate is inactive (`eventual` / no provider), the first registered node
   * is the representative replica, matching the candidate order execution uses.
   */
  explainDecision(query: FederatedQuery): RoutingDecision {
    const verdict = this.getConsistencyVerdict(query);
    const selected = verdict.eligibleNodeIds[0] ?? null;
    const signal = selected !== null ? this._freshnessProvider?.(selected) : undefined;
    const satisfied = verdict.satisfied && selected !== null;
    // A gate that is inactive with no registered nodes reports no reason of its
    // own; name it here so a caller always gets a refusal reason with no replica.
    const reason = verdict.reason ?? (satisfied ? undefined : 'no-eligible-node');

    return {
      queryId: query.id,
      level: query.consistency,
      selectedReplica: selected,
      replicaAgeMs: signal?.lagMs ?? null,
      appliedLsn: signal?.appliedLsn ?? null,
      strategy: this.policy.strategy,
      satisfied,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  /**
   * Evaluate a query's requested consistency against the freshness the engine
   * reports for each registered node. `eventual` and a missing provider keep
   * the historical behaviour (gate inactive, every candidate eligible), so an
   * engine that manages consistency outside the router is unaffected. For
   * `strong` / `read_your_writes` the gate compares `appliedLsn >= minLsn` and,
   * when configured, `lagMs <= maxLagMs`; a node with no signal is blocked.
   */
  getConsistencyVerdict(query: FederatedQuery): ConsistencyVerdict {
    const level = query.consistency;
    const followerGate = this._followerReadGate;

    // An engine that manages consistency outside the router is unaffected:
    // `eventual` keeps the ungated, byte-identical historical behaviour.
    if (level === 'eventual') {
      const ids = Array.from(this.nodes.keys());
      return {
        level,
        requiredLsn: query.minLsn ?? 0,
        satisfied: true,
        gateActive: false,
        eligibleNodeIds: ids,
        blockedNodeIds: [],
      };
    }

    // `bounded_stale` is governed solely by the follower gate, and it is decided in
    // time: the serving node's closed timestamp must be at or after `now - maxStaleMs`,
    // which is the arithmetic the cluster barrier performs (IT-178). It used to compare
    // the timestamp against `minLsn` — a position in a log — which is why a node a
    // minute behind its leader was served under a five-second bound: sixteen digits
    // always beat four. No gate, no duration and a duration that is not one are named
    // refusals, never an optimistic serve.
    if (level === 'bounded_stale') {
      if (followerGate === undefined) {
        return this.followerRefusal(query, level, 'E_CAPABILITY_GAP', 'follower read gate is not registered');
      }
      const maxStaleMs = query.maxStaleMs;
      if (maxStaleMs === undefined) {
        return this.followerRefusal(
          query,
          level,
          'E_CAPABILITY_GAP',
          query.minLsn === undefined
            ? 'bounded_stale requires maxStaleMs: the level is a bound, and a bound needs a duration'
            : 'bounded_stale requires maxStaleMs: minLsn is a log position, and a bound is an instant on the clock',
        );
      }
      if (!Number.isFinite(maxStaleMs) || maxStaleMs < 0) {
        return this.followerRefusal(
          query,
          level,
          'E_CAPABILITY_GAP',
          `maxStaleMs=${String(maxStaleMs)} is not a duration, so it cannot be a bound`,
        );
      }
      const requiredTs = this._clock.nowMs() - maxStaleMs;
      return this.followerVerdict(
        query,
        level,
        (nodeId, signal) => evaluateBoundedStaleSignal(query.id, nodeId, signal, requiredTs),
        requiredTs,
      );
    }

    // A registered follower gate tightens `strong` reads with a quorum-
    // confirmed ReadIndex and appliedIndex catch-up. Without one the path
    // below is byte-for-byte the historical freshness-only gate.
    if (level === 'strong' && followerGate !== undefined) {
      return this.followerVerdict(query, level, (nodeId, signal) => evaluateStrongSignal(query.id, nodeId, signal));
    }

    const isGated = this._freshnessProvider !== undefined;
    if (!isGated) {
      const ids = Array.from(this.nodes.keys());
      return {
        level,
        requiredLsn: query.minLsn ?? 0,
        satisfied: true,
        gateActive: false,
        eligibleNodeIds: ids,
        blockedNodeIds: [],
      };
    }

    // read_your_writes needs the session's last LSN; without one there is no
    // "your writes" to promise, so refuse by name rather than guess.
    if (level === 'read_your_writes' && query.minLsn === undefined) {
      return {
        level,
        requiredLsn: 0,
        satisfied: false,
        gateActive: true,
        eligibleNodeIds: [],
        blockedNodeIds: Array.from(this.nodes.keys()),
        reason: 'missing-session-lsn',
        detail: 'read_your_writes requires minLsn (the session last write LSN)',
      };
    }

    const requiredLsn = query.minLsn ?? 0;
    const maxLagMs = this.policy.maxLagMs;
    const eligibleNodeIds: string[] = [];
    const blockedNodeIds: string[] = [];
    const blockers: string[] = [];

    for (const node of this.nodes.values()) {
      const signal = this._freshnessProvider!(node.id);
      if (signal === undefined) {
        blockedNodeIds.push(node.id);
        blockers.push(`${node.id}: no-freshness-signal`);
        continue;
      }
      if (signal.appliedLsn < requiredLsn) {
        blockedNodeIds.push(node.id);
        blockers.push(`${node.id}: appliedLsn=${signal.appliedLsn} below minLsn=${requiredLsn}`);
        continue;
      }
      if (maxLagMs !== undefined && signal.lagMs > maxLagMs) {
        blockedNodeIds.push(node.id);
        blockers.push(`${node.id}: lagMs=${signal.lagMs} above maxLagMs=${maxLagMs}`);
        continue;
      }
      eligibleNodeIds.push(node.id);
    }

    const satisfied = eligibleNodeIds.length > 0;
    const detail = blockers.join('; ') || undefined;
    if (satisfied) {
      return {
        level,
        requiredLsn,
        satisfied: true,
        gateActive: true,
        eligibleNodeIds,
        blockedNodeIds,
        detail,
      };
    }

    const reason: ConsistencyRejectReason = this.nodes.size === 0 ? 'no-eligible-node' : _classifyBlock(blockers);
    return {
      level,
      requiredLsn,
      satisfied: false,
      gateActive: true,
      eligibleNodeIds,
      blockedNodeIds,
      reason,
      detail: detail ?? 'no nodes registered',
    };
  }

  /** A named refusal that blocks every candidate for a follower-gated level. */
  private followerRefusal(
    query: FederatedQuery,
    level: ConsistencyVerdict['level'],
    reason: ConsistencyRejectReason,
    detail: string,
  ): ConsistencyVerdict {
    return {
      level,
      requiredLsn: query.minLsn ?? 0,
      satisfied: false,
      gateActive: true,
      eligibleNodeIds: [],
      blockedNodeIds: Array.from(this.nodes.keys()),
      reason,
      detail,
    };
  }

  /**
   * Evaluate every node through the follower gate and one pure evaluator.
   *
   * `requiredTs` is the instant a staleness bound asked for, and is carried on the
   * verdict so a caller can log what the read had to beat rather than only that it was
   * refused. Levels that are decided by a log position leave it out.
   */
  private followerVerdict(
    query: FederatedQuery,
    level: ConsistencyVerdict['level'],
    evaluate: (nodeId: string, signal: FollowerReadSignal | undefined) => FollowerReadDecision,
    requiredTs?: number,
  ): ConsistencyVerdict {
    const requiredLsn = query.minLsn ?? 0;
    const eligibleNodeIds: string[] = [];
    const blockedNodeIds: string[] = [];
    const blockers: string[] = [];
    const reasons = new Map<ConsistencyRejectReason, number>();

    for (const node of this.nodes.values()) {
      const signal = this._followerReadGate!(query.id, node.id);
      const decision = evaluate(node.id, signal);
      if (decision.allowed) {
        eligibleNodeIds.push(node.id);
      } else {
        blockedNodeIds.push(node.id);
        blockers.push(`${node.id}: ${decision.detail}`);
        if (decision.reason !== undefined) {
          reasons.set(decision.reason, (reasons.get(decision.reason) ?? 0) + 1);
        }
      }
    }

    const detail = blockers.join('; ') || undefined;
    if (eligibleNodeIds.length > 0) {
      return {
        level,
        requiredLsn,
        ...(requiredTs === undefined ? {} : { requiredTs }),
        satisfied: true,
        gateActive: true,
        eligibleNodeIds,
        blockedNodeIds,
        detail,
      };
    }
    return {
      level,
      requiredLsn,
      ...(requiredTs === undefined ? {} : { requiredTs }),
      satisfied: false,
      gateActive: true,
      eligibleNodeIds,
      blockedNodeIds,
      reason: dominantReason(reasons) ?? 'no-eligible-node',
      detail: detail ?? 'no nodes registered',
    };
  }

  // ── Query Planning ────────────────────────────────────────

  planQuery(query: FederatedQuery): QueryPlan {
    const startNs = this._clock.nowNs();
    const verdict = this.getConsistencyVerdict(query);
    this._lastConsistencyVerdict = verdict;
    // A gated query may only be assigned to nodes that passed the gate. When
    // the gate is inactive this is the full candidate set, i.e. no change.
    const allowed = verdict.gateActive ? new Set(verdict.eligibleNodeIds) : undefined;
    const assignments = this._computeAssignments(query, this.policy.strategy, [], allowed);
    const cost = this._estimateCost(assignments);

    const plan: QueryPlan = {
      query,
      assignments,
      strategy: this.policy.strategy,
      estimatedCost: cost,
      createdAt: Date.now(),
    };

    this.planCache.set(query.id, plan);
    const elapsedNs = this._clock.nowNs() - startNs;
    this.totalPlanTimeNs += elapsedNs;

    return plan;
  }

  // ── Execution ─────────────────────────────────────────────

  async executeQuery(query: FederatedQuery, executor: NodeExecutor): Promise<FederatedResult> {
    this.totalQueries++;
    this.lastQueryTimestamp = Date.now();

    // A consistency gate that cannot be met is a named refusal, not a silent
    // fallback to whatever replica happened to be round-robin's next pick.
    // The verdict is computed once and shared with planQuery below so inspection
    // and execution cannot disagree.
    const verdict = this.getConsistencyVerdict(query);
    if (verdict.gateActive && !verdict.satisfied) {
      this._lastConsistencyVerdict = verdict;
      this.failedQueries++;
      return {
        queryId: query.id,
        success: false,
        rows: [],
        totalRowCount: 0,
        nodeResults: [],
        totalDurationMs: 0,
        successCount: 0,
        failCount: 1,
        error: `consistency ${verdict.level} refused (${verdict.reason}): ${verdict.detail ?? ''}`,
      };
    }

    let plan = this.planQuery(query);
    // IT-143: carry the gate's eligible set into every re-plan. `planQuery`
    // restricts the first assignment to nodes that passed the freshness gate,
    // but a failed fresh node used to be replaced by any healthy replica on
    // retry — a strong/read_your_writes read could then land on a stale node.
    // When the gate is inactive this is undefined and behaviour is unchanged.
    const allowedNodeIds = verdict.gateActive ? new Set(verdict.eligibleNodeIds) : undefined;
    let lastError: string | undefined;
    let retries = 0;

    // Retry loop with failover
    while (retries <= this.policy.maxRetries) {
      const result = await this._executePlanInternal(plan, executor);

      if (result.success) {
        this.successfulQueries++;
        this.totalExecTimeMs += result.totalDurationMs;
        return result;
      }

      // Failover: reassign failed nodes
      const failedNodeIds = result.nodeResults.filter((r) => !r.success).map((r) => r.nodeId);

      if (failedNodeIds.length === 0) {
        // No nodes reported as failed. This happens when all nodes were
        // excluded by a prior failover and the re-planned assignment was
        // empty — so there's nothing new to record, but we still must not lose
        // the original failure reason.
        this.failedQueries++;
        if (result.nodeResults.length > 0) return result;
        return {
          ...result,
          error: lastError || result.error || 'Max retries exceeded',
        };
      }

      // Preserve the real error from this attempt regardless of whether we
      // re-plan, so callers never lose the underlying failure reason. If this
      // attempt produced no error string (e.g. all nodes were excluded), keep
      // the previous lastError.
      const failedResults = result.nodeResults.filter((r) => !r.success);
      const attemptError = failedResults
        .map((r) => r.error)
        .filter((e): e is string => Boolean(e))
        .join('; ');
      if (attemptError) lastError = attemptError;

      for (const nid of failedNodeIds) {
        // Each failover event carries the reason its own node failed, not a
        // hardcoded string — FailoverEvent.error is "the error that caused the
        // failure" and the history is the operator's attribution record.
        const nodeError =
          failedResults.find((r) => r.nodeId === nid)?.error ??
          lastError ??
          `Node ${nid} failed during query ${plan.query.id}`;
        this.totalFailovers++;
        const event = this._failover(nid, plan, retries, nodeError);
        this.failoverHistory.push(event);
      }

      if (retries < this.policy.maxRetries) {
        // Re-plan with fallback strategy. The gate's eligible set travels with
        // the re-plan so failover cannot route a gated read to a stale replica.
        const fbStrategy = this.policy.fallbackStrategy || this.policy.strategy;
        plan = this._replan(plan, fbStrategy, failedNodeIds, allowedNodeIds);

        // Backoff
        await _sleep(this.policy.retryBackoffMs * Math.pow(2, retries));
      }

      retries++;
    }

    this.failedQueries++;
    return {
      queryId: query.id,
      success: false,
      rows: [],
      totalRowCount: 0,
      nodeResults: [],
      totalDurationMs: 0,
      successCount: 0,
      failCount: 1,
      error: lastError || 'Max retries exceeded',
    };
  }

  async executePlan(plan: QueryPlan, executor: NodeExecutor): Promise<FederatedResult> {
    this.totalQueries++;
    this.lastQueryTimestamp = Date.now();

    const start = this._clock.nowMs();
    const result = await this._executePlanInternal(plan, executor);
    result.totalDurationMs = this._clock.nowMs() - start;

    if (result.success) {
      this.successfulQueries++;
      this.totalExecTimeMs += result.totalDurationMs;
    } else {
      this.failedQueries++;
    }

    return result;
  }

  // ── Merge ─────────────────────────────────────────────────

  mergeResults(results: NodeResult[]): FederatedResult {
    const successResults = results.filter((r) => r.success);
    const failResults = results.filter((r) => !r.success);

    let mergedRows: Record<string, unknown>[] = [];
    for (const r of successResults) {
      mergedRows = mergedRows.concat(r.rows);
    }

    return {
      queryId: '',
      success: failResults.length === 0,
      rows: mergedRows,
      totalRowCount: mergedRows.length,
      nodeResults: results,
      totalDurationMs: results.reduce((s, r) => s + r.durationMs, 0),
      successCount: successResults.length,
      failCount: failResults.length,
      error: failResults.length > 0 ? failResults.map((r) => r.error).join('; ') : undefined,
    };
  }

  // ── Queries ───────────────────────────────────────────────

  getNodes(): FederatedNode[] {
    return Array.from(this.nodes.values()).map((n) => ({ ...n }));
  }

  getActivePlans(): QueryPlan[] {
    return Array.from(this.planCache.values());
  }

  getFailoverHistory(): FailoverEvent[] {
    return [...this.failoverHistory];
  }

  // ── Stats ─────────────────────────────────────────────────

  getStats(): RouterStats {
    const allNodes = Array.from(this.nodes.values());
    const planCount = this.planCache.size || 1;
    const queryCount = this.totalQueries || 1;

    return {
      totalNodes: allNodes.length,
      healthyNodes: allNodes.filter((n) => n.health === 'healthy').length,
      degradedNodes: allNodes.filter((n) => n.health === 'degraded').length,
      unhealthyNodes: allNodes.filter((n) => n.health === 'unhealthy').length,
      totalQueries: this.totalQueries,
      successfulQueries: this.successfulQueries,
      failedQueries: this.failedQueries,
      totalFailovers: this.totalFailovers,
      avgPlanTimeMs: this.totalPlanTimeNs / planCount / 1_000_000,
      avgExecutionTimeMs: this.totalExecTimeMs / queryCount,
      lastQueryTimestamp: this.lastQueryTimestamp,
    };
  }

  // ── Internal: Assignment ──────────────────────────────────

  private _computeAssignments(
    query: FederatedQuery,
    strategy: RoutingStrategy,
    excludeNodeIds: string[] = [],
    allowedNodeIds?: Set<string>,
  ): NodeAssignment[] {
    let candidates = Array.from(this.nodes.values());

    // Consistency gate: only nodes that passed the freshness comparison are
    // eligible. an undefined set means the gate is inactive (no provider or
    // eventual consistency), in which case every node remains a candidate.
    if (allowedNodeIds !== undefined) {
      candidates = candidates.filter((n) => allowedNodeIds.has(n.id));
    }

    // Filter out unhealthy nodes if policy says so
    if (this.policy.skipUnhealthy) {
      candidates = candidates.filter((n) => n.health === 'healthy');
    }

    // geoAffinity narrows candidates to the preferred region before the strategy
    // ranks them (docs/query-and-schema.md). The 'geo_affinity' strategy already
    // prefers the region itself, so skip the extra narrowing there to keep its
    // documented local-then-remote ordering. If no node matches the region,
    // keep the full set rather than leaving no usable candidate.
    if (this.policy.geoAffinity && this.policy.preferredRegion && strategy !== 'geo_affinity') {
      const local = candidates.filter((n) => n.region === this.policy.preferredRegion);
      if (local.length > 0) candidates = local;
    }

    // Exclude failed nodes during retry
    if (excludeNodeIds.length > 0) {
      candidates = candidates.filter((n) => !excludeNodeIds.includes(n.id));
    }

    // Filter by role based on intent
    if (query.intent === 'write' || strategy === 'leader_only') {
      candidates = candidates.filter((n) => n.role === 'primary' || n.role === 'coordinator');
    } else if (query.intent === 'analytics') {
      candidates = candidates.filter((n) => n.capabilities.includes('analytics'));
    }

    if (candidates.length === 0) {
      return [];
    }

    // Apply routing strategy
    const selected = this._selectNodes(query, strategy, candidates);
    return selected;
  }

  private _selectNodes(
    query: FederatedQuery,
    strategy: RoutingStrategy,
    candidates: FederatedNode[],
  ): NodeAssignment[] {
    const targetShards = query.targetShards.length > 0 ? new Set(query.targetShards) : null;

    switch (strategy) {
      case 'round_robin':
        return this._selectRoundRobin(candidates, targetShards);

      case 'least_connections':
        return this._selectLeastConnections(candidates, targetShards);

      case 'weighted':
        return this._selectWeighted(candidates, targetShards);

      case 'geo_affinity':
        return this._selectGeoAffinity(candidates, targetShards);

      case 'cost_based':
        return this._selectCostBased(candidates, targetShards);

      case 'leader_only':
        return candidates
          .filter((n) => n.role === 'primary')
          .map((n) => ({
            nodeId: n.id,
            shardIds: n.shardIds.filter((s) => !targetShards || targetShards.has(s)),
            priority: 1,
            reason: 'leader_only',
          }));

      default:
        return this._selectRoundRobin(candidates, targetShards);
    }
  }

  private _selectRoundRobin(candidates: FederatedNode[], targetShards: Set<string> | null): NodeAssignment[] {
    const idx = this.roundRobinCounter++ % candidates.length;
    const node = candidates[idx]!;
    return [
      {
        nodeId: node.id,
        shardIds: node.shardIds.filter((s) => !targetShards || targetShards.has(s)),
        priority: 1,
        reason: `round_robin (index ${idx})`,
      },
    ];
  }

  private _selectLeastConnections(candidates: FederatedNode[], targetShards: Set<string> | null): NodeAssignment[] {
    const sorted = [...candidates].sort(
      (a, b) => (a.load?.activeConnections ?? Infinity) - (b.load?.activeConnections ?? Infinity),
    );
    const node = sorted[0]!;
    return [
      {
        nodeId: node.id,
        shardIds: node.shardIds.filter((s) => !targetShards || targetShards.has(s)),
        priority: 1,
        reason: `least_connections (${node.load?.activeConnections ?? 'unknown'})`,
      },
    ];
  }

  private _selectWeighted(candidates: FederatedNode[], targetShards: Set<string> | null): NodeAssignment[] {
    // Sort by weight descending (higher = more preferred)
    const sorted = [...candidates].sort((a, b) => b.weight - a.weight);
    return sorted.slice(0, candidates.length).map((node, i) => ({
      nodeId: node.id,
      shardIds: node.shardIds.filter((s) => !targetShards || targetShards.has(s)),
      priority: i + 1,
      reason: `weighted (weight=${node.weight})`,
    }));
  }

  private _selectGeoAffinity(candidates: FederatedNode[], targetShards: Set<string> | null): NodeAssignment[] {
    const preferred = this.policy.preferredRegion;
    const local = candidates.filter((n) => !preferred || n.region === preferred);
    const remote = candidates.filter((n) => preferred && n.region !== preferred);

    const result: NodeAssignment[] = [
      ...local.map((n) => ({
        nodeId: n.id,
        shardIds: n.shardIds.filter((s) => !targetShards || targetShards.has(s)),
        priority: 1,
        reason: `geo_affinity (region=${n.region})`,
      })),
      ...remote.map((n) => ({
        nodeId: n.id,
        shardIds: n.shardIds.filter((s) => !targetShards || targetShards.has(s)),
        priority: 10, // Less preferred
        reason: `geo_affinity (remote region=${n.region})`,
      })),
    ];

    return result.length > 0 ? result : this._selectRoundRobin(candidates, targetShards);
  }

  private _selectCostBased(candidates: FederatedNode[], targetShards: Set<string> | null): NodeAssignment[] {
    const threshold = this.policy.costThreshold;

    // Score each node based on load metrics
    const scored = candidates.map((node) => ({
      node,
      score: this.computeNodeScore(node, threshold),
    }));

    // Filter nodes exceeding cost thresholds
    const valid = scored.filter((s) => s.score < 100);

    // Sort by score ascending (lower = better)
    valid.sort((a, b) => a.score - b.score);

    if (valid.length === 0) {
      // All candidates exceed thresholds — pick the least bad one
      const leastBad = scored.sort((a, b) => a.score - b.score)[0]!;
      return [
        {
          nodeId: leastBad.node.id,
          shardIds: leastBad.node.shardIds.filter((s) => !targetShards || targetShards.has(s)),
          priority: 1,
          reason: `cost_based (score=${leastBad.score}, all exceeded thresholds)`,
        },
      ];
    }

    return valid.slice(0, candidates.length).map((s, i) => ({
      nodeId: s.node.id,
      shardIds: s.node.shardIds.filter((si) => !targetShards || targetShards.has(si)),
      priority: i + 1,
      reason: `cost_based (score=${s.score})`,
    }));
  }

  computeNodeScore(node: FederatedNode, threshold?: import('./types.js').CostThreshold): number {
    const load = node.load;
    if (!load || !threshold) return 50; // No data = medium score

    let score = 0;

    const cpuRatio = load.cpuPercent / threshold.maxCpuPercent;
    score += cpuRatio / 30;

    const memRatio = load.memoryPercent / threshold.maxMemoryPercent;
    score += memRatio * 25;

    const pendingRatio = load.pendingQueries / Math.max(threshold.maxPendingQueries, 1);
    score += pendingRatio * 25;

    const latRatio = load.avgLatencyMs / Math.max(threshold.maxAvgLatencyMs, 1);
    score += latRatio * 20;

    // Add health penalty
    if (node.health === 'degraded') score += 30;
    if (node.health === 'unhealthy') score += 100;

    return Math.round(score);
  }

  private _estimateCost(assignments: NodeAssignment[]): number {
    return Math.max(1, assignments.length * 10);
  }

  // ── Internal: Execution ───────────────────────────────────

  private async _executePlanInternal(plan: QueryPlan, executor: NodeExecutor): Promise<FederatedResult> {
    const results: NodeResult[] = [];
    const startMs = this._clock.nowMs();

    // Execute fan-out
    const nodeIds = new Set(plan.assignments.map((a) => a.nodeId));
    const promises = Array.from(nodeIds).map(async (nodeId) => {
      const node = this.nodes.get(nodeId);
      if (!node) {
        return {
          nodeId,
          shardIds: [],
          rows: [],
          rowCount: 0,
          durationMs: 0,
          success: false,
          error: `Node ${nodeId} not found`,
        };
      }

      const shardIds = plan.assignments.filter((a) => a.nodeId === nodeId).flatMap((a) => a.shardIds);

      if (shardIds.length === 0 && plan.assignments.some((a) => a.nodeId === nodeId)) {
        // This node was assigned but has no shards — execute on all its shards
        shardIds.push(...node.shardIds);
      }

      // Keep the failing node's identity even when the executor throws, so the
      // failover history can attribute the failure instead of naming 'unknown'.
      return executor(node, plan.query, shardIds).catch((err: unknown) => ({
        nodeId,
        shardIds,
        rows: [],
        rowCount: 0,
        durationMs: 0,
        success: false,
        // Mirror the downstream allSettled branch: a reason carrying a message
        // keeps it, otherwise use the same generic fallback. Callers then see
        // one error vocabulary regardless of the rejection shape.
        error: (err as { message?: string })?.message ?? 'Promise rejected',
      }));
    });

    const settled = await Promise.allSettled(promises);
    for (const r of settled) {
      if (r.status === 'fulfilled') {
        results.push(r.value);
      } else {
        results.push({
          nodeId: 'unknown',
          shardIds: [],
          rows: [],
          rowCount: 0,
          durationMs: 0,
          success: false,
          error: r.reason?.message ?? 'Promise rejected',
        });
      }
    }

    const successCount = results.filter((r) => r.success).length;
    const totalDuration = this._clock.nowMs() - startMs;

    // Merge rows from successful nodes
    const mergedRows = results.filter((r) => r.success).flatMap((r) => r.rows);

    return {
      queryId: plan.query.id,
      success: successCount > 0,
      rows: mergedRows,
      totalRowCount: mergedRows.length,
      nodeResults: results,
      totalDurationMs: totalDuration,
      successCount,
      failCount: results.length - successCount,
      error:
        successCount === 0
          ? results
              .filter((r) => !r.success)
              .map((r) => r.error)
              .join('; ')
          : undefined,
    };
  }

  // ── Internal: Failover ────────────────────────────────────

  private _failover(failedNodeId: string, plan: QueryPlan, retryAttempt: number, error?: string): FailoverEvent {
    // Try to find a replacement
    const failed = this.nodes.get(failedNodeId);
    const shards = failed?.shardIds ?? [];
    const candidates = Array.from(this.nodes.values()).filter(
      (n) => n.id !== failedNodeId && n.health === 'healthy' && shards.some((s) => n.shardIds.includes(s)),
    );

    const replacement = this.policy.skipUnhealthy ? candidates.filter((n) => n.health === 'healthy') : candidates;

    const fbNode = replacement.length > 0 ? replacement[0]! : undefined;

    // Update plan assignments
    if (fbNode) {
      plan.assignments = plan.assignments.filter((a) => a.nodeId !== failedNodeId);
      plan.assignments.push({
        nodeId: fbNode.id,
        shardIds: fbNode.shardIds.filter((s) => shards.includes(s)),
        priority: 99, // Low priority (fallback)
        reason: `failover from ${failedNodeId}, attempt ${retryAttempt + 1}`,
      });
    }

    // Mark failed node as degraded
    if (failed) {
      failed.health = 'degraded';
    }

    return {
      failedNodeId,
      error: error ?? `Node ${failedNodeId} failed during query ${plan.query.id}`,
      timestamp: Date.now(),
      failoverNodeId: fbNode?.id,
      success: fbNode !== undefined,
      retryAttempt,
    };
  }

  private _replan(
    plan: QueryPlan,
    fallbackStrategy: RoutingStrategy,
    excludeNodeIds: string[],
    allowedNodeIds?: Set<string>,
  ): QueryPlan {
    // The fourth argument is the freshness gate's eligible set. Without it a
    // re-plan after failover could assign a gated read to a node that failed
    // the gate — the exact path executeQuery refuses at plan time.
    const assignments = this._computeAssignments(plan.query, fallbackStrategy, excludeNodeIds, allowedNodeIds);

    return {
      ...plan,
      assignments,
      strategy: fallbackStrategy,
      estimatedCost: this._estimateCost(assignments),
    };
  }
}

// ── Default Policy ──────────────────────────────────────────

const DEFAULT_POLICY: RoutingPolicy = {
  strategy: 'round_robin',
  fallbackStrategy: 'least_connections',
  maxRetries: 3,
  retryBackoffMs: 100,
  skipUnhealthy: true,
  geoAffinity: false,
};

// ── Helpers ─────────────────────────────────────────────────

/** Pick the dominant named reason from a list of per-node block descriptions. */
function _classifyBlock(blockers: string[]): ConsistencyRejectReason {
  if (blockers.some((b) => b.includes('no-freshness-signal'))) return 'no-freshness-signal';
  if (blockers.some((b) => b.includes('appliedLsn='))) return 'stale-replica';
  if (blockers.some((b) => b.includes('lagMs='))) return 'lag-exceeded';
  return 'no-eligible-node';
}

function _nowNs(): number {
  const [s, ns] = process.hrtime();
  return s * 1e9 + ns;
}

function _sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
