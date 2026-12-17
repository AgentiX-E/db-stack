# Maturity and test coverage

This page is the honest answer to two questions a team asks before adopting middleware:
**what does it actually do**, and **how is each part verified**. It is generated from the
same evidence the CI gate enforces, and it lists what is _not_ covered as explicitly as what
is. A capability with a gap is more useful to you than a claim without one.

Legend for the coverage column — test types actually executed against the feature:

| Code  | Meaning                                                                                                        |
| ----- | -------------------------------------------------------------------------------------------------------------- |
| **U** | Unit: the component in isolation, branches and error paths included                                            |
| **I** | Integration: real components wired together, in-process                                                        |
| **C** | Conformance: the published contract suite (`runEngineConformance`)                                             |
| **B** | Boundary: concurrency, storms, 5 000-entry floods, resource limits                                             |
| **L** | Linearizability: history checked with a Wing-Gong style register model                                         |
| **E** | End-to-end: **separate OS processes over TLS 1.3 with mutual authentication**                                  |
| **P** | Performance: a benchmark that runs on a GitHub runner and fails on regression                                  |
| **R** | Recovery: crash, restart, snapshot install, log truncation                                                     |
| **M** | Mutation: the source is altered on purpose and the suite must notice                                           |
| **A** | Artefact: the **built** package is loaded and _called_ in a plain Node process — no bundler, no test transform |

**What "resource limits" means in a B row.** Heap assertions here sample _after a forced collection_,
so the number is what the workload still holds rather than what the collector had not got to yet.
Each case is bounded by `8 MB + 2 KB per proposal` — about four times the measured cost — and every
case reports its own number: 5.7 MB over 10 000 proposals, 2.9 over 5 000, 1.2 over 1 000, 9.8 over
30 000, and 0.0 for 1 000 peer registrations that must overwrite rather than accumulate. Until
iteration 33 these were allocation deltas against four constants that were also in the wrong order
(the tightest bound on the heaviest case), and one of them failed CI at 111.6 MB with nothing wrong in
the product. The rule we now hold to: a bound that no regression can fail is not evidence, so the
number and the instrument that produced it are stated together.

---

## 1. Cluster (`@agentix-e/db-cluster`)

### 1.1 Consensus core

| Capability                                    | Verification          | Notes                                                                                                                                                                                                                                                        |
| --------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Leader election, pre-vote, check-quorum       | U · I · E · P         | Real elections in 3- and 5-node TLS clusters; median and p95 over five trials on a real cluster (`AC 29.1`)                                                                                                                                                  |
| Log replication, commit index, apply ordering | U · I · L · E · P · M | Every entry applied in index order on every node; latency and throughput measured through `RaftAdapter` (`AC 29.6`, `AC 41.1`)                                                                                                                               |
| Entry position forwarded to the application   | U · I · C · E         | `index`/`term` reach the engine; asserted end-to-end                                                                                                                                                                                                         |
| Joint consensus membership change             | U · I · E             | C_old,new → C_new, rollback on failure                                                                                                                                                                                                                       |
| Learner (non-voting) catch-up                 | U · I · E             | Promoted only after catching up; a fourth process joins a live 3-node TLS cluster and holds the log before it is promoted (`AC 8.21`)                                                                                                                        |
| Learner log pull (`requestForLearner`)        | U · I                 | Serves the leader's **real** retained log, not an empty buffer: window, contiguous ascending entries and recovered `msgId`s asserted against a 3-node mTLS cluster (`AC 58.14`–`AC 58.19`); a cursor below the window is clamped, one past the head is empty |
| Leader transfer                               | U · I · E             | Target confirmed as leader before success is reported                                                                                                                                                                                                        |
| ReadIndex and lease reads                     | U · I · P             | Leader-lease expiry and stepping down; p50 0.001 ms over 1 000 reads (`AC 41.3`, `AC 41.4`)                                                                                                                                                                  |
| Snapshots: take, frame, install, compact      | U · I · R · E         | 30-byte envelope, CRC32, position, cross-shard rejection                                                                                                                                                                                                     |
| Restart from a snapshot, single node          | R · E                 | The engine, not the log, is the recovery source                                                                                                                                                                                                              |
| Restart from a snapshot, **whole cluster**    | R · E                 | Three processes, snapshots every 15 entries, all killed and restarted: every key returns and the cluster accepts writes again                                                                                                                                |
| Log compaction and retention limits           | U · I · B · P · M     | Enforced bounds, no unbounded growth; retained log 21 → 21 across 300 proposals and 1.0–1.4 KB retained per proposal (`AC 41.5`, `AC 41.6`)                                                                                                                  |
| Point-in-time recovery                        | U · I                 | Records are positioned by Raft index                                                                                                                                                                                                                         |
| Session and watch APIs                        | U · I · E             | Reads-your-writes, change notification                                                                                                                                                                                                                       |
| Event bus                                     | U · I · B             | Ordered delivery, backpressure                                                                                                                                                                                                                               |
| Write forwarding to the shard leader          | U · A                 | `pg` is optional; a missing driver is a named error, not a module-resolution trace (`AC 55.1`–`AC 55.7`)                                                                                                                                                     |
| Trace correlation across async boundaries     | U · A                 | `traceContext.runWith` survives `await` and timers (`OBS4.1`–`OBS4.5`); the id is verified in the **built** package                                                                                                                                          |
| Merkle anti-entropy digest                    | U · A                 | Root asserted against an independent SHA-256 of the ordered leaves (`AC 54.1`–`AC 54.8`)                                                                                                                                                                     |
| Apply lag in health status                    | U                     | `applyLag` replaces `pipelineDepth`, which read `0` on every shard at every moment because nothing wrote the buffer it counted                                                                                                                               |

### 1.2 Transport and security

| Capability                                        | Verification | Notes                                                                                                                                       |
| ------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| TLS 1.3 with mutual authentication                | I · E        | Real sockets, real certificates                                                                                                             |
| Rogue-certificate rejection                       | I · E        | Handshake refused before any Raft traffic                                                                                                   |
| Message framing, CRC, compression                 | U · B        | Corrupt frame is dropped, not misparsed                                                                                                     |
| Connection pool, reconnect storm, circuit breaker | U · B        | 50-proposer storms, pool exhaustion                                                                                                         |
| Frame buffering, its cap, and its retry           | U · B        | Frames survive a failed flush and are re-sent; a batch no fresh socket will take is dropped in the open (`droppedFrames`, `frames-dropped`) |
| Shared transport for many shards per node         | U · I        | Per-shard tagging and routing                                                                                                               |

### 1.3 Sharding and high availability

| Capability                              | Verification | Notes                                               |
| --------------------------------------- | ------------ | --------------------------------------------------- |
| Hash, range, consistent-hash placement  | U · I        | Deterministic and stable across rebalances          |
| Online shard migration                  | U · I · E    | Dual-write, cut-over, rollback                      |
| Failover detection and coordination     | U · I · E    | Timeout-based, quorum-checked                       |
| Fencing (stale leader cannot write)     | U · I        | Epoch and lease fencing                             |
| Consistency verification after failover | U · I        | Divergence detection reports, never repairs blindly |

### 1.4 Published test harness

| Capability                                  | Verification | Notes                                                                                                                                 |
| ------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Real multi-node cluster, partition and kill | I · E        | `TestCluster` starts real nodes on real ports over mutual TLS; `PartitionTransport` models a silent partition rather than a dead node |
| Agreement waiting                           | U · I        | `awaitAgreement`, `pollUntil`, `ConvergenceTimeoutError` with the last observation and the round count                                |
| Linearizability checking                    | U · I · B    | Bounded search returning `'unknown'` when the bound is hit; `fuzzyCheck` for the long runs where the full checker cannot finish       |
| Engine conformance suite                    | C            | `runEngineConformance` registers into any framework and injects its own failure, so the engine under test needs no test hooks         |

The subpath is published, so it is documented like one: `docs/testing.md`, and the docs gate
now reads every entry point in each package's `exports` map rather than only `src/index.ts`
(see §4).

### 1.5 Storage engine SPI

| Capability                                      | Verification  | Notes                                                                                                   |
| ----------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------- |
| `IStorageEngine` contract                       | C             | 23 checks, run against two structurally different engines                                               |
| Idempotent replay across restarts               | C · R · E     | Duplicate indexes never reach the engine                                                                |
| Forward jumps, no replays                       | C · R · E     | Raft skips non-command entries; a jump is applied, a duplicate index is dropped                         |
| Apply failure propagates to Raft                | C · U         | Fail-stop rather than silent divergence                                                                 |
| Serializable applies                            | C · B         | Concurrent submission stays ordered                                                                     |
| Snapshot framing, CRC, shard binding            | C · U · R · E | Truncated / corrupt / foreign snapshots rejected; the frame carries Raft's boundary index               |
| Reference engine (`MemoryStorageEngine`)        | C · U · E     | Shipped as the adapter template                                                                         |
| A storage failure names its file and free space | U             | `disk I/O error` became a message with the path, the directory and its free space (`AC 57.1`–`AC 57.7`) |

---

## 2. Federation (`@agentix-e/db-federation`)

| Capability                                 | Verification | Notes                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CDC capture (engine-agnostic)              | U · I        | `ICDCEngine` with a monotonic LSN — a counter, not a clock reading, so two changes in the same millisecond still have an order. The engine shipped here **simulates** WAL (`appendChange`); a deployment supplies an engine that decodes a real log                                                        |
| Publication/subscription catalogue         | U            | Keeps the two maps and watches their tables, and records each subscription's `targetDsn` verbatim. It delivers nothing; a slot-invalid event is **not** observed here, because nothing in this package reads PostgreSQL slots                                                                              |
| Subscription delivery to a sink            | U · I        | `CDCSubscriptionPump` resolves the DSN through a caller-supplied factory and delivers per subscription: one FIFO queue, one `emit()` per change, retry then a bounded failure log, a queue cap that reports the change it could not hold. `CDCSinkResolver` wraps any sink with retry, batching and health |
| Fault injection for sink delivery          | U            | `CDCFailureInjector`, published from `./testing`: five fault types, per-entry budgets, refusals that report instead of passing. It is both the tool a consumer checks their sink with and the instrument the pump's retry cases use                                                                        |
| Outbox-before-send delivery                | U · I · E    | Durable enqueue, then send                                                                                                                                                                                                                                                                                 |
| Exactly-once application                   | U · I · E    | Dedup ring keyed by `(origin, lsn)`                                                                                                                                                                                                                                                                        |
| Hybrid logical clocks                      | U · I        | Monotonic across skew                                                                                                                                                                                                                                                                                      |
| Conflict resolution: LWW, CRDT, custom     | U · I        | Deterministic, tested against divergent histories                                                                                                                                                                                                                                                          |
| Multi-leader replication                   | U · I        | Loop suppression, causal ordering                                                                                                                                                                                                                                                                          |
| Merkle anti-entropy repair                 | U · I · B    | Divergence detected and repaired                                                                                                                                                                                                                                                                           |
| Topology epochs and split-brain detection  | U · I        | Fencing old epochs                                                                                                                                                                                                                                                                                         |
| Cross-cluster transport over TLS           | I · E        | Two real clusters, real certificates                                                                                                                                                                                                                                                                       |
| Channel health, backpressure, pause/resume | U · I · B    | Stalled peer does not stall the cluster                                                                                                                                                                                                                                                                    |
| Query routing to a serving cluster         | U · I        | Locality-aware, failure-aware                                                                                                                                                                                                                                                                              |

---

## 3. Node, cluster and federation (`@agentix-e/db-*`)

Three packages, and one question decides which of them a line of code belongs to:
**does this code need to know how many nodes exist?** A module that does not is a module in
`node`. It may read a `minNodes` field or return a plan naming five nodes, because data _about_ a
group is not authority _over_ one. A module whose subject is how many nodes exist — which of them
is the leader, how many may be down before a write stops, which order they may restart in — is in
`cluster`. A module whose "nodes" are datacenters is in `federation`.

| Package      | Capability                                                                                                                                 | Verification |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| `node`       | Twenty topology-independent modules behind one manifest and twenty-two entry points, each bound to an engine only through a provider token | U · I        |
| `cluster`    | Membership arithmetic, scale-down, rollout order, chaos translation — the four places where a group loses quorum                           | U · I · M    |
| `federation` | Federated node identity, cross-cluster query routing, repair execution                                                                     | U · I        |

Twenty of the twenty-one former packages are directories now, under
`packages/node/src/<module>/`, and they are still twenty entry points —
`@agentix-e/db-node/audit`, `…/core`, `…/slacollector` — because a module is a
directory, not a package. Twenty npm names for code that cannot be misused without a topology
would have been twenty version numbers and twenty release notes describing one decision.
`packages/node/src/index.ts` is the whole list: twenty namespace re-exports under a header that
states the property deciding placement, so a module that starts asking about the other nodes is a
module that has to move, rather than one that quietly grows a dependency on a group.

`core` is why the old shape could not hold. Forty-six of the former packages imported it, so a
change to a base type was a change to a published dependency graph. The imports are relative now;
the nine edges between former packages that disappeared took their version constraints with them.
`node` publishes 755 exports across its twenty-seven entry points, and every one is named somewhere
under `packages/node/docs/`.

| Module           | Capability                                                                                                    | Verification  |
| ---------------- | ------------------------------------------------------------------------------------------------------------- | ------------- |
| `core`           | Base types, provider registry, error hierarchy                                                                | U · I         |
| `health`         | Awaited liveness/readiness/startup probes, dependency graph                                                   | U · I         |
| `logger`         | Structured logging, levels, child loggers, backends                                                           | U · I         |
| `metrics`        | Counters, gauges, histograms, sink fan-out                                                                    | U · I         |
| `monitor`        | Alert rules, thresholds, de-duplication                                                                       | U · I         |
| `backup`         | Capture, digests, bucket confirmation, durable inventory, PITR                                                | U · I · M · P |
| `maintenance`    | Maintenance windows, occurrence projection                                                                    | U · I · M     |
| `auth`           | Authentication interfaces and opt-in identity decision primitives, including the standard resource-type table | U · I · M     |
| `security`       | Key rotation, envelope encryption, tamper-evident audit chain                                                 | U · I · M     |
| `audit`          | Append-only storage, per-writer hash chain, verify, read/write ports                                          | U · I · M · P |
| `observability`  | W3C trace context, OpenTelemetry export                                                                       | U · I         |
| `otel`           | OpenTelemetry bridge for metrics and traces                                                                   | U · I         |
| `autotuner`      | Parameter tuning from workload analysis                                                                       | U · I         |
| `autoscaler`     | Scaling recommendations from multi-dimensional metrics                                                        | U · I         |
| `chaosengine`    | Fault definitions and the experiment runner                                                                   | U · I         |
| `circuitbreaker` | Per-dependency breakers                                                                                       | U · I · B     |
| `configwatcher`  | Config watching, hot reload, validation                                                                       | U · I         |
| `contract`       | One owner for implementation choice: ordered keys, refused ties, a replayable id                              | U · I · E · M |
| `memoryguard`    | Heap pressure, eviction, OOM avoidance                                                                        | U · I         |
| `rollingupgrade` | Upgrade plans, batching and health gating                                                                     | U · I         |
| `slacollector`   | SLA recording, compliance, violation log, uptime                                                              | U · I         |

`autoscaler` and `rollingupgrade` are the cases that show where the line was drawn: both returned
a `string[]` of node ids and did no IO at all, so both stayed in `node`. Turning
`ScaleAction.targetCount` into members added and removed is `ClusterScalingExecutor`; turning
`RollingUpgradePlan.nodes` into an order that keeps quorum is `ClusterRolloutPlanner`. A module
that can only describe a group cannot take a group's quorum away.

The five cluster modules are 75 cases named `AC-CL*`, and the arithmetic is where most of them
sit: `quorumOf(n) = floor(n/2) + 1` (not `ceil`, which is wrong at even `n`), learners are members
but not voters, and `holdsQuorumOf` measures against the _previous_ configuration, because that is
the configuration whose votes the change needs. Scale-down computes its delta from **observed**
members rather than from the plan — a plan is an opinion and the member set is the fact — clamps
at `max(minNodes, quorumOf(voters))`, never removes the leader, drains learners first and newest
ids before oldest. A partition emits both directions, because `isolate` on `n1` does not stop
`n2` sending to `n1`; `direction: 'one-way'` is the opt-out a test has to spell. A fault the
transport cannot express is a refusal rather than an empty instruction list, since an empty list
reads as "injected, no effect".

Every one of the twenty-five modules ships a `docs/` tree — at `packages/node/docs/<module>/` — and since iteration 54 that is enforced rather than observed: ten of them shipped none and
were skipped by the documentation gate, because the loop read a package's documents to decide
whether it had any. `pnpm check:docs-api` now reads 34 entry points across 3 packages, requires
every published value to be named somewhere under its package's `docs/`, resolves every import in
every fenced example against the export surface of the package it names, and holds each package
index to the directory it indexes.

The imports were the easy half. `pnpm check:doc-examples` compiles the examples themselves
— fenced TypeScript blocks across the 63 pages with examples — against the packages'
sources rather than their built `dist/`, and judges only the diagnostics that are
_claims_: a property that does not exist, an argument that cannot be passed, a call with
the wrong arity, an object literal with a key the target does not declare or without one
it requires. Fragments are allowed to be fragments — undeclared names, implicit `any`,
class sketches without bodies — because none of those is a statement about the API. It
found **72** findings on the first run and **14** once the gate stopped lying about its
own assembling (see §4.1); every one of the 14 was a snippet a reader would have pasted
and watched fail. See §4.1 for what that found.
---

## 4. Measured coverage

Vitest v8 coverage, every dimension gated at ≥95 % in CI. Numbers below are from the last
green run of this repository; the gate fails the build if any dimension drops below 95 %.
All four rows are from the runs that accepted iterations 87, 88, 89 and 90, measured on the trees
they ship: `cluster` with the assemblers in it (99.47/98.34/99.72/99.47 over 147 files and 2 388 cases),
`federation` with the query and schema modules it absorbed and the reconciliation fixes iteration 90b
paid for (99.74/98.55/100/99.74 over 93 files and 1 549 cases) and the harness
(99.21/97.29/100/99.21 over 90 acceptance cases). The `node` row is 99.75/98.97/99.91/99.75 over 4 162 cases in 249 files,
from `pnpm --filter @agentix-e/db-node run coverage` on the same tree the `Coverage (node)` job
builds — because a change has to be measured on the tree it ships, and a row is reported as measured
rather than as remembered. The previous four rows were from CI run `45339974392`, which accepted
iteration 83. The gate covers four packages, not three: the end-to-end harness is
measured as well (99.21/97.29/100/99.21), because a harness bug produces confident, meaningless
acceptance passes. That last row read 100 % on all four dimensions when this page was first
written, then 99.44 / 96.47 while the harness carried the fatal-error path nothing read; it reads
99.21 / 97.29 now that the control-plane fixture (`federation-dcs.ts`, two datacenters of real
processes) is counted in it and covered to 100 % on all four dimensions. The number moves because the harness gains
code, and the row is reported as measured rather than as remembered.

| Package         | Statements | Branches | Functions | Lines  |
| --------------- | ---------- | -------- | --------- | ------ |
| `cluster`       | 99.47%     | 98.34%   | 99.72%    | 99.47% |
| `federation`    | 99.74%     | 98.55%   | 100%      | 99.74% |
| `node`          | 99.75%     | 98.95%   | 99.91%    | 99.75% |
| `e2e` (harness) | 99.21%     | 97.29%   | 100%      | 99.21% |

The rows are in the order the tool prints them — statements, branches, functions, lines. The first
two columns had been labelled the other way round since this table was written, which is how a
swapped pair can sit in a page for six iterations: both numbers were plausible, and neither label had
a compiler until a run was read against the raw `coverage-summary.json` (`e2e`: 99.44 statements,
96.47 branches, 100 functions, 99.44 lines).

The `e2e` row covers the TypeScript harness — `support.ts` (process supervision, IPC, port
allocation, log capture), `published-artefact.ts` (the runner for the published-behaviour
probes) and `federation-dcs.ts` (two datacenters of real processes, the fixture the control-plane
cases need and the reason this row moved from 100 / 97.22 to 99.21 / 97.29: new harness code is
new unmeasured lines until a case reaches it, and this file is measured at 100 / 100 / 100 / 100).
The eight `.mjs` programs it spawns (`raft-node.mjs`, `federation-gateway.mjs`,
`published-probes.mjs`, `change-writer.mjs`, `cdc-relay.mjs`, `cdc-sink-server.mjs`,
`audit-writer.mjs`, `audit-reader.mjs`) run in
child processes and are therefore _not_ instrumented by the
in-process v8 collector; they are exercised for real by every acceptance test, and they are
verified by what those processes report — a probe that stops asserting fails the suite that
runs it, which is a stronger claim than a counter.

Coverage is a _floor_, not an achievement: a line can be executed by a test that asserts
nothing. The suites above are written to fail when behaviour changes, and bug-hunting is an
explicit goal of each iteration (see the audit reports in the companion repository).

### 4.1 The suite is compiled too

Vitest strips types with esbuild; it does not check them. Iteration 32 re-learned why the separate
`typecheck:tests` job exists: a case written after the last local run of it compiled under vitest and
failed under `tsc` (`noUncheckedIndexedAccess` on a `Buffer` index). CI's `Typecheck (node)` job
was the only gate that saw it, and it saw it on the first push. For a long time that meant the
test trees were the only unverified code in the repository — and they drifted. When
`pnpm typecheck:tests` was finally wired up it reported **1 192 errors in three test trees**
(cluster 297, federation 317, node 578), and a large share of them were not cosmetic:

- tests configuring options the product never reads (`latency` where the field is
  `latencyP95`, `snapshotInterval` on a chaos config that has no such key,
  `heartbeatIntervalMs` on a transport config that has no such key) — the assertion after
  such a configuration compared `undefined` against a threshold and could not fail;
- tests asserting on properties that do not exist on the object under test;
- a reference engine adapter that did not satisfy the interfaces it claimed to implement;
- module specifiers that resolved to nothing.

**And the documentation was not in the tarball.** Every package listed `dist`, `README.md` and
`CHANGELOG.md` in `files`, and all fourteen that have a `docs/` tree left it out: the reference
pages this repository gates so carefully were readable on GitHub and absent from
`node_modules/@agentix-e/db-*`, which is the first place a consumer looks. Measured with
`npm pack`: `federation` shipped 200 files and no `docs/`. `files` now includes it, and
`pnpm check:package` runs `npm pack` over every package with a `docs/` tree and fails when the
tarball carries none of it — the assertion is the tarball rather than the manifest, because
`files` can name a directory that an `.npmignore` then empties.

Iteration 53 re-learned it a third time, in the file it was writing at that moment. A new
fixture described a sink event as `{ id, table, operation, data, timestamp: 1, lsn }`; the
contract is `{ id, type, table, key, data, timestamp: bigint }`. Vitest ran all eleven cases
green, because a sink here only counts what it is handed — and CI's `Typecheck (federation)`
failed on the first push with six errors, the first of them `number` against `bigint`. A fixture
that describes an object the contract does not have is a test that passes while measuring
something else, and only the compiler can see it.

Both directions are now gated: `pnpm typecheck` proves the published surface compiles,
`pnpm typecheck:tests` proves that what tests it compiles under the _same_ compiler options
(including `noUncheckedIndexedAccess`, which the node test config used to switch off).
A structural check, `pnpm check:gates`, fails the build if any `tsconfig` in the workspace is
referenced by no script — the exact shape of the defect that hid those 1 192 errors: a
configuration file that looked like a gate and ran nowhere.

### 4.1.1 A test that cannot fail for the right reason

Two cases in the federation suite failed in CI while passing locally, and both were wrong in a
way that no amount of re-running fixes.

- `InProcessTransport — should delay delivery when latency is set` waited a fixed 100 ms for a
  `setTimeout(50)` and then asserted the message had arrived. A timer is a request, not a
  promise: under a loaded event loop the callback can be later than the whole margin, so the
  assertion was a bet on the scheduler. It now waits on the callback itself with a deadline, and
  asserts the property that matters — delivery is not immediate, is not earlier than the
  configured latency, and happens once.
- `BM6b: addBatch should not regress vs serial add` asserted `serialElapsed / batchElapsed >
0.2`. It was measuring two wrong things at once: a wall-clock ratio between two
  single-transaction paths (which BM6a had already replaced with an absolute budget, for exactly
  this reason), and a serial side written as `for (…) store.add(…)` with no `await`, so the
  denominator was the cost of creating five hundred promises rather than of inserting five
  hundred entries. It now awaits the serial path, compares the two queues entry for entry, and
  holds each to the same 5 ms-per-entry budget BM6a uses.

Both passed every run on an idle machine, which is what a flaky test does. That is the
definition of a test that cannot fail for the right reason, and the fix is to assert the
property rather than the timing.

The same applied to the API references. `packages/cluster/docs/api-reference.md` opened with four classes
that were never written (`RaftCluster`, `ClusterConfig`, `FencingToken`, `ITransport`), and
`packages/federation/docs/api-reference.md` documented five more (`FederationEngine`, `FederationConfig`,
`DataChange`, `PipelineBuilder`, `HeartbeatStatus`) plus a constructor, a dedup ring and an error
hierarchy the package does not have. Both pages had been written from a design sketch before the
code existed and were never compared to it; a reader following either one wrote code that failed
on the first line. `pnpm check:docs-api` now resolves every `##`–`####` heading that opens with a
backticked identifier against the package's real export surface, read through the TypeScript
compiler rather than by pattern matching. Both pages were rewritten against it, and the check is
what keeps them honest.

It read `src/index.ts` and stopped there, which left a second promise on every package
unchecked: a subpath. `@agentix-e/db-cluster/testing` had been publishing fifteen symbols — a
whole harness a downstream package is expected to build against — and no gate looked at any of
them; its first page was written in iteration 53, after the gate learned to read the `exports`
map. Every entry point is now resolved from `package.json` and headings may name a symbol from
any of them. Twenty findings, all real, all now closed — and the gate's own suite pins both
directions, including `run()` over the working tree, because a gate that only ever prints
"passed" is the same defect one layer out.

Iteration 54 found that the coverage rule was still stated about a _filename_. It fired on
`api-reference.md`, which two of twenty-four packages have, and a package with no `docs/` tree at
all was skipped before any rule ran — the loop read a package's documents to decide whether it
had any, so writing none was the strongest possible way to comply. Measured: **50 exported values
across nine documented packages named by no page, and ten packages publishing 17 values behind no
documentation whatsoever.** Three rules replaced the one:

1. **Every exported value of every entry point is mentioned somewhere under the package's
   `docs/`.** Root and subpaths alike; the duty is on the package, so `architecture.md` may carry
   a class the `api/` page omits.
2. **A package that publishes a value ships a `docs/` tree.** A `docs/`-less package is a finding,
   not a skip.
3. **Every named import in a fenced example resolves** against the package and entry point it
   names — in a package's own `docs/` **and** in the repository's `docs/`, which belongs to no
   package and was read by nothing. `packages/node/docs/getting-started.md` told readers to
   `import { HealthOrchestrator, ComponentProbe }` from a package that exports `componentProbe`;
   another snippet imported `IBackupManager` from `core` and a `BackupType` that exists nowhere,
   and returned `{ snapshotId, type, state }` where `BackupResult` is `{ success, snapshot }`.
   The heading rule cannot see any of it, because a fenced block has no headings. The user guide
   had five more: `Counter` and `Histogram` from `metrics`, which exports `ICounter`/`IHistogram`
   and creates them through `registry.counter()`; `BackupManager`, which the guide
   described as `InMemoryBackupManager` and as taking two collaborators positionally (it takes
   three — a source, a bucket and a policy — and the class itself was replaced in iteration 63);
   and `report.passed`, where the field is `valid`. A guide that cannot compile is worse than no
   guide, because it is the page a reader trusts.

Nineteen of the 50 were internals — `audit` published nineteen helpers of `FileAuditStore`, and
the only importer outside the package was a _different package's_ test, which is the shape of an
export nobody asked for. Those are gone from the root and the test moved to the package that owns
the behaviour. The rest were real gaps: `FileAuditStore` itself, the seven production classes in
`security`, `BackupVerifier`, `S3StorageBackend`, the backup-chain functions, the cron grammar,
`PrometheusPushExporter`, `W3CTraceContextProvider`. The gate's suite now pins all three rules
against trees that must fail them, because the working tree passing is equally consistent with a
rule that never fires.

---

## 5. What is **not** covered

| Area                                                     | Status                           | Why it matters to you                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Per-file coverage floor**                              | Gated (from iteration 25)        | The gate enforces the package total and every individual file; a single file below 95 % fails the build. The entry here used to say "partially gated… around a dozen files sit below 95 %" — that described an older gate and had been false since the per-file check was added.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Federation cross-DC fault injection at the TLS layer** | Covered (iteration 24)           | `chaos/tls-fault-injection.test.ts` drives a real listener with real certificates: an untrusted CA is refused, a peer that stops is noticed within a bounded time, a peer that resets is reported, a peer that accepts but never reads cannot hang `send()`, and twenty reconnects leave no timer behind (AC 43.1–43.11). **Not** covered: an active proxy in the middle of an established stream.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Node process-level acceptance**                        | Partially covered (iteration 35) | The audit write path is now killed for real: `AC81` starts a second process, waits for 120 acknowledgements, sends `SIGKILL`, and every acknowledged entry is readable afterwards; two processes appending to one trail lose nothing (`OS.1`). **Not** covered: a **power cut** — `SIGKILL` leaves the page cache intact, so it proves the line is in the file and cannot prove it reached the medium. The `fsync` half is asserted by order and by failure propagation in-process (`AC80`), and that limit is stated in the user guide rather than implied. Batching did not widen that gap: a burst of concurrent writes is acknowledged by **one** sync, and `GC.8` pins the case with one caller at a time to the same one-sync-per-write it always paid, so the throughput gain is concurrency and not a weaker promise. No other node module has an out-of-process case yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Mutation testing over the rest of node**               | Partially covered                | All three packages are gated by Stryker in CI — `node` **97.40 %**, `cluster` **93.76 %**, `federation` **79.78 %** — with the break thresholds at 86, 86 and 70; `node` is CI run 45656067766's figure (4 004 killed, 89 survived, 4 timeouts, 18 with no coverage) and `federation` is the local run of the tree iteration 90b ships (1 535 killed, 378 survived, 25 timeouts, 9 with no coverage, 1 error — **80.12 %**, where iteration 90 measured 79.78 % on 1 515 killed and 380 survived). The gain is small and it is the only honest one: the eleven cases iteration 90b wrote were about five defects that live in two files, and those two files moved — `SnapshotBootstrap.ts` 72.54 % → **74.19 %**, `AntiEntropy.ts` 79.62 % → **80.71 %** — while `DCSplitBrainDetector.ts` stayed at 48.29 % because no case in that iteration touched a detector decision. The federation percentage fell from 94.96 % without a single mutant changing verdict: the population grew from three files to eleven, and the three that were there before **still score 94.96 % exactly** (339 killed, 18 survived). The eight that joined it score **79.18 %** (was 76.32 % before iteration 90b), which is the honest measurement of the control plane's assertions rather than of their absence — `DCSplitBrainDetector.ts` **48.29 %** (102 survived) is the one to read first, because three quarters of the divergence arithmetic this package is named after is not pinned by any named case, `cluster` is the same run's, and `cluster` is iteration 77's local run of the tree it ships (1 691 judged: 1 575 killed, **3 timeout**, 101 survived, 4 with no coverage). The `node` figure is also iteration 76's local run of the same tree (4 152 judged: 3 994 killed, 1 timeout, 79 survived, 4 with no coverage), which agrees to the second decimal because the score is decided by mutants and only the abort set moves between machines — CI reports 2 timeouts there where this machine reports 1, and a timeout counts as detected. The `cluster` figure is 2 points below the 95.78 % this table carried from 44962687038, and the difference is the instrument rather than the code twice over: iteration 75 changed which cluster tests run — which changes what each mutant is judged against — and iteration 77 stopped counting seventeen abandoned runs as detections (P3-75). Its timeouts fell 17 → 3 for a score that rose 0.38 points, because the twelve verdicts that left the abort column arrived in the kill column. The percentage is lower than the 98.15 % this table carried for three iterations, and that is the finding rather than a regression: forty-one of the verdicts behind the old number were abandoned runs, and iteration 76 removed the loops that produced them instead of counting them (see _An edit that cannot be interrupted is not a detection_). The population has moved twice without the percentage moving with it: 3 753 judged at 98.03 %, 4 060 at 98.15 % after iteration 66 added two audit files and a prune, 4 113 at 98.15 % after iteration 67 added a chain walk — so the figure is only a comparison when the denominator travels beside it. What the flat score hides is where the mutants went: `backupChain.ts` measured 100.00 % over 76 mutants after iteration 67, and measures **97.18 %** over 71 now, because `resolveChain`'s `for (;;)` became a walk bounded by the inventory and the bound's own refusal is a line no correct walk reaches — the one `NoCoverage` in that file is that line, and it is the answer a stopped walk deserves. In `node` eighteen files across five of the twenty _modules_ are mutated — `backup`, `audit`, `security`, `maintenance` and `core` — chosen by the selection rule _mutate what decides deletion, durability, or when work runs, or how a duration survives a backwards clock step_; the other fifteen modules have unit, integration and coverage gates but no mutant measures their assertions. The fifth module, `core`, joined the set in iteration 119: the `MonotonicClock` clamp is shared by every duration decision, so a survivor in the primitive would invalidate its consumers by inference rather than measurement. The `cluster` package contributes four more — `quorum.ts`, `ClusterScalingExecutor`, `ClusterRolloutPlanner`, `RaftFaultTranslator` — because a scale-down that removes one node too many and a partition that emits one direction are failures a green suite can be green about. In the `cluster` and `federation` _engines_ one module each is mutated — the SQLite log and the TLS wire, plus the incarnation ledger since iteration 89 — because those are the two places a green suite can be green for the wrong reason. The rule is published in the roadmap (P2-14), so the next module is a decision rather than a preference. Iteration 52 hand-checked `CDCSubscriptionPump` against five mutations — the queue cap, the retry budget, the operation filter, the table filter, and the post-close accounting — and every one of them failed at least one named case, so it is the next entry in that queue. Iteration 53 did the same to `CDCFailureInjector`: a global instead of a per-entry budget (two cases), no duplicate-entry check, no injection-point filter, a swallowed disconnect, and a budget spent by a fault that could not fire — five edits, five named failures. |
| **TLA+ model checking**                                  | Gated (IT-350)                   | Bounded TLC runs four Raft safety models on every push (`tla-model-check`): JointConsensus, JointConsensusElection, LogReplication (three election terms, vote/term updates and commit-safe append) and JointConfig (joint-consensus membership change with dual-majority commit rule), with a pinned `tla2tools.jar` and distinct-state floors; liveness is not asserted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Dependency advisories**                                | Covered                          | `pnpm audit:policy` holds the _production_ tree to zero high and critical advisories with no allowlist that can reach it, and requires a named, dated entry for anything in the dev tree — the test toolchain, which cannot always be fixed on the day an advisory lands because a transitive dependency may have no patched release. An entry that matches no advisory fails the gate, so the list cannot rot into an exemption nobody re-read; the two failure modes were checked by removing the entry and by adding a bogus one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

| **Cross-version upgrade path** | Partially covered | `AC 38.7` opens a database written before the `checksum` column existed, lets `open()` run the migration, and appends and verifies an entry afterwards — the schema half of an N-1 → N upgrade, with real bytes on disk. **Not** covered: a full N-1 → N upgrade crossing the wire and snapshot **formats**, which are versioned but never exercised across versions. |
| **Sustained soak beyond CI limits** | Scheduled only | Multi-hour runs exist (`test:soak`) but do not gate a pull request. |
| **Quorum-loss step-down** | Covered | raft-core 0.2.1 has no check-quorum, so an isolated leader keeps reporting `isLeader() === true` while committing nothing (measured: 16 s, commit index frozen, write refused at 5 028 ms). `checkQuorum` is now real: contact is a completed round trip through the _real_ transport, `isLeader()` answers from the role **and** from a majority inside one election timeout, `getLeader()` returns `null` while that is not true, and a write is refused with `QUORUM_FAILED` instead of waiting out the library's commit timeout. Seven cases in `quorum-loss.test.ts` drive it against a real 3-node TLS cluster. |
| **Documentation fidelity** | Covered (iteration 54) | Three gates, each comparing a different kind of claim to the code. `pnpm check:docs-api` reads every package's `exports` map and fails when a heading names a symbol the package does not publish, when a published value is named on no page, when a package ships no `docs/` tree at all, when a fenced import names a member the entry point does not have, or when a package index omits a package that exists. `pnpm check:doc-examples` type-checks fenced TypeScript blocks in the 63 pages with examples against the packages' **sources**, which is how 14 examples that could not compile — `new InMemoryLogger({ level: 'info' })`, `health.runAllChecks()`, `backups.delete(id)`, `tracing.extract(req.headers)`, `{ tables: [...] }` in a two-field config — were found and fixed. `pnpm check:public-types` closes the type half: every type a public signature names must be importable from the package root. Not covered: the prose around a signature, and the field-level detail of a config interface — a page can name the right class and describe the wrong default. |
| **CDC delivery over a network** | Not covered | The pump hands events to an `ICDCSink` the deployment supplies; the sinks exercised in CI are in-process (a recording sink, `InMemoryCDCSink`, the resolver, the failure injector). A webhook or Kafka sink is application code, and no suite here drives one over a real socket. The ordering, retry and loss properties are measured against the sink contract; a sink that lies about accepting a batch is outside it, and the contract says so. |
| **Coverage of the gates** | Covered | `pnpm test:scripts && pnpm check:script-coverage` runs the gate suite a second time under Node's own coverage and judges the result: every `scripts/*.mjs` must appear in the report, or be listed with a reason and a roadmap id; every measured gate must clear 95 % on lines, branches and functions; and a recorded debt that was paid — or that grew — fails the gate. It found why nobody could quote a number before: a coverage report lists the files that were **loaded**, so six of the fifteen gates were simply absent from it, and losing all coverage of a gate made the report _shorter_ rather than red — the same shape as the documentation gate that used to skip packages with no `docs/`. **Fifteen** scripts are measured, and **both** lists are now empty. `check-package` was the last entry in `UNMEASURED` (importing it _ran_ the check) and `package-targets.mjs` the last in `BELOW_FLOOR` (three `behaviour` closures that called the built artefact, in a job with no `dist/`). The first is a driver whose process, sinks and target table are parameters, judged by 21 cases that build throwaway packages with a real `dist/` — including the rule that a package ships its docs, which now has a case in which it fires. The second is gone: its closures became `e2e/harness/published-probes.mjs`, a child programme run in the E2E job where there is a build, so the table they lived in had no reason left to be a module of its own. Eight scripts are at 100 % on all three dimensions and every other one clears the floor. The floor is measured on a pinned engine (`22.13.1`) and the gate prints that engine in its header, because V8's branch accounting moved inside the 22.x line: the same commit read 95.45 % for `audit-policy` on one minor and 93.48 % on another. Writing the cases found three defects in gates that predate them, and one in the code they were written against: `check-public-types` reported a type declared inside an exported namespace as one a consumer cannot name, `check-gates` never read the root manifest, `check-docs-api` discovered packages from three hard-coded directory names, and `check-package`'s new summary printed four frames of `node:internal` as the whole diagnosis of a failed probe — the first fixture said so. |

| **Harness `.mjs` child programs** | Gated, campaign complete (IT-321) | Each program is spawned by a suite and its V8 dump merged, so every one is either measured and above the floor or named in `UNMEASURED` with a reason a gate re-checks (`pnpm coverage:harness`). Twenty-three programs were still below 95 % on the judged dimensions at IT-303, nineteen at IT-306, seventeen after IT-312, and **zero** after IT-320: `BELOW_FLOOR` is empty. IT-321 supplied PostgreSQL to the coverage job so `pg-rls-client.mjs` is measured there too; IT-335 spawned a probe that imports `extension-fixtures.mjs` untransformed, so it is measured at 99.28 / 99.33 / 100 and only `blackhole.mjs` remains by construction — 36 programs, 35 measured, one unmeasured. `branches` is printed and not judged, because it is the one dimension that moves between two runs of one commit. |

Each row is tracked in the roadmap in
[`db-stack-docs`](https://github.com/AgentiX-E/db-stack-docs/blob/main/plan/ROADMAP.md) with
an owner and an exit criterion; none of them is hidden behind a passing badge.

---

## 6. How to reproduce any number on this page

```bash
pnpm install --frozen-lockfile && pnpm build
pnpm check:gates                                     # no orphan configs, no dangling scripts
pnpm check:e2e-inventory                             # every acceptance suite wired to a script, the root chain and CI
pnpm check:docs-api                                  # every API heading resolves to a real export
pnpm check:doc-examples                              # every fenced example type-checks
pnpm check:public-types                              # every type a public signature names is exported
pnpm check:script-bins                               # every script's binary is installed
pnpm check:legacy-names                              # the 2.0 migration page matches the exports
pnpm test:scripts && pnpm check:script-coverage      # the gates' own tests, and their coverage
pnpm typecheck && pnpm typecheck:tests               # static gates, production and tests
pnpm lint && pnpm format:check                       # the packages' sources
pnpm format:check:repo                               # everything no package owns: scripts, workflows, root pages
pnpm check:package                                   # every published entry loads, and its probe runs (needs pnpm build)
pnpm check:artifact-types                            # attw + publint: every entry point resolves for a consumer, every manifest is coherent
pnpm audit:policy                                    # production tree to zero, dev exceptions dated
(cd cluster && pnpm coverage)                        # unit + integration + conformance
(cd federation && pnpm coverage)
(cd node && pnpm coverage)
pnpm coverage:e2e                                    # e2e harness, same 95 % thresholds
pnpm coverage:harness                                # the half of the harness that is spawned, per program
pnpm coverage:gate                                   # all four packages, every dimension
pnpm check:test-counts                               # the numbers on the README are this run's numbers
pnpm e2e                                             # 90 real-process acceptance tests (TLS, HTTP, SIGKILL)
pnpm test:mutation                                   # mutation score, all three packages
pnpm check:mutation-timeouts                         # every Timeout in those reports has been read
(cd cluster && pnpm test:perf)                       # 22 benchmarks on a real 3-node TLS cluster
pnpm verify                                          # all of the above, in order
```

A `Timeout` verdict has to be read, and reading one means replaying it: there is no score that answers
"did a test object" for a run that stopped. The replay is
`node scripts/resolve-timeouts.mjs --target <name> --record`, which applies each edit to the
real tree, runs the tests the report attributed to it, and writes `mutation/timeouts.json`. It takes
about half a minute per abort, so CI runs the millisecond check (`pnpm check:mutation-timeouts`) instead
and fails when a report and that file disagree in either direction.

The benchmark suite runs on GitHub runners from `.github/workflows/benchmark.yml`; results
are attached to each run so a regression is visible next to the change that caused it. The
same suite runs on every pull request as the `benchmark` job in `ci.yml`, because a benchmark
nobody calls is a benchmark that stays broken.

**How the mutation score is produced.** Thirty-four files are under mutation testing, chosen by one
rule — _mutate what decides deletion, durability, or when work runs_: durable state
(`packages/cluster/.../SqliteStorage.ts`), the wire (`packages/federation/.../TcpSecureTransport.ts`), what gets
deleted (`packages/node/.../RetentionPolicyEvaluator.ts`, `packages/node/.../FileAuditStore.ts`), what a
durable write costs (`packages/node/.../DurableFileSystem.ts`), whether
a backup can be replayed at all (`packages/node/.../backupChain.ts`,
`packages/node/.../BackupManager.ts`), which key material survives at all
(`packages/node/.../KeyManager.ts`), which key material survives a rotation
(`packages/node/.../KeyRotationManager.ts`), which key a blob was sealed with
(`packages/node/.../EnvelopeEncryptionProvider.ts`), what a cipher does when it is initialised twice
(`packages/node/.../AES256GCMEncryptionProvider.ts`), when a window runs
(`packages/node/.../MaintenanceWindowScheduler.ts`), what time it runs at
(`packages/node/.../cron.ts`), whether a compliance window passed
(`packages/node/.../RotationAuditor.ts`) and whether evidence is tamper-evident
(`packages/node/.../AuditLogManager.ts`). The four assemblers the split introduced are mutated for a
different reason: `.../cluster/membership/quorum.ts` decides what a majority is, and
`.../scaling/ClusterScalingExecutor.ts`, `.../rollout/ClusterRolloutPlanner.ts` and
`.../chaos/RaftFaultTranslator.ts` decide which member leaves, which batch runs, and which
transport is told to drop traffic. A mutant there does not produce a wrong number on a graph; it
produces a group that has lost quorum, or a partition that exists on one side only. Stryker alters
the source one change at a
time and runs the tests that cover the change; a change no test notices is a behaviour nothing
constrains. Which edit Stryker made is recorded in `reports/mutation/node.json`, and
`scripts/replay-mutant.mjs` applies it by that record — a line number is not enough, and
iteration 30 proved it the hard way.

**There is exactly one instrument, and it lives at the root.** Stryker copies `process.cwd()` into a
sandbox and runs the suite inside the copy; that single fact decides where the configuration may live.
Until iteration 36 each package carried its own `stryker.config.json`, so the sandbox was a copy of
_one package_ — and both things every test file needs (`tsconfig.base.json`, which Vite reads while
transforming, and `scripts/test-tmpdir.mjs`, which every `vitest.setup.ts` imports) live one directory
above it. The run died on `TSConfckParseError: failed to resolve "extends"` rather than producing a
wrong number, which is the only reason the arrangement survived review as long as it did. There is now
one `stryker.config.mjs` and one `mutation/targets.mjs`, both at the root; the three package configs
are deleted. `scripts/mutation.mjs` is the only entry point: it refuses to start anywhere but the
repository root, refuses `--inPlace`, and sets `MUTATION_TARGET` for `stryker.config.mjs`, which in
turn refuses to run without it. The three `vitest` configs pin `root: __dirname`, because `include` and
`setupFiles` resolve against `root` and `root` defaults to the working directory — without the pin, a
run started from the root collects zero files and reports a perfect score over nothing.
`check:gates` grew a rule that fails when a `test:mutation` script is not invoked by a workflow, when a
target's `break` threshold is missing, when a `mutate` glob matches no file, when any package runs
Stryker directly instead of delegating to the root, or when a `vitest run` filter names a directory
that is not there — the last one because that filter is the single path a script can name with no file
extension, which is the one shape the path rule beside it could not see. CI runs the three targets as
`pnpm run test:mutation:<target>` and then asserts that `git status --porcelain` is empty — an
in-place edit that leaked out of a sandbox would otherwise be committed by the next person.

| Package    | Module                           | Mutants |            Killed |                        Survived |       Score | Threshold |
| ---------- | -------------------------------- | ------: | ----------------: | ------------------------------: | ----------: | --------: |
| cluster    | `SqliteStorage.ts`               |     507 |               476 | 29 (+1 ignored, 1 runner error) | **94.26 %** |  break 70 |
| federation | `TcpSecureTransport.ts`          |     277 |               260 |                              17 | **93.86 %** |  break 70 |
| federation | `epoch.ts`                       |      37 |                37 |                               0 |   **100 %** |  break 70 |
| cluster    | `ClusterRolloutPlanner.ts`       |     134 |  119 (+7 timeout) |                               8 | **94.03 %** |  break 86 |
| node       | `KeyManager.ts`                  |     139 |  125 (+3 timeout) |              7 (+1 no coverage) | **94.12 %** |  break 86 |
| node       | `AuditLogManager.ts`             |     343 |  323 (+2 timeout) |             10 (+2 no coverage) | **96.44 %** |  break 86 |
| node       | `FileAuditStore.ts`              |     704 |  663 (+8 timeout) |            22 (+1 runner error) | **96.83 %** |  break 86 |
| node       | `RotationAuditor.ts`             |     286 |               275 |                               7 | **97.52 %** |  break 86 |
| node       | `AES256GCMEncryptionProvider.ts` |      81 |                79 |                               2 | **97.53 %** |  break 86 |
| node       | `EnvelopeEncryptionProvider.ts`  |     111 |               108 |                               2 | **98.18 %** |  break 86 |
| node       | `InMemoryBackupManager.ts`       |      95 |                93 |                               1 | **98.94 %** |  break 86 |
| node       | `MaintenanceWindowScheduler.ts`  |     622 | 602 (+13 timeout) |                               6 | **99.03 %** |  break 86 |
| node       | `KeyRotationManager.ts`          |     239 |               236 |                               2 | **99.16 %** |  break 86 |
| node       | `DurableFileSystem.ts`           |      74 |                73 |                               0 |   **100 %** |  break 86 |
| node       | `RetentionPolicyEvaluator.ts`    |     196 |  172 (+2 timeout) |                               0 |   **100 %** |  break 86 |
| cluster    | `RaftFaultTranslator.ts`         |     245 |               245 |                               0 |   **100 %** |  break 86 |
| cluster    | `quorum.ts`                      |      29 |                29 |                               0 |   **100 %** |  break 86 |
| cluster    | `ClusterScalingExecutor.ts`      |     162 |  161 (+1 timeout) |                               0 |   **100 %** |  break 86 |
| node       | `backupChain.ts`                 |      66 |   59 (+7 timeout) |                               0 |   **100 %** |  break 86 |
| node       | `cron.ts`                        |      87 |   82 (+5 timeout) |                               0 |   **100 %** |  break 86 |

Operations overall: **98.03 %** — 3 444 killed, 48 timed out, 67 survived, 3 with no coverage and one
that crashes the runner rather than failing a test, out of the 3 562 mutants the instrument judges (it
enumerates 3 613 and reports 50 as ignored, because a mutant that runs at import time executes before
any test can be blamed for it). The arithmetic is the gate's own:
`(killed + timeout) / (killed + timeout + survived + no coverage)`, and `(judged − survived − no
coverage) / judged` gives the same 98.03 %. The four `cluster` rows are the price and the reward of
moving the assemblers: three of them are at 100 % after their first pass because every refusal sentence,
every sorted peer list and every floor is asserted by name, and `ClusterRolloutPlanner` sits at 94.03 %
for the reasons in the survivor table below.

**Every one of the 48 timeouts has been read** — first in iteration 40, then again in iteration 61
after the split moved every path: each was replayed against the tests the report attributed to it, and
`mutation/timeouts.json` records what those tests said — 6 of them fail, 42 report nothing at all and
the run does not finish. None of the 48 passes, which is the question the
column could not answer before: a `Timeout` counted towards the score without any test having been
asked. The gate now reads what the file does not already answer, on the spot, and fails only when the
suite _passes_ an abort — a score that counted a detection nobody made. See
`docs/maturity.md#the-timeout-column`.

The overall figure is a share of a larger denominator than iteration 37's 98.09 %: `FileAuditStore.ts`
gained 161 mutants with the segment/archive reconciliation, 156 of which are killed.

**Iteration 39 gave that file 161 new mutants and killed 155 of them.** The six that remain are in the
table above with their arguments, and the suite behind them — `AC 90`, 21 cases — fails 15 times when
the two reconciliation calls are removed, which is what makes the argument about the other six worth
reading.

**The twenty-six survivors of `FileAuditStore.ts` were read one by one, and ten of them were real
gaps.** Every one was applied _exactly as the report printed it_ and run against the whole audit
suite: all twenty-six stayed green, which is what a survivor means — the suite did not make the
distinction, the instrument did not miss a failure. Each of the ten now has the case it lacked in
`AC 89`, and each of those cases was then re-checked the other way round: put the mutant back and the
named case fails. They are one family in seven shapes, and every shape is a boundary nobody had asked
about:

| Mutant                                                                               | The observation that was missing                                                                                                                                                                                 | Case   |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `typeof error !== 'object'` → `false` in `isAlreadyExists`                           | `undefined` is the only input where reading `.code` off it throws instead of answering `false`; `null` is caught by the second disjunct and a string answers `undefined`                                         | `SV.1` |
| `retentionDays ?? DEFAULT` → `&&`                                                    | a window given as `2`: the suite had only ever passed `0` (disables) or `90` (the default), and `??` and `&&` agree on both                                                                                      | `SV.2` |
| the default `claim` → `() => undefined`                                              | the claim was only ever observed _after_ the append that followed it — a store that claimed nothing passed `SC.5`, because the file the second store found was the one the first store's append had just created | `SV.3` |
| `activeSegmentClaimed && needsSeparator(...)` → `true` (and → `\|\|`)                | a separator owed by an _adopted_ segment that ends cleanly: `DW.8` asserts the owed case and `DW.3` the store's own segment, and the parser skips a blank line, so only the bytes can tell                       | `SV.4` |
| `attempt < CLAIM_ATTEMPTS` → `<=`, and the second half of the failure message → `''` | the eighth attempt, counted; and the sentence that says what eight means — a loop that ran nine times and a message that stopped explaining the bound both passed                                                | `SV.5` |
| `i < covered && …` → `true` (and `i <` → `i <=`)                                     | a failure on the _first_ sync of a batch: `GC.5` fails the second, where the generation test rejects the rest on its own, so the count of covered commits was never load-bearing                                 | `SV.6` |
| `mtime === null` → `false` in `pruneOlderThan`                                       | a segment name the prune cannot date — the rule `EX.1` states for the retention sweep, at the boundary a caller chooses                                                                                          | `SV.7` |

Two survivors were not gaps at all, they were **dead assignments**, and they were deleted rather than
defended: `rotate()` reset `currentSize`, `currentCreatedAt` and `separatorOwed`, and the claim that
follows sets all three — so the second write always agreed with the first and no run could tell them
apart; and `activeSegmentClaimed` carried a `= false` initializer that the constructor overwrites. The
file is 543 mutants instead of 545 for that reason, and 97.37 % instead of 95.13 % because ten of what
remained are now killed.

The other fourteen are **equivalent**, and each has an argument rather than a test:

| Survivor                                                                                 | Why nothing can distinguish it                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name > newest` → `>=` in `newestOpenSegment`                                            | `readdir` cannot return a name twice; when the strings are equal the assignment writes the value already there                                                                                                                                                                                                     |
| `?? []` in `sweepAbandonedArchives` → a foreign name                                     | the loop keeps names that start with `<prefix>-` and end with `.ndjson.gz.part`; a foreign name removes nothing and the count is `0`, exactly as for an empty list                                                                                                                                                 |
| `?? []` in `getNextSequence` → a foreign name                                            | the regex cannot match it, so `maxSeq` stays `0` and the answer is `0001` — the same as for an empty list                                                                                                                                                                                                          |
| `if (!this.activeSegmentClaimed) return false` in `shouldRotate` → `true`, and → `false` | `rotate()` reads no file when the store has no name: `fileIdentity('')` throws `ENOENT`, which it catches. The two smaller tests would then be asked with `currentSize === 0` and an age measured from construction, and both can only answer true for a zero threshold — after which `rotate()` is the same no-op |
| `this.activeFilePath = ''` in `rotate` → any name                                        | every read of it is guarded by `activeSegmentClaimed`: `appendLine` claims before it appends, `shouldRotate` returns on the unclaimed state, and the next claim overwrites it. There is no suspension point in between                                                                                             |
| `if (!fileIdentity(oldPath)) return` in `rotate` → `false`                               | `archiveSegment` opens with the identical check and returns before it compresses, so the only difference is a scheduled job that does nothing                                                                                                                                                                      |
| `if (this.flushScheduled) return` → `false`, and `this.flushScheduled = true` → `false`  | a second schedule in one turn produces a second `setImmediate` that calls `flush()` on an empty queue, which returns at its first line. The flag's entire effect is the absence of a no-op                                                                                                                         |
| `if (this.pendingCommits.length === 0) return` → `false`                                 | an empty batch syncs nothing: `highest` is `-1`, `durableDirectoryGeneration` starts at `-1` and only rises, and both loops are over an empty array                                                                                                                                                                |
| `let synced = ''` → any name                                                             | the initial value is compared with an absolute path inside the data directory, so the first commit of a batch syncs either way and `synced` is overwritten immediately                                                                                                                                             |
| `let highest = -1` → `+1`                                                                | a commit's generation _is_ its segment's generation, so the newest commit in a batch is always at least the current one and the initial value cannot be the maximum                                                                                                                                                |
| `?? ''` in `readSegment`, and `return ''` in its `catch` → any text                      | the text reaches a parser that accepts nothing but NDJSON, so every alternative contributes zero entries — which is the property that let the `null` sentinel be deleted in iteration 34                                                                                                                           |

**The previous version of this paragraph said all 27 were killed. That was wrong, and the way it was
wrong is the point.** The tool used to verify them, `scripts/replay-mutant.mjs`, resolved
its default report path against the working directory — so, started from the package where it lived,
it opened a 2.6 MB in-place report left over from that morning, found fourteen survivors in it, and
reported them killed; four of those "kills" were runs that never finished. The tool now resolves the
report and every path inside it against the repository root, refuses a report older than the file it
describes, and restores the mtime so its own second replay is not blocked by the first.

### The timeout column

A `Timeout` is not a verdict: it says the runner stopped, not that a test objected. Stryker records two
different things under that status, and there are 52 of them across the three targets — every one read
by replaying the edit against the tests the report attributed to it, and re-read after the split moved
every path:

| What the runner did                                           | node | cluster | federation | What it means                                                                                                                                                                 |
| ------------------------------------------------------------- | ---: | ------: | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hit-limit abort (`statusReason: Hit limit reached (n/100×m)`) |   33 |       8 |          1 | the vitest runner counts how often a mutant executes and abandons the run at a hundred times the original's count — a _guess_ at non-termination made from an execution count |
| Wall-clock timeout                                            |   10 |       0 |          0 | `timeoutFactor × netTime + 30 s` elapsed                                                                                                                                      |

| What the suite said when it was asked again        |  node | cluster | federation |
| -------------------------------------------------- | ----: | ------: | ---------: |
| `failed` — vitest reported a failing test          |     7 |       0 |          0 |
| `stuck` — nothing reported, the run never finished |    36 |       8 |          1 |
| `survived` — the suite passed it                   | **0** |   **0** |      **0** |

The third row is the one that mattered. Had any of them passed, the score would have counted a mutant
no test noticed, and the score would have been wrong by that much. None did: every abort is either a
test the suite fails or an edit that cannot terminate — JavaScript cannot interrupt a synchronous
`while (true)`, so "the run did not finish" is the strongest honest record, and
`mutation/timeouts.json` holds the run that produced it, with the child's last three lines as evidence.

**The budgets were the other half of the question.** All three mutation configs inherited their
`testTimeout` from the unit suite — 60 s for the node package, 180 s for the other two — and Stryker abandons
a mutant at about 31 s, so no test timeout could ever fire. The values are now derived from each
target's own measurement, four times its slowest case, rounded up to the next second and kept below the
runner's cap:

| Target     | Slowest case |                                          Where it comes from | Budget |
| ---------- | -----------: | -----------------------------------------------------------: | -----: |
| cluster    |     2 120 ms |                             `SqliteStorage.handle-lifecycle` |    9 s |
| federation |     2 479 ms |   `chaos/tls-fault-injection` (a delay, injected on purpose) |   10 s |
| node       |     3 665 ms | `AC75-work-factor` (scrypt at four work factors, on purpose) |   15 s |

Eighteen of the 59 aborts this target used to report are now kills: the budget expires before the
runner's cap, so the test is the party that fails. The cluster config's justification said "its slowest
case is under 100 ms", which had stopped being true — the number was 2 120 ms — and the gate now fails
when a mutation config inherits a budget instead of declaring one, or declares one at or above the cap.

`check:gates` cannot check a _measurement_, so the derived numbers live in the configs with the
measurement recorded beside them, and the relationship it can check is the one that broke: a test
timeout below the runner's cap, on every target, declared explicitly.

**The proof file is a cache, and CI proved it has to be.** The first version of the gate required the
report and `mutation/timeouts.json` to name each other in both directions, and CI run `44221390170`
failed it: the runner reported four mutants differently from the workstation the file was written on —
two as aborts that had been killed locally, two killed that had been aborts — because whether the runner
drains after a failed test depends on the load. A gate that fails on the difference between two
computers is a flaky gate, so the check now settles the difference instead of reporting it: a known
abort is answered from the file, an unknown one is replayed in place (half a minute), and the build
fails only on an answer — a suite that passes an abort. The file saves thirty seconds per known abort and
documents what was learned; it no longer decides whether CI is green.

**The dry run found a defect before it could run a single mutant.** `AC 85`'s `SC.3` asserted on
`audit-20261117-0001.ndjson`, a name the store derives from the clock; it passed until the first UTC
midnight after it was written and failed from then on — the mutation run on 2026-11-18 refused to
start at 00:03 UTC for that reason. The case now freezes `Date` (and only `Date`: the store flushes
through `setImmediate`, which a faked timer would hold open), so the day it asserts about is the day
it runs.

### IT-216 — the gate that asked one suite out of five

Every number above is a score. A score is only as honest as the test set behind it, and for the
federation target that set had been shrinking quietly: `vitest.mutation.config.ts` named
`DCSplitBrainDetector.branches.test.ts` for the detector, and by the time IT-216 read it the detector
had five suites. Four of them — the pairwise divergence walk, the injected clock, the winner
tie-break and the out-of-order sender — were not loaded by the run at all. The report called that
"survived", which is the same word it uses for a test that looked and did not object.

| File                      | Before IT-216 | After the suite was widened | After the cases | What the gap was                          |
| ------------------------- | ------------: | --------------------------: | --------------: | ----------------------------------------- |
| `DCSplitBrainDetector.ts` |       50.48 % |                     68.10 % |     **94.31 %** | four suites the config never named        |
| `AntiEntropyProtocol.ts`  |       41.23 % |                     82.11 % |         82.11 % | 163 mutants reached by a suite it omitted |
| `AntiEntropy.ts`          |       79.43 % |                     82.43 % |         82.43 % | `order` and `i21-crdt` omitted            |
| `SnapshotBootstrap.ts`    |       73.95 % |                     74.28 % |         74.28 % | one handoff suite omitted                 |

`AntiEntropyProtocol.ts` is the clearest case of what _no coverage_ means. Its own 805-line suite was
in the run, and 163 of its mutants were still reported as reached by nothing — because the lines they
sit on are exercised by the read-half suite and the federation-manager protocols, neither of which the
config named. A mutant with no coverage is not a weak verdict; it is the absence of one, and a score
computed over it is a percentage of the wrong denominator.

The same reading applied to the node target found a whole subsystem outside the gate: `governance/`
and `experiment/` shipped in IT-214 and IT-215 with 100 % line and branch coverage and no mutation
gate at all — the one combination this repository does not accept, because a branch that is executed
is not a branch that is judged. The six files went in at **87.03 %** with 114 survivors and came out
at **98.56 %** with 12, by 83 cases (`AC-G92`–`AC-G173`):

| File                    |  Before |    After | The survivors that were real gaps                                                                        |
| ----------------------- | ------: | -------: | -------------------------------------------------------------------------------------------------------- |
| `ViewPolicyRegistry.ts` | 91.25 % | 100.00 % | a stored row of the wrong type, a duplicate column, a policy that would not survive the restart          |
| `QuotaTree.ts`          | 88.28 % | 100.00 % | a non-object row, a reload that merged instead of replacing, the cost messages of `admit`                |
| `support.ts`            | 81.22 % |  98.90 % | depth counted through objects but not arrays; an anonymous class named `a  instance`                     |
| `ExperimentRunner.ts`   | 85.96 % |  97.45 % | every malformed assertion shape, a metric that is not finite, the deadline that must not outlive the run |
| `JsonFileStore.ts`      | 85.37 % |  90.24 % | an empty path, a non-string path                                                                         |
| `adapters.ts`           | 92.26 % | 100.00 % | the tenant on an entry without details, a page that ends exactly at the limit, `properties: null`        |

**The widening found a defect, which is the point of doing it.** `stop()` cleared the heartbeats, the
active events, the reported silences and the listeners — and left `dcHlcChains` in place. A restart
followed by a single heartbeat from the local datacenter therefore compared that one new frame against
chains gathered before the stop, found both sides advancing, and fenced a peer on evidence the caller
had already discarded. `AC-G178c` reproduces it in five lines; the fix is one `clear()`, and the field
is the only one in that method whose contents decide a verdict.

**Twelve survivors remain, and each has an argument rather than a test.** They are the same shape as
the ones above: a guard that a later check already makes redundant, and a default whose two spellings
agree on every input the type admits.

| Survivor                                          | Why nothing distinguishes it                                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typeof value !== 'number'` in `assertLimit`      | `Number.isSafeInteger` already answers false for every non-number, so the two conditions never disagree                                                 |
| `value === undefined` in `describe`               | the fallback returns `typeof value`, which is `'undefined'` — the same string the branch returns                                                        |
| `typeof suite !== 'object'` in `define`           | every primitive fails the next test (`typeof suite.name !== 'string'`), and objects fall through it anyway                                              |
| `status === 'complete'` in `allGreen`             | a `failed` run always carries a failed assertion, so `failed === 0` already excludes it                                                                 |
| `typeof outcome !== 'object'`, same for assertion | `Array.isArray(outcome.assertions)` throws on `null` and answers false on anything else, after the null check has done its work                         |
| `typeof value !== 'number'` for a metric          | `Number.isFinite` answers false for a string, and `String(value)` prints the same text in the message                                                   |
| `[]` → `["Stryker was here"]` in `finished`       | the entry is shifted out by the first retention sweep and `delete` of an absent key is a no-op                                                          |
| `'utf8'` → `''` in `readFile`/`writeFile`         | both default to UTF-8; `JSON.parse` of a buffer decodes it the same way                                                                                 |
| `{ force: true }` → `{}` in `discard`             | the call is `.catch(() => undefined)`: a missing temporary file and a removed one are the same outcome                                                  |
| `chain.length > 0` → `true` / `>= 0`              | a chain is never empty — every push is followed by a trim that keeps the last hundred                                                                   |
| `this.heartbeatTimer` → `true` in `stop`          | `clearInterval(null)` does nothing and the next line assigns `null` regardless                                                                          |
| `dcIds.length < 2` → `false`                      | with one chain the pair loop runs zero times and `divergedList` stays at one entry, which the next guard refuses                                        |
| `i < dcIds.length` → `<=`                         | the extra outer iteration has no inner one, because the inner loop starts at `i + 1`                                                                    |
| `expiredDcs.clear()` in `stop`                    | a peer that speaks again deletes its own entry, and a peer that does not speak has no heartbeat left to expire after `stop` cleared the map             |
| `> 0` → `>= 0` on `compareHLC`                    | the comparison returns zero only when wall time, logical and node id are equal, and the node id is the datacenter's own name — one chain per datacenter |
| `divergedList.filter(d => d !== winningDc)`       | the winner's key is set by the line above; setting it again to the same object is the same map                                                          |
| `chain.length >= max` (trim)                      | `splice(0, negative)` removes nothing, so trimming at exactly a hundred and at ninety-nine are the same operation                                       |

**One survivor is a hang, and it is recorded as one.** `j < dcIds.length` → `j >= dcIds.length` makes
the inner pair loop run forever; JavaScript cannot interrupt a synchronous `while`, so the honest
verdict is the runner's `Timeout`, and the score counts it as killed because the suite cannot pass it.

**The gate itself was reading prose.** `check-gates` parsed each mutation config's `include` array with
a quoted-string regex over everything between the first `[` and the first `]`. A comment inside the
array — "the detector's remaining three suites" — opened a string at the apostrophe and closed it at
the next one, and the words between them were reported as a pattern matching no file. The check failed
a config that was correct, which teaches its reader to stop documenting. It now walks the array the
way a parser does: quotes open strings, `//` and block comments are skipped, and the array ends at the
bracket that closes the one `include:` opened. `readIncludePatterns` has its own case, with an
apostrophe, a bracket and a quote inside comments.

### IT-217 — a report that named 655 cases and none of them

CI job `48007321813` is the run that shipped IT-216. The mutation job passed — the widened federation
suite went in and `DCSplitBrainDetector.ts` stayed at 94.31 % — and the `Quality` job failed at the
step whose whole purpose is to test the gates. The gate's own end-to-end case reported:

```
✗ script-coverage: the suite did not pass, so there is nothing to measure.
```

That message names no case. The suite it was judging had run **655 cases: 653 passed, 1 was skipped
and 1 failed**, and the one that failed was not named anywhere in the job log. The gate had printed
its full 200 KB account of the run to stderr, where nothing reads it: the case that spawns the gate
formats `child.stderr.slice(-3000)` into its assertion message, and the last 3000 characters of a
coverage run are the coverage table — the numbers of a run that had _not_ failed on coverage.

| What the log said                | What it needed to say                                |
| -------------------------------- | ---------------------------------------------------- |
| `the suite did not pass`         | which of 655 cases failed                            |
| `# fail 1`                       | the assertion message that made it fail              |
| a coverage table for 13 scripts  | nothing — the coverage was not the verdict           |
| `199595.788002` ms as a duration | the 15 ms claim in the case that is timing-dependent |

**A failing suite is the one verdict whose explanation is not a number.** The report is now built from
the runner's own words: `failureLines` reads each `not ok <n> - <name>` header and then the literal the
case printed under `error: |-`. The payload is found by indentation, not by keyword — tap has no
schema, and "the block ends where the next metadata key begins" is the only rule the format actually
guarantees — and it keeps a blank line where the assertion used one, because a message uses blank lines
for paragraphs. A case that failed with nothing to say is repeated as it stands: the header _is_ the
evidence, and inventing a reason for it would be the same defect in a smaller font. A suite that died
before printing a case at all (a module that throws on load, a runner that its own timeout killed)
still reproduces its output, because then the output is the only account there is.

**The same run exposed the one assertion in that file that measures the machine.** `runSuite kills the
whole process group` slept for 60 ms and then asserted that a 15 ms cap had fired. That is a claim
about the runner being idle, not about `runSuite` doing what it was written to do, and coverage
instrumentation makes every tick more expensive. It now awaits the kill itself, with a five-second
bound and a message that prints the calls seen so far — an event with a deadline instead of an
assumption with a delay. The case is not proven to be the one the runner failed: the suite does not
reproduce locally (`655 cases, 654 pass, 1 skipped, 0 fail`), and a flake that reproduces only under
load is exactly the kind that a report naming the case can find next time and a report naming a page
cannot find at all.

**The run that followed named the case, and it was the clock.** Run `48024737088` failed the same
gate, and this time the report said:

```
not ok 472 - a clean run says so, and says what it is not
  + actual - expected
  + 'preflight: 18 steps passed (slowest: test:scripts).'
  - 'preflight: 18 steps passed (slowest: typecheck).'
```

`scripts/preflight.test.mjs` asserted that a clean run names `typecheck` as its slowest step, in a case
whose executor returns instantly for all eighteen steps. On an idle machine every step measures 0 ms
and the `reduce` keeps the first; on a loaded runner one step straddles a millisecond and takes the
title. The case was asserting the load average of the machine it ran on, and the fix is the clock the
neighbouring case had already driven: frozen at 1 000, so the name is a property of the code. The case
that is _about_ the measurement keeps its own driven clock.

### IT-218 — the numbers nothing asserted

`SnapshotBootstrap.ts` stood at 74.28 % with 79 survivors, and reading them one at a time said the
gate was not reporting equivalent mutants. It was reporting **numbers that nothing read**. The
outbound transfer a sender keeps — its chunks, its entries, the position it started from, the handoff
entries it counted — was never examined by any case, so a counter incremented by the wrong amount, or
incremented into the wrong variable, moved in the same direction as the correct one. A status page is
made of exactly those numbers.

| What the report said                                         | The question it was asking                                                               |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `outbound: [...this.outbound.values()].map(…)`               | is the sender's transfer ever read, or is `[]` indistinguishable from it?                |
| `outbound.chunksSent += 1`                                   | 1, or -1? Nothing said which.                                                            |
| `Math.max(1, this.config.handoffBatchSize)`                  | what does a batch size of 0.5 do — one change per read, or a handoff that sends nothing? |
| `if (batch.length < batchSize) break`                        | does a batch that is exactly full get read again, or is the log truncated at the seam?   |
| `if (transfer.expected >= body.totalChunks)`                 | one completion per transfer, or one per chunk?                                           |
| `this.entriesSkipped += outcome.skipped + outcome.conflicts` | does "skipped" count the key that was already here and the key the peer won?             |
| `this.persistResume(transfer)` after a reset                 | a restart reads the _file_: does it resume the abandoned snapshot?                       |
| `record.nextChunk < 0`                                       | is a negative chunk index a position, and does the transfer walk up through it?          |
| `record.instanceId !== this.instanceId`                      | can a cursor this process wrote be honoured without a promise about the store?           |

Fifteen cases and four strengthened ones took the file from **74.28 % to 91.64 %** (275 killed of 300
judged, 25 survivors, 10 timeouts, 1 unreachable):

| Step                                        |       Score | Cases |
| ------------------------------------------- | ----------: | ----: |
| before                                      |     74.28 % |     — |
| the outbound transfer, batches, phases      |     89.71 % |     9 |
| the reset writes its cursor, the gap counts |     91.00 % |    13 |
| a negative cursor, a durable foreign cursor |     91.32 % |    15 |
| a cursor this process wrote                 | **91.64 %** |    16 |

**Twenty-five survivors remain, and each is an argued equivalent.** They fall into three shapes, and
naming the shape is the argument:

| Shape                                 | Survivors                                               | Why nothing distinguishes them                                                                                                         |
| ------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A guard the next line already makes   | `690` (4), `692` (4), `695` (3)                         | the `entry` guard rejects every value — `null`, a number, a string — that the `parsed` guard would have rejected, two lines earlier    |
| A default that two spellings agree on | `689`, `751` (`'utf8'` → `''`), `713`, `754`, `686`     | `JSON.parse` stringifies a Buffer; a `catch` that returns `undefined` and one that returns `null` are both falsy to `resumed?.id ?? …` |
| A field assigned and never read again | `532`, `630` (phase literals), `289` (`msg.type ?? ''`) | the record is deleted or replaced before the field is read; the `??` right side is unreachable for a `type: string`                    |

Two of them are not dressed up as anything else:

- **`665`/`666`** — the per-transfer promise chain is removed from its map when it settles. Nothing
  observes the map, and the key is a transfer id that is never reused, so what the mutant changes is
  memory and not behaviour. A leak is still a defect; it is not a verdict this instrument can reach.
- **`737`** — `if (!(peerId in current)) return` in `clearResume`. Without it, `delete` of an absent
  key is a no-op and the same object is written back. With no `resumeStatePath` the write targets
  `"null.tmp"`, which is a stray file rather than a wrong cursor — the residue of a guard whose
  absence is invisible to every reader of the status page.

### IT-219 — the tree published numbers nobody read, and imposed an order nobody could see

`AntiEntropy.ts` stood at 82.75 % with 50 survivors. Read one at a time they were three questions, and
none of them was "is this mutant equivalent":

| What the report said                             | The question it was asking                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `lowest(left.rangeStart, right.rangeStart)`      | is a node's published range ever compared with the keys it is supposed to contain? |
| `if (a === '') return b` (in `highest`)          | does an empty subtree lose a maximum, or win one?                                  |
| `leftDepth: remaining - 1`                       | does anything read the depth a node publishes?                                     |
| `hasher.update(entry.key)`                       | is a value that moved between two keys the same dataset?                           |
| `entries.sort((a, b) => a.key.localeCompare(b))` | does the store answer in key order, or did the fixture make the sort invisible?    |
| `prefix: ''` on the empty tree                   | what does an empty dataset say its range is?                                       |
| `shardId = 'default'`                            | does a digest name the shard it describes?                                         |
| `result.durationMs = Date.now() - startTime`     | is a duration a difference, or the sum of two clocks?                              |
| `if (delivered) result.pushed += …`              | is "pushed" a claim about the peer's store or about this side's intent?            |

The ordering question was the structural one. The standing fixture sorts its own answers, so **every
`sort` in the file was unobservable**: a store that answers newest-first — which is what `buildDigest`'s
own comment says providers do — had never been simulated. A store with no opinion about order was added,
and the file's promise ("the digest does not depend on which order the store returns") became a case
rather than a sentence.

| Step                                                   |       Score | Cases |
| ------------------------------------------------------ | ----------: | ----: |
| before                                                 |     82.75 % |     — |
| what a node publishes: ranges, depths, empty leaves    |     88.97 % |     9 |
| order independence, bucket order, snapshot order       |     92.10 % |    14 |
| the digest as a wire format: constants, shard, timing  |     93.61 % |    21 |
| the unreachable sweep's clock, the bucket that emptied |     94.89 % |    24 |
| two key sets holding the same values                   | **95.21 %** |    25 |

**Fifteen mutants remain undetected — twelve survived and three no test reaches — and each is
argued.** They fall into five shapes:

| Shape                                         | Survivors                                       | Why nothing distinguishes them                                                                                                                                                                                         |
| --------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A comparison whose two sides are equal        | `175`, `182`                                    | `<= 0` and `< 0` differ only when the keys are equal, and then both branches return one of two equal strings                                                                                                           |
| A guard the comparator already implies        | `180` (2), `181` (2)                            | in `highest`, `''` sorts below every key, so the empty side can neither win a maximum nor need rescuing from one — the guards are kept for symmetry with `lowest`, where they are load-bearing and killed              |
| A hash input the rest of the input determines | `376`                                           | an entry's key decides its bucket, so no two distinct buckets can hold the same entries; the prefix is domain separation for a future bucket function that is not a function of the key alone                          |
| A strategy the resolver treats the same       | `543`                                           | `ConflictResolver.resolve` falls through to LWW for any strategy it does not recognise, so `''` and `'lww'` are the same rule                                                                                          |
| Unreachable, and kept as a guard              | `161`, `242`, `243`, `251`, `650`, `654`, `655` | a 64-character hex at depth ≤ 8 never falls through `?? '0'`; `syncAll` catches every per-peer failure and cannot reject; `clearInterval(null)` is a no-op; the tree is full, so every internal node has both children |

### IT-220 — a five-second budget applied as one millisecond

`AntiEntropyProtocol.ts` stood at 82.11 % with 48 survivors, and the first one read was the one that
mattered:

```
exchangeTimeoutMs: config.exchangeTimeoutMs ?? 5_000      →  config.exchangeTimeoutMs && 5_000
```

A caller that omits the field got `undefined`, `setTimeout(…, undefined)` is one millisecond, and every
live peer was reported as a dead one. Nothing caught it because no case ever read the default.

The rest were the promises a running process depends on and a test that only drives the happy path
never sees: two `start()`s installing two intervals and one `stop()` clearing one of them; an interval
of zero read as "very fast" rather than "I will drive it"; a handle with no `unref` throwing inside the
promise executor; an unanswered round trip left to expire after `stop()` resolved; a fetch abandoned
half-read; `pushesSent`, `pushEntriesSent`, `entriesApplied`, `entriesSkipped`, `conflicts`,
`repliesReceived` — every one of them a `+=` whose mutant subtracts, which moves in the opposite
direction and is invisible to "something happened"; and the page boundary that says "more" on its last
page.

| Step                                                          |       Score | Cases |
| ------------------------------------------------------------- | ----------: | ----: |
| before                                                        |     82.11 % |     — |
| defaults, the schedule, the status page, the page boundary    |     93.26 % |    14 |
| abandoned waits, frame ownership, skips and conflicts, shards |     97.65 % |    22 |
| a decodable push, a settled wait's bookkeeping                | **99.12 %** |    25 |

**Three survivors and one runner error remain.** `224` (`if (this.timer)`) and `718` (two mutants) are
argued: `clearInterval(null)` is a no-op, and `sendPush` with an empty list runs a loop whose body never
executes — the guard saves a call, not a frame. `734` is a **runner error**, not a verdict: the mutant
makes `settle` throw on an absent waiter, which crashes the instrument instead of failing a case; the
guard's absence is a `TypeError` inside a promise rather than a wrong number.

The protocol's own suite was not wrong, it was **narrow**: it drove the convergence path and never
looked at the machinery the path runs inside. The frame decoders it already used are what made these
cases cheap — a push is built with `buildPushFrame` and handed to `handle`, and what the protocol does
with it is read back from the store.

### IT-221 — a codec is mostly refusals, and none of them was asked

`antientropyFrames.ts` stood at 89.40 % with 37 survivors, every one the same shape:
`if (typeof parsed.x !== 'string') return null` mutated to `if (false)`. The decoder is almost entirely
refusals, and the suite that judged it only ever decoded frames **this build produced**.

That matters more in a codec than anywhere else in this package. These bytes come off a wire from a peer
that may be older, newer, or wrong, and the refusal is what keeps a malformed frame from becoming a
divergence report — or worse, an `undefined` written into the store as a value. A decoder that accepts a
digest with no `root` does not fail loudly; it compares against `undefined` and reports every bucket as
different, for ever.

Seventy-seven rows, **one broken field per row**, named in the title: a payload that is not JSON, not an
object, a JSON array; a fetch whose cursor is neither null nor a string; a page limit that is not a
positive integer; a reply whose keys are out of order or repeated; a page that says "more" without naming
its last key; a digest with fewer leaves than its depth promises; a leaf whose prefix is the wrong length
for that depth; an entry whose clock is not a clock. **89.40 % → 92.26 %**.

Twenty-seven mutants remain, and they split into two arguments:

| Shape                                | Survivors                                                          | Why nothing distinguishes them                                                                                                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A constant evaluated at import time  | `44`, `47`, `64` (the three names)                                 | a module-level initialiser runs before any test, so a per-test verdict is not obtainable in this configuration. Hand-mutating `AE_SUMMARY_TYPE` to `''` **does** fail the case that asserts it — the limitation is the instrument's, not the code's |
| A guard the next check already makes | `382` (6), `390`, `405`/`406`, `426`, `394`/`395` (4), `433`/`434` | `parseObject` returning `null`, an array or a scalar is refused again by the `kind` test two lines later; a digest leaf that is not an object is refused again by its first field check                                                             |

One of them is worth naming rather than filing: **`379`** (`payload.byteLength === 0`) and **`384`**
(`catch {}`) are interchangeable with each other, because `JSON.parse('')` throws into the same `catch`
that returns `null`. The guard is the cheap path, not the only one.

### IT-222 — the field whose absence means "finished"

`bootstrapFrames.ts` stood at 88.27 % with 23 survivors: the same shape as IT-221, plus the two fields
that are deliberately optional and are the reason this file is not just another codec.

- `complete` **absent** means `true`, because a build that predates the field always finished. A decoder
  that reads absence as `false` makes every older peer trigger a full re-bootstrap on every handoff — a
  loop that looks like a slow link and reports no error;
- `complete: false` means an incomplete handoff, and it must not be the same value as absence.

Fifty-seven rows: the five wire names and the family predicate, a payload that is not an object, a frame
with no transfer id or no shard, `chunkIndex` past `totalChunks`, a `snapshotLsn` that is not a position,
a handoff with no entry, a clock whose `wallTime` is not finite. **88.27 % → 91.84 %**.

Sixteen mutants remain — the five constants, evaluated at import time, and the same family of guards the
next check already makes.

### IT-223 — the beat that reached every counter and no decision

`HeartbeatProtocol.ts` stood at 77.91 % (67 of 86) with 19 survivors — the lowest file in the package,
and the file whose whole reason for existing is one line:

```
this.detector.receiveHeartbeat(toDetectorHeartbeat(body));      →      ;
```

That mutant is a heartbeat that updates a status page and never reaches the detector. Every counter
says the peer is alive; a datacenter that goes silent is never declared silent; and nothing in the unit
suite noticed, because the suite asked whether `handle()` returned `true`, not what it handed on. The
case that kills it feeds three beats from each of two datacenters through `handle()` and then asks the
_detector_ whether it sees the divergence — which is the only thing a heartbeat is for.

The rest read as a list of promises a running process depends on and a happy-path suite never checks:

| What the report said                      | The question it was asking                                                                |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `sentAt = Date.now()` on the refused path | does a beat the transport threw away still count as a datacenter that spoke?              |
| `intervalMs: config.intervalMs ?? 1_000`  | is a caller that omits the interval beating once a second, or on a one-millisecond timer? |
| `if (this.started) return`                | do two `start()`s install two intervals, and does one `stop()` clear both?                |
| `if (this.config.intervalMs > 0)`         | does `0` mean "I will drive the beat myself" or "as fast as possible"?                    |
| `this.timer.unref?.()`                    | does `start()` throw under a timer seam that has no `unref`?                              |
| `if (this.timer)` in `stop()`             | is a timer this object never set something it may clear?                                  |
| `body.seq <= previous.seq`                | is a repeated interval a duplicate, or a second interval?                                 |
| `body.sentAt < previous.sentAt`           | is a clock that stepped backwards a reason to freeze the peer's liveness?                 |
| `return true` on the rejected path        | is a frame this family dropped still this family's frame?                                 |
| `this.peerState.clear()` in `stop()`      | does a stopped protocol keep reporting peers it heard before the stop?                    |

| Step                                                                                    |        Score | Cases |
| --------------------------------------------------------------------------------------- | -----------: | ----: |
| before                                                                                  |      77.91 % |     — |
| the body on the wire, the schedule, the frames it takes, the beat reaching the detector |      97.67 % |    11 |
| the duplicate answers `true`; a timer this object never set is not cleared              | **100.00 %** |    12 |

Both of the last two kills came from reading the replacement rather than the line. `if (this.timer)`
mutated to `if (true)` calls `clearInterval(null)`, which Node ignores and a timer seam that keeps books
does not — the case records `clearInterval` through that seam and asserts it was never called. And
`return true` on the duplicate path is only observable to a caller: the router in `FederationManager`
treats `false` as "not mine" and hands the frame to the next protocol, so a dropped duplicate would be
counted twice one layer up. The case asserts the return value, not the counter.

One correction is worth recording because it cost four red cases and was not the protocol's fault: the
fixture built `DCSplitBrainDetector` without an `hlc`, and `generateHeartbeat()` reads that clock, so
every `beat()` threw a `TypeError` before it reached the transport. Four cases looked like protocol
failures and were a fixture that had never supplied the thing production supplies.

### IT-224 — the infinity JSON text can carry and `JSON.stringify` cannot write

`heartbeatFrame.ts` stood at 87.23 % (82 of 94). All twelve survivors sat in `decodeHeartbeat`, and nine
of them are equivalent, for one reason that is worth stating once:

| Shape                                          | Survivors                    | Why nothing distinguishes them                                                                                                                                                                                                   |
| ---------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A `typeof` clause the next check subsumes      | `44`, `54`, `61`, `76`, `83` | `Number.isFinite` and `Number.isInteger` do not coerce: `Number.isFinite('now')` is `false`. Every value that fails `typeof x !== 'number'` also fails the clause after it, so the first clause is documentation, not a decision |
| A structural check the field checks subsume    | `20`, `70`                   | a JSON array is refused by `Array.isArray`, and a string, number or boolean reaches `body.dcId` as `undefined`, which the first field check refuses                                                                              |
| A cheap path to an answer another path reaches | `9`, `12`                    | `JSON.parse('')` throws into the `catch` that returns `null`; and a `catch` with an empty body leaves `parsed` as `undefined`, which the object check refuses                                                                    |

The other three were not equivalent, and the suite could not have killed them as written: they are the
`||` → `&&` mutants of the sentences `typeof x !== 'number' || !Number.isFinite(x)`. For every value
`JSON.stringify` can write the two operators agree — `Infinity` is written as `null`, and `null` fails
the first clause either way. JSON _text_, however, can carry an overflow that `JSON.parse` returns as
`Infinity`:

```
{"dcId":"dc-a","nodeId":"node-1","seq":7,"sentAt":1e999,"appliedCount":42,"hlc":{…}}
```

With the clauses joined by `&&` that frame decodes, and a send time of `Infinity` is not cosmetic: the
detector's expiry scan is `now - lastSeen > interval × threshold`, `now - Infinity` is `-Infinity`, and no
timeout is smaller than that — so the peer is never declared silent. A datacenter that splits its brain
and sends one such frame becomes undetectable until it restarts, which is the failure mode the heartbeat
exists to rule out. Eight rows write the overflow as text — two signs for each of the four numeric fields
— and one row accepts `1.7976931348623157e308`, so the guard cannot be rewritten as a magnitude bound
instead. **87.23 % → 90.43 %** (85 of 94).

The nine were then tested for equivalence rather than asserted: each mutant was hand-injected and the
four suites that judge the codec were run against it, and not one case failed. The three `&&` mutants were
injected the same way, and the new file fails on all three — which is the difference between a survivor
that is argued and a survivor that is merely quiet.

### IT-225 — a cursor's number is not a position either

`SnapshotBootstrap.ts` stood at 91.64 % (275 killed, 25 survived, 10 timeouts, 1 no-coverage). Its suite was
already strong about what a resume cursor may **say** — a negative index is not a position, a cursor at zero
is a cursor, another process's cursor needs the caller's promise — and silent about the **type** of the
number, and about one guard that has nothing to do with cursors at all.

| What the report said                         | The question it was asking                                                                   |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `record.nextChunk` guard → `false`           | what does a host that stringified its integer do to a transfer?                              |
| the same guard, `\|\|` → `&&`                | is `{"nextChunk":1e999}` a position?                                                         |
| `transfer.phase = 'snapshot'` on the restart | after a restart against a new snapshot, what does the status page say the transfer is doing? |
| `if (!path) return` in `persistResume`       | what does a node that keeps no cursor file do when it applies a chunk?                       |

The two cursor rows are one failure told twice. A cursor of `"2"` passes a check that only asks whether the
value is a number; the string then travels into the request frame, where the **sender** refuses the frame —
so the receiver waits for chunks nobody will send and the transfer never completes. A cursor of `1e999` is
valid JSON text that `JSON.parse` returns as `Infinity`; the request then names chunk infinity, and a sender
slicing entries by that index serves nothing, for ever. Both are refused now, with `resumeAcrossRestarts`
set so the _type_ of the number is the only thing left that can refuse them.

The phase row is a status-page claim: a transfer reset to chunk zero of a new snapshot is in `snapshot`, and
a case that only checks `expected` leaves the phase at whatever the abandoned snapshot left it. The
`persistResume` row is an operator's first impression — a node with no cursor file tries to write one, fails,
and reports `could not persist the bootstrap cursor` beside a transfer that completed: an error message
about the operation that worked.

**91.64 % → 92.60 %** (275 → 278 killed). Twenty-two survivors and one uncovered statement remain:

| Shape                                          | Survivors                       | Why nothing distinguishes them                                                                                                                                         |
| ---------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A guard the next check already makes           | `690` (4), `692` (5), `695` (1) | every `parsed` or `entry` the rule refuses is refused again by its own field checks, and `Number.isInteger` refuses the same non-numbers `typeof !== 'number'` does    |
| A cheap path to an answer another path reaches | `686`, `713`                    | `readFileSync(undefined)` throws into the `catch` that returns `null`, and that `catch` with an empty body returns `undefined` — `begin()` reads both as "no cursor"   |
| An encoding `JSON.parse` does not see          | `689`, `751`                    | `readFileSync(path, '')` returns a `Buffer` whose `toString()` is the file, and `JSON.parse` calls `ToString` on its argument; the encoding is unobservable through it |
| A field assigned and never read                | `630`                           | `phase = 'done'` is set and the transfer is deleted from `inbound` in the same breath, so no status page can show it                                                   |
| Memory rather than behaviour                   | `665`, `666` (4)                | the per-transfer promise is dropped from `serial` when it settles; keeping it changes how much is held, not what happens next                                          |
| A rewrite that writes the same bytes           | `737`                           | clearing a peer that is not in the file rewrites the file with identical content                                                                                       |
| Unreachable, kept as a guard                   | `289` (no coverage)             | `msg.type ?? ''`: `isBootstrapFrame` has already refused an absent type, so the default is dead — reaching it would take a frame this family never sees                |

One survivor is **killed by hand and reported as survived**: `735` (`if (!path) return` in `persistResume`).
The case that catches it asserts `lastError` is `null` after a node with no cursor path completes a
transfer; injecting `if (false)` makes it fail with `could not persist the bootstrap cursor`, reproduced from
both the repository root and the package directory. The instrument does not credit the case — the same
per-test attribution limitation recorded for `AntiEntropy.ts` in IT-219 — so the score above is one kill
lower than the suite's actual reach.

### IT-226 — the transport's seventeen, and what a socket cannot be asked

`TcpSecureTransport.ts` stands at 93.86 % (260 killed of 277 judged) with 17 survivors. Unlike every file
before it, there was nothing to write: each mutant was injected and the four suites that judge the file
were run against it, and **all seventeen survived**. The question this iteration answers is not "which test
is missing" but "what would have to exist to ask".

| Shape                                       | Survivors                  | Why nothing distinguishes them                                                                                                                                                                                                                                                          |
| ------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A map entry that is memory                  | `36`, `40`, `64`           | a cleared retry timer left in `_retryTimers` (or a stale entry deleted) is cleared again on the next reconnect; `clearTimeout` of a fired handle is a no-op, and nothing reads the map for liveness                                                                                     |
| A guard whose other operand already refuses | `93`, `94`, `96`           | `reachable` is only consulted when `this.transport.canReach` is truthy, and the branch that builds `reachable` from `getStatus()` runs only when it is not — so `?? true` and `?? false` reach the same verdict, and `getStatus?.()` cannot be absent on the path that reads its answer |
| A short-circuit over an empty collection    | `127`, `136`               | `broadcast` with no peers maps over an empty array and filters it; a rejected `Promise.allSettled` result carries no `value`, so `r.status === 'fulfilled'` as `true` filters it out anyway                                                                                             |
| A guard the next parse already refuses      | `165`, `166`, `255`, `280` | `Number('a7')` is `NaN` and `logicalByNumeric` has no `NaN` key, so a lenient digit regex maps the id to itself; `parseInt('')` is `NaN`, so `?? ''` and a longer string both fall through to `7000`                                                                                    |
| A test that is true of every string         | `272`, `273`, `274`        | `extractHost`'s `host && host.length > 0` and `host.length >= 0` and plain `host` all agree, because the empty string is falsy — the only value `length > 0` excludes is the one `host &&` already excluded                                                                             |
| A field assigned from a peer's frame        | `205`                      | `sourceEpoch: typeof epoch === 'number' ? epoch : undefined` — a peer that stamps a string epoch is the only input that tells the two apart, and no frame that crosses a real socket carries one                                                                                        |
| A list cleared after the channel is closed  | `185`                      | `destroy()` clears `messageHandlers` after `stop()`; a handler that is never called again and an unsubscribed one are the same object graph with one reference fewer                                                                                                                    |

Five of the seventeen (`185`, `205`, and the `93`/`94`/`96` triple) are reachable in principle — through a
socket pool that has no `getStatus()`, or one that hands a hand-built frame to the bridge. This package
does not have one, and adding it would be a fixture written to kill five mutants rather than to describe a
peer: every transport the suite uses is a real mTLS pair, which is the property the file exists to have.
They are recorded as **argued, not killed**, and the score stays where the instrument puts it.

What the iteration did produce is the evidence: seventeen injections, four suites, zero failures. A
survivor with that behind it is a claim about the code, not a test that was never written.

### IT-227 — the refusal the suite read as a sentence

`createCDCPipeline.ts` stood at 85.11 % (40 of 47) with seven survivors, and six of them were killed by the
same discovery: **the assertions were satisfied by text that is not the field under test.**

```
expect(() => createCDCPipeline(baseConfig(dir))).toThrow(/ExactlyOnceCDCPipeline/);
expect(() => createCDCPipeline(baseConfig(dir))).toThrow(/CDCEngine/);
```

`/ExactlyOnceCDCPipeline/` matches the copy hard-coded inside the message template — the same word twice, so
`component` could be `''`. `/CDCEngine/` matches the word `ICDCEngine` in the advice sentence — so
`nameOf(undefined)` could return `''` and the regex still passed. And `name = 'SimulatedEngineError'` was
never read at all.

A refusal is not a sentence. It is an object four callers read differently: `name` groups errors in a log,
`component` tells an operator which subsystem refused, `engineName` tells them what to replace, and `message`
is what a human reads last. Five cases read each field exactly — the message with `toBe`, not `toContain` —
and the file is at **100.00 %** (47 of 47).

The remaining shape was the predicate the refusal rests on:

```
if (engine === null || (typeof engine !== 'object' && typeof engine !== 'function')) return false;
```

A **function** that carries `appendChange` is a simulator by the only definition this guard has, and nothing
passed one. Turning the second `typeof` into `''` makes the condition true for every value, so the predicate
returns `false` for everything — including the real engine it exists to let through. Two cases: a callable
with the hook is refused (and named `Function`, which is the honest answer for a source that never named
itself), and a callable without it is admitted.

### IT-228 — what a stop must not touch

`DCSplitBrainDetector.ts` stood at 94.31 % (198 of 210) with twelve survivors, and one of them was the guard
this package has now killed twice:

```
if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
```

`clearInterval(null)` is invisible in Node and visible to a timer seam that keeps books — the same case that
killed `HeartbeatProtocol.ts`'s copy in IT-223. The detector is the other class here that owns an interval,
and it is handed its clock by every host that injects one. **94.31 % → 94.79 %** (199 of 210).

The eleven that remain are argued:

| Shape                                               | Survivors        | Why nothing distinguishes them                                                                                                                                      |
| --------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A guard the heuristic already implies               | `313`            | `dcIds.length < 2` and the `divergedList.length >= 2` test below refuse the same inputs: the local datacenter alone cannot diverge from itself                      |
| A collection overwritten before it is read          | `180`            | the new chain is pushed to before anything reads it, and the splice that trims it removes the phantom element first                                                 |
| A splice that removes nothing at the boundary       | `188` (2)        | `splice(0, chain.length - 100)` with a length at or under 100 deletes zero elements, so `>` and `>=` and `true` all trim the same way                               |
| A loop bound whose extra iteration ends immediately | `318`            | `i === dcIds.length` starts an inner loop at `length + 1`, which runs zero times — the outer bound cannot be observed                                               |
| An empty chain that cannot exist                    | `346` (2)        | a chain is created by `receiveHeartbeat` with one entry in it and is never emptied, so `chain.length > 0` is true whenever the chain exists                         |
| A tie that cannot happen                            | `350`            | `compareHLC` breaks ties by `nodeId`, and the two chains being compared belong to different datacenters — the comparison is never zero                              |
| A state that is already correct                     | `372` (2), `139` | re-setting the winner's entry with the same event is idempotent, and `expiredDcs` is cleared by the next heartbeat from that datacenter before any scan can read it |

### IT-229 — an extension could build a second registry, and nothing said so

Issue #1 measured the defect against this repository's own source:

```
registered=2  get()=2.0.0#1  all=2.0.0#1,1.0.0#2
```

Two copies of a package are a legal install. Two copies are also two module scopes, so an extension that
imported the core package to construct its own `ProviderRegistry` got one that shared nothing with the
host's — no state, no `instanceof`, no error. The registry recorded both registrations faithfully and `get()`
returned one; the loser was unreachable while still holding whatever it had opened.

Three changes, all in `packages/node/src/extension`:

| Piece              | What it establishes                                                                      | Where                 |
| ------------------ | ---------------------------------------------------------------------------------------- | --------------------- |
| `ExtensionContext` | the host constructs the registries and the store, and hands them over                    | `ExtensionContext.ts` |
| `sharedStore()`    | process-unique state is reached through `Symbol.for`, so two copies compute the same key | `shared-store.ts`     |
| `loadExtension()`  | an extension that imports `@agentix-e/db-node` is refused before it is evaluated         | `ExtensionContext.ts` |

The scanner is the part that had to be asked carefully, because a guard that fires on the _word_ would
reject correct code and a guard that misses `import('…')` would admit the one import an author writes when
they think they are being clever. It reads five shapes and ignores two:

| Shape                                                                  | Read?                                                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `import { a } from 'pkg'`, `import 'pkg'`, `import * as ns from 'pkg'` | yes                                                                                          |
| `export { b } from 'pkg'`, `export * from 'pkg'`                       | yes                                                                                          |
| `await import('pkg')`, `require('pkg')`                                | yes                                                                                          |
| a specifier inside `//` or `/* */`                                     | no — a comment is not an import                                                              |
| a specifier inside a template literal                                  | no — it cannot be a static import, and a runtime-built one is out of scope for every scanner |

`@agentix-e/db-node-compat` is admitted: the guard compares the package name, not a prefix of the string.
The order of `loadExtension` is asserted rather than described — the refused extension's `importModule` is
never called, which is the difference between refusing an extension and refusing it after its first side
effect. **20 cases**, including the two that a grep would fail: a comment mentioning the package, and a
package whose name merely starts the same way.

### IT-230 — a package can declare what it holds in module scope, and the gate is the reader

A declaration nobody reads is documentation. `packages/cluster/package.json` now publishes the block the
issue proposed:

```json
"novadb": {
  "moduleScopeState": ["LoggingAdapter", "createLogger", "traceContext"],
  "singleton": true
}
```

Those three are the honest list: `createLogger` and `LoggingAdapter` reach `_rootLogger` (a module-scope
pino instance), and `traceContext` reaches `_traceStorage` (a module-scope `AsyncLocalStorage`). Two copies
of that package mean two root loggers with two level settings and two trace storages — trace ids that do
not cross the boundary they exist to cross.

Rule 10 of `check-gates` is the reader: a named import or a re-export of a declared export from another
workspace package fails, naming the file, the export and the declaration. The owning package may use its own
export — that is one module scope and one copy, which is exactly what the declaration says is not true of a
consumer. Four fixture trees assert the rule: the import, the re-export, the subpath, the own-package use
that must stay quiet, and an undeclared export that must stay quiet.

### IT-231 — a duplicate is visible to the registrant, and an error keeps its identity across copies

`register` returns `this`, so the caller who lost could not learn it. Two additions and one comment fix:

| Change               | Before                          | After                                                                                                  |
| -------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `registerUnique`     | —                               | throws `ProviderDuplicateError` (`E_PROVIDER_DUPLICATE`) naming the token, the holder and the newcomer |
| `getSummary()`       | two identical rows              | `shadowed: true` on every row `get()` cannot return                                                    |
| `InterfaceToken` doc | "Unique symbol-based token"     | the namespace string is the ABI; the instance is not                                                   |
| `isProviderError()`  | `instanceof`, which is per-copy | `Symbol.for` brand, which is per-process                                                               |

The brand is registered with `Symbol.for('@agentix-e/db-node/provider-error.v1')`, so a
`ProviderNotFoundError` thrown by one copy is recognised by the other — the case asserts both halves at
once: `foreign instanceof ProviderNotFoundError` is `false` and `isProviderError(foreign)` is `true`. The
brand is non-enumerable, so a JSON dump of an error does not grow a symbol key. **13 cases.**

### IT-232 — the boot that names the layout

`diagnoseCopies` takes evidence the host collected — name, version, resolved path, declaring dependency and
declared range — and reports the packages installed more than once. Three decisions were measured rather
than assumed:

| Question                              | Answer                            | Why it matters                                                                                                                                             |
| ------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Copies counted by version or by path? | **by path**                       | two dependencies that resolve to one copy are one copy with two declarants — the `overrides` remedy, which must not be reported as the disease             |
| Is every split a failure?             | **no**                            | two copies of a pure function agree; the risk line is derived from the declaration, and `failOnAnySplit` exists for a deployment that wants to know anyway |
| What does the message name?           | both paths, both ranges, the risk | "2.0.0 and 1.0.0 are installed" is a fact; "`@acme/ext-reader` declares `^1.0.0`" is the sentence that tells an operator which dependency to change        |

The message is deterministic for a given evidence set — rows sort by version then path, declarations by
declarant — because diffing two boots is the most common way it gets read. **14 cases**, including the
pinned layout (two rows, one path) that must not be reported as a split.

### IT-233 — the layout measured on real installs, two processes, and mutual TLS

The suite builds two releases of one package with `npm pack`, two extensions that pin different ones, and
installs them into two real trees: `split` (two copies) and `pinned` (`overrides`, one copy). A host process
loads the extensions with the loader under test and serves what it found over TLS 1.3 with client
certificates required.

| Case | Measured                                                                                                                                                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1   | split install resolves `@acme/kit` at `1.0.0` and `2.0.0`, one hoisted and one nested under `ext-writer`                                                                                                 |
| S2   | a row written through the host's store is read by the _other_ extension; the same write through the module scope is `undefined`                                                                          |
| S2b  | the two copies opened two pools — `2.0.0` and `1.0.0` — which is the cost being avoided                                                                                                                  |
| S4   | one copy's error: `instanceof` is `false`, the branded check is `true`                                                                                                                                   |
| S5   | an extension importing `@agentix-e/db-node/core` is refused with `E_EXTENSION_IMPORTS_CORE` and no `MODULE_NOT_FOUND` — the package is not installed, so the scan had to run first                       |
| S6   | the second registration is refused (`E_PROVIDER_DUPLICATE`) and `getSummary()` holds exactly the winner, unshadowed                                                                                      |
| S8   | split fails the boot naming both paths, both ranges and the risk; pinned starts and reports that `@acme/ext-reader` declares `^1.0.0` and now runs `2.0.0`                                               |
| S9   | an extension of two files — entry → `bridge.js` → core — is refused, the crossing file is named, and the core package is not installed, so a loader that evaluated it would have said `MODULE_NOT_FOUND` |
| S10  | a template literal with no interpolation is refused as a specifier                                                                                                                                       |
| S11  | the same split, booted with **no** declaration argument, is still refused: the two copies' manifests declare `singleton` and the state they keep                                                         |
| S12  | two hosts in one process do not share a row, and one host across two versions keeps its rows                                                                                                             |
| S13  | two datacenters write one key without seeing each other: the two reads agree afterwards, the greater stamp wins, and the displaced value is kept with both stamps                                        |
| S14  | three members: one grant of 60 with a shared store, three grants of 60 with a process-scoped one — and the boot line that says which of the two a deployment has                                         |
| S3   | a row written by the split host is **not** visible to the pinned host: `Symbol.for` is per-process, and a store that crosses a process is the host-supplied layer, not this one                          |

S3 is recorded as the boundary rather than implied away. The issue's version of it — two processes sharing
one replicated store — is the layer-1 API a host supplies; what is proved here is the half this package
owns: module state never crosses a process, and the store is the only agreement point when it is handed
over.

**Rule 11** was added with the suite, because this repository has already shipped three mutation engines
nobody ran while a README quoted one of their scores: every `test:*` script in a workspace package must be
named by a workflow step, directly or through the `matrix.package` a job expands over. The matrix is the
shape CI actually uses, and a rule that looked for the literal package name would have reported every suite
in the repository while pretending to check them. The new `e2e-extension` job and the new `test:extension`
script satisfy it in the same commit that adds them.

### IT-234 — the store that leaves the process, without the extension knowing

`sharedStore()` agrees across copies of the package inside one process, because `Symbol.for` is a
process-global registry. It agrees across two hosts only if the host supplies the agreement, and the issue's
remaining gap was that it had no way to. `MirroredStore` is that supply: a local cell plus an
`IStoreBackend` the host implements — `load`, `put`, `remove`, and an optional `watch`.

| Decision                                  | Why it is the decision                                                                                              | Case that holds it                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A failed write is **kept**, not thrown    | `set` is synchronous and returns the store; a remote failure cannot be raised from it without lying about the API   | 3 cases: rejected put, rejected remove, a `watch` that throws          |
| Hydration does not overwrite a boot value | a row written before `hydrate` is this process's responsibility, so it is pushed to the backend instead of replaced | `keeps a boot value this process wrote`                                |
| A remote change is not echoed back        | writing it through `set` would grow the queue with the traffic it carries                                           | `applies a remote write and a remote delete without echoing them back` |
| `watch` is called through the backend     | a detached method loses `this`, and a class-based backend then fails on its first change                            | the first run of the suite failed exactly this way                     |

`ExtensionStorePort` in `@agentix-e/db-extension` is the same shape, so an extension types against the
contract package and the host's `IExtensionStore` is an alias of it — one definition, no drift, and the
direction is correct: the host is the side that has to keep up.

### IT-235 — the diagnosis nobody was collecting

`diagnoseCopies` was correct and never called, because nothing produced the evidence it takes. The fix was
not another report; it was the collector. `ICopyProbe` asks two questions — which copy does `packageName`
resolve to from `dir`, and what range did the nearest manifest declare — and `nodeCopyProbe` answers both with
Node's own resolver, so the answer the diagnosis prints is the answer the process will get.

| Shape of a real install                                                           | Result                                                                  |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `node_modules/@acme/kit` hoisted at the host, `^2.0.0` nested under the extension | two rows, two paths, two ranges                                         |
| `overrides` pinning one copy for both declarants                                  | two rows, **one** path — not reported as a split                        |
| a package that blocks `./package.json` through `exports`                          | resolved by entry point, manifest found by walking up                   |
| a manifest renamed by a patch script                                              | the walk does not accept it; the copy is reported with an empty version |
| 33 directories with no manifest above them                                        | the walk stops after its bound instead of looping                       |
| the filesystem root                                                               | `dirname('/') === '/'` ends the walk                                    |
| a dependency entry that is not a string                                           | ignored, rather than stringified into a range                           |

### IT-236 — the boot path, in the order a refusal has to happen

The three pieces existed and were separate: build a context, load extensions, diagnose a split. Nothing put
them in one place, so the diagnosis was available and unrun, and the order it must run in was prose.
`startExtensionHost` is that place, and the order is the assertion: the layout is checked **before** any
extension is evaluated, because `activate` is where a second pool is opened. The test for it asserts that the
loader's `importModule` was never called after a refused diagnosis — not that the error was thrown.

The default subjects are the host's working directory and each extension's directory. Both are needed: the
host sees the hoisted copy, the extension sees the one the installer nested for it, and the split is the
difference between them.

### IT-237 — S7 and S3b, measured on two real processes

Two scenarios the issue names and the suite did not cover.

**S3b — a store that crosses a process.** Two hosts, one file, mutual TLS on both. The first writes and
flushes; the second hydrates from the same bytes at boot and reads the row. The backend is a real file
backend with no `watch` at all, which is the point: a backend without a change feed has to be a valid
backend, and hydration is what makes it useful. `Symbol.for` still agrees across nothing; what crossed is
the file the host chose.

**S7 — one slot, two live releases.** Two extensions installed side by side into one app, both loaded by the
loader under test into one host. The old release is activated, the new one is registered over it while a
reference is still held, the retire is refused with `E_REFERENCES_LIVE`, and it succeeds once the reference
drains. Both releases marked the store with their own version, so the transcript proves both really ran.

| Assertion                    | Value                                                   |
| ---------------------------- | ------------------------------------------------------- |
| `writers` after the handover | `['1.0.0', '2.0.0']`                                    |
| `second`                     | `fromVersion 1.0.0 → toVersion 2.0.0`, `deferred: true` |
| `blocked`                    | `{ reloaded: false, reason: 'E_REFERENCES_LIVE' }`      |
| `list()` after the retire    | `1.0.0 revoked`, `2.0.0 active`                         |

**The scenario found a defect in the registry.** `deferred` was computed as "the guard says the previous
version is in use", where "previous" came from the _config source_ when no lease existed in this process. So
a first registration reported `deferred: true` for a reference this registry never handed out, and the same
version registered twice produced both an `active` and a `retiring` entry for one release. Both are fixed:
a deferral now requires a record, and `previousVersion === version` with no record is an activation rather
than a handover. Two cases in `IT-179` hold it.

### IT-238 — the manifest a registry reads, and the two tarballs that were not shippable

`check-package` answered "does the emitted entry point import". It said nothing about the manifest a registry
accepts, and the difference is invisible from inside the workspace: the workspace link resolves a package the
installer would refuse. `npm pack --dry-run --json` on the repository, before the rule existed:

| Package                                             | Root of the tarball                                                         |
| --------------------------------------------------- | --------------------------------------------------------------------------- |
| `@agentix-e/db-node`                                | `CHANGELOG.md`, `README.md`, `package.json` — **no `LICENSE`**              |
| `@agentix-e/db-extension`                           | `package.json` — no `README.md`, no `LICENSE`, and no `license` field in it |
| `@agentix-e/db-cluster`, `@agentix-e/db-federation` | `CHANGELOG.md`, `LICENSE`, `README.md`, `package.json`                      |

The licence text was at the repository root for both, which is where `git` has it and where `npm` does not
look: a tarball holds the package's own directory. `db-extension` — a package this repository had just
published at 2.0.0 — had an empty registry page and no licence at all.

`checkPublishedManifests` is eight rules, each naming what a consumer loses: the `license` field matches the
repository, `LICENSE` and `README.md` sit in the package directory, `engines.node` states the floor,
`publishConfig.access` is `public` (a scoped name defaults to restricted), no `file:`/`link:` range in any
dependency field, `types` is the first condition of `exports["."]` (a resolver stops at the first match), and
`files` names `dist`. A `private` package is skipped rather than held to a contract it never signed.

One rule had to be measured rather than reasoned about: `db-node` now depends on `@agentix-e/db-extension` as
`workspace:*`, and a `workspace:` range is not resolvable by `npm`. The rule allows it because `pnpm publish`
rewrites it — a claim, so it was checked:

```
$ pnpm pack --pack-destination /tmp/packtest     # packages/node
$ tar -xzf agentix-e-db-node-2.0.0.tgz package/package.json -O | jq .dependencies
{ "@agentix-e/db-extension": "2.0.0" }
```

The rewrite is real, so the rule is the narrow one: `file:` and `link:` are banned, `workspace:` is not.

The rule's strongest test judges this repository: `checkPublishedManifests(ROOT)` has to return nothing. A
fixture that passes on paper would not have found either tarball.

### IT-239 — one job per mutation target, and a checker that had to learn to read a matrix

The mutation job ran cluster, then federation, then node in one 90-minute budget. On 2026-12-09 it finished
in **74 minutes** (CI 48191217621) — 82 % of the cap, for the job whose failure mode at the cap is the worst
available: a killed run reports nothing about the mutants it had not reached, so the failure names the clock
rather than a survivor. Three targets that share nothing but a checkout do not belong in one budget, and the
serialised order also held the whole pipeline for 74 minutes for a verdict no other job needs.

```
mutation:
  name: Mutation (${{ matrix.target }})
  timeout-minutes: 60
  strategy: { fail-fast: false, matrix: { target: [cluster, federation, node] } }
```

`--all` in `resolve-timeouts.mjs` means "every target that has a report", so the timeout proof check and the
untouched-worktree check stay inside each leg and judge that leg's own report. `ci-summary` reads
`needs.mutation.result`, which a matrix aggregates.

**The split broke a gate, and the gate was right to break.** Rule 7 asserts that every mutation target is
invoked by a workflow. It read `pnpm run test:mutation:${{ matrix.target }}` and reported a script called
`test:mutation:` that the root package does not define — a checker failing on the correct file. The fix is an
expansion, and the first draft of it was wrong in a way worth recording: it pooled every `package:` list in the
file into one map, so the unit job's `--filter ${{ matrix.package }}` expanded over the typecheck job's fourth
entry, `packages/e2e`, and the checker reported that the e2e harness has no `test:unit`. That is a finding
about the checker, not about the workflow.

`matrixFor` scopes the expansion to the line's own job: walk back, stop at a job header (`  name:`), and take
the `matrix:` block found before it. Two jobs may use one key name for different lists — the unit job's
`package` is three libraries, the typecheck job's is four directories — and each step is read against its own.

### The published contract, and why the refusal is reasonable

`@agentix-e/db-extension` was private, type-only and re-exported twenty types from `@agentix-e/db-specs`. It
is now published at `2.0.0` with three interfaces and **no** dependencies: `ExtensionHostIdentity`,
`ExtensionStorePort`, `ExtensionModule<TContext>`. Three properties decide that shape — no runtime code (an
extension cannot depend on a behaviour by accident), no workspace dependencies (the contract cannot drift
from a package it imports), no engine vocabulary (the context carries the host's registries, and their types
live with the host).

The old `ExtensionRegistry<T>` sketch was retired with it: it described `register(name, payload)`, a shape no
host in this repository has, and it shared a name with the host's real two-version registry. Publishing a
name known to be wrong would have been the defect this programme keeps finding — documentation that
type-checks in a reader's head and nowhere else.

### The two product targets, read the same way

`SqliteStorage.ts` and `TcpSecureTransport.ts` carried 215 unread verdicts between them at 74.02 %
and 77.12 % — survivors, timeouts, runner errors and mutants no test reached. All 215 were replayed
exactly as the report printed them, and the answer was the same shape as `FileAuditStore`'s: **almost
all of them were missing tests**. The two files now stand at **94.26 %** (476 killed of 505 judged) and
**94.10 %** (255 of 271): 166 of the 215 are killed, 46 remain and each has an argument below, and 3
disappeared because the code they described was deleted.

Two of the 215 were not what the report said they were, and both corrections are the same lesson —
read the replacement, not the line:

- **The 19 `Timeout` verdicts were not equivalent mutants; they were decisions nobody had made.** The
  runner records "the test never finished" as a status the score does not count, which in a table is
  indistinguishable from "no test noticed". The judging suite now carries `testTimeout: 8000` — the
  whole file runs in about 5 s and its slowest case is under 100 ms, so 8 s is the line between slow
  and stuck — and all 19 became failing tests on the first run (P3-11). The timeout column is zero
  because there is nothing left in it, not because nothing hangs.
- **`ready.entries.length > 0` → `true` reads like a gap and is not one.** The replacement applies to
  the right-hand operand, so the `ready.entries &&` in front of it still guards the loop, and an
  absent entry list still takes the skip. `>= 0` is equivalent for the same reason plus one: an empty
  list iterates zero times.

What the 166 killed mutants were, in families — and every family is a question a caller asks:

| The observation that was missing                                                                                                                                                                                                                                             | Where it is now                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| **When the bytes are forced out.** Three writes inside `beginBatch` opened zero descriptors; `endBatch` opened one; batch mode ended with the batch; `persistReady`'s three-entry transaction synced once, not three times; every truncation path and `setKv` forced its own | `AC 38.3`                       |
| **Which file a sync touches.** `fsync` truncates the WAL, syncs the main file, closes its descriptor and nothing else; `fsyncWAL` opens `-wal` and never the main file; a refused sync is logged with its own name rather than thrown                                        | `AC 38.4`, `AC 38.5`            |
| **What a failed open leaves behind.** A throwing `onOpen` used to leave a handle nobody could reach, `isOpen` answering true and a locked file — now rolled back, with the statements dropped and the error rethrown                                                         | `AC 38.1`, `AC 38.6`            |
| **Whether a database from an older build still opens.** The `ALTER TABLE` for the checksum column had never run against a table that predated it, so both the migration and its guard were untested                                                                          | `AC 38.7`                       |
| **What a damaged database reports.** `every` vs `some` over `integrity_check`, the failing rows in the message, the separators between them, and the retry verdict                                                                                                           | `AC 38.8`                       |
| **Which defaults actually reached SQLite.** `synchronous`, `wal_autocheckpoint`, `foreign_keys`, `busy_timeout` and `maxLogSize` were computed and then never read back — and `pragma(name, value)` was never asserted to have written anything                              | `AC 38.2`                       |
| **The auto-compaction boundary.** A limit of `0` means "no limit" rather than "compact always"; a snapshot index of `0` is not a reason to compact; a log exactly at the limit is not past it                                                                                | `AC 38.12`                      |
| **The wire frame, field by field.** The transport's own suite asserted `send` had been called, not what it carried — the message id, the source peer, the `federation_send` type, the payload bytes and the BigInt wall clock encoded as a string                            | `AC 47.1`                       |
| **A configuration that cannot be addressed.** Two peers sharing a wire id, a peer sharing this node's, an id with no number in it, `peers: []` falling through to the address list, and a legacy address with no host or no port                                             | `AC 47.3`–`AC 47.5`             |
| **The retry schedule as a schedule.** `maxRetries` attempts double, attempt `maxRetries + 1` is capped — asserted on `retryDelayMs()` instead of by timing a timer                                                                                                           | `AC 47.6`                       |
| **What a refused send costs.** An unknown peer arms no timer, a reachability refusal comes from the live check before the lagging snapshot, and `broadcast` counts deliveries rather than attempts                                                                           | `AC 47.2`, `AC 47.9`–`AC 47.11` |

Three of those turned into product fixes rather than tests, because the observation showed the
behaviour was wrong:

1. **`open()` was not exception-safe.** A throwing `onOpen` produced a half-open storage.
2. **`stop()` skipped detaching the inbound bridge when the transport had never started**, so an
   object destroyed during bootstrap stayed registered on the inner transport for that transport's
   whole life.
3. **`reconnect()` returned `void` over asynchronous work**, which made every failure inside it an
   unobserved rejection — and made the transport's own guards untestable, because breaking one of
   them produced no observable failure at all.

The leftovers are equivalent, in eight families for `SqliteStorage` and eight for `TcpSecureTransport`:

| Survivor(s)                                                                                                                                           | Why nothing can distinguish it                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `if (!fs.existsSync(dir))` → `true`                                                                                                                   | `mkdirSync(recursive: true)` on an existing directory is a no-op                                                                                                                                                            |
| `handle?.close()` → `handle.close()`                                                                                                                  | `handle` is the value assigned one statement earlier, so it is never nullish                                                                                                                                                |
| the `checkpoint('PASSIVE')` guard and its mode in `close()`                                                                                           | the handle is closed either way, and SQLite checkpoints on close; `wal_checkpoint()` with no argument is `PASSIVE`                                                                                                          |
| `if (!this.db) return` in `initStatements`                                                                                                            | every call is inside `open()`, after the handle is set                                                                                                                                                                      |
| `queue.length >= maxBatch` → `true`, `if (this.groupCommitTimer)` → `true`/`false`/`{}`, `clearTimeout` → `;`, `if (!this.groupCommitTimer)` → `true` | a flush of an empty queue returns at its first line, so a surplus timer or a surplus flush syncs nothing; `clearTimeout(null)` and `Map.delete` of an absent key are no-ops                                                 |
| `unref()` → `;`                                                                                                                                       | it changes whether the event loop stays alive, which no test observes and the runner decides                                                                                                                                |
| `let batch = []` → a foreign element, `queue = []` → a foreign element                                                                                | the initial value is overwritten by the mutex callback before it is read; the queue variant replaced by a foreign element throws inside a timer callback, which is the runner error this file records rather than a verdict |
| `if (batch.length === 0) return` → `false`                                                                                                            | an empty batch syncs a database that has nothing to sync — same bytes, one extra call                                                                                                                                       |
| `?.minIndex`, `?.count`, `countRow?.count`, `row?.minIndex`, `row?.count`                                                                             | `MIN`, `COUNT` and `LIMIT 1` over a non-empty table always return a row; over an empty one `MIN` answers `null`, which the `?? 0` behind it handles                                                                         |
| `if (hardStateBuf)`, `if (metaBuf)`, `if (meta.hardState)` → `true`                                                                                   | `JSON.parse(buf.toString())` on `null` throws into the `catch` that already exists, leaving the field unset                                                                                                                 |
| `ready.entries.length > 0` → `true`/`>= 0`, same for `committedEntries`                                                                               | the `ready.entries &&` in front of the operand still guards the loop; an empty list iterates zero times                                                                                                                     |
| `this._batchMode = true` → `false` in `persistReady`                                                                                                  | inside a `better-sqlite3` transaction every `fsync()` fails with `SQLITE_BUSY` and is caught by its own handler, so the per-entry syncs the flag suppresses would not have reached the file anyway                          |
| `if (fromIndex > lastIndex) return []` → `false`                                                                                                      | the range query answers `[]` for the same input, which is what the guard was returning                                                                                                                                      |
| `if (existing)` → `true`, `_retryTimers.delete()` → `;`                                                                                               | `clearTimeout(undefined)` is a no-op, and the entry is overwritten by the `set` two lines later                                                                                                                             |
| `getStatus?.()?.connectedPeers.includes(id)` variants                                                                                                 | the refusal below it reads the same snapshot directly, so a wrong `reachable` is corrected one statement later                                                                                                              |
| `if (peers.length === 0) return 0` → `false`                                                                                                          | `allSettled([])` is `[]`, and the filter of an empty array is `0`                                                                                                                                                           |
| `r.status === 'fulfilled'` → `true` in the broadcast filter                                                                                           | `true && r.value` is `r.value`: a rejected settlement has no `value`, so it is still not counted                                                                                                                            |
| `/^\d+$/` → `/\d+$/` and → `/^\d+/`                                                                                                                   | `Number('abc12')` and `Number('12abc')` are `NaN`, and `logicalByNumeric.has(NaN)` is false, so both fall through to the string form                                                                                        |
| `messageHandlers.clear()` → `;` in `destroy()`                                                                                                        | `destroy()` calls `stop()` first, which detaches the bridge; there is no subscriber left to iterate                                                                                                                         |
| `if (digits.length === 0) return null` → `false`, and `?? ''` → any text in `extractPort`                                                             | `parseInt('')` and `parseInt('Stryker was here!')` are both `NaN`, which the `Number.isNaN` behind them maps to the same `null` / `7000`                                                                                    |
| `host && host.length > 0` → `host                                                                                                                     |                                                                                                                                                                                                                             | …`, `> 0`→`>= 0`, `?:`→`true` | the `host &&` outside the comparison already rejects the empty string, so the condition is never the only thing standing between `''` and the answer |

The previous version of _this_ section also said every number here was a floor. That claim is
withdrawn for a different reason, and the way it was withdrawn matters: iteration 35 argued that
`--inPlace` let four workers share one source tree, so a worker's vitest could read a file another
worker had already restored. The _symptom_ was real, but the hand application was not the edit the
report printed — the report said `false || mtime >= cutoff` and what was applied was
`if (false) continue;`, which is a _stronger_ change. Applying the printed replacement left all 162
tests green: the `mtime === null` arm had never been tested. The rule that came out of it is now part
of the review habit: **apply the replacement the report prints, never a stronger one.** A survivor is
either a missing assertion or an equivalent mutant, and both are provable; "the runner is wrong" is
not a third option. The headline moved for reasons that are worth separating: modules joined the list
(`AES256GCMEncryptionProvider` at 97.53 %, `DurableFileSystem` at 100 % on its first measurement) and
the weakest improved because their defects were fixed rather than excused —
`EnvelopeEncryptionProvider` 90.38 → 98.18 %, `KeyManager` 86.60 → 94.12 %, and `FileAuditStore`
97.05 → 98.85 % when its durable-write recipe stopped being unobservable. Every one of the fourteen mutants that changed verdict
in those two files was a _behaviour_ the suite did not constrain, and reading them produced the four
concurrency defects recorded in the changelog: a version number that two mints could share, eight
keys minted for eight concurrent first writes, a header naming a version the payload was not sealed
with, and a wipe that an in-flight mint undid.

The composition of what remains is now almost entirely two families: memory wipes (nine mutants) and
encoding and separator defaults (`'utf-8'` → `''`, `'|'` → `''`, `?? ''` → any text). The third family
— the durability recipe in `FileAuditStore.writeLine`, five mutants that no test could reach — is
gone: iteration 34 put the recipe behind a four-operation port, which made the _order_ assertable, and
the survivors it left are enumerated below. Two
survivors are in none of those families and are recorded as equivalent with a proof rather than as
gaps: the `err` branch of the PBKDF2 callback (Node throws synchronously for an unusable digest, so
the branch is unreachable — proved by AC 75.21, which sees the throw from `generateKey`) and the
optional call on a `Map` entry read one statement earlier.

The node score is higher than the other two because the mutated surface is pure decision
logic with no sockets and no clock of its own: a surviving mutant there is almost always a missing
assertion rather than a verdict that depends on the machine.

The survivors of every other module were read one by one as well; `FileAuditStore`'s are accounted for
above, one mutant at a time. Where a row below describes a mutant that is no longer reported, the
reason still holds for the family — a survivor disappears when the behaviour it changes gets an
assertion, and the argument for the family does not. Each family names the property that makes it
invisible to any in-process assertion; the reasons are grouped, because one property often explains
several mutants:

| Module                                                                    | Surviving mutant                                                                                                                                        | Why no test can distinguish it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InMemoryBackupManager`                                                   | `state: 'in-progress'` → `state: ''`                                                                                                                    | the same method sets `completed` before it returns, so the interim value is never observable                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MaintenanceWindowScheduler`                                              | `cursor.setUTCHours(...)` → `setUTCMinutes(...)`                                                                                                        | the cursor's _month_ is what drives the loop; every candidate is built from explicit year/month/day and `startTime`, and the ones the moved cursor would skip have already failed `candidateMs >= fromMs`                                                                                                                                                                                                                                                                                                            |
| `MaintenanceWindowScheduler`                                              | `cursor.setUTCDate(1)` → `cursor.setTime(1)`                                                                                                            | the cursor jumps to 1970 and walks every month to the range; all those candidates are before `fromMs`, so the answer is the same and only the walking is wasted                                                                                                                                                                                                                                                                                                                                                      |
| `MaintenanceWindowScheduler`                                              | `while (cursorMs < toMs)` → `<=` (monthly)                                                                                                              | at equality no candidate is `< toMs`, so the extra month contributes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MaintenanceWindowScheduler`                                              | `day > lastDay` → `day >= lastDay`                                                                                                                      | at `day === lastDay` both branches produce `lastDay`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MaintenanceWindowScheduler`                                              | `while (cursor.getTime() < toMs …)` → `<=` (cron)                                                                                                       | as above, for the minute scan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `MaintenanceWindowScheduler`                                              | `iterations < maxIterations` → `<=`                                                                                                                     | one extra minute inside a 100 000-minute safety bound; only an expression that matches every minute for 69 days could see it, and that projection allocates 100 000 instances                                                                                                                                                                                                                                                                                                                                        |
| `KeyRotationManager`                                                      | `success: false` → `true` in the event template                                                                                                         | every exit assigns it: the success path sets `true`, the `catch` sets `false`, and there is no third way out                                                                                                                                                                                                                                                                                                                                                                                                         |
| `KeyRotationManager`                                                      | `default:` arm of `_isDue` removed                                                                                                                      | the fall-through returns `undefined`, and the caller asks a yes/no question — `undefined` is not due, which is what `return false` says                                                                                                                                                                                                                                                                                                                                                                              |
| `FileAuditStore`                                                          | `name > newest` → `>=`                                                                                                                                  | `readdir` cannot return the same name twice, so the two comparisons select the same name                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `FileAuditStore`                                                          | `isUnlinkRefusal(error)` → `true`                                                                                                                       | no runner can make `unlink` fail for a reason outside the four listed codes — a process running as root is never refused — and the rule itself is asserted by `DW.12`, which is why it is a predicate rather than a list inside a `catch`                                                                                                                                                                                                                                                                            |
| `FileAuditStore`                                                          | `rmSync(gzPath, { force: false })`                                                                                                                      | detected as a **crash**, not as a failing test: without `force` the cleanup rejects inside a `catch` whose promise nothing awaits, and the runner dies with it — which is the unhandled rejection the flag prevents                                                                                                                                                                                                                                                                                                  |
| `FileAuditStore`                                                          | `'at-rest'` → `''` on the reconciliation's call to `repairFor`                                                                                          | the function asks `when === 'live'`, so every value that is not `'live'` takes the at-rest path — the parameter is a union of two names for readability, and the distinction it encodes is one predicate                                                                                                                                                                                                                                                                                                             |
| `FileAuditStore`                                                          | `else if (repair === 'promote')` → `else if (true)` in the sweep                                                                                        | the only verdicts that reach that branch are `none`, `release` and `promote`, and a pair with no plain file cannot exist: `shadowedPairs` yields a name only if that name is in the listing. The one `none` a runner can produce needs a file it can see but not read, which a process running as the owner never meets                                                                                                                                                                                              |
| `FileAuditStore`                                                          | `if (repair === 'promote')` → `if (true)` in the live path                                                                                              | as above: with an archive present, `none` and `plain-unreadable` are the only other verdicts, and the second one is unreachable without a file the runner cannot read                                                                                                                                                                                                                                                                                                                                                |
| `FileAuditStore`                                                          | `this.activeFilePath = ''` in `releaseActiveFile` and in `rotate` → any string                                                                          | the name is re-derived by the claim that the next append makes before it uses one; both assignments exist to keep "an unclaimed store names nothing" true, and no reader observes the intermediate value                                                                                                                                                                                                                                                                                                             |
| `RotationAuditor`                                                         | `hash: ''` placeholder → any string                                                                                                                     | the placeholder is overwritten by `_hashEntry` before the entry is stored, and `hash` is not part of the hashed content                                                                                                                                                                                                                                                                                                                                                                                              |
| `RotationAuditor`                                                         | `firstCompletedAt !== null && lastCompletedAt !== null` → `\|\|`, or → `true` (three mutants)                                                           | both are derived from the same list, so they are null together and non-null together; with neither, `null - null` is `0`, which is what the ternary returns                                                                                                                                                                                                                                                                                                                                                          |
| `RotationAuditor`                                                         | the `\|` separator in `_hashEntry` → `''`                                                                                                               | the separator is a free choice: any fixed string produces the same chain. Only a deliberate concatenation collision could tell them apart, and `seq` is a number between two fixed-width fields                                                                                                                                                                                                                                                                                                                      |
| `AuditLogManager`                                                         | `'utf-8'` in `createHash().update()` and in `appendFileSync` → `''` (two mutants)                                                                       | `''` is falsy, so Node falls back to the same default encoding                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `AuditLogManager`                                                         | `sortBy ?? 'timestamp'` → `''`, `sortDir ?? 'asc'` → `''`                                                                                               | the default only matters when the field is absent, and `''` matches none of the other branches, so it takes the same `timestamp` / `cmp` path                                                                                                                                                                                                                                                                                                                                                                        |
| `AuditLogManager`                                                         | `a.seq - b.seq` → `a.seq + b.seq`                                                                                                                       | the event log is append-only, so it is always already in sequence order; a comparator that returns a consistent positive sign cannot reorder it, in either direction                                                                                                                                                                                                                                                                                                                                                 |
| `AuditLogManager`                                                         | `if (limit <= 0) return []` → `limit < 0`                                                                                                               | for `limit === 0` the `slice` below returns the same empty array                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AuditLogManager`                                                         | `events.length - drop > maxEvents` → `>=`                                                                                                               | the assignment that follows sets `drop` to `events.length - maxEvents`, which at equality is the value it already has                                                                                                                                                                                                                                                                                                                                                                                                |
| `AuditLogManager`                                                         | `if (this.flushTimer)` in `destroy()` → `true`                                                                                                          | `clearInterval(null)` is a no-op and the field is nulled either way                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `KeyManager`                                                              | `existing.key.length === dek.length &&` → `true`                                                                                                        | `Buffer.equals` compares lengths itself, so the test could not be told from its absence — the line was deleted rather than excused                                                                                                                                                                                                                                                                                                                                                                                   |
| `KeyManager`                                                              | `if (err) reject(err)` → `if (false)` (and the `reject` call itself, which no test covers)                                                              | the branch is **unreachable**: `crypto.pbkdf2` reports an unusable digest or work factor by throwing synchronously, and the promise executor turns that into the rejection. AC 75.21 observes the rejection from `generateKey` — with the branch present and with it disabled — so the two verdicts are the same rejection from different frames. Kept because the callback signature can report an error in principle, and resolving with `undefined` would fail one frame later with a message nobody could act on |
| `KeyManager`                                                              | `this.kekCache.get(oldest)?.fill(0)` → `.fill(0)`                                                                                                       | the entry was read from the same map one statement earlier and nothing between them can remove it                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `KeyManager`, `EnvelopeEncryptionProvider`, `AES256GCMEncryptionProvider` | every `fill(0)` on key material, and the `try`/`finally` blocks that hold them (nine mutants)                                                           | wiping a buffer cannot be observed by an assertion inside the same process (P2-19). Every one of these buffers has exactly one reference — the history, map or local being cleared on the next line — and the accessors (`getKey`, `getCurrentKey`) hand out copies, so no caller holds the buffer being wiped. It is a _testability_ limit, not a permission to stop wiping                                                                                                                                         |
| `ClusterRolloutPlanner`                                                   | `const candidates: ClusterMember[] = []` → `['Stryker was here']`                                                                                       | every candidate is classified by `order()`, which keeps a member only if it is a `learner`, a `follower` or the `leader`; a string has no role, so it reaches no batch, no id list and no zone                                                                                                                                                                                                                                                                                                                       |
| `ClusterRolloutPlanner`                                                   | the batch-size floor: `Number.isFinite(capped) && capped >= 1` → `true`, `&&` → `\|\|`, `>= 1` → `> 1`, and `Math.floor(capped)` removed (four mutants) | `capped` is `min(requestedBatchSize, budget)`, and both are positive integers by construction — every strategy answers at least one, and the branch is reached only when `budget >= 1`. The floor cannot change a number that is always already legal; it is there so that a strategy added later fails as a wrong plan instead of an infinite loop, and the one input that would make it matter — a strategy this version does not know — is pinned by `AC-CL4.20` as a throw                                       |
| `ClusterRolloutPlanner`                                                   | `input.batchSize >= 1` → `> 1`                                                                                                                          | the two differ only at exactly `1`, where both answer one node per batch                                                                                                                                                                                                                                                                                                                                                                                                                                             |

**Two survivors in `ClusterRolloutPlanner` were killed by the whole suite and survived the subset the
runner chose.** Stryker attributes a mutant to the tests that execute the line it changed, and runs
only those: for the `percentage` fallback and the `fixed_size` guard it selected a subset that did not
contain `AC-CL4.10` / `AC-CL4.19`. Replaying each edit by hand — `typeof input.batchSize === 'number'
&& …` → `true`, once per strategy — fails exactly those cases, so the behaviour is constrained and the
verdict was an artifact of the subset. Two more of the nine disappeared the same way once `AC-CL4.20`
existed: `case 'one_by_one': return 1;` → `case 'one_by_one':` falls through to `all_at_once`, which
the quorum cap hides on a three-node group and does not hide on a five-voter one. The six that remain
are in the table above.

**P2-18 was withdrawn, and the way it was withdrawn is the useful part.** Iteration 30 reported
five mutants as "killed by hand, survived according to the runner" and concluded the runner's
per-test attribution was wrong. The report had not been read carefully enough. It recorded a
survivor at `AuditLogManager.ts:167` whose replacement text was `false`; the statement at that
position is `stats.eventsBySeverity[s] = (stats.eventsBySeverity[s] || 0) + 1`, and the change that
was applied by hand was `if (false) stats.failedEvents++`, the statement two lines below it, which
the runner had killed all along. The same mistake accounts for the other four: a line number was
used as the identity of a mutant, and line numbers move.

The instrument that prevents a repeat is `scripts/replay-mutant.mjs`. It reads the
report, finds the mutant by status, and splices the recorded replacement into the recorded character
range — the only description of the edit that is unambiguous. `apply <n>` prints what it removed and
what it inserted, so the operator sees the change before running the tests. The five "discrepancies"
are now five missing assertions (AC 73.1–73.13), each verified by replaying the recorded edit and
watching the named test fail:

| Recorded survivor                                              | What a caller would have noticed                                               | Killed by      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------- |
| `(stats.eventsBySeverity[s] \|\| 0)` → `false`                 | every severity bucket reported one event, whatever it held                     | AC 73.1        |
| `${expectedSeq + i}` → `${expectedSeq - i}` in the gap message | the second and later gaps blamed the wrong number                              | AC 73.2        |
| `flush()`'s empty-buffer guard → `false`                       | flushing an idle manager appended a blank line to an NDJSON trail              | AC 73.3        |
| `actual.ino !== expected.ino` → `false`                        | a different file of the same length was deleted as if it were the measured one | AC 73.12       |
| `[...DATA_KEY_BYTES].join(', ')` (two mutants)                 | the error message lost the list it exists to state                             | AC 73.4        |
| `iterations < 1` → `<= 1`                                      | `iterations: 1` was refused                                                    | AC 73.5        |
| `version > highestVersion` → `true` in `loadKey`               | importing an old key lowered the next minted version                           | AC 73.6        |
| `ciphertext.length <= HEADER_PREFIX_LENGTH` (two boundaries)   | a blob that has a header was reported as short                                 | AC 73.9, 73.10 |
| `data.length <= 12 + 16`                                       | the only empty ciphertext the provider can produce became undecryptable        | AC 73.11       |

Iteration 32 closed the two `FileAuditStore` survivors that had been registered as P2-21, and it
closed them in opposite ways because they turned out to be opposite things. The unreadable-segment
skip was **not** an untested branch: `readSegment()` returned `null`, both call sites answered it with
`continue`, and the parser said the same thing a second way — `JSON.parse(null)` yields nothing to
push, and `''.split('\n')` yields one line no parser accepts. Two statements expressing one fact is
how a mutant survives, so the sentinel was deleted rather than tested around. The per-segment budget
break was a real gap, and the fix was the seam the roadmap asked for: `FileAuditStoreConfig.segmentReader`
is the store's read port, its default is the exported `readSegmentFromDisk`, and a scan's I/O is
therefore observable — which is what makes "`maxScanLines` keeps a page cheap" an assertion instead
of a comment (AC 76.6–76.8).

Iteration 65 re-read the file, and it reversed half of that decision. The `null` sentinel came back,
not because the dead branch was worth having but because deleting it had removed the only way to say
"this segment could not be read": with the collapse into `''`, a trail whose only segment was a
truncated archive verified as `ok: true, entries: 0` — an attestation of evidence the store never saw,
produced by the method whose only job is to attest. `readSegment` returns `string | null` again,
`verify()` counts the nulls and answers `ok: false, unreadable: true`, and `query()` still serves every
segment it can get, because an incident report must not be refused. The same read found the second half
of the same seam: `readView` — the comparison the sweep and the live path make between a segment and its
archive — read through `readSegmentFromDisk` directly and ignored the configured reader, so a deployment
that wrapped the port was silently given a second, unwrapped one. It takes the reader now, which is also
what let the guard in front of it be measured instead of argued.

The file measures **97.27 %** — 749 of 770 judged — with 21 survivors and none uncovered, from 93.94 %
with 38 and 7. Those 21 are named at the top of `FileAuditStore.survivors.test.ts`, ten of them with a
case that asserts the property making the mutant invisible and eleven with the reason no case can exist.

Reading them was worth doing rather than assuming: iteration 27 turned 38 survivors into 11
assertions and two defects, iteration 29 turned 100 into eighteen defects and seventy-five
assertions, and iteration 30 turned 81 into four defects and thirty-two assertions. What is left is
quieter, and each row above says _why_ the mutant cannot be seen rather than _that_ it probably
cannot.

A green suite says the assertions pass. It does not say they would fail if the behaviour changed —
that is what the score adds. P2-15 ("read every survivor") is closed: the seven that remain are
written out above with the reason each is invisible, rather than counted as a number and left
unread. P2-17 in the roadmap asks the one remaining question — whether the monthly and cron
projections can be restructured so their loop bounds are observable — and that is a design
argument, not a missing assertion. Iteration 29 started from a hundred survivors across two modules and
turned them into eighteen defects and seventy-five assertions (AC 66.1–66.38, AC 67.1–67.31); of the eighteen that remain, seventeen
are equivalent for a stated reason and one is registered as a runner discrepancy. The defects were
not exotic: the audit store's count was capped at a page, its active segment was chosen by sequence
number across dates, its retention setting was read by nothing, and the rotation manager accepted
`reEncrypt: true` and re-encrypted nothing. Reading a survivor is still the cheapest defect
detector in this repository.

The cluster score moves by about half a point between runs, which is why the break threshold sits
three points below the observed value rather than one. Most of that movement comes from the 19 mutants
that time out, whose verdict depends on how much of the runner they get that minute — but not all of it
did, and finding out which part was not is worth more than the half point.

**The mutation config for this package was itself flaky, and it was measuring noise.** With
`fileParallelism: true`, three clean runs of the config — no mutant applied at all — failed a test in
two of them, with `SqliteError: disk I/O error` from `pragma journal_mode = WAL`, and a _different_ test
each time. Replaying the reported survivors made the consequence concrete: 68 of the 133 "survived"
mutants failed the suite when applied, because a flaky test was failing and the runner attributed it to
the mutant. A score moved by noise moves in both directions, and neither is evidence.

Turning file parallelism off — and nothing else — fixed it: four of four clean runs pass, the suite is
**faster** (3 m 40 s for the whole mutation run against roughly ten), and the score went **up** by half a
point — **74.02 %** locally (357 killed, 132 survived, 19 timeouts) and **74.21 %** in CI run 44059738539
(358 / 131), the same nineteen timeouts explaining the difference. The suites are isolated per file
(`mkdtemp`), so what they share is the box: SQLite's WAL bookkeeping, and a runner on which Stryker
already starts four workers, each with its own sandbox copy of the repository. Four files in parallel
inside each of those is sixteen processes for a suite that takes five seconds. The mutation job itself
went from about an hour to **4 m 15 s** for this target.

That number was a floor, and the iteration after it found out how low: the nineteen timeouts were the
first hint, and the 132 survivors were the rest. Reading them (see _The two product targets, read the
same way_ above) took the same target to **94.26 %** — 476 killed, 29 equivalent, one runner error — with
a run time of 1 m 35 s, because a suite that fails fast costs less than one that waits to be killed.

**How the performance numbers are produced.** Every latency case goes through
`src/testing/latency.ts`: an explicit warmup window that is discarded, then nearest-rank
percentiles over the recorded samples — no interpolation, and an empty sample set is an error
rather than a zero. The cluster benchmarks start three real nodes over mTLS and propose through
`RaftAdapter`, one file at a time, because a benchmark that shares cores with another benchmark
is not measuring the middleware. Representative numbers from this machine:

| Metric                                               | Value                                |
| ---------------------------------------------------- | ------------------------------------ |
| `proposeAndWait` p50 / p99 (n = 200)                 | 1.09–1.39 ms / 3.5–4.6 ms            |
| Sequential throughput                                | 712–874 ops/s                        |
| `readIndex` / `leaseRead` p50 (n = 1 000)            | 0.001 ms                             |
| Retained log after 300 proposals (default threshold) | 21 entries                           |
| Retained heap per proposal                           | 1.0–1.4 KB                           |
| Concurrent (8 in flight) versus sequential           | 0.42–0.43× — see P1-5 in the roadmap |

**A convergent property cannot be read at an instant.** CI run `44225232372` failed the benchmark
job on `AC 29.2`: `expected [ null, 2, null ] to deeply equal [ 2, 2, 2 ]`. That is neither a flake
nor a product bug. raft-core's `becomeLeaderUnlocked` sets `state = Leader` and
`currentLeader = self`, _then_ appends the no-op entry, _then_ starts the heartbeat timer — and
`TestCluster.findLeader()` polls `isLeader()`, so it resolves inside that window. A test that reads
`getLeader()` on all three nodes immediately afterwards is reading a property that cannot have
converged yet. Measured on a workstation: **six of six** trials returned `[ 1, null, null ]` right
after `findLeader()`, converging 54–68 ms later — one heartbeat. The assertion was wrong on every
run and passed only when unrelated work happened to buy a heartbeat.

The same defect appeared a second time as `await sleep(2000)`, commented "give some time for leader
info to propagate", followed by `filter((l) => l !== null)` before asserting that one id remained:
two of three nodes could know nothing and the case still passed.

`@agentix-e/db-cluster/testing` now ships the wait as an object: `pollUntil(read, accept,
{ timeoutMs })` and `awaitAgreement(reads, { timeoutMs, require, equal })`, with
`TestCluster.awaitLeaderAgreement()` built on them. The contract is pinned by twenty-three cases
(`AC 45.1`–`AC 45.14`, `AC 46.1`–`AC 46.9`), most of them driven by an injected clock, so deadline
behaviour is tested exactly and in microseconds — and the three that are not are there on purpose,
because a primitive whose real clock and real sleep are never executed is a primitive shipping its
test double:

| Property                                   | Why it is the contract                                                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| The deadline bounds waiting, not looking   | a check skipped for want of time reports "not converged" about a property nobody read                                                        |
| A read started inside the budget counts    | an RPC that returns late still answered the question that was asked in time; discarding it makes the outcome a function of scheduler latency |
| A throwing read is retried, and remembered | during an election a peer may not answer; "timed out" must not hide a broken transport                                                       |
| The failure carries the observation        | `attempts=2 last observed: [null,2,null]` separates a lagging follower from a cluster that never elected anyone                              |
| Readers of a round are read concurrently   | three sequential reads observe three moments and call the difference a fault                                                                 |

Three consequences, each measured rather than argued. `AC 29.2` now agrees in two rounds (54–68 ms),
which is one heartbeat and exactly what the protocol implies. `AC 7.2` dropped its 2 000 ms sleep for
a bounded agreement, runs in **502 ms**, and asserts something stricter than before. And `FC.4` —
which had asserted that no node may _claim_ leadership when one of three survives — turned out to
assert a property the library never claimed: raft-core 0.2.1 implements no check-quorum, so an
isolated leader keeps reporting `isLeader() === true` (measured: still true at 16 s, commit index
frozen at 1, the write refused after 5 028 ms). It asserts the guarantee that exists — a minority
commits nothing — and the missing step-down is registered as P3-20 alongside the `checkQuorum` and
`preVote` flags that were declared and never forwarded to the library.

**The per-file floor caught the gap this iteration created, which is the gate doing its job.** The
first push passed twenty-two CI jobs — including the benchmark that had failed — and failed
`coverage-gate` with `TestCluster.ts: lines 90.43 %` and `convergence.ts: functions 90.90 %, branches
91.30 %`. The cause was structural rather than careless: `awaitLeaderAgreement` was exercised only by
the performance suite, which the coverage configuration excludes, and the new module's real clock and
real sleep are only reached by a caller that omits them. Both are now measured on their own terms —
`convergence.ts` at 100 % on all four dimensions from its unit cases alone, `TestCluster.ts` at
99.2 % lines with an integration case that asserts the agreement from every node — and the number in
this paragraph is the one the gate prints, not the one a reviewer would have assumed.

Not covered: fixed sleeps that precede assertions remain in the `raft-stress`, `raft-core` and
`raft-shared-transport` child-process suites (P3-19). Same defect class, same remedy, but each
conversion has to be read rather than applied mechanically.

**A fault injector installed into a field nobody reads.** With the leader of a real 3-node cluster
"partitioned" — `ChaosCluster.injectFault('partition', [leader])` — the injector reported
`{lost: 0, delayed: 0, partitioned: 0, forwarded: 0}` and the isolated leader **committed a write**.
Not a counting bug: `RaftNode` captures the `Transport` object it is constructed with, and the harness
assigned the injector to `adapter.transport` _after_ construction, so the library kept talking to the
transport it had. Every partition, loss and latency fault in this repository was applied to a
transport nobody used, which means the assertions that followed — "no split brain", "converges after
partition recovery" — were describing a cluster that was never partitioned.

The seam is one object: `SwappableTransport` is what raft-core holds, and `adapter.transport` is now a
getter/setter over its inside. Two details are the contract rather than the implementation. The
inbound handler follows every swap, because raft-core registers exactly one handler, once, at start —
a seam that forwards sends but not the handler produces a node that answers nothing while looking
correctly wired. And optional transport methods stay _absent_ when the wrapped transport cannot do
them, because raft-core branches on whether `addPeer` exists: a wrapper that always defines it turns
"this transport cannot add peers" into a failed start, which is how `raft-shared-transport` broke on
the first attempt.

Making the injection real exposed three more defects in the harness, each of which had been invisible
for the same reason — nothing ever called it:

| Defect                                                                         | What it produced                                                                                                                                                       | Fix                                                                 |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| The injector kept its own `started` flag                                       | every Raft RPC failed with `ChaosInjectingTransport not started` the moment the seam routed through it: an injector installed on a running node had never been started | delegate the lifecycle; a wrapper adopts the state of what it wraps |
| A dropped request was answered with an `AppendEntries` message whatever it was | a `RequestVote` answered by an append is not a dropped message, it is a malformed one that reads as a rejection by accident                                            | refuse in the request's own kind at term 0, in one shared helper    |
| Isolation only filtered outbound traffic                                       | a "partitioned" follower still answered the leader's heartbeats, so it stayed in sync: a half-open partition                                                           | filter inbound as well, and mark the complement on the other side   |

Plus a fourth, in the tests themselves: `injectFault('partition', [])` isolated _nobody_ and healed
nothing, and four call sites wrote it meaning "rejoin the cluster". With injection inert that was
harmless; with injection real, `BP.3` wrote 30 of the 55 entries it asserts and `BP.2` never elected a
leader again. `injectFault('partition', [])` now heals — isolating nobody _is_ healing everyone — and
`healPartitions()` names it. The same file's `verifyConvergence` used to `console.log('[WARN] …')` and
return, so every "after healing, all nodes converge" claim in it was unfalsifiable; it throws now.

**The leader that could not serve.** `checkQuorum` was documented as "default: true" and read by
nothing. It is now a quorum watchdog: `ObservedTransport` sits _innermost_ — inside any injector — and
records the moment the real transport completed a round trip, because that is the only evidence a peer
answered. A fault layer that answers a message it dropped produces no observation, which is exactly
what an isolated leader must not mistake for contact. Two runs of the same experiment, one node of
three isolated, at the four-second mark:

| Configuration                            | Leadership                                                                           | The write                                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `checkQuorum: false` (the old behaviour) | `isLeader()` still `true`, 40 messages blocked, so the isolation was real            | refused after **5 035 ms** by the library's commit wait                                             |
| `checkQuorum: true` (the default)        | `false` within one election timeout, and `getQuorumHealth()` names both silent peers | refused with `QUORUM_FAILED` inside **1.5 s**, naming the majority, the window and the silent peers |

The library's own role is left alone: the node stops _claiming_ it can serve, which is the part a
router reads. `getLeader()` returns `null` while that is true — a leader that cannot hear a majority
does not know who leads, and naming itself would be the claim the mechanism exists to stop making.

Fifty-eight cases pin the contract: `AC 47.1`–`47.10` the seam (inbound handler follows, optional
methods stay absent, a swap does not stop what it replaced), `AC 48.1`–`48.15` the watchdog
arithmetic on an injected clock (majorities 1–7, a stale answer, a learner's answer, a backwards
clock, a member list that repeats this node), `AC 49.1`–`49.9` the observer (a rejected send is not
contact, an outer layer that fabricates an answer is not contact, a throwing callback cannot fail a
completed RPC), `AC 50.1`–`50.9` the partition wrapper, `AC 51.1`–`51.7` the real cluster,
including the opt-out that reports `getQuorumHealth() === null` rather than a health report that
always says "fine".

**A port that was free for one caller.** The first full run after the seam and the watchdog was green;
the second failed three cases in `raft-multishard` with `EADDRINUSE 127.0.0.1:46315`, plus two on the
half-started cluster behind it. `getFreePort` asked the OS for a free port — bind, read, close — which
answers "free now": the next caller in the same process could be offered the same number. This
iteration added seven clusters to a suite that already had dozens, which is what finally opened the
window. Ports are now leased for the run (an atomically created file in a directory keyed by pid, with
the workers of a thread pool sharing it) and the allocation retries rather than trusting one answer;
the defect has its own case — fifty simultaneous allocations, fifty distinct ports (`AC 52.1`–`52.6`).

`preVote` is the one option that still cannot be honoured — raft-core pre-votes on every election
timeout and exposes no flag to skip it — and it is now honest about it: `preVote: false` warns, and
`getIgnoredSettings()` returns the setting with the reason, so a deployment can assert that its
configuration is fully in effect instead of trusting a field.

**A pause where the claim was a bound.** Fifteen fixed sleeps sat in the child-process suites, and
three of them were labelled "allow log catch-up" followed by an assertion on a node that had never
left the cluster: `AC 8.13`, `AC 8.14` and `AC 8.15` passed while the restarted node replayed
nothing. They are waits on the property in the title now — `pollUntil` for "this node applied N
entries", `awaitAgreement` for "these nodes name one leader" — and the file that carried twelve of
them went from 160 s to 12.4 s, because the pauses were 90 % of its wall clock. Reading the three
assertions rather than translating them also turned up a follower that cannot be recovered at all
after losing its disk: restarted on a wiped directory it reports `lastLog: 0` for 30 s and 596 polls
while the leader's own view of it stays frozen at `{next: 5, match: 4}`, and the same node restarted
on its own storage catches up in 1.7 s. That is filed as P3-24 with the trace, not papered over.

Only English prose is English, and now the build says so. "Comments and titles are English" had no
gate, and 321 lines across ten files had drifted — including every title in the W3C trace-context
suite. `pnpm check:english` reads comments and title strings, deliberately ignores CJK in data
literals (several suites feed multi-byte payloads through the code on purpose), reports the line
inside a block comment rather than its opener, and has ten tests of its own. It runs in
`Quality (lint + format)` beside the structural gate.

**A follower that lost its disk can rejoin.** Wiping a follower's storage left it at `lastLog: 0` for
30 s and 596 polls while the leader's view of it stayed frozen at `{next: 5, match: 4}`. The leader was
replicating to its healthy peer in the same interval, the transport counted 47 answers from the wiped
peer with no timeout, and splitting those by outcome showed **20 rejections** — the follower was
rejecting correctly and the leader was discarding the evidence. `LeaderState.setNextIndex` in
`@maboke123/raft-core` 0.2.1 clamps every backtrack to `matchIndex + 1`, and `matchIndex` is exactly
the belief a rejection disproves. One patch (`patches/@maboke123__raft-core@0.2.1.patch`, with the
argument beside the code and a `check-gates` rule that fails when it stops being applied) and the
wiped follower catches up in **2 s** with a single rejection. `AC 8.17` is the case; the per-peer
counters `sent / answered / accepted / rejected / timedOut / failed` are the instrument, now on
`getTransportStats()`.

**A member that only existed on paper.** The multi-process harness could not perform a membership
change at all — no command reached the library's `addServer` — so "a node joined" was a claim only the
in-process suite could make. Making it reachable found the reason nobody had missed it: the storage
adapter persisted `entry.command` and nothing else, so a CONFIG entry came back with `config:
undefined`, and raft-core's `validateLogEntry` rejected every AppendEntry carrying it. The follower
answered nothing, the leader timed out, and **no configuration change could replicate on any cluster**.
With the payload persisted, a fourth process joins a live three-node TLS cluster as a learner, holds
the log that existed before it joined, is promoted, and then carries quorum: with one of the original
voters killed, a majority of the four is three, and three entries commit that the newcomer has to
acknowledge. `AC 8.21` is the whole lifecycle; `AC 8.22` is a node nobody can reach, refused before an
entry exists and absent from the configuration afterwards (`addServer` waits for a socket, up to 3 s,
before it appends).

Quorum accounting on a shared transport is covered, and the entry that said it was not is the finding:
`AC 12.7` reads the health of all six adapters of a three-node, two-shard cluster over three
`NodeTransport`s with real mTLS (three voters, majority two, leader quorate), and `AC 12.8` isolates one
group's leader through the published seam — its `isLeader()` flips inside ten seconds while the _other_
group's leader keeps claiming leadership, and the group commits again after healing. Both passed against
unmodified source: those adapters declare their peers, so a watchdog was already built at `init()`. What
had no denominator is the narrower state the entry should have named — a node that declares **nothing** —
and it now takes the member set from `RaftConfig.quorumMembers` or, failing that, from the configuration
raft committed, which is the only list that is a fact.

**A membership change while a voter is missing — the entry, and what it got wrong.** P3-28 was
registered by reading `submitConfigChange`: the configuration is single-step, so the new voter set
governs the commit that admits it, and the entry concluded that a promotion with a voter down waits five
seconds and then reports `rejected`. Measured on five real processes over mTLS, the arithmetic says
otherwise — promoting a _reachable_ learner needs a majority of the **enlarged** set, and the learner is
one of its members, so one dead voter out of six leaves enough acknowledgements (`AC-C11`: seven voters
agreed in under a second). What cannot survive is losing the quorum the change would need, and that is
refused by name in about a millisecond rather than by timeout (`AC-C12`: `{ changed: false, reason:
'no-quorum' }`, nothing appended, every survivor still reporting the seven-voter configuration it
committed). The residue is named rather than hidden: an entry that does reach raft-core — in the window
between losing a majority and the watchdog noticing — stays in its in-memory active set, and that node
refuses further changes until it restarts; `getMembership()` is unaffected, because it reports what was
committed. `AC-C13` restarts one node and then commits a removal, so a refusal is measured as a refusal
and not as a wedge. The public contract in `packages/cluster/docs/api-reference.md` asserted the old reading and
now states the measured one.

**A `require` that only the test runner had.** Three published features called the CommonJS `require`
from a package that ships as ESM. None of them failed to compile, and none of them failed a test: the
test transform supplies a `require`, so the suite exercised code that no consumer could run. In the
built artefact — loaded in a plain Node process, which is what `check-package` now does — the same
three lines behave as follows. `RaftGroupManager`'s write forwarding threw
`ReferenceError: require is not defined in ES module scope` on the first forwarded write.
`MerkleTree.computeRoot()` threw the same way, so the public anti-entropy digest could not hash
anything; it also appended its input twice in `build()`, which two replicas holding identical data
could never detect, because they were wrong identically. And `LoggingAdapter`'s trace context loaded
`node:async_hooks` inside a `try` whose `catch` was documented as a pre-Node-12 guard — the guard
caught the `ReferenceError`, so the fallback was the only branch production ever took and every log
line carried `traceId: undefined` while a test asserted correlation. Coverage had not noticed any of
it: `MerkleTree` lived in `src/interfaces/`, which the coverage configuration skips as
declaration-only.

The three are fixed at the root (a static `node:crypto` import, a static `node:async_hooks` import, and
`consensus/core/pgClient` using `createRequire(import.meta.url)`), the class is closed by a gate —
`pnpm check:esm-require` fails on a bare `require` in any package declaring `"type": "module"`, with
twelve tests of its own — and the artefact is now _called_ rather than merely imported: the E2E job
probes the Merkle root against a constant computed with `node:crypto`, a trace id across an `await`
boundary, and a CDC change arriving at a subscription sink exactly once — the first two of which
fail on the previous artefacts, and the third of which fails when the pump's wiring does. Those probes used to live inside `check-package`, whose own tests run in a job with
no `dist/` — the one part of a gate no test could reach; they are now `e2e/harness/published-probes.mjs`,
run in a child process against the package resolved _by name_, which is one step further than the
packaging gate goes. `AC 54.1`–`AC 54.8` and `AC 55.1`–`AC 55.7` are
the cases; the digest is asserted against an independent SHA-256, never against another call of the
class.

The same run turned up a test-harness defect worth recording, because it was the apology for the
product one: to make a CommonJS `require('pg')` resolvable from the test transform, the cluster suite
materialised a fake `pg` package at `node_modules/pg` in `setupFiles`. That runs once per worker
_thread_, so four threads truncated and rewrote the same two files, and a worker that required `pg`
inside that window got an empty module — `TypeError: Client is not a constructor`, three cases, CI run
44323059769, pointing at a file that was correct. Worse, `node_modules/pg` is a symlink into the pnpm
store, so the stub replaced the real `pg` for the whole workspace for the rest of the run. The fake is
now injected at the `pgClient` seam through the module graph, and nothing under `node_modules` is
written by a test run.

### IT-240 — the port had one implementation, and it was in a test

`IStoreBackend` was an interface with a single implementation, and that implementation was
`fileBackend()` in the e2e harness. A host reading this repository to adopt the store had a port and no
half to plug into it; a host that copied the harness's version inherited two defects that were invisible
from the one scenario the harness ran:

- **It read the whole file, merged one key, and wrote it back.** Two processes writing different keys both
  read the old bytes; whichever renamed second erased the other's row. The scenario never exercised it
  because the second process only ever read.
- **A file that did not parse was read as `{}`.** `try { return JSON.parse(...) } catch { return {} }` — the
  first write after a half-written file therefore replaced the entire store with one row, silently.

`FileStoreBackend` is the shipped half. The layout is the contract, because a second process reads it: one
file per key named `sha256(key).json` holding `{"v":1,"k":…,"value":…}`, written through a temporary file,
`fsync`, and an atomic rename. One file per key removes the read-modify-write window by construction; a
digest name makes `../../escape`, a 400-character key and a key with a newline ordinary rows, so path
traversal is impossible rather than escaped. A damaged record is refused (`E_STORE_UNREADABLE`, naming the
file), as are an unknown `v`, a non-string `k`, a record with no `value`, and two files claiming one key —
a store that reads damage as empty is a store that empties itself on the next write.

Three defects were found by writing the cases, and each one is the reason a decision below exists.

| Case                                           | What it found                                                                                    | Fix                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| two backends, one directory                    | both used `.tmp-<pid>-1`; one renamed the other's file and the loser's rename failed `ENOENT`    | a per-instance nonce in the temporary name                                |
| deletion is not reported                       | `fs.watch` emits `rename` for create and unlink, and only `change` was listened to               | both event names, same debounce                                           |
| a write between `load()` and `watch()` is lost | a feed seeded by its own second read puts that write in its baseline, where it is never a change | `watch(onChange, baseline)`, and `hydrate()` passes the rows it just read |

The third is the one that changed the port. `IStoreBackend.watch` takes an optional `baseline` — the rows
the caller last read — and the backend performs one immediate diff against it, which is what makes a write
landing in that window reportable at all. Without a baseline the backend takes its own snapshot and reports
nothing about it, which is stated rather than implied.

Measured: `file-store-backend.ts` at **100 / 100 / 100 / 100** (35 cases, real filesystem, real `inotify`),
`shared-store.ts` still 100 across four dimensions, and the e2e suite at **12 cases**: S3b now hydrates
through the shipped backend, and S3c is the live half — two hosts up, one following, the row arriving
without a restart, read by `FileStoreBackend`, applied to the local cell, and answered over mutual TLS.

### IT-241 — the first run of the scanner found two

CodeQL's first analysis of this repository (workflow run 48216432486, commit `3442d9f`) produced **87 rules
evaluated, 2 results**, and both were real:

| Alert                               | Where                                        | What it was                                                 |
| ----------------------------------- | -------------------------------------------- | ----------------------------------------------------------- |
| `js/incomplete-sanitization` (high) | `security/impl/RBACEngine.ts:487`            | `scope.replace('*', '.*')` converts only the first wildcard |
| `js/polynomial-redos` (high)        | `metrics/impl/PrometheusPushExporter.ts:138` | `/\/+$/` over a configuration string                        |

**The RBAC one was a permission defect, not a style finding.** A scope is a glob; the code built a regular
expression out of it by replacing the _first_ `*` and interpolating the rest verbatim. Two consequences:
`sales.*.o*` became one wildcard and one literal asterisk, so a scope written with two wildcards matched
nothing; and every other character was regex syntax, so `table.([a-z` threw — which is why the function
carried a `catch`, and why a `.` in a scope matched any character. The pattern is built segment by segment
now: split on `*`, escape each segment, join with `.*`. Every wildcard is a wildcard, nothing else is
syntax, and the `catch` is gone because the expression can no longer be malformed.

The two cases that hold it are about the two halves: `sales.*.o*` matches `sales.eu.orders` and not
`sales.eu.returns`, and `table.(x)` matches itself and not `table.x` — the assertion the old code passed
by falling back to exact match rather than by reading the scope.

**The ReDoS one is about the shape of a fix.** `/\/+$/` on a configuration string is exactly the pattern a
scanner cannot know is bounded, and the honest answer is not to argue about V8's backtracking: stripping a
suffix does not need a regular expression. `stripTrailingSlashes` is one pass over the string, cannot be
made super-linear by anything a caller passes, and the cases assert the URL a gateway receives
(`http://pushgateway:9091/////` → `http://pushgateway:9091/metrics/…`).

### IT-242 — the mutation suite asked two suites, and a score is a quotient

`RaftTcpTransport.ts` fell from 94.10 % (IT-226) to **82.95 %** between two runs in which no test
changed. The drop was not a regression and not a new survivor: **36 of its 120 unkilled mutants were
`NoCoverage`**, and every one of them sat in `applyFilter()` — the method that closes a cut peer's
socket and re-arms the dial when the cut is lifted.

That method has a suite. `RaftTcpTransport.partition.test.ts` exists, asserts five acceptance
criteria about it, and was not in `packages/cluster/vitest.mutation.config.ts`. The same was true of
`IT172-compression-algorithm-none.test.ts`, written for the `algorithm: 'none'` branch of the
constructor — the other survivor cluster, 18 mutants.

`NoCoverage` is not a weak verdict. It is the absence of one: the mutant was reached by no test in
the run, the report files it beside mutants a test looked at and did not object to, and the score
divides by the wrong denominator. The include list was curated by hand, and a hand-kept list drifts
exactly this way — a suite is added next to the code it judges, and the list that decides whether
anybody reads it lives in another file.

**The measurement, before the fix.** Deriving the import graph found the same defect in all three
targets: **51 unit-level suites** imported a file in `mutation/targets.mjs` and were not in the run
that scores it — 16 in `node`, 19 in `cluster`, 16 in `federation`. `node`'s `BackupManager.ts`
carried 83 `NoCoverage` mutants of its own for the same reason.

**The fix is the derivation, not the entries.** `check:gates` now computes, per target, every test
file under the package that imports a mutated module, and fails naming the file and the module when
one is missing from the include list — with the sentence that explains what the number means:
"its mutants are reported as NoCoverage ('no test was asked'), not as survivors". Suites that boot a
real cluster or a child process are out by directory (`__tests__/integration/`,
`__tests__/boundary/`, `__tests__/e2e/`), because the per-mutant budget is a unit-level budget.
Everything else is either judged or declared in `mutation/exclusions.json` with a reason, and the
declaration is checked in both directions: a file that no longer exists, one that imports nothing
mutated, and one that is in the include list anyway all fail as stale. Four entries survive — the two
suites that spawn a process per case, the stress suite and the integration edge suite, each saying
why a process per mutant is not in the budget.

**Cluster, measured after.** 18 min 01 s for the leg (18 min 20 s before it, so the twelve suites
cost nothing measurable — the dry run reads them once and `related` keeps the per-mutant set).

| File                       |  Before |    After | What the gap was                          |
| -------------------------- | ------: | -------: | ----------------------------------------- |
| `RaftTcpTransport.ts`      | 82.95 % |  87.10 % | `partition` and `IT172` never loaded      |
| `SqliteStorage.ts`         | 90.11 % |  92.29 % | `IT161`, `IT163`, `CompactionConfig`      |
| `MonotonicClock.ts`        | 71.43 % | 100.00 % | 7 consumer suites; the clock is 5 mutants |
| **cluster target**         | 91.42 % |  93.35 % | 51 suites, three targets, one rule        |
| `NoCoverage` in the target |      43 |        2 | the rest is a verdict somebody made       |

**Seven of the nineteen were then taken back out, and the reason is a measurement.** The
`*.monotonic` suites in other modules import the clamp to assert their own deadlines; adding them
took the leg from 18 min 01 s to roughly 37 minutes and moved no file's score, because the clamp is
five mutants and `MonotonicClock.test.ts` kills all five. They are declared in
`mutation/exclusions.json` with that reason instead — which is the difference between a list that
grows because a rule says so and a list that grows because someone checked.

The two that remain are in `ClusterControlPort.ts` — a log literal and a `+1` on a counter — and
they are the next iteration's, not this one's: 141 survivors across the target are real gaps, and one
of them is a statement about what a score is worth. What this iteration changed is that the number
now divides by the mutants a test could have disagreed with.

### IT-243 — what a reconciliation reports, and eight mutants it cost

`applyFilter()` returns `{ dropped, rearmed }` so a caller can tell a no-op call from a cut. The
partition suite pinned what the method does to sockets — a cut peer's link closed once, a lifted one
dialled again — and never asserted the answer, which is the public half.

Four mutants lived in that difference:

| Mutant                                          | What it does                                        | Why it survived                                             |
| ----------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------- |
| the re-arm loop's `continue` → never continue   | re-registers every peer whose cut is still in force | `dropped` was asserted on a repeat apply; `rearmed` was not |
| `setPeerBlocked(predicate)` → `() => undefined` | the pool never refuses a dial                       | nothing called the predicate the pool was handed            |
| `peerList.length === 0` → always return         | `waitForConnections` dials nothing                  | no case asserted that it dials every peer                   |
| `!this.pool` in the map → always early-return   | the same, for the null-pool branch                  | the same                                                    |

`RaftTcpTransport.report.test.ts` is five cases: a repeat apply reports nothing moved and drops no
socket twice; a peer that is still cut is not re-armed; `waitForConnections` dials every peer and a
refused dial is not an exception; no peers means no socket; and the predicate handed to the pool
reads the filter live — false, true after a block, false after the lift.

**Each case was proved against the mutant it names**, by applying the edit and running the suite: the
re-arm predicate fails two cases, the pool predicate one, the empty-peer return one and the null-pool
branch one. A case that does not fail on its mutant is a comment.

Measured on `4a59888` (CI run 48231843040, three legs green):

| Quantity              | Before this iteration |       After |
| --------------------- | --------------------: | ----------: |
| cluster target        |               93.41 % | **93.73 %** |
| `RaftTcpTransport.ts` |               87.10 % | **88.25 %** |
| its survivors         |                    84 |      **76** |

Five cases, eight mutants. The other 76 are the file's defensive half — the health-check path, the
heartbeat classification, the flush bookkeeping, the compression fallback — and each one is either a
behaviour nobody asserted or an equivalent mutant that has to be argued in writing. That argument is
the next iteration's, and it starts with issue #2: a multi-leader pair of datacenters that both accept
a write to one key and each end up holding the other's value is a correctness defect, and correctness
comes before a score.

### IT-244 — two datacenters, one key, and both of them wrong

The store's promise is that two callers agree. With one leader and one log the log does the work. Federation
has no shared log, so the promise was never kept there, and nothing said so. Measured on the shipped build
with two datacenters joined by a TLS link, one key written on each side in the same instant:

```
dc1 row:9 = "dc2"
dc2 row:9 = "dc1"
agree = false      conflict signal = none
```

Each `set` returned the store. Each store applied the peer's row over its own. The pair ended up holding
**each other's** value, which is the one arrangement that never converges — worse than picking a winner
arbitrarily, because a restart reverses it.

The fix is a stamp, not a conflict menu: every row carries `{ wall, logical, by }`, a hybrid logical clock
over the writing process's wall clock, and a row is applied only when its stamp is greater than the one held.
A total order makes delivery order irrelevant, which is the property the two datacenters needed and the log
used to provide. Four decisions carry it:

**The clock is told what it lost to.** `RowClock` is `next()` plus `observe(stamp)`, and the store calls
`observe` for every row it applies. Without that half, a node whose wall clock is four seconds behind issues
stamps lower than the row it just accepted and loses its own next write everywhere — the test that pins it
gives the second datacenter a clock at 1970 and a peer at 5 000, and asserts its write still wins after it
has seen the peer's.

**A delete is a write.** `delete` and `clear` store a tombstone rather than dropping the row: a backend
cannot say _when_ a row was dropped, so a peer's older copy came back on the next hydration. The first
version of the delete test passed for the wrong reason — it read the local cell, not the shared row — and
the version that reads a peer's row found the resurrection immediately. `prune(before)` is the other half:
a tombstone can go once every writer is past it, and the horizon is a stamp because only the caller knows
the deployment's clock skew.

**A refusal repairs the shared row.** A store that keeps its value while the backend holds a superseded one
has simply moved the divergence one restart away. A refused row that disagrees with the local value now
rewrites the winner, and the repair is skipped when the row says the same thing — which is what stops a
backend's echo of this store's own write from starting a repair loop.

**A conflict is kept, and bounded.** `conflicts` holds the last 64 writes that lost with both values;
`onConflict` is called for each; `conflictsDropped` counts what fell off. A write that lost is legal — that
is what last-writer-wins means — but its value exists nowhere else afterwards.

`hlcRowClock()` in federation adapts the datacenter's own `HLC`, so the store and the replication stream
share one order instead of two. The suites are `IT244-store-stamps.test.ts` (28 cases, including two real
`FileStoreBackend`s over one directory, which is the shape the issue measured) and `rowClock.test.ts` (4).

### IT-245 — a guard on one file, and the extension that had two

`E_EXTENSION_IMPORTS_CORE` is the enforcement for "one registry per process". It read the entry's source,
scanned the specifiers, and refused — the right rule applied to the wrong unit. Two files defeat it:

```js
// index.js
const bridge = require("./bridge.js");
exports.activate = (context) => ({ providers: new bridge.ProviderRegistry() });

// bridge.js
exports.ProviderRegistry = require("@agentix-e/db-node/core").ProviderRegistry;
```

Measured against the real package: **loaded**, and the registry it reached was not the host's
(`distinct=true`). The extension worked, which is what made it silent — `register` calls landing in a table
nobody reads is not an error anywhere.

The guard now walks the extension's own module graph: relative specifiers only, 256 modules, 16 levels,
`findCoreImport()` returning the file and the specifier that reached the core package. Two boundaries are
worth naming because they are the difference between a walk and a dragnet. A **bare specifier** is a
dependency's business — that dependency cannot hand the extension a registry the extension never imported —
and a path that **leaves the extension's own package** is the same rule one level down. (The boundary was
first stated as "a path inside `node_modules`", which is where an installed extension lives; IT-247 measured
what that cost.) A graph past the bound is refused (`E_EXTENSION_GRAPH_TOO_LARGE`) rather than half-approved;
the first version of the bound test made a 300-file chain, which is also 300 levels deep, so it proved the
depth bound and claimed the file one — the wide version is 300 siblings.

The same iteration closed the second shape. `import(`@agentix-e/db-node/core`)`is a static specifier
wearing backticks, and the scanner skipped every template literal: one character of syntax was the whole
guard. A literal with no`${` is now read as a string literal; one that interpolates stays out of scope,
because a specifier computed at runtime is out of scope for every scanner and saying otherwise would be a
claim this cannot keep.

Nine cases in `IT245-guard-reads-the-graph.test.ts`, plus six in `check-gates.test.mjs` for the third shape
the issue named — the build gate matched `import { x } from` and nothing else, so `import * as ns` and
`const ns = require(...)` passed, and `.mjs` was not scanned at all.

### IT-246 — the declaration nobody read, the scope nobody printed, the key everybody shared

Three gaps left in issue #2, one shape: the runtime knew less than the documentation claimed, and what it
did not know it answered with a silence.

**The declaration came from a default.** `check-gates` read `novadb` from a package's manifest;
`startExtensionHost` took a `declarations` argument that defaulted to `{}`. A split install of a package
that had declared `singleton` and four exports therefore booted **green**, printing "1 split package(s)
declare none" — a sentence produced by a default rather than by the package. Two copies were installed, the
state was module-scope, and the one component whose job was to say so said the opposite.

The boot path now reads the manifests at the resolved copies (`readCopyDeclarations`), so the bytes the
gate reads and the bytes the host trusts are the same bytes. Merging is per package across copies rather
than per copy, because a split install is exactly the layout where the two copies may declare different
things and the risk is the union. An explicit `declarations` entry still wins — a host may know something
the manifest does not, such as a tarball whose `novadb` block was stripped — and it wins **for that
package**: the first version of the case that pins it pointed both packages at one shared copy, so it
passed without ever exercising the override. Both packages are now split, `kit` is declared safe by hand
and `other` keeps its `singleton`, and only `other` is refused.

The other half is that a manifest which cannot be read is not a manifest that declares nothing.
`CopyDeclarations.unknown` carries the packages whose copy refused to answer, `DuplicatePackage.unreadable`
marks them in the report, and they are refused rather than counted as "declare none" — unknown is not a
reassurance, and the count in the green message is now counted rather than assumed.

**The scope was a fact nobody printed.** A budget of 60 kept in the process store is 60 per member of a
cluster, so a three-member cluster grants 180, and every member's boot diagnosis is green while that is
true. The store port now says what its rows are shared across (`scope: 'process' | 'shared'`), the host
reports the scope it handed out (`storeScope`), and a host that declares membership
(`memberOf: { kind, name }`) of a cluster or federation while handing out a process store gets
`W_SHARED_STORE_PROCESS_LOCAL` in `warnings` — the number is not wrong, it is per member, and now the boot
path says which. The port carries it rather than the concrete class, because a caller that cannot see the
distinction will read a total that is too large and never learn why.

**The key was one symbol for the process.** `sharedStore()` returned one `Symbol.for('db-node/shared-store')`
cell, so two hosts in one process — a gateway serving two tenants, a test running two hosts in one worker —
read each other's rows: `tenant-a` wrote `row:1`, `tenant-b` read it. `sharedStore(key)` could already
isolate them, which is exactly the problem: a boundary that depends on remembering an argument is not a
boundary, and the context is already given the identity it needs. `storeKeyFor(host)` derives the key from
the host name, keeping `Symbol.for` so two copies of the package in one process still reach the same cell —
the property the store exists for — and deliberately leaving the version out: a hot upgrade replaces the
code, not the process, and a store that changed cell halfway through a deploy would lose its rows to it.

Fourteen cases in `IT246-the-runtime-reads-the-declaration.test.ts`; `IT236-extension-host.test.ts` was
updated where it asserted the old behaviour — a split install is now refused with no declaration argument,
and the two-host case asserts that each host's cell is its own.

### IT-247 — the guard that read one file in every install that mattered

The e2e suite was extended with the regression cases issue #2 proposed, and the first of them failed against
the build that had just been pushed — not because the case was wrong, but because the guard was.

**What was measured.** `S9` installs an extension of two files: `index.js` requires `./bridge.js`, and the
bridge requires `@agentix-e/db-node/core`. Real `npm pack`, real `npm install`, a real child process:

```
ext-deep    E_UNEXPECTED   Cannot find module '@agentix-e/db-node/core'
```

`E_UNEXPECTED` is the harness's word for "an error that is not the guard's", and the error was Node's: the
module had been **evaluated**. The unit cases for the same shape passed, because their fixtures lived in a
temporary directory — a layout no deployment has.

**Why.** One of the walk's two boundaries was "skip any path containing `node_modules`". An installed
extension lives _inside_ `node_modules`: `/app/node_modules/@acme/ext-deep/index.js`. So the walk read the
entry, every relative import resolved under `node_modules`, and all of them were skipped. The guard was
correct about a shape that does not exist and blind to the one that does — and the failure it produced was a
missing-module error naming a dependency, which reads like a packaging problem and not like a refusal.

**The fix is the boundary, restated.** The walk is bounded by the extension's own **package** — the nearest
ancestor with a `package.json`, bounded at eight levels, falling back to the entry's directory. A path
outside that root is not followed (a `../` escape, a sibling package), and neither is a **nested** install
under it (`./node_modules/…`). The extension _being_ installed is no longer a reason to stop, and a built
entry at `dist/index.js` may still reach `../lib/rows.js`, because that is the same package.

Five unit cases pin the new boundary (`IT247-the-guard-follows-an-installed-extension.test.ts`): the
installed layout is walked and refused before evaluation; a built entry reaches its sibling above `dist`; a
nested install is still not followed; a `../` out of the package is still not followed; and with no manifest
readable anywhere the root falls back to the entry's directory. Four e2e cases were added with the suite
(`S9`–`S12`), and the fixtures now publish a real `novadb` block so `S11` boots with **no** declaration
argument and is still refused.

**The same CI run failed one case in `IT244`, and it was the case's fault rather than the runner's.**
`converges when two hosts share a directory and write one key at once` asserted, after a single hydration
round, that both stores held the greater stamp. A directory holds one cell per key, so after two
unconditional writes the cell holds whichever rename landed last — and when the _lesser_ stamp landed last,
the store holding the greater one keeps it and writes it back while the other still reads its own row. The
case was measuring the filesystem's ordering, not the store's: locally the writes happened to land in the
order that hid it. It now flushes the repair and reads again, asserts that neither store lost a backend
call (`failures` empty, which is what a silent divergence would look like), and a second case writes the
greater stamp first and the lesser one second, so the ordering that used to fail is the ordering the suite
runs every time.

### IT-248 — two datacenters and three members, on real processes

`S13` and `S14` were the two cases issue #2 proposed and this iteration left unbuilt, because both need
processes the earlier suite did not have: a store that converges across a datacenter boundary, and a budget
that is granted once across cluster members. Both are now measured, in two new files, with two new jobs.

**S13 — `extension-federation.test.ts`.** Two hosts, `dc-a` at wall 1000 and `dc-b` at wall 2000, each with
its own `MirroredStore` over one shared directory. Each writes `row:pool` with no knowledge of the other;
the two local cells still disagree afterwards, which is the partition observed rather than assumed. One
anti-entropy round later both read `dc-b`, `dc-a`'s conflict log holds the displaced `dc-a` with both
stamps, and a second round changes nothing and records nothing new. Five cases.

Two decisions, both of which make the test _harder_ to pass rather than easier, are worth stating:

- **The link is a pull, not a feed.** `FileStoreBackend.watch` is not exposed to the store, so a peer's row
  arrives when `hydrate()` runs and not within a debounce window. With a live feed the disagreement window
  closes before the suite can ask either side what it believed, and the case would be measuring a timer.
  A polling link is also what a real datacenter pair usually has.
- **The clock is fixed per datacenter.** `stampClock('dc-a', () => 1000)` makes the total order identical
  on every run, so the winner is a property of the code. `IT244` already had to be corrected once for
  asserting convergence in an order the filesystem happened to produce; a second suite built the same way
  would be the same mistake with more processes.

**S14 — `extension-cluster.test.ts`.** Three members, each booted through `startExtensionHost` with
`memberOf: { kind: 'cluster', name: 'orders' }`, in two shapes:

| Shape            | Result                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| one shared store | `node-1` grants, `node-2` and `node-3` read 60 and decline — one grant of 60, `warnings: []`                                     |
| no store         | every member grants its own 60 — 180 authorised against a budget of 60 — and every boot line says `W_SHARED_STORE_PROCESS_LOCAL` |

The second row asserts a defect on purpose. It is the measurement the warning exists to make possible: the
numbers are what such a deployment really has, and the only thing a process can do about it is say so.
Four cases.

**Two assertions were wrong before the code was, and both are worth keeping in the record.**

1. _"Every member reads 60, so the sum of what they hold is 60."_ It is 180, because three members reading
   one row hold that row three times. Summing a value that is replicated measures the number of replicas,
   not the budget. The discriminator is the count of **grants**, which can only be small if the store is
   shared.
2. _"A member that booted before the grant finds the row absent."_ True, and it made the first version of
   the case pass for the wrong reason: all three members were started before any grant, so all three
   granted. A grant is now decided after a `hydrate()` of the shared location, because a budget check
   against a local replica is exactly how a deployment ends up with three budgets. With a process store
   there is nothing to read, and the second shape is unchanged.

One shape decision belongs to the harness rather than the product, and the issue already said so: the
shared location is a directory both sides open, standing in for the replicated store. The claim under test
is the store the host hands out — its scope, its stamps and its conflict log — not Raft. What runs for
real is everything the claim depends on: separate processes, separate clocks, TLS 1.3 with client
certificates on the control plane, and real bytes on a real filesystem.

The two new `test:*` scripts are named by two new workflow jobs (`e2e-extension-federation`,
`e2e-extension-cluster`), so rule 11 holds without an exception, and both are in the root `e2e` chain.

### IT-249 — the contract had no owner, so a tie was an ordering

`ProviderRegistry.get()` sorts by priority and returns `entries[0]`. That is a correct answer for a
lookup table and the wrong one for a decision: a tie is resolved by **registration order**, which is a
property of the process rather than of the deployment. Two hosts that discovered the same two
implementations in a different order serve different ones, each reports success, and nothing in either
log says the deployment is split. It is the same shape as the three-member budget that granted 180
against a ceiling of 60: no component is lying, the lie is in the aggregate.

There was a second half. A package that ships code and says nothing about what a host is loading gets
its contract defaulted by that host, and a default is indistinguishable from a declaration until two
versions disagree. This iteration gives both halves an owner and a gate.

**The decision.** `packages/node/src/contract/adjudicator.ts` is now the only code in the repository
that compares contract identity. It answers with six ordered keys — `contractEpoch` first, as a
refusal rather than a tie-break, then `effectivePriority`, `configEpoch`, `globalEpoch`, and `implId`
only when the caller opted in — and it answers a remaining tie with `E_TIE_BROKEN` and
`selected: null`. Three refusals are distinguished because an operator acts on them differently:
`E_NO_IMPLEMENTATION` (nothing registered), `E_TIE_BROKEN` (two equals), and `E_CONTRACT_MISMATCH`
(a candidate the host cannot reason about). A single candidate is reported as `only-candidate`, not as
a winner on priority, because it never outranked anything.

`decisionIdFor` derives the id from an explicit fingerprint, field by field, never by spreading the
caller's object. Replay is therefore a property of the signature: a caller passing `at: new Date()`
has no field to put it in, which is a stronger guarantee than a test that checks two ids differ.
Candidates are sorted by id before hashing, so two hosts that discovered them in a different order
compute the same id — the id is what a cross-process comparison is made of.

**The declaration.** Every publishable package now carries `novadb.contract` in its own manifest:
node, cluster and federation, each with a semver contract version, a compatibility level from a
closed set, a scope (`process` for the single-node host, `shared` for the two middlewares) and an
owner that must be the declaring package. `db-extension` declares `novadb.typeOnly`, because it ships
declarations and no behaviour; rule 12 refuses a type-only package that claims a contract it does not
implement.

**The gates.** Rule 12 checks the manifests; rule 13 refuses a `contractVersion` or `contractEpoch`
comparison anywhere outside the adjudicator, in `packages/*/src` and in `scripts/`. The scanner lives
in `scripts/lib/contract-owner.mjs` so the rule does not have to exempt its own file, and its blind
spots — an alias, a comparison split across lines, a generic helper — are written down there rather
than implied. 13 new self-tests cover both rules: a missing contract, a non-semver version, a
compatibility level outside the set, an owner that is somebody else's package, a type-only package
claiming behaviour, a comparison in a source file, the reversed operand order, a `switch`, the
adjudicator's exemption, a negative case in a test, and a comparison in a script.

**The proof across processes.** `S15`–`S20` run three hosts, each a real `node` process with its own
candidate set and its own configured epoch, over TLS 1.3 with required client certificates. Three
processes reach one decision id; a host proves agreement by recomputing, and records what it compared;
a tie is refused identically by all three; a host configured to break ties by id diverges from the
hosts that refuse, and the divergence is reported with **both selections** rather than resolved by
whichever answer arrived last; a candidate at another epoch refuses the set; and two hosts at
different epochs are told which epochs. `F1`–`F4` do the same across two datacenters, including the
rolling-upgrade shape — one side a step behind, named, then converged once it restarts at the current
epoch. All ten cases carry `E` on the legend, for separate OS processes over mutual TLS.

The adjudicator joined the node mutation target the same iteration, thresholds unchanged
(92/88/86): **148 mutants, 140 killed, 8 survived — 94.59 %**, which is above the file's own 92 high
water mark and well above the target's break of 86. The eight survivors are recorded here rather than
tuned away: five are in the comparator's operand-order branches (a sort that keeps the first
arrangement it was given still passes the two-element case) and three are string literals in messages
no test asserts.

**Three things were wrong before the code was, and each was found by running it.**

1. **Rule 12 demanded a contract from fixtures.** The first version required every non-private package
   to declare one, which failed thirteen rule-10 fixtures in `check-gates.test.mjs`. The fix was not an
   exemption list: publishability is `version`, because npm refuses to publish a manifest without one,
   so a package with no version cannot reach a host through the registry and asking it to describe
   behaviour is asking a fixture to lie.
2. **Rule 13 read the gate's own self-tests.** `scripts/*.test.mjs` write the comparison the rule
   refuses, exactly as a unit test writes a negative case, and five failures were the fixture strings.
   Tests are now excluded for the same reason `__tests__` is — a negative case has to be allowed to
   write the defect.
3. **The documented example did not compile.** `contractId: 'db-node.host@2.0.0'` is a string, and a
   `ContractId` is branded. `check:doc-examples` reported `TS2322` on the first run; the example now
   casts and imports the type, which also shows a reader that the brand exists and why.

**What this iteration deliberately does not do.** The adjudicator is not yet wired into
`ProviderRegistry.get()`, the load path does not yet refuse a mismatched contract before evaluation
(`C1'`), and the control plane does not yet expose contracts, implementations, decisions or warnings
(`C-37`–`C-42`). Those are the next three steps and they are ordered by blast radius: wiring the
registry changes behaviour for every existing caller, so it needs the adjudicator proven first, which
is what this iteration bought. The roadmap carries the order and the estimates.

### IT-250 — the contract was declared, and nothing read it

IT-249 gave the contract an owner and a gate: every publishable package declares what it implements, and
`check-gates` refuses a package that ships code and says nothing. Neither of those runs when a module is
loaded. An extension built against `db-node.host@1.x` loaded into a host serving `2.0.0`, registered its
providers, activated, and answered requests through an interface the host had already stopped calling —
and the manifest that said so was on disk the whole time. It is `IT-246` one layer down: there, the boot
path reported "declare none" about a package that had declared four exports because it read an argument
instead of the file.

**The refusal.** `loadExtension` now reads `novadb.contract` from the extension's own manifest — the same
bytes `readCopyDeclarations` reads, at the same root `findCoreImport` computes — and compares it with the
contract the host states on its `ExtensionContext`. A mismatch is `E_EXTENSION_CONTRACT_MISMATCH`, thrown
**between** the import guard and `importModule`, so the module is never evaluated: nothing it does at
module scope happens, no provider is registered, and there is nothing to un-register. Every refusal case
asserts `evaluated.length === 0`, because "we refused it" is worth nothing if the object already exists.

**Three rules, each chosen rather than inherited.**

1. **The host's level decides how far it bends.** `exact` accepts the version it offers; `backward`
   accepts a declaration at or below it (the host is newer and keeps older extensions working);
   `forward` accepts one at or above it; `none` says the contract id is the whole agreement. The
   extension's own `compatibilityLevel` is a statement about itself, not an instruction to the host.
2. **Declaring nothing is refused**, which is `FAIL_CLOSED.onMissingManifest: REJECTED` applied where it
   can still prevent something. A host mid-migration writes `allowUndeclared: true` in its own offer —
   one sentence, in the place an operator would look, instead of a default that treats an unreadable
   contract as a compatible one.
3. **A host that states no contract checks nothing.** It has not said what it implements, so there is
   nothing for a declaration to disagree with. That is the only honest reading, and it is what lets the
   field roll out without a flag day: the check exists from the moment a host states its contract, and
   every existing host keeps working until it does.

**The id was carrying a second version, and writing the check is what found it.** The first refusal
printed `db-node.host@2.0.0@2.0.0`, which is the defect in one string: `contractId` held
`db-node.host@2.0.0` while `contractVersion` held `2.0.0`, so the version was in two places and the
`backward`/`forward` levels could never apply — every version difference arrived as "two names are two
contracts". The id is now a name (`db-node.host`), and rule 12 refuses an id containing `@` or
whitespace, because a name with a version in it is a second source of truth for the field that decides
compatibility.

**The ordering.** `compatibilityOf` is the comparator, and it is in the adjudicator because rule 13
already refuses a contract-version comparison anywhere else — a second comparison is a second tie-break.
Semver precedence is decided there too: build metadata is ignored, a prerelease sorts below its release,
numeric identifiers compare numerically and rank below alphanumeric ones, and an identifier that merely
starts or ends with a digit is not a number. A version that is not semver is a refusal rather than an
ordering, and the message names **which side** failed — a host whose own manifest was edited after the
gate ran is a different incident from an extension that shipped `1.x`, and blaming the extension would
send the operator to the wrong repository.

**Numbers.** 56 cases in `IT250`, 22 of them driving `loadExtension` with a filesystem port and 34 the
comparator table by table. `node`: 4 162 cases in 249 files, 99.75/98.97/99.91/99.75. The two files this
iteration touched: `adjudicator.ts` 100/100/100/100, `ExtensionContext.ts`
100/100/100/98.05 — the three branches it does not reach are the walk's diamond-import skip, an
unreadable relative import, and the store symbol's undocumented `.description`, all of them older than
this iteration. The adjudicator's mutation score is **97.13 %** (314 mutants, 304 killed, 1 timeout, 9
survived), up from 94.59 % over the smaller function set; the nine survivors are the id comparator's
arrangement-only mutants and two equivalents in the semver comparator, recorded rather than tuned away.
Rule 12's self-tests grew to 92 with the id constraint.

**What this iteration deliberately does not do.** `ProviderRegistry.get()` still returns `entries[0]`
(`C2'b`), the control plane still cannot answer which contracts exist or what the last decision said
(`C3'`), and the load-path refusal has no cross-process case: its claim is in-process by construction —
the refusal happens before evaluation, in one module graph — while the claim that needs two processes is
that three hosts agree on a decision, which `S15`–`S20` and `F1`–`F4` already measure over mutual TLS.
Adding a second process to a check that runs before the first one's side effects would test the harness,
not the refusal.

### IT-251 — the registry asked nobody, and the control plane could not answer

`IT-249` built the adjudicator and `IT-250` made the load path read a declaration. Neither changed the
answer to the question every caller actually asks — `ProviderRegistry.get()` — which still sorted by
priority and returned `entries[0]`. With one implementation that is right; with two at different
priorities it is right; with two at the **same** priority it answers "which was registered first in this
process", and a process is not a deployment.

**The wiring.** `get()` now builds the candidate set, hands it to `adjudicate`, and acts on the decision:
one registration answers `only-candidate` without being ranked, a ranked pair selects the higher, a tie
throws `ProviderTieError` (`E_TIE_BROKEN`) carrying the decision, a foreign epoch throws
`ProviderContractMismatchError` (`E_CONTRACT_MISMATCH`) with the candidates kept as evidence, and an
unregistered token still throws `ProviderNotFoundError`. `decisionFor()` answers the same decision without
throwing, because a caller that catches an exception learns that something went wrong while a caller that
reads a decision learns what.

**A name is not a reason unless the deployment says so.** `allowTieBreakById` on the host's contract
restores a deterministic answer, and the decision then reports `reason: 'implId'` — a documented rule
rather than an accident. That is the whole point of the opt-out: a deployment that wants first-registered-
wins can have it, in a place a reader can find, and the trace says which rule produced the winner.

**A shared id only refuses when the id was needed.** The first version of the wiring refused any candidate
set with a duplicate `implId`, which broke the common case: two registrations of one token, never named,
ranked by priority. An id that is not needed to decide is a reporting weakness, not an ambiguity, so the
refusal is now `E_DUPLICATE_IMPL_ID` only when the tied group at the top shares an id — or when the opt-out
would have broken the tie by a name two rows answer to. `get()` follows the selected _candidate object_
back to its registration rather than searching by id, because searching by id is exactly what returns the
wrong row in that case.

**The control plane can answer.** `C-37`–`C-42` are contracts, extensions, implementations, decisions, usage
and warnings, and they are answered by `contractsPort`, which reads the `ContractCatalog`, the registry's
`implementations()`/`usage()` and the `DecisionTrace`. Nothing is copied and nothing is recomputed: the
page reports the priority the host actually gave, the decisions this process actually made, and the
refusals it actually recorded — a refused token becomes a warning carrying its last reason and a pointer to
`/control/decisions`. `C-37` answers a named contract that no row describes with `404` rather than an empty
page, because "never declared" and "declared and empty" send an operator to two different places.

**The catalog holds disagreement rather than throwing at it.** A second declaration of one id at another
version returns `'conflict'` and records an `E_CONTRACT_DECLARATION_CONFLICT` warning naming both, with
the first declaration keeping its place — throwing would hide the second, and the second is the finding.
An implementation whose contract nobody declared is a row with null declaration fields, not a dropped row.
Neither table carries a clock: entries are numbered by the catalog, because two hosts describing one
deployment must produce the same bytes.

**Proof across processes.** `S21` runs two hosts over TLS 1.3 with client certificates, both building a
real `ProviderRegistry` from the same two candidates in **opposite registration orders**: both refuse with
`E_TIE_BROKEN` and the same decision id. `S22` enables the opt-out on both and they select the same
implementation. `S23` ranks a pair and reverses the registration order; `S23b` has the second host agree by
recomputation. The registry is built inside each child from that child's own fixture order, so a regression
to "first one wins" would show up as two ids.

**Numbers.** `IT251` 41 cases, `IT252` 23, `IT253` 18, and `IT249` grew one case when the duplicate-id
refusal split the tie into two reasons. `node`: 4 244 cases in 252 files, 99.71/98.81/99.92/99.71;
`adjudicator.ts` 100/100/100/100, `trace.ts` 100/100/100/100, `catalog.ts` 100/100/100/95.34,
`provider.ts` 99.56/97.43/100/99.56, `adapters.ts` 99.59/96.39/100/99.59. The control surface is
forty-two endpoints; `e2e/harness/contract.ts` is 100/100/100/100 over the two contract suites.

### IT-252 — the last twenty-one verdicts, and the contract nobody stated at boot

`adjudicator.ts` came out of `IT-251` at 94.39 %: 352 killed, 1 timeout, **21 survivors and no
`NoCoverage`**. That is the shape a module reaches when its tests were written against its behaviour
rather than against its decisions: every branch runs, and a fifth of the ways to get it subtly wrong go
unnoticed. The twenty-one were not one defect. They were five, and each needed a different answer.

**Two conditions no test could distinguish.** `if (reason === 'E_TIE_BROKEN' && duplicated.length > 0)`
and `if (reason === 'implId' && duplicated.includes(winner.implId))` each drew a survivor, and the reason
is structural: `duplicated` is computed over the **tied** group, so a non-empty list _is_ the tie. The
conjunction read as two independent conditions when there is only ever one, and the second guard asked
whether the id decided when a numeric key leaves the tied group with one row. The tail is now the tie
branch with the duplicate as its reason, and one guard that can only be reached under `implId`. Both
survivors disappeared with the conditions that produced them — the honest repair for a mutant that is
unreachable _is to stop writing the unreachable thing_, and the behavioural tests that used to exercise
the conjunction (`IT249`) went from 47 cases to 60 without any of them changing shape.

**A guard that made every boundary mutant equivalent.** `compareIdentifier` returned `0` for two equal
identifiers and then fell through to `left < right ? -1 : 1`. Equality was gone by then, so `<=` on the
fallback could never be observed. The guard is removed and the fallback is three-way, which makes the
equality cases distinguishable — and the distinguishing input is one the table did not have: two
prereleases whose identifier lists share a prefix and differ in length (`2.0.0-alpha.1` against
`2.0.0-alpha`, in **both** directions). A comparator that answered `-1` for equality accepts an extension
built against a _newer_ prerelease, which is the one direction `backward` exists to refuse.

**An engine fact that a sort cannot test.** Five survivors were the body of the id comparator. They survived
because `Array.prototype.sort` never asks whether a later element is _greater_: V8's binary insertion keeps
the new element where it is when the comparator answers `0`, so `return left > right ? 1 : 0` is
observationally `return 0` through every arrangement these suites contain. That was measured rather than
argued — a descending 20-element list and all 24 permutations of four ids sort correctly under a comparator
that only ever answers `-1` or `0`. The answer is not to bless the mutants: the three-way contract is what
a consumer that compares two ids directly depends on, so the comparator is now published
(`compareImplIds`) and asserted as a table — `-1`, `0`, `1`, and antisymmetry over five pairs including the
equal one. `Math.sign(a) + Math.sign(b) === 0` rather than a negation, because `-0` is not `0` to
`Object.is` and the equal pair is in the table on purpose.

**Seven survivors in one predicate.** `tiedAtTop` is three `===` joined by `&&`, and each key needed an
arrangement where a row that lost on that key — and shares the winner's **name** — must not be read as part
of the tie. Three cases: a row one priority below, one `configEpoch` below, one `globalEpoch` below. With
the key's check dropped, the row joins the tied group, its id duplicates the winner's, and the refusal
becomes `E_DUPLICATE_IMPL_ID` where the answer is `E_TIE_BROKEN`. The same three cases kill the
`MethodExpression` mutant that returns the whole set as the tied group.

**Three survivors in one comparator.** `compareCandidates` ranks priority, then `configEpoch`, then
`globalEpoch`, and a mutant that stops ranking by any of them survived because the suites named their
winners `zulu` and their losers `alpha` — so the id tie-break selected the name the test expected. Three
cases invert that: the higher number always carries the id that sorts **last**.

**The boot path never said what it served.** `startExtensionHost` built its context with no offer, so
`loadExtension` checked nothing and every registration an `activate` made was stamped `0.0.0`/epoch 0 — a
row the adjudicator would later refuse as foreign. The option is one object, `ExtensionHostContract`: the
offer plus the epoch, the ceiling and `allowUndeclared`. Two consumers, one object, because a host that
told the loader `db-node.host@2.0.0` and the registry another epoch would admit an extension and then
refuse the set it registered. The order is the content: the registry is bound **before** the first
extension is evaluated, the loader reads each manifest before `importModule`, and a registry that already
serves another contract refuses the boot instead of deciding on two.

**Proof on a real install.** `S12` adds `@acme/ext-alien` to the split app — a real `npm install` of a real
tarball whose manifest declares `acme.sidecar` — and the host in that suite now states its contract. The
extension is refused with `E_EXTENSION_CONTRACT_MISMATCH` naming both ids, and the refusal happens before
`importModule`, so the module never runs in the process that serves the other extensions. Every other
fixture declares `db-node.host@1.0.0` and loads, which is the migration this iteration owed the harness. The
cluster and federation members state the same contract through `startExtensionHost`, so the multi-process
boot paths are measured with it too.

**Numbers.** `adjudicator.ts` is **100.00 %** — 365 killed, 1 timeout, 0 survived, 0 `NoCoverage`, 380
mutants. The timeout is the loop increment reversed (`index -= 1`), which hangs rather than answers: it is
detected, and the only cost is the runner's budget. `IT249` 60 cases, `IT250` 59, `IT236` 20, and
`node`: 4 268 cases in 252 files, 99.71/98.81/99.92/99.71; `adjudicator.ts` 100/100/100/100 and
`host.ts` 100/100/100/100.

### IT-253 — six files judged, and the gate nobody had invoked

`IT-252` closed the adjudicator and left a note: the rest of the contract surface — `provider.ts`,
`catalog.ts`, `trace.ts`, `host.ts`, `ExtensionContext.ts`, `copy-evidence.ts` — was next. The note was
honest about why it had not happened: those six files are where a decision becomes a _resolution_, and the
suites behind them were written to prove the resolution works, not to argue with it. Put them in the
target and the number says what that is worth: **85.54 %** — 1 169 mutants, 975 killed, 25 timeouts, 165
survived, 4 `NoCoverage`. Four of those files had never been measured at all.

**What the survivors were.** Not one defect ten times. Four families, and each needed a different answer.

_Strings that nobody read back._ Forty of the 165 were the text of a refusal — `E_TIE_BROKEN`, its two ways
out and the sentence explaining why registration order is not one; `E_DUPLICATE_IMPL_ID` with the shared id
in brackets; `E_CONTRACT_MISMATCH` naming both contracts; the epoch sentence in `get()`. A test asserted the
_class_, which is the part a caller branches on, and none asserted the sentence, which is the part the
operator acts on. They are asserted now, whole, with `toBe` where the sentence is the contract and
`toContain` where it is one clause of a longer one — `IT256` alone reads nine of them.

_Conditions whose replacement is the same condition._ Five in `host.ts` were `x === undefined ? {} : { x }`:
the mutant takes the else branch, which yields `{ x: undefined }`, and the constructor it feeds uses `??`.
The answer is not a test — no test can distinguish those two objects — it is to stop writing a branch whose
only effect is to omit a property. The options are passed through. The same reading applies to
`if (winner === undefined)` in `get()`: documented as unreachable, reported as `NoCoverage`, removed by
asking one question instead of two (`refusalFor`).

_Bounds nobody pushed against._ The copy walk's depth bound was `i < 32`, and a mutant that reads `<=`, or
that decrements the counter, still reached the same answer on every tree the suites had — because the walk
also stops at the filesystem root. The case that separates them is a manifest sitting _exactly_ one level
past the bound with no manifest above it: `IT255` builds thirty-two directories and asserts the walk answers
nothing. `ExtensionContext`'s root walk and graph depth got the same treatment, as did the manifest shapes
a package can be wrong in.

_A scanner with thirteen rules and one test._ `scanModuleSpecifiers` skips comments, reads a string only
after `from`/`import`/`(`, treats a template literal as static only when it does not interpolate, and
records which token came before which. Twenty-two of the 165 survivors were its branches, all reachable,
none observed: a specifier spelled inside a block comment, an interpolating template, a `require (` with a
space. `IT257` is that table — thirteen sources and what each must return — and it is the case where a
mutation report is worth more than a coverage number, because every one of those sources was _executed_ by
the old suite's happy path.

**What is left, and why.** `provider.ts` 92.42 % (30 survivors), `ExtensionContext.ts` 90.53 % (38), and
three in `copy-evidence.ts`. They are equivalent under the current code, and each is named rather than
blessed: `prev`'s initial value is only compared against `from`/`import`; a `novadb` block that is not an
object reads the same field either way; the per-copy read cache avoids a second read that produces the same
row; `parent === current` only shortens a walk the depth bound already terminates; an empty entries array is
never stored, so `length > 0` and `length >= 0` agree. The 21 timeouts are the scanner's and the walk's loop
increments reversed — detected, not read, and recorded in `mutation/timeouts.json` by
`check:mutation-timeouts` rather than absorbed into a percentage.

**The gate nobody had invoked.** `check-package` proves every declared entry point exists and imports. It
cannot see the two failures that appear on the consumer's side of `npm install`: types that resolve in
`bundler` and fail in `node16-cjs` (an ESM-only package with no `require` condition — all four of these
packages), and a manifest whose `files`/`exports` disagree with what it ships. `attw` and `publint` answer
both, both were green when run by hand, and neither was in any workflow: a tool nothing invokes reports
nothing. `check:artifact-types` runs them in the one job with a `dist/`, derives the package set from the
tree instead of listing it — which is how `@agentix-e/db-extension` turned up, a published package no gate
in this repository had ever named — and its own suite builds throwaway trees so a failure with no readable
report is a failure rather than a pass.

**Numbers.** Six files, 1 169 mutants, **85.54 % → 93.60 %** (1 044 killed, 24 timeouts, 71 survived, 2
`NoCoverage`). `catalog.ts`, `trace.ts` and `host.ts` are **100.00 %**; `copy-evidence.ts` 97.74 %;
`provider.ts` 92.42 %; `ExtensionContext.ts` 90.53 %. Three new suites — `IT254` (9 cases), `IT255` (10),
`IT256` (29), `IT257` (29) — and `IT236` grew by five. `check:artifact-types` and its nine cases run in the
e2e-cluster job, because that is where `dist/` exists.

## The change stream had a simulator at one end and nothing at the other

Every claim this package makes about CDC — ordered delivery, a resumable
checkpoint, exactly-once _delivery_ on top of at-least-once transport — started
at `CDCEngine.appendChange()`, a method whose own comment said "test-only: in
production this would be triggered by WAL decoding". Four defects were behind
that sentence, and the first three were found by wiring the path to a real log
and watching what came out.

**The outbox was not a queue.** `fetchOldestPending` documented itself as
"FIFO" and its pending index was keyed `pending:entry:<seq>`. LMDB iterates keys
lexicographically, so a backlog of ten or more came back as 1, 10, 11, …, 19, 2,
20 — and the receiving datacenter applied `0/0000000A` before `0/00000002`. The
key is now zero-padded to sixteen digits, `pending:<seq>`, so key order and
sequence order are the same order; `AC 99.1`–`99.5` measure it, including the
specific pair a string sort gets wrong.

**The dedup key was a local counter.** `outbox.add({ id: msgId })` was discarded —
the store assigns `entry:<sequence>` and overwrites `id` — so the transport
shipped `entry:7` and the receiver deduplicated on a per-outbox sequence. Two
datacenters whose outboxes both started at `entry:1` deduplicated _each other_,
dropping one region's first change; a change replayed after a restart got a new
sequence and was applied twice. The message id travels as `msgId` now, which the
store already indexed for exactly this purpose, and `AC 98.7` runs two senders
into one receiver to prove the collision is gone.

**The checkpoint advanced to the word "entry".** The pump derived the position
with `entry.id.split(':')[0]`, which is `"entry"` for every entry. `markDelivered`
kept the outbox honest, so nothing looked wrong — but the resume point a restart
depends on was a constant string that compared equal to itself for ever. The
position comes from the event's own `lsn` now, and `AC-C18` kills a relay
mid-stream, verifies the checkpoint names the writer's last LSN, restarts it and
checks that all fifty changes are applied exactly once.

**Four hundred lines of the pipeline could not be reached at all.**
`this.cdc = new CDCEngine(...)` was hardcoded, so `ExactlyOnceCDCPipeline` — the
one class whose job is to carry a real change stream — could only ever be fed by
the simulator. It takes an `engine` now; `appendChange()` refuses by name when
the engine is a read end, and `AC 98.1` drives the whole path from a file another
process wrote.

The read end itself is `IChangeLogReader` (two methods), with `FileChangeLog` as
a reference implementation — a JSON-lines log whose appends resolve only after
`fsync`, whose writer truncates a torn tail and refuses to reuse a position, and
whose reader refuses a shrunken file, a non-JSON line and an LSN that does not
advance, each by name with a byte offset. `WalTailCDCEngine` polls it, moves one
cursor, filters by watch set and stamps an HLC anchored to the writer's commit
time; `AC 93.1`–`93.21` and `94.1`–`94.11` are the cases. The write end is
`HttpCDCSink`, which is the first sink in this package whose delivery crosses a
socket: `AC 95.1`–`95.15` cover batching, status handling, timeouts, keep-alive,
mid-response disconnects and the two counter defects the tests found — a 50 kB
error page produced an _empty_ excerpt, and a timeout was not counted as a
refusal at all.

What makes the path measurable end to end is that the counters now have an
identity and an exposition: `accepted = delivered + failed + dropped + Σ pending`
for the pump (the queue is the ledger — the head stays in it until its outcome is
known, so there is no in-flight bucket to double-count), and
`produced = pending + sent + deadLettered` over the outbox for the pipeline.
`pumpConservation` and `pipelineConservation` state them, `renderPumpMetrics` and
`renderPipelineMetrics` publish them, and a projection that throws is now counted
as `projectionFailed` rather than as a delivery failure — the old counting broke
the identity by exactly the number of projection errors.

The measurement is a run of three processes: `change-writer.mjs` fsyncs records
into a log, `cdc-relay.mjs` tails it and ships each change over TLS 1.3 with
mutual certificate verification _and_ delivers the same change to
`cdc-sink-server.mjs` over HTTP, and the receiving relay deduplicates and appends
what it accepted to a file. `AC-C15`–`C19` assert on those files, not on
counters: fifty changes, each once, in order; a `503` retried rather than
dropped; the ledger balanced in the process that ran; the exposition parsing as
Prometheus text and agreeing with the same process's counters.

## The coverage gate read a file the package average had been hiding

`ExactlyOnceCDCPipeline.ts` came out of iteration 59 at 88.97 % branches — the
package reported 97.97 % and passed, the per-file row did not — and every one of
the fifteen uncovered arms was a decision this file makes twice:

- `err instanceof Error ? err.message : String(err)` appeared at four call sites.
  Three of them could only ever see an `Error`, because the only throw they could
  observe was `JSON.parse`'s `SyntaxError`, so the `String(err)` arm was
  unreachable in three places and untested in the fourth. It is `describeError()`
  now, and the transport port is what proves the arm: a transport that rejects
  with a string is a configuration this package accepts.
- `entry.msgId ?? entry.id` appeared at three call sites and once inside `lsnOf`.
  The fallback is reachable only through the outbox — an entry stored by a
  producer that set no message id — so three of the four copies were untested.
  It is `messageIdOf()` now, and `AC 99.6` pumps an entry a real `OutboxStore`
  stored without one.
- The checkpoint was validated twice: `loadCheckpoint()` refused a file that is
  not JSON with a message naming the consequence, `readCheckpoint()` let
  `JSON.parse`'s own `SyntaxError` out and was the only one that sanitised a
  checkpoint whose `updatedAt`/`version` are not numbers. Two copies of "may I
  start?" is two answers, so both doors walk through `parseCheckpoint()` now, and
  the public one — the one a deployment calls before it builds an engine — is
  where the four refusals are asserted (`AC 99.1`–`99.3`).

Writing them found one more defect, of the kind the arms were hiding: `stop()`
flushed the working checkpoint unconditionally, and a pipeline whose `start()`
was refused on an unreadable checkpoint never loaded one — so cleaning up after
the refusal wrote `{ "lastConfirmedLSN": {} }` over the file that caused it. That
is the replay-from-the-beginning decision the class refuses to make at start,
taken through the back door by the caller who caught the refusal. `stop()` now
flushes only what `loadCheckpoint()` actually read (`AC 99.4`), and the case
asserts the directory is still a directory afterwards.

## The operations layer had no process that could die

`cluster` and `federation` have been measured by processes since Phase 3: a node
that is killed is really gone, and every byte between peers crosses a mutual-TLS
socket. The node modules were measured in-process only. `FileAuditStore`'s
`dataDir` pinning had one child-process case (`AC 92`), but nothing wrote a trail
in one process, died without warning, and asked a _second_ process what it could
still read — which is the only question a durability recipe answers, because
`close()` runs the code a crash skips.

`AC-O1`–`O3` ask it. `audit-writer.mjs` appends entries and acknowledges each one
only after the store synced it; the suite takes twenty acknowledgements, sends
`SIGKILL`, and `audit-reader.mjs` — a process that never saw the writer — reports
every acknowledged id exactly once and in order. `AC-O2` runs the same shape with
4 KiB segments and 1 KiB entries so rotation and its compression happen under
load, waits for the archive to exist, then kills the writer and asserts the
archived segment is still readable from the other process. `AC-O3` plants the
artefact a kill during compression leaves behind — a five-byte `.ndjson.gz.part`
— and asserts the next process to open the directory sweeps it without losing a
segment.

Three cases, and the honest limit is stated rather than implied: what a kill can
show is that acknowledged entries are _readable_ afterwards, not that they
reached the medium; the `fsync` order that decides the second question is
`DurableFileSystem`'s, and `P2-19`/`DW.1` are where that is observed.

The same exercise made a larger gap unavoidable, and it is registered as `P3-52`
rather than fixed here: `InMemoryBackupManager.createBackup()` never touches the
`IStorageBackend` it is constructed with. It sets `sizeBytes: 1024` and
`state: 'completed'` after a five-millisecond sleep, `restoreFromSnapshot()`
answers `{ success: true }` without downloading anything, and `pitr()` answers
success for a recovery point it invented. A real-process restore probe over that
manager would be a test of a simulator.

## A budget measured on a clock the test could not spend

CI run `44999465716` came back red in three jobs, and none of the three was the
code the run was about. That is the shape worth writing down: a suite that fails
where nothing changed is a suite whose failures have to be read one at a time,
because two of them were the tests and one was the harness.

**`BM.26` measured the wrong step.** The case is about an upload that outlives
its budget: capture is immediate, the bucket sleeps 40 ms, the budget is 1 ms.
`createBackup` checked the deadline twice — once after the capture, once after the
upload — against `Date.now()`. On a loaded runner the capture of one small file
took longer than a millisecond, so the _capture_ branch fired and the case failed
with `the capture took longer than 1 ms` while asserting on the upload. The budget
now comes from `this.clock()`, the same clock the manager stamps `createdAt` with,
and `BM.10`/`BM.26` move that clock from inside the step under test. A budget is a
comparison; a comparison a test cannot move is a measurement of the machine.

**A removal that raced a compressor.** `FileAuditStore.degradation` deletes the
audit directory between scheduling a compression and calling `close()`, to assert
that a compressor whose source vanished cannot reject. The compressor's
`open(…, 'wx')` runs on a libuv thread, so it can recreate a file between the
`rmSync`'s `unlink` and its `rmdir` — `ENOTEMPTY`, an error about the removal
standing in for the case about the compressor. The removal now retries
(`maxRetries`), and the assertion is unchanged: what the case is about is a
directory that is gone.

**A port the kernel was still handing out.** The cross-cluster job failed with
`EADDRINUSE: 127.0.0.1:38473` — 38473 is inside Linux's ephemeral range
(32768–60999). The harness asked the kernel for port 0, read the number, closed
the socket, and handed that number to a child that binds _later_; between the two
any outbound connection on the runner may take it. `cluster` solved this for
itself with a per-run lease (`AC 52.1`–`52.6`); the e2e harness now draws from its
own window instead of the ephemeral pool: `PORT_BASE = 20000`, one 2000-port
window per vitest worker, eight ports reserved per allocation, each probed before
it is handed over. Two workers cannot overlap by construction, and no port the
kernel hands out on its own is in the range. The window is arithmetic rather than
an acceptance criterion, so what the harness contract asserts is the arithmetic
(six allocations, six distinct ports, all below 32768) and the probe it rests on
(a port another socket holds is `busy`, and `free` once it is released).

**The one that is still unexplained.** The `Coverage (e2e harness)` job failed
`AC-C15` on ordering — the peer applied `0/00000004` before `0/00000003`. The
same suite passed on the next push and in three local runs, and the pump is
sequential: it awaits each `send`, refuses at the head, and `pendingKey` is
zero-padded precisely so the queue cannot be reordered. So the claim was split
into the two it always was — the writer now reports every position it appends,
the case asserts the log's order first and the reader's agreement with it second.
A failure now says which side moved. Until one recurs, the mechanism is
registered as `P3-68` rather than declared absent.

## A delivery nobody confirmed

`docs/api-reference.md` carried two limits under `ExactlyOnceCDCPipeline`,
written down because a deployment plans around them rather than discovering them:
an accepted frame is not an applied frame, and a refused send costs one retry out
of three. Both were this iteration's work, and both were the same kind of defect —
a number that meant something other than what its name said.

**`send()` answers a question about this process.** It resolves `true` when the
bytes reached a socket. A TCP write into a connection whose peer has gone is
accepted by the local kernel, so the sender learned "enqueued" while the receiver
learned nothing. An acceptance run measured it precisely: twenty changes reported
delivered, thirteen applied, `refusals: 0`, `deadLetterCount: 0`. The outbox was
perfectly consistent about a delivery that had not happened, which is worse than
inconsistent — there was nothing to see.

The instrument that can close that gap is the peer, because the peer is the party
the claim was about. `ExactlyOnceCDCPipeline` now sends a `cdc_ack` frame back and
waits for it, matched by message id:

| The peer's answer                      | What the pump does                                     |
| -------------------------------------- | ------------------------------------------------------ |
| applied                                | `markDelivered`, advance the checkpoint                |
| refused — `{ok:false, error}`          | `markFailed` at once, the peer's reason in `lastError` |
| silent past `ackTimeoutMs`             | `markFailed`; the entry stays pending                  |
| nothing — the pipeline stopped waiting | nothing; the entry keeps its place, no attempt charged |

Three decisions were not obvious and are worth stating:

1. **`processInbound()` does not ack.** An ack means _applied_, and applying is the
   caller's next line. A pipeline that confirmed inside `processInbound` would turn
   a crash between the callback and the caller's write into a silent lost change —
   the same defect, one layer up, where it is harder to see. The caller calls
   `acknowledge()` after its own durable write, and answers duplicates too, because
   a duplicate was applied the first time and the sender has to be allowed to stop.
2. **The wait is registered before the send.** An in-process transport delivers the
   answer inside the same tick, so a registration after `await send()` misses it —
   and a missed ack is a timeout, a failed attempt and a re-send of a change the
   peer had already applied.
3. **A cycle ends at the first entry the peer did not confirm.** The entries behind
   it were sent and probably applied, and marking them delivered would let the
   checkpoint move past an entry still owed. They stay pending; the retry is
   deduplicated and answered again. A duplicate is recoverable, a gap is not.

**Three attempts is sixty milliseconds.** `OutboxStore` dead-lettered an entry after
`maxRetries` failures, default 3, and the pump retries the head of the queue once per
cycle — 20 ms by default. A peer that was restarting came back to a dead-letter
queue, and an acceptance run lost nine changes to a one-second outage. A count
cannot know how much time it represents, so the budget is a window now, measured
from the _first_ failure (an entry that waited a minute behind a busy peer has not
spent that minute failing), with exponential backoff inside it (50 ms doubling to a
2 s ceiling) because a hot loop is not a retry policy either. `maxRetries` survives
as an optional hard cap and loses its default.

**The instrument was checked against the defect.** `e2e` `AC-C23` holds the receiving
relay at `applyLimit` — thirteen of twenty frames are dropped **before** the dedup
ring, which is exactly what "accepted here, never arrived there" looks like from the
far end — and asserts that the sender's delivered count equals the receiver's applied
count. With the pump reverted to `acknowledgement: 'none'` the case fails in 660 ms
with `expected 20 to be 13`: the defect's own numbers, named by an assertion rather
than by a timeout. `AC-C24` releases the receiver and checks all twenty are applied
once, in write order, with the sender's count catching up to the receiver's.

**What the change broke, and why that was the change working.** Three `e2e` cases
compared the tail's read position with the checkpoint, and one compared the outbox's
pending count with the applied file, at moments when the two were no longer the same
number: the tail legitimately reads ahead of the confirmed position by the in-flight
window, and the receiver applies before it confirms. Those waits were rewritten to
wait for the confirmation — the assertion that survived is stronger, because
"delivered" and "applied" are now two processes' answers to the same question rather
than one process's answer to itself.

**A refusal has to say which refusal it is.** The acknowledgement work turned an
old ambiguity into a defect: `processInbound()` answered `accepted: false` for both
a duplicate and a payload that will never decode, and a caller that confirms
duplicates — the correct thing to do for a real one — would then tell the sender a
change had landed that never did. The reason is now part of the answer, the ring
is the record of what has been _applied_ (so an undecodable frame is removed from
it, and its retry is judged again rather than suppressed), and the relay answers
the two differently: a duplicate is confirmed, an undecodable frame is refused with
the receiver's reason and keeps being refused until the sender's own budget puts it
in the dead-letter queue. `ACK.21` pins the first half; `ACK.4` already pinned what
the sender does with a refusal.

## A framed stream that reordered its own frames

The acceptance run for iteration 69 failed three `e2e` cases, all in the CDC
suites, all on the same assertion — the receiving datacenter had applied the
changes in the wrong order:

```
FAIL tests/cdc-refusal.test.ts > AC-C20: the system is up and the first batch is applied in order
AssertionError: expected [ 2, 3, 1, 4, 5, 6, 7, 8, 9, 10, …(2) ] to deeply equal [ 1, 2, 3, … ]
```

The three cases in that file were one failure, not three. `AC-C20` assigned the
processes to the suite's shared `state` on its **last** line, after the assertion
that failed, so `AC-C21` read an empty applied file (`expected +0 to be 12`) and
`AC-C22` spawned a relay with no configuration (`CDC_RELAY_CONFIG missing`). The
second file's failure was the same defect wearing a different number: `AC-C24`
applied `1,3,4,5,2,6,…`.

**The first two readings were wrong.** The acknowledgement protocol was a day old
and it was in every one of those code paths, so the ack was the obvious suspect —
but `cdc-ack`'s own case passed in the same run, and the pipeline marks an entry
delivered only when the peer said so. The pump was the second suspect, and it was
already strict: a cycle ends at the first entry the peer did not confirm. The
order in the _applied file_ was wrong, and that file is written by the receiver's
`onMessage` handler, synchronously, with `fsync` — so the receiver had been handed
the frames out of order. The wire did that, not the protocol.

**Two queues were missing, one in each direction.**

`RaftTcpTransport` compresses payloads over 1 024 bytes with zstd, which runs on
libuv's thread pool: `compress()` resolves when a worker is free, not when it was
asked. The frame was written **inside that callback**, so the socket received the
frames in _completion_ order. Twenty small frames submitted after a large one could
reach the peer ahead of it.

The receive side had the same shape for a different reason. `_processData` awaits
a decompression, and the event loop calls it again for the next `data` event while
it is awaiting — a re-entrant handler over a per-peer accumulation buffer. Two
loops read the same buffer, and the run that produced the original report delivered
**91 messages for the 40 that were sent**: frames decoded twice as well as out of
order.

Both are per-peer queues now. On the way out, one link per frame does both halves —
compress, then write — because the write is the part that has to be ordered, and
putting it in a second queue the compressor's callbacks enter in their own order is
the bug again with extra steps. On the way in, a chunk decodes only after the chunk
handed over before it. Peers never wait for each other: this is a queue per peer,
not a lock.

**The instrument is a size, not a coin toss.** The `e2e` suite was green in this
sandbox three times before the fix and three times after it — on an idle machine
the thread pool answers in submission order and the defect does not exist — and
the commit that failed that run passed the next one (`45024073958`), which is what
a defect with a load in its trigger looks like and the reason it cannot be the
acceptance criterion. An
acceptance criterion that needs a loaded runner to fail is not an acceptance
criterion, so `RaftTcpTransport.ordering.test.ts` builds the condition instead of
waiting for it: one 300 KB frame followed by twenty just over the threshold, over
real mTLS between two real transports. The compressor's answer for the first frame
cannot arrive first, so the order that arrives is a fact about the code.

| Configuration           | What arrived                                       |
| ----------------------- | -------------------------------------------------- |
| no queue on either side | `1,2,3,5,4,6,7,3,5,4,…` — reordered and duplicated |
| receive queue only      | `2,3,4,5,6,7,8,1,9,…` — the slow frame last        |
| send queue only         | `1,2,3,4,6,7,5,8,…` — one frame decoded late       |
| both queues             | `1,2,3,…,21` — submission order                    |

**The queue exists only where the defect was.** The first version of the fix put
every frame through the chain, and two existing tests failed: they hand a frame to
`_sendFrame` and then assert the write has happened, which was true and was no
longer. That is the right kind of failure — a change that is observable where it
should not be — so the fast path was restored: a frame the compressor would pass
through untouched (compression off, or a payload under the threshold, which is most
Raft frames) is written synchronously, exactly as before. What is queued is what is
compressed, and what is compressed is the only place the order could be lost.

**Raft was never broken by this, and that is not a defence.** The same run logged
`Unexpected error during RPC` on an `AppendEntries` to node 3 and the cluster test
passed anyway, because Raft is built to survive it: a follower that receives index
five before three rejects it with a hint and the leader retries. The CDC consumer
has no such repair, and "applied once, in write order" was a promise the pipeline
made while standing on a transport that did not keep it. A layer cannot promise an
order it does not own — or, as here, it can, until the day a compression callback
takes longer than the one before it.

## The first implementation of a port is a test of the port

`IMemberSet` has existed for three iterations. Every claim the four cluster
assemblers make — which member leaves, which batch costs quorum, which partition
is emitted — is a claim about a set read through it, and the only implementation
it had ever had was `InMemoryClusterTopology`, written by the same hand as the
executors and tested by the same suite.

Iteration 71 wrote the second one. `e2e/tests/cluster-scaling.test.ts` starts
three real Raft processes over mTLS, wraps them in an `IMemberSet`, and runs
`ClusterScalingExecutor` against what the _processes_ answer.

Two things the port turned out to require that the reference implementation had
never had to express:

- **The members are the committed configuration, not the peer list.** A process
  is started with a list of addresses; the group's configuration is what a
  majority agreed to, and the two disagree from the first membership change
  onwards. The adapter reads the leader's copy, because a follower's can lag by
  one entry and a member set that lags by one entry is the drift the executor was
  written to survive — it should not also be the drift it is fed.
- **A removal is a request whose refusal is a value.** `removeNode` appends a
  configuration entry and throws the typed error the assemblers already branch
  on, carrying the consensus layer's own reason (`no-quorum`, `rejected`) rather
  than a summary of it.

`AC-C25` asks for a scale-down from three voters to one. The executor removes one
follower, keeps the leader, reports `clampedBy: 'quorum-floor'`, and the cluster —
asked afterwards, in its own words — holds two voters. `AC-C26` asks again and
removes nothing: a majority of two is two, so there is no removal this group can
afford, and the note says so instead of leaving an operator to infer it from a
graph. `AC-C27` sets the policy floor above the observed size and checks the
clamp is named `policy-min`: a scale-down does not mend an under-sized group, and
an executor that quietly grew one would be answering a question nobody asked.

**The instrument fails on purpose.** Removing the quorum floor from the executor —
one line, `Math.max(this.minNodes, quorumFloor)` become `this.minNodes` — makes
`AC-C25` fail on `skipped`:

```
AssertionError: expected [ { id: '2', …(1) } ] to deeply equal []
```

That entry is the second removal: with only the policy floor in the way, the
executor tries to take a two-voter group down to one, the consensus layer refuses
because the configuration entry cannot commit, and the executor stops. The test
does not see a wrong number; it sees an attempt that should not have been made,
which is the defect.

**What the adapter does not do, and says so.** `addNode` throws
`ClusterMembershipError('unsupported')`: the port takes an id, the consensus layer
needs an address to dial, and this member set reads its ids from a running group.
A scale-up through it would be a member that exists in the member set and nowhere
in the cluster — the exact state the executor's own notes warn about.

**One semantic worth writing down.** In the scale-down path `targetCount` reports
the member count that _is_, not the target that was asked for, and `AC-C27` pins
it at two while the policy says three. That is not a rounding of the target: the
executor was asked to shrink, it shrank nothing, and the gap between the policy and
the group is the operator's to resolve. An outcome that reported three would be
describing a cluster that does not exist.

## What a mutation score measures when the module is a wire

`RaftTcpTransport.ts` has been the subject of two iterations of narrative in this
document and was never judged by the gate that judges `SqliteStorage.ts` and the
four assemblers. Iteration 71 put it there. The first measurement was **77.68 %**
over 548 mutants — 120 survivors and 9 timeouts — and the number is the useful
part: a module whose every ordering claim the cluster depends on had a hundred and
twenty behaviours no test named.

Five rounds, each one reading the survivors and asking what each of them said:

| Round                                           |       Score | Survivors | What the round added   |
| ----------------------------------------------- | ----------: | --------: | ---------------------- |
| first measurement                               |     77.68 % |       120 | nothing — the baseline |
| mTLS material, TLS parameters, queue cleanup    |     85.06 % |        81 | 14 cases               |
| inbound sockets, buffers, the frame path        |     87.45 % |        68 | 14 cases               |
| bound port, health check, zero-length frames    |     87.64 % |        67 | 6 cases                |
| what `send()` addresses, what `stop()` releases | **89.11 %** |        59 | 10 cases               |

The third round moved the score by 0.19 and was not wasted: it converted two
timeouts into failures, and a timeout is not a verdict — it says the runner
stopped, not that a test objected. The gate requires every one of them to be read
and recorded, which is why `mutation/timeouts.json` grew seven entries that name
the mechanism (`stuck`: this edit does not terminate) rather than a score.

**What the 44 tests actually assert.** Not "coverage". Each one names a contract
that a caller outside this package relies on:

- **The material `start()` refuses to proceed without.** Three fields, and the
  whitespace-only case — which is what a configuration templated from an unset
  variable looks like: present, non-empty and useless.
- **The TLS parameters as a whole.** `minVersion`, `maxVersion`, `ciphers`,
  `ecdhCurve`, `requestCert`, `rejectUnauthorized`, asserted as one object,
  because "TLS 1.3 only" is a security claim and a claim that survives one field
  being dropped is not the claim.
- **The CN prefix as a literal.** `raft.` in the allowed-prefix list must not match
  `raftx7`: an unescaped dot accepts a certificate issued for a name the
  deployment never said it trusted.
- **The per-peer queues' release.** Both maps, on drain and on `stop()`. A map
  entry per peer that is never removed is a leak that only shows under churn, and
  a transport that stops and starts under a membership change would accumulate one
  queue per peer per generation.
- **The two-second fallback in `stop()`.** Asserted with fake timers against a
  listener that never reports closed. Without it a shutdown waits on a callback
  the operating system may never send.
- **The compression threshold's boundary.** A payload of exactly the threshold is
  queued; one byte less is written synchronously. `<` and `<=` differ by exactly
  that frame, and the frame is the one the ordering queue exists for.
- **A batch that is not re-initialised per message**, and a frame that never passed
  through zstd not being sent through the decompressor.

**The 59 survivors are argued, not silenced.** Most are `StringLiteral` edits to
log lines: the message an operator reads is not a behaviour any test can fail on,
and asserting the text of a `console.warn` would be testing the logging library.
The rest are type guards the compiler already enforces (`typeof cert === 'string'`
is always true for a `string | Buffer` field reached from a typed caller), a
`clearInterval(null)` that is harmless by construction, and two `.clear()` calls
whose absence cannot be observed before the next `start()` repopulates the maps.
No `// Stryker disable` was added: a survivor with a reason in prose is a fact
about the code, and a suppressed one is a fact about the gate.

**The CI budget moved with the gate, and the measurement is in the commit.** Local,
this target alone costs twelve minutes; the job that runs all three measured 31
minutes before the addition and 36 after it (`45053900655`). Sixty would still have
passed. The cap went to ninety anyway, and the reason is not the number measured
today: this job grows every time a file enters a target, the runner's speed is not
ours, and a job killed at its cap reports nothing about the mutants it had not
reached — the failure names the clock rather than a survivor.

## A group of one

Every acceptance suite in this repository runs three nodes or more, which is the
right default: a majority is the whole point of Raft, and three is the smallest
number that has one to lose. The cost of that default is that a group of one is
never exercised — and a group of one is not a hypothetical. It is the development
deployment, the edge site, the shard that has not been given replicas yet, and it
is described in `packages/cluster/docs/api-reference.md` in as many words: _"its committed
configuration names one voter, one answer is a majority, and `hasQuorum` is `true`
because it has to be."_

Iteration 72 wrote the first test that starts a one-voter group. It did not elect
a leader. Two independent defects in `@maboke123/raft-core` 0.2.1, neither reachable
with a peer:

| #   | Mechanism                                                                                                                                                                                                                                     | Measurement before the patch                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1   | `becomeCandidateUnlocked` collects the self-vote, sets `votesNeeded`, then waits for `RequestVoteResponse`s. With no peers there are none. The pre-vote path _does_ check the quorum before becoming a candidate; the candidate path does not | `role: Candidate`, term 1 → 11 in four seconds, `commitIndex` 0                                               |
| 2   | The only caller of `tryAdvanceCommitIndex` is the `AppendEntriesResponse` handler. With no followers there are no responses, so nothing ever counts the leader's own log as a majority                                                        | `RaftApiError: Raft propose failed: Failed to commit command within timeout`, entry appended, never committed |

Neither is a misreading of Raft: the algorithm says a candidate holding a majority
has won, and that a leader's own log counts toward the majority that commits an
entry. Both patches are four lines, both carry the measurement in the comment, and
both live in `patches/@maboke123__raft-core@0.2.1.patch` beside the two that were
already there.

The interesting part of the fix is the control. "A candidate that holds a quorum
wins" is one line away from "a candidate wins", and a patch that made every
candidate a leader would pass the one-voter test and break every cluster that ever
lost a majority. `AC 72.9` is a two-voter group whose peer is unreachable: it must
never take office, and — the sharper half — its **term must not move**. An
unreachable peer means every election ends in pre-vote, and pre-vote is the loop
that deliberately does not increment the term. A climbing term there would mean the
patch had made campaigning unconditional.

The failure evidence is on the record, taken by reverting one hunk at a time:

```
× AC 72.6  → timed out after 15000ms waiting for the single voter to lead
× AC 72.7  → Raft propose failed: Failed to commit command within timeout
✓ AC 72.9  (the control passes both before and after — it is the one case that must not change)
```

## The position a node claims

`AC-C7` — a full-cluster restart after compaction keeps every write — once failed
with one node's engine holding one key fewer than the cluster had acknowledged. No
snapshot was installed, no restore failed, no apply raised, and the log entries were
identical on all three nodes. The only mechanism that produces that shape is a node
that was handed a _position_ without being handed the _state_, and raft-core has
exactly one place that does it:

```js
if (nextIndex <= snapshotIndex) {
  this.volatileState.setLastApplied(snapshotIndex); // the log moves
  continue; // the application is never called
}
```

The branch is correct for entries the snapshot covers _and the application already
has_. It is a silent hole for a node whose engine is behind the log, and there are
three ways to be that node: an engine restored from an older backup than the log, an
`installSnapshot` that writes nowhere, or `takeSnapshot` registered without
`installSnapshot` at all. The last one is a configuration, not an accident — the
class doc for the handler table has warned about it since the hooks were added, in
prose, which is the form of warning nothing enforces.

Measured, on a real restart over real SQLite storage, with the guard removed:

```json
{
  "snapshot": { "lastIncludedIndex": 4 },
  "commitIndex": 4,
  "lastApplied": 4,
  "appliedAfterRestart": []
}
```

The node reports index 4 on both counters, and the application was handed nothing.
Three of the four writes were in the snapshot; the fourth was in the log and would
replay. Restore nothing and the engine answers three keys where the cluster
acknowledged four — the failure that took a twelve-minute investigation to describe
and had never had a name.

The adapter cannot see the engine, so the fix has two halves and the application
supplies one of them:

| Configuration                                               | Decided by        | Result                                                                       |
| ----------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------- |
| `takeSnapshot`, no `installSnapshot`, a snapshot in storage | the handler table | refused at `init()`, naming the snapshot index                               |
| `appliedIndex` reports a position behind `lastApplied`      | the application   | refused at `init()`, naming both indexes and the width of the hole           |
| no provider, no snapshot in storage                         | nothing to decide | starts; `getStatus()` reports `applicationApplied: null`, `appliedGap: null` |

`null` is not zero. A status field that reads `0` for "this node has not published a
position" is indistinguishable from the defect it exists to expose, so the pair is
`null` together — and an `appliedIndex` that answers with something that is not an
index (`undefined` from a forgetful arrow function, `NaN` from arithmetic on a
missing field) is refused as a wiring error rather than read as "caught up".

What that buys the e2e suite is a number in the divergence line: `gap=0` on a
healthy node, and on a node with a hole, the width of it in the first line of the
timeout instead of a key count that differs by one. `AC-C7` asserts the pair and its
own consistency — the adapter computes `raftApplied - applicationApplied`, the
harness computes `raftApplied - appliedIndex` from the replica's watermark, and
`AC-C10` requires the two to agree, because a diagnostic that disagrees with itself
is the one failure a diagnostic must not have.

## A suite that no job invoked

Iteration 71 added `e2e/tests/cluster-scaling.test.ts` and recorded that `pnpm e2e` ran
"69 cases / 11 files — `cluster-scaling` is the eleventh". The next iteration ran
`pnpm e2e` and counted 66 across 10; the file had no script of its own and no CI
step, and the only reason it had ever run is that the coverage job invokes the
whole directory.

The suite was green the entire time. Nothing about it was wrong. What was wrong was
the _path_: a dedicated job that uploads its logs on failure is how a red e2e run
gets diagnosed, and a suite outside every such job fails in one place only — the
coverage job — where the report is a percentage rather than a failing case name.

It is the third instance in this repository of the same shape: a gate that reads
less than the reader assumes (P3-43, the format gate covering four packages), a job
whose budget was measured on a suite that no longer existed (iteration 71's cap),
and now a suite absent from the job that keeps its logs. The general form is worth
stating once: **the set of tests that run is not the set of tests that exist**, and
the only defence is arithmetic — count what the runner produced, compare it with
what the page says, and treat a difference of three as a defect rather than a
rounding.

## Three ways to write

Iteration 70 fixed a real reordering: `_sendFrame` wrote the frame inside the
compressor's `.then()`, and zstd runs on libuv's pool, so the wire order became the
completion order. The fix — one promise chain per peer, each link doing
compress-then-write — is correct for the route it covers. The contract that was
written down afterwards, in `packages/federation/docs/api-reference.md`, is broader than the
route: _the frames of one peer reach `onMessage` in the order `send()` was called._

By the end of iteration 72 that class had three routes to the socket:

| Route          | Taken when                                                         | Ordered in 70?                 |
| -------------- | ------------------------------------------------------------------ | ------------------------------ |
| Queue link     | payload over the compression threshold                             | yes — the chain                |
| Fast path      | compression off, or payload under the threshold (most Raft frames) | no — written inline            |
| Buffered flush | no connection when the frame arrived                               | no — written inline on connect |

Two crossings between them were reachable, and both inverted:

```
AC 73.1  a compressed frame in flight, then a small one buffered, then the
         connection arrives        →  [0x59, 0x41]   (submitted 0x41 first; on real
                                                        mTLS sockets: [2, 1])
AC 73.2  a batch's flush fails, a frame arrives before the redial
                                   →  ['new', 'old']
```

The mechanism in both is the same sentence: **a queue that only some writes enter
is not a queue.** A frame can only be ordered against frames that pass through the
same gate, so the gate has to be at the one place every write goes through, or the
promise has to be narrowed to the frames that do. Narrowing it would have been
honest and useless — the CDC consumer and Raft's `prevLogIndex` both need the
whole stream in order.

So the writes were moved onto one gate rather than a second gate being added:

- a frame joins the peer's queue whenever anything older is in flight **or
  buffered** (`_mustQueue`), not only when its payload needs compressing;
- the flush is a link in that queue, taken from the buffer synchronously and
  written when its turn comes, instead of writing inline from
  `onConnectionCreated`;
- a new frame never overtakes a buffered backlog — it appends, and the backlog is
  drained first;
- a write that fails is put back at the head of the buffer instead of being
  warned about and lost. That one is not an ordering fix; it is the same defect
  class from the other end. `AC 73.3` measured an empty buffer after a failed
  write: the entry was in the leader's log, its predecessor was on the wire, and
  the follower was never told.

The invariant that makes the failure path's `_prependFrames` correct is worth
stating because it is not local: a frame takes the fast path only when the peer's
queue is empty _and_ its buffer is empty, so anything that enters the buffer while
that write is in flight was submitted later. Prepending on failure therefore
restores the submission order rather than asserting it — and `AC 34.77`, which
called `_doSendFrame` directly while a batch was in flight, described a state
`_sendFrame` cannot produce. That test now enters through `_sendFrame` and its
expectations changed with the mechanism: two frames arriving during the batch's
flight each evict one from the cap, instead of one batch re-buffer evicting two.

The evidence, each on its own mechanism:

```
no gate at all           AC 73.1 [89, 65]   AC 73.2 ['new','old']   AC 73.3 frame lost
                         AC 73.5 heartbeat written ahead of backlog
                         AC 73.7 batch written to the abandoned socket
                         O5 (real sockets) [2, 1]
gate on the fast path removed only (the flush still chained):
                         O5 [2, 1]                    ← the real-socket proof is O5
```

Three of these are about order and one is about loss, and the loss one is the
reason this is not only a `federation` concern: a dropped AppendEntries is a
leader re-sending, but a dropped `cdc_ack` is a replication window that never
closes.

## A gate that nothing runs

`pnpm verify` has existed since the first iteration and is documented in
`CONTRIBUTING.md` as the thing to run before asking for review. It runs nineteen
steps: every package's compiler, the suite, coverage in four dimensions, the gate
self-tests and the e2e harness. It takes tens of minutes.

It ran before a push exactly as often as someone remembered to type it, which is
to say never. The repository had no hooks at all. Iteration 25 landed a file that
`format:check` rejects and learned about it from CI — a runner spent fifteen
minutes and an author spent a context switch, on a check that takes one command
locally and one second to run.

The gap was not a missing gate. It was a missing _trigger_, and the interesting
part is how many ways the trigger can fail silently:

| Failure                                             | What git does                                                 |
| --------------------------------------------------- | ------------------------------------------------------------- |
| `.git/hooks` is not versioned                       | every clone has different hooks, and review sees none of them |
| a hook file without the execute bit                 | skipped, with no message                                      |
| `core.hooksPath` pointing at a directory that moved | skipped, with no message                                      |
| a hook written as if run from `.githooks/`          | fails on the first push, for a path reason                    |
| pushing through the Git Data API                    | no client hook exists to run                                  |

Every row is a push that was not checked, and every one of them looks exactly like
a push that passed. That is the same shape as the gates themselves —
`check:script-coverage` exists because a gate over zero files reports perfect
compliance — one level up: a _chain_ over zero executions reports perfect
compliance.

The last row is the one that bit. Iteration 97 pushed a `prefer-const` in a new
harness file through the API path, with every gate that had been _executed_
green, because `lint` was in the command and not in the run. The row was known,
written down, and unenforced — which is the same as unknown. What closes it is not
a better hook but a **receipt**: `preflight` writes what it checked, and the push
refuses a tree that cannot cite one. The next section is that mechanism; the
answer to this table is that a trigger, like a gate, has to be something the tree
can verify rather than something a person remembers.

The hook chain itself is five files and the rule that binds them:

- `.githooks/pre-push` — two commands: `pnpm preflight`, then
  `pnpm check:push-receipt`. Versioned, so the hook git runs is the hook review
  read, and the second command is what reads what the first one wrote.
- `scripts/install-hooks.mjs` — sets `core.hooksPath` and the execute bit, and
  refuses a tree with no hooks rather than configuring an empty directory.
  `--check` answers "is this clone configured" for a machine; CI cannot answer it
  and does not pretend to.
- `scripts/preflight.mjs` — the fast end of `verify`: nineteen steps, ordered to
  fail fastest, stopping at the first failure so the message read is the cause
  rather than the cascade. It also writes `<git-dir>/preflight-receipt.json`: which
  commit, which tree, whether the worktree was clean, and each step with its
  verdict. The eighteenth is `lint:root`, added after iteration 97 found that
  `pnpm lint` is `turbo run lint` — four packages linting their own directories —
  and the root `scripts/` sat outside all four. The nineteenth is
  `check:e2e-inventory`, added in IT-340 so every suite under `e2e/tests/` is named
  by a `test:*` script and every one of those scripts runs from the root `e2e`
  chain.
- `scripts/check-push-receipt.mjs` — the gate that reads the receipt back and
  refuses a tree the receipt does not name. It is a command rather than a hook, so
  the Git Data API path can run it too.
- `scripts/push-commit.mjs` — the Git Data API push itself, moved out of
  `.git/push_commit.py` in iteration 100. It calls the receipt gate before its
  first request; its transport is injected, so a local HTTP server can exercise
  the headers, retries and request order that previously only a real push could
  reveal. Being in `scripts/` also puts it under `lint:root` and the script
  coverage floor, which is where the defect that motivated the receipt was found.

`check:hooks` reads the repository side of the chain — the hook exists, is
executable, runs _that_ command, runs the receipt gate after it, and `prepare`
installs it — because the remote side cannot be read by a gate that runs on a fresh
checkout. The two halves together are the whole chain, and each says which half it
is.

One honesty note that is also a decision: **a passing preflight is not a green
build.** CI runs what needs a runner — the suites, the coverage gate, the e2e
harness, the mutation targets, the benchmark. Preflight buys the absence of the
failures that are cheapest to catch where they were introduced, and the command
prints that sentence on success so nobody has to remember it.

## The test that failed the runner it ran under

Iteration 74 added `scripts/preflight.mjs` and one case to prove its executor
answers with the step's exit status. The second assertion asked pnpm for a script
that does not exist — the cheapest way to get a non-zero status out of the single
line under test:

```js
assert.equal(runScript("check:hooks"), true);
assert.equal(runScript("no-such-script-name"), false);
```

Locally it did exactly what it says: pnpm refused, the status was 1, `runScript`
answered `false`. CI job `45108062128` disagreed. Every assertion in the suite
passed and the `Quality` step failed, with the annotation naming the fixture:

```
#  ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "no-such-script-name" not found
##[error]Process completed with exit code 1.
```

The test's input was a failure of pnpm, and the process running the test was
pnpm. Spawned with `stdio: 'inherit'`, the child reports through the chain that
hosts it, and that chain reports the failure as its own: `pnpm test:scripts`
exited 1 for a suite in which nothing failed.

There are three instruments on this page with the same defect, and the defect is
that the answer arrives from somewhere other than the code under test:

| Instrument                               | What it accepted as an answer                                              |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| a gate over zero files                   | "no violations" from a file list nobody computed — `check:script-coverage` |
| a chain nothing executes                 | "checked" from a hook git skipped without a word — `check:hooks`           |
| a test whose input is the tool's failure | "false" from a process that also failed its caller                         |

The repair is one parameter — `runScript(script, spawn = spawnSync)`, the same
injection `runSteps` already takes as `execute`. The real spawn still runs, on the
passing side; the failure side states a status, and the case asserts the argv and
options the real call uses instead of assuming them:

```js
runScript("lint", spawnThatExits(2)); // false, and pnpm was asked for ["lint"] in the repo root
runScript("lint", () => ({ status: null })); // a killed child is not a passed step
```

### A branch that was covered by the clock

Removing the nested pnpm call cost `preflight.mjs` three and a half points of
branch coverage: 100 % → 96.55 %. The uncovered arm was the one that names the
slowest step.

```js
const slowest = executed.results.reduce((a, b) => (b.ms > a.ms ? b : a));
```

`? b` was never taken, because every passing run in the suite injected an executor
that returns instantly: each step measured `Date.now() - Date.now()` — zero — and
the first step always won. The arm had been covered exactly as long as two clock
reads straddled a millisecond. Eight runs of the pre-fix suite: seven at 100.00 %,
one at 98.96 %.

A coverage figure that depends on how slow the machine is, is a figure that would
have gone red on faster hardware with no change to the code — the same class of
failure as a threshold pinned to a Node version, one level down. The case that
replaced it drives the clock: `Date.now` is replaced for the duration, `lint` is
charged 4 200 ms against `typecheck`'s 7 ms, and the summary must name `lint`.
Reverting the comparator to `a` fails it with `preflight: 2 steps passed
(slowest: typecheck).`

## A cache that erases the evidence

The gate that measures the gates reported three files under the branch floor on
CI — `check-hooks.mjs` 94.12 %, `install-hooks.mjs` 93.55 %, `preflight.mjs`
94.12 % — and 100.00 % for all three on the machine the change was written on.
Same commit, same Node (`v22.13.1`), same command.

The difference is one environment variable. `NODE_COMPILE_CACHE` was set in the
sandbox; a GitHub runner does not set it. Measured both ways from one tree:

| Variable                 | `check-doc-examples.mjs`                          | `install-hooks.mjs` | `preflight.mjs` |
| ------------------------ | ------------------------------------------------- | ------------------- | --------------- |
| `NODE_COMPILE_CACHE` set | 100.00 lines / 97.40 branches                     | 100.00 / 100.00     | 100.00 / 100.00 |
| unset                    | 99.56 lines / 95.00 branches, `457-458` uncovered | 100.00 / 93.55      | 100.00 / 94.12  |

A script compiled from cached bytecode loses block ranges in V8's precise
coverage, and a range nobody reports is a range nobody can fail. The variable is
invisible in the number it moves: nothing in `100.00 %` says "this was measured
with a warm cache". So the measurement was not of this repository — it was of
this repository plus whatever a previous process had left in
`~/.cache/v8-compile-cache`.

`measure()` now strips `NODE_COMPILE_CACHE` from the run it starts, beside
`NODE_TEST_CONTEXT` and `NODE_V8_COVERAGE`, which are there for the same reason:
a number that belongs to the caller is not a measurement of the code. The case
that asserts it names the table above.

What the honest number then showed was real debt, of the kind this page keeps
finding: `install-hooks.mjs`'s `process.exit(main())` had never run in any case —
the suite imports the module, so `process.argv[1]` is always a test file, and the
program path a contributor takes was the one path nothing exercised. Three
scripts had the same hole, because they shared the same two lines:

```js
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
```

Naming the check — `isEntryPoint(process.argv[1])`, the shape
`check-script-coverage.mjs` already used — turned the untaken half into a case,
and the command line of each script into a case that runs the file as a program.
All three read 100.00 % on all three dimensions in the full suite. Measured
alone, `install-hooks.mjs` reads 97.14 % branches, because one arm of `rootArg`
is taken by a case in a neighbouring file: a file's percentage belongs to the
run it was taken from, which is the same lesson as the cache, one turn of the
screw further in.

The boundary of that was measured rather than assumed, because the next obvious
question is whether the other coverage instrument in this repository reads the
same cache. It does not: `vitest run --coverage` over
`RaftJointConsensusEngine.test.ts` returns `All files 3.2 / 93.62 / 98.9` with
`NODE_COMPILE_CACHE` set and the same three numbers without it. Vitest transforms
modules itself and runs them through its own runner, so V8 never compiles the
source as a module and never consults the cache. The inflation belongs to Node's
own collector, which is what `check:script-coverage` starts.

The general lesson is the page's oldest one in a new costume: **a green number
is a claim about an instrument**. A Node version was already named as part of
that ruler; a cache directory was not part of it, and it moved the reading by
five points while looking like nothing at all.

## An edit that cannot be interrupted is not a detection

The mutation report carried forty-two `Timeout` verdicts against `node`, and
thirty-six of them were `stuck`: the attributed tests reported nothing and the run
never finished. A timeout is not a verdict — it says the runner stopped — but the
score treats it as one, so those thirty-six were counted as thirty-six detections.

Every one of them was the same shape:

```ts
while (pending.length > 0) { …; pending.push(snapshot.snapshotId); }
for (let value = low; value <= high; value += step) { … }
for (;;) { …; if (seen.has(parentId)) return refuse(…); … }
while (this.pendingCompressions.size > 0) { await Promise.allSettled([...]); }
```

A counted loop is a promise about its own update expression. Mutate it — `value++`
to `value--`, a body emptied to `{}`, a `> 0` to `>= 0` — and the result is not a
wrong answer but a loop that never ends. JavaScript cannot preëmpt synchronous
code, so the case running it never gets to fail: it wedges its worker, Stryker
abandons the mutant at its cap, and the abandonment is filed as a kill. The score
was paying the same credit for _the tests objected_ and _the tests never got a
chance to_.

The child-process remedy the roadmap had registered is real but insufficient, and
the reason is mechanical: to be **attributed** to a mutant a test must execute the
mutated line, and the process that executes it is the worker that cannot report.
A deadline in a child observes a hang; it does not prevent the case that hangs.
So the loops were removed instead:

| Where                      | Was                                      | Is                                                                                                                |
| -------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `cron.ts`                  | three counted walks                      | `valuesBetween` / `steppedValues`: the length is arithmetic, and `Array.from` refuses an infinite one by throwing |
| scheduler                  | four `while (cursor < toMs)`             | `instantsBetween`: `[from, to)` at a step, capped by `MAX_PROJECTED_INSTANTS`                                     |
| `backupChain.ts`           | a worklist, and `for (;;)`               | rounds over the inventory; one step per stored snapshot plus one                                                  |
| `RetentionPolicyEvaluator` | a worklist queue                         | one round per level, bounded by the inventory                                                                     |
| `BackupManager`            | a cursor two workers shared              | one generator two workers consume                                                                                 |
| `FileAuditStore.close()`   | `while (size > 0) { await … }`           | one `allSettled` over a snapshot                                                                                  |
| `AuditLogManager`          | `while (i < n && events[i].ts < cutoff)` | `findIndex`                                                                                                       |
| `KeyManager`               | `while (cache.size > MAX)`               | a slice of the cache's own entries                                                                                |

Measured on the node target, 4 190 → 4 152 mutants: **timeouts 42 → 1**, survivors
76 → 79, and the score **98.15 % → 97.96 %**. The drop is the deliverable. Thirty-
nine credits that had never been earned left the numerator, and a gate that reports
a higher number for a suite that cannot object is the instrument lying.

Two details keep the number from being a different kind of lie.

**The bound is a length, not a counter.** `instantsBetween` computes
`Math.ceil((toMs - fromMs) / stepMs)` and caps it. Without the cap, one mutation of
the subtraction — `-` to `+` — produced a count of nine million and a run that
allocated until the cap: the one mutant that stayed a timeout after every loop was
gone. With the cap the same edit names a hundred thousand wrong instants, and an
assertion fails in milliseconds.

**The one that remains is not a silence.** `FileAuditStore.ts:926` sets a
"flushed" flag to `true`; with it mutated, a case reports `Test timed out in
15000ms` (`AC 87 EX.3`) and the run still never exits, because a second case in the
same worker never drains. The objection was made and the trial was not finished,
which is a different instrument's job — a worker that cannot be reclaimed — and it
is registered as such rather than folded into this one.

And the child with a deadline still exists, for the loop nobody has written yet.
`AC 103` runs `parseCronField` in a process the test owns, with a 5 s deadline;
with `valuesBetween` replaced by `for (;;) { }` it fails at 5 017 ms:

```
parseCronField("*") did not return within 5000 ms — the process was killed,
so a loop in it never ended. stderr: (empty): expected 'SIGKILL' to be null
```

Five seconds is fifty times the measured process start (0.09–0.25 s), a third of
the mutation suite's 15 s case budget, and a sixth of Stryker's 30 s cap — so the
same edit is a _failed test_ in both instruments, which is the difference between a
verdict and a silence.

## Two writers released before either had read the directory

The acceptance run for this iteration failed one case, and the case was right:
`AC 86 TW.2` reported `audit-20261123-0001.ndjson holds lines from proc-2715,
proc-2716`. Two processes were supposed to write to their own segments, and one
segment held both.

The product was not at fault. A store that is constructed while another's segment is
open **adopts** it — that is what makes a restart a continuation rather than a new
file — and three store calls reproduce the state the case forbids:

```ts
const a = new FileAuditStore({ dataDir });
await a.write(entry);
const b = new FileAuditStore({ dataDir });
await b.write(entry);
// audit-20261123-0001.ndjson holds ["proc-a","proc-b"]
```

What was wrong was the premise of the case: it released both children as soon as it
had _spawned_ them. On a quiet machine both construct before the release, so the
window never opened; on a runner busy enough that `tsx` takes a moment to compile,
the faster child appends first and the slower one adopts. A pause that is usually
long enough, on the one day it is not, reads as a product bug.

```
let release;                       // before: a pause
writeFileSync(releaseFile, '');
// after: a handshake
process.stdout.write('READY\n');    // in the child, after construction
await Promise.all(children.map((c) => c.ready));
writeFileSync(releaseFile, '');
```

Measured both ways: with the second child started 400 ms late, the handshake passes
and the immediate release hands that child a segment holding another process's
lines. Five consecutive runs of the file after the fix: 5 × 2 cases, 0.4–0.6 s. The
lesson is this page's oldest one again — a test that depends on being fast enough is
a test of the machine — and the answer is the same as for the coverage instrument: a
bound on a property, never a pause.

## A wait that never settles is not a failure

Iteration 76 removed forty-two aborts from the `node` target by deleting the loops
that produced them. Iteration 77 read the cluster target's seventeen and found that
only nine were loops. The other eight were not loops at all:

```ts
resolve();                                    // start(): a listen that never answers
setTimeout(() => resolve(), 2000);            // stop(): the fallback for a stuck close
this._flushPending(peerId);                   // a flush that is never asked for
if (this.pool) { this.pool.onIncoming(…) }    // an inbound socket that is never registered
```

Mutate any of those four and the product stops completing an operation it promised.
Nothing in the loop-removal doctrine helps, because there is no loop: a promise has
exactly one line that resolves it, and deleting that line leaves an awaiter. The
case waits, vitest's own cap fires at 180 s (the cluster suite's budget), the worker
is killed mid-file, and the report records a timeout. That is a statement about the
runner's patience, not about the suite — the same silence in a different place.

So the second half of the instrument is on the _waiting_ side. `support/awaitBound.ts`
races every product promise a transport suite awaits against 1 200 ms and fails with
the operation named:

```ts
const startWithin = (t: RaftTcpTransport) =>
  bounded(t.start(), "transport.start()");
const stopWithin = (t: RaftTcpTransport) =>
  bounded(t.stop(), "transport.stop()");
```

The number is not a guess. A real transport binds a loopback port in 35 ms and tears
it down in 0.5 ms, so 1 200 ms is thirty times the slower one; and the number that
actually chose it is the gate's — a mutant that leaves fifteen stops unresolved must
finish inside the thirty-second abandonment, and 15 × 1.2 s is 18 s where 15 × 3 s is
45 s. **A suite that spends longer than the cap is a verdict that never becomes one**,
which is how a fix can be mistaken for a silence in a new place.

Measured one edit at a time, against the instrument:

| Edit                                     | The case now reports                                         | The run                                 |
| ---------------------------------------- | ------------------------------------------------------------ | --------------------------------------- |
| `resolve()` → `;` in `start()`           | `transport.start() did not settle within 1200 ms` (1 206 ms) | completes, mutant killed                |
| force-close callback → `() => undefined` | one failed case                                              | completes in 4.6 s, killed              |
| `Date.now() >= deadline` → `false`       | two failed cases at 1.2 s                                    | completes in 5.5 s, killed              |
| `_handleIncoming()` → `{}`               | 28 failed cases                                              | completes in 2 m 40 s — still a timeout |

The fourth is where the arithmetic runs out: twenty-eight cases at five to thirty
seconds each cannot fit in thirty seconds, so the verdict is still a timeout — but it
is a _reported_ timeout, and the difference between `failed` and `stuck` is the whole
of this page. `resolve-timeouts.mjs --record` on the three that remain says `failed`
three times, at 1.9 s, 2.6 s and 3.3 s, and `stuck` never.

Two habits travel with it, both learned here.

**A test that outlives its verdict holds the event loop.** A step of
`awaitPeerConnection` is a `setTimeout`, and a timer keeps the process alive, so a
mutant that never lets the budget expire leaves a chain nothing owns — the case
fails, and the run never ends. The two cases whose waits do that end their transport
in a `finally`, and `_stopped` is what ends a step. That is also why the retry is a
step per deadline rather than `for (;;)`: a loop whose body is emptied spins, and a
spinning process is not one a timer can reach.

**Under fake timers the observation is the verdict.** One case drives a never-closing
listener with `vi.useFakeTimers()` and asserts that the fallback ends the shutdown.
It used to `await stopped` and then assert the flag; with the mutation applied it hung
for 180 s, because no deadline the test owns can fire while time is fake. The flag is
asserted first now and the await follows, which is the same rule as everywhere else on
this page: **a verdict has to exist before the thing it is a verdict about can be
awaited**.

---

## A flush that delivers one event is not a flush

`CDCManager` sits on the write hot path: `FederationManager.replicate()` captures every
change it commits locally. `flushBuffer()` took the whole buffer with `splice(0)` and then,
for each handler, did `await handler(events[0]!)`. A batch of thirty changes delivered one
change and destroyed twenty-nine, and the `flushed` event that reported it emitted
`events.length` — the count of the ones that were thrown away.

Two properties replaced it, and both are about sets rather than counters.

**Every captured event reaches every handler, in capture order.** The case asserts the
sequence `['e0'…'e4']`, not a length. It is the difference between "thirty arrived" and
"thirty were captured".

**A handler that refuses an event has not seen the ones behind it.** Delivery is
at-least-once and order-preserving, so a failure at index _i_ re-queues _i…n_. The test
drives a handler that rejects `k1` and asserts the healthy handler received `k0`, the
buffer still holds two entries, and `flushed` reported **one** — a re-queued tail is not a
delivery, and the counter that says otherwise is the defect wearing a dashboard.

A full buffer became a reason to drain rather than a reason to discard. `capture()` awaits
the drain and then buffers, so the producer's backpressure is latency and the buffer is
allowed to exceed its bound instead of dropping an event at the threshold. `getDeliveryStats()`
publishes `captured === delivered + bufferSize`; the re-queue counter is deliberately _not_
in that identity, because an event that goes back is counted once when it returns and again
when it finally lands.

The per-target `CDCEngine` array went with it. It was constructed in `start()`, started,
stopped, and never given an event: the engines model PostgreSQL's table-and-row shape
(`tableName`, `oldValues`, `newValues`) and this manager models key/value changes, so the
only way to feed one from the other was to invent a table name from a key. `getEngineCount()`
answered a question about decoration — a two-target federation reported two engines and
zero events ever reached either.

## A dead letter is a queue entry, not a tombstone

Three facts made the dead-letter queue a graveyard:

- `retryFailed()` on the replication engine reset a failure counter, scheduled a tick, and
  returned a hard `0`. Its comment said a future iteration would iterate the queue.
- `OutboxStore.retryDeadLetter(id)` revived one entry and had **no production caller**.
- `housekeeping()` deleted delivered and dead-lettered entries past their TTL and had **no
  production caller** either.

So the queue only ever grew, one entry at a time, and nothing in the package could say how
much each target was owed.

The repair keeps the two directions apart. `retryDeadLetters(target?)` revives a queue and
returns the count; `MultiLeaderReplication.retryFailed()` calls it and answers with that
number; `FederationManager` runs the scan (`dlqScanIntervalMs`, default 5 s) and the prune
(`outboxHousekeepingIntervalMs`, default 60 s), and exposes `scanDeadLetters()` for an
operator who has just restored a site. Reviving only for a **reachable** target is what
makes the scan a retry policy rather than a spin: a revived entry gets a fresh window, so a
permanently failing target costs one attempt per window, not one per scan.

`housekeeping()` now returns `{ delivered, deadLettered }`. It is the last moment an entry
can leave the outbox, and a prune that removes a thousand dead letters looks exactly like a
prune that removed none.

**The revive must not erase the evidence of failure.** `retryFailed()` resets the entry's
budget in the store and deliberately leaves the worker's consecutive-failure count alone: it
is what makes the next successful delivery a recovery rather than an ordinary one. The first
version of the change reset it, and the case that asserts `target-recovered` failed — the
announcement could no longer tell the two apart.

Recovery also had to survive an empty queue. The only place that could emit a recovery
signal was the success branch of `doTick()`, and when every pending entry has been written
off the worker takes its empty-batch early return — so the branch that reports recovery was
unreachable exactly when recovery mattered. The empty branch now reads the **link** instead
of the queue: `isPeerReachable()` is a fact about a socket, and it is what "the peer is back"
means when there is nothing left to send.

## Lag is what is owed, not how long ago

`getStatus()` computed `lagMs` as `now - lastSuccessAt`. That figure grows on a channel with
nothing to send, so a target that delivered one write and then sat idle for five minutes
reported itself critical — and a monitor built on it would forward every read away from a
healthy replica, permanently. The two halves of the defect are one:

```ts
const lagMs = worker.lastSuccessAt !== null ? now - worker.lastSuccessAt : 0; // before
const lagMs = oldest === null ? 0 : Math.max(0, now - oldest); // after
```

`oldest` is the creation time of the oldest entry the target still owes, read in the same
ordered pass over the pending index that counts the backlog — one scan answers "how many"
and "how far behind" together, and replaces the `fetchOldestPending(100_000)` the count used
to cost. `HealthMonitor` additionally requires `pendingCount > 0` before it calls anything
lagging, which is belt and braces: the case injects a target with `lagMs: 600_000` and zero
entries and requires silence, then the same target owing one entry and requires the callback.

## A consumer that declines is not an apply

The recovery e2e killed all four processes of one datacenter, wrote eight keys, waited for
them to be written off, cold-restarted the datacenter, and then waited for the keys at the
peer for three minutes. What the dump said:

```
west: { isLeader: true, commitIndex: 2, stateSize: 0, inboundFrames: 8, lastInboundError: null }
east: { pending: { 'dc-west-gw': 0 }, deadLetters: 0, connectedPeers: ['dc-west-gw'] }
```

Eight frames arrived. None was applied. Nothing recorded an error, and the sender's outbox
was already empty — the entries had been retired the moment `send()` accepted them.

The mechanism: the restarted gateway is a follower for the few hundred milliseconds before
it wins its election, its `proposeReplicated` saw `isLeader() === false`, sent a message to
the harness and **returned**, and `applyInbound` recorded the frame as applied. The library
cannot currently tell the two apart: a receiver that could not apply is indistinguishable
from one that did.

The harness consumer now waits for leadership and throws if it never arrives, which is what
turned the case green. The library half is the synchronous commit gate — an acknowledgement
must be the peer's statement that its own log has the change, not the sender's statement
that its socket took the bytes — and it is the same defect as the write path's
`local commit → ACK` one layer down. Both are open, and this dump is what they are for.

## The gate that counted a page it never compiled

`check-doc-examples` lists `docs/user-guide/federation.md` among the pages it reads. Three
deliberate errors on that page — a constructor with the wrong number of arguments, a
`priority` field the interface does not declare, and finally `const zz: number = "not a
number"` — all pass it, in a `ts` fence the gate's own contract page says is compiled twice.

The page was the worst offender in the audit: sections 3–6 described a `FederationManager`
constructor the package does not have, a `QueryRouter` class that does not exist, four
routing policies out of the six that do, and an `AntiEntropy` that takes a remote store it
cannot use. The examples are rewritten against the real API in iteration 78 and now
type-check where a reader pastes them; the gate's hole is recorded rather than assumed
closed, because a page count is not a page compiled.

---

## A fatal error nobody read

CI run `45320587437` failed two jobs on one commit: `E2E — cross-cluster sync over
mTLS (two real DCs)` and `Coverage (e2e harness)`. Both failures were the same failure,
and it read like this:

```
[east-gateway] [gateway] fatal: RetentionViolation: retry-covers-backoff:
  the retry budget is 1000 ms but one backoff may last 2000 ms
Error: [east-gateway] timed out after 90000ms waiting for ready from east-gateway
  (exit=1; stderr: … [gateway] fatal: RetentionViolation …)
```

The child had said what was wrong, in its first ten milliseconds, **and then the suite
waited ninety seconds for it to say something else**. Three separate defects had to line
up for that, and each one is the same shape: a signal that exists and is read by nobody.

**The knob that was dropped.** The gateway's harness copied four keys out of the suite's
`outbox` block —

```js
ttlMs: outboxConfig.ttlMs ?? 600_000,
maxRetries: outboxConfig.maxRetries ?? 10,
retryWindowMs: outboxConfig.retryWindowMs ?? 60_000,
deadLetterTtlMs: outboxConfig.deadLetterTtlMs ?? 600_000,
```

— and dropped every other key the store accepts. So the scenario that shortened the retry
window to one second kept the two-second default backoff, and iteration 80's derivation
refused the pair at boot, correctly: a budget that is spent sleeping past its own deadline
is not a budget. The refusal was right. The configuration was never what the suite asked
for, and the harness had no way to say so.

The `outbox` block is now forwarded verbatim, with `dataDir` and `mapSize` owned by the
gateway and every other key checked in the parent before a process is spawned —
`assertGatewayConfig` refuses a key the store does not read (a typo is not a default) and
names the keys it does. The check is typed against `keyof OutboxStoreConfig`, so a field
the store renames stops compiling here instead of silently reverting to production
defaults at runtime.

**The flag nobody consumed.** `NodeMessage` has carried `fatal?: boolean` since the
harness was written, and all six child programmes set it as their last message before
exiting. `ChildNode` read it nowhere. A gateway that refused its configuration and a
gateway that was slow to bind a port produced the same observation: silence, until the
deadline. `waitFor` now fails on `{ type: 'error', fatal: true }` with the child's own
reason in the message, and resolution still precedes rejection so that a test _asserting_
a refusal receives the message it asked for.

**The exit nobody noticed.** `process.on('exit')` recorded the status and stopped there.
A wait whose message can no longer arrive now fails with it:

```
[exiting-node] exited with code 3 before ready (stderr: <empty>)
```

Measured on the case that used to cost the run ninety seconds: **4 ms** to a named
failure. The `settleAfterExit` path deliberately has no "is the message in the buffer?"
branch — a message the child sent before leaving is dispatched before the exit handler
runs, and a wait created afterwards searches the buffer first, so the branch would be
code no test could reach. That is the same rule this page applies to empty `if` blocks:
an unreachable branch is a comment shaped like code.

The suite now also _observes_ what it configured. `status` carries
`retention: federation.getRetention()`, and `AC-F5` asserts the gateway runs with a 1 000 ms
window and a 200 ms ceiling — the number the scenario's timing depends on, reported by the
process that runs with it rather than restated by the test that asked for it.

| Measure                                                        | Before                                      | After                                                                |
| -------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| Time to a named failure when a child refuses its configuration | 90 000 ms (deadline)                        | 4 ms                                                                 |
| Failure text                                                   | `timed out after 90000ms waiting for ready` | `reported a fatal error before ready (fatal: retry-covers-backoff…)` |
| `outbox` keys the gateway honours                              | 4 of 10                                     | 10 of 10, checked before spawn                                       |
| `e2e` harness coverage                                         | 99.44 / 96.47 / 100 / 99.44                 | **100 / 97.22 / 100 / 100**                                          |
| `e2e` cases                                                    | 71                                          | **85** (14 new)                                                      |

The general lesson is the one the acceptance table already states about products and this
page states about instruments: **a declared signal with no consumer is not a feature, it
is a claim**. `fatal: true` was produced by six programmes, documented in the message type,
and consumed by zero callers for the whole life of the harness — and the cost was not
correctness, it was diagnosis: every run that hit it paid ninety seconds to learn something
the child had already said.

---

## A copy that counted itself

`OnlineShardMigration` claimed to move a shard between nodes with zero downtime, and its
constructor took no arguments — which should have been the tell. There was no shard to copy:

```ts
const totalBytes =
  Math.floor(Math.random() * 50 * 1024 * 1024) + 10 * 1024 * 1024;
for (let batch = 0; batch < totalBatches; batch++) {
  await this.delayMs(15);
  state.bytesCopied += state.config.batchSize;
}
const delta = Math.floor(Math.random() * bytesPerBatch * 0.1); // "catch-up"
```

Every number was about the loop. `progress` was the batch index over a total drawn from a
range, so an empty shard and a full one produced the same curve; `bytesCopied` counted a
configured batch size rather than bytes; the catch-up delta was random. `completed` meant
"the loop ended", which is precisely the thing a migration's completion must not mean.

The class now takes the shard and the target it migrates: `IShardMigrationSource` (stats, a
page of entries above a version watermark, one entry by key, the current version) and
`IShardMigrationSink` (apply an entry, count what is held). Five methods over the caller's own
engine — the package never imports it, which is what makes the same coordinator migrate a
key-value shard, a document collection and a log-structured store.

Three decisions carry it, and each one came from a case that failed:

**A version watermark, not an offset.** A shard that gains entries mid-copy shifts every offset
after the insertion point, so a paged scan skips or repeats. A watermark is unaffected: new
writes are above it, and the catch-up collects them. `OM.3` writes an entry between two pages
and asserts it arrives.

**The initial pass ends at the version the shard held at the start.** "Until a scan comes back
empty" is a loop with no exit under sustained writes — the first version of `OM.8`, a shard
that gains one entry per scan, hung the suite for ten minutes. The write that arrives during a
copy belongs to the bounded catch-up, not to an unbounded first pass.

**Completion is a comparison, not a counter.** Before saying it is done, the migration asks
both sides how many entries they hold. `entriesCopied` is what it sent; the check is what
arrived. A target that is short fails with both numbers —
`the target holds 4 of the source's 5` — and a source that never quiesced fails differently:

| Outcome                  | Message                                                            | What it means                                               |
| ------------------------ | ------------------------------------------------------------------ | ----------------------------------------------------------- |
| Copied and verified      | _(none)_                                                           | The target's own count equals the source's                  |
| A write was lost         | `lost entries: the target holds 4 of the source's 5`               | What was sent did not arrive                                |
| The shard never quiesced | `did not quiesce within 50 ms: 3 of 7 entries are above version 4` | The target is behind by writes the deadline forbade copying |

The second and third are not the same problem and do not have the same fix, which is why they
stopped sharing one.

Two of my own assertions were wrong while writing the cases, and both were caught by the code
being right:

- Quiescence was first decided by comparing the watermark against the source's current version.
  A shard whose entries are **deleted** mid-copy has a current version above the watermark and
  nothing left to send, so a complete migration was reported as `did not quiesce`. The signal is
  the final pass ending on an empty page (`OM.15`).
- The cancellation case asserted `failed` against a migration that had already finished. A
  completed migration is not cancellable, and the test — not the code — was describing the wrong
  thing; holding the run inside its first scan made it a test of cancellation (`OM.11`).

`cutover()` now takes the same final pass and the same check, so a manual cutover cannot report
a migration the automatic one would have refused (`OM.9`), and `cancel()` unwinds at a
checkpoint rather than letting the run finish and relabelling it. `waitForCompletion()` replaces
polling: a fixed pause is a guess about how long a copy takes, and two of the lifecycle cases
carried `sleep(2000)` and `sleep(1500)` to make that guess.

## IT-254 — the transport at one hundred, and a case that was measuring the machine

`IT-253` left the transport second in its own queue: 76 survivors before the contract work, the
health-check path, the heartbeat classification and the flush bookkeeping. Measured on its own, as a
single file, `TcpSecureTransport.ts` was **93.86 %** — 277 mutants, 259 killed, 1 timeout, 17 survived,
no `NoCoverage`. This iteration is those seventeen.

**Two of them were not this file at all.** `Unit (packages/federation)` failed once on CI in
`rowClock.test.ts` with `expected 1796905780183n to be 1796905780182n`, and the cause was a test
asserting a property of the machine: `HLC.now()` takes `max(wall, last)`, so a clock pinned at 5 000 ms
hands out `Date.now()`'s wall rather than its own, and two consecutive ticks share a wall only while both
land in the same millisecond. The helper's own comment promised a wall _past_ `Date.now()`; it was pinned
at 1970. Pinned beyond `Date.now()` — which is the case the adapter exists for, and the case where a stamp
stops being an integer a JSON number can carry — the same two ticks share a wall because the logical
counter orders them. Preflight and `pnpm run test:mutation:federation` both passed on that tree; only a
shared runner's timing exposed it, which is the argument for the flake living in this section rather than
in a `--retry` flag.

**The seventeen, by family.**

| Family            | Count | What made it equivalent                                                                                                                                                                                          | The answer                                                                                      |
| ----------------- | ----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Timer bookkeeping |     3 | `if (existing) { clearTimeout(existing); delete }` — with `clearTimeout(undefined)` a no-op, the branch can only ever be taken one way; the delete inside the retry callback is what the _next_ call does anyway | clear unconditionally, delete in one place, and assert the map is empty after a peer comes back |
| Reachability      |     4 | `reachable` was computed always and used only when `canReach` exists; `status` was computed only when it does not, and its `?? true` fallback was therefore dead on the path that used it                        | one method, two questions: `peerReachable()`                                                    |
| Fan-out           |     2 | `if (peers.length === 0) return 0` is what `Promise.allSettled([])` returns; `r.status === 'fulfilled'` is what `r.value` already implies for a `Promise<boolean>` that cannot reject                            | `Promise.all` over sends that answer with a boolean, then count the answers                     |
| Id mapping        |     2 | `/^\d+$/` (and its two mutants) existed to stop `Number('5.0')` from naming peer 5                                                                                                                               | key the receive-side table by the decimal string the wire carries; no regex, no coercion        |
| Teardown          |     1 | `messageHandlers.clear()` is unobservable while `offMessage` exists — and `offMessage` is optional on the seam                                                                                                   | a double that keeps the bridge, which is a cluster build that predates the field                |
| Incarnation       |     1 | `typeof epoch === 'number' ? epoch : undefined` — `true ?` gives the same answer when the field is absent                                                                                                        | a frame whose epoch is a _string_: `sourceEpoch` is a number, and `'9' > 10` is true            |
| Dead guards       |     2 | `if (digits.length === 0) return null` — `parseInt('')` is `NaN`; `host && host.length > 0` — `''` is falsy                                                                                                      | one question each                                                                               |
| Address parsing   |     2 | `parseInt` reads a prefix and stops, so `':7001west'` became 7001; `?? ''` fed it `NaN` either way                                                                                                               | `Number` of the whole segment, an integer in 1–65 535, else the default                         |

Two boundaries had to be pushed against rather than argued about. The port range's upper end is reached
only at `65 536` — a mutant that widened `<` to `<=` survived a table of `0`, `70001` and `7001west`
because all three are outside either way. The synthetic-id loop's mutant is what turned the file's last
timeout into a kill: with `synthetic !== localId` the first legacy peer takes this node's own wire id and
the constructor's clash refusal fires, so a table of six addresses proves the loop skips where a table of
one could not.

**The transport is 100.00 %**: 252 mutants, all killed, no `NoCoverage`, no timeout. The package it lives
in is **95.40 %** (2 149 killed, 31 timeouts, 101 survived, 4 `NoCoverage`, 1 error) across fifteen files,
and the survivors left are named rather than rounded: `antientropyFrames.ts` 27, `SnapshotBootstrap.ts`
22, `bootstrapFrames.ts` 16, `AntiEntropy.ts` 12, `DCSplitBrainDetector.ts` 11, `heartbeatFrame.ts` 9,
`AntiEntropyProtocol.ts` 3, `cdcAck.ts` 1. Five files are at 100.00 %: `HeartbeatProtocol.ts`,
`MonotonicClock.ts`, `epoch.ts`, `createCDCPipeline.ts` and the transport.

**A record that nobody reads is not a proof.** `mutation/timeouts.json` holds 37 federation entries and
31 Timeout verdicts came back this run; 27 of the 31 match no entry, because the files those records were
written against have since moved. `--check` answers a known abort from the record and replays the rest, so
the gate stays green while replaying twenty-seven half-minute mutants on every CI run, and `--prune`
(which CI does not run) would delete all of them — the pruning asks whether a proof's mutant is _still in
the report_ by key, and a key that never matches is indistinguishable from a mutant that left. The 24 node
proofs recorded this iteration are the shape the federation section should be re-recorded into; that work
is a `--record` run and is listed as such rather than described as done.

## IT-255 — the registry answers from one pairing, and the scanner states each rule once

`IT-253` measured six node files together and left two of them second in their own queue:
`provider.ts` at **92.42 %** and `ExtensionContext.ts` at **90.53 %**. Measured as single files this
iteration they were 30 and 38 survivors, and the two lists had almost nothing in common — one is a
registry that builds a table and then searches it, the other is a hand-written scanner with five rules
written twice. This iteration is both lists, and the shape of the answer is the whole finding: twenty-two
of the sixty-eight survivors were not missing cases at all, they were **second statements of something the
code had already said**.

**The registry.** `resolveToken` built the candidates, built a map from candidate to registration, and then
answered `get()` by _searching the sorted candidates for the id the decision named_. The search looked
harmless because the winner is the head of the sorted order — which is exactly why the mutation gate could
not tell it apart from `find(() => true)`: both return the first row. But the id search is also wrong, and
`IT251` has a case that says so: _"selects on priority even when two rows share a name"_. A token with two
rows under one id is refused only when the id was the thing left to decide, so a set separated by priority
is a set where two rows answer to one name — and the id search then returns whichever of them was
registered first. The pairing is now built once (`rows`), the answer is read from it by identity, and the
catalogue is published from the same rows, which deleted a second `find` with a `?? 0` fallback for a miss
that could not happen.

Four smaller ones came with it. `has()` asked the map for the list and then asked the list for its length;
`register` creates the list and fills it in one turn and `unregister` removes the key rather than emptying
it, so the map's own question answers both. `unregister()` handed `?? []` to a loop, where an empty list
and a missing list are indistinguishable — the branch now says "nothing to remove" once, where a mutant
that skipped it throws on `.map`. `brand()` named `enumerable: false`, which is `defineProperty`'s default.
And `if (this._isLifecycleManaged(instance) && providerId !== undefined)` asked the same question twice:
`providerId` is only ever set for a managed instance, so the conjunct could not fail where the first
operand held — and a managed shape carrying `providerId: undefined` was tracked under the key `undefined`,
started by the phase and never stoppable by name.

**The scanner.** Five rules, each stated twice:

| Rule                                                            | The second statement                                     | Why it could not decide anything                                                                                                     |
| --------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| A string is a specifier only when the token before it names one | `push('#string')` after every literal                    | the marker is compared against `from`, `import` and `require`; a token that cannot be one of those cannot change the next comparison |
| A template is static unless it interpolates                     | ``char !== '`' \|\| !interpolated``                      | `interpolated` is only ever set where the character is a backtick, so the first conjunct is true wherever the second is not          |
| The token history starts empty                                  | `let prev = ''`                                          | `''` is not a token the scanner can emit, so every edit to it was a sentinel nobody could observe                                    |
| The store key's prefix                                          | `SHARED_STORE_KEY.description ?? 'db-node/shared-store'` | the description of a symbol built from that literal _is_ the literal                                                                 |
| A path above the root                                           | `inside === '..'` beside `inside.startsWith('..' + sep)` | one of the two spellings was the other one, for every path either could name                                                         |

Thirty of the remaining survivors were real gaps, and the tests are named for the gap rather than for the
mutant: a comment between `import` and its literal (`import// why` then a newline then the literal), a
division sign that is not a comment opener, a `/*/` whose own closing pair a search two characters too
early finds twice, an unterminated literal at the end of the text (`value += undefined` is a specifier
nobody wrote), the 256th and 257th modules of a graph, the eighth and ninth ancestor of a package root, a
reader that must never be asked for the package root itself, and a `novadb: null` that is a manifest
declaring nothing rather than an object whose fields are read.

**Two boundaries turned out to be reachable only by making the walk do work it says it does not do.**
`extensionRoot` terminates on the bound _or_ on the root, and at the root the parent is the directory
itself — with the `break` removed the loop runs its eight iterations asking for `/package.json` eight
times, which is the same answer at eight times the cost. The assertion is on what the reader _was asked_,
because that is the only place the difference can be seen; the same shape answers the resolver question
("does it ever ask for the package root"), where a reader that answers `null` for a directory would
otherwise hide the walk's mistake.

**Four equivalents are argued rather than killed**, and they are the whole remaining list:
`while (cursor < source.length && …)` in the identifier loop accepts `<=` and a predicate that is always
true, because the extra iteration reads `undefined`, the character class matches the string `"undefined"`,
and `slice(index, length + 1)` is `slice(index, length)`; and `isAbsolute(inside)` cannot be true on POSIX,
where `relative()` never returns an absolute path, so both its mutants are unobservable on the platform
this repository is tested on and load-bearing only on Windows.

| File                            |                   Before |                                                                             After |
| ------------------------------- | -----------------------: | --------------------------------------------------------------------------------: |
| `core/provider.ts`              |    92.42 % (30 survived) |                 **100.00 %** — 382 mutants, 0 survived, 0 timeout, 0 `NoCoverage` |
| `extension/ExtensionContext.ts` |    90.53 % (38 survived) | **99.01 %** — 379 mutants, 20 recorded aborts, 4 survived (the equivalents above) |
| node, the two files' coverage   |                        — |                                                             100 / 100 / 100 / 100 |
| node, the suite                 | 4 349 cases in 256 files |                       **4 389 cases in 258 files**, 99.73 / 98.96 / 99.92 / 99.73 |

## IT-260 — The wire, stated once instead of three times

**The finding.** The three frame codecs — anti-entropy, bootstrap, heartbeat — each carried their own
copy of "an object, a count, a clock, an entry". Fifty-two of the federation target's 101 survivors were
in those copies, and reading them by kind produced two findings rather than fifty-two:

| The second statement                                        | Where it stood                | Why it could not decide anything                                                                                                              |
| ----------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `typeof x === 'number'` before `Number.isInteger(x)`        | every count in every codec    | `Number.isInteger` answers `false` for every non-number, so the `typeof` clause was the half a mutant could delete without changing an answer |
| `typeof x === 'number'` before `Number.isFinite(x)`         | every duration in every codec | `Number.isFinite` is `false` for `"5"`, `null` and `NaN`; the clause in front of it was a restatement                                         |
| `Array.isArray(parsed)` in three `parse` helpers            | all three                     | a JSON array has no `kind`, no `shardId` and no `entries`, so every caller refused one field by field                                         |
| `x === null \|\| typeof x !== 'object'`                     | clock, entry, digest, leaf    | the same two-clause predicate, four times, each copy scored separately                                                                        |
| `nextAfterKey !== null && typeof nextAfterKey !== 'string'` | the fetch page                | both comparisons that followed it already refused anything that was neither the page's last key nor `null`                                    |

**What was done about it.** The rule is now `wire.ts`: `isRecord`, `isInteger`, `isIntegerAtLeast`,
`isFiniteNumber`, `isCursor`, `readClock`, `readEntry`, `readObject`. The duplicates are gone, so the
denominator shrank as well — 442 mutants became 391 for the three codecs — and every one of the 391 is
killed. A rule stated once is asked once, and the question is now put with a value of the wrong _type_
rather than only of the wrong _shape_: `"5"` for a sequence number, `1e999` for a send time, `0` for a
depth whose leaf count then matches, a `kind` from another family carrying this one's fields.

## IT-261 — The control port, and the third group

**Four copies of one guard.** `shardId === null` stood in front of every `getGroup` call, and a mutant
that deleted one changed nothing: `getGroup(null)` reads the same map with a key no group has. The
resolution is one function now (`liveGroupOf`), and the two survivors it still carries are argued below.

**The tie-break needed a third group.** `held < boundary || (held === boundary && id < reported)` was
asked only with two groups that tie, and with a mutant that drops the _second_ half of the conjunction
the answer of a two-group case is still the lower boundary. Three groups separated the rules; a case
where a later group is _higher_ but sorts _first_ separated the conjunction's first half.

**Two equivalents, and they are the whole remaining list.**

| Mutant                                                               | Why it cannot be observed                                                                                                                                                          |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shardId === null ? undefined : manager.getGroup(shardId)` → `false` | the guarded call reads the same map with a key no group has, and answers `undefined`; making the difference visible would mean making `getGroup` throw on a value its type forbids |
| `id < reported` → `id <= reported`                                   | a map yields each id once, so the two comparisons select the same group on every input                                                                                             |

## IT-262 — The snapshot cursor, and a phase nobody could read

**A value no test could hold the code to.** `transfer.phase = 'done'` was assigned immediately before
the transfer left `inbound`, so `'done'` was never observable — the type no longer carries it. What
replaces it is `pendingChains` in the status: the number of per-transfer chains that have not settled.
A chain that outlives its transfer is a leak every other counter reports as healthy, because the work did
happen and did finish.

**A `try` that hid six guards.** `readResume` validated six fields inside its own `try`, and every
failure returned the same `null` the `catch` did — so a mutant that deleted a guard produced a
`TypeError` the `catch` converted into the same answer. The read now goes through `readAllResume`, which
answers `{}` for a cursor it cannot parse, and the six guards are asked outside it.

**Five survivors remain in `SnapshotBootstrap.ts` (97.92 %, one `NoCoverage` removed by dropping the
unreachable `?? ''` at the call site):**

| Mutant                                                                             | Why it is equivalent or unreachable                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `this.serial.get(id) === chained` → `true`                                         | the second enqueue for the same transfer has already replaced the entry, so the delete removes a promise that is not the one that settled; observable only if two chains for one transfer overlap, which the frame handler's claiming order rules out |
| `if (!path) return null` → `false`                                                 | `readAllResume` answers `{}` for a path that cannot be read, and `{}[peerId]` is not a record                                                                                                                                                         |
| `if (!(peerId in state)) return` → `true`                                          | the write is idempotent and the file's content is unchanged; only the mtime moves, and asserting on an mtime is asserting on the filesystem                                                                                                           |
| `readFileSync(path, 'utf8')` → `''`                                                | an empty encoding throws, the `catch` answers `{}`, and every caller reads a cursor it cannot see as "start from zero" — which is the same answer the mutant produces                                                                                 |
| `parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)` → `true` | an array spread produces `{'0': …}`, which names no peer; every read of it answers `null`                                                                                                                                                             |

## IT-263 — A name the code did not choose

The second CodeQL suite (`security-extended`) opened 25 findings on the tree, and read one at a time
they were four classes. Three of them were the same mistake: **a path or a property name that came from
outside**, used where the code had assumed it chose the name itself.

| Class                          | Count | What it was                                                                                                                                                                                   | What it is now                                                                                                                          |
| ------------------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `js/insecure-temporary-file`   | 16    | fourteen test roots and directories named from a label, a pid or a timestamp under `/tmp`, plus `BackupManager`'s default of `os.tmpdir()` itself                                             | `mkdtemp` where the directory is made; the backup default is a `db-stack-backup-` directory the manager creates on first use, mode 0700 |
| `js/remote-property-injection` | 3     | the control listener's query map was `{}`, so `__proto__=x` reached the prototype chain; the differential worker replayed a corpus into `state[op.key]`                                       | `Object.create(null)` for the query map, a `Map` for the replay state                                                                   |
| `js/file-system-race`          | 5     | `fsyncWAL` and `InstallSnapshotHandler` each asked two or three questions about one path and used the answers as if the file could not change; `replaceFile`'s restore asked before unlinking | open-then-answer (one descriptor, `fstat` on it), `rmSync(..., { force: true })`                                                        |
| `js/file-access-to-http`       | 1     | `push-commit.mjs` sends the commit message it was given to the API                                                                                                                            | unchanged; the file is the developer's own                                                                                              |

**The one that was a product defect.** `BackupManager` had `this.workDir = options.workDir ?? tmpdir()`,
and every artefact is staged as `<snapshotId>.artifact` — a name derived from the snapshot id, inside a
directory every local process can name. A manager built with no options therefore wrote into a shared
directory under a predictable name. The default is `mkdtempSync(join(tmpdir(), 'db-stack-backup-'))`,
created lazily so a manager that never takes a backup leaves nothing, and 0700 so the staging file is
not readable either. `BM.32` asserts the recorded capture destination: not `tmpdir()`, a
`db-stack-backup-` basename, mode 0700, and a second manager gets a different one.

**The query map.** `queryOf` built `{}` and assigned `query[decodeURIComponent(name)]`. A query string
names properties, and `__proto__` on an ordinary object reaches the prototype chain: one request could
write into a shared prototype, or read a built-in function where a filter value was expected. The map is
`Object.create(null)` now, and the case asserts three things at once — the parameter arrives as an own
key, the map's prototype is `null`, and no object gained the key.

**A case that asserted the mechanism.** `AC 38.5` said of a missing WAL: _nothing is opened_. That was
true of `existsSync` followed by `openSync`, and false of the fix, which opens and treats `ENOENT` as the
ordinary state after a truncating checkpoint. The assertion now states the property — one attempt, no
sync, no close, no error line — and a new case makes a permission failure loud, because only `ENOENT`
means "there is no WAL".

**Seven findings remain open, and each is argued rather than fixed.** The eighth — the write in
`S3StorageBackend` — closed with the fixture that fed it: the optional-peer case passed `/tmp/unused` to
`download` to show the refusal happens before any file is touched, and that path was the taint the suite
traced into the write. A relative name says the same thing and has no directory to pre-create.

| Alert                                                                                                           | Why the code is what it should be                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ControlServer.ts:169` (remote property injection)                                                              | the map has no prototype, so there is nothing above it for a name to reach; the case above is the evidence. The query map must be keyed by the caller's names — that is what a query string is — so no rewrite removes the pattern, only the exposure                                      |
| `test-utils.ts:58` (insecure temporary file)                                                                    | the lease is written with `flag: 'wx'`, which fails when the path exists — and a symlink exists — so a pre-created name makes the _claim_ fail and the allocator tries the next port. The directory is keyed by pid on purpose: worker threads of one process must see each other's leases |
| `push-commit.mjs:170` (file access to HTTP)                                                                     | the request body is the commit message the developer passed to the command                                                                                                                                                                                                                 |
| `mutant-edit.mjs:86` (file-system race)                                                                         | re-applying a mutant rewrites the file the report names and restores it afterwards; the read and the write are the operation                                                                                                                                                               |
| `FileAuditStore.test.ts:564`, `AC80-durable-write.test.ts:195`, `replay-mutant.test.mjs:229` (file-system race) | assertions after a removal the test itself performed, and in `AC80` a local `RecordingFileSystem` whose method name the query read as `fs`                                                                                                                                                 |

**The four federation files, re-measured.**

| File                      | Score   | Killed | Timeout | Survived | Uncovered | Error |
| ------------------------- | ------- | ------ | ------- | -------- | --------- | ----- |
| `AntiEntropy.ts`          | 95.21 % | 288    | 10      | 12       | 3         | 0     |
| `DCSplitBrainDetector.ts` | 94.79 % | 199    | 1       | 11       | 0         | 0     |
| `AntiEntropyProtocol.ts`  | 99.12 % | 332    | 6       | 3        | 0         | 1     |
| `cdcAck.ts`               | 97.67 % | 42     | 0       | 1        | 0         | 0     |

The survivor count is the number `2026-10d` recorded, which is the finding: the list did not move. The
seventeen timeouts are the class the node and cluster targets were cleaned of — a counted loop whose
counter is mutated, or a wait whose resolution the edit deleted — and they are not survivors because a
hang is not a wrong answer. The single **error** (`AntiEntropyProtocol.ts:734`) is a mutant the suite
threw under before it could judge, which is a third verdict: the instrument could not ask, and counting
it as either killed or survived would be a claim nobody measured.

**A suite no job runs.** `check-gates` gained the rule the previous iteration's finding implied: every
`test:*` script of `@agentix-e/db-e2e` must be named by a workflow. The match is `run <script>` with a
boundary after the name, because a prefix match would let `run test:cluster` stand in for
`test:cluster-control-plane` — a false pass of exactly the kind the rule exists to remove.

## IT-264 — The third datacenter

Two datacenters cannot tell two facts apart. With one peer, "the outbox is parked" and "the peer is
down" are the same sentence, and a suite that asserts either is asserting the other. A third
datacenter separates them: the queues are per target, so a datacenter that is out parks its own
entries while the other two keep trading, and a datacenter that was absent is caught up by members
that never stopped.

The harness was written for exactly two. `TwoDatacenters` built one cluster per side, named the peer
as a single object, and the gateway process read `cfg.peer`. None of that was a decision — it was the
shape of the first suite — and the fix was not a second class for a third peer: it was to ask the
general question everywhere.

| Where                    | Before                                                                | Now                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spawnGateway`           | passed the configuration through, one `peer` or nothing               | `withGatewayPeers()` folds `peer` into `peers`, refuses both, refuses an empty list, and refuses a repeated node id or address — each of which would make "the other DC" name two datacenters at once |
| `federation-gateway.mjs` | `peers: [ {…cfg.peer} ]`, `targets: [ {…cfg.peer} ]`                  | `cfg.peers.map(…)` in both places: one peer is a list of one, and the process has one shape to read                                                                                                   |
| `federation-dcs.ts`      | `TwoDatacenters`, `east`/`west` fields, `certs = makeCertificates(5)` | `Datacenters`: sides named by the caller, certificates and ports derived from the ring (`makeCertificates(3 + sides.length)`), and `late: ['north']` builds a datacenter without starting it          |
| `waitForConvergence`     | both sides, both views                                                | every side, both views — a convergence check that stopped at two would pass while the third was behind, which is the failure a ring exists to expose                                                  |

**The ring, measured.** Five cases in `e2e/tests/federation-three-dc.test.ts`, over three real 3-node
Raft groups and three gateways: twelve processes, nine sockets, mTLS with mutual certificate
verification.

| Case   | What it asserts                                                                                                                                                                                                                                                                                      |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| boot   | three independent 3-node clusters, each gateway leading its own group, both followers alive in each                                                                                                                                                                                                  |
| AC-F13 | a write in DC-East is committed state in DC-West **and** DC-North — in each local cluster's applied state and in each federation store                                                                                                                                                               |
| AC-F14 | with DC-North stopped, East↔West keep trading; East's queue for North is the only one holding (`pending['dc-north-gw'] > 0`, `pending['dc-west-gw'] === 0`, no dead letters); when North returns it converges **without anything else being restarted**, including the key written before the outage |
| AC-F15 | each gateway holds a link to both of its peers (`peersConnected === 2`, `connectedPeers` naming both) — the structural difference from a pair                                                                                                                                                        |
| AC-F16 | three concurrent writes to one key, one per datacenter, converge to a single value in all three clusters and all three federation stores; the assertion is agreement, not which clock won                                                                                                            |

The job is its own CI entry (`e2e-federation-three-dc`), and `check-gates` would have refused the
iteration if it were not: the previous iteration's rule reads every `test:*` script of
`@agentix-e/db-e2e` against the workflow text, so a suite that exists and is never run is a finding
rather than a green run. That is the rule doing its job on the first suite written after it.

## IT-265 — The guards nothing could reach

The four federation files the previous iteration re-measured stood at 96.70 % with 27 survivors. Read
one at a time, the survivors were not twenty-seven questions: they were **seven statements the code
made twice**, and the second copy could not be falsified. Deleting the copy is not a test; it is the
fix — the same finding this project has made three times now, one level further in.

| Where                              | What it said twice                                                            | Why the copy could not fire                                                                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AntiEntropy.highest()`            | two guards for the empty string, copied from `lowest()`                       | `''` sorts before every key, so `'' <= b` and the comparison already answers `b`. Only `lowest()` needs them — there the empty side would win                                              |
| `DCSplitBrainDetector.stop()`      | `expiredDcs.clear()` beside `remoteHeartbeats.clear()`                        | the set is read only for a datacenter in `remoteHeartbeats`, and the arrival path deletes the id before recording a chain                                                                  |
| `cdcAck.parseAck()`                | `typeof body === 'object'` beside `body.ok === false`                         | `"done".ok`, `(7).ok` and `false.ok` are all `undefined`, so a primitive answers the same question; `null` is the only value that has to be named, because reading a property of it throws |
| `AntiEntropyProtocol.sendPushTo()` | a guard for an empty bucket beside `sendPush(…, [])`                          | an empty list runs no iteration and sends no frame, so the guard and the call answer identically                                                                                           |
| `AntiEntropy.bucketPrefix()`       | `?? '0'` for a nibble `MAX_DEPTH` already bounds                              | `charAt` past the end answers the empty string, which parses to `NaN` and shifts to a zero bit                                                                                             |
| `reasonOf` ×4                      | one `err instanceof Error ? … : String(err)` in three modules and once inline | the inline copy ran on a timer, where its non-`Error` branch was reachable by nothing a suite could drive. It is one module now, with one case that pins both shapes                       |

**What the tests were missing.** Fifteen mutants were reachable and nothing asked about them. They are
asked now in the three places the answers belong, rather than in a new file about mutation testing:

| Case                                                                            | The question                                                                                                                                                   | File                                 |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `parseAck` on `null`, `"done"`, `7`, `{"ok":false}`, `{"ok":false,"error":{…}}` | what a confirmation may say, and what a refusal without a reason says                                                                                          | `IT264-the-edges-of-a-bucket`        |
| `findDiffRanges` on a node with one child                                       | the walk follows the child that exists instead of calling the parent a leaf; every node `buildTree` makes has two children or none, so only a caller could ask | same                                 |
| the sweep timer's `unref()`, and `stop()` before `start()`                      | a background sweep must not hold the process open, and a stop with no timer must not clear one                                                                 | same                                 |
| the `'lww'` strategy, by name                                                   | the resolver is told which policy the caller wanted rather than assumed to know                                                                                | same                                 |
| a summary answered for a bucket that emptied in between                         | the inbound repair path, where the sweep's own guard had been asked but this one had not                                                                       | `IT220-antientropy-protocol-mutants` |
| two peers diverged while this datacenter never spoke                            | the winner loop visits its own id with no chain, and the guard is what keeps it from reading one                                                               | `DCSplitBrainDetector.divergence`    |

**Measured twice on the same commit** (the second run to confirm the first was not a scheduling
artefact — identical numbers).

| File                      | Before      | After       | Killed  | Timeout | Survived | No coverage | Error |
| ------------------------- | ----------- | ----------- | ------- | ------- | -------- | ----------- | ----- |
| `AntiEntropy.ts`          | 95.21 %     | **98.68 %** | 290     | 8       | 3        | 1           | 0     |
| `DCSplitBrainDetector.ts` | 94.79 %     | **95.24 %** | 199     | 1       | 10       | 0           | 0     |
| `AntiEntropyProtocol.ts`  | 99.12 %     | **100 %**   | 328     | 7       | 0        | 0           | 1     |
| `cdcAck.ts`               | 97.67 %     | **100 %**   | 38      | 0       | 0        | 0           | 0     |
| **four files**            | **96.70 %** | **98.42 %** | **855** | **16**  | **13**   | **1**       | **1** |

**The thirteen that remain are argued, not deferred.**

| Mutant                                                                 | Why it is equivalent                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lowest` / `highest`: `<=` → `<`, `>=` → `>`                           | the two keys are equal in the only case the operators differ, and then both branches return the same string                                                                                                                                                                                                  |
| `hashEntries`: `hasher.update(prefix)` deleted                         | no digest `buildDigest` produces can tell the two apart — a key's bucket is a function of the key, so two buckets cannot hold the same entry set. Kept because removing it changes every root a peer compares against, and the comment above it now says that rather than the stronger claim it used to make |
| `DCSplitBrainDetector` 184: the chain starts as `['Stryker was here']` | the junk entry is pushed out of the last-three window before the heuristic is asked, and inside it reads as `undefined` — "not advancing", the same verdict as a chain too short to judge                                                                                                                    |
| 192 ×2: the trim runs at the boundary                                  | `splice(0, chain.length - max)` with `length === max` removes nothing, and with `length < max` the count is negative and also removes nothing                                                                                                                                                                |
| 317: `dcIds.length < 2` → `false`                                      | with one chain the pair loop has no pairs to visit, and the `divergedDcs.size >= 2` check downstream is the same answer                                                                                                                                                                                      |
| 322: `i < dcIds.length` → `i <=`                                       | the extra iteration reads `dcIds[len]` → `undefined` → no chain → no pair comparison; the verdict is the one the loop already had                                                                                                                                                                            |
| 350 ×2: `chain.length > 0` → `true`, and `>= 0`                        | the chain is never empty here (a chain is created with its first heartbeat) and a length is never negative, so both clauses reduce to the `chain` check                                                                                                                                                      |
| 354: `compareHLC(…) > 0` → `>= 0`                                      | `compareHLC` breaks a `wallTime`/`logical` tie by `nodeId`, and the two sides carry their own `dcId` — deliberately, per the comment above it — so it cannot return zero for two different datacenters                                                                                                       |
| 376 ×2: the losing-set filter dropped                                  | the winner's key is written twice with the same event, and a map has one value for a key                                                                                                                                                                                                                     |
| `AntiEntropy` 251: the timer's `catch` body emptied                    | `syncAll` catches per peer and does not reject, so the outer catch guards an unhandled rejection rather than a path an input reaches                                                                                                                                                                         |
| `AntiEntropyProtocol` 733: `settle()` without its waiter guard         | both call sites check the waiter first and `stop()` iterates the keys it is settling; the guard is what a third caller would need                                                                                                                                                                            |

**Sixteen timeouts and one error, and neither is a survivor.** A timeout is an edit that stopped a loop
counter advancing or deleted the resolution of a wait — the runner abandoned it rather than judging
it, and a hang is not a wrong answer. The error is `AntiEntropyProtocol.ts:733`, where the mutant
throws before the suite can judge: the instrument could not ask, which is a third verdict, and
counting it as either killed or survived would be a claim nobody measured.

## IT-266 — Two restores, one directory

CI found this one. `Coverage (packages/node)` failed `Section 5: Concurrent BackupManager >
Concurrent restore + prune` on a loaded runner with `expected false to be true` — one of five
concurrent `restoreFromSnapshot` calls reporting `success: false`. The suite had passed on every
previous run, which is the signature of a race rather than of a regression.

**The race.** `readDirectoryArtifact` empties the destination and then writes it, because replacing
is the contract: merging leaves keys the snapshot never had, and a replica that keeps them diverges
from the cluster it is about to rejoin. Two extractions into one directory therefore interleave in
the worst possible place — the second `rm` deletes files the first is still writing. The first then
fails on a file that existed a millisecond earlier, with a message about a missing file, and the
unluckier ordering leaves a directory holding some of each snapshot while both calls report success.
Two green results against a state that is neither input is silent corruption, and it is the reason
this is a defect rather than a flaky test: the test asserted the right property, and the product did
not have it.

**The fix** is one queue, keyed by the destination as the caller named it — `oneAtATime` in
`backupArtifact.ts`. The key is the destination string on purpose: two managers restoring into one
directory are making the same mistake as one manager calling twice, and they meet in the same place.
The map holds the _settled_ promise, so an extraction that arrives while another is failing chains
onto a rejected promise it does not inherit — a destination lock that stored the live promise would
turn one corrupt artefact into a directory that can never be restored again, and a failure that
outlives its cause is worse than the failure. The entry is cleared by the last caller only, so a
third extraction that arrived during the second is not deleted out from under itself.

**The test asserts the property, not the message** (`IT264-one-restore-at-a-time`). Two artefacts —
one of 160 files at 64 KB, one of three small files — extracted into one destination: both settle,
and what is on disk afterwards is exactly the second one, file for file. The big artefact is what
makes the window real without a stub or a timer: writing it takes long enough that an unsynchronized
second extraction lands in the middle of it. Reverting the queue makes the case fail with
`ENOENT: no such file or directory, mkdir …/restore` — the same failure CI reported, reproduced
locally and deterministically. A second case proves the queue does not poison: a corrupt artefact is
refused, and the next extraction into that destination succeeds.

**What this says about the gate.** The stress suite that caught it asserts five properties at once
and had been green for months; nothing in it was wrong. What was missing was a case whose window is
wide enough to fail on a slow machine _and_ a product guarantee that the window cannot be entered.
Both exist now, and `backupArtifact.ts` is a candidate for the mutation target list — it is the
artefact codec, and its refusals are currently judged only by the four suites that happen to import
it.

## IT-267 — The storage answered the same question three times

`SqliteStorage.ts` is the only file in this repository whose failure mode is a silently corrupted log,
and it carried 42 mutation survivors at 92.29 % — the largest single file left in any target. Read one
at a time they were not forty-two questions. Twenty-six of the mutants stopped existing, because the
statements that produced them were the same rule stated twice, and **the score moved from 92.29 % to
98.24 % with nine survivors left to argue** (501 killed, 1 timeout, 0 uncovered).

**What was said twice.**

| Where                                             | What the second copy was                                                                     | Why it could not be falsified                                                                                                                                     |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stats()`                                         | four statements the class already had accessors for                                          | `MIN()`, `COUNT(*)` and the last row each answer "zero" for an empty table, and the accessors already said so; the fourth — `stmtLastTerm` — had no reader at all |
| `initialState()`, `stats()`, `getSnapshotIndex()` | three copies of "is the row there, is it JSON, what is it"                                   | a guard dropped by a mutant threw inside the adjacent `try`, which answered `undefined` — the same answer                                                         |
| `getLogsSince()`                                  | `if (fromIndex > lastIndex) return []`                                                       | the range query answers nothing for an empty range                                                                                                                |
| `open()`                                          | `existsSync` before `mkdirSync({ recursive: true })`; `handle?.close()` inside `if (handle)` | a recursive mkdir is already idempotent, and the handle had just been proved non-null                                                                             |
| `scheduleGroupCommit()`                           | `clearTimeout` + `groupCommitTimer = null` before an immediate flush                         | the timer it cancelled fires into an empty queue, where the flush returns without touching the disk                                                               |
| `flushGroupCommit()`                              | `let batch = []` outside the mutex, assigned inside                                          | the value outside the mutex was one no caller could ever see                                                                                                      |
| `initStatements()`                                | `if (!this.db) return`                                                                       | its only caller has just assigned the handle                                                                                                                      |

The shared helper is the finding rather than the tidying: `meta<T>(key)` answers "absent" for a row
that is missing and for a row that is not JSON, which is what all three callers already did with their
`catch` blocks. Three copies of a rule with an unreachable guard became one copy with a reachable
optional chain — and the optional chain is a mutant a test can kill, which the guards were not.

**What was reachable and unasked.** An open that never got a handle (the counter must not move); a hook
that throws `null` (rethrown as itself, not described); an error carrying a code that is not SQLite's
(handed back untouched); a unit of work that is one sync and never checkpoints inside its own
transaction; a nested unit; a unit that threw; two group-commit callers inside one window; the timer
armed before a full batch; an empty database through `stats`, `getSnapshotIndex`, `initialState` and the
accessors; `persistReady` with nothing in it; `compactLogs` with no pre-truncation hook; and `isOpen`.
The transaction cases needed a different instrument from the obvious one: `fsync()` inside a write
transaction is refused by SQLite, the refusal is **logged rather than thrown**, and the final sync of
the unit still happens — so the count of checkpoint files is identical with and without the batch flag,
and the assertion that discriminates is "a successful unit of work logs no failure". That was measured
before it was written: with the flag removed by hand, three writes inside one unit produce three
`[SqliteStorage] fsync failed: database table is locked` lines.

**The nine survivors, argued.**

| Survivor                                                                    | Why no test can see it                                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `close()`: the checkpoint's `try` emptied, and `'PASSIVE'` replaced by `''` | closing the last connection checkpoints and truncates the WAL by itself; an emptied body or a malformed pragma (whose failure the same `catch` swallows) leaves the same bytes in the same files                  |
| `scheduleGroupCommit()`: `if (!groupCommitTimer)` forced true               | the replaced timer has the same callback and the old one stays armed, so the flush still happens at the earlier deadline; the only difference is how many `Timeout` handles exist inside a ten-millisecond window |
| `commitTimer.unref()` removed                                               | it decides whether a pending ten-millisecond timer keeps the _process_ alive, which no assertion inside a running process can observe                                                                             |
| `stats()`: its own `if (!this.db) throw` forced false                       | the first accessor that needs the handle throws the same `Database not open`; the guard states the precondition, it does not change the answer                                                                    |
| `compactLogs()`: `target > 0` forced true, and forced to `>= 0`             | with the configured target at zero, `min(snapshotIndex, lastIndex - 0)` deletes exactly the rows `truncateLogsBefore(snapshotIndex)` deletes — the entries beyond the snapshot survive either way                 |
| `meta()`: `if (!buf)` forced true                                           | `buf.toString()` on `null` throws inside the `try` two lines below, which returns `undefined` — the guard's answer                                                                                                |
| `meta()`: its `catch { return undefined }` emptied                          | falling off the end of the function returns `undefined` anyway                                                                                                                                                    |

**The one timeout.** A mutant that makes `runAtomically`'s guard always throw is reported as a timeout
rather than a failure: one suite that calls it retries on a storage failure instead of surfacing it, so
the mutant deadlocks the run rather than failing a case. That is a fact about the retry path, not about
this file, and it is recorded in `mutation/timeouts.json` with the run that produced it.

## IT-268 — The guard knew a call by its name

Issue #3 was one sentence with a measurement attached: an extension whose only mention of the core package
was `load('@agentix-e/db-node/core')` started, built its own `ProviderRegistry`, and reported
`distinct: true`. The specifier was there the whole time. What the guard could not see was the callee —
`findCoreImport` decided by the two tokens before the literal, `require(` or `import(`, and `load(` is
neither.

| Shape                                | Before  | Why the scanner missed it                    |
| ------------------------------------ | ------- | -------------------------------------------- |
| `createRequire(__filename)`          | loaded  | the token before `(` was `load`              |
| `const req = require; req('…')`      | loaded  | the token before `(` was `req`               |
| `require.resolve('…')`               | loaded  | the token before `(` was `resolve`           |
| a direct import, a bridge, backticks | refused | the only three shapes the scanner was taught |

**The rule that replaces it is about reach, not spelling**: a literal whose _whole value_ is the core package
or a subpath of it is a finding wherever it stands, because the module holding it can hand it to anything.
Import position still decides one thing — whether the graph walk follows the literal — which is why
`scanModule` returns both lists from one pass instead of two functions that could disagree.

The narrowing matters as much as the widening. `logger.warn('extensions must not import @agentix-e/db-node')`
is prose: a sentence _containing_ the name is not a literal equal to it, so it loads. `@agentix-e/db-node-compat`
is a different package. A mention in a comment is skipped. What is refused is a string the module could pass
to a loader, and the boundary is stated where it is drawn: a specifier computed at runtime
(``load(`@agentix-e/db-node/${part}`)``) is out of scope for every scanner, and the guard runs before
evaluation so the module never gets to compute it.

`CoreImport.via` exists so the refusal can say which repair applies — `imports '…'` is removed, `names '…' as
a bare string` is usually a value that should have come from the context. Two sentences, because they are two
conversations with the extension author.

**Measured both ways.** With the rule in place, the three new e2e shapes are refused with the file, the
specifier and the code, and none reports `E_LOADED`. With the rule reverted to the old conditional and the
package rebuilt, the same suite reports **3 failed / 18 passed** — the three shapes, and nothing else.

**Two capabilities the same measurement asked for.** Issue #3 also asked for a deployment that can refuse a
store it cannot share, and for a transport that can push what a store believes:

| Addition                        | Claim it makes                                                                                         | Measured by |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------- |
| `storePolicy: 'require-shared'` | a member whose store is process-scoped is refused before the first `activate`, with its own error code | S16a, S16b  |
| `MirroredStore.snapshot()`      | one row per key, with the stamp that decided it; a tombstone is a row                                  | S17a, S17b  |

S16 runs three real processes over mutual TLS, each booting through `startExtensionHost` with the same
`memberOf` declaration S14 uses, and every one of them is refused with `E_SHARED_STORE_PROCESS_LOCAL` naming
the member and the cluster; the positive control — the same policy, a `MirroredStore` — starts and grants 60
once. S17 puts a loser on the shared volume the way a real deployment does — a writer that was behind
re-putting the row it still holds — and then shows the two lists a transport can send: the location holds
`dc-a@1000`, both stores believe `dc-b@2000`, and one tick from that state converges with **zero** refusals
and no second round.

**Numbers.** node **4 393 → 4 422 cases** in 259 → 262 files; coverage 99.73 / 99.73 / 99.92 / 98.93
(statements / lines / functions / branches). e2e: `extension-shared-deps` 17 → 21, `extension-cluster` 4 → 6,
`extension-federation` 5 → 7. The federation timeout proofs were re-recorded against the current report —
16 timeouts read and resolved (6 failed, 10 stuck), 13 stale entries pruned: a proof that names a line that
moved is a claim about code that no longer exists.

## IT-271 — A snapshot had a sender and no receiver

IT-270 shipped `snapshot()` and called the replication story done. It was half a protocol. The end-to-end
suite proved the gap by working around it: to make two datacenters converge, the harness built `$novadb.row`
envelopes from the peer's rows and wrote them into the shared volume by hand, then hydrated again. That run
proved the envelope was readable. It said nothing about the question a receiver actually asks — does a store
apply a _peer's_ rows by the rules it applies to its own? — because the harness, not the store, was deciding.

`adopt(rows)` answers it, and the design decision is that it answers with no rule of its own. The refusal
path in `#accept` was lifted into `#decide`, and both entries now call it:

| Entry             | Where the row comes from                 | Why it is the same function                    |
| ----------------- | ---------------------------------------- | ---------------------------------------------- |
| `#accept(key, v)` | the backend — `load`, the feed, a repair | it decodes the envelope and hands the row over |
| `adopt(rows)`     | another store — a transport carried it   | it hands the row over directly                 |

Two procedures would have been two answers to "which of these writes wins", and two answers drift. The
symptom would not be a failing test; it would be one key flipping between two sites on every tick, which
reads as a transport fault and is not one. There is no way to keep two copies of a comparison in agreement
except by having one copy, so the private step is the whole of the guarantee.

Four consequences follow from the row being a _peer's_, not the backend's, and each is a case:

| Rule                                        | Why it is not optional                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| an adopted row is forwarded to this backend | it arrived from outside the cluster; the other members learn of it only through the backend     |
| forwarded under the sender's stamp          | a stamp describes a write, and re-stamping would claim an order nobody performed                |
| the clock observes that stamp               | a site whose wall clock is behind would otherwise issue a losing stamp and go quietly read-only |
| a stamp-less row is adopted, not forwarded  | it has no order for its sender either; inventing one puts an unorderable row on the wire        |

**Measured both ways.** With `adopt` deciding for itself — every row applied — the new suite reports
**17 failed / 19 passed**, and the two survivors are the empty-list case and the "stamp-less row is not
forwarded" case, which that mutation does not touch. With only the forwarding guard removed, exactly **1**
case fails: the one that says an unstamped row must not reach the backend. A test that fails for a whole
family of reasons is not evidence about the reason you changed.

**What the e2e suite learned to count.** S17b used to assert `adopted: 1` — the number the old harness
counted, which was rows _re-put_, not rows _applied_. Under `adopt` that number is `0`: every row a's belief
carried was one b already held, so there was nothing to apply. The interesting number is the one the two
transports differ in, so the harness now counts conflicts by origin:

| Counter           | Question it answers                                               | S17b |
| ----------------- | ----------------------------------------------------------------- | ---- |
| `peerConflicts`   | did the peer send a row this site had already superseded?         | 0    |
| `repairConflicts` | does this site's own volume hold a row it had already superseded? | 1    |

Zero and one, and the split is the argument: pushing a belief costs the receiver nothing when the belief is
current, while the volume still carries S17a's loser and read repair removes it in the same tick. The single
combined number IT-268 recorded (`zero refusals`) was measuring the harness's hand-written envelope, not the
receiver; it is superseded by these two.

**Numbers.** node **4 422 → 4 442 cases** in 262 → 263 files; coverage 99.73 / 99.73 / 99.92 / 98.93
before, 99.73 / 99.73 / 99.92 / 98.98 after — the added code is a forwarding loop and a decode, and the
branch that moved is the one the comparator gave up. `shared-store.ts` itself reads
**100 / 100 / 100 / 100**. e2e: `extension-federation` stays at 7 cases; S17b's assertion changed from a
count of writes to a count of decisions.

## IT-272 — The queue published a row nobody wrote

IT-271 gave `adopt` the store's one decision procedure and left the write path alone. The write path had a
question of its own that no test asked, because every test flushes before it does anything else: **what does a
queued write publish when the key is superseded before the flush?**

`set` returns the store, so the backend call is queued, and the closure it queued read the cell **at flush
time** while taking its stamp from the write. With nothing else touching the key those two moments agree, and
the arrangement looks like a feature — the comment said so, "a row replaced while the queue was waiting should
reach the backend as the row it is". One shape separates them, and it is a shape the store now supports on
purpose: `adopt` applies a peer's row between the write and the flush. The row that reached the volume then
carried the _peer's value_ under _this store's older stamp_ — a pair no store ever held.

That is not a cosmetic mislabel. Two consequences, both observable, and the second one is the one that matters:

| Who reads the volume              | What it inherits                             | What happens next                                                   |
| --------------------------------- | -------------------------------------------- | ------------------------------------------------------------------- |
| a peer, between the two writes    | the value with a stamp that never carried it | it accepts an order nobody performed                                |
| a peer that boots from the volume | a stamp below the one that decided the key   | its own next write loses to a row it never saw — silently read-only |

The fix is one method rather than six closures: `#enqueuePut` builds the row when the write is made, so the
stamp and the value travel together. Six call sites became one — `set`, `delete`, `clear`, the boot push-back
in `hydrate`, `adopt`'s forward and the read repair — which is also the reason the bug existed in six places.

**Measured three ways.** The new suite states the three shapes that separate the two arrangements, and each one
fails against the old implementation: the superseded write publishes the winner's stamp (**not** `b-wrote` at
`1000`), two writes in one tick publish two rows (`first` then `second`, not `second` twice), and a peer that
read the volume between the two writes sees `a-wrote` at `1000` — a row its sender actually issued.

The end-to-end block is the part the unit suite cannot state: **two datacenters with two backends.** S13–S17
give both sites one shared volume, which is the right model for the backend they replicate onto and answers
nothing about what a site learns from a _peer_. S24 gives each datacenter its own directory, so the only way a
row crosses is one mTLS request, and adds a third process that boots afterwards on the receiver's directory:

| Case | Claim                                                                      | Number it reads                            |
| ---- | -------------------------------------------------------------------------- | ------------------------------------------ |
| S24a | a write reaches one site's volume and not the other's                      | `beliefB` empty, `volumeB` empty           |
| S24b | an adopted row is applied and forwarded under the **sender's** stamp       | `adopted 1`, volume `wall 1000 by dc-a`    |
| S24c | a third process reads the forwarded row, and who wrote it, from the volume | `rows['row:lease'] = 'dc-a'`               |
| S24d | the adopting site's next write outranks the stamp it adopted               | `1000/1 by dc-b`, and `dc-a` accepts       |
| S24e | a second tick from a caught-up peer costs one request and no write         | `adopted 0`, zero conflicts of either kind |

S24d is the case the whole block exists for: `dc-b` is started at wall 500, half of the stamp it adopted, so
its next stamp has to come from the counter — and with `clock.observe` removed, exactly S24d and S24e fail.

**A plan item that the artifacts no longer support.** The roadmap's second item was "the retry path that turns
a storage failure into a hang — IT-267's one `Timeout`". The report now on disk records
`SqliteStorage.ts` as **502 killed / 9 survived / 0 timeout**, and `mutation/timeouts.json` has no entry for
it; `resolve-timeouts --check --target cluster` agrees in both directions (_0 Timeout verdict(s)_, and the
three proofs it lists as stale belong to `RaftTcpTransport.ts`, from an older single-target run). There is no
`Timeout` left to explain, so the item is struck rather than carried — a plan that keeps a defect nobody can
reproduce is a plan that spends its next iteration on nothing.

**Numbers.** node **4 442 → 4 448 cases** in 263 → 264 files; coverage 99.73 / 99.73 / 99.92 / 98.98 before and
after, `shared-store.ts` **100 / 100 / 100 / 100** both times — the fix moves where a row is built, not whether
a line runs. e2e `extension-federation` **7 → 12 cases**; the job that runs it is now named for the whole file
(S13, S17, S24).

## IT-273 — A decision is not a row

IT-271 and IT-272 made the store agree about **values**: a snapshot carries a belief, `adopt` decides it by the
one procedure `hydrate` uses, and the queue publishes the write it was made with. Every one of those is about
two writes to one key, ordered by a stamp. Issue #4 then measured the thing that ordering cannot do.

Three members of a cluster, one `MirroredStore` over one shared location, and a budget of 60 written the way the
extension README recommended writing a shared row:

```js
const taken = Number(context.store.get("quota:taken") ?? 0);
const granted = Math.max(0, Math.min(n, 60 - taken));
context.store.set("quota:taken", taken + granted);
```

| Phase                         | Requests              | issued  | ledger   | conflicts |
| ----------------------------- | --------------------- | ------- | -------- | --------- |
| sequential, stale cells       | 20 × 4, one at a time | **80**  | 40/40/40 | 0/1/1     |
| sequential, `hydrate()` first | 20 × 4, one at a time | 60      | 60/60/60 | 1/1/0     |
| concurrent, stale cells       | 60 × 3 at one instant | **180** | 60/60/60 | 0/0/0     |
| concurrent, `hydrate()` first | 60 × 3 at one instant | **180** | 60/60/60 | 0/0/0     |
| concurrent, leader only       | 60 × 3                | 60      | 60/60/60 | 0/0/0     |

Two facts, and they are not the same fact. `get` is a **cell read** — refreshed by `hydrate`, by the feed and by
this process's own writes, and never by `get` itself — so a second member decides on the value it booted with.
And even with a fresh read, three members each compute `60` and each write `60`: the register does what a
last-writer-wins register does, picks one of three equal values, and **reports no conflict**, because
`#noteConflict` fires when two _values_ disagree and three decisions that compute the same number are one write
to a register. Convergence is not exclusion, and the only alert a deployment could have raised is silent in
exactly the case that matters.

**The design.** A port rather than a lock service, because the ask is one ordered decision per budget:

- `IDecisionLog` is `read` and `compareAndSet(key, expect, next)`. `expect` is a **value**, not a predicate,
  because the implementations that matter are across a wire and a predicate cannot travel. Atomicity is the
  implementation's obligation and it is stated as one: two overlapping calls may not both see the same `expect`
  and both apply.
- `MirroredStore` takes the log as `log` and defines `decide` **only** when it has one. The capability _is_ the
  method: the boot policy reads `store.decide !== undefined`, so there is no second spelling of "this store can
  order" that could disagree with the one the caller uses.
- `decide(key, compute)` reads through the log, computes here, compares and sets there, and retries the whole
  cycle on a lost comparison up to `decisionAttempts`. `compute` is called again with the winning value, which
  is why it must be a function of its argument: a `compute` that read `get` would decide from the cell while
  being compared against the log, and the two would agree only until the first member wrote.
- `{ applied: false }` is an outcome. A log that _cannot_ order — a follower, a site with no route — throws
  `code: 'E_NOT_ORDERED'`, which the store rethrows as `DecisionNotOrderedError` carrying the key and the cause.
  It never substitutes a local order, because a local order is the defect above spelled with more confidence.
- `storePolicy: 'require-decisions'` refuses a boot whose store has no `decide` with
  `E_SHARED_STORE_NOT_ORDERED`, before the first `activate`. `'require-shared'` stays as the weaker gate: it
  refuses a process-scoped store, which fixes the row and not the decision.

**The cases that tell the two apart.** The unit suite's first case is the one that fails if `decide` ever reads
the cell: the log holds `100`, the process holds `7`, and a decision of `+4` must answer `104`. The second is
the budget itself — two concurrent grants of 60 over one log — and it asserts the **comparison log** as well as
the total: `undefined -> 60`, then the loser's proposal refused against a value it never saw, then its retry at
`60 -> 0` with the second client told it granted nothing. That middle line is the 180 issue #4 measured,
visible as a lost compare instead of a converged row. Three further cases state the refusals: `E_NOT_ORDERED` as
a typed error that keeps the cause, a transport failure that is **not** relabelled as a refusal to order, and
an attempt budget that ends in `{ applied: false, value: <winner> }` rather than in a hang.

**What is not claimed.** A decision is not written back as a row: the log is the source of truth for a decided
key, and mirroring the value into the cell would make two members' cells agree by accident and disagree for
real. A general distributed lock is out of scope — the ask is one ordered decision per budget. And the guard
against a dependency that imports the core package and hands the extension an object stays a different control,
which is the next iteration's subject.

## IT-274 — The guard reads the reach, not the spelling

IT-268 taught the scanner to treat any literal equal to the core package's name as a reach, because deciding by
the two tokens before it missed a renamed callee. That closed issue #3 and opened the pair issue #4 measured, in
separate processes with real TLS between them:

| The extension does                                    | IT-268's answer | What a deployment got                                |
| ----------------------------------------------------- | --------------- | ---------------------------------------------------- |
| `load(['@agentix-e', 'db-node'].join('/') + '/core')` | admitted        | `ownHas: true`, `hostHas: false` — a second registry |
| `() => ({ peer: '@agentix-e/db-node' })`              | refused         | an extension that imports nothing fails to boot      |

Two directions of the same defect, and neither is a hole in the scanner's implementation: **text matching can
only approximate a contract about reach.** A name assembled from four literals is not any literal, and a bare
string a module never resolves is not a reach. So the enforcement moved to the one place where the question is
decidable — the moment a module is resolved.

**The design, in two halves.** `guardReach` patches `Module._resolveFilename` for the duration of one load and
puts Node's own resolver back afterwards; every CommonJS spelling goes through it, including an assembled name,
`createRequire`, an aliased binding and `require.resolve`. `findCoreImport` keeps the static half, because an
ESM `import` statement is resolved by a different loader the runtime guard cannot see, and a literal in import
position is visible before evaluation — which is where a refusal is cheapest. `CoreImport.via` says which fired
(`specifier` or `reach`), and `ExtensionLoadError.reach` carries the answer structurally, so a caller and a
suite do not parse prose.

Three properties the cases pin, and each one is a way the arrangement could be wrong:

- **the reach is refused where it stands**, not after the module ran: a fixture that writes a marker after the
  `load` call never writes it, because the resolver threw;
- **a reach inside `activate` is still a reach**, and is reported as `E_EXTENSION_IMPORTS_CORE` rather than as a
  failed activation — the extension ran, and what it did was reach;
- **the resolver is put back**, so the host's own imports are unaffected, and two overlapping guards do not
  disarm each other (the counter, not a boolean).

**And the cost of the other half.** `coreMentions` stays as what a scanner can honestly see — an observation —
and stops being a verdict. `ExtensionSharedDeps`' S15a–S15c changed from "names the package as a bare string" to
"resolved the package at run time", because the mechanism changed and the sentence with it; a suite asserting
the old sentence would be asserting a rule the product no longer has.

**What is not claimed, in the one place a reader will look for it.** An ESM `import()` whose specifier is
computed at run time — `await import(scope + '/core')` in a `.mjs` extension — is out of scope. Node offers no
per-load ESM hook that can be removed again: `module.register` is process-wide and permanent, and a permanent
hook would refuse the host's and the other packages' legitimate imports for the life of the process. The
contract is stated as it is — "no import statement, and no CommonJS resolution at any spelling" — and the
mitigation for the remainder is a manifest capability, not a better grep.

**Measured across processes.** S29 asks the guard's two directions from one list — `GUARD_FIXTURES`, where each
entry states `expect: 'refused' | 'admitted'` — and S30 asserts _which_ guard fired for each: `reach` for the
assembled name and for the reach inside `activate`, `specifier` for the literal import, and nothing at all for
the extension that returns the name as data. The fixtures are real `npm pack` + `npm install` trees, and the
answers come from a child process over mutual TLS, because the question is about resolution and an in-process
stub cannot perform a resolution.

**Found by the job that decides, not by the machine that approved.** One of the ten cases asserted that
`load('@agentix-e/db-node/extension')` does not throw. That is true on a checkout where `pnpm build` has run
and false on the unit job, which builds nothing: the runner reported `MODULE_NOT_FOUND` for
`dist/extension/index.js`, a red that named the test rather than the assumption behind it. The case now
asserts what the guard decided — the refusal is not `CoreReachError` — and says nothing about whether the
target exists. `check-gates` rule 16 refuses the shape, from a syntax tree rather than a pattern: `IT-268`
keeps an extension's own source inside a template literal, where the same lines appear and nothing is called.

## IT-275 — One budget, three members, one ordered decision

IT-273 added the port and the policy; this iteration is the measurement issue #4 asked for, in the shape
issue #4 used: **separate processes, real TLS, and the number the deployment issued.**

The suite installs an `IDecisionLog` as its own process behind mutual TLS — `read` and `compareAndSet` are two
POSTs — and gives each member its own directory. That last decision is the one that makes the measurement
mean something: with a shared volume, "60" could also be explained by every member reading the same row. With
one directory each, the only thing they share is the log, so an ordered decision is the only explanation for
the answer.

| Case | Ask                                         | Answer                                                               |
| ---- | ------------------------------------------- | -------------------------------------------------------------------- |
| S25  | three members, three grants of 60 at once   | **60 issued**, ledger 60, at least one caller contended              |
| S26  | twenty sequential grants of 4, no `hydrate` | **60 issued** (20 × 4 is 80), every decision applied                 |
| S27  | a member requiring decisions with no log    | refused at boot: `E_SHARED_STORE_NOT_ORDERED`, naming `IDecisionLog` |
| S28  | two sites, one link, 60 each                | **60 issued**: the second site is told it granted 0                  |

S25 is the case the whole effort exists for. Remove the log and each member computes 60 from its own cell and
writes 60: the same three processes issue **180** and no store reports a conflict. S26 is the second half of
issue #4's finding: with the same twenty requests, a `get`-based read-modify-write issued **80** because the
second request decided on the value the first had already superseded. S28 is the federation claim at the
decision layer — the two sites share no directory and no cell, only the link — and it is what turns "one budget
per datacenter" into one budget.

**Two details worth recording, because both are ways this measurement could have lied.**

The first is the log's comparison of _absence_. `expect` crosses the wire as `null` and the log holds
`undefined`, and `JSON.stringify` of the two is not the same string — so the first comparison on a key was
refused, which is exactly the comparison a budget makes. The harness now compares through one canonical
spelling. The second is the ledger: S25, S26 and S28 each get their own log process, because a shared ledger
would make "60" an arithmetic coincidence rather than a claim.

**What this does not yet claim.** The log in these cases is supplied by the harness, which is the point of the
port — `IDecisionLog` names no transport. A consensus-backed implementation belongs to `packages/cluster`
(over the existing Raft group) and its federation counterpart to `packages/federation`, and until those ship the
product's answer to "where does ordering happen" is "wherever the deployment already has a replicated log". The
gate that keeps this honest is rule 15: a harness that implements an ordering or adoption port and no suite
spawns is a failure, so the cases above cannot quietly stop running.

## IT-276 — The log that was missing, and the three processes it now answers for

IT-275 ended by naming what it could not claim: the decision log in its cases was supplied by the harness,
because `IDecisionLog` names no transport. This iteration ships the implementation that claim was waiting
for — in `packages/cluster`, over the group that already replicates everything else — and measures it three
times over, at three distances.

**The shape.** A decision is an ordinary log entry. `DecisionRegister` keeps the values a key has been ordered
to and answers a `cas` from the state it has already applied, so the comparison happens on every replica at
the same position and nobody has to agree separately. `DecisionReplica` puts the register in front of any
`IShardReplica`, which is what keeps the layer engine-agnostic: the engine's apply path and snapshot format
are untouched, and a decision never reaches it. `RaftDecisionLog` is the client half: `read` and
`compareAndSet` become entries, and the answer is read back from the register once this member has applied
its own proposal.

| Case   | Where                                      | Ask                                | Answer                                            |
| ------ | ------------------------------------------ | ---------------------------------- | ------------------------------------------------- |
| IT-276 | unit                                       | two registers fed the same entries | the same answers, no agreement step               |
| AC-D1  | three groups, TLS 1.3, mutual verification | three grants of 60 at one instant  | **one applied**, `value` is 60 for all three      |
| AC-D3  | same                                       | a follower is asked to read        | `E_NOT_ORDERED`, naming the leader                |
| AC-D6  | same                                       | the leader is stopped              | the new leader still reads 60                     |
| S31    | three OS processes                         | three grants of 60 at one instant  | **one applied**; all three read the key as absent |
| S33    | same                                       | a follower over a real socket      | `E_NOT_ORDERED`, naming the leader                |
| S34    | same                                       | a member is restarted              | the register is rebuilt from the log              |

**Two decisions in the design that are worth their cost, and two that were nearly bugs.**

The first is that a `read` is an entry. It would be cheaper to answer from the local applied value, and that
is precisely the defect with better latency: a follower's copy is behind by entries it has not applied. The
adapter exposes no ReadIndex round trip today, so a barrier entry is the correct answer that is available,
and the cost is stated in the class documentation rather than left to a latency graph.

The second is that the register travels **inside** the engine's snapshot. The register is a function of a log
that Raft is allowed to truncate; a node that installs a snapshot without it comes back with every budget at
zero and grants it again — a 60 that becomes 120 after a routine snapshot, which is worse than the defect this
work began with because it needs no concurrency at all. `frameDecisions` puts the register in front of the
engine's bytes under a magic of its own, and a snapshot written before this layer existed still restores, engine
only, so adopting the feature does not cost a deployment its state.

The two that were nearly bugs are the ones a decorator invites. `waitForApplied` polls a replica's watermark,
and a decision entry consumes an index the engine never sees: a decorator that delegated the watermark would
have polled forever for an index already applied, and the write that committed would be reported as a timeout.
And `raft-node.mjs` compares the engine's applied index with Raft's at startup — with decisions in the log, the
engine is legitimately behind, so the harness reports the higher of the two, or a restarted node refuses
itself.

**What the gate learned.** Rule 15 fired on `raft-node.mjs` the moment it implemented a decision port, which is
the rule working: a harness nobody runs is not evidence. It was wrong, and the fix was the rule's, not the
harness's — a harness started through `spawnRaftNode` is started, and a rule that read only the suites would
call a harness unrun while a dozen suites were running it. Rule 14 had the mirror-image defect from the other
direction: it was driven by the fixture file, so renaming that file switched the rule off and the guard went
unasked while every gate stayed green. It is now driven by either half existing, and a renamed fixture is a
failure that names the file.

**What this still does not claim.** The federation counterpart — one budget across two sites whose only shared
thing is a link — is measured (S28) against a harness log and not yet against a product implementation: the
site's gateway has no decision port. That is the next iteration's subject, and the port it will implement is
the one this one shipped.

## IT-277 — The site that owns the key, and the four processes that asked it

IT-276 ended by naming the claim it could not make: the federated budget in S28 was ordered by a log the
harness supplied, because `IDecisionLog` names no transport. A cluster shares one group; two datacenters an
ocean apart cannot. This iteration ships the answer a federation needs — _where_ a decision is taken — and
measures it across two sites and two members, four processes, TLS 1.3 between all of them.

**The shape.** Three published pieces compose; none of them knows what an engine is.

| Piece               | Question it answers                                            | What it refuses to do                             |
| ------------------- | -------------------------------------------------------------- | ------------------------------------------------- |
| `RingDecisionSites` | which site owns this key                                       | decide by discovery order; two orders are one     |
| `RemoteDecisionLog` | what a question and an answer look like on a wire              | accept a reply that would become a silent nothing |
| `RoutedDecisionLog` | where the read and the comparison go, and what a refusal names | decide locally when the owner is unreachable      |

| Case   | Where                           | Ask                                            | Answer                                                         |
| ------ | ------------------------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| IT-277 | unit                            | the same key against rings built in two orders | the same owner — placement is a function of the set            |
| IT-277 | unit                            | a key with no route to its owner               | `E_NOT_ORDERED`, `site` and `key` on the error                 |
| IT-277 | unit                            | `expect: undefined` versus `expect: null`      | `expectPresent: false` versus `true, expect: null`             |
| S36    | two sites, two members, TLS 1.3 | both members grant 60 at one instant           | **one 60**; the site that does not own the key was never asked |
| S37    | same                            | the owning site is killed                      | both members refuse, naming it; the survivor's log stays empty |
| S38    | same                            | the owner is restarted with its journal        | still 60, and the next request is told it granted nothing      |

**Three decisions, and the bug that was found while writing the harness.**

The first is that placement is a pure, sorted function of the site set. A ring built from the order a discovery
service returned would give one budget two owners, and the two owners would each be correct about their half.
Sorting is not tidiness; it is the difference between one order and two.

The second is that an unreachable owner is a refusal, not a local decision. Every availability instinct says
"decide here while the site is down", and that instinct is the 180 arriving during an incident, when nobody is
watching the number. The error names the site because "retry where ordering happens" is actionable and "not
ordered" alone is not.

The third is where this iteration found a bug in its own remedy. The issue says a lost comparison must be
answered with the committed value, and the first version of the wire reply required a `value` — which cannot
express a comparison lost to _absence_, the case of two callers creating one key. `undefined` has no JSON form,
so the reply would have had to say `null`, and a retry computing against `null` instead of against nothing is
right by luck and wrong by crash. `valuePresent` is the answer, and it is the mirror of `expectPresent` on the
way out; the decoder refuses a reply that states presence and then contradicts itself.

**What the checks caught.** `no-throw-literal` refused a case that threw a string to exercise the non-`Error`
cause path, and the fix went into the product rather than the test: a transport is free to reject with a frame
object, and `String(that)` is `[object Object]`. `describeCause` now distinguishes no cause, an `Error`, an
object with a message, and anything else — one clause, four cases, three of them asserted.

**What this still does not claim.** The site in S36–S38 is a gateway with a journal, not a Raft group: the
log's ordering authority is measured in `cluster-decision-log.test.ts` against three real members, and the
federation suite measures the routing above it. Ownership _migration_ — a site added or retired while a grant
is in flight — is not implemented, and the module documentation says so rather than leaving it to be discovered:
change the ring after draining.

## IT-278 — The owner that leaves, and the sixty that did not repeat

IT-277 ended with a sentence that was honest and not good enough: ownership migration was "a
migration with a drain", named rather than built. A ring is a function of the site _set_, so retiring a
site moves keys — and the budget those keys carry is the whole reason a drain has to exist. This
iteration builds the move.

**The shape.** Three calls, one order, and the order is the property. A function performs the first two
and refuses to be talked out of their sequence; the third belongs to whoever publishes configuration.

| Step        | At         | Does                                                         | If it is skipped, or runs early                           |
| ----------- | ---------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| `quiesce`   | old owner  | stops answering for the key, reports what it last committed  | the value copied next may change under the copy           |
| `adopt`     | new owner  | takes that value as its starting point, counting no decision | the new owner starts at nothing and grants a fresh 60     |
| change ring | the caller | publishes the new placement, after the first two resolve     | the window becomes over-authorised instead of unavailable |

| Case   | Where                             | Ask                                            | Answer                                                                                                                |
| ------ | --------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| IT-278 | unit                              | a `quiesce` that fails                         | nothing moved, no `adopt`, no `resume`, key still served where it was                                                 |
| IT-278 | unit                              | an `adopt` that fails                          | key resumed at the old owner; the error says "serving it again"                                                       |
| IT-278 | unit                              | an `adopt` and a `resume` that both fail       | one error, `stage: 'resume'`, both causes in an `AggregateError` — this is an outage, not a failed move               |
| IT-278 | unit                              | a retry after a `quiesce` that timed out once  | the retry re-asks the old owner and adopts once                                                                       |
| S39    | three sites, two members, TLS 1.3 | both members grant the same key at once        | one 60; the two sites that do not own it hold no row and answered zero comparisons; each of them owns some other key  |
| S40    | two sites, then a new ring        | the owning site is retired from the ring       | value moved with zero comparisons at the target; the old ring refuses by name; the new ring grants 0 with `taken: 60` |
| S41    | same                              | the target is killed between quiesce and adopt | `E_DECISION_MIGRATION` at stage `adopt`, key resumed, next grant is 0 rather than a second 60                         |
| S42    | same, owner killed after the move | the paused site is restarted                   | still refuses the key by name; the value is at the new owner, untouched by the restart                                |

Mutation, on the same tree: `DecisionMigration.ts` scores **100.00** (69 mutants, none survived),
`src/decisions` 98.74, and `packages/federation` 98.99 as a target. The three survivors are in the other two
decision files, and are the ones IT-277 recorded.

**The design that was reversed while writing it.** The first sketch gave every key an epoch, so a site
could refuse a request that had been routed to it before the move completed. It was cut, and the reason
is worth recording: an epoch turns a placement problem into a distributed-agreement problem. What
replaces it is smaller and stronger — `quiesce` is journalled at the owner, so the owner refuses the key
even after a restart, and the ring is only changed after `migrateDecision` resolves. The window is then
_unavailable_ by construction, without a second number that two sites could disagree about. A design
that needs a new coordination primitive to be correct is a design that has not yet found the invariant.

**What the harness found, and what it meant for the contract.** The first run of S40 reported
`E_DECISION_WIRE` where it expected `E_NOT_ORDERED`: the site answered `409` with a body, and the
harness's transport parsed that body as if it were a read reply. The fix is one `statusCode` check —
but the finding belongs to the product, because it is the mistake every deployment will make. A
`DecisionTransport` that hands back an error document makes a refusal indistinguishable from a wire
fault, and the caller then retries a bug forever instead of retrying the site. The requirement is now
stated where the port is defined, not left to the example: **not an answer must be a rejection.**

**What this still does not claim.** The move is per key, and the package does not enumerate a keyspace:
finding the keys to move is the deployment's loop, because only it knows what a key looks like. The
sites in S39–S42 are gateways with journals rather than Raft groups — the group's ordering authority is
measured in `cluster-decision-log.test.ts`, and these suites measure the routing and the move above it.
And the ordering between "the move resolved" and "the ring changed" is still the caller's promise; the
package can perform the first two steps atomically but cannot observe the third.

## IT-279 — The guard that read the request, and the window it called a contract

IT-274 moved the question to the moment a module is resolved, and left two answers inside the contract the
README stated. Issue #5 measured both, in processes with TLS between them, and neither was an evasion:

- **the same package named by a path.** `load('../../@agentix-e/db-node/dist/core/index.js')` is a literal
  `require` of the package by every meaning that matters, and `specifier === CORE_PACKAGE || startsWith(...)`
  cannot see it. Measured: `{"loaded":true,"distinct":true,"ownHas":true,"hostHas":false}`.
- **the guard was a window, not a lifetime.** The resolver was patched around one load and restored in a
  `finally`, so a `require` from a closure `activate` returned ran with nothing installed. Measured:
  `{"afterBoot":{"distinct":true,"ownHas":true,"hostHas":false}}`. A lazy `require` is idiomatic; nothing
  about it says "I am building a second registry".

**Two changes, and neither is a better predicate.** The question moved to facts that cannot be spelled:

| Question         | Asked of                                                          | Why it is the one that decides                                                 |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| what was reached | the file `_resolveFilename` returned                              | a request is a spelling; the resolution is the reach                           |
| which package    | the nearest manifest's `name`, for a file outside this package    | a second installation is a second registry, and it is not this module's path   |
| who is asking    | the caller's file against the extension roots the host registered | the contract is about extensions, so the host and the application are admitted |

The patch is installed for the process. What makes that safe is the third row rather than a `finally`: the host's
own modules are inside the package and the deployment's application is outside every extension root, so a
permanent patch refuses nobody who was allowed. The release exists for a host that unloads an extension for
good, and for a suite that has to leave the process as it found it.

| Case | Where                              | Ask                                                           | Answer                                                                        |
| ---- | ---------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| S43  | installed extension, child process | the package named by an **absolute path**                     | refused, `via: 'reach'`, message prints the path once                         |
| S44  | same                               | the package reached through `../`                             | refused, and the message prints the spelling **and** the file it reached      |
| S45  | same, host already serving         | a `require` from a closure `activate` returned                | admitted at boot, refused when it runs, `code: 'E_EXTENSION_REACH'`           |
| S47  | same                               | the application that installed the guard resolves the package | resolved — the guard asks who is asking, and this process is not an extension |
| S48  | three Raft processes, TLS          | a **store** refusal on a follower                             | `E_NOT_ORDERED` with `leaderId` on the error, `site: null`                    |
| S48  | two sites, two members, TLS        | a **store** refusal when the owner is killed                  | `E_NOT_ORDERED` with `site` on the error, `leaderId: null`                    |

Unit, in the suite that owns the decision (`IT279`): the same target by absolute path, by `..`, and through a
second installation; a copy of another package admitted; a manifest that cannot be read and one that parses to
`null`; a caller the guard cannot attribute; a sibling directory `ext-compat` that is not `ext`; the root of an
entry with a manifest and one without; a release that arrives after shutdown. `reach-guard.ts` is at **100 %
statements and 100 % branches**, and the whole `src/extension` module at 100 % branches — the two dead branches
this iteration removed were a `?? 'a module'` for a caller that can no longer be nameless, and an `own root`
equality for a file that is always inside it.

**The design that was cut while writing it.** The first sketch kept the guard installed only while a root was
registered _and_ counted roots as a `Set`. Two `loadExtension` calls for one entry then produced two releases and
one root, and the first release disarmed the guard for the second load — the window again, moved inside the fix.
Counted per root instead, which is the fact the old module-level counter was standing in for.

**Gate.** Rule 17 asks the guard about one target in three spellings, because a suite that only ever spells the
name cannot tell a request predicate from a resolution predicate — the shape that let the old guard pass every
case it had. Rule 18 refuses an error class exported by two packages: a caller discriminates a refusal by
`instanceof` and by `name`, and neither works across a package boundary, which is how `leaderId` came to live on
a `cause` of the same name (G4). `DecisionNotOrderedError` in the cluster is now
`DecisionNotOrderedByMemberError`; the store's wrapper keeps the general name and forwards both fields.

**What this still does not claim.** The ESM half: an `import()` whose specifier is computed at run time is
admitted, and the README says so in those words rather than leaving an operator to compare a module list. It is a
loader-level problem — `module.register` is process-wide and permanent — and the fix belongs to the process that
owns the loader (a child process per extension, or a manifest capability), not to a wider predicate. Nor does the
caller check cover a dependency the installer hoisted out of the extension's tree: it resolves the package from
its own files, which are outside every extension root, and that is the same boundary the boot diagnosis reports
two copies for.

## IT-281 — The barrier that returned nothing, in three documents that said it did

`RaftAdapter.readBarrier()` was an empty `async` method returning `void`, commented
"@maboke123/raft-core guarantees linearizable reads natively". Three user-facing pages told a reader to
`await adapter.readBarrier()` and then read from a follower — `docs/getting-started.md` called it a round trip
through the leader's quorum, `docs/user-guide/cluster.md` called it a "linearizable barrier",
`docs/user-guide/production-runbook.md` answered "reads stale" with "use `readBarrier()`". The method's entire
effect was to return `undefined` slightly later, and nothing failed, because a barrier that does nothing is
indistinguishable from a barrier that had nothing to do.

**What the word has to mean.** A read is linearizable if it is ordered: through the log, or locally under a
proof that no newer value exists elsewhere. The proof available to a leader is a **lease** — a majority answered
it recently enough that no other node could have won an election — and the whole safety argument is the length
of "recently enough". This repository already had the wrong length in the right place: `QuorumWatchdog` counts
an answer as contact for the **longest** election timeout, which is what a router needs and is not a lease. A
follower's election timer is drawn from `[min, max]`, so the bound is the **shortest** one.

The barrier therefore returns the log index a reader must have applied, and `null` in the three states it cannot
argue from: no lease configured, no majority inside the lease, or not the leader. The lease is opt-in
(`RaftConfig.readLeaseMs`, off by default) and clamped to `electionTimeoutMin − tickInterval`, with the clamp
reported by `getIgnoredSettings()` rather than swallowed.

| Case          | Where                                      | Ask                                   | Answer                                                                   |
| ------------- | ------------------------------------------ | ------------------------------------- | ------------------------------------------------------------------------ |
| `IT281` A1–A8 | `QuorumWatchdog` on an injected clock      | a window other than the record's own  | the order statistic, with the boundary at exactly `windowMs`             |
| `IT281` B1–B6 | adapter, watchdog, fake node               | the six states                        | `null` for five of them, the commit index for the sixth                  |
| `IT281` C1–C5 | adapter, configured lease                  | absent / 0 / inside / above / no room | `0`, `0`, unchanged, clamped with a reason, refused with a reason        |
| `IT280` 1–9   | `RaftDecisionLog` on a port with a barrier | a read, with and without proof        | no entry at a proven index; an entry or a refusal without one            |
| `S50`         | three OS processes over TLS                | ten reads on the leader               | the commit index does not move, and every read answers the ordered value |
| `S51`         | same, two followers killed                 | one read after the lease expires      | `E_NOT_ORDERED` — not a value from the register                          |

**The consumer, not just the producer.** The barrier exists for a reader, and the reader in this package is the
decision log: its `read` was documented as "a write too, because the adapter exposes no ReadIndex round trip".
It is not any more. `DecisionReplicationPort.readBarrier` is optional; when the port answers an index, the read
waits for it and answers from the register, and a port that cannot answer keeps the ordered arrangement. `S50`
measures the difference the only way it can be measured: ten reads, zero entries.

**The comment that claimed a barrier in `proposeRead`.** The same sentence appeared a second time in
`RaftGroupManager.proposeRead`, on a leader path that also never called it. That comment now states what the
path does — leader-local read, at least as new as everything this node has committed, and not a barrier read —
rather than naming a call that is not there.

**What this still does not claim.** Follower reads. `readBarrier()` answers `null` on a follower, because a
follower's copy is behind by definition and learning how far behind needs a ReadIndex round trip or a closed
timestamp; `FollowerReadBarrier` and `FollowerReadGate` remain the host-supplied signals for that arrangement,
unchanged. And the lease assumes the round trip between a follower resetting its timer and this node observing
the answer is shorter than one tick — an assumption a WAN deployment with a tick below its RTT must not make,
which is why the number is a configuration rather than a constant.

## IT-282 — The proof that says why it is absent, and the read that refused without one

IT-281 shipped `readBarrier(): Promise<number | null>` and, one layer up, a manager comment that named the
same call and never made it. Two things were wrong with that shape, and only one of them was in the comment.

**A sentinel is not an answer.** `null` stood for five different facts — no lease configured, an operator-forced
leadership, no member set, not the leader, no majority inside the lease. Two of the five are deployment choices
and three are incidents, and a caller that logs, alerts or routes on the absence had no way to tell them apart.
The shape is now a union, and every site spells it the same way:

```ts
type ReadProof =
  | { proven: true; index: number }
  | {
      proven: false;
      reason:
        | "no-lease"
        | "forced-leader"
        | "no-members"
        | "not-leader"
        | "no-quorum";
    };
```

This is the third time in this sequence that an optional field or a `null` was the defect: `CoreImport.target`
became required, `DecisionNotOrderedError` stopped hiding `leaderId` on a `cause`, and now the proof stopped
collapsing four distinctions into one falsy value. The pattern is the same each time — the shape of the return
is the documentation, and a shape with less information than the function has is a bug in the type.

**A lease that cannot be honoured is not a lease.** `readLeaseMs` with `checkQuorum: false` produced a
configuration that read as "fast reads" and could only ever answer `no-members`: no contact is recorded, so no
majority can be counted. That is now refused at `init` and reported through `getIgnoredSettings()`, exactly as
the ceiling is, because a setting the node cannot keep must not be silently dropped at every read.

**The read path that named a barrier.** `RaftGroupManager.proposeRead`'s leader branch documented itself as
"linearizable reads with commitQuorum" in one sentence and, for a while, as "answered from applied state" in
another. It now asks for the proof:

| State                                   | Answer                                           | Why                                                                                                                   |
| --------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `proven`                                | wait for the index, then read                    | a leader commits an entry before applying it; reading at proof time answers state older than the proof allows         |
| `no-lease`                              | read locally, unchanged                          | every deployment that never configured a lease gets byte-for-byte the previous behaviour                              |
| `forced-leader`                         | read locally                                     | the operator replaced the argument with a decision; refusing would make a drill unable to read what it just forced    |
| `not-leader`, `no-quorum`, `no-members` | throw `ReadNotProvenError` (`E_READ_NOT_PROVEN`) | a lease was in force and could not be honoured; serving locally is the stale read the lease was configured to exclude |

The follower branch is untouched, and that is a decision rather than an omission: `readQuorum` is the read
policy and the lease is the leader's argument, so one knob keeps one meaning. A follower with `readQuorum <= 1`
serves a stale read because that is what it was asked for.

| Case                | Where                        | Ask                                                                      | Answer                                                                          |
| ------------------- | ---------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `IT281` B1–B7, C6   | adapter on an injected clock | the five absences, and a lease with nothing to count                     | the reason, verbatim; `readLeaseMs` 0 with a recorded setting                   |
| `IT282.1`–`IT282.6` | manager, fake group          | a proven read, a failed wait, no lease, forced, no quorum, a role change | wait then read; propagate; read; read; `E_READ_NOT_PROVEN`; `E_READ_NOT_PROVEN` |
| `S50` / `S51`       | three OS processes over TLS  | ten reads; then two followers killed                                     | unchanged commit index; `E_NOT_ORDERED`                                         |

**What this still does not claim.** `proposeRead` has no e2e of its own: the harnesses that serve a manager
either install an engine read hook (which makes the SQL path refuse by design) or drive the adapter directly.
The branch is measured against a fake group, and the barrier underneath it is measured against three real
processes. A SQL-mode multi-process drill is the missing measurement, and it is named here rather than implied
by the unit suite.

## IT-283 — The reply that never came, and the budget it did not cost twice

Every federation suite before this one measured a link that was either working or gone. `S36` asked the owner
and got an answer; `S37` and `S48` killed the owner and measured the refusal. A datacenter that is _down_ is the
easy half of the problem, because a connection that cannot be established is unambiguous. The hard half is the
one an incident actually produces: the request arrives, the owner applies the decision and journals it, and the
answer is lost on the way back. The caller holds neither the value nor the knowledge that anything happened.

That state has a name in distributed systems and a cost in this product. If the member retries a transport
failure the way it retries a lost comparison, one grant becomes two — against a budget that already spent the
first. Nothing about the code made that impossible; it was simply never measured.

**The measurement needed a broken link, not a broken site.** `reply-void.mjs` terminates mutual TLS, forwards
each request to the owner as a client, waits for the owner's answer, and then destroys the caller's socket
instead of writing it. The site is untouched, because the site is not the thing under test: it applied what it
was asked to apply, exactly as it would in production. Arming is by request kind — `{ cmd: 'arm', match: 'cas' }`
— so the ordered read that precedes the comparison still arrives and the case measures the lost _answer_ rather
than "the link is down", which `S37` already measured.

| Case  | Setup                                                     | What it asserts                                                                                                                        |
| ----- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `S52` | two sites, a member, one link in front of the key's owner | the refusal names the owner; the owner's row is `{ taken: 30 }` with **one** comparison; the site that does not own the key has no row |
| `S53` | same, healed with `{ cmd: 'pass' }` — no restart          | the routed `read` answers the grant the member never saw; the next grant respects the cap; three comparisons for three requests        |

**Why one comparison is the whole assertion.** `MirroredStore.decide` retries only on `{ applied: false }` — a
comparison that lost — and lets a transport failure escape. That is the right policy, and it is invisible until
something counts. `comparisons` is that counter, read from the owner: one request, one comparison, one grant.
A retry policy that treated an exception as a lost comparison would have compared twice and taken 60 from a
cap of 60, which is exactly the failure the product exists to prevent — arriving during an incident, when
nobody is watching the graph.

**And the unknown is resolvable.** A lost reply leaves the outcome unknown rather than failed, so the recovery
path is a read rather than a write: `log.read(key)` answers what the owner decided, and the next decision is
computed against it. `S53` measures that path end to end — heal, probe, grant, and a third request that
authorises nothing because the cap is already spent. The in-doubt window is bounded by the owner's journal,
which is the only record that ever existed.

**What this still does not claim.** A caller that never probes. The product cannot make an application read
after a refusal; it can make the refusal honest, keep the record where the decision was taken, and document the
recovery as a read. `S52`–`S53` measure that the record is there and that the retry that would have cost a
second grant does not happen by default.

## IT-284 — The read path that named its port, and the dialect it was not

`RaftGroup.read()` ended in `(this.replica as any).query(sql, params)`. Three defects lived inside that one
cast, and each was invisible to a different test:

| Defect                                                                               | Why nothing caught it                                                         |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| A replica without `query` produced `TypeError: this.replica.query is not a function` | No unit case asserted the _error_; the only SQL case installed a fake `query` |
| `IShardReplica` never declared `query`                                               | The cast said so, and a type is only checked at the boundary someone writes   |
| `proposeRead()` asked for a proof before asking whether the group could read         | The fake group answered `read()` happily, so the order never mattered         |

The fix is a resolver and an error, not another cast. `resolveReadPath()` answers `engine`, `sql` or `none`;
`ReadPathUnavailableError` names `engine-handler-installed`, `no-sql-port` or `no-read-handler`; and
`read()`, `readBytes()` and `proposeRead()` all consume the same answer, so they cannot disagree.

**The multi-process suite then found a fourth defect the unit suite could not.** The first version of the guard
checked `typeof replica.query === 'function'`. `EngineBackedReplica` has exactly that method — taking
`Buffer` and returning `Buffer`, the engine's opaque wire port. So an engine-backed shard reported itself as
SQL-capable, and `proposeRead('SELECT 1')` would have handed a statement to an engine that answers bytes. `S57`
reported `kind: 'sql'` for a replica that had never implemented SQL. The port was renamed to `sqlQuery` and the
case was pinned in the unit suite, where it is cheap to keep.

| Case  | Setup                                                       | What it asserts                                                                                               |
| ----- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `S54` | three SQL replicas over mTLS, a 1 s lease                   | ten reads answer the newest committed value, each takes exactly one proof, and the commit index does not move |
| `S55` | two of three processes killed, read after the lease expires | `E_READ_NOT_PROVEN` / `no-quorum` after one proof; the leader does not answer from its own copy               |
| `S56` | a follower that has applied the entry                       | the read answers its own engine's state, takes **no** proof, and reports `readQuorum` 1                       |
| `S57` | a shard whose replica offers no SQL port                    | `E_READ_PATH_UNAVAILABLE` / `no-sql-port` with **zero** barrier calls                                         |

**Why the lease is 1 s against a 4 s election.** "The lease expired and the leader has not" is the state `S55`
needs to stand in. With the default ticks both timers are a second apart and a loaded runner reorders them; with
`electionTick: 40` at 100 ms, the window is three seconds wide and the case measures the lease rather than the
scheduler.

**What this still does not claim.** A follower read that is linearizable. `S56` is a stale read by design —
`readQuorum <= 1` is the policy that permits it — and no closed-timestamp path exists yet to make a follower
read both cheap and current.

## IT-285 — The ESM half is a hook, and the sentence that said it could not be

Issue #6 arrived with a harness and four measurements, and the first one is a documentation defect with a
security consequence: the guard's own page said "the CJS half is enforced and the ESM half is not", and the
CommonJS half was not enforced either — a `.cjs` extension whose only reach is `await import(scope + '/core')`
was admitted. An ESM resolution never passes through `Module._resolveFilename`, whatever file the caller is.

| Claim on the page                                                                                              | What it actually said                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Node offers no per-load ESM hook that can be removed again (`module.register` is process-wide and permanent)" | `module.register` (v20.6) is the asynchronous, deprecated one. `module.registerHooks()` (v22.15 / v23.5) is synchronous, in-thread, and sees `import()` and `require` |
| "the CJS half is enforced"                                                                                     | it was enforced for _CommonJS resolutions_; a CommonJS extension can still make an ESM resolution                                                                     |
| "the boot diagnosis reports the two copies"                                                                    | only when the host declared `sharedPackages`; `copies` was `null` otherwise, which reads as clean                                                                     |

**The fix is a second installation of the same rule, not a new one.** `guardReach()` registers one `resolve`
hook that asks the two questions the CommonJS guard already asks — who is asking, and which package the
resolution landed in — and `releaseReachGuard()` turns it into a pass-through rather than pretending a
registration can be removed. The caller check is what makes a permanent install safe in both halves; it always
was.

| Case                              | Setup                                                                                | What it asserts                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S58` / `ext-import-computed-esm` | an extension with `type: module` whose only reach is `await import(scope + '/core')` | refused with `E_EXTENSION_IMPORTS_CORE`, `via: reach`                                                                                                                                                      |
| `S59` / `ext-import-computed-cjs` | the same line in a CommonJS extension                                                | refused, by one mechanism serving both halves                                                                                                                                                              |
| `IT285.1`–`IT285.9`               | the hook driven directly                                                             | installed once, refused from an extension, admitted from the package, the deployment, and a non-file URL; two extensions told apart by the separator; release stops the decision and re-arming restores it |
| `IT285.10`                        | `registerHooks` deleted                                                              | nothing installed, `esmGuardInstalled()` false, the CommonJS half still on                                                                                                                                 |

**The runtime floor moved with it, and that required a measurement.** `registerHooks` does not exist on 22.13.1,
which is the version CI pinned for a reason its own comment states: coverage drifted between 22.13.1 and
22.23.4. Raising the pin to 22.15.1 without re-measuring would have been the same mistake in the other
direction. Measured on 22.15.1: node **99.72** lines / 99.92 functions / 98.98 branches with **no** file below
95, cluster **99.42 / 99.66 / 98.47**. The drift did not reappear, and the pin moved.

**What this still does not claim.** A hoisted dependency. `R32` in issue #6 shows why the obvious predicate
cannot work — the edge is ESM → CJS, `module.parent` is unset, so walking the parent chain stops at the helper
and never reaches the extension — and the answer there is the layout diagnosis, which now runs by default
rather than on request.

## IT-286 — The other half of the harness, which had no number

`pnpm coverage:e2e` has reported ≥95 % on the harness for several iterations, and the report was true about
the half it could see. `vitest --coverage` instruments what the runner **imports**; the harness's other
~7 000 lines are 32 `.mjs` programs that are **spawned**, one OS process each. A coverage report names the
files that were loaded, so a program that no suite loads never shortens the report — it simply never appears
in it. A suite could have stopped spawning `federation-gateway.mjs` altogether and every gate in this
repository would have stayed green.

**The measurement costs a variable.** Node writes a V8 coverage dump when a process exits, if
`NODE_V8_COVERAGE` names a directory, and every spawn in `support.ts` passes `{ ...process.env }`. The dumps
are converted per script and merged per file, so a line executed in any process counts as executed and a
branch taken anywhere counts as taken. `harness/coverage.ts` does the reading, the conversion and the
judgement; `pnpm coverage:harness` runs the suites and then judges them, and `…:report` judges the dumps an
earlier run left behind — which is how CI collects one number from a job whose suites are separate steps.

**Two consequences of "the dump is written by the exit hook" are the whole finding.** `kill('SIGKILL')` runs
no hooks, so a killed child contributes nothing; and a child whose stop handler closes its server but never
exits is killed five seconds later and contributes nothing either. The first measurement named **twelve**
programs as never loaded. Nine of them were not missing cases at all — they were **teardown**:

| Program                                             | Why it had no dump                                                       | Fix                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `edge-face`, `edge-node`                            | the suite's `afterAll` SIGKILLed every child, crash cases included       | `terminate()`, which sends `{ cmd: 'stop' }` and keeps the kill for a child that ignores it |
| `edge-source`                                       | `afterEach` called `kill()`, which defaults to SIGKILL                   | `terminate()`                                                                               |
| `federation-decision-member`, `-site`, `reply-void` | the three suites spawned their own processes and killed them at teardown | one `stopProcess()` helper, the same handshake the `ChildNode`s use                         |
| `jwks-provider`, `differential-worker`              | `server.close()` and no exit: the IPC channel keeps the loop alive       | close, then exit                                                                            |
| `fence-writer`                                      | it answered `{ cmd: 'close' }` and not the harness's `{ cmd: 'stop' }`   | both words, then exit                                                                       |

**What the number is now, measured on `master` under Node 22.15.1.** 47 suites, 336 cases in 3 min 25 s,
248 child dumps:

|                                     | lines     | statements | functions | branches  |
| ----------------------------------- | --------- | ---------- | --------- | --------- |
| 30 programs measured                | **87.72** | **86.00**  | **81.17** | **65.11** |
| worst: `control-node.mjs` functions | —         | —          | **36.84** | —         |
| best: `extension-host.mjs`          | 96.36     | 95.93      | 94.11     | 88.50     |
| the tool itself (`coverage.ts`)     | 100       | 100        | 100       | **99.27** |

**It is not 95 %, and the gate says so rather than rounding it.** Every program below the floor is recorded in
`BELOW_FLOOR` with its own four numbers, and `check` fails when a recorded dimension falls, when a dimension
reaches the floor (the record must shrink), and when a program is below the floor without being recorded. The
two programs with no number are named with a reason in `UNMEASURED`: `blackhole.mjs` freezes its own event
loop with `Atomics.wait` — the freeze _is_ the condition the connect timeout exists for, so no exit hook can
ever run — and `pg-rls-client.mjs` needs a PostgreSQL server the coverage job does not provide.

**A partial run cannot pass.** `main` refuses to judge a suite that exited non-zero, because a run that was
killed measured a prefix of itself, and the gate's own case runs one suite and asserts the failure: 32 programs
on disk, 2 in the report, exit 1. That is the shape of the defect this iteration started from.

**Its first CI run failed twice, and both reasons were the same defect one level up.** The job first wrote the
dumps to `runner.temp/harness-v8` and passed that path to the report; the report read an empty directory and
produced **thirty** findings, one per program, every one of them saying "no suite loads it". Then the dumps
were put on the tool's default path and the job still failed, because `--coverage` takes `NODE_V8_COVERAGE`
over for vitest's own workers: a single run can measure the spawned children **or** the modules the tests
import, not both. `extension-fixtures.mjs` reported "no suite loads it" while four suites imported it.

Both are the same shape: an answer with less information than the function had, and a gate that cannot say
what it read cannot be told apart from a gate that read nothing. So:

| Change                 | Before                                           | After                                                                                                                 |
| ---------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| the measurement        | one run, two readers, one of which could not see | **two runs**: `coverage` for the `.ts` half, `coverage:harness` (its own vitest, no `--coverage`) for the `.mjs` half |
| what the report prints | the table                                        | `dumps: <dir> (N file(s))`, then the table                                                                            |
| an empty directory     | thirty findings about programs                   | one finding naming the path and the remedy (`NODE_V8_COVERAGE`), exit 1                                               |

**What this still does not claim.** That the harness is at 95 %. The campaign is `IT-2026-12-12i`, and its list
is the ratchet table: fifteen programs sit between 85 % and 95 % on lines, where the remaining work is the
error paths and the second endpoint; the three at the bottom — `control-node` (77 % lines, 36.84 % functions),
`file-kv-engine` (46 %), `sql-replica` (66 %) — are the ones where the next question is whether the code is
untested or unused. It also does not claim coverage of the paths inside a child that was killed on purpose:
those instances write nothing, and what they executed is measured by the instances that were allowed to exit.

## IT-287 — The stale read that had no number

`proposeRead()` had two ways to answer. The leader proved it was the leader — a lease, and an apply
wait at the commit index — and the answer was current. A follower answered whatever the replica held,
provided `readQuorum <= 1`. The first is a guarantee; the second is a guess with a name. A replica cut
off an hour ago answered exactly like one that had heard from the leader a millisecond ago, and nothing
in the reply distinguished them.

The middleware already contained the decision. `FollowerReadBarrier` (IT-178) compares a closed
timestamp against a required one and names five refusals — and it was wired to **nothing**: the
`closedTimestamp` signal it asks for did not exist anywhere in the package, so every `bounded_stale`
decision in a live cluster would have answered `E_NO_CLOSED_TS`. A tested decision with no fact behind
it is the same debt as an untested one, one layer down.

**The fact costs no round trip and no log entry.** A follower receives the leader's `AppendEntries`
and heartbeats, each carrying the leader's commit index; the moment of arrival is a moment at which
that much of the log was already committed. So the follower can prove:

> everything committed before `observedAt - marginMs` is in my applied state at `index`

The margin is two heartbeat intervals — one for the message the leader had not sent yet, one for the
delivery — resolved from the tick configuration at construction, so a deployment cannot configure a
margin that is too small for the same reason it cannot configure a heartbeat of zero. Both timestamps
are the follower's own clock: no clock synchronisation between nodes is involved, and drift costs
accuracy in _which_ moment was proven, never safety about _what_ was committed.

| Piece           | Where it lives                                     | What it is                                                                                                                                                                      |
| --------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the fact        | `ClosedTimestampTracker` + `closedTimestampFrom()` | newest leader-observed index and when; monotonic in the index, refreshed by a repeated one because a repeated heartbeat is fresh evidence                                       |
| the seam        | `SwappableTransport.setInboundObserver()`          | the inbound half of the transport wrapper, in front of raft-core's handler and never instead of it; a throwing observer cannot cost a message                                   |
| the reader      | `RaftAdapter.observeRaftMessage()`                 | two shapes, because there are two transports: the TCP frame (`msgType` 3/8, `commit` as a string) and the in-process envelope (`type: 'AppendEntries'`, `payload.leaderCommit`) |
| the policy      | `FollowerReadBarrier`                              | unchanged, and now fed                                                                                                                                                          |
| the entry point | `RaftGroup.readBoundedStale()`                     | read path first (IT-284), then the verdict, then the apply wait, then the port                                                                                                  |
| the promise     | `StalenessWitness`                                 | `stalenessMs`, `closedIndex`, `marginMs`, `requiredTs` — reported, not logged                                                                                                   |

**A bound the node cannot meet is refused, and the refusal carries both numbers.** `BoundedStaleReadError`
(`E_STALE_READ_REFUSED`) names one of `E_STALE_BOUND_EXCEEDED`, `E_NO_CLOSED_TS` or `E_CAPABILITY_GAP`,
and the detail is `closedTs=… below requiredTs=…`. The mode also requires a bound in either role: a
"bounded" read with no bound is the old unbounded behaviour under a new name, so it is refused on a
leader too — and a leader's witness reports `stalenessMs: 0`, `marginMs: 0`, because its own commit
index _is_ current.

**Verification.** 22 unit cases (`IT-287`) drive the real tracker, the real adapter and a real
`RaftGroup` over a real replica object; two multi-process cases over mTLS measure what only processes
can:

| Case | What it asserts                                                                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S60  | a follower serves rows inside a 5 s bound, reports `closedIndex >= the write it answers with`, `stalenessMs >= marginMs`, and pays **zero** barrier calls                                                                      |
| S60  | a leader answers the same call at a **1 ms** bound with `stalenessMs: 0` — the mode costs an apply wait and no margin                                                                                                          |
| S61  | two of three processes are stopped; the survivor refuses the same rows at a 1 s bound (`E_STALE_BOUND_EXCEEDED`, both timestamps in the message) and **still answers them** at 60 s, with `stalenessMs > 1 000` in the witness |

S61 is the case that makes the mode a contract rather than a suggestion: the same node, the same rows,
two bounds, two outcomes. A stale read that always answers is indistinguishable from a wrong answer
until the day it is wrong.

**What this does not claim.** Linearizability: a bounded-stale read is not a leader read, and the
witness says so. It also does not make `readQuorum <= 1` bounded — that arrangement is unchanged, on
purpose, because callers rely on it and because changing it would silently turn a working deployment's
reads into refusals. `bounded_stale` is the arrangement a caller opts into.

## IT-289 — The failure the link described in someone else's words

`reply-void.mjs` is the acceptance suite's only forwarder: it terminates the caller's mutual TLS, dials
the owner over mutual TLS as a client, and turns whatever happened on that second hop into an HTTP
answer. Two conditions reach the same three lines — an owner that answered, and an owner that could not
be reached. The first was measured by `S52`/`S53`, which need the link to deliver a question and retain
the answer. The second was measured **nowhere**: no case ever made the owner unreachable _through_ the
link, so the branch that describes a failed forward had never run in any suite.

**A branch nobody enters is a branch nobody reads.** The one that existed answered with the thrown
message:

```js
res.end(JSON.stringify({ error: String(error?.message ?? error) }));
```

The static scan named it (`js/stack-trace-exposure`, alert 33), and it is right for a reason that is not
about this file's threat model: a forwarder that relays a library's sentence to its caller makes its
payload depend on which library refused and how that library words it — `connect ECONNREFUSED
127.0.0.1:20000` names an address, a syscall and a port number — and every such sentence is an internal
detail crossing a boundary it was never meant to cross. The answer now names the **condition** and the
sentence goes to the link's own stderr, where the suite's log already reads it:

```js
process.stderr.write(
  `[reply-void] upstream request failed: ${String(error?.message ?? error)}\n`,
);
res.writeHead(502, { "content-type": "application/json" });
res.end(JSON.stringify({ error: "upstream unreachable" }));
```

**The gate caught the gap before the scanner did.** Adding that line moved the program's statements
from 64 to 65 with none of the three newly covered, and the harness floor reads falling numbers as debt
growth: 83.33 % against the recorded 84.74 % is a red gate, not a rounding difference. That is the
coverage ratchet doing the job a scanner cannot — it says the branch is unmeasured, in the same
currency CI enforces, at the moment the code changes.

**Verification.** Two cases drive the real program: a real owner process would be unnecessary for the
failure and is exactly what the contrast needs, so the suite serves one itself over mutual TLS 1.3 and
points the link at a port nothing is bound to for the other.

| Case   | Setup                                                        | What it asserts                                                                                         |
| ------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| AC-RV1 | an owner listening behind the link                           | the status **and** the body arrive verbatim, so the 502 below is the failure and not the link's opinion |
| AC-RV2 | the same link pointed at a free port, so the dial is refused | `502`, body exactly `{ "error": "upstream unreachable" }`                                               |
| AC-RV3 | same answer, read as text                                    | no `ECONNREFUSED`, no port number: the condition crosses the boundary, the message does not             |
| AC-RV4 | the link's own stderr tail                                   | `[reply-void] upstream request failed:` **and** `ECONNREFUSED` — the diagnostic is moved, not dropped   |

Measured after the change, on the same suite set: `lines 88.33 %`, `statements 89.23 %`,
`branches 61.29 %`, `functions 92.86 %`, all above the recorded floor, all still short of 95 % — the
program remains on the debt list with its number _raised_, which is the only direction the list allows.

**What this does not claim.** The forwarder still has no opinion about whether the request was applied:
an owner that applied a decision and then became unreachable through the link is `S52`'s subject, and
its answer is a refusal at the member, not a 502 at the link. Nor does this make the body useful to a
machine: `502` and one fixed string are all a caller may rely on, and a caller that branches on the
text of a forwarder's error is a caller this contract does not serve.

## IT-290 — The fact and the decision, with a socket between them

IT-287 gave the cluster a fact and IT-288 gave the router a unit, and each was measured. Between
them sat a gap nobody had named: `setFollowerReadGate()` is a synchronous callback, the fact arrives
from a socket, and every case that exercised the level handed the router a number the test had
typed. A `bounded_stale` read against a live federation therefore could not be served from a
member's own proof at all — a host would have had to invent one, and would have been free to invent
one that disagreed with what the cluster actually proved.

Two halves, one seam:

| Half            | What it is                                                                                                                                                                         | Where it lives                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| the statement   | `RaftGroup.closedTimestamp()`: a leader reports its own commit index at `now` with a zero margin, a follower reports the tracker's value, `null` means this node can prove nothing | `cluster/consensus/core/RaftGroup.ts`                                       |
| the publication | an optional `closedTimestamp` on `GroupSummary` and `GroupDetail`: `closedTs`, `closedIndex`, `observedAt`, `marginMs` — **absent** when the node cannot answer, never zeroed      | `cluster/assemblers/control/ClusterControlPort.ts`, `node/control/ports.ts` |
| the seam        | `ClosedTimestampLedger`: `observe()` a fact, or `refresh(nodes, reader)` a round, then register `ledger.gate` with the router                                                      | `federation/query/ClosedTimestampLedger.ts`                                 |
| the proof       | `S62`/`S63`: two clusters of three processes over mTLS, a control plane on every node, facts read over HTTP, then one whole datacenter stopped                                     | `e2e/tests/federation-bounded-stale-witness.test.ts`                        |

`readBoundedStale()` now calls the same accessor the control plane publishes, so a status page and a
served read cannot disagree about what the node proved. The field's absence is load-bearing: `ts: 0`
is the epoch, a real instant, and a reader that saw it could not tell "never heard from a leader"
from "the proof is ancient" — the two need different reactions, and one of them is a named refusal.

**Why a cache with no expiry is sound.** A closed timestamp is monotonic: the claim is about what is
already applied, and applying only moves forward, so a fact observed at `T` is still true at
`T' > T`. What an old fact cannot do is prove a _tighter_ bound — `requiredTs` is computed from the
query's clock, so the same fact proves less as time passes and the read refuses. The failure mode is
a refusal, never a stale answer dressed as a fresh one, and the ledger needs no timer, no expiry
sweep and no clock comparison between datacenters: `observedAt` is the reader's own clock, and the
remote node's instant is already inside `closedTs`.

**A round fails by node, not by round.** `refresh()` reports each member as `observed`, `missing`
(it answered and can prove nothing) or `failed` (the transport refused, with the reason it gave), so
one unreachable datacenter cannot discard the facts the others delivered. A malformed fact — `NaN`,
a negative margin, a non-integer index — is refused quietly for the same reason.

**Verification.** Three layers, each measuring what only it can:

| Case    | Setup                                     | What it asserts                                                                                                                                                                                                 |
| ------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-C12  | a live single-voter group                 | the leader's `closedTs` equals its `observedAt`, its margin is 0, and the index it covers is the commit index the same page reports                                                                             |
| AC-C12b | a follower that has heard from no leader  | the field is **absent** on both pages and on the wire, and the JSON has no key                                                                                                                                  |
| AC-C12c | a follower's fact at a known instant      | the page publishes the group's numbers, including the 40 ms margin, unchanged                                                                                                                                   |
| IT-289  | the ledger and a real router              | served from a fact, refused `E_STALE_BOUND_EXCEEDED` when the bound tightens past it, served again after a round brings a newer fact; `E_NO_CLOSED_TS` before any fact; one failed node does not hide its peers |
| S62     | a real three-process cluster              | a follower's `closedIndex` is the group's commit index and `closedTs` is at least two heartbeats older than `observedAt` — a leader's `now` would have made this true for the wrong reason                      |
| S62b    | two real clusters, six processes, two CAs | the verdict is satisfied from facts that crossed sockets, with both members eligible and `requiredTs` five seconds behind its own clock                                                                         |
| S63     | one datacenter stopped mid-run            | the round reports it as `failed` and keeps the survivor; the aged fact blocks that member while the survivor still serves, and the same query against that member alone is refused with both instants           |

Measured: cluster **260 files / 3 408 cases** at 99.37 / 99.37 / 99.67 / 98.41 with no file below
95; federation **169 files / 2 256 cases** at 99.53 / 99.53 / 100 / 98.72; the new ledger at
**100 / 100 / 100 / 100**.

**What this does not claim.** The ledger does not poll — cadence and transport stay with the host,
because a router that starts a timer is a router nobody can stop. `bounded_stale` remains a bound
and not a guarantee: an aged fact refuses rather than warns, which is the intended cost. And the
federation still decides per member, not per replica: a datacenter whose _leader_ is fresh and whose
serving follower is not will be admitted here, and the follower's own barrier is what refuses the
read — two layers, both stated, and only the second one sees the replica.

## IT-291 — The state that arrived, and the thirty copies of it

`SqlReplica` is the harness's only replica backed by a real SQL engine on disk, and its
`snapshot()`/`restore()` had never been called by any suite. Every measurement of the two hooks
`RaftGroup` hands raft-core — `takeSnapshot` and `installSnapshot` — went through
`EngineBackedReplica` or the decision register, so the claim "a replica that missed the writes is
caught up by an envelope and answers with them" had no case behind it. A middleware that restored
the wrong buffer, restored into the wrong shard, or merged rows instead of replacing them would
have failed nothing.

**The drill arranges its conditions instead of hoping for them.** Three facts have to be true at
once for the claim to be about the envelope rather than about the log, and each is measured
where it is controlled:

| Condition                                    | How it is established                                                                                                                     | Why it has to be                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| the leader compacts past the dead node       | `snapshotInterval: 8`, then the case waits for the retained floor to move beyond the victim's last applied index **before** restarting it | otherwise the leader back-fills from the log and the restart proves nothing                     |
| the revived process restored nothing at boot | its own envelope does not exist; `restore` reports `none` and zero peer installs right after `ready`                                      | a boot restore would make "it installed a snapshot" true for the wrong reason                   |
| the state it must end up holding lost a row  | a key the victim had is deleted while it is down                                                                                          | an install that merged rows instead of replacing them keeps the row, and the comparison says so |

`S63` measures the absence those three need: at boot, with nothing written, no replica holds a
snapshot (`snapshotIndex: null`, floor 1) and none reports a restore. `S64` is the drill.
`S65` says what the envelope covered: a boundary **past** everything the victim had applied, on a
node that is still a follower.

**Two defects, found by measuring rather than by reading.** The first run reported
`wireInstalls: 30` — thirty restores for one catch-up — and the timestamps said they arrived in a
21 ms burst, in four sizes that matched the four boundaries the leader compacted through:

1. **A completed transfer left `nextIndex` where the peer had been.** `sendSnapshot()` advanced
   `matchIndex` and nothing else, and the guard above it is `nextIndex <= snapshotIndex`, so the
   next decision found the peer "behind" again and started another transfer.
2. **A transfer was started per replication decision, not per peer.** While the peer was
   unreachable every decision asked the same question and got the same answer, so thirty
   proposals queued thirty full transfers that all completed on reconnection.

Both are in the vendored `@maboke123/raft-core` patch, next to the consensus corrections already
there. The cost being removed is not the bytes on a loopback socket: it is the _restore_, which a
real engine pays in state-sized I/O, thirty times per catch-up, at the moment the cluster is least
healthy. Measured after: **2** transfers — the one in flight when the peer died, and the one for
the boundary the leader reached afterwards.

**Verification.**

| Case  | Setup                                                                                              | What it asserts                                                                                                                                                                                                                                         |
| ----- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S63` | three processes, nothing written                                                                   | every replica reports no snapshot, floor 1, and no restore                                                                                                                                                                                              |
| `S64` | a follower killed, thirty writes and a delete, the leader compacted past it, the process restarted | the envelope arrives (`wireInstalls` 1..4, not one per write), and the revived node's own SQL port returns rows **equal** to the leader's, with the deleted key absent                                                                                  |
| `S65` | the same node after catch-up                                                                       | the boundary it restored past is beyond what it had applied, it is still a follower, and the read costs no proof                                                                                                                                        |
| `S66` | that node killed again, after its second install                                                   | it boots from the envelope **it** persisted (`restore: complete`, zero peer installs) and converges to the leader's rows once a leader tells it the commit index — the envelope is durable, and the entries above it are re-applied rather than assumed |

Regression surface: the raft-core patch changes replication progress, so the suites that measure
it were re-run on the new build — `cluster-engine-durability` (AC-C7: a full-cluster restart after
compaction), `cluster-wal-projection` (the floor follows the boundary), `cluster-sql-read`,
`cluster-drills`, `cluster-partition`, `cluster-membership`, `cluster-scaling`. Twenty-one cases
in four files, sixteen in the next four, all green; the package's own 260 files / 3 408 cases stay
at 99.37 / 99.37 / 99.67 / 98.41 with no file below 95.

**What this does not claim.** The transfer count is bounded by _boundaries_, not pinned to a
number: a longer outage compacts more and sends more, and the case asserts a range with the
mechanism written down rather than an equality a loaded runner could break. The envelope is still
the whole state — a real engine that can stream a delta would send less, and the port says nothing
about that. And the drill stops one follower; a cluster that loses its leader mid-transfer is
`AC-C51`'s subject, measured with the engine replica it was built for.

## IT-292 — The control that was green where the defect was

Issue #7 measured the reach the guard admits — a dependency hoisted out of an extension's tree
resolves the core package from its own files, which are outside every extension root — and then
measured the one control the documentation names for it:

> "What covers it is the layout diagnosis, and since issue #6 that diagnosis runs **by default**"

That control answered `ok: true` on a genuinely split install, `ok: true` from any working
directory other than the install root, and saw **no copies at all** on the second boot of a
process. Three defects, one story: the compensating control was green exactly where the reach it
compensates for happens. Each is now a refusal, and each repair has a case that was measured red
with that repair reverted.

| Defect, as measured                                         | Why it was green                                                                                                                                                                                                                                            | Repair                                                                                                                            | Case         |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `copiesSeen=2  ok=true` — "1 split package(s) declare none" | the diagnosis looks for `novadb.singleton` / `moduleScopeState`, `riskOf(undefined)` returns `[]`, and `@agentix-e/db-node` published only `novadb.contract`                                                                                                | `novadb.singleton: true` in the package's own manifest                                                                            | `S67`        |
| `cwd=…/fixtures  copiesSeen=0  ok=true`                     | `process.cwd()` _was_ the definition of the install root, which is true for `npm start` in the app directory and false for a systemd unit, a container `ENTRYPOINT`, a supervisor, or `node /opt/host/main.js`                                              | `subjectsOf` names `ownPackageRoot()` — the fact `OWN_ROOT` in the reach guard already uses — and keeps `cwd` as a second subject | `S69`        |
| `first boot seen=2`, `second boot seen=0`                   | the probe created its file inside the subject's directory, so once any extension had been loaded the guard attributed the question to that extension and refused it; the probe caught the refusal and returned `null`, which the port documents as "absent" | the probe asks as nobody's module (`os.tmpdir()` identity) and passes the subject as `paths`                                      | `S68`, `S70` |

**Two callers decide, and both read the caller.** The third repair is not stylistic. Node answers
a request that names the _caller's own package_ from that package and ignores `paths` — measured:
`createRequire('/…/packages/node/__probe__.cjs').resolve('@agentix-e/db-node/package.json',
{ paths: [app] })` returns `packages/node` — so a probe file inside the package under test cannot
ask about it at all. And the guard refuses a resolution made _from inside an extension root_,
which is exactly where the old probe put itself. A directory that belongs to no package satisfies
both by construction, and `paths` then decides only where the answer comes from.

**The declaration is `singleton`, not four export names.** Issue #7 proposed
`["ProviderRegistry", "InterfaceRegistry", "sharedStore", "ExtensionRegistry"]`. The three
registries are classes: a second copy gives a second class, which is identity — what `singleton`
states, and what `riskOf` turns into "process-unique identity". `sharedStore()` keys its cell with
`Symbol.for`, which is process-global _on purpose_, so a second copy reaches the same cell and
declaring it would name a risk the symbol registry already removes. It would also make gate rule
10 refuse the imports `packages/cluster`'s integration test and three harnesses legitimately make
— a gate that fires on the host for a rule about consumers.

**Verification.** `e2e/tests/extension-boot-twice.test.ts` boots a real host, once or twice, in one
process, on apps `npm install` produced (`installCoreCopy` places the second installation in the
extension's own tree):

| Case  | Setup                                                                                                      | What it asserts                                                                                                          |
| ----- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `S67` | two installations of `@agentix-e/db-node`, working directory inside the app                                | refused `E_SHARED_DEP_MULTIPLE_COPIES`, both paths named, `at risk: process-unique identity`, and no extension evaluated |
| `S68` | boot one loads an extension (`sharedPackages: []`), boot two diagnoses                                     | the second boot still refuses, and names the copy **only** the extension's directory can answer for                      |
| `S69` | the working directory one level above the app, `@agentix-e/db-extension` installed twice, `failOnAnySplit` | refused, and both copies named — one of them reachable only from where the host lives                                    |
| `S70` | one installation, two boots                                                                                | `ok: true` twice, the same message, both extensions loaded — the control against a diagnosis that refuses everything     |

Each was measured red on its own: reverting the manifest declaration reddens `S67`; reverting the
probe's identity reddens `S68` and `S70` (the second because a probe inside the package
self-references, so the host's own root reports a _copy of itself_ as a second installation);
reverting the subjects reddens `S69` alone.

**A measurement hazard this iteration had to remove.** Vitest exports `NODE_PATH` pointing at
pnpm's shadow store, where every package in the workspace resolves from every directory. Under it
the third case passed with the subjects repair reverted: a host whose working directory was an
empty temp directory still resolved `@agentix-e/db-extension` to `packages/extension`. The child
is spawned with that variable deleted, because it is an artefact of the test runner and not a
layout any deployment has; the same hazard applies to any suite that measures where a package
resolves from, and it is worth remembering when one of them starts passing for no reason.

**What this does not claim.** The hoisted reach itself is still admitted — no predicate on the
caller can name a module that is not the extension — and the boundary is unchanged; what changed
is that the deployment producing it no longer boots green. Issue #7's option (c), "let a refusal
be `unknown` rather than `absent`", is not implemented: once the question is attributable a
refusal cannot arise, and a channel that only fires when the probe is misattributed would be a
branch no deployment reaches. Node 20's ESM gap is untouched. And the diagnosis still reports
what it can see: a copy behind a `resolutions` override that no subject resolves is invisible to
it, which is a property of asking Node rather than of this repair.

## IT-293 — The program that was measured as a different program

The harness gate said `harness/extension-host-twice.mjs` — the program the four boots of issue
#7 run in — was at **91.66 % branches**, and nothing in it was unused. The one arm no run could
take was the second half of `if (!RAW) { …exit(2) }`: an `if` without an `else` is a two-way
branch, and the absent `else` is a path that does not exist. The file was repaired by stating the
same decision as one branch whose two arms are both real cases:

| Arm                     | Case  | Assertion                                                             |
| ----------------------- | ----- | --------------------------------------------------------------------- |
| no configuration        | `S71` | the sentence on stderr names the variable, and the exit is `2`        |
| no configuration's twin | `S72` | with no IPC channel the report goes to **stdout** and the exit is `0` |

`S72` exists because the cheaper repair — delete the stdout fallback and keep one arm — would
have bought the number with a capability: running the program by hand is how a layout gets read
outside the suite that asserts it. The program now reads 100 % on all four dimensions.

**The larger finding came from trying to judge the fixtures.** `harness/extension-fixtures.mjs`
reported `functions 94.44 %`, with `buildExtensionFixtures` named as never called — a function
every suite that imports the file calls in `beforeAll`. It is not uncalled. V8 records byte
offsets into the text the engine actually ran; the conversion parses the file **on disk**; and
this program is the one in the directory that suites _import_ rather than _spawn_, so Vitest
rewrote it before Node saw it. Measured: **157 313 bytes** of record against **28 962 bytes** of
file, so every node was attributable to whatever sits at that offset in the other text — a number
about a file that is not the one named.

A record is now refused when it cannot be about the file: `addressesFile` compares the last
offset the record names with the file's length, in one direction only. A faithful record may end
a **few bytes short** — V8's last range stops before a trailing comment, measured at 20 bytes in
`extension-host.mjs` — and a record that is _longer_ than the file is the impossible case, which
is the one Vitest's transform produces. A refused record is dropped rather than attributed, so
the program is reported as unmeasured with its reason instead of measured wrongly, and `report`
prints the discrepancy for a reader:

```
  drift: harness/extension-fixtures.mjs: 156973 bytes measured against 28962 on disk, so its offsets name other nodes
```

**A record is also a number about a scope.** The same file at the same commit, over the suites
that import it:

| Suites that imported it | 1      | 2      | 4      | 5      |
| ----------------------- | ------ | ------ | ------ | ------ |
| branches                | 51.61% | 54.83% | 67.74% | 68.75% |

Nothing eroded between those runs; children stopped importing the file. A subset says which
branches a change touched — it cannot judge a record, and the gate's own docstring now says so
next to the numbers, because a red on a subset is a report about the measurement rather than
about the debt.

**Verification.** `S71` and `S72` are the two arms above; `S72` was measured red by deleting the
stdout fallback (`SyntaxError: Unexpected end of JSON input` — the report is simply not there).
Three cases in `harness-coverage.test.ts` cover the drift rule: a record shorter than the file is
admitted, a longer one refused, a refused one measures nothing and names both byte counts, and a
drifted program whose entry is in `UNMEASURED` becomes a sentence with a reason rather than the
finding "no suite loads it".

**What this does not claim.** `extension-fixtures.mjs` has no measured number until a suite
spawns it instead of importing it; the entry says that rather than carrying a percentage. The
transform is not the gate's to remove — a runner that rewrites a module is doing its job — so the
rule is refusal, not repair. And the other programs in the directory are unaffected: each is
spawned, so the text V8 ran is the text on disk, and `extension-host.mjs`'s 20-byte tail is the
measured size of the asymmetry the rule allows.

## IT-294 — The dimension that read two numbers for one commit

The gate's first real run after `IT-293` failed on five programs it had been passing, and on the
program `IT-293` had just brought to 100 %: `extension-host-twice.mjs` read **64.28 % branches**
on the runner against **100 %** on the workstation, at the same commit, with the same six cases
passing. Five programs had _fallen_ — `sql-replica.mjs` from 69.69 % to 36.36 %,
`cdc-relay.mjs` from 65.62 % to 57.81 %, `file-kv-engine.mjs` from 40.62 % to 32.81 %,
`federation-gateway.mjs` by 2.41 points, `published-probes.mjs` from 100 % to 0 % — and none of
them had been edited.

**The two logs side by side named the dimension.** Same runner image, same Node 22.15.1, same 52
suites:

| Program                    | lines  | statements | functions | branches          |
| -------------------------- | ------ | ---------- | --------- | ----------------- |
| `cdc-relay.mjs`            | 85.86  | 85.14      | 86.66     | 65.62 → **57.81** |
| `sql-replica.mjs`          | 86.66  | 82.00      | 75.00     | 69.69 → **36.36** |
| `raft-node.mjs`            | 85.62  | 85.29      | 91.66     | 65.55 → **78.88** |
| `extension-host-twice.mjs` | 100.00 | 100.00     | 100.00    | 64.28             |
| `published-probes.mjs`     | 93.18  | 93.61      | 76.92     | 0.00              |

Thirteen of thirty programs moved, all of them on `branches`, none of them on the other three
dimensions by a hundredth. The last two rows are the ones that read a _different_ number for the
same file in the two runs: the program `IT-293` had just repaired, and the one whose only
block-covered child disappeared (`published-probes.mjs`, whose lines, statements and functions fell
because `IT-293`'s refusal dropped the transform's record — that part is deterministic). The mechanism is in the instrument: V8 writes **block** coverage only
for the functions a process had compiled when it wrote its dump, `ast-v8-to-istanbul` can only
count a branch from a block record, and the merged branch count is therefore a union over whichever
children happened to have compiled the function. `published-probes.mjs` is the clean case: one run
had one child with block coverage, the next had none, and the dimension read 100 % and then 0 % for
an unchanged file.

**The decision is to stop judging a number that is not a measurement.** `JUDGED` names the three
dimensions the floor and the ratchet act on — lines, statements, functions — and `branches` is
printed in the table and excluded from both. It is not a retreat from branch discipline: branch
coverage is judged where it reproduces, by vitest's own v8 numbers over each package at the same
95 % floor, and by Stryker over their branches. It is a refusal to spend a gate's authority on a
coin flip — a red that arrives because the runner scheduled four workers differently teaches the
team to ignore the gate.

`BELOW_FLOOR` was then re-recorded from the runner, judged dimensions only. Twenty-nine of the
thirty programs are short on at least one of them — the harness is the campaign's real debt, and
`IT-2026-12-12i` is where it is paid — and the table now tightens itself only on numbers that
repeat: `federation-decision-site.mjs` reaches 95.00 % functions exactly, so its entry keeps lines
and statements and drops the dimension that is paid.

**Verification.** `check` run against the runner's own rows and the new table: **0 findings** and
32 debt lines (29 below floor, 3 unmeasured). `harness-coverage` is 42 cases, one of them new: a
program at 12.34 % branches produces neither a finding nor a debt, and the table prints the number
and says `0 below 95 %`. The local sweep is unchanged — this file only decides what a number means.

**One run later — the band.** The next runner run moved one number the first two had held:
`manager-node.mjs` read `statements 88.50 %` and then `87.93 %`, with its lines and functions
unchanged, and the gate failed it by 0.57 of a point. The mechanism is the same one `12p` recorded
for the harness as a whole — a scenario that waits for a convergence takes the paths it reaches in
the time it has — so an exact comparison on a path-sensitive number is a gate that fails when the
machine is busy. `TOLERANCE` is one percentage point, and the comparison now reads "more than a
point below the record", not "below it". The band does not accumulate: the record does not move, so
two runs each a point lower read two points down and trip it.

**What this does not claim.** The branch number is not trusted; it is reported because a reader
wants it and because a program that reaches 0 % is telling you something even if the exact value is
noise. Nothing here makes the other three dimensions reproducible across _machines_ — the record is
runner-measured and `report` prints the environment beside it, which is why a workstation that
measures lower is not evidence of erosion.

## IT-295 — The cadence a host can stop

`IT-289` shipped `ClosedTimestampLedger` together with a sentence about what it deliberately was not:
_it does not poll, schedule, retry or own a timer_. The boundary was right — a router with a
background task a host cannot stop outlives its deployment — but the cost was left to every host:
the same loop, written again, or `bounded_stale` simply not served. This iteration ships the loop,
in its own object, with the handle.

| Decision                           | Why                                                                                                |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| the first round runs at `start()`  | otherwise the level is refused for one interval after every restart, and the interval is minutes   |
| a tick during a round is `skipped` | a cadence is a floor on the gap between rounds, not a queue that grows with the latency            |
| `stop()` returns a promise         | closing sockets on a synchronous stop turns a shutdown into a reported transport failure           |
| `stop()` clears the timer first    | no round can start after the caller asked it to stop, and the in-flight one is awaited             |
| the timer is `unref`'d             | a library must not keep a host alive; a host that wants the cadence to matter holds something else |
| `nodes` is a function              | membership moves: a list captured at start keeps reading a member that left                        |
| an `onRound` throw is swallowed    | a monitoring outage must not become a correctness outage                                           |

**Measured.** `IT-295` is 9 cases with real timers — no fake clock, because the subject is a timer
and a case that replaces it measures the replacement: the first round without waiting, rounds on the
interval, a held reader showing one read across many ticks with `skipped` rising, a rejecting reader
that costs one node and not the cadence, membership asked every round, a `nodes()` that throws
counted as `roundFailures`, an observer that throws without stopping the timer, `stop()` idempotent
and final across four intervals, and a `RangeError` for a non-positive interval.

`S64` is the same object over two real datacenters: six processes, two CAs, status pages read over
mTLS, **no `refresh` call anywhere in the case** — the facts are there because a timer asked for
them — a `bounded_stale` verdict served from those facts, and a `stop()` after which four intervals
pass with the round counter unchanged and the verdict still served (a fact is a promise about the
past, so stopping the cadence does not retract it).

**Coverage.** 100 % lines, statements and functions, 96 % branches. The two branch arms not taken
are one guard: `if (this.stopping !== undefined) return` in `tick`, whose true arm is a timer
callback already queued when `stop()` runs. A test cannot schedule that race, and the guard stays,
because it is the difference between "stop is final" and "stop is final unless a tick was already in
the queue" — the exact failure the handle exists to prevent.

**Also corrected.** The federation user guide said `consistency` was "carried in the query type and
is not yet consulted by the router". That has been false since `IT-288`: `planQuery` calls
`getConsistencyVerdict`, and `bounded_stale` is the level it decides. The guide now has a section for
it, with the reader callback, the ledger, the poller and the three counters.

**What this does not claim.** No jitter and no backoff: the cadence is the operator's number, and a
deployment whose `skipped` rises needs a slower interval rather than a smarter poller. No per-node
retry policy — one round reads each node once and the next round is the retry. The poller does not
decide whether a fact is stale; the gate does, against the query's clock. And `stop()` cannot cancel
a read that has already started: it waits for it, which is the only thing it can honestly do.

## IT-296 — The copy that would not answer

Issue #8 measured the one shape the split-install refusal did not reach, and it is the shape a
half-finished install leaves: a `package.json` truncated mid-object. Node reads that file to
interpret _any_ request for the package, so `@acme/kit/package.json` and `@acme/kit` fail alike.
`nodeCopyProbe` caught both failures and answered `null`, whose documented meaning is "the package is
absent", `collectCopyEvidence` dropped the subject, and `diagnoseCopies` pronounced the layout clean:
`no shared dependency is installed twice (1 package(s) observed)` — for two copies on disk, one of
them the copy an extension was already failing to load.

The fix is one distinction, made where the information exists and thrown away nowhere after that.

| Decision                                      | Why                                                                                                                                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a third answer, not a flag on the second      | `null` and "present but unreadable" have different remedies, and a caller that must check a boolean to tell them apart will forget                                                     |
| classified by the resolver's code             | `MODULE_NOT_FOUND` and `ERR_PACKAGE_PATH_NOT_EXPORTED` are absence — the second is a package that hides its manifest and falls back to its entry point; everything else reached a file |
| both attempts classified                      | the entry-point fallback fails with `ERR_INVALID_PACKAGE_CONFIG` too, and a probe that only classified the first attempt still answers `null`                                          |
| the directory is walked, not parsed           | the error's `path` is empty on Node 22 and 24 and its message is prose; `node_modules` upward is what the resolver walks before it parses anything                                     |
| the row carries `manifestError`               | the evidence says "a copy is here" and "what it declares is unknown" in one object, so the declaration reader cannot read the working directory's manifest by accident                 |
| `unknown` is reported apart from `duplicates` | a split is a count that is too high; an unreadable copy is a count that cannot be taken. Both refuse, and only the first can be rendered copy by copy                                  |
| one unreadable copy refuses on its own        | a count that could not be taken is not a count of one — the promise the extension docs already made at line 608                                                                        |

**Measured.** `IT-296` is 13 cases on a real `node_modules` tree: the refusal with its directory and
code, the readable copy from the directory that has one, `null` for a package that is not installed,
the entry-point attempt classified on a manifest whose `exports` target is invalid, the exports
fallback still resolving a healthy package that hides its manifest, the walk bounded out of the
answer at 33 directories, the evidence row and its surviving range, a refusal with one counted copy
and one uncounted, a refusal when the only copy is the uncounted one, both findings together, the
healthy control, the boot assertion throwing with the diagnosis attached, and the same layout one
file's bytes apart from a named split.

`S73`–`S75` are the deployment: `npm pack` and `npm install` produce the app, the nested copy's
manifest is truncated on disk, and a real host process reports both the diagnosis and the call
`startExtensionHost` makes — refused with `E_SHARED_DEP_MULTIPLE_COPIES`, naming the file — then
`S75` restores those bytes and the same boot is refused as a split. Nothing in the suite writes a
diagnosis it did not read from the process.

**Coverage.** `copy-evidence.ts` 99.42 % lines, 97.22 % branches, 100 % functions; `diagnose-copies.ts`
100 % lines, 98.43 % branches. The one uncovered line is `codeOf`'s `'Error'` arm: Node attaches a
code to every error its resolver raises, so the arm is there for a caller's own probe rather than for
the shipped one.

**Also corrected.** The extension guide said the subjects were "the host's working directory and each
extension's own directory". Since `d38ff921` they are the host's install root **and** its working
directory plus each extension — and the install root is what makes the diagnosis work from a systemd
unit, where the working directory is somewhere else entirely.

**What this does not claim.** No repair: a manifest it cannot read is named, located and refused, and
rewriting it would be guessing at what the install meant. No detection of a copy whose _directory_ is
unreadable as a directory — that failure is reported with the resolver's message and no path, because
inventing one is worse than saying the walk found none. And the walk is bounded like the manifest
walk: a subject more than 32 directories from the copy is reported without a path rather than followed
to the filesystem root.

## IT-297 — The report that agreed with the page

The first CI run of this iteration failed `check:test-counts` with nine findings, and every one of them
was true: the page said 4 500 cases in 268 files, the runner said 4 506 in 269. The page and the
report beside it **agreed with each other** — both came from a coverage run made before
`IT292-…test.ts` existed — and that is the failure mode no comparison between the two can see.

A report's mtime is when its run finished; a test file's mtime is when it last changed. A file that
changed after the run was not in the run, whatever the report says, so the gate now reads the package's
`src/` tree and refuses a report that is older than any test file in it — before `--write`, because
rewriting the page from such a report would make the page agree with a run that never happened.

| Decision                    | Why                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| mtimes, not a file list     | a list of the suite's files is a second definition of the suite, and the first one to drift is the copy nobody runs |
| whole seconds               | one command writes the report and touches nothing else; comparing milliseconds would report the clock               |
| before `--write`            | the repair path must not launder a stale report into a page                                                         |
| every target, not the first | three pages, three reports, one check                                                                               |

**Measured.** Three cases in `check-test-counts.test.mjs` (36 in the file): a file written 400 ms later
in the same second is not a finding while one written two minutes later is; the walk finds
`*.test.ts` and `*.spec.ts` and skips a packaged copy under `node_modules` and `dist`; and a stale
report fails both the audit and `--write` — with the page's bytes unchanged and a control that passes
once the file is older than the run.

**What this does not claim.** It does not know _which_ files a suite collects: a test file the
configuration excludes and nobody edits is not a finding, and one that is edited but excluded is —
the remedy is the same run either way.

## IT-298 — The reason that does not move when the members do

Issue #8's last observation, measured while checking `IT-290`: `ConsistencyVerdict.reason` was the
**first** blocked node's reason in registration order. The same query over the same facts named
`E_NO_CLOSED_TS` on one run and `E_STALE_BOUND_EXCEEDED` on the next, because the election decided
which member the deployment registered first. `detail` carried every node's comparison, so nothing
was lost — but a caller that logs `reason` logged two different sentences for one state, and a
diff between two boots of one deployment showed a difference that was not there.

| Decision                             | Why                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| a vote, not a severity order         | a severity table is a policy someone has to keep in step with the reason union; a majority is a statement about the facts that holds in any order |
| ties broken by the reason's own name | an even split still has to answer, and the rule has to be stated rather than emergent                                                             |
| `detail` unchanged                   | it already names every node; the label is one of several either way, and sorting the detail would pretend the reasons were ordered                |

**Measured.** `IT-298` is five cases: the majority wins over the first registered node, the same four
members registered in the opposite order give the same reason (the property that made the change
necessary), a two-two tie resolves by name on both registrations, a single node keeps the answer it
alone gave, and a satisfied verdict still states no reason at all. Every case asserts the set as well
as the label, so a rule that answered consistently by answering wrongly would fail.

**Coverage.** `FederatedQueryRouter.ts` 97.9 % lines and statements, 100 % functions, 96.01 %
branches. The federation page now counts what the suite runs: 2 270 cases in 171 files.

**What this does not claim.** `blockedNodeIds` and `detail` still follow registration order — the
first is the order a deployment asks its members in, and the second is the record rather than the
label. Nothing here says the two runs would have been wrong; both were true of the state they
described, and what a caller diffing them needed was the same sentence for the same facts.

## IT-299 — The reader every host was writing for itself

`IT-288` taught the router to decide a `bounded_stale` read from a member's closed timestamp,
`IT-289` gave the package a ledger to hold the fact, and `IT-295` gave the ledger a cadence. The
one thing still missing was the step before all three: getting the fact out of a control page.
`GroupSummary.closedTimestamp` is on `GET /control/status` (C-02) and a `ClosedTimestampReader`
takes four numbers, so between them sat a parse — which group row, which fields, whose clock
becomes `observedAt`, and what a document that is not a status page means.

Three suites in this repository had written it. `IT-287`'s wrote one version, `IT-289`'s another,
and `S62`'s a third, each slightly differently, which is the evidence a fourth copy was coming.
It is now `controlTimestampReader`, one function over one port.

| Decision                                              | Why                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a port (`status(member)`), not a URL                  | addresses, TLS, authentication and retry are deployment facts; the shape of the page is the contract, and only the second belongs in a middleware                                                                                   |
| a page that is not a status document **throws**       | read as `null` ("nothing to prove") a wrong URL or a proxy's error page becomes a member that looks merely behind for ever, with the read refused and nothing in the report pointing at the fault — issue #8's lesson, one layer up |
| several groups and no configured `groupId` **throws** | returning `groups[0]` would report one shard's freshness as another's, which is wrong only for the queries nobody watches                                                                                                           |
| no row for the group is `null`                        | the member answered about itself and has no proof for that group: a fact about the deployment, not a transport fault, and the router is the one that says `E_NO_CLOSED_TS`                                                          |
| `observedAt` from this process's clock                | the age a router can act on is its own age for the evidence; the member's instant is already inside `closedTs` minus `marginMs`                                                                                                     |
| the numbers are passed through unchecked              | the ledger owns the shape of a fact and names the field that is not one; a second validator here would be a second definition, and the copy that drifts is whichever a test does not run                                            |
| a numbered `groupId` matches a named one              | a control plane numbers its groups on the wire and a configuration names them; strict comparison would miss every real row                                                                                                          |

**One defect found on the way, and fixed here.** `refresh()` counted a fact it had refused as
`observed`: `observe()` answered a boolean and the round ignored it. A member whose page carried
`closedTs: "soon"` therefore produced a round that read healthy while the ledger held nothing for
that node — and the read that followed was refused for a reason no report contained. `observe()`
now answers `stored`, `not-newer` or `malformed`, and a round reports the third as `rejected`,
with the field. `failed[]` also carries the error's own `code`, because a message is prose and a
code is what a dashboard counts.

**Measured.** `IT-299` is 10 cases: the fact and its clock, a numbered group matched against a
named one, the only group taken when the member hosts one, ambiguity refused with the count in the
message, the configured row read out of a page carrying several, `null` for a missing row, a row
without a proof and a member hosting nothing, an unrecognised document refused by name and by
code, five shapes of page refused (`groups` not an array, entries that are not rows, a `null`
proof, a bare array, `null`), the numbers handed to the ledger which reports the field, and a
transport failure reported as that node's (`ECONNREFUSED` carried, a plain `Error` not invented
into one). `IT-289` grew to 8 cases with the outcome union and `rejected`.

`S77`/`S78` are the deployment, on the arrangement `S62` already had — two real clusters, three
processes each, two CAs, mutual TLS, a control plane on every node. `S77` points one member at
`/control/health`: a real endpoint, a real 200, a real JSON body with no `groups` in it. The round
reports that member as `failed` with `E_CONTROL_PAGE_UNRECOGNIZED`, the honest member as
`observed`, and the read is still served — narrowed to the member that could prove itself, with
the misconfigured one named. `S78` reads a real status page for a group the cluster does not host:
`missing`, no failure, and the router refuses with `E_NO_CLOSED_TS` naming the member. The pair is
the difference between a document that could not be read and one that says "no".

**Coverage.** `controlTimestampReader.ts` and `ClosedTimestampLedger.ts` are 100 % on all four
dimensions; the package is 99.54 / 99.54 / 100 / 98.69 and the federation page now counts 2 281
cases in 172 files.

**What this does not claim.** It does not choose which box answers for a member: leader, follower
or read replica is a routing decision the deployment already made, and passing a follower's page is
how a fact a follower can actually defend is obtained. It does not repair a malformed page, and it
does not retry: a refusal costs one member one round, and the next round is one interval away.

## IT-2026-12-12i — the first program: `control-node.mjs`

The campaign's ledger named 28 programs and 32 debts, and `control-node.mjs` was the worst of
them on functions: 36.84 %. The reasons were not test-only code. This program is the fixture the
control-plane suite spawns, and the suite drove exactly one frame through the socket C-02
reports — `apply` — while the process registered handlers for eight. Two states a deployment
reaches were also never produced: a node started without its configuration, and a supervisor's
stop signal.

Three cases, and the numbers they moved:

| Case     | What it produces                                                                                                                                                                                                            | Function                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `AC-C36` | every command a deployment sends — `health`, `role`, `apply`, `applyBatch`, `query`, `verdict`, `position`, `snapshot` — through the socket, a queue and a frame, plus `snapshotIntegrity` refused with `E_UNKNOWN_COMMAND` | the seven handlers the suite had never reached |
| `AC-C37` | a node whose environment line is missing: names `CONTROL_NODE_CONFIG` on stderr and exits 2                                                                                                                                 | the configuration guard                        |
| `AC-C37` | `SIGTERM` and `SIGINT` on a running node, each ending it with status 0, and an unknown IPC command that is ignored rather than read as a stop                                                                               | both signal handlers and the command guard     |

**Measured.** `control-node.mjs` lines 72.72 → 93.18 %, statements 67.3 → 88.46 %, functions
36.84 → 78.94 %. The debt entry records the new numbers; what remains is `main()`'s fatal
handler, reachable only by a process that fails while booting its face, and this instrument has
no honest way to fail there.

`AC-C36` is also the case the acceptance criteria were missing: C-02's promise is that the port
it reports "is a socket that answers a real request", and a face that decoded one command and
dropped seven would have kept that promise. Eight answers now come from handlers the harness
registered, and the control page's queue counters are read after the socket work rather than
narrated by the face.

## IT-2026-12-13g — the second program, and the frames nobody sent

The campaign's next two entries were `file-kv-engine.mjs` at 46.15 % lines and `edge-node.mjs` at
52.63 % functions. Neither turned out to be a testing problem first; both were product questions
wearing coverage numbers.

### The engine that the package's own kit had never met

`FileKvEngine` is written against the _published_ SPI, and the reason it exists is a claim: an
operator's own engine can be replicated. But the published kit — `runEngineConformance`, the
executable definition of the contract — had only ever been run against two engines **inside**
`packages/cluster`. A green pair proves the contract holds for two encodings; it does not prove it
can be met from outside, and a suite that imports the kit into its own process cannot settle it
either: the engine is a `.mjs` file, and V8 records a rewritten copy when a runner loads it.

`harness/engine-conformance.mjs` is a program, not a suite. It loads an engine module by path,
supplies a twenty-line `describe`/`it` shim (the kit's documented minimum — no runner, no globals),
and prints one JSON verdict. An operator can run it against their own engine without installing
anything. Four things are proved, each by a separate process:

| Phase                            | What it settles                                                                                                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contract`                       | all 24 published cases pass against an engine the package does not ship                                                                                                           |
| `refusals`                       | every malformed command and snapshot is refused **and** leaves the journal intact — the part a kit cannot express, because only the engine's encoder can make a malformed command |
| `restart-write` / `restart-read` | a second process recovers the applied index and the deletion state, ignores a journal line below the snapshot watermark, and resumes writing at the index it recovered            |
| `restart-corrupt`                | a snapshot whose bytes no longer match its checksum stops the next process instead of being served                                                                                |

Ten cases (`AC-K1..K10`) drive the program. Two of them exist so the rest cannot pass vacuously:
`AC-K2` points the same program at an engine that ignores `del` and treats `restore` as a no-op and
requires the 24-case verdict to name those failures; `AC-K10` runs the refusal table against the
same broken engine, which is how a checker that cannot say no is caught.

**Measured.** `file-kv-engine.mjs` lines 46.15 → 100 %, statements 45.34 → 100 %, functions 50 → 100 %.
The debt entry is deleted; the gate fails on an entry that stays after it is paid. The new program
measures 100 % on all three judged dimensions.

### The child that was measured was not the child that worked

`edge-node.mjs` read 73 % lines and 52.63 % functions with every frame the suite sent. The suite
sent `query get`, `apply`, `health`, `role`, `position`, `snapshot` and `snapshotIntegrity` — and no
case had ever sent `applyBatch`, `query keys` or `query size`. Those are three product surfaces,
not test conveniences: a batch is the throughput path, and a face that answered `get` while failing
`keys` would have passed every acceptance case it had.

Adding them was not enough, and the reason is worth recording: **the node that served the whole
surface was the one `AC-E4` kills on purpose**, and a `SIGKILL`ed child writes no V8 dump. The
campaign's instrument was right and the suite was measuring the wrong process. `AC-E15` therefore
drives the _restarted_ node through the same surface — batch, keys, size, both read verdicts — which
is both the missing coverage and a claim the suite never made: a recovery that restores the data but
leaves the frame surface half-wired would pass a read and fail an operator's first batch write. Two
states a deployment reaches were also never produced: a supervisor's `SIGTERM` (`AC-E16`) and a node
whose data directory cannot be created, which must say so and exit 1 rather than listen and answer
"not ready" forever (`AC-E17`).

| Case     | What it produces                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `AC-E13` | a two-entry batch commits as one log entry; `keys` and `size` answer afterwards                                                    |
| `AC-E14` | an empty batch is refused with `E_PROTOCOL` and consumes no log index                                                              |
| `AC-E15` | after a crash and restart: batch, keys, size, a strong verdict with a numeric read index, and `E_NO_CLOSED_TS` for the bounded one |
| `AC-E16` | `SIGTERM` on a running node ends it with status 0                                                                                  |
| `AC-E17` | a data directory that is a file: a fatal error naming `EEXIST`, exit 1                                                             |

**Measured.** `edge-node.mjs` lines 73.33 → 95.00 %, statements 73.01 → 93.65 %, functions
52.63 → 84.21 %. What remained was four statements and three functions, and three of the four were
_the interface's_ fault rather than the suite's: the outbox's `appendBatch`, `write` and
`getLastWrittenIndex` were declared by `IOutboxWriter` and called by no component. IT-303 removed
them from the declaration (see below). Functions left the record with them — 84.21 → **100.00**,
three unreached functions gone — and what remains is the boot refusal, the `!msg.cmd` guard and the
dispatcher's `catch`: the record now names those two dimensions, at the numbers the runner measured
(**94.82 / 93.44**), not the 98.27 / 96.72 one local suite read for the same commit.

**One thing `AC-E15` taught about `AC-E10`.** The bounded-stale refusal is _returned_ as a verdict
with `reason: 'E_NO_CLOSED_TS'`, not thrown, and `AC-E10`'s `.catch(...)` shape meant it would have
passed for a thrown error too. The assertion was about the code, not the mechanism. `AC-E15` asserts
`allowed === false` and the reason together, so the mechanism is now part of the acceptance.

## IT-2026-12-13h — the observer that ended the host, and the copy counted twice

Two open issues, both measured before they were fixed and both red first.

### #10 — an `async` observer ended the process

`ClosedTimestampPoller` states its boundary in one sentence: "a poller that died because a dashboard
callback threw would be a monitoring outage causing a correctness outage". The synchronous half held;
the asynchronous half did not. `onRound` was typed `(report) => void`, which an `async` function
satisfies, and the call was not awaited — so a rejected promise was an unhandled rejection, and
Node's default for that is to end the process. `start()` runs one round immediately, so a host that
started polling and then served was dead before its first query. The option is _invited_ to do I/O
("a status page or a metric"), and `async` is the only way to write one.

The fix is two lines and a type: `void | Promise<void>`, and a returned promise is watched for its
rejection and dropped, exactly like a throw. It is deliberately **not** awaited — a slow dashboard
must not hold the cadence any more than a broken one may end it. `IT-295` gains a case with an
`unhandledRejection` listener installed, because "still running" alone would pass on a Node that only
warns: with the guard removed the case records **three** rejections and fails; with it, zero.

### #9 — one broken directory, counted per subject

`CopyDiagnosis.unknown` is documented as "a count that could not be taken", and the evidence is one
row per _subject_ — the working directory and every extension installed under it — because that is
how a split is detected. `unknown` was built from those rows before the per-path grouping that
`duplicates` already used, so one broken copy at the app root was reported as two (or three, with two
extensions) and its paragraph printed once per subject. `duplicates` and `unknown` were two answers
about one run that disagreed.

The entries are now grouped by resolved path, and `path: ''` — the walk found no directory — is
counted once per package, because two subjects that could not find a copy are not two copies.
`IT296` gains two cases (two subjects on one broken directory; two subjects that found nothing), and
`S79` measures the boot path on the pinned layout: three subjects, one entry, one paragraph. Both
were red before the change — `S79` needed a rebuilt `dist` to say so, which is how the whole `S7x`
family is measured.

**What this does not change.** The refusal itself, its code (`E_SHARED_DEP_MULTIPLE_COPIES`), and
the rule that an unknown count refuses the boot exactly as a split does. The number was wrong in the
direction that reads worse — an operator counting directories from the sentence found one where it
said two — and it is the same class of error as #8's, one copy smaller.

## IT-2026-12-13i — the control plane nobody measured, and a gate that names the line

`edge-face.mjs` is 77 lines and read 68.96 / 65.62 / 66.66 on the runner. The missing twenty-odd
lines were not decoration: `drain`, `reload`, the `catch` that answers a command it could not apply,
`stop`, `SIGTERM` and `SIGINT`, the `main().catch` that reports a bind failure, and the two boot
refusals. Every one of those commands was **in use** — `face-control.test.ts` drives all of them
through `face-supervisor.mjs` — and the measurement could not see them for the reason this campaign
already recorded once for `edge-node.mjs`: the face that served the control plane was the one a
failover case killed on purpose, and a `SIGKILL`ed child writes no V8 dump.

### The suite that ends where it looks

`face-standalone-control.test.ts` spawns a face per case and ends it through the path the case
asserts: `stop`, `SIGTERM`, or a refusal that must not kill it. Two one-voter Raft groups stand
upstream, each with its own frame host, so a reload is proved by fact rather than by a counter — a
key written straight to the second state owner reads back through the face, and a key only the first
one ever had reads `null` afterwards, on a client that never reconnected.

| Case     | What it produces                                                                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AC-E18` | `status` names the face's own pid, port and upstream; one frame moves `served` to 1                                                                                    |
| `AC-E19` | an idle drain answers `{drained: true, inFlight: 0, queueDepth: 0}`; the next frame is refused `E_FACE_DRAINING`; the port still accepts a connection; `rejected` is 1 |
| `AC-E20` | a reload moves the state owner, and `status` reports the new upstream on the same port                                                                                 |
| `AC-E21` | a reload with `maxQueueDepth: -1` is answered with the validation's own sentence, the upstream is unchanged, and the face still commits                                |
| `AC-E22` | `{cmd:'teleport'}` and `{}` produce no message at all — the next message is the `status` reply                                                                         |
| `AC-E23` | `stop` answers, then exits 0, then the port is free                                                                                                                    |
| `AC-E24` | `SIGTERM` exits 0 — the signal a supervisor actually sends                                                                                                             |
| `AC-E25` | no `FACE_CONFIG` exits 2 naming it; a taken port reports `[edge-face] fatal` and exits 1                                                                               |

**Measured.** lines 68.96 → 100, statements 65.62 → 100, functions 66.66 → 100. The ledger entry is
deleted, because the gate fails on an entry that stays after it is paid.

### A number that is true on one machine and false on another

The same commit read `engine-conformance.mjs` at 94.93 % lines on the runner and 100.00 % on a
workstation, and `edge-node.mjs` at 91.66 against 95.00. Neither is a flake: the runner is Node
22.15.1 on four cores and the workstation is Node 22.13.1 on thirty-two, and V8's block coverage is
a statement about the text a runtime compiled. A gate that prints `lines 94.93% < 95%` therefore
sends its reader to reproduce a measurement taken on a machine they do not have — which is the one
thing they cannot do.

So the finding now carries the answer instead of the question: the unexecuted lines, read from the
same statement map the percentage is computed from, collapsed into ranges (`12-14, 30`), and the
number of **processes that recorded the file**. The two halves answer two different repairs — a
runtime that attributed a block differently is a record, a child whose dump never arrived is a suite
that killed the wrong process — and telling them apart from the log is the whole point.

`missedLines` and `lineRanges` are exported and tested directly: ranges against hand-written line
lists, and the lines against a **real dump** of the two-function fixture whose second function no
process called.

### The lines the runner named

The first run with the new sentence answered the question it was built for, in one line:

```
harness/engine-conformance.mjs: lines 94.93% < 95% —
  lines not executed: 62-63, 69-70, 86-87, 384-385; 8 process(es) recorded it
```

Those are the program's four boot refusals: no `ENGINE_CONFORMANCE_CONFIG`, a configuration
that is not JSON, an export the module does not have, and a phase the switch does not know. All
four were unreachable from the suite — `AC-K8` covers the fifth (`dir` absent) — and they are
exactly the paths an operator meets first when they run the program by hand, which is the use the
file's own header advertises.

`AC-K11`, `AC-K12` and `AC-K13` now drive them, and `runPhase` gained `config: null` (start with
no configuration) and a verbatim string (start with one that is not JSON). The eight processes did
not change: the gap was never a missing child, it was four arms no child had been asked to take —
which is the answer the process count was there to give.

**And the record moved with it.** Three more cases, `AC-E26..E28`, closed the supervisor's own
boot refusals (no `SUPERVISOR_CONFIG`; a face whose bind fails, so the supervisor's first `await`
rejects; and the `SIGTERM` path that stops the control plane and kills the face with it, asserted
on the child's pid rather than on the supervisor's exit). `face-supervisor.mjs` went 80.95 / 78.35 /
74.07 → **88.09 / 86.59 / 88.88** on the runner, and the record was raised to those numbers in the
same iteration — a debt that improves without the record moving protects nothing. What remains
there is the two arms of `ask()` that answer a face which hangs or answers `error`; this supervisor
hardcodes the only reload options a face can refuse, so neither can be produced through its
endpoints.

Two things follow from the honest version of this story. The first is that the workstation's
100.00 % was _wrong_, not merely different: those four arms had never run there either. The second
is that a measurement which cannot say "these lines never ran" cannot be argued with, and the
argument is worth more than the number.

### What this does not claim

The local sweep cannot reproduce the runner's numbers, and it cannot even run to completion on Node
22.13: `extension-guard-reach.test.ts` fails three cases because `module.registerHooks` arrives in
22.15, which `IT-285` already documents as a version matrix rather than a claim. That is a known
boundary of the ESM half, not a regression — and it is why the numbers above were recorded from the
runner and why the gate now prints the lines rather than only the percentage.

## IT-2026-12-13j — the two writers, and the failure that said nothing

`change-writer.mjs` is 73 lines and read 76.66 / 74.28 / 66.66. `audit-writer.mjs` is 79 and read
75.00 / 75.00 / 80.00. The missing quarter is not decoration, and the reason it was missing is the
one this campaign keeps meeting in a new costume: **both programs are consumed, never exercised.**
Four suites need a log to tail and a trail to read, so they boot a writer and ask it for records —
which is exactly the half of the program the suite needs. The half an operator meets has no caller:

- the boot refusal (`CHANGE_WRITER_CONFIG`, `AUDIT_WRITER_CONFIG` absent),
- a record the medium refuses,
- a directory that cannot be created,
- `SIGTERM`, which is what a container runtime sends,
- a message that is not a command at all.

Every one of those is a line an on-call engineer reads. None of them is on a path a suite that wants
ten records takes.

### A case per process, ending where it looks

`writer-programs.test.ts` spawns its own process per case and ends it through the path the case
asserts — `stop`, a signal, or a refusal — because a child that teardown `SIGKILL`s writes no V8
dump, and the number would then be a property of the teardown. The refusals are produced, not
simulated: a path through a regular file (`ENOTDIR` at `mkdir`), a trail directory removed under the
process that still holds it (`ENOENT` at the next append), and a writer configured with an empty
table name so the _log_ is the thing that refuses.

| Case     | What it produces                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `AC-W1`  | no `CHANGE_WRITER_CONFIG` exits 2 naming it, opens nothing, sends nothing                                                                 |
| `AC-W2`  | `status` before and after writes; `written` carries the LSN and sequence the log assigned; `stop` answers then exits 0                    |
| `AC-W3`  | `{}`, `{cmd:''}` and `{nope:true}` produce no reply at all — the next message is the `status` answer                                      |
| `AC-W4`  | a write the log refuses answers `error` with its own sentence, the position stays where it was, and the writer is still the one answering |
| `AC-W5`  | `SIGTERM` exits 0                                                                                                                         |
| `AC-W6`  | a log that cannot be created reports `[writer] fatal` on stderr and `fatal: true` to the parent, exit 1                                   |
| `AC-W7`  | no `AUDIT_WRITER_CONFIG` exits 2 naming it                                                                                                |
| `AC-W8`  | `status` and `stop` answer with the directory; three entries acknowledge `n` 0, 1, 2 with distinct ids; one segment is on disk afterwards |
| `AC-W9`  | a message without a command is ignored, and the next reply is the `status` one                                                            |
| `AC-W10` | a trail the disk refuses after `ENOENT` is a fatal, exit 1 — an acknowledgement is not invented                                           |
| `AC-W11` | a store that cannot be created reports `start failed:` and exits 1                                                                        |
| `AC-W12` | both programs, started by hand with no IPC channel, still write their fatal to stderr                                                     |

**Measured.** Both programs: lines 100, statements 100, functions 100 — from this suite alone, in
2.3 seconds, twelve cases and thirteen processes. `change-writer.mjs` 76.66 / 74.28 / 66.66 →
**100 / 100 / 100**, `audit-writer.mjs` 75.00 / 75.00 / 80.00 → **100 / 100 / 100**, and both ledger
entries are deleted in the same commit. The gate had been printing the sentence for a while — _"a
paid debt that stays on the books hides the next one"_ — and this is the iteration that obeyed it.

### Two facts the cases pin, and one defect they found

**A refused record takes no position.** `FileChangeLogWriter.append` validates before it computes an
LSN, so `AC-W4` can assert that the counter is still 0 after a refusal. Written the other way round
the record would consume a position, and every consumer resuming from a checkpoint would skip the
number it never saw — a silent gap in a log whose whole purpose is that there are none. The case is
worth its line for the ordering it holds: the validation and the `sequence += 1` are eight lines
apart, and nothing else in the tree would notice them swapping.

**A command with no count writes one record.** `Number(msg.records ?? 1)` is the fallback, and
`Number(undefined)` is `NaN`: a loop bounded by `NaN` runs zero times and still answers `done`. So the
`?? 1` is load-bearing rather than defensive, and `AC-W2` sends a bare `{cmd:'write'}` and asserts
the third position.

**And a failure that said nothing.** Writing `AC-W12` — the program started by a person, no parent
channel — required the audit writer to report a boot failure somewhere other than IPC. It did not:
both of its fatal paths called `send(...)` and exited 1, and `send` is guarded by `process.send`, so
with no channel the process exited 1 in silence. `change-writer.mjs`, `edge-face.mjs` and
`manager-node.mjs` all wrote `[name] fatal:` to stderr first. The fix is two lines, and the case is
the one that would have failed before it: a container's crash log and a hand-run both had nothing in
them. What the case asserts is therefore not that the message is pretty but that the only evidence
which exists when there is nobody to send to is still written.

### What this does not claim

`branches` reads 68.18 on `change-writer.mjs` and 83.33 on `audit-writer.mjs`, and neither is judged
— `JUDGED` says why: V8 reports block coverage only for functions a process had compiled when it
wrote its dump, so the merged branch count is a property of the scheduler. What remains uncovered
there is the arm where a thrown value is not an `Error` (the log throws `Error`s) and the optional
`startAt` in the audit writer's configuration. Those are printed and not argued about; branch
discipline is held where it is reproducible, by the packages' own v8 coverage and by Stryker.

## IT-301 — the instant that had not arrived, and the bound that proved itself

Two docstrings stated the property the whole `bounded_stale` design rests on:

> the same fact proves less as wall time advances and the read refuses. **The failure mode is a
> refusal, never a stale answer presented as a fresh one.**

Issue #11 measured the sentence being false. `closedTs` is stated on the _member's_ clock; the
reader stamps `observedAt` from _its own_ clock at arrival; the ledger validated both numbers and
never the relation between them; and the gate compares the instant against `now - maxStaleMs` —
arithmetic on the reader's clock. So an instant ahead of `now` is ahead of every bound for the whole
skew, and for `maxStaleMs` after it. With three real `RaftGroupManager` processes over mTLS, one of
them started with `Date.now` shifted by three seconds, the record's own run gave:

| member                  | page `closedTs` − reader's clock | verdict 1.6 s after the whole cluster stopped |
| ----------------------- | -------------------------------- | --------------------------------------------- |
| node-1                  | −234 ms                          | `E_STALE_BOUND_EXCEEDED`                      |
| **node-2** (clock +3 s) | **+2767 ms**                     | **`satisfied: true`, eligible 1**             |
| node-3 (leader)         | −1 ms                            | `E_STALE_BOUND_EXCEEDED`                      |

The honest proofs aged out exactly as documented. The skewed one proved any bound. Nothing in the
round said so: it was a healthy observation, because it was a finite number.

### One comparison, in the only place both clocks meet

`observe` now caps the instant at the arrival:

```ts
const clamped =
  fact.closedTs > fact.observedAt
    ? { statedClosedTs: fact.closedTs, usedClosedTs: fact.observedAt }
    : undefined;
const defensible =
  clamped === undefined ? fact : { ...fact, closedTs: clamped.usedClosedTs };
```

**Capped, not rejected**, and that is the design decision worth stating. A member whose clock runs
ahead is still saying something true — everything committed before its instant is applied — and the
newest instant that claim can be defended at on our clock is the moment it got here. Rejecting it
would refuse a healthy node over a few milliseconds of drift, and would need a tolerance the reader
has no way to choose: the ledger refuses only numbers it cannot compare at all (`NaN`, a negative
margin, a non-integer index), and this one compares fine.

**In the ledger, not in the reader**, which is the other decision. The reader's job is the page: it
copies the instant as stated and says so in its own docstring. Clamping there would have been one
line and would have protected only the hosts that happen to use `controlTimestampReader` — a host
that fills the ledger from its own transport builds facts itself — and it would have made the skew
invisible, because a reader has no report. The ledger holds the fact _and_ the arrival instant for
every fact it holds, and its `gate` is what the router reads, so the rule is checkable once, for
every host.

**And the residue goes with it.** `observe` keeps the largest instant it has ever held, which is
right for a node that fell behind and wrong for a clock that was wrong: a future instant used to
outlive its own cause, answering `not-newer` to every honest report that followed, until wall time
passed it. A capped instant is never ahead of the clock it was held at, so it ages out like any other
proof and the next report moves past it.

### Named, not swallowed

`ObserveResult`'s `stored` variant carries the correction, and `RefreshReport` gains `clamped` with
both instants and the arrival. The node is still `observed` — the two entries answer different
questions, whether the member is usable and whether its clock was right — and it is not `rejected`,
which stays the answer for a number that is not a number. A member that answers every round and is
never the freshest one was previously indistinguishable from a member that is simply behind.

### Measured

`IT-300` holds the rule with a fixed clock: an instant 60 s ahead is stored at its arrival and says
so; the router refuses it once the bound passes it and serves it within the freshness it really has;
a later honest report is stored rather than answered `not-newer`; a fact that states its own arrival
is neither capped nor reported; and the reader still returns the page's instant as stated, so the
guard is one place rather than two.

`S80` asks it over a socket: a real HTTP server publishing the C-02 document with `closedTs = now +
60_000`, read through the shipped reader into the ledger, then the server closed. At arrival the
read is served; 1.5 s later, with a 500 ms bound, it is refused `E_STALE_BOUND_EXCEEDED`; with a
60 s bound it is still served. Before the cap the middle verdict was `satisfied` — the record's
finding, now a failing assertion.

`S81` asks the record's worst case from the cluster side rather than from a page someone wrote: a
real `RaftGroupManager`, one voter, with `clockSkewMs: 3000` applied to `Date.now` once at startup —
a constant offset, so every duration it measures is unchanged and only what it says about _when_ it
is moves. Being the leader, it publishes its own `now` with `marginMs: 0`; the page is three seconds
ahead of the reader, the round reports the fact as `clamped`, and the instant the ledger holds is on
this side of the clock. The cluster harness gained one knob's worth of code (`ManagerNodeSpec`,
ten lines in `manager-node.mjs`) for it, which is the smallest form this reproduction has.

### What this does not claim

The cluster-side `FollowerReadBarrier` is a different clock and a different file, and is untouched: a
caller that builds a `FollowerReadSignal` itself and calls `evaluateBoundedStaleSignal` directly is
still unguarded, and now visibly so, because the ledger is the object documented as owning the fact.
What `S81` covers is the _publication_ half — a leader really does state an instant three seconds
ahead — and not that barrier.
A deployment whose _reader's_ clock is wrong is also outside this: both numbers move together, and the
bound is arithmetic on the same clock, so the verdict is consistent with the clock it was computed on
— which is the most any single process can say.

## IT-302 — the port called the way raft cannot, and the members nobody reaches

`S63`–`S66` are the record's proof that the middleware hands a replica the state a peer
produced: three processes, mutual TLS, a leader that compacts past a dead node, a restored
envelope, and rows the revived node answers from its own SQLite file. What that suite cannot
reach is the _port's own_ contract, and the reason is structural rather than a missing
assertion. `RaftGroup` injects the authoritative index before every apply — the comment in
`RaftGroup.init` says why, and a test that removed it would be measuring a deployment nobody
ships — so:

| arm of `IShardReplica`                           | why no cluster case reaches it                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| an index that is not a position                  | the product stamps `raftIndex ?? 0`, always a safe non-negative integer |
| a replayed index                                 | raft re-sends only entries above the watermark it has not seen applied  |
| a command that is not JSON, or a put with no key | every writer in this tree frames `{op:'put'}` or `{op:'del'}`           |
| `shardId`, `getAppliedIndex`, `dataSize`         | the cluster path calls four of the interface's seven members            |

So the port is called directly — by a child programme, because a suite that called it inside
its own event loop would be measuring a method call rather than a process. That much is the
same reasoning as every other program in `e2e/harness/`.

### The first version measured its own failure messages

The probe was written with its assertions inside it: each arm threw a sentence on a
violation and the suite asserted a list of `ok: true` verdicts. Measured, it read **95.09 %
lines, 80.15 % statements** — and the shortfall was not sloppiness, it was the shape. Every
failure message the probe would have thrown is a statement, and a passing run reaches none of
them, so the program's reachable half was its minority. A gate cannot ask a file to be 95 %
covered when 20 % of it is deliberately unreachable, and a suite that reported "nine arms
held" without ever seeing one fail was asserting a constant.

The fix was the split `harness/coverage.ts` already makes between `report` and `main`: the
probe now **observes** — rows, watermarks, refusals, the envelope's own fields — and the
suite **judges**. Every expectation is a `toEqual` in the test, where a miss is a diff, and
every statement in the probe is on a path a run takes.

### What the eleven cases hold

| Case      | What it separates                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S82` ×10 | the happy path; `shardId`/`getAppliedIndex`/`dataSize` against the rows the SQL port serves; a replayed index leaving the committed value; a refused position that leaves the serialized tail usable; a payload that is not a command; a put with no string key; an operation the replica does not model (the watermark moves, the state does not); a delete; a boundary that is raft's rather than the replica's; a restore that replaces instead of merging |
| `S83`     | a message that is not `stop` leaves the process running — the ordered `stop` that follows is the proof                                                                                                                                                                                                                                                                                                                                                        |
| `S84`     | a hand-run with no IPC channel writes the same report to stdout and exits 0                                                                                                                                                                                                                                                                                                                                                                                   |
| `S85`     | no configuration: `SQL_REPLICA_PROBE_CONFIG` is named and the exit is 2                                                                                                                                                                                                                                                                                                                                                                                       |
| `S86`     | a file that cannot be opened is reported as `{ boot }` with exit 1, rather than dying without a verdict                                                                                                                                                                                                                                                                                                                                                       |

Two of these are worth their own sentence. The **replay guard** is the claim `sql-replica.mjs`
opens with — "applies are idempotent by index, because raft re-sends" — and until this suite
nothing in the tree could make it false: `S82` re-applies index 1 with a different value and
asserts the first one stands. The **unmodelled operation** is the difference between "I
applied it" and "I understood it": `{op:'increment'}` moves the watermark and writes no row,
which is what a replica that guessed would get wrong silently.

### Measured

| Command / suite                         | Result                                                                                                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test:replica-port`                     | 15 green (`S82` ×11 including the arm list, `S83`–`S86`)                                                                                                    |
| `harness/sql-replica.mjs`               | 86.66 / 82.00 / 75.00 → **100 / 100 / 100**; `BELOW_FLOOR` entry deleted                                                                                    |
| `harness/sql-replica-port.mjs`          | new program, **100 / 100 / 100** on the judged three                                                                                                        |
| `test:harness`, `test:harness-coverage` | 51 and 47 green                                                                                                                                             |
| CI run of `586be71`                     | 55 of 55 jobs green; the harness report names **32 programs measured**, `sql-replica.mjs` and `sql-replica-port.mjs` at 100 / 100 / 100 on the judged three |
| gates                                   | `check:gates` (every script wired), `check:english`, `typecheck`, `prettier`, `eslint`, `pnpm preflight` 18 steps                                           |

`S82`–`S86` run in the `e2e-cluster` job, in the step after the catchup suite, because that
is the job with a built tree; the chain `pnpm e2e` carries the same step locally.

### What this does not claim

`branches` read 81.25 % locally and 87.50 % on the runner for the probe and is not judged —
the same reason the whole ledger excludes it: a branch count depends on which functions a
child had compiled when it wrote its dump, and the two runs of one commit disagree on that
dimension alone. The probe is also not a conformance kit for _arbitrary_ replicas: `runEngineConformance`
already exists for engines, and its framing (CRC, shard binding) is a different contract from
`IShardReplica`'s. What is measured here is the harness replica's own port, which the cluster
suites depend on and which no cluster suite could fail.

`manager-node.mjs` was the largest entry in the ledger at 92.45 / 88.50 / 75.00 when this
section was written. IT-303 paid it — 97.61 / 96.13 / 100.00 on the runner — and most of the arms that took it
there were not arms a cluster suite could reach from outside the process at all; they were its own
lifecycle. The section below says which.

## IT-303 — the node as a process, and the outbox that asked for more than consensus calls

The largest entry in the ledger was `manager-node.mjs` at 92.45 / 88.50 / **75.00**, and its
eight unreached functions said something the campaign had not noticed: they were not arms a
cluster suite had forgotten to drive. They were the process's own lifecycle. `SIGTERM`, a boot
that fails before `ready`, and what teardown does when a resource refuses to stop are outside an
HTTP surface by construction — the first two happen before or after any page exists, and the
third happens while the pages are being taken down.

Two of the eight were something else entirely.

### An interface the changelog had already removed, and a batch nobody calls

`IOutboxWriter` declared four members. `packages/cluster/CHANGELOG.md` records, under
**Breaking**, that `write` and `getLastWrittenIndex` _"no longer declare"_ — no component in the
package called them, so every implementer paid for two methods nothing invoked. The changelog was
right about the intent and the declaration had not followed it: `src/interfaces/IOutboxWriter.ts`
still asked for both, and the two e2e harnesses that need an outbox had grown no-op copies.

`appendBatch` had a different history. It was kept on the belief that `RaftGroup` calls it — the
changelog says "`append`/`appendBatch` are the contract the consensus layer actually uses" — and
it does not. Every path that commits appends exactly one record:

| Path             | What it appends                                                           |
| ---------------- | ------------------------------------------------------------------------- |
| `proposeAt`      | one record for the entry                                                  |
| `proposeBatchAt` | one record for the _batch entry_, whose payload is the framed sub-entries |
| `proposeAndWait` | one record for the entry                                                  |
| `proposeAsync`   | one record for the entry, after the stamp resolves                        |

So a writer that implements `append` is complete, and the interface now says so. `appendBatch`,
`write` and `getLastWrittenIndex` are gone; `OutboxRecord` is unchanged. The published surface
shrinks to what consensus honours — which is the property that makes a middleware
"engine-agnostic": an adapter's author implements the seam that exists, not a declaration that
describes a seam somebody meant to build.

The three members were also, exactly, three unreachable functions in each of the two harness
programs that hold an outbox. Removing them took `edge-node.mjs` from 84.21 % on functions to
**100** without a new case, and `manager-node.mjs` from 29 functions with four unreached to 29
with none.

### The four arms a socket cannot produce

| Case             | What it separates                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `S87` / `AC-C52` | a data directory that is a regular file: one `{ type: 'error', fatal: true }` naming `EEXIST`, exit 1, **no `ready`**, and the port never held   |
| `S88` / `AC-C53` | `SIGTERM` after `ready`: exit status 0, and `probePort` says the peer port is free — asked of the OS, not of the node                            |
| `S89` / `AC-C54` | four committed proposals, and the outbox reports `records === distinct === 4` with `lastIndex` equal to the position raft returned to the writer |
| `S90` / `AC-C55` | two messages with no `cmd` are ignored: no `error` is manufactured, and the next command is still answered                                       |
| `S91` / `AC-C56` | a write drill on a node that has won no election: `failed: 1`, `distinctIndices: 0`, and the group's `commitIndex` unmoved                       |
| `S92` / `AC-C57` | a payload the engine cannot decode: the caller is told the entry never applied, `commitIndex` moved, `appliedIndex` did not                      |
| `S93` / `AC-C58` | on a SQL replica, `read` answers from SQLite over the state the apply loop built — and a key nobody wrote answers `null`                         |
| `S94` / `AC-C59` | the same boot refusal for `raft-node.mjs`: `EEXIST`, exit 1, no `ready`, port never held                                                         |
| `S95` / `AC-C60` | `raft-node.mjs` after `ready`: `SIGTERM` ends it with status 0 and the TLS listener goes with it                                                 |
| `S96` / `AC-C61` | `raft-node.mjs` ignores a message with no command, and answers the next one                                                                      |

`S94`–`S96` are the same three questions asked of the other cluster program. `raft-node.mjs` drives
`RaftAdapter` directly — no manager, no control plane — so its boot, its signal handler and its
dispatcher are separate copies of code the manager's cases never touch, and a copy is where one of
them gets fixed and the other does not. The record for that program lost its `functions` dimension
because of them: the two unreached functions were exactly its `SIGTERM` handler and its
`main().catch`.

`S87` and `S88` are the same two shapes `AC-E16`/`AC-E17` assert for `edge-node.mjs`, and that is
deliberate rather than duplicated: the two programs have different boot trees — one builds a
`RaftGroup` over a file engine, the other a `RaftGroupManager`, a TLS transport and a control
plane — and the failure `S87` looks for happens in the manager's first `mkdirSync`, before the
transport exists. `S92` is the one worth its own sentence: raft-core's answer to a failed apply
is to **stop**, and the harness's `stop` path then meets `RaftError: Node not started` — which is
the only honest way the campaign has ever found to reach `stopQuietly`'s catch, so the arm that
swallows a teardown failure is now measured by a deployment that failed to apply rather than by a
comment saying it could not be reached.

### What the outbox case is for

`S89` exists because the harness used to pass `NO_OUTBOX` — four no-ops and a comment saying
"no cross-datacenter delivery here". A group that stopped appending its records would have looked
exactly like one that did not, and the CDC fan-out that every federation deployment depends on is
fed by that append. The writer now records what it is given, and the case compares three numbers
that can disagree without anybody noticing: the count of appends, the count of distinct message
ids, and the position raft returned to the caller.

### Measured

| Command / suite                         | Result                                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `test:process-lifecycle`                | 10 green, 27.4 s (one case waits out the 20 s apply deadline)                                                                       |
| `harness/manager-node.mjs`              | 92.45 / 88.50 / 75.00 → **97.61 / 96.13 / 100.00** on the runner (98.80 / 97.23 over the eight suites that spawn it); entry deleted |
| `harness/edge-node.mjs`                 | 91.66 / 90.47 / 84.21 → **94.82 / 93.44 / 100.00**; the entry keeps the two dimensions the runner still reads below the floor       |
| `test:harness`, `test:harness-coverage` | 51 and 47 green                                                                                                                     |
| `packages/cluster`                      | `typecheck`, `typecheck:tests` clean after three fixtures dropped the three members                                                 |

### What this does not claim

Twenty-three programs are still below the floor, and two of the four dimensions that used to be
unreachable in `manager-node.mjs` remain so: `servedGroup`'s refusal needs a shard the process
registered no replica for, and the non-numeric `groupId` arm inside `partitions` is guarded by
`liveGroupOf` before it is ever called. Neither is worth a case that lies about how the process
is configured. `branches` is measured and still not judged, for the reason the ledger gives.

The one correction this iteration owes its own record: `edge-node.mjs` was written down as paid on a
local run of one suite (**98.27 / 96.72**), and the runner's sweep read **94.82 / 93.44** for the
same commit. The gap is not flakiness — it is the difference between a suite that spawns this
program for one scenario and a sweep that spawns it for thirteen, and it is why this file says a
record is a number about the environment the gate runs in. The functions dimension did stay paid,
because all three of its unreached functions were members of an interface this iteration deleted;
the two statement dimensions went back on the books at the runner's numbers, with the three arms
named.

## IT-304 — the bound the caller was allowed to write

Issue #12 is the other half of the seam IT-301 closed. `#11` was the instant a _member_ states on a
control-plane page; `#12` is the instant a _caller_ states on a frame. Both were allowed to move a
freshness bound, and neither was on the clock of the process that had to meet it.

`FollowerReadBarrier` is documented as a policy over numbers that "never serves optimistically", and
the federation guide states the same one layer up: _the failure mode is a refusal, never a stale
answer presented as a fresh one_. Over the access face both were conditional on the caller's clock:

```ts
const requiredTs =
  request.minTs ??
  (request.nowMs !== undefined && request.maxStaleMs !== undefined
    ? request.nowMs - request.maxStaleMs   // ← a foreign clock, minus a duration
    : undefined);
…
const closedTs = await this.signals.closedTimestamp?.(request.groupId);  // this node's tracker
if (closedTs < requiredTs) return { allowed: false, reason: 'E_STALE_BOUND_EXCEEDED' };
```

Nothing established a relation between `nowMs` and `closedTs`. They came from two machines, and the
comparison was the only thing that ever looked at both.

### What it cost

Measured on `0971a777` with three OS processes, each a real `RaftGroup` over mTLS behind a real
`FrameHost`: leader and one follower killed, so the survivor holds a proof it can never refresh —
the state a partition leaves a replica in. The survivor's proof is **3000 ms** old, its margin
**240**.

| asked by            | `nowMs` sent | `maxStaleMs` | verdict before                | verdict now |
| ------------------- | ------------ | ------------ | ----------------------------- | ----------- |
| duration only       | —            | 500          | `E_CAPABILITY_GAP`            | judged      |
| on the node's clock | nodeNow      | 500          | `E_STALE_BOUND_EXCEEDED`      | same        |
| on the node's clock | nodeNow      | 5000         | **allowed**                   | same        |
| 5 s behind          | nodeNow−5000 | 500          | **allowed** — 3000 ms > 500   | refused     |
| 5 s ahead           | nodeNow+5000 | 5000         | **refused** — for a 3 s proof | allowed     |

The middle two rows are the control: the same proof refused at 500 ms and served at 5 s, so the
refusals are not a node that says no. The last two are the same state being simultaneously too
stale and fresh enough, depending on which process asks.

### The fix, and the two it is not

The issue lists three closures. The one taken is the first — **judge a duration on the node's
clock** — plus the witness field it asks for.

| Area                    | Change                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `FollowerReadBarrier`   | `{ now }` injected; `requiredTs = now() - maxStaleMs`; `minTs` stays an explicit instant for a caller that means one |
| `FollowerReadWitness`   | carries `nowMs` (the clock the bound was judged on) and `clockSkewMs` (the caller's stated clock minus it)           |
| `raftGroupPort.verdict` | `nowMs` still accepted off the frame, and now only ever reported                                                     |
| `StalenessWitness`      | `stalenessMs` is a duration and cannot be negative                                                                   |
| `strong` mode           | untouched — it compares indexes and never consults a clock                                                           |

The two rejected closures are worth naming, because each looks smaller. **Clamping**
(`min(callerNow, nodeNow)`) fixes the direction that fails open and leaves the other one failing
closed: a caller ahead of the node is still refused freshness it has. **Refusing a skewed clock**
(`E_CLOCK_SKEW`) is the most honest of the three and the most operationally expensive: it turns a
client with a bad clock into a read outage, when the node already holds everything needed to answer
the question the client meant to ask. Reporting the skew gets the client the same information
without the outage — and it is the same information the federation half publishes as
`report.clamped`.

A frame that states a duration and no instant used to be refused before any proof was read. That was
the tell: a request that stated a complete policy was rejected for not also stating a clock it must
not use. It is now judged, and `E_CAPABILITY_GAP` covers what it should have covered all along —
neither a duration nor an instant.

### The harness had been hiding the capability

`edge-node.mjs` reported `closedTimestamp: () => undefined`, with a comment saying this build had
none. That was true when it was written and false since IT-287 wired `ClosedTimestampTracker` — a
follower derives the newest instant it can prove from the last message the leader sent it, and a
leader's own state is current. So the one host in the repository that fronts a real group with a
real barrier refused every `bounded_stale` read for a reason that no longer existed, and `AC-E10`
and `AC-E15` were asserting that refusal as if it were the product. Both now assert the proof, and
`AC-E10` gained the other half — a `minTs` an hour ahead is still `E_STALE_BOUND_EXCEEDED`, because
"provable" is the rule and not "always yes".

### The four cases, and what each separates

Three processes, one write through the leader, then the leader and one follower killed. The
survivor's proof is aged on **its own** clock, because a suite that measured it on its own would be
asserting the defect back into existence.

| Case              | What it separates                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `AC-C62` / `S97`  | a caller 5 s behind is refused at 500 ms, and `requiredTs` is its own `nowMs` minus 500 — the node's instant, not its                         |
| `AC-C63` / `S98`  | a caller 5 s ahead is **served** a 30 s bound for the same proof, and `closedTs` is the proof the node holds                                  |
| `AC-C64` / `S99`  | three callers, three claimed clocks, one proof: refused alike, same `closedTs`, and each `clockSkewMs` is its own minus the instant judged on |
| `AC-C65` / `S100` | a frame with `maxStaleMs` and no `nowMs` is judged, and carries no skew because none was stated                                               |

The clocks here are frame fields, not skewed `Date.now` in client processes as the issue's own
reproduction used. That is not a weaker test, and the reason is the whole point of the entry: a
field is the only way a clock reaches the node, and a client whose `Date.now` is five seconds wrong
sends a value five seconds wrong. The node cannot tell the two apart — which is exactly why it may
not act on either.

### Measured

| Command                           | Result                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| `test:clock-skew`                 | 4 green, 4.8 s — three processes, real partition, real proof                          |
| `test:edge-face`                  | 20 green after `AC-E10`/`AC-E15` moved from a capability gap to a proof               |
| `IT304-…test.ts`                  | 10 green, driven by an injected node clock rather than a five-second wait             |
| `IT178`, `IT287`, `raftGroupPort` | 91 green; the `bounded_stale` cases now inject the clock they used to pass as `nowMs` |

### What this does not claim

It does not synchronise clocks, and it does not measure skew. `clockSkewMs` is the caller's claim
minus the node's reading of the same moment; with no shared time source it is a difference of two
opinions, which is still what a client needs to see. A `minTs` remains an instant on the caller's
clock, compared against this node's proof — the same class of comparison, kept because a caller that
names an instant has named a policy rather than derived one, and because the alternative is to remove
a field consumers use. `strong` mode and the local embed are untouched.

## IT-305 — the gateway that could not say what it had refused

`federation-gateway.mjs` was the worst-measured program of the ones that matter: **88.27 % lines,
86.75 % statements, 84.61 % functions**, with a comment in the ledger that it was one of twenty-four
deferred. It is 536 lines of composition root — the process that hosts a Raft member, a
`FederationManager`, a `MultiLeaderReplication`, an LMDB outbox and the cross-datacenter transport —
so every arm of it is a production path.

Two of the arms turned out not to be a coverage problem at all.

### `getHLC()` was a member nothing called

`IFederationConsumer` declared three methods. The manager calls two:

```ts
export interface IFederationConsumer {
  proposeReplicated(entry: ReplicatedEntry): Promise<void>;
  getHLC(): HLC; // ← no call site, anywhere
  onConflict(conflict: ConflictEntry): Promise<void>;
}
```

Measured across the monorepo — `db-cluster`, `db-node`, `SqlVecFederationConsumer`,
`GraphVecFederationConsumer`, the E2E harness — there is no caller. It was written when the plan was
for the manager to stamp a re-proposed entry with the consumer's clock; the manager grew its own HLC,
and the accessor stayed behind. The interface therefore asked every external implementer to write a
method the library would never invoke, and the type said the library needed it. Removed, with the
`[Unreleased]` changelog entry saying so.

### `onConflict()` could not reach the parent at all

The second arm is the more interesting one, because the first attempt to exercise it crashed:

```
MSG error "Do not know how to serialize a BigInt"
```

`ConflictEntry.localHlc` is an `IHLCTimestamp` whose `wallTime` is a **BigInt**, and `process.send`
serialises its argument as JSON. So the notification raised `TypeError: Do not know how to serialize
a BigInt` **inside** `onConflict` — and `FederationManager.replicate` awaits the consumer before it
stores the write:

```ts
await this._conflictResolver.resolve(key, local, remoteValue);
for (const consumer of this.consumers) await consumer.onConflict({…});   // ← threw here
// …and never reached:
this.localStore.set(key, stored);
```

The throw did not merely lose a notification: it **aborted the write**, after the conflict had been
resolved, so the resolver had chosen a winner and nothing was stored. That is worth naming separately
from the coverage work, because it is the shape a "notification" takes when it is on the critical
path: an exception in a diagnostics callback becomes a failed write. The harness now converts the two
timestamps to plain numbers at the boundary where they have to be plain — the IPC channel — and the
ordering is recorded here rather than changed, since a consumer that throws before the write is
stored is a fail-fast a caller can observe.

### Nine cases, and the reason six of them need no cluster

Every federation suite in this repository boots two or three datacenters: six to nine Raft members,
a TLS handshake between gateways, ~8 s before the first assertion. Reaching a malformed frame or a
`SIGTERM` through that fixture costs a minute per case, which is why those arms had stayed unrun.

A gateway with no live peers reaches `ready`: the raft adapter starts without a quorum and connects
to its peers lazily, and the federation transport starts by listening. Measured before anything was
written — the probe that established the premise is why the six process-level cases cost **2.7 s for
the file** instead of six boots.

| Case              | What it separates                                                                                                                                     | Fixture     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `AC-C66` / `S101` | two shapes of "no command" are ignored, and the next command is answered in order                                                                     | one gateway |
| `AC-C67` / `S102` | `replicate` without a key is refused with the field's name, and nothing is written                                                                    | one gateway |
| `AC-C68` / `S103` | replaying a beat the process never wrote is refused **with the count**, instead of sending `undefined` to a peer                                      | one gateway |
| `AC-C69` / `S104` | `retry-failed` answers `{}` — a manual revival does not revive what it cannot deliver                                                                 | one gateway |
| `AC-C70` / `S105` | `SIGTERM` exits 0 and frees the listen port, which `stop` never had to prove                                                                          | one gateway |
| `AC-C71` / `S106` | a data directory that is a file is `fatal: true` + exit 1 + no `ready`, not a 90 s timeout                                                            | one gateway |
| `AC-C72` / `S107` | an inbound frame this DC cannot commit is reported, the state machine is untouched, and the entry **converges after a restart** — refused is not lost | two DCs     |
| `AC-C73` / `S108` | a write naming its `remote` is resolved on the hot path and the consumer is told which pair                                                           | two DCs     |
| `AC-C74` / `S109` | a checkpoint the disk refuses is named on stderr, and consensus continues through it                                                                  | two DCs     |

`AC-C72`'s last third is the part that had to be measured rather than argued: "refused" and "lost"
are the same observation from outside, so the case gives east its quorum back, cold-restarts it, and
requires the value to arrive and west's queue to drain.

### A measurement defect the first run exposed

The process suite's first measurement read **90.34 %** — _below_ the entry it was written to pay off —
because its `afterAll` called `kill()`:

```ts
for (const node of started) if (!node.exited) node.kill(); // SIGKILL writes no V8 dump
```

`harness/coverage.ts` says this in its header: a process killed by a signal writes nothing, so a
suite that SIGKILLs its children measures everything except what its cases just exercised. The fix is
`terminate()`, which sends `stop` and waits for the exit event. The number went from 90.34 to 100.00
on the same nine cases.

### Measured

| Command / suite                                                         | Result                                                                                                                                                 |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `harness/federation-gateway.mjs`                                        | 88.27 / 86.75 / 84.61 → **98.62 / 98.67 / 100.00 on the runner** (100.00 / 100.00 / 100.00 over the seven suites that spawn it locally); entry deleted |
| `test:gateway-process`                                                  | 6 green, 2.7 s — six processes, no cluster                                                                                                             |
| `test:gateway-inbound`                                                  | 3 green, 63.1 s — two DCs, one quorum removed, one cold restart                                                                                        |
| `test:federation`, `-epoch`, `-recovery`, `-control-plane`, `-three-dc` | 19 green in 98 s, unchanged                                                                                                                            |
| `packages/federation`                                                   | `typecheck` clean after the interface narrowed                                                                                                         |

### What this does not claim

The number worth reading twice is the gap between the two measurements. The seven suites that spawn
this program read **100.00** on a workstation and the runner's full sweep read **98.62 / 98.67** for
the same commit: two statements executed here were not executed there. That is the asymmetry the
ledger documents — a record is a number about the environment the gate runs in — and it is why the
table above quotes the runner's figure and the local one in brackets rather than the other way round.

`branches` reads 77.77 % on the runner for this program and is still not judged, for the reason the
ledger gives:
the merged block count depends on which functions the measuring process had compiled when it wrote
its dump, and two runs of one commit read different values. Twenty-three programs remain in
`BELOW_FLOOR` — twenty-four at this iteration's start, and the previous section says twenty-three,
because that section's entry for `edge-node.mjs` was restored after CI read its runner numbers. This
is the correction.

Nine cases do not make the gateway's control plane covered. `sweep`, `beat`, `pause-beats`,
`resume-beats`, a successful `replay-heartbeat` and `bootstrap` are all reached by the other
federation suites rather than by these two, which is why the number above is quoted over seven suites
and not over the file's own.

## IT-306 — the three programs whose uncovered lines were all refusals

The decision suite is three programs, and all three sat under the floor together:

| Program                          | Lines / statements / functions | Lines nobody ran                                                                                                                                     |
| -------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `federation-decision-member.mjs` | 85.39 / 84.53 / 90.00          | a 200 that is not a decision, a socket that answers nothing, `/grant` when the hosted extension grants nothing, `/state`, the 404, a bind that fails |
| `federation-decision-site.mjs`   | 84.34 / 83.20 / —              | a site with no journal, adopting an absent value, four malformed requests, the 404, the `catch`, a bind that fails                                   |
| `decision-log-server.mjs`        | 90.38 / 89.83 / 93.33          | a malformed body, the 404, the `catch`, a bind that fails                                                                                            |

Read down that column and the pattern is not "hard to reach". Every line is a **refusal** — the arm a
program takes when the deployment is wrong rather than the traffic. The suites that exercise these
programs ask what a decision _is_: three members, one owner, sixty. None of them asks what happens
when the request is not one of the protocol's shapes, because a suite that is measuring ordering has
no reason to send one.

### The guard that looked unreachable, and the endpoint that reaches it

`federation-decision-member.mjs` looks up a site's endpoint before it dials:

```js
const endpoint = cfg.sites.find((candidate) => candidate.id === site);
if (endpoint === undefined) {
  return Promise.reject(new Error(`no endpoint configured for site '${site}'`));
}
```

The ring is built from `cfg.sites`, so a ring site always has an endpoint — the guard read as
defensive code with no producer. It has one: `/migrate?key=…&to=…` takes the destination **from the
caller**, and `migrateDecision` sequences `quiesce(from)` before `adopt(to)`. So `to=ghost` quiesces a
real site, fails to adopt at a site this member cannot reach, and the rollback puts the key back:

```
409 { code: 'E_DECISION_MIGRATION', stage: 'adopt',
      message: "site 'ghost' did not take 'orders:budget'; site 'dc-a' is serving it again" }
```

and the next grant still reads `taken: 8` — the budget survived the refused move, which is the claim
that matters and the reason this arm is a case rather than a `/* c8 ignore */`.

### A 200 that is not a decision is `E_NOT_ORDERED`, not a wire fault

The first version of the case asserted `E_UNEXPECTED` for a link that answers `200 not a decision at
all`. The member replied `E_NOT_ORDERED`, and the member is right: `RoutedDecisionLog` turns **any**
failure to reach the owner — a dead socket, a refusal, an unparseable body — into the same answer,
naming the site. That is the package's decision and the case records it instead of arguing with it:

```ts
expect(unparsed.reply.code).toBe("E_NOT_ORDERED");
expect(unparsed.reply.site).toBe("dc-x");
```

The second arm is the harder one to produce honestly: a TLS server that completes its handshake and
then never answers. The member's own five-second budget is what turns it into an answer, so the case
asserts the wait as well as the message (`did not answer within 5s`) — a refusal that arrives is the
product; a request handler waiting on a socket is the incident getting worse.

### Eight cases, one site and one member each

| Case     | What it separates                                                                                                                                                                       | Fixture                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `AC-C75` | five wrong requests — unknown decision op, unknown transfer op, `adopt` with no `present`, an unknown path, a body that is not JSON — each refused by name, and `comparisons` still `0` | one site                       |
| `AC-C76` | a site with no journal decides and comes back **empty**, and the key's next decision is still a first decision                                                                          | one site, restarted            |
| `AC-C77` | a key that holds nothing moves as `{ present: false }`, the new owner holds nothing, and the old one stays paused until the ring moves                                                  | two sites, one member          |
| `AC-C78` | `/state` names the scope, the sites and the keys; `/grant` on a member hosting an extension that cannot grant is `500`, not `{ granted: 0 }`                                            | one site, one member           |
| `AC-C79` | a 200 that is not a decision and a socket that never answers are both `E_NOT_ORDERED` naming the site                                                                                   | two TLS listeners, two members |
| `AC-C80` | a move to a site this member has no link to is refused at `adopt`, rolled back, and the budget is the same one                                                                          | one site, one member           |
| `AC-C81` | a port another process holds is reported over IPC by the site and by the member, rather than awaited                                                                                    | two sites, two members         |
| `AC-C82` | the log server's two calls, its three refusals, and the same bind failure                                                                                                               | two log servers                |

`AC-C78` is the one that would have been a product defect had it gone the other way: a member whose
hosted extension has no `grant` answering `200 { granted: 0 }` would read as "the budget is spent" to
every caller, which is the difference between a deployment mistake and a financial one.

### Measured

| Command / suite                                                                | Result                                                                               |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `harness/federation-decision-member.mjs`                                       | 85.39 / 84.53 / 90.00 → **100.00 / 100.00 / 100.00** over five suites; entry deleted |
| `harness/federation-decision-site.mjs`                                         | 84.34 / 83.20 / — → **100.00 / 100.00 / 100.00**; entry deleted                      |
| `harness/decision-log-server.mjs`                                              | 90.38 / 89.83 / 93.33 → **100.00 / 100.00 / 100.00**; entry deleted                  |
| `test:decision-wire`                                                           | 8 green, 6.9 s (5.3 s of it the one case that waits out the member's budget)         |
| `test:federation-decision`, `-in-doubt`, `-migration`, `test:extension-budget` | 13 green in 17 s, unchanged                                                          |
| `BELOW_FLOOR`                                                                  | 22 entries → **19**                                                                  |
| `test:harness-coverage`                                                        | 47 green — the gate's own cases still judge a growing, shrinking and lying ledger    |

### What this does not claim

Three programs at 100 % over the suites that spawn them is not a statement about the _runner_: the
member and the site were measured at 100.00 on a workstation, and the record for the previous program
in this campaign differed by two statements between the two environments. The entries are deleted
rather than re-recorded because there is nothing left to record — a dimension can only be short of
100 % if some line, statement or function was never executed, and none was here. If the runner
disagrees, the gate will name the file again, which is the behaviour the ledger is for.

`branches` is still printed and not judged. `AC-C79` costs five seconds of a CI job for one assertion
about a wedged socket; that is the price of the arm, and it is quoted here so the next reader does not
look for the timeout in the harness.

## IT-307 — the loop that awaited nothing

`AC-C4` failed 3 runs out of 3 under `NODE_V8_COVERAGE` and passed 4 runs out of 4 without it. That
split is a clue, not an excuse: the coverage runtime slows the child enough to change how a race
finishes, and a case whose verdict depends on which side of a race wins is not measuring Raft.

### What the failure looked like

```
× AC-C4: replicates every committed entry to every node  60393ms
Error: timed out after 60000ms waiting for all nodes to apply every entry
```

The case sends twenty proposals and waits for each one's `proposed` before sending the next. The
children's own log said otherwise:

| Evidence                                                                                   | Reading                                                                                            |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| 16 × `Command at index N failed to commit within timeout`, **all in the same millisecond** | the twenty proposals were in flight together, so their five-second commit budgets expired together |
| 2 × `Command at index N committed successfully`                                            | two of twenty committed                                                                            |
| `matchIndex: 7` returned 389 times over sixty seconds                                      | replication sat at 7 while the leader held entries to 18                                           |
| term 1 → 2 → 3, `last log index: 6` on the new leader                                      | the entries past 6 were never committed, so the new leader was right not to have them              |

Sixteen failures in one millisecond is not a cluster losing a race sixteen times. It is sixteen
callers who started at once.

### The first answer was wrong, and the correction is the useful part

The first suspicion was the peer circuit breaker: it was built with `volumeThreshold: 1`, which is
not a floor — the first failure in a window is 100 % failures over a sample of one. A probe with a
real TLS listener that opens 800 ms late measured it:

```
  15ms ask 0: DIAL FAILED: connect ECONNREFUSED 127.0.0.1:21399 (breaker open (isOpen))
 166ms ask 0: FAST-FAIL breaker-open (breaker open (isOpen))
 772ms ask 0: FAST-FAIL breaker-open (breaker open (isOpen))
 809ms server is listening
 923ms ask 0: CONNECTED (breaker closed)
```

One refused dial opened the breaker, and every `getConnection` for the next 750 ms fast-failed while
the retry loop — which does not consult the breaker — repaired the link underneath. The breaker is
still a real defect and its own case file now holds it (`volumeThreshold` defaults to 5, and a
refused connection no longer counts at all), but it is **not** what broke this case: with the breaker
disabled outright, `AC-C4` still failed 3 runs out of 3.

That negative result is the reason the real cause was found. Had the breaker change been shipped as
"the fix", the flake would have survived it and the next reader would have had one more thing to
rule out.

### The cause

```ts
/** Resolve with the first message (past or future) matching `predicate`. */
waitFor(predicate: (m: NodeMessage) => boolean, timeoutMs = 30_000, what = 'message'): Promise<NodeMessage> {
  const existing = this.messages.find(predicate);
  if (existing) return Promise.resolve(existing);
  …
}
```

`waitFor` answers from the buffer. That is deliberate and correct for a message that may have
arrived before anyone asked — `ready`, for one. It is wrong for a **reply**:

```ts
for (const entry of entries) {
  leader.send({ cmd: "propose", data: entry });
  await leader.waitFor(
    (m) => m.type === "proposed",
    20_000,
    `proposal ${entry}`,
  );
}
```

The first iteration waited and received a `proposed`. Every later iteration found that same message
in the buffer and returned in microseconds. All twenty proposals went out together, and the loop
awaited nothing.

Two other suites in this directory had already met the trap and worked around it by hand, with
comments saying so — `cluster-engine-durability.ts` counted `proposed` messages before and after,
`cluster-idempotency.ts` compared `messages.indexOf(m) >= start`. `support.ts` also ships `propose()`,
which does the same and returns the refusal instead of throwing. The TLS suite used none of it.

### The fix

`AC-C4`, `AC-C5` and `AC-C6` now call `propose()`:

```ts
const answer = await leader.propose(entry);
expect(
  answer.ok,
  `proposal ${entry}: ${answer.ok ? "accepted" : answer.error}`,
).toBe(true);
```

`AC-C6` is the one that gained an assertion rather than losing one. It used to race a bare `waitFor`
against an 8 s timer and accept either outcome; the bare wait matched a proposal still in the buffer,
so it returned immediately and the case proved nothing about the proposal it had just sent. It now
requires the refusal by name.

### Measured

| Condition                                             | Before                                           | After                                                |
| ----------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------- |
| `NODE_V8_COVERAGE`, `cluster-tls.test.ts`, 3 runs     | 3 failed at 60 s                                 | **3 passed**                                         |
| `AC-C4` duration                                      | 60 393 ms (timeout)                              | **3 756 ms**                                         |
| `AC-C5`, `AC-C6`                                      | 1 128 / 84 ms — `AC-C6` on a matched stale reply | 1 385 / 5 073 ms — `AC-C6` now waits out the refusal |
| `cluster-tls` + `-engine-durability` + `-idempotency` | —                                                | **15 green**                                         |
| `ConnectionPool` + `CircuitBreakerWrapper`            | —                                                | **135 green**, `volumeThreshold` raised to 5         |

### What this does not claim

The breaker change has no measured effect on this case and is kept on its own evidence — a single
refused dial must not open a circuit for thirty seconds — not because it repaired anything here. Its
case file states the same. `branches` is still printed and not judged.

### The runner disagreed about IT-306, and it was right

IT-306 measured `federation-decision-site.mjs` at 100.00 / 100.00 / 100.00 on a workstation and
deleted its `BELOW_FLOOR` entry. The runner read the same file after the commit landed:

```
harness coverage: harness/federation-decision-site.mjs: lines 93.91 %, statements 93.60 % < 95 % — lines not executed: 51-52, 80-81, 84-86, 89; 26 process(es) recorded it
```

Eight lines. They are not a rounding difference:

| Lines | What they are                                                                |
| ----- | ---------------------------------------------------------------------------- |
| 51-52 | a site with no `DECISION_SITE_CONFIG` writing why and exiting 2              |
| 80-81 | journal replay: `resume` clearing the pause a `quiesce` added                |
| 84-86 | journal replay: `adopt` with `present: false` deleting the row and the pause |
| 89    | journal replay: `adopt` with a value clearing the pause                      |

None of these had a case. What the local number had measured was **twenty-six processes' dumps
merged** — and the seven suites that spawn the site never wrote those records to a journal and never
started it without a configuration. The tool reported 100 % because every line it knew how to map had
been executed _somewhere_ in those twenty-six processes, and the runner's set of processes did not
include the ones that happened to. That is the whole failure mode of a merged measurement: it answers
"was this line executed by anything" and the ledger asks "would a suite catch a defect here".

Two cases now answer the second question (`AC-C83`, `AC-C84`):

| Case     | Fixture                                                                                                                                                                                        | Asserts                                                                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AC-C83` | a child with `DECISION_SITE_CONFIG=''`; a journal holding `quiesce` → `adopt present:false`, `quiesce` → `resume`, and `quiesce` → `adopt present:true next:8`, written before the site starts | exit 2 naming the variable; after replay `rows` is exactly `{ 'orders:kept': 8 }` and `paused` is empty                                                             |
| `AC-C84` | one site                                                                                                                                                                                       | a paused key answers `409 E_NOT_ORDERED`; after `adopt present:true` the read returns the value; a stale `cas` returns `applied: false` with the value it does hold |

`federation-decision-site.mjs` reads **100.00 / 100.00 / 100.00 over eleven cases** now, and the path
to that number runs through an assertion on each of the eight lines rather than through a merge.

The rule this leaves behind: **an entry may be deleted only when a suite asserts the behaviour on the
lines, not when a merged dump says a process somewhere executed them.** IT-305's entry was deleted on
the same kind of reading, and it has not been contradicted — but that is luck, and it is recorded here
as such rather than as a method.

## IT-308 — the bound one layer down

Issue #12 taught `FollowerReadBarrier` that a duration is judged on the clock that stamped the
proof. `raftGroupPort.verdict()` was repaired, the frame suite measured three callers with three
clocks, and the guide said so. The same arithmetic ran one layer below, on the path a SQL client
actually takes, and nothing looked: `proposeRead({ mode: 'bounded_stale' })` forwarded the caller's
`nowMs` into `RaftGroup.readBoundedStale()`, which used it as _the_ clock.

```ts
const nowMs = options.nowMs ?? Date.now();
const closed = await this.closedTimestamp(nowMs);              // a follower ignores the argument
const verdict = await new FollowerReadBarrier({ closedTimestamp: () => closed?.ts }, { now: () => nowMs })
  .decide({ …, nowMs, maxStaleMs: options.maxStaleMs });       // ← the bound, derived from it
…
stalenessMs: Math.max(0, nowMs - proof.ts)                     // ← the age, clamped
```

`closedTimestamp(nowMs)` answers a _follower_ from its own tracker — an instant this node stamped —
and answers a _leader_ with the instant it was handed. So the one argument meant two different
things depending on the role, and `requiredTs`, the witness's `nowMs`, and the reported age all
inherited whichever one it was.

### What it cost

Reproduced on `96aa176` with three OS processes, one shard, real `RaftGroup` per process over
mTLS, leader and one follower killed so the survivor holds a proof it cannot refresh:
`proofAge 3000 ms, margin 240, closedIndex 2, commitIndex 2, leaderAfterCut false`.

| caller's clock  | `maxStaleMs` | verdict                  | served age  | witness `nowMs` | witness `stalenessMs` |
| --------------- | ------------ | ------------------------ | ----------- | --------------- | --------------------- |
| not stated      | 500          | `E_STALE_BOUND_EXCEEDED` | —           | node            | —                     |
| not stated      | 5000         | served                   | 3000 ms     | node            | 3000                  |
| **node − 5000** | **500**      | **served**               | **3000 ms** | **node − 5000** | **0**                 |
| node + 5000     | 5000         | `E_STALE_BOUND_EXCEEDED` | —           | —               | —                     |

The first two rows are the node's own clock working. The last two are one policy, two callers, two
contradictory answers — and the third row's witness is self-refuting: `stalenessMs: 0` for an
answer three seconds old, with a `closedTs` 2000 ms _after_ its own `nowMs`. Two numbers in one
record can be checked against each other, and this pair could not both be true.

### The fix

| Area                         | Change                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RaftGroup.readBoundedStale` | the clock is `this._clock.now()` — the group's injected monotonic clock, captured once per read; `requiredTs` and the witness's `nowMs` come from that one reading |
| `RaftGroup.closedTimestamp`  | default instant is the same monotonic clock, so the control plane's number and the read decision are one number                                                    |
| `ReadModeOptions`            | `nowMs` → `callerNowMs`, documented as reported and never derived from                                                                                             |
| `StalenessWitness`           | gains `clockSkewMs`, absent when the caller stated nothing                                                                                                         |
| `e2e/harness`                | `readBounded(…, callerNowMs)` and a `nowMs` passthrough on `read:bounded`, so a case can state a clock across a real process boundary                              |

The option was renamed rather than merely re-documented. `nowMs` on an option bag reads as "the
instant this call is about"; `callerNowMs` reads as "whose clock this is", and the arithmetic that
caused the defect cannot be written from the name without noticing.

### Acceptance

| Criterion                                                                                            | Result                                                 |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| a caller 5 s behind is refused the 500 ms bound, with `requiredTs` from the node's clock             | `IT-308.1`, `AC-C85`                                   |
| a caller 5 s ahead is served a bound it can meet, and told how stale the answer is                   | `IT-308.2`, `AC-C86`                                   |
| one proof and one bound produce one verdict for every stated clock                                   | `IT-308.3a/.3b` (four clocks, both outcomes), `AC-C87` |
| the witness never reports a proof newer than its own clock, and its age is `nowMs − closedTs`        | `IT-308.4`, `AC-C88`                                   |
| a stated clock is not a promise: no `maxStaleMs` is still `E_CAPABILITY_GAP`                         | `IT-308.7`                                             |
| the clock boundary is exact: a proof exactly at the bound is served, one millisecond past it refused | `IT-308.9`                                             |
| the same numbers survive a process boundary, a real frame and a real partition                       | `AC-C85..C88`, five cases, 8.6 s                       |

### Measured

| Condition                                                                                                                              | Result                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IT308` + `IT287` + `IT178` + `raftGroupPort`                                                                                          | **92 green**                                                                                                                                                                                                  |
| cluster unit suite (`test:unit`, integration and chaos excluded)                                                                       | **2 948 cases: 2 947 passed, 1 failed** — `InstallSnapshotHandler` `AC 20.16` expects `/nonexistent` to be absent, and this host has a directory by that name; the failure is the fixture's, not the change's |
| `AC-C85..C88` on three processes over mTLS                                                                                             | **5/5 green in 8.6 s**, no barrier calls on the follower                                                                                                                                                      |
| `pnpm lint`, `typecheck`, `typecheck:tests`, `prettier`, `check:english`, `check:docs-api`, `check:public-types`, `check:doc-examples` | green                                                                                                                                                                                                         |

### Residue

`branches` is still printed and not judged. Nineteen harness programs remain below the floor, and
`raft-node.mjs` (85.62 / 85.29) is still the worst. The `E_STALE_BOUND_EXCEEDED` refusal carries
its numbers in prose (`closedTs=… below requiredTs=… (from nodeNow=…)`) but not as a record; a
caller that wants the skew of a _refused_ read has to parse the message, while a served read gets
`clockSkewMs` as a field. That asymmetry is deliberate for now — the wire's refusal already
reports both clocks, and the in-process error has one consumer — and it is written here so the next
iteration does not rediscover it as a surprise.

## IT-309 — the order that depended on two clocks agreeing

`IT155` promised that `InProcessTransport` keeps per-peer send order under jitter, and asserted it
with two real timers and a two-value `Math.random` mock. It passed 25 times out of 25 on a
workstation and inverted once on a runner: `[ 'SECOND', 'FIRST' ]`. The clamp in
`_deliveryDelay()` computed monotonic _wall-clock_ delivery instants:

```ts
const now = Date.now();
const earliest = this._nextDeliveryAt.get(targetId) ?? now;
const deliveryAt = Math.max(now + this.latencyMs + jitter, earliest + 1);
return Math.max(0, deliveryAt - now); // handed to setTimeout
```

The arithmetic was right about the instants and wrong about what `setTimeout` measures. Its delay
is relative to the event loop's cached time, which updates once per loop turn, not on every read of
`Date.now()`. Two sends inside one loop turn share that cached base. If the wall clock advances by
`k` milliseconds between them, the second frame's relative delay is `deliveryAt₂ − now₂ =
deliveryAt₁ + 1 − now₂`, which is **smaller** than the first's as soon as `k > 1`. Both timers are
then placed at `loopTime + delay`, and the second expires first.

### A reproduction instead of a retry

The inversion was made deterministic by stepping the wall clock (`Date.now` offset `+5`) between two
sends while the loop's time stayed put: jitter `0.99` for `FIRST`, `0.01` for `SECOND`, the second
delay 96 ms against the first's 100 ms — `['SECOND', 'FIRST']` on every run, pre-fix. The defect
was real, not a flaky test, so the test stayed and the transport changed.

### The fix

Each recipient has a FIFO (`_queues`) and one armed timer, always for the head. A send computes its
scheduled instant with the same monotonic arithmetic and appends it; only the head is handed to
`setTimeout`, and the next is armed when the head delivers. Order is now a property of the
structure — a later frame has no timer to fire until every frame before it has been delivered —
and the instant arithmetic only paces delivery. Stamping happens at send time, per recipient, as
before.

### Acceptance

| Criterion                                                                                          | Result                                                  |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| a wall-clock step between two sends does not reorder `send()`                                      | `IT-309` case 1                                         |
| the same step does not reorder a broadcast to two recipients                                       | `IT-309` case 2                                         |
| a twelve-frame burst with an adversarial jitter sequence and a step on every send arrives in order | `IT-309` case 3                                         |
| the original two-timer cases still pass                                                            | `IT155` 2/2                                             |
| transport unit and branch files unchanged                                                          | `InProcessTransport.test.ts` 22, `.branches.test.ts` 12 |
| `federation` unit suite                                                                            | 165 files, **2 197 passed**                             |

### Residue

The queue lives on the sending transport and is not cleared by `destroy()`; pending timers still
deliver to the recipient as before. A frame queued behind a long-latency head waits for the head
rather than the head's original instant — that was already true of the monotonic clamp, and the
single-timer structure makes it explicit.

## IT-310 — the tenancy seam in the four primitives

Issue #15 measured that a tenant was not the unit four decisions were about, and asked for four
additive halves. All four are in, absent inputs keep the previous behaviour bit-for-bit, and no
existing digest, chain domain, error code or default changed.

### What was missing, and what each addition decides

| Area            | Before                                                                       | After                                                                                                                                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AccessContext` | revocation per context only; TTL > 300 silently clamped                      | `mintAccessContext` refuses > 300 with `E_CONTEXT_TTL_EXCEEDED` (and invalid TTL with `E_CONTEXT_TTL_INVALID`); `epoch` / `currentEpoch` deny a stale class epoch with `E_CONTEXT_EPOCH_MISMATCH`; the verdict keeps its clamp for raw inputs |
| `QuotaTree`     | suspended or never-created root scope admitted (no declarations = unlimited) | optional `admissionGuard(rootScope)` consulted once per `admit()`, before limits are read; refusal carries the guard's reason or `E_QUOTA_GUARD`                                                                                              |
| `Catalog`       | `registered` was the whole rule; grantor's holdings unexpressible            | `AssignmentItem.grantorOperations`; a grant including an op the grantor lacks returns `{ code: 'E_ESCALATION_REFUSED', materialized: 0, units: [...] }`                                                                                       |
| `auditChain`    | `/` in writer ids worked by accident; no cross-chain op check                | writer ids documented as sanctioned labels (`tenant/<id>`, `platform`); `verifyPairedTrails` verifies each chain and pairs ops by `traceId` (`traceId` is in the pre-image, so correlation cannot be forged without breaking a link)          |

### Acceptance

| Criterion                                                                       | Result                                                    |
| ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| a TTL above 300 s is refused at the mint site, not clamped                      | `IT-310.1` (6 cases)                                      |
| a stale class epoch is named, revocation still first                            | `IT-310.2` (5 cases)                                      |
| escalation is refused with offending ops named, all-or-nothing                  | `IT-310.3` (7 cases)                                      |
| the guard sees the root segment once, before limits, and absent means unchanged | `IT-310.4` (7 cases)                                      |
| namespaced writer ids are separate chains and verify together                   | `IT-310.5` (3 cases)                                      |
| paired trails report paired/unpaired/untagged and fail on a broken chain        | `IT-310.6` (7 cases)                                      |
| total                                                                           | **34 cases across auth, governance and audit**, all green |

Coverage of the changed files from a targeted run: `AccessContext.ts` 100/100/100/100,
`Catalog.ts` 100/100/100/100, `QuotaTree.ts` lines 100 / branches 98.5 (the uncovered branch is the
pre-existing `load()` optional-store path). `auditChain.ts` is judged by the full audit suite, and
its two new test files are in the node mutation include list so the new comparisons are judged, not
just executed.

Node package report after the iteration: **273 files, 4 555 tests** (`test:unit` 254 / 4 223,
`test:integration` 19 / 332); the local 20 failures are the pre-existing reach-guard and inode
suites that also fail on clean `af12e7a` in this sandbox and passed in CI on that commit.

### Residue

No tenant concept lives inside `QuotaTree` or `Catalog`: the guard and `grantorOperations` are
optional inputs, and the two-level boundary vocabulary stays one layer up. `traceId` is optional, so
pairing is best-effort and `untagged` says how much of a chain made no claim. Writer-id validation
remains the host's, with `/` documented as legal; a future validator must keep it legal.

## IT-311 — the resource's refusal surface, and what a killed child does not measure

The fencing cases ask whether a stale primary can still write. This iteration asked the question
one layer down: what the resource does with a request that is not a request, and what the member
does with a caller it cannot serve. Both are places where "refused" and "accepted by accident"
look identical in the reply, so every case reads the file or the next request rather than the
answer alone.

### The eleven cases, and the claim each one makes

| Case      | Claim                                                                                                                                                                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-F22-9  | a frame that is not JSON is answered `protocol-error`, nothing is appended, and the same connection serves the request after it                                                                            |
| AC-F22-10 | a token that is not a position is refused as `malformed-token`, not `stale-token`, and the guard's memory is untouched                                                                                     |
| AC-F22-11 | a certificate the CA never signed never reaches the application; the resource reports the client it refused and keeps serving the ones it should                                                           |
| AC-F22-12 | recovery skips a torn tail and an unreadable token, and the highest position survives both                                                                                                                 |
| AC-F22-7  | a gated proposal on a follower is refused `not leader`, and no node's commit index moves                                                                                                                   |
| AC-F22-8  | a position the seam cannot read is refused before the entry reaches the log                                                                                                                                |
| S29       | `/state` reports the member's scope, capability and rows, and a path it does not serve is a 404 rather than the grant handler's default answer                                                             |
| S30       | the three answers a caller gets instead of a grant: no `grant` exported (500), a store that cannot order (409 `E_NOT_ORDERED`), a log that answers HTML (409) — and the member is still serving after each |
| S31       | a port already taken is reported over IPC instead of being ignored                                                                                                                                         |

`e2e/tests/fenced-store-protocol.test.ts` is new and holds AC-F22-9..12 against one store process
and real mutual-TLS clients; `cluster-tls.test.ts` gained AC-F22-7..8 on its intact three-node
cluster, before the cases that take the quorum away; `extension-budget-concurrency.test.ts` gained
S29–S31. CI runs the resource cases as their own step (`test:resource-refusals`) in the
cross-cluster job, because they need no quorum and finish in a second, and the budget job is now
S25–S31.

### What the measurement found

S31 was green on its first run and the arm it exists for still read as an unreached function. The
child that reaches it is the one whose `listen` fails, and the test stopped it with `SIGKILL` — and
`SIGKILL` runs no exit hook, so that child wrote no V8 dump. The measurement was not about the
code; it was about the teardown. `stopChild` now sends `stop` over IPC and escalates only after a
deadline, which is the rule `coverage.ts` states for every suite and the reason `extension-budget-member`
reads 100 % rather than 92.85 % on `functions`.

| Program                               | Before (recorded)     | After (this sweep)       | Ledger                        |
| ------------------------------------- | --------------------- | ------------------------ | ----------------------------- |
| `harness/fenced-store.mjs`            | 84.93 / 83.11 / 84.61 | 98.63 / 98.70 / 92.30    | entry narrowed to `functions` |
| `harness/extension-budget-member.mjs` | 81.81 / 81.66 / 92.85 | 100.00 / 100.00 / 100.00 | entry deleted                 |

Whole-sweep total on this workstation: **96.39 / 95.71 / 94.51** lines/statements/functions over 32
programs; **18** programs remain on the ledger, one fewer than before and with one of them down to a
single dimension.

### Residue

`fenced-store.mjs`'s `'error'` listener stays unreached and stays in the code: without it an EPIPE
while writing to a client that left would throw out of the resource process, and a client cannot
fail an established TLS 1.3 connection from outside — a reset sent after the write is answered into
the socket's own send buffer, and `resetAndDestroy` on a `TLSSocket` refuses with
`ERR_INVALID_HANDLE_TYPE`. It is recorded as the program's only remaining short dimension rather
than removed to make a number.

`raft-node.mjs` is now the largest debt on the ledger (91.87 / 91.76 / 95.83): the arms still
unreached are a snapshot installed unframed, a transport with no peer filter, and the dispatcher's
generic `catch`. Those are the next iteration's subject, not this one's.

## IT-312 — the adapter node's remaining surface, and the arms a write never takes

IT-311 closed with `raft-node.mjs` as the largest remaining debt on the harness ledger
(91.87 / 91.76 / 95.83 on a local sweep, 85.62 / 85.29 recorded from the runner). The
unreached arms were the ones an ordinary replicated write never takes: a host-owned
transport with no partition seam, a snapshot installed without the decision envelope, a
dispatcher arm that throws, and — measured here for the first time in a process that
exits cleanly — the gated proposal path and the decision commands on both sides of a
leader election.

### What the four new cases assert

| Case   | Claim                                                                                                                                                                                                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-C89 | an adapter handed an opaque mTLS 1.3 transport refuses `partition` by name (`this transport has no peer filter`), `blockedPeers` is `null`, and the same three processes still commit and apply the write                                                                                  |
| AC-C90 | a leader snapshot taken without the decision-register envelope is installed by a lagging follower after compaction, and the revived follower holds every write made while it was down                                                                                                      |
| AC-C91 | a `decision:grant` whose store directory cannot be opened is answered `error` without ending the process, and the next `status` is answered                                                                                                                                                |
| AC-C92 | a gated proposal on the leader stamps a token from the leader's own term and commit index, a stale token (`0/0`) is refused with the product's `behind` error before an entry exists, a follower is refused `not leader`, and the stamped entry is present in the leader's applied history |

`e2e/tests/cluster-adapter-surface.test.ts` holds AC-C89..C92 over three real OS processes
on mTLS, and `ci.yml` gives the suite its own `test:adapter-surface` step; the root
`pnpm e2e` chain runs it after `test:process-lifecycle`.

### The two decision arms that had no clean witness

The gated proposal path was already exercised by fencing AC-F22-5/F22-6, but that suite
ends by `SIGKILL`-ing the old leader to force a new election, and a `SIGKILL`ed child
writes no V8 dump. The two store commands had the same shape: `decide` on a follower and
`decision:grant` on a leader were never asked by any suite. Two cases in
`cluster-decision-log.test.ts` close both holes on a cluster that terminates cleanly:

| Case | Claim                                                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S36  | the bare decision log on a follower refuses `decide` with `E_NOT_ORDERED` and names the leader, rather than failing to answer                                            |
| S49  | the mirrored store on a leader grants `decision:grant`, returns `{ applied: true, value: { held: 30 }, attempts: 1 }`, and the decision is still not a key in the engine |

### The ledger, after the payment

| Program                 | Recorded                       | Sweep after this iteration                                   | Ledger        |
| ----------------------- | ------------------------------ | ------------------------------------------------------------ | ------------- |
| `harness/raft-node.mjs` | lines 85.62 / statements 85.29 | **100 / 100 / 100** (branches 86.70, printed and not judged) | entry deleted |

With `raft-node.mjs` paid, **17** programs remain in `BELOW_FLOOR`, plus the three
`UNMEASURED` programs — 20 across both debt lists out of 35 harness programs. The merged
local sweep over the 13 raft-node suites plus the new adapter-surface and decision-log
runs measures `raft-node.mjs` at 163/163 lines, 173/173 statements and 24/24 functions.

### Acceptance

| Criterion                                                        | Result                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| AC-C89..C92 over independent processes and mTLS 1.3              | `cluster-adapter-surface.test.ts`: 4 passed                        |
| S36 and S49 on a cleanly terminating cluster                     | `cluster-decision-log.test.ts`: 8 passed                           |
| `raft-node.mjs` reaches the 95 % floor on every judged dimension | 100 / 100 / 100 in the combined sweep; `BELOW_FLOOR` entry removed |

### Residue

Branch coverage for `raft-node.mjs` reads 86.70 % and remains printed but not judged, for
the reason `coverage.ts` states: V8's block records are a property of which functions a
child compiled before its dump. The remaining below-floor programs are a separate
campaign; none of them is on the cluster node's adapter path.

## IT-313 — the refusal states its numbers

A served bounded-stale read returned a `witness` carrying `closedTs`, `requiredTs`,
`nowMs` and `clockSkewMs`. The refusal it mirrored did not: `BoundedStaleReadError`
carried `reason` and a prose `detail` with the same numbers embedded in a sentence, so a
caller across a process boundary had to parse text to learn which clock judged the proof
too old. IT-313 gives the refusal the same structured fields it was decided on.

### What changed

| Surface                                        | Change                                                                                                                       |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `BoundedStaleReadError`                        | optional 4th constructor argument `witness?: FollowerReadWitness`, exposed as `readonly witness`                             |
| `RaftGroup.readBoundedStale()`                 | passes `verdict.witness` when it throws, so the error carries the verdict's own numbers rather than a re-derived copy        |
| `manager-node.mjs` / `ChildNode.readBounded()` | the refusal IPC payload carries `witness` and `barrierCalls`; the harness type `BoundedStaleRefusalWitness` states the shape |
| `api-reference.md`, `CHANGELOG.md`             | document the optional field and its presence rules                                                                           |

### The cases, and the claim each one makes

| Case      | Claim                                                                                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IT-313.1  | a refusal from a real barrier carries numeric `closedTs`, `requiredTs` and `nowMs` matching the verdict                                                                                                                               |
| IT-313.2  | `clockSkewMs` is `callerNowMs - nowMs`, with the sign of the caller's offset                                                                                                                                                          |
| IT-313.3  | no stated clock leaves `clockSkewMs` absent rather than zero                                                                                                                                                                          |
| IT-313.4  | `E_NO_CLOSED_TS` / `E_CAPABILITY_GAP` omit `witness` because there was nothing to compare                                                                                                                                             |
| IT-313.5  | the served and refused witnesses agree on the numbers from the same verdict                                                                                                                                                           |
| S61 (E2E) | a real follower refusal carries the witness across IPC: `requiredTs = nowMs - 1000`, `closedTs < requiredTs`, no skew without a stated clock, and `clockSkewMs = callerNow - nowMs < -4000` when the caller states a clock 5 s behind |

### Acceptance

| Criterion                                           | Result                                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| refusal witness unit cases                          | `IT313-the-refusal-states-its-numbers.test.ts`: 5 passed (44 with IT-308 and IT-287) |
| E2E bounded-stale witness across a process boundary | `cluster-bounded-stale-read.test.ts`: 3 passed                                       |
| message and `detail` unchanged                      | existing S61 assertions still match the same sentence                                |

### Residue

`witness` is absent on `E_NO_CLOSED_TS` and `E_CAPABILITY_GAP` by design — those refusals
are not comparisons — and the prose remains the human-facing surface. A caller that wants
to branch on a refusal reads `witness`; nothing in the error text is promoted to a
contract beyond the fields the witness types already declare.

## IT-314 — the non-delegable operation and the reserved role

Issue #16 measured the two requests the delegation lattice of IT-310 still admitted. The
lattice enforces `role ⊆ ceiling ⊆ GRANTABLE` and `grantorOps ⊇ roleOps`, but every
operation is equally grantable at that layer: a role definition naming
`novadb.binding:grant` passed, and a tenant admin — whose operations _are_ the ceiling —
could bind the reserved `tenant-admin` role to another principal. Each host would have
re-derived the same four permission-management names and the same refusal, giving two
answers to "may this role exist".

### What changed

| Surface          | Change                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Catalog.ts`     | `AssignmentItem` gains optional `forRole`, `nonDelegable`, `reservedRole`, `platform`; `AssignmentResult['code']` gains `E_TENANT_ADMIN_ONLY`    |
| role definition  | `forRole: true` with an operation in `nonDelegable` is refused as `E_TENANT_ADMIN_ONLY`; `units` names the offending operations in request order |
| reserved binding | `reservedRole: true` without `platform: true` is refused as `E_TENANT_ADMIN_ONLY`, with no `units` because no operation is at fault              |
| order            | registration, then escalation, then non-delegable role definition, then reserved-role binding; every refusal materializes zero entries           |

The new fields are optional and the host supplies the vocabulary: no operation name and no
role name is hardcoded in the primitive, and with the fields absent the result object is
bit-identical to IT-310 (`OK` carries no `units` key).

### The cases

| Case     | Claim                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IT-314.1 | a role definition naming one or more non-delegable operations is refused, `units` lists only the offending operations in request order; delegable-only and empty classifications pass |
| IT-314.2 | the classification applies to role definitions, not bindings; explicit `forRole: false` and absent `nonDelegable` keep the previous result                                            |
| IT-314.3 | a reserved role binding requires `platform: true`; absent or false is refused, a non-reserved binding needs no flag                                                                   |
| IT-314.4 | batch atomicity and check order: a later bad item materializes zero; registration precedes classification, escalation precedes classification; empty batch and result shape unchanged |

17 cases in `packages/node/src/auth/__tests__/IT314-non-delegable-operations.test.ts`;
`Catalog.ts` reads 100 / 100 / 100 / 100 with IT-314, IT-310 and IT-183 loaded.

### Acceptance

| Criterion                                                   | Result                                          |
| ----------------------------------------------------------- | ----------------------------------------------- |
| the two issue-#16 requests refused as `E_TENANT_ADMIN_ONLY` | IT-314.1 and IT-314.3 pass                      |
| #15 and #183 assertions and result shapes unchanged         | 72 passed across IT-314, IT-310 and IT-183      |
| `Catalog.ts` coverage                                       | 100 % statements, branches, functions and lines |

### The race AC-C92 exposed on the runner

The first CI run for IT-312 failed `cluster-adapter-surface` AC-C92 on
`status.fencedApplied`: the case read one status snapshot immediately after
`proposeGated` resolved. `propose` resolves on commit, while `fencedApplied` is appended in
the apply handler a moment later, so the assertion depended on scheduling and passed
locally. The case now waits for every live process to report the key with the stamped token
and only then asserts the stale key never appears.

### Residue

The host still keeps its own independent check at the decision point (for example that the
actor currently holds the reserved role) — the primitive refuses the request it can see, not
the state it cannot. The vocabulary of non-delegable operations and reserved roles remains
the host's to supply.

## IT-315 — three harness programs paid: the vanished client, the malformed frame, the occupied port

Three programs sat on the harness ledger for the refusal paths an ordinary happy-path suite
never reaches. Each was paid by a real process over real sockets, not by a unit stub.

### What the three cases assert

| Case             | Claim                                                                                                                                                                                                                                                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-F22-13        | a client that writes a burst of 200 requests and leaves before the replies are written makes the fenced store report `socket: write EPIPE` over IPC, and the next mTLS client is still served (`fenced-store.mjs` 100 / 100 / 100)                                                                                                                 |
| AC-F13 (new arm) | an empty IPC message is ignored, a null frame is caught and reported as an error without ending the source, and the same process still pushes a real CDC frame over mTLS (`edge-source.mjs` 100 / 100 / 100)                                                                                                                                       |
| AC-RV5 / AC-RV6  | arming `decision` drops a `/decision` request with a malformed body (its kind is still `decision`), arming `root` drops `/`, `{ cmd: 'state' }` answers `{ armed: null, forwarded: 2, dropped: 2 }`, `pass` heals the link; a second link on the occupied port reports `EADDRINUSE` and the first still answers (`reply-void.mjs` 100 / 100 / 100) |

### The previous ledger note was wrong

The `fenced-store.mjs` entry stated that a client could not fail an established TLS 1.3
connection from outside, so the socket `'error'` listener was unreachable. A burst large
enough to leave unread replies in the client's receive buffer followed by `socket.destroy()`
makes the peer send a reset, and the server's next write raises `EPIPE` — measured 5/5 before
the case was added. The entry is deleted.

### The ledger, after this payment

| Program                    | Recorded                                         | After               | Ledger        |
| -------------------------- | ------------------------------------------------ | ------------------- | ------------- |
| `harness/fenced-store.mjs` | functions 92.30                                  | **100 / 100 / 100** | entry deleted |
| `harness/edge-source.mjs`  | lines 89.28 / statements 86.66                   | **100 / 100 / 100** | entry deleted |
| `harness/reply-void.mjs`   | lines 88.33 / statements 89.23 / functions 92.85 | **100 / 100 / 100** | entry deleted |

**14** programs remain in `BELOW_FLOOR`, plus 3 `UNMEASURED` — 17 across both debt lists
out of 35 harness programs.

### Acceptance

| Criterion                               | Result                               |
| --------------------------------------- | ------------------------------------ |
| `fenced-store-protocol.test.ts`         | 5 passed                             |
| `federation-edge.test.ts`               | 4 passed                             |
| `reply-void-unreachable-owner.test.ts`  | 4 passed                             |
| judged dimensions on the three programs | 100 / 100 / 100 each in their suites |

### Residue

Branch coverage stays printed and not judged by design. The remaining 14 below-floor
programs are outside the cluster adapter and node tenancy paths.

## IT-316 — three more harness programs paid: the null configuration, the bare variable, the occupied port

Three programs still sat on the harness ledger for paths that ordinary suites do not walk:
`control-node.mjs` had never executed its fatal handler or the stop command's resource
release, `edge-node.mjs` had never ignored an IPC message without a command or been started
without its configuration variable, and `extension-host.mjs` had never answered an unknown
route, a handover on a configuration without a hot slot, or a bind failure on an occupied port.

### What the cases assert

| Case              | Claim                                                                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-C93            | `CONTROL_NODE_CONFIG=null` (valid JSON, not a configuration) reaches `main().catch`, writes `[control-node] fatal`, sends an error with `fatal: true` and exits 1                      |
| AC-C94            | `{ cmd: 'stop' }` closes the control server, face and upstream together, answers `stopped` and exits 0                                                                                 |
| AC-E29            | `{}` and `{ cmd: '' }` sent over IPC are ignored, and the same one-voter process still answers a status request as leader                                                              |
| AC-E30            | a node started without `EDGE_NODE_CONFIG` names the variable on stderr and exits 2                                                                                                     |
| S97               | an unknown path on the extension host answers `{ error: 'not found' }` and `/handover` without a configured hot slot answers `{ error: 'not configured for a handover' }` over mTLS    |
| S98               | a host whose port is already bound by a real socket reports `EADDRINUSE` in an error message, then stops cleanly with status 0                                                         |
| AC-C94 (shutdown) | `control-node.mjs` closes its three listeners with `Promise.allSettled`, so the convergence of one failure cannot leave another bound and no unreachable per-resource catch arm exists |

### The ledger, after this payment

| Program                      | Recorded                                         | After                   | Ledger        |
| ---------------------------- | ------------------------------------------------ | ----------------------- | ------------- |
| `harness/control-node.mjs`   | lines 93.18 / statements 88.46 / functions 78.94 | **100 / 100 / 100**     | entry deleted |
| `harness/edge-node.mjs`      | lines 94.82 / statements 93.44                   | **98.30 / 98.38 / 100** | entry deleted |
| `harness/extension-host.mjs` | functions 94.11                                  | **99.14 / 99.23 / 100** | entry deleted |

**11** programs remain in `BELOW_FLOOR`, plus 3 `UNMEASURED` — 14 across both debt lists out
of 35 harness programs.

### Acceptance

| Criterion                                                                 | Result                                                    |
| ------------------------------------------------------------------------- | --------------------------------------------------------- |
| `node-control-state.test.ts`                                              | 9 passed, including AC-C93 and AC-C94                     |
| `cluster-edge-face.test.ts`                                               | 22 passed, including AC-E29 and AC-E30                    |
| `extension-shared-deps.test.ts`                                           | 21 passed, including S97 and S98                          |
| judged coverage on the three programs                                     | 100 / 100 / 100, 98.30 / 98.38 / 100, 99.14 / 99.23 / 100 |
| `pnpm --filter @agentix-e/db-e2e run lint` / `typecheck` / `format:check` | green                                                     |

### Residue

The dispatcher's `catch` in `edge-node.mjs` and the cyclic-activation catch in
`extension-host.mjs`'s `plain()` remain unexecuted by construction; both programs are above the
95 % floor on every judged dimension and their entries are gone. Branch coverage stays printed
and not judged by design.

## IT-317 — the runner counts the boot refusal a local V8 record omitted

The first CI run for IT-315 failed the harness gate on `harness/edge-source.mjs`:
lines 92.85 / statements 93.33 with lines 30–31 unexecuted. Those two lines are the
program's `EDGE_SOURCE_CONFIG` boot refusal, which no case in the tree spawned bare. A local
sweep on Node 22.22.3 reported the same program at 100 / 100 / 100 because that build's V8
record omitted the top-level early-exit statements before the first `await`; CI's Node 22.15.1
records them as statements and therefore judges them. The same gap explained the runner's lower
`extension-host.mjs` numbers (93.16 / 93.07), whose own `EXTENSION_HOST_CONFIG` guard had also
never been executed; local V8 omitted those three lines from its record.

### Cases

| Case                    | Claim                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `federation-edge` (new) | a source started without `EDGE_SOURCE_CONFIG` writes `EDGE_SOURCE_CONFIG` to stderr and exits 2     |
| S99                     | a host started without `EXTENSION_HOST_CONFIG` writes `EXTENSION_HOST_CONFIG` to stderr and exits 2 |
| AC-E30 (IT-316)         | the edge node's bare start covers the same three lines for `EDGE_NODE_CONFIG`                       |

### Acceptance

| Suite                           | Result    |
| ------------------------------- | --------- |
| `federation-edge.test.ts`       | 5 passed  |
| `extension-shared-deps.test.ts` | 22 passed |
| `cluster-edge-face.test.ts`     | 22 passed |
| lint / typecheck / format (e2e) | green     |

### Lesson

Coverage is a measurement of an environment: an early-exit arm omitted from a local record is
still a branch an operator can reach and a runner can count. Every harness program with a
configuration guard is measured by spawning it bare, not by assuming the guard is already
exercised because the happy path passed.

## IT-318 — three more harness programs paid: the OIDC provider, the differential worker, the fence writer

The ledger's next three programs each missed arms an ordinary run never produces: a route the
provider does not serve and a bind failure, blank and malformed lines on the differential
worker's TLS stream, and an IPC message without a command plus a writer pointed at a closed
port. Each is now produced by a real process over its real socket, together with the bare
start every configuration guard needs.

### Cases

| Case             | Claim                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-J4 (404)      | the JWKS provider answers an unknown path with HTTP 404 over TLS                                                                                                   |
| AC-J4 (bare)     | a provider started without `JWKS_PROVIDER_CONFIG` names it and exits 2                                                                                             |
| AC-J4 (busy)     | a second provider on an occupied port reports `EADDRINUSE` over IPC and stops with status 0                                                                        |
| AC-D5 (framing)  | blank lines before a frame are skipped, a malformed line is answered with `{ id: 'error', error }` and the same TLS connection still answers a valid corpus digest |
| AC-D5 (bare)     | a worker started without `DIFFERENTIAL_WORKER_CONFIG` names it and exits 2                                                                                         |
| AC-D5 (busy)     | a second worker on an occupied port reports `EADDRINUSE` and stops with status 0                                                                                   |
| AC-F22-1 (guard) | `{}` and `{ cmd: '' }` on the writer's IPC channel are ignored and the real write is still answered over mTLS                                                      |
| AC-F22-14        | a writer pointed at a closed port reports `ECONNREFUSED` over IPC and stops with status 0                                                                          |
| AC-F22-15        | a writer started without `FENCE_WRITER_CONFIG` names it and exits 2                                                                                                |

### The ledger, after this payment

| Program                           | Recorded                                         | After               | Ledger        |
| --------------------------------- | ------------------------------------------------ | ------------------- | ------------- |
| `harness/fence-writer.mjs`        | lines 89.28 / statements 87.09 / functions 83.33 | **100 / 100 / 100** | entry deleted |
| `harness/jwks-provider.mjs`       | lines 89.47 / statements 87.80 / functions 87.50 | **100 / 100 / 100** | entry deleted |
| `harness/differential-worker.mjs` | lines 88.37 / statements 87.50 / functions 87.50 | **100 / 100 / 100** | entry deleted |

**8** programs remain in `BELOW_FLOOR`, plus 3 `UNMEASURED` — 11 across both debt lists out of
35 harness programs.

### Acceptance

| Criterion                             | Result                                        |
| ------------------------------------- | --------------------------------------------- |
| `host-infrastructure.test.ts`         | 10 passed, 1 skipped (PostgreSQL runner-only) |
| `cluster-fencing.test.ts`             | 8 passed                                      |
| judged coverage on the three programs | 100 / 100 / 100 each                          |
| lint / typecheck / format (e2e)       | green                                         |

### Residue

Branch coverage stays printed and not judged by design. The remaining eight below-floor
programs are the CDC, extension and supervisor families.

## IT-319 — the contract member, the CDC sink and the audit reader paid

Three programs remained on the ledger for refusal paths that ordinary flows never take. Each
is now produced by a real process on its real wire, together with the bare start every
configuration guard needs.

### Cases

| Case   | Claim                                                                                                                                                                                  |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S16c   | `POST /verify` with a body carrying no decision answers `{ agree: false, code: 'E_MALFORMED' }`                                                                                        |
| S16d   | a 200 KiB `/verify` body is refused with `{ code: 'E_MALFORMED_BODY', detail: 'the body is larger than a decision needs' }` on the same TLS connection                                 |
| S24    | an unknown path answers `{ error: 'not found' }`; a second host on an occupied port reports `EADDRINUSE` over IPC and stops 0; a bare start names `CONTRACT_MEMBER_CONFIG` and exits 2 |
| AC-C20 | the sink refuses malformed JSON with 400 `bad json`; IPC messages without a command are ignored; a supervisor SIGTERM exits 0; a bare start names `CDC_SINK_CONFIG` and exits 2        |
| AC-O4  | a reader whose directory disappears after boot reports `read failed`, `fatal: true`, and exits 1                                                                                       |
| AC-O5  | a reader pointed at a file instead of a directory reports `start failed` and exits 1                                                                                                   |
| AC-O6  | a reader started without `AUDIT_READER_CONFIG` names the variable and exits 2                                                                                                          |

### Finding — the oversized body reset the socket before its refusal

`contract-member.mjs`'s `bodyOf()` called `req.destroy()` the moment the body crossed 64 KiB and
then the handler answered 400 on a destroyed socket; the client saw a connection reset, not a
named refusal. The parser now drains the request (`oversized` guard) so the 400 reaches the
caller, and S16d asserts the full response over real mutual TLS.

### The ledger, after this payment

| Program                       | Recorded                                         | After               | Ledger        |
| ----------------------------- | ------------------------------------------------ | ------------------- | ------------- |
| `harness/contract-member.mjs` | lines 87.83 / statements 87.01 / functions 92.30 | **100 / 100 / 100** | entry deleted |
| `harness/cdc-sink-server.mjs` | lines 89.79 / statements 87.27 / functions 88.88 | **100 / 100 / 100** | entry deleted |
| `harness/audit-reader.mjs`    | lines 77.77 / statements 76.66 / functions 88.88 | **100 / 100 / 100** | entry deleted |

**5** programs remain in `BELOW_FLOOR`, plus 3 `UNMEASURED` — 8 across both debt lists out of
35 harness programs.

### Acceptance

| Criterion                             | Result               |
| ------------------------------------- | -------------------- |
| `contract-cluster.test.ts`            | 14 passed            |
| `cdc-stream.test.ts`                  | 7 passed             |
| `operations-real-process.test.ts`     | 6 passed             |
| judged coverage on the three programs | 100 / 100 / 100 each |
| lint / typecheck / format (e2e)       | green                |

### Residue

Five below-floor programs remain: `cdc-relay`, `extension-datacenter`, `extension-member`,
`face-supervisor` and `published-probes`.

## IT-320 — the CDC relay, the extension pair, the supervisor and the published probes paid

The five remaining harness entries were paid in one iteration: each program's uncovered
arms were refusal or failure surfaces that the normal flows never produce, and each was
driven by a real process over its real wire.

### Cases

| Case             | Claim                                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-C21           | a receiver at `applyLimit: 1` applies one change, holds the rest (`held >= 1`), and a `release` command admits the remaining frames; a replayed sender is deduplicated with no second apply |
| AC-C22           | a sender without a sink reports `pump: null` / `pumpConservation: null`, counts refused outbox sends, ignores IPC noise, stops cleanly on command, and exits 0 on SIGTERM                   |
| AC-C23           | a relay whose log path is a file names a fatal error and exits 1                                                                                                                            |
| S14e             | a shared member forgets a row, prunes its tombstone through the pull backend's `remove`, and answers an unknown route with 404                                                              |
| S25              | a member whose port is already taken reports `EADDRINUSE` over IPC and exits 1                                                                                                              |
| S30              | a datacenter forgets/prunes a row and answers an unknown route with 404                                                                                                                     |
| S31              | a peer whose belief is not JSON is refused with 502 instead of hanging                                                                                                                      |
| S32              | `/settle` reports the backend write it refused (`operation: 'put'`, key intact)                                                                                                             |
| S33              | a datacenter whose port is already taken reports `EADDRINUSE` and exits 1                                                                                                                   |
| AC-E31           | the supervisor answers `{ cmd: 'addresses' }` over IPC, ignores noise, and stops on command                                                                                                 |
| AC-E32           | a SIGSTOPped face is reported as a drain timeout (1100 ms) instead of waiting forever                                                                                                       |
| AC-E33           | a reload refused by the face (`queue.maxQueueDepth`) is reported by the supervisor with the face's sentence                                                                                 |
| published probes | a fault-free injector delivers the batch and closes the wrapped sink; the missing-export control has no behaviour to run                                                                    |

### Findings

- `extension-member.mjs` and `extension-datacenter.mjs` answered a bind failure over IPC
  but stayed alive; both now send the error and exit 1, so a supervisor observes a process
  that is really gone.
- `extension-datacenter.mjs`'s `/adopt` rejected the request handler when the peer's
  response was not JSON; it now answers 502 with a fixed refusal. The first version echoed
  the thrown message and CodeQL flagged it as stack-trace exposure (alert #34); the body
  now names the malformed belief without exception text.
- `face-supervisor.mjs`'s `ask()` deadline for a drain ignored the requested drain window;
  it now sits 1 s above it, and reload can pass an optional queue window so a face refusal
  is reachable through the control endpoint. The unreachable `.catch` around the
  non-rejecting `ControlServer.stop()` was removed.
- `published-probes.mjs`'s missing-export control carried a no-op `behaviour` that the
  missing check made unreachable; `behaviour` is optional on the probe shape and the
  runner calls it with `?.`.

### The ledger, after this payment

| Program                            | Recorded                                         | After                      | Ledger        |
| ---------------------------------- | ------------------------------------------------ | -------------------------- | ------------- |
| `harness/cdc-relay.mjs`            | lines 85.86 / statements 85.14 / functions 86.66 | **96.73 / 96.03 / 100.00** | entry deleted |
| `harness/extension-datacenter.mjs` | lines 91.3 / statements 90.81 / functions 88.0   | **100 / 100 / 100**        | entry deleted |
| `harness/extension-member.mjs`     | lines 91.48 / statements 90.38 / functions 85.71 | **100 / 100 / 100**        | entry deleted |
| `harness/face-supervisor.mjs`      | lines 88.09 / statements 86.59 / functions 88.88 | **98.80 / 97.91 / 96.15**  | entry deleted |
| `harness/published-probes.mjs`     | lines 93.18 / statements 93.61 / functions 76.92 | **100 / 100 / 100**        | entry deleted |

**0** programs remain in `BELOW_FLOOR`, plus 3 `UNMEASURED` — 3 across both debt lists out of
35 harness programs. `BELOW_FLOOR` stays declared as an empty list so a future slip is a
finding rather than an absorption.

### Acceptance

| Criterion                                                  | Result    |
| ---------------------------------------------------------- | --------- |
| `cdc-stream.test.ts`                                       | 10 passed |
| `extension-cluster.test.ts`                                | 8 passed  |
| `extension-federation.test.ts`                             | 16 passed |
| `face-control.test.ts` / `face-standalone-control.test.ts` | 19 passed |
| `published-artefact.test.ts`                               | 10 passed |
| `harness-contract.test.ts` / `harness-coverage.test.ts`    | 98 passed |
| lint / typecheck / format (e2e)                            | green     |

### Residue

Branch coverage stays printed and not judged by design. The three `UNMEASURED` entries are
`blackhole.mjs` (frozen event loop by construction), `pg-rls-client.mjs` (Runner PostgreSQL)
and `extension-fixtures.mjs` (imported by suites, so V8 records Vitest's rewritten text).

## IT-321 — the ledger read on the Runner: the relay's quiet frames and the PostgreSQL client

**Opened.** 2026-12-14, from CI run `49319562801` on `8e0fd3d`: `Coverage (e2e harness)` failed.
`cdc-relay.mjs` read lines 94.56 / statements 94.05 against the 95 % floor, with lines 47-48,
141, 159-160 and 306 unexecuted — the bare-config guard, the receiver's `cdc_ack` arm, its
undecodable-frame arm and the IPC handler's catch. The same table named `pg-rls-client.mjs`
unmeasured because the coverage job supplied no PostgreSQL, while its entry said the number
existed in the host-infrastructure job — no step there measured it.
**Delivered.** 2026-12-14, 45 min estimated, 25 min taken.
**Phase.** P1 — make the last floor reading true on the Runner and measure the fourth program.

### Changes

| Area              | Change                                                                                                                                                                                 | Files                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| CDC relay         | `send` IPC command builds a probe frame on the sender's TLS transport and answers `sent`; the receiver refuses the command through the handler catch; a bare start exits 2             | `e2e/harness/cdc-relay.mjs`, `e2e/harness/support.ts`                    |
| CDC tests         | a bare relay names the variable and exits 2; a real TLS `cdc_ack` frame is ignored, an undecodable frame is named and refused while the receiver's counters stay zero                  | `e2e/tests/cdc-stream.test.ts`                                           |
| PostgreSQL client | the unreachable driver/Client branches are deleted (`pg` is a workspace dependency); missing config exits 2; an unreachable server is reported, IPC noise is ignored, and stop exits 0 | `e2e/harness/pg-rls-client.mjs`, `e2e/tests/host-infrastructure.test.ts` |
| Coverage job      | `postgres:16-alpine` service and `DBSTACK_PG_URL` added to `coverage-e2e`, so the RLS suite runs and the client is measured in the gate's own report                                   | `.github/workflows/ci.yml`                                               |
| Ledger            | `pg-rls-client.mjs` entry deleted; 2 unmeasured remain                                                                                                                                 | `e2e/harness/coverage.ts`                                                |
| Docs              | maturity IT-321                                                                                                                                                                        | `docs/maturity.md`, `db-stack-docs`                                      |

### Findings

- On the Runner, IT-320's `cdc-relay` number was 94.56 / 94.05, below the floor; the local
  reading had counted lines 47-48 as executed. The bare start, the acknowledgment frame, the
  undecodable frame and the IPC catch now have real cases, and the local reading is
  100 / 100 / 100 with no missed line.
- `pg-rls-client.mjs` carried two unreachable branches (driver import failure, missing `Client`
  export) and was never measured in the coverage job. With a real PostgreSQL service the
  program reads 100 / 100 / 100, and both the bare-start and the unreachable-server cases
  exercise the remaining refusal paths.

### Verification

| Condition                                           | Result                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------- |
| `cdc-stream.test.ts`                                | 12 passed                                                            |
| `host-infrastructure.test.ts` (local PostgreSQL 16) | 13 passed                                                            |
| `host-infrastructure.test.ts` (no `DBSTACK_PG_URL`) | 12 passed, 1 skipped                                                 |
| judged coverage, local                              | `cdc-relay.mjs` 100 / 100 / 100; `pg-rls-client.mjs` 100 / 100 / 100 |
| ledger                                              | 0 below-floor + 2 unmeasured = 2 of 35 harness programs              |
| lint / typecheck / format (e2e)                     | green                                                                |

### Residue

The two remaining `UNMEASURED` entries are by construction: `blackhole.mjs` freezes its event
loop before any exit hook, and `extension-fixtures.mjs` is imported rather than spawned, so V8
records Vitest's rewritten text.

## IT-322 — the standard table's third-projection rows and the binding mask

Issue #17 measured that the standard resource-type table had no rows for the third projection
(ontology) or the unified AI extension, and that a binding could not carry a property mask.
`db-stack` held the tenancy seam primitives but not the table itself, so IT-322 adds the opt-in,
engine-agnostic `StandardTenancy` module: the full nine-row standard table (four base rows plus
the five new rows), the derived namespaced operation table, the closed condition language
validation and evaluation, binding validation with optional `mask[]`, and the check-time result
that reports `checks.masked` instead of dropping masked properties.

### Cases

| Case     | Claim                                                                                                                                                                                                                                                                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IT-322.1 | the five new rows carry their verbs and attribute domains, the base rows and shared attributes are untouched, `STANDARD_OPERATIONS` is derived namespaced with no duplicates, and table/operations are frozen                                                                                                                                  |
| IT-322.2 | every type's attributes and the shared `classification`/`region` validate against their schemas; unknown type is `E_RESOURCE_TYPE_UNKNOWN`, unknown attribute `E_ATTRIBUTE_UNKNOWN`, out-of-domain enum `E_ATTRIBUTE_ENUM`                                                                                                                     |
| IT-322.3 | role definitions accept the derived table or an empty selection and refuse an unknown verb at definition time as `E_OPERATION_UNKNOWN`, with the named error class carrying `code` and `detail`                                                                                                                                                |
| IT-322.4 | condition validation accepts all thirteen operators over `role`/`resource`/`context` references, refuses unknown type/attribute/operator and malformed shapes or refs, accepts exactly 64 nodes and depth 8, refuses 65 and depth 9                                                                                                            |
| IT-322.5 | condition evaluation is closed and total: every operator's true/false path, missing attributes, wrong operand types and an unknown or empty condition evaluate false                                                                                                                                                                           |
| IT-322.6 | binding validation refuses unknown type/operator/attribute and a nameless mask property; H7 reports `checks.masked` on both sides of `unless` and fails closed when the reference is missing; H10 deny overrides only when its own conditions hold; H11 reads tenant state at check time; E_NOT_GRANTED and selector role conditions are named |

### Acceptance

| Criterion                                                      | Result                                                            |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| `IT322-standard-tenancy.test.ts`                               | 29 passed                                                         |
| `StandardTenancy.ts` judged coverage                           | 100 / 100 / 100 / 100 (lines / statements / functions / branches) |
| `check:docs-api` / `check:doc-examples` / `check:public-types` | green                                                             |
| issue #17 suggested changes 1–4                                | covered by IT-322.1, IT-322.2, IT-322.3, IT-322.6                 |

### Residue

The module is an opt-in vocabulary and check primitive; it does not replace the opaque `Catalog`
registration or the `DecisionEngine` policy tree, and it introduces no refusal code beyond the
existing tenancy vocabulary (`E_TENANT_SUSPENDED`, `E_NOT_GRANTED`, `E_CONDITION_UNMET`,
`E_EXPLICIT_DENY` and the four vocabulary codes).

## IT-323 — the standard tenancy vocabulary is judged by mutation

IT-322 added `StandardTenancy` with 29 cases and 100 % coverage on all four dimensions, but the file
had no mutation gate: a branch that is executed was still not a branch that is judged. IT-323 adds
it to the node target in `mutation/targets.mjs` and names its conformance suite in
`packages/node/vitest.mutation.config.ts` so `check:gates` sees the import graph satisfied.

### Cases added against the survivors

The first targeted run measured **91.38 %** (424 killed, 40 survived). The survivors were of three
shapes: refusal detail messages that no case asserted, missing boundaries the cases had not reached,
and two redundant paths. Twenty-two detail assertions now pin the named value in every refusal
(the type, attribute, operator, reference, bound and mask property); four cases pin non-coercion in
the evaluator (a non-string operand is not a reference, a non-number is not a comparison), the
64-entry list ceiling, a single-child `all`/`any`, depth through `all`/`any`, and the eq-path
reference check. Two source simplifications removed duplication instead of testing around it:
`validateSelector` delegates the type refusal to `validateCondition`, which already owns it, and the
mask loop no longer fabricates an empty array default. The suite is now **33 cases**.

### Acceptance

| Criterion                                             | Result                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| `IT322-standard-tenancy.test.ts`                      | 33 passed                                                      |
| `StandardTenancy.ts` judged coverage                  | 100 / 100 / 100 / 100                                          |
| targeted mutation (`--mutate .../StandardTenancy.ts`) | **99.78 %** — 461 killed, 0 timeouts, 1 equivalent survivor    |
| node mutation target                                  | 32 files across twelve modules; gate still breaks at 86        |
| node README                                           | 4 605 cases in 275 files, auth 161 cases, mutation row updated |

The single survivor is the `?? ''` fallback for the operator of an empty condition in
`evaluateCondition`: every unknown operator, including the fallback, takes the `default: return false`
branch, so no input distinguishes the replacement from the original. It is left recorded rather than
suppressed; no `// Stryker disable` exists in the repository.

## IT-324 — the rehearsal, the horizon and the decimal log position

The node mutation run on `9c0b4c0` (run `49412241142`) reported 228 survivors and 28 `NoCoverage`
mutants across the target. `BackupManager.ts` alone carried 55 of the 256 non-detections — 41
survived and 14 with no coverage — and reading them one at a time produced three groups rather than
55 separate guesses. A further three survivors in the same file sat in the decimal branch of
`compareLsn`, the chosen-snapshot boundary of `pitr(targetTime)` and the tie-break of `newest()`.

### Cases added against the survivors

IT-324 adds `packages/node/src/backup/__tests__/IT324-backup-horizon-survivors.test.ts` with **18
cases**, and names it in `packages/node/vitest.mutation.config.ts` so `check:gates` sees the import
graph satisfied. The cases are grouped by the decision they hold:

| Group                                               | What the case pins                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the rehearsal chooses the oldest completed snapshot | two records seeded newest-first and with conflicting id order: the drill must receive the older artefact; a timestamp tie picks the lexicographically smaller id; a non-completed older record is ignored                                                                                                                                                                                                             |
| every rehearsal verdict states all five fields      | a mismatch carries both numbers in its sentence; a source with a drill but no declared horizon is never consistent; a source without a drill and an empty bucket state `consistent: false`, `declaredMs: null` and `actualMs: null`; a tampered artefact is refused before the drill runs; a drill that throws becomes an unchecked verdict; staged `.horizon.artifact` files are removed on both success and failure |
| `retentionWindows()` carries the declared interval  | a policy built with `snapshotIntervalMs` reports keepRecent, interval, horizon and replay window together                                                                                                                                                                                                                                                                                                             |
| a checksum-less record remains restorable           | an artefact whose record states no checksum skips the digest and is still handed to the engine                                                                                                                                                                                                                                                                                                                        |
| `pitr(targetTime)` at the log horizon               | a target exactly at `now - horizon`, and a chosen snapshot exactly at the horizon, are reachable; one millisecond earlier is refused with the horizon sentence; a retained snapshot older than the horizon is refused with the replay sentence; a pre-epoch target is not refused against an invented zero horizon when the source keeps no log                                                                       |
| `compareLsn` decimal boundaries                     | plain decimals order by value with bigint exactness; four strings that merely start or end in digits stay lexical and never make `BigInt` throw                                                                                                                                                                                                                                                                       |

### Acceptance

| Criterion                                           | Result                                                                                                                                                                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IT324-backup-horizon-survivors.test.ts`            | 18 passed                                                                                                                                                                                                            |
| targeted mutation (`--mutate .../BackupManager.ts`) | **91.60 % → 97.40 %** — 638 killed, 0 timeouts, 17 survived, 0 no coverage                                                                                                                                           |
| `newest()` equal-depth tie                          | ordered by snapshot id, not listing order (mutant killed)                                                                                                                                                            |
| node mutation target                                | 32 files across twelve modules; gate still breaks at 86; the aggregate moves from 96.52 % to 97.03 % when IT-324's 38 kills and 14 `NoCoverage` replacements are counted, and the combined run is recorded in IT-325 |
| node README                                         | 4 623 cases in 276 files, backup 373 cases, mutation row unchanged                                                                                                                                                   |

The remaining **17** survivors are the equivalents the file's own `BackupManager.survivors.test.ts`
already argued, plus one object-spread equivalent the run confirmed: `left[0] <= right[0]` inside
the guarded segment comparison; the four `removeQuietly` option shapes on a path that is a file;
the early skip in `expandDeletions` whose final filter drops the same name; the `scratchDir` guard
once a configured work dir exists; the `stamps` and `damaged` bookkeeping lines whose re-reads
reproduce the same answer; the `?? []` early return and the `readFile(..., 'utf8')` encoding; the
`namedIds` null guards; the `undefined` deadline whose arithmetic is `NaN`; the unobserved
`in-progress` interim state; the two `discard()` map deletions that the next `sync()` repeats; and
the `snapshotIntervalMs === undefined` spread when the property is absent, which passes
`{ snapshotIntervalMs: undefined }` to a derivation that omits it again. They are left recorded
rather than suppressed; no `// Stryker disable` exists in the repository.

## IT-325 — every branch of the contract port and the cron minute search

The same node mutation run on `9c0b4c0` left 16 mutants in `control/adapters.ts` and 10 in
`maintenance/impl/cron.ts`. Neither file had a defect: both had branches that no case put a
constrained input through. The port's filters were only called unconstrained, its registry-less
fallbacks were never reached, its warning default code had no row without `lastReason`, and its
`pageOf()` empty-entries branch was shadowed by the port's no-trace fast path. The cron search's
two sorts were handed sets that `parseCron` had already ordered ascending, and its inclusive first
minute, deadline minute and deadline-day boundaries had no match standing exactly on them.

### Cases added against the survivors

IT-325 adds two suites, **14 cases**, both named in `packages/node/vitest.mutation.config.ts`:

| Suite                                                                 | Cases | What they pin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `control/__tests__/IT325-contract-port-survivors.test.ts`             |     8 | `contracts({ contractId })` filters and the unconstrained query returns all; `implementations` uses registry rows even when the catalog carries none, falls back to the catalog without a registry with and without a `token` filter; `usage()`/`warnings()` without a registry keep the catalog warnings; a usage row with `refusals > 0` and `lastReason: null` uses `E_DECISION_REFUSED` and the full refusal sentence; `decisions({ limit })` honours the limit and its cursor; an empty trace with a trace wired answers `nextCursor: null` |
| `maintenance/__tests__/IT325-cron-next-occurrence-boundaries.test.ts` |     6 | a schedule whose hours set lists `[5, 2]` returns 02:00, whose minutes set lists `[5, 2]` returns minute 2; a match at the first minute strictly after `afterMs` is returned; a match exactly at the deadline minute is returned; a day whose start equals the deadline minute is searched; a same-day match after the deadline reports `null`                                                                                                                                                                                                   |

### Acceptance

| Criterion                                       | Result                                                                                                                                                                                                            |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IT325-contract-port-survivors.test.ts`         | 8 passed                                                                                                                                                                                                          |
| `IT325-cron-next-occurrence-boundaries.test.ts` | 6 passed                                                                                                                                                                                                          |
| targeted mutation (`control/adapters.ts`)       | **93.70 % → 100.00 %** — 254 killed, 0 survived, 0 no coverage (first pass 99.21 %, the two survivors being the equivalent registry/catalog fallback, closed by a registry with no catalog)                       |
| targeted mutation (`maintenance/impl/cron.ts`)  | **92.42 % → 100.00 %** — 128 killed, 4 timeouts, 0 survived, 0 no coverage                                                                                                                                        |
| node mutation target                            | 32 files across twelve modules; aggregate **97.40 %** on the combined IT-324 + IT-325 tree — 7 120 killed, 39 timeouts, 181 survived, 10 no coverage (CI run `49440722644` on `626ac7f`); gate still breaks at 86 |
| node README                                     | 4 637 cases in 278 files, control 216, maintenance 407                                                                                                                                                            |

Both files join the node target's fully-detected set: neither carries a survivor or a
`NoCoverage` verdict. The four timeouts in `cron.ts` are detected aborts from the search loop,
counted as detections by the gate's rule and recorded here rather than hidden.

## IT-326 — the reach guard's hook half, its lifetimes and its manifest cache

The node mutation run on `c1098b5` (run `49448271712`) reported **48 survivors and one
`NoCoverage` mutant in `extension/reach-guard.ts`** — the largest single undetected block in the
target. The cause was structural before it was logical: IT-285 drives the ESM hook through a
`registerHooks` substitution and a dynamic import, so the static include derivation never saw
it; `vitest.mutation.config.ts` did not name IT-285, and the whole hook half — registration,
`hookingResolve`, `fileOfUrl` — ran with no suite in the mutation run at all. Naming IT-285 in
the include list closed that half, and the survivors that remained were then read one at a time.

Three of them were real gaps rather than equivalents: the host's self-admission when its own
package is a registered extension root (the check `insideOwnPackage` exists for), the registration
arithmetic when one root is held twice and a release closure is called a second time, and the
manifest verdict cache being observed by editing the manifest after it was read. One pair of
survivors was code the guard did not need: `hookActive` duplicated the invariant `roots.size > 0`,
and the `fileOfUrl` predicate repeated validation `fileURLToPath` already performs before throwing.
Both were removed rather than suppressed, and the mutants they carried disappeared with them
(162 mutants before the refactor, 143 after).

### Cases added against the survivors

IT-326 adds `packages/node/src/extension/__tests__/IT326-the-guard-branches-and-lifetimes.test.ts`
with **10 cases**, named in `packages/node/vitest.mutation.config.ts` together with IT-285. The
reach-guard suites (IT-279, IT-285, IT-326) also now place their temporary extension trees
outside the repository: the suite setup routes `tmpdir()` to `/dev/shm` when it has room, and on
a machine whose 64 MB `/dev/shm` falls back to `<package>/.tmp`, the guard's own-package rule
would admit every fixture before the case could ask its question. The helper checks the repo
root, not just the package, so a Stryker sandbox with the same fallback behaves the same way.

| Group                           | What the case pins                                                                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| the error names itself          | `CoreReachError.name` is `CoreReachError`, its `code` is `E_EXTENSION_REACH`, and its sentence carries both the request and target when they differ                                                                |
| the host under its own root     | a package file resolving another package file is admitted even when `PACKAGE_ROOT` is a registered extension root, on both the CommonJS resolver and the hook                                                      |
| URLs that are not files         | a remote-host `file:` caller URL is an unattributable caller (admitted), and a remote-host resolved URL is a non-file target (admitted)                                                                            |
| a manifest that is a directory  | `readFileSync` on `ext/package.json/` throws EISDIR and the walk continues to the parent manifest, so `extensionRootOf` names the parent                                                                           |
| hold arithmetic                 | a root held twice survives the first release and disarms on the second; a stale release closure does not decrement a later registration of the same root; `releaseReachGuard()` forgets every root directly        |
| the manifest cache              | resolving a directory once and then rewriting its manifest to the core package name does not change the answer the process already cached                                                                          |
| registration from inside a test | a fresh module imported after `vi.resetModules()` registers exactly one hook, reports it installed, captures a hook that refuses from the extension, and keeps the registration count at one on a second extension |

### Acceptance

| Criterion                                                   | Result                                                                                                                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IT326-the-guard-branches-and-lifetimes.test.ts`            | 10 passed                                                                                                                                                |
| IT-285 named in the mutation include                        | 10 cases run under per-test coverage; the hook half now detects mutants instead of reporting NoCoverage                                                  |
| targeted mutation (`--mutate .../extension/reach-guard.ts`) | **69.75 % → 96.50 %** — 136 killed, 2 timeouts, 5 survived, 0 no coverage (162 mutants before the refactor, 143 after; 2 timeouts counted as detections) |
| node README                                                 | 4 647 cases in 279 files, extension 415 cases, mutation row unchanged                                                                                    |
| local full suite                                            | 4 646 / 4 647 passed; the single failure is the known overlayfs AC91 inode assertion, unrelated to this change and green on the runner                   |

The five remaining survivors are documented equivalents: the three `catch {}` bodies whose
implicit `return undefined` is the same answer as the removed explicit return (`fileOfUrl`,
`readManifest`, `nameIn`); the optional chaining on a parsed manifest whose `TypeError` is caught
by the surrounding handler and becomes the same `null`; and `typeof name === 'string' ? name :
null` returning a non-string `name` that can never equal `CORE_PACKAGE` in the only comparison
that reads it. They are recorded rather than suppressed; no `// Stryker disable` exists in the
repository.

## IT-327 — the copy probe's non-coded refusals and the locator's walked bound

The same node mutation run on `c1098b5` (run `49448271712`) reported **13 survivors and two
`NoCoverage` mutants in `health/copy-evidence.ts`**. Three groups came out of reading them one at
a time. The unreadable answer's discriminant (`unreadable: true`) was never asserted by value; the
locator's root-walk branch had no case standing on it; and an error without a string `code` had no
case asking for the `Error: ...` reason — every resolver error the suite reached carried a code.
`readCopyDeclarations` was also never given evidence that already carries `manifestError`, so its
skip-and-name branch was reached only through the other (broken-manifest) path.

### Cases added against the survivors

IT-327 adds `packages/node/src/health/__tests__/IT327-copy-evidence-survivors.test.ts` with **7
cases**, named in `packages/node/vitest.mutation.config.ts`:

| Group                   | What the case pins                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the unreadable answer   | `answer.unreadable` is `true`; resolving a subpath of a broken package whose subpath directory does not exist walks to the filesystem root and returns `path: ''` without inventing one                                                     |
| non-coded thrown values | a package name whose conversion throws an `Error` without a code and one that throws `null` both return `unreadable: true` with `Error: ...` as the reason instead of escaping the refusal arm                                              |
| declarations skip       | evidence that already carries `manifestError` is reported in `unknown` and its on-disk manifest (which would declare `singleton` and state) is not read into `declarations`                                                                 |
| the locator walks up    | a broken copy several directories above the subject is named; at 32 levels the locator stops at the bound (`path: ''`), where a `<=` bound would name it; a same-named subdirectory without its own `package.json` is not called a manifest |

### Acceptance

| Criterion                                                  | Result                                                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `IT327-copy-evidence-survivors.test.ts`                    | 7 passed                                                                                                    |
| targeted mutation (`--mutate .../health/copy-evidence.ts`) | **91.89 % → 96.76 %** — 179 killed, 0 timeouts, 6 survived, 0 no coverage (185 mutants; 142 ignored static) |
| node README                                                | 4 654 cases in 280 files, health 184 cases, mutation row unchanged                                          |

The six remaining survivors are documented equivalents: the two loop guards (`nearestManifest`'s
root return and `locateCopy`'s root return) whose bound returns the same `null`/`''` at the same
call once the walk reaches a root; the optional chaining in `versionOf`, whose `null` manifest is
only possible in the race between resolution and the manifest read and still returns `''`; the
two key literals in `collectCopyEvidence`, which cannot collide across the `\u0000`-separated
fields for any path; and the `read.has(copy.path)` cache guard, whose re-read of a duplicate path
returns the same manifest in one synchronous pass. None is suppressed.

## IT-328 — every tenant's resources, statuses, attributes and metrics on the control plane

Multi-tenancy needs more than an authorization check: an operator has to be able to see what each
tenant holds. The control plane exposed a tenant filter on `/control/audit/events` and nothing
else about tenants, so the management plane could not answer "what is this tenant's status, what
attributes and metrics does it carry, and what resources does it own — and in what state?".

The iteration adds a tenant observability port to `ControlHostPorts` (`tenants?: TenancyPort`)
and four read endpoints derived from the contract table:

| Endpoint                                                      | Answers                                                                                                                   | Null / refusal                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `C-43 GET /control/tenants`                                   | `TenantSummary[]`: `tenantId`, `status`, free-form `attributes`, numeric `metrics`, `resourceCount`                       | an empty array is a node with no tenants                    |
| `C-44 GET /control/tenants/{tenantId}`                        | `TenantDetail`: tenant status, attributes, metrics and every `resourceId`, `type`, `status`, attributes, metrics it holds | `null` from the port is `404 E_NOT_FOUND` naming the tenant |
| `C-45 GET /control/tenants/{tenantId}/resources`              | every resource of one tenant; `?type=` and `?status=` narrow without rewriting rows                                       | `null` is `404`; an empty filter value is `400 E_PROTOCOL`  |
| `C-46 GET /control/tenants/{tenantId}/resources/{resourceId}` | one resource in full                                                                                                      | `null` is `404` naming both identifiers                     |

The model is engine-agnostic: `type`, `status`, `attributes` and `metrics` are host-defined, the
four callbacks are optional per member, and the control plane never renames, filters or drops a
field — nested attributes, arrays, `null`, zero, negative and fractional metrics all reach the
caller unchanged. `selectTenantResources` performs the `C-45` narrowing in the surface so two
deployments answer the same query identically, and `tenantSummaryOf` projects a detail onto a
summary so a host's count and detail cannot disagree. All four endpoints are `read` and
idempotent; missing callbacks refuse with `501 E_CAPABILITY_GAP` naming `tenants.list`,
`tenants.tenant`, `tenants.resources` or `tenants.resource`.

### Cases added

- `packages/node/src/control/__tests__/IT328-tenant-observability.test.ts` — **18 cases**: the
  two pure projections; `C-43` verbatim summaries from an async port; `C-44` full detail with
  every attribute and metric; `C-45` empty-tenant `[]`, all/type/status/combined filters, empty
  filter refusals and unknown-tenant `404`; `C-46` resource detail, `404` naming both
  identifiers and missing path parameters refused before the port; a capability-gap refusal per
  member; and a real mTLS listener exercising filtered resources, resource detail and a
  `404` problem document over a socket.
- `IT189-control-surface.test.ts` gained the tenant port in its full host so every route still
  answers through the listener; contract count assertions moved from 42 to 46 routes (41
  idempotent, 5 not; 29 `read`, 16 `admin`, 1 `audit`).
- `e2e/harness/control-node.mjs` wires a live tenant port over the face stats and the watcher's
  configuration tree; `node-control-state.test.ts` adds **AC-C95** (tenant/resource views with
  status, attributes, metrics and empty tenant list), **AC-C96** (type/status narrowing and
  `404` for absent tenants and resources) and **AC-C97** (the view moves when a face command and
  a configuration patch happen in the same process).

### Acceptance

| Criterion                              | Result                                                                                                                                                                                                                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IT328-tenant-observability.test.ts`   | 18 passed                                                                                                                                                                                                                                                        |
| `IT189-control-surface.test.ts`        | 42 passed through the listener; all 46 routes covered                                                                                                                                                                                                            |
| node full suite                        | **4 672 cases in 281 files**; control 234; the only local failure is the known overlayfs AC91 inode assertion, green on the runner                                                                                                                               |
| e2e `test:control-state`               | 12 passed, including AC-C95, AC-C96 and AC-C97 against a separate OS process                                                                                                                                                                                     |
| targeted mutation `control/tenancy.ts` | **100.00 %** — 20 killed, 0 survived, 0 no coverage; node target now 33 files in twelve modules                                                                                                                                                                  |
| coverage `control/tenancy.ts`          | 100 % lines / branches / functions / statements                                                                                                                                                                                                                  |
| external docs                          | `packages/node/docs/control/README.md` (46-route table, tenancy section, `tenancy` port row), `docs/architecture.md`, `docs/user-guide/operations.md` §3.8, `docs/glossary.md`                                                                                   |
| local preflight                        | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                                                                                  |
| CI run                                 | `49483079729` on `654ee35` — 55 of 55 jobs green; node mutation **98.27 %** (7 189 killed, 37 timeouts, 122 survived, 5 no coverage; `control/tenancy.ts` 100.00 %); control-plane 234 cases and 46 operations; coverage gate node 99.78 / 99.78 / 99.92 / 99.12 |

## IT-329 — the decision layer and the idempotency coordinator under mutation

The cluster mutation gate at run `49493910842` scored **94.54 %** across 21 files and left 61
survivors in four files of the decision layer and the idempotency coordinator: `DecisionCommand`
19, `DecisionRegister` 22, `DecisionReplica` 10 and `Idempotency` 10. The suite executed those
files but did not judge the boundaries a mutant moves: replay returns, index zero, canonical
text, shape envelopes, timer cleanup, watermark comparisons, frame truncation, and guard
ordering before the caller's write callback.

### Cases added

- `packages/cluster/src/__tests__/unit/IT329-decision-and-idempotency-survivors.test.ts` —
  **26 cases**: canonical text (`[]`, `[1,"two",true,null]`, nested key order); `decisionPayload`
  without a wrapper and for `'not json'`, `'null'`, `'[]'`, `'42'` and `'text'`; `decodeDecision`
  marker and every missing shape field; `DecisionRegister` timeout-error fields, replay `true`, a
  stronger command at the same index, index `0`, version and shape counted once across replays,
  `expectPresent: false` pairing, timer settle/abandon/`unref`, and snapshot pairs;
  `DecisionReplica` watermark advancement, no lowering for older entries, a short magic buffer
  and the truncation message; `Idempotency` malformed ids, `sweep()` keeping live entries,
  capacity-one eviction, and the coordinator refusing blank ids before `write` is called.
- The case file joined the narrow cluster mutation config so a run measures these boundaries
  against the same suite that names them.

### Source simplifications

- `DecisionCommand.ts`: `encodeDecision` writes `next` unconditionally (`JSON.stringify` drops
  `undefined`, which is the read shape); `decisionPayload` and `decodeDecision` drop the
  redundant `typeof parsed !== 'object'` check — `null` and arrays are the only non-envelope JSON
  shapes, and reading a property from a primitive yields `undefined`.
- `DecisionRegister.ts`: `absorb` uses `String(entry.data)` for text and `Buffer` alike; `expect`
  calls `timer.unref()` directly; `absorbProposed` returns one expression.
- `DecisionReplica.ts`: `Buffer.from(decisions)` and `Buffer.byteLength(...)` rely on their
  default UTF-8 encoding.
- `Idempotency.ts`: the impossible `oldest !== undefined` guard is gone — `maxEntries >= 1` and
  `entries.size >= maxEntries` guarantee a first key.

### Mutation results (targeted, per file)

| File                                      | Score        | Killed | Survived | No coverage |
| ----------------------------------------- | ------------ | ------ | -------- | ----------- |
| `consensus/decisions/DecisionCommand.ts`  | **100.00 %** | 107    | 0        | 0           |
| `consensus/decisions/DecisionRegister.ts` | **99.17 %**  | 120    | 1        | 0           |
| `consensus/decisions/DecisionReplica.ts`  | **96.67 %**  | 58     | 2        | 0           |
| `consensus/idempotency/Idempotency.ts`    | **100.00 %** | 117    | 0        | 0           |

The three remaining survivors are equivalent, not untested:

- `DecisionRegister.ts:129` (`inner !== null &&` → `true &&`): a null payload is handed to
  `absorb` as `data: null`; `String(null)` is `"null"`, which `decodeDecision` rejects as a
  marker, so both forms return `false` and change no state.
- `DecisionReplica.ts:112` and `:116` (`>` → `>=`): on an equal index the assignment writes the
  same value, so the reported watermark is observationally unchanged.

### Acceptance

| Criterion                                          | Result                                                                                                                                                                                                                                                |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IT329-decision-and-idempotency-survivors.test.ts` | 26 passed                                                                                                                                                                                                                                             |
| targeted mutation (four files)                     | **100.00 / 99.17 / 96.67 / 100.00 %** — 402 killed, 3 survived (all equivalent), 0 no coverage                                                                                                                                                        |
| cluster suite                                      | 3 466 cases in 265 files (CI runner; local overlayfs cannot meet the boundary wall-clock budget)                                                                                                                                                      |
| local preflight                                    | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                                                                       |
| external docs                                      | `packages/cluster/docs/decisions.md` (guarantee boundaries), `packages/cluster/docs/api-reference.md` (idempotency semantics), `packages/cluster/README.md` (3 466 / 265)                                                                             |
| CI run                                             | `49523524733` on `b99df08` — 55 of 55 jobs green; cluster mutation **96.50 %** (2 832 killed, 9 timeouts, 103 survived, 0 no coverage; the four closed files at 100.00 / 99.17 / 96.67 / 100.00); coverage gate cluster 99.37 / 98.41 / 99.67 / 99.37 |

## IT-330 — the cause clause, the bootstrap frame guard and the attempt count

The federation mutation gate at run `49493910842` scored **98.99 %** and left 21 survivors, 2
no-coverage mutants and 1 error across six files. Most were already argued in IT-262 and IT-265
(`SnapshotBootstrap` five, `AntiEntropy` three, `DCSplitBrainDetector` ten, `AntiEntropyProtocol`
error one). Four were new or still unclosed and three of them were code stating a rule twice:

| File                             | Mutant                                                             | What changed                                                                                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/SnapshotBootstrap.ts`      | `msg.type ?? ''` (`NoCoverage`)                                    | `isBootstrapFrame` is now a type predicate (`type is string`), so `handle` passes `msg.type` directly; the fallback was unreachable once the guard passed                          |
| `decisions/RoutedDecisionLog.ts` | `typeof cause === 'object'` → `true`                               | the clause is gone: property reads on primitives yield `undefined`, so `typeof message === 'string'` already decides; `cause !== null` remains because a null property read throws |
| `decisions/RoutedDecisionLog.ts` | `typeof message === 'string'` → `true`                             | two cases added: a cause object with `message: 42` and one with no `message` print `String(cause)` (`[object Object]`), not `undefined` or `42`                                    |
| `decisions/RemoteDecisionLog.ts` | `typeof record.attempts !== 'number'` → `false` (duplicate clause) | `Number.isInteger` rejects every non-number, so the `typeof` clause stated the same rule twice; the cast is now the narrowing the integer check proves at runtime                  |

### Cases added

- `RoutedDecisionLog.test.ts`: an object cause whose `message` is not a string, and one without a
  `message`, both fall back to `String(cause)`.

### Results

| File                             | Score        | Killed | Timeout | Survived | No coverage |
| -------------------------------- | ------------ | ------ | ------- | -------- | ----------- |
| `core/SnapshotBootstrap.ts`      | **98.25 %**  | 270    | 10      | 5        | 0           |
| `decisions/RoutedDecisionLog.ts` | **100.00 %** | 59     | 0       | 0        | 0           |
| `decisions/RemoteDecisionLog.ts` | **100.00 %** | 100    | 0       | 0        | 0           |

The five `SnapshotBootstrap` survivors are the equivalents argued entry by entry in IT-262
(`serial` delete conditional, the absent-path early return, the absent-peer write, the encoding
argument, and the array/scalar cursor parse). The federation target's other survivors and its
`AntiEntropyProtocol` error remain the equivalents argued in IT-265.

### Acceptance

| Criterion                       | Result                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| targeted mutation (three files) | **98.25 / 100.00 / 100.00 %** — 429 killed, 10 timeouts, 5 survived (IT-262 equivalents), 0 no coverage                                                                                                  |
| federation suite                | 2 290 cases in 174 files                                                                                                                                                                                 |
| local preflight                 | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                          |
| external docs                   | `packages/federation/docs/api-reference.md` (cause clause, attempts rule), `packages/federation/README.md` (2 290 / 174)                                                                                 |
| CI run                          | `49526224778` on `8db1a7f` — 55 of 55 jobs green; federation mutation **99.16 %** (2 210 killed, 26 timeouts, 18 survived, 1 no coverage, 1 error); coverage gate federation 99.54 / 99.54 / 100 / 98.75 |

## IT-331 — the transport's survivors, read one at a time

The cluster mutation report from run `49526224778` showed `RaftTcpTransport.ts` with 76
survivors and 3 timeouts across 657 mutants: the largest open pocket left in the target after
the decision and idempotency rounds. Reading them split the pocket in three: guards and
logging that only shaped a log line, bookkeeping that a partition or a stop must release and
no test asked about, and code stating a rule twice. Ten places stated something the compiler
or a neighbouring line already stated, so they were simplified out of existence; twenty-four
new cases ask the remaining contractual questions.

### Simplifications

| Line                  | What was removed                                         | Why it was equivalent                                                                                                                                                    |
| --------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| constructor           | default `algorithm: 'zstd'` and the `?? 'zstd'` fallback | the selector is a single opt-out: `compConfig.algorithm !== 'none'` treats an omitted field as compressing, the same as `'zstd'`; the fallback string was never observed |
| `awaitPeerConnection` | `if (!this.pool) return false;`                          | `_awaitConnection` opens with `if (!pool                                                                                                                                 |     | this._stopped) return false;`, so the outer check re-asked the same question |
| `stop`                | `if (this._healthCheckTimer) { clearInterval(...) }`     | `clearInterval(null)` is a no-op, and the field is cleared beside the call either way                                                                                    |
| `send`                | `if (targetId === fromId) continue;`                     | the peer map excludes the local node, so a self-addressed message groups and is skipped by the peer lookup one line below                                                |
| `_bufferFrame`        | `if (evicted)`                                           | at the cap the queue is non-empty by construction, so `shift()` always returns the frame being evicted                                                                   |
| `_writeBatch`         | `settled += 1` in the rejection handler                  | `failed` is set before the counter could matter, and `onWritten` never clears the budget once `failed` is true                                                           |
| `_compressAndWrite`   | `compressedPayload = payload` in the catch               | the assignment below the `await` is the only place the payload could have been replaced, so a throw left the original in place                                           |
| `_writeFrame`         | `if (!this.pool) { _drainPending; return; }`             | `_doSendFrame` opens with the same pool check and the same drain                                                                                                         |
| `waitForConnections`  | `if (peerList.length === 0) return;`                     | `Promise.allSettled([])` resolves in the same turn                                                                                                                       |

### Cases added

`IT331-raft-transport-survivors.test.ts` (24 cases): the compression level and threshold a
caller configures; Buffer PEM material; a bound address that is null or a pipe path; the
partition cut clearing pending frames, failure counters and the receive buffer and closing the
socket, with and without a pool; the wait budget's zero-timeout single attempt and its
100 ms/remaining-time sleep schedule; the health check returning against a vanished pool,
not dialling a live connection, and releasing its interval and scheduled-flush marks on stop;
heartbeat classification after the queue drains and `sendToPeer` buffering; the peer map
without self; `_flushPending` with nothing queued; one scheduled flush per peer; the failure
budget surviving a successful frame inside a failing batch; dial dedup and its release;
re-buffering on a failed write; `_initiateConnection` after stop; a regex-character CN prefix
and an empty CN list; a chunk joining its stored partial frame; a compressed frame refused
when compression is off; and the receive queue staying registered behind a waiting chunk.

### Results

| File                                      | Score       | Killed | Timeout | Survived | No coverage |
| ----------------------------------------- | ----------- | ------ | ------- | -------- | ----------- |
| `consensus/transport/RaftTcpTransport.ts` | **95.69 %** | 599    | 1       | 27       | 0           |

The three timeouts of the earlier report are gone: two `awaitPeerConnection` aborts are now
plain failures because the fake-timer case settles its wait with a bound, and the timed-out
`_scheduleFlush` call-removal abort was the known hit-limit abort already recorded in
`mutation/timeouts.json` (its line moved from 898 to 901 with the simplifications above, and is
recorded as `failed`: send-order AC 73.10 and the IT-331 dedup case both object).

### Survivors, read

| Line(s)    | Count | Survivor                                                                        | Verdict                                                                                                                                 |
| ---------- | ----: | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 242        |     3 | `if (known) logger.info(...)` conditional and template                          | log-only: decides and formats a pino line; the peer is forgotten by the surrounding deletes and `getStatus()` proves it                 |
| 281        |    10 | `if (dropped.length > 0 \|\| rearmed.length > 0)` condition, comparisons, block | log-only: only decides whether the info line below is written; the returned `{ dropped, rearmed }` and the state transitions are tested |
| 283        |     3 | partition log template                                                          | log-only text                                                                                                                           |
| 480        |     1 | `':'` separator in the health-check warning                                     | log-only; the prefix is asserted in `buffering.test.ts`                                                                                 |
| 497, 498   |     3 | `waitForConnections` catch block and warning                                    | log-only: the catch still swallows the rejection (returned as fulfilled promise) and the body is only `console.warn`                    |
| 788        |     1 | `_dropFrames` warning template                                                  | log-only; `frames-dropped` event and counters are the tested contract                                                                   |
| 862, 863   |     2 | flush-failure warning templates                                                 | log-only                                                                                                                                |
| 1024, 1030 |     2 | compression catch block and warning                                             | log-only: payload fallback is the initial value of the variable                                                                         |
| 1166       |     1 | `onIncoming` error template                                                     | log-only; the socket destroy is asserted                                                                                                |
| 1284       |     1 | `buffer.length / 4` → `* 4`                                                     | equivalent: extra `Array.from` slots hit `offset + 4 > buffer.length` and return; the frames and rest are identical                     |

### Acceptance

| Criterion                                 | Result                                                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| targeted mutation (`RaftTcpTransport.ts`) | **95.69 %** — 599 killed, 1 timeout (recorded in `mutation/timeouts.json`), 27 survived (26 log-only, 1 equivalent), 0 no coverage                                                         |
| cluster suite                             | 3 490 cases in 266 files                                                                                                                                                                   |
| local preflight                           | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                            |
| external docs                             | `packages/cluster/README.md` (3 490 / 266)                                                                                                                                                 |
| CI run                                    | `49567579954` on `e8bf0d2` — 55 of 55 jobs green; cluster mutation **98.73 %** (2 869 killed, 7 timeouts, 37 survived, 0 no coverage); coverage gate cluster 99.37 / 98.41 / 99.67 / 99.37 |

## IT-332 — the small cluster pockets, read together

After IT-331 the cluster target's open pockets outside `RaftTcpTransport.ts` were ten files with
27 survivors and four unread timeouts. Two lines stated a rule twice, one module-level regex
made two killable mutants unreachable to the runner, and the rest were contractual gaps in
small files: an adapter budget, the fault translator's refusal text, canonical control-plane
names, the percentage fallback, an out-of-order closed-timestamp sample, fencing-token
spellings, leader-id matching, health-probe options and three storage behaviours.

### Simplifications

| File                                      | What was removed                                                  | Why it was equivalent                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assemblers/chaos/RaftFaultTranslator.ts` | the de-duplicating spread into `allUnknown`                       | `translate()` rejects every target the member lists do not know before the unknown list is built, so each array already holds only unknown ids, in the same order                                                                                                                                                                                                                                           |
| `assemblers/control/FacesControlPort.ts`  | `options.timeoutMs === undefined ? undefined : options.timeoutMs` | both arms evaluate to the optional parameter itself; `drain` already accepts `undefined`                                                                                                                                                                                                                                                                                                                    |
| `consensus/fencing/FencingToken.ts`       | the module-level `UNSIGNED_DECIMAL` constant                      | the literal was only evaluated at module load, so both regex mutants were static: the runner attributed them to the twelve `RaftGroup.propose-fencing` cases, which never pass a malformed token, while the cases that object live in `FencingToken.test.ts` and IT-332. Reading the literal inside `parseFencingToken` makes the mutants ordinary, and those same cases kill both (145 killed, 0 survived) |

### Cases added

`IT332-cluster-residual-survivors.test.ts` (13 cases): the bare-adapter decision port's
configured applied budget expiring before the default; the fault translator naming every
unknown group id in order; the control port refusing non-canonical names (`"01"`, `"1e0"`)
without asking the manager; a non-number `batchSize` falling back to 20 % under `percentage`;
a newer index winning in `ClosedTimestampTracker.observe` with an older delivery time; the
fencing-token parser's inner reason and its refusal of leading zeros and trailing characters;
a string leader id not aliasing `node-2`; an absent resolution reporting `changed: false`;
health-probe timeout and timer pass-through; and three storage behaviours: `close()` running a
PASSIVE WAL checkpoint, `stats()` reporting the not-open error on closed storage even when the
term reader is stubbed, and consecutive `requestFsync()` calls sharing one unreffed timer.

### Results

| File                                          | Score        | Killed    | Timeout | Survived | No coverage |
| --------------------------------------------- | ------------ | --------- | ------- | -------- | ----------- |
| `consensus/decisions/RaftDecisionLog.ts`      | **100.00 %** | 61        | 3       | 0        | 0           |
| `assemblers/chaos/RaftFaultTranslator.ts`     | **100.00 %** | 259       | 0       | 0        | 0           |
| `assemblers/control/ClusterControlPort.ts`    | **99.60 %**  | 247       | 0       | 1        | 0           |
| `assemblers/control/FacesControlPort.ts`      | **100.00 %** | 50        | 0       | 0        | 0           |
| `assemblers/rollout/ClusterRolloutPlanner.ts` | **98.41 %**  | 124       | 0       | 2        | 0           |
| `core/ClosedTimestamp.ts`                     | **100.00 %** | 58        | 0       | 0        | 0           |
| `consensus/fencing/FencingToken.ts`           | **100.00 %** | 145       | 0       | 0        | 0           |
| `routing/LogicalPrimaryResolver.ts`           | **100.00 %** | 72        | 0       | 0        | 0           |
| `consensus/storage/SqliteStorage.ts`          | **99.22 %**  | 506       | 1       | 4        | 0           |
| `observability/ClusterHealth.ts`              | **100.00 %** | 6         | 0       | 0        | 0           |
| **total**                                     | **99.55 %**  | **1 528** | **4**   | **7**    | **0**       |

The three `RaftDecisionLog` timeouts are hit-limit aborts on the adapter's wait loop
(`BlockStatement → {}` drops the sleep and leaves `for (;;)`, `ConditionalExpression → false`
drops the deadline check); the `SqliteStorage` line 201 abort makes `runAtomically` throw on
every call. Each was replayed against its attributed cases with `resolve-timeouts.mjs`: none
reported anything before the 30 s cap, so all four are recorded `stuck` in
`mutation/timeouts.json`, and `--check --target cluster` answers every timeout from the file.

### Survivors, read

| File                       | Line | Mutant                                      | Verdict                                                                                                                                                                                                                                 |
| -------------------------- | ---- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ClusterControlPort.ts`    | 361  | `id < reported` → `id <= reported`          | equivalent: `localGroups()` yields each shard once, so the tie on `held === boundary` can never carry `id === reported`                                                                                                                 |
| `ClusterRolloutPlanner.ts` | 83   | `[]` → `["Stryker was here"]`               | equivalent: the stray string has no `role`, so `leaderOf` ignores it and the learner/follower filters of `order()` drop it                                                                                                              |
| `ClusterRolloutPlanner.ts` | 202  | `input.batchSize > 1` → `>= 1`              | equivalent: at `batchSize === 1`, `Math.floor(1)` equals the fallback `1`                                                                                                                                                               |
| `SqliteStorage.ts`         | 973  | `target > 0` → `true`, → `target >= 0`      | equivalent at `target === 0`, the untargeted default: a snapshot index never exceeds the last log index in reachable states, so `Math.min(snapshotIndex, lastIndex - 0)` is `snapshotIndex` and both arms truncate at the same boundary |
| `SqliteStorage.ts`         | 1053 | `if (!buf) return undefined` → `if (false)` | equivalent: `buf.toString()` runs inside the same `try`, so the `TypeError` from an absent row is caught and answered with `undefined`                                                                                                  |
| `SqliteStorage.ts`         | 1056 | `catch` body → `{}`                         | equivalent: falling off the end of the function returns `undefined`, the value the catch returned                                                                                                                                       |

### Acceptance

| Criterion                     | Result                                                                                                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| targeted mutation (ten files) | **99.55 %** — 1 528 killed, 4 timeouts (all recorded in `mutation/timeouts.json` as `stuck`), 7 survived (equivalents), 0 no coverage                                         |
| cluster suite                 | 3 503 cases in 267 files                                                                                                                                                      |
| local preflight               | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                               |
| external docs                 | `packages/cluster/README.md` (3 503 / 267)                                                                                                                                    |
| CI run                        | `49567579954` on `e8bf0d2` — 55 of 55 jobs green; cluster mutation **98.73 %** (2 869 killed, 7 timeouts, 37 survived, 0 no coverage); cluster suite 3 503 cases in 267 files |

## IT-333 — the node residuals and the proof table caught up

The node target's remaining survivors outside the files closed by IT-323 through IT-327 were
re-read against the equivalence tables in this document; most were already argued. Four pockets
had unargued survivors: the audit store's read guard, job set and sweep candidates; the key
manager's salt refusal fallback; the audit logger's unknown-severity arm; and the storage
backend's comparator. Nine new cases and two source simplifications close the unargued mutants in each touched file:
`FileAuditStore.ts` 24 → 18 non-detections, `KeyManager.ts` 16 → 8 and `AuditLogManager.ts` 14 →
9; `FileSystemStorageBackend.ts`'s two survivors are equivalent. The node timeout proofs were
refreshed against the current line numbers.

### Simplifications

| File                           | What was removed                                                                         | Why it was equivalent                                                                                                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `security/impl/KeyManager.ts`  | `resolved.salt?.length ?? 'none'` in the salt-refusal message                            | `resolved.salt` is assigned `config.salt ?? crypto.randomBytes(...)` and is validated as a `Buffer`, so the optional chain and the `'none'` fallback were unreachable; the length is now read directly, removing four mutants with the expression |
| `audit/impl/FileAuditStore.ts` | `(_, index) => index` identity callback in `Array.from({ length: CLAIM_ATTEMPTS }, ...)` | the loop binding was never read and the array's length alone drives the eight attempts; `Array.from({ length })` removes the callback and its mutant                                                                                              |

### Cases added

`IT333-file-audit-residuals.test.ts` (5 cases): `readView` with a throwing reader answers
`{ exists: true, text: null }`; `pruneOlderThan(timestamp)` keeps a closed segment whose mtime
equals the boundary; `close()` returns with `pendingCompressions` empty; and the explicit prune
and rotation sweeps only read paths that came from the directory listing (no injected candidate).
`IT333-security-residuals.test.ts` (3 cases): the salt refusal names the received length; the
derivation ceiling itself is accepted and the refusal above it names both constants; an event
with an unknown severity sorts ahead of `debug` at weight -1. `FileSystemStorageBackend.test.ts`
gains `FS.14b` pinning repeated keys in a mixed list; its comparator is equivalent under the
`===` guard, and the case records the contract rather than a new kill.

### Results

| File                                      | Score       | Killed | Timeout | Survived | No coverage |
| ----------------------------------------- | ----------- | ------ | ------- | -------- | ----------- |
| `audit/impl/FileAuditStore.ts`            | **97.72 %** | 770    | 1       | 18       | 0           |
| `security/impl/KeyManager.ts`             | **94.97 %** | 151    | 0       | 7        | 1           |
| `security/impl/AuditLogManager.ts`        | **97.26 %** | 319    | 0       | 9        | 0           |
| `backup/impl/FileSystemStorageBackend.ts` | **96.61 %** | 57     | 0       | 2        | 0           |

The node proof table now carries 41 entries: the 39 timeouts of the full report (37 `stuck`, two
`failed` — `cron.ts:228` fails on the date assertion and `MaintenanceWindowScheduler.ts:83`
exceeds the 15 s test timeout) plus two FileAuditStore targeted timeouts at line 938
(`pendingCommits` array declaration) and line 941 (`flushScheduled = true`), both replayed to
`stuck` before this iteration's commit. The proofs cover `cron.ts`,
`MaintenanceWindowScheduler.ts`, `ExperimentRunner.ts`, `ExtensionContext.ts`, `reach-guard.ts`,
`FileAuditStore.ts`, `trace.ts` and `adjudicator.ts`.

### Survivors, read

The remaining survivors are the documented families in the node equivalence table above plus
three entries this round added:

| File                          | Line | Mutant                                                          | Verdict                                                                                                                                                                     |
| ----------------------------- | ---- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FileAuditStore.ts`           | 1795 | `mtime === null` → `false` in `pruneOlderThan`                  | equivalent: the null branch fires only for a name that vanished between listing and stat; `pruneSegments` reads `null` as unreadable and keeps the path either way          |
| `AuditLogManager.ts`          | 236  | `if (!fs.existsSync(dir))` → `true`                             | equivalent: `mkdirSync(dir, { recursive: true })` on an existing directory is a no-op                                                                                       |
| `FileSystemStorageBackend.ts` | 65   | `a.key === b.key` → `false`; `a.key < b.key` → `a.key <= b.key` | equivalent: the equality arm returns 0 before the `<` operand runs, so `<=` never sees an equal pair; returning 1 for an equal pair changes no order in `FS.14` or `FS.14b` |

All other survivors are the previously argued `fill(0)`/zeroize family (`KeyManager` 7 + 1 no
coverage, `EnvelopeEncryptionProvider`, `AES256GCMEncryptionProvider`), the log/encoding/no-op
families in the node table (`AuditLogManager` 8, `FileAuditStore` 17, `RotationAuditor`,
`ExperimentRunner`, `JsonFileStore`, `MaintenanceWindowScheduler`, `KeyRotationManager`,
`StandardTenancy`, `reach-guard`, `copy-evidence`) and the documented `BackupManager` 17.

### Acceptance

| Criterion                      | Result                                                                                                                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| targeted mutation (four files) | **97.16 %** — 1 297 killed, 1 timeout (recorded `stuck`), 36 survived, 1 no coverage; FileAuditStore re-run alone **97.72 %**                                                                                               |
| node suite                     | 4 681 cases in 283 files                                                                                                                                                                                                    |
| node timeout proofs            | 41 entries; `resolve-timeouts --check --target node --no-probe` reports 0 unread                                                                                                                                            |
| local preflight                | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                                             |
| external docs                  | `packages/node/README.md` (4 681 / 283)                                                                                                                                                                                     |
| CI run                         | `49567579954` on `e8bf0d2` — 55 of 55 jobs green; node mutation **98.57 %** (7 209 killed, 35 timeouts, 103 survived, 2 no coverage); node suite 4 685 cases in 285 files; coverage gate node 99.79 / 99.15 / 99.92 / 99.79 |

## IT-334 — the host's refusal sentences and the pairing order

Two node files still carried killable survivors outside the documented families: `host.ts`
matched its two boot refusals by fragments and never read the error's `name`, and
`verifyPairedTrails` sorted ops by id in the source but no case recorded an encounter order
that differed from that order. Four new cases close both files to **100.00 %**; the three
remaining `RetentionPolicyEvaluator` survivors are equivalents argued below.

### Cases added

`IT334-host-refusal-texts.test.ts` (2 cases): both refusal sentences are asserted whole — the
error's `name` is `ExtensionHostError`, the code is unchanged, and the full detail names the
store or policy the operator should choose. `IT334-pairing-order.test.ts` (2 cases): paired
and unpaired ops are reported in op-id order when the first chain records them in reverse
order, so the report is independent of encounter order.

### Results

| File                       | Score        | Killed | Timeout | Survived | No coverage |
| -------------------------- | ------------ | ------ | ------- | -------- | ----------- |
| `extension/host.ts`        | **100.00 %** | 79     | 0       | 0        | 0           |
| `audit/impl/auditChain.ts` | **100.00 %** | 293    | 0       | 0        | 0           |

### Survivors, read

| File                          | Line | Mutant                                                                          | Verdict                                                                                                                                                                                                                                                                                |
| ----------------------------- | ---- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RetentionPolicyEvaluator.ts` | 139  | `const discovered: BackupMetadata[] = []` → `['Stryker was here']`              | equivalent: the stray string has no `snapshotId`, `children.get(undefined)` is absent because snapshots without an inventory parent become bases, so `flatMap` yields nothing and the next frontier is unchanged; `members` is filled before `discovered` is used as a frontier source |
| `RetentionPolicyEvaluator.ts` | 141  | `if (visited.has(current.snapshotId)) continue` → `false`                       | equivalent for any inventory with unique snapshot ids: each snapshot has one parent, so a child appears in exactly one base's children list and is reached once; self-parent snapshots are made bases, not children, and a cycle has no base to start from                             |
| `RetentionPolicyEvaluator.ts` | 224  | `this.snapshotIntervalMs === undefined ? {} : { snapshotIntervalMs }` → `false` | equivalent: spreading `{ snapshotIntervalMs: undefined }` is destructured to undefined by `deriveRetentionWindows`, whose own conditional omits the key from the returned windows                                                                                                      |

### Acceptance

| Criterion                     | Result                                                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| targeted mutation (two files) | **100.00 %** — 372 killed, 0 timeout, 0 survived, 0 no coverage                                                                                                           |
| IT-334 case files             | 4 passed                                                                                                                                                                  |
| node suite                    | 4 685 cases in 285 files                                                                                                                                                  |
| local preflight               | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                           |
| external docs                 | `packages/node/README.md` (4 685 / 285)                                                                                                                                   |
| CI run                        | `49567579954` on `e8bf0d2` — 55 of 55 jobs green; node mutation **98.57 %** (7 209 killed, 35 timeouts, 103 survived, 2 no coverage); node suite 4 685 cases in 285 files |

## IT-335 — the last importable harness program, measured from a spawned process

The harness ledger carried two `UNMEASURED` entries. `blackhole.mjs` freezes its own event
loop before any exit hook can run, so no dump can exist; `extension-fixtures.mjs` was the one
program suites _import_ rather than spawn, and its recorded reason said the debt would be paid
once a suite spawned it. IT-335 pays it: `fixture-exercise.mjs` is spawned as its own OS
process, imports the fixture module directly (Node runs the file as it is on disk, so V8's
byte offsets address the real text), and exercises every export on real `npm pack` /
`npm install` trees. The suites keep importing the module through Vitest; those transformed
occurrences are still refused as drift, and the untransformed occurrence merges into the same
row.

### Changes

| Area   | Change                                                                                                                                                       | Files                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Probe  | New spawned program exercises every export of the fixture module and prints its evidence as one JSON document; a missing root is a named refusal with exit 2 | `e2e/harness/fixture-exercise.mjs`                             |
| Tests  | Two cases: the missing-root refusal and the full exercise over real installs (two-copy split, pinned layout, declaration ranges, both `under` placements)    | `e2e/tests/fixture-exercise.test.ts`                           |
| Ledger | `extension-fixtures.mjs` entry deleted; `UNMEASURED` now holds only the frozen `blackhole.mjs`                                                               | `e2e/harness/coverage.ts`                                      |
| Wiring | New `test:extension-fixtures` script, root `e2e` sequence entry and an explicit `e2e-extension` CI step                                                      | `e2e/package.json`, `package.json`, `.github/workflows/ci.yml` |

### Results

| File                             | Lines    | Statements | Functions | Branches             |
| -------------------------------- | -------- | ---------- | --------- | -------------------- |
| `harness/extension-fixtures.mjs` | 99.28 %  | 99.33 %    | 100.00 %  | 96.77 %              |
| `harness/fixture-exercise.mjs`   | 100.00 % | 100.00 %   | 100.00 %  | 50.00 % (not judged) |

The only unexecuted lines are `installCopy`'s missing-`dist` refusal: a build present in every
suite that needs the copy is the precondition of building a fixture at all, and the throw is
the named failure when that precondition is absent.

### Acceptance

| Criterion                          | Result                                                                                                                                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fixture-exercise.test.ts`         | 2 passed                                                                                                                                                                                     |
| harness ledger                     | 36 programs, 35 measured, 0 below 95 %, 1 unmeasured (`blackhole.mjs`)                                                                                                                       |
| extension-fixtures judged coverage | lines 99.28 / statements 99.33 / functions 100.00                                                                                                                                            |
| local preflight                    | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                              |
| CI run                             | `49595199015` on `73d88ec` — 55 of 55 jobs green; harness ledger 36 programs, 35 measured, 0 below 95 %, 1 unmeasured (`blackhole.mjs`); e2e harness coverage 99.40 / 99.40 / 100.00 / 97.49 |

## IT-336 — the object-store backend judged by its mutants

`backup/impl/S3StorageBackend.ts` had full line and branch coverage and no place in the node
mutation target. The suite stubbed `send`, which meant the values the backend hands to the SDK, the
retry schedule, the exact multipart boundary, the empty-body refusal and the optional-peer edges
were executed without ever being judged by a mutant. IT-336 adds the file to the target (34 files
in twelve modules) and writes the cases against the survivors.

### Cases added

`IT336-s3-residuals.test.ts` (15 cases): captures the raw `S3Client` constructor argument so the
region, explicit credentials, both timeout defaults and overrides, `forcePathStyle` and the absence
of an `endpoint` key when none is configured are asserted before SDK normalisation; proves the peer
SDK is loaded once per process and shared across backends; hashes the uploaded bytes into
`ChecksumSHA256`; retries a non-`Error` rejection and a 500; fixes the backoff schedule at
`[500, 1000]` over three attempts; places a file of exactly `multipartThreshold` bytes on the
multipart path; refuses an exhausted empty response body with its named message; returns `[]` for a
listing without `Contents`; checks the health probe's bucket and key; pages usage with key prefix
and continuation token; sends no SSE-C parameters when only the customer key is configured; and
destroys both a connected and an unconnected backend.

### Results

| File                              | Score       | Killed | Timeout | Survived | No coverage |
| --------------------------------- | ----------- | ------ | ------- | -------- | ----------- |
| `backup/impl/S3StorageBackend.ts` | **99.45 %** | 177    | 4       | 1        | 0           |

### Timeout proofs

The node proof table now carries **45 entries** (42 `stuck`, 3 `failed`). This iteration added the
four targeted timeouts of the new file: line 145 `if (attempt >= MAX_RETRIES || !isRetryable(err))`
→ `false` (two `ConditionalExpression` mutants) and `||` → `&&` (`LogicalOperator`), all of which
turn `retry` into a loop that never settles — two replayed to `stuck`, one to `failed` when the
retry-exhaustion case hit its 15 s timeout — and line 147 `attempt - 1` (`ArithmeticOperator`),
replayed to `stuck` after the per-test hit limit.

### Survivors, read

| File                  | Line | Mutant                         | Verdict                                                                                                                                                                                                                                                                                                      |
| --------------------- | ---- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `S3StorageBackend.ts` | 199  | `if (!this.sdk)` → `if (true)` | equivalent: `loadSdk()` returns the process-wide cached promise, so assigning `this.sdk = await loadSdk()` on every `connection()` stores the same object the field already holds; an awaiting call runs to completion before the next continuation resumes, so the client guard still sees the first client |

### Acceptance

| Criterion                                 | Result                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| targeted mutation (`S3StorageBackend.ts`) | **99.45 %** — 177 killed, 4 timeout (proofs recorded), 1 survived (equivalent), 0 no coverage                                                                                                                                                               |
| IT-336 case file                          | 15 passed                                                                                                                                                                                                                                                   |
| node suite                                | 4 700 cases in 286 files                                                                                                                                                                                                                                    |
| node timeout proofs                       | 45 entries; `resolve-timeouts --check --target node --no-probe` reads all 4 timeouts of the targeted report and none is unread                                                                                                                              |
| local preflight                           | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                                                                             |
| external docs                             | `packages/node/README.md` (4 700 / 286)                                                                                                                                                                                                                     |
| CI run                                    | `49595199015` on `73d88ec` — 55 of 55 jobs green; node mutation **98.54 %** (7 928 killed, 38 timeouts, 116 survived, 2 no coverage); node suite 4 744 cases in 287 files; node coverage lines 99.80 / statements 99.80 / functions 100.00 / branches 99.24 |

## IT-337 — the authorization engine's decisions judged by mutants

`security/impl/RBACEngine.ts` joins the node mutation target (35 files in twelve modules). Its
existing suite exercised the happy paths, leaving 112 survivors and 6 no-coverage mutants across
role copies, cache lifetime, deny-override, constraint composition, ABAC restrictions, role ordering,
hierarchy cycles and IP arithmetic. IT-337 adds 44 cases; the file scores **97.83 %**, and every
remaining survivor is an argued equivalent.

### Cases added

`IT337-rbac-residuals.test.ts` (44 cases): role listing, re-registration/update cache invalidation,
immutable system roles, partial update preservation, missing-role removal without cache churn,
self-parent refusal; explicit deny prefixes and empty-action wildcard grants; exact, wildcard and
literal-glob scope matching; inherited granting-role names; per-resource/action `conditional` state
including wildcard constraints; precise constraint removal; MFA denial; missing context skipping
constraints; match-only applicable constraints; pass-through rate-limit/audit; IP range denial payload;
time-window boundaries (8/9/17/18), partial windows and day-of-week; exact/CIDR matching across five
prefix sizes, malformed CIDR ranges, overflow bit counts and over-long addresses; ABAC ownership,
department and working-hour rules with missing timestamps; ancestor walks and cyclic hierarchies;
unknown roles and missing parents; diamond DAG validation; deepest-chain statistics; direct-before-
inherited duplicate handling; priority/name ordering including five-role permutations; cache keys by
identity and sorted role set; cache reuse and per-identity/invalidation index consistency; oldest-key
eviction at 500 entries including partial owner eviction; and no-op index drops.

### Results

| File                          | Score       | Killed | Timeout | Survived | No coverage |
| ----------------------------- | ----------- | ------ | ------- | -------- | ----------- |
| `security/impl/RBACEngine.ts` | **97.83 %** | 539    | 2       | 12       | 0           |

### Survivors, read

The node proof table now carries **47 entries** (42 `stuck`, 5 `failed`). The two timeouts are
`getRoleAncestors`' cycle guards at line 247 (`if (visited.has(name))` → `false`) and line 248
(`visited.add(name)` → no-op): the cycle case in the suite overflows the stack immediately and
reports a failing test rather than hanging.

| Mutant                                                       | Why it is equivalent                                                                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 158:9 `if (identity.attributes)` → true                      | `_evaluateABAC` returns `allowed: true` when attributes are absent, and its answer is only consulted on a rejection; the final decision is unchanged    |
| 270:11 `ancestors.length > maxDepth` → `>=`                  | at equality both branches assign the same length; the maximum is unchanged                                                                              |
| 354:11 `if (firstKey)` → true                                | reached only when `resolutionCache.size >= 500`, so `keys().next().value` always exists                                                                 |
| 372:9 `if (owner === undefined) return` → false              | with no owner the lookup of `undefined` yields no key set and the next guard returns after `cacheKeyOwner` has been deleted either way; identical state |
| 422:14, 423:9, 423:14 switch labels for `rate_limit`/`audit` | both arms are empty pass-throughs; an unmatched type falls out of the switch to the same allow return                                                   |
| 548:11, 550:7 `visited` in `_hasCycle`                       | cycle detection is the `stack` set; `visited` only memoizes acyclic paths, so removing or bypassing it changes work, not verdict                        |
| 605:9 `range === '0.0.0.0/0'` → false                        | falls through to CIDR parsing where `bits === 0` returns true                                                                                           |
| 622:9 `if (bits === 0) return true` → false                  | `~(2 ** 32 - 1)` is `0` in 32-bit arithmetic, so both sides mask to zero and compare equal                                                              |
| 631:31 `parts.some(isNaN)` → `every(isNaN)`                  | a mixed invalid address computes `NaN`, whose bitwise mask is 0, identical to the 0 the guard returns; an all-non-numeric address takes both            |

### Acceptance

| Criterion                           | Result                                                                                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| targeted mutation (`RBACEngine.ts`) | **97.83 %** — 539 killed, 2 timeout (proofs recorded), 12 survived (equivalents), 0 no coverage                                                                                                                                                             |
| IT-337 case file                    | 44 passed                                                                                                                                                                                                                                                   |
| node suite                          | 4 744 cases in 287 files                                                                                                                                                                                                                                    |
| node timeout proofs                 | 47 entries; both timeouts of the targeted report read, none unread                                                                                                                                                                                          |
| local preflight                     | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                                                                             |
| external docs                       | `packages/node/README.md` (4 744 / 287, 35 mutated files)                                                                                                                                                                                                   |
| CI run                              | `49595199015` on `73d88ec` — 55 of 55 jobs green; node mutation **98.54 %** (7 928 killed, 38 timeouts, 116 survived, 2 no coverage); node suite 4 744 cases in 287 files; node coverage lines 99.80 / statements 99.80 / functions 100.00 / branches 99.24 |

## IT-338 — the directory artefact judged by its mutants, and two path bugs fixed

`backup/impl/backupArtifact.ts` joins the node mutation target (36 files in twelve modules). The
file is the boundary between a backup and a directory: it decides ordering, path spelling,
manifest ceilings, handle release, and which of several overlapping restores owns a destination.
Its suite proved the round-trip and the named refusals, but the mutation run found 20 survivors
and one no-coverage across exactly those decisions. IT-338 adds 9 cases, fixes two real path
bugs the survivors exposed, and reaches **100.00 %** with all four timeouts proven.

### Bugs found and fixed

- `relative(root, full).split('\\').join('/')` was meant to normalise Windows separators on a
  POSIX host, but a POSIX file name may contain a literal backslash: the split rewrote
  `back\slash.txt` into `back/slash.txt`, so a restore wrote a different tree than it captured.
  It now splits on the imported platform `sep`; the case pins the literal name round-trip.
- `oneAtATime`'s queue map could retain an entry after every extraction settled unless the
  cleanup ran. The depth is now observable through an internal `restoreQueueDepth()` (not
  re-exported from the package index) and every success and refusal asserts the map returns to 0.

### Cases added

`IT338-artifact-residuals.test.ts` (9 cases): reversed `readdir` entries sorted into a stable
manifest; a literal backslash file name round-trip; every opened handle closed in both
directions; an empty first line refused as bad magic rather than truncated; a manifest line
refused at the exact size boundary; a mismatching magic truncated to sixteen characters in the
error; a destination created through missing parents; nested manifest directories created when
the manifest omits their parents; and a third restore queued behind a paused second while the
queue depth and final snapshot remain correct.

### Results

| File                            | Score        | Killed | Timeout | Survived | No coverage |
| ------------------------------- | ------------ | ------ | ------- | -------- | ----------- |
| `backup/impl/backupArtifact.ts` | **100.00 %** | 175    | 4       | 0        | 0           |

### Timeouts, read

The node proof table now carries **51 entries** (44 `stuck`, 7 `failed`). The four replayed
edits are the infinite-loop arms `readLine`'s body (line 233), the restore read loop body
(line 351), and the read-eof guard's condition and throw (line 355). Two were classified
`failed` because the test budget expired on a test that never returned, and two reported nothing
before the runner cap.

### Acceptance

| Criterion                               | Result                                                                                                                                                                                                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| targeted mutation (`backupArtifact.ts`) | **100.00 %** — 175 killed, 4 timeout (proofs recorded), 0 survived, 0 no coverage                                                                                                                                                                           |
| IT-338 case file                        | 9 passed                                                                                                                                                                                                                                                    |
| node suite                              | 4 753 cases in 288 files                                                                                                                                                                                                                                    |
| node timeout proofs                     | 51 entries; all 4 timeouts of the targeted report read, none unread                                                                                                                                                                                         |
| local preflight                         | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                                                                             |
| external docs                           | `packages/node/README.md` (4 753 / 288, 36 mutated files)                                                                                                                                                                                                   |
| CI run                                  | `49615182418` on `402579e` — 55 of 55 jobs green; node mutation **98.56 %** (8 100 killed, 44 timeouts, 117 survived, 2 no coverage); node suite 4 753 cases in 288 files; node coverage lines 99.80 / statements 99.80 / functions 100.00 / branches 99.26 |

## IT-339 — the federation conformance suite published

Federation's capture, outbox and transport contracts were documented in
`docs/user-guide/engine-adapters.md` and exercised only by this repository's own suites, with
the gap tracked in `docs/README.md` and the roadmap. IT-339 publishes their executable form:
`runFederationConformance` from `@agentix-e/db-federation/testing`, framework-neutral and
section-optional exactly like `runEngineConformance`.

### What it checks

| Section                      | Cases                                                                                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **capture (`ICDCEngine`)**   | 2 — watched-table set through duplicate/unknown watch and start/stop; three changes delivered through `onChange` in commit order with `lsn`, `txId`, timestamp shape and values; unsubscribe stops further callbacks                             |
| **outbox (`IOutboxStore`)**  | 6 — assigned id and zeroed attempt state; oldest-first fetch with count and limit; idempotent `markDelivered` and stats; optional `addBatch`; `markFailed`/dead-letter consistency and housekeeping shape; per-target lag; retention containment |
| **transport (`ITransport`)** | 2 — connected peers, targeted send and absent-peer false, inbound fields, counters and optional epoch; broadcast fan-out, unsubscribe and counter growth                                                                                         |

The suite is covered by `federation-conformance.test.ts` (13 cases): the reference adapters
(`CDCEngine`, `OutboxStore`, `InProcessTransport`) pass all ten conformance cases; a silent
capture adapter is proven to fail with the timeout sentence; and a zero-retry-window store
without `addBatch` exercises the dead-letter and optional-batch shapes. The suite file measures
**100 %** on lines, statements, functions and branches in the federation coverage run.

### Changes

| Area        | Change                                                                                                                                             | Files                                                                                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Testing API | `runFederationConformance` plus option/result types exported from `./testing`                                                                      | `packages/federation/src/testing/federation-conformance.ts`, `packages/federation/src/testing/index.ts`                                                                                                      |
| Tests       | reference adapters, silent-adapter refusal, optional-shape self-checks (13 cases)                                                                  | `packages/federation/src/testing/federation-conformance.test.ts`                                                                                                                                             |
| Docs        | test harness page, adapter checklist and federation guide; public API reference names the new symbols; package README table and 2 303 / 175 counts | `packages/federation/docs/testing.md`, `packages/federation/docs/api-reference.md`, `docs/README.md`, `docs/user-guide/engine-adapters.md`, `docs/user-guide/federation.md`, `packages/federation/README.md` |

### Acceptance

| Criterion                                                                   | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| federation suite                                                            | 2 303 cases in 175 files (13 new)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| conformance suite coverage                                                  | 100 % lines / 100 % statements / 100 % functions / 100 % branches                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| reference adapters                                                          | 10 conformance cases pass; silent adapter fails as expected                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `check:docs-api`, `check:english`, `check:gates`, federation lint/typecheck | pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| local preflight                                                             | 18 / 18 steps on the clean commit (see ROADMAP)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| CI run                                                                      | `49623148082` on `ca03c67` — 55 of 55 jobs green; federation mutation **99.16 %** (2 211 killed, 25 timeouts, 18 survived, 1 no coverage, 1 runtime error); federation suite 2 303 cases in 175 files; federation coverage lines 99.56 / statements 99.56 / functions 100.00 / branches 98.77; node mutation 98.56 % (8 099 killed, 45 timeouts, 117 survived, 2 no coverage); node suite 4 753 cases in 288 files; node coverage lines 99.80 / statements 99.80 / functions 100.00 / branches 99.26 |

## IT-340 — the acceptance surface wired end to end

Every acceptance suite now has a `test:*` script, every one of those scripts has a
CI step and the root `pnpm e2e` chain, and a new gate fails the build when that
wiring drifts. The audit found seven test files named by no script at all —
`federation-epoch`, `reply-void-unreachable-owner`, `oidc-jwks`, `postgres-rls`,
`differential-corpora`, `ycsb-report` and `IT183-ycsb-failure-ledger` — and fourteen
`test:*` scripts missing from the root `e2e` chain. All twenty-one are wired now.

### What the gate enforces

| Rule                                                         | Failure                                       |
| ------------------------------------------------------------ | --------------------------------------------- |
| every `e2e/tests/**/*.test.ts` is named by a `test:*` script | `named by no test:* script`                   |
| every path a script names exists                             | `names '...', which does not exist`           |
| every `test:*` script names at least one suite               | `names no test file`                          |
| every `test:*` script runs from the root `e2e` chain         | `root package.json 'e2e' script does not run` |

`check-e2e-inventory` joins `check:gates`, `preflight` (19 steps) and the CI quality
job. `check-gates` rule 11 continues to prove that a workflow names each `test:*`
script, so the two together close both halves: file → script → workflow.

### Changes

| Area       | Change                                                                                                                                                                                          | Files                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Gate       | `check-e2e-inventory` with four structural rules and 12 cases                                                                                                                                   | `scripts/check-e2e-inventory.mjs`, `scripts/check-e2e-inventory.test.mjs` |
| E2E wiring | seven new scripts: `test:federation-epoch`, `test:reply-void`, `test:host-oidc`, `test:host-rls`, `test:host-differential`, `test:ycsb-report`, `test:ycsb-ledger`                              | `e2e/package.json`                                                        |
| Root chain | `pnpm e2e` runs all 63 `test:*` scripts; `verify` and `preflight` include the inventory gate                                                                                                    | `package.json`, `scripts/preflight.mjs`                                   |
| CI         | dedicated steps for the rolled-back-datacenter epoch suite, the reply relay, the three host-infrastructure suites and the YCSB ledger/label helpers; the inventory gate runs in the quality job | `.github/workflows/ci.yml`                                                |
| Docs       | this section; reproduction command list                                                                                                                                                         | `docs/maturity.md`                                                        |

### Acceptance

| Criterion                                     | Result                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `check-e2e-inventory`                         | pass — 66 test files, 63 `test:*` scripts, 63 in the root `e2e` chain                                                                      |
| new script self-tests                         | 12 passed                                                                                                                                  |
| `check:e2e-inventory` coverage                | lines 96.77 / branches 97.30 / functions 100.00                                                                                            |
| `check:gates`, `check:hooks`, `check:english` | pass                                                                                                                                       |
| local preflight                               | 19 / 19 steps on the clean commit (see ROADMAP)                                                                                            |
| CI run                                        | 55 / 55 jobs green — run [49833679034](https://github.com/AgentiX-E/db-stack/actions/runs/49833679034) on `6497836` (`508260c` local tree) |

## IT-341 — replicated content-addressed artifacts

`ArtifactStore` kept its manifest table in a process-local `Map` and read bytes from a
host-owned port: a manifest did not survive a leader change, a restart, or a second node.
`ClusterArtifactStore` closes that gap by committing the manifest and the bytes together as
an ordinary Raft log entry, so every replica computes the same `stored` answer from the same
position and a node that never held the artifact answers for its digest after a failover.

### What is replicated

| Piece     | Contract                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wire form | `ARTIFACT_ENTRY_TYPE = 'cluster-artifact'`; envelope `{ id, op: 'put', digest, sizeBytes, content }` with canonical base64 and strict shape checks (`decodeArtifact` answers `marker` / `version` / `shape`) |
| Identity  | `computeDigest` — the same SHA-256 the node-side `ArtifactStore` uses; no second content addressing                                                                                                          |
| Register  | `ArtifactRegister`: deterministic `absorb`, `store` once per digest, defensive copies, `verify`, sorted `list`, snapshot `encode`/`decode` that re-verifies every entry                                      |
| Client    | `ClusterArtifactStore`: leader-only `put` resolved from this replica's apply, barrier-aware `get`, `verify`, `list`, `state`                                                                                 |
| Snapshot  | `ArtifactReplica` decorator frames the register in front of the inner snapshot (`frameArtifacts` / `unframeArtifacts`, magic `DBAR`); an unframed snapshot passes through                                    |
| Ports     | `ArtifactReplicationPort` (`proposeAt`, `waitForApplied`, `isLeader`, `leaderId`, optional `readBarrier`) with `raftGroupArtifactPort` and `raftAdapterArtifactPort`                                         |

### Failure semantics

| Event                                               | Answer                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------- |
| duplicate `put` of identical bytes                  | `stored: false` with the same manifest, on every replica                          |
| `put` on a follower                                 | `ArtifactNotOrderedByMemberError`, `code: 'E_NOT_ORDERED'`, `leaderId` in a field |
| committed entry whose bytes do not match its digest | `E_DIGEST_MISMATCH` (`ArtifactDigestMismatchError`); state unchanged              |
| committed entry whose size does not match its bytes | `E_ARTIFACT_MALFORMED` (`ArtifactMalformedError`); state unchanged                |
| no answer within the apply deadline                 | `ArtifactTimeoutError`, `code: 'E_ARTIFACT_TIMEOUT'`; waiter removed              |
| leader killed                                       | every survivor that applied the entry reads the bytes and verifies them           |
| whole cluster restart                               | the registry is rebuilt from the durable Raft log; `get`/`verify` answer again    |
| artifact entry on apply                             | consumed by the register and never reaches the engine                             |

### Changes

| Area               | Change                                                                                                                             | Files                                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Wire and register  | `ArtifactCommand`, `ArtifactRegister`, snapshot-verified encode/decode                                                             | `packages/cluster/src/tiering/ArtifactCommand.ts`, `ArtifactRegister.ts`                                                      |
| Replica and client | `ArtifactReplica` decorator, `ClusterArtifactStore`, ports and refusals                                                            | `packages/cluster/src/tiering/ArtifactReplica.ts`, `ClusterArtifactStore.ts`                                                  |
| Public surface     | tiering exports from the package root; `VerificationResult` renamed `ArtifactVerificationResult` to avoid the snapshot type's name | `packages/cluster/src/index.ts`, `ArtifactStore.ts`                                                                           |
| Tests              | 46 unit cases (100 % lines / branches / functions on the four new files); 7 real-process e2e cases                                 | `packages/cluster/src/__tests__/unit/IT341-*.test.ts`, `e2e/tests/artifact-replication.test.ts`                               |
| E2E wiring         | harness commands `artifact:put                                                                                                     | get                                                                                                                           | verify | list | state`, apply-path consumption, snapshot framing, `test:artifact-store` in the root chain and CI | `e2e/harness/raft-node.mjs`, `e2e/harness/support.ts`, `e2e/package.json`, `package.json`, `.github/workflows/ci.yml` |
| Docs and gates     | cluster docs page; mutation target includes the four new files; test counts refreshed                                              | `packages/cluster/docs/artifacts.md`, `packages/cluster/docs/README.md`, `packages/cluster/README.md`, `mutation/targets.mjs` |

### Acceptance

| Criterion                                                                                                           | Result                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| new unit suites                                                                                                     | 46 passed (28 wire/register/replica + 18 store/ports)                                                                                                                                                                                                         |
| new-file coverage                                                                                                   | lines 100 / branches 100 / functions 100                                                                                                                                                                                                                      |
| e2e ART1..ART7 (real 3-node Raft over mTLS, leader kill, whole-cluster restart)                                     | 7 passed locally (3.6 s)                                                                                                                                                                                                                                      |
| cluster suite                                                                                                       | 3 549 tests in 269 files (one pre-existing `/nonexistent` environment case differs in the sandbox; CI is the verdict)                                                                                                                                         |
| mutation targets                                                                                                    | the four new files are added to the cluster target; thresholds unchanged (92 / 88 / 86); cluster mutation score 97.64 (new files: `ArtifactCommand` 92.71, `ArtifactRegister` 90.91, `ArtifactReplica` 90.00, `ClusterArtifactStore` 88.30)                   |
| `check:gates`, `check:e2e-inventory`, `check:docs-api`, `check:public-types`, `check:doc-examples`, `check:english` | pass                                                                                                                                                                                                                                                          |
| local preflight                                                                                                     | 19 / 19 steps on clean commit `e65af9e` (and on `ca40ebf`, the mutation config fix)                                                                                                                                                                           |
| CI run                                                                                                              | 55 / 55 jobs green — run [49854148315](https://github.com/AgentiX-E/db-stack/actions/runs/49854148315) on `e7097e4`; cluster mutation requires the artifact suites in `vitest.mutation.config.ts`, which the first run caught as four files at 0 % NoCoverage |

## IT-342 — replicated audit trail over Raft

The node-side audit chain verified one writer's local file; nothing in the cluster layer
carried an `AuditEntry` over Raft. `ClusterAuditTrail` closes that gap without touching
the entry's bytes or its 13-element pre-image: LSN, epoch, idempotency key and causal
parent live in the envelope around the entry, the register seals `entry.chain` with the
same `sealEntry` the node stores use, and an exported trail verifies byte for byte with
`verifyTrail`.

### What is replicated

| Piece     | Contract                                                                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wire form | `AUDIT_MARKER = '__dbAudit'`, `AUDIT_VERSION = 1`, `AUDIT_ENTRY_TYPE = 'cluster-audit'`; envelope `{ id, op: 'append', writer, idempotencyKey, causalParentHash, epoch, entry }` with strict draft/shape validation (`decodeAudit` answers `marker` / `version` / `shape`) |
| Register  | `AuditRegister`: deterministic apply assigning `lsn`, sealing the writer chain (`seq`/`prev`/`hash`), idempotency table, epoch watermark, committed-hash set for causal parents, defensive copies, sorted heads, snapshot `encode`/`decode` re-verifying every link        |
| Verifier  | `verifyAuditEnvelopes(envelopes, options)`: `verifyTrail` over LSN-ordered entries plus LSN continuity, key uniqueness, epoch monotonicity, causal-parent existence, anchor floor and external anchor records                                                              |
| Replica   | `AuditReplica`: consumes audit entries before the engine, reports the higher watermark, frames the register with `DBAU` (`frameAudits` / `unframeAudits`)                                                                                                                  |
| Client    | `ClusterAuditTrail` / `IAuditCarrier`: leader-only `append` resolved from this replica's apply, barrier-aware reads (`entry`, `range`, `entries`, `head`, `heads`, `verify`), ports over `RaftGroup` and `RaftAdapter`                                                     |

### Failure semantics

| Event                                       | Answer                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| duplicate key, identical draft              | original envelope, `duplicate: true`, no second entry                         |
| duplicate key, different draft              | `E_AUDIT_KEY_CONFLICT` (`AuditKeyConflictError`), state unchanged             |
| command epoch below watermark               | `E_AUDIT_EPOCH_STALE` (`AuditEpochStaleError`), state unchanged               |
| causal parent not an earlier committed hash | `E_AUDIT_CAUSAL_MISSING` (`AuditCausalParentError`)                           |
| `append` on a follower                      | `E_AUDIT_NOT_ORDERED` (`AuditNotOrderedByMemberError`), `leaderId` in a field |
| no answer within deadline                   | `E_AUDIT_TIMEOUT` (`AuditTimeoutError`), waiter removed                       |
| audit entry on apply                        | consumed by the register, never reaches the engine                            |
| leader killed / whole-cluster restart       | all entries readable, heads equal, idempotency answers rebuilt from the log   |

### Changes

| Area               | Change                                                                                                          | Files                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wire and register  | `AuditCommand`, `AuditRegister`, `verifyAuditEnvelopes`                                                         | `packages/cluster/src/audit/AuditCommand.ts`, `AuditRegister.ts`                                                                                                                |
| Replica and client | `AuditReplica`, `ClusterAuditTrail`, `IAuditCarrier`, refusals, Raft ports                                      | `packages/cluster/src/audit/AuditReplica.ts`, `ClusterAuditTrail.ts`                                                                                                            |
| Public surface     | audit layer exported from the package root; node audit chain reused for byte-identical sealing                  | `packages/cluster/src/index.ts`, `packages/cluster/tsconfig.json`, `packages/cluster/vitest.config.ts`                                                                          |
| Tests              | 37 unit cases at 100 % lines / branches / functions on the four new files; 9 real-process e2e cases             | `packages/cluster/src/__tests__/unit/IT342-*.test.ts`, `e2e/tests/audit-carrier.test.ts`                                                                                        |
| E2E wiring         | harness audit commands, apply-path consumption, snapshot framing, `test:audit-carrier` in the root chain and CI | `e2e/harness/raft-node.mjs`, `e2e/harness/support.ts`, `e2e/package.json`, `package.json`, `.github/workflows/ci.yml`                                                           |
| Docs and gates     | cluster audit trail page; mutation target includes the four new files and both suites; test counts refreshed    | `packages/cluster/docs/audit-carrier.md`, `packages/cluster/docs/README.md`, `packages/cluster/README.md`, `mutation/targets.mjs`, `packages/cluster/vitest.mutation.config.ts` |

### Acceptance

| Criterion                                                                                                                                                                                         | Result                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| new unit suites                                                                                                                                                                                   | 37 passed (25 register/wire/replica/verifier + 12 client/ports)                                                                                                                                                           |
| new-file coverage                                                                                                                                                                                 | lines 100 / branches 100 / functions 100                                                                                                                                                                                  |
| e2e AUD1..AUD9 (real 3-node Raft over mTLS: three writers, retry, anchors, conflict, stale epoch, missing parent, follower refusal, leader kill with `verifyTrail` export, whole-cluster restart) | 9 passed locally (6.0 s)                                                                                                                                                                                                  |
| cluster suite                                                                                                                                                                                     | 3 586 tests in 271 files (one pre-existing `/nonexistent` environment case differs in the sandbox; CI is the verdict)                                                                                                     |
| mutation targets                                                                                                                                                                                  | the four new files and both suites are added; thresholds unchanged (92 / 88 / 86); cluster mutation score 95.76 (new files: `AuditCommand` 94.67, `AuditRegister` 85.74, `AuditReplica` 83.33, `ClusterAuditTrail` 93.18) |
| `check:gates`, `check:e2e-inventory` (68 / 65 / 65), `check:docs-api`, `check:public-types`, `check:doc-examples`, `check:english`                                                                | pass                                                                                                                                                                                                                      |
| local preflight                                                                                                                                                                                   | 19 / 19 steps on clean commit `b055eff`                                                                                                                                                                                   |
| CI run                                                                                                                                                                                            | 55 / 55 jobs green — run [49934047908](https://github.com/AgentiX-E/db-stack/actions/runs/49934047908) on `1330a60` (`b055eff` local tree)                                                                                |

## IT-343 — federation carriage of audit envelopes and artifacts

The audit trail and artifact store lived inside one cluster's Raft group; another
datacenter could not receive either. The federation outbox now carries committed audit
envelopes and content-addressed artifacts as self-describing records stamped with the
home and epoch that produced them, a receiving mirror fences them and keeps each home's
audit sequence contiguous, and promoting a new home retires the old one by name without
forking either mirror.

### What crosses the datacenter

| Piece  | Contract                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record | `CARRIAGE_MARKER = '__dbCarriage'`, `CARRIAGE_VERSION = 1`, `CARRIAGE_ENTRY_TYPE = 'cluster-carriage'`; `{ kind: 'audit', home, epoch, envelope }` or `{ kind: 'artifact', home, epoch, artifact: { digest, sizeBytes, content } }`; strict codec (`marker` / `version` / `shape` refusals) and canonical base64 only                                      |
| Fence  | `CarriageFence`: `admits` refuses another home (`E_CARRIAGE_NOT_HOME`), a stale epoch (`E_CARRIAGE_EPOCH_STALE`) and an unleased epoch (`E_CARRIAGE_EPOCH_UNLEASED`); `promote` refuses an empty home or non-increasing epoch (`E_CARRIAGE_PROMOTION`)                                                                                                     |
| Mirror | `CarriageInbox`: per-home contiguous audit LSNs (`E_CARRIAGE_AUDIT_ORDER`), conflicting replay of a committed LSN (`E_CARRIAGE_CONFLICT`), artifact size/digest mismatch (`E_CARRIAGE_ARTIFACT_MISMATCH`), identical replays counted as duplicates without a second sink call, optional `CarriageSink` apply hooks, `verify()` per-home continuity summary |
| Relay  | `CarriageRelay`: one outbox entry per target, ordered pump over `ITransport`, acknowledgement wait with unref'd deadline, parked backed-off entries, named transport refusal (`E_CARRIAGE_DELIVERY_REFUSED`) and timeout (`E_CARRIAGE_ACK_TIMEOUT`), peer refusal carried verbatim in the verdict                                                          |

### Failure semantics

| Event                                       | Answer                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| record from another home                    | `E_CARRIAGE_NOT_HOME` (`CarriageNotHomeError`), mirror unchanged, counted refused |
| record epoch below current                  | `E_CARRIAGE_EPOCH_STALE` (`CarriageEpochStaleError`)                              |
| record epoch above current                  | `E_CARRIAGE_EPOCH_UNLEASED` (`CarriageEpochUnleasedError`)                        |
| promotion without a strictly higher epoch   | `E_CARRIAGE_PROMOTION` (`CarriagePromotionError`)                                 |
| audit LSN skipping or rewinding its home    | `E_CARRIAGE_AUDIT_ORDER` (`CarriageAuditOrderError`)                              |
| same home/LSN with different envelope       | `E_CARRIAGE_CONFLICT` (`CarriageConflictError`)                                   |
| artifact bytes disagree with size or digest | `E_CARRIAGE_ARTIFACT_MISMATCH` (`CarriageArtifactMismatchError`)                  |
| malformed record on the wire                | `E_CARRIAGE_WIRE` (`CarriageWireError`) with `reason`                             |
| transport returns `false` or throws         | `E_CARRIAGE_DELIVERY_REFUSED`, outbox entry charged with the reason               |
| no acknowledgement before the deadline      | `E_CARRIAGE_ACK_TIMEOUT`                                                          |

### Changes

| Area             | Change                                                                                                                       | Files                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Wire and fence   | `CarriedRecord` strict codec, `CarriageFence` with named refusals and promotion                                              | `packages/federation/src/carriage/CarriedRecord.ts`, `CarriageFence.ts`                                                        |
| Mirror and relay | `CarriageInbox` per-home continuity, digest checks and duplicates; `CarriageRelay` outbox pump, acknowledgements and status  | `packages/federation/src/carriage/CarriageInbox.ts`, `CarriageRelay.ts`                                                        |
| Public surface   | carriage layer exported from the package root                                                                                | `packages/federation/src/carriage/index.ts`, `packages/federation/src/index.ts`                                                |
| Tests            | 22 unit cases at 100 % lines / branches / functions on the four files; 5 real-process e2e cases                              | `packages/federation/src/__tests__/unit/IT343-*.test.ts`, `e2e/tests/federation-carriage.test.ts`                              |
| E2E wiring       | raft-node carriage host (mTLS outbox relay + mirror), carriage IPC commands, `test:federation-carriage` in root chain and CI | `e2e/harness/raft-node.mjs`, `e2e/harness/support.ts`, `e2e/package.json`, `package.json`, `.github/workflows/ci.yml`          |
| Docs and gates   | federation carriage page; mutation target and suites include the four files                                                  | `packages/federation/docs/audit-artifact-carriage.md`, `mutation/targets.mjs`, `packages/federation/vitest.mutation.config.ts` |

### Acceptance

| Criterion                                                                                                                          | Result                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| new unit suites                                                                                                                    | 22 passed (14 records/fence/mirror + 8 relay)                                                                                                                                                                |
| new-file coverage                                                                                                                  | lines 100 / branches 100 / functions 100                                                                                                                                                                     |
| e2e CAR1..CAR5 (two real 3-node Raft clusters over TLS 1.3 mTLS)                                                                   | 5 passed locally (3.4 s)                                                                                                                                                                                     |
| federation suite                                                                                                                   | 2 325 tests in 177 files (exit 0 on the full coverage run; 22 new cases)                                                                                                                                     |
| federation mutation                                                                                                                | 96.48 % overall (thresholds unchanged: 85 / 75 / 70); new carriage files 83.24 (CarriedRecord) / 83.02 (CarriageFence) / 85.83 (CarriageInbox) / 85.52 (CarriageRelay), no NoCoverage; timeout ledger passed |
| `check:gates`, `check:e2e-inventory` (69 / 66 / 66), `check:docs-api`, `check:public-types`, `check:doc-examples`, `check:english` | pass                                                                                                                                                                                                         |
| local preflight                                                                                                                    | 19 / 19 steps on clean commit `b2a8039`                                                                                                                                                                      |
| CI run                                                                                                                             | 55 / 55 jobs green — run [49953495970](https://github.com/AgentiX-E/db-stack/actions/runs/49953495970) on `66feb69` (`b2a8039` local tree)                                                                   |

### Residue

`projectAudit` read model and external anchor publication (IT-344), the compaction-before-restart
snapshot e2e case, and the docs issue #3 contract convergence remain open.

## IT-344 — deterministic audit projection and external anchors

A control plane needs counts and heads at an LSN, not another scan of the trail, and an auditor
needs a record that lives where the cluster cannot rewrite it. `projectAudit` folds committed
envelopes into closed-label counts and a domain-separated digest without reading a clock or a
random source; `AnchorWitness` and `AuditAnchorPublisher` publish writer heads to an append-only
witness and feed those records back to `verify()` as first-class anchors.

### Projected labels and anchor records

| Surface           | Closed set or shape                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `operations`      | `compile`, `freeze`, `propose`, `approve`, `execute`, `replan`, `other`                                                                  |
| `results`         | `success`, `failure`, `denied`, `other`                                                                                                  |
| `rejectCodes`     | `E_AUDIT_KEY_CONFLICT`, `E_AUDIT_EPOCH_STALE`, `E_AUDIT_CAUSAL_MISSING`, `E_AUDIT_NOT_ORDERED`, `E_AUDIT_TIMEOUT`, `other`               |
| `generations`     | sorted `{ generation, count }` from non-negative safe-integer `details.generation`; missing or malformed values counted in `ungenerated` |
| projection digest | SHA-256 over `db-cluster/audit/projection/v1` + newline + canonical JSON of the body (version, lsn, entries, label tables, heads)        |
| anchor record     | `{ writer, seq, hash }` (`ChainHead`), stored append-only in memory or as JSON lines at `path`                                           |

### Failure semantics

| Event                                                                      | Answer                                                                                                        |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| projection `upTo` not a non-negative integer, or beyond the supplied trail | `E_AUDIT_PROJECTION_RANGE` (`AuditProjectionError`)                                                           |
| projection input LSNs not contiguous from 1                                | `E_AUDIT_PROJECTION_ORDER` (`AuditProjectionError`)                                                           |
| projection entry without a valid chain link                                | `E_AUDIT_PROJECTION_ENTRY` (`AuditProjectionError`)                                                           |
| anchor position re-signed to a different hash                              | `E_ANCHOR_CONFLICT` (`AnchorConflictError`)                                                                   |
| anchor position below the writer's anchored head                           | `E_ANCHOR_ROLLBACK` (`AnchorRollbackError`)                                                                   |
| malformed anchor record or witness line                                    | `E_ANCHOR_RECORD` (`AnchorRecordError`)                                                                       |
| publishing heads of a trail that did not verify                            | `E_ANCHOR_TRAIL_INVALID` (`AnchorTrailInvalidError`)                                                          |
| missing anchor for a writer head                                           | `verify()` reports `external.anchored: false`, writer in `headUnanchored`; `ok: false` under `requireAnchors` |
| mismatched anchor digest                                                   | `external.mismatched: [{ writer, seq, hash, reason: 'hash-mismatch' }]`, `ok: false`                          |

### Changes

| Area           | Change                                                                                                             | Files                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Projection     | `projectAudit`, closed label constants, `AuditProjectionError`; `ClusterAuditTrail.project` after the read barrier | `packages/cluster/src/audit/AuditProjection.ts`, `ClusterAuditTrail.ts`                                                                |
| Anchors        | `AnchorWitness` (memory and JSON-lines), `AuditAnchorPublisher`, named anchor refusals                             | `packages/cluster/src/audit/AuditAnchors.ts`                                                                                           |
| Public surface | projection and anchor exports from the package root                                                                | `packages/cluster/src/index.ts`                                                                                                        |
| Tests          | 16 unit cases at 100 % lines / branches / functions on the two new files; 2 new real-process e2e cases             | `packages/cluster/src/__tests__/unit/IT344-audit-projection.test.ts`, `IT344-audit-anchors.test.ts`, `e2e/tests/audit-carrier.test.ts` |
| E2E wiring     | harness `audit:project`, `audit:anchor-publish`, `audit:anchor-verify`, `audit:anchor-records` commands            | `e2e/harness/raft-node.mjs`, `e2e/harness/support.ts`                                                                                  |
| Docs and gates | cluster audit page contract tables; mutation targets and suites include both files                                 | `packages/cluster/docs/audit-carrier.md`, `mutation/targets.mjs`, `packages/cluster/vitest.mutation.config.ts`                         |

### Acceptance

| Criterion                                             | Result                                                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| new unit suites                                       | 16 passed (6 projection + 10 anchors)                                                                                                      |
| new-file coverage                                     | lines 100 / branches 100 / functions 100                                                                                                   |
| e2e AUD1..AUD11 (three real Raft processes over mTLS) | 11 passed locally (4.4 s); AUD10 and AUD11 new                                                                                             |
| cluster suite                                         | 3 601 passed, 1 pre-existing `/nonexistent` environment case failed as root; 3 602 tests in 273 files                                      |
| cluster mutation                                      | 95.43 % overall (thresholds unchanged: 92 / 88 / 86); new files `AuditAnchors.ts` 90.61, `AuditProjection.ts` 91.79, no NoCoverage         |
| public gates                                          | pass (`check:gates`, `check:e2e-inventory` 69 / 66 / 66, `check:docs-api`, `check:public-types`, `check:doc-examples`, `check:english`)    |
| local preflight                                       | 19 / 19 steps on clean commit `d12a985`                                                                                                    |
| CI run                                                | 55 / 55 jobs green — run [49956798543](https://github.com/AgentiX-E/db-stack/actions/runs/49956798543) on `99408bb` (`d12a985` local tree) |

### Residue

The compaction-before-restart snapshot e2e case (`DBAU`/`DBAR` across a truncated log), the
remaining docs issue #3 cross-verification checklist, and the residual cluster mutation survivors
remain open.

## IT-345 — snapshot framing across Raft log compaction (audit and artifacts)

The `DBAU` and `DBAR` snapshot frames were written and unit-tested with IT-341/IT-342, but
no acceptance case ran an explicit snapshot, let a node compact the log it covers, and then
restarted the cluster to prove the restored state came from the frames rather than from
log replay. `AUD12` does that in a separate three-process cluster: three audit appends and
one artifact put, `raft:snapshot` on every member, `wal` shows a snapshot and a retained
floor above index 1, then every process is terminated and restarted; each member reports the
same heads and `verify()` ok, and a follower serves the artifact bytes and verifies them.

### Changes

| Area    | Change                                                                                                                      | Files                                                 |
| ------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Harness | `raft:snapshot` IPC command over `RaftAdapter.requestSnapshot()` and its message type                                       | `e2e/harness/raft-node.mjs`, `e2e/harness/support.ts` |
| E2E     | `AUD12` spawns an isolated three-node cluster, snapshots after compacted entries, restarts, and checks audits and artifacts | `e2e/tests/audit-carrier.test.ts`                     |
| Docs    | audit carrier page names `AUD12` and the `DBAU`/`DBAR` restoration path                                                     | `packages/cluster/docs/audit-carrier.md`              |

### Acceptance

| Criterion                                             | Result                                                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| e2e AUD1..AUD12 (three real Raft processes over mTLS) | 12 passed locally (6.8 s); AUD12 new                                                                                                       |
| log compaction observed                               | each node's `wal` reports a snapshot at index ≥ 4 and a retained floor above 1                                                             |
| post-restart reads                                    | every member returns the same audit heads and `verify().ok`, follower serves and verifies artifact bytes                                   |
| local preflight                                       | 19 / 19 steps on clean commit `f64e782`                                                                                                    |
| CI run                                                | 55 / 55 jobs green — run [49962560858](https://github.com/AgentiX-E/db-stack/actions/runs/49962560858) on `426a6ad` (`f64e782` local tree) |

### Residue

The remaining docs issue #3 cross-verification checklist and residual cluster mutation
survivors remain open.

## IT-346 — audit module mutation hardening

The audit carrier suites proved the paths and the named refusals, but their assertions stopped
at "it threw": most refusal message templates, timer cleanups, framing boundaries and
verifier invariants survived mutation. IT-346 adds one focused unit suite that pins those
sharp edges, without changing production code, so the cluster mutation score reflects
behaviour that is actually tested.

### Changes

| Area            | Change                                                                                                                                                                                                     | Files                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Tests           | 18 unit cases covering exact refusal messages, anchor witness validation and caching, frame boundaries, watermarks, fingerprint conflicts, anchor-floor use and sorting, timer cleanup and short deadlines | `packages/cluster/src/__tests__/unit/IT346-audit-hardening.test.ts`    |
| Mutation suite  | new suite included in the cluster mutation config                                                                                                                                                          | `packages/cluster/vitest.mutation.config.ts`                           |
| Docs and counts | audit carrier page names the suite; cluster README test count refreshed                                                                                                                                    | `packages/cluster/docs/audit-carrier.md`, `packages/cluster/README.md` |

### Acceptance

| Criterion                         | Result                                                                                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| new unit suite                    | 18 passed                                                                                                                                                                                                                                        |
| targeted cluster mutation (local) | `AuditProjection.ts` 98.51 %, `AuditAnchors.ts` 97.79 %, `AuditCommand.ts` 96.67 %, `ClusterAuditTrail.ts` 98.88 %, `AuditReplica.ts` 96.67 %, `AuditRegister.ts` 96.20 %, no NoCoverage — up from 91.79 / 90.61 / 94.67 / 93.26 / 83.33 / 85.74 |
| cluster suite                     | 3 619 passed, 1 pre-existing `/nonexistent` environment case failed as root; 3 620 tests in 274 files                                                                                                                                            |
| public gates                      | pass (`check:gates`, `check:e2e-inventory` 69 / 66 / 66, `check:docs-api`, `check:public-types`, `check:doc-examples`, `check:english`)                                                                                                          |
| local preflight                   | 19 / 19 steps on clean commit `5294e8a`                                                                                                                                                                                                          |
| CI run                            | 55 / 55 jobs green — run [49973556737](https://github.com/AgentiX-E/db-stack/actions/runs/49973556737) on `34dc397` (`5294e8a` local tree); cluster mutation job passed with thresholds unchanged (92 / 88 / 86)                                 |

### Residue

The remaining survivors in the six files are defensive type checks whose guards are
redundant with a downstream integer/regex/probe check, or the equivalent boundary operators
`>=`/`<=` in the anchor witness and replica watermarks.

## IT-347 — bound the TLA+ models and gate TLC in CI

The TLA+ directory claimed formal verification of joint consensus, but nothing checked the
specifications. Running TLC on them exposed two defects in the models themselves: the
`RequestVote` action in `JointConsensus.tla` had no term cap, so `currentTerm` grew without
bound and the state graph never closed (a 10-minute run had found 29 million distinct states
with half a million still queued); and `JointConsensusElectionMC.cfg` asserted a liveness
property that the bounded model cannot satisfy, because the term cap forces terminal deadlock
states and the specification has no fairness constraint over stuttering steps. The election
config now checks `SafetyInvariant` exhaustively, `JointConsensus.tla` carries the same term
cap as the election model, and `tla-check.sh` runs both models under TLC with `-deadlock`,
verifies a pinned `tla2tools.jar` checksum, enforces a distinct-state floor so a vacuous
exploration cannot pass, and fails unless TLC reports no error.

### Changes

| Area    | Change                                                                                                                                                                 | Files                                                                                                   |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Specs   | `RequestVote` term cap in the joint-consensus model; election config is safety-only with the liveness limitation stated; comments name the invariants actually checked | `packages/cluster/tla/JointConsensus.tla`, `JointConsensusElection.tla`, `JointConsensusElectionMC.cfg` |
| Runner  | pinned `tla2tools.jar` 1.8.0 with SHA-256 check, `-deadlock`, per-model PASS/FAIL summary, state-count floors, temp metadata directory                                 | `packages/cluster/tla/tla-check.sh`                                                                     |
| CI gate | new `tla-model-check` job with Java 17, wired into `ci-summary` needs, table and failure loop                                                                          | `.github/workflows/ci.yml`                                                                              |
| Docs    | READMEs name the two real specs and the CI gate                                                                                                                        | `README.md`, `packages/cluster/README.md`                                                               |

### Acceptance

| Criterion                              | Result                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `JointConsensus` bounded model         | TLC passed, 4 033 states generated / 706 distinct in < 1 s (floor 700)                                                                                             |
| `JointConsensusElection` bounded model | TLC passed, 985 states generated / 238 distinct in < 1 s (floor 230)                                                                                               |
| `pnpm tla-check`                       | passes with pinned checksum, state-count floors, no `Error:` in TLC output                                                                                         |
| public gates                           | pass (`check:gates`, `check:e2e-inventory`, `check:docs-api`, `check:public-types`, `check:doc-examples`, `check:english`, `check:test-counts`)                    |
| local preflight                        | 19 / 19 steps on clean commit `db8e968`                                                                                                                            |
| CI run                                 | 56 / 56 jobs green — run [49982428929](https://github.com/AgentiX-E/db-stack/actions/runs/49982428929) on `298f85a` (`db8e968` local tree); `tla-model-check` 14 s |

### Residue

P3-50's rewrite (a model that carries a log and a joint configuration with a dual-majority
commit rule) remains open; the liveness property of the election model remains outside the
bounded check.

## IT-348 — bounded TLA+ log replication safety model

The election model answers who may lead; nothing modelled what a leader may commit.
IT-348 adds `LogReplication.tla`, a bounded Raft model with logs of at most two entries,
two terms and two client values. It keeps the RequestVote up-to-date check, appends a
single entry only after its predecessor term matches, refuses truncation below a follower's
commit index, and commits only an entry from the leader's own term replicated on a majority.
TLC checks election safety, log matching, state machine safety and leader completeness
exhaustively: 65 551 states generated, 10 840 distinct, in about a second. Removing the
truncation guard makes the safety invariant fail (verified by a negative run), so the model
is not vacuous.

### Changes

| Area    | Change                                                                                                                       | Files                                                             |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Model   | `LogReplication.tla` with `LogReplicationMC.cfg` (3 nodes, MaxTerm 2, MaxLog 2, values v1/v2) and the four safety invariants | `packages/cluster/tla/LogReplication.tla`, `LogReplicationMC.cfg` |
| Runner  | default model list includes the log replication model; distinct-state floor 10 000                                           | `packages/cluster/tla/tla-check.sh`                               |
| CI gate | job description and step name cover all three models                                                                         | `.github/workflows/ci.yml`                                        |
| Docs    | READMEs name the three specs                                                                                                 | `README.md`, `packages/cluster/README.md`                         |

### Acceptance

| Criterion                               | Result                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `LogReplication` bounded model          | TLC passed, 65 551 states generated / 10 840 distinct / depth 16, < 2 s (floor 10 000)                                                     |
| negative run (truncation guard removed) | `Safety` invariant violated at state 4 320 distinct — the model catches the defect                                                         |
| `pnpm tla-check`                        | all three models pass with pinned checksum                                                                                                 |
| public gates                            | pass (`check:gates`, `check:english`, `check:test-counts`)                                                                                 |
| local preflight                         | 19 / 19 steps on clean commit `f90d791`                                                                                                    |
| CI run                                  | 56 / 56 jobs green — run [49984938866](https://github.com/AgentiX-E/db-stack/actions/runs/49984938866) on `50908ed` (`f90d791` local tree) |

### Residue

The joint-configuration model (voter sets and dual-majority commit) required by P3-50
remains open; liveness remains outside the bounded check.

## IT-349 — bounded TLA+ joint-consensus configuration-change model

P3-50 asked for the model named `JointConsensus` to actually model a log and a configuration
change. IT-349 adds `JointConfig.tla` with four nodes, overlapping old and new voter sets
(`{n1,n2,n3}` and `{n2,n3,n4}`, whose majorities can be disjoint), logs of at most two
entries, terms 0..2 and a single value symbol. Entries are normal, joint (`C_old,new`) or
new (`C_new`); a server's effective configuration is the latest configuration entry in its
log, so a configuration changes when appended. The joint entry is committed only by a
quorum that holds a majority of the old set AND a majority of the new set, the new entry
may be appended only after the joint entry is committed, and elections need a quorum under
the candidate's log configuration with the §5.4.1 up-to-date check. TLC checks
`ElectionSafety`, `LogMatching`, `StateMachineSafety`, `LeaderCompleteness` and
`ConfigChangeSafety` over 6 144 373 generated / 832 071 distinct states in about 21 s
(floor 500 000). Removing the new-set majority from the joint quorum makes `Safety` fail
at 1 286 757 generated / 259 547 distinct states, so the dual-majority rule is load-bearing
and the model is not vacuous.

Building the model exposed two Raft modelling faults that are fixed here: a resent
identical entry must not truncate the follower's suffix, and a lower-term stale leader is
not owed completeness for entries committed by a higher term. The analogous weaknesses in
`LogReplication.tla` are tracked for IT-350.

### Changes

| Area    | Change                                                                                                                                          | Files                                                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Model   | `JointConfig.tla` with `JointConfigMC.cfg` (4 nodes, old/new voter sets, MaxTerm 2 from term 0, MaxLog 2, one value) and five safety invariants | `packages/cluster/tla/JointConfig.tla`, `JointConfigMC.cfg` |
| Runner  | default model list includes the joint-configuration model; floor 500 000 distinct states; `TLA_WORKERS` (default 4) and `-Xmx2g`                | `packages/cluster/tla/tla-check.sh`                         |
| CI gate | `tla-model-check` step and comment name all four models                                                                                         | `.github/workflows/ci.yml`                                  |
| Docs    | READMEs name the joint-configuration model (four specs)                                                                                         | `README.md`, `packages/cluster/README.md`                   |

### Acceptance

| Criterion                                                  | Result                                                                                                                                         |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `JointConfig` bounded model                                | TLC passed, 6 144 373 states generated / 832 071 distinct (floor 500 000), ~21 s on 4 workers                                                  |
| negative run (joint quorum requires only the old majority) | `Safety` violated at 1 286 757 generated / 259 547 distinct                                                                                    |
| `pnpm tla-check`                                           | all four models pass with pinned checksum: JointConsensus 706, JointConsensusElection 238, LogReplication 10 840, JointConfig 832 071 distinct |
| public gates                                               | pass (`check:gates`, `check:english`, `check:test-counts`)                                                                                     |
| local preflight                                            | 19 / 19 steps on clean commit `1c7d85c`                                                                                                        |
| CI run                                                     | 56 / 56 jobs green — run [50002057220](https://github.com/AgentiX-E/db-stack/actions/runs/50002057220) on `427eee0` (`1c7d85c` local tree)     |

### Residue

Liveness remains outside the bounded check. `LogReplication.tla` still needs the same
hardening (multi-term elections, vote/term updates and the truncation rule) in IT-350.

## IT-350 — harden the bounded TLA+ log replication model

Building IT-349's configuration-change model exposed that `LogReplication.tla` could reach
only one election term (`currentTerm` started at 1 with `MaxTerm = 2`), refused a new-term
candidacy after any vote, did not advance a voter's term or reset its vote on `GrantVote`,
counted stale votes across terms, truncated identical suffixes on a resent `AppendEntries`,
and applied `LeaderCompleteness` to stale lower-term leaders. IT-350 fixes all of these:
the model now starts at term 0 with `MaxTerm = 3` (three election rounds, two
re-elections), a higher-term vote updates the voter's term/vote and steps a lower-term
leader down, a follower never rewrites an entry at or below its commit index, and
`LeaderCompleteness` applies to the highest-term leader present. `JointConfig.tla` receives
the same commit-safe append guard. TLC passes over 3 584 056 generated / 495 574 distinct
states in ~7.7 s (floor raised to 300 000); removing the `UpToDate` check from `GrantVote`
now makes `Safety` fail at 72 107 generated / 18 457 distinct states, proving the model
explores the re-election paths it previously missed.

### Changes

| Area   | Change                                                                                                                                                                               | Files                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Model  | `LogReplication.tla` starts at term 0 with MaxTerm 3; vote/term updates, re-election, leader step-down, commit-safe append, current-term vote filter and max-term LeaderCompleteness | `packages/cluster/tla/LogReplication.tla`, `LogReplicationMC.cfg` |
| Model  | `JointConfig.tla` refuses rewriting entries at or below the follower's commit index                                                                                                  | `packages/cluster/tla/JointConfig.tla`                            |
| Runner | LogReplication distinct-state floor 10 000 → 300 000                                                                                                                                 | `packages/cluster/tla/tla-check.sh`                               |

### Acceptance

| Criterion                               | Result                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `LogReplication` bounded model          | TLC passed, 3 584 056 generated / 495 574 distinct, ~7.7 s on 4 workers (floor 300 000)                                                    |
| negative run (up-to-date check removed) | `Safety` violated at 72 107 generated / 18 457 distinct                                                                                    |
| `JointConfig` bounded model             | TLC passed, 7 223 119 generated / 832 071 distinct                                                                                         |
| `pnpm tla-check`                        | all four models pass: JointConsensus 706, JointConsensusElection 238, LogReplication 495 574, JointConfig 832 071 distinct                 |
| local preflight                         | 19 / 19 steps on clean commit `6250ea0`                                                                                                    |
| CI run                                  | 56 / 56 jobs green — run [50010558453](https://github.com/AgentiX-E/db-stack/actions/runs/50010558453) on `9eabc31` (`6250ea0` local tree) |

### Residue

Liveness remains outside the bounded check.

## IT-351 — virtualization resource types in the tenancy vocabulary

`StandardTenancy` described nine resource types and had no virtualization entry points,
so a host could only express `novadb.virtualization.*` grants by leaving the standard
table. IT-351 adds two additive rows — `novadb.virtualization.catalog` and
`novadb.virtualization.connector` — and derives their five operations from the existing
mapping rules (`read`, `write`, `execute`, `*` and the connector binding). The nine earlier
rows are pinned byte for byte, so existing policies and fingerprints do not move. Ten unit
cases pin the rows, masks, operation strings and an additive JSON policy; `workspace`
remains unknown to the connector (`E_ATTRIBUTE_UNKNOWN`) and every other
`novadb.virtualization.*` name is refused as `E_OPERATION_UNKNOWN`.

### Changes

| Area       | Change                                                              | Files                                                                      |
| ---------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Vocabulary | two virtualization rows and derived operations in `StandardTenancy` | `packages/node/src/auth/identity/StandardTenancy.ts`                       |
| Tests      | 10 cases pinning rows, operations, masks and policies               | `packages/node/src/auth/__tests__/IT351-virtualization-vocabulary.test.ts` |
| Design     | additive table, five operation strings and layer refusals           | `db-stack-docs/design/TENANCY-SEAM-DESIGN.md`                              |

### Acceptance

| Criterion       | Result                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| IT-351 suite    | 10 / 10 cases green                                                                                                                        |
| IT-322 suite    | 33 / 33 cases green, earlier rows unchanged                                                                                                |
| public gates    | pass (`check:gates`, `check:docs-api`, `check:english`)                                                                                    |
| local preflight | 19 / 19 steps on clean commit `092a698`                                                                                                    |
| CI run          | 56 / 56 jobs green — run [50024973242](https://github.com/AgentiX-E/db-stack/actions/runs/50024973242) on `83f9305` (`c2b61d9` local tree) |

### Residue

No operation-level behavior is attached to the two rows beyond the declarative table;
the control plane resolves the names through its own catalog.

## IT-352 — product SSO/OIDC verification and audited identity carriers

The auth package refused to verify tokens: each consumer brought its own JWT library, and
a verified principal had no typed route into a `DecisionRequest.subject`, no named audit
operation, and no sealed place inside an audit entry's `details` that could survive the
frozen thirteen-element pre-image, Raft audit replication, projection and federation
carriage unchanged. IT-352 adds a fail-closed verification surface with one owner for the
contract: a twelve-code taxonomy; `SsoVerifier` over an injected `JwksSource` port with a
mandatory default-deny algorithm allow-list (`RS256`/`ES256`/`PS256`), strict
`exp`/`nbf`/`iss`/`aud`/`sub` checks, a frozen principal and a canonical `claimsDigest`;
`JwksCache` with TTL, unknown-kid refresh, rotation grace that preserves the original
`retiredAt`, re-admission, single-flight refresh and construction-time thumbprint pinning;
`HttpJwksSource` and `StaticJwksSource`; constant-time JWK thumbprints; optional
fail-closed `SsoRevocationHook`; `principalToSubject` projection; and the strict,
versioned `AuditIdentityBlock` attached to `AuditEntry.details.identity` with five named
identity operations. Twenty-two shared conformance vectors are checked three ways — the
product, an independent harness oracle upgraded to the three algorithms, and a child
process importing the built package — and six real-process E2E cases prove the identity
block survives three-process mTLS Raft audit replication and two-cluster mTLS federation
carriage while tampering is detected at every carrier.

### Changes

| Area         | Change                                                                                                                                                                          | Files                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Verifier     | twelve refusal codes, `SsoVerifier`, `SsoErrors`, `SsoJwks` (`JwksSource`, `JwksCache`, `HttpJwksSource`, `StaticJwksSource`, thumbprints, optional revocation), shared vectors | `packages/node/src/auth/sso/`                                                         |
| Projection   | `principalToSubject` over non-reserved claims; decision attributes keep their JSON types                                                                                        | `packages/node/src/auth/sso/ClaimProjection.ts`, `DecisionEngine.ts`                  |
| Audit        | typed identity block, strict whitelist validation, redaction keeping digest equivalence, five named operations and builders                                                     | `packages/node/src/auth/sso/AuditIdentity.ts`                                         |
| E2E harness  | oracle supports RS256/ES256/PS256, audience arrays, skew and EC thumbprints, compared against all 22 vectors                                                                    | `e2e/harness/oidc-jwks.ts`, `e2e/tests/oidc-jwks.test.ts`                             |
| E2E carriers | SSO-E1..SSO-E4 over real mTLS Raft and federation clusters                                                                                                                      | `e2e/tests/sso-identity-carriers.test.ts`, `.github/workflows/ci.yml`, `package.json` |
| Docs         | public contract and pointers across auth, audit and cluster carrier pages; internal design record                                                                               | `packages/node/docs/auth/api/sso.md`, `db-stack-docs/design/SSO-IDENTITY-DESIGN.md`   |

### Acceptance

| Criterion                     | Result                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| IT-352 unit suites            | 76 verifier cases + 28 audit-identity cases green                                                                                          |
| Harness oracle                | 13 / 13 cases green                                                                                                                        |
| E2E (`sso-identity-carriers`) | 6 / 6 cases green locally; child process imports the built package against the shared vectors                                              |
| Coverage                      | `packages/node` total 99.81 / 99.81 / 100 / 99.28; `SsoVerifier.ts` 100 per dimension; `SsoJwks.ts` branches 99.13 %                       |
| Docs gates                    | `check:docs-api`, `check:doc-examples`, `check:public-types`, `check:english` green                                                        |
| local preflight               | 19 / 19 steps on clean commit `092a698`; second commit `c2b61d9` preflight 19 / 19                                                         |
| CI run                        | 56 / 56 jobs green — run [50024973242](https://github.com/AgentiX-E/db-stack/actions/runs/50024973242) on `83f9305` (`c2b61d9` local tree) |

### Residue

The new SSO files are not yet in `mutation/targets.mjs`; adding them with killer cases
against the first run's survivors is the next step. No authorization-code/PKCE browser
flow is implemented in the product; that remains the host IdP's responsibility.

## IT-354..IT-357 — Host-neutral contracts, host-supplied vocabulary and the storage boundary

The public contracts had accumulated host vocabulary: the audit projection folded
unrecognised operation and result names against one deployment's enums, policy rules
could not express subject-attribute conditions, the tenancy primitive carried a fixed
resource-type table, and `@agentix-e/db-node` shipped an S3 backend together with its
AWS SDK dependency tree. IT-354..IT-357 make each contract host-neutral without
changing any frozen wire format or decision outcome for existing inputs.

### Changes

| Area                | Change                                                                                                                                                                                                                                                                                           | Files                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Audit projection v2 | `AUDIT_PROJECTION_VERSION=2` with a host-supplied vocabulary port (`id`, `operations`, `results`, `numericFields`), `other` folding, `E_AUDIT_PROJECTION_VOCABULARY` checked before range/order validation, vocabulary digest domain, default vocabulary without domain labels, layout unchanged | `packages/cluster/src/audit/AuditProjection.ts`                                                                                       |
| Condition language  | shared 13-operator condition language (node budget 64, depth 8, `all`/`any` 1–16, `in`/`nin` 1–64), JSON structural `eq`/`ne`, total evaluation on malformed nodes, missing/type-mismatch false                                                                                                  | `packages/node/src/auth/identity/ConditionLanguage.ts`                                                                                |
| Policy rules        | `DecisionEngine.subjectCondition` over `subject.<claim>`, `subject.groups`, `subject.roles`, `subject.tenant` and `context.<key>`; five named compile-time refusal codes; `requestDigest` covers condition results                                                                               | `packages/node/src/auth/identity/DecisionEngine.ts`                                                                                   |
| Tenancy primitive   | `defineTenancyVocabulary({resourceTypes})` validates, freezes and derives `type:verb` operations; NovaDB's eleven rows move to `LegacyHostVocabulary.ts`; `StandardTenancy.ts` keeps a compatibility surface                                                                                     | `packages/node/src/auth/identity/TenancyVocabulary.ts`, `LegacyHostVocabulary.ts`, `StandardTenancy.ts`                               |
| Manifest            | `stack` is the primary tenancy block, `novadb` remains a byte-identical legacy alias; disagreement is rejected by `check-gates`                                                                                                                                                                  | `@agentix-e/db-specs` manifest types, `scripts/check-gates.mjs`                                                                       |
| Storage boundary    | `@agentix-e/db-node` keeps only `IStorageBackend` (six methods), `FileSystemStorageBackend`, `InMemoryStorageBackend` and `runStorageBackendConformance` (eight named checks); cloud SDK imports and manifest entries are zero                                                                   | `packages/node/src/backup/`, package manifests                                                                                        |
| Gates               | `check:neutrality` and `check:dependency-closure` wired into `verify`, `preflight` (21 steps) and CI `quality`                                                                                                                                                                                   | `scripts/check-neutrality.mjs`, `scripts/check-dependency-closure.mjs`, `scripts/preflight.mjs`, `.github/workflows/ci.yml`           |
| Docs                | public contract pages updated; internal design records in `db-stack-docs`                                                                                                                                                                                                                        | `packages/node/docs/`, `db-stack-docs/design/`, `db-stack-docs/reports/PROGRESS-2026-12-17l-neutral-contracts-and-host-boundaries.md` |

### Acceptance

| Criterion          | Result                                                                                                                                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| node suite         | 4 861 cases in 291 files, coverage run exit 0                                                                                                                                                                                           |
| cluster suite      | 3 633 cases in 275 files, coverage run exit 0                                                                                                                                                                                           |
| new-file coverage  | `ConditionLanguage.ts` 100 / 100 / 100 / 100; `TenancyVocabulary.ts` 99.33 / 99.46 / 100 / 99.33; `StorageBackendConformance.ts` 100 / 97.14 / 100 / 100; `LegacyHostVocabulary.ts` 100 all                                             |
| mutation (node)    | 96.37 % package score; new targets `TenancyVocabulary.ts` 95.30 %, `DecisionEngine.ts` 85.11 %, `StorageBackendConformance.ts` 81.51 %, `ConditionLanguage.ts` 83.61 %, `LegacyHostVocabulary.ts` n/a (0 mutants), all with 0 uncovered |
| mutation (cluster) | 97.02 %; `Mutation (federation)` 96.48 %                                                                                                                                                                                                |
| gates              | `check:neutrality` 0 hits; `check:dependency-closure` 0 hits; `check:gates`, `check:docs-api`, `check:doc-examples`, `check:english`, `check:script-coverage` (27 scripts ≥95 %) green                                                  |
| local preflight    | 21 / 21 steps on clean commit `31e6fcd`                                                                                                                                                                                                 |
| CI run             | 56 / 56 jobs green — run [50051823210](https://github.com/AgentiX-E/db-stack/actions/runs/50051823210) on `30c0bd8` (`31e6fcd` local tree)                                                                                              |

### Residue

Cloud storage backends live in host extensions rather than the base packages; hosts
implement `IStorageBackend` and run the conformance suite. Cross-version upgrade E2E,
compressed soak/chaos in PR gates and reference adapters remain on the roadmap.

## IT-358..IT-360 — Mutation convergence and the compressed soak gate

IT-353 left the SSO node target at 90.81 % (`SsoVerifier` 85.90 %,
`SsoJwks` 91.32 %) and the cluster artifact target stood at 90.62 %. IT-358 and
IT-359 deleted the redundant conditions those runs exposed and pinned the remaining
behaviours with targeted cases. IT-360 adds a bounded mixed-fault soak to the
pull-request path: three real child processes over mTLS with snapshot compaction,
carrying a symmetric partition, a leader SIGKILL and a graceful leader stop while
writes continue.

### Changes

| Area                 | Change                                                                                                                                                                                                                                                                                                                                                                 | Files                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| SSO convergence      | one `BASE64URL_SEGMENT` predicate and `decodeRecordSegment` helper; single finite normalisation for `nowMs`/skew/`exp`/`nbf`; omitted algorithms default to an empty allow-list; absent/empty `kid` refused; direct revocation refusal; thumbprint keeps lexicographic order without `.sort()`; retired kid resolved immediately; idle timer and header spread removed | `packages/node/src/auth/sso/SsoVerifier.ts`, `SsoJwks.ts`                                                                               |
| SSO cases            | 13 cases for segment shapes, infinite and non-finite claims/skew, P-384 refused for ES256, audience-array mismatch, EC thumbprint members, validator messages, multi-pin lists and retired-clock start                                                                                                                                                                 | `packages/node/src/auth/__tests__/IT358-sso-mutation-convergence.test.ts`, `packages/node/vitest.mutation.config.ts`                    |
| Artifact convergence | `isCanonicalBase64` is one round-trip predicate; `decodeArtifact` rejects non-integer/negative `sizeBytes` without a redundant branch                                                                                                                                                                                                                                  | `packages/cluster/src/tiering/ArtifactCommand.ts`                                                                                       |
| Artifact cases       | 19 cases for non-round-trip base64, canonical spellings, frame lengths, replay watermarks, timeout and snapshot ordering, error names, optional barriers, port forwarding and the applied-index boundary                                                                                                                                                               | `packages/cluster/src/__tests__/unit/IT359-cluster-artifact-mutation-convergence.test.ts`, `packages/cluster/vitest.mutation.config.ts` |
| Soak E2E             | SOAK.1..SOAK.5 over three real mTLS child processes with a small snapshot interval and installed snapshots: baseline replication, symmetric follower partition, leader SIGKILL with catch-up across compaction, graceful leader stop, post-fault agreement and final commit                                                                                            | `e2e/tests/cluster-soak-chaos.test.ts`                                                                                                  |
| Wiring               | `test:cluster-soak` script, root `e2e` chain entry and CI `e2e-cluster` step                                                                                                                                                                                                                                                                                           | `e2e/package.json`, `package.json`, `.github/workflows/ci.yml`                                                                          |

### Acceptance

| Criterion                   | Result                                                                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| node suite                  | 4 874 cases in 292 files, coverage run exit 0; total 99.81 / 99.81 / 100 / 99.30                                                                                                                       |
| cluster suite               | 3 652 cases in 276 files, coverage run exit 0; total 99.42 / 99.42 / 99.70 / 98.52                                                                                                                     |
| modified-file coverage      | `SsoVerifier.ts` 100 all; `SsoJwks.ts` branches 99.13 %; all four tiering files 100 all                                                                                                                |
| mutation (node SSO)         | 96.88 % (528 killed, 17 survived, 0 timeout, 0 NoCoverage), up from 90.81 %; `SsoVerifier` 95.96 %, `SsoJwks` 98.21 %                                                                                  |
| mutation (cluster artifact) | 98.81 % (412 killed, 2 timeout, 5 survived, 0 NoCoverage), up from 90.62 %; ArtifactCommand 100 %, ArtifactRegister 98.93 %, ArtifactReplica 96.67 %, ClusterArtifactStore 98.94 %                     |
| compressed soak             | 5 / 5 cases green locally in 36 s over three real mTLS processes                                                                                                                                       |
| gates                       | `check:e2e-inventory` 71 files / 68 scripts / 68 in chain; `check:gates`, `check:english`, `format:check`, `lint`, `typecheck`, `typecheck:tests` green                                                |
| local preflight             | 21 / 21 steps on clean commit `ef8d1b8`                                                                                                                                                                |
| CI run                      | 56 / 56 jobs green — run [50066588819](https://github.com/AgentiX-E/db-stack/actions/runs/50066588819) on `e961ba1` (`ef8d1b8` local tree); node mutation 96.94 %, cluster 97.79 %, federation 96.48 % |

### Residue

The remaining SSO and cluster survivors are equivalent or defensive branches (encoding
arguments, `finally` timers, guards implied by earlier checks, watermark equality and a
first-iteration deadline comparison); two cluster timeouts are timer-loop mutant bodies.
Cross-version upgrade E2E, the external consumer cross-repo checklist, Phase 5 reference
adapters/Helm/benchmark corpus and TLA+ liveness remain on the roadmap.

## IT-361..IT-365 — Liveness proof, upgrade E2E, consumer checklist, Helm chart and benchmark corpus

A cluster that is safe but not live can still deadlock indefinitely, and none of the
previous gates covered the release surface a consumer actually touches. IT-361 adds a
liveness model to the TLA+ gate; IT-362 proves a rolling N-1 to N upgrade on three real
mTLS processes restores replication and migrates the on-disk log; IT-363 turns the
external consumer contract into a checked checklist with child-process probes of the
published artefacts; IT-364 ships a reference Helm chart with mechanical render gates;
IT-365 publishes a seeded YCSB corpus with regression thresholds and persisted history
charts in the benchmark workflow.

### Changes

| Area          | Change                                                                                                                                                                                                                                                                                            | Files                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TLA liveness  | `CommitLiveness` fixes a leader over three nodes and one log entry, proves `(Appended) ~> (Committed)` under `WF_vars(Next)`; floor 8 distinct states; added to the default model list and the CI `tla-model-check` job                                                                           | `packages/cluster/tla/CommitLiveness.tla`, `CommitLivenessMC.cfg`, `tla-check.sh`, `.github/workflows/ci.yml`                                                 |
| Upgrade E2E   | UPG.1..UPG.3 on three real mTLS processes: a legacy `DBSE` snapshot plus a `raft_log` rebuilt without the `checksum` column; rolling upgrade restores replication and migrates the schema; wired into the root `e2e` chain and the `e2e-cluster` job                                              | `e2e/tests/cluster-upgrade.test.ts`, `e2e/package.json`, `package.json`, `.github/workflows/ci.yml`                                                           |
| Consumer docs | eight-section checklist: entry points, engine-agnostic seams, cluster and upgrade contract, federation TLS sync, tenancy observability, packaging, Helm deployment and sign-off table; linked from the docs index and runbook                                                                     | `docs/user-guide/consumer-checklist.md`, `docs/README.md`, `docs/user-guide/production-runbook.md`                                                            |
| Probes        | five new published-artefact probes: provider registry lifecycle and idempotent start, health attribution and recovery, tenant-isolated metrics labels, audit chain verification and the 24-case engine conformance kit; CC-1..CC-5 child-process import and contract checks                       | `e2e/harness/published-probes.mjs`, `e2e/tests/consumer-checklist.test.ts`                                                                                    |
| Helm chart    | 3-voter StatefulSet, ordered rolling updates, zone spread, PDB, headless Service, NetworkPolicy, ServiceMonitor, TLS Secret with generation-preserving CA rotation, fail-closed replica and PDB preconditions; `check:helm` lints and audits five render scenarios including rotation and refusal | `deploy/helm/db-stack/`, `scripts/check-helm.mjs`, `scripts/check-helm.test.mjs`, `package.json`                                                              |
| Benchmarks    | seeded YCSB corpus (`db-stack-ycsb-core-v1`, workloads A–F, 50 ops/s floor and 1 s p95 ceiling), corpus validator and gate, 30-point-per-workload history with SVG/Markdown rendering, workflow cache restore/save and threshold summary; BC-1..BC-4 cases                                        | `e2e/bench/corpus.json`, `corpus.ts`, `history.ts`, `history-cli.ts`, `real-ycsb.ts`, `e2e/tests/benchmark-corpus.test.ts`, `.github/workflows/benchmark.yml` |

### Acceptance

| Criterion          | Result                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TLA+ models        | 5 / 5 green; `CommitLiveness` 11 states generated, 8 distinct                                                                                                                                                                                                                                                                                                           |
| upgrade E2E        | 3 / 3 cases green locally in 7.8 s over three real mTLS processes                                                                                                                                                                                                                                                                                                       |
| consumer checklist | `test:consumer-checklist` 5 / 5 green; `test:artefact` 15 / 15 green with five new probes                                                                                                                                                                                                                                                                               |
| Helm gate          | `check:helm` 5 renders, lint, rotation and refusal checks passed; `check-helm.test.mjs` 29 cases, script coverage 100 / 100 / 100; `check:script-coverage` 28 scripts, 0 gaps                                                                                                                                                                                           |
| benchmark corpus   | `test:benchmark-corpus` 14 / 14 green; full corpus `--gate` 6 workloads / 24 checks passed locally in 18 s (956–1598 ops/s, p95 0.01–0.04 ms)                                                                                                                                                                                                                           |
| gates              | `check:e2e-inventory` 74 files / 71 scripts / 71 in chain; `check:gates`, `check:english`, `check:docs-api`, `check:doc-examples`, `check:public-types`, `check:legacy-names`, `check:neutrality`, `check:dependency-closure`, `check:test-counts`, `check:esm-require`, `lint`, `lint:root`, `format:check`, `format:check:repo`, `typecheck`, `typecheck:tests` green |
| local preflight    | 21 / 21 steps on clean commit `dce9c00`                                                                                                                                                                                                                                                                                                                                 |
| CI run             | 57 / 57 jobs green — run [50092898654](https://github.com/AgentiX-E/db-stack/actions/runs/50092898654) on `f2a8cd0` (`dce9c00` local tree); node mutation 96.95 %, cluster 97.79 %, federation 96.48 %                                                                                                                                                                  |

### Residue

Phase 5 reference database adapters (PostgreSQL, MySQL, MongoDB) are not implemented;
their conformance and native-language-driver evidence needs a real database service on
the runner. The Helm chart is a reference deployment and does not yet ship a container
image build in this repository.

## IT-366 — Reference storage adapters for PostgreSQL, MySQL and MongoDB

Phase 5 asked for published reference adapters that each pass the engine
conformance kit in CI. The stack had the `IStorageEngine` contract and the
24-check `runEngineConformance` suite, but no real database implementation a
consumer could read or install. IT-366 adds `@agentix-e/db-adapters` with three
adapters over real drivers, one shared JSON key/value codec and base class, and a
CI job that runs the conformance suite against real PostgreSQL, MySQL and MongoDB
services.

### Changes

| Area         | Change                                                                                                                                                                                                                                                                      | Files                                                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package      | new published ESM package `@agentix-e/db-adapters` with root codec/base entry and `/postgres`, `/mysql`, `/mongodb` subpaths; all drivers are optional dependencies loaded on first use through `createRequire`                                                             | `packages/adapters/package.json`, `packages/adapters/tsconfig*.json`, `packages/adapters/README.md`, `packages/adapters/docs/README.md`                                                                     |
| Codec & base | deterministic UTF-8 sorted snapshots, validated restore payloads (duplicates last-wins), shared command/query dispatch across `put`/`del`/`nop` and `get`/`keys`/`size`, close-before-use enforcement, identifier validation                                                | `packages/adapters/src/codec.ts`, `packages/adapters/src/base.ts`, `packages/adapters/src/driver.ts`, `packages/adapters/src/index.ts`                                                                      |
| Adapters     | `PostgresStorageEngine` and `MysqlStorageEngine` use a 512-character key table with transactional restore and rollback; `MongoStorageEngine` stores `_id`/`v` documents and replaces contents after validation; each validates commands, queries, snapshots and close state | `packages/adapters/src/postgres.ts`, `packages/adapters/src/mysql.ts`, `packages/adapters/src/mongodb.ts`                                                                                                   |
| Tests        | real database conformance (24 checks each) plus lifecycle, malformed input, rollback and size-query cases; codec unit suite covers every refusal path                                                                                                                       | `packages/adapters/src/*.test.ts`, `packages/adapters/vitest.config.ts`                                                                                                                                     |
| CI & gates   | `adapters` job with PostgreSQL 16, MySQL 8.4 and MongoDB 7 services runs coverage and uploads the artifact into the coverage gate; typecheck matrix includes the package; gate scripts discover the new package and consumer checklist lists all four entry points          | `.github/workflows/ci.yml`, `scripts/coverage-gate.mjs`, `scripts/check-package.mjs`, `e2e/tests/consumer-checklist.test.ts`, `docs/user-guide/consumer-checklist.md`, `docs/user-guide/engine-adapters.md` |

### Acceptance

| Criterion          | Result                                                                                                                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| codec suite        | 4 / 4 cases green                                                                                                                                                                                                                                                                |
| PostgreSQL adapter | 28 / 28 cases green locally against PostgreSQL 16 (24 conformance + 4 lifecycle); `postgres.ts` 100 / 100 / 100 / 100                                                                                                                                                            |
| MySQL adapter      | 28 / 28 cases green locally against MySQL 8.4 (24 conformance + 4 lifecycle); `mysql.ts` 100 / 100 / 100 / 100                                                                                                                                                                   |
| MongoDB adapter    | 27 / 27 cases green locally against MongoDB 7 (24 conformance + 3 lifecycle); `mongodb.ts`, `base.ts`, `codec.ts` 100 / 100 / 100 / 100                                                                                                                                          |
| consumer checklist | `test:consumer-checklist` 5 / 5 and `test:artefact` 15 / 15 green after building the package                                                                                                                                                                                     |
| static gates       | `check:gates` 7 packages / 10 turbo tasks; `check:docs-api`, `check:doc-examples`, `check:public-types`, `check:script-bins`, `check:english`, `check:esm-require`, `check:neutrality`, `check:dependency-closure`, `lint`, `format:check`, `typecheck`, `typecheck:tests` green |
| local preflight    | 21 / 21 steps on the clean commit (to be confirmed)                                                                                                                                                                                                                              |
| CI run             | 58 jobs green — to be backfilled after the push                                                                                                                                                                                                                                  |

### Residue

`@agentix-e/db-adapters` is not yet in a mutation target; adding it to the
mutation instrument is the next quality step. The SQL adapters limit keys to 512
characters, and MongoDB restore replaces documents without a replica-set
transaction, which hosts needing all-or-nothing replacement must provide.
