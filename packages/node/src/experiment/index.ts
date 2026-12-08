/**
 * Experiment suites: start a run, poll it, read what it asserted.
 *
 * ```ts
 * import { ExperimentRunner } from "@agentix-e/db-node/experiment";
 *
 * const runner = new ExperimentRunner({ timeoutMs: 30_000 });
 * runner.define({
 *   name: "linearizability",
 *   async run({ seed }) {
 *     const history = await replayRandomHistory(seed);
 *     return {
 *       assertions: [{ name: "history is linearizable", passed: isLinearizable(history), detail: "" }],
 *       metrics: { operations: history.length },
 *     };
 *   },
 * });
 *
 * const { runId } = await runner.start({ suite: "linearizability", seed: 7 });
 * // ... later
 * runner.get(runId);   // { status, assertions, passed, failed, allGreen, metrics }
 * ```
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
} from './interfaces/types.js';
export type { IExperimentRunner } from './interfaces/index.js';

export { ExperimentError } from './errors.js';
export { ExperimentRunner } from './impl/ExperimentRunner.js';
