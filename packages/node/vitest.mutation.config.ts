import { defineConfig } from 'vitest/config';
import baseConfig from './vitest.config';

/**
 * Configuration for the mutation suite.
 *
 * Stryker judges one mutant at a time, so the test set behind it has to be
 * narrow enough that a verdict costs seconds rather than minutes: the whole
 * suite is nearly 3 000 cases, and a dry run of that would spend minutes before
 * the first mutant was generated. This config names exactly the suites that
 * exercise the files in `mutation/targets.mjs`'s `mutate` list. A suite listed
 * here that does not import a mutated file is not free: `perTest` has to run it
 * in the dry run and attribute nothing to it. When one grows, the other grows
 * with it — `check:gates` compares the two and fails if a mutated file has no
 * suite behind it.
 *
 * The base config pins a single thread to keep heap flat; mutation runs want the
 * opposite, because a mutant that hangs must not stall the other workers.
 * `pool: 'forks'` also gives each worker a clean module registry, which matters
 * when a mutant changes a module-level constant.
 *
 * The `cluster` assemblers were in this list while they lived under
 * `operations/packages/`; they now sit in `cluster/src/assemblers/` and are
 * named by that package's own mutation config.
 */
const base = baseConfig as unknown as {
  test: Record<string, unknown> & { coverage?: Record<string, unknown> };
};

export default defineConfig({
  ...(baseConfig as Record<string, unknown>),
  test: {
    ...base.test,
    include: [
      'src/maintenance/__tests__/*.test.ts',
      'src/backup/__tests__/RetentionPolicyEvaluator.test.ts',
      'src/backup/__tests__/AC57-retention-floors.test.ts',
      'src/backup/__tests__/AC59-retention-chains.test.ts',
      'src/backup/__tests__/BackupManager.test.ts',
      'src/backup/__tests__/BackupManager.survivors.test.ts',
      'src/backup/__tests__/AC94-inventory-survives-the-process.test.ts',
      'src/backup/__tests__/inventory.test.ts',
      'src/backup/__tests__/FileSystemStorageBackend.test.ts',
      'src/backup/__tests__/AC99-inventory-cost.test.ts',
      'src/backup/__tests__/AC101-what-no-record-names.test.ts',
      'src/backup/__tests__/AC102-a-chain-is-replayed.test.ts',
      'src/backup/__tests__/backupArtifact.test.ts',
      // IT-338: the directory artefact's format, refusals and one-restore-at-a-time guard.
      'src/backup/__tests__/IT264-one-restore-at-a-time.test.ts',
      // IT-338: the artefacts' survivor cases and the pause-gated three-restore queue.
      'src/backup/__tests__/IT338-artifact-residuals.test.ts',
      'src/backup/__tests__/AC62-backup-store-surface.test.ts',
      'src/backup/__tests__/AC65-retention-order-independence.test.ts',
      // IT-336: the configuration capture, checksum, backoff schedule, threshold and listing edges.
      'src/security/__tests__/i28-key-rotation.test.ts',
      'src/security/__tests__/i28-rotation-failure-modes.test.ts',
      'src/security/__tests__/InMemoryImpls.test.ts',
      'src/audit/__tests__/FileAuditStore.test.ts',
      'src/audit/__tests__/FileAuditStore.chaos.test.ts',
      'src/audit/__tests__/FileAuditStore.degradation.test.ts',
      // IT-333: the read guard's thrown-reader answer, the retention boundary,
      // the compression set emptied by close, and the sweeps' listed candidates.
      'src/audit/__tests__/IT333-file-audit-residuals.test.ts',
      'src/audit/__tests__/AC67-audit-facts-not-pages.test.ts',
      'src/security/__tests__/AC66-rotation-policy-contract.test.ts',
      'src/security/__tests__/AC68-retention-keeps-evidence.test.ts',
      'src/security/__tests__/AC69-rotation-audit-report-honesty.test.ts',
      'src/security/__tests__/AC70-audit-boundaries.test.ts',
      // IT-333: the salt/iteration refusals state their numbers and the unknown
      // severity sorts ahead of debug.
      'src/security/__tests__/IT333-security-residuals.test.ts',
      'src/security/__tests__/AC71-key-material-survives.test.ts',
      'src/security/__tests__/AC72-envelope-key-ownership.test.ts',
      'src/security/__tests__/AC73-replayed-survivors.test.ts',
      'src/security/__tests__/i27-encryption-at-rest.test.ts',
      'src/security/__tests__/i27-encryption-edge-cases.test.ts',
      'src/security/__tests__/EnvelopeEncryptionMutationKillers.test.ts',
      'src/security/__tests__/AC74-one-name-one-key.test.ts',
      'src/security/__tests__/AC75-work-factor.test.ts',
      'src/security/__tests__/AC77-initialise-is-not-a-reset.test.ts',
      'src/security/__tests__/AC78-header-is-an-input.test.ts',
      'src/security/__tests__/SecurityMutationKillers.test.ts',
      // IT-337: the RBAC engine's role, inheritance, constraint and cache decisions.
      'src/security/__tests__/i30-rbac.test.ts',
      'src/security/__tests__/IT174-rbac-constraint-state.test.ts',
      'src/security/__tests__/RBACEngine.defensive.test.ts',
      'src/security/__tests__/RBACEngineMutationKillers.test.ts',
      // IT-337: the cases written against the engine's survivors.
      'src/security/__tests__/IT337-rbac-residuals.test.ts',
      'src/audit/__tests__/AC76-audit-reads-through-a-port.test.ts',
      'src/audit/__tests__/AC80-durable-write.test.ts',
      'src/audit/__tests__/AC81-out-of-process-writes.test.ts',
      'src/audit/__tests__/AC82-group-commit.test.ts',
      'src/audit/__tests__/AC93-tamper-evident-trail.test.ts',
      'src/audit/__tests__/AC95-what-a-verification-can-say.test.ts',
      'src/audit/__tests__/AC100-the-anchor-a-deleted-front-cannot-hide.test.ts',
      'src/audit/__tests__/FileAuditStore.survivors.test.ts',
      'src/audit/__tests__/AC83-archive-publish.test.ts',
      'src/audit/__tests__/AC84-failure-arms.test.ts',
      'src/audit/__tests__/AC85-segment-claim.test.ts',
      'src/audit/__tests__/AC86-two-writers.test.ts',
      'src/audit/__tests__/AC87-retention-decision.test.ts',
      'src/audit/__tests__/AC88-archive-whole-segment.test.ts',
      'src/audit/__tests__/AC89-what-the-suite-could-not-see.test.ts',
      'src/audit/__tests__/AC90-shadowed-segment.test.ts',
      'src/audit/__tests__/DurableFileSystem.test.ts',
      'src/security/__tests__/i29-audit-logging.test.ts',
      'src/security/__tests__/i29-audit-logging-edges.test.ts',
      'src/security/__tests__/AuditLogManagerMutationKillers.test.ts',
      // IT-119: judges the clamp itself, not only its consumers.
      'src/core/MonotonicClock.test.ts',
      // IT-216: the suites that judge the governance, experiment and port files
      // added to the target the same iteration. Each is named for the decisions it
      // exercises rather than for the directory it sits in: `QuotaTree.test.ts`
      // walks the ancestor chain a mutant can stop walking, `ViewPolicyRegistry`
      // drives the JSON round-trip and the override precedence, and
      // `ExperimentRunner.test.ts` the retention order that a creation-order
      // filter gets wrong in exactly the case the unit suite was written for.
      'src/governance/__tests__/ViewPolicyRegistry.test.ts',
      'src/governance/__tests__/QuotaTree.test.ts',
      'src/governance/__tests__/JsonFileStore.test.ts',
      // IT-310: the admission guard's ordering (root scope, before limits) and the
      // chain pairing the audit helper reports. Both judge comparisons a mutant
      // can invert without moving line coverage.
      'src/governance/__tests__/IT310-quota-admission-guard.test.ts',
      'src/audit/__tests__/IT310-writer-namespace-and-pairing.test.ts',
      // IT-334: paired and unpaired ops reported in op-id order, not encounter order.
      'src/audit/__tests__/IT334-pairing-order.test.ts',
      'src/experiment/__tests__/ExperimentRunner.test.ts',
      // The ports' refusals: which fault is the caller's and which is the node's,
      // and the one translation (GovernanceError → 400) that a widening mutant
      // turns into a 500 nobody can act on.
      'src/control/__tests__/IT214-governance-ports.test.ts',
      'src/control/__tests__/IT189-adapters.test.ts',
      // IT-216: the cases written against the survivors. They are listed here
      // because a killer that the mutation run does not load is a killer only in
      // the author's opinion — the number below is produced by this list, so the
      // list has to contain every suite that objects.
      'src/governance/__tests__/IT216-validators.test.ts',
      'src/governance/__tests__/IT216-registries.test.ts',
      'src/experiment/__tests__/IT216-runner-refusals.test.ts',
      'src/control/__tests__/IT216-adapter-edges.test.ts',
      // IT-249: the suite that judges the adjudicator. A mutant in a pure function is
      // cheap to kill and cheap to run, which is why this file joins the target before
      // the asynchronous loaders do.
      'src/contract/__tests__/IT249-one-owner-for-the-decision.test.ts',
      // Covers `contractsPort`, the adapter the contract plane is wired through.
      'src/control/__tests__/IT253-the-contract-plane.test.ts',
      // Reaches the adjudicator through `provider.ts` rather than by importing it, so
      // `check:gates`' direct-import derivation could not see that these two are the
      // suites behind `duplicateImplIds`, `foreignContractEpochs`, `contractIdentity`
      // and `offerIdentity`. Without them those mutants report `NoCoverage` — "no test
      // was asked" — which is a denominator defect, not a survivor.
      'src/core/__tests__/IT251-the-registry-asks-the-adjudicator.test.ts',
      'src/contract/__tests__/IT252-the-catalog-and-the-trace.test.ts',
      // IT-250: the suite that judges the ordering compatibility is decided by. It
      // imports the adjudicator for `compatibilityOf`, so leaving it out would report
      // the mutants of that function as NoCoverage — "no test was asked" — rather than
      // as survivors, which is a worse number in the one place numbers are the point.
      'src/extension/__tests__/IT250-the-load-path-reads-the-contract.test.ts',
      // IT-374: the stack-first manifest readers and the legacy alias fallback.
      'src/extension/__tests__/IT374-stack-manifest-reader.test.ts',
      // IT-2026-12-10c: the suites behind the six files that joined the target with the
      // registry and the boot path. `check:gates` derived this list rather than a person
      // choosing it: every one of them imports a mutated module and none of them boots a
      // cluster or a child process, which is the definition of a suite the gate refuses to
      // let a target leave out. `controller` and `ExtensionContext` share `provider.ts`
      // because a context is built from a registry, and `copy-evidence` is reached through
      // the boot path rather than by importing it, so a hand-kept list would have missed
      // the last two.
      'src/core/__tests__/IT162-priority-lifecycle.test.ts',
      'src/core/__tests__/IT231-provider-identity.test.ts',
      'src/core/__tests__/provider.test.ts',
      'src/extension/__tests__/IT229-extension-context.test.ts',
      'src/extension/__tests__/IT236-extension-host.test.ts',
      'src/extension/__tests__/IT179-extension-registry.test.ts',
      // IT-394: the extension upgrade orchestrator, the rolling-upgrade ports and
      // controller, and their control-surface adapters.
      // IT-395: the activation release lifecycle, manifest watcher and same-slot guard.
      'src/extension/__tests__/IT394-extension-upgrade-orchestrator.test.ts',
      'src/extension/__tests__/IT395-extension-release-lifecycle.test.ts',
      // IT-396: the lifecycle manager, the default npm downloader, the resource
      // tracker, the rollout coordinator and their control-plane surface.
      'src/extension/__tests__/IT396-extension-downloader.test.ts',
      'src/extension/__tests__/IT396-extension-resource-tracker.test.ts',
      'src/extension/__tests__/IT396-extension-rollout-coordinator.test.ts',
      'src/extension/__tests__/IT396-extension-lifecycle-manager.test.ts',
      'src/control/__tests__/IT396-control-lifecycle.test.ts',
      'src/rollingupgrade/__tests__/IT394-rolling-upgrade-extensions.test.ts',
      'src/control/__tests__/IT394-control-upgrade-ports.test.ts',
      'src/extension/__tests__/IT245-guard-reads-the-graph.test.ts',
      'src/extension/__tests__/IT246-the-runtime-reads-the-declaration.test.ts',
      'src/extension/__tests__/IT247-the-guard-follows-an-installed-extension.test.ts',
      'src/health/__tests__/IT235-copy-evidence.test.ts',
      // IT-292: the probe's identity and the subjects a host asks from. The two repairs this
      // iteration made are three lines of a health module, and a mutant that put the probe back
      // inside the subject's directory would be reported as covered by nothing at all.
      'src/health/__tests__/IT292-the-diagnosis-asks-as-the-host.test.ts',
      // IT-296: the three answers the probe can give, and the arm that separated "absent" from
      // "present and unreadable". A mutant that turned the refusal back into `null` would be
      // killed by this file alone — and reported as asked-by-nothing without it.
      'src/health/__tests__/IT296-the-copy-that-refused-to-answer.test.ts',
      // IT-327: the non-coded refusal values, the unreadable discriminant and the
      // declarations skip for evidence that already carries `manifestError`.
      'src/health/__tests__/IT327-copy-evidence-survivors.test.ts',
      // IT-2026-12-10c: the cases written against the survivors the six files produced.
      // Each is named for the answer it pins rather than for the mutant it kills — the
      // mutant is the reason the sentence exists, not the sentence.
      'src/contract/__tests__/IT254-the-catalogue-forgets-completely.test.ts',
      'src/health/__tests__/IT255-the-walk-and-the-merge-judged.test.ts',
      'src/core/__tests__/IT256-the-registry-judged-line-by-line.test.ts',
      'src/extension/__tests__/IT257-the-scanner-and-the-refusals-judged.test.ts',
      // IT-2026-12-10e: the answer, the phase and the catalogue row — the three
      // decisions `provider.ts` takes after a refusal has been worded.
      'src/core/__tests__/IT258-the-answer-and-the-phase.test.ts',
      'src/extension/__tests__/IT259-the-scanner-and-the-bounds-as-numbers.test.ts',
      // IT-268: the guard reads the name, not the call shape — the three shapes issue #3
      // measured as loaded, the two sentences a refusal can produce, and the shapes that
      // must stay legal (a sentence, a lookalike package, a comment, an interpolated
      // template).
      'src/extension/__tests__/IT268-the-guard-reads-the-name.test.ts',
      // IT-269: the store policy — refused before `activate`, warned by default, and a
      // single node left alone.
      // IT-334: the two host refusal sentences asserted whole and the error's own name.
      'src/extension/__tests__/IT334-host-refusal-texts.test.ts',
      'src/extension/__tests__/IT269-a-member-may-refuse-a-process-store.test.ts',
      // IT-270: what a store believes — the snapshot a transport pushes.
      'src/extension/__tests__/IT270-what-the-store-believes.test.ts',
      // IT-271: the receiving half — a peer's rows decided by the store's own rules.
      'src/extension/__tests__/IT271-a-peer-sends-what-it-believes.test.ts',
      // IT-272: the row the queue writes — the stamp and the value are one write.
      'src/extension/__tests__/IT272-the-queue-carries-the-write.test.ts',
      // IT-273: the decision, as distinct from the row — the log read that a `get` would
      // get wrong, the comparison loop, and the two ways a log can refuse to order.
      'src/extension/__tests__/IT273-a-decision-is-not-a-row.test.ts',
      // IT-274: the runtime reach guard — a name assembled from parts, a reach inside
      // `activate`, a value that must be admitted, and the guard surviving the load.
      'src/extension/__tests__/IT274-the-guard-reads-the-reach.test.ts',
      // IT-279: the same guard deciding on the resolution and on the caller — an absolute
      // path, a `..`, a second installation, the package admitting itself, and a sibling
      // directory that must not be mistaken for the extension beside it.
      'src/extension/__tests__/IT279-the-guard-decides-on-the-resolution.test.ts',
      // IT-285: the ESM resolve hook — installed once, asked the same two questions, and
      // released by turning into a pass-through. The suite is imported dynamically after a
      // `registerHooks` substitution, which is why the import-graph derivation cannot see
      // it and IT-326 named it here explicitly.
      'src/extension/__tests__/IT285-the-esm-half-is-a-hook.test.ts',
      // IT-326: the hook's remaining branches (a URL that is not a file, the package's own
      // file under a registered root, the lifetime arithmetic and the manifest cache).
      'src/extension/__tests__/IT326-the-guard-branches-and-lifetimes.test.ts',
      // IT-242: derived, not curated — every unit-level suite that imports a file in
      // `mutation/targets.mjs`, minus the four declared in
      // `mutation/exclusions.json` (two spawn a child process per case, two are a
      // stress suite and an integration edge suite). `check:gates` computes the set
      // and fails when a new suite is left out.
      'src/audit/__tests__/AC91-file-identity.test.ts',
      'src/audit/impl/FileAuditStore.monotonic.test.ts',
      'src/backup/__tests__/IT160-upload-timeout-rollback.test.ts',
      'src/backup/__tests__/MutationKillers.test.ts',
      'src/backup/__tests__/i106-pitr-horizon.test.ts',
      'src/backup/__tests__/i106-restore-drill.test.ts',
      'src/backup/__tests__/i87-retention-windows.test.ts',
      'src/control/__tests__/IT189-control-surface.test.ts',
      'src/security/__tests__/IT147-cron-rotation.test.ts',
      'src/security/__tests__/IT152-constructor-work-factor.test.ts',
      'src/security/__tests__/IT157-salt-at-construction.test.ts',
      'src/security/impl/KeyRotationManager.monotonic.test.ts',
      // IT-322 / IT-351 / IT-372: the fixture-vocabulary validation, mask and
      // condition cases import the mutated TenancyVocabulary primitive, so the
      // import derivation names both suites here.
      'src/auth/__tests__/IT322-standard-tenancy.test.ts',
      'src/auth/__tests__/IT351-virtualization-vocabulary.test.ts',
      // IT-388: SAML 2.0 assertion verification, metadata cache and XML helpers.
      'src/auth/__tests__/IT388-saml-verifier.test.ts',
      'src/auth/__tests__/IT388-saml-xml.test.ts',
      // IT-352: SSO verifier, JWKS lifecycle, claim projection and audited identity blocks.
      'src/auth/__tests__/IT352-sso-verifier.test.ts',
      'src/auth/__tests__/IT352-sso-audit-identity.test.ts',
      // IT-353: the refusal details and TTL/grace boundaries the first SSO mutation run left alive.
      'src/auth/__tests__/IT353-sso-mutation-residuals.test.ts',
      // IT-358: the second SSO survivor pass (shape guards, cache boundaries, pins).
      'src/auth/__tests__/IT358-sso-mutation-convergence.test.ts',
      // IT-183: the decision engine's identity boundary. It imports DecisionEngine, which
      // now carries subject-attribute conditions, so its mutants must have a suite behind them.
      'src/auth/__tests__/IT183-identity-boundary.test.ts',
      // IT-355: subject-attribute conditions over typed claims and named compile refusals.
      'src/auth/__tests__/IT355-subject-conditions.test.ts',
      // IT-356: the IStorageBackend conformance suite and cloud-vendor-free manifest.
      'src/backup/__tests__/IT356-storage-backend-conformance.test.ts',
      // IT-357: host-supplied explicit tenancy vocabulary and neutral manifest block.
      'src/auth/__tests__/IT357-host-tenancy-vocabulary.test.ts',
      // IT-324: the rehearsal order, the horizon's inclusive boundary and the decimal
      // branch of `compareLsn`. The suite imports `BackupManager` directly and spawns
      // nothing, so `check:gates` expects it here.
      'src/backup/__tests__/IT324-backup-horizon-survivors.test.ts',
      // IT-375: the backup verifier's chunk, digest and refusal decisions, and the
      // retention composition that hands a policy to the evaluator.
      'src/backup/__tests__/BackupVerifier.test.ts',
      'src/backup/__tests__/IT159-verify-stream-chunksize.test.ts',
      'src/backup/__tests__/i106-retention-schedule.test.ts',
      'src/backup/__tests__/IT375-retention-and-verifier-mutants.test.ts',
      // IT-325: every filter, fallback and warning branch of the contract port and the
      // ordering and boundary minutes of the cron search.
      'src/control/__tests__/IT325-contract-port-survivors.test.ts',
      // IT-328: the tenant observability projections and the four tenant endpoints.
      'src/control/__tests__/IT328-tenant-observability.test.ts',
      'src/maintenance/__tests__/IT325-cron-next-occurrence-boundaries.test.ts',
      // IT-376: the four files that decide when work stops or never starts — the
      // probe deadline, the probe fallbacks, the rate-limit window and the memory
      // guard. Every suite that imports one of them is named here so its mutants
      // are asked of a test rather than reported as NoCoverage.
      'src/health/__tests__/AsyncProbes.test.ts',
      'src/health/__tests__/ComponentProbe.test.ts',
      'src/health/__tests__/HealthOrchestrator.test.ts',
      'src/health/__tests__/MutationKillers.test.ts',
      'src/health/__tests__/ProbeTimeout.test.ts',
      'src/memoryguard/__tests__/MemoryGuard.test.ts',
      'src/security/__tests__/InMemorySecurity.test.ts',
      'src/security/impl/InMemoryRateLimiter.monotonic.test.ts',
      'src/security/__tests__/IT376-rate-limit-window-boundary.test.ts',
      // IT-377: the four files that decide whether a node stays in rotation,
      // whether calls stop, when an expiry warning is delivered and when a config
      // change handler runs. Every suite that imports one of them is named here.
      'src/circuitbreaker/__tests__/CircuitBreaker.test.ts',
      'src/circuitbreaker/__tests__/CircuitBreakerMonotonic.test.ts',
      'src/circuitbreaker/__tests__/IT151-halfopen-single-probe.test.ts',
      'src/circuitbreaker/__tests__/IT377-circuit-breaker-residuals.test.ts',
      'src/health/__tests__/HealthOrchestrator.failures.test.ts',
      'src/health/__tests__/IT165-noncritical-aggregation.test.ts',
      'src/health/__tests__/IT377-health-orchestrator-residuals.test.ts',
      'src/health/__tests__/MonotonicUptime.test.ts',
      'src/configwatcher/__tests__/ConfigWatcher.test.ts',
      'src/configwatcher/__tests__/IT377-inmemory-config-watcher-residuals.test.ts',
      'src/security/__tests__/IT377-cert-monitor-residuals.test.ts',
      // IT-378: the four files that decide when an alert is suppressed, when a
      // quota refuses work, whether an SLA window was met and what a security
      // score counts. Every suite that imports one of them is named here.
      'src/monitor/__tests__/InMemoryImpls.test.ts',
      'src/monitor/__tests__/AlertSilenceMonotonic.test.ts',
      'src/monitor/__tests__/IT378-monitor-residuals.test.ts',
      'src/slacollector/__tests__/SLACollector.test.ts',
      'src/slacollector/__tests__/IT378-sla-collector-residuals.test.ts',
      'src/security/__tests__/IT378-security-compliance-residuals.test.ts',
      // IT-379: the bridge that refuses signals after shutdown, the W3C context
      // that validates and propagates span identity, the logger that resolves
      // overloads and evicts oldest entries, and the registry that aggregates
      // counters, gauges and histograms. Every suite that imports one of them is
      // named here so its mutants are asked of a test rather than reported as
      // NoCoverage.
      'src/otel/__tests__/OTELBridge.test.ts',
      'src/otel/__tests__/InMemoryOTELBridge.branches.test.ts',
      'src/otel/__tests__/IT153-span-recorded-at-start.test.ts',
      'src/observability/__tests__/W3CTraceContext.test.ts',
      'src/observability/__tests__/W3CTraceContext.branches.test.ts',
      'src/observability/__tests__/IT148-w3c-propagation.test.ts',
      'src/observability/__tests__/IT161-set-status-empty-description.test.ts',
      'src/logger/__tests__/InMemoryLogger.test.ts',
      'src/logger/__tests__/LoggerOverload.test.ts',
      'src/logger/__tests__/IT160-error-message-context-overload.test.ts',
      'src/logger/__tests__/MutationKillers.test.ts',
      'src/metrics/__tests__/MetricsRegistry.test.ts',
      'src/metrics/__tests__/PrometheusPushExporter.test.ts',
      'src/metrics/__tests__/PrometheusPushExporter.branches.test.ts',
      'src/metrics/__tests__/IT181-push-exporter-lifecycle.test.ts',
      'src/otel/__tests__/IT379-otel-bridge-residuals.test.ts',
      'src/observability/__tests__/IT379-trace-context-residuals.test.ts',
      'src/logger/__tests__/IT379-logger-residuals.test.ts',
      'src/metrics/__tests__/IT379-metrics-registry-residuals.test.ts',
      // IT-380: the autotuner and chaosengine implementations. Every unit suite
      // that imports `InMemoryAutoTuner` or `InMemoryChaosEngine` is listed, so a
      // mutant in either is judged rather than reported as NoCoverage.
      'src/autotuner/__tests__/AutoTuner.test.ts',
      'src/autotuner/__tests__/AutoTunerWorker.test.ts',
      'src/autotuner/__tests__/IT163-learning-rate.test.ts',
      'src/autotuner/__tests__/IT164-metric-window.test.ts',
      'src/autotuner/__tests__/IT172-getHistory-produced.test.ts',
      'src/chaosengine/__tests__/ChaosEngine.test.ts',
      'src/chaosengine/__tests__/ChaosEngineV2.test.ts',
      'src/autotuner/__tests__/IT380-autotuner-boundaries.test.ts',
      'src/chaosengine/__tests__/IT380-chaosengine-ids.test.ts',
      'src/autoscaler/__tests__/AutoScaler.test.ts',
      'src/autoscaler/__tests__/IT156-register-resets-derived.test.ts',
      'src/autoscaler/__tests__/IT161-force-none-records-reason.test.ts',
      'src/autoscaler/__tests__/InMemoryAutoScaler.branches.test.ts',
      'src/autoscaler/__tests__/InMemoryAutoScaler.monotonic.test.ts',
      'src/autoscaler/__tests__/InMemoryAutoScaler.policy.test.ts',
      'src/autoscaler/__tests__/IT382-autoscaler-residuals.test.ts',
      'src/rollingupgrade/__tests__/i32-rolling-upgrade.test.ts',
      'src/rollingupgrade/__tests__/i85-version-wait.test.ts',
      'src/rollingupgrade/__tests__/IT150-canary-required-checks.test.ts',
      'src/rollingupgrade/__tests__/IT174-drain-failfast.test.ts',
      'src/rollingupgrade/__tests__/IT181-paused-phase.test.ts',
      'src/rollingupgrade/__tests__/OrchestratorMonotonic.test.ts',
      'src/rollingupgrade/__tests__/OrchestratorMutationKillers.test.ts',
      'src/rollingupgrade/__tests__/RollingUpgrade.test.ts',
      'src/rollingupgrade/__tests__/IT383-rolling-upgrade-events.test.ts',
      'src/security/__tests__/AC79-package-surface.test.ts',
    ],
    exclude: [],
    pool: 'forks',
    poolOptions: { forks: {} },
    fileParallelism: true,
    maxConcurrency: 4,
    // Derived, not inherited. `base.test` carries `testTimeout: 60_000`, which was
    // chosen for the unit suite — where a case is allowed to build an encryption
    // key — and Stryker abandons a mutant after `timeoutFactor × netTime + 30 s`,
    // so a timeout inherited from there is always above the runner's own cap and
    // can never be the thing that reports a hang. That is why this target used to
    // report 60 `Timeout` verdicts: nothing in the suite could expire before the
    // runner gave up.
    //
    // The number comes from the suite's own measurement (2026-11-18): 1 149 cases
    // across 59 files, the slowest a single 3 665 ms — `AC75-work-factor`, which
    // runs scrypt at four work factors on purpose — and the next two 3 311 ms and
    // 3 005 ms, both of which spawn processes. Four times the worst case is
    // 14 660 ms, floored at 15 s and kept below the 30 s cap so that the budget,
    // and not the runner, is what reports a hang. A per-file table would only
    // change how long a hang takes to be reported; it would also put twenty
    // numbers in the repository that nobody re-measures.
    testTimeout: 15_000,
    // The same budget for the teardown, and for a second reason: a mutant that
    // wedges a `setImmediate` leaves the store's flush pending, so `close()` in an
    // `afterEach` waits for a promise that will never settle. With the base config's
    // 30 s hook budget that wait outlasts Stryker's own cap, and the mutant is
    // recorded as an abandoned run instead of a failing test — measured on
    // 2026-11-18, mutants 419 and 420 of `FileAuditStore` did exactly that.
    hookTimeout: 15_000,
    coverage: { ...base.test.coverage, enabled: false },
  },
});
