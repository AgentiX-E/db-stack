/**
 * RaftGroup — Single shard's Raft consensus group
 *
 * Wraps RaftAdapter + ShardReplica into a cohesive consensus unit.
 * The RaftAdapter's apply callback applies committed entries to the
 * local state machine automatically. After propose() resolves (entry
 * committed + applied), we append to Outbox for async fan-out.
 *
 * Extensions:
 *   C2: Joint Consensus — TRANSITIONAL/NORMAL phase transitions
 *   C3: Learner (Read Replica) — non-voting followers
 *   C4: Leader Transfer — graceful leadership handoff
 */

import { ApplyFailure, RaftAdapter, RaftConfig, ShardSnapshotMeta } from './RaftAdapter';
import type { RaftTcpTransportConfig } from '../transport/RaftTcpTransport';
import { IShardReplica, ApplyEntry } from '../../interfaces/IShardReplica';
import { ReadPathUnavailableError, resolveReadPath, type ReadPath } from './ReadPath';
import { BoundedStaleReadError, type ClosedTimestamp, type StalenessWitness } from './ClosedTimestamp';
import { FollowerReadBarrier } from '../../multiraft/FollowerReadBarrier';
import type { EngineReadHandler } from '../../interfaces/EngineIO';
import { IOutboxWriter, OutboxRecord } from '../../interfaces/IOutboxWriter';
import { SqliteStorage } from '../storage/SqliteStorage';
import { mintFencingToken, stampFencingTokenOnEntry, type FencingToken } from '../fencing/FencingToken';
import { getErrorMessage } from '../helpers/errorUtils';
import {
  RaftConsensusPhase,
  MembershipChange,
  TransitionalConfig,
  LearnerInfo,
  LeaderTransferResult,
  FlexibleQuorumConfig,
  resolveFlexibleQuorumConfig,
  SharedTransport,
} from '../../interfaces/types';
import * as fs from 'fs';
import * as crypto from 'crypto';

import pino from 'pino';
import { IPITRHook } from '../../interfaces/IPITRHook';
import { resolveLogLevel } from '../../observability/logLevel';
import { createMonotonicClock, type MonotonicClock, type MonotonicClockOptions } from '../helpers/MonotonicClock';

const logger = pino({ level: resolveLogLevel() });

// ──────────────────────────────────────────
//  Types
// ──────────────────────────────────────────

export interface RaftGroupQuorumResult {
  quorumMet: boolean;
  required: number;
  actual: number;
  total: number;
  type: 'write' | 'read' | 'commit';
}

/**
 * An entry as a caller writes it: Raft assigns the index and the term.
 *
 * The writable shape is separate from {@link ApplyEntry} because the two are
 * different facts. A writer knows *what* it wants committed; only Raft knows
 * *where* it committed. A caller that had to supply an index would be guessing,
 * and an apply handler that trusted the guess would either reject the entry (a
 * plausible index is usually wrong) or, worse, accept it and leave the state
 * machine's watermark ahead of the log.
 */
export type ProposedEntry = Omit<ApplyEntry, 'index' | 'term'> & { index?: number; term?: number };

/** Where a committed entry landed. */
export interface ProposedPosition {
  index: number;
  term: number;
}

/**
 * Which channel answered "can this node still hear a majority".
 *
 * `quorum-ledger` is the acknowledgment ledger the adapter keeps: it records a
 * peer only when a real round trip through the innermost transport returned, so
 * a partitioned node's ledger empties as its sends stop completing. `membership`
 * is arithmetic over the configured voter list and the messages this group was
 * handed, which is all that is left when accounting is off or the adapter has no
 * voter list to count against.
 */
export type MajoritySource = 'quorum-ledger' | 'membership';

/**
 * The answer, and what it is based on.
 *
 * `known: false` is its own outcome, not a slow `false`. Under a shared
 * transport raft-core owns the socket and never calls the group's message
 * handler, so the group hears nothing; a voter list that does not exist cannot
 * be counted either. Reporting `false` there made every healthy node in a
 * three-node cluster claim a minority partition, which is a measurement failure
 * dressed as a finding. `known: false` says which question could not be
 * answered, and `source: null` says nothing answered it.
 */
export interface MajorityEvidence {
  /** Whether a channel could answer at all. */
  readonly known: boolean;
  /** Whether the channel says a majority is reachable. Always false when unknown. */
  readonly inMajority: boolean;
  /** The channel that answered, or null when none could. */
  readonly source: MajoritySource | null;
  /** Voting members the answer is about, this node included. */
  readonly size: number;
  /** How many members make a majority of `size`. */
  readonly majority: number;
  /** Peers heard from inside the freshness window; this node is not counted. */
  readonly heardFrom: number;
}

// ──────────────────────────────────────────
//  RaftGroup

export class RaftGroup {
  /**
   * How long a synchronous write waits for its own entry to be applied.
   *
   * One tick in any healthy configuration; the margin is for a node whose apply
   * loop is behind under load, and the deadline exists so a wedged state machine
   * surfaces as a failed write instead of a hung caller.
   */
  private static readonly APPLY_WAIT_MS = 5_000;

  readonly shardId: number;
  readonly flexQuorum: FlexibleQuorumConfig;

  private raft: RaftAdapter;
  private replica: IShardReplica;
  /** Engine-supplied evaluator for the opaque-byte read path. */
  private _readHandler: EngineReadHandler | null = null;
  private outboxManager: IOutboxWriter;
  private snapshotDir: string;
  private maxLogEntries: number;
  private nodeId: number;

  // ── C2: Joint Consensus ──────────────────────────────────
  /** Current joint consensus transitional config. null when not in a transition. */
  private _transitionalConfig: TransitionalConfig | null = null;

  // ── C3: Learner / Read Replica ──────────────────────────
  private learners: Map<string, LearnerInfo> = new Map();

  // ── C4: Leader Transfer ─────────────────────────────────
  private leaderTransferInProgress: boolean = false;

  // ── Stop guard ──────────────────────────────────────────
  /** Set to true when stop() is called. Guards against propose() after stop. */
  private _stopped = false;

  // ── PITR ────────────────────────────────────────────────
  /** Optional PITR hook for WAL capture during apply. */
  readonly pitrHook?: IPITRHook;
  /** Optional PITR flush callback invoked before Raft snapshot. */
  private pitrFlushHook?: () => Promise<void>;

  // ── HA: Auto Failover (GAP 1) ───────────────────────────
  /** Epoch source for liveness durations, clamped against a high-water mark. */
  private readonly _clock: MonotonicClock;
  /** Timestamp of last leader activity (epoch ms). Updated by leader monitor. */
  private _leaderHeartbeatTs: number = 0;
  /** Leader monitor interval handle. null when not running. */
  private _leaderMonitorTimer: ReturnType<typeof setInterval> | null = null;

  // ── Phase C: Fencing (STONITH protection) ───────────────
  /** Optional FencingManager for write-fencing integration. */
  private _fencingManager: import('../fencing/FencingManager').FencingManager | null = null;

  // ── HA: Split-Brain Prevention (GAP 2) ──────────────────
  /** Whether this group is in read-only mode (minority partition). */
  private _readOnly: boolean = false;
  /** Timestamp of last fencing check. */
  private _lastFencingCheck: number = 0;
  /** Last term forwarded to FencingManager for heartbeat dedup/ordering. */
  private _lastFencingTerm: number = 0;
  /** Minimum interval between fencing checks (ms). */
  private _fencingInterval: number = 10_000;
  /** Set of peer node IDs that we have recently received Raft messages from. */
  private _activePeers: Set<string> = new Set();
  /** Timestamps tracking when each peer was last active (for C-02 cleanup). */
  private _activePeerTimestamps: Map<string, number> = new Map();
  /** Timer for periodic active peer cleanup. */
  private _activePeerCleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** Current fencing state. `unknown` means no evidence channel could answer. */
  private _fencingState: 'normal' | 'fencing' | 'minority' | 'unknown' = 'normal';
  /**
   * The token the last successful fence minted, or null when this node has no
   * right to write. It is handed to the engine, which presents it to the resource;
   * the resource refuses anything below what it has already accepted, which is the
   * only place a partitioned leader is actually stopped.
   */
  private _fencingToken: FencingToken | null = null;
  /** Optional health check callback invoked on severe failures. */
  private _onHealthCheck: ((message: string) => void) | null = null;

  constructor(
    shardId: number,
    raftConfig: RaftConfig,
    replica: IShardReplica,
    outboxManager: IOutboxWriter,
    snapshotDir?: string,
    flexQuorumConfig?: Partial<FlexibleQuorumConfig>,
    pitrHook?: IPITRHook,
    pitrFlushHook?: () => Promise<void>,
    options: MonotonicClockOptions = {},
  ) {
    // Wrap even an injected source so a caller handing us a raw wall clock
    // cannot reopen the rollback defect. All liveness stamps and comparisons
    // share this one clamped domain.
    this._clock = createMonotonicClock(() => (options.clock ?? { now: Date.now }).now());
    this._leaderHeartbeatTs = this._clock.now();
    this.shardId = shardId;
    this.raft = new RaftAdapter(raftConfig);
    this.replica = replica;
    this.outboxManager = outboxManager;
    this.nodeId = raftConfig.id;
    this.maxLogEntries = raftConfig.maxLogEntries || 0;
    // The authoritative snapshot lives in the Raft storage engine, next to the
    // log it justifies. This directory is kept because deployments mount it and
    // engine adapters may export backups there; this package no longer writes a
    // second, competing snapshot file into it.
    this.snapshotDir = snapshotDir || './data';
    this.flexQuorum = resolveFlexibleQuorumConfig(flexQuorumConfig, raftConfig.peers.length);
    this.pitrHook = pitrHook;
    this.pitrFlushHook = pitrFlushHook;
  }

  /**
   * Set a custom storage backend (e.g. SqliteStorage) on the underlying
   * RaftAdapter. This replaces the default InMemoryStorage for persistent
   * raft log storage. Must be called before init().
   */
  setStorage(storage: SqliteStorage): void {
    // RaftAdapter.init() builds its NodeStorage from config.storage. Writing to
    // a ghost field was a silent no-op: the adapter never read it, so a group
    // created by createWithSqliteStorage() failed on init(). Delegate to the
    // adapter's API so the injected instance is the one init() actually uses.
    this.raft.setStorage(storage);
  }

  /**
   * Factory method: create a RaftGroup backed by SqliteStorage for
   * persistent raft log storage.
   */
  static async createWithSqliteStorage(
    shardId: number,
    raftConfig: RaftConfig,
    replica: IShardReplica,
    outboxManager: IOutboxWriter,
    sqliteStorageConfig: { file: string },
    snapshotDir?: string,
    flexQuorumConfig?: Partial<FlexibleQuorumConfig>,
    pitrHook?: IPITRHook,
    pitrFlushHook?: () => Promise<void>,
  ): Promise<RaftGroup> {
    const group = new RaftGroup(
      shardId,
      raftConfig,
      replica,
      outboxManager,
      snapshotDir,
      flexQuorumConfig,
      pitrHook,
      pitrFlushHook,
    );

    const sqliteStorage = new SqliteStorage({ file: sqliteStorageConfig.file });
    sqliteStorage.open();
    group.setStorage(sqliteStorage);

    return group;
  }

  /**
   * Initialize the Raft group.
   *
   * @param sharedTransport - Optional shared NodeTransport for node-level transport sharing.
   *                          When provided, all RaftGroups on this node share one TCP transport,
   *                          and inbound messages are routed by shardId.
   * @param tcpConfig - Optional address, peers and TLS material for a group that
   *                    owns its own transport. A group is a complete node, not
   *                    only a shard of one: without this parameter the only way to
   *                    run a group over a real socket was to construct a
   *                    `RaftGroupManager` around it, which made "one group, one
   *                    process" — the shape an access face fronts — impossible to
   *                    build without a manager that also owns sharding, PITR and a
   *                    PostgreSQL pool.
   */
  async init(sharedTransport?: SharedTransport, tcpConfig?: RaftTcpTransportConfig): Promise<void> {
    // Ensure snapshot directory exists
    if (!fs.existsSync(this.snapshotDir)) {
      fs.mkdirSync(this.snapshotDir, { recursive: true });
    }

    // The apply callback is set during init so every committed entry
    // is automatically applied to the state machine.
    const applyHandler = async (data: string, raftIndex?: number, raftTerm?: number): Promise<void> => {
      let entry: ApplyEntry;
      try {
        entry = JSON.parse(data);
      } catch {
        logger.error(`[RaftGroup] Cannot parse committed entry data`);
        return;
      }

      // Capture the entry in PITR WAL before applying to state machine
      // This ensures no committed entry is lost in case of a crash
      const idx = raftIndex ?? 0;
      const term = raftTerm ?? 0;
      this.pitrHook?.onApply(String(this.shardId), idx, term, data);

      // The committed position lives in the Raft callback, not in the entry the
      // writer stamped (a writer cannot know its future log index). A replica
      // such as EngineBackedReplica rejects an apply without a valid index, and
      // needs the term to stamp its apply context. Inject the authoritative
      // position before applying; never overwrite one a transport already
      // supplied. Without this, every write through RaftGroupManager fails to
      // apply while Raft still reports it committed — a silent state hole.
      if (entry.index === undefined || entry.index === null) entry.index = idx;
      if (entry.term === undefined || entry.term === null) entry.term = term;

      // Awaited on purpose: an apply that fails must reach raft-core, which then
      // stops advancing lastApplied and replays the entry, instead of the group
      // reporting a committed write it never persisted.
      await this.replica.apply(entry);
    };

    // The engine's state, not just the log, is what a restart has to recover. These
    // hooks are registered before init because raft-core loads the persisted
    // snapshot during start(). Without them a node restarts with an empty engine
    // while its log claims everything up to the snapshot index is applied.
    //
    // The PITR WAL is flushed *here*, inside the capture, because this callback is
    // the last moment before raft-core truncates the log the WAL duplicates: the
    // flush has to happen in the same step that freezes the engine's state, not in
    // a scheduler that might run later — or never, if raft-core snapshots on its
    // own threshold.
    this.raft.setApplicationSnapshotHandlers({
      takeSnapshot: async (boundaryIndex: number) => {
        await this.pitrFlushHook?.();
        return this.replica.snapshot(boundaryIndex);
      },
      installSnapshot: (data: Buffer) => this.replica.restore(data),
    });

    // If shared transport is provided, create a per-shard wrapper that tags
    // outgoing messages with this.shardId for routing at the receiver.
    // Inbound routing is handled centrally by RaftGroupManager via
    // NodeTransport.onMessage → handleRaftMessage — no per-group handler needed.
    if (sharedTransport) {
      // Pass the ORIGINAL NodeTransport (NOT forShard wrapper) to RaftAdapter.
      // SharedBatchedTransport will handle per-shard message tagging internally
      // via its own doSend() and onMessage() registration.
      await this.raft.init(applyHandler, undefined, {
        transport: sharedTransport,
        shardId: this.shardId,
      });
    } else {
      await this.raft.init(applyHandler, tcpConfig);
    }

    // init() doubles as the resume path: RaftGroupManager.resumeShard() calls it
    // after pauseShard() stopped the group. Reopen the write guard only once the
    // underlying node is up, so a failed init (e.g. the adapter's "already
    // initialized" guard) cannot leave a stopped group accepting writes.
    this._stopped = false;
  }

  // ════════════════════════════════════════════════════════════
  //  C2: Joint Consensus — True Two-Phase Membership Change
  // ════════════════════════════════════════════════════════════
  //
  //  Implements Section 4.1 of the Raft thesis (Ongaro 2014):
  //
  //    Phase 1 (C_JOINT):  Leader appends C_OLD_NEW entry. This config
  //    requires majority in BOTH oldPeers AND newPeers for commit.
  //    During C_JOINT:
  //      - Log entries are replicated to ALL members of old∪new.
  //      - Leaders are elected by majority in both old AND new.
  //
  //    Phase 2 (C_NEW):    Once the C_JOINT entry is committed in
  //    both configs, the leader appends a C_NEW entry. This config
  //    requires only majority of newPeers. After C_NEW commits,
  //    the transition is complete.
  //
  //    Rollback: If C_JOINT cannot commit (e.g. quorum lost in one
  //    config), the leader MUST NOT proceed to C_NEW. Instead it
  //    should retry or abort the membership change.
  //
  // ════════════════════════════════════════════════════════════

  /**
   * Get current transitional config (null when not in a transition).
   */
  getTransitionalConfig(): TransitionalConfig | null {
    return this._transitionalConfig;
  }

  /**
   * Check if a joint consensus transition is in progress.
   */
  isJointConsensusActive(): boolean {
    return this._transitionalConfig !== null && this._transitionalConfig.newEntryIndex === 0;
  }

  /**
   * Get the effective consensus phase for quorum calculations.
   */
  getEffectivePhase(): RaftConsensusPhase {
    if (!this._transitionalConfig) return RaftConsensusPhase.NORMAL;
    if (this._transitionalConfig.newEntryIndex === 0) return RaftConsensusPhase.C_JOINT;
    return RaftConsensusPhase.C_NEW;
  }

  /**
   * Get the current joint consensus phase.
   * Delegates to getEffectivePhase() for the latest state.
   */
  getConsensusPhase(): RaftConsensusPhase {
    return this.getEffectivePhase();
  }

  /**
   * Get current membership config (for inspection).
   */
  getCurrentMembership(): { oldPeers: number[]; newPeers: number[] } | null {
    if (!this._transitionalConfig) return null;
    return {
      oldPeers: this._transitionalConfig!.oldPeers!,
      newPeers: this._transitionalConfig!.newPeers!,
    };
  }

  /**
   * Calculate joint quorum requirement for C_JOINT phase.
   * Returns the number of acknowledgments needed from the union of
   * old∪new peers. A C_JOINT commit requires BOTH majorities.
   */
  getJointQuorumRequired(): { oldMajority: number; newMajority: number; total: number } {
    if (!this._transitionalConfig) {
      return { oldMajority: 0, newMajority: 0, total: 0 };
    }
    const { oldPeers, newPeers } = this._transitionalConfig;
    const oldMajority = Math.floor(oldPeers!.length / 2) + 1;
    const newMajority = Math.floor(newPeers!.length / 2) + 1;
    const total = new Set([...oldPeers!, ...newPeers!]).size;
    return { oldMajority, newMajority, total };
  }

  /**
   * Check whether a set of acknowledged peer IDs satisfies the
   * C_JOINT quorum requirement (majority in BOTH old AND new configs).
   */
  isJointQuorumSatisfied(acknowledgedPeerIds: Set<number>): boolean {
    const { oldMajority, newMajority } = this.getJointQuorumRequired();
    const oldAcks = this._transitionalConfig!.oldPeers!.filter((p) => acknowledgedPeerIds.has(p)).length;
    const newAcks = this._transitionalConfig!.newPeers!.filter((p) => acknowledgedPeerIds.has(p)).length;
    return oldAcks >= oldMajority && newAcks >= newMajority;
  }

  /**
   * Propose a membership change to the Raft group using true two-phase
   * joint consensus (C_JOINT → C_NEW).
   */
  async proposeMembershipChange(change: MembershipChange): Promise<{
    success: boolean;
    phase: RaftConsensusPhase;
    error?: string;
  }> {
    // Reject if a transition is already in progress
    if (this._transitionalConfig !== null) {
      return {
        success: false,
        phase: this.getEffectivePhase(),
        error: 'A joint consensus transition is already in progress',
      };
    }

    if (!(await this.raft.isLeader())) {
      return {
        success: false,
        phase: RaftConsensusPhase.NORMAL,
        error: 'Only the leader can propose membership changes',
      };
    }

    const oldPeers = change.oldPeers!.map(Number);
    const newPeers = change.newPeers!.map(Number);

    // ── Phase 1: Propose C_JOINT entry ──
    // This entry must be committed with majority in BOTH old AND new configs.
    const jointEntry: Partial<ApplyEntry> = {
      msgId: `membership-joint-${change.changeId}`,
      type: 'exec',
      data: JSON.stringify({
        __membership_change: true,
        changeId: change.changeId,
        type: change.type,
        nodeId: change.nodeId,
        oldPeers: change.oldPeers,
        newPeers: change.newPeers,
        phase: 'C_JOINT',
      }),
    } as any;

    // Enter C_JOINT phase and store transitional config
    this._transitionalConfig = {
      oldPeers,
      newPeers,
      jointEntryIndex: 0,
      newEntryIndex: 0,
      startedAt: Date.now(),
      timeoutMs: 30_000,
      oldMembers: oldPeers.map(String),
      newMembers: newPeers.map(String),
      phase: RaftConsensusPhase.C_JOINT,
    };

    try {
      // Propose the C_JOINT entry
      const result = await this.raft.propose(JSON.stringify(jointEntry));
      const jointIndex = Number(result.index);

      // Update config with the joint index
      this._transitionalConfig!.jointEntryIndex = jointIndex;

      // In a single-node cluster, immediate transition
      const totalNodes = new Set([...oldPeers, ...newPeers]).size;
      if (totalNodes <= 1) {
        await this._transitionToCNew(change, jointIndex);
      } else {
        // For multi-node clusters, wait for the C_JOINT entry to be committed
        // in BOTH configs (joint quorum). Use exponential backoff retry
        // with a maximum timeout. If the timeout is exceeded, rollback.
        const timeoutMs = this._transitionalConfig!.timeoutMs ?? 30_000;
        const maxRetries = 10;
        let committed = false;

        for (let attempt = 0; attempt < maxRetries; attempt++) {
          // Check if the C_JOINT entry commit index has been reached
          const progress = (await this.raft.getProgress())!;
          if (progress.commit! >= jointIndex) {
            // Joint quorum satisfied — leader's commit in both configs
            // indicates majority in both C_old and C_new
            committed = true;
            break;
          }

          // Check for timeout
          if (Date.now() - this._transitionalConfig!.startedAt! > timeoutMs) {
            logger.warn(
              `[RaftGroup] C_JOINT timeout after ${Date.now() - this._transitionalConfig!.startedAt!}ms. ` +
                `Rolling back membership change (commit=${progress?.commit ?? '?'}, jointIdx=${jointIndex}).`,
            );
            break;
          }

          // Exponential backoff: 200ms, 400ms, 800ms, 1600ms, ...
          const delay = Math.min(200 * Math.pow(2, attempt), 5000);
          logger.debug(
            `[RaftGroup] C_JOINT not yet committed in both configs (attempt ${attempt + 1}/${maxRetries}). ` +
              `Retrying in ${delay}ms.`,
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
        }

        if (committed) {
          await this._transitionToCNew(change, jointIndex);
        } else {
          // Rollback the membership change — C_JOINT could not be committed
          this._transitionalConfig = null;
          return {
            success: false,
            phase: RaftConsensusPhase.NORMAL,
            error: `C_JOINT entry could not be committed in both configs within timeout. Rolled back.`,
          };
        }
      }

      return { success: true, phase: RaftConsensusPhase.NORMAL };
    } catch (err: unknown) {
      // Rollback on failure
      this._transitionalConfig = null;
      return {
        success: false,
        phase: RaftConsensusPhase.NORMAL,
        error: `Membership change failed: ${getErrorMessage(err)}`,
      };
    }
  }

  /**
   * Transition from C_JOINT to C_NEW phase.
   * Appends a C_NEW config entry that needs only newPeers majority.
   */
  private async _transitionToCNew(change: MembershipChange, jointIndex: number): Promise<void> {
    if (!this._transitionalConfig) return;

    // Propose the C_NEW config entry
    const newEntry: Partial<ApplyEntry> = {
      msgId: `membership-new-${change.changeId}`,
      type: 'exec',
      data: JSON.stringify({
        __membership_change: true,
        changeId: change.changeId,
        type: change.type,
        nodeId: change.nodeId,
        oldPeers: change.newPeers, // C_NEW: only new config
        newPeers: change.newPeers,
        phase: 'C_NEW',
      }),
    } as any;

    try {
      const result = await this.raft.propose(JSON.stringify(newEntry));
      const newIndex = Number(result.index);

      if (!this._transitionalConfig) return; // Safety check
      this._transitionalConfig.newEntryIndex = newIndex;

      // Finalize: clear transitional config
      this._transitionalConfig = null;
    } catch (err: unknown) {
      logger.error(
        `[RaftGroup] C_NEW transition failed: ${getErrorMessage(err)}. ` +
          `C_JOINT entry at index ${jointIndex} already committed. Manual recovery may be needed.`,
      );
      // Even if C_NEW fails, we keep transitional config so that
      // the system can retry the transition later.
    }
  }

  /**
   * Rollback a joint consensus transition.
   * Only available during C_JOINT phase (before C_NEW entry committed).
   */
  async rollbackMembershipChange(): Promise<boolean> {
    if (!this._transitionalConfig || this._transitionalConfig.newEntryIndex !== 0) {
      return false;
    }

    // If C_JOINT entry hasn't been committed, we can safely abort
    this._transitionalConfig = null;
    return true;
  }

  // ════════════════════════════════════════════════════════════
  //  C3: Learner (Read Replica)
  // ════════════════════════════════════════════════════════════

  /**
   * Get all current learners.
   */
  getLearners(): Map<string, LearnerInfo> {
    return new Map(this.learners);
  }

  /**
   * Get the count of registered learners.
   */
  getLearnerCount(): number {
    return this.learners.size;
  }

  /**
   * Add a learner (read replica) node to this Raft group.
   *
   * Learners do NOT vote and do NOT participate in elections.
   * They receive the latest snapshot and then stream log entries
   * to maintain eventual consistency.
   */
  async addLearner(nodeId: string): Promise<boolean> {
    if (this.learners.has(nodeId)) {
      return false; // Already a learner
    }

    const now = Date.now();

    // Start streaming from the current commit index. Before the first apply
    // there is no progress yet, in which case the log origin is the right
    // starting point.
    let nextIndex = 0;
    try {
      const progress = await this.raft.getProgress();
      nextIndex = progress.commit || 0;
    } catch {
      // Progress is unavailable on a freshly started node; keep the origin.
    }

    const info: LearnerInfo = {
      nodeId,
      shardId: this.shardId,
      nextIndex: Math.max(1, nextIndex),
      matchIndex: 0,
      addedAt: now,
      lastHeartbeat: now,
    } as any;

    this.learners.set(nodeId, info);

    // Send snapshot to learner (if available)
    if (this.snapshotExists()) {
      const meta = this.readSnapshotMeta();
      if (meta) {
        info.nextIndex = meta.lastIncludedIndex + 1;
      }
    }

    logger.info(`[RaftGroup] Learner ${nodeId} added to shard ${this.shardId} at index ${info.nextIndex}`);

    return true;
  }

  /**
   * Remove a learner node from this Raft group.
   */
  removeLearner(nodeId: string): boolean {
    const existed = this.learners.delete(nodeId);
    if (existed) {
      logger.info(`[RaftGroup] Learner ${nodeId} removed from shard ${this.shardId}`);
    }
    return existed;
  }

  /**
   * Serve a learner with the log entries it is missing.
   *
   * Log shipping is raft-core's job: a learner catches up through the leader's own
   * replication, and through a snapshot when its gap is older than the retained
   * log. What this endpoint adds is a pull a caller can drive itself — a read
   * replica, a migration tool, an operator asking what a node actually holds — so
   * it answers from the log this group really has.
   *
   * The window matters as much as the entries: `firstAvailableIndex` is the floor
   * compaction has left behind, so a caller whose cursor is below it knows to take
   * the snapshot instead of asking forever for entries that no longer exist.
   *
   * The previous implementation read from a buffer nothing wrote to, so it
   * returned an empty array for every shard at every index, while its own
   * documentation promised "the log entries from `fromIndex` onward".
   */
  async requestForLearner(
    fromIndex: number,
    limit?: number,
  ): Promise<{
    entries: ApplyEntry[];
    snapshotAvailable: boolean;
    firstAvailableIndex: number;
    lastIndex: number;
    lastTerm: number;
  }> {
    const bounds = await this.raft.getLogBounds();
    const entries = await this.raft.getLogEntries(fromIndex, limit);

    return {
      entries,
      // A range already dropped by compaction needs the snapshot even when
      // snapshot metadata was not refreshed on this group: reporting an empty
      // window would ask the learner to fetch entries that no longer exist.
      snapshotAvailable: this.snapshotExists() || (bounds !== null && fromIndex < bounds.firstIndex),
      firstAvailableIndex: bounds?.firstIndex ?? 0,
      lastIndex: bounds?.lastIndex ?? 0,
      lastTerm: bounds?.lastTerm ?? 0,
    };
  }

  /**
   * Update learner's progress (called after replicating to learner).
   */
  updateLearnerProgress(nodeId: string, matchedIndex: number): void {
    const learner = this.learners.get(nodeId);
    if (learner) {
      learner.matchIndex = matchedIndex;
      learner.nextIndex = matchedIndex + 1;
      learner.lastHeartbeat = Date.now();
    }
  }

  // ════════════════════════════════════════════════════════════
  //  C4: Leader Transfer
  // ════════════════════════════════════════════════════════════

  /**
   * Check if a leader transfer is in progress.
   */
  isLeaderTransferInProgress(): boolean {
    return this.leaderTransferInProgress;
  }

  /**
   * Transfer leadership to a target node.
   *
   * Delegates to RaftAdapter.transferLeadership which handles the
   * @agentix-e/db-raft-core interaction (stop heartbeat → wait for election).
   */
  async transferLeadership(targetNodeId: string): Promise<LeaderTransferResult> {
    if (this.leaderTransferInProgress) {
      return {
        success: false,
        newLeader: undefined,
        durationMs: 0,
        error: 'A leader transfer is already in progress',
      };
    }

    if (!(await this.raft.isLeader())) {
      return {
        success: false,
        newLeader: undefined,
        durationMs: 0,
        error: 'Only the leader can transfer leadership',
      };
    }

    const startTime = Date.now();
    this.leaderTransferInProgress = true;

    try {
      // Delegate to the RaftAdapter which handles the @agentix-e/db-raft-core interaction
      await this.raft.transferLeadership(targetNodeId);

      const durationMs = Date.now() - startTime;

      // Verify the new leader
      let newLeader: number | null = null;
      for (let i = 0; i < 30; i++) {
        newLeader = await this.raft.getLeader();
        if (newLeader !== null && newLeader !== this.nodeId) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      this.leaderTransferInProgress = false;

      if (newLeader && newLeader !== this.nodeId) {
        return {
          success: true,
          newLeader: String(newLeader),
          durationMs,
        };
      } else {
        return {
          success: true,
          newLeader: String(this.nodeId),
          durationMs,
          error: 'Leadership transfer may not have taken effect',
        };
      }
    } catch (err: unknown) {
      this.leaderTransferInProgress = false;
      const durationMs = Date.now() - startTime;
      return {
        success: false,
        newLeader: undefined,
        durationMs,
        error: `Leadership transfer failed: ${getErrorMessage(err)}`,
      };
    }
  }

  /**
   * Transfer leadership to a target node using a manual approach
   * (campaign-based fallback when direct transferLeadership is unavailable).
   *
   * Submits a NOOP entry, then tries RaftAdapter.transferLeadership which
   * stops the heartbeat. If that fails, waits for leadership change.
   */
  async transferLeadershipViaCampaign(targetNodeId: string): Promise<LeaderTransferResult> {
    const startTime = Date.now();

    try {
      // Step 1: Append a no-op entry to ensure all prior entries are committed
      const noopEntry: Partial<ApplyEntry> & Record<string, any> = {
        msgId: `noop-transfer-${Date.now()}`,
        type: 'exec',
        data: JSON.stringify({ __noop: true, reason: 'leader-transfer' }),
      };
      await this.raft.propose(JSON.stringify(noopEntry));

      // Step 2: Use RaftAdapter's transferLeadership (stop heartbeat) to trigger election
      try {
        await this.raft.transferLeadership(targetNodeId);
      } catch {
        // Direct transfer not possible — manual step-down will be handled
        // by the LeaderTransferHandler extension or via heartbeat timeout
      }

      // Step 3: Wait for leadership change
      let newLeader: number | null = null;
      for (let i = 0; i < 30; i++) {
        newLeader = await this.raft.getLeader();
        if (newLeader !== null && newLeader !== this.nodeId) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      const durationMs = Date.now() - startTime;

      if (newLeader && newLeader !== this.nodeId) {
        return {
          success: true,
          newLeader: String(newLeader),
          durationMs,
        };
      }

      // Fallback didn't work either
      return {
        success: false,
        newLeader: undefined,
        durationMs,
        error: 'Campaign-based transfer failed: no new leader detected',
      };
    } catch (err: unknown) {
      return {
        success: false,
        newLeader: undefined,
        durationMs: Date.now() - startTime,
        error: `Campaign transfer failed: ${getErrorMessage(err)}`,
      };
    }
  }

  // ════════════════════════════════════════════════════════════
  //  Snapshot lifecycle
  //
  //  There is one snapshot mechanism: raft-core's. It captures the engine's
  //  state (through the hooks registered in `init`), persists it together with
  //  its term and the committed configuration, and truncates the log it covers.
  //  This group schedules nothing on its own — raft-core snapshots on the
  //  configured threshold after an apply — and no longer writes a metadata-only
  //  file that could compact the log ahead of the state it claimed to cover.
  // ════════════════════════════════════════════════════════════

  /**
   * Force a snapshot now.
   *
   * Scheduled snapshots are raft-core's job; this is the explicit path, used when
   * the log has grown past `maxLogEntries` or an operator asks for a durable
   * boundary. It is idempotent: if nothing has been applied since the last
   * snapshot, no snapshot is written and no log is truncated.
   */
  async trySnapshot(): Promise<void> {
    try {
      const meta = await this.raft.requestSnapshot();
      if (meta) {
        logger.info(
          `[RaftGroup] Snapshot at index ${meta.lastIncludedIndex} (term ${meta.lastIncludedTerm}, shard ${this.shardId})`,
        );
      }
    } catch (err: unknown) {
      logger.error(`[RaftGroup] Snapshot failed (shard ${this.shardId}): ${getErrorMessage(err)}`);
    }
  }

  async enforceLogLimit(): Promise<void> {
    if (this.maxLogEntries <= 0) return;

    const progress = (await this.raft.getProgress())!;
    const logSize = progress.lastLog! - progress.applied!;
    if (logSize > this.maxLogEntries) {
      logger.warn(`[RaftGroup] Log size ${logSize} exceeds limit ${this.maxLogEntries}, forcing snapshot`);
      await this.trySnapshot();
    }
  }

  /** Whether raft-core holds a snapshot for this shard. */
  snapshotExists(): boolean {
    return this.raft.getSnapshotMeta() !== null;
  }

  /**
   * Metadata of the snapshot raft-core holds, in this group's public shape.
   *
   * `timestamp` is when this node observed the snapshot, not a wall-clock stamp
   * written at capture time: the snapshot's own index and term are the facts.
   */
  readSnapshotMeta(): ShardSnapshotMeta | null {
    const meta = this.raft.getSnapshotMeta();
    if (!meta) return null;
    return {
      lastIncludedIndex: meta.lastIncludedIndex,
      lastIncludedTerm: meta.lastIncludedTerm,
      nodeId: this.nodeId,
      shardId: this.shardId,
      timestamp: meta.observedAt,
    };
  }

  // ──────────────────────────────────────────
  //  Write path (Raft primary + Outbox fallback)
  // ──────────────────────────────────────────

  /**
   * Build the outbox record for a committed entry.
   *
   * Five call sites used to assemble this literal by hand, and two of them
   * copied `entry.msgId` / `entry.type` straight through although both are
   * optional on `ApplyEntry`. The copies only compiled because the record was
   * passed through `as any`; without the cast the compiler points out that an
   * entry proposed without an id reaches the outbox with `msgId: undefined`,
   * where every such entry collapses onto one de-duplication key downstream.
   * The record is built in one place instead, and an entry that arrives without
   * an id is given one rather than being allowed to alias another.
   *
   * @param source   The entry the record describes (id and type are optional).
   * @param payload  The serialised payload exactly as it was committed.
   * @param index    Raft log index the entry committed at.
   * @param term     Raft term the entry committed in.
   * @param createdAt Commit timestamp; defaults to now.
   */
  private buildOutboxRecord(
    source: { msgId?: string; type?: string; fencingToken?: string },
    payload: string | Buffer,
    index: number,
    term: number,
    createdAt?: number,
  ): OutboxRecord {
    return {
      msgId: source.msgId ?? `auto-${this.shardId}-${index}-${crypto.randomUUID()}`,
      raftIndex: index,
      raftTerm: term,
      shardId: this.shardId,
      targetDC: '*',
      type: source.type ?? 'exec',
      payload,
      createdAt: createdAt ?? Date.now(),
    };
  }

  /**
   * Attach the quorum position that authorises a proposal.
   *
   * A token is a coordinate in the log — the term and the committed index at the
   * moment the write is proposed — so it is minted here, on the write path, rather
   * than taken from the last fence: between two fences the index advances, and a
   * resource that remembers the highest coordinate it has seen must never be given
   * a stale one by its own leader.
   *
   * A caller may also bring a token (an engine forwarding a client's position). It
   * is honoured when it is at or above the group's own; below it, the proposal is
   * refused before a log entry exists. Accepting a lower token would let a writer
   * from an older position commit through a group that has already moved on —
   * exactly the write a fence exists to stop. A malformed token is refused rather
   * than guessed at: a position whose order is ambiguous is worse than no write.
   */
  private async stampFencingToken(entry: ApplyEntry): Promise<ApplyEntry> {
    const term = await this.raft.getTerm();
    const commitIndex = await this.raft.getCommitIndex();
    // The seam is shared with engines driving the cluster directly, so the rules
    // live in one engine-agnostic function rather than being restated here.
    return stampFencingTokenOnEntry(entry, term, commitIndex);
  }

  async propose(entry: ApplyEntry): Promise<void> {
    await this.proposeAt(entry);
  }

  /**
   * Propose an entry and report where it committed.
   *
   * `propose()` had the position in hand and dropped it: the adapter returns
   * `{index, term}` and the group used it only to stamp the outbox record. Any
   * caller that has to answer "which write was this?" — an access face returning
   * a commit position to its client, a dedup key, a CDC checkpoint — was left to
   * re-read the commit index afterwards, which under concurrency is somebody
   * else's entry. Returning it from the call that committed it is the only answer
   * that is true by construction.
   */
  async proposeAt(entry: ProposedEntry): Promise<ProposedPosition> {
    if (this._stopped) throw new Error('RaftGroup: group already stopped');
    const stamped = await this.stampFencingToken(entry as ApplyEntry);
    const committed = await this.raft.propose(JSON.stringify(stamped));
    const position: ProposedPosition = { index: Number(committed.index), term: Number(committed.term) };
    this.outboxManager.append(this.buildOutboxRecord(stamped, JSON.stringify(stamped), position.index, position.term));
    return position;
  }

  /**
   * Propose multiple entries as a single Raft batch entry.
   *
   * Encodes all entries into one Raft log entry ({__batch: true, entries: [...]}),
   * reducing consensus overhead during bulk operations like pgbench init.
   * The apply handler on the receiving side iterates the sub-entries individually.
   *
   * Each sub-entry retains its original msgId for individual dedup safety,
   * but the batch itself is also dedup'd as a whole.
   */
  async proposeBatch(entries: ApplyEntry[]): Promise<void> {
    await this.proposeBatchAt(entries);
  }

  /** {@link proposeBatch}, reporting the position the batch entry committed at. */
  async proposeBatchAt(entries: ProposedEntry[]): Promise<ProposedPosition> {
    if (this._stopped) throw new Error('RaftGroup: group already stopped');
    const batchMsgId = crypto.randomUUID();
    const batchEntry = await this.stampFencingToken({
      msgId: batchMsgId,
      type: 'exec',
      data: JSON.stringify({
        __batch: true,
        entries,
      }),
    } as ApplyEntry);
    const committed = await this.raft.propose(JSON.stringify(batchEntry));
    const position: ProposedPosition = { index: Number(committed.index), term: Number(committed.term) };
    this.outboxManager.append(
      this.buildOutboxRecord(
        { msgId: batchMsgId, type: 'exec' },
        JSON.stringify(batchEntry),
        position.index,
        position.term,
      ),
    );
    return position;
  }

  /**
   * Propose and synchronously wait for Raft commit + local apply.
   *
   * One submit, and the position it returns is the position the record carries.
   * It used to submit twice: the first `await` was left over from when
   * `IRaftNode.proposeAndWait` returned `void` and the position had to be asked for
   * afterwards, and when the adapter grew a return value the first call stayed. That
   * is two log entries per synchronous write — the record's position was the second
   * entry's, so nothing looked wrong, and correctness rested on the apply path
   * deduplicating the `msgId` rather than on the middleware not writing twice.
   */
  async proposeAndWait(entry: ApplyEntry): Promise<void> {
    if (this._stopped) throw new Error('RaftGroup: group already stopped');
    const stamped = await this.stampFencingToken(entry);
    const committed = await this.raft.proposeAndWait(JSON.stringify(stamped));
    this.outboxManager.append(
      this.buildOutboxRecord(stamped, JSON.stringify(stamped), Number(committed.index), Number(committed.term)),
    );
  }

  /**
   * Wait until the local state machine has applied `index`.
   *
   * Commit and apply are two events. `submitCommand` resolves at commit — a
   * statement about the log — while raft-core applies one tick later. Measured on
   * a one-voter group: a proposal at index 2 returned in 0 ms with `lastApplied`
   * still 0 and the key absent, and the apply landed 200 ms after. A caller that
   * answers "written" at commit time makes the very next read a race it cannot see,
   * so the frame protocol waits here before it replies to a write.
   *
   * The poll is 2 ms because the wait is normally one tick; the deadline is
   * generous because a replica that never applies is a fault to report, not a
   * reason to hang.
   */
  async waitForApplied(index: number, timeoutMs = RaftGroup.APPLY_WAIT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.replica.lastAppliedIndex() < index) {
      if (Date.now() >= deadline) {
        throw new Error(
          `RaftGroup: entry ${index} committed on shard ${this.shardId} but the state machine ` +
            `stopped at ${this.replica.lastAppliedIndex()} for ${timeoutMs}ms`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  proposeAsync(entry: ApplyEntry): void {
    // Stamp before submitting, exactly like the synchronous paths, so a fenced
    // old primary cannot slip a write past the resource layer. The method stays
    // fire-and-forget (void): the async stamp is chained into the same promise
    // pipeline, and BOTH the submitted payload and the outbox record use the
    // stamped entry.
    this.stampFencingToken(entry)
      .then((stamped) =>
        this.raft.propose(JSON.stringify(stamped)).then((committed) => {
          this.outboxManager.append(
            this.buildOutboxRecord(stamped, JSON.stringify(stamped), Number(committed.index), Number(committed.term)),
          );
        }),
      )
      .catch((err: unknown) => {
        logger.error(
          `[RaftGroup] Async propose failed (shard ${this.shardId}): ${getErrorMessage(err)} ` +
            `| entry msgId=${entry.msgId}, type=${entry.type}`,
        );
        // M-05: Trigger health check callback on severe failure
        // (e.g., persistent disk full or Raft node crash)
        if (this._onHealthCheck) {
          this._onHealthCheck(`Async propose failed for entry msgId=${entry.msgId}`);
        }
      });
  }

  // ──────────────────────────────────────────
  //  Read path
  // ──────────────────────────────────────────

  /**
   * Install the engine's read evaluator. Request and response bytes are opaque
   * to the middleware: the same group can serve SQL, protobuf or a KV command
   * without the cluster knowing which.
   */
  setReadHandler(handler: EngineReadHandler): void {
    this._readHandler = handler;
  }

  /**
   * How this shard answers reads: through the engine handler, through a SQL port, or
   * through neither.
   *
   * One resolver for every read entry point, so `read()`, `readBytes()` and the
   * manager's `proposeRead()` cannot disagree about what this shard can do. The
   * disagreement — a proof taken for a group that could not read — is what IT-284
   * removed.
   */
  readPath(): ReadPath {
    return resolveReadPath(this.replica, Boolean(this._readHandler));
  }

  /**
   * Evaluate an opaque read against local applied state.
   *
   * Fails loudly when no engine handler is installed. Falling back to the
   * legacy SQL path would interpret engine bytes as a statement and turn a
   * missing registration into an apparently valid data error.
   */
  async readBytes(request: Buffer): Promise<Buffer> {
    const path = this.readPath();
    if (path.kind !== 'engine') {
      throw new ReadPathUnavailableError(this.shardId, 'no-read-handler');
    }
    return this._readHandler!(request);
  }

  async read(sql: string, params?: any[]): Promise<any[]> {
    // An installed engine read handler means the engine speaks its own opaque
    // wire format, not SQL. Falling through to the legacy SQL query would hand
    // a SQL string to an engine that cannot parse it and would silently bypass
    // the handler the operator installed. Fail loudly and point at readBytes;
    // with no handler installed the legacy SQL path is untouched.
    //
    // The SQL port is optional and structural, and it is called `sqlQuery` because
    // `EngineBackedReplica.query()` already takes opaque bytes: a replica that implements
    // neither is refused by name instead of producing `query is not a function` from a
    // cast. See `consensus/core/ReadPath.ts`.
    const path = this.readPath();
    if (path.kind !== 'sql') {
      throw new ReadPathUnavailableError(
        this.shardId,
        path.kind === 'engine' ? 'engine-handler-installed' : path.reason,
      );
    }
    // readBarrier removed: pgbench transactions write to SQLite directly
    // (through Raft propose), not through the Raft state machine, so barrier
    // would wait for entries that are never applied to the state machine.
    // For the new architecture: all writes go through Raft propose + waitForCommit,
    // and reads are local since the data is applied to local SQLite synchronously.
    return path.port.sqlQuery(sql, params);
  }

  /**
   * What this node can prove about its own freshness, or `null` if it can prove nothing.
   *
   * The proof is one instant: everything committed before `ts` is in this node's applied
   * state at `index`. Two roles answer it differently and both answers are total — a
   * leader's own commit index *is* current, so its closed timestamp is `now` with no
   * margin; a follower answers from the last message the leader sent it, minus the margin
   * `ClosedTimestamp.ts` documents.
   *
   * Extracted from `readBoundedStale` so the control plane can report the same number the
   * read path decides on. A second implementation of "what can this node prove" would be
   * free to disagree with the first, and an operator reading a status page would have no
   * way to tell which one was late.
   *
   * `null` and not a zeroed record: `ts: 0` is the epoch, which is a real instant, and a
   * reader could not distinguish "this node never heard from a leader" from "this node's
   * proof is ancient" — the two need different reactions.
   */
  async closedTimestamp(nowMs: number = this._clock.now()): Promise<ClosedTimestamp | null> {
    if (await this.isLeader()) {
      return { index: await this.raft.getCommitIndex(), observedAt: nowMs, ts: nowMs, marginMs: 0 };
    }
    return this.raft.getClosedTimestamp() ?? null;
  }

  /**
   * Read at a staleness the caller states, and report what was actually served.
   *
   * The two other ways to read are the leader's lease (`proposeRead`, which needs a
   * round of contact) and, on a follower, "read whatever this replica holds" — which
   * until IT-287 was a guess with no number attached. This one has a number: the
   * follower knows the newest index the leader had committed when it last spoke, and
   * the moment it learned that, so the read it serves is complete as of
   * `observedAt - margin`. The margin covers one heartbeat and one delivery; see
   * `ClosedTimestamp.ts`.
   *
   * `FollowerReadBarrier` (IT-178) is the policy, and this is the first wiring of it to
   * a real signal: a request without a bound is refused rather than quietly served, and
   * a request whose bound the node cannot meet is refused with both numbers in the
   * message. A leader is a special case of the same question — its own state is current,
   * so its closed timestamp is "now" and its staleness is zero, but the bound is still
   * required, because a mode named `bounded_stale` with no bound is a caller bug in
   * either role.
   *
   * The order is IT-284's: the read path is decided before anything is proven, so a
   * node that cannot speak SQL says so instead of reporting a staleness it never
   * measured.
   */
  async readBoundedStale(
    sql: string,
    params: any[] | undefined,
    options: {
      readonly maxStaleMs?: number;
      /** The caller's clock. Reported as `clockSkewMs`; never used to derive the bound. */
      readonly callerNowMs?: number;
      readonly queryId?: string;
    } = {},
  ): Promise<{ rows: any[]; witness: StalenessWitness }> {
    const path = this.readPath();
    if (path.kind !== 'sql') {
      throw new ReadPathUnavailableError(
        this.shardId,
        path.kind === 'engine' ? 'engine-handler-installed' : path.reason,
      );
    }

    // One clock, and it is this node's. The proof this read is judged against was stamped
    // by this process's tracker when a leader's message arrived here, so `nowMs` on the
    // option bag used to be the answer to the wrong question: it made the same policy a
    // different bound per caller, silently. Measured on `96aa176`: a caller 5 s behind was
    // served a 3 s-old proof under a 500 ms bound, and a caller 5 s ahead was refused the
    // same proof under a 5 s bound (issue #13, IT-308).
    //
    // The clock is the group's injected one rather than `Date.now()` for the same reason
    // the liveness stamps use it: it never goes backwards, so an NTP step cannot make a
    // proof look fresher than it is.
    const nodeNow = this._clock.now();
    // One answer, from one place: the same call the control plane reports, so the number
    // a status page shows is the number this read decides on.
    const closed = await this.closedTimestamp(nodeNow);

    // Constructed per call because the signal is per call: the barrier is a policy over
    // numbers, and the numbers are this node's answer at this moment. `now` is frozen at
    // the instant captured above, so `requiredTs` and the witness's `nowMs` are derived
    // from one reading of one clock rather than two readings of it. A caller that states
    // its own instant gets it back as `clockSkewMs`, the same field the frame's `verdict`
    // reports (IT-304); it is not an input to the arithmetic.
    const verdict = await new FollowerReadBarrier({ closedTimestamp: () => closed?.ts }, { now: () => nodeNow }).decide(
      {
        queryId: options.queryId ?? `shard-${this.shardId}@${nodeNow}`,
        groupId: String(this.shardId),
        nodeId: String(this.nodeId),
        mode: 'bounded_stale',
        ...(options.callerNowMs === undefined ? {} : { nowMs: options.callerNowMs }),
        maxStaleMs: options.maxStaleMs,
      },
    );
    const proved = verdict.witness;
    if (!verdict.allowed || proved?.closedTs === undefined || proved.requiredTs === undefined) {
      throw new BoundedStaleReadError(
        this.shardId,
        verdict.reason ?? 'E_CAPABILITY_GAP',
        verdict.detail,
        verdict.witness,
      );
    }
    // The verdict was reached by comparing `closed.ts`, so an allowed verdict means the
    // proof exists: the cast records that, rather than adding a branch nothing can take.
    const proof = closed as ClosedTimestamp;
    await this.waitForApplied(proof.index);
    const rows = await path.port.sqlQuery(sql, params);
    return {
      rows,
      witness: {
        mode: 'bounded_stale',
        // This node's instant, because it is the one the verdict was reached on. The
        // caller's stated clock, when there was one, is `clockSkewMs` below.
        nowMs: nodeNow,
        requiredTs: proved.requiredTs,
        closedTs: proved.closedTs,
        closedIndex: proof.index,
        // A duration on one clock, so it cannot be negative. The clamp stays because the
        // tracker's `observedAt` is stamped by the transport while `nodeNow` is the
        // group's monotonic reading, and a proof delivered in the same millisecond can
        // sit a fraction above it; `closedTs` and `nowMs` are both in this witness, so a
        // disagreement would still be visible rather than rounded away.
        stalenessMs: Math.max(0, nodeNow - proof.ts),
        marginMs: proof.marginMs,
        ...(proved.clockSkewMs === undefined ? {} : { clockSkewMs: proved.clockSkewMs }),
      },
    };
  }

  // ──────────────────────────────────────────
  //  EventBus fallback apply
  // ──────────────────────────────────────────

  applyFromEventBus(entry: ApplyEntry): boolean {
    return (this.replica as any).applyFromEventBus(entry);
  }

  // ──────────────────────────────────────────
  //  Raft message handling
  // ──────────────────────────────────────────

  /**
   * Legacy inbound hook for applications that wire `NodeTransport.onMessage`
   * themselves.
   *
   * @agentix-e/db-raft-core owns message routing: its transport hands every inbound
   * message to `RPCHandler`, notably `InstallSnapshot`, which it reassembles in
   * chunks and installs atomically. This method therefore does not forward
   * anything — an earlier version intercepted `InstallSnapshot` here and pushed
   * the reassembled bytes into `RaftAdapter.step()`, which is a no-op under
   * raft-core, so enabling that path *lost* snapshots instead of installing them.
   *
   * What it still does is the one thing only the application boundary can do:
   * note that a peer was heard from, which split-brain detection needs to tell a
   * partitioned node from a quiet one.
   */
  handleRaftMessage(msg: any): void {
    const from = msg?.from;
    if (from === undefined || from === null) return;
    this.reportPeerActivity(String(from));
  }

  // ──────────────────────────────────────────
  //  Status & utilities

  async isLeader(): Promise<boolean> {
    return await this.raft.isLeader();
  }

  /**
   * Force this node to act as the leader (bypasses Raft election).
   * Used by HA failover for 2-node stuck state.
   */
  setForceLeader(enabled: boolean): void {
    this.raft.setForceLeader(enabled);
  }

  /**
   * Trigger an immediate leader election (campaign) for this Raft group.
   * Delegates to the underlying RaftAdapter.campaign().
   * Used by the HA failover coordinator for direct election triggering.
   */
  async campaign(): Promise<void> {
    return await this.raft.campaign();
  }

  async getLeader(): Promise<number | null> {
    return await this.raft.getLeader();
  }

  async getTerm(): Promise<number> {
    return await this.raft.getTerm();
  }

  async getProgress(): Promise<Record<string, number>> {
    return await this.raft.getProgress();
  }

  /**
   * The entry this group's engine refused, or `null`.
   *
   * Delegated rather than cached: the adapter is the only object that sees the
   * apply callback, and a second copy of the fact could disagree with it.
   */
  getApplyFailure(): ApplyFailure | null {
    return this.raft.getApplyFailure();
  }

  getRaftAdapter(): RaftAdapter {
    return this.raft;
  }

  // ──────────────────────────────────────────
  //  Flexible quorum (E3)
  // ──────────────────────────────────────────

  /**
   * Check if a write quorum has been reached.
   * Uses the configured writeQuorum (default: majority = floor(total/2)+1).
   *
   * @param ackCount - Number of acknowledgments received
   * @param total - Total number of peer nodes in the group (excluding self)
   * @returns RaftGroupQuorumResult with quorum status and details
   */
  isQuorumReached(ackCount: number, total: number): RaftGroupQuorumResult {
    const required = total > 0 ? this.flexQuorum.writeQuorum : 1; // self-only
    const met = ackCount >= required;
    return {
      quorumMet: met,
      required,
      actual: ackCount,
      total,
      type: 'write',
    };
  }

  /**
   * Check if a read quorum has been reached.
   * Uses the configured readQuorum (default: 1 — allow stale reads).
   * For linearizable reads, use isCommitQuorumReached() instead.
   *
   * @param ackCount - Number of acknowledgments received
   * @param total - Total number of peer nodes in the group
   * @returns RaftGroupQuorumResult with quorum status and details
   */
  isReadQuorumReached(ackCount: number, total: number): RaftGroupQuorumResult {
    const required = total > 0 ? this.flexQuorum.readQuorum : 1;
    const met = ackCount >= required;
    return {
      quorumMet: met,
      required,
      actual: ackCount,
      total,
      type: 'read',
    };
  }

  /**
   * Check if a commit (linearizable read) quorum has been reached.
   * Uses the configured commitQuorum (default: majority).
   *
   * @param ackCount - Number of acknowledgments received
   * @param total - Total number of peer nodes in the group
   * @returns RaftGroupQuorumResult with quorum status and details
   */
  isCommitQuorumReached(ackCount: number, total: number): RaftGroupQuorumResult {
    const required = total > 0 ? this.flexQuorum.commitQuorum : 1;
    const met = ackCount >= required;
    return {
      quorumMet: met,
      required,
      actual: ackCount,
      total,
      type: 'commit',
    };
  }

  /**
   * Get the current flexible quorum configuration.
   */
  getFlexQuorumConfig(): FlexibleQuorumConfig {
    return { ...this.flexQuorum };
  }

  // ════════════════════════════════════════════════════════════════
  //  HA: Auto Failover (GAP 1)
  // ════════════════════════════════════════════════════════════════

  /**
   * Set a FencingManager instance for this Raft group.
   * The leader monitor will forward leader heartbeats to the fencing
   * manager on each poll interval to maintain the STONITH lease.
   *
   * Must be called BEFORE startLeaderMonitor().
   */
  setFencingManager(fm: import('../fencing/FencingManager').FencingManager): void {
    this._fencingManager = fm;
  }

  /**
   * Start the leader health monitor.
   *
   * Periodically checks whether the Raft group still has an active leader.
   * If the leader has been absent for longer than `electionTimeout * 2`,
   * triggers a new election by calling `campaign()` on the underlying raft node.
   *
   * Also forwards leader heartbeats to the FencingManager (if configured)
   * so that the STONITH lease can be maintained or renewed.
   *
   * @param intervalMs - How often to check (default: 2000ms)
   */
  startLeaderMonitor(intervalMs: number = 2000): void {
    if (this._leaderMonitorTimer) return;

    // C-02: Start active peer cleanup timer (every 10 seconds)
    this._activePeerCleanupTimer = setInterval(() => {
      this._cleanupActivePeers();
    }, 10_000);

    this._leaderMonitorTimer = setInterval(async () => {
      try {
        const node = (this.raft as any).node;
        if (!node) return;

        // Get current leader and term via the RaftAdapter's status API
        const st = await this.raft.getStatus();
        if (!st) return;

        // Track leader heartbeat — any non-null leader is considered healthy
        if (st.leader !== null && st.leader !== '0') {
          this._leaderHeartbeatTs = this._clock.now();

          // C-03: Only forward heartbeats with a term >= the last known term.
          // Reject heartbeats with a lower term — stale leaders should not
          // renew their FencingManager lease. This prevents a partitioned
          // leader from maintaining its STONITH protection.
          if (this._fencingManager) {
            const term = parseInt(st.term, 10) || 0;
            const leaderId = String(st.leader);
            if (term >= this._lastFencingTerm) {
              this._lastFencingTerm = term;
              this._fencingManager.receiveHeartbeat(this.shardId, term, leaderId);
            } else {
              logger.warn(
                `[RaftGroup] Rejecting stale heartbeat from term ${term} ` +
                  `(last known: ${this._lastFencingTerm}). Leader ${leaderId} may be stale.`,
              );
            }
          }
        }

        // Compute election timeout (ms) from config: electionTick * tickIntervalMs
        const config = (this.raft as any).config as RaftConfig | undefined;
        const electionTick = config?.electionTick ?? 10;
        const tickIntervalMs = config?.tickIntervalMs ?? 100;
        const electionTimeoutMs = electionTick * tickIntervalMs;
        const failoverTimeoutMs = Math.max(electionTimeoutMs * 2, 2000);

        // If no leader heartbeat within the failover window, trigger new election
        if (this._clock.now() - this._leaderHeartbeatTs > failoverTimeoutMs) {
          logger.warn(
            `[RaftGroup] Leader heartbeat timeout (shard ${this.shardId}, ` +
              `missed ${this._clock.now() - this._leaderHeartbeatTs}ms, ` +
              `timeout ${failoverTimeoutMs}ms). Triggering campaign.`,
          );

          // Use the underlying RaftNode.campaign() to start election
          if (typeof node.campaign === 'function') {
            await node.campaign();
          }
        }
      } catch (err: unknown) {
        logger.error(`[RaftGroup] Leader monitor error (shard ${this.shardId}): ${getErrorMessage(err)}`);
      }
    }, intervalMs);
  }

  /**
   * Stop the leader monitor. Safe to call when already stopped.
   */
  stopLeaderMonitor(): void {
    if (this._leaderMonitorTimer) {
      clearInterval(this._leaderMonitorTimer);
      this._leaderMonitorTimer = null;
    }
    if (this._activePeerCleanupTimer) {
      clearInterval(this._activePeerCleanupTimer);
      this._activePeerCleanupTimer = null;
    }
  }

  /**
   * Get the leader health status.
   *
   * Returns information about leader liveness, including whether the leader is
   * considered healthy, the time since last heartbeat, and the current term.
   *
   * A leader is considered "healthy" when:
   * - The underlying RaftAdapter reports a leader
   * - AND the leader heartbeat timestamp is within the failover window
   */
  async getLeaderHealth(): Promise<{
    healthy: boolean;
    lastHeartbeatMs: number;
    term: number;
    leaderId: string | null;
    leaderMonitorRunning: boolean;
  }> {
    const term = await this.raft.getTerm();
    const leaderId = await this.raft.getLeader();
    const config = (this.raft as any).config as RaftConfig | undefined;
    const electionTick = config?.electionTick ?? 10;
    const tickIntervalMs = config?.tickIntervalMs ?? 100;
    const failoverTimeoutMs = Math.max(electionTick * tickIntervalMs * 2, 2000);
    const now = this._clock.now();
    const timeSinceHeartbeat = now - this._leaderHeartbeatTs;

    // Healthy if: leader exists AND heartbeat within timeout
    const hasLeader = leaderId !== null;
    const heartbeatFresh = timeSinceHeartbeat <= failoverTimeoutMs;

    return {
      healthy: hasLeader && heartbeatFresh,
      lastHeartbeatMs: timeSinceHeartbeat,
      term,
      leaderId: leaderId !== null ? String(leaderId) : null,
      leaderMonitorRunning: this._leaderMonitorTimer !== null,
    };
  }

  /**
   * Report peer activity — records that we received a message from a peer.
   * Used by the split-brain detection and leader monitoring subsystems.
   *
   * Call this from `handleRaftMessage` (or from the transport layer) whenever
   * a Raft protocol message arrives from another node.
   *
   * @param peerId - The numeric peer ID (as string) that sent the message
   */
  reportPeerActivity(peerId: string): void {
    if (peerId === String(this.nodeId)) return; // skip self

    this._activePeers.add(peerId);
    this._activePeerTimestamps.set(peerId, this._clock.now());

    // If the message is from the current leader, also update heartbeat
    // Read the authoritative leader through the raft-core accessor (sync).
    const node = (this.raft as any).node;
    if (node && typeof node.getLeaderId === 'function') {
      const leaderId = node.getLeaderId();
      if (leaderId !== null && String(leaderId) === peerId) {
        this._leaderHeartbeatTs = this._clock.now();
      }
    }
  }

  /**
   * C-02: Cleanup stale active peers that have not been heard from
   * within `electionTimeout * 3` ms. Peers that disconnect from the
   * cluster should not remain in the active set indefinitely.
   */
  private _cleanupActivePeers(): void {
    const config = (this.raft as any).config as RaftConfig | undefined;
    const electionTick = config?.electionTick ?? 10;
    const tickIntervalMs = config?.tickIntervalMs ?? 100;
    const staleThresholdMs = electionTick * tickIntervalMs * 3;

    const now = this._clock.now();
    let removedCount = 0;
    for (const [peerId, lastSeen] of this._activePeerTimestamps) {
      if (now - lastSeen > staleThresholdMs) {
        this._activePeers.delete(peerId);
        this._activePeerTimestamps.delete(peerId);
        removedCount++;
      }
    }
    if (removedCount > 0) {
      logger.debug(
        `[RaftGroup] Cleaned up ${removedCount} stale active peers ` +
          `(threshold: ${staleThresholdMs}ms, remaining: ${this._activePeers.size})`,
      );
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  HA: Split-Brain Prevention (GAP 2)
  // ════════════════════════════════════════════════════════════════

  /**
   * What this node knows about its own quorum, and which channel told it.
   *
   * The acknowledgment ledger comes first because it is the only channel that is
   * fed by completed round trips: a leader that has lost its majority stops
   * completing sends, and the ledger empties without anyone having to remember to
   * clear it. The group's own message log is the fallback, for a deployment whose
   * host dispatches frames into `handleRaftMessage` and whose adapter is not
   * accounting for quorum.
   *
   * When neither exists the answer is `known: false` rather than a confident
   * "no". A voter list that is absent is not a voter list of one: counting a
   * missing set as `[self]` would have every isolated node claim a majority,
   * which is the direction that loses data.
   */
  majorityEvidence(): MajorityEvidence {
    const ledger = this.raft.getQuorumHealth?.() ?? null;
    if (ledger) {
      // `unheardPeers` names members other than this node, so the peers heard
      // from are the voter list minus this node minus the silent ones.
      return {
        known: true,
        inMajority: ledger.hasQuorum,
        source: 'quorum-ledger',
        size: ledger.size,
        majority: ledger.majority,
        heardFrom: Math.max(0, ledger.size - 1 - ledger.unheardPeers.length),
      };
    }

    const size = (this.raft as any).config?.peers?.length ?? 0;
    if (size === 0) {
      return { known: false, inMajority: false, source: null, size: 0, majority: 0, heardFrom: 0 };
    }

    // A cluster of one is a majority of itself — arithmetic, not contact.
    if (size === 1) {
      return { known: true, inMajority: true, source: 'membership', size: 1, majority: 1, heardFrom: 0 };
    }

    const majority = Math.floor(size / 2) + 1;
    const heardFrom = this._activePeers.size;
    return {
      known: true,
      inMajority: heardFrom + 1 >= majority,
      source: 'membership',
      size,
      majority,
      heardFrom,
    };
  }

  /**
   * Check whether this node is in the majority partition.
   *
   * `false` covers two different situations, and {@link majorityEvidence} is how
   * a caller tells them apart: the node measured a minority, or the node has no
   * channel that can measure anything. A caller whose next step is destructive
   * (entering read-only, dropping a fencing token) must ask for the evidence
   * rather than this boolean, because only one of the two is a finding about the
   * cluster.
   */
  isInMajority(): boolean {
    const evidence = this.majorityEvidence();
    return evidence.known && evidence.inMajority;
  }

  /**
   * Enter read-only mode.
   *
   * Sets a flag that prevents writes. In a minority partition, the Raft group
   * should degrade to read-only to avoid violating the consistency guarantees.
   *
   * If this node was the leader, it should also step down to allow the
   * majority partition to elect a new leader.
   */
  async enterReadOnlyMode(): Promise<void> {
    if (this._readOnly) return;

    this._readOnly = true;
    this._fencingState = 'minority';
    // Losing the quorum loses the right to write. Keeping the old token around
    // would let this node present a superseded position to a resource that has
    // not yet seen the new leader's write; dropping it makes the resource refuse
    // with "no token", which is the honest answer.
    this._fencingToken = null;
    logger.warn(
      `[RaftGroup] Entering read-only mode (shard ${this.shardId}). ` +
        `Minority partition detected. Writes will be rejected.`,
    );

    // If we're the leader, step down to avoid split-brain
    const isLeader = await this.raft.isLeader();
    if (isLeader) {
      try {
        const node = (this.raft as any).node;
        if (node && typeof node.stepDown === 'function') {
          await node.stepDown(5000);
          logger.info(`[RaftGroup] Leader stepped down due to minority partition (shard ${this.shardId})`);
        }
      } catch (err: unknown) {
        logger.error(
          `[RaftGroup] Failed to step down from minority partition (shard ${this.shardId}): ${getErrorMessage(err)}`,
        );
      }
    }
  }

  /**
   * Check whether the group is in read-only mode.
   */
  isReadOnly(): boolean {
    return this._readOnly;
  }

  /**
   * Perform a fencing request.
   *
   * The check answers two separate questions, and only one of them can be settled
   * here:
   *
   *   1. Is this node's own view current? Its term must not be behind a term the
   *      group has already observed. A node that is behind cannot mint a token —
   *      the quorum has moved on without it — and enters read-only.
   *   2. Is a majority reachable, and is there a channel that can say so? The
   *      answer comes from {@link majorityEvidence}: the adapter's acknowledgment
   *      ledger first, the group's own message log second, and "cannot answer"
   *      when neither exists. The third case used to be indistinguishable from a
   *      partition, which turned every node on a shared transport into a minority.
   *
   * When both hold, the fence mints a token from the term the group is in and the
   * index it has committed. The token is what the *resource* compares: it refuses
   * any write carrying a position below the highest it has accepted, which is the
   * only place a partitioned leader can actually be stopped. This check is not
   * that wall, and cannot be: the old primary's own answer is "yes".
   *
   * The check respects `_fencingInterval` to avoid excessive checks.
   *
   * @param force - If true, skip the interval throttle
   * @returns true if the fence succeeded and a token is held
   */
  async fencingRequest(force: boolean = false): Promise<boolean> {
    const now = this._clock.now();

    // Throttle: only check if enough time has passed since last check
    if (!force && now - this._lastFencingCheck < this._fencingInterval) {
      // Previous result still stands
      return !this._readOnly;
    }

    this._lastFencingCheck = this._clock.now();
    this._fencingState = 'fencing';

    // A term behind one already observed means the quorum has moved on: this node
    // is the old primary, and no amount of peer chatter makes it current again.
    const term = await this.raft.getTerm();
    if (term < this._lastFencingTerm) {
      logger.warn(
        `[RaftGroup] Fencing check FAILED (shard ${this.shardId}). ` +
          `Local term ${term} is behind the observed term ${this._lastFencingTerm}; ` +
          `refusing to mint a fencing token.`,
      );
      await this.enterReadOnlyMode();
      this._fencingState = 'minority';
      return false;
    }

    // Check whether a majority is reachable, and whether anything can prove it.
    const evidence = this.majorityEvidence();

    if (!evidence.known) {
      // No channel answered: this is not a partition, it is an absence of
      // evidence. Entering read-only here would report a minority that was never
      // observed, so the token is dropped (a node with no evidence has no right
      // to write) and the state names the gap instead.
      logger.warn(
        `[RaftGroup] Fencing check UNDECIDED (shard ${this.shardId}). ` +
          `No quorum ledger and no voter list, so a majority cannot be counted. ` +
          `No fencing token is minted.`,
      );
      this._fencingToken = null;
      this._fencingState = 'unknown';
      return false;
    }

    if (!evidence.inMajority) {
      logger.warn(
        `[RaftGroup] Fencing check FAILED (shard ${this.shardId}). ` +
          `Heard from ${evidence.heardFrom} of ${evidence.size} voters via ${evidence.source}; ` +
          `a majority needs ${evidence.majority}.`,
      );

      // Step down and enter read-only
      await this.enterReadOnlyMode();
      this._fencingState = 'minority';
      return false;
    }

    // We hold the quorum's position: mint the token the resource will compare.
    const commitIndex = await this.raft.getCommitIndex();
    this._fencingToken = mintFencingToken(term, commitIndex);
    this._lastFencingTerm = term;

    // We're in majority — ensure read-only is disabled
    this._readOnly = false;
    this._fencingState = 'normal';

    logger.debug(
      `[RaftGroup] Fencing check PASSED (shard ${this.shardId}). ` +
        `Active peers: ${this._activePeers.size}, token: ${term}/${commitIndex}`,
    );

    return true;
  }

  /**
   * The token minted by the last successful fence, or null when this node has no
   * right to write.
   *
   * An engine attaches it to every write it sends to the resource; the resource
   * keeps the highest it has seen and refuses anything below it.
   */
  getFencingToken(): FencingToken | null {
    return this._fencingToken;
  }

  /**
   * Get the split-brain status summary.
   *
   * `connectedPeers` and `inMajority` are read from the same evidence the fence
   * uses, so a status reader cannot see a peer count from one channel next to a
   * majority verdict from another. `evidence` is the whole answer, including the
   * case where no channel could answer — the boolean alone cannot express it.
   */
  getSplitBrainStatus(): {
    inMajority: boolean;
    evidence: MajorityEvidence;
    readOnly: boolean;
    connectedPeers: number;
    totalPeers: number;
    fencingState: string;
    fencingToken: FencingToken | null;
  } {
    const evidence = this.majorityEvidence();

    return {
      inMajority: evidence.known && evidence.inMajority,
      evidence,
      readOnly: this._readOnly,
      connectedPeers: evidence.heardFrom,
      totalPeers: evidence.size,
      fencingState: this._fencingState,
      fencingToken: this._fencingToken,
    };
  }

  /**
   * Get the set of active peer node IDs.
   */
  getActivePeers(): string[] {
    return Array.from(this._activePeers);
  }

  /**
   * Clear the active peer tracking (e.g., after a network partition heals).
   * Peers will be re-added as messages arrive.
   */
  clearActivePeerTracking(): void {
    this._activePeers.clear();
  }

  // ════════════════════════════════════════════════════════════════
  //  Stop / Cleanup (updated with HA resources)
  // ════════════════════════════════════════════════════════════════

  stop(): void {
    this._stopped = true;
    this.stopLeaderMonitor();
    this.raft.stop();
  }
}
