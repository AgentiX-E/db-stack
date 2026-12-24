import { defineConfig } from 'vitest/config';
import baseConfig from './vitest.config';

/**
 * Configuration for the mutation suite.
 *
 * The transport's tests are the ones that can judge a mutant in it: the unit
 * file, the lifecycle file and the TLS fault-injection suite, which is what
 * catches a change that breaks the refusal path rather than the happy path.
 * The delivery file is the fourth: it asserts the wire frame field by field and
 * drives the configuration refusals, which is where the transport's decisions
 * are made rather than reported.
 */
const base = baseConfig as unknown as {
  test: Record<string, unknown> & { coverage?: Record<string, unknown> };
};

export default defineConfig({
  ...(baseConfig as Record<string, unknown>),
  test: {
    ...base.test,
    // The last file is the acknowledged-delivery suite: the confirmation frame is
    // the other half of "did it arrive", so its cases judge the transport's mutant
    // neighbours as well as their own.
    include: [
      'src/transport/TcpSecureTransport.test.ts',
      'src/transport/TcpSecureTransport.lifecycle.test.ts',
      'src/transport/TcpSecureTransport.delivery.test.ts',
      // 3.1.0: PEM CRL enforcement and live TLS material rotation.
      'src/transport/TcpSecureTransport.crl.test.ts',
      'src/transport/__tests__/IT161-tls-verify-passthrough.test.ts',
      'src/__tests__/chaos/tls-fault-injection.test.ts',
      'src/replication/ExactlyOnceCDCPipeline.ack.test.ts',
      // Two suites for the epoch ledger: the unit file judges the comparisons and
      // the watermark, and the manager file judges what a refusal does to a frame,
      // an apply and a dedup id. Without them every mutant in the ledger is reported
      // with no coverage at all — a decision file scored zero because nothing was
      // asked to judge it, which is the opposite of what a mutation gate is for.
      'src/replication/epoch.test.ts',
      'src/core/FederationManager.epoch.test.ts',
      // The control plane (IT-90). Its decisions are invisible when they are
      // wrong: a heartbeat sequence compared with `>=` reports every interval as a
      // duplicate so the detector never sees a silence, a chunk index compared
      // with `!==` accepts a gap, and a Merkle bucket named from the entries
      // rather than from the key hashes to a tree that agrees with itself. These
      // files are the only ones that can judge those mutants; without them every
      // one of them is reported with no coverage at all.
      'src/replication/AntiEntropy.test.ts',
      'src/replication/AntiEntropy.branches.test.ts',
      // Two more suites judge the same file, and before IT-216 neither one was
      // asked: `order.test.ts` drives the frame ordering a mutant can reverse,
      // and `i21-crdt-convergence.test.ts` is the only case that runs a merge far
      // enough to reach the conflict path. A mutant they kill was being reported
      // as a survivor — a survivor is a claim that nothing objected, and here the
      // objection was in a file the run never loaded.
      'src/replication/AntiEntropy.order.test.ts',
      // IT-219: the cases written against this file's survivors. What a node
      // publishes (range, depth), the order the file imposes on a store that has
      // none, and the three things its digest promises the wire. Without this
      // file the standing fixture sorts its own answers, so every `sort` in the
      // implementation is unobservable and every `lowest`/`highest` argument is
      // unfalsifiable.
      'src/replication/IT219-antientropy-mutants.test.ts',
      'src/__tests__/replication/i21-crdt-convergence.test.ts',
      'src/replication/antientropyFrames.test.ts',
      // IT-221: the codec is mostly refusals, and a suite that only decodes frames
      // this build produced asks none of them. Every row here breaks one field of
      // one frame — a digest with no root, a page that says "more" without naming
      // its last key — because that is what arrives from a peer that is older,
      // newer or wrong.
      'src/replication/IT221-antientropy-frame-refusals.test.ts',
      'src/replication/__tests__/IT157-empty-digest.test.ts',
      'src/replication/__tests__/IT160-ae-frame-wire-types.test.ts',
      'src/replication/bootstrapFrames.test.ts',
      // IT-222: the bootstrap codec's refusals, one broken field per row — a
      // chunk past the last chunk, a log position that is not a position, a
      // handoff with no entry. And the one field whose absence means "finished",
      // which a decoder that reads it the other way turns into a re-bootstrap
      // loop no counter would report as an error.
      'src/replication/IT222-bootstrap-frame-refusals.test.ts',
      'src/core/heartbeatFrame.test.ts',
      // IT-260: the wire. Three decoders carried the same validation, so 52
      // survivors in this target were the same two findings counted three times:
      // a clause `Number.isInteger` already answered, and a rule never asked with
      // a value of the wrong type. This file asks the rule once, where it now
      // lives, and asks it with text where a number was expected.
      'src/replication/IT260-the-wire-refusals.test.ts',
      // IT-264: the four questions the run asked and nobody answered — a `null`
      // body that `typeof` calls an object, a tree node with one child, a sweep
      // timer that must not hold the process open, and the strategy name the
      // anti-entropy path hands the resolver.
      'src/replication/IT264-the-edges-of-a-bucket.test.ts',
      // IT-224: the one infinity JSON *text* can carry and `JSON.stringify`
      // cannot write. The unit file builds its broken frames with
      // `JSON.stringify`, which turns `Infinity` into `null` — an input the
      // `typeof` clause refuses by itself, so the finiteness clause was never
      // the thing being asked. `{"sentAt":1e999}` parses to `Infinity`; with the
      // two clauses joined by `&&` that frame decodes, and a send time of
      // `Infinity` makes `now - lastSeen > timeout` false for ever, so the peer
      // can never be declared silent.
      'src/core/IT224-heartbeat-frame-finitude.test.ts',
      'src/core/AntiEntropyProtocol.test.ts',
      // The read half of the protocol: 163 mutants in `AntiEntropyProtocol.ts`
      // were reported with no coverage at all while this suite exercised them, so
      // the file was scored at 41 % for a reason that had nothing to do with its
      // tests. No coverage is not a weak verdict; it is the absence of one.
      'src/core/IT191-antientropy-reads.test.ts',
      // IT-220: the protocol's own survivors. Its defaults (a shard name, a
      // five-second budget applied as `&&` and therefore as one millisecond), its
      // schedule (two starts, a stop, an interval of zero, a handle with no
      // `unref`), its status page (every count a `+=` whose mutant subtracts) and
      // its page boundaries. The unit suite drives the sweep; these cases drive
      // the promises the sweep makes to the process around it.
      'src/core/IT220-antientropy-protocol-mutants.test.ts',
      'src/core/HeartbeatProtocol.test.ts',
      'src/core/IT165-out-of-order-sentat.test.ts',
      // IT-223: the protocol's own survivors. Its unit suite asserts that a beat
      // happened; these cases ask what the beat carries (one body, one sequence,
      // this node in it), what a refused send does to the status page, what two
      // starts and a stop do to the schedule, and — the one the file exists for —
      // whether the detector ever hears an accepted frame. `receiveHeartbeat` as
      // a no-op is a liveness signal that reaches every counter and no decision.
      'src/core/IT223-heartbeat-protocol-mutants.test.ts',
      'src/core/SnapshotBootstrap.test.ts',
      // IT-225: the two things a resume cursor can still do — a chunk index
      // written as text and one that overflowed into `Infinity`. The suite that
      // judged the file was strong about what a cursor may *say* and silent about
      // the type of the number, so a string index travelled into the request frame
      // (refused by the sender, so the transfer never starts) and `1e999` was
      // accepted by the `||` that is not the same operator as `&&`. And one that
      // is not about the cursor at all: `persistResume` on a node that keeps no
      // cursor file must not write one, fail, and report the failure beside a
      // transfer that succeeded.
      'src/core/IT225-snapshot-bootstrap-cursor.test.ts',
      'src/core/__tests__/IT154-per-transfer-handoff.test.ts',
      'src/core/DCSplitBrainDetector.branches.test.ts',
      // The detector's remaining three suites. `branches` alone left 100 of its
      // 210 mutants alive; `divergence` drives the pairwise chain comparison,
      // `monotonic` the injected clock, and the two IT cases the winner tie-break
      // — every one of them a decision the file is only as good as.
      'src/core/DCSplitBrainDetector.divergence.test.ts',
      'src/core/DCSplitBrainDetector.monotonic.test.ts',
      'src/core/IT150-dcsplitbrain-tiebreak.test.ts',
      'src/core/IT164-split-brain-injected-clock.test.ts',
      // IT-216: the cases written against this file's survivors. The detector's
      // other twenty-two verdicts (which datacenter wins, what a resolution
      // deletes, what `stop()` forgets) live here, because a killer the run does
      // not load is a killer only in its author's opinion.
      'src/core/IT216-dcsplitbrain-mutants.test.ts',
      // IT-228: `stop()` and the timer it may not own. The detector and the
      // heartbeat protocol are the two classes here that hold an interval, and
      // `clearInterval(null)` is invisible in Node and visible to a timer seam
      // that keeps books — the same ask that killed the guard in IT-223.
      'src/core/IT228-detector-timer.test.ts',
      'src/core/FederationManager.protocols.test.ts',
      // Judges the IT-103 composition-root guard.
      'src/composition/createCDCPipeline.test.ts',
      // IT-227: the refusal as an object rather than as a sentence. `/CDCEngine/`
      // is satisfied by the word `ICDCEngine` in the advice, and
      // `/ExactlyOnceCDCPipeline/` by the copy hard-coded inside the message
      // template, so the component, the class name and the engine name were each
      // free to be empty. And a *function* that carries the simulator hook is a
      // simulator, which is the half of the predicate nothing asked about.
      'src/composition/IT227-composition-refusal-identity.test.ts',
      // IT-277: the decision layer. Two files, judged by the two suites that assert the
      // properties it exists for — placement that does not depend on the order a
      // deployment listed its sites, a refusal that names the site, and presence stated
      // on the wire in both directions.
      'src/decisions/__tests__/RoutedDecisionLog.test.ts',
      'src/decisions/__tests__/RemoteDecisionLog.test.ts',
      // IT-278: the move, judged by the suite that fails it four different ways — a failed
      // quiesce that must move nothing, an adopt that must be rolled back, a rollback that
      // fails and must be reported as an outage, and a retry that must be the same move.
      'src/decisions/__tests__/DecisionMigration.test.ts',
      // IT-119: judges the clamp itself, not only its consumers.
      'src/core/MonotonicClock.test.ts',
      // IT-242: derived, not curated. Every unit-level suite in this package that
      // imports a file in `mutation/targets.mjs` — `check:gates` computes this set
      // and fails when a new one is left out, so a suite that objects cannot be
      // missing from the run that reports the number.
      'src/__tests__/unit/i18-multi-active.test.ts',
      'src/assemblers/control/FederationControlPort.test.ts',
      'src/core/CatastrophicFailoverManager.monotonic.test.ts',
      'src/core/CatastrophicFailoverManager.recovery.test.ts',
      'src/core/FederationManager.branches.test.ts',
      'src/core/FederationManager.inbound-ack.test.ts',
      'src/core/FederationOrchestrator.test.ts',
      'src/core/__tests__/IT154-heartbeat-respects-recover.test.ts',
      'src/replication/AckTracker.test.ts',
      'src/replication/ConvergenceAudit.test.ts',
      'src/replication/DedupRing.monotonic.test.ts',
      'src/replication/ExactlyOnceCDCPipeline.monotonic.test.ts',
      'src/replication/ExactlyOnceCDCPipeline.restart.test.ts',
      'src/replication/MultiLeaderReplication.ack.test.ts',
      'src/replication/MultiLeaderReplication.restart.test.ts',
      'src/storage/OutboxStore.monotonic.test.ts',
      // IT-343: the carriage codec, fence, mirror and outbox relay. The two unit suites
      // drive every refusal and delivery branch, and they are the only suites that can
      // judge the new files' mutants — without them Stryker reports NoCoverage.
      'src/__tests__/unit/IT343-carriage-records.test.ts',
      'src/__tests__/unit/IT343-carriage-relay.test.ts',
      // IT-370: the engine-neutral consumer seam and the only suite that judges it.
      'src/integration/CallbackFederationConsumer.test.ts',
    ],
    exclude: [],
    // Derived from this suite's own measurement (2026-11-18): 90 cases in four
    // files, the slowest a single 2 479 ms (`chaos/tls-fault-injection`, which
    // injects a delay on purpose), the next 5 ms. Four times the worst case is
    // 9 916 ms, rounded up to 10 s and kept below the 30 s runner cap. The base
    // config's 180 s never applied here: Stryker abandons a mutant long before a
    // test timeout that large can fire, so the timeout column would report the
    // runner giving up rather than a test objecting.
    testTimeout: 10_000,
    hookTimeout: 10_000,
    coverage: { ...base.test.coverage, enabled: false },
  },
});
