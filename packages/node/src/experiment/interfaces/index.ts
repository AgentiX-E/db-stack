/**
 * The port an experiment runner offers.
 *
 * Two calls, because a suite can take minutes: `start` answers immediately with
 * an identifier, and `get` answers what has happened so far. A single blocking
 * call would hold an HTTP connection open for the length of the suite, and the
 * first timeout on the client side would abandon a run that is still going.
 *
 * @module @agentix-e/db-node/experiment
 */

export type {
  ExperimentAssertion,
  ExperimentContext,
  ExperimentOutcome,
  ExperimentReport,
  ExperimentRequest,
  ExperimentRunnerOptions,
  ExperimentStatus,
  ExperimentSuite,
} from './types.js';

import type { ExperimentReport, ExperimentRequest, ExperimentSuite } from './types.js';

/** Runs experiment suites and remembers the last few runs. */
export interface IExperimentRunner {
  /** Register a suite. A duplicate name is refused rather than replaced. */
  define(suite: ExperimentSuite): void;
  /** Start a run and return its identifier before the suite finishes. */
  start(request: ExperimentRequest): Promise<{ readonly runId: string }>;
  /** The report of one run, or `null` if no run by that id is retained. */
  get(runId: string): ExperimentReport | null;
}
