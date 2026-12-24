/**
 * The cluster control port: C-11 … C-16 answered from a live Raft cluster.
 *
 * `@agentix-e/db-node/control` declares what each endpoint promises; this module
 * is the only place those promises meet a real `RaftGroupManager`. It holds no
 * state of its own — every answer is read from the group at the moment of the
 * request, because a cached commit index is a historical claim dressed as a
 * current one.
 *
 * Four decisions are worth stating, because each of them is a place where an
 * adapter could have been more agreeable and less true:
 *
 *   1. **Unobservable positions are `null`, not `0`.** A follower has no per-peer
 *      view, and index 0 is a real position (the empty log). Reporting zero would
 *      make "cannot see" and "sees nothing" the same number.
 *   2. **`partitioned` is answered only where it can be proved.** A leader holds
 *      the acknowledgment ledger and can say "I can no longer commit"; a
 *      follower cannot, and reports `null`. The ledger is the same evidence
 *      `RaftGroup.isInMajority()` now reads, but this port asks it directly:
 *      `isInMajority()` answers a boolean, and the endpoint needs the third
 *      answer — "this node is not a leader, so it has no ledger" — to know when
 *      to report `null` instead.
 *   3. **A checkpoint that wrote nothing says so.** `trySnapshot()` is a no-op
 *      when nothing has been applied since the last snapshot, and `taken: false`
 *      is the difference between "a boundary exists" and "a boundary was made".
 *   4. **An aggregate checkpoint reports the minimum boundary.** With no group
 *      named, every group is checkpointed and the answer is the lowest boundary
 *      any of them reached — the only value that is true of all of them, and the
 *      same rule the projection watermark uses.
 *
 * Names are the caller's: raft ids are numbers and the control plane speaks
 * strings. `members` translates one to the other; without it the adapter uses
 * `node-<raftIndex>`, which is the naming `RaftGroupManager` already uses
 * internally when no topology is installed.
 *
 * @module @agentix-e/db-cluster
 */

import type {
  CheckpointReport,
  ClusterPort,
  GroupClosedTimestamp,
  GroupDetail,
  GroupSummary,
  LeaderInfo,
  ReplicaInfo,
  ReplicaProgress,
} from '@agentix-e/db-node/control';

import type { RaftGroup } from '../../consensus/core/RaftGroup.js';
import type { RaftGroupManager } from '../../consensus/core/RaftGroupManager.js';
import { runLinearizabilityDrill } from '../../consistency/LinearizabilityDrill.js';
import { runSnapshotEnvelopeDrill } from '../../snapshot/SnapshotDrill.js';
import { PartitionController, type PartitionSeam } from './PartitionController.js';
import { runBurstDrill, runPersistenceDrill, type DrillWrite } from './WriteDrills.js';

/** The slice of the manager this adapter reads. Structural, so a host can narrow it. */
export type ClusterControlManager = Pick<
  RaftGroupManager,
  'getLocalShardIds' | 'getGroup' | 'getPeerDataPorts' | 'getLocalDataPort'
>;

/** What a host may supply on top of the manager. */
export interface ClusterControlOptions {
  /** The manager whose groups are reported. */
  readonly manager: ClusterControlManager;
  /**
   * Translate a group's raft ids into the names the caller uses.
   *
   * `raftIndices` is the group's member set in the order the names must come
   * back in, so a host can look each index up in its own directory. A returned
   * array that is shorter than the input falls back to `node-<index>` for the
   * missing entries rather than dropping the replica from the answer.
   */
  readonly members?: (groupId: string, raftIndices: readonly number[]) => readonly string[];
  /** The pid a client should see for this node; defaults to this process. */
  readonly pid?: number | null;
  /**
   * The size of the envelope a checkpoint wrote, when the host can measure it.
   * Absent means the endpoint reports `null` bytes rather than a guessed number.
   */
  readonly snapshotBytes?: (groupId: string) => number | null;
  /**
   * A host-defined restore state for one group, e.g. `in-progress` while a
   * snapshot is being assembled. Absent means `unknown`.
   */
  readonly restoreState?: (groupId: string) => string;
  /**
   * The snapshot envelope this node would restore from, when the host can hand it
   * over. Absent means the snapshot drill synthesizes an envelope of the current
   * version and says so in its detail; it never writes to the host's file.
   */
  readonly readSnapshot?: () => Buffer | null;
  /**
   * The partition seam for a group, when its transport can cut a link (C-17/C-18).
   *
   * Absent means C-17/C-18 are not offered at all, which is the honest answer for a
   * host whose transport has no sockets to cut (an in-process shared transport):
   * the endpoint is then a capability gap the control plane reports as one, rather
   * than a partition that is installed somewhere and cuts nothing.
   */
  readonly partitions?: (groupId: string) => PartitionSeam | null;
  /**
   * The write seam C-21 and C-22 measure, when the host can name a log position.
   *
   * Absent means the two drills are not offered at all, for the same reason
   * `partitions` is: their reports are statements about log indices, and a host
   * that cannot say where an acknowledged write landed can only produce a report
   * that looks like a measurement and is not one. It is the *engine's* callback, not
   * this package's: the drills never learn what commits the payload.
   */
  readonly writes?: DrillWrite;
  /**
   * How long C-22 may wait for the apply side before taking its boundary anyway.
   *
   * Defaults to five seconds. A node whose apply loop is behind is waited for,
   * because a boundary covers what has been applied; a node whose apply loop has
   * stopped is not waited on forever, because an endpoint that never answers is not
   * a measurement. When the wait expires the checkpoint reports `taken: false` on its
   * own terms and the drill carries on.
   */
  readonly settleTimeoutMs?: number;
}

/**
 * How often the persistence drill re-reads progress while waiting for the apply side.
 *
 * Two numbers decide this, and the larger one wins. The budget is divided by it to
 * get the attempt count, so a smaller poll is a finer wait; and the test runner
 * treats a loop that runs more than a hundred times its dry-run count as
 * non-terminating, so a loop whose full run is a thousand iterations is recorded as
 * `Hit limit reached` rather than as a failing test. At 50 ms a 5 s budget is a
 * hundred attempts — under that heuristic — and a healthy node still waits zero
 * polls, because the first read finds nothing behind.
 */
const SETTLE_POLL_MS = 50;

/** A group's membership, as the adapter needs it. */
interface GroupMembers {
  readonly self: number | null;
  readonly voters: readonly number[];
  readonly learners: readonly number[];
}

/** The control port, every member implemented. */
export function clusterControlPort(options: ClusterControlOptions): ClusterPort {
  const { manager } = options;

  const nameOf = (groupId: string, index: number, members: readonly number[]): string =>
    nameOfMember(options, groupId, index, members);

  const membersOf = (group: RaftGroup): Promise<GroupMembers> => membersOfGroup(group);

  /**
   * Every id the group knows about, voters first and learners after.
   *
   * The two sets are disjoint by construction — Raft promotes a learner by
   * removing it from one list and adding it to the other — so no de-duplication
   * is attempted. A duplicate would be a defect worth seeing, not hiding.
   */
  const allMembers = (members: GroupMembers): readonly number[] => [...members.voters, ...members.learners];

  /**
   * The local groups, as `[shardId, group]` pairs.
   *
   * `getLocalShardIds()` and `getGroup()` read the same map and nothing can run
   * between them, so the pair is always complete. Re-checking that on every call
   * site would add branches that cannot be taken; the assertion states the
   * invariant once instead.
   */
  const localGroups = (): ReadonlyArray<readonly [number, RaftGroup]> =>
    manager.getLocalShardIds().map((shardId) => [shardId, manager.getGroup(shardId)!] as const);

  const liveGroup = (groupId: string): RaftGroup | undefined => liveGroupOf(manager, groupId);

  /**
   * The group's closed timestamp in the shape the control plane publishes.
   *
   * Empty object rather than `{ closedTimestamp: undefined }`: the field is absent on the
   * wire when the node cannot answer, and a key set to `undefined` disappears from JSON
   * anyway — returning the record makes that behaviour explicit instead of leaving it to
   * `JSON.stringify`.
   */
  const closedTimestampOf = async (live: RaftGroup): Promise<{ closedTimestamp?: GroupClosedTimestamp }> => {
    const closed = await live.closedTimestamp();
    if (closed === null) return {};
    return {
      closedTimestamp: {
        closedTs: closed.ts,
        closedIndex: closed.index,
        observedAt: closed.observedAt,
        marginMs: closed.marginMs,
      },
    };
  };

  const groups = async (): Promise<readonly GroupSummary[]> => {
    const summaries: GroupSummary[] = [];
    for (const [shardId, live] of localGroups()) {
      const groupId = String(shardId);
      const members = await membersOf(live);
      const ids = allMembers(members);
      const progress = await progressOf(live);
      const leader = await live.getLeader();
      summaries.push({
        groupId,
        replicas: ids.map((id) => nameOf(groupId, id, ids)),
        leaderId: leader === null ? null : nameOf(groupId, leader, ids),
        term: await live.getTerm(),
        commitIndex: progress.commit,
        ...(await closedTimestampOf(live)),
      });
    }
    return summaries;
  };

  const group = async (groupId: string): Promise<GroupDetail | null> => {
    const live = liveGroup(groupId);
    if (!live) return null;

    const members = await membersOf(live);
    const ids = allMembers(members);
    const progress = await progressOf(live);
    const leader = await live.getLeader();
    const leaderId = leader === null ? null : nameOf(groupId, leader, ids);
    const self = members.self;
    const isLeader = await live.isLeader();

    const replicas: ReplicaProgress[] = [];
    if (self !== null) {
      replicas.push({
        replicaId: nameOf(groupId, self, ids),
        // A node holds every entry in its own log, so its own match index is
        // its last log index. `nextIndex` is a leader-side bookkeeping value
        // for a *peer*; for itself there is nothing to send.
        matchIndex: progress.lastLog,
        nextIndex: null,
        appliedIndex: progress.applied,
        state: isLeader ? 'leader' : 'follower',
      });
    }
    // A follower has no per-peer view at all; a leader does, and only a leader's
    // numbers are worth reporting.
    const peerProgress = await live.getRaftAdapter().getPeerProgress();
    for (const id of ids) {
      if (id === self) continue;
      const observed = peerProgress[id];
      replicas.push({
        replicaId: nameOf(groupId, id, ids),
        matchIndex: observed ? observed.match : null,
        nextIndex: observed ? observed.next : null,
        // No node observes another node's applied index: replication is a
        // statement about the log, and applying is local.
        appliedIndex: null,
        state: 'peer',
      });
    }

    return {
      groupId,
      leaderId,
      term: await live.getTerm(),
      commitIndex: progress.commit,
      appliedIndex: progress.applied,
      // Not derived from `appliedIndex < commitIndex`: a node that is behind and a
      // node that has stopped both show the same gap, and only this record says
      // which one the reader is looking at.
      applyFailure: live.getApplyFailure(),
      ...(await closedTimestampOf(live)),
      replicas,
    };
  };

  const leader = async (groupId: string): Promise<LeaderInfo | null> => {
    const live = liveGroup(groupId);
    if (!live) return null;

    const members = await membersOf(live);
    const ids = allMembers(members);
    const leaderId = await live.getLeader();
    const term = await live.getTerm();
    // Only a leader holds the acknowledgment ledger, so only a leader can prove
    // it can no longer commit. A follower's ledger is empty by construction —
    // it receives entries rather than requesting them — and reporting that as a
    // partition would turn every healthy follower into an alarm.
    const partitioned = await quorumVerdict(live, members.voters, leaderId);
    if (leaderId === null) {
      // No leader is a fact, not an error: an election is in progress or the
      // node is in a minority. Reporting a stale leader would send clients to a
      // node that will refuse their writes.
      return { leaderId: null, leaderPort: null, term, partitioned };
    }
    const port =
      leaderId === members.self ? manager.getLocalDataPort() : (manager.getPeerDataPorts().get(leaderId) ?? 0);
    return {
      leaderId: nameOf(groupId, leaderId, ids),
      // Port 0 is what a manager reports when the host published no data port;
      // a client cannot connect to it, so it is reported as absent.
      leaderPort: port > 0 ? port : null,
      term,
      partitioned,
    };
  };

  const replicas = async (): Promise<readonly ReplicaInfo[]> => {
    const list: ReplicaInfo[] = [];
    for (const [shardId, live] of localGroups()) {
      const groupId = String(shardId);
      const members = await membersOf(live);
      const ids = allMembers(members);
      const progress = await progressOf(live);
      const term = await live.getTerm();
      const isLeader = await live.isLeader();
      const self = members.self;
      list.push({
        groupId,
        nodeId: self === null ? 'node-unknown' : nameOf(groupId, self, ids),
        pid: options.pid === undefined ? process.pid : options.pid,
        role: isLeader ? 'leader' : 'follower',
        term,
        appliedIndex: progress.applied,
        restore: options.restoreState?.(groupId) ?? 'unknown',
      });
    }
    return list;
  };

  const checkpoint = async (groupId?: string): Promise<CheckpointReport | null> => {
    // The filter compares the name the caller gave with the name this node would
    // print for the group, which is the same rule `shardIdOf` applies: `"01"` is
    // not `"1"`, and a name no group prints is absent rather than "every group".
    const shards = groupId === undefined ? localGroups() : localGroups().filter(([id]) => String(id) === groupId);

    let taken = false;
    let boundary = Number.POSITIVE_INFINITY;
    let term = 0;
    let bytes: number | null = null;
    // Empty rather than `null` so the tie-break below can compare against it
    // without a special case: no group id sorts after the empty string, so the
    // first group that sets a boundary always wins it.
    let reported = '';

    for (const [shardId, live] of shards) {
      const id = String(shardId);
      const before = live.readSnapshotMeta();
      await live.trySnapshot();
      const after = live.readSnapshotMeta();
      // A snapshot "fired" only when the boundary moved. A group whose last
      // applied entry is already inside the snapshot writes nothing, and
      // `trySnapshot()` swallowing that case is exactly why the comparison is
      // here rather than in a try/catch.
      const fired = after !== null && (before === null || after.lastIncludedIndex > before.lastIncludedIndex);
      taken = taken || fired;

      const held = after?.lastIncludedIndex ?? (await progressOf(live)).applied;
      // Lowest boundary wins, so the report is a position every covered group has
      // reached. On a tie the lowest group id wins as well, because otherwise the
      // term and the byte count would be whichever group the map happened to
      // yield last — and two nodes answering the same request would disagree
      // about a number neither of them can explain.
      if (held < boundary || (held === boundary && Math.sign(id.localeCompare(reported)) === -1)) {
        boundary = held;
        // The term at the boundary, not the group's current one: a checkpoint's
        // index and term are a pair, and mixing them would report a position the
        // snapshot never covered.
        term = after?.lastIncludedTerm ?? (await live.getTerm());
        bytes = options.snapshotBytes?.(id) ?? null;
        reported = id;
      }
    }

    // A named group that this node does not own is absent, not an empty report:
    // the endpoint answers 404 from this `null`.
    if (groupId !== undefined && reported === '') return null;

    return {
      taken,
      appliedIndex: Number.isFinite(boundary) ? boundary : 0,
      term,
      bytes,
      boundaryGroupId: reported === '' ? null : reported,
    };
  };

  const positions = async (): Promise<Readonly<Record<string, number>>> => {
    const map: Record<string, number> = {};
    for (const [shardId, live] of localGroups()) {
      const progress = await progressOf(live);
      map[String(shardId)] = progress.commit;
    }
    return map;
  };

  return {
    groups,
    group,
    leader,
    replicas,
    checkpoint,
    positions,
    verifyLinearizability: (input) => runLinearizabilityDrill(input),
    verifySnapshot: () => runSnapshotEnvelopeDrill({ read: options.readSnapshot }),
    ...(options.partitions === undefined ? {} : partitionMembers(options)),
    ...(options.writes === undefined
      ? {}
      : drillMembers(manager, { write: options.writes, checkpoint }, options.settleTimeoutMs ?? 5_000)),
  };
}

/**
 * C-21/C-22, bound to the host's write seam and this node's own checkpoint.
 *
 * The defaults repeat the control surface's (1 000 × 64, 200 commits and 5
 * boundaries) because `BurstOptions` and `PersistenceOptions` are optional per
 * field: a caller that drives the port directly gets the same drill the endpoint
 * would have run.
 *
 * A boundary covers what this node has **applied**, not what it has committed, so
 * the drill waits for the apply side to catch up before asking for one. Skipping
 * that wait measures apply lag rather than durability: on a healthy single node the
 * four commits C-22 takes by default are acknowledged before the apply loop has seen
 * them, and every checkpoint would report `taken: false` for a host that is working
 * correctly.
 *
 * The wait has a deadline, and the deadline is written as a **count**, not as a
 * clock: `settleTimeoutMs / SETTLE_POLL_MS` attempts, each one sleep and one read.
 * The first version polled `while (Date.now() < deadline)`, and a mutation of that
 * loop — an emptied body, a widened comparison, an unconditional retry — produced
 * not a wrong report but a loop no timer could interrupt, so the case that would
 * have objected never returned and the runner recorded `timeout`. A counted loop
 * cannot fail that way: any mutation of it either finishes the attempts early or
 * runs all of them and returns, and both answers reach an assertion.
 */
function drillMembers(
  manager: ClusterControlManager,
  seams: {
    readonly write: DrillWrite;
    readonly checkpoint: (groupId?: string) => Promise<{ readonly taken: boolean } | null>;
  },
  settleTimeoutMs: number,
): Pick<ClusterPort, 'verifyBurst' | 'verifyPersistence'> {
  /** How many polls the budget buys; at least one, so a zero budget still looks once. */
  const attempts = Math.max(1, Math.ceil(settleTimeoutMs / SETTLE_POLL_MS));

  /** Wait until every local group has applied what it committed, or give up. */
  const settle = async (): Promise<void> => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const behind = await Promise.all(
        manager.getLocalShardIds().map(async (shardId) => {
          const live = manager.getGroup(shardId)!;
          const progress = await progressOf(live);
          return progress.applied < progress.commit;
        }),
      );
      if (!behind.includes(true)) return;
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    }
  };

  return {
    verifyBurst: (burst) =>
      runBurstDrill({
        operations: burst.operations ?? 1_000,
        concurrency: burst.concurrency ?? 64,
        write: seams.write,
      }),
    verifyPersistence: (persist) =>
      runPersistenceDrill({
        commits: persist.commits ?? 200,
        checkpoints: persist.checkpoints ?? 5,
        write: seams.write,
        checkpoint: async () => {
          await settle();
          return seams.checkpoint();
        },
      }),
  };
}

/**
 * C-17/C-18, bound to a `PartitionController` over this node's own groups.
 *
 * The topology is read per request, not captured: a partition injected before a
 * member joined must not resolve a name against a stale member list, and a name
 * that has since left must be refused rather than translated to an id this node no
 * longer has a link to.
 */
function partitionMembers(options: ClusterControlOptions): Pick<ClusterPort, 'injectPartition' | 'removePartition'> {
  const { manager } = options;
  const seamOf = options.partitions!;

  const controller = new PartitionController({
    topologyOf: async (groupId) => {
      const live = liveGroupOf(manager, groupId);
      if (!live) return null;
      const members = await membersOfGroup(live);
      const ids = [...members.voters, ...members.learners];
      const names = ids.map((index) => nameOfMember(options, groupId, index, ids));
      const self = members.self ?? -1;
      return {
        self: { id: self, name: nameOfMember(options, groupId, self, ids) },
        members: ids.map((id, at) => ({ id, name: names[at]! })),
      };
    },
    seamOf: (groupId) => (liveGroupOf(manager, groupId) ? seamOf(groupId) : null),
  });

  return {
    // Three arguments, always: `inject` reads `undefined` as "no expiry", which is
    // exactly what an absent `durationMs` means, so the branch that chose between
    // two call shapes chose the same call.
    injectPartition: (request) => controller.inject(request.groupId, request.targets, request.durationMs),
    removePartition: (partitionId) => controller.remove(partitionId),
  };
}

/**
 * A group's membership, read from the adapter at the moment of the request.
 *
 * Module-level rather than a closure because the partition controller needs the
 * same answer and a second implementation would drift: the control plane's idea of
 * who a group's members are is one fact, and two readings of it would let C-13 and
 * C-17 disagree about the same cluster.
 */
async function membersOfGroup(group: RaftGroup): Promise<GroupMembers> {
  const adapter = group.getRaftAdapter();
  const membership = await adapter.getMembership();
  return {
    self: adapter.getNodeId(),
    voters: membership.voters,
    learners: membership.learners,
  };
}

/** The caller's name for one raft id, or `node-<id>` when the host cannot name it. */
function nameOfMember(
  options: ClusterControlOptions,
  groupId: string,
  index: number,
  members: readonly number[],
): string {
  // `indexOf` answers -1 for a member the group does not have, and `[-1]` is
  // `undefined`, which the type check below refuses — so the guard that used to
  // stand in front of the lookup was the lookup's own answer.
  const named = options.members?.(groupId, members)[members.indexOf(index)];
  if (typeof named === 'string' && named.length > 0) return named;
  return `node-${index}`;
}

/**
 * The group a control-plane name names, or `undefined`.
 *
 * A name this node cannot read and a group it does not own are the same answer to
 * a caller — absent — so both are resolved here. Four separate
 * `if (shardId === null) return null` guards each had to be paired with the
 * `getGroup` call behind them, and a mutant that deleted the guard changed
 * nothing: `getGroup(null)` reads the same map with a key no group has. One
 * resolution states the rule; four were a rule and three restatements of it.
 */
function liveGroupOf(manager: ClusterControlManager, groupId: string): RaftGroup | undefined {
  const shardId = shardIdOf(groupId);
  return shardId === null ? undefined : manager.getGroup(shardId);
}

/**
 * The manager's numeric group id for a control-plane string, or `null`.
 *
 * Only the canonical decimal form maps. `"01"`, `"1e0"`, `"+1"` and `" 1"` all
 * parse to the same number under `Number()`, and accepting them would let two
 * different URLs name one group while a third name of the same group 404s —
 * a cache key that is not a key.
 */
function shardIdOf(groupId: string): number | null {
  if (!/^(0|[1-9][0-9]*)$/.test(groupId)) return null;
  const id = Number(groupId);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * Whether this node can prove it can no longer commit, or `null` if it cannot tell.
 *
 *   - **No leader**: nothing to ask. `leaderId === null` already says so.
 *   - **A single-voter group**: the majority is this node, so a leader always has
 *     it. No ledger is needed to prove that.
 *   - **A leader of a larger group**: its acknowledgment watchdog is the ledger,
 *     and it is the only node that has one — a follower answers the leader rather
 *     than asking its peers, so its watchdog is empty by construction and its
 *     silence is not evidence of a partition.
 */
async function quorumVerdict(
  group: RaftGroup,
  voters: readonly number[],
  leaderId: number | null,
): Promise<boolean | null> {
  if (leaderId === null) return null;
  if (!(await group.isLeader())) return null;
  if (voters.length <= 1) return false;
  const health = group.getRaftAdapter().getQuorumHealth();
  return health === null ? null : !health.hasQuorum;
}

/**
 * A group's positions, with the empty answer filled in once.
 *
 * `getProgress()` returns `{}` for a group whose node has not started, and the
 * three positions are read on almost every endpoint. Normalising in one place
 * keeps the default visible exactly once: a group that has not started reports
 * the empty log, not `undefined`.
 */
async function progressOf(group: RaftGroup): Promise<{ commit: number; applied: number; lastLog: number }> {
  const raw = await group.getProgress();
  return { commit: raw.commit ?? 0, applied: raw.applied ?? 0, lastLog: raw.lastLog ?? 0 };
}
