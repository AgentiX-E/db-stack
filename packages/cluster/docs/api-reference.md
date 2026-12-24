# db-cluster API Reference

`@agentix-e/db-cluster` is a Raft-based consensus and sharding middleware. It
never touches a database directly: a replica is anything that implements
`IShardReplica` (apply an entry, take a snapshot, install one), so PostgreSQL,
SQLite, an LSM tree or an in-memory map all plug into the same consensus core.

Everything below is the package root's export surface — `src/index.ts`. Every
heading on this page is checked against that surface by
`scripts/check-docs-api.mjs` on every CI run, and every exported value must be
mentioned here for the gate to pass. The four classes this page used to
document — `RaftCluster`, `ClusterConfig`, `FencingToken` and `ITransport` —
were never written; the check exists because a reference page is a promise about
the package.

The published subpaths are documented in their own places: `./testing` in
[testing.md](./testing.md), and `./raft`, `./transport` and `./storage` re-export
`RaftAdapter`, `RaftTcpTransport` and `SqliteStorage`, each documented below.

## How the pieces fit

```
 your engine ──► IShardReplica ◄── RaftGroup ◄── RaftAdapter ──► raft-core
                     ▲                 ▲                            │
                     │                 │                            ▼
              ShardStateMachine   RaftGroupManager  ◄── RaftTcpTransport / NodeTransport
                                       │
                                  one group per shard
```

`RaftGroupManager` owns one `RaftGroup` per local shard, each group wrapping a
`RaftAdapter` (the embedded Raft core node, a patched fork of `@maboke123/raft-core` 0.2.1) around an `IShardReplica`. A
transport carries `RaftMessage`s between nodes; storage persists the log.

## Consensus core

### `RaftAdapter`

The wrapper around the embedded Raft core's `RaftNode`. It normalises the
upstream API, proxies the transport so it can be swapped or observed, and adds
the queries this middleware needs — retained log length, log bounds, log
entries, membership, peer progress — that the upstream node does not expose
directly.

```typescript
class RaftAdapter {
  constructor(config: RaftConfig);
  init(
    applyHandler?: (data: string, index?: number, term?: number) => void | Promise<void>,
    tcpConfig?: RaftTcpTransportConfig,
    sharedTransport?: SharedTransport,
  ): Promise<void>;
  setApplicationSnapshotHandlers(handlers: {
    takeSnapshot?: (boundaryIndex: number) => Buffer | Promise<Buffer>;
    installSnapshot?: (data: Buffer) => void | Promise<void>;
    appliedIndex?: () => number | Promise<number>;
  }): void;
  propose(data: string): Promise<{ index: string; term: string }>;
  proposeAndWait(data: string): Promise<{ index: string; term: string }>;
  isLeader(): Promise<boolean>;
  getLeader(): Promise<number>;
  getTerm(): Promise<number>;
  campaign(): Promise<void>;
  transferLeadership(targetNodeId: string): Promise<void>;
  getCommitIndex(): Promise<number>;
  getAppliedIndex(): Promise<number>;
  getRetainedLogLength(): Promise<number>;
  getLogBounds(): Promise<{ firstIndex: number; lastIndex: number; lastTerm: number }>;
  getLogEntries(fromIndex: number, limit?: number): Promise<ApplyEntry[]>;
  getMembership(): Promise<Membership>;
  addServer(nodeId: number, address: string, asLearner?: boolean): Promise<MembershipChangeResult>;
  promoteServer(nodeId: number): Promise<MembershipChangeResult>;
  removeServer(nodeId: number): Promise<MembershipChangeResult>;
  getPeerProgress(): Promise<Record<number, { next: number; match: number }>>;
  getQuorumHealth(): QuorumHealth;
  getApplyFailure(): ApplyFailure | null;
  partitionSeam(): PartitionSeam | null;
  readBarrier(): Promise<ReadProof>;
  stop(): Promise<void>;
  releaseResources(): Promise<void>;
}
```

`getLogBounds()` returns `null` for an empty log; `getLogEntries()` clamps its
lower bound, returns an empty slice past the head, and returns an empty slice
rather than throwing when compaction lands mid-read — a learner pulling entries
must be able to tell "nothing there yet" from "I lost the race".

`readBarrier()` answers whether this node may serve a read from its own state:

```ts
type ReadProof =
  | { proven: true; index: number }
  | { proven: false; reason: 'no-lease' | 'forced-leader' | 'no-members' | 'not-leader' | 'no-quorum' };
```

`proven` is returned only when a lease is configured (`readLeaseMs`), this node is the leader,
and a majority answered it inside that lease; `index` is the commit index the caller must have
applied before reading. The five absences are separate facts because a caller that logs, alerts
or routes on the failure needs to tell them apart: `no-lease` is a deployment that never asked
for a proof, `not-leader` is a role, `no-quorum` is a loss of contact, `no-members` is a node
that does not know who would answer, and `forced-leader` is an operator who replaced the
argument with a decision.

The lease is bounded by the **shortest** election timeout — `electionTick × tickIntervalMs`,
less one tick for the round trip between a follower resetting its timer and this node seeing
the answer — not by the contact window `getQuorumHealth()` reports, which is the longest.
The two are different questions: contact says "routing here will work", a lease says "nobody
else can have been elected". A configured value above the ceiling is clamped and appears in
`getIgnoredSettings()` with the arithmetic that produced it.

Before IT-281 this method returned `undefined` unconditionally and three user documents
described it as a quorum round trip it never performed.

`init()` ends with a check the adapter can only make with the application's help:
that the engine's state is where Raft says the node is. The optional
`appliedIndex` provider is what makes it possible. A node whose engine is behind
the log is refused with `FAILED_PRECONDITION`, naming both positions and the width
of the hole, because the entries in it are applied without reaching the
application and are already compacted out of the log — the node would answer reads
out of a hole, and no later replay could fill it. Without a provider the check
covers the one case the handler table decides on its own: a snapshot exists in
storage, the application registered `takeSnapshot`, and no `installSnapshot` was
registered to receive the state. `getStatus()` reports `applicationApplied` and
`appliedGap` for monitoring; both are `null` when no provider is registered,
because "not published" is not "zero".

### When the engine refuses an entry

Raft's contract for an application that throws from `apply` is fail-stop, and this
adapter implements it: the entry is not marked applied, the apply loop ends, and every
later write is answered with `Node is not started`. Continuing would be worse — the
next entry would be applied over a state the engine refused to advance, so every
position after it would be a claim the node cannot support.

What fail-stop does not give you is evidence. The library's `FatalError` carries a
message and no position, and `appliedIndex < commitIndex` is exactly what a node that
is merely behind looks like. `getApplyFailure()` closes that gap: it returns
`{ index, term, message, at }` for the first entry the engine refused, or `null` when
there is nothing to report. `getStatus().applyFailure` carries the same record, and
C-12 reports it per group, so a reader of `/control/cluster/groups/{id}` can tell
"behind" from "stopped" without reading logs.

The record is per run and nothing clears it. A restart replays the entry from whatever
state the engine recovered; whether the replay applies or stops again is the answer,
and it belongs to the new run. Recovering a shard whose engine genuinely cannot accept
an entry is an operator decision — repair the engine and restart, or restore a snapshot
that covers the index — and the recorded index is what says which one to look at.

### Where a quorum's member set comes from

`getQuorumHealth()` is arithmetic over a member set, and the set has three sources,
in this order:

1. `RaftConfig.peers` — the declared cluster, which is what a node started with a
   `tcpConfig` has;
2. `RaftConfig.quorumMembers` — the same list for a mode that does not declare it,
   such as a group whose members live in the `RaftGroupManager` that routes for it.
   It is merged with `peers`, never a replacement: declaring the set twice cannot
   produce two different majorities;
3. the configuration raft **committed**, read from this node's storage. A node that
   declared nothing adopts it on its first `isLeader()` and inside every membership
   change.

`null` means "no accounting", not "no quorum": it is what `checkQuorum: false` asks
for, and what a node answers in the window before any of the three sources has
produced a member set. That window is why a group on a shared transport used to be
unaccounted — a watchdog built from an empty `peers` would have been a watchdog of
one, which is true of every isolated node. The committed configuration is the only
list that is a _fact_, so it is the one that wins.

A single-node cluster is not that window: its committed configuration names one
voter, one answer is a majority, and `hasQuorum` is `true` because it has to be.

### Membership changes are single-step

`addServer` / `promoteServer` / `removeServer` append a **single-step**
configuration — the new voter set is in force for the commit that admits it — so a
change commits when the _enlarged_ set can answer, not when every existing voter
can. The arithmetic has a consequence worth stating plainly, because the intuitive
reading is the opposite one: promoting a reachable learner needs
`⌊(n+1)/2⌋ + 1` acknowledgements out of `n+1` voters, and the learner is one of
them, so a single voter being down does not block the promotion. Measured, not
argued: `e2e/tests/cluster-membership.test.ts` (AC-C11) kills one voter of a
six-voter cluster and promotes a seventh, on five real processes over mTLS, in under
a second.

What a change does not survive is _losing the quorum it would need_, and that case
is refused by name rather than by timeout. `removeServer` on a leader that can no
longer hear a majority answers `{ changed: false, reason: 'no-quorum' }` in about a
millisecond and appends nothing (AC-C12) — the guard reads the watchdog before
raft-core is asked, because a node that keeps reporting itself leader after losing
its majority is precisely the state it exists for.

One residue is worth knowing. If a change does reach raft-core and fails to commit —
an entry appended in the window between losing a majority and the watchdog noticing
it — raft-core keeps that configuration in its in-memory active set, so the node
refuses further changes with `rejected` until it restarts and re-reads the committed
configuration. `getMembership()` is unaffected either way: it reports what was
committed, and the watchdog keeps the majority raft can commit with. For the
two-phase path (C_old → C_old,new → C_new, with rollback) use
`RaftGroup.proposeMembershipChange`, which drives the joint-consensus engine.

Two defaults are published because a caller may want to state them explicitly
rather than inherit them:

| Constant                    | Value | Meaning                                                                                                                                                                                            |
| --------------------------- | ----: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEFAULT_LOG_SLICE`         |   128 | Entries one learner pull carries when the caller asks for no particular count. Raising it shortens catch-up at the cost of larger responses.                                                       |
| `DEFAULT_SNAPSHOT_INTERVAL` |   200 | Committed entries between snapshots. Lower keeps the log a restart replays short and pays for it in capture cost; higher does the reverse. `bench/snapshot-threshold-sweep.ts` measures the curve. |

### `RaftGroup`

One shard's consensus unit: the adapter plus the replica plus the shard-level
concerns — joint consensus, learners, leader transfer, snapshots, log limits,
fencing and read-only mode.

```typescript
class RaftGroup {
  constructor(
    shardId: number,
    raftConfig: RaftConfig,
    replica: IShardReplica,
    outboxManager: IOutboxWriter,
    snapshotDir?: string,
    flexQuorumConfig?: Partial<FlexibleQuorumConfig>,
    pitrHook?: IPITRHook,
    pitrFlushHook?: () => Promise<void>,
  );
  init(sharedTransport?: SharedTransport): Promise<void>;
  propose(entry: ApplyEntry): Promise<void>;
  proposeBatch(entries: ApplyEntry[]): Promise<void>;
  proposeAndWait(entry: ApplyEntry): Promise<void>;
  proposeAsync(entry: ApplyEntry): void;
  read(sql: string, params?: any[]): Promise<any[]>;
  readBytes(request: EngineReadRequest): Promise<EngineReadResponse>;
  setReadHandler(handler: EngineReadHandler): void;
  isLeader(): Promise<boolean>;
  getLeader(): Promise<number>;
  getTerm(): Promise<number>;
  getProgress(): Promise<Record<string, number>>;
  getApplyFailure(): ApplyFailure | null;
  getLearners(): Map<string, LearnerInfo>;
  addLearner(nodeId: string): Promise<boolean>;
  removeLearner(nodeId: string): boolean;
  requestForLearner(
    fromIndex: number,
    limit?: number,
  ): Promise<{
    entries: ApplyEntry[];
    snapshotAvailable: boolean;
    firstAvailableIndex: number;
    lastIndex: number;
    lastTerm: number;
  }>;
  updateLearnerProgress(nodeId: string, matchedIndex: number): void;
  proposeMembershipChange(
    change: MembershipChange,
  ): Promise<{ success: boolean; phase: RaftConsensusPhase; error?: string }>;
  rollbackMembershipChange(): Promise<boolean>;
  getConsensusPhase(): RaftConsensusPhase;
  isJointQuorumSatisfied(acknowledgedPeerIds: Set<number>): boolean;
  transferLeadership(targetNodeId: string): Promise<LeaderTransferResult>;
  trySnapshot(): Promise<void>;
  enforceLogLimit(): Promise<void>;
  enterReadOnlyMode(): Promise<void>;
  majorityEvidence(): MajorityEvidence;
  isInMajority(): boolean;
  getSplitBrainStatus(): {
    inMajority: boolean;
    evidence: MajorityEvidence;
    readOnly: boolean;
    connectedPeers: number;
    totalPeers: number;
    fencingState: 'normal' | 'fencing' | 'minority' | 'unknown';
  };
  stop(): void;
}
```

`proposeBatch()` is the batch path: one `__batch` command carries N entries and
costs one commit, which is what the write path uses. On the receiver the batch
is decoded and applied sub-entry by sub-entry, each keyed by its own `msgId`;
the batch id is only a whole-batch fast path, so a replay of a known batch that
carries a new sub-`msgId` still applies that sub-entry instead of swallowing it.
`requestForLearner()` reads the leader's retained log for a learner that fell
behind; when the requested range is already compacted it reports
`snapshotAvailable: true` instead of pretending the range is empty.

### Majority evidence

`majorityEvidence()` is the one place the two questions — "is a majority
reachable" and "can anything prove it" — are answered together:

```typescript
interface MajorityEvidence {
  known: boolean;
  inMajority: boolean;
  source: 'quorum-ledger' | 'membership' | null;
  size: number;
  majority: number;
  heardFrom: number;
}
```

| Field        | Meaning                                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------- |
| `known`      | Whether a channel could answer at all. `false` is not a minority.                                                 |
| `inMajority` | The channel's verdict; always `false` when `known` is `false`.                                                    |
| `source`     | `quorum-ledger` (completed round trips), `membership` (configured voters and the group's message log), or `null`. |
| `size`       | Voting members the answer is about, this node included. `0` when no voter list is known.                          |
| `majority`   | How many members make a majority of `size`.                                                                       |
| `heardFrom`  | Peers heard from inside the freshness window, excluding this node.                                                |

`isInMajority()` is `known && inMajority`. A caller whose next step is destructive
— entering read-only, dropping a fencing token — should read the evidence instead,
because only one of the two situations behind `false` is a finding about the
cluster.

### `RaftGroupManager`

The node-level owner: registers shards, routes proposals and reads to the right
group, forwards follower writes through the engine's `forward` callback, batches
per-shard traffic, optionally shares one transport across all groups, and
aggregates health.

```typescript
class RaftGroupManager {
  constructor(
    outboxManager: any,
    tickMs?: number,
    flexQuorumConfig?: Partial<FlexibleQuorumConfig>,
    clusterTopology?: IClusterTopology,
  );
  registerShardWithReplica(
    shardId: number,
    replica: IShardReplica,
    peers: { nodeId: string; raftIndex: number }[],
    localRaftIndex: number,
    raftConfigOverrides?: Partial<RaftConfig>,
  ): void;
  deregisterShard(shardId: number): void;
  pauseShard(shardId: number): Promise<void>;
  resumeShard(shardId: number): Promise<void>;
  start(): Promise<void>;
  waitForRaftLeaders(timeoutMs?: number): Promise<boolean>;
  /** `value` is JSON; the answer is the index this entry committed at. */
  propose(shardId: string, value: string): Promise<number>;
  proposeBatch(shardId: number, entries: any[]): Promise<void>;
  proposeAndWait(shardId: number, entry: any): Promise<void>;
  read(shardId: number, sql: string, params?: any[]): Promise<any[]>;
  readBytes(shardId: number, request: EngineReadRequest): Promise<EngineReadResponse>;
  setEngineHooks(hooks: EngineIOHooks): void;
  /** Publish host data-plane ports (raft index → port) for the control-plane leader hint. */
  setDataPorts(localPort: number, dataPortsByRaftIndex: Record<number, number>): void;
  getLocalDataPort(): number;
  getPeerDataPorts(): Map<number, number>;
  proposeRead(
    shardId: number,
    sql: string,
    params?: any[],
  ): Promise<{ rows: any[]; quorumResult: RaftGroupQuorumResult }>;
  getLeaderForShard(shardId: number): Promise<number>;
  getStats(): Promise<Record<number, { isLeader: boolean; term: number; progress: Record<string, number> }>>;
  getHealthStatus(): Promise<RaftHealthStatus[]>;
  getPeerStatus(): RaftPeerStatus[];
  notifyTopologyChange(
    peers: { nodeId: string; raftIndex: number }[],
    localRaftIndex: number,
  ): Promise<Map<number, { success: boolean; phase: RaftConsensusPhase }>>;
  requestForLearner(shardId: number, fromIndex: number, limit?: number): Promise<LearnerPullResult>;
  getLeaderHealthSummary(): Promise<LeaderHealthSummary>;
  stop(): Promise<void>;
}
```

`getHealthStatus()` reports `applyLag` (`lastLogIndex - appliedIndex`) per
group — the depth of the apply queue, not the replication position, because an
apply backlog and a replication lag need different responses.

### `EngineIOHooks`

The engine-neutral I/O seams. The cluster replicates and routes bytes; it never
interprets them or assumes a database protocol. An engine that does not speak
SQL installs these callbacks and leaves the legacy `read(sql, params)` path
unused.

```typescript
interface EngineIOHooks {
  read?: (request: Buffer) => Promise<Buffer>;
  forward?: (shardId: number, leaderId: number, entry: ApplyEntry) => Promise<void>;
  isLocalLeader?: (leaderId: number) => boolean;
}
```

`RaftGroup.setReadHandler` installs `read`; `RaftGroup.readBytes` evaluates an
opaque request and throws if no handler was installed — it never silently falls
back to interpreting the bytes as SQL. `RaftGroupManager.setEngineHooks`
installs all three at once and propagates `read` to groups registered both
before and after the call; `RaftGroupManager.readBytes` routes an opaque request
to a shard's handler. Once `read` is installed, the SQL read APIs
(`RaftGroup.read`, `RaftGroupManager.read` and `proposeRead`, on both the leader
and follower branches) fail loudly and point at `readBytes` — a SQL string is
not a valid request for an opaque engine, and handing it to one would bypass the
installed handler. With no handler installed these SQL APIs answer through the
replica's SQL port (below), and refuse by name when the replica has none.
Installing `forward` enables write forwarding on the follower branches of
`propose`, `proposeAndWait` and `proposeBatch`, and on the string-shard path:
the **whole entry** crosses the callback untouched, with no SQL extraction and
no silent drop. With no `forward` callback a follower rejects a write with a
named `not the Raft leader` error instead of guessing a transport.
`isLocalLeader` defines locality on those paths; without a resolver the manager
treats the group's local Raft id as this node, so a local leader is proposed to
directly and is never forwarded to itself. Omitting a callback keeps the
default: SQL reads through the replica port and no write forwarding. Call
`setEngineHooks()` before `start()`.

`setDataPorts(localPort, portsByRaftIndex)` publishes host data-plane ports for
the control plane's `leaderPort` hint (see `ClusterControlPort`); the cluster
never dials those ports and makes no assumption about their protocol.
`setDataPorts` replaces the map on every call.

### Write concurrency ceiling

A group commits through one serialized pipeline. A burst of `propose` calls lowers
queueing latency only up to that pipeline: measured on a real three-node mTLS cluster
(`bench/proposal-concurrency-curve.ts`, `pnpm --filter @agentix-e/db-cluster run
bench:concurrency`), throughput saturates near 100–115 ops/s from two in flight onward
(1 ≈ 61 ops/s, 2 ≈ 114, 8 ≈ 102, 50 ≈ 105) while wave p50 grows from 8.5 ms to 31.5 ms.
Claiming a throughput gain from higher in-flight counts is unsupported by that curve.
Use `proposeBatch` to commit many entries in one log entry, and cap in-flight proposals
at the window the latency budget is willing to spend. `AC 29.9` asserts the floor and
reports the concurrent/sequential ratio rather than pretending it scales.

### The read path: engine bytes, SQL rows, or nothing

A shard answers reads in exactly one of three ways, and `RaftGroup.readPath()`
returns which:

```typescript
type ReadPath =
  | { kind: 'engine' }
  | { kind: 'sql'; port: SqlReadPort }
  | { kind: 'none'; reason: 'engine-handler-installed' | 'no-sql-port' | 'no-read-handler' };

interface SqlReadPort {
  sqlQuery(sql: string, params?: any[]): Promise<any[]>;
}
```

An installed engine handler wins over a SQL port: it is the operator's statement
that the engine speaks its own wire format, and reaching past it into SQL would
silently bypass it. Otherwise a replica that implements `sqlQuery()` is read
through it; a replica that implements neither is `none` / `no-sql-port`.

The port is called `sqlQuery`, **not** `query`, because `EngineBackedReplica`
already exposes `query(request: Buffer): Promise<Buffer>` — the engine's opaque
wire port, where the bytes are the engine's own format and SQL text is not a
valid request. Two dialects, two names: a port that reused `query` would be
indistinguishable from the opaque one by feature detection, and a SQL string
handed to `EngineBackedReplica.query()` is answered as an engine request rather
than refused. `isSqlReadable(replica)` is the one check, and `resolveReadPath()`
is the one decision; `readPath()`, `read()`, `readBytes()` and `proposeRead()`
all consume it, so they cannot disagree.

`proposeRead()` checks the read path **before** it asks the group for a proof.
That order is the fix for a measured defect: a group with a lease but no SQL
port used to take the barrier, wait for the proven index to be applied, and only
then reach a `TypeError` from a cast. Now it is refused with
`ReadPathUnavailableError` / `no-sql-port` and no quorum contact at all.

A replica that speaks SQL, in full:

```typescript
class MyReplica implements IShardReplica, SqlReadPort {
  constructor(private readonly engine: { execute(sql: string, params?: any[]): Promise<any[]> }) {}

  async apply(entry: ApplyEntry): Promise<void> {
    /* write the committed entry into the engine */
  }
  async sqlQuery(sql: string, params?: any[]): Promise<any[]> {
    return this.engine.execute(sql, params);
  }
  // …snapshot, restore, dataSize, indices
}
```

The middleware never parses the statement or a row; `sqlQuery` returns what the
engine returns.

### Reading with a staleness bound you choose

Four arrangements answer a read, and they differ in what they spend and what they
promise. The fourth is the one a follower can honour without contacting anybody:

| Arrangement                                             | Needs                                     | Answers with                                 |
| ------------------------------------------------------- | ----------------------------------------- | -------------------------------------------- |
| `readBytes()` + engine handler                          | a `setReadHandler()` on this shard        | the engine's own bytes, applied to this node |
| `read()` on the leader with a lease                     | `readLeaseMs` plus a majority answering   | state at the commit index, proof included    |
| `read()` on a follower                                  | `readQuorum <= 1`                         | whatever the replica holds — **no bound**    |
| `proposeRead(…, { mode: 'bounded_stale', maxStaleMs })` | a leader message in the last `maxStaleMs` | rows plus the numbers they were served at    |

The third row is the arrangement this section is about: it is cheap, and until
IT-287 it was unbounded, so a replica that had been cut off for an hour answered
exactly like one that heard from the leader a millisecond ago.

A follower receives the leader's `AppendEntries` and heartbeats, and each one carries
the leader's commit index. The moment of arrival is therefore a moment at which that
much of the log was already committed, so the follower can prove

> everything committed before `observedAt - marginMs` is in my applied state at `index`

where the margin is two heartbeat intervals: one for the message the leader had not
sent yet, one for the delivery. No clock synchronisation between nodes is involved
(both timestamps are the follower's own), and nothing is written to the log.

```typescript
const { rows, witness } = await manager.proposeRead(shardId, 'SELECT value FROM kv WHERE key = ?', [key], {
  mode: 'bounded_stale',
  maxStaleMs: 1_000,
});

witness.stalenessMs; // how much older than "now" the answer may be
witness.closedIndex; // the log position the proof rests on
witness.marginMs; // the assumption: two heartbeats
```

A bound the node cannot meet is refused rather than rounded, and the refusal is a
`BoundedStaleReadError` — one code, the shard, and a reason the caller can branch on:

```typescript
class BoundedStaleReadError extends Error {
  readonly code: 'E_STALE_READ_REFUSED';
  readonly shardId: number;
  readonly reason: 'E_STALE_BOUND_EXCEEDED' | 'E_NO_CLOSED_TS' | 'E_CAPABILITY_GAP';
  readonly detail?: string; // both timestamps, when there are two to compare
  readonly witness?: FollowerReadWitness; // the same numbers as data, on E_STALE_BOUND_EXCEEDED
}
```

| `reason`                 | Meaning                                               | What to do                                                           |
| ------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------- |
| `E_STALE_BOUND_EXCEEDED` | the newest evidence is older than `maxStaleMs` allows | retry, widen the bound, or read from the leader                      |
| `E_NO_CLOSED_TS`         | no leader message has ever been observed on this node | wait for the group to elect, or read from the leader                 |
| `E_CAPABILITY_GAP`       | the mode was requested without `maxStaleMs`           | state the bound — an unbounded "bounded" read is the third row above |

A leader is the trivial case of the same question: its own commit index _is_ current,
so its witness reports `stalenessMs: 0` and `marginMs: 0`, and the bound is still
required — the mode is about stating one.

### `ClosedTimestampTracker`

The fact the mode rests on, for a host that supplies its own closed timestamp rather
than reading from the group — the federation router is the next such host, and a host
that re-derived the arithmetic could disagree with the group about what it proved.

```typescript
class ClosedTimestampTracker {
  /** Records that `index` was known committed at `at`. False when the news is neither newer nor later. */
  observe(index: number, at?: number): boolean;
  /** The newest observation, or `null` if the leader has never been heard from. */
  latest(): { readonly index: number; readonly observedAt: number } | null;
}

function closedTimestampFrom(
  latest: { readonly index: number; readonly observedAt: number } | null,
  marginMs: number,
): ClosedTimestamp | undefined;

function resolveClosedTimestampMarginMs(heartbeatMs: number): number;

const MINIMUM_CLOSED_TIMESTAMP_MARGIN_MS: number; // 40
```

`observe()` is monotone on purpose: an out-of-order or repeated message cannot move the
fact backwards, so a delayed frame from an earlier term cannot make a node claim less
than it already proved. `closedTimestampFrom()` subtracts the margin and returns
`undefined` when nothing has been observed — which is exactly the `E_NO_CLOSED_TS`
case, and why the tracker answers `null` rather than a zero timestamp.

The margin is two heartbeat intervals: `resolveClosedTimestampMarginMs(heartbeatMs)`
answers one interval for the message the leader had not sent yet and one for the
delivery. It never returns less than `MINIMUM_CLOSED_TIMESTAMP_MARGIN_MS`, because a
sub-frame margin is an assertion the evidence cannot support — the floor is a constant
of the package rather than a tuning knob. Both values are resolved inside
`RaftAdapter`, from the tick configuration it was constructed with, so an operator
cannot set a margin the transport cannot honour.

```typescript
const tracker = new ClosedTimestampTracker();
tracker.observe(heartbeat.leaderCommit, Date.now());

const barrier = new FollowerReadBarrier({
  closedTimestamp: () => closedTimestampFrom(tracker.latest(), resolveClosedTimestampMarginMs(tickMs))?.ts,
});
```

### `RaftGroup.closedTimestamp()`

The same answer the read path decides on, for a host that reports it rather than reads
it — a control plane, or a federation deciding which member may serve a stale read:

```typescript
class RaftGroup {
  /** Everything committed before `ts` is applied here at `index`; `null` when this node can prove nothing. */
  closedTimestamp(nowMs?: number): Promise<ClosedTimestamp | null>;
}
```

A leader answers `{ ts: nowMs, observedAt: nowMs, index: commitIndex, marginMs: 0 }`,
because its own commit index is current; a follower answers from the tracker above, or
`null` when it has never heard from a leader. `null` rather than a zeroed record: `ts: 0`
is the epoch — a real instant — and a reader could not tell it from "nothing was ever
observed", which needs a different reaction.

`readBoundedStale()` is built on this call, so a status page and a served read cannot
disagree about what this node proved.

```typescript
// A control plane reports it beside the commit index it already reports.
const proof = await group.closedTimestamp();
const summary = { groupId, commitIndex, ...(proof === null ? {} : { closedTimestamp: toWire(proof) }) };
```

### `ShardStateMachine`

The adapter between raft-core's `ApplicationStateMachine` and the apply handler
a `IShardReplica` is built around: `apply`, `getState`, `takeSnapshot`,
`installSnapshot`.

```typescript
class ShardStateMachine {
  constructor(callbacks: ShardStateMachineCallbacks);
  apply(command: Command): Promise<any>;
  getState(): any;
  takeSnapshot(): Promise<Buffer>;
  installSnapshot(data: Buffer): Promise<void>;
}
```

### `RaftJointConsensusEngine`

Two-phase joint consensus on top of `RaftGroup.proposeMembershipChange`: enter
the joint configuration, commit under both majorities, then leave it for the new
configuration. It retries with exponential backoff, aborts cleanly, and emits
progress events.

```typescript
class RaftJointConsensusEngine {
  constructor(getRaftGroup: (shardId: number) => RaftGroup, getConsensusLayer: () => IConsensusLayer);
  transitionTo(peers: PeerConfig[], options?: TransitionOptions): Promise<TransitionResult>;
  getTransitionPhase(): TransitionPhase;
  getActiveTransition(): { changeId: string; oldConfig: PeerConfig[]; newConfig: PeerConfig[]; phase: TransitionPhase };
  getProgress(): TransitionProgress;
  abortTransition(): Promise<TransitionResult>;
  onTransitionEvent(handler: (event: MembershipChangeEvent) => void): () => void;
}
```

## Consensus extensions

### `InstallSnapshotHandler`

The InstallSnapshot RPC from §7 of the Raft paper, chunked: the leader streams
the snapshot in pieces, the follower assembles them, verifies the checksum and
installs atomically. Stale partial assemblies are reaped.

```typescript
class InstallSnapshotHandler {
  constructor(snapshotDir: string, nodeId: number, config?: Partial<InstallSnapshotHandlerConfig>);
  handleChunk(
    req: InstallSnapshotRequest,
    raft: RaftAdapter,
    installSnapshotCallback: InstallSnapshotCallback,
  ): Promise<SnapshotChunkResult>;
  createChunks(
    snapshotPath: string,
    meta: ShardSnapshotMeta,
    leaderId: string,
    chunkSize?: number,
  ): AsyncGenerator<InstallSnapshotRequest>;
  sendSnapshot(
    raft: RaftAdapter,
    targetNodeId: string,
    snapshotPath: string,
    meta: ShardSnapshotMeta,
  ): Promise<boolean>;
  getAssemblyProgress(): { key: string; chunks: number; bytesReceived: number; elapsedMs: number }[];
  cleanStaleStates(): void;
  reset(): void;
}
```

### `LeaderTransferHandler`

Graceful leadership transfer: append a no-op, send `TimeoutNow` to the target,
then wait for it to win the election — bounded by `timeoutMs` so a target that
cannot win does not freeze the group.

```typescript
class LeaderTransferHandler {
  constructor(config?: Partial<LeaderTransferHandlerConfig>);
  transfer(raftNode, currentLeaderId, targetNodeId, proposeFn, getLeaderFn, isLeaderFn): Promise<LeaderTransferResult>;
  sendTimeoutNow(raftNode, targetNodeId: string): Promise<void>;
  waitForNewLeader(currentLeaderId, getLeaderFn, startTime: number): Promise<LeaderTransferResult>;
  isTransferInProgress(): boolean;
  getConfig(): LeaderTransferHandlerConfig;
  setConfig(config: Partial<LeaderTransferHandlerConfig>): void;
  reset(): void;
}
```

### `LeaseReadManager`

The lease-read optimisation: while the leader has heard from a quorum inside
`leaseMs`, it can answer a linearizable read locally instead of running a
ReadIndex round.

```typescript
class LeaseReadManager {
  constructor(leaseMs?: number, options?: MonotonicClockOptions);
  onQuorumHeartbeatAck(now?: number): void;
  isLeaseValid(): boolean;
  getLeaseRemaining(): number;
  readonly leaseDuration: number;
  reset(): void;
}
```

Lease expiry is a duration, so a wall-clock step backwards must not revive an
expired lease. Both `LeaseReadManager` and `FencingManager` read time through an
injected `MonotonicClock`: an epoch-anchored clock whose reading never decreases.
`MonotonicClockOptions` carries the optional `clock`; `createMonotonicClock`
wraps any epoch source (the host clock by default) with the clamp. The seam is
engine-agnostic and testable without sleeping.

### `ReadIndexManager`

The ReadIndex protocol for one group: record the commit index at request time,
answer the read once the leader has confirmed leadership for that index, and
fail every pending request when the leader is lost rather than hanging.

```typescript
class ReadIndexManager {
  constructor(readTimeoutMs?: number);
  requestReadIndex(): Promise<number>;
  onCommitIndex(currentIndex: number): void;
  onLeaderLost(): void;
  readonly pendingCount: number;
  readonly timeout: number;
}
```

### `FencingManager`

Write fencing (STONITH-style): when a leader has not heard a heartbeat for a
shard inside the lease, it stops accepting writes instead of serving a
partition. `checkWriteAllowed()` is the gate the write path consults;
`onFenceTriggered` and `onPanic` are the escalation hooks.

The lease answers _"should this node stop?"_ — a local decision taken from
elapsed time. It is not enough on its own: a partitioned primary that still hears
one peer has a valid lease and a wrong belief. `checkWriteAllowed(shardId, token)`
therefore consults a second, independent gate, the `FencingTokenGuard` below, and
refuses if either says no. Token admission is opt-in (`requireToken`), so an
engine that cannot carry a token yet keeps the behaviour it had.

```typescript
class FencingManager {
  constructor(config?: Partial<FencingConfig>, options?: MonotonicClockOptions);
  start(): void;
  stop(): void;
  getState(): FenceState;
  getShardState(shardId: number): FenceState;
  receiveHeartbeat(shardId: number, term: number, leaderId: string): void;
  checkWriteAllowed(shardId: string | number, token?: FencingToken | null): { allowed: boolean; reason?: string };
  admitToken(token: FencingToken): WriteAdmission;
  getHighestToken(): FencingToken | null;
  getFormattedHighestToken(): string | null;
  onFenceTriggered(callback: (reason: string) => void): void;
  onPanic(callback: (reason: string) => void): void;
  getStatus(): FencingStatus;
  fenceNode(nodeId: string): void;
  removeShard(shardId: number): void;
  checkAllLeases(): void;
}
```

### `FencingTokenGuard`

The resource layer's own answer to _"may this write land?"_ — and the only place a
partitioned primary is actually stopped.

A token is the quorum's log position at the moment it granted the right to write:
the term, and the index committed in that term. The pair orders totally and never
goes backwards, so a resource that remembers the highest token it has accepted
refuses everyone from before it, including a leader whose lease, clock and peers
all still say it is the leader.

```typescript
class FencingTokenGuard {
  constructor(options?: FencingTokenGuardOptions);
  admit(token?: FencingToken | null, context?: string): WriteAdmission;
  observe(token: FencingToken): void;
  getHighest(): FencingToken | null;
  getRefusalCount(): number;
  onRefused(observer: FencingRefusalObserver): () => void;
  reset(token?: FencingToken | null): void;
}

function mintFencingToken(term: number, index: number): FencingToken;
function compareFencingTokens(a: FencingToken, b: FencingToken): -1 | 0 | 1;
function formatFencingToken(token: FencingToken): string;
function parseFencingToken(raw: string): FencingToken;
function stampFencingTokenOnEntry<T extends object>(
  entry: T,
  term: number,
  commitIndex: number,
): T & { fencingToken: string };
```

| Decision                   | When                                       | Why                                                                                        |
| -------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `missing-token`            | no token, and `requireToken` (the default) | fail-closed: a resource that cannot tell whether a writer is current must not assume it is |
| admitted                   | token equal to the highest                 | a retry is not a usurper; at-least-once delivery depends on it                             |
| `stale-token`              | token below the highest                    | the resource has already accepted a later position                                         |
| admitted, highest advances | token above the highest                    | the right to write has moved on                                                            |

`mintFencingToken` validates the coordinates, `compareFencingTokens` is the total
order (term first, then index), and `formatFencingToken` / `parseFencingToken` are
the wire form — `"term/index"` in canonical unsigned decimals, so one position has
exactly one spelling and two nodes cannot disagree about whether they agree.

`initial` seeds the highest token from the engine's durable state. A resource that
restarts with an empty memory re-admits the old primary's writes during exactly
the window the token exists to cover, so recovery from durable state is part of
the contract rather than a convenience.

`stampFencingTokenOnEntry` is the write-path seam. `RaftGroup.propose()` calls it
with the group's current term and committed index before committing, so every
entry carries the position that authorised it. An entry with no token is returned
with one stamped (the caller's object is not mutated); a token at or above the
position is kept, so a retry is not rewritten; a token below it, or a malformed
one, is refused before a log entry exists. The function knows nothing about
shards, tables or sockets, so an engine that drives the cluster directly can call
the same seam its own write path needs.

`RaftGroup.fencingRequest()` mints the token from the term the group is in and the
index it has committed, and `getFencingToken()` hands it to the engine, which
attaches it to every write. The fence also refuses to mint when the group's own
term is behind a term it has already observed, and falling back to read-only drops
the token — a fenced node presents nothing rather than a superseded position.

### `LogicalPrimaryResolver`

A stable logical name that follows the elected leader, so a failover is a
protocol event rather than a DNS change. The resolver reads the leader id and
the live member set through injected callbacks (`leader()`, `members()`, and an
optional `term()`), so it is engine-agnostic and knows nothing about Raft or
storage. Each `resolve()` reads the callbacks afresh.

```ts
interface PrimaryMember {
  id: string;
  role: 'leader' | 'follower' | 'candidate' | 'learner';
}

interface LogicalPrimaryDeps {
  leader(): Promise<number | string | null>;
  members(): Promise<readonly PrimaryMember[]>;
  term?(): Promise<number | undefined>;
}

class LogicalPrimaryResolver {
  constructor(name: string, deps: LogicalPrimaryDeps);
  resolve(): Promise<PrimaryResolution>;
  epoch(): number; // 0 before the first successful resolution
  lastMemberId(): string | null;
}

function resolveLogicalPrimary(
  name: string,
  input: { leaderId: number | string | null; members: readonly PrimaryMember[]; leaderTerm?: number },
): PrimaryResolutionCore;
```

`PrimaryResolution` carries `memberId`, `resolved`, a named `reason`
(`leader-is-member`, `no-leader`, `no-members`, `leader-not-a-member`), and a
monotonic `epoch` that advances only when the resolved member actually changes.
`changed` is true only on the resolution that moved. The elected leader id is
authoritative: a stale role label on a member row does not block resolution, but
a leader id absent from the member set is refused by name. A numeric leader id
matches both a bare `2` and a `node-2` member id. `resolveLogicalPrimary` is the
stateless form for callers that already hold a membership snapshot.

### `IdempotencyTable` and `IdempotentWriteCoordinator`

A retry of the same `msgId` returns the first attempt's result instead of
becoming a second write. The dedup window is injected as `windowMs` (the value
P3-83 derives as `dedupMs`), so this package imports neither federation nor any
engine; the write itself is a caller-supplied callback.

```ts
class IdempotencyTable<Result> {
  constructor(options: { windowMs: number; now?: () => number; maxEntries?: number });
  get(msgId: string): IdempotencyRecord<Result> | undefined;
  has(msgId: string): boolean;
  put(msgId: string, result: Result, position: number): IdempotencyRecord<Result>;
  delete(msgId: string): boolean;
  sweep(): number;
  readonly size: number;
  stats(): { size: number; evicted: number; capacity: number; windowMs: number };
}

class IdempotentWriteCoordinator<Result> {
  constructor(options: { table: IdempotencyTable<Result> });
  execute(msgId: string, write: () => Promise<Result>, position: number): Promise<IdempotentOutcome<Result>>;
  inFlight(): number;
}
```

`IdempotentOutcome` reports `result`, `replayed`, `attempts` and `position`.
A completed id replays without executing again; concurrent callers of one id
share a single execution; a failed execution is not remembered, so a later
retry may try once more. Entries expire at `recordedAt + windowMs` (`0` never
remembers, `Infinity` never forgets) and are evicted FIFO at `maxEntries`.

A non-string or blank `msgId` is refused with `msgId must be a non-empty string`
before the write callback runs — the coordinator's guard is not left to the
table's. `sweep()` removes only entries whose window elapsed (a live entry next
to an expired one survives), and capacity eviction takes the oldest live key.

### `SessionManager`

Consensus sessions with a TTL, sliding expiry and an expiry callback — the
primitive a client-lease or a "leader still alive" check builds on.

```typescript
class SessionManager {
  constructor(config: SessionConfig);
  create(id: string, metadata?: Record<string, unknown>): SessionEntry;
  get(id: string): SessionEntry | null;
  delete(id: string): SessionEntry | null;
  extend(id: string): boolean;
  onExpiry(handler: SessionExpiryHandler): () => void;
  activeCount(): number;
  cleanup(): number;
  shutdown(): void;
}
```

### `EventBus`

A synchronous consensus event bus. `on()` handlers run in registration order
inside `emit()`; `onAsync()` handlers are awaited out of band. Every
subscription returns a disposable, so a stopped group releases its listeners.

```typescript
class EventBus {
  emit(event: ConsensusEvent): void;
  on(type, handler): IDisposable;
  onAsync(type, handler): IDisposable;
  once(type, handler): IDisposable;
  subscriberCount(type?: string): number;
  reset(): void;
}
```

### `WatchApi`

Prefix-scoped watches over the event bus: a subscriber registers a key prefix
and receives the matching events until it disposes the subscription. By default
a watch is future-only. History replay is opt-in: inject an `IWatchHistorySource`
and pass `startIndex` (resume from an inclusive checkpoint) or `includeHistory`
(replay the whole retained window) in `WatchOptions`. A replay request with no
source throws, as does a `startIndex` below the retained window (compacted) or
beyond committed history — neither is silently clamped.

```typescript
class WatchApi {
  constructor(eventBus: IEventBus, onListenerFailure?: ListenerFailureReporter, historySource?: IWatchHistorySource);
  watch(keyPrefix: string, handler: WatchHandler, options?: WatchOptions): IDisposable;
  activeWatchCount(): number;
  shutdown(): void;
}

interface WatchOptions {
  timeoutMs?: number;
  includeHistory?: boolean;
  startIndex?: number;
}

interface WatchHistoryEntry {
  key: string;
  value: string;
  index: number;
  term: number;
  timestamp: number;
}

interface IWatchHistorySource {
  firstIndex(): number | null;
  nextIndex(): number;
  readFrom(fromIndexInclusive: number, keyPrefix: string): WatchHistoryEntry[];
}

class InMemoryWatchHistorySource implements IWatchHistorySource {
  constructor(seed?: WatchHistoryEntry[]);
  append(entry: WatchHistoryEntry): void;
  dropBefore(index: number): void;
  firstIndex(): number | null;
  nextIndex(): number;
  readFrom(fromIndexInclusive: number, keyPrefix: string): WatchHistoryEntry[];
}
```

`InMemoryWatchHistorySource` is a caller-controlled reference implementation:
`dropBefore()` models compaction, so the retention window is a policy decision
rather than something the watch layer owns. Producers of a batch write are
applied sub-entry by sub-entry on the receiver (see `proposeBatch` above).

### `AdaptiveElectionTimeout`

Election timeouts derived from measured RTT instead of a constant: it keeps a
sample window, recomputes the tick when the average moves, and reports the
change through `onChange` so the group can re-arm its timers.

```typescript
class AdaptiveElectionTimeout {
  constructor(config?: Partial<AdaptiveElectionConfig>, onChange?: (newTick: number, oldTick: number) => void);
  start(): void;
  stop(): void;
  recordRtt(rttMs: number): void;
  getAvgRtt(): number;
  getRecommendedTick(): number;
  recalculate(): void;
  getSampleCount(): number;
}
```

### `PeerCircuitBreakerWrapper`

One circuit breaker per peer, so a dead peer fails fast instead of consuming a
connection attempt per message. `fire()` wraps the call and trips the breaker
after the configured failure threshold.

```typescript
class PeerCircuitBreakerWrapper {
  constructor(peerId: number, options?: PeerCircuitBreakerOptions);
  fire<T>(action: () => Promise<T>): Promise<T>;
  readonly state: 'closed' | 'open' | 'half_open';
  readonly isOpen: boolean;
  readonly isHalfOpen: boolean;
  open(): void;
  close(): void;
  getMetrics(): CircuitBreakerMetric;
  shutdown(): void;
}
```

## Transport

### `RaftTcpTransport`

TCP with mutual TLS for Raft messages: length-framed, one `PeerConnection` per
peer, reconnection with backoff, and per-peer circuit breakers.

It is the only writer: a frame that cannot go out now is buffered (bounded at
1024 per peer) and flushed when the socket comes up. A buffered batch that the
new socket rejects is put back and the socket closed, up to three attempts;
after that the frames are dropped, counted in `getStatus().droppedFrames` and
reported through the `frames-dropped` event.

Frames for one peer reach the socket in the order `send()` was given them,
whichever path they take. Three exist — a compressed frame's queue link, the
uncompressed fast path, and the buffer that holds frames for a peer with no
connection — and they meet in one gate per peer: a frame joins the queue when
anything older is still in flight or buffered, the flush is a link in that queue
rather than a write from the connection callback, a new frame never overtakes a
buffered backlog, and a write that fails is put back at the head of the buffer
instead of being logged and lost. Heartbeats are the exception in one direction
only: they are dropped rather than queued when the peer is behind, because the
next one carries a newer commit index. A flush resolves its socket when its turn
comes, not when it was requested — a connection the pool has replaced is one whose
writes the peer may never read.

```typescript
class RaftTcpTransport {
  constructor(config: RaftTcpTransportConfig);
  register(node: RaftNodeConfig): void;
  unregister(nodeId: number): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  reloadTls(tlsConfig: RaftTcpTransportTlsConfig): void;
  send(fromId: number, msgs: RaftMessage[]): Promise<void>;
  sendToPeer(peerId: number, payload: Buffer): void;
  onMessage(handler: MessageHandler): void;
  awaitPeerConnection(peerId: number, timeoutMs: number): Promise<boolean>;
  waitForConnections(): Promise<void>;
  getBoundPort(): number;
  getConnectedPeers(): number[];
  getStatus(): {
    connectedPeers: number[];
    totalPeers: number;
    started: boolean;
    bufferedFrames: Record<number, number>;
    droppedFrames: number;
    filteredFrames: number;
    blockedPeers: number[];
  };
  canReach(peerId: number): boolean;
  getCircuitBreakerMetrics(): CircuitBreakerMetric[];
  readonly filter: PeerFilter;
  applyFilter(): { dropped: number[]; rearmed: number[] };
}
```

`filteredFrames` is not `droppedFrames`. A dropped frame is a delivery this node
failed at; a filtered frame is one an operator asked it not to attempt. Adding them
takes a deliberate partition for transport instability, which is the one reading a
drill must never produce.

#### TLS material, CRL enforcement and rotation

The transport's TLS material is a `RaftTcpTransportTlsConfig`: `cert`, `key` and
`ca`, plus an optional `crl` (PEM-encoded X.509 certificate revocation list) and
the `verify` options. Supplying `crl` hands it to Node's TLS stack, which checks
client certificates against the list during the handshake when `requestCert` and
`rejectUnauthorized` are active, and checks the server certificate on the dialling
side when a client configures the same option. Omitting `crl` keeps the previous
behaviour. A revoked certificate fails during the handshake, before any frame is
exchanged: on the server the client's connection is refused (`tlsClientError`,
then closed); on the dialling side `tls.connect` rejects with a certificate-revoked
error (`CERT_REVOKED`). It is never deferred to an application callback.

The material is validated eagerly, at construction and again before any rotation,
by the shared `validateTlsMaterial` / `validateTlsCrl` helpers. A missing or blank
`cert`/`key`/`ca` or material Node cannot load raises `TlsConfigurationError` with
code `ERR_INVALID_TLS_CONFIGURATION`; an empty, malformed or non-CRL PEM raises the
same error class with code `ERR_INVALID_CRL`. Validation happens before anything is
swapped, so a refused rotation leaves the last-known-good context serving.

`reloadTls(tlsConfig)` installs new `{ cert, key, ca, crl?, verify? }` on a running
transport without rebinding the listening port: the TLS server's secure context is
replaced with `setSecureContext` from the same options builder (`buildRaftSecureContextOptions`)
used by `start()`, the transport adopts the rotated `verify` options for incoming
connections, and the pool replaces its dial material, closes existing sockets and
re-dials the registered peers. Calling it before `start()` only records the material
for the first listener.

The listener policy is pinned by `buildRaftSecureContextOptions(tlsConfig)` — exported
from `consensus/transport/RaftTcpTransport` — and shared by `start()` and `reloadTls()`,
so the first listener and a rotated listener cannot drift apart: TLS 1.3 as both
`minVersion` and `maxVersion`, the cipher list
`TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:ECDHE-RSA-AES256-GCM-SHA384`
(which excludes `TLS_AES_128_GCM_SHA256`), ECDH curves `prime256v1:secp384r1`, and the
`crl` key omitted rather than set to `undefined` when no revocation list is supplied.

```typescript
interface RaftTcpTransportTlsConfig {
  cert: Buffer | string;
  key: Buffer | string;
  ca: Buffer | string;
  crl?: Buffer | string;
  verify?: PeerTlsVerifyOptions;
}

class TlsConfigurationError extends Error {
  readonly code: TlsConfigurationErrorCode;
  constructor(code: TlsConfigurationErrorCode, message: string, options?: { cause?: unknown });
}

type TlsConfigurationErrorCode = 'ERR_INVALID_CRL' | 'ERR_INVALID_TLS_CONFIGURATION';
```

`TlsConfigurationError` and `TlsConfigurationErrorCode` are also exported from
`@agentix-e/db-cluster` and its `./transport` subpath.

### `PeerFilter`

The live partition decision, read at the three points a link can be opened or used:
`_sendFrame` (before compression, before the queue, before the socket), the pool's
`getConnection`/`_connect` (before a dial, before a retry) and the pool's
`onIncoming` (after the TLS handshake, before the socket is adopted). One decision
in three places is what makes a cut _symmetric_; a filter that only guards the send
path leaves the peer's `AppendEntries` arriving, so the "isolated" node keeps
appending a leader's entries and loses only its acknowledgements.

```typescript
class PeerFilter {
  block(peerId: number, reason: string): void; // idempotent for an identical reason
  unblock(peerId: number): boolean;
  isBlocked(peerId: number): boolean;
  reasonOf(peerId: number): string | null;
  snapshot(): Array<{ peerId: number; reason: string }>; // ordered by peer id
  get version(): number; // moves only when the decision moves
}
```

Cutting a peer that is already connected needs more than the predicate: an
established socket is not re-created by a filter, so `applyFilter()` closes it (and
discards frames buffered for a link that no longer exists), and on a lift it
re-arms the dial through the same `register()` a membership change uses — "not
blocked" is not "connected", and nothing else would dial a peer that is merely no
longer refused.

### `PartitionController`

The operator-facing half of C-17/C-18: names, expiry, and the union of live
requests. It lives in `@agentix-e/db-cluster/assemblers` next to
`clusterControlPort`, which builds one per port.

```typescript
new PartitionController({
  topologyOf: (groupId) => Promise<{ self: PartitionMember; members: PartitionMember[] } | null>,
  seamOf: (groupId) => PartitionSeam | null,   // { filter, apply }
  nextId?: () => string,
});
inject(groupId, targets, durationMs?): Promise<PartitionInjection>;
remove(partitionId): boolean;
list(): PartitionView[];
dispose(): void;
```

Four rules it enforces, each replacing a simpler shape that would have been wrong:

1. **Requests are a union, not a mapping.** Cutting peer 2 in request A and peer 3
   in request B, then deleting A, leaves peer 3 cut — the filter is recomputed from
   the live requests, and the previous union is kept so a delete knows which peers
   were only cut by it.
2. **A refusal creates nothing.** One unknown name fails the whole request; a
   partition reported as applied while one named link still carries traffic is the
   failure this endpoint exists to avoid.
3. **Expiry is a timer.** `durationMs` is enforced when it elapses, so a caller that
   never sends DELETE still gets its links back.
4. **Self is refused.** Raft never sends to itself, so a request naming this node
   would succeed and cut nothing.

`RaftAdapter.partitionSeam()` returns `{ filter, apply }` for a socket transport and
`null` for an in-process shared one — the answer the control port needs to report a
capability gap instead of a partition that cut nothing.

### `runBurstDrill` and `runPersistenceDrill`

C-21 and C-22, as two pure functions over one injected callback. They live in
`@agentix-e/db-cluster/assemblers` next to `clusterControlPort`, which binds them to a
host's write seam.

```typescript
runBurstDrill({
  operations: 1_000,
  concurrency: 64,
  write: { commit: (payload: DrillPayload, timeoutMs) => Promise<number> },
  timeoutMs?: 15_000,
}): Promise<{ failed, maxObservedInFlight, distinctIndices }>;

runPersistenceDrill({
  commits: 200,
  checkpoints: 5,
  write,                                        // the same seam
  checkpoint: () => Promise<{ taken: boolean } | null>,
  timeoutMs?: 15_000,
  now?: () => number,
}): Promise<{ perCommitCompleted, checkpointCompleted, elapsedMs }>;
```

`DrillPayload` is `{ drill: 'burst' | 'persist'; ordinal: number }` — a description,
not bytes. The host decides the shape its own engine accepts, and that division is
load-bearing rather than tidy: an engine that decodes entries refuses a payload it
does not recognise, and raft-core treats a failed apply as fatal — it stops the node
rather than apply past the hole — so a drill that chose the wire form itself could
stop a live node by writing something the engine never learned to read.

Three properties the numbers have, each of which a cheaper implementation would have
lost:

- **The peak is observed.** `maxObservedInFlight` is counted at the seam as commits
  start and settle, so it is bounded by the requested concurrency but never restated
  from it.
- **Indices are a set.** `distinctIndices` counts the log positions the
  acknowledgements named, once each. Two writes told they committed at the same index
  leave `distinctIndices < operations - failed`, which is the sharpest statement a
  three-field report can make about a shared position.
- **A per-commit cost is serial.** C-22 commits one at a time: parallel commits share
  one fsync and one round trip, so a total divided by a count would report a
  durability cost no caller pays.

Boundaries are spread across the commit stream — one after every
`commits / checkpoints` commits — so each covers entries the previous one did not. A
checkpoint that wrote nothing is not a completed checkpoint, and neither a refused
checkpoint nor a commit that missed its deadline stops the rest of the stream.

Both drills enforce their own deadline — `DEFAULT_DRILL_COMMIT_TIMEOUT_MS`, 15 s per
commit and per checkpoint. A seam that never settles would otherwise hold an HTTP
request open for as long as the engine is wedged, and an endpoint that hangs is not a
measurement of anything. Fifteen seconds is long enough for a commit behind a loaded
pipeline and short enough that a wedged engine still answers.

The port binds them only when the host supplies `writes`; both members are then
absent and the control plane reports a capability gap. The adapter waits for the
apply side to catch up before asking for a boundary, because a boundary covers what
has been **applied**, not what has been committed — `settleTimeoutMs` (5 s by default)
bounds that wait, and when it expires the boundary is taken anyway and reported on its
own terms. Without the bound the wait would outlive the request it belongs to on a
node whose apply loop has stopped.

### `FramesDroppedEvent`

The payload of the `frames-dropped` event: `{ peerId, count, reason, head }`,
where `reason` is `buffer-full` (the peer's queue hit its cap) or `flush-failed`
(three fresh sockets rejected the batch). `head` is the first eight bytes of the
oldest discarded frame, so a log line can be matched to a message.

### `BatchedRaftTransport`

Turns the fire-and-forget transport into request/response: every outbound
message carries a request id, the reply resolves the pending promise, and a
missing reply times out instead of leaking.

```typescript
class BatchedRaftTransport {
  constructor(config: RaftTcpTransportConfig, requestTimeoutMs?: number);
  start(): Promise<void>;
  stop(): Promise<void>;
  send(peerId: string, message: RPCMessage): Promise<RPCMessage>;
  sendFrame(peerNumId: number, requestId: string, message: RPCMessage): Promise<RPCMessage>;
  addPeer(peerId: string, address: string): Promise<void>;
  removePeer(peerId: string): void;
  awaitPeer(peerId: string, timeoutMs: number): Promise<boolean>;
  onIncoming(wireMsg: any, fromPeerId: string): void;
  claimSnapshotTransfer(peer: number, chunk: SnapshotChunk): void;
  settleSnapshotTransfer(peer: number, chunk: SnapshotChunk, answered: boolean): void;
  getStats(): Record<string, TransportPeerStats>;
}
```

### `SharedBatchedTransport`

The same request/response bridge for a `SharedTransport` — one socket per peer
carrying every shard's traffic, demultiplexed by shard id.

```typescript
class SharedBatchedTransport {
  constructor(shared: SharedTransport, shardId: number, selfNodeId: string, requestTimeoutMs?: number);
  start(): Promise<void>;
  stop(): Promise<void>;
  send(peerId: string, message: RPCMessage): Promise<RPCMessage>;
  onIncoming(wireMsg: any): void;
  unregisterHandler(): void;
  isStarted(): boolean;
}
```

### `NodeTransport`

The node-level transport a `RaftAdapter` uses: one TCP transport shared by every
shard on the node, with `forShard(shardId)` handing back a shard-scoped view.

```typescript
class NodeTransport {
  constructor(config: RaftTcpTransportConfig);
  start(): Promise<void>;
  stop(): Promise<void>;
  send(fromId: string, msgs: any[]): Promise<void>;
  onMessage(handler: (shardId: number, msg: any) => void): void;
  forShard(shardId: number): { send(fromId: string | number, msgs: any[]): Promise<void> };
  sendToShard(fromId: string, shardId: number, msgs: RaftMessage[]): Promise<void>;
  registerPeer(node: { id: number; host: string; port: number }): void;
  getStatus(): { connectedPeers: number[]; totalPeers: number; started: boolean };
}
```

### `MessageCodec`

The TCP wire format for Raft messages: frame length prefix, message type, and
the encode/decode pair both sides share.

### `ConnectionPool`

The mTLS connection pool underneath `RaftTcpTransport`: dial-on-demand, retry
with backoff, a circuit breaker per peer, and a non-blocking connection lookup
so a Raft tick never waits on a TLS handshake.

It owns sockets and nothing else. Framing, buffering and the policy for an
unreachable peer live in `RaftTcpTransport`, which is the only writer.

`dropPeer()` closes a peer's sockets and stops its retry loop while keeping it a
member — what a partition needs, and what `removeNode()` cannot be used for: a cut
peer must come back without a re-registration. `setPeerBlocked()` installs the
predicate the pool consults before a dial, before a retry and on an inbound
socket; it is a predicate rather than a copy of the set, because a partition can be
injected and lifted between two ticks.

`reloadTls()` validates a `RaftTcpTransportTlsConfig` before touching the pool,
then swaps the material used for new dials (including the optional `crl`, which
is passed to `tls.connect` so the server certificate is checked against it),
closes every established and incoming socket and re-dials every known peer itself,
so the next connection is negotiated with the new bundle without waiting for a
send or a health tick. It refuses to run after `stop()` with
`ConnectionPool is stopped`, and a malformed bundle raises `TlsConfigurationError`
while the previous material and sockets keep serving.

```typescript
class ConnectionPool {
  constructor(config: ConnectionPoolConfig);
  addNode(peer: PeerInfo): void;
  removeNode(peerId: number): void;
  dropPeer(peerId: number): void;
  setPeerBlocked(predicate: ((peerId: number) => boolean) | null): void;
  getConnection(peerId: number): Promise<PeerConnection>;
  tryGetConnection(peerId: number): PeerConnection | null;
  onIncoming(peerId: number, socket: TLSSocket): Promise<PeerConnection>;
  markStale(peerId: number): void;
  reloadTls(tlsConfig: RaftTcpTransportTlsConfig): void;
  getCircuitBreakerMetrics(): CircuitBreakerMetric[];
  stop(): Promise<void>;
  readonly connectionCount: number;
  readonly connectedPeers: number[];
}
```

### `PeerConnection`

One TLS socket to one peer, with a write lock (concurrent writers cannot
interleave frames), a health check, and an epoch so a replaced socket is
recognisably stale.

```typescript
class PeerConnection {
  constructor(peerId: number, socket: TLSSocket, epoch?: number);
  write(data: Buffer): Promise<void>;
  sendHeartbeat(): Promise<void>;
  replaceSocket(socket: TLSSocket): void;
  close(): void;
  readonly connected: boolean;
  readonly destroyed: boolean;
  readonly connectionEpoch: number;
}
```

### `MessageCompressor`

Transparent Zstd compression above a size threshold, with a node:zlib fallback
when the native codec is unavailable.

```typescript
class MessageCompressor {
  constructor(options?: { threshold?: number; level?: number });
  compress(data: Buffer): Promise<Buffer>;
  decompress(data: Buffer): Promise<Buffer>;
  getThreshold(): number;
}
```

## Storage

### `SqliteStorage`

The Raft log in SQLite (`better-sqlite3`): log entries with checksums, a KV map
for metadata, snapshot index tracking, WAL checkpointing, group commit for
concurrent writers, crash recovery, and compaction that keeps a truncation hook.

```typescript
class SqliteStorage {
  constructor(opts: SqliteStorageOptions);
  open(): void;
  close(): void;
  appendLogEntry(index: number, term: number, type?: number, data?: Buffer): void;
  getLogEntry(index: number): RaftLogEntry;
  getLogEntries(lo: number, hi: number): RaftLogEntry[];
  getLogsSince(fromIndex: number): RaftLogEntry[];
  truncateLogsBefore(snapshotIndex: number): Promise<void>;
  truncateLogsFrom(fromIndex: number): Promise<void>;
  truncateAllLogs(): Promise<void>;
  getLastIndex(): number;
  getMinIndex(): number;
  getTerm(index: number): number;
  countLogs(): number;
  compactLogs(snapshotIndex: number): Promise<number>;
  verifyLogChecksum(index: number): boolean;
  verifyLogChecksums(lo: number, hi: number): number[];
  setKv(key: string, value: Buffer): void;
  getKv(key: string): Buffer;
  scanKv(prefix: string): { key: string; value: Buffer }[];
  beginBatch(): void;
  endBatch(): void;
  requestFsync(): Promise<void>;
  checkpoint(mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'): void;
  recoverFromCrash(): Promise<{ ok: boolean; message: string }>;
  vacuum(): void;
  stats(): StorageStats;
}
```

`verifyLogChecksums()` returns the indexes whose CRC does not match, which is
what turns silent disk corruption into a reportable failure.

`openSqliteHandleCount` reports how many SQLite handles this process holds. It
exists so a suite can assert that its own teardown returns the count to where it
started — every open should be matched by a close. There is deliberately no
reset: a reset would let a leak be cleared instead of fixed.

### `SqliteNodeStorage`

The embedded Raft core's `NodeStorage` implementation over one `SqliteStorage`:
it exposes `meta`, `log`, `snapshot` and `config` sub-stores that share the same
connection and the same transaction boundary.

```typescript
class SqliteNodeStorage {
  constructor(sqlite: SqliteStorage);
  readonly meta: MetaStorage;
  readonly log: LogStorage;
  readonly snapshot: SnapshotStorage;
  readonly config: ConfigStorage;
  open(): Promise<void>;
  close(): Promise<void>;
  isOpen(): boolean;
}
```

### `SqliteMetaStorage`

Term and vote: `read()` returns `MetaData`, `write(term, votedFor)` persists the
pair atomically.

### `SqliteLogStorage`

The raft-core `LogStorage` view of the log: `append`, `getEntry`, `getEntries`,
`truncateFrom`, `compact`, `reset`.

### `SqliteSnapshotStorage`

The raft-core `SnapshotStorage` view: `readMetadata`, `save`, `load`.

### `SqliteConfigStorage`

The raft-core `ConfigStorage` view: `read()` and `write(voters, learners)` for
the membership configuration.

### `crc32`

Typed access to the CRC32 implementation the WAL integrity checks use, with an
optional partial-CRC input so a running checksum can be extended chunk by chunk.

```typescript
function crc32(input: string | Buffer, partialCrc?: number | Buffer): Buffer;
```

## Engine adapters

### `IStorageEngine` / `EngineApplyContext`

The engine-neutral apply seam: `apply(context, payload)`, `query(request)`,
`snapshot()`, `restore(snapshot)`, `sizeInBytes()`, `close()`. The context
carries the shard id and the log position the entry is being applied at.

### `MemoryStorageEngine`

The reference `IStorageEngine`: a `Map` of string keys with snapshot and restore,
used by tests and documented as the shape a real engine adapter must match.

```typescript
class MemoryStorageEngine {
  apply(context: EngineApplyContext, payload: Buffer): Promise<void>;
  query(request: Buffer): Promise<Buffer>;
  snapshot(): Promise<Buffer>;
  restore(snapshot: Buffer): Promise<void>;
  sizeInBytes(): Promise<number>;
  close(): Promise<void>;
}
```

### `EngineBackedReplica`

Turns an `IStorageEngine` into the `IShardReplica` a Raft group applies to. It
serialises applies through a tail promise, skips replays of entries it already
applied, and fails loudly when a restore leaves a gap instead of pretending the
state is consistent.

When `RaftGroup` drives the replica, the middleware injects the authoritative
Raft `index` and `term` into every entry before `apply()` — a writer cannot know
its own future log position. An index supplied by a transport is never
overwritten. Without this injection `EngineBackedReplica` rejects the apply and
Raft reports a commit whose state never landed.

```typescript
class EngineBackedReplica {
  constructor(options: EngineBackedReplicaOptions);
  apply(entry: ApplyEntry): Promise<void>;
  applyOnce(entry: ApplyEntry): Promise<void>;
  query(request: Buffer): Promise<Buffer>;
  getAppliedIndex(): Promise<number>;
  lastAppliedIndex(): number;
  shardId(): number;
  snapshot(boundaryIndex?: number): Promise<Buffer>;
  restore(snapshot: Buffer): Promise<void>;
  dataSize(): Promise<number>;
  readonly skippedReplays: number;
  readonly forwardJumps: number;
}
```

### `encodeSnapshotEnvelope`

Wraps an engine snapshot in a positioned, checksummed envelope carrying the
shard id, the boundary index and its term, so a snapshot can be validated
against the group it is installed into.

### `decodeSnapshotEnvelope`

Parses and validates an envelope, rejecting a version mismatch, a checksum
mismatch, or a shard id that does not match the expected one.

### `SNAPSHOT_ENVELOPE_VERSION`

The current envelope version (`1`). A bump is a breaking change to the on-disk
snapshot format.

## Sharding

### `ShardManager`

Shard lifecycle over a pluggable `IShardStrategy`: assign, remove, rebalance as
nodes join and leave, and answer "which shard owns this key". Every method
returns an `OperationResult` rather than throwing.

```typescript
class ShardManager {
  initialize(strategy: IShardStrategy): Promise<OperationResult<void>>;
  getShardForKey(key: string): Promise<OperationResult<string>>;
  getShardNodes(shardId: string): Promise<OperationResult<string[]>>;
  getDistribution(): Promise<OperationResult<Record<string, string[]>>>;
  assignShard(shardId: string, nodeIds: string[]): Promise<OperationResult<void>>;
  removeShard(shardId: string): Promise<OperationResult<void>>;
  rebalance(nodeIds: string[]): Promise<OperationResult<void>>;
  addNode(nodeId: string): Promise<OperationResult<void>>;
  removeNode(nodeId: string): Promise<OperationResult<void>>;
  onShardAssigned(callback: ShardAssignedCallback): void;
  onShardRemoved(callback: ShardRemovedCallback): void;
  listShards(): Promise<OperationResult<string[]>>;
}
```

### `HashShardStrategy`

Even distribution by key hash — the strategy to pick when keys have no natural
order and the read pattern is uniform.

### `RangeShardStrategy`

Ordered ranges with explicit boundaries, so range scans stay on one shard;
`splitShard()` cuts a range at a key.

### `ConsistentHashStrategy`

A virtual-node ring: adding or removing a node moves roughly `1/N` of the keys
instead of remapping everything; `estimateRedistributionRatio()` reports how much
a membership change would move.

### `ReshardPlanner`

Describes a reshard and executes it through a migration coordinator.

A reshard has two halves: a shape — which shards, which nodes, what batch size —
and a copy. This class owns the shape; `OnlineShardMigration` owns the copy, and
every number a caller reads here was measured by it.

```typescript
class ReshardPlanner {
  constructor(
    migration?: IOnlineShardMigration,
    onListenerFailure?: ListenerFailureReporter,
    shape?: IReshardShapeExecutor,
  );
  createSplitPlan(sourceShardId: number, splitKey: string): Promise<ReshardPlan>;
  createMergePlan(sourceShardIds: [number, number]): Promise<ReshardPlan>;
  createMovePlan(shardId: number, targetNodeId: string, sourceNodeId?: string): Promise<ReshardPlan>;
  executePlan(plan: ReshardPlan): Promise<string>;
  getProgress(planId: string): Promise<IMigrationProgress | null>;
  verifyConsistency(planId: string): Promise<{ consistent: boolean; mismatches: number }>;
  cancelPlan(planId: string): Promise<void>;
  rollbackPlan(planId: string): Promise<void>;
  onProgress(callback: (progress: IMigrationProgress) => void): () => void;
  listActivePlans(): Promise<ReshardPlan[]>;
  getAllPlans(): ReshardPlan[];
  dispose(): void;
}
```

### What it executes, and what it refuses

It executes **moves**. A move copies one shard, whole, from one node to another,
which is the case the coordinator can prove: it finishes by comparing what the
target holds with what the source has, and that comparison is only meaningful when
the two extents are the same.

A **split** re-keys entries (shard 7 becomes 71 and 72, and `user:5` belongs to one
of them) and a **merge** copies a shard into a target that already holds entries.
Neither has a source count to conserve against by the move's rule. With an
`IReshardShapeExecutor` supplied, `executePlan` proves each shape with the right
rule; without one it refuses them — before a migration is registered — with a
message naming the shard, the boundary or the union involved. A refusal an
operator can act on beats a percentage that measures nothing.

### `ReshardShapeExecutor`

The shape executor proves what the move coordinator cannot. It copies through the
same engine-agnostic source and sink ports and then asks the target what it holds:

- a **split** sums both target shards and compares the total with the source;
- a **merge** counts keys that were not on the target before and compares
  `baseline + new` with the target's final count.

```typescript
class ReshardShapeExecutor implements IReshardShapeExecutor {
  constructor(source: IShardMigrationSource, sink: IShardMigrationSink, options: ReshardShapeOptions);
  execute(request: ReshardShapeRequest): Promise<ReshardShapeOutcome>;
}

interface ReshardShapeOptions {
  route: (key: string, splitKey: string, targets: readonly number[]) => number;
  hasEntry?: (targetNode: string, shardId: number, key: string) => Promise<boolean>;
}
```

`route` is the key-to-shard rule an engine already owns; `hasEntry` is what makes
a union distinguishable from a copy. Neither callback names a database, and a
merge without `hasEntry` is refused. The outcome carries `sourceEntries`,
`targetEntries`, `consistent` and `mismatches` rather than a bare boolean.

`IMigrationProgress` is the coordinator's status in the plan's vocabulary:
`dual-writing` is the initial sync of a plan that asked for dual writes, `migrating`
is the catch-up, `verifying` is the cutover, and `completed` is only reported after
the conservation check passed. `estimatedSizeBytes` seeds the first report — the
only number available before the source is asked — and is replaced by the
measurement from the second one on.

```typescript
const planner = new ReshardPlanner(migration);
const plan = await planner.createMovePlan(7, 'node-b', 'node-a');
const planId = await planner.executePlan(plan);

await planner.getProgress(planId); // preparing -> migrating -> verifying -> completed
await planner.verifyConsistency(planId); // { consistent: true, mismatches: 0 }
```

### `OnlineShardMigration`

The hot-migration coordinator: copies the shard while it serves traffic,
suspends writes for the cutover window, and completes only after the target
reports as many entries as the source holds.

It knows nothing about the database. Reads arrive through `IShardMigrationSource`
and writes through `IShardMigrationSink` — two interfaces, five methods, that any
engine can implement. The unit of enumeration is a **version**, not an offset: a
shard that gains entries during the copy shifts every offset after the insertion
point, so a paged scan would skip or repeat, while a version watermark is
unaffected.

```typescript
class OnlineShardMigration {
  constructor(source: IShardMigrationSource, sink: IShardMigrationSink);
  startMigration(config: IMigrationConfig): Promise<{ migrationId: string }>;
  getStatus(migrationId: string): Promise<IMigrationStatus>;
  cutover(migrationId: string): Promise<void>;
  rollback(migrationId: string): Promise<void>;
  cancel(migrationId: string): Promise<void>;
  waitForCompletion(migrationId: string): Promise<IMigrationStatus>;
  onProgress(listener: (event: MigrationProgressEvent) => void): () => void;
  areWritesSuspended(migrationId: string): boolean;
  getActiveMigrationCount(): number;
  listMigrations(): string[];
}
```

`IMigrationStatus` reports what was measured, not what was attempted:
`entriesCopied` over `entriesTotal` gives `progress`, `bytesCopied` and
`remainingBytes` come from the source's own byte counts, and `caughtUpVersion` is
the watermark the coordinator reached.

Prefer `waitForCompletion()` to polling `getStatus()`: the migration reports its
own completion, and a fixed pause is a guess about how long a copy takes.
`onProgress()` is the same signal for a caller that wants to publish progress while
it runs: one report per applied batch and one per phase change, carrying the status
`getStatus()` would return.

```typescript
const migration = new OnlineShardMigration(shardSource, targetSink);
const { migrationId } = await migration.startMigration({
  shardId: 7,
  sourceNode: 'node-a',
  targetNode: 'node-b',
  batchSize: 512,
  finalSyncTimeoutMs: 5_000,
  pauseWritesOnCutover: true,
});

const status = await migration.waitForCompletion(migrationId);
if (status.phase === 'failed') throw new Error(status.error);
```

Three outcomes are distinct on purpose:

| Outcome                   | `phase`     | Meaning                                                                         |
| ------------------------- | ----------- | ------------------------------------------------------------------------------- |
| Copied and verified       | `completed` | The target holds as many entries as the source, checked after the final pass    |
| A write was lost          | `failed`    | The message names both counts: `the target holds 4 of the source's 5`           |
| The source never quiesced | `failed`    | `did not quiesce within 5000 ms` — writes above the watermark outran the budget |

A manual `cutover()` takes the same final pass and the same check, so it cannot
report a migration the automatic path would have refused.

## High availability

### `HAFailoverDetector`

Detects a leaderless or unresponsive shard from commit-index progress and missed
heartbeats, with a startup grace window and an RTT-adaptive timeout so a slow
network does not read as a failure.

```typescript
class HAFailoverDetector {
  constructor(
    config: Partial<HAFailoverDetectorConfig>,
    clusterTopology: IClusterTopology,
    consensusLayer: IConsensusLayer,
  );
  registerShard(shardId: string): void;
  unregisterShard(shardId: string): void;
  start(): void;
  stop(): void;
  onFailover(handler: (event: FailoverEvent) => void): void;
  checkNow(): Promise<void>;
  inStartupGrace(): boolean;
  getAdaptiveTimeout(): number;
  updateRTT(ms: number): void;
  getRegisteredShardCount(): number;
}
```

### `HAFailoverCoordinator`

The orchestrator a detector event goes to: verify the failure is real, decide
whether this node should take over, trigger the election, reconfigure Raft, and
re-point clients — reporting each step.

```typescript
class HAFailoverCoordinator {
  constructor(
    consensusLayer,
    clusterTopology,
    consistencyVerifier?,
    clientManager?,
    clockCompensator?,
    fencingManager?,
    detectorConfig?,
  );
  initialize(): void;
  handleFailover(event: FailoverEvent): Promise<boolean>;
  verifyFailure(event: FailoverEvent): Promise<boolean>;
  shouldTakeOver(event: FailoverEvent, localNodeId: string): Promise<boolean>;
  triggerElection(event: FailoverEvent, localNodeId: string): Promise<boolean>;
  handleRaftReconfiguration(event: FailoverEvent): Promise<void>;
  transferLeadership(
    shardId: string,
    targetNodeId: string,
    matchIndex?: number,
    lastLogIndex?: number,
  ): Promise<boolean>;
  getStatus(): HAStatus;
  markNodeRecovered(nodeId: string): void;
  shutdown(): void;
}
```

### `HAClientManager`

Client bookkeeping across a failover: which client is attached to which shard,
and a leader-change notification so drivers reconnect to the new leader.

```typescript
class HAClientManager {
  constructor(config?: Partial<HAClientConfig>);
  registerClient(clientId: string, shardId: string): void;
  unregisterClient(clientId: string): void;
  onLeaderChange(shardId: string, newLeaderId: string, newLeaderAddr: string): void;
  getClientStats(): Record<string, number>;
  getTotalClientCount(): number;
  getClientIdsForShard(shardId: string): string[];
  clearAll(): void;
}
```

### `HAConsistencyVerifier`

Post-failover verification: compare the new leader's commit index and state with
what the cluster agreed on, so a failover that lost entries is reported before
clients observe it.

```typescript
class HAConsistencyVerifier {
  constructor(consensusLayer?: IConsensusLayer);
  verifyConsistency(
    shardId: string,
    consensusLayer: IConsensusLayer,
  ): Promise<{ consistent: boolean; details: string }>;
  verifyNewLeaderConsistency(
    newLeaderId: string,
    shardId: string,
    consensusLayer?: IConsensusLayer,
    preFailoverCommitIndex?: number,
  ): Promise<boolean>;
}
```

### `ClockCompensator`

Estimates per-peer clock offset across data centers, exposes a safety margin,
and converts timestamps between local and peer time — the input an HLC needs
when the two DCs are not NTP-aligned.

```typescript
class ClockCompensator {
  constructor(config?: Partial<ClockCompensatorConfig>);
  estimateOffset(remoteTimestamp: number, localRecvMs?: number): number;
  estimateOffsetForPeer(peerNodeId: string, remoteTimestamp: number, localRecvMs?: number): number;
  getPeerOffset(peerNodeId: string): number;
  getMaxAbsOffset(): number;
  getSafetyMargin(): number;
  toLocalTime(peerNodeId: string, remoteTimestamp: number): number;
  toRemoteTime(peerNodeId: string, localTimestamp: number): number;
  synchronized(): boolean;
  recordNtpSync(ntpTimeMs: number): void;
  getPeerOffsetsSummary(): Record<string, number>;
  reset(): void;
}
```

## Snapshots, streams and PITR

### `SnapshotManager`

Snapshot lifecycle for a group: create with metadata, verify by checksum, list,
find the nearest snapshot to an index, prune by retention, and compact.

```typescript
class SnapshotManager {
  constructor(config?: Partial<SnapshotManagerConfig>);
  init(): Promise<void>;
  shutdown(): Promise<void>;
  createSnapshot(data: Buffer, meta: SnapshotMeta): Promise<SnapshotDescriptor>;
  deleteSnapshot(snapshotId: string): Promise<boolean>;
  getSnapshot(snapshotId: string): Promise<SnapshotDescriptor>;
  listSnapshots(groupId?: string): Promise<SnapshotDescriptor[]>;
  verifySnapshot(snapshotId: string): Promise<VerificationResult>;
  verifyAll(): Promise<Map<string, VerificationResult>>;
  findNearest(index: number, groupId?: string): Promise<SnapshotDescriptor>;
  prune(): Promise<string[]>;
  compact(): Promise<SnapshotDescriptor>;
  totalStorageBytes(): Promise<number>;
  onCreated(callback: (descriptor: SnapshotDescriptor) => void): () => void;
  onPruned(callback: (ids: string[]) => void): () => void;
}
```

### `WalStreamer`

Streams committed log entries to subscribers with per-subscriber position,
filtering, replay from an index, acknowledgement and lag reporting — the
primitive a CDC feed or a read-replica tail sits on.

Bound to a `WatermarkSource`, it emits only entries the group has committed and
labels every event with the applied position it reached. Unbound, it tails
storage exactly as before.

```typescript
class WalStreamer {
  init(storage: IWalStorage, config?: Partial<WalStreamConfig>, watermark?: WatermarkSource): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(subscriberId: string, handler: StreamHandler, filter?: StreamFilter): Promise<StreamSubscription>;
  unsubscribe(subscriptionId: string): Promise<void>;
  replay(fromIndex: number, toIndex: number, handler: StreamHandler, filter?: StreamFilter): Promise<number>;
  ack(ack: StreamAck): Promise<void>;
  getPosition(): Promise<{ sequence: number; entryIndex: number }>;
  getLag(subscriberId: string): Promise<number>;
  catchUp(subscriberId: string): Promise<number>;
  getSubscriptions(): Promise<StreamSubscription[]>;
  getWatermarks(options?: { requireGlobal?: boolean }): Promise<GroupWatermark[]>;
}
```

`StreamFilter.requireWatermark` turns a read below a required position into
`E_WATERMARK_NOT_REACHED` with both numbers attached, instead of a short result
that a caller cannot distinguish from "nothing matched".

### `RaftLogWalStorage`

`IWalStorage` over the log this node already has: the reader a host needs to put
`WalStreamer` in front of a Raft log without writing its own WAL access.

```typescript
class RaftLogWalStorage implements IWalStorage {
  constructor(source: RaftLogSource, groupId?: string);
  read(index: number): Promise<OperationResult<LogEntry | null>>;
  readRange(startIndex: number, endIndex: number): Promise<OperationResult<LogEntry[]>>;
  lastEntry(): Promise<OperationResult<LogEntry | null>>;
  length(): Promise<OperationResult<number>>;
  latestSnapshot(): Promise<OperationResult<SnapshotMeta | null>>;
  close(): Promise<void>;
}
```

Five writes — `append`, `appendBatch`, `truncate`, `deleteFrom`,
`storeSnapshot` — refuse by name: _this view of the Raft log is read-only:
consensus decides every index_. A component handed the log to read that could
still append to it would be a second writer on a log whose positions are agreed
by quorum.

Two numbers read differently here than on a WAL the caller owns:

- `length()` is the width of the retained range, not the last index. A log
  compacted to 40 001 has a length of one; answering 40 001 would size a batch
  that reads nothing.
- `close()` releases nothing. The log belongs to the node, so a relay that stops
  must not end it.

`timestamp` is `0` when the source records none — "not recorded", not an event in 1970. A view that stamped `Date.now()` at read time would give the same entry a
different timestamp on every poll, and a consumer de-duplicating on it would see
a new entry each time.

### `adapterLogSource`

Binds `RaftLogWalStorage` to anything that can answer three reads — a
`RaftLogAdapterView`: entries from an index, the retained bounds, and the current
snapshot. `RaftAdapter` satisfies it structurally, so no class needs to be
constructed to stream its log; a group manager or a stand-in does too.

The snapshot boundary is re-read per call rather than cached. It is the answer to
"has this entry been compacted away", and a stale boundary either replays entries
the node no longer holds or skips a range it still does.

```typescript
const wal = new RaftLogWalStorage(adapterLogSource(group.getRaftAdapter()), 'shard-1');
await streamer.init(wal, { batchSize: 64 });
```

### `WatermarkSource`

The read-only view of consensus progress a host supplies: `committed()` gates
emission, `applied()` answers `requireWatermark`, `groups()` answers
`getWatermarks()`. Every method is optional; a source that supplies none leaves
the stream tailing storage and certifying nothing.

### `GroupWatermarkSource`

Reads one group's position from a `GroupProgressView` (its `getProgress()` and,
optionally, `getTerm()`) plus the host's applied index. A group that cannot report
progress yields `ok: false` and a zero position, so nothing is emitted rather than
something unverifiable.

### `MultiGroupWatermarks`

Composes several sources into one cross-group view. It deliberately answers no
single-group question: `requireGlobal` on `getWatermarks()` refuses with
`NON_GLOBAL_SNAPSHOT` naming the groups that could not vouch.

### `WalStreamError`

The named refusals of the stream: `E_WATERMARK_NOT_REACHED`,
`E_WATERMARK_SOURCE_MISSING` and `NON_GLOBAL_SNAPSHOT`, each carrying the numbers
that produced it (`requested`/`published`, or the group list).

### `GroupPosition`

A `(groupId, lsn)` coordinate: the pair that makes a log position unique once more
than one group exists. A bare index repeats across groups, so a dedup key, a CDC
checkpoint or a watermark must carry both dimensions. Constructed as
`new GroupPosition(groupId, lsn)`; `equals()` compares both, and the empty group id
denotes a single-group deployment whose persisted form is the bare lsn.

### `PITRManager`

Point-in-time recovery: checkpoint the snapshot, keep the WAL after it, and
restore to a timestamp by replaying entries onto the nearest checkpoint. RPO is
reported rather than assumed.

```typescript
class PITRManager {
  constructor(config?: Partial<PITRConfig>);
  enable(shardId: string): void;
  disable(shardId: string): void;
  recordWAL(entry: WALEntry): void;
  recordWALBatch(entries: WALEntry[]): void;
  createCheckpoint(shardId: string, snapshotIndex: number, snapshotTerm: number, snapshotData: Buffer): PITRCheckpoint;
  restore(shardId: string, targetTimestamp: number): Promise<PITRRestoreResult>;
  getCheckpoints(shardId: string): PITRCheckpoint[];
  getRPO(shardId: string): number;
  enforceWALRetention(shardId: string): void;
  enforceCheckpointRetention(shardId: string): void;
  reset(): void;
}
```

### `MerkleTree`

The anti-entropy digest used to find divergent key ranges without shipping the
data: `build`/`add` the entries, compare roots, and `difference()` returns the
ranges that differ.

```typescript
class MerkleTree {
  build(entries: Entry[]): void;
  add(entries: Entry[]): void;
  rootHash(): string;
  computeRoot(): string;
  difference(other: MerkleTree): string[];
}
```

## Observability

### `HealthProbe`

A registry of named probes aggregated into the three Kubernetes-shaped answers:
`liveness()` (should this process be restarted), `readiness()` (should it
receive traffic), `startup()` (has it finished initialising).

```typescript
class HealthProbe {
  constructor(options?: HealthProbeOptions);
  register(name: string, probe: () => ProbeAnswer): void;
  markStartupComplete(): void;
  recordFatalError(): void;
  recordListenerFailure(source: string, error?: unknown, at?: number): void;
  readonly listenerFailures: readonly ListenerFailure[];
  liveness(): ProbeResult;
  readiness(): Promise<ProbeResult>;
  startup(): ProbeResult;
  fullStatus(): Promise<HealthStatus>;
}

const DEFAULT_PROBE_TIMEOUT_MS: number; // 100, the readiness budget

interface HealthProbeOptions {
  probeTimeoutMs?: number; // default: DEFAULT_PROBE_TIMEOUT_MS
  timer?: ProbeTimer;
}

interface ProbeTimer {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
```

`ProbeAnswer` is `ProbeResult | Promise<ProbeResult>`. A registered readiness
probe may therefore reach a peer; the orchestrator awaits it and names both the
probe and its reason in the verdict. Liveness and startup stay synchronous — a
check that can hang cannot detect a hung process. Both `readiness()` and
`fullStatus()` are awaited by callers.

Every awaited answer is bounded by `probeTimeoutMs` (default
`DEFAULT_PROBE_TIMEOUT_MS` = 100 ms). A probe that never settles — a peer with
no deadline, a lock never released — becomes a named `timed out` failure rather
than leaving the health endpoint pending for ever. `ProbeTimer` is the
engine-agnostic clock seam: a deployment with a virtual or monotonic clock can
inject its own `setTimeout`/`clearTimeout`, and a test can fire the deadline
without sleeping. `createClusterHealth` accepts the same options and forwards
them to its `HealthProbe`.

A swallowed listener failure is **not** a fatal error: it degrades `readiness()`
(the node should not take new traffic until its health signals are trustworthy)
but leaves `liveness()` untouched, because a broken observer does not mean the
process is dead.

### `createClusterHealth`

The engine-agnostic composition root: one `HealthProbe` and one reporter that
every listener-owning component can share. Pass the returned `reporter` to a
component's `onListenerFailure` hook; a swallowed exception then degrades
readiness with the component's name attached. Accepts an optional `now` clock.

```typescript
function createClusterHealth(options?: { now?: () => number }): {
  health: HealthProbe;
  reporter: ListenerFailureReporter;
};
```

### `createHealthFailureReporter`

Adapts a `HealthProbe` into a `ListenerFailureReporter`, for applications that
own their probe and only need the adapter.

```typescript
function createHealthFailureReporter(health: HealthProbe): ListenerFailureReporter;
```

### `ignoreListenerFailure`

The inert default reporter. Components use it when no hook is supplied, so an
application that does not wire health keeps the historical behaviour exactly.

```typescript
const ignoreListenerFailure: ListenerFailureReporter;
```

### `LoggingAdapter`

A structured logger with bound context and per-component children, wrapping a
pino-compatible base logger so the host application keeps one log pipeline.

```typescript
class LoggingAdapter {
  constructor(component: string, bindings?: Record<string, unknown>, base?: Logger);
  child(bindings: Record<string, unknown>): ILogger;
  trace(msg: string): void;
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  fatal(msg: string): void;
  raw(): Logger;
}
```

### `traceContext`

Async-local trace ids: `runWith` / `runWithAsync` bind an id to a call tree and
`getTraceId()` reads it, so one client request is one trace across every shard
it touches.

```typescript
const traceContext: {
  getTraceId(): string;
  runWith<T>(traceId: string, fn: () => T): T;
  runWithAsync<T>(traceId: string, fn: () => Promise<T>): Promise<T>;
};
```

### `RaftMetricsCollector`

In-process counters and gauges for a group — leader changes, proposals by
outcome, commit latency, term, log size, peer count — with a Prometheus text
exposition.

```typescript
class RaftMetricsCollector {
  recordLeaderChange(): void;
  recordProposal(success: boolean): void;
  recordCommitLatency(ms: number): void;
  setTerm(term: number): void;
  setLogSizeBytes(bytes: number): void;
  setPeerCount(count: number): void;
  snapshot(): RaftMetricsSnapshot;
  toPrometheus(prefix?: string): string;
  reset(): void;
}
```

### `clusterControlPort` (from `@agentix-e/db-cluster/assemblers`)

Answers C-11 … C-20 of `@agentix-e/db-node/control` from a live
`RaftGroupManager`: the six read endpoints, the two drills that need no group
handle (C-19, C-20), and the partition drill (C-17, C-18) when the host supplies a
`partitions` seam.
Nothing is cached: every answer is read from the group at the moment of the
request, because a cached commit index is a historical claim dressed as a current
one.

```typescript
import { clusterControlPort } from '@agentix-e/db-cluster/assemblers';
import { ControlServer } from '@agentix-e/db-node/control';

const control = new ControlServer({
  port: 9_441,
  authorize: () => ['read', 'admin'],
  capabilities: {
    cluster: clusterControlPort({
      manager, // the live manager
      members: (groupId, ids) => ids.map((id) => names[id]), // raft id → your names
      snapshotBytes: (groupId) => sizes.get(groupId) ?? null,
      readSnapshot: () => readFileSync(join(dataDir, 'snapshot.bin')), // optional
      partitions: (groupId) => adapter.partitionSeam(), // optional; C-17/C-18
      writes: {
        // optional; C-21/C-22
        commit: (payload, timeoutMs) =>
          group.proposeAt({ command: 'drill', data: encode(payload) }).then((at) => at.index),
      },
    }),
  },
});
```

| Endpoint              | Answered from                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------ |
| C-11 groups           | `getMembership()` per group, `getLeader()`, `getTerm()`, `getProgress()`                   |
| C-12 group            | the local replica's own log position, plus the leader's `getPeerProgress()`                |
| C-13 leader           | `getLeader()`, the host's port mapping, and the leader's quorum ledger                     |
| C-14 replicas         | one entry per local shard: role, term, applied index, restore state                        |
| C-15 checkpoint       | `readSnapshotMeta()` before and after `trySnapshot()` — a no-op says so                    |
| C-16 positions        | `getProgress().commit` per local group                                                     |
| C-19 linearizability  | `runLinearizabilityDrill()` over the caller's history, plus the vacuity check              |
| C-20 snapshot         | `runSnapshotEnvelopeDrill()` over `readSnapshot()` when the host supplies it               |
| C-17 / C-18 partition | a `PartitionController` over the host's seam, with names resolved through `members`        |
| C-21 burst            | `runBurstDrill()` over the host's `writes` seam: failures, observed peak, distinct indices |
| C-22 persistence      | `runPersistenceDrill()` over the same seam, with this node's own checkpoints               |

C-17/C-18 are omitted entirely when `partitions` is absent, so the control plane
reports them as `E_CAPABILITY_GAP` rather than as endpoints that always answer
`applied: false`. C-21/C-22 are omitted on the same rule when `writes` is absent: a
host that cannot name the log position of an acknowledged write can only produce a
report that looks like a measurement. A seam is also refused per request when it returns `null` for a
group — a node whose transport has no sockets to cut says so in `detail`.

Three values are `null` because this node cannot prove them, and `0` would be a
real position: a peer's `matchIndex`/`nextIndex` on a follower, a peer's
`appliedIndex` everywhere, and `partitioned` on anything that is not the leader. A
single-voter group is the exception that needs no ledger: its majority is itself.

`RaftGroup.isInMajority()` answers from the same ledger. It reads
`getQuorumHealth()` first, because that ledger records completed round trips
through the innermost transport and therefore empties when a partition stops the
sends. Only when the adapter keeps no ledger does it fall back to the protocol
messages the _group layer_ saw — which is zero whenever raft-core owns the
transport. When neither channel exists the answer is `known: false`, not `false`:
counting a missing voter list as `[self]` would have every isolated node claim a
majority, and counting it as empty is what made all three nodes of a healthy
cluster report a minority partition. `fencingRequest()` reads that evidence and
refuses to mint with `fencingState: 'unknown'` rather than entering read-only for
a partition nobody measured.

### `facesControlPort` and `frameFacePort` (from `@agentix-e/db-cluster/assemblers`)

C-06 … C-10 are about a process this one may not own, and that is the shape of the
API: `facesControlPort` assembles the five endpoints from callbacks and leaves out
every member the host did not supply, so the control plane refuses it as
`E_CAPABILITY_GAP` instead of calling something that would have to invent an answer.
A restart especially: ending a process and starting another needs a supervisor, and a
face that restarted inside the control plane's own process would prove nothing about
a face that can crash.

```typescript
import { facesControlPort, frameFacePort } from '@agentix-e/db-cluster/assemblers';

// One face in this process: list, describe, drain, reload. No restart — a process
// cannot replace itself, and the endpoint says so.
capabilities: {
  faces: frameFacePort({
    faceId: 'edge-a',
    face,
    next: () => ({ upstream: { host: '127.0.0.1', port: 45_012 } }),
  }),
}

// Or the general form, for a supervisor that owns the process:
capabilities: {
  faces: facesControlPort({
    faces: () => supervisor.list(),
    describe: (faceId) => supervisor.describe(faceId),
    drain: (faceId, options) => supervisor.drain(faceId, options),  // optional
    restart: (faceId) => supervisor.restart(faceId),                // optional
    reload: (faceId) => supervisor.reload(faceId),                  // optional
  }),
}
```

| Endpoint     | Answered from                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------- |
| C-06 faces   | the host's list: id, codec, port, pid, state keys, current port, redirects                     |
| C-07 face    | the counters the face itself observed: peak in flight, queue depth, upstream errors            |
| C-08 drain   | `FrameFace.drain(timeoutMs)` — `drained: false` on timeout, a refusal rather than an exception |
| C-09 restart | the host's supervisor only; absent when the face is not a separate process                     |
| C-10 reload  | `FrameFace.reload()` — the listener survives, in-flight work finishes on the old upstream      |

`null` from `drain`, `restart` or `reload` means this node owns no face by that name,
which the endpoint answers as `404`. It is not `{ drained: false }`: that is a face
that ran out of its grace period with work still in progress — wait or escalate —
while an unknown face is one that will never drain.

`FrameFace.reload()` retires the upstream it replaces rather than closing it, so a
request already in flight is answered by the state owner it started on. See
[`edge.md`](edge.md#reload--a-new-upstream-behind-the-same-listener).

### `statusControlPort` (from `@agentix-e/db-cluster/assemblers`)

C-02 is the page an operator reads before deciding which other page to read, so its
value is entirely in its agreement with them. `statusControlPort` derives the face
rows with `frameFaceSummary` — the function C-06 lists with — and the queue row from
the same `stats()` read, which makes the agreement structural rather than a promise.

```typescript
import { statusControlPort } from '@agentix-e/db-cluster/assemblers';

capabilities: {
  status: statusControlPort({
    faces: [{ faceId: 'edge-a', face }],
    groups: () => clusterControl.list(),   // the same summaries C-11 serves
    federation: () => federation.report(), // omit when this node does not federate
  }),
}
```

Three rules, each of them a way two pages could have disagreed:

- **One read per face per answer.** `stats()` is called once and the snapshot feeds
  both the face row and the queue row, so a request landing between two reads cannot
  produce an answer whose halves belong to different instants.
- **The queue is the sum over this node's faces.** `depth` and `inFlight` are gauges
  and `rejected` a counter; adding them answers "how much work is queued on this
  node". A node with one face reports exactly what C-07 reports for it.
- **A group's committed position is projected from the summary C-11 serves**, not
  queried again, so the status page cannot show a commit index the cluster page
  contradicts. Index `0` is reported: it is the empty log, not an absent value.

Every member is optional. A node with no groups reports `groups: []` and
`positions: {}`, and a node with no federation reports `federation: null` — the
documented "this node does not federate", which is not a report of zeroes.

## Consistency drills

Two drills answer the control plane's verification endpoints. Both are pure with
respect to the host: one reads a caller's history, the other reads (never writes)
an envelope.

### `runLinearizabilityDrill`

```typescript
function runLinearizabilityDrill(input: {
  history: readonly unknown[];
  negative?: readonly unknown[];
  maxStates?: number;
}): LinearizabilityDrillReport;

interface LinearizabilityDrillReport {
  linearizable: boolean | null;
  fuzzyValid: boolean;
  negativeCase: { detected: boolean; detail: string };
  detail: string | null;
}
```

`linearizable` is `null` in two situations that are not a violation: the bounded
search reached its state cap, and the history could not be read as a register
history at all. The second is reported in `detail`, naming the first entry that is
not an event — the checker throws on an unpaired return, and a thrown error at the
control surface becomes a 500, which is the wrong answer to a malformed request.

`negativeCase` is the vacuity check: a checker that accepts everything also
accepts a correct history, so only a history that _must_ be rejected separates the
two. A negative history that is itself linearizable, unreadable or undecidable is
reported as `detected: false` with the reason, never as a pass.

### `runSnapshotEnvelopeDrill`

```typescript
function runSnapshotEnvelopeDrill(
  input?: { read?: () => Buffer | null },
  deps?: { encode?: (envelope: SnapshotEnvelope) => Buffer; decode?: (bytes: Buffer) => unknown },
): SnapshotDrillReport;

interface SnapshotDrillReport {
  version: number;
  corruptRejected: boolean;
  detail: string;
}
```

The drill decodes the envelope (the host's bytes when it can supply them, a
synthesized one of the current version otherwise), flips one bit, and decodes
again. It never writes: a drill that corrupts the file on disk leaves a node
unstartable if it crashes halfway, and the question worth asking is about the code
path every restore runs.

Three outcomes are distinguished because they call for different actions: bytes
the node holds that do not decode are a finding about _this node_; a flipped
envelope that decodes is a finding about _this build's decoder_; a refusal is the
pass. `deps` exists so the second can be observed without waiting for the decoder
to develop the bug.

## Errors and enums

### `ClusterError`

The error type thrown across the package boundary. It carries a stable `code`
from `ClusterErrorCode` and preserves `cause`, so a caller can distinguish a
retryable failure (port in use, `ENOENT`) from a fatal one without matching on
message text.

```typescript
class ClusterError extends Error {
  constructor(message: string, code?: ClusterErrorCode, options?: { cause?: unknown });
  readonly code: ClusterErrorCode;
}
```

### `ReadNotProvenError`

Thrown by `RaftGroupManager.proposeRead()` when a lease is in force and the node cannot
honour it. `reason` is the adapter's `ReadProof` reason verbatim, so an operator can tell a
lost majority from a role change between the check and the read.

```typescript
class ReadNotProvenError extends Error {
  readonly code: 'E_READ_NOT_PROVEN';
  constructor(shardId: number, reason: ReadProofAbsence);
  readonly shardId: number;
  readonly reason: ReadProofAbsence;
}
```

### `ReadPathUnavailableError`

Thrown by every SQL read entry point when the shard cannot serve the read that was
asked of it. The three reasons are separate facts because the remedies differ:
installing a handler is not the same fix as registering a SQL port, and asking for
bytes from a shard with no handler is not the same mistake as asking for rows from a
shard with only an engine port.

```typescript
class ReadPathUnavailableError extends Error {
  readonly code: 'E_READ_PATH_UNAVAILABLE';
  constructor(shardId: number, reason: ReadPathAbsence);
  readonly shardId: number;
  readonly reason: ReadPathAbsence;
}
```

| `reason`                   | Thrown by                 | Remedy                                                      |
| -------------------------- | ------------------------- | ----------------------------------------------------------- |
| `engine-handler-installed` | `read()`, `proposeRead()` | Use `readBytes()`; the engine speaks its own format         |
| `no-sql-port`              | `read()`, `proposeRead()` | Implement `sqlQuery()`, or install a handler and read bytes |
| `no-read-handler`          | `readBytes()`             | Call `setReadHandler()`, or read SQL through `read()`       |

### `ConsensusRole`

The three Raft roles: `ConsensusRole.Follower`, `ConsensusRole.Candidate`,
`ConsensusRole.Leader`.

### `LogEntryType` and the embedded Raft core types

The patched Raft core (a fork of `@maboke123/raft-core` 0.2.1) ships inside this
package, so the shapes its public members expose (`RaftAdapter.transport`,
`SqliteNodeStorage.meta/log/snapshot/config`) are re-exported from the package
root. `LogEntryType` is the replicated entry category enum: `COMMAND`, `CONFIG`
or `NOOP`.

Three names collide with the cluster's own types and are published under a
`Core` alias: `CoreLogEntry` (`LogEntry`), `CoreInstallSnapshotRequest`
(`InstallSnapshotRequest`) and `CoreInstallSnapshotResponse`
(`InstallSnapshotResponse`). The other re-exports keep the core's names:
`Transport`, `MessageHandler`, `RPCMessage`, the payload interfaces
(`RequestVoteRequest`, `RequestVoteResponse`, `AppendEntriesRequest`,
`AppendEntriesResponse`, `InstallSnapshotRequest`,
`InstallSnapshotResponse`), the six message envelopes
(`RequestVoteRequestMessage`, `RequestVoteResponseMessage`,
`AppendEntriesRequestMessage`, `AppendEntriesResponseMessage`,
`InstallSnapshotRequestMessage`, `InstallSnapshotResponseMessage`), `Command`,
`ClusterConfig`, `ClusterMember`, and the storage contracts `MetaStorage`,
`MetaData`, `LogStorage`, `LogStorageMeta`, `SnapshotStorage`, `SnapshotMetaData`,
`Snapshot`, `ConfigStorage` and `ConfigStorageData`.

## Types

| Type                                                                                     | What it describes                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RaftConfig`                                                                             | Node id, peers, election and heartbeat ticks, storage, transport, snapshot interval, pre-vote and check-quorum flags                                                                                      |
| `Membership` / `MembershipChange` / `MembershipChangeResult`                             | Voters, learners, the change being proposed, and whether it committed                                                                                                                                     |
| `QuorumHealth`                                                                           | Window size, majority, whether a quorum was heard inside it, and which peers were not                                                                                                                     |
| `ReadProof` / `ReadProofAbsence`                                                         | Whether a node may answer a read locally, the index to reach first, and the five reasons it may not                                                                                                       |
| `ReadPath` / `ReadPathAbsence` / `SqlReadPort`                                           | Which of the three read arrangements a shard has — engine bytes, a SQL port, or neither — and why                                                                                                         |
| `CommittedEntry`                                                                         | `{ index, term, data }` — a log position and its payload                                                                                                                                                  |
| `ApplyEntry`                                                                             | The entry shape a replica applies, including the idempotency `msgId`                                                                                                                                      |
| `EngineIOHooks` / `EngineReadHandler` / `EntryForwardHandler` / `LeaderLocalityResolver` | Engine-supplied read, forward and locality callbacks that carry opaque bytes without SQL or protocol assumptions                                                                                          |
| `RaftHealthStatus`                                                                       | Per-shard leader, term, commit index, applied index, last log index and `applyLag`                                                                                                                        |
| `RaftPeerStatus`                                                                         | Per-shard peer list, connected count and learner count                                                                                                                                                    |
| `RaftGroupQuorumResult`                                                                  | `{ quorumMet, required, actual, total, type }`                                                                                                                                                            |
| `LearnerInfo`                                                                            | A learner's matched index and catch-up state                                                                                                                                                              |
| `SnapshotMeta` / `SnapshotDescriptor` / `SnapshotEnvelope`                               | Snapshot position, on-disk record, and the checksummed wire form                                                                                                                                          |
| `ShardSnapshotMeta`                                                                      | What a node recorded about a snapshot it took: shard, node, log position and timestamp                                                                                                                    |
| `RaftSnapshotMeta`                                                                       | raft-core's log-level snapshot record: `snapshotIndex`, `snapshotTerm` and the `hardState` beside it                                                                                                      |
| `TransitionPhase` / `TransitionResult` / `TransitionOptions`                             | Joint-consensus phase, outcome, and retry policy                                                                                                                                                          |
| `FencingConfig` / `FencingStatus` / `FenceState`                                         | Lease length, escalation action, and the state machine                                                                                                                                                    |
| `SessionConfig` / `SessionEntry` / `ISessionManager`                                     | Session TTL, the entry, and the interface                                                                                                                                                                 |
| `RaftEvent` and its variants                                                             | `LeaderElectedEvent`, `LeaderLostEvent`, `StepDownEvent`, `ProposalCommittedEvent`, `ProposalAppliedEvent`, `SnapshotCreatedEvent`, `SnapshotRestoredEvent`, `RoleChangedEvent`, `MembershipChangedEvent` |
| `IConsensusLayer` / `IClusterTopology` / `IOutboxWriter` / `IShardReplica`               | The seams the HA and consensus layers are built on                                                                                                                                                        |
| `IShardStrategy` / `IShardManager` / `IReshardPlanner` / `IOnlineShardMigration`         | The sharding seams                                                                                                                                                                                        |
| `IShardMigrationSource` / `IShardMigrationSink` / `ShardScanEntry` / `ShardVolumeStats`  | The two ports a hot migration reads and writes through                                                                                                                                                    |
| `RaftMessage` / `RaftEntry`                                                              | The wire shape a transport sends: numeric `msgType`, decimal-string ids, and the entries it carries                                                                                                       |
| `FramesDroppedEvent`                                                                     | Why the transport discarded frames: `buffer-full` or `flush-failed`, with the count and the head of the oldest                                                                                            |
| `RaftConsensusPhase`                                                                     | The phase a joint-consensus transition is in: `stable`, `joint`, `transitional`                                                                                                                           |
| `ClusterErrorCode`                                                                       | The stable codes `ClusterError` carries across the package boundary                                                                                                                                       |
| `OperationResult`                                                                        | `{ success, error? }` — the sharding layer's non-throwing result                                                                                                                                          |

## Where the exhaustive list lives

This page is the map: every exported value, what it is for, and the methods a
caller uses. The declaration that wins is the one in `src/` — every signature
above is a copy of it, and `pnpm check:docs-api` is what keeps the copy honest.
