/**
 * C5 Query Router — federated query routing, fan-out/fan-in execution,
 * partial merge, failover routing, and cost-based policies.
 *
 * @module @agentix-e/db-federation/interfaces
 */

// ── Node Identity ───────────────────────────────────────────

/** A database node in the federation. */
export interface FederatedNode {
  /** Unique node identifier. */
  id: string;
  /** Host address. */
  host: string;
  /** Port. */
  port: number;
  /** Node role within the federation. */
  role: NodeRole;
  /** Health status. */
  health: NodeHealth;
  /** Shard assignments (which shards this node owns). */
  shardIds: string[];
  /** Weight for weighted routing (0-1). */
  weight: number;
  /** Node capabilities. */
  capabilities: NodeCapability[];
  /** Datacenter / region tag. */
  region: string;
  /** Current load metrics. */
  load?: NodeLoad;
}

/** Role a node plays in the federation. */
export type NodeRole = 'primary' | 'replica' | 'coordinator' | 'candidate';

/** Health state of a federated node. */
export type NodeHealth = 'healthy' | 'degraded' | 'unhealthy' | 'unknown';

/** Capabilities a node can advertise. */
export type NodeCapability = 'read' | 'write' | 'analytics' | 'fulltext' | 'vector' | 'graph';

/** Load snapshot for cost-based routing. */
export interface NodeLoad {
  /** CPU utilization 0-100. */
  cpuPercent: number;
  /** Memory utilization 0-100. */
  memoryPercent: number;
  /** Active connections. */
  activeConnections: number;
  /** Pending queries. */
  pendingQueries: number;
  /** Average query latency in ms (last 60s EMA). */
  avgLatencyMs: number;
}

// ── Query ───────────────────────────────────────────────────

/** Intent of a federated query. */
export type QueryIntent = 'read' | 'write' | 'analytics';

/** Consistency level for cross-node reads. */
export type ConsistencyLevel = 'eventual' | 'strong' | 'read_your_writes' | 'bounded_stale';

/**
 * Engine-supplied follower-read signals for one node, resolved synchronously
 * so the router's single verdict seam stays pure and non-async. The host
 * derives these numbers from its own Raft group (`ReadIndex`, applied index,
 * closed timestamp); the router knows no Raft internals.
 */
export interface FollowerReadSignal {
  /** Leader ReadIndex and its quorum confirmation, for `strong` reads. */
  readIndex?: { index: number; quorumConfirmed: boolean };
  /** The serving replica's applied index, for `strong` reads. */
  appliedIndex?: number;
  /** The group's closed timestamp, for `bounded_stale` reads. */
  closedTs?: number;
}

/** Engine-agnostic callback that supplies follower-read signals for a node. */
export type FollowerReadGate = (queryId: string, nodeId: string) => FollowerReadSignal | undefined;

/**
 * Freshness of one node, supplied by the engine through a {@link FreshnessProvider}.
 *
 * `appliedLsn` is the highest log sequence number the node has durably applied;
 * `lagMs` is the age of the oldest owed entry (0 when fully caught up). The
 * router does not know what a log or a replica is — it only compares these two
 * numbers against the query's requirement, so any engine can plug in.
 */
export interface NodeFreshness {
  /** Highest LSN the node has durably applied. */
  appliedLsn: number;
  /** Age in ms of the oldest owed entry; 0 when fully caught up. */
  lagMs: number;
}

/**
 * Engine-agnostic callback that reports a node's freshness.
 *
 * Returning `undefined` means the engine has no signal for that node; a node
 * without a signal is blocked from a consistency-gated read rather than served
 * optimistically. The router never constructs a provider — the caller injects
 * one from whatever storage or cluster layer it runs on.
 */
export type FreshnessProvider = (nodeId: string) => NodeFreshness | undefined;

/** Why a consistency-gated route could not be satisfied. */
export type ConsistencyRejectReason =
  | 'stale-replica'
  | 'no-freshness-signal'
  | 'lag-exceeded'
  | 'missing-session-lsn'
  | 'no-eligible-node'
  | 'E_FOLLOWER_BEHIND'
  | 'E_QUORUM_UNCONFIRMED'
  | 'E_STALE_BOUND_EXCEEDED'
  | 'E_NO_CLOSED_TS'
  | 'E_CAPABILITY_GAP';

/**
 * The decision the router made for one query's requested consistency level.
 *
 * Named fields rather than a boolean so a caller can answer "which node, at
 * which LSN, at which lag, and why" without re-deriving the comparison.
 */
export interface ConsistencyVerdict {
  /** The requested level. */
  level: ConsistencyLevel;
  /** The minimum applied LSN the query requires. */
  requiredLsn: number;
  /**
   * The instant a `bounded_stale` read had to beat, in epoch milliseconds
   * (`now - maxStaleMs`). Present only for that level, because only that level is
   * decided by a number on the clock rather than by a position in a log.
   */
  requiredTs?: number;
  /** True when at least one node can serve the query at this level. */
  satisfied: boolean;
  /** Whether a provider was consulted for this level (false for eventual / no provider). */
  gateActive: boolean;
  /** Nodes that passed the gate, in candidate order. */
  eligibleNodeIds: string[];
  /** Nodes that failed the gate, in candidate order. */
  blockedNodeIds: string[];
  /** Named reason when unsatisfied. */
  reason?: ConsistencyRejectReason;
  /** Human-readable detail naming the decisive numbers. */
  detail?: string;
}

/**
 * The decision the router made for one query, returned by {@link IFederatedQueryRouter.explainDecision}.
 *
 * Names the requested consistency level, the replica that would serve the read,
 * the age of the data that replica would return (`lagMs`), and the applied LSN
 * it reached. A caller can answer "which side did the router pick, at what
 * level, and how stale is it" without re-deriving the freshness comparison.
 * No replica and no age means the query could not be served at that level.
 */
export interface RoutingDecision {
  /** The query this decision was made for. */
  readonly queryId: string;
  /** The requested consistency level. */
  readonly level: ConsistencyLevel;
  /** The replica that would serve the read, or null when unsatisfiable. */
  readonly selectedReplica: string | null;
  /** Age in ms of the oldest owed entry on that replica, or null when unknown. */
  readonly replicaAgeMs: number | null;
  /** Highest applied LSN on that replica, or null when unknown. */
  readonly appliedLsn: number | null;
  /** The routing strategy that would be used. */
  readonly strategy: RoutingStrategy;
  /** Whether the query can be served at the requested level. */
  readonly satisfied: boolean;
  /** Named reason when unsatisfied. */
  readonly reason?: ConsistencyRejectReason;
}

/** A federated query with routing metadata. */
export interface FederatedQuery {
  /** Unique query ID. */
  id: string;
  /** The query text (SQL, etc.). */
  sql: string;
  /** Query intent. */
  intent: QueryIntent;
  /** Requested consistency level. */
  consistency: ConsistencyLevel;
  /**
   * Minimum applied LSN the serving node must have reached. For
   * `read_your_writes` this is the session's last observed write LSN; for
   * `strong` it is the freshness floor. Absent means 0 for `strong` and a
   * named refusal for `read_your_writes`.
   */
  minLsn?: number;
  /**
   * How stale a `bounded_stale` read may be, in milliseconds.
   *
   * Required for that level and meaningless for the others: the level *is* a bound,
   * and a bound without a duration is the third read arrangement's promise without
   * its cost. The router compares the serving node's closed timestamp against
   * `now - maxStaleMs`, which is the same arithmetic the cluster's
   * `FollowerReadBarrier` performs — a `minLsn` is a position in a log and cannot
   * stand in for an instant (IT-288).
   */
  maxStaleMs?: number;
  /** Target shard IDs (empty = all). */
  targetShards: string[];
  /** Parameters for parameterized queries. */
  params?: Record<string, unknown>;
  /** Timeout in milliseconds. */
  timeoutMs: number;
}

// ── Routing ─────────────────────────────────────────────────

/** A single node assignment for a query. */
export interface NodeAssignment {
  /** Target node ID. */
  nodeId: string;
  /** Shard IDs assigned to this node. */
  shardIds: string[];
  /** Priority (lower = preferred). */
  priority: number;
  /** Reason for this assignment. */
  reason: string;
}

/** A complete query plan with node assignments. */
export interface QueryPlan {
  /** Original query. */
  query: FederatedQuery;
  /** Assigned nodes for shard execution. */
  assignments: NodeAssignment[];
  /** Routing strategy used. */
  strategy: RoutingStrategy;
  /** Total estimated cost. */
  estimatedCost: number;
  /** Plan creation timestamp. */
  createdAt: number;
}

/** Routing strategy identifiers. */
export type RoutingStrategy =
  'round_robin' | 'least_connections' | 'weighted' | 'geo_affinity' | 'cost_based' | 'leader_only';

// ── Routing Policy ──────────────────────────────────────────

/** Policy that governs routing decisions. */
export interface RoutingPolicy {
  /** Strategy to use. */
  strategy: RoutingStrategy;
  /** Fallback strategy if primary fails. */
  fallbackStrategy?: RoutingStrategy;
  /** Maximum number of retry attempts. */
  maxRetries: number;
  /** Retry backoff base in ms. */
  retryBackoffMs: number;
  /** If true, exclude unhealthy nodes. */
  skipUnhealthy: boolean;
  /** If true, prefer nodes in the same region. */
  geoAffinity: boolean;
  /** Region tag for geo-affinity. */
  preferredRegion?: string;
  /** Cost thresholds for cost_based strategy. */
  costThreshold?: CostThreshold;
  /**
   * Maximum tolerated freshness lag in ms for consistency-gated reads. A node
   * reporting a larger lag is blocked. Unset means lag is not a gate (LSN alone
   * decides); set it to bound how stale a `strong` read may be.
   */
  maxLagMs?: number;
}

/** Cost-based routing thresholds. */
export interface CostThreshold {
  /** Max acceptable CPU percent. */
  maxCpuPercent: number;
  /** Max acceptable memory percent. */
  maxMemoryPercent: number;
  /** Max acceptable pending queries. */
  maxPendingQueries: number;
  /** Max acceptable avg latency in ms. */
  maxAvgLatencyMs: number;
}

// ── Execution Result ────────────────────────────────────────

/** Result from a single node. */
export interface NodeResult {
  /** Node ID. */
  nodeId: string;
  /** Shard IDs queried. */
  shardIds: string[];
  /** Result rows. */
  rows: Record<string, unknown>[];
  /** Row count. */
  rowCount: number;
  /** Execution duration in ms. */
  durationMs: number;
  /** Whether the query succeeded on this node. */
  success: boolean;
  /** Error message if failed. */
  error?: string;
}

/** Merged result from a federated query. */
export interface FederatedResult {
  /** Original query ID. */
  queryId: string;
  /** Whether the overall query succeeded (all nodes or quorum). */
  success: boolean;
  /** Merged rows from all successful nodes. */
  rows: Record<string, unknown>[];
  /** Total merged row count. */
  totalRowCount: number;
  /** Per-node results. */
  nodeResults: NodeResult[];
  /** Total execution time in ms. */
  totalDurationMs: number;
  /** Number of nodes that succeeded. */
  successCount: number;
  /** Number of nodes that failed. */
  failCount: number;
  /** Global error if fully failed. */
  error?: string;
}

// ── Failover ────────────────────────────────────────────────

/** Failover event for a single node. */
export interface FailoverEvent {
  /** Failed node ID. */
  failedNodeId: string;
  /** Error that caused the failure. */
  error: string;
  /** Timestamp of failure. */
  timestamp: number;
  /** Replacement node ID (if reassigned). */
  failoverNodeId?: string;
  /** Whether failover succeeded. */
  success: boolean;
  /** Retry attempt number. */
  retryAttempt: number;
}

// ── Router Interface ────────────────────────────────────────

export interface IFederatedQueryRouter {
  /** Register a node in the federation. */
  registerNode(node: FederatedNode): void;

  /** Remove a node from the federation. */
  deregisterNode(nodeId: string): void;

  /** Update node load metrics for cost-based routing. */
  updateNodeLoad(nodeId: string, load: NodeLoad): void;

  /** Update node health status. */
  updateNodeHealth(nodeId: string, health: NodeHealth): void;

  /** Set the routing policy. */
  setRoutingPolicy(policy: Partial<RoutingPolicy>): void;

  /** Inject the engine's freshness source, activating the consistency gate. */
  setFreshnessProvider(provider: FreshnessProvider): void;

  /**
   * Inject the engine's follower-read signal source. Activates the
   * `bounded_stale` level and tightens `strong` reads with ReadIndex/quorum.
   * Absent means the historical freshness-only behaviour.
   */
  setFollowerReadGate(gate: FollowerReadGate): void;

  /**
   * Decide whether the query's consistency level can be met, without executing.
   * Pure with respect to routing counters — safe to call for inspection.
   */
  getConsistencyVerdict(query: FederatedQuery): ConsistencyVerdict;

  /** The verdict computed by the most recent planQuery/executeQuery, if any. */
  getLastConsistencyVerdict(): ConsistencyVerdict | undefined;

  /**
   * Inspect which replica a read would be routed to, at what level, and how
   * fresh that replica is. Pure with respect to routing counters and node
   * health, so an operator may ask it repeatedly without changing a route.
   */
  explainDecision(query: FederatedQuery): RoutingDecision;

  /** Build a query plan for the given query. */
  planQuery(query: FederatedQuery): QueryPlan;

  /** Execute a federated query with fan-out/fan-in. */
  executeQuery(query: FederatedQuery, executor: NodeExecutor): Promise<FederatedResult>;

  /** Execute a query plan directly (pre-built). */
  executePlan(plan: QueryPlan, executor: NodeExecutor): Promise<FederatedResult>;

  /** Merge partial results from multiple nodes. */
  mergeResults(results: NodeResult[]): FederatedResult;

  /** Get registered nodes. */
  getNodes(): FederatedNode[];

  /** Get active query plans. */
  getActivePlans(): QueryPlan[];

  /** Get failover history. */
  getFailoverHistory(): FailoverEvent[];

  /** Get router statistics. */
  getStats(): RouterStats;
}

/** Node-level query executor (injected — connects to actual DB). */
export type NodeExecutor = (node: FederatedNode, query: FederatedQuery, shardIds: string[]) => Promise<NodeResult>;

/** Router statistics. */
export interface RouterStats {
  totalNodes: number;
  healthyNodes: number;
  degradedNodes: number;
  unhealthyNodes: number;
  totalQueries: number;
  successfulQueries: number;
  failedQueries: number;
  totalFailovers: number;
  avgPlanTimeMs: number;
  avgExecutionTimeMs: number;
  lastQueryTimestamp: number | null;
}
