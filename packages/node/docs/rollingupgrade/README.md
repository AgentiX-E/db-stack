# @agentix-e/db-node/rollingupgrade

**Coordinate a version replacement across a host-supplied fleet — batches, canary, version verification, health gates and rollback policies.**

The orchestration is the feature; the drain, restart and health evidence are callbacks you supply. It decides *when* and *whether to continue*, and it has no knowledge of cluster membership or quorum — the host orders voters one at a time.

---

## Features

- **Four batch strategies** — fixed size, percentage, one by one, all at once
- **Canary phase** — configurable fraction, bake time (floor of 10 s), required checks, automatic promotion
- **Five rollback policies** — first failure, batch threshold, canary failure, SLO degradation, manual only; a policy marks nodes `rolled_back` and the host performs the version restore
- **Drain window** — wait `connectionDrainMs`, then request replacement; an optional `forceStop` handles timeout
- **Pause at batch boundaries** — never mid-batch
- **Injectable clock** — `sleep` is a parameter, so a test does not wait out a bake time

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
});
```

---

## API Reference

### `RollingUpgradeOrchestrator`

| Member | Return | Description |
|---|---|---|
| `constructor(opts?)` | — | `{ minBakeMs?, sleep? }` |
| `execute(plan)` | `Promise<RollingUpgradeStats>` | Runs the plan; throws on an invalid plan before touching anything |
| `registerHealthCheck(name, fn)` | `void` | A named check that gates promotion |
| `getPhase()` | `UpgradePhase` | `idle` … `rolling` … `completed` / `failed` / `aborted` / `paused` |
| `getBatches()` | `UpgradeBatch[]` | Batch and per-node state |
| `getEvents()` | `RollingUpgradeEvent[]` | The audit trail |
| `getStats()` | `RollingUpgradeStats \| null` | Aggregate counts |
| `pause()` / `resume()` | `Promise<void>` | Takes effect at a batch boundary |
| `rollback()` | `Promise<RollingUpgradeStats>` | Mark upgraded nodes `rolled_back` and emit the rollback events; host restores the previous versions |

### `RollingUpgradePlan`

| Field | Meaning |
|---|---|
| `batchStrategy` | `fixed_size`, `percentage`, `one_by_one`, `all_at_once` |
| `canary` | `CanaryConfig`; omit for no canary phase |
| `rollbackTrigger` | Which failure stops the run |
| `batchFailureThreshold` | Fraction a batch may fail, for `on_batch_threshold` |
| `drain` | `timeoutMs`, `waitForInflight`, `connectionDrainMs` |
| `healthCheckNames` | Which registered checks gate promotion |
| `maxDurationMs` | Abort the whole run past this |

---

## Documentation

- [`docs/api/rolling-upgrade.md`](docs/api/rolling-upgrade.md) — the per-batch order of operations, why the canary bake time has a floor, and what a drain timeout does instead of giving up

---

## License

MIT
