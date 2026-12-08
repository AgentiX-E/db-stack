/**
 * The experiment runner, driven through the two calls a poller makes.
 *
 * The suites here are real promises the test controls — a deferred, a throw, a
 * promise that never settles — because the properties under test are about
 * *when* the runner reads them: that `start` answers before a suite finishes,
 * that a suite which hangs becomes a failed run rather than a stuck one, and that
 * the counts in a report are the runner's rather than the suite's.
 */

import { describe, expect, it } from 'vitest';

import { ExperimentError } from '../errors.js';
import { ExperimentRunner } from '../impl/ExperimentRunner.js';
import type { ExperimentReport, ExperimentSuite } from '../interfaces/types.js';

/** A promise whose settlement the test decides. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Wait until `predicate` holds, rather than sleeping for a guessed interval. */
async function until(predicate: () => boolean, budgetMs = 2_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition did not hold within the budget');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A runner whose identifiers the test chose, so a report can be named. */
function runnerWithIds(options: { timeoutMs?: number; retain?: number } = {}): {
  runner: ExperimentRunner;
  ids: string[];
} {
  const ids: string[] = [];
  let counter = 0;
  const runner = new ExperimentRunner({
    ...options,
    newRunId: () => {
      counter += 1;
      const id = `run-${counter}`;
      ids.push(id);
      return id;
    },
  });
  return { runner, ids };
}

function suite(name: string, run: ExperimentSuite['run']): ExperimentSuite {
  return { name, run };
}

/** A suite that answers at once with one passing assertion. */
function passing(name: string, metrics: Record<string, number> = {}): ExperimentSuite {
  return suite(name, () =>
    Promise.resolve({ assertions: [{ name: `${name} holds`, passed: true, detail: '' }], metrics }),
  );
}

describe('an experiment run', () => {
  it('AC-G50: start answers before the suite finishes, and get says it is still running', async () => {
    const { runner, ids } = runnerWithIds();
    const gate = deferred<{ assertions: [] }>();
    runner.define(suite('slow', () => gate.promise));

    const started = await runner.start({ suite: 'slow' });

    // The identifier exists before any suite code has produced anything, which
    // is the whole point of the endpoint: a suite that restarts a node takes
    // seconds, and a request held open for that long is a request the client
    // will abandon and the node will still be running.
    expect(started.runId).toBe('run-1');
    expect(ids).toEqual(['run-1']);
    const running = runner.get('run-1');
    expect(running).toMatchObject({ status: 'running', passed: 0, failed: 0, allGreen: false, assertions: [] });

    gate.resolve({ assertions: [] });
    await until(() => runner.get('run-1')?.status !== 'running');
    expect(runner.get('run-1')?.status).toBe('complete');
  });

  it('AC-G51: a request with no suite runs them all, and metrics are namespaced', async () => {
    const { runner } = runnerWithIds();
    runner.define(passing('linearizable', { p99Ms: 3 }));
    runner.define(passing('durability', { p99Ms: 7 }));

    await runner.start({});
    await until(() => runner.get('run-1')?.status === 'complete');
    const report = runner.get('run-1') as ExperimentReport;

    expect(report.assertions.map((assertion) => assertion.name)).toEqual(['linearizable holds', 'durability holds']);
    // Two suites both measuring `p99Ms` must not overwrite each other — a
    // report that silently kept one of the two numbers would be read as the
    // other suite's latency.
    expect(report.metrics).toEqual({ 'linearizable.p99Ms': 3, 'durability.p99Ms': 7 });
  });

  it('AC-G52: a named suite runs alone', async () => {
    const { runner } = runnerWithIds();
    runner.define(passing('one'));
    runner.define(passing('two'));

    await runner.start({ suite: 'two' });
    await until(() => runner.get('run-1')?.status === 'complete');

    expect(runner.get('run-1')?.assertions.map((assertion) => assertion.name)).toEqual(['two holds']);
  });

  it('AC-G53: an unknown suite name is refused, and the refusal names the ones that exist', async () => {
    const { runner } = runnerWithIds();
    runner.define(passing('linearizable'));

    // The difference between a 400 an operator can act on and one they have to
    // read the source to decode.
    await expect(runner.start({ suite: 'linearizble' })).rejects.toThrow(/linearizable/);
    expect(runner.get('run-1')).toBeNull();
  });

  it('AC-G54: a runner with no suites refuses to start rather than reporting an empty green run', async () => {
    const { runner } = runnerWithIds();
    await expect(runner.start({})).rejects.toBeInstanceOf(ExperimentError);
  });

  it('AC-G55: a suite that throws is a failed run that names the suite', async () => {
    const { runner } = runnerWithIds();
    runner.define(suite('broken', () => Promise.reject(new Error('the engine went away'))));

    await runner.start({ suite: 'broken' });
    await until(() => runner.get('run-1')?.status !== 'running');

    const report = runner.get('run-1') as ExperimentReport;
    expect(report.status).toBe('failed');
    expect(report.failed).toBe(1);
    expect(report.allGreen).toBe(false);
    expect(report.assertions[0]).toEqual({
      name: 'broken: run',
      passed: false,
      detail: 'the engine went away',
    });
  });

  it('AC-G56: a suite that never settles becomes a failed run instead of a stuck one', async () => {
    const { runner } = runnerWithIds({ timeoutMs: 5 });
    runner.define(suite('hangs', () => new Promise(() => undefined)));

    await runner.start({ suite: 'hangs' });
    await until(() => runner.get('run-1')?.status !== 'running');

    const report = runner.get('run-1') as ExperimentReport;
    expect(report.status).toBe('failed');
    expect(report.assertions[0]?.detail).toMatch(/did not finish within 5 ms/);
  });

  it('AC-G57: counts are derived from the assertions, and a malformed one fails the run', async () => {
    const { runner } = runnerWithIds();
    runner.define(
      suite('sloppy', () =>
        Promise.resolve({
          assertions: [
            { name: 'fine', passed: true, detail: '' },
            { name: '', passed: true, detail: '' },
          ],
        }),
      ),
    );

    await runner.start({ suite: 'sloppy' });
    await until(() => runner.get('run-1')?.status !== 'running');

    const report = runner.get('run-1') as ExperimentReport;
    expect(report.status).toBe('failed');
    expect(report.assertions).toEqual([
      { name: 'fine', passed: true, detail: '' },
      expect.objectContaining({ name: 'sloppy: assertion 1', passed: false }),
    ]);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
  });

  it('AC-G58: a metric that is not a finite number fails the run rather than becoming null in JSON', async () => {
    const { runner } = runnerWithIds();
    runner.define(
      suite('nan', () =>
        Promise.resolve({ assertions: [{ name: 'ok', passed: true, detail: '' }], metrics: { ratio: Number.NaN } }),
      ),
    );

    await runner.start({ suite: 'nan' });
    await until(() => runner.get('run-1')?.status !== 'running');

    const report = runner.get('run-1') as ExperimentReport;
    // `NaN` serialises as `null`. A dashboard that reads null shows a gap, and a
    // gap reads as "no data" rather than as "this suite lied about its numbers".
    expect(report.status).toBe('failed');
    expect(report.metrics).toEqual({});
    expect(report.assertions[1]?.name).toBe('nan: metric ratio');
  });

  it('AC-G59: a suite that returns no assertions array fails the run', async () => {
    const { runner } = runnerWithIds();
    runner.define(suite('empty', () => Promise.resolve({} as unknown as { assertions: [] })));

    await runner.start({ suite: 'empty' });
    await until(() => runner.get('run-1')?.status !== 'running');

    expect(runner.get('run-1')?.assertions).toEqual([
      { name: 'empty: outcome', passed: false, detail: 'the suite returned no assertions array' },
    ]);
  });

  it('AC-G60: a run that asserted nothing is complete but not green', async () => {
    const { runner } = runnerWithIds();
    runner.define(suite('vacuous', () => Promise.resolve({ assertions: [] })));

    await runner.start({ suite: 'vacuous' });
    await until(() => runner.get('run-1')?.status === 'complete');

    // `[].every(…)` is `true`. A suite that quietly ran no checks would
    // otherwise be indistinguishable from one that checked everything.
    expect(runner.get('run-1')).toMatchObject({ status: 'complete', passed: 0, failed: 0, allGreen: false });
  });

  it('AC-G61: an assertion that failed makes the run not green, with the count it implies', async () => {
    const { runner } = runnerWithIds();
    runner.define(
      suite('mixed', () =>
        Promise.resolve({
          assertions: [
            { name: 'a', passed: true, detail: '' },
            { name: 'b', passed: false, detail: 'it did not hold' },
            { name: 'c', passed: true, detail: '' },
          ],
          metrics: { operations: 3 },
        }),
      ),
    );

    await runner.start({ suite: 'mixed' });
    await until(() => runner.get('run-1')?.status === 'complete');

    expect(runner.get('run-1')).toMatchObject({
      status: 'complete',
      passed: 2,
      failed: 1,
      allGreen: false,
      metrics: { 'mixed.operations': 3 },
    });
  });

  it('AC-G62: only the last retained runs are kept, and a running run is never evicted', async () => {
    const { runner } = runnerWithIds({ retain: 1 });
    const gate = deferred<{ assertions: [] }>();
    runner.define(suite('gated', () => gate.promise));
    runner.define(passing('fast'));

    await runner.start({ suite: 'gated' });
    await runner.start({ suite: 'fast' });
    await until(() => runner.get('run-2')?.status === 'complete');

    // `run-2` finished and is retained; `run-1` is still running, so the
    // retention policy must not delete the only record of work in progress.
    expect(runner.get('run-1')?.status).toBe('running');
    expect(runner.get('run-2')?.status).toBe('complete');

    gate.resolve({ assertions: [] });
    await until(() => runner.get('run-1')?.status === 'complete');

    // Now that two runs have finished and one may be kept, the older one goes.
    expect(runner.get('run-2')).toBeNull();
    expect(runner.get('run-1')?.status).toBe('complete');
  });

  it('AC-G62b: metrics that are not an object of numbers fail the run', async () => {
    const { runner } = runnerWithIds();
    const bad = (name: string, metrics: unknown): ExperimentSuite =>
      suite(name, () => Promise.resolve({ assertions: [{ name: 'ok', passed: true, detail: '' }], metrics } as never));
    runner.define(bad('metrics-array', []));
    runner.define(bad('metrics-null', null));
    runner.define(bad('metrics-string', '3'));

    for (const [index, name] of ['metrics-array', 'metrics-null', 'metrics-string'].entries()) {
      await runner.start({ suite: name });
      await until(() => runner.get(`run-${index + 1}`)?.status !== 'running');
      const report = runner.get(`run-${index + 1}`) as ExperimentReport;
      expect(report.status).toBe('failed');
      expect(report.metrics).toEqual({});
      expect(report.assertions[1]?.name).toBe(`${name}: metrics`);
    }
    // An array, a null and a string are three different mistakes, and all three
    // would otherwise reach a report as a `metrics` field the contract does not
    // describe.
  });

  it('AC-G62c: a suite that rejects with something that is not an Error still names what happened', async () => {
    const { runner } = runnerWithIds();
    runner.define(suite('rude', () => Promise.reject('it just said no')));

    await runner.start({ suite: 'rude' });
    await until(() => runner.get('run-1')?.status === 'failed');

    expect(runner.get('run-1')?.assertions[0]).toEqual({
      name: 'rude: run',
      passed: false,
      detail: 'it just said no',
    });
  });

  it('AC-G63: an identifier that is not retained answers null', () => {
    const { runner } = runnerWithIds();
    expect(runner.get('never-issued')).toBeNull();
  });

  it('AC-G64: a duplicate suite name is refused rather than replaced', () => {
    const { runner } = runnerWithIds();
    runner.define(passing('linearizable'));
    // Replacing would change what a name means between two runs, and an operator
    // comparing yesterday's report with today's would be comparing two checks.
    expect(() => runner.define(passing('linearizable'))).toThrow(/already registered/);
  });

  it('AC-G65: a suite without a name or without a run function is refused', () => {
    const { runner } = runnerWithIds();
    expect(() => runner.define({ name: '', run: () => Promise.resolve({ assertions: [] }) })).toThrow(/non-empty name/);
    expect(() => runner.define({ name: 'x', run: undefined as unknown as ExperimentSuite['run'] })).toThrow(
      /no run function/,
    );
  });

  it('AC-G66: the seed is passed through, and defaults to zero rather than to the clock', async () => {
    const { runner } = runnerWithIds();
    const seen: number[] = [];
    runner.define(
      suite('seeded', async (context) => {
        seen.push(context.seed);
        return { assertions: [{ name: 'seen', passed: true, detail: '' }] };
      }),
    );

    await runner.start({ suite: 'seeded', seed: 7 });
    await until(() => runner.get('run-1')?.status === 'complete');
    await runner.start({ suite: 'seeded' });
    await until(() => runner.get('run-2')?.status === 'complete');

    // A clock-derived default would make two runs of the same suite
    // incomparable, which is the one thing a verification suite exists to avoid.
    expect(seen).toEqual([7, 0]);
    await expect(runner.start({ suite: 'seeded', seed: 1.5 })).rejects.toThrow(/integer/);
  });

  it('AC-G67: a report is a copy, so a caller cannot change what the runner remembers', async () => {
    const { runner } = runnerWithIds();
    runner.define(passing('linearizable'));
    await runner.start({ suite: 'linearizable' });
    await until(() => runner.get('run-1')?.status === 'complete');

    const report = runner.get('run-1') as ExperimentReport;
    (report.assertions as unknown as { name: string }[]).push({ name: 'invented' });

    expect(runner.get('run-1')?.assertions).toHaveLength(1);
  });

  it('AC-G68: an identifier already in use is refused rather than overwriting a run', async () => {
    const runner = new ExperimentRunner({ newRunId: () => 'fixed' });
    runner.define(passing('one'));

    await runner.start({});
    await until(() => runner.get('fixed')?.status === 'complete');

    // Overwriting would silently destroy the report an operator was about to
    // read, and the new run would be indistinguishable from the old one.
    await expect(runner.start({})).rejects.toThrow(/already in use/);
  });

  it('AC-G69: a runner with an impossible deadline or retention is refused at construction', () => {
    expect(() => new ExperimentRunner({ timeoutMs: 0 })).toThrow(/positive integer/);
    expect(() => new ExperimentRunner({ timeoutMs: 1.5 })).toThrow(/positive integer/);
    expect(() => new ExperimentRunner({ retain: 0 })).toThrow(/at least 1/);
  });
});
