# Experiment runs

`ExperimentRunner` registers suites, starts runs, and remembers the last few of them. It is the
host side of `C-34` and `C-35`; the control plane's adapter is `experimentRunsPort`.

```ts
import { ExperimentRunner } from '@agentix-e/db-node/experiment';

const runner = new ExperimentRunner({ timeoutMs: 30_000, retain: 16 });
runner.define({ name: 'linearizability', run: async ({ seed }) => ({ assertions: [], metrics: {} }) });

const { runId } = await runner.start({ suite: 'linearizability', seed: 7 });
runner.get(runId);
```

## `ExperimentRunner`

| Member           | Contract                                                              |
| ---------------- | --------------------------------------------------------------------- |
| `define(suite)`  | Registers a suite. A duplicate name is **refused**, not replaced.     |
| `start(request)` | Reserves an identifier and returns it before any suite code runs.     |
| `get(runId)`     | The report, or `null` for a run that is not retained. Returns a copy. |

Registering the same name twice is refused because replacing it would change what the name means
between two runs, and an operator comparing yesterday's report with today's would be comparing
two different checks under one name.

`get` returns a deep copy: a caller that annotated a report could otherwise change what the
runner remembers, and the next reader would see an assertion nobody made.

## `start`

| Request field | Rule                                                       |
| ------------- | ---------------------------------------------------------- |
| `suite`       | a registered name; **omitted runs every registered suite** |
| `seed`        | an integer; **defaults to 0, not to the clock**            |

A clock-derived default would make two runs of the same suite incomparable, which is the one
thing a verification suite exists to avoid.

Two things are refused rather than guessed at:

- **an unknown suite name** — the refusal lists the registered names, which is the difference
  between a `400` an operator can act on and one they have to read the source to decode;
- **a runner with no suites** — an empty run would answer `allGreen: false` and look like a
  failure of the node rather than a missing registration.

## `ExperimentReport`

```ts
import type { ExperimentReport } from '@agentix-e/db-node/experiment';

const report: ExperimentReport = {
  runId: '…',
  status: 'complete',
  assertions: [{ name: 'the history is linearizable', passed: true, detail: '' }],
  passed: 1,
  failed: 0,
  allGreen: true,
  metrics: { 'linearizability.operations': 12 },
};
```

| Field        | Notes                                                               |
| ------------ | ------------------------------------------------------------------- |
| `status`     | `running` · `complete` · `failed`                                   |
| `assertions` | in the suite's order; duplicates across suites are allowed and flat |
| `passed`     | derived from `assertions`                                           |
| `failed`     | `assertions.length - passed`                                        |
| `allGreen`   | `complete` **and** at least one assertion **and** `failed === 0`    |
| `metrics`    | `<suite>.<metric>`, every value a finite number                     |

A run that is still in flight reports `status: "running"`, no assertions, `passed: 0`,
`failed: 0`, `allGreen: false` and no metrics. That is not a failure — it is a run that has not
finished, and the field that says so is `status`.

## How a failed run is described

| What happened                   | Assertion added                             |
| ------------------------------- | ------------------------------------------- |
| the suite threw                 | `<suite>: run` with the message             |
| the suite exceeded `timeoutMs`  | `<suite>: run` with the deadline and budget |
| no `assertions` array           | `<suite>: outcome`                          |
| an assertion of the wrong shape | `<suite>: assertion <index>`                |
| `metrics` not an object         | `<suite>: metrics`                          |
| a metric that is not finite     | `<suite>: metric <key>`                     |

Each one names the suite, because a report with twenty assertions and one failure has to say
which suite produced the failure without the reader opening the source.

## Related errors

`ExperimentError` is raised for a request this node cannot honour — an unknown suite, a seed that
is not an integer, a duplicate name. The control-plane adapter translates exactly that class into
`400 E_PROTOCOL`; everything else travels as an ordinary error and becomes a `500`.
