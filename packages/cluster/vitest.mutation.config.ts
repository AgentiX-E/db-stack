import { defineConfig } from 'vitest/config';
import baseConfig from './vitest.config';

/**
 * Configuration for the mutation suite.
 *
 * Stryker needs a test set narrow enough that a single mutant can be judged in
 * seconds — the whole suite is 1 976 cases and a dry run of it costs minutes
 * before the first mutant is even generated. This config names the files that
 * exercise the modules in `stryker.config.json`'s `mutate` list. When that list
 * grows, this one grows with it; `check:gates` fails if the two disagree.
 *
 * `fileParallelism: false`, and that is a measurement rather than a preference.
 * With it on, three clean runs of this config produced failures in two of them —
 * `SqliteError: disk I/O error` from `pragma journal_mode = WAL`, and a different
 * test each time — with **no mutant applied at all**. The suites are individually
 * isolated (`mkdtemp` per file), so what they share is the box: SQLite WAL
 * bookkeeping, and a runner on which Stryker already runs four workers, each with
 * its own sandbox copy of the repository. Four files in parallel inside each of
 * those multiplies processes to sixteen for a suite that takes five seconds.
 *
 * A flaky test is worse than a slow one here for a specific reason: it fails
 * *because of the mutant* in the runner's accounting. Replaying the 133 reported
 * survivors made that concrete — 68 of them "failed" while the same suite passes
 * them one at a time — so the score was being moved by noise in both directions.
 * With parallelism off, four of four runs pass, and the number means what it says.
 */
const base = baseConfig as unknown as {
  test: Record<string, unknown> & { coverage?: Record<string, unknown> };
};

export default defineConfig({
  ...(baseConfig as Record<string, unknown>),
  test: {
    ...base.test,
    include: [
      'src/__tests__/unit/SqliteStorage.test.ts',
      'src/__tests__/unit/SqliteStorageConcurrency.test.ts',
      'src/__tests__/unit/SqliteStorage.handle-lifecycle.test.ts',
      'src/__tests__/unit/SqliteStorage.durability.test.ts',
      'src/__tests__/unit/SqliteNodeStorage.test.ts',
      // The transport. Five suites under a mocked pool and one over real mTLS
      // between two real transports — the one that fails on purpose, because the
      // ordering defect it was written for needs a loaded machine to appear
      // otherwise (`RaftTcpTransport.ordering.test.ts`, iteration 70).
      'src/__tests__/unit/RaftTcpTransport.test.ts',
      'src/__tests__/unit/RaftTcpTransport.start.test.ts',
      'src/__tests__/unit/RaftTcpTransport.buffering.test.ts',
      'src/__tests__/unit/RaftTcpTransport.socket.test.ts',
      'src/__tests__/unit/RaftTcpTransport.storm.test.ts',
      'src/__tests__/unit/RaftTcpTransport.ordering.test.ts',
      // 3.1.0: PEM CRL enforcement and live TLS material rotation.
      'src/__tests__/unit/RaftTcpTransport.crl.test.ts',
      'src/__tests__/unit/RaftTcpTransport.send-order.test.ts',
      // The assemblers: which member leaves, which batch runs, which transport is
      // told to drop traffic. A mutant there is not a wrong number on a graph — it
      // is a group that loses quorum or a partition that only exists on one side.
      // They arrived from the operations tree, which is why this file says
      // `src/assemblers` where it used to say `packages/cluster`.
      'src/assemblers/membership/__tests__/quorum.test.ts',
      'src/assemblers/scaling/__tests__/ClusterScalingExecutor.test.ts',
      'src/assemblers/rollout/__tests__/ClusterRolloutPlanner.test.ts',
      'src/assemblers/chaos/__tests__/RaftFaultTranslator.test.ts',
      // The fencing decision and the files that depend on it. The token suite is
      // the one that has to notice a reversed comparison; the manager suite is what
      // notices the token half being dropped from `checkWriteAllowed()`.
      'src/__tests__/unit/FencingToken.test.ts',
      'src/__tests__/unit/FencingManager.token.test.ts',
      // IT-102: the two P3-86 cluster decision files are judged by these two
      // suites, colocated with the code they exercise as the federation suites are.
      'src/consensus/routing/LogicalPrimaryResolver.test.ts',
      'src/consensus/idempotency/Idempotency.test.ts',
      // IT-104: the C-04 composition root is judged by its own colocated suite.
      'src/observability/ClusterHealth.test.ts',
      // IT-119: judges the clamp itself, not only its consumers.
      'src/consensus/helpers/MonotonicClock.test.ts',
      // IT-209: the control assemblers. Three suites, one per file, because each
      // assembler is a projection of a different live object and a mutant has to be
      // blamed on the projection it changed.
      // IT-394: the rolling-upgrade planner and quorum health bridge.
      // IT-395: the live Raft membership and majority profile over them.
      'src/assemblers/rollout/__tests__/IT394-cluster-rollout-adapters.test.ts',
      'src/assemblers/rollout/__tests__/IT395-cluster-live-rollout.test.ts',
      'src/assemblers/control/__tests__/StatusControlPort.test.ts',
      'src/assemblers/control/__tests__/FacesControlPort.test.ts',
      'src/assemblers/control/__tests__/ClusterControlPort.test.ts',
      // IT-276: the decision layer, judged by the two suites that measure it — the
      // register's arithmetic and the client's behaviour around it. The integration
      // suite that runs three TLS groups is deliberately not here: it needs seconds per
      // case, and a mutant has to be judged in one.
      'src/__tests__/unit/DecisionRegister.test.ts',
      'src/__tests__/unit/RaftDecisionLog.test.ts',
      // IT-280/IT-281: the read path added to the same file — a barrier that answers an
      // index and a log that answers from it — and the watchdog arithmetic the lease
      // rests on. Judged here rather than in a separate run because a mutant in the read
      // path and a mutant in the register are the same question: does the suite object?
      'src/__tests__/unit/IT280-the-read-that-proved-itself.test.ts',
      // IT-329: the cases that kill what the first runs of the decision layer and the
      // idempotency coordinator left alive — replay returns, index zero, shape envelopes,
      // timer cleanup, watermark boundaries, canonical text and guard ordering.
      'src/__tests__/unit/IT329-decision-and-idempotency-survivors.test.ts',
      // IT-331: what the transport's 76 survivors asked for — Buffer PEM material,
      // the wait budget's two clocks, the health check without a pool, heartbeat
      // classification after its queue drains, dial dedup and cleanup, the flush
      // schedule, the peer receive queue, the buffer key and the compression bit.
      'src/__tests__/unit/IT331-raft-transport-survivors.test.ts',
      // IT-332: the residual cluster survivors outside the transport — the
      // decision budget, partition refusal join, control names, rollout fallback,
      // closed timestamp tie, fencing spellings, leader-id strictness, health
      // options and the storage checkpoint/guard/group-commit timer.
      'src/__tests__/unit/IT332-cluster-residual-survivors.test.ts',
      // IT-341: the replicated artifact registry, judged by the two suites that import
      // its four modules: the wire/register/replica round-trips and the store over a real
      // replication loop port with its refusals. Without them every mutant in those files
      // reported NoCoverage — a verdict that is "no test was asked", not "no test objected".
      'src/__tests__/unit/IT341-artifact-replication.test.ts',
      'src/__tests__/unit/IT341-cluster-artifact-store.test.ts',
      // IT-359: the artifact survivor pass (canonical base64, snapshot edges, watermarks).
      'src/__tests__/unit/IT359-cluster-artifact-mutation-convergence.test.ts',
      // IT-342: the audit carrier, judged by its wire/register/replica and client/port suites.
      'src/__tests__/unit/IT342-audit-register.test.ts',
      'src/__tests__/unit/IT342-cluster-audit-trail.test.ts',
      // IT-344: the projection and anchor witness, judged by their two suites. Both
      // import `AuditProjection.ts`/`AuditAnchors.ts`, so a mutant there is asked a
      // question instead of reporting NoCoverage.
      'src/__tests__/unit/IT344-audit-projection.test.ts',
      'src/__tests__/unit/IT344-audit-anchors.test.ts',
      // IT-354: the caller-supplied projection vocabulary, folding and digest binding.
      'src/__tests__/unit/IT354-audit-projection-vocabulary.test.ts',
      'src/__tests__/unit/IT392-audit-projection-boundaries.test.ts',
      'src/__tests__/unit/IT392-raft-transport-log-boundaries.test.ts',
      'src/__tests__/unit/IT392-cluster-boundary-mutants.test.ts',
      // IT-346: the sharp edges of the same audit modules — exact refusal messages,
      // timer cleanup, framing boundaries and verifier invariants.
      'src/__tests__/unit/IT346-audit-hardening.test.ts',
      'src/__tests__/unit/IT281-the-lease-expires-before-the-election.test.ts',
      // IT-284: the resolver and the three absences it names. One suite, because the
      // file has one job: answer "which dialect does this shard speak" the same way for
      // `read()`, `readBytes()` and `proposeRead()`.
      'src/__tests__/unit/IT284-the-sql-read-names-its-port.test.ts',
      'src/__tests__/unit/IT287-a-stale-read-states-its-bound.test.ts',
      // IT-308: the same read path one layer below the frame. It imports
      // `ClosedTimestamp` for the error type it throws and drives the arithmetic a
      // mutant in `requiredTs` would move, so without it those mutants report "no test
      // was asked" rather than being judged.
      'src/__tests__/unit/IT308-a-duration-is-judged-on-one-clock.test.ts',
      // IT-313: the refusal's witness. Imports `ClosedTimestamp` for the error it
      // asserts on, so the constructor's witness field is judged here too.
      'src/__tests__/unit/IT313-the-refusal-states-its-numbers.test.ts',
      // The watchdog's own suite and the membership suite that reaches it through the
      // adapter: both import the file `QuorumWatchdog.ts` became a mutation target for,
      // and without them its mutants would be reported as "no test was asked".
      'src/__tests__/unit/quorum-watchdog.test.ts',
      'src/__tests__/unit/RaftAdapter.membership.test.ts',
      // IT-261: the answers that must not depend on the map's order. The live
      // suite has two groups that tie; three groups is what separates "the lowest
      // boundary" from "the last one read", and a leader without an id is the one
      // state a real election never leaves behind long enough to observe.
      'src/assemblers/control/__tests__/IT261-the-control-port-answers-once.test.ts',
      // The same file has two other halves: the partition members and the drill
      // members are spread into the port only when the host supplies them, and
      // these suites are the only place those branches are reached.
      'src/assemblers/control/__tests__/PartitionEndpoints.test.ts',
      'src/assemblers/control/__tests__/DrillEndpoints.test.ts',
      // IT-242: the suites that import a mutated module and were never asked.
      //
      // The list above was curated by hand and it drifted: `applyFilter` has a
      // suite (`RaftTcpTransport.partition`) and `algorithm: 'none'` has one
      // (`IT172`), yet neither was here, so every mutant in those methods scored
      // `NoCoverage` — a verdict that is not "the test disagreed" but "no test was
      // asked". 36 of them sat in `applyFilter` alone and pulled the file's score
      // from ~94 % to 82.95 %. The entries below are every unit-level suite in this
      // package that imports a file in `mutation/targets.mjs`; `check:gates` derives
      // that set and fails when a new suite is left out.
      'src/__tests__/unit/RaftTcpTransport.partition.test.ts',
      // IT-243: the report a reconciliation returns, and the two guards around the
      // pool. Added with the cases: the gate below refuses a suite that imports a
      // mutated file and is not here, which is how this list stopped drifting.
      'src/__tests__/unit/RaftTcpTransport.report.test.ts',
      'src/__tests__/unit/NodeTransport.partition.test.ts',
      'src/__tests__/unit/IT172-compression-algorithm-none.test.ts',
      'src/__tests__/unit/IT161-meta-write-atomic.test.ts',
      'src/__tests__/unit/IT163-compaction-threshold.test.ts',
      'src/__tests__/unit/CompactionConfig.test.ts',
      // IT-267: what the storage answers when nothing has been written, and what
      // it does when an open never got a handle. `SqliteStorage.ts` carried 42
      // survivors; the ones that were questions are asked here, and the ones that
      // were the same rule stated twice are gone from the file.
      'src/__tests__/unit/IT267-the-storage-answers-once.test.ts',
      'src/__tests__/unit/describeStorageFailure.test.ts',
      'src/__tests__/unit/IT160-default-failover-timeout.test.ts',
      'src/__tests__/unit/RaftGroup.propose-fencing.test.ts',
      'src/assemblers/membership/__tests__/IT156-quorum-identity.test.ts',
      'src/assemblers/chaos/__tests__/IT161-unknown-partition-group-target.test.ts',
      'src/assemblers/control/__tests__/WriteDrillsLive.test.ts',
      // IT-370: the engine-neutral adapter between an IStorageEngine and a replica.
      // These suites drive the envelope, replay dedup, batch watermark and restore
      // refusal paths that EngineBackedReplica's mutants decide.
      'src/__tests__/engines/EngineBackedReplica.divergence.test.ts',
      'src/__tests__/engines/engine-conformance.test.ts',
      'src/__tests__/unit/IT370-engine-neutral-adapter-mutation.test.ts',
      // IT-371: the write-routing seam extracted from RaftGroupManager.
      'src/__tests__/unit/EngineWriteRouter.test.ts',
      'src/__tests__/unit/IT175-batch-apply.test.ts',
      'src/__tests__/unit/IT181-batch-applied-watermark.test.ts',
      'src/__tests__/unit/SnapshotDrill.test.ts',
      'src/edge/__tests__/raftGroupPort.test.ts',
      'src/__tests__/stream/IT198-raft-log-wal-storage.test.ts',
      // The seven `*.monotonic` suites are not here. They import the clamp and judge
      // their own module through it; the clamp itself is five mutants and its own
      // suite kills all five. Measured: adding them took the leg from 18 min 01 s to
      // ~37 min and moved no file's score, so they are declared in
      // `mutation/exclusions.json` instead of paid for — the gate accepts either, and
      // asks for the reason in writing.
    ],
    exclude: [],
    pool: 'forks',
    fileParallelism: false,
    // A mutant that makes the storage wait forever must be *reported*, and the
    // only party that can report it is the test that is waiting. Without this
    // the runner's own 30 s cap is what fires, and it records the verdict as
    // "timeout" — a status the score does not count, so a mutant that deadlocks
    // the log was scored as if no test had noticed.
    //
    // The number is derived, and the derivation was repeated on 2026-11-18: 150
    // cases in five files, the slowest a single 2 120 ms
    // (`SqliteStorage.handle-lifecycle`), the next 13 ms. Four times the worst case
    // is 8 480 ms, rounded up to 9 s and kept below the 30 s runner cap so that the
    // budget, and not the runner, is what reports a hang. The previous value was
    // 8 s, justified by "its slowest case is under 100 ms" — a measurement that was
    // true when it was taken and had not been for some time.
    testTimeout: 9_000,
    // The same budget for hooks: a `beforeAll` that opens the database pays the
    // same cost as a test that does, and the inherited 60 s can only ever outlast
    // the runner.
    hookTimeout: 9_000,
    coverage: { ...base.test.coverage, enabled: false },
  },
});
