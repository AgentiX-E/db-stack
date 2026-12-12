/**
 * IT-286 — the `.mjs` half of the harness is measured, and the measurement is
 * measured too.
 *
 * The gap this closes was not a missing report; it was a report that could not name
 * the subject. `vitest --coverage` in this package instruments the `harness` tree's `.ts` files,
 * because the suites import that half. The other ~7 000 lines are programs spawned
 * as separate OS processes: never imported by the runner, never listed, never
 * gated. A suite could stop spawning `federation-gateway.mjs` altogether and every
 * gate in this repository would stay green.
 *
 * So the cases below do two things, and the split is the point:
 *
 *   1. **the reader is checked against a real V8 dump**, produced by a real Node
 *      process executing a program whose coverage is known — two functions, one
 *      called, one not, and a second run in which the other one is called by a
 *      different process. Nothing here is a fixture standing in for a dump: the
 *      dump is what Node wrote when the child exited;
 *   2. **the judgement is checked against rows**, because a gate that can only be
 *      exercised by producing a failing coverage run is a gate nobody exercises.
 *
 * The third thing these cases assert is the negative one, and it is the reason the
 * tool exists at all: a run of one suite does **not** pass the gate. A partial run
 * is exactly the shape of the defect — 32 programs on disk, 2 in the report — so
 * `main` has to fail on it rather than report the average of what it happened to
 * see.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  PACKAGE_ROOT,
  check,
  coverageOf,
  coveredCommand,
  flag,
  harnessPrograms,
  isEntryPoint,
  main,
  passthrough,
  readDumps,
  render,
  report,
  runCovered,
  scriptsUnder,
  summarise,
  type Row,
} from '../harness/coverage';

/** A program with exactly two functions: one runs, one does not. */
const PROGRAM = `export function reached(value) {
  return value + 1;
}

export function skipped(value) {
  return value - 1;
}

export const answer = reached(41);
`;

/** A second process that runs the function the first one never did. */
const CALLER = `import { skipped } from './program.mjs';

export const other = skipped(0);
`;

let root: string;
let harness: string;
let programPath: string;
let dumpsOne: string;
let dumpsTwo: string;
let dumpsCaller: string;
/**
 * A second root holding one program, for the cases that are about the *command*.
 *
 * The shared fixture holds two, and the second one is never loaded by the first
 * dump on purpose — but that fact belongs to the judgement cases, not to a case
 * about argument parsing.
 */
let solo: string;
let dumpsSolo: string;

/** Run one program under coverage and hand back the dump directory. */
async function dump(directory: string, file: string): Promise<string> {
  const code = await runCovered([process.execPath, file], { dumps: directory, quiet: true });
  expect(code).toBe(0);
  return directory;
}

/** The function counts by name, which is the one mapping a case can assert exactly. */
function functionsOf(file: string, map: Awaited<ReturnType<typeof coverageOf>>): Record<string, number> {
  const coverage = map.fileCoverageFor(file) as unknown as {
    fnMap: Record<string, { name: string }>;
    f: Record<string, number>;
  };
  const counts: Record<string, number> = {};
  for (const [id, entry] of Object.entries(coverage.fnMap)) counts[entry.name] = coverage.f[id] ?? 0;
  return counts;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'harness-coverage-'));
  harness = join(root, 'harness');
  mkdirSync(harness, { recursive: true });
  programPath = join(harness, 'program.mjs');
  writeFileSync(programPath, PROGRAM);
  writeFileSync(join(harness, 'caller.mjs'), CALLER);

  dumpsOne = await dump(join(root, 'dumps-one'), programPath);
  dumpsTwo = await dump(join(root, 'dumps-two'), programPath);
  dumpsCaller = await dump(join(root, 'dumps-caller'), join(harness, 'caller.mjs'));

  solo = join(root, 'solo');
  mkdirSync(join(solo, 'harness'), { recursive: true });
  writeFileSync(join(solo, 'harness', 'program.mjs'), PROGRAM);
  dumpsSolo = await dump(join(root, 'dumps-solo'), join(solo, 'harness', 'program.mjs'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('IT-286 — reading what a child process wrote', () => {
  it('reads every dump, and reads nothing from a directory that is not there', () => {
    expect(readDumps(dumpsOne)).toHaveLength(1);
    expect(readDumps(join(root, 'no-such-directory'))).toEqual([]);
  });

  it('names the programs inside the harness, and nothing outside it', () => {
    const scripts = scriptsUnder(readDumps(dumpsOne), harness);
    expect([...scripts.keys()]).toEqual([programPath]);
    // The `.ts` half is vitest's subject, and Node's own internal scripts are not a
    // subject at all: both are dropped by the boundary, not by a filter downstream.
    expect([...scriptsUnder(readDumps(dumpsOne), join(root, 'elsewhere')).keys()]).toEqual([]);
  });

  it('converts a dump to the counts the program actually produced', async () => {
    const map = await coverageOf(scriptsUnder(readDumps(dumpsOne), harness));
    const counts = functionsOf(programPath, map);
    expect(counts['reached']).toBe(1);
    expect(counts['skipped']).toBe(0);
  });

  it('summarises one file into percentages, and keeps the shape the other gate reads', async () => {
    const map = await coverageOf(scriptsUnder(readDumps(dumpsOne), harness));
    const summary = summarise(map, root);

    expect(summary.total.files).toBe(1);
    expect(summary.files).toHaveLength(1);
    expect(summary.files[0]?.path).toBe('harness/program.mjs');
    // Two functions, one called: the number is 50, and it is 50 because the
    // denominator is the two functions in the file rather than the one that ran.
    expect(summary.total.functions).toBe(50);
    // A line inside the uncalled function body never ran, so line coverage cannot
    // be complete even though the module was evaluated.
    expect(summary.total.lines).toBeLessThan(100);
    expect(summary.total.lines).toBeGreaterThan(50);
    // No branch in the fixture, and an empty dimension is complete rather than zero:
    // a file with nothing to branch on is not a file that failed to branch.
    expect(summary.total.branches).toBe(100);

    const json = summary.jsonSummary as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual([programPath, 'total'].sort());
    expect((json.total as { functions: { covered: number; total: number } }).functions).toMatchObject({
      covered: 1,
      total: 2,
    });
  });

  it('merges two processes by summing counts, not by taking the better one', async () => {
    const scripts = scriptsUnder(readDumps(dumpsOne), harness);
    for (const [file, occurrences] of scriptsUnder(readDumps(dumpsTwo), harness))
      scripts.set(file, [...(scripts.get(file) ?? []), ...occurrences]);

    const map = await coverageOf(scripts);
    const counts = functionsOf(programPath, map);
    expect(counts['reached']).toBe(2);
    expect(counts['skipped']).toBe(0);
  });

  it('counts a function another process covered as covered', async () => {
    // The union is the whole reason to merge: `skipped` is dead in the first
    // process and alive in the second, and the suite is the thing being measured.
    const merged = await coverageOf(scriptsUnder([...readDumps(dumpsOne), ...readDumps(dumpsCaller)], harness));
    const summary = summarise(merged, root);

    expect(summary.total.files).toBe(2);
    expect(summary.total.functions).toBe(100);
    expect(functionsOf(programPath, merged)['skipped']).toBe(1);
  });
});

describe('IT-286 — the judgement', () => {
  // Every case below decides about its own fixture, so the repository's real debt
  // lists are replaced by the one each case is about. Passing nothing would make each
  // case fail for a reason that belongs to a different program.
  const judge = (rows: Row[], files: string[], options: Parameters<typeof check>[2] = {}) =>
    check(rows, files, { unmeasured: [], belowFloor: [], ...options });
  const row = (path: string, overrides: Partial<Row> = {}): Row => ({
    path,
    lines: 100,
    statements: 100,
    functions: 100,
    branches: 100,
    ...overrides,
  });

  it('passes a measured program above the floor', () => {
    expect(judge([row('harness/a.mjs')], ['harness/a.mjs'])).toEqual({ findings: [], debt: [] });
  });

  it('fails a measured program below the floor, and names the dimension and the number', () => {
    const { findings } = judge([row('harness/a.mjs', { branches: 80 })], ['harness/a.mjs']);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('harness/a.mjs: branches 80.00% < 95%');
  });

  it('fails a program nothing loaded, because a shorter report is not a better one', () => {
    const { findings } = judge([], ['harness/a.mjs']);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('no suite loads it');
  });

  it('accepts an unmeasured program that is listed, and reports it as debt', () => {
    const { findings, debt } = judge([], ['harness/a.mjs'], {
      unmeasured: [{ file: 'harness/a.mjs', reason: 'needs a datacenter', roadmap: 'IT-999' }],
    });
    expect(findings).toEqual([]);
    expect(debt[0]).toContain('IT-999');
  });

  it('fails a debt that was paid, so the list cannot outlive its reason', () => {
    const { findings } = judge([row('harness/a.mjs')], ['harness/a.mjs'], {
      unmeasured: [{ file: 'harness/a.mjs', reason: 'needs a datacenter', roadmap: 'IT-999' }],
    });
    expect(findings[0]).toContain('The debt is paid');
  });

  it('fails an entry that names a program which does not exist', () => {
    const { findings } = judge([], ['harness/a.mjs'], {
      unmeasured: [{ file: 'harness/gone.mjs', reason: 'needs a datacenter', roadmap: 'IT-999' }],
    });
    expect(
      findings.some((line) => line.includes('harness/gone.mjs: listed as unmeasured and there is no such program')),
    ).toBe(true);
  });

  it('ratchets every recorded dimension: none may fall, each must leave when it is paid', () => {
    const entry = { file: 'harness/a.mjs', measured: { lines: 90, branches: 80 }, roadmap: 'IT-999' };

    const fell = judge([row('harness/a.mjs', { lines: 88, branches: 82 })], ['harness/a.mjs'], { belowFloor: [entry] });
    expect(fell.findings[0]).toContain('lines fell from the recorded 90.00% to 88.00%');

    const held = judge([row('harness/a.mjs', { lines: 92, branches: 82 })], ['harness/a.mjs'], { belowFloor: [entry] });
    expect(held.findings).toEqual([]);
    expect(held.debt[0]).toContain('IT-999');

    // One dimension paid, one still short: the record has to shrink, or the ratchet
    // never tightens and the entry outlives the reason for it.
    const halfPaid = judge([row('harness/a.mjs', { lines: 96, branches: 82 })], ['harness/a.mjs'], {
      belowFloor: [entry],
    });
    expect(halfPaid.findings[0]).toContain('reached the floor on lines');

    const paid = judge([row('harness/a.mjs')], ['harness/a.mjs'], { belowFloor: [entry] });
    expect(paid.findings[0]).toContain('Delete its entry from BELOW_FLOOR');
  });

  it('renders a table whose total is the aggregate, not a row that happens to be first', async () => {
    const map = await coverageOf(scriptsUnder(readDumps(dumpsOne), harness));
    const table = render(summarise(map, root));
    expect(table).toContain('harness/program.mjs');
    expect(table).toContain('total');
    // One program, and it is listed as below the floor: the fixture's second
    // function never ran, which is the same fact the totals carry.
    expect(table).toContain('1 program(s) measured; 1 below 95%.');
  });
});

describe('IT-286 — the programs the repository actually has', () => {
  it('lists every .mjs program in the harness, and no .ts file', () => {
    const programs = harnessPrograms(PACKAGE_ROOT);
    expect(programs).toContain('harness/raft-node.mjs');
    expect(programs).toContain('harness/manager-node.mjs');
    expect(programs.some((file) => file.endsWith('.ts'))).toBe(false);
    expect(programs).toEqual([...programs].sort());
  });

  it('lists a temporary root by the same rule, which is how the cases above read a fixture', () => {
    expect(harnessPrograms(root)).toEqual(['harness/caller.mjs', 'harness/program.mjs']);
  });
});

describe('IT-286 — the command', () => {
  it('gives vitest the arguments after the separator, and only those', () => {
    expect(passthrough(['run', '--', 'tests/a.test.ts', '--reporter=dot'])).toEqual([
      'tests/a.test.ts',
      '--reporter=dot',
    ]);
    expect(passthrough(['run', 'tests/a.test.ts'])).toEqual(['tests/a.test.ts']);
    expect(passthrough(['run', '--dumps', '/tmp/x', '--floor', '90', 'tests/a.test.ts'])).toEqual(['tests/a.test.ts']);
  });

  it('reads a flag that is there and says nothing about the one that is not', () => {
    expect(flag(['--floor', '90'], '--floor')).toBe('90');
    expect(flag(['--floor'], '--floor')).toBeUndefined();
    expect(flag([], '--floor')).toBeUndefined();
  });

  it("starts this package's own vitest, not one resolved from the caller", () => {
    const command = coveredCommand(['tests/a.test.ts']);
    expect(command[0]).toBe(process.execPath);
    expect(command[1]).toBe(join(PACKAGE_ROOT, 'node_modules', 'vitest', 'vitest.mjs'));
    expect(command.slice(2)).toEqual(['run', 'tests/a.test.ts']);
  });

  it('refuses to run nothing, and refuses to pretend a spawn failure is an exit code', async () => {
    await expect(runCovered([], { dumps: join(root, 'dumps-empty'), quiet: true })).rejects.toThrow('no command');
    await expect(
      runCovered([join(root, 'not-a-binary')], { dumps: join(root, 'dumps-empty'), quiet: true }),
    ).rejects.toThrow();
  });

  it('reads a child killed by a signal as a failed run rather than as success', async () => {
    // A suite that was killed measured a prefix of itself. `0` would be a claim
    // about a run that did not finish.
    const code = await runCovered([process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'], {
      dumps: join(root, 'dumps-signal'),
      quiet: true,
    });
    expect(code).toBe(2);
  });

  it('judges a previous run: a report of one file is a report of one file, and it fails', async () => {
    const json = join(root, 'partial-summary.json');
    // The command exits 1 here for the reason the gate exists: the root it is pointed
    // at holds one program and the dumps hold one program, while the repository's debt
    // lists name two others. A tool that answered 0 would be answering about the
    // fixtures rather than about the harness.
    expect(await main(['report', '--dumps', dumpsSolo, '--json', json], { root: solo, quiet: true })).toBe(1);

    const written = JSON.parse(readFileSync(json, 'utf8')) as Record<string, { functions?: { pct: number } }>;
    expect(written['total']?.functions?.pct).toBe(50);

    // And the judgement itself, without the debt lists: 50 % of two functions is the
    // number, and it is below the floor on the dimension the fixture varies.
    const judged = await report({ dumps: dumpsSolo, root: solo, json: undefined, quiet: true });
    expect(judged.summary.total.functions).toBe(50);
  });

  it('runs a suite, judges it, and fails it for the programs the suite did not load', async () => {
    // One suite, for real: this is the shape of the gate in CI, where nobody can
    // pass by measuring less. The number it refuses to bless is the number that
    // made the gap invisible for several iterations.
    const json = join(root, 'nested-summary.json');
    const code = await main(['run', '--', 'tests/harness-contract.test.ts'], {
      root: PACKAGE_ROOT,
      dumps: join(root, 'nested-dumps'),
      json,
      quiet: true,
    });
    expect(code).toBe(1);

    const written = JSON.parse(readFileSync(json, 'utf8')) as Record<string, unknown>;
    const measured = Object.keys(written).filter((key) => key !== 'total');
    expect(measured.length).toBeGreaterThan(0);
    expect(measured.every((key) => key.endsWith('.mjs'))).toBe(true);
  }, 300_000);

  it('knows whether it was started as the program', () => {
    const self = join(PACKAGE_ROOT, 'harness', 'coverage.ts');
    expect(isEntryPoint(undefined)).toBe(false);
    // Not the program when the argument names some other file: the guard compares
    // the URL of the entry argument to this module's own URL.
    expect(isEntryPoint(join(root, 'harness', 'coverage.ts'))).toBe(false);
    // And `true` for this file, because this module *is* `harness/coverage.ts`. The
    // case that matters is the one below it — a test imports the module, and the
    // import must not start a run — which is why the guard reads `process.argv`
    // rather than `import.meta`.)
    expect(isEntryPoint(self)).toBe(true);
    // Positive control, with the module URL the file would have when Node loads it
    // as the entry point: the guard compares URLs, so it has to answer `true` for
    // the one arrangement that means "this is the program".
    expect(isEntryPoint(self, pathToFileURL(self).href)).toBe(true);
  });
});
