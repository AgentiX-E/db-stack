# @agentix-e/db-node

**Everything a single database node needs — 25 modules, 5 452 test cases in 323 files, every
coverage dimension at or above 95 %.**

Twenty-five modules that operate on **one node**, in one package. A probe probes its own
process, a breaker trips on its own call site, an audit store appends to its own
directory, a PITR chain restores its own snapshot — none of them needs to know how
many nodes exist, and that is the property that decides what lives here.

```bash
npm install @agentix-e/db-node
```

```ts
import { KeyManager } from '@agentix-e/db-node/security';
import { FileAuditStore } from '@agentix-e/db-node/audit';
import * as node from '@agentix-e/db-node';

node.health.HealthOrchestrator;
```

## Modules

| Module                                    | What it is                                                                                                                                                                                                                                                                                                                                                                                             | Cases |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| [`core`](./src/core/)                     | The shared base: 40+ types, the provider registry and a monotonic clock.                                                                                                                                                                                                                                                                                                                               | 662   |
| [`audit`](./src/audit/)                   | Append-only audit log: crash-safe segments, a hash chain per writer, rotation, export, query, verification.                                                                                                                                                                                                                                                                                            | 338   |
| [`auth`](./src/auth/)                     | Auth interfaces plus opt-in identity decision primitives (bootstrap, catalog, decision engine, gate, explicit host-supplied tenancy vocabulary with binding masks) and opt-in token verifiers: OIDC/OAuth 2.0 (`SsoVerifier`) and SAML 2.0 (`SamlVerifier`). The tenancy seam makes delegation checkable, not closed: host-supplied `nonDelegable` / `reservedRole` refuse with `E_TENANT_ADMIN_ONLY`. | 396   |
| [`autoscaler`](./src/autoscaler/)         | Scaling decisions from multi-dimensional metrics.                                                                                                                                                                                                                                                                                                                                                      | 195   |
| [`autotuner`](./src/autotuner/)           | Tuning recommendations for engine parameters.                                                                                                                                                                                                                                                                                                                                                          | 43    |
| [`backup`](./src/backup/)                 | Real capture, digests, bucket confirmation, a durable inventory, chains, PITR, serialized restores.                                                                                                                                                                                                                                                                                                    | 379   |
| [`chaosengine`](./src/chaosengine/)       | Fault definitions and the scenario runner.                                                                                                                                                                                                                                                                                                                                                             | 146   |
| [`circuitbreaker`](./src/circuitbreaker/) | Breaker state per call site.                                                                                                                                                                                                                                                                                                                                                                           | 30    |
| [`configwatcher`](./src/configwatcher/)   | Configuration watching and change notification.                                                                                                                                                                                                                                                                                                                                                        | 135   |
| [`contract`](./src/contract/)             | One owner for implementation choice: six ordered keys, a refused tie, a replayable decision id.                                                                                                                                                                                                                                                                                                        | 92    |
| [`control`](./src/control/)               | Sixty-six declared endpoints, sixty-three host-port handlers, a SuperAdmin-gated extension lifecycle, a derived OpenAPI document, and an mTLS listener.                                                                                                                                                                                                                                                                                            | 279   |
| [`extension`](./src/extension/)           | Engine-agnostic extension registry: slot resolution, two-version lease, hot reload via callback ports.                                                                                                                                                                                                                                                                                                 | 635   |
| [`experiment`](./src/experiment/)         | Verification suites: start a run, bound it, poll it, read what it asserted.                                                                                                                                                                                                                                                                                                                            | 44    |
| [`governance`](./src/governance/)         | Operator declarations: view policies and quota scopes, durable through one atomic file write.                                                                                                                                                                                                                                                                                                          | 102   |
| [`health`](./src/health/)                 | Liveness, readiness and startup probes, awaited, with a bounded deadline.                                                                                                                                                                                                                                                                                                                              | 193   |
| [`logger`](./src/logger/)                 | The `ILogger` port and an in-memory implementation.                                                                                                                                                                                                                                                                                                                                                    | 71    |
| [`maintenance`](./src/maintenance/)       | VACUUM / ANALYZE / REINDEX scheduling.                                                                                                                                                                                                                                                                                                                                                                 | 433   |
| [`memoryguard`](./src/memoryguard/)       | Heap-pressure guard.                                                                                                                                                                                                                                                                                                                                                                                   | 17    |
| [`metrics`](./src/metrics/)               | Counters, gauges and histograms.                                                                                                                                                                                                                                                                                                                                                                       | 58    |
| [`monitor`](./src/monitor/)               | Slow-query, connection-pool and deadlock detection.                                                                                                                                                                                                                                                                                                                                                    | 161   |
| [`observability`](./src/observability/)   | W3C trace context and spans.                                                                                                                                                                                                                                                                                                                                                                           | 56    |
| [`otel`](./src/otel/)                     | The OpenTelemetry bridge.                                                                                                                                                                                                                                                                                                                                                                              | 22    |
| [`rollingupgrade`](./src/rollingupgrade/) | Upgrade plans, batch planning, drain and rollback callbacks, hook execution, single-plan control and health gating.                                                                                                                                                                                                                                                                                    | 225   |
| [`security`](./src/security/)             | TLS, RBAC and encryption at rest — the implementation of `auth`.                                                                                                                                                                                                                                                                                                                                       | 721   |
| [`slacollector`](./src/slacollector/)     | SLA event collection.                                                                                                                                                                                                                                                                                                                                                                                  | 19    |

**Total: `pnpm coverage` reports 323 files and 5 452 tests, 0 failures** (`test:unit`: 304 files /
5 120; `test:integration`: 19 files / 332). Each row above is that module's contribution, so the
column adds up to the total. `pnpm check:test-counts` reads the runner's JSON report and fails when
any of these numbers disagrees with it — a number in prose has no compiler, so this gate is that
compiler.

## Quality

| Measure                                                | Result                                                                                                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coverage — lines / statements / functions / branches   | 99.85 % / 99.85 % / 100 % / 99.41 %, every file gated at 95 %                                                                                            |
| Mutation — 66 files in twenty-five modules, gate at 86 | each mutant read against the tests the report attributes to it; the score and the survivor arguments are in [`docs/maturity.md`](../../docs/maturity.md) |
| Published surface                                      | 27 entry points, 827 exports, 80 documents, and `pnpm check:docs-api` fails if a documented symbol is not exported                                       |

The 66 mutated files — in `backup`, `audit`, `security`, `maintenance`, `core`, `governance`,
`experiment`, `control`, `contract`, `extension`, `health`, `memoryguard`, `auth`,
`circuitbreaker`, `configwatcher`, `monitor`, `slacollector`, `otel`, `observability`,
`logger`, `metrics`, `autotuner`, `chaosengine`, `autoscaler` and `rollingupgrade` — are the ones that decide
what gets deleted, whether a backup can be restored, which key material survives at all, which key
a blob was sealed with, whether a compliance window passed, whether evidence is tamper-evident,
when a maintenance window runs, how every duration survives a backwards clock step, whether a
governance declaration is admitted, which implementation contract wins, whether an extension may
load, what a diagnosis reports, and whether a tenant operation, condition or binding mask is
allowed, whether an alert is suppressed or fires, which read a quota refuses, whether an SLA
window was met, which signals a shut-down bridge refuses, how span identity propagates, how a
logger resolves an overload, what a metrics snapshot aggregates, how a tuner's threshold edge
and confidence bar are compared, which fault id resolve accepts, and when a cooldown is over,
how a threshold edge is compared, how evaluation intervals average, when a drain
window aborts a batch and which rollback a failure trigger selects. Every module now carries a
mutation gate; the selection rule behind that list is published in
[`docs/maturity.md`](../../docs/maturity.md) §5.

## What is not here

Anything that has to reason about a _set_ of nodes. Which node is removed first,
how many may be down at once without losing quorum, what a fault on node 3 means
for the leader — all of that lives in
[`@agentix-e/db-cluster`](../cluster), and the modules above expose the
data those decisions are computed from (`ScalingPolicy.minNodes`,
`RollingUpgradePlan.nodes`) rather than the decisions themselves.

Two consequences worth knowing:

- `autoscaler` produces a `ScaleAction` whose `targetCount` is the count _it_
  believes in. Applying it to a live group is `ClusterScalingExecutor`'s job,
  because only that side can see how many members actually exist.
- `rollingupgrade` batches the node list it is given, in the order it is given.
  Ordering that list so the leader goes last and no batch costs quorum is
  `ClusterRolloutPlanner`'s job.

If you need a single-datacenter cluster, install
[`@agentix-e/db-cluster`](../cluster) instead — it depends on this package, so one
install brings both. If you need cross-datacenter replication, install
[`@agentix-e/db-federation`](../federation), which depends on both.

## Documentation

Each module has its own `docs/` directory — `docs/<module>/README.md`,
`docs/<module>/api/*.md`, `docs/<module>/architecture.md`. The module's own page is
the one to read first: it states what the module decides and what it deliberately
does not.

```bash
npm test              # 323 files, 5 452 tests
npm run coverage      # writes coverage/test-report.json, the file check:test-counts reads
```

## Licence

MIT
