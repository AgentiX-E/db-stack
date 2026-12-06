/**
 * The host ports behind the control surface.
 *
 * Every endpoint in `controlApi.ts` is a question about state the listener does
 * not own: a face's in-flight count, a group's commit index, an audit cursor.
 * This module is the shape of those questions, and nothing else — no HTTP, no
 * Raft, no engine. A host wires the callbacks it can answer and leaves the rest
 * out; an endpoint whose callback is absent refuses by name (`E_CAPABILITY_GAP`
 * naming `port.member`) rather than answering an empty success.
 *
 * Three properties are deliberate:
 *
 *   1. **Callbacks, not interfaces with an implementation.** A port member is a
 *      function. A host can satisfy it with a closure over whatever it already
 *      has — a Raft group, a driver handle, a file — without adopting a class,
 *      a lifecycle or a dependency from this package.
 *   2. **Every member is optional, and absence is per member.** A deployment
 *      that can drain a face but cannot restart one wires `drain` and gets a
 *      named refusal for `restart`, instead of a port it must stub out.
 *   3. **Wire shapes, not internal types.** A port returns the document the
 *      endpoint promises. A host never learns about status codes, headers or
 *      problem documents, so it can be exercised without a socket.
 *
 * The types below are structural and engine-neutral on purpose: no field names
 * a particular storage engine, consensus library or vendor. Anything a host
 * needs to say about its own product goes in free-form fields (`state`,
 * `role`, `code`), which this file constrains only in *shape*.
 */

/** A value a port may return directly or through a promise. */
export type Awaitable<T> = T | Promise<T>;

/** A JSON object as it appears on the wire. */
export type JsonRecord = Readonly<Record<string, unknown>>;

// ── Faces ──────────────────────────────────────────────────

/** One access face, as `/control/faces` reports it. */
export interface FaceSummary {
  readonly faceId: string;
  /** The codec the face speaks, e.g. `frame`, `pg`, `http`. */
  readonly codec: string;
  /** The port the face owns right now, or `null` when it is not listening. */
  readonly port: number | null;
  /** The process serving the face, or `null` when it runs in this process. */
  readonly pid: number | null;
  /** Keys whose state the face shares with its process. */
  readonly stateKeys: readonly string[];
  /** The port a client is currently being redirected to, if any. */
  readonly currentPort: number | null;
  /** How many redirects the face has issued since it started. */
  readonly redirects: number;
}

/** One face's live counters, as `/control/faces/{faceId}` reports them. */
export interface FaceDetail {
  readonly faceId: string;
  readonly maxObservedInFlight: number;
  readonly queueDepth: number;
  readonly upstreamErrors: number;
}

/** The outcome of draining a face. */
export interface FaceDrain {
  readonly drained: boolean;
  readonly inFlight: number;
  readonly queueDepth: number;
}

/** The outcome of restarting a face process. */
export interface FaceRestart {
  readonly oldPid: number;
  readonly newPid: number;
  readonly port: number;
}

/** The outcome of reloading a face in place. */
export interface FaceReload {
  readonly applied: boolean;
}

// ── Node status and configuration ──────────────────────────

/** One consensus group, as `/control/cluster/groups` reports it. */
export interface GroupSummary {
  readonly groupId: string;
  readonly replicas: readonly string[];
  readonly leaderId: string | null;
  readonly term: number;
  readonly commitIndex: number;
}

/**
 * One replica's progress inside a group.
 *
 * `matchIndex`, `nextIndex` and `appliedIndex` are `number | null` because a
 * node can only *prove* positions it holds or receives: a follower knows its
 * own applied index and nothing about its peers'. The absent case is `null`,
 * never `0` — index 0 is a real position (the empty log), so a zero here would
 * be indistinguishable from a replica that is caught up to nothing.
 */
export interface ReplicaProgress {
  readonly replicaId: string;
  /** The highest index this replica is known to hold, or `null` if unobservable. */
  readonly matchIndex: number | null;
  /** The index the leader will send next, or `null` if unobservable. */
  readonly nextIndex: number | null;
  readonly appliedIndex: number | null;
  /**
   * Host-defined state name. The control plane imposes no vocabulary; the
   * convention the shipped adapters use is `leader`, `follower` and `unknown`.
   */
  readonly state: string;
}

/** A group in full, as `/control/cluster/groups/{groupId}` reports it. */
export interface GroupDetail {
  readonly groupId: string;
  readonly leaderId: string | null;
  readonly term: number;
  readonly commitIndex: number;
  readonly appliedIndex: number;
  readonly replicas: readonly ReplicaProgress[];
}

/**
 * The leader a client should follow.
 *
 * `partitioned` is `null` unless this node can prove it: only a leader holds an
 * acknowledgment ledger, so only a leader can say "I can no longer commit". A
 * follower that reported `false` would be claiming to see a quorum it has no
 * evidence about, and one that reported `true` would be claiming a partition on
 * evidence it does not have. `leaderId === null` already carries the other half
 * of the answer.
 */
export interface LeaderInfo {
  readonly leaderId: string | null;
  readonly leaderPort: number | null;
  readonly term: number;
  readonly partitioned: boolean | null;
}

/** One replica on this node. */
export interface ReplicaInfo {
  /**
   * The group this replica belongs to.
   *
   * A node that hosts three shards runs three replicas, so a replica without a
   * group would report the same node three times with three different terms and
   * no way to tell which answer belongs to which group.
   */
  readonly groupId: string;
  readonly nodeId: string;
  readonly pid: number | null;
  /** Host-defined role name, e.g. `leader`, `follower`, `learner`. */
  readonly role: string;
  readonly term: number;
  readonly appliedIndex: number;
  /**
   * Host-defined restore state, e.g. `none`, `in-progress`, `complete`,
   * `unknown`. A host with no snapshot-installation source reports `unknown`
   * rather than claiming `none`: "no restore in progress" is a claim about a
   * subsystem the host may not own.
   */
  readonly restore: string;
}

/**
 * The outcome of a forced checkpoint.
 *
 * `taken` is the part that matters: a checkpoint request on a group with
 * nothing new applied writes nothing and truncates nothing, and a report that
 * only carried a position would make that no-op look like a durable boundary
 * that had just been created. `bytes` is `null` when the host cannot measure
 * the envelope it wrote — a size it guessed would be worse than no size.
 */
export interface CheckpointReport {
  readonly taken: boolean;
  readonly appliedIndex: number;
  readonly term: number;
  readonly bytes: number | null;
}

/** A partition injection request. */
export interface PartitionRequest {
  readonly groupId: string;
  /** Replica identifiers to cut off from the group's traffic. */
  readonly targets: readonly string[];
  /** How long the partition should last, when the host supports expiry. */
  readonly durationMs?: number;
}

/** The receipt for an injected partition. */
export interface PartitionReceipt {
  readonly partitionId: string;
  readonly applied: boolean;
}

/** A linearizability check request: the history, plus a history it must reject. */
export interface LinearizabilityInput {
  readonly history: readonly unknown[];
  /** A known-bad history, when the drill checks that the checker is not vacuous. */
  readonly negative?: readonly unknown[];
}

/** The outcome of a linearizability check. */
export interface LinearizabilityReport {
  readonly linearizable: boolean;
  /** Whether the fuzzy checker agrees with the exhaustive one. */
  readonly fuzzyValid: boolean;
  /** The known-bad history the check must reject, when one was supplied. */
  readonly negativeCase: { readonly detected: boolean; readonly detail: string };
}

/** The outcome of a snapshot corruption drill. */
export interface SnapshotDrill {
  readonly version: number;
  readonly corruptRejected: boolean;
  readonly detail: string;
}

/** Burst options a caller may submit. */
export interface BurstOptions {
  readonly operations?: number;
  readonly concurrency?: number;
}

/** The shape a burst takes when it is past the in-flight cap. */
export interface BurstReport {
  readonly failed: number;
  readonly maxObservedInFlight: number;
  readonly distinctIndices: number;
}

/** Persistence measurement options a caller may submit. */
export interface PersistenceOptions {
  readonly commits?: number;
  readonly checkpoints?: number;
}

/** What durability actually cost on this host. */
export interface PersistenceReport {
  readonly perCommitCompleted: number;
  readonly checkpointCompleted: number;
  readonly elapsedMs: number;
}

/** Queue pressure, as the status endpoint reports it. */
export interface QueueStatus {
  readonly depth: number;
  readonly inFlight: number;
  readonly rejected: number;
}

/** Whole-node status, in one answer. */
export interface NodeStatus {
  readonly faces: readonly FaceSummary[];
  readonly groups: readonly GroupSummary[];
  readonly federation: FederationReport | null;
  readonly queue: QueueStatus;
  /** Commit positions keyed by group id. */
  readonly positions: Readonly<Record<string, number>>;
}

/** One rejected configuration key. */
export interface ConfigRejection {
  readonly key: string;
  readonly reason: string;
}

/** The outcome of applying a configuration patch. */
export interface ConfigApply {
  readonly applied: boolean;
  readonly rejected: readonly ConfigRejection[];
  readonly restartRequired: readonly string[];
}

// ── Federation ─────────────────────────────────────────────

/** Anti-entropy status across data centres. */
export interface FederationReport {
  /** Federation checkpoint positions keyed by group id. */
  readonly positions: Readonly<Record<string, number>>;
  readonly seen: number;
  readonly forwarded: number;
  readonly pollRounds: number;
  /** Data centres that currently lead a group, keyed by group id. */
  readonly leaders: Readonly<Record<string, string>>;
}

/** The outcome of writing a federation checkpoint. */
export interface FederationCheckpoint {
  readonly positions: Readonly<Record<string, number>>;
  readonly seen: number;
}

/** The outcome of comparing two data centres. */
export interface ConvergenceReport {
  readonly keyCount: number;
  readonly divergedKeys: readonly string[];
}

// ── Documents, audit, policy, quota, experiments ───────────

/** One error code the node can emit. */
export interface ErrorDocument {
  readonly code: string;
  readonly meaning: string;
  readonly retryable: boolean;
}

/** One audit event, in the shape the endpoint promises. */
export interface AuditEventView {
  readonly id: string;
  readonly at: string;
  readonly actor: string;
  readonly operation: string;
  readonly resource: string;
  readonly result: string;
  readonly severity: string;
  readonly tenant: string | null;
}

/** An audit query, already narrowed from the request. */
export interface AuditQuery {
  readonly cursor?: string;
  readonly tenant?: string;
  readonly limit?: number;
}

/** One page of audit events. */
export interface AuditPage {
  readonly events: readonly AuditEventView[];
  readonly nextCursor: string | null;
}

/** One registered view and the policy attached to it. */
export interface ViewPolicy {
  readonly viewId: string;
  readonly columns: readonly string[];
  /** Host-defined policy document; opaque to the control plane. */
  readonly policy: JsonRecord;
}

/** Limits of one quota scope. */
export interface QuotaLimits {
  readonly concurrency: number;
  readonly rows: number;
  readonly bytes: number;
}

/** One assertion of an experiment run. */
export interface ExperimentAssertion {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

/** The report of one experiment run. */
export interface ExperimentReport {
  readonly runId: string;
  readonly assertions: readonly ExperimentAssertion[];
  readonly passed: number;
  readonly failed: number;
  readonly allGreen: boolean;
  readonly metrics: Readonly<Record<string, number>>;
}

/** An experiment suite request. */
export interface ExperimentRequest {
  readonly suite?: string;
  readonly seed?: number;
}

// ── The ports ──────────────────────────────────────────────

/** Node status. */
export interface StatusPort {
  readonly read?: () => Awaitable<NodeStatus>;
}

/** Configuration: read, patch, schema. */
export interface ConfigPort {
  readonly read?: () => Awaitable<JsonRecord>;
  /** `dryRun` must validate without applying, and refuse the whole patch on any error. */
  readonly apply?: (patch: JsonRecord, options: { readonly dryRun: boolean }) => Awaitable<ConfigApply>;
  readonly schema?: () => Awaitable<JsonRecord>;
}

/** Access faces. */
export interface FacesPort {
  readonly list?: () => Awaitable<readonly FaceSummary[]>;
  readonly describe?: (faceId: string) => Awaitable<FaceDetail | null>;
  readonly drain?: (faceId: string, options: { readonly timeoutMs?: number }) => Awaitable<FaceDrain>;
  readonly restart?: (faceId: string) => Awaitable<FaceRestart>;
  readonly reload?: (faceId: string) => Awaitable<FaceReload>;
}

/** Consensus groups, replicas and drill endpoints. */
export interface ClusterPort {
  readonly groups?: () => Awaitable<readonly GroupSummary[]>;
  readonly group?: (groupId: string) => Awaitable<GroupDetail | null>;
  readonly leader?: (groupId: string) => Awaitable<LeaderInfo | null>;
  readonly replicas?: () => Awaitable<readonly ReplicaInfo[]>;
  /**
   * Take a checkpoint now, for one group or for every group this node owns.
   *
   * `null` means the named group is not known to this node, which the endpoint
   * answers as `404` rather than as a checkpoint of zero bytes: a forced
   * checkpoint that silently did nothing on a group that does not exist is the
   * failure mode an operator would only discover during a recovery.
   */
  readonly checkpoint?: (groupId?: string) => Awaitable<CheckpointReport | null>;
  readonly positions?: () => Awaitable<Readonly<Record<string, number>>>;
  readonly injectPartition?: (request: PartitionRequest) => Awaitable<PartitionReceipt>;
  readonly removePartition?: (partitionId: string) => Awaitable<boolean>;
  readonly verifyLinearizability?: (input: LinearizabilityInput) => Awaitable<LinearizabilityReport>;
  readonly verifySnapshot?: () => Awaitable<SnapshotDrill>;
  readonly verifyBurst?: (options: BurstOptions) => Awaitable<BurstReport>;
  readonly verifyPersistence?: (options: PersistenceOptions) => Awaitable<PersistenceReport>;
}

/** Cross-data-centre replication. */
export interface FederationPort {
  readonly status?: () => Awaitable<FederationReport>;
  readonly positions?: () => Awaitable<Readonly<Record<string, number>>>;
  readonly checkpoint?: () => Awaitable<FederationCheckpoint>;
  readonly verifyConvergence?: (left: string, right: string) => Awaitable<ConvergenceReport>;
}

/** The error-code dictionary. */
export interface ErrorsPort {
  readonly catalogue?: () => Awaitable<readonly ErrorDocument[]>;
}

/** The audit trail. */
export interface AuditPort {
  readonly events?: (query: AuditQuery) => Awaitable<AuditPage>;
}

/** View policies. */
export interface PoliciesPort {
  readonly list?: () => Awaitable<readonly ViewPolicy[]>;
  readonly put?: (viewId: string, policy: ViewPolicy) => Awaitable<{ readonly applied: boolean }>;
}

/** Quota limits. */
export interface QuotasPort {
  readonly list?: () => Awaitable<Readonly<Record<string, QuotaLimits>>>;
  readonly put?: (scope: string, limits: QuotaLimits) => Awaitable<{ readonly applied: boolean }>;
}

/** Experiment runs. */
export interface ExperimentsPort {
  readonly start?: (request: ExperimentRequest) => Awaitable<{ readonly runId: string }>;
  readonly get?: (runId: string) => Awaitable<ExperimentReport | null>;
}

/**
 * Everything a host can answer.
 *
 * Presence of a port object is not a claim: each member is checked on the
 * endpoint that needs it. An empty object and an absent object behave the same,
 * which keeps `{ faces: {} }` from turning into a false promise.
 */
export interface ControlHostPorts {
  readonly status?: StatusPort;
  readonly config?: ConfigPort;
  readonly faces?: FacesPort;
  readonly cluster?: ClusterPort;
  readonly federation?: FederationPort;
  readonly errors?: ErrorsPort;
  readonly audit?: AuditPort;
  readonly policies?: PoliciesPort;
  readonly quotas?: QuotasPort;
  readonly experiments?: ExperimentsPort;
}
