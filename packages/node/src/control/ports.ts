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

// The declarative governance plane owns the vocabulary for view policies and
// quota limits; the experiment module owns the vocabulary for a run. They are
// re-exported here because an endpoint signature is written in terms of them,
// and because a host that imports from `control` should not have to depend on a
// second subpath to name the argument it is passing.
import type { QuotaLimits, ViewPolicy } from '../governance/interfaces/index.js';
import type { ExperimentAssertion, ExperimentReport, ExperimentRequest } from '../experiment/interfaces/index.js';
import type { RollingUpgradePlan, RollingUpgradeStatus } from '../rollingupgrade/interfaces/index.js';
import type {
  ExtensionLifecycleSnapshot,
  ExtensionLifecycleRollingUpdateResult,
} from '../extension/ExtensionLifecycleManager.js';
import type { ExtensionRolloutPolicy, ExtensionRolloutVerdict } from '../extension/ExtensionRolloutCoordinator.js';
import type { TenancyPort } from './tenancy.js';

export type { QuotaLimits, ViewPolicy };
export type { ExperimentAssertion, ExperimentReport, ExperimentRequest };
export type {
  ExtensionLifecycleSnapshot,
  ExtensionLifecycleRollingUpdateResult,
} from '../extension/ExtensionLifecycleManager.js';
export type { ExtensionRolloutPolicy, ExtensionRolloutVerdict } from '../extension/ExtensionRolloutCoordinator.js';
export type {
  TenancyPort,
  TenantDetail,
  TenantMetrics,
  TenantResourceQuery,
  TenantResourceView,
  TenantSummary,
} from './tenancy.js';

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
  /**
   * What this node can prove about its own freshness, when it can prove anything.
   *
   * Absent rather than zeroed: `closedTs: 0` is a real instant (the epoch) and would be
   * indistinguishable from "this node never observed one", which is the answer a reader
   * has to act on differently.
   */
  readonly closedTimestamp?: GroupClosedTimestamp;
}

/**
 * A group's freshness as one instant, stated by the node that holds it.
 *
 * `closedTs` is an instant on *this node's* clock, and the claim it supports is narrow
 * and useful: every write committed before it is in this node's applied state.
 * `closedIndex` is the position that claim covers; `observedAt` and `marginMs` are what
 * let a reader separate a proof made a millisecond ago from one made a minute ago — a
 * closed timestamp is only as good as the moment the node learned it, and a leader's own
 * commit index is current by construction (zero margin).
 *
 * The vocabulary is deliberately the smallest one that a non-consensus engine can also
 * answer: an engine that has no log reports nothing here, which is why the field is
 * optional on {@link GroupSummary}.
 */
export interface GroupClosedTimestamp {
  /** Every write committed before this instant is applied on this node. */
  readonly closedTs: number;
  /** The log position the claim covers. */
  readonly closedIndex: number;
  /** This node's clock when it learned the position; `closedTs` is this minus the margin. */
  readonly observedAt: number;
  /** The margin the node subtracted, reported so a reader can see the assumption. */
  readonly marginMs: number;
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

/**
 * An entry the engine refused to apply.
 *
 * Raft's answer to an application that throws is fail-stop, and the stop is
 * permanent within the run: the group's apply loop ends and every later write is
 * answered with a "node is not started" error. That message describes the symptom.
 * This record is the cause — the log index, the term it belonged to, and what the
 * engine said — and it is the field that turns
 * `appliedIndex < commitIndex` from a puzzle into a diagnosis: a node that is merely
 * behind catches up, and a node carrying one of these will not.
 *
 * `null` means the engine has accepted every entry it was handed. It is not
 * "unknown": the adapter that applies entries is the one that fills this in, so a
 * group with no adapter cannot answer at all rather than answering `null`.
 */
export interface ApplyFailure {
  /** The log index the engine refused. */
  readonly index: number;
  /** The term that entry belonged to. */
  readonly term: number;
  /** What the engine, or the adapter in front of it, said. */
  readonly message: string;
  /** Wall-clock milliseconds at the refusal, so a report can be placed in time. */
  readonly at: number;
}

/** A group in full, as `/control/cluster/groups/{groupId}` reports it. */
export interface GroupDetail {
  readonly groupId: string;
  readonly leaderId: string | null;
  readonly term: number;
  readonly commitIndex: number;
  readonly appliedIndex: number;
  /**
   * The first entry this group's engine refused, or `null` when it has applied
   * everything. See {@link ApplyFailure}.
   */
  readonly applyFailure: ApplyFailure | null;
  /**
   * The same answer the summary carries, on the page an operator debugs from.
   *
   * Optional for the same reason: a group whose node cannot state a closed timestamp
   * says so by leaving the field out.
   */
  readonly closedTimestamp?: GroupClosedTimestamp;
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
  /**
   * Which group the position describes, or `null` when this node owns none.
   *
   * An aggregate checkpoint has to be *one* position, so it is the lowest
   * boundary across the groups the request covered — and its term belongs to the
   * group that holds that boundary. Without this field the caller cannot tell
   * whose term it just read, and two groups at the same index with different
   * terms would produce a report that mixes one group's index with another's
   * term.
   */
  readonly boundaryGroupId: string | null;
}

/** A partition injection request. */
export interface PartitionRequest {
  readonly groupId: string;
  /** Replica identifiers to cut off from the group's traffic. */
  readonly targets: readonly string[];
  /** How long the partition should last, when the host supports expiry. */
  readonly durationMs?: number;
}

/**
 * The receipt for an injected partition.
 *
 * `applied: false` is not an error: it is the answer for a request this node can
 * refuse — an unknown group, an unknown target, a target that is this node, or a
 * transport with no sockets to cut. The refusal is a fact about the request, and
 * `detail` is where it is stated; a request that turned it into a 500 would make
 * an operator read a server fault where the message was "that name is not a member".
 */
export interface PartitionReceipt {
  readonly partitionId: string;
  /** Whether a cut link exists because of this request. */
  readonly applied: boolean;
  /** What was cut, or why nothing was. */
  readonly detail: string;
}

/** A linearizability check request: the history, plus a history it must reject. */
export interface LinearizabilityInput {
  readonly history: readonly unknown[];
  /** A known-bad history, when the drill checks that the checker is not vacuous. */
  readonly negative?: readonly unknown[];
}

/**
 * The outcome of a linearizability check.
 *
 * `linearizable` is three-valued for the same reason `partitioned` is:
 * `false` is a violation the search found, and `null` is a search that reached
 * its state cap without finding one. A bound is not a verdict, and a drill that
 * reported `false` there would accuse a cluster of a bug it never observed.
 *
 * `detail` carries the fourth outcome the three fields cannot express: a history
 * that cannot be read as a register history at all (an unpaired return, a
 * mismatched operation, an entry that is not an event). Nothing was evaluated in
 * that case, so it is a refusal about the request rather than a finding about the
 * cluster.
 */
export interface LinearizabilityReport {
  readonly linearizable: boolean | null;
  /** Whether the fuzzy checker agrees with the exhaustive one. */
  readonly fuzzyValid: boolean;
  /** The known-bad history the check must reject, when one was supplied. */
  readonly negativeCase: { readonly detected: boolean; readonly detail: string };
  /** Why `linearizable` is `null`, or `null` when the drill decided. */
  readonly detail: string | null;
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

/**
 * The counters the reconciliation protocol keeps.
 *
 * Every field is a count of frames or entries this node produced or consumed,
 * never an inference about the peer. A node cannot count what its peer applied,
 * so it does not report it: the disagreement that a peer lost is visible here as
 * `conflicts` at the *receiver*, and a status page that added the two numbers
 * would be adding a measurement to a guess.
 */
export interface FederationCounters {
  readonly sweeps: number;
  readonly requestsSent: number;
  readonly repliesSent: number;
  readonly repliesReceived: number;
  readonly pushesSent: number;
  readonly pushesReceived: number;
  readonly fetchesSent: number;
  readonly fetchesAnswered: number;
  readonly fetchEntriesSent: number;
  readonly fetchEntriesReceived: number;
  readonly entriesApplied: number;
  readonly entriesSkipped: number;
  readonly conflicts: number;
  /** Entries this node handed to peers, across every push frame of a bucket. */
  readonly pushEntriesSent: number;
  readonly timeouts: number;
  readonly malformed: number;
  readonly unsolicited: number;
}

/**
 * One peer's replication position, as this node can observe it.
 *
 * A federation has no shared log, so there is no single `lsn` both sides agree
 * on. What exists is a pair of claims — the Merkle root the peer last reported,
 * and the entries this node still owes it — and a position that omitted either
 * half would be a number that goes up while a peer falls behind.
 *
 * `root`, `entries` and `heardAt` are `null` before the first digest arrives;
 * they are never `0`, because an empty dataset has a root of its own and a count
 * of zero is a real count.
 */
export interface FederationPeerPosition {
  readonly peerId: string;
  /** The Merkle root this peer last claimed. */
  readonly root: string | null;
  /** How many entries that digest counted. */
  readonly entries: number | null;
  /** When the claim was heard, in wall-clock ms. */
  readonly heardAt: number | null;
  /** Outbox entries still owed to this peer. */
  readonly backlog: number;
  /** Age of the oldest owed entry, in ms; `null` when nothing is owed. */
  readonly oldestBacklogAgeMs: number | null;
}

/** One peer in full, as `/control/federation/status` reports it. */
export interface FederationPeerView extends FederationPeerPosition {
  /**
   * Whether the peer's last claim equals this node's last built root.
   *
   * A hint, not a verdict: the two claims were made at different instants, and a
   * peer that is one write behind reports `false` for as long as the next sweep
   * takes. `null` until both sides have spoken. The authority on convergence is
   * `/control/federation/verify/convergence`, which reads both sides in one
   * audit rather than comparing two memories.
   */
  readonly agrees: boolean | null;
  /** The heartbeat sequence last heard from this peer; `null` when no heartbeat runs. */
  readonly heartbeatSeq: number | null;
  /** Entries the peer last reported applied in its heartbeat; `null` when none was heard. */
  readonly heartbeatAppliedCount: number | null;
  /**
   * How old the last heartbeat is, in ms; `null` when none was heard.
   *
   * An age rather than an `expired` verdict: expiry is the beat interval times a
   * missed-beat threshold, which is the detector's policy and not the control
   * plane's. Duplicating the multiplication here would give an operator two
   * answers that can disagree after one of them is tuned.
   */
  readonly heartbeatAgeMs: number | null;
}

/** What the outbox still owes, whole-node. */
export interface FederationOutbox {
  readonly pending: number;
  readonly delivered: number;
  readonly dead: number;
  /** Age of the oldest pending entry, in ms; `null` when the queue is empty. */
  readonly oldestPendingAgeMs: number | null;
}

/** Anti-entropy status across data centres. */
export interface FederationReport {
  readonly nodeId: string;
  readonly dc: string;
  /** The position of this node's federation log. */
  readonly lsn: number;
  /** This node's root at its last built digest; `null` before the first. */
  readonly selfRoot: string | null;
  /** Entries in this node's federated store, when the host can count them. */
  readonly selfEntries: number | null;
  readonly counters: FederationCounters;
  readonly peers: readonly FederationPeerView[];
  /**
   * What the outbox still owes, or `null` when this host runs none.
   *
   * A host that delivers another way is a real deployment; reporting zeros for it
   * would claim a queue is empty when there is no queue.
   */
  readonly outbox: FederationOutbox | null;
  readonly lastError: string | null;
}

/**
 * The receipt of one reconciliation round.
 *
 * `swept` is false when a sweep was already running and this request was
 * declined: the counters in this document would otherwise be attributed to a
 * round that did not happen, which is how a no-op comes to look like progress.
 *
 * There is no `appliedEntries` field. A sweep pushes without acknowledgement —
 * the peer's apply lands after this receipt is sent — so a count of what the
 * peer applied would be a race dressed as a measurement. What this node sent is
 * known here, and that is what the receipt reports.
 */
export interface FederationSweepReport {
  readonly swept: boolean;
  readonly peersAsked: number;
  readonly answered: number;
  /** Bucket frames this round sent. */
  readonly bucketsPushed: number;
  /** Entries carried by those frames. */
  readonly entriesPushed: number;
  readonly selfRoot: string | null;
  readonly elapsedMs: number;
}

/** How one key differs between two data centres. */
export interface FederationKeyDivergence {
  readonly key: string;
  /**
   * `left-only`, `right-only` or `value`.
   *
   * There is no `version` kind: the digests an audit compares hash keys and
   * values, not clocks, so a clock difference over an equal value never reaches
   * the read half and changes no answer a client can observe.
   */
  readonly kind: string;
  readonly left: string | null;
  readonly right: string | null;
}

/**
 * The outcome of comparing two data centres.
 *
 * `comparedKeys` counts the keys the audit actually read — the union of the keys
 * in the buckets whose digests disagreed. It is not either dataset's size, and a
 * dataset that agrees reports zero because nothing needed reading.
 *
 * `agreed` is true only when both roots were read, no bucket disagreed and no
 * bucket was unreadable. A side that could not be reached has a `null` root and
 * `diagnosis` naming it; an audit that answered "converged" there would be
 * answering a question it never asked.
 */
export interface ConvergenceReport {
  readonly left: string;
  readonly right: string;
  readonly leftRoot: string | null;
  readonly rightRoot: string | null;
  readonly comparedKeys: number;
  readonly divergedBuckets: readonly string[];
  readonly divergedKeys: readonly FederationKeyDivergence[];
  readonly unreadableBuckets: readonly string[];
  readonly agreed: boolean;
  readonly diagnosis: string | null;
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
  /**
   * Stop admitting new work on one face and finish what is in flight.
   *
   * `null` means this node does not own a face by that name, which the endpoint
   * answers as `404`. It is not `{ drained: false }`: that is a face which ran out
   * of its grace period with work still in progress — the operator should wait or
   * escalate — while `null` is a face that does not exist here, where waiting
   * forever is the wrong move.
   */
  readonly drain?: (faceId: string, options: { readonly timeoutMs?: number }) => Awaitable<FaceDrain | null>;
  /** Restart one face process. `null` means no such face is owned by this node. */
  readonly restart?: (faceId: string) => Awaitable<FaceRestart | null>;
  /** Reload one face in place. `null` means no such face is owned by this node. */
  readonly reload?: (faceId: string) => Awaitable<FaceReload | null>;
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

/**
 * Cross-data-centre replication.
 *
 * `null` from any member means this node is not running the subsystem the answer
 * would come from — an endpoint whose host wired the callback but did not start
 * it answers `503 E_NOT_READY`, which is a different refusal from "the host never
 * supplied the callback" (`501 E_CAPABILITY_GAP`). The two are kept apart because
 * the remedies are: one is a deployment, the other is a configuration.
 */
export interface FederationPort {
  readonly status?: () => Awaitable<FederationReport | null>;
  readonly positions?: () => Awaitable<readonly FederationPeerPosition[] | null>;
  /** Run one reconciliation round now, and report what it asked and what it repaired. */
  readonly sweep?: () => Awaitable<FederationSweepReport | null>;
  readonly verifyConvergence?: (left: string, right: string) => Awaitable<ConvergenceReport | null>;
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
// ── Contracts, implementations and decisions ───────────────

/**
 * One contract, as `/control/contracts` reports it.
 *
 * `contractVersion`, `compatibilityLevel`, `scope` and `ownedBy` are nullable because a
 * deployment can hold an implementation whose contract nobody declared: the row exists
 * so an operator can see it, and the nulls are the finding rather than a gap.
 */
export interface ContractSummary {
  readonly contractId: string;
  readonly contractVersion: string | null;
  readonly compatibilityLevel: string | null;
  readonly scope: string | null;
  readonly ownedBy: string | null;
  /** Every package that declared this id. Empty means nobody did. */
  readonly declaredBy: readonly string[];
  readonly implementations: readonly ImplementationSummary[];
}

/** One registered implementation, as `/control/implementations` reports it. */
export interface ImplementationSummary {
  readonly token: string;
  readonly implId: string;
  readonly contractVersion: string;
  readonly engineType: string | null;
  /** The priority the host actually gave it, after the ceiling. */
  readonly effectivePriority: number;
  /** `host-policy`, `config` or `declared-clamped`. */
  readonly prioritySource: string;
}

/** One extension the host loaded or refused. */
export interface ExtensionSummary {
  readonly extensionId: string;
  readonly version: string;
  readonly contractId: string | null;
  readonly contractVersion: string | null;
  /** `accepted` or `refused`. */
  readonly verdict: string;
  /** The stable code a refusal carried, or `null`. */
  readonly reason: string | null;
}

/** One decision, as `/control/decisions` reports it. */
export interface DecisionSummary {
  readonly decisionId: string;
  readonly token: string;
  readonly catalog: string;
  readonly contractId: string;
  readonly contractEpoch: number;
  readonly reason: string;
  readonly selected: string | null;
  readonly degraded: boolean;
  /** Candidate ids in the order the adjudicator ranked them. */
  readonly candidates: readonly string[];
}

/** A page of decisions, and what to ask for next. */
export interface DecisionPage {
  readonly decisions: readonly DecisionSummary[];
  /** The ordinal to pass back as `since`, or `null` when the page is empty. */
  readonly nextCursor: string | null;
  /** How many decisions fell out of the buffer before the oldest row here. */
  readonly dropped: number;
}

/** One token's lookup counters, as `/control/usage` reports them. */
export interface UsageSummary {
  readonly token: string;
  readonly lookups: number;
  readonly missing: number;
  readonly refusals: number;
  readonly lastReason: string | null;
  readonly lastDecisionId: string | null;
}

/** Something an operator has to act on. */
export interface ContractWarningSummary {
  readonly code: string;
  readonly subject: string;
  readonly detail: string;
}

/** What a query for decisions accepts. */
export interface DecisionQuery {
  /** Rows to return, newest first. Clamped by the port. */
  readonly limit?: number;
  /** Return rows recorded after this ordinal, oldest first. */
  readonly since?: number;
}

/** What a query for implementations accepts. */
export interface ImplementationQuery {
  /** Only rows for this interface token. */
  readonly token?: string;
}

/** What a query for contracts accepts. */
export interface ContractQuery {
  /** Only this contract id. An unknown id is an empty page, not a 404 here. */
  readonly contractId?: string;
}

/**
 * The contract plane: what a deployment declared, what it registered, what it decided.
 *
 * Six endpoints read this port and nothing else does. Every member is optional for the
 * same reason the other ports are: a host that can describe its declarations but keeps
 * no trace wires five of them and gets a named refusal for the sixth, instead of a port
 * it must stub.
 */
export interface ContractsPort {
  readonly contracts?: (query: ContractQuery) => Awaitable<readonly ContractSummary[]>;
  readonly extensions?: () => Awaitable<readonly ExtensionSummary[]>;
  readonly implementations?: (query: ImplementationQuery) => Awaitable<readonly ImplementationSummary[]>;
  readonly decisions?: (query: DecisionQuery) => Awaitable<DecisionPage>;
  readonly usage?: () => Awaitable<readonly UsageSummary[]>;
  readonly warnings?: () => Awaitable<readonly ContractWarningSummary[]>;
}

// ── Extension and rolling upgrades ─────────────────────────

/** The body C-47 accepts for one slot upgrade. */
export interface ExtensionUpgradeRequest {
  /** The version to register, load and promote. */
  readonly version: string;
  /** How long to wait for the retiring version's references to drain (ms). */
  readonly retireTimeoutMs?: number;
}

/** The outcome of one slot upgrade, as C-47 reports it. */
export interface ExtensionUpgradeOutcome {
  readonly slotId: string;
  readonly fromVersion?: string;
  readonly toVersion: string;
  readonly loaded: boolean;
  readonly retired: boolean;
  /** `retiring` means the new version is active and the old one is still draining. */
  readonly phase: 'completed' | 'retiring';
  readonly pendingVersion?: string;
  readonly reason?: string;
}

/** The outcome of one slot rollback, as C-48 reports it. */
export interface ExtensionRollbackOutcome {
  readonly slotId: string;
  readonly rolledBack: boolean;
  readonly fromVersion?: string;
  readonly toVersion?: string;
  readonly reason?: string;
}

/**
 * Extension upgrades on the control surface.
 *
 * `null` means the node does not know a slot by that name, which C-47 and C-48
 * answer as `404` rather than creating a slot from a typo. A load that fails is
 * an exception rather than a null: the slot still exists, the previous version
 * was restored, and the listener reports the failure as one.
 */
export interface ExtensionsPort {
  readonly upgrade?: (slotId: string, request: ExtensionUpgradeRequest) => Awaitable<ExtensionUpgradeOutcome | null>;
  readonly rollback?: (slotId: string) => Awaitable<ExtensionRollbackOutcome | null>;
}

/**
 * Rolling-upgrade plans on the control surface.
 *
 * One controller owns at most one live plan per node. `start` refuses a second
 * plan while the first is still running; `null` from the other members means the
 * plan id is unknown to this controller, which the endpoints answer as `404`.
 */
export interface UpgradesPort {
  readonly start?: (plan: RollingUpgradePlan) => Awaitable<RollingUpgradeStatus>;
  readonly status?: (planId: string) => Awaitable<RollingUpgradeStatus | null>;
  readonly pause?: (planId: string) => Awaitable<RollingUpgradeStatus | null>;
  readonly resume?: (planId: string) => Awaitable<RollingUpgradeStatus | null>;
  readonly rollback?: (planId: string) => Awaitable<RollingUpgradeStatus | null>;
}

/** The fields an install request carries to the lifecycle port. */
export interface ExtensionInstallRequest {
  readonly version: string;
  readonly packageName?: string;
  readonly registry?: string;
  readonly entry?: string;
}

/** The fields a rolling-update request carries to the lifecycle port. */
export interface ExtensionRollingUpdateRequest {
  readonly version: string;
  readonly nodes: readonly string[];
  readonly policy?: ExtensionRolloutPolicy;
  readonly packageName?: string;
  readonly registry?: string;
  readonly entry?: string;
}

/** One node confirmation posted for an extension rollout. */
export interface ExtensionRolloutReportRequest {
  readonly nodeId: string;
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Extension install/load/start/stop/unload/restart/uninstall on the control surface.
 *
 * Every action returns the slot snapshot after it ran, and `null` when the slot
 * is unknown to this node — either because it was never touched or because a
 * lookup missed — which the endpoints answer as `404`. State conflicts are
 * exceptions the adapter maps to `409`; a malformed request never reaches a
 * member because the surface validates it first.
 */
export interface ExtensionLifecyclePort {
  readonly list?: () => Awaitable<readonly ExtensionLifecycleSnapshot[]>;
  readonly get?: (slotId: string) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly install?: (slotId: string, request: ExtensionInstallRequest) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly load?: (slotId: string, version: string) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly start?: (slotId: string, version: string) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly stop?: (slotId: string, version: string) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly unload?: (slotId: string, version: string) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly restart?: (slotId: string, version?: string) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly uninstall?: (slotId: string, version: string) => Awaitable<ExtensionLifecycleSnapshot | null>;
  readonly rollingUpdate?: (
    slotId: string,
    request: ExtensionRollingUpdateRequest,
  ) => Awaitable<ExtensionLifecycleRollingUpdateResult | null>;
  readonly rollouts?: (slotId: string) => Awaitable<readonly ExtensionRolloutVerdict[] | null>;
  readonly rollout?: (slotId: string, version: string) => Awaitable<ExtensionRolloutVerdict | null>;
  readonly reportRollout?: (
    slotId: string,
    version: string,
    report: ExtensionRolloutReportRequest,
  ) => Awaitable<ExtensionRolloutVerdict | null>;
}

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
  readonly contracts?: ContractsPort;
  readonly tenants?: TenancyPort;
  readonly extensions?: ExtensionsPort;
  readonly upgrades?: UpgradesPort;
  readonly extensionLifecycle?: ExtensionLifecyclePort;
}
