# External consumer checklist

This page is the sign-off list for a team that consumes the stack **from another repository**:
an application, an adapter, a host extension or a deployment pipeline. Every item names the
mechanism that proves it, so the checklist can be run instead of believed.

If you are embedding the stack inside this repository, the package READMEs are enough. If you
are integrating across a repository boundary, the failure modes below are invisible to a local
monorepo build — an exports map that only resolves in the workspace, a type a consumer cannot
name, a subprocess that forgets to load the published `dist/`, or a metric that loses its tenant
label on the way out.

---

## 1. Resolve every published entry point by name

Install what you use, then import only the package name or a subpath its `exports` map declares.
Never import `dist/...` or `src/...` directly: those paths are not part of the contract and will
not survive a release.

| Package                    | Entry points                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@agentix-e/db-node`       | `@agentix-e/db-node`, `@agentix-e/db-node/core`, `@agentix-e/db-node/contract`, `@agentix-e/db-node/core/types`, `@agentix-e/db-node/audit`, `@agentix-e/db-node/auth`, `@agentix-e/db-node/autoscaler`, `@agentix-e/db-node/autotuner`, `@agentix-e/db-node/backup`, `@agentix-e/db-node/chaosengine`, `@agentix-e/db-node/circuitbreaker`, `@agentix-e/db-node/configwatcher`, `@agentix-e/db-node/control`, `@agentix-e/db-node/experiment`, `@agentix-e/db-node/extension`, `@agentix-e/db-node/governance`, `@agentix-e/db-node/health`, `@agentix-e/db-node/logger`, `@agentix-e/db-node/maintenance`, `@agentix-e/db-node/memoryguard`, `@agentix-e/db-node/metrics`, `@agentix-e/db-node/monitor`, `@agentix-e/db-node/observability`, `@agentix-e/db-node/otel`, `@agentix-e/db-node/rollingupgrade`, `@agentix-e/db-node/security`, `@agentix-e/db-node/slacollector` |
| `@agentix-e/db-cluster`    | `@agentix-e/db-cluster`, `@agentix-e/db-cluster/raft`, `@agentix-e/db-cluster/transport`, `@agentix-e/db-cluster/storage`, `@agentix-e/db-cluster/shard`, `@agentix-e/db-cluster/testing`, `@agentix-e/db-cluster/assemblers`, `@agentix-e/db-cluster/edge`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `@agentix-e/db-federation` | `@agentix-e/db-federation`, `@agentix-e/db-federation/transport`, `@agentix-e/db-federation/testing`, `@agentix-e/db-federation/query`, `@agentix-e/db-federation/schema`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `@agentix-e/db-extension`  | `@agentix-e/db-extension`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Checklist:

- [ ] Your `package.json` declares the exact `@agentix-e/*` versions you tested, and your lockfile
      pins them.
- [ ] Every import in your source resolves through the package's `exports` map in a plain Node
      process (`node --input-type=module -e "await import('@agentix-e/db-cluster/testing')"`).
- [ ] Your compiler uses `module: NodeNext` (or `Node16`) and resolves the published `types`
      condition, not the package's `src/`.
- [ ] `@agentix-e/db-node` is installed alone for single-node deployments; it has no dependency
      on `db-cluster` or `db-federation`.

Automated equivalents in this repository: `pnpm check:package`, `pnpm check:public-types`,
`pnpm check:artifact-types`, and the published-artefact E2E suite (`test:artefact`), which
imports by package name in a child process the test runner has not transformed.

---

## 2. Engine-agnostic seams

The middleware never requires a specific database engine. Confirm which seam you implement and
run the published conformance kit for it.

| Layer                  | Seam you implement                                                                 | Published proof                                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Single-node operations | Provider tokens from `@agentix-e/db-node/core`; `IHealthProbe` / functional checks | `HealthOrchestrator`, `ProviderRegistry` behavioural probes                                                                                                      |
| Cluster storage        | `IStorageEngine` (or `IShardReplica` when you need to own positioning)             | `runEngineConformance` from `@agentix-e/db-cluster/testing` (24 cases); the private e2e fixture validates it against real PostgreSQL, MySQL and MongoDB services |
| Cluster metadata       | `IWalStorage` when the Raft log lives outside SQLite                               | `SqliteStorage` and the external file-kv harness show both shapes                                                                                                |
| Federation capture     | `ICDCEngine`                                                                       | `runFederationConformance({ capture })` from `@agentix-e/db-federation/testing`                                                                                  |
| Federation outbox      | `IOutboxStore`                                                                     | `runFederationConformance({ outbox })`                                                                                                                           |
| Federation transport   | `ITransport`                                                                       | `runFederationConformance({ transport })`                                                                                                                        |

Checklist:

- [ ] Your engine's `apply(context, payload)` treats the payload as opaque bytes your own encoder
      produced and records `context.index` for idempotent replay.
- [ ] `snapshot()` is a consistent cut and `restore()` validates before mutating state.
- [ ] The conformance kit passes **from your repository**, in your test framework, with only
      `describe`/`it` supplied.
- [ ] Refusals are checked separately from the kit: a malformed command leaves both the applied
      index and the state unchanged.
- [ ] Federation adapters declare only the sections they implement; undeclared sections are not
      silently treated as passing.
- [ ] No published export names a database engine: engine identifiers (`engineType`) are
      host-defined strings, and the callback seams (`IFederationConsumer`, `IStorageEngine`,
      `ICDCEngine`, `ITransport`, `IOutboxStore`) hand your engine the structured data unchanged
      — no vendor envelope is added around it.

See [Engine adapters](engine-adapters.md) for the full contracts and
[Federation](federation.md) for the cross-datacenter wiring.

---

## 3. Cluster and upgrade contract

A cluster is at least three voter processes, each reachable only over mutual TLS. A test that
starts components in one process does not establish that your deployment will elect, replicate
or recover.

Checklist:

- [ ] Three independent OS processes with distinct data directories, peers and node certificates.
- [ ] TLS 1.3 with mutual verification; a certificate from an unknown CA fails the handshake
      instead of falling back to plaintext.
- [ ] A write commits with the majority up and stops when quorum is lost.
- [ ] A killed leader leaves a single surviving leader that continues serving writes.
- [ ] A node restarts and catches up from a snapshot when its log is behind compaction.
- [ ] **Cross-version upgrade across two minor versions:** start an N-1 database (four-column
      `raft_log`, unframed `DBSE` snapshot) and an N-2 database (three-column `raft_log` without
      `type` or `checksum`), roll nodes one at a time while writes continue, and verify every
      committed key survives and both missing columns are migrated. Covered end-to-end by
      UPG.1..UPG.6 (`test:cluster-upgrade`); this fails if a release changes the on-disk framing
      without reading the old one.
- [ ] **Orchestrated rolling upgrade:** one plan upgrades a worker at a time, confirms the
      replacement process reports the target version, gates each batch on `cluster-quorum`,
      and supports pause, resume and rollback. Covered end-to-end by CRU.1..CRU.8
      (`test:cluster-rolling-upgrade`) over four real processes behind the `C-49`–`C-53`
      control surface, including a build that fails to start and an infeasible plan.
- [ ] **Extension lifecycle over the control surface:** install from a registry, load, start,
      stop, unload, restart and uninstall, and a multi-node rolling update that promotes only
      after the configured confirmations — all behind a SuperAdmin gate. Covered by
      EXT.1..EXT.7 (`test:extension-lifecycle`) on three real processes.
- [ ] Rollback plan: keep the previous release's binary and a pre-upgrade copy of each node's
      data directory; never roll two voters at once, and restore the copy rather than pointing an
      older binary at a database whose snapshot uses the newer frame. UPG.6 restores an N-2 copy
      under the current build and verifies it re-migrates and catches up.

---

## 4. Federation contract

Federation connects two clusters whose engines may differ. The sync path must cross a real TLS
socket between clusters, not an in-process bus.

Checklist:

- [ ] Both clusters have leader identity and a transport whose peer identity is verified by TLS.
- [ ] A change appended on cluster A reaches a subscription sink on cluster B exactly once.
- [ ] Outbox depth, per-channel lag and dead-letter state are observable before an incident.
- [ ] Epoch / incarnation mismatch is refused with both values named, rather than applying a
      frame from a rebuilt datacenter.
- [ ] The two-cluster suite runs in a separate process for each node (see the federation E2E
      jobs) and fails when the link is cut and restored.

---

## 5. Multi-tenant observability

The stack does not choose your tenancy vocabulary, but every tenant-visible resource must leave
an observable trace on the control and management planes.

Checklist:

- [ ] Metrics carry the tenant/user label on counters, gauges and histograms; `MetricsRegistry`
      keeps series with different labels separate (`{ tenant: "acme" }` never merges into
      `{ tenant: "globex" }`).
- [ ] Health reports per component with the failing component's id and message; a tenant-scoped
      dependency failure is attributed to that component in `HealthOrchestrator.readiness()`.
- [ ] Audit entries record actor, resource, result and correlation id, and the store's `verify()`
      recomputes the chain instead of trusting an `ok: true` flag.
- [ ] Control-plane status and usage endpoints report the tenant's resources (state, quota,
      counters) without requiring the operator to join logs by hand.
- [ ] Backups, quotas and maintenance windows are queryable per tenant from the management plane.

Automated equivalents: the published-artefact probes for `node/core`, `node/health`,
`node/metrics` and `node/audit`, plus the control-plane and observability E2E suites.

---

## 6. Packaging and supply chain

- [ ] `@agentix-e/db-node`, `db-cluster`, `db-federation` and `db-extension` publish ESM with
      `engines.node >= 20.11`, `MIT` licence, `README.md`, `CHANGELOG.md` and their `docs/` tree
      inside the tarball. There is no fifth published package: `db-cluster` embeds the patched
      Raft core — a CommonJS fork of `@maboke123/raft-core` 0.2.1 — as `dist/raft-core` inside
      its tarball, with the upstream MIT notice in `THIRD-PARTY-NOTICES.md`.
- [ ] Dependencies point one way: `node` never depends on `cluster`; `cluster` never depends on
      `federation`; `extension` has no runtime dependency. `cluster` embeds the
      patched consensus core rather than depending on upstream `@maboke123/raft-core`, so the
      consumer runs the code the acceptance suite verifies.
- [ ] `@agentix-e/db-node` and `@agentix-e/db-federation` require no database driver;
      `@agentix-e/db-cluster` requires only `better-sqlite3` for the default Raft log store and
      ships no database driver at all. Engine reads and write forwarding run through the
      callbacks you install (`read`, `forward`, `isLocalLeader`), so your engine integration
      lives in your adapter (or an optional peer).
- [ ] No secret, API key or personal access token is committed to the repository; credentials
      arrive through environment variables or your secret manager.

`pnpm check:package` runs `npm pack` over every published package and checks the tarball, not
only the manifest.

The stack is middleware embedded in a host application: the repository ships no Dockerfile,
container image, chart or cluster deployment manifest. Process launch, restart and scheduling
belong to the host application's own deployment tooling; `RollingUpgradeOrchestrator` and the
upgrade runbook coordinate node replacements through the ports you supply.

---

## 7. Sign-off record

Record for your integration:

| Item                               | Evidence                                      | Owner | Date |
| ---------------------------------- | --------------------------------------------- | ----- | ---- |
| Package resolution (section 1)     | CI log of `check:package` / your import smoke |       |      |
| Engine conformance (section 2)     | Kit report from your repository               |       |      |
| Cluster mTLS + upgrade (section 3) | E2E run id / your environment run             |       |      |
| Federation TLS sync (section 4)    | E2E run id                                    |       |      |
| Tenant observability (section 5)   | Dashboard / probe output                      |       |      |
| Supply chain (section 6)           | `npm pack` contents + dependency audit        |       |      |
