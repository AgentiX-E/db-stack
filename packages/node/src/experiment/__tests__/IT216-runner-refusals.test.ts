/**
 * The runner's refusals, one case per comparison the mutation run left alive.
 *
 * The runner is where host code meets a promise: a suite is somebody else's
 * function, and everything it returns is validated here rather than trusted.
 * IT-216 left thirty-two of those validations unjudged — every one of them a
 * condition that, reversed, turns a broken suite into a green report. These
 * cases fail the *run* rather than a request, which is the distinction the
 * module exists to make, so each one reads the report the poller would read.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExperimentError } from '../errors.js';
import { ExperimentRunner } from '../impl/ExperimentRunner.js';
import type { ExperimentAssertion, ExperimentOutcome, ExperimentReport, ExperimentSuite } from '../interfaces/types.js';

let counter = 0;

/** A runner whose run identifiers the case chose. */
function runner(options: { timeoutMs?: number; retain?: number } = {}): ExperimentRunner {
  counter = 0;
  return new ExperimentRunner({
    ...options,
    newRunId: () => {
      counter += 1;
      return `run-${counter}`;
    },
  });
}

/** A suite that answers with whatever the case hands it, without waiting. */
function returns(outcome: unknown): ExperimentSuite {
  return { name: 'probe', run: () => Promise.resolve(outcome as ExperimentOutcome) };
}

/** Poll the report until it leaves `running`, as a real client would. */
async function settle(target: ExperimentRunner, runId: string): Promise<ExperimentReport> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const report = target.get(runId);
    if (report !== null && report.status !== 'running') return report;
    if (Date.now() > deadline) throw new Error('the run did not settle within the budget');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function passing(name = 'a check'): ExperimentAssertion {
  return { name, passed: true, detail: 'it held' };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('a suite being registered', () => {
  it('AC-G137: refuses a value that is not an object with a non-empty name', () => {
    const target = runner();
    const callable = Object.assign(function probe() {}, { run: () => Promise.resolve({ assertions: [] }) });
    for (const value of [null, 'suite', 7, {}, { name: '' }, { name: 5 }, callable]) {
      expect(() => target.define(value as unknown as ExperimentSuite)).toThrow(
        'an experiment suite needs a non-empty name',
      );
    }
  });

  it('AC-G138: refuses a suite with a name and no run function, naming the suite', () => {
    const target = runner();
    expect(() => target.define({ name: 'linearizable' } as unknown as ExperimentSuite)).toThrow(
      'the experiment suite "linearizable" has no run function',
    );
  });

  it('AC-G139: refuses a name that is already registered, rather than replacing it', () => {
    const target = runner();
    target.define(returns({ assertions: [passing()] }));
    expect(() => target.define(returns({ assertions: [passing()] }))).toThrow(
      'an experiment suite named "probe" is already registered',
    );
  });

  it('AC-G140: refuses to start on a node with nothing registered, saying so', async () => {
    await expect(runner().start({})).rejects.toThrow(
      'this node registers no experiment suites, so there is nothing to run',
    );
  });
});

describe('a run being started', () => {
  it('AC-G141: names every registered suite when the requested one does not exist', async () => {
    const target = runner();
    target.define({ name: 'linearizable', run: () => Promise.resolve({ assertions: [passing()] }) });
    target.define({ name: 'restart', run: () => Promise.resolve({ assertions: [passing()] }) });

    await expect(target.start({ suite: 'missing' })).rejects.toThrow(
      'no experiment suite is registered as "missing"; this node registers linearizable, restart',
    );
  });

  it('AC-G142: refuses a seed that is not an integer, naming what it received', async () => {
    const target = runner();
    target.define(returns({ assertions: [passing()] }));
    await expect(target.start({ seed: 1.5 })).rejects.toThrow('seed must be an integer, received 1.5');
    await expect(target.start({ seed: Number.NaN })).rejects.toThrow('seed must be an integer, received NaN');
  });

  it('AC-G143: refuses an identifier a retained run already uses', async () => {
    const target = new ExperimentRunner({ newRunId: () => 'fixed' });
    target.define(returns({ assertions: [passing()] }));

    await target.start({});
    await expect(target.start({})).rejects.toThrow('the run identifier "fixed" is already in use by a retained run');
  });

  it('AC-G144: refuses a timeout that is not a positive integer, and a retention below one', () => {
    expect(() => new ExperimentRunner({ timeoutMs: 0 })).toThrow('timeoutMs must be a positive integer, received 0');
    expect(() => new ExperimentRunner({ timeoutMs: 1.5 })).toThrow(
      'timeoutMs must be a positive integer, received 1.5',
    );
    expect(() => new ExperimentRunner({ retain: 0 })).toThrow('retain must be an integer of at least 1, received 0');
    expect(() => new ExperimentRunner({ retain: 1.5 })).toThrow(
      'retain must be an integer of at least 1, received 1.5',
    );
  });
});

describe('an outcome the runner cannot read', () => {
  it('AC-G145: a suite that returns no assertions array becomes a failed run, not a request error', async () => {
    for (const outcome of [null, 'done', 7, {}]) {
      const target = runner();
      target.define(returns(outcome));
      const report = await settle(target, (await target.start({})).runId);

      expect(report.status).toBe('failed');
      expect(report.assertions).toEqual([
        { name: 'probe: outcome', passed: false, detail: 'the suite returned no assertions array' },
      ]);
      expect(report.allGreen).toBe(false);
    }
  });

  it('AC-G146: each malformed assertion is reported with its index, and the run fails', async () => {
    const callable = Object.assign(function aCheck() {}, {
      passed: true,
      detail: 'it held',
    });
    const malformed: unknown[] = [
      null,
      callable,
      'passed',
      { passed: true, detail: 'no name' },
      { name: '', passed: true, detail: '' },
      { name: 'a check', passed: 'yes', detail: '' },
      { name: 'a check', passed: true },
    ];

    for (const assertion of malformed) {
      const target = runner();
      target.define(returns({ assertions: [passing(), assertion] }));
      const report = await settle(target, (await target.start({})).runId);

      expect(report.status).toBe('failed');
      expect(report.assertions[1]).toEqual({
        name: 'probe: assertion 1',
        passed: false,
        detail: 'the suite returned an assertion without a name, a boolean `passed` and a string `detail`',
      });
      // The well-formed assertion before it is kept: one bad entry is a reason to
      // fail the run, not a reason to discard what the suite did manage to say.
      expect(report.passed).toBe(1);
      expect(report.failed).toBe(1);
    }
  });

  it('AC-G147: metrics that are not an object fail the run, and are not partially read', async () => {
    for (const metrics of [[1, 2], 'fast', 7]) {
      const target = runner();
      target.define(returns({ assertions: [passing()], metrics }));
      const report = await settle(target, (await target.start({})).runId);

      expect(report.status).toBe('failed');
      expect(report.assertions.at(-1)).toEqual({
        name: 'probe: metrics',
        passed: false,
        detail: 'the suite returned metrics that are not an object',
      });
      expect(report.metrics).toEqual({});
    }
  });

  it('AC-G148: a metric that is not a finite number fails the run, naming the measurement', async () => {
    const target = runner();
    target.define(returns({ assertions: [passing()], metrics: { p99Ms: 12, ratio: Number.POSITIVE_INFINITY } }));
    const report = await settle(target, (await target.start({})).runId);

    expect(report.status).toBe('failed');
    expect(report.assertions.at(-1)).toEqual({
      name: 'probe: metric ratio',
      passed: false,
      detail: 'the suite measured Infinity, which is not a finite number',
    });
    // The finite one was still recorded, under the suite's namespace.
    expect(report.metrics).toEqual({ 'probe.p99Ms': 12 });
  });

  it('AC-G148a: a callable outcome and a non-numeric metric both fail the run', async () => {
    const callable = Object.assign(function outcome() {}, { assertions: [passing()] });
    const callableTarget = runner();
    callableTarget.define(returns(callable));
    const callableReport = await settle(callableTarget, (await callableTarget.start({})).runId);
    expect(callableReport.status).toBe('failed');
    expect(callableReport.assertions).toEqual([
      { name: 'probe: outcome', passed: false, detail: 'the suite returned no assertions array' },
    ]);

    const metricTarget = runner();
    metricTarget.define(returns({ assertions: [passing()], metrics: { label: 'fast' } }));
    const metricReport = await settle(metricTarget, (await metricTarget.start({})).runId);
    expect(metricReport.status).toBe('failed');
    expect(metricReport.assertions.at(-1)).toEqual({
      name: 'probe: metric label',
      passed: false,
      detail: 'the suite measured fast, which is not a finite number',
    });
  });

  it('AC-G149: namespaces a metric by suite, so two suites cannot overwrite one another', async () => {
    const target = runner();
    target.define({ name: 'one', run: () => Promise.resolve({ assertions: [passing()], metrics: { p99Ms: 5 } }) });
    target.define({ name: 'two', run: () => Promise.resolve({ assertions: [passing()], metrics: { p99Ms: 9 } }) });

    const report = await settle(target, (await target.start({})).runId);
    expect(report.metrics).toEqual({ 'one.p99Ms': 5, 'two.p99Ms': 9 });
    expect(report.status).toBe('complete');
    expect(report.allGreen).toBe(true);
  });
});

describe('what a report may claim', () => {
  it('AC-G150: a run that asserts nothing is complete and not green', async () => {
    const target = runner();
    target.define(returns({ assertions: [] }));
    const report = await settle(target, (await target.start({})).runId);

    expect(report.status).toBe('complete');
    expect(report.allGreen).toBe(false);
    expect(report.passed).toBe(0);
    expect(report.failed).toBe(0);
  });

  it('AC-G151: a failing assertion finishes the run and leaves it red', async () => {
    // `status` answers "did the run execute", `allGreen` answers "did the checks
    // hold". A suite that ran and said no is a complete run with a red result —
    // reporting it as `failed` would make an unhealthy node look like a broken
    // runner, which is the confusion the two fields exist to prevent.
    const target = runner();
    target.define(returns({ assertions: [{ name: 'held', passed: false, detail: 'it did not' }] }));
    const report = await settle(target, (await target.start({})).runId);

    expect(report).toMatchObject({ status: 'complete', passed: 0, failed: 1, allGreen: false });
  });

  it('AC-G152: a suite that throws becomes an assertion carrying its message, not a 500', async () => {
    const target = runner();
    target.define({
      name: 'restart',
      run: () => Promise.reject(new Error('the node did not come back')),
    });
    const report = await settle(target, (await target.start({})).runId);

    expect(report.status).toBe('failed');
    expect(report.assertions).toEqual([{ name: 'restart: run', passed: false, detail: 'the node did not come back' }]);
  });

  it('AC-G153: a suite that throws a value rather than an error reports the value', async () => {
    const target = runner();
    target.define({ name: 'restart', run: () => Promise.reject('it did not hold') });
    const report = await settle(target, (await target.start({})).runId);

    expect(report.assertions).toEqual([{ name: 'restart: run', passed: false, detail: 'it did not hold' }]);
  });

  it('AC-G154: a suite that never settles becomes a failed run at the deadline', async () => {
    const target = runner({ timeoutMs: 20 });
    target.define({ name: 'stuck', run: () => new Promise<ExperimentOutcome>(() => undefined) });
    const report = await settle(target, (await target.start({})).runId);

    expect(report.status).toBe('failed');
    expect(report.assertions).toEqual([
      { name: 'stuck: run', passed: false, detail: 'the suite "stuck" did not finish within 20 ms' },
    ]);
  });

  it('AC-G155: the deadline is cleared when the suite answers, so it cannot fire later', async () => {
    // Fake timers make the leftover timer observable rather than a hypothesis: a
    // `within` that forgot its `finally` would still be holding one probe.
    vi.useFakeTimers();
    const target = runner({ timeoutMs: 5_000 });
    target.define(returns({ assertions: [passing()] }));

    const { runId } = await target.start({});
    await vi.advanceTimersByTimeAsync(0);
    const report = target.get(runId);

    expect(report?.status).toBe('complete');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('AC-G156: hands out a copy, so a caller cannot rewrite a finished report', async () => {
    const target = runner();
    target.define(returns({ assertions: [passing()] }));
    const runId = (await target.start({})).runId;
    await settle(target, runId);

    const read = target.get(runId) as ExperimentReport;
    (read as { status: string }).status = 'failed';
    (read.assertions as ExperimentAssertion[]).length = 0;

    expect(target.get(runId)).toMatchObject({ status: 'complete', passed: 1 });
  });

  it('AC-G157: keeps only the runs that finished last', async () => {
    const target = runner({ retain: 2 });
    target.define({ name: 'quick', run: () => Promise.resolve({ assertions: [passing()] }) });

    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      const { runId } = await target.start({});
      ids.push(runId);
      await settle(target, runId);
    }

    expect(target.get(ids[0] as string)).toBeNull();
    expect(target.get(ids[1] as string)).not.toBeNull();
    expect(target.get(ids[2] as string)).not.toBeNull();
  });
});
