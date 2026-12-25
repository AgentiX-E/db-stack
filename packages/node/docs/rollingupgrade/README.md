# @agentix-e/db-node/rollingupgrade

**Coordinate a version replacement across a host-supplied fleet — batches, canary, version verification, health gates, drain and rollback callbacks, and a controller the control plane can drive.**

The orchestration is the feature; the drain, restart, version probe, rollback and health evidence are callbacks you supply. It decides _when_ and _whether to continue_. A topology-aware batch order — one voter at a time and a quorum proof per batch — is supplied by the host or by `@agentix-e/db-cluster/assemblers`: `ClusterBatchPlanner` and `quorumHealthCheck` over a member source, or `createClusterRollingUpgrade` to assemble the planner, quorum check, orchestrator and controller directly from a live Raft group's `getMembership()` / `getLeader()` / `majorityEvidence()`. The node package itself still has no membership view.

---

## Features

- **Four batch strategies** — fixed size, percentage, one by one, all at once, with an optional `planner` that returns topology-ordered batches and can declare a plan infeasible
- **Canary phase** — configurable fraction, bake time (floor of 10 s), required checks, automatic promotion
- **Five rollback policies** — first failure, batch threshold, canary failure, SLO degradation, manual only; with a probe `rollback` callback the nodes are restored, and without one they are marked `rolled_back` for the host to restore
- **Real drain** — `drain.drainNode(nodeId, { timeoutMs })` decides when a node is drained; without it the plan falls back to waiting `connectionDrainMs`
- **Version evidence** — `probe.requestUpgrade` may report the version it replaced, and every node records `fromVersion` and `reportedVersion`
- **Pre/post hooks** — `plan.preScript`/`postScript` run named callbacks registered through `hooks`, before the first batch and after the last
- **Pause, resume and rollback by plan id** — `RollingUpgradeController` exposes one run at a time, surfaces the live status, and refuses a concurrent start with `E_UPGRADE_IN_PROGRESS`
- **Control-plane endpoints** — `C-49`–`C-53` start, inspect, pause, resume and roll back a plan over mTLS
- **Injectable clock** — `sleep` is a parameter, so a test does not wait out a bake time
- **Live Raft profile (cluster package)** — `createClusterRollingUpgrade` in `@agentix-e/db-cluster/assemblers` builds the planner, orchestrator, quorum check and controller over a live group, with `raftGroupMemberSource`, `raftQuorumHealthCheck` and `planFor()`

---

## Installation

```bash
npm install @agentix-e/db-node
```

---

## Quick Start

```typescript
import { RollingUpgradeOrchestrator } from '@agentix-e/db-node/rollingupgrade';

const upgrade = new RollingUpgradeOrchestrator({
  probe: {
    reportedVersion: async (nodeId) => readRunningVersion(nodeId),
    requestUpgrade: async (nodeId, version) => requestHostReplace(nodeId, version),
    rollback: async (nodeId, version) => restorePreviousVersion(nodeId, version),
  },
  hooks: {
    'preflight-check': async (context) => checkClusterCanRoll(context.targetVersion),
  },
});
upgrade.registerHealthCheck('availability', async (nodeId) => checkNode(nodeId));

const stats = await upgrade.execute({
  id: 'v2-rollout',
  name: 'Upgrade to 2.0.0',
  targetVersion: '2.0.0',
  nodes: ['n1', 'n2', 'n3', 'n4'],
  batchStrategy: 'fixed_size',
  batchSize: 1,
  rollbackTrigger: 'on_first_failure',
  healthCheckNames: ['availability'],
  preScript: 'preflight-check',
  drain: {
    timeoutMs: 30_000,
    waitForInflight: true,
    connectionDrainMs: 5_000,
    drainNode: async (nodeId, { timeoutMs }) => drainFace(nodeId, timeoutMs),
  },
});
```

---

## API Reference

### `RollingUpgradeOrchestrator`

| Member                          | Return                         | Description                                                                                                                        |
| ------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `constructor(opts?)`            | —                              | `{ minBakeMs?, sleep?, probe?, clock?, planner?, hooks? }`                                                                         |
| `execute(plan)`                 | `Promise<RollingUpgradeStats>` | Clears the previous run's batches, events and stats, then runs the plan; throws on an invalid plan before touching anything and leaves the orchestrator `idle` with empty observations                   |
| `registerHealthCheck(name, fn)` | `void`                         | A named check that gates promotion                                                                                                 |
| `getPhase()`                    | `UpgradePhase`                 | `idle` … `rolling` … `completed` / `failed` / `aborted` / `paused`                                                                 |
| `getBatches()`                  | `UpgradeBatch[]`               | Batch and per-node state                                                                                                           |
| `getEvents()`                   | `RollingUpgradeEvent[]`        | The audit trail                                                                                                                    |
| `getStats()`                    | `RollingUpgradeStats \| null`  | Aggregate counts                                                                                                                   |
| `pause()` / `resume()`          | `Promise<void>`                | Takes effect at a batch boundary                                                                                                   |
| `rollback()`                    | `Promise<RollingUpgradeStats>` | Calls `probe.rollback` for every node that progressed and marks it `rolled_back`; without a callback the host restores the version |

`InfeasibleUpgradeError` is thrown before any node is touched when `planner` reports `feasible: false` and the plan does not set `allowInfeasible: true`. `DrainTimeoutError` is thrown when a node reports `drained: false` and no `forceStop` callback was supplied.

### `RollingUpgradeController`

| Member                                                  | Return                                  | Description                                                                                                                                       |
| ------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start(plan)`                                           | `RollingUpgradeStatus`                  | Starts the plan in the background and returns its first snapshot; a second concurrent plan throws `UpgradeControlError` (`E_UPGRADE_IN_PROGRESS`) |
| `get(planId)`                                           | `RollingUpgradeStatus \| null`          | Live snapshot, including batches and events; a plan that fails validation reports `phase: 'failed'` with the error and no batches or events                                                                      |
| `pause(planId)` / `resume(planId)` / `rollback(planId)` | `Promise<RollingUpgradeStatus \| null>` | Act on a live plan; `null` when the id is unknown                                                                                                 |

### `RollingUpgradePlan`

| Field                      | Meaning                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `batchStrategy`            | `fixed_size`, `percentage`, `one_by_one`, `all_at_once`                                   |
| `canary`                   | `CanaryConfig`; omit for no canary phase                                                  |
| `rollbackTrigger`          | Which failure stops the run                                                               |
| `batchFailureThreshold`    | Fraction a batch may fail, for `on_batch_threshold`                                       |
| `drain`                    | `timeoutMs`, `waitForInflight`, `connectionDrainMs`, optional `drainNode` and `forceStop` |
| `preScript` / `postScript` | Named hooks registered in the orchestrator's `hooks` map                                  |
| `allowInfeasible`          | Run a plan the planner marked infeasible (default `false`)                                |
| `healthCheckNames`         | Which registered checks gate promotion                                                    |
| `maxDurationMs`            | Abort the whole run past this                                                             |

### `IBatchPlanner`

`{ plan(input) => Promise<BatchPlanResult> | BatchPlanResult }` receives `{ nodes, batchStrategy, batchSize? }` and returns `{ batches: [{ nodes, note? }], feasible?, note?, unplanned? }`. Its order replaces the strategy's plain chunking; `feasible: false` refuses the plan unless `allowInfeasible` is set.

`@agentix-e/db-cluster/assemblers` ships `ClusterBatchPlanner` (followers and learners before a leader, zones spread, quorum budget per batch) and `quorumHealthCheck` (a health check that proves a majority of voters and the leader are alive). `createClusterRollingUpgrade({ group, ... })` assembles those over a live Raft group and returns `{ orchestrator, controller, planner, healthCheckName, healthCheck, members, planFor }`; `planFor()` fills live nodes, the `cluster-quorum` gate and defaults so the host supplies only the version probe, drain and rollback callbacks.

### Control surface

| Endpoint                                            | Meaning                                                |
| --------------------------------------------------- | ------------------------------------------------------ |
| `POST /control/upgrades` (`C-49`)                   | Start a plan; 409 `E_CONFLICT` while another plan runs |
| `GET /control/upgrades/{planId}` (`C-50`)           | Live status, batches and events                        |
| `POST /control/upgrades/{planId}/pause` (`C-51`)    | Pause at the next batch boundary                       |
| `POST /control/upgrades/{planId}/resume` (`C-52`)   | Resume a paused plan                                   |
| `POST /control/upgrades/{planId}/rollback` (`C-53`) | Run the rollback pass and report the resulting states  |

Wire the control surface with `rollingUpgradesPort(controller)` from `@agentix-e/db-node/control`.

---

## Documentation

- [`docs/api/rolling-upgrade.md`](docs/api/rolling-upgrade.md) — the per-batch order of operations, why the canary bake time has a floor, and what a drain timeout does instead of giving up
- [`packages/cluster/docs/assemblers.md`](../../../cluster/docs/assemblers.md) — `ClusterBatchPlanner` and `quorumHealthCheck`

---

## License

MIT
