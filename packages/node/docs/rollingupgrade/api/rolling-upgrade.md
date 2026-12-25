# Rolling upgrade

Coordinating a version replacement across a host-supplied fleet. The orchestration is
the feature; drain, restart, version probe, rollback and health evidence are callbacks
the host supplies.

```ts
import { RollingUpgradeOrchestrator, RollingUpgradeController } from '@agentix-e/db-node/rollingupgrade';

const upgrade = new RollingUpgradeOrchestrator({
  // How the fleet says which version it is running. This is the only evidence an
  // upgrade happened; a plan without one is refused.
  probe: {
    reportedVersion: async (nodeId) => readBuildVersion(await agent(nodeId)),
    requestUpgrade: async (nodeId, version) => restart(await agent(nodeId), version),
    rollback: async (nodeId, version) => restore(await agent(nodeId), version),
  },
  hooks: {
    preflight: async (context) => verifyClusterCanRoll(context.targetVersion),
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
  preScript: 'preflight',
  drain: {
    timeoutMs: 30_000,
    waitForInflight: true,
    connectionDrainMs: 5_000,
    drainNode: async (nodeId, { timeoutMs }) => drainFace(nodeId, timeoutMs),
  },
});

// Or let the control plane drive the same orchestrator through one controller:
const controller = new RollingUpgradeController(upgrade);
const started = controller.start({
  id: 'v2-rollout',
  name: 'Upgrade to 2.0.0',
  targetVersion: '2.0.0',
  nodes: ['n1', 'n2', 'n3', 'n4'],
  batchStrategy: 'one_by_one',
  rollbackTrigger: 'on_first_failure',
  healthCheckNames: ['availability'],
});
const live = controller.get(started.planId);
void live;
```

## `RollingUpgradeOrchestrator`

| Member                          | Contract                                                                                                                                                                                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `constructor(opts?)`            | `{ minBakeMs?, sleep?, probe?, clock?, planner?, hooks? }`. `sleep` is injectable so a test does not wait out a bake time; `probe` is what makes an upgrade observable                                                                                      |
| `execute(plan)`                 | Runs the plan and returns `RollingUpgradeStats`. Clears the previous run's batches, events and stats first; throws when the plan is invalid, before anything is touched, and leaves the orchestrator `idle` with no batches, events or stats |
| `registerHealthCheck(name, fn)` | A named check. `plan.healthCheckNames` selects which ones gate a batch                                                                                                                                                                                      |
| `getPhase()`                    | Where it is: `idle`, `validating`, `canary`, `rolling`, `health_checking`, `completing`, `rolling_back`, `completed`, `failed`, `aborted` or `paused`                                                                                                       |
| `getBatches()`                  | Batch and per-node state: `pending`, `draining`, `upgrading`, `health_check`, `completed`, `failed`, `rolled_back`                                                                                                                                          |
| `getEvents()`                   | The audit trail, in order                                                                                                                                                                                                                                   |
| `getStats()`                    | Aggregate counts, or `null` before a run                                                                                                                                                                                                                    |
| `pause()` / `resume()`          | Pause takes effect at a **batch boundary**, never mid-batch — a half-drained batch is the one state this cannot leave behind                                                                                                                                |
| `rollback()`                    | Calls `probe.rollback(nodeId, fromVersion)` for every node that progressed (emitting `node_rollback_started`/`completed`/`failed`), then marks it `rolled_back`; without a `rollback` callback the nodes are only marked, and the host restores the version |

## The plan

| Field                      | Meaning                                                                                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `batchStrategy`            | `fixed_size`, `percentage`, `one_by_one` or `all_at_once`                                                                                           |
| `batchSize`                | Used by `fixed_size` and `percentage`                                                                                                               |
| `canary`                   | `CanaryConfig`: fraction, bake time, required checks, `maxCanaryNodes`, `autoPromote`. Omit it for no canary phase                                  |
| `rollbackTrigger`          | `on_first_failure`, `on_batch_threshold`, `on_canary_failure`, `on_degradation`, `manual_only`                                                      |
| `batchFailureThreshold`    | Fraction of a batch that may fail, for `on_batch_threshold`                                                                                         |
| `drain`                    | `timeoutMs`, `waitForInflight`, `connectionDrainMs`, optional `drainNode(nodeId, { timeoutMs })` and `forceStop(nodeId)`. Defaults: 30 s, wait, 5 s |
| `preScript` / `postScript` | Names in the orchestrator's `hooks` map; a name nobody registered is refused at validation                                                          |
| `allowInfeasible`          | Run a plan a planner marked `feasible: false` (default `false`)                                                                                     |
| `healthCheckNames`         | Which registered checks gate promotion                                                                                                              |
| `maxDurationMs`            | Abort the whole run past this                                                                                                                       |
| `upgradeTimeoutMs`         | How long a node gets to report `targetVersion` (default 30 s)                                                                                       |
| `upgradePollIntervalMs`    | Delay between version reads (default 250 ms)                                                                                                        |

`CanaryConfig.bakeTimeMs` has a **floor of 10 s**. A canary that is promoted faster
than a health check window has not measured anything; the floor is the difference
between a canary and a batch of size one.

## The probe

| Member                            | Contract                                                                                                                               |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `reportedVersion(nodeId)`         | The version the node reports, or `null` while it is restarting                                                                         |
| `requestUpgrade(nodeId, version)` | Optional. Asks the host to replace the node; may return `{ fromVersion }` to record what was replaced                                  |
| `rollback(nodeId, version)`       | Optional. Restores the previous version during a rollback pass; `version` is `NodeUpgradeState.fromVersion` when the probe reported it |

`fromVersion` is filled from either a `requestUpgrade` result or the first version the
poll observes that is neither the target nor absent. A node that answers the old version
until the budget runs out is **failed**, and `fromVersion` says what it is.

## Order of operations, per batch

```
drain ──▶ upgrade ──▶ report? ──▶ health_check ──▶ promote
  │           │           │            │
  │           │           │            └─ fail ──▶ rollback trigger
  │           │           └─ no ──────────────────▶ rollback trigger
  │           └─ request fails ───────────────────▶ rollback trigger
  └─ timeout ────────────────────────────────────▶ force-kill, then upgrade
```

The `upgrade` step is a **wait**, not a sleep. The orchestrator asks the probe for
the target version and reads `reportedVersion` until the node answers with it, up
to `upgradeTimeoutMs`. A node that answers `null` — restarting, not yet serving —
is waited for.

`drain` either calls `drainNode` or falls back to waiting `connectionDrainMs`. With
`drainNode`, `{ drained: true }` emits `node_drained` and the upgrade proceeds;
`{ drained: false }` follows the timeout path — `forceStop` is called and the upgrade
continues, or `DrainTimeoutError` aborts the run naming the node and the budget. A
drain window longer than `timeoutMs` is a timeout in the fallback path too.

When a batch fails, the rollback policy decides what happens. With `probe.rollback`, the
orchestrator calls it for each node that reached `draining`/`upgrading`/`health_check` or
completed, and a rollback that throws leaves the node `failed` with
`error: 'rollback failed: <reason>'`. Without the callback the nodes are marked
`rolled_back` and the host restores the version through its own tooling.

## Planner and quorum

A `planner` replaces the strategy's plain chunking with topology-aware batches. Its
result carries `feasible: false` when the group cannot afford the rollout; the plan is
then refused with `InfeasibleUpgradeError` unless `allowInfeasible: true`. A planner
returning no batches is an error, not an empty success.

`@agentix-e/db-cluster/assemblers` supplies the two pieces a cluster rollout needs:

- `ClusterBatchPlanner` implements `IBatchPlanner` over `ClusterMember[]`: learners
  first, then followers, then the leader last, zones spread across each batch, and a
  batch never larger than the quorum budget.
- `quorumHealthCheck({ members, isAlive })` returns a health check whose verdict is
  healthy only when a strict majority of voters and the leader are alive (learners do
  not count toward quorum).
- `createClusterRollingUpgrade({ group, ... })` reads the live Raft group's committed
  membership, leader and `majorityEvidence()` through `raftGroupMemberSource` and
  `raftQuorumHealthCheck`, registers the check as `cluster-quorum`, and returns the
  assembled orchestrator, controller, planner and a `planFor(request)` that fills live
  nodes, defaults and the quorum gate. The host still supplies the version probe, drain
  and rollback callbacks.

## Hooks

`hooks` maps a name to `(context: { planId, targetVersion, batchIndex?, nodeId? }) => void | Promise<void>`.
`preScript` runs after validation and before the canary or first batch; `postScript`
runs after the last batch on a successful run. Each execution emits `hook_started` and
`hook_completed`; a throwing hook aborts the run with `upgrade_aborted` and
`details.reason = 'hook <name> failed: <reason>'`.

## `RollingUpgradeController`

One controller owns at most one live plan per node and exposes it through the control
plane (`C-49`–`C-53`):

| Member                             | Contract                                                                                                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start(plan)`                      | Starts the plan in the background and returns a `RollingUpgradeStatus` snapshot. A second start while one runs throws `UpgradeControlError` with `code: 'E_UPGRADE_IN_PROGRESS'` |
| `get(planId)`                      | Snapshot with `phase`, node and batch counts, `startedAt`, optional `completedAt`/`durationMs`/`error`, `batches` and `events`; `null` for an unknown id                         |
| `pause(planId)` / `resume(planId)` | Act on the live plan and return the snapshot; `null` for an unknown id                                                                                                           |
| `rollback(planId)`                 | Run the rollback pass and return the snapshot; `null` for an unknown id                                                                                                          |

A plan that fails validation is still readable through `get(planId)`: the snapshot reports
`phase: 'failed'` and the validation error instead of losing the run, with `batches: []`,
`events: []`, `totalBatches: 0` and no `completedAt`/`durationMs` — the observations of the
run before it are cleared when the plan starts, not after validation passes.

Wire it with `rollingUpgradesPort(controller)` from `@agentix-e/db-node/control`; a
concurrent `start` reaches an HTTP caller as `409 E_CONFLICT`.

## What it does not do

The orchestrator itself has no cluster membership or quorum view. It batches the node
list it is given; pass `ClusterBatchPlanner` and `quorumHealthCheck` — or
`createClusterRollingUpgrade` from `@agentix-e/db-cluster/assemblers` over a live Raft
group — to keep voters to at most one per batch, prove quorum and put the leader last.
Draining the replaced node's face is `drain.drainNode` (wired to
`POST /control/faces/{faceId}/drain`, `C-08`) rather than a fixed sleep.

It does not restart anything itself. `probe.requestUpgrade` is the request and
`probe.reportedVersion` is the answer; both belong to whatever owns the process —
a `systemd` unit, a Kubernetes rollout, a shell script. A probe with no
`requestUpgrade` is a valid probe: the caller whose deploy tool replaces processes
leaves it out and lets the version report be the evidence. The orchestrator decides
**when** and **whether to continue**, which is the part that has the failure modes.
