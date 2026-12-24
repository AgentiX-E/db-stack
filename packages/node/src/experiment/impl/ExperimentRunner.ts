/**
 * Runs experiment suites and reports what happened.
 *
 * ## The run is asynchronous on purpose
 *
 * A suite that restarts a node and waits for it to come back takes seconds. If
 * `start` awaited it, the control plane would hold a request open for that long,
 * the first client timeout would abandon a run that is still going, and a
 * restart would lose the only record of what it found. So `start` reserves an
 * identifier and returns; the suite runs on a microtask; `get` answers at
 * whatever point the run has reached.
 *
 * The consequence is that `get` must be able to describe a run that is *not
 * finished yet*, which is what `status` is for — see `ExperimentReport`.
 *
 * ## Counts are derived, never accepted
 *
 * A suite returns assertions; the runner counts them. A suite that returned
 * `passed: 3` beside two assertions would be describing a run that did not
 * happen, and a report is precisely the artifact an operator trusts instead of
 * re-reading the suite.
 *
 * ## A suite that throws is a failed run, not a failed request
 *
 * Verification answering "no" is information. So the throw becomes an assertion
 * that names the suite and carries the message, the run's status becomes
 * `failed`, and the caller polls the report as usual. Turning it into a `500`
 * would make an unhealthy node look like a broken control plane, and the
 * operator would go and restart the wrong thing.
 *
 * @module @agentix-e/db-node/experiment
 */

import { randomUUID } from 'node:crypto';

import type {
  ExperimentAssertion,
  ExperimentOutcome,
  ExperimentReport,
  ExperimentRequest,
  ExperimentRunnerOptions,
  ExperimentStatus,
  ExperimentSuite,
} from '../interfaces/types.js';
import type { IExperimentRunner } from '../interfaces/index.js';
import { ExperimentError } from '../errors.js';

/** How long one suite may take before the run is reported as failed. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** How many finished runs are kept. Running runs are never evicted. */
const DEFAULT_RETAIN = 32;

export class ExperimentRunner implements IExperimentRunner {
  private readonly suites = new Map<string, ExperimentSuite>();
  private readonly runs = new Map<string, ExperimentReport>();
  /**
   * Identifiers in the order their runs *finished*.
   *
   * Not the order they were started, and not the order the map holds them: a
   * slow run that started first finishes last, and a retention policy driven by
   * creation order would evict the report that has just been produced while
   * keeping the one nobody is looking at. A running run is never in this list,
   * which is what makes "retention never destroys work in progress" true by
   * construction rather than by a check.
   */
  private readonly finished = Array.of<string>();
  private readonly newRunId: () => string;
  private readonly timeoutMs: number;
  private readonly retain: number;

  constructor(options: ExperimentRunnerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new ExperimentError(`timeoutMs must be a positive integer, received ${String(options.timeoutMs)}`);
    }
    this.retain = options.retain ?? DEFAULT_RETAIN;
    if (!Number.isSafeInteger(this.retain) || this.retain < 1) {
      throw new ExperimentError(`retain must be an integer of at least 1, received ${String(options.retain)}`);
    }
    this.newRunId = options.newRunId ?? (() => randomUUID());
  }

  define(suite: ExperimentSuite): void {
    if (typeof suite !== 'object' || suite === null || typeof suite.name !== 'string' || suite.name.length === 0) {
      throw new ExperimentError('an experiment suite needs a non-empty name');
    }
    if (typeof suite.run !== 'function') {
      throw new ExperimentError(`the experiment suite "${suite.name}" has no run function`);
    }
    if (this.suites.has(suite.name)) {
      // Replacing a suite would change what an identifier means between two
      // runs, and an operator comparing yesterday's report with today's would be
      // comparing two different checks under one name.
      throw new ExperimentError(`an experiment suite named "${suite.name}" is already registered`);
    }
    this.suites.set(suite.name, suite);
  }

  async start(request: ExperimentRequest): Promise<{ readonly runId: string }> {
    const registered = [...this.suites.keys()];
    if (registered.length === 0) {
      throw new ExperimentError('this node registers no experiment suites, so there is nothing to run');
    }
    const selected = this.select(request.suite, registered);
    const seed = request.seed ?? 0;
    if (!Number.isSafeInteger(seed)) {
      throw new ExperimentError(`seed must be an integer, received ${String(request.seed)}`);
    }
    const runId = this.newRunId();
    if (this.runs.has(runId)) {
      throw new ExperimentError(`the run identifier "${runId}" is already in use by a retained run`);
    }
    this.runs.set(runId, {
      runId,
      status: 'running',
      assertions: [],
      passed: 0,
      failed: 0,
      allGreen: false,
      metrics: {},
    });
    // A microtask, not `await`: the caller gets its identifier before any suite
    // code runs, so a suite that blocks for a second cannot delay the response
    // that tells the caller where to look for it.
    queueMicrotask(() => {
      void this.execute(runId, selected, seed);
    });
    return { runId };
  }

  get(runId: string): ExperimentReport | null {
    const report = this.runs.get(runId);
    return report === undefined ? null : structuredClone(report);
  }

  private select(requested: string | undefined, registered: readonly string[]): readonly string[] {
    if (requested === undefined) return registered;
    if (!this.suites.has(requested)) {
      // Naming the registered suites is the difference between a 400 an
      // operator can act on and one they have to read the source to decode.
      throw new ExperimentError(
        `no experiment suite is registered as "${requested}"; this node registers ${registered.join(', ')}`,
      );
    }
    return [requested];
  }

  private async execute(runId: string, names: readonly string[], seed: number): Promise<void> {
    const assertions: ExperimentAssertion[] = [];
    const metrics: Record<string, number> = {};
    let broke = false;
    for (const name of names) {
      const suite = this.suites.get(name) as ExperimentSuite;
      let outcome: ExperimentOutcome;
      try {
        outcome = await within(suite.run({ seed }), this.timeoutMs, name);
      } catch (error) {
        broke = true;
        assertions.push({ name: `${name}: run`, passed: false, detail: reasonOf(error) });
        continue;
      }
      if (!absorb(outcome, name, assertions, metrics)) broke = true;
    }
    this.finish(runId, broke ? 'failed' : 'complete', assertions, metrics);
  }

  private finish(
    runId: string,
    status: ExperimentStatus,
    assertions: readonly ExperimentAssertion[],
    metrics: Readonly<Record<string, number>>,
  ): void {
    let passed = 0;
    for (const assertion of assertions) if (assertion.passed) passed += 1;
    const failed = assertions.length - passed;
    this.runs.set(runId, {
      runId,
      status,
      assertions,
      passed,
      failed,
      allGreen: assertions.length > 0 && failed === 0,
      metrics,
    });
    this.finished.push(runId);
    while (this.finished.length > this.retain) {
      this.runs.delete(this.finished.shift() as string);
    }
  }
}

/**
 * Take one suite's outcome into the run, or explain why it cannot be read.
 *
 * Validation is strict and local: a suite is host code, and host code that
 * returns `detail: undefined` would put a `null` where the contract promises a
 * string — after the fact, in a JSON response, far from the suite that did it.
 *
 * @returns whether the outcome was usable.
 */
function absorb(
  outcome: ExperimentOutcome,
  suite: string,
  assertions: ExperimentAssertion[],
  metrics: Record<string, number>,
): boolean {
  if (typeof outcome !== 'object' || outcome === null || !Array.isArray(outcome.assertions)) {
    assertions.push({ name: `${suite}: outcome`, passed: false, detail: 'the suite returned no assertions array' });
    return false;
  }
  let usable = true;
  for (const [index, assertion] of outcome.assertions.entries()) {
    if (
      typeof assertion !== 'object' ||
      assertion === null ||
      typeof assertion.name !== 'string' ||
      assertion.name.length === 0 ||
      typeof assertion.passed !== 'boolean' ||
      typeof assertion.detail !== 'string'
    ) {
      assertions.push({
        name: `${suite}: assertion ${index}`,
        passed: false,
        detail: 'the suite returned an assertion without a name, a boolean `passed` and a string `detail`',
      });
      usable = false;
      continue;
    }
    assertions.push({ name: assertion.name, passed: assertion.passed, detail: assertion.detail });
  }
  const measured = outcome.metrics;
  if (measured !== undefined) {
    if (typeof measured !== 'object' || measured === null || Array.isArray(measured)) {
      assertions.push({
        name: `${suite}: metrics`,
        passed: false,
        detail: 'the suite returned metrics that are not an object',
      });
      return false;
    }
    for (const [key, value] of Object.entries(measured)) {
      // `NaN` and `Infinity` become `null` in JSON. A metric that a dashboard
      // reads as null is worse than a run that says its numbers could not be
      // read, because null renders as a gap rather than as a failure.
      // `Number.isFinite` is false for every non-number as well as for NaN and
      // Infinity, so the check is one call and the guard cannot be relaxed into
      // an equivalent arm.
      if (!Number.isFinite(value)) {
        assertions.push({
          name: `${suite}: metric ${key}`,
          passed: false,
          detail: `the suite measured ${String(value)}, which is not a finite number`,
        });
        usable = false;
        continue;
      }
      metrics[`${suite}.${key}`] = value as number;
    }
  }
  return usable;
}

/** Await `work`, refusing after `timeoutMs` with a message that names the suite. */
async function within<T>(work: Promise<T>, timeoutMs: number, suite: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ExperimentError(`the suite "${suite}" did not finish within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** A thrown value as one sentence for the report. */
function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
