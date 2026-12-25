/**
 * What the mutation gate is made of, per package.
 *
 * This file is data, not configuration: `stryker.config.mjs` at the repository
 * root selects one entry from it and hands the result to Stryker. The split
 * exists because the selection can throw (running Stryker without a target is a
 * mistake, not a default) while this table has to stay importable by
 * `scripts/check-gates.mjs`, which verifies every entry against the files on
 * disk.
 *
 * Paths are relative to the repository root, because that is the directory
 * Stryker is invoked from and therefore the directory it copies into its
 * sandbox. See `stryker.config.mjs` for why that matters.
 */

/** Settings every target shares. */
export const SHARED = {
  testRunner: "vitest",
  // Attribute each mutant to the tests that execute it, so a verdict costs the
  // tests that cover the line rather than the suite.
  coverageAnalysis: "perTest",
  reporters: ["clear-text", "progress", "json"],
  timeoutMS: 30_000,
  timeoutFactor: 2,
  tempDirName: ".stryker-tmp",
  cleanTempDir: true,
  // A mutant that runs at import time (a changed constant, a tweaked default)
  // executes before any test, so no test can be blamed for it. Running those is
  // the expensive, ambiguous half of the tool; they are reported as ignored with
  // that reason rather than counted as detected.
  ignoreStatic: true,
  // Directories that hold build output, not source: copying them into the
  // sandbox costs seconds per target and cannot change a verdict.
  ignorePatterns: ["**/dist", "**/coverage", "**/.turbo"],
  plugins: ["@stryker-mutator/vitest-runner"],
};

/**
 * One entry per package that ships a mutation gate.
 *
 * `mutate` is the list of files whose changes the suite must notice;
 * `testConfig` is the narrow vitest configuration that judges them. The two are
 * kept honest against each other by `check-gates`: a mutated file with no suite
 * behind it, or a suite that no mutated file needs, fails the gate.
 */
export const TARGETS = {
  node: {
    // These files decide what gets deleted, whether a backup can be
    // restored, which key material survives at all, which key a blob was sealed
    // with, whether a compliance window passed, whether evidence is tamper-evident
    // and when a maintenance window runs. These are the answers a green suite is
    // most expensive to be wrong about.
    mutate: [
      "packages/node/src/maintenance/impl/MaintenanceWindowScheduler.ts",
      "packages/node/src/backup/impl/RetentionPolicyEvaluator.ts",
      // The clamp behind every node duration decision. A mutant that widens the
      // comparison to >=, drops the watermark update, or caches the source once
      // would let a backwards step through every consumer at once.
      "packages/node/src/core/MonotonicClock.ts",
      // The manager that decides whether a backup exists at all, and the chain that
      // decides whether the audit trail proves itself. Both replaced a simulator this
      // iteration; the mutants are the reason the replacements are believed.
      "packages/node/src/backup/impl/BackupManager.ts",
      // The record that makes a snapshot outlive its process, and the bucket that can
      // hold one across processes. Both decide whether a backup exists tomorrow; the
      // mutants are what keeps that from being a claim about a class name.
      "packages/node/src/backup/impl/inventory.ts",
      "packages/node/src/backup/impl/FileSystemStorageBackend.ts",
      // IT-336: the object-store backend decides whether a backup artefact is written
      // with the right checksum, retried on a transient refusal, refused on a permanent
      // one, and read back across pages. Its tests stubbed `send`, so the defaults handed
      // to the SDK and the edges of the response were judged by no mutant until now.
      // IT-338: the directory artefact decides what a backup contains, refuses changed files
      // and escapes, and serializes restores into one directory. Its writer and reader were
      // exercised by round-trips; the failure arms and orderings are its real contract.
      "packages/node/src/backup/impl/backupArtifact.ts",
      // IT-337: the authorization engine decides who inherits what, which constraints
      // deny, how directives compose and when a cached resolution is invalidated.
      "packages/node/src/security/impl/RBACEngine.ts",
      "packages/node/src/audit/impl/auditChain.ts",
      // The anchor: the one file that decides whether a deleted prefix is a finding or
      // a pruned trail. Its mutants are why "the head is anchored" is a measurement.
      "packages/node/src/audit/impl/auditAnchor.ts",
      "packages/node/src/backup/impl/backupChain.ts",
      "packages/node/src/maintenance/impl/cron.ts",
      // IT-375: the maintenance executor decides what a VACUUM / ANALYZE / REINDEX
      // reports it did: compaction floors, the full-vacuum page bound, the target
      // match that decides which indexes are touched, and the dry-run shapes.
      "packages/node/src/maintenance/impl/InMemoryMaintenanceExecutor.ts",
      // IT-375: the retention window derivation decides how far back a log horizon
      // lets a restore reach, and the composition decides which backup policy is
      // handed to the evaluator — the two inputs to "what gets deleted when".
      "packages/node/src/backup/impl/retentionWindows.ts",
      "packages/node/src/backup/impl/retentionComposition.ts",
      // IT-375: the verifier decides whether a stored artefact is believed intact:
      // streamed chunk verification, size and digest checks, and the refusal paths
      // an operator relies on when a backup is not a backup.
      "packages/node/src/backup/impl/BackupVerifier.ts",
      // IT-376: the deadline decides when a probe answer is abandoned, the probe
      // factory decides which check answers when readiness or startup is absent,
      // the rate limiter decides when a key is refused work, and the memory guard
      // decides whether a protected task runs at all. Four files, one question:
      // when does work stop or never start.
      "packages/node/src/health/impl/ProbeTimeout.ts",
      "packages/node/src/health/impl/ComponentProbe.ts",
      "packages/node/src/security/impl/InMemoryRateLimiter.ts",
      "packages/node/src/memoryguard/impl/InMemoryMemoryGuard.ts",
      // IT-377: the health verdict decides whether a node stays in rotation and
      // the circuit breaker decides when calls to a failing dependency stop.
      "packages/node/src/health/impl/HealthOrchestrator.ts",
      "packages/node/src/circuitbreaker/impl/InMemoryCircuitBreaker.ts",
      // IT-377: the certificate monitor decides when an expiry warning is
      // delivered, and the in-memory watcher decides when a config change
      // handler is invoked.
      "packages/node/src/security/impl/InMemoryCertMonitor.ts",
      "packages/node/src/configwatcher/impl/InMemoryConfigWatcher.ts",
      // IT-378: the alert rule manager decides when an alert is suppressed or
      // fires, the quota manager decides which read or write is refused, the
      // SLA collector decides whether a window was met, and the security
      // compliance scorer decides what a compliance score counts.
      "packages/node/src/monitor/impl/InMemoryAlertRuleManager.ts",
      "packages/node/src/monitor/impl/InMemoryResourceQuotaManager.ts",
      "packages/node/src/slacollector/impl/InMemorySLACollector.ts",
      "packages/node/src/security/impl/InMemorySecurityCompliance.ts",
      // IT-379: the OTEL bridge that refuses signals after shutdown and records
      // spans at start, the W3C context that validates and propagates span
      // identity, the logger that resolves overloads and evicts oldest entries,
      // and the registry that aggregates counters, gauges and histograms.
      "packages/node/src/otel/impl/InMemoryOTELBridge.ts",
      "packages/node/src/observability/impl/W3CTraceContext.ts",
      "packages/node/src/logger/impl/InMemoryLogger.ts",
      "packages/node/src/metrics/impl/MetricsRegistry.ts",
      // IT-380: the trainer that turns metrics into tuning recommendations and the
      // v0.1 chaos engine that records faults. A mutant here widens a threshold edge
      // (cpu > 0.7 as >=), narrows the confidence bar, drops the reason text, marks
      // the wrong history record, decrements the fault counter, or stops resolve
      // from deleting — each one a tuning or chaos decision an operator would read
      // back and believe.
      "packages/node/src/autotuner/impl/InMemoryAutoTuner.ts",
      "packages/node/src/chaosengine/impl/InMemoryChaosEngine.ts",
      "packages/node/src/autoscaler/impl/InMemoryAutoScaler.ts",
      "packages/node/src/rollingupgrade/impl/RollingUpgradeOrchestrator.ts",
      // IT-394: the scheduler that turns one slot upgrade into register → load →
      // drain → retire, the lease it drives, and the controller that owns one live
      // rollout per node. A mutant in any of them flips a phase, retires a version
      // that still has references, or loses a failed plan from the status view.
      "packages/node/src/extension/ExtensionRegistry.ts",
      "packages/node/src/extension/ExtensionUpgradeOrchestrator.ts",
      // IT-395: the manifest watcher that turns a shared release file into slot
      // upgrades. A mutant here stops following the declared version, applies an
      // unchanged or invalid manifest, or loses the slot outcome an operator reads.
      "packages/node/src/extension/ExtensionReleaseWatcher.ts",
      // IT-396: the lifecycle manager, the default npm downloader, the resource
      // tracker and the rollout coordinator. A mutant in any of them admits a
      // hook out of order, releases a scope in the wrong order, trusts an
      // unverified tarball, sends a credential across origins, or promotes a
      // rollout before the policy is satisfied.
      "packages/node/src/extension/ExtensionDownloader.ts",
      "packages/node/src/extension/ExtensionResourceTracker.ts",
      "packages/node/src/extension/ExtensionRolloutCoordinator.ts",
      "packages/node/src/extension/ExtensionLifecycleManager.ts",
      "packages/node/src/rollingupgrade/impl/RollingUpgradeController.ts",
      "packages/node/src/security/impl/KeyRotationManager.ts",
      "packages/node/src/audit/impl/FileAuditStore.ts",
      "packages/node/src/audit/impl/DurableFileSystem.ts",
      "packages/node/src/security/impl/RotationAuditor.ts",
      "packages/node/src/security/impl/AuditLogManager.ts",
      "packages/node/src/security/impl/KeyManager.ts",
      "packages/node/src/security/impl/EnvelopeEncryptionProvider.ts",
      "packages/node/src/security/impl/AES256GCMEncryptionProvider.ts",
      // IT-216: the three governance/experiment services shipped in IT-214 and
      // IT-215 arrived with 100 % line and branch coverage and no mutation gate,
      // which is the one combination this repository does not accept: a branch
      // that is *executed* is not a branch that is *judged*. Each of these files
      // decides something an operator would notice — whether a view policy applies
      // to a column, whether a quota refuses a write, whether a run is retained
      // after a newer one finishes — and every one of those decisions is a
      // comparison a mutant can invert without moving a coverage number.
      "packages/node/src/governance/impl/ViewPolicyRegistry.ts",
      "packages/node/src/governance/impl/QuotaTree.ts",
      "packages/node/src/governance/impl/JsonFileStore.ts",
      "packages/node/src/experiment/impl/ExperimentRunner.ts",
      // The ports are the seam an engine plugs into; `blameCaller` is the one
      // function that decides whether a refusal is the caller's fault (400) or the
      // node's (500). A mutant there turns a client mistake into an incident.
      "packages/node/src/control/adapters.ts",
      // IT-249: the one file allowed to compare contract identity. Its mutants are the
      // reason "a tie is refused" is a measurement rather than a comment: invert a key,
      // drop the epoch check, or sort by nothing and the suite has to notice. The rest
      // of the contract surface — `host.ts`, `ExtensionContext.ts` — is the next target,
      // not this one: it needs killer suites written against survivors, not thresholds
      // lowered to accommodate them.
      "packages/node/src/contract/adjudicator.ts",
      // IT-2026-12-10c: the rest of the contract surface the adjudicator exists to
      // serve. `provider.ts` is where a decision becomes a resolution — it answers
      // `get()`, stamps rows with the host's epoch, and turns each refusal into a
      // typed error a caller can catch. `catalog.ts` and `trace.ts` are the two
      // records an operator reads back: one says what the deployment declared, the
      // other what it decided and in what order. `host.ts` and `ExtensionContext.ts`
      // are the boot path that binds an offer to both consumers, and `copy-evidence.ts`
      // is the probe that decides whether an installed copy is the copy the manifest
      // named. Every one of them is a comparison a mutant can invert while the suite
      // stays green, which is the definition of a file this gate exists for.
      "packages/node/src/core/provider.ts",
      "packages/node/src/contract/catalog.ts",
      "packages/node/src/contract/trace.ts",
      "packages/node/src/extension/host.ts",
      "packages/node/src/extension/ExtensionContext.ts",
      // IT-274: the half of the import guard that is decided at resolution. A mutant
      // there is not a wrong sentence — it is an extension that loads and builds a second
      // registry, and the suite has to notice that the reach happened rather than that the
      // message changed.
      "packages/node/src/extension/reach-guard.ts",
      "packages/node/src/health/copy-evidence.ts",
      // IT-354..IT-357 / IT-372: the audit projection vocabulary port, the shared
      // condition language, the host-supplied tenancy vocabulary primitive and the
      // storage backend conformance suite. A mutant here is a projection digest that
      // ignores a vocabulary change, a condition comparator that flips a missing
      // attribute to true, a vocabulary that accepts a malformed row, or a
      // conformance check that passes a backend which drops a prefix or fails to
      // replace bytes. The host compatibility modules are removed by issue #24, so
      // the primitive is the only tenancy target left.
      "packages/node/src/auth/identity/ConditionLanguage.ts",
      "packages/node/src/auth/identity/TenancyVocabulary.ts",
      "packages/node/src/auth/identity/DecisionEngine.ts",
      "packages/node/src/backup/conformance/StorageBackendConformance.ts",
      // IT-328: the tenant observability projections the control plane answers
      // from. A filter that drops a status case or a summary that miscounts is a
      // management-plane answer that looks plausible and is wrong, which is what
      // the mutant is here to notice.
      "packages/node/src/control/tenancy.ts",
      // IT-352: the fail-closed SSO verification surface. Each of these files decides
      // whether a token is accepted, which key signed it, when a JWKS refresh happens,
      // what a claim becomes in a decision subject, and whether an identity block is
      // valid before it enters an audit entry. A mutant that flips a comparison is an
      // authentication bypass or a silent identity change, not a wrong sentence.
      "packages/node/src/auth/sso/SsoVerifier.ts",
      "packages/node/src/auth/sso/SsoJwks.ts",
      "packages/node/src/auth/sso/ClaimProjection.ts",
      "packages/node/src/auth/sso/AuditIdentity.ts",
      // IT-388: the SAML 2.0 assertion verifier, metadata trust anchor and XML
      // safety helpers. A mutant that skips signature placement binding, accepts
      // a signature outside the signed element, widens a condition window,
      // trusts an assertion-embedded certificate or drops a replay refusal is an
      // authentication bypass, not a wrong sentence.
      "packages/node/src/auth/saml/SamlVerifier.ts",
      "packages/node/src/auth/saml/SamlMetadata.ts",
      "packages/node/src/auth/saml/SamlXml.ts",
    ],
    testConfig: "packages/node/vitest.mutation.config.ts",
    concurrency: 4,
    thresholds: { high: 92, low: 88, break: 86 },
  },
  cluster: {
    // The only component whose failure mode is silent corruption of the log, and
    // the one place a "green" suite can be green for the wrong reason — plus the
    // four assemblers, which decide which member leaves, which batch runs and
    // which partition is emitted. A mutant there is not a wrong number on a
    // graph: it is a group that loses quorum or a partition that only exists on
    // one side.
    mutate: [
      "packages/cluster/src/consensus/storage/SqliteStorage.ts",
      // The wire. `RaftTcpTransport.ts` is the component every ordering claim in
      // this repository stands on: the log's order, the CDC consumer's write order,
      // and the acknowledgement protocol all assume that the frames of one peer
      // arrive in the order they were submitted. Iteration 70 found two ways it did
      // not — a compression callback on the way out, a re-entrant decoder on the
      // way in — and the suite that catches them is not the suite that was judging
      // any other file here.
      "packages/cluster/src/consensus/transport/RaftTcpTransport.ts",
      // One clamp under every clamped cluster duration — leases, failover,
      // retention and the Raft liveness chain. A survivor here invalidates all
      // of them, so the primitive is judged directly rather than by inference.
      "packages/cluster/src/consensus/helpers/MonotonicClock.ts",
      "packages/cluster/src/assemblers/membership/quorum.ts",
      "packages/cluster/src/assemblers/scaling/ClusterScalingExecutor.ts",
      "packages/cluster/src/assemblers/rollout/ClusterRolloutPlanner.ts",
      "packages/cluster/src/assemblers/chaos/RaftFaultTranslator.ts",
      // The fencing decision. Three comparisons decide whether a partitioned
      // primary's write lands: `<` reversed admits every stale token, `>` widened to
      // `>=` refuses the current primary's retry, and `initial` dropped re-admits the
      // old primary after a restart. Coverage sees all three executed; only a
      // mutant shows whether a test would have objected.
      "packages/cluster/src/consensus/fencing/FencingToken.ts",
      // IT-102: the three decision files of P3-86. A reversed epoch comparison,
      // a replay that executes again, or a decision that reports the wrong
      // replica must be caught by a mutant, not only by a coverage line.
      "packages/cluster/src/consensus/routing/LogicalPrimaryResolver.ts",
      "packages/cluster/src/consensus/idempotency/Idempotency.ts",
      // IT-104: the composition root that turns a swallowed listener failure into
      // a health verdict. A mutant that drops the timestamp, ignores the source,
      // or never records the failure must be caught by a mutant, not only coverage.
      "packages/cluster/src/observability/ClusterHealth.ts",
      // IT-209: the three control assemblers. These files decide what an operator
      // is shown — which faces exist, which queue they add up to, which checkpoint
      // a drill counted — and every one of them reads a live object, so a wrong
      // field is a wrong answer about a running cluster rather than a wrong number
      // on a chart. A survivor here is a page that reports the wrong group.
      // IT-394: the two bridge files between a rolling-upgrade plan and cluster
      // topology — the planner that caps batches at the quorum budget and the health
      // check that demands a voter majority and a leader.
      "packages/cluster/src/assemblers/rollout/ClusterBatchPlanner.ts",
      "packages/cluster/src/assemblers/rollout/QuorumHealthCheck.ts",
      // IT-395: the live Raft profile over those two bridges. A mutant here names a
      // member wrongly, counts a learner as a voter, or treats unknown majority
      // evidence as quorum held.
      "packages/cluster/src/assemblers/rollout/ClusterRollingUpgrade.ts",
      "packages/cluster/src/assemblers/control/StatusControlPort.ts",
      "packages/cluster/src/assemblers/control/FacesControlPort.ts",
      "packages/cluster/src/assemblers/control/ClusterControlPort.ts",
      // IT-276: the decision layer. A mutant here is not a slower answer: a flipped
      // expectation admits the grant that should have lost, a canonicalisation that
      // stops sorting refuses a write that matches, and a framing that drops the
      // register restores an empty budget after a snapshot. Each of those is a 180
      // that no other suite in this repository can see.
      "packages/cluster/src/consensus/decisions/DecisionCommand.ts",
      "packages/cluster/src/consensus/decisions/DecisionRegister.ts",
      "packages/cluster/src/consensus/decisions/DecisionReplica.ts",
      "packages/cluster/src/consensus/decisions/RaftDecisionLog.ts",
      // IT-341: the replicated artifact registry. A mutant here is a manifest that
      // disagrees with its bytes (a base64 decoder that drops characters instead of
      // refusing them, a size check that accepts a mismatch, a `stored` computed from the
      // proposer instead of the register), a snapshot that loses the registry after the
      // log is compacted, or a store that lets a follower order a write.
      "packages/cluster/src/tiering/ArtifactCommand.ts",
      "packages/cluster/src/tiering/ArtifactRegister.ts",
      "packages/cluster/src/tiering/ArtifactReplica.ts",
      "packages/cluster/src/tiering/ClusterArtifactStore.ts",
      // IT-342: the replicated audit register. A mutant here is a chain sealed over the
      // wrong previous link, an LSN assigned out of order, a duplicate key that appends a
      // second event, a stale epoch accepted, a causal parent that was never committed,
      // a snapshot that restores a trail it cannot verify, or a verifier that reports ok
      // over a damaged trail.
      "packages/cluster/src/audit/AuditCommand.ts",
      "packages/cluster/src/audit/AuditRegister.ts",
      "packages/cluster/src/audit/AuditReplica.ts",
      "packages/cluster/src/audit/ClusterAuditTrail.ts",
      // IT-344: the read-model projection and the external anchor witness. A mutant here
      // is an unknown operation that creates its own label instead of folding into
      // `other`, a projection that skips the barrier, a digest that leaves out the
      // domain separator, a witness that accepts a re-signed position or a rollback, or
      // a publisher that writes a head from a trail that did not verify.
      "packages/cluster/src/audit/AuditProjection.ts",
      "packages/cluster/src/audit/AuditAnchors.ts",
      // IT-281: the record a leader lease is argued from. `quorumWithin` is the same
      // arithmetic as `hasQuorum` with the window as an argument, and the argument is the
      // whole safety property: a `>=` that becomes `>` counts an answer at exactly the
      // window's edge as contact, a dropped `needed <= 0` refuses a cluster of one, and a
      // loop that stops counting early makes a four-member cluster decide on one answer.
      // Every one of those is a stale read with better numbers, and no coverage line can
      // see the difference.
      "packages/cluster/src/consensus/core/QuorumWatchdog.ts",
      // IT-284: the resolver every read entry point consumes, and the error that names
      // which absence applies. A mutant here is a wrong dialect rather than a slow
      // answer: `engine` and `sql` swapped hands a SQL string to an opaque engine, the
      // order in `resolveReadPath` makes an installed handler bypassable, and a `!==`
      // that becomes `===` refuses every shard that could read. None of those is
      // visible to a coverage line, and all of them are a read answered by the wrong
      // party.
      "packages/cluster/src/consensus/core/ReadPath.ts",
      // IT-287: the fact a bounded-stale read is argued from. Every mutant here is a
      // wrong age rather than a wrong row: a margin that is not subtracted claims
      // freshness the evidence does not support, a `<=` that becomes `<` makes a
      // repeated heartbeat stale, `index < current.index` becoming `<=` lets an older
      // leader rewind the proof, and a floor that is not applied leaves a deployment
      // able to configure a margin below one round trip. None of them changes a row;
      // all of them change whether the number in the witness is true.
      "packages/cluster/src/consensus/core/ClosedTimestamp.ts",
      // IT-370: the engine-neutral adapter between an IStorageEngine and a Raft replica.
      // A mutant here is a replayed entry that doubles a write, an envelope whose CRC or
      // boundary index is dropped, or a failed restore that lets applies continue over a
      // hole — each of which is silent corruption rather than a wrong number.
      "packages/cluster/src/engines/EngineBackedReplica.ts",
      // IT-371: the routing decision for a follower write. A mutant here proposes
      // on the wrong node, drops the entry instead of refusing, or invokes the
      // engine's forward callback twice — each is a lost or doubled write.
      "packages/cluster/src/engines/EngineWriteRouter.ts",
    ],
    testConfig: "packages/cluster/vitest.mutation.config.ts",
    // Raised with the assemblers rather than lowered around them. Every file in
    // this target measured above 94 % on its last run — `SqliteStorage.ts` 94.26 %,
    // `ClusterRolloutPlanner.ts` 94.03 %, the other three at 100 % — so 86 is the
    // floor those numbers support, and it is the floor the assemblers were held to
    // when they lived in the operations target. Merging them into a target that
    // broke at 70 would have been a quiet 16-point relaxation of their gate.
    concurrency: 4,
    thresholds: { high: 92, low: 88, break: 86 },
  },
  federation: {
    // The transport is where a refusal and a failure look alike from the outside,
    // and the confirmation frame is the only thing that can tell them apart.
    mutate: [
      "packages/federation/src/transport/TcpSecureTransport.ts",
      "packages/federation/src/replication/cdcAck.ts",
      // The clamp behind the silence and dedup windows. A survivor here would
      // leave both detectors looking correct while a backwards step disables
      // them, so the shared primitive is judged alongside its consumers.
      "packages/federation/src/core/MonotonicClock.ts",
      // The epoch ledger is four comparisons and a watermark, and every one of them
      // is a decision an operator would notice: `>` reversed refuses a rebuilt
      // datacenter for ever, `===` widened to `>=` lets the stale frame through,
      // and a watermark lowered on refusal makes every later frame stale too.
      "packages/federation/src/replication/epoch.ts",
      // The control plane: anti-entropy, heartbeats and bootstrap. Every file here
      // is a state machine whose wrong answers are silent — a sequence compared
      // with `>=` reports an interval as a duplicate so the detector never sees a
      // silence, a chunk index compared with `!==` accepts a gap, and a bucket
      // named from the entries rather than from the key hashes to a tree that
      // agrees with itself. Coverage sees none of that; a surviving mutant is the
      // only evidence the tests do.
      "packages/federation/src/replication/AntiEntropy.ts",
      "packages/federation/src/replication/antientropyFrames.ts",
      // The rule the three codecs used to state separately: what an object, a
      // count, a clock and an entry are on the wire. Judged here because this is
      // where a frame that accepts `"5"` for a sequence number is decided, and
      // because three copies of a rule is three places to forget one.
      "packages/federation/src/replication/wire.ts",
      "packages/federation/src/replication/bootstrapFrames.ts",
      "packages/federation/src/core/AntiEntropyProtocol.ts",
      "packages/federation/src/core/HeartbeatProtocol.ts",
      "packages/federation/src/core/heartbeatFrame.ts",
      "packages/federation/src/core/SnapshotBootstrap.ts",
      "packages/federation/src/core/DCSplitBrainDetector.ts",
      // IT-277: the decision router and the wire it speaks. A mutant here is a budget
      // that stops being one: a ring built in arrival order routes a key to two owners,
      // a refusal that does not name the site sends the retry to the wrong datacenter,
      // `expectPresent` dropped turns the first decision on a key into a comparison
      // against `null`, and a reply accepted without `valuePresent` makes a comparison
      // lost to absence indistinguishable from one lost to a value — the retry then
      // computes against nothing and grants a fresh 60.
      // IT-278: the move. A mutant here is a key that stops existing at the moment its
      // ownership changes — a quiesce and an adopt whose order is swapped copies a value
      // that may still be changing, a rollback that is skipped turns a refused move into
      // an outage, and a rollback whose failure is reported as the adopt's failure is the
      // page that says "retry" when the budget is being served by nobody.
      "packages/federation/src/decisions/DecisionMigration.ts",
      "packages/federation/src/decisions/RoutedDecisionLog.ts",
      "packages/federation/src/decisions/RemoteDecisionLog.ts",
      // IT-103: the composition-root guard. A capability check widened to let a
      // simulator through, or a refusal that names the wrong engine, is a silent
      // deployment that replicates nothing — exactly the bug P3-84 closes.
      "packages/federation/src/composition/createCDCPipeline.ts",
      // IT-343: the carriage of audit envelopes and artifacts across datacenters. A mutant
      // here accepts a stale home or epoch, lets a forked LSN into the mirror, treats a
      // refused send as delivered, or drops the strict wire validation that keeps a
      // malformed record out of the mirror.
      "packages/federation/src/carriage/CarriedRecord.ts",
      "packages/federation/src/carriage/CarriageFence.ts",
      "packages/federation/src/carriage/CarriageInbox.ts",
      "packages/federation/src/carriage/CarriageRelay.ts",
      // IT-370: the engine-neutral consumer seam. A mutant here is an entry rewritten
      // instead of handed through unchanged, a remote timestamp observed after the
      // callback instead of before it, or a rejected callback turned into a resolved write.
      "packages/federation/src/integration/CallbackFederationConsumer.ts",
    ],
    testConfig: "packages/federation/vitest.mutation.config.ts",
    concurrency: 2,
    thresholds: { high: 85, low: 75, break: 70 },
  },
};

/**
 * Select one shard of a target's mutated files.
 *
 * `MUTATION_SHARD` is `<index>of<count>` (for example `1of2`), or unset/`all`
 * for the whole list. The CI matrix sets one shard per node leg so a single job
 * stays comfortably under its sixty-minute cap instead of spending 45 of them
 * on the whole target. The split interleaves the ordered list, so each shard
 * draws from every module rather than one carrying all the slow suites.
 */
export function shardMutate(mutate, shard = process.env.MUTATION_SHARD) {
  if (!shard || shard === "all") return mutate;
  const match = /^([1-9]\d*)of([1-9]\d*)$/.exec(String(shard));
  if (!match) {
    throw new Error(
      `MUTATION_SHARD must look like "1of2" or "all", received "${shard}".`,
    );
  }
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 2 || index > count) {
    throw new Error(
      `MUTATION_SHARD "${shard}" needs count >= 2 and index <= count.`,
    );
  }
  const selected = mutate.filter(
    (_, position) => position % count === index - 1,
  );
  if (selected.length === 0) {
    throw new Error(
      `MUTATION_SHARD "${shard}" selected no files out of ${mutate.length}.`,
    );
  }
  return selected;
}

/** The Stryker configuration for one target. */
export function configFor(target, env = process.env) {
  const entry = TARGETS[target];
  if (!entry) {
    throw new Error(
      `Unknown mutation target "${target}". Known targets: ${Object.keys(TARGETS).join(", ")}.`,
    );
  }
  return {
    ...SHARED,
    vitest: { configFile: entry.testConfig, related: true },
    mutate: shardMutate(entry.mutate, env.MUTATION_SHARD),
    concurrency: entry.concurrency,
    thresholds: entry.thresholds,
    jsonReporter: { fileName: `reports/mutation/${target}.json` },
  };
}
