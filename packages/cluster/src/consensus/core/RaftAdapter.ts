/**
 * RaftAdapter — Wrapper around @agentix-e/db-raft-core
 *
 * Normalizes the @agentix-e/db-raft-core RaftNode API for this package's consensus layer.
 * Keeps the exact same public API surface as the old adapter so that
 * RaftGroup.ts and its callers need zero changes.
 *
 * Key differences from the previous WASM adapter:
 *   - No WASM serialization queue (no RefCell issue — @agentix-e/db-raft-core is
 *     pure TypeScript with async-safe internals)
 *   - No manual tick driving (RaftNode internally manages timers and elections)
 *   - No manual leader tracking (RaftNode.getLeaderId() is authoritative)
 *   - forceLeader simplified: mark + skip Raft for propose
 *   - applyHandler passed directly to ShardStateMachine
 */

import { RaftNode, InMemoryNodeStorage, LogEntryType } from '@agentix-e/db-raft-core';
import type { RaftConfig as CoreRaftConfig, NodeStorage, Transport } from '@agentix-e/db-raft-core';
import { SqliteNodeStorage } from '../storage/SqliteNodeStorage';
import type { SqliteStorage } from '../storage/SqliteStorage';
import { ShardStateMachine } from './ShardStateMachine';
import { QuorumWatchdog } from './QuorumWatchdog';
import {
  ClosedTimestampTracker,
  closedTimestampFrom,
  resolveClosedTimestampMarginMs,
  type ClosedTimestamp,
} from './ClosedTimestamp';
import { ObservedTransport } from '../transport/ObservedTransport';
import { SwappableTransport } from '../transport/SwappableTransport';
import { BatchedRaftTransport } from '../transport/BatchedRaftTransport';
import { RaftTcpTransport as OriginalRaftTcpTransport } from '../transport/RaftTcpTransport';
import type { PartitionSeam } from '../transport/PeerFilter';
import type { RaftTcpTransportConfig } from '../transport/RaftTcpTransport';
import { ClusterError, ClusterErrorCode } from '../../interfaces/types';
import type { SharedTransport } from '../../interfaces/types';
import type { ApplyEntry } from '../../interfaces/IShardReplica';
import { getErrorMessage } from '../helpers/errorUtils';
import { SUBMIT_PIPELINE_MAX } from '../../limits';
import pino from 'pino';
import { resolveLogLevel } from '../../observability/logLevel';

const logger = pino({ level: resolveLogLevel() });

/** Most entries one learner pull carries unless the caller asks for fewer. */
export const DEFAULT_LOG_SLICE = 128;

/** The subset of raft-core's `LogEntry` a reader needs to hand an entry back. */
interface LogEntryRecord {
  index: number;
  term: number;
  type: string;
  command?: { type: string; payload?: unknown };
}

/**
 * raft-core's log manager, as far as this adapter uses it.
 *
 * `getFirstIndex` and `getLastIndex` are the minimum: they answer "what is still
 * retained". `getLastTerm` and `getEntries` are optional so that a caller reading
 * only the bounds (as `getRetainedLogLength` does) keeps working against a log
 * stub that never had them.
 */
interface RaftLogReader {
  getFirstIndex(): number;
  getLastIndex(): number;
  getLastTerm?: () => number;
  getEntries?: (fromIndex: number, toIndex: number) => Promise<LogEntryRecord[]>;
}

/**
 * The transport a wrapper delegates to, when it says so.
 *
 * Every wrapper in this package exposes `underlying` for exactly this purpose: the
 * chain is walked to reach the layer that owns the sockets or the observer that
 * records contact. A transport with no such property ends the walk, which is the
 * honest answer — nothing further down is reachable.
 */
function underlyingOf(transport: Transport): Transport | null {
  const candidate = (transport as { underlying?: unknown }).underlying;
  return candidate && typeof candidate === 'object' ? (candidate as Transport) : null;
}

/**
 * Turn a replicated log entry back into the record the replica applies.
 *
 * The payload raft-core stores is whatever `RaftAdapter.propose` was handed, which
 * in this package is always the JSON text of an `ApplyEntry`. Decoding it is not a
 * guess: it recovers the `msgId` a learner needs to make its replay idempotent. A
 * payload that is not ours — a log written by an older build, a NOOP, a term
 * marker — simply carries no key, which is the honest answer rather than a
 * fabricated one.
 */
function toApplyEntry(entry: LogEntryRecord): ApplyEntry {
  const payload = entry.command?.payload;
  const data = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null);
  return {
    index: entry.index,
    term: entry.term,
    command: entry.command?.type ?? entry.type.toLowerCase(),
    data,
    ...decodeApplyKeys(data),
  };
}

/**
 * The two message types that carry a leader's commit index on the wire.
 *
 * `MsgAppend` (3) and `MsgHeartbeat` (8). Their responses (4, 9) carry a follower's
 * answer instead, and a vote request carries no log position at all — treating any of
 * them as evidence would let this node claim a commit index nobody committed.
 */
const LEADER_COMMIT_MESSAGE_TYPES = [3, 8] as const;

/** A number from a wire field, which arrives as a string in JSON and as a number in msgpack. */
function asIndex(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const index = Number(value);
  return Number.isFinite(index) ? index : undefined;
}

/**
 * The leader's commit index in a message, in either shape this seam can see.
 *
 * Two shapes exist because the middleware has two transports. On the wire, a frame is
 * the TCP codec's `RaftMessage` — `msgType` plus u64 fields spelled as strings. Inside a
 * process, raft-core hands its handler an envelope — `{ type: 'AppendEntries',
 * direction: 'request', payload: { leaderCommit } }`. Both carry the same fact, and a
 * seam that understood only one of them would report "no leader has ever spoken" on
 * whichever transport it did not understand, which is worse than no answer at all: the
 * refusal would name the wrong cause.
 */
function leaderCommitOf(message: object): number | undefined {
  const frame = message as {
    msgType?: unknown;
    commit?: unknown;
    type?: unknown;
    direction?: unknown;
    payload?: unknown;
  };
  if (frame.msgType === LEADER_COMMIT_MESSAGE_TYPES[0] || frame.msgType === LEADER_COMMIT_MESSAGE_TYPES[1]) {
    return asIndex(frame.commit);
  }
  if (frame.type === 'AppendEntries' && frame.direction === 'request') {
    const payload = frame.payload;
    if (typeof payload === 'object' && payload !== null)
      return asIndex((payload as { leaderCommit?: unknown }).leaderCommit);
  }
  return undefined;
}

/**
 * The envelope fields an apply record may carry, when the payload is ours.
 *
 * `fencingToken` travels with the entry for the same reason `msgId` does: a
 * learner replaying the log or a node restoring a snapshot has to hand the
 * resource the same position the leader committed, or a stale write can be
 * admitted after a restart. It is read back from the wire form rather than
 * rebuilt, because rebuilding from this node's term and index would give a
 * follower a different answer from the writer's.
 */
function decodeApplyKeys(data: string): { msgId?: string; type?: string; fencingToken?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as { msgId?: unknown; type?: unknown; fencingToken?: unknown };
  const keys: { msgId?: string; type?: string; fencingToken?: string } = {};
  if (typeof record.msgId === 'string') keys.msgId = record.msgId;
  if (typeof record.type === 'string') keys.type = record.type;
  if (typeof record.fencingToken === 'string') keys.fencingToken = record.fencingToken;
  return keys;
}

// ──────────────────────────────────────────
//  Public types (re-exported for RaftGroup)
// ──────────────────────────────────────────

/** What a node knows about who has answered it lately. */
export interface QuorumHealth {
  /** Members in the cluster, this node included. */
  size: number;
  /** How many members make a majority. */
  majority: number;
  /** How long an answer keeps counting, in milliseconds. */
  windowMs: number;
  /** Whether enough members answered recently to form a majority. */
  hasQuorum: boolean;
  /** Members that are silent: never heard from, or heard from too long ago. */
  unheardPeers: number[];
}

/**
 * Why a node could not argue that its own state is current.
 *
 * Each value is a different fact, and a caller that has to log, alert or route on the
 * absence needs to tell them apart: `no-lease` is a deployment that never asked for a
 * proof, `not-leader` is a role, `no-quorum` is a loss of contact, `no-members` is a node
 * that does not know who would answer, and `forced-leader` is an operator who has already
 * replaced the argument with a decision.
 */
export type ReadProofAbsence = 'no-lease' | 'forced-leader' | 'no-members' | 'not-leader' | 'no-quorum';

/**
 * Whether this node may answer a read from its own state, and the position to reach first.
 *
 * A `null` return used to stand for all five absences at once, which left a caller unable
 * to say *why* a read had to be ordered — and a caller that cannot say why cannot tell a
 * misconfiguration (`no-lease` on a deployment that meant to set one) from an incident
 * (`no-quorum`). The union costs one object per read and answers the question.
 */
export type ReadProof =
  { readonly proven: true; readonly index: number } | { readonly proven: false; readonly reason: ReadProofAbsence };

/** The absence, as the type. One constructor so that every site spells it the same way. */
const unproven = (reason: ReadProofAbsence): ReadProof => ({ proven: false, reason });

export interface RaftConfig {
  id: number;
  peers: number[];
  electionTick: number;
  heartbeatTick: number;
  storage?: any;
  transport?: any;
  tickIntervalMs?: number;
  /** Path to a SQLite file for durable Raft log storage. */
  storagePath?: string;
  /**
   * Accepted, **not forwarded**: raft-core 0.2.1 implements pre-vote
   * unconditionally and exposes no flag to turn it off, so `true` describes what
   * happens and `false` cannot. `init` warns when `false` is passed rather than
   * pretending the setting took effect — the flag is kept because the harness and the
   * chaos configurations set it, and because removing it would rename a knob in every
   * caller for no behavioural change.
   */
  preVote?: boolean;
  /**
   * Whether leadership is answered from contact with a majority (default: `true`).
   *
   * raft-core 0.2.1 implements no check-quorum at all: an isolated leader keeps
   * answering `isLeader() === true` and simply cannot commit — measured on
   * 2026-11-18, still leading at 16 s with the commit index frozen and every write
   * refused after 5 028 ms. With this enabled, the adapter records which peers have
   * answered it inside one election timeout and reports leadership only while a
   * majority is still answering. The library's own role is left untouched: the node
   * stops *claiming* to be able to serve, which is the part a router reads.
   */
  checkQuorum?: boolean;
  /**
   * How long a read may be answered from this node's own state, in milliseconds.
   *
   * **Off by default**, and it is a real trade rather than a switch: with a lease, a read
   * on the leader costs a comparison instead of a log entry; without one, every read is
   * ordered.
   *
   * What the number means is exact, and it is why this cannot default to "the election
   * timeout". The evidence a lease rests on is a response from a majority: every member
   * that answered received a heartbeat from this node moments earlier and reset its own
   * election timer then, so none of them can have voted for another leader unless that
   * heartbeat is older than *their* election timeout. Their timeouts are drawn from
   * `[electionTick × tickIntervalMs, … + 2 ticks]`, so the bound is the **shortest** one,
   * less the delay between the reset and this node observing the answer — one round trip,
   * accounted for as one tick.
   *
   * Values above `electionTimeoutMin − tickInterval` are clamped to that ceiling and
   * recorded in {@link RaftAdapter.getIgnoredSettings}: a lease longer than the shortest
   * election timeout is a promise the cluster cannot keep, and the read it would permit is
   * a read of a node that may already have been replaced.
   *
   * `0` disables the lease explicitly. Absent leaves it disabled, which is what every
   * deployment predating this option gets.
   */
  readLeaseMs?: number;
  /**
   * The other voting members, for modes that do not declare them in `peers`.
   *
   * A group on a shared transport keeps its membership in the manager that routes
   * for it, so a caller can build an adapter whose `peers` is empty and whose
   * cluster has three voters. Quorum arithmetic needs a denominator, and the
   * committed configuration is the authority — this option exists for the window
   * before the first one is read, when a node has peers to count but nothing
   * persisted to read them from. It is merged with `peers`, never replaces it, so
   * declaring the set twice cannot produce two different majorities.
   */
  quorumMembers?: readonly number[];
  /**
   * Entries between snapshots (default `DEFAULT_SNAPSHOT_INTERVAL` = 200).
   *
   * Lower keeps the log a restart replays short and pays for it in capture cost
   * (measured: p99 proposal latency 31 ms at 100 versus 12 ms at 200 — retention is
   * identical). Setting it above the write volume means no snapshot happens at all,
   * which is a choice to replay every entry after a restart.
   */
  snapshotInterval?: number;
  /** Max log entries before forced compaction (0 = no limit). */
  maxLogEntries?: number;
  /**
   * Use InMemoryStorage (test-only). When false (default), RaftAdapter
   * requires storagePath or a custom storage instance. NEVER enable in production.
   */
  useInMemoryStorage?: boolean;
  /**
   * Use InMemoryTransport (test-only). When false (default), RaftAdapter
   * requires sharedTransport, tcpConfig, or transport. NEVER enable in production.
   */
  useInMemoryTransport?: boolean;
  /**
   * Accepted and ignored.
   *
   * It used to be advertised as "RaftGroup initialises `InstallSnapshotHandler`
   * and routes type 14 to it", which was never true of this adapter: chunked
   * install is performed by raft-core itself, and the adapter only supplies the
   * application hooks (`setApplicationSnapshotHandlers`). The field is kept so
   * existing configurations keep compiling, but nothing reads it — a knob that
   * silently does nothing is worse than no knob, which is why it is documented
   * as dead rather than deleted.
   *
   * @deprecated Chunked snapshot install is unconditional; use
   *   `setApplicationSnapshotHandlers` to capture and restore application state.
   */
  enableInstallSnapshot?: boolean;
  /**
   * Environment mode. When set to 'production', requires durable storage
   * (storagePath or custom storage instance). Default: 'development'.
   */
  environment?: 'development' | 'production';
  /** Local transport address (used for @agentix-e/db-raft-core RaftConfig). */
  address?: string;
}

/**
 * Entries between snapshots when the operator does not choose one.
 *
 * Measured on real 3-node mTLS clusters (`bench/snapshot-threshold-sweep.ts`, 600
 * proposals per threshold):
 *
 * | threshold | retained log | snapshot@ | proposal p50 | proposal p99 |
 * |---:|---:|---:|---:|---:|
 * | 100 | 51 | 600 | 9.73 ms | 31.49 ms |
 * | 200 | 51 | 600 | 9.05 ms | 12.36 ms |
 * | 1000 | 651 | none | 8.95 ms | 11.26 ms |
 * | 5000 | 651 | none | 8.76 ms | 10.61 ms |
 *
 * Two conclusions. A threshold above the write volume means *no* snapshot at all — the
 * log holds every entry a restart would replay — which is why "leave it to the library
 * default" is not a neutral choice. And 100 vs 200 changes nothing about retention
 * (both end with the 51-entry tail) while costing four times the p99, because capture
 * runs twice as often. 200 is raft-core's default, so this constant documents and
 * pins existing behaviour rather than changing it.
 */
export const DEFAULT_SNAPSHOT_INTERVAL = 200;

export interface CommittedEntry {
  index: string;
  term: string;
  data: string;
}

/**
 * What this node recorded about a snapshot it took: which shard, which node,
 * and the log position the snapshot covers.
 *
 * Named `ShardSnapshotMeta` because the package already publishes two other
 * types called `SnapshotMeta` and one called `RaftSnapshotMeta`: the first
 * (`interfaces/types.ts`, `groupId` but no `nodeId`) belongs to
 * `ISnapshotManager`, the second (`storage/SqliteStorage`, `snapshotIndex` plus
 * raft-core's `hardState`) belongs to the log store. Three shapes under two
 * names meant the names the package exported were not the types these
 * signatures returned.
 */
export interface ShardSnapshotMeta {
  lastIncludedIndex: number;
  lastIncludedTerm: number;
  nodeId: number;
  shardId?: number;
  timestamp: number;
}

/**
 * The cluster this node believes is committed, as ids.
 *
 * `bootstrap` means raft-core has never persisted a configuration on this node, so
 * the membership is the one the process was started with (`id` + `peers`). That is
 * the truth for a freshly created cluster and for a node that has just joined but
 * not yet received the entry that admits it — which is exactly the moment a caller
 * is most likely to ask.
 */
export interface Membership {
  /** Voting members, ascending. */
  voters: number[];
  /** Members that replicate the log but cannot vote, ascending. */
  learners: number[];
  /** Whether the answer is the persisted committed configuration or the bootstrap one. */
  source: 'persisted' | 'bootstrap';
}

/**
 * Why a membership change did not happen.
 *
 * A boolean is not an answer: "the leader refused" and "the leader could not reach
 * the node you named" call for different actions, and the second one used to be
 * indistinguishable from the first because the transport dropped the address on the
 * floor.
 */
export type MembershipChangeReason =
  'not-started' | 'not-leader' | 'no-quorum' | 'unreachable' | 'rejected' | 'unsupported';

/** Outcome of a membership change. `changed` is true only when the entry committed. */
export interface MembershipChangeResult {
  changed: boolean;
  reason?: MembershipChangeReason;
}

/**
 * The position at which this node stopped applying, and why.
 *
 * Raft's answer to an application that throws is fail-stop, and it is the right
 * one: a node that skipped the entry and continued would report positions it never
 * reached. What fail-stop does not provide is evidence — the library's `FatalError`
 * carries a message and no position, and afterwards every write is answered with
 * "Node is not started", which describes the symptom and not the cause. This record
 * is the cause: the log index, the term, and the error the application raised.
 *
 * It is not cleared by anything this node can do. A restart replays the entry from
 * the engine's own recovered state; whether the replay applies or stops again is
 * the answer, and it belongs to the new run. Recovering a shard whose engine
 * genuinely cannot accept an entry is an operator decision — repair the engine and
 * restart, or restore from a snapshot that covers the index — and this record is
 * what tells them which index to look at.
 */
export interface ApplyFailure {
  /** The log index the engine refused. */
  readonly index: number;
  /** The term that entry belonged to. */
  readonly term: number;
  /** What the engine (or the adapter in front of it) said. */
  readonly message: string;
  /** Wall-clock time of the refusal, so a report can be placed in a timeline. */
  readonly at: number;
}

/**
 * How long a node named in a membership change gets to answer on the wire.
 *
 * A member that cannot be reached in this budget is not a member this leader can
 * replicate to, and committing the configuration anyway would produce a cluster
 * that believes it has a replica it has never sent an entry to. Three seconds is
 * several order of magnitudes more than a localhost handshake and comfortably less
 * than the five seconds raft-core spends waiting for a commit that cannot happen.
 */
const MEMBER_REACHABILITY_MS = 3000;

// ──────────────────────────────────────────
//  RaftAdapter
// ──────────────────────────────────────────

export class RaftAdapter {
  private node: RaftNode | null = null;
  private config: RaftConfig;
  private applyHandler: ((data: string, index?: number, term?: number) => void | Promise<void>) | null = null;

  /**
   * Application snapshot hooks. Without them every snapshot raft-core takes is
   * empty and every snapshot it installs is discarded, which silently loses all
   * state older than the log: the node restarts believing it has applied up to
   * `snapshot.lastIncludedIndex` while the engine is blank.
   *
   * Registered before `init()`, because raft-core restores its snapshot during
   * `start()`. See {@link setApplicationSnapshotHandlers}.
   */
  private applicationSnapshotHandlers: {
    takeSnapshot?: (boundaryIndex: number) => Buffer | Promise<Buffer>;
    installSnapshot?: (data: Buffer) => void | Promise<void>;
    appliedIndex?: () => number | Promise<number>;
  } = {};

  /**
   * Last index this adapter has handed to the application.
   *
   * Kept for the force-leader path, which bypasses raft and therefore has no
   * position to read; the normal path derives the index from raft itself.
   */
  private _appliedIndex = 0;

  /**
   * The first entry this node refused to apply, or `null` while it has applied
   * everything it was handed.
   *
   * Raft's contract for an application that throws is fail-stop, and raft-core
   * implements it: the apply loop ends, the node sets `started = false`, and every
   * later write is answered with `Node is not started`. That is correct — applying
   * the next entry over a state the engine refused to advance would make every
   * later position a lie — but the library emits a bare `FatalError` with a message
   * and no position, so the one fact an operator needs ("which entry, in which term,
   * saying what") exists only here, at the call site that has the index in hand.
   *
   * Kept for the life of the adapter. A restart builds a new one, which is right:
   * the new node will replay the entry and either apply it or stop at it again, and
   * either answer is about *this* run.
   */
  private _applyFailure: ApplyFailure | null = null;

  private nodeStorage: NodeStorage | null = null;
  /**
   * The object raft-core holds. Its inside is replaceable, which is what makes
   * `transport` a seam rather than a field: raft-core captures the transport it is
   * constructed with, so assigning to a plain field afterwards changed nothing and
   * every fault injector in this repository was talking to itself.
   */
  private transportProxy: SwappableTransport | null = null;
  /** The transport this adapter built; the target of the connection-report walk. */
  private rawTransport: Transport | null = null;
  /** Innermost wrapper: the only one that sees a real round trip. */
  private observer: ObservedTransport | null = null;
  /** What the leader knows about who answered it lately. */
  private watchdog: QuorumWatchdog | null = null;
  /** How long an answer counts as contact, kept so a watchdog can be built later. */
  private quorumWindowMs = 0;
  /** The shortest election timeout a follower of this node may use, in milliseconds. */
  private electionTimeoutMinMs = 0;
  /** The tick interval raft-core was configured with, in milliseconds. */
  private tickIntervalMs = 0;
  /**
   * How long a read may be answered from this node's own state, in milliseconds.
   *
   * Zero means "never", which is the default: see {@link RaftConfig.readLeaseMs}.
   */
  private readLeaseMs = 0;
  /**
   * What this node can prove about the leader's log, from the leader's own messages.
   *
   * A follower only. It is fed by {@link observeRaftMessage}, which the transport seam
   * calls for every inbound frame — the same seam that counts quorum contact, so a
   * deployment with accounting off still learns the thing a read needs.
   */
  private readonly closedTimestamps = new ClosedTimestampTracker();
  /**
   * The margin subtracted from an observation before it may be called a timestamp.
   *
   * Two heartbeats, resolved from the tick configuration at construction: one for the
   * message the leader had not sent yet, one for the delay between sending and this
   * node noticing. See `ClosedTimestamp.ts`.
   */
  private readonly closedTimestampMarginMs: number;
  private originalTcpTransport: OriginalRaftTcpTransport | null = null;
  /**
   * Where a shared transport keeps the links this node can cut.
   *
   * `null` both before `init()` and for a transport that owns no sockets (an
   * in-process pair), which is the same answer for two different reasons: neither
   * can be cut, so a drill must not report that it cut something.
   */
  private sharedSeam: (() => PartitionSeam | null) | null = null;

  /**
   * The partition seam for this node's socket transport, or `null` when it has none.
   *
   * `null` is the answer for a shared in-process transport and for a not-yet-
   * initialised adapter, and it is the right answer: a partition drill must not
   * report `applied: true` for a link that has no socket to cut. The seam is
   * derived, not stored, so it always refers to the transport the node is currently
   * using — `setTransport()` and `stop()` both replace that object.
   */
  partitionSeam(): PartitionSeam | null {
    const transport = this.originalTcpTransport;
    if (transport) {
      return {
        filter: transport.filter,
        apply: () => {
          transport.applyFilter();
        },
      };
    }
    // A group on a shared transport: the sockets belong to the node, so the seam
    // has to be asked of the object that owns them. Answering `null` here is what
    // made C-17 refuse a partition for every manager-level deployment.
    return this.sharedSeam?.() ?? null;
  }

  /**
   * The snapshot raft-core currently holds, as last observed.
   *
   * There is exactly one snapshot in this system: the one raft-core writes
   * together with the log truncation it justifies. Keeping a second, parallel
   * notion of "the snapshot" — a metadata file written by the group — is what
   * made compaction able to discard entries no snapshot covered.
   */
  private _snapshotMeta: { lastIncludedIndex: number; lastIncludedTerm: number; observedAt: number } | null = null;

  /**
   * Settings that were accepted and could not be honoured, with the reason.
   *
   * A configuration option that silently does nothing is worse than no option: the
   * caller believes it changed a behaviour. These are queryable so a deployment can
   * assert its own configuration is fully in effect.
   */
  private ignoredSettings: Array<{ setting: string; reason: string }> = [];

  /** Forced leader flag — set by HA failover when 2-node cluster is stuck */
  private _forceLeader: boolean = false;

  // Stored reference for getStorage() compatibility
  private sqliteStorage: any = null;
  /** Storage opened from `storagePath`. Only this one is ours to close. */
  private _ownsStorage = false;

  /** Concurrency limiter for proposeAndWait.
   * Prevents burst-induced mass timeouts: Raft serializes through a single
   * pipeline, so 1K simultaneous proposals would all time out at ~5s.
   * The internal queue + queue timeout ensures controlled pipeline depth
   * without blocking callers indefinitely.
   * Sized by `SUBMIT_PIPELINE_MAX`: measured against @agentix-e/db-raft-core,
   * whose commit path is a single pipeline guarded by one mutex. At depth 128 a
   * 100-proposal burst lost ~93% of entries (7 committed); at depth 16 the queue
   * absorbs the burst and every entry commits. Deeper pipelines only move the
   * failure from the queue to the RPC timeout. The number is stated once, in
   * `consensus/limits.ts`, so an access layer can size its own queue from the
   * same value instead of restating it. */
  private static readonly CONCURRENCY_MAX = SUBMIT_PIPELINE_MAX;

  /**
   * The commit-pipeline ceiling.
   *
   * Public because the queue in front of the pipeline has to be sized from it:
   * a face that admits 64 concurrent requests while the core accepts 16 has
   * moved the queue away from the resource it exists to protect.
   */
  static get submitPipelineMax(): number {
    return RaftAdapter.CONCURRENCY_MAX;
  }
  private _proposeQueue: Array<{
    data: string;
    resolve: (result: { index: string; term: string }) => void;
    reject: (err: unknown) => void;
  }> = [];
  private _inFlight = 0;

  constructor(config: RaftConfig) {
    this.config = config;
    // Resolved here rather than in `init()` so that the tracker has a margin before a
    // node is started: a message that arrives during startup is evidence, and it must
    // not be turned into a timestamp by a margin of zero.
    const tickIntervalMs = config.tickIntervalMs || 100;
    const heartbeatIntervalMs = Math.max(10, (config.heartbeatTick || 1) * tickIntervalMs);
    this.closedTimestampMarginMs = resolveClosedTimestampMarginMs(heartbeatIntervalMs);
  }

  /**
   * Record one inbound frame, for the bounded-stale read path.
   *
   * Called from the transport seam for every message this node receives, so the
   * observation happens whether or not quorum accounting is on. Only the leader's own
   * messages carry a commit index — `AppendEntries` (3) and `Heartbeat` (8) — and every
   * other type is ignored, including the responses this node's own requests produce.
   *
   * `atMs` is the moment the frame arrived. It defaults to "now" for a caller that
   * hands a frame over directly, and exists as a parameter because the arrival time is
   * the fact being recorded: a later timestamp would extend the proof past the evidence.
   */
  observeRaftMessage(message: unknown, atMs: number = Date.now()): void {
    if (typeof message !== 'object' || message === null) return;
    const index = leaderCommitOf(message);
    if (index === undefined) return;
    this.closedTimestamps.observe(index, atMs);
  }

  /**
   * The newest state this node can prove it will have, or `undefined` before it has
   * heard from a leader.
   *
   * Synchronous on purpose: it is a field, and a read decides with it on the caller's
   * stack. The value is `observedAt - marginMs` — see {@link ClosedTimestamp}.
   */
  getClosedTimestamp(): ClosedTimestamp | undefined {
    return closedTimestampFrom(this.closedTimestamps.latest(), this.closedTimestampMarginMs);
  }

  /**
   * Initialize the @agentix-e/db-raft-core RaftNode.
   *
   * @param applyHandler - Called for every committed entry with data, plus optional index/term
   * @param tcpConfig - Optional TCP transport config (mutually exclusive with sharedTransport)
   * @param sharedTransport - Optional SharedTransport (shared across all RaftGroups, mutually exclusive with tcpConfig)
   *                           Can be a plain SharedTransport or a tuple { transport, shardId } for
   *                           per-shard message routing in single-process multi-RaftGroup mode.
   */
  async init(
    applyHandler?: (data: string, index?: number, term?: number) => void | Promise<void>,
    tcpConfig?: RaftTcpTransportConfig,
    sharedTransport?: SharedTransport | { transport: SharedTransport; shardId: number },
  ): Promise<void> {
    // A second init on a live adapter used to re-enter the whole build: it
    // constructed a fresh SqliteStorage, assigned it over `this.sqliteStorage`,
    // and left the previous handle open and unreachable. Depending on how far
    // raft-core got before failing, the node could also keep serving on the old
    // storage while the adapter believed it owned the new one. Refusing is the
    // only outcome that cannot corrupt a node; `stop()` then `init()` is the
    // supported way to restart. Checked before the handler is installed so a
    // refused call changes nothing at all.
    if (this.node || this.sqliteStorage) {
      throw new ClusterError(
        'RaftAdapter is already initialized; call stop() before init() again',
        ClusterErrorCode.INTERNAL_ERROR,
      );
    }

    if (applyHandler) this.applyHandler = applyHandler;

    if (this.config.preVote === false) {
      // Said out loud rather than honoured: raft-core runs a pre-vote phase on every
      // election timeout and exposes no flag to skip it, so a caller asking for "no
      // pre-vote" would otherwise be trusting a setting that cannot take effect.
      // Recorded as well as logged, because a warning in a log nobody tails is how a
      // dead setting stays dead.
      this.ignoredSettings.push({
        setting: 'preVote',
        reason: 'raft-core pre-votes unconditionally and exposes no flag to disable it (P3-22)',
      });
      logger.warn(
        { nodeId: this.config.id },
        '[RaftAdapter] preVote: false is not forwarded — raft-core pre-votes unconditionally, so this setting cannot take effect (P3-22)',
      );
    }

    try {
      // ── Step 1: Build NodeStorage ────────────────────────────
      let storage: NodeStorage;

      if (this.config.storage) {
        // Existing SqliteStorage instance passed directly
        storage = new SqliteNodeStorage(this.config.storage);
        this.sqliteStorage = this.config.storage;
        this._ownsStorage = false;
      } else if (this.config.storagePath) {
        const { SqliteStorage } = await import('../storage/SqliteStorage');
        const ss = new SqliteStorage({ file: this.config.storagePath, maxLogSize: 0 });
        ss.open();
        this.sqliteStorage = ss;
        this._ownsStorage = true;
        storage = new SqliteNodeStorage(ss);
      } else if (this.config.useInMemoryStorage) {
        storage = new InMemoryNodeStorage();
      } else {
        throw new ClusterError(
          'RaftAdapter requires storagePath or a custom storage instance. Set useInMemoryStorage=true only for tests.',
          ClusterErrorCode.INTERNAL_ERROR,
        );
      }

      // Production mode requires durable storage
      if (this.config.environment === 'production' && !this.config.storagePath && !this.config.storage) {
        throw new ClusterError(
          'Production mode requires durable Raft log storage (storagePath or custom storage instance)',
          ClusterErrorCode.INTERNAL_ERROR,
        );
      }

      this.nodeStorage = storage;

      // ── Step 2: Build Transport ──────────────────────────────
      let raftTransport: Transport;

      if (this.config.transport) {
        // Custom transport already provided
        raftTransport = this.config.transport;
      } else if (sharedTransport) {
        // SharedTransport (e.g., NodeTransport singleton for single-process
        // multi-RaftGroup).  Use SharedBatchedTransport which implements
        // proper request/response matching via requestId and
        // SharedTransport.onMessage() dispatch.
        // sharedTransport can be a plain SharedTransport or { transport, shardId } tuple.
        let st: SharedTransport;
        let shardId: number;
        if ('transport' in (sharedTransport as any)) {
          const tuple = sharedTransport as { transport: SharedTransport; shardId: number };
          st = tuple.transport;
          shardId = tuple.shardId;
        } else {
          st = sharedTransport as SharedTransport;
          shardId = this.config.id;
        }
        const { SharedBatchedTransport } = await import('../transport/SharedBatchedTransport');
        raftTransport = new SharedBatchedTransport(st, shardId, String(this.config.id));
        // The links a shared transport owns are cut through it, not through this
        // adapter: the adapter built no socket of its own. Remember the provider
        // rather than its answer, because a transport that restarts is still the
        // same object while the filter inside it may have been replaced.
        this.sharedSeam =
          typeof st.partitionSeam === 'function'
            ? () => (st.partitionSeam as () => PartitionSeam | null).call(st)
            : null;
      } else if (tcpConfig) {
        // TCP + mTLS — BatchedRaftTransport wraps the single RaftTcpTransport instance.
        // The config is forwarded whole. It used to be copied field by field from a
        // second `RaftTcpTransportConfig` declared in this file, which had no
        // `compression` and no `tls.verify`: a caller who set either through
        // `init()` got a node that silently did not compress, and — worse — one
        // that silently ignored the certificate-identity policy it had asked for.
        raftTransport = new BatchedRaftTransport(tcpConfig);

        // Wait for connections before starting Raft to avoid heartbeat drops
        const batchedTransport = raftTransport as BatchedRaftTransport;
        await batchedTransport.underlying.start();
        await batchedTransport.underlying.waitForConnections();
        this.originalTcpTransport = batchedTransport.underlying;
      } else {
        if (this.config.useInMemoryTransport) {
          throw new ClusterError(
            'InMemoryTransport is not needed with @agentix-e/db-raft-core — use InMemoryNodeStorage for tests',
            ClusterErrorCode.INTERNAL_ERROR,
          );
        }
        throw new ClusterError(
          'RaftAdapter requires sharedTransport, tcpConfig, or transport. Set useInMemoryStorage=true only for tests.',
          ClusterErrorCode.INTERNAL_ERROR,
        );
      }

      this.rawTransport = raftTransport;

      // Start transport
      if (!raftTransport.isStarted()) {
        await raftTransport.start();
      }

      // ── Step 3: Build ShardStateMachine ──────────────────────
      const stateMachine = new ShardStateMachine({
        // The position of the entry being applied is exactly
        // `getLastApplied() + 1`: raft-core's apply loop is serialized by an
        // exclusive lock and advances `lastApplied` only after this callback
        // resolves, so nothing can move it in between. Deriving it from raft
        // (instead of counting locally) is what keeps an engine's index equal to
        // the *log* index — a local counter drifts by one for every CONFIG or
        // NOOP entry raft applies without telling the application, and the
        // engine's own strict ordering then rejects the first entry after a
        // restart. Both getters are in-memory field reads.
        applyHandler: async (data: string, index?: number, term?: number) => {
          const appliedIndex = index ?? (this.node ? this.node.getLastApplied() + 1 : 0);
          const appliedTerm = term ?? this.node?.getCurrentTerm() ?? 0;
          if (this.applyHandler) {
            // Rethrow: an unapplied command that raft-core marks as applied is
            // silent divergence. Fail-stopping the apply loop lets the node replay
            // the entry after a restart instead.
            try {
              await this.applyHandler(data, appliedIndex, appliedTerm);
            } catch (error) {
              // Plain assignment, not `??=`: raft-core turns this throw into
              // `ApplyEntryFailed`, ends its apply loop and sets `started = false`,
              // so this callback runs at most once per adapter. A "keep the first
              // one" guard would be a branch that cannot be taken — and the position
              // recorded here is by definition the one the loop stopped on.
              this._applyFailure = {
                index: appliedIndex,
                term: appliedTerm,
                message: getErrorMessage(error),
                at: Date.now(),
              };
              throw error;
            }
          }
          this._appliedIndex = appliedIndex;
        },
        // raft-core computes the snapshot boundary before asking for the bytes, so
        // the engine's state must be stamped with *its* index, not the engine's own
        // watermark: the difference is every non-command entry applied above the
        // last command, and a restore that lands short of the boundary makes the
        // next apply look like a gap.
        takeSnapshotCallback: async () => {
          const handler = this.applicationSnapshotHandlers.takeSnapshot;
          // No handler is a legitimate configuration: a group that holds no
          // application state (log and configuration only) has nothing to
          // capture, and raft still needs a boundary to truncate at.
          if (!handler) return Buffer.alloc(0);

          const data = await handler(this.node?.getLastApplied() ?? 0);
          if (!Buffer.isBuffer(data)) {
            throw new ClusterError(
              `takeSnapshot returned ${Object.prototype.toString.call(data)} instead of a Buffer. ` +
                'A non-Buffer is stored as nothing, and the follower then installs an empty snapshot ' +
                'while raft reports it as caught up.',
              ClusterErrorCode.INTERNAL_ERROR,
            );
          }
          if (data.length === 0) {
            // The dangerous case: a handler exists, so the application *does*
            // own state, yet it produced no bytes. Persisting that snapshot
            // truncates the log up to an index whose state nobody captured, and
            // every follower that installs it gets an empty application.
            throw new ClusterError(
              'takeSnapshot returned 0 bytes. An application that registers a snapshot handler owns ' +
                'state, so an empty snapshot would truncate the log for an index it does not describe.',
              ClusterErrorCode.INTERNAL_ERROR,
            );
          }
          return data;
        },
        installSnapshotCallback: async (data: Buffer) => {
          if (this.applicationSnapshotHandlers.installSnapshot) {
            await this.applicationSnapshotHandlers.installSnapshot(data);
          }
          // The snapshot moves raft's lastApplied without going through apply, so
          // the counter has to follow or the next entry would look like a replay.
          this._appliedIndex = this.node?.getLastApplied() ?? this._appliedIndex;
          // An installed snapshot replaces the one we were advertising.
          await this.refreshSnapshotMeta();
        },
      });

      // ── Step 4: Build RaftConfig for @agentix-e/db-raft-core ────
      const tickIntervalMs = this.config.tickIntervalMs || 100;
      const electionTimeoutMinMs = Math.max(100, this.config.electionTick * tickIntervalMs);
      const electionTimeoutMaxMs = Math.max(150, electionTimeoutMinMs + tickIntervalMs * 2);
      this.tickIntervalMs = tickIntervalMs;
      this.electionTimeoutMinMs = electionTimeoutMinMs;
      this.readLeaseMs = this.resolveReadLeaseMs();

      // Build peer list
      const nodeId = String(this.config.id);
      const address = tcpConfig
        ? `${tcpConfig.node.host}:${tcpConfig.node.port}`
        : this.config.address || `node-${this.config.id}:0`;

      // SharedTransport mode (no tcpConfig) may not have peers in config;
      // the transport layer handles peer routing, so use empty peer list.
      const peerIds = this.config.peers || [];
      const peers = peerIds
        .filter((p) => p !== this.config.id)
        .map((p) => ({
          id: String(p),
          address: tcpConfig
            ? `${tcpConfig.peers.find((pc) => pc.id === p)?.host || '127.0.0.1'}:${tcpConfig.peers.find((pc) => pc.id === p)?.port || 0}`
            : `node-${p}:0`,
        }));

      const coreConfig: CoreRaftConfig = {
        nodeId,
        address,
        peers,
        electionTimeoutMinMs,
        electionTimeoutMaxMs,
        heartbeatIntervalMs: Math.max(10, this.config.heartbeatTick * tickIntervalMs),
        // `snapshotInterval` was documented as "entries between snapshots" but never
        // reached raft-core, so an operator asking for a snapshot every 15 entries
        // silently got the library default and the log grew to match. It is forwarded
        // unconditionally now, with this package's own default when unset: leaving the
        // number to the library means a dependency bump can change how much log a
        // deployment replays after a restart, with nothing in this repository changing.
        // The default is raft-core's current 200, so no existing deployment moves — it
        // is now stated here, measured (`bench/snapshot-threshold-sweep.ts`) and tested.
        snapshotThreshold: this.config.snapshotInterval ?? DEFAULT_SNAPSHOT_INTERVAL,
      };

      // ── Step 5: Create RaftNode ──────────────────────────────
      //
      // The node is given the seam, not the transport, so that a transport installed
      // later is a change raft-core observes. The quorum observer goes *inside* the
      // seam and around the real transport: a wrapper installed later (a fault
      // injector, a partition) sits outside it and can therefore answer a message it
      // never delivered without that answer counting as contact.
      const nodeTransport = this.attachTransport(raftTransport, peerIds, electionTimeoutMaxMs);
      const raftNode = new RaftNode({
        config: coreConfig,
        storage,
        transport: nodeTransport,
        stateMachine,
        logger: {
          debug: (msg: string, ctx?: any) => logger.debug(ctx || {}, msg),
          info: (msg: string, ctx?: any) => logger.info(ctx || {}, msg),
          warn: (msg: string, ctx?: any) => logger.warn(ctx || {}, msg),
          error: (msg: string, ctx?: any) => logger.error(ctx || {}, msg),
        },
      });

      await raftNode.start();
      this.node = raftNode;
      // A restart may begin above index 1 (raft loads a snapshot during start), and
      // the entry counter must reflect that before the first apply arrives.
      this._appliedIndex = raftNode.getLastApplied();
      // A restarted node already owns a snapshot; read it before anyone asks.
      await this.refreshSnapshotMeta();
      // raft has just declared a position for this node. Whether the engine is
      // actually at that position is a different question, and the only one that
      // decides whether this node may serve.
      await this.verifyApplicationState();

      logger.info({ nodeId: this.config.id }, '[RaftAdapter] Initialized with @agentix-e/db-raft-core');
    } catch (err: unknown) {
      // Release whatever got built before the failure. Nothing else can: the
      // caller only sees a rejected promise and has no handle on the storage or
      // the listener that a half-finished init already opened.
      await this.releaseResources();
      // A diagnosis made by this adapter is already the precise one. Wrapping it
      // would prefix a dependency's name to a message that is not about the
      // dependency and rewrite FAILED_PRECONDITION to INTERNAL, which is the
      // difference between "your engine is behind your log" and "something broke".
      if (err instanceof ClusterError) throw err;
      throw new ClusterError(
        `Failed to initialize @agentix-e/db-raft-core: ${getErrorMessage(err)}`,
        ClusterErrorCode.INTERNAL_ERROR,
        { cause: err },
      );
    }
  }

  /**
   * Check that the application's state is where Raft says the node is.
   *
   * Raft reaches its starting position by two routes, and only one of them tells
   * the application:
   *
   * - it installs the persisted snapshot, calling `installSnapshot` — the engine
   *   is brought to `lastIncludedIndex` and both sides agree;
   * - it finds no snapshot and starts from an empty log — both sides are at 0.
   *
   * `applyCommittedEntries` has a third: when its `nextIndex` is at or below the
   * log's snapshot index it sets `lastApplied` to that index and continues without
   * calling the application. That branch exists for entries the snapshot already
   * covers *and the application therefore already has*. A node whose engine is
   * behind its log — a restored older backup, a durable engine the operator
   * swapped, an `installSnapshot` handler that quietly did nothing — lands in it
   * with a hole exactly as wide as the difference, and nothing in the log says so:
   * raft reports the snapshot index, the engine answers fewer keys, and the missing
   * writes are no longer in the log to be replayed.
   *
   * The adapter cannot see the engine, so it asks the application: an
   * `appliedIndex` provider states where the engine is. A provider that reports a
   * position behind `lastApplied` is refused outright — starting would serve reads
   * out of a hole, and the two honest recoveries (resync this node from a leader,
   * or restore the engine from a snapshot at or above the boundary) are decisions
   * the operator has to make, not something to do behind their back. Without a
   * provider the check degrades to the one case that is decidable from the
   * handlers alone: a snapshot exists, the application owns state, and no
   * `installSnapshot` was registered to receive it.
   */
  private async verifyApplicationState(): Promise<void> {
    const node = this.node;
    if (!node) return;
    const raftApplied = node.getLastApplied();
    const snapshotIndex = this._snapshotMeta?.lastIncludedIndex ?? 0;
    const { takeSnapshot, installSnapshot } = this.applicationSnapshotHandlers;
    const ownsState = Boolean(takeSnapshot);

    const applicationApplied = await this.readApplicationApplied();
    if (applicationApplied !== null) {
      if (applicationApplied < raftApplied) {
        throw new ClusterError(
          `application state is behind the Raft position: this node's log is applied to index ${raftApplied} ` +
            `(snapshot ${snapshotIndex === 0 ? 'none' : snapshotIndex}) but the application reports ${applicationApplied}. ` +
            `The ${raftApplied - applicationApplied} entries in between are not in the application: either they were ` +
            'applied without reaching it, or the snapshot was loaded from a payload that stops short of the index its ' +
            'metadata names — the two rows used to be written as separate commits, so a crash between them tears the ' +
            'snapshot. Either way they are no longer in the log, so serving this node would answer reads with a hole ' +
            'in them. Restore the application from a snapshot at or above index ' +
            `${snapshotIndex} or resync this node from a leader.`,
          ClusterErrorCode.FAILED_PRECONDITION,
        );
      }
      return;
    }

    if (ownsState && snapshotIndex > 0 && !installSnapshot) {
      // No provider, so the engine's position is unknown; this configuration is the
      // one that is knowably wrong. A group that owns no state is not affected:
      // its snapshots are empty by design, and there is nothing to restore.
      throw new ClusterError(
        `this node's Raft storage holds a snapshot at index ${snapshotIndex}, it registers takeSnapshot ` +
          '(so the application owns state), and it registers no installSnapshot to receive that state. ' +
          'raft-core restores the snapshot during start() by calling installSnapshot, so with no handler the ' +
          `application is never told about indices up to ${snapshotIndex} while the node reports them as applied. ` +
          'Register installSnapshot (EngineBackedReplica exposes restore), register an appliedIndex provider ' +
          "so the position can be checked instead, or delete this node's Raft storage so it resyncs from a leader.",
        ClusterErrorCode.FAILED_PRECONDITION,
      );
    }
  }

  /**
   * The application's published position, or `null` when it publishes none.
   *
   * A provider that answers with something that is not a non-negative integer is
   * a broken wiring, not a position: treating it as 0 would report a node at
   * index 0 as caught up with a log at index 500, which is the silent failure this
   * check exists to prevent.
   */
  private async readApplicationApplied(): Promise<number | null> {
    const provider = this.applicationSnapshotHandlers.appliedIndex;
    if (!provider) return null;
    const value = await provider();
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new ClusterError(
        `the appliedIndex provider returned ${String(value)}; it must return the non-negative log index ` +
          "the application's state reflects",
        ClusterErrorCode.INVALID_ARGUMENT,
      );
    }
    return value;
  }

  // The shared-transport bridge is `SharedBatchedTransport`, built in `init()`.
  // It replaced an earlier bridge that wrapped messages one at a time.

  /**
   * Register the application-state snapshot hooks.
   *
   * Must be called before {@link RaftAdapter.init}: raft-core loads the persisted
   * snapshot during `start()` and hands it to the application state machine, so a
   * handler registered afterwards would miss the restore.
   *
   * @param handlers Serializer and restorer for the engine's applied state.
   */
  setApplicationSnapshotHandlers(handlers: {
    /**
     * Serialize the engine's applied state.
     *
     * @param boundaryIndex The Raft log index the snapshot will cover. The
     *        envelope must record *this* index: the engine's own watermark can be
     *        lower, because raft-core applies CONFIG and NOOP entries without
     *        calling the application, and a state stamped below the boundary would
     *        make the first post-restore apply look like a gap.
     */
    takeSnapshot?: (boundaryIndex: number) => Buffer | Promise<Buffer>;
    installSnapshot?: (data: Buffer) => void | Promise<void>;
    /**
     * Report the log index the application's own state reflects.
     *
     * Optional, and the only way this adapter can check the claim it is asked to
     * believe. Raft reaches its starting position by installing the persisted
     * snapshot *through this handler table*; when that does not happen — a durable
     * engine the operator restored from an older backup, an `installSnapshot` that
     * quietly does nothing — the node reports the snapshot index while the engine
     * is behind it, and the difference is already compacted out of the log. A
     * provider that disagrees with Raft's position makes `init()` refuse to start
     * the node instead of letting it answer reads out of the hole.
     *
     * Return the same number a snapshot envelope records: the index of the last
     * entry the engine applied. `EngineBackedReplica.lastAppliedIndex()` is that
     * number.
     */
    appliedIndex?: () => number | Promise<number>;
  }): void {
    this.applicationSnapshotHandlers = handlers;
  }

  /**
   * Propose an entry through Raft consensus.
   * Resolves with { index, term } after the entry is committed and applied.
   */
  async propose(data: string): Promise<{ index: string; term: string }> {
    // Bursts must be funnelled through the same bounded pipeline as
    // proposeAndWait: @agentix-e/db-raft-core commits through a single pipeline,
    // so firing N concurrent submitCommand calls makes most of them fail
    // (observed: 7 of 100 committed) instead of simply queueing.
    return this._submit(data);
  }

  /**
   * Submit through the concurrency limiter; queues while the pipeline is full.
   */
  private async _submit(data: string): Promise<{ index: string; term: string }> {
    // A leader that has lost its quorum is still raft's leader, so the library would
    // accept the entry, append it, and wait for a commit that cannot arrive: measured
    // at 5 028 ms before the refusal. Refusing here is the same answer, delivered
    // while the caller still cares, and it names the reason instead of a timeout.
    if (!this._forceLeader && this.node?.isLeader()) {
      // Follow the configuration before judging quorum: this node may have learned
      // about a promotion only by applying the entry, and a majority computed over
      // the previous voter set is smaller than the real one — a quorum this leader
      // does not have would be reported as one it does.
      if (this.watchdog) await this.refreshMembership();
      if (!this.hasQuorum()) {
        const health = this.getQuorumHealth();
        const heard = health ? health.size - health.unheardPeers.length : 0;
        throw new ClusterError(
          `write refused: this node is raft's leader but has lost its quorum — heard from ` +
            `${heard} of ${health?.size ?? 0} members within ${health?.windowMs ?? 0}ms, ` +
            `${health?.majority ?? 0} needed (silent: ${health?.unheardPeers.join(',') || 'none'})`,
          ClusterErrorCode.QUORUM_FAILED,
        );
      }
    }
    if (this._inFlight >= RaftAdapter.CONCURRENCY_MAX) {
      return new Promise<{ index: string; term: string }>((resolve, reject) => {
        this._proposeQueue.push({ data, resolve, reject });
      });
    }
    return this._doPropose(data);
  }

  /**
   * Propose an entry and resolve once it is committed and applied.
   *
   * Returns the position the entry committed at. It used to return `void`, so
   * the only caller that needed the position (`RaftGroup.proposeAndWait`, which
   * has to stamp it into the outbox record for point-in-time recovery) appended
   * `raftIndex: 0` instead and asked a second question afterwards.
   */
  async proposeAndWait(data: string): Promise<{ index: string; term: string }> {
    return this._submit(data);
  }

  /**
   * Internal propose executor. Runs the actual Raft submitCommand, then
   * services the next queued proposal before returning.
   */
  private async _doPropose(data: string): Promise<{ index: string; term: string }> {
    if (!this.node) {
      throw new ClusterError('Raft node not initialized', ClusterErrorCode.INTERNAL_ERROR);
    }

    // ── Force leader bypass ──
    if (this._forceLeader) {
      try {
        if (this.applyHandler) {
          await this.applyHandler(data, this._appliedIndex + 1, this.node.getCurrentTerm());
          this._appliedIndex += 1;
        }
        return { index: '0', term: '0' };
      } catch (applyErr: unknown) {
        throw new ClusterError(
          `Force-leader apply failed: ${getErrorMessage(applyErr)}`,
          ClusterErrorCode.INTERNAL_ERROR,
        );
      }
    }

    this._inFlight++;
    try {
      const result = await this.node.submitCommand({
        type: 'command',
        payload: data,
      });

      if (!result.success && !result.leaderId) {
        throw new ClusterError(
          `Raft propose failed: ${result.error || 'unknown error'}`,
          ClusterErrorCode.INTERNAL_ERROR,
        );
      }

      if (!result.success && result.leaderId) {
        throw new ClusterError(
          `Not the Raft leader for this shard (leader=${result.leaderId})`,
          ClusterErrorCode.NOT_LEADER,
        );
      }

      return { index: String(result.index ?? 0), term: String(this.node.getCurrentTerm()) };
    } catch (err: unknown) {
      if (err instanceof ClusterError) throw err;
      throw new ClusterError(`Raft propose failed: ${getErrorMessage(err)}`, ClusterErrorCode.INTERNAL_ERROR);
    } finally {
      this._inFlight--;
      // Service the next queued proposal — must be in finally so that
      // thrown errors don't starve the queue.
      this._serviceQueue();
    }
  }

  /**
   * Pop the next queued proposal and execute it.
   * Uses CONCURRENCY_MAX to limit in-flight proposals, preventing
   * burst-induced mass timeouts against the single-pipeline Raft core.
   */
  private _serviceQueue(): void {
    while (this._inFlight < RaftAdapter.CONCURRENCY_MAX) {
      const next = this._proposeQueue.shift();
      if (!next) break;
      this._doPropose(next.data).then(next.resolve).catch(next.reject);
    }
  }

  /**
   * Transfer leadership to a target node.
   *
   * Must be called on the leader. Stops heartbeat so the target node detects
   * leader loss and triggers an election. Waits up to 10 seconds for the
   * target to become the new leader.
   *
   * @param targetNodeId - The node ID to transfer leadership to
   * @throws Error if not leader or transfer times out
   */
  async transferLeadership(targetNodeId: string): Promise<void> {
    if (!this.node) throw new Error('RaftAdapter not initialized');
    if (!(await this.isLeader())) {
      throw new Error('Only the leader can transfer leadership');
    }

    // Step 1: Submit NOOP to ensure all prior entries are committed
    const result = await this.node.submitCommand({
      type: 'command',
      payload: JSON.stringify({
        __noop: true,
        reason: 'leader-transfer',
        ts: Date.now(),
      }),
    });
    if (!result.success) {
      throw new Error(`Failed to commit NOOP entry: ${result.error || 'unknown'}`);
    }

    // Step 2: Stop heartbeat so target detects leader loss
    await this.stopHeartbeat();

    // Step 3: Wait for new leader
    const startTime = Date.now();
    const timeoutMs = 10_000;
    const pollIntervalMs = 200;
    const maxAttempts = timeoutMs / pollIntervalMs;

    const selfNodeId = Number(this.node.getNodeId());

    for (let i = 0; i < maxAttempts; i++) {
      const leader = await this.getLeader();
      if (leader !== null && leader !== selfNodeId) {
        // Wait briefly for the new leader to be ready
        await new Promise((r) => setTimeout(r, 500));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new Error(
      `Leadership transfer timed out: target ${targetNodeId} did not become leader within ${timeoutMs}ms`,
    );
  }

  /**
   * Stop the heartbeat timer on the current leader.
   *
   * This causes the other nodes to detect leader loss via election timeout,
   * triggering a new election cycle. Only callable on the leader node.
   *
   * Accessible via RaftAdapter to avoid exposing the internal RaftNode as any.
   */
  async stopHeartbeat(): Promise<void> {
    if (!this.node) throw new Error('RaftAdapter not initialized');

    const stateMachine = (this.node as any).stateMachine;
    if (!stateMachine || typeof stateMachine.timerManager?.stopHeartbeatTimer !== 'function') {
      throw new Error('Cannot stop heartbeat: timerManager not accessible');
    }

    const timerManager = stateMachine.timerManager;
    timerManager.stopHeartbeatTimer();

    // Double-stop to cover any edge cases
    if (typeof timerManager.stopHeartbeatTimer === 'function') {
      timerManager.stopHeartbeatTimer();
    }
  }

  /**
   * The transport raft-core is talking through, or null before init.
   *
   * Assigning to it re-points the seam. Anything installed here is expected to wrap
   * the transport it replaces (a fault injector, a partition), and the assignment is
   * refused when nothing is installed yet: a transport set before a node exists has
   * nowhere to go, and silently keeping it would describe a node that never uses it.
   */
  get transport(): Transport | null {
    return this.transportProxy?.underlying ?? null;
  }

  set transport(next: Transport | null) {
    if (!this.transportProxy) {
      if (next === null) return; // shutdown from a state that never installed one
      throw new ClusterError(
        'RaftAdapter: transport cannot be installed before init(); pass it through init(tcpConfig) instead',
        ClusterErrorCode.INVALID_ARGUMENT,
      );
    }
    this.transportProxy.swap(this.wrapForObservation(next));
  }

  /** The transport in use, or null. Named accessor for callers that prefer methods. */
  getTransport(): Transport | null {
    return this.transport;
  }

  /**
   * Install a different transport underneath the running node.
   *
   * This exists because raft-core captures the transport object it is constructed
   * with: replacing a field is invisible to the library, so fault injection and
   * transport upgrades have to go through the one object it holds. `next` is expected
   * to wrap the current transport (`new Wrapper(adapter.getTransport())`); a transport
   * that does not is accepted, but the observer is re-installed outside it, and an
   * outer wrapper that answers without delivering stops being evidence of contact.
   */
  setTransport(next: Transport | null): void {
    this.transport = next;
  }

  /**
   * Who this node has heard from lately, and whether that is a majority.
   *
   * Null when quorum accounting is off (`checkQuorum: false`), and null until the
   * node knows who its voters are. That window is short and real: a shared-transport
   * group declares no peers, so its watchdog exists only after the first committed
   * configuration has been read, which happens on the first `isLeader()` call and
   * inside every membership change.
   */
  getQuorumHealth(): QuorumHealth | null {
    const watchdog = this.watchdog;
    if (!watchdog) return null;
    return {
      size: watchdog.size,
      majority: watchdog.majority,
      windowMs: watchdog.window,
      hasQuorum: watchdog.hasQuorum(),
      unheardPeers: watchdog.unheardPeers(),
    };
  }

  /** Settings that were accepted but cannot take effect, with the reason. */
  getIgnoredSettings(): Array<{ setting: string; reason: string }> {
    return this.ignoredSettings.map((entry) => ({ ...entry }));
  }

  /** Whether quorum accounting was asked for. Off means "answer from the role only". */
  private get accounting(): boolean {
    return this.config.checkQuorum !== false;
  }

  /** Whether this node currently hears from a majority. True when not accounted for. */
  private hasQuorum(): boolean {
    return this.watchdog?.hasQuorum() ?? true;
  }

  /**
   * Check if this node is the Raft leader, **and** whether it can still serve.
   *
   * raft-core 0.2.1 has no check-quorum: an isolated leader reports `isLeader() ===
   * true` indefinitely (measured: still true at 16 s with the commit index frozen).
   * A caller routing by this method would keep sending work to a node that cannot
   * commit it, and learn that one request timeout later. So leadership is answered
   * from the role *and* from contact with a majority.
   */
  async isLeader(): Promise<boolean> {
    if (this._forceLeader) return true;
    if (!this.node) return false;
    try {
      // Awaited rather than tested: raft-core answers with a boolean, but anything
      // wrapping it may answer with a promise, and a promise is always truthy -- the
      // difference between "not the leader" and "asked the wrong question".
      if (!(await this.node.isLeader())) return false;
      // The member set decides what a majority is, and it changes while a leader
      // serves. Refreshing here is what keeps this answer about the cluster that
      // exists rather than the one that existed at `init()` — and for a node whose
      // peers were never declared, it is the first moment a member set exists at
      // all, which is why it runs whenever accounting is on rather than only when a
      // watchdog was already built.
      if (this.accounting) await this.refreshMembership();
      return this.hasQuorum();
    } catch {
      return false;
    }
  }

  /**
   * Whether this node may answer a read from its own state, and the index it must have
   * applied to do so.
   *
   * Five ways to answer "not proven", and each is a state this node cannot argue from
   * rather than a state it has to guess about: no lease configured (the default), an
   * operator-forced leadership (no election to argue from), no member set (nothing can be
   * counted), not the leader, and a majority that has not answered inside the lease. The
   * role is checked at the library, not through {@link isLeader}, because that method's
   * quorum test uses the *contact* window — the longest election timeout, and therefore
   * not a lease (see {@link RaftConfig.readLeaseMs}).
   *
   * The index returned is the commit index: a caller that has applied it is reading state
   * at least as new as anything a client had been told was committed. Answering rather
   * than throwing is deliberate — the caller's fallback (order the read through the log)
   * is correct in every one of these states, and an exception would make the fast path's
   * absence look like a fault.
   */
  async readBarrier(): Promise<ReadProof> {
    // A lease is the only thing that makes a local answer an argument, so its absence is
    // answered first: everything below this line is a question about evidence this node
    // was never asked to collect.
    if (this.readLeaseMs <= 0) return unproven('no-lease');
    // A forced leader has no evidence of anything: it acts as the leader because an
    // operator said so, and its commit index is what that operator chose to accept.
    if (this._forceLeader) return unproven('forced-leader');
    const watchdog = this.watchdog;
    // No watchdog is not "no peers": it is "this node does not know who the voters are",
    // which is the one state in which a majority cannot be counted at all.
    if (!this.node || !watchdog) return unproven('no-members');
    if (!(await this.node.isLeader())) return unproven('not-leader');
    if (!watchdog.quorumWithin(this.readLeaseMs)) return unproven('no-quorum');
    return { proven: true, index: await this.getCommitIndex() };
  }

  /**
   * The lease this node may use, given what it was asked for and what its followers can
   * be relied on to do. See {@link RaftConfig.readLeaseMs} for why the ceiling exists.
   */
  private resolveReadLeaseMs(): number {
    const configured = this.config.readLeaseMs;
    if (configured === undefined) return 0;
    if (configured <= 0) return 0;
    // A lease is argued from the record of who answered. With accounting off there is no
    // record to argue from, so the number would be accepted and then never honoured — a
    // configuration that reads as "fast reads" and behaves as "no reads". Refusing it here
    // is the same treatment the ceiling gets, and for the same reason: a setting the node
    // cannot keep is reported rather than silently dropped at every read.
    if (!this.accounting) {
      this.ignoredSettings.push({
        setting: 'readLeaseMs',
        reason: 'quorum accounting is off (checkQuorum: false), so no majority contact is recorded to lease from',
      });
      return 0;
    }
    // The shortest election timeout, less one tick for the round trip between a follower
    // resetting its timer and this node seeing the answer.
    const ceiling = this.electionTimeoutMinMs - this.tickIntervalMs;
    if (ceiling <= 0) {
      this.ignoredSettings.push({
        setting: 'readLeaseMs',
        reason: `no lease fits inside the shortest election timeout (${this.electionTimeoutMinMs}ms) minus one tick (${this.tickIntervalMs}ms)`,
      });
      return 0;
    }
    if (configured > ceiling) {
      this.ignoredSettings.push({
        setting: 'readLeaseMs',
        reason: `clamped to ${ceiling}ms: a lease must expire before the shortest election timeout (${this.electionTimeoutMinMs}ms) does`,
      });
      logger.warn(
        { nodeId: this.config.id, requested: configured, applied: ceiling },
        '[RaftAdapter] readLeaseMs clamped — a lease longer than the shortest election timeout cannot be honoured',
      );
      return ceiling;
    }
    return configured;
  }

  /**
   * Install the seam around `transport` and, when quorum accounting is on, the
   * observer inside it. Returns the object raft-core must be constructed with.
   *
   * The observer is installed even when the member set is empty, because the
   * member set is not a constructor argument that has to be right — it is a fact
   * the node learns. A group on a shared transport declares no peers, so the only
   * true voter set is the one raft commits, and a watchdog built at `init()` from
   * an empty list used to mean "no accounting at all" for that mode: the routing
   * hazard P3-20 closed for a TCP cluster stayed open for the single-process
   * multi-group cluster. The observer costs one wrapper and makes the later
   * {@link adoptMembership} able to see traffic that arrived before it.
   */
  private attachTransport(transport: Transport, peerIds: readonly number[], windowMs: number): Transport {
    if (!this.accounting) {
      // Accounting off is a statement, not a gap: `getQuorumHealth()` answers null
      // and `isLeader()` reports the library's role untouched.
      this.transportProxy = new SwappableTransport(transport);
      this.transportProxy.setInboundObserver((message) => this.observeRaftMessage(message));
      return this.transportProxy;
    }

    this.quorumWindowMs = windowMs;
    const declared = [...new Set([...peerIds, ...(this.config.quorumMembers ?? [])])].filter(
      (peer) => peer !== this.config.id,
    );
    // A declared set is used immediately: an operator who passes `quorumMembers`
    // is answering the question the committed configuration would answer one
    // election later, and a leader that cannot count for its first term is a
    // leader whose `isLeader()` lies for its first term.
    if (declared.length > 0) {
      this.watchdog = new QuorumWatchdog({ selfId: this.config.id, peers: declared, windowMs });
    }
    this.observer = new ObservedTransport(transport, (peer) => this.watchdog?.observe(peer));
    this.transportProxy = new SwappableTransport(this.observer);
    this.transportProxy.setInboundObserver((message) => this.observeRaftMessage(message));
    return this.transportProxy;
  }

  /**
   * Point quorum accounting at the voters raft actually committed.
   *
   * This is the only way a watchdog comes into existence after `init()`, and it is
   * what makes the member set a fact rather than a promise: a shared-transport
   * group declares no peers, and the configuration it commits — written by the
   * leader that admitted it, read from this node's storage — is the same list every
   * other node in that group votes with. Counting anything else would let a node
   * compute a majority raft cannot commit with, which is the false positive
   * direction and the reason `setMembers` exists at all.
   */
  private adoptMembership(voters: readonly number[]): void {
    if (this.watchdog) {
      this.watchdog.setMembers(voters);
      return;
    }
    // A watchdog with no observations yet: every peer is silent until it answers,
    // so a fresh node reports no quorum until it has actually heard from one. The
    // alternative — assuming contact because a configuration mentions a peer — is
    // the assumption this class exists to refuse.
    //
    // `voters` is never empty: the only caller reads a committed configuration, and
    // a row with no voters is treated there as corrupt rather than as a cluster of
    // nobody — a watchdog with no peers would be a watchdog of one, which claims a
    // quorum for every isolated node.
    this.watchdog = new QuorumWatchdog({
      selfId: this.config.id,
      peers: voters,
      windowMs: this.quorumWindowMs,
    });
  }

  /**
   * Keep exactly one observer in the chain: reuse the one inside `next` when it is
   * there, otherwise install a new one outside it.
   */
  private wrapForObservation(next: Transport | null): Transport | null {
    if (next === null || !this.observer) return next;
    for (let cursor: Transport | null = next; cursor; cursor = underlyingOf(cursor)) {
      if (cursor === this.observer) return next;
    }
    this.observer = new ObservedTransport(next, (peer) => this.watchdog?.observe(peer));
    return this.observer;
  }

  /**
   * Force this node to act as the leader, bypassing Raft election.
   * Used by HA failover coordinator when a 2-node cluster loses one node.
   */
  setForceLeader(enabled: boolean): void {
    this._forceLeader = enabled;
    logger.warn({ nodeId: this.config.id, enabled }, `[RaftAdapter] Force leader ${enabled ? 'ENABLED' : 'DISABLED'}`);
  }

  /**
   * Get the current Raft term.
   */
  async getTerm(): Promise<number> {
    if (!this.node) return 0;
    try {
      return this.node.getCurrentTerm();
    } catch {
      return 0;
    }
  }

  /**
   * Get the current Raft leader node ID.
   */
  async getLeader(): Promise<number | null> {
    if (this._forceLeader) return this.config.id;
    if (!this.node) return null;
    try {
      const leaderId = this.node.getLeaderId();
      if (leaderId === null) return null;
      const id = Number(leaderId);
      // A leader that can no longer hear a majority does not know who leads: it may
      // have been replaced by a term it has not seen yet. Naming itself would be the
      // claim this whole mechanism exists to stop making.
      if (id === this.config.id && !this.hasQuorum()) return null;
      return id;
    } catch {
      return null;
    }
  }

  /**
   * Get replication progress summary.
   */
  async getProgress(): Promise<Record<string, number>> {
    if (!this.node) return {};
    try {
      return {
        commit: this.node.getCommittedIndex(),
        applied: this.node.getLastApplied(),
        lastLog: this.node.getLastLogIndex(),
      };
    } catch {
      return {};
    }
  }

  /**
   * How many entries the Raft log still holds, i.e. how much a restart must replay.
   *
   * This is the authoritative measure of bounded log growth: a healthy node
   * compacts its log on snapshot, so the retained count stays near the snapshot
   * threshold instead of growing with the total number of committed entries. It
   * intentionally differs from physical file size, which is sensitive to SQLite
   * WAL freelist layout and does not shrink on DELETE-based compaction.
   *
   * Counted from the log itself (`firstIndex .. lastIndex` inclusive), not from
   * `lastLog - applied`: those two are equal only while a node is idle, because the
   * apply loop keeps `applied` one step behind the head. The previous formula
   * therefore reported `0` or `1` for a node whose log held six hundred entries, and
   * every "the log stays bounded" assertion built on it passed without measuring.
   */
  async getRetainedLogLength(): Promise<number> {
    const bounds = await this.getLogBounds();
    return bounds ? bounds.lastIndex - bounds.firstIndex + 1 : 0;
  }

  /**
   * The window of the replicated log this node can still serve.
   *
   * `null` means "nothing to serve" — no node, no log manager, a manager that has
   * not finished initialising, or a log with no retained entry. A caller therefore
   * cannot confuse an empty log with a range that was compacted away; when the
   * answer is non-null, `firstIndex` is the floor the caller must respect and
   * `lastTerm` is the term of the entry at `lastIndex`.
   */
  async getLogBounds(): Promise<{ firstIndex: number; lastIndex: number; lastTerm: number } | null> {
    const reader = this.raftLogReader();
    if (!reader) return null;
    try {
      const lastIndex = reader.getLastIndex();
      // An empty log reports last=0 (and a fully compacted one keeps first above it).
      if (!(lastIndex > 0)) return null;
      const firstIndex = reader.getFirstIndex();
      if (lastIndex < firstIndex) return null;
      const lastTerm = typeof reader.getLastTerm === 'function' ? reader.getLastTerm() : 0;
      return { firstIndex, lastIndex, lastTerm };
    } catch {
      // A log manager that has not initialised (or whose storage closed) throws
      // rather than answering; "no window" is the honest translation.
      return null;
    }
  }

  /**
   * Read a contiguous slice of the replicated log as applyable entries.
   *
   * A learner asks for entries from `fromIndex` onward, and the floor is not the
   * caller's to choose: compaction moves it, so a `fromIndex` below the retained
   * window is clamped up rather than rejected. The ceiling is the head of the log.
   * `limit` bounds one pull — a learner that needs more asks again from the index
   * after the last entry it received.
   *
   * Every entry is returned in the shape `IShardReplica.apply()` takes, including
   * the `msgId` idempotency key when the payload carries one, so a learner can
   * replay the slice without re-deriving any of it.
   *
   * Failures return an empty slice instead of throwing: the caller is a peer on
   * the other side of a socket, and a compaction that lands between the bounds
   * read and the slice read must produce "ask again", not a broken connection.
   */
  async getLogEntries(fromIndex: number, limit: number = DEFAULT_LOG_SLICE): Promise<ApplyEntry[]> {
    const reader = this.raftLogReader();
    if (!reader || typeof reader.getEntries !== 'function') return [];

    const bounds = await this.getLogBounds();
    if (!bounds) return [];

    const span = Math.max(1, Math.trunc(limit) || 1);
    const floor = Math.max(Math.trunc(fromIndex) || 0, bounds.firstIndex);
    if (floor > bounds.lastIndex) return [];

    const ceiling = Math.min(bounds.lastIndex, floor + span - 1);
    try {
      const entries = await reader.getEntries(floor, ceiling);
      return entries.map(toApplyEntry);
    } catch {
      return [];
    }
  }

  /**
   * raft-core's log manager for this node, or null when there is none to read.
   *
   * Only the two bounds methods are required here; `getLogEntries` checks for the
   * slice method itself, because a reader that can say "how much is retained" but
   * cannot hand back entries is still useful to `getRetainedLogLength`.
   */
  private raftLogReader(): RaftLogReader | null {
    const reader = (this.node as unknown as { logManager?: RaftLogReader } | null)?.logManager;
    if (!reader) return null;
    if (typeof reader.getFirstIndex !== 'function' || typeof reader.getLastIndex !== 'function') {
      return null;
    }
    return reader;
  }

  /**
   * Get the last applied index.
   */
  async getAppliedIndex(): Promise<number> {
    if (!this.node) return 0;
    try {
      return this.node.getLastApplied();
    } catch {
      return 0;
    }
  }

  /**
   * Get the current commit index.
   */
  async getCommitIndex(): Promise<number> {
    if (!this.node) return 0;
    try {
      return this.node.getCommittedIndex();
    } catch {
      return 0;
    }
  }

  /**
   * Get full Raft status.
   *
   * Also refreshes the cached snapshot view: this is the call monitoring makes,
   * and a status that reports a snapshot index the node no longer holds (or omits
   * one raft-core took on its own threshold) is worse than no field at all.
   */
  /**
   * The first entry this node refused to apply, or `null` if it has applied all of
   * them.
   *
   * A non-null answer means the node is fail-stopped: raft-core ended its apply
   * loop and refuses every later write with `Node is not started`. The record says
   * which index stopped it and what the engine said, which is the difference between
   * an operator reading a log and an operator reading a symptom.
   */
  getApplyFailure(): ApplyFailure | null {
    return this._applyFailure;
  }

  async getStatus(): Promise<any> {
    if (!this.node) return null;
    try {
      const snapshot = await this.refreshSnapshotMeta();
      // A provider that answers with something other than a position must not take
      // the whole status down with it: a status that disappears because one field
      // could not be read is worse than a field that says "not published".
      let applicationApplied: number | null = null;
      try {
        applicationApplied = await this.readApplicationApplied();
      } catch {
        applicationApplied = null;
      }
      return {
        role: this.node.getState(),
        term: this.node.getCurrentTerm(),
        commitIndex: this.node.getCommittedIndex(),
        lastApplied: this.node.getLastApplied(),
        lastLogIndex: this.node.getLastLogIndex(),
        leader: this.node.getLeaderId(),
        // Where the application says its state is, and how far that is from the
        // position raft declares. Both are `null` when no `appliedIndex` provider
        // is registered: "not published" is not "zero", and reporting 0 for an
        // unknown position would look exactly like the defect this field exists to
        // expose. A non-zero gap means the node is answering from a position it
        // never applied — `init()` refuses to start in that state, so a live gap
        // is a provider that drifts during the run, which is also worth seeing.
        applicationApplied,
        appliedGap: applicationApplied === null ? null : this.node.getLastApplied() - applicationApplied,
        // Non-null only after the apply loop has stopped on a refused entry. A
        // status reader that sees `lastApplied < commitIndex` alongside this knows
        // whether the node is merely behind or permanently stuck, which the two
        // numbers alone cannot distinguish.
        applyFailure: this._applyFailure,
        snapshot: snapshot
          ? { lastIncludedIndex: snapshot.lastIncludedIndex, lastIncludedTerm: snapshot.lastIncludedTerm }
          : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * Trigger an election campaign.
   * @agentix-e/db-raft-core handles elections automatically; this is a no-op.
   */
  async campaign(): Promise<void> {
    // @agentix-e/db-raft-core handles elections automatically via timer.
    // No manual campaign needed.
  }

  /**
   * Step a Raft protocol message from a peer (public API).
   * @agentix-e/db-raft-core handles routing via Transport; no manual step needed.
   */
  step(msg: any): void {
    // @agentix-e/db-raft-core's Transport.onMessage handler automatically
    // routes incoming messages. No manual step() needed.
  }

  /**
   * Stop the node: Raft first, then the transport, then storage.
   *
   * Returns a promise, and the ordering is why it has to. Every step was
   * fire-and-forget, so `stop()` returned while raft-core was still flushing the
   * log, the listening socket was still bound, and the SQLite handle was being
   * closed under a running node. A node that is stopped and immediately started
   * again — the normal shape of a restart, and what `TestCluster.restartNode`
   * does — then races its own previous incarnation for the port, and the loser
   * comes up unable to receive anything. Awaiting is source-compatible: a caller
   * that ignores the promise behaves exactly as before.
   *
   * Storage passed in through `config.storage` is *not* closed: this adapter did
   * not create it, and a caller may hand the same storage to more than one
   * group. Closing it here would pull the database out from under its owner,
   * while a storage this adapter opened from `storagePath` must be closed or the
   * process leaks a native handle it can never reach again.
   */
  async stop(): Promise<void> {
    await this.releaseResources();
  }

  /**
   * Tear down everything `init` built, in reverse order of construction.
   *
   * Shared by `stop()` and by `init`'s own failure path. An `init` that threw
   * halfway used to leave the storage handle, the TLS listener and the timers
   * running with no reference held by any caller: nothing in the public API
   * suggested a cleanup was owed, so the correct usage leaked. Releasing on the
   * way out makes a failed `init` a no-op instead of a trap.
   */
  private async releaseResources(): Promise<void> {
    const node = this.node;
    this.node = null;
    if (node) {
      try {
        await node.stop();
      } catch (err: unknown) {
        logger.warn({ err }, '[RaftAdapter] Error stopping RaftNode');
      }
    }

    const transport = this.transport;
    this.transport = null;
    if (transport) {
      try {
        await transport.stop();
      } catch (err) {
        console.warn('[RaftAdapter] Transport stop failed:', err);
      }
    }

    // The seam and its evidence belong to the node that was just torn down. Keeping
    // them would let a restart inherit the previous incarnation's contacts and answer
    // `isLeader()` from a quorum that no longer exists.
    this.transportProxy = null;
    this.rawTransport = null;
    this.observer = null;
    this.watchdog?.reset();
    this.watchdog = null;

    const original = this.originalTcpTransport;
    this.originalTcpTransport = null;
    this.sharedSeam = null;
    // The batched wrapper owns the underlying transport; the reference is taken
    // before the field is cleared so this only runs when they are different
    // objects.
    if (original && (original as unknown) !== this.rawTransport) {
      try {
        await original.stop();
      } catch (err) {
        console.warn('[RaftAdapter] Original TCP transport stop failed:', err);
      }
    }

    const storage = this.sqliteStorage;
    const ownsStorage = this._ownsStorage;
    this.sqliteStorage = null;
    this._ownsStorage = false;
    if (storage && ownsStorage) {
      try {
        storage.close();
      } catch (err) {
        console.warn('[RaftAdapter] SQLite storage close failed:', err);
      }
    }
  }

  // ──────────────────────────────────────────
  //  Snapshot API
  // ──────────────────────────────────────────

  /**
   * The snapshot raft-core currently holds, or `null` when it holds none.
   *
   * Synchronous on purpose: it reads a cache refreshed at init, after every
   * snapshot this adapter requests and after every snapshot raft-core installs,
   * so callers on a hot path (learner catch-up, status reporting) do not have to
   * await a storage read.
   */
  getSnapshotMeta(): { lastIncludedIndex: number; lastIncludedTerm: number; observedAt: number } | null {
    return this._snapshotMeta;
  }

  /**
   * Re-read raft-core's snapshot metadata into the cache.
   *
   * The stored snapshot is the only authority: it is written by raft-core in the
   * same step that truncates the log, so its index is exactly the boundary below
   * which no log entry exists.
   */
  async refreshSnapshotMeta(): Promise<{
    lastIncludedIndex: number;
    lastIncludedTerm: number;
    observedAt: number;
  } | null> {
    try {
      const meta = await this.nodeStorage?.snapshot.readMetadata();
      this._snapshotMeta =
        meta && meta.lastIncludedIndex > 0
          ? {
              lastIncludedIndex: meta.lastIncludedIndex,
              lastIncludedTerm: meta.lastIncludedTerm ?? 0,
              observedAt: Date.now(),
            }
          : null;
    } catch (err: unknown) {
      logger.warn({ err }, '[RaftAdapter] Failed to read snapshot metadata');
      this._snapshotMeta = null;
    }
    return this._snapshotMeta;
  }

  /**
   * This node's own identity in the cluster it was configured for.
   *
   * The same number raft-core uses as a voter id: it appears in the committed
   * configuration, in a leader's `getPeerProgress()` and in every member list
   * this adapter returns, so a caller that has to match one against the other
   * needs it from here instead of from a config it would have to keep in sync.
   * `null` before `init()` — a node that has not started has no identity yet.
   */
  getNodeId(): number | null {
    const raw = this.node?.getNodeId();
    if (raw === undefined || raw === null) return null;
    const id = Number(raw);
    return Number.isFinite(id) ? id : null;
  }

  /**
   * Peers this node currently holds a live connection to.
   *
   * The counterpart of `getConnectedPeers()` on the transport, exposed at the
   * node level because "which peers can I actually reach" is the first question
   * about a cluster that is not converging, and reaching into the transport from
   * outside is not possible through the published surface.
   */
  getConnectedPeers(): number[] {
    type PeerReporter = { getConnectedPeers?: () => Array<number | { peerId: number }> };
    // `BatchedRaftTransport` is a request-response wrapper: it owns the framing but
    // not the sockets, so the live connection table belongs to the transport it wraps.
    // Asking only the outer object reports "no peers" on a perfectly healthy node,
    // which is exactly the wrong signal when diagnosing a restarted node that is not
    // catching up. The walk is a loop rather than a single hop because the chain now
    // has more than one layer — the seam, the quorum observer, any injector a test
    // installed — and the answer belongs to the layer that owns the sockets.
    for (let cursor: Transport | null = this.transport; cursor; cursor = underlyingOf(cursor)) {
      const reporter = cursor as unknown as PeerReporter;
      if (typeof reporter.getConnectedPeers !== 'function') continue;
      return reporter.getConnectedPeers().map((peer) => (typeof peer === 'number' ? peer : peer.peerId));
    }
    return [];
  }

  /**
   * What the transport has done per peer: sent, answered, timed out, failed.
   *
   * The leader's own `{next, match}` cannot distinguish a peer that answers "no"
   * from one that never answers — both leave the pair where it was. These counters
   * can, and they are the difference between a bug in the protocol and a bug in the
   * link. Walks the wrapper chain for the same reason {@link getConnectedPeers}
   * does: the object that owns the sockets is the innermost one.
   */
  getTransportStats(): Record<string, { sent: number; answered: number; timedOut: number; failed: number }> {
    for (let cursor: Transport | null = this.transport; cursor; cursor = underlyingOf(cursor)) {
      const reporter = cursor as unknown as {
        getStats?: () => Record<string, { sent: number; answered: number; timedOut: number; failed: number }>;
      };
      if (typeof reporter.getStats !== 'function') continue;
      try {
        return reporter.getStats();
      } catch {
        return {};
      }
    }
    return {};
  }

  /**
   * How far each peer is replicated, as this node's leader state sees it.
   *
   * Returns an empty object on a follower (it holds no per-peer view) and on any
   * node whose raft-core internals do not expose one. `match` is the highest
   * index the peer is known to have, `next` the index the leader will send next;
   * when `next` stays pinned at or below the leader's snapshot index while `match`
   * does not move, the follower is stuck in snapshot transfer — which looks
   * exactly like a healthy-but-slow follower from the follower's own side.
   */
  async getPeerProgress(): Promise<Record<number, { next: number; match: number }>> {
    const leaderState = (
      this.node as unknown as {
        stateMachine?: {
          leaderState?: { snapshot?: () => Map<string, { nextIndex: number; matchIndex: number }> } | null;
        };
      } | null
    )?.stateMachine?.leaderState;
    if (!leaderState || typeof leaderState.snapshot !== 'function') return {};
    try {
      const out: Record<number, { next: number; match: number }> = {};
      for (const [peer, progress] of leaderState.snapshot()) {
        out[Number(peer)] = { next: progress.nextIndex, match: progress.matchIndex };
      }
      return out;
    } catch {
      return {};
    }
  }

  // ──────────────────────────────────────────
  //  Membership
  // ──────────────────────────────────────────

  /**
   * The cluster configuration this node believes is committed.
   *
   * Read from the store raft-core writes on commit, so it answers the same on a
   * leader, a follower and a node that has just restarted — and it answers
   * `bootstrap` rather than inventing a configuration when nothing has been
   * persisted yet.
   */
  async getMembership(): Promise<Membership> {
    const persisted = await this.readPersistedMembership();
    return persisted ?? this.bootstrapMembership();
  }

  /**
   * Re-read the configuration and point quorum accounting at its voters.
   *
   * Quorum is arithmetic over the *current* voter set, so a watchdog built at
   * `init()` describes a cluster that may no longer exist. The dangerous direction
   * is growth: after a learner is promoted, the real majority is larger than the
   * one the watchdog holds, and a leader that hears from the old majority would
   * claim a quorum raft cannot commit with — the exact false positive P3-20 closed.
   */
  async refreshMembership(): Promise<Membership> {
    const persisted = await this.readPersistedMembership();
    // Only a persisted configuration may replace the watchdog's member set. The
    // bootstrap fallback is what `init()` already used, and a storage that could not
    // be read says nothing about who votes — the last real answer is the better one.
    if (persisted && this.accounting) this.adoptMembership(persisted.voters);
    return persisted ?? this.bootstrapMembership();
  }

  /** The configuration the process was started with, used before anything is persisted. */
  private bootstrapMembership(): Membership {
    const voters = [...new Set([this.config.id, ...(this.config.peers ?? [])])]
      .filter((id) => Number.isFinite(id))
      .sort((a, b) => a - b);
    return { voters, learners: [], source: 'bootstrap' };
  }

  /** The persisted committed configuration, or null when this node has none. */
  private async readPersistedMembership(): Promise<Membership | null> {
    const storage = this.nodeStorage;
    if (!storage || typeof storage.config?.read !== 'function') return null;

    let stored: Awaited<ReturnType<NodeStorage['config']['read']>>;
    try {
      stored = await storage.config.read();
    } catch {
      // A configuration that cannot be read is not a configuration of zero voters:
      // falling back to the bootstrap set keeps the node's own belief intact instead
      // of telling callers the cluster is empty.
      return null;
    }
    if (!stored) return null;

    const toIds = (list: ReadonlyArray<unknown> | undefined): number[] => {
      const ids: number[] = [];
      for (const entry of list ?? []) {
        const raw = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : entry;
        const id = Number(raw);
        // `Number(null)` and `Number('')` are both 0: a malformed row would otherwise
        // contribute a phantom voter 0 to every majority this node computes.
        if (Number.isInteger(id) && id > 0) ids.push(id);
      }
      return [...new Set(ids)].sort((a, b) => a - b);
    };

    const voters = toIds(stored.voters as ReadonlyArray<unknown>);
    // An empty voter set is a corrupt row, not a cluster: reporting it would make
    // `hasQuorum()` a division by zero and `isLeader()` a lie in the other
    // direction. The bootstrap set is the last configuration known to be real.
    if (voters.length === 0) return null;
    return { voters, learners: toIds(stored.learners as ReadonlyArray<unknown>), source: 'persisted' };
  }

  /**
   * Add a node to the cluster, as a learner by default.
   *
   * The order is the point. raft-core asks the transport to add the peer and then
   * appends the configuration entry; if the transport cannot reach the node, the
   * entry still commits (the old majority is unchanged for a learner) and the
   * cluster gains a member nobody can send to. So reachability is decided here,
   * before the entry exists, and a node that does not answer within
   * {@link MEMBER_REACHABILITY_MS} is not added at all.
   */
  async addServer(nodeId: number, address: string, asLearner: boolean = true): Promise<MembershipChangeResult> {
    const refusal = await this.refuseToChangeMembership(nodeId);
    if (refusal) return { changed: false, reason: refusal };
    const id = Number(nodeId);

    const transport = this.batchedTransport();
    if (!transport) return { changed: false, reason: 'unsupported' };

    const before = await this.getMembership();
    const alreadyMember = before.voters.includes(id) || before.learners.includes(id);

    await transport.addPeer(String(id), address);
    if (!alreadyMember && !(await transport.awaitPeer(String(id), MEMBER_REACHABILITY_MS))) {
      // Nothing was committed, so nothing should be left pointing at the address:
      // a registration that stays behind keeps the connection pool dialling a node
      // that is not a member, once per backoff step, for the life of the process.
      transport.removePeer(String(id));
      return { changed: false, reason: 'unreachable' };
    }

    const changed = await this.node!.addServer(String(id), address, asLearner);
    if (!changed) {
      if (!alreadyMember) transport.removePeer(String(id));
      return { changed: false, reason: 'rejected' };
    }
    await this.refreshMembership();
    return { changed: true };
  }

  /**
   * Promote a learner to voter.
   *
   * raft-core appends a single-step configuration, not a joint one: the new voter
   * count is in force for the commit that admits it. A promotion therefore requires
   * the existing voters to be reachable; with one of them down the entry cannot
   * commit and the call reports `rejected` after raft-core's commit timeout rather
   * than leaving the caller to guess.
   */
  async promoteServer(nodeId: number): Promise<MembershipChangeResult> {
    const refusal = await this.refuseToChangeMembership(nodeId);
    if (refusal) return { changed: false, reason: refusal };
    const id = Number(nodeId);

    const changed = await this.node!.promoteServer(String(id));
    if (!changed) return { changed: false, reason: 'rejected' };
    await this.refreshMembership();
    return { changed: true };
  }

  /**
   * Remove a node from the cluster.
   *
   * The transport forgets the peer only after the configuration entry commits, which
   * is raft-core's own order — closing the socket first would take away the acks the
   * entry may still need.
   */
  async removeServer(nodeId: number): Promise<MembershipChangeResult> {
    const refusal = await this.refuseToChangeMembership(nodeId);
    if (refusal) return { changed: false, reason: refusal };
    const id = Number(nodeId);

    const changed = await this.node!.removeServer(String(id));
    if (!changed) return { changed: false, reason: 'rejected' };
    await this.refreshMembership();
    return { changed: true };
  }

  /**
   * Whether a membership change may be attempted at all, and if not, why.
   *
   * Leadership is not enough. raft-core keeps reporting a leader that has lost its
   * majority, and a configuration entry appended by such a node is a five-second
   * timeout with a half-applied configuration behind it — the reason is named here
   * rather than discovered by the caller an RPC later.
   */
  private async refuseToChangeMembership(nodeId: number): Promise<MembershipChangeReason | null> {
    if (!this.node) return 'not-started';
    const id = Number(nodeId);
    if (!Number.isInteger(id) || id <= 0) return 'unsupported';
    if (!(await this.node.isLeader())) return 'not-leader';
    if (this.accounting) {
      // The same reason `isLeader()` refreshes: a membership change is exactly when
      // the voter set is in question, and a node that has never adopted one has to
      // adopt it before it can honestly say whether it has a majority to change it.
      await this.refreshMembership();
      if (!this.hasQuorum()) return 'no-quorum';
    }
    return null;
  }

  /** The batched TCP transport, when this node was built with one. */
  private batchedTransport(): BatchedRaftTransport | null {
    return this.rawTransport instanceof BatchedRaftTransport ? this.rawTransport : null;
  }

  /**
   * Take a snapshot now and let raft-core compact the log it covers.
   *
   * This is the *only* way this package produces a snapshot. Scheduling belongs
   * to raft-core (`snapshotInterval` → its threshold, checked after every apply);
   * this method is the explicit path — operator request, log-size pressure, or a
   * PITR flush boundary — and is idempotent: asking twice for the same applied
   * index returns the existing snapshot without writing or compacting again.
   *
   * @returns The snapshot metadata after the call, or `null` when nothing could
   *          be snapshotted (not started, or nothing applied yet).
   */
  async requestSnapshot(): Promise<{ lastIncludedIndex: number; lastIncludedTerm: number; observedAt: number } | null> {
    if (!this.node) return null;

    const applied = this.node.getLastApplied();
    const current = this._snapshotMeta;
    if (applied <= 0) return current;
    if (current && applied <= current.lastIncludedIndex) return current;

    // raft-core publishes no "snapshot now" trigger: `takeSnapshot` is its own
    // capture-and-compact routine, declared private in the typings but the only
    // way to snapshot outside its threshold. The cast is narrow and defensive —
    // if the library ever renames it, this degrades to "cannot force" (logged)
    // instead of throwing on a path that must never fail an apply.
    // `src/__tests__/unit/RaftAdapter.snapshot.test.ts` fails if it disappears.
    const node = this.node as unknown as { takeSnapshot?: () => Promise<unknown> };
    if (typeof node.takeSnapshot !== 'function') {
      logger.warn('[RaftAdapter] raft-core exposes no snapshot trigger — request ignored');
      return current;
    }

    try {
      await node.takeSnapshot.call(this.node);
    } catch (err: unknown) {
      logger.warn({ err }, `[RaftAdapter] Snapshot request failed at index ${applied}`);
      return current;
    }
    return await this.refreshSnapshotMeta();
  }

  /**
   * Compact the Raft log up to (and including) the given snapshot index.
   */
  async compactLogs(lastIncludedIndex: number): Promise<void> {
    const storage = this.sqliteStorage || (this.config.storage as any);
    if (!storage) {
      logger.debug(`[RaftAdapter] No storage available for log compaction at index ${lastIncludedIndex}`);
      return;
    }
    if (typeof storage.compactLogs !== 'function') {
      logger.warn(
        `[RaftAdapter] Storage does not support compactLogs() — logs will not be truncated (index ${lastIncludedIndex})`,
      );
      return;
    }
    try {
      await storage.compactLogs(lastIncludedIndex);
      logger.info(`[RaftAdapter] Logs compacted at index ${lastIncludedIndex}`);
    } catch (err: unknown) {
      logger.warn(
        { err },
        `[RaftAdapter] Log compaction failed at index ${lastIncludedIndex}: ${getErrorMessage(err)} — continuing`,
      );
    }
  }

  /**
   * Flush pending apply queue (no-op for @agentix-e/db-raft-core — apply is synchronous).
   */
  flushApplyQueue(): void {
    // @agentix-e/db-raft-core applies entries synchronously in its apply loop.
    // No background apply queue needed.
  }

  /**
   * Inject a custom storage backend between construction and init().
   *
   * init() builds NodeStorage from `config.storage`, so that is the only field
   * an injected backend can live in. Writing to a parallel field used to make
   * the injection a no-op: init() still saw no storage and threw. The explicit
   * method keeps one source of truth shared by init(), compactLogs() and
   * getStorage().
   */
  setStorage(storage: SqliteStorage): void {
    this.config.storage = storage;
  }

  /**
   * Get the underlying SqliteStorage instance for direct log manipulation.
   */
  getStorage(): any {
    return this.sqliteStorage || this.config.storage || null;
  }

  // ──────────────────────────────────────────
  //  Static helpers
  // ──────────────────────────────────────────

  /**
   * Encode snapshot metadata as Uint8Array for persistence.
   */
  static encodeSnapshotData(meta: ShardSnapshotMeta): Uint8Array {
    return new TextEncoder().encode(JSON.stringify(meta));
  }
}
