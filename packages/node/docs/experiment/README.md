# Experiment suites

A named set of assertions a node can run against itself — _is this node still linearizable_,
_does this build survive a restart_. The suite is your code; this module schedules it, bounds it,
and reports what happened. It never interprets an assertion, because "linearizable" means
whatever the cluster package says it means.

`C-34` starts a run and answers with an identifier; `C-35` reads the report.

```ts
import { ExperimentRunner } from '@agentix-e/db-node/experiment';

const runner = new ExperimentRunner({ timeoutMs: 30_000 });
runner.define({
  name: 'linearizability',
  async run({ seed }) {
    const history = await replay(seed);
    return {
      assertions: [{ name: 'the history is linearizable', passed: isLinearizable(history), detail: '' }],
      metrics: { operations: history.length },
    };
  },
});

const { runId } = await runner.start({ suite: 'linearizability', seed: 7 });
runner.get(runId); // { status: "running", … } at first
```

## Two calls, because a suite takes time

A suite that restarts a node and waits for it to come back takes seconds. If `start` awaited it,
the control plane would hold a request open for that long, the first client timeout would abandon
a run that is still going, and a restart would lose the only record of what it found. So `start`
reserves an identifier and returns; the suite runs on a microtask; `get` answers at whatever point
the run has reached.

That is why a report carries a **`status`**: `running`, `complete` or `failed`. Without it, "still
running" would have to be spelled `allGreen: false`, which is exactly what a failed run looks
like — and a CI job that polled once would report a working node as broken.

## Status is not the same as greenness

| Field      | Meaning                                                               |
| ---------- | --------------------------------------------------------------------- |
| `status`   | `running`, `complete` or `failed`                                     |
| `passed`   | assertions that passed — always equal to the count in `assertions`    |
| `failed`   | assertions that failed; `passed + failed` is the number of assertions |
| `allGreen` | `complete`, at least one assertion, and nothing failed                |

`allGreen` requires **at least one assertion**. `[].every(…)` is `true`, and a suite that quietly
ran no checks would otherwise be indistinguishable from one that checked everything.

`passed` and `failed` are **derived** by the runner from the assertions it received. A suite that
returned `passed: 3` beside two assertions would be describing a run that did not happen, and the
report is precisely the artifact an operator trusts instead of re-reading the suite.

## What a suite may return

```ts
import type { ExperimentSuite } from '@agentix-e/db-node/experiment';

const suite: ExperimentSuite = {
  name: 'durability',
  async run(context) {
    return {
      assertions: [{ name: 'the value survived', passed: true, detail: 'read back after restart' }],
      metrics: { commits: 200, checkpoints: 5 },
    };
  },
};
```

| Part           | Rule                                                               |
| -------------- | ------------------------------------------------------------------ |
| `name`         | unique; a duplicate is refused rather than replaced                |
| `run(context)` | receives `{ seed }`; returns `ExperimentOutcome`                   |
| `assertions`   | each `{ name: non-empty string, passed: boolean, detail: string }` |
| `metrics`      | optional; each value a **finite number**                           |

A malformed assertion or a non-finite metric fails the run and says which one: `NaN` serialises
as `null`, and a dashboard that reads `null` shows a gap rather than a failure.

## Failure is information

A suite that throws does not fail the request. The throw becomes an assertion naming the suite,
the run's `status` becomes `failed`, and the caller polls the report as usual — turning it into a
`500` would make an unhealthy node look like a broken control plane, and the operator would go
and restart the wrong thing. A suite that never settles is bounded by `timeoutMs` and reported the
same way.

## Retention

The runner keeps the last `retain` **finished** runs (32 by default) and never evicts a running
one. Eviction is ordered by _completion_, not by creation: a slow run that started first finishes
last, and a policy driven by creation order would delete the report that has just been produced
while keeping the one nobody is looking at.

The constructor takes `ExperimentRunnerOptions`:

| Option      | Default  | Meaning                         |
| ----------- | -------- | ------------------------------- |
| `timeoutMs` | `60_000` | how long one suite may take     |
| `retain`    | `32`     | how many finished runs are kept |
| `newRunId`  | UUID     | source of run identifiers       |

## Metric names are namespaced

Every metric is reported as `<suite>.<metric>` — `{ "linearizability.operations": 12 }` — even when
a single suite ran. Two suites that both measure `p99Ms` must not overwrite each other, and the
same measurement must have the same key whether the request named one suite or ran them all.

## API page

- [`api/experiment-runs.md`](./api/experiment-runs.md) — `ExperimentRunner`, the report shape, and
  how a run is started, bounded and read.
