# AgentiX-E db-stack

One monorepo for the three layers of the AgentiX-E database platform:

| Package                    | Directory                                          | Role                                                                                                                |
| -------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `@agentix-e/db-node`       | [`./packages/node/`](./packages/node/)             | Everything one node needs — audit, backup, security, health, metrics, logging, observability: 25 modules            |
| `@agentix-e/db-cluster`    | [`./packages/cluster/`](./packages/cluster/)       | One datacenter: Raft consensus, membership, scaling, rollout, chaos translation, HA/fencing, WAL + PITR, mTLS       |
| `@agentix-e/db-federation` | [`./packages/federation/`](./packages/federation/) | Several datacenters: CDC, outbox, conflict resolution, anti-entropy, identity, query and schema federation          |
| `@agentix-e/db-specs`      | [`./packages/specs/`](./packages/specs/)           | Type-only contract layer: shared aliases and interfaces, zero runtime dependencies (private)                        |
| `@agentix-e/db-extension`  | [`./packages/extension/`](./packages/extension/)   | Optional extension contract: type-only over db-specs, no runtime code                                               |
| `@agentix-e/db-e2e`        | `e2e/`                                             | End-to-end acceptance suites, benchmarks and the private real-database conformance fixture (private, not published) |

The three product packages are divided by the deployment a consumer has, not by a
control-plane/data-plane split: a single node needs `db-node` and nothing else, one
datacenter adds `db-cluster`, several datacenters add `db-federation`. Each package
carries both the interfaces and the implementations for its scope. One supporting package
publishes the same version line: `db-extension` carries the type-only extension
contract. The patched Raft core (a fork of `@maboke123/raft-core` 0.2.1) is embedded
inside `db-cluster` and ships in its tarball (`dist/raft-core`), not as a package of its own.

They depend in one direction only:

```
node  ←──  cluster  ←──  federation  ←──  e2e
(single)   (one DC)      (multi-DC)      (acceptance)
```

`node` imports nothing else here. `cluster` embeds a node's storage, transport and
observability to run a consensus group. `federation` embeds a cluster's transport to
move bytes between datacenters. Nothing below knows that the layer above exists.

## Quick start

```bash
corepack enable
pnpm install

pnpm build          # tsc for every package, then an ESM-specifier codemod
pnpm check:gates    # fails if a config or script is wired to nothing
pnpm typecheck      # tsc --noEmit per package (the published surface)
pnpm typecheck:tests # the same, for every test and benchmark in the tree
pnpm test           # unit + integration suites (turbo)
pnpm coverage       # v8 coverage per package
pnpm coverage:gate  # fails unless EVERY dimension is ≥ 95% in EVERY package
pnpm coverage:harness # the spawned half of the e2e harness: per program, 95 %
pnpm e2e            # real multi-process clusters over mutual TLS
pnpm verify         # the whole local gate: gates → lint → format → typecheck → coverage → e2e
pnpm bench:real     # YCSB workloads against a real 3-node cluster
```

## Usage

```ts
// Consensus
import {
  RaftAdapter,
  RaftTcpTransport,
  SqliteStorage,
} from "@agentix-e/db-cluster";

// Cross-cluster replication
import {
  FederationManager,
  MultiLeaderReplication,
  OutboxStore,
  TcpSecureTransport,
} from "@agentix-e/db-federation";

// Everything one node needs — namespaced, because twenty-five modules
// legitimately reuse names like `Config` and `Probe`
import { health, backup, metrics } from "@agentix-e/db-node";
```

The `@agentix-e/db-cluster/testing` entry ships the integration harness
(`TestCluster`, certificate generation, a linearizability checker) so downstream
packages can build real clusters in their own tests instead of copying internals.

## Documentation

| Start here                                                                     | What it covers                                                            |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| [docs/getting-started.md](docs/getting-started.md)                             | Empty directory → 3-node mTLS cluster → a replicated write, in 15 minutes |
| [docs/concepts.md](docs/concepts.md)                                           | The mental model: consensus groups, shards, federation, guarantees        |
| [docs/architecture.md](docs/architecture.md)                                   | High-level architecture and component inventory                           |
| [docs/user-guide/cluster.md](docs/user-guide/cluster.md)                       | Consensus, sharding, snapshots, HA/fencing, sessions, watch, PITR         |
| [docs/user-guide/federation.md](docs/user-guide/federation.md)                 | CDC, outbox, conflict resolution, anti-entropy, topology                  |
| [docs/user-guide/operations.md](docs/user-guide/operations.md)                 | Everything one node needs, and how cluster and federation build on it     |
| [docs/user-guide/engine-adapters.md](docs/user-guide/engine-adapters.md)       | Plugging **your** database engine into the middleware                     |
| [docs/user-guide/production-runbook.md](docs/user-guide/production-runbook.md) | Certificates, capacity, monitoring, failure handling, DR                  |
| [docs/maturity.md](docs/maturity.md)                                           | Feature-by-feature verification matrix, measured coverage, and the gaps   |
| [docs/glossary.md](docs/glossary.md)                                           | Every term, defined as this project uses it                               |

Internal artefacts — product whitepaper, detailed technical design, ADRs, roadmap, audit
and progress reports — live in the companion repository
[`AgentiX-E/db-stack-docs`](https://github.com/AgentiX-E/db-stack-docs).

## Repository layout

```
packages/node/
  src/core/           provider registry, tokens, every shared type
  src/audit/          FileAuditStore: durable segments, archives, repair
  src/backup/         chains, retention, verification, S3 backend
  src/security/       keys, rotation, envelope encryption, RBAC
  src/auth/           authentication interfaces and SCIM
  src/maintenance/    windows, cron, scheduling
  src/health/ src/metrics/ src/monitor/ src/logger/ src/observability/ src/otel/
  src/autoscaler/ src/autotuner/ src/circuitbreaker/ src/configwatcher/
  src/memoryguard/ src/rollingupgrade/ src/slacollector/ src/chaosengine/
  docs/<module>/      one reference tree per module, 80 documents
  bench/              YCSB-style operations benchmark

packages/cluster/
  src/consensus/      RaftAdapter, groups, joint consensus, snapshots, sessions, watch
  src/consensus/transport/  RaftTcpTransport (TLS 1.3 + mTLS), batching, compression
  src/consensus/storage/    SQLite WAL, log compaction, snapshot storage
  src/ha/             failover detection/coordination, fencing, consistency verification
  src/shard/          strategies, reshard planning, online migration
  src/assemblers/     membership, scaling, rollout, chaos translation
  src/testing/        published test harness
  src/__tests__/      unit · integration · chaos · boundary · linearizability · soak
  tla/                TLA+ specs (JointConsensus, Election, LogReplication, JointConfig), checked by TLC in CI
  bench/              YCSB harnesses

packages/federation/
  src/replication/    CDC, outbox, dedup, anti-entropy, conflict resolution
  src/transport/      TcpSecureTransport (mTLS) + in-process transport
  src/core/           FederationManager, split-brain detection, schema evolution
  src/query/          FederatedQueryRouter
  src/schema/         SchemaFederator
  src/__tests__/      unit · integration · chaos · performance

e2e/
  harness/            process harness + node/gateway entry points,
                      plus the published-behaviour probes a child process runs
  tests/              real TLS cluster suite (incl. membership change), cross-cluster
                      sync between two datacenters, a three-datacenter ring, and the
                      extension host suites (real npm installs, real child processes)
  bench/              YCSB against a real cluster

docs/                 external documentation (see the table above)
```

No internal design notes, iteration logs or audit reports are kept in this repository:
they belong to `db-stack-docs`, so what ships alongside the code is exactly what a user of
the packages needs.

## Testing philosophy

- **Real, not simulated.** Cluster tests spawn OS processes that speak TLS 1.3 with
  mutual certificate verification. Federation tests run two independent clusters and
  replicate between them over a real TLS link — and a third suite runs _three_, so that
  "this peer is down" and "the outbox is parked" are separable facts. A node that is
  killed is a real process that dies; a certificate signed by a foreign CA is really
  rejected.
- **Coverage is a floor, per dimension.** Lines, statements, functions and branches are
  each gated at ≥ 95% per package, and implementation directories are _not_ excluded
  from measurement.
- **No skipped suites in the gate.** Soak (`test:soak`) and micro-benchmark suites are
  the only ones outside the pull-request gate; they run on a schedule
  (`.github/workflows/benchmark.yml`) because they need wall-clock time, not because
  they are failing.

## Benchmarks and authoritative measures

| Measure                                 | Tool                                                                                                                                                                      | Where                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Throughput / latency percentiles        | **YCSB** core workloads A, B, C, D, F against a real 3-node cluster (E is scan-as-read, a degraded measure — the engine-agnostic node protocol has no range-scan command) | `e2e/bench/real-ycsb.ts`, nightly workflow                                        |
| Linearizability of concurrent histories | Wing & Gong / Knossos-style checker (`LinearizabilityChecker`)                                                                                                            | `packages/cluster/src/testing`, chaos suites                                      |
| Consensus safety                        | **TLA+** safety models for joint consensus, leader election, log replication and joint-configuration changes, bounded TLC run in CI                                       | `packages/cluster/tla/`                                                           |
| Crash/partition behaviour               | Jepsen-style chaos harness (partitions, drops, leader kills)                                                                                                              | `packages/cluster/src/__tests__/chaos`, `packages/federation/src/__tests__/chaos` |
| Package consumability                   | import every published entry point from `dist` in plain Node                                                                                                              | `scripts/check-package.mjs`                                                       |

## CI

`.github/workflows/ci.yml` runs, on every push and pull request:

typecheck (per package) → quality (lint, format, structural gates) → TLA+ model
checking (bounded TLC over the Raft safety specs) → unit (per package) →
integration (per package) → coverage (per package, 95% per dimension) →
coverage gate (all packages) → E2E (real TLS clusters) → packaging check →
security (SCA + secret scan).

`.github/workflows/benchmark.yml` runs nightly: YCSB against a real cluster and the
long-term stability soak.

`.github/workflows/release.yml` is the OIDC trusted-publishing path. Dispatched on
`master` or on a published GitHub release, it builds and verifies the artefacts, installs
npm 11.21.3 (the 11.x line carries OIDC trusted publishing and stays compatible with the
workflow's pinned Node 22.15.1), packs the four published packages in dependency order
(`extension` → `node` → `cluster` → `federation`) so `workspace:*` ranges resolve to the
release version, and publishes each tarball with provenance. No npm token is stored in
the repository; the trusted publisher is configured on the registry per package. The
3.3.0 version line of all four packages is prepared for npm publication with SLSA
provenance attestations; 3.2.0 is the current published latest.

## Licence

MIT — see [LICENSE](./LICENSE).
