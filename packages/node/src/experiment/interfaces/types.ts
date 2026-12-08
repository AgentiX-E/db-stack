/**
 * The vocabulary of a verification experiment.
 *
 * An experiment is a named suite of assertions a node can run against itself —
 * "is this node still linearizable", "does this build survive a restart". The
 * suite is host code, registered by whoever assembled the node; this package
 * schedules it, bounds it, and reports what happened. It never interprets an
 * assertion, because "linearizable" means whatever the cluster package says it
 * means, and a node package that guessed would be the wrong author.
 *
 * @module @agentix-e/db-node/experiment
 */

/**
 * How far a run has got.
 *
 * `running` is a state, not a soft failure. The endpoint returns a run
 * identifier to poll, so a caller *will* read a report before the suite has
 * finished, and a report with no status would have to spell "still running" as
 * `allGreen: false` — which is exactly what a failed run looks like. A CI job
 * that polled once would then report a working node as broken.
 */
export type ExperimentStatus = 'running' | 'complete' | 'failed';

/** One assertion of a run, in the shape the endpoint promises. */
export interface ExperimentAssertion {
  /** What was asserted, in the suite's own words. */
  readonly name: string;
  readonly passed: boolean;
  /** Why it passed or failed. May be empty; is never absent. */
  readonly detail: string;
}

/** The report of one run. */
export interface ExperimentReport {
  readonly runId: string;
  readonly status: ExperimentStatus;
  readonly assertions: readonly ExperimentAssertion[];
  /** Assertions that passed. Always equal to the count in `assertions`. */
  readonly passed: number;
  /** Assertions that failed. `passed + failed` is the number of assertions. */
  readonly failed: number;
  /**
   * Whether the run finished, asserted at least one thing, and nothing failed.
   *
   * A run that asserted nothing is not green. `[].every(…)` is `true`, and a
   * suite that silently ran no checks would otherwise be indistinguishable from
   * one that checked everything.
   */
  readonly allGreen: boolean;
  /**
   * Numbers the suite measured, keyed `<suite>.<metric>`.
   *
   * Namespaced even when a single suite ran, so that running all suites and
   * running one of them produce the same key for the same measurement — and so
   * two suites cannot silently overwrite each other's `p99Ms`.
   */
  readonly metrics: Readonly<Record<string, number>>;
}

/** What a caller asks to run. */
export interface ExperimentRequest {
  /** A registered suite name; omitted runs every registered suite. */
  readonly suite?: string;
  /** Seed for anything the suite randomises. Defaults to 0, not to the clock. */
  readonly seed?: number;
}

/** What a suite is handed. */
export interface ExperimentContext {
  readonly seed: number;
}

/** What a suite returns. */
export interface ExperimentOutcome {
  readonly assertions: readonly ExperimentAssertion[];
  readonly metrics?: Readonly<Record<string, number>>;
}

/** How an `ExperimentRunner` is configured. */
export interface ExperimentRunnerOptions {
  /** Source of run identifiers. Defaults to a UUID, which no caller can guess. */
  readonly newRunId?: () => string;
  /** Per-suite deadline in milliseconds. */
  readonly timeoutMs?: number;
  /** How many finished runs to keep. Running runs are never evicted. */
  readonly retain?: number;
}

/** A suite a host registers. */
export interface ExperimentSuite {
  /** Unique name, used as the metric prefix and as the request's `suite`. */
  readonly name: string;
  run(context: ExperimentContext): Promise<ExperimentOutcome>;
}
