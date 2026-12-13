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

import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DUMPS,
  FLOOR,
  PACKAGE_ROOT,
  REPORT,
  addressesFile,
  check,
  coverageOf,
  coveredCommand,
  environmentLabel,
  flag,
  harnessPrograms,
  isEntryPoint,
  lineRanges,
  main,
  missedLines,
  passthrough,
  plan,
  readDumps,
  render,
  report,
  runCovered,
  scriptsUnder,
  spanOf,
  summarise,
  type Drift,
  type Row,
  type Summary,
  type V8Dump,
  type V8Script,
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
/** Two programs in one dump directory, which is what makes a table a table. */
let dumpsBoth: string;
/** A root whose harness has a subdirectory, so the walk crosses a directory boundary. */
let deep: string;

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

  deep = join(root, 'deep');
  mkdirSync(join(deep, 'harness', 'nested'), { recursive: true });
  writeFileSync(join(deep, 'harness', 'nested', 'child.mjs'), 'export const answer = 42;\n');

  dumpsBoth = join(root, 'dumps-both');
  mkdirSync(dumpsBoth, { recursive: true });
  for (const source of [dumpsOne, dumpsCaller])
    for (const name of readdirSync(source)) copyFileSync(join(source, name), join(dumpsBoth, name));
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

describe('IT-293 — a record that addresses another text', () => {
  /** A one-function record whose last offset is `end` bytes into the text the engine ran. */
  const record = (end: number): V8Script => ({
    scriptId: '1',
    url: pathToFileURL(programPath).href,
    functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: end, count: 1 }], isBlockCoverage: true }],
  });

  /** The same dump, with every range stretched past the end of the file it claims to describe. */
  const stretch = (from: string, into: string): string => {
    mkdirSync(into, { recursive: true });
    for (const name of readdirSync(from)) {
      const dump = JSON.parse(readFileSync(join(from, name), 'utf8')) as V8Dump;
      const stretched: V8Dump = {
        result: dump.result.map((script) => ({
          ...script,
          functions: script.functions.map((fn) => ({
            ...fn,
            ranges: fn.ranges.map((range) => ({ ...range, endOffset: range.endOffset + 4096 })),
          })),
        })),
      };
      writeFileSync(join(into, name), JSON.stringify(stretched));
    }
    return into;
  };

  it('admits a record that is shorter than the file, and refuses one that is longer', () => {
    // The two directions are not symmetric, and the asymmetry is the whole rule: V8's last
    // range stops before a trailing comment, so a faithful record ends a few bytes early.
    // A record *longer* than the file cannot be about the file.
    expect(addressesFile(record(100), 120)).toBe(true);
    expect(addressesFile(record(4000), 120)).toBe(false);
    expect(spanOf(record(4000))).toBe(4000);
  });

  it('measures nothing rather than something wrong, and names the two byte counts', async () => {
    // What Vitest does to a module before Node runs it, stood in for by a stretched range:
    // every offset in the record then addresses a different text, and the conversion would
    // attribute each node to whatever sits at that offset in the file.
    const into = stretch(dumpsOne, join(root, 'dumps-stretched'));
    const drift: Drift[] = [];
    const map = await coverageOf(scriptsUnder(readDumps(into), harness), { onDrift: (seen) => drift.push(seen) });

    expect(map.files()).toEqual([]);
    expect(drift).toHaveLength(1);
    expect(drift[0]?.file).toBe(programPath);
    expect(drift[0]!.span).toBeGreaterThan(drift[0]!.size);
  });

  it('turns a drifted program into a named debt rather than a silent absence', async () => {
    // The gate's own answer to a file whose record was dropped: with the program listed as
    // unmeasured, the drift is a sentence with a reason instead of "no suite loads it".
    const into = stretch(dumpsSolo, join(root, 'dumps-stretched-solo'));
    const judged = await report({
      dumps: into,
      root: solo,
      floor: FLOOR,
      quiet: true,
      unmeasured: [{ file: 'harness/program.mjs', reason: 'loaded through a transform', roadmap: 'IT-999' }],
      belowFloor: [],
    });

    expect(judged.findings).toEqual([]);
    expect(judged.debt[0]).toContain('loaded through a transform');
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
    const { findings } = judge([row('harness/a.mjs', { statements: 80 })], ['harness/a.mjs']);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('harness/a.mjs: statements 80.00% < 95%');
  });

  // IT-294: branch coverage from a V8 dump is not reproducible, so it is reported and
  // not judged. Two runs at one commit moved it by up to 33 points on files whose other
  // three numbers were identical — a gate that judged it would fail on the schedule.
  it('prints branches and does not judge them', () => {
    const short = row('harness/a.mjs', { branches: 12.34 });
    expect(judge([short], ['harness/a.mjs'])).toEqual({ findings: [], debt: [] });

    // Reported, so a reader sees it — and not counted, so the table's own summary line
    // and the list of programs below the floor both stay about the judged three.
    const summary: Summary = { total: { ...short, path: 'total', files: 1 }, files: [short], jsonSummary: {} };
    const table = render(summary, 95);
    expect(table).toContain('12.34');
    expect(table).toContain('0 below 95%');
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
    const entry = { file: 'harness/a.mjs', measured: { lines: 90, statements: 80 }, roadmap: 'IT-999' };

    const fell = judge([row('harness/a.mjs', { lines: 88, statements: 82 })], ['harness/a.mjs'], {
      belowFloor: [entry],
    });
    expect(fell.findings[0]).toContain('lines fell from the recorded 90.00% to 88.00%');

    const held = judge([row('harness/a.mjs', { lines: 92, statements: 82 })], ['harness/a.mjs'], {
      belowFloor: [entry],
    });
    expect(held.findings).toEqual([]);
    expect(held.debt[0]).toContain('IT-999');

    // IT-294 follow-up: a band around the record, because one runner run read
    // `manager-node.mjs` at statements 87.93 % after 88.50 % with its lines and functions
    // unchanged — one scenario finishing a statement sooner. Half a point below the record
    // is that, and two points below it is erosion.
    const withinBand = judge([row('harness/a.mjs', { lines: 89.5, statements: 82 })], ['harness/a.mjs'], {
      belowFloor: [entry],
    });
    expect(withinBand.findings).toEqual([]);
    expect(withinBand.debt[0]).toContain('IT-999');

    // One dimension paid, one still short: the record has to shrink, or the ratchet
    // never tightens and the entry outlives the reason for it.
    const halfPaid = judge([row('harness/a.mjs', { lines: 96, statements: 82 })], ['harness/a.mjs'], {
      belowFloor: [entry],
    });
    expect(halfPaid.findings[0]).toContain('reached the floor on lines');

    const paid = judge([row('harness/a.mjs')], ['harness/a.mjs'], { belowFloor: [entry] });
    expect(paid.findings[0]).toContain('Delete its entry from BELOW_FLOOR');

    // Two dimensions paid at once: the message has to say "those", not "that".
    const twice = judge([row('harness/a.mjs', { lines: 90, statements: 97, functions: 96 })], ['harness/a.mjs'], {
      belowFloor: [
        { file: 'harness/a.mjs', measured: { lines: 90, statements: 90, functions: 90 }, roadmap: 'IT-999' },
      ],
    });
    expect(twice.findings[0]).toContain('reached the floor on statements, functions');

    // A short dimension the record does not mention is a debt nobody wrote down: it is
    // reported as debt (not as a finding) because the file already has an entry, and the
    // next iteration has to add the number rather than discover it.
    const unrecorded = judge([row('harness/a.mjs', { lines: 92, statements: 60 })], ['harness/a.mjs'], {
      belowFloor: [{ file: 'harness/a.mjs', measured: { lines: 90 }, roadmap: 'IT-999' }],
    });
    expect(unrecorded.findings).toEqual([]);
    expect(unrecorded.debt[0]).toContain('statements 60.00%');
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

describe('IT-2026-12-13i — a finding that names a file also names the lines', () => {
  it('collapses a run of unexecuted lines into one range, and keeps a gap a gap', () => {
    expect(lineRanges([])).toEqual([]);
    expect(lineRanges([6])).toEqual(['6']);
    expect(lineRanges([3, 1, 2, 7, 9, 10])).toEqual(['1-3', '7', '9-10']);
  });

  it('answers the lines a real dump left unexecuted, and none once another process ran them', async () => {
    const one = await coverageOf(scriptsUnder(readDumps(dumpsOne), harness));
    // `skipped()` is never called by the first process; its body is the program's line 6.
    expect(missedLines(one, programPath)).toEqual(['6']);

    const both = await coverageOf(scriptsUnder(readDumps(dumpsBoth), harness));
    expect(missedLines(both, programPath)).toEqual([]);
  });

  it('answers nothing for a file no dump measured, rather than inventing line 0', async () => {
    const one = await coverageOf(scriptsUnder(readDumps(dumpsOne), harness));
    expect(missedLines(one, join(harness, 'absent.mjs'))).toEqual([]);
  });

  it('appends the diagnosis to the finding, and to a debt that grew', () => {
    const diagnose = ' — lines not executed: 6; 1 process(es) recorded it';
    const explain = (): string => diagnose;
    const short = check(
      [{ path: 'harness/a.mjs', lines: 100, statements: 80, functions: 100, branches: 100 }],
      ['harness/a.mjs'],
      { unmeasured: [], belowFloor: [], explain },
    );
    expect(short.findings[0]).toBe(`harness/a.mjs: statements 80.00% < 95%${diagnose}`);

    const grew = check(
      [{ path: 'harness/a.mjs', lines: 80, statements: 80, functions: 80, branches: 80 }],
      ['harness/a.mjs'],
      {
        unmeasured: [],
        belowFloor: [
          { file: 'harness/a.mjs', measured: { lines: 90, statements: 90, functions: 90 }, roadmap: 'IT-999' },
        ],
        explain,
      },
    );
    expect(grew.findings[0]).toContain(`so a debt grew.${diagnose}`);
  });

  it('says the lines and the process count when it judges a real report', async () => {
    const json = join(root, 'judged', 'summary.json');
    const judged = await report({
      dumps: dumpsOne,
      root,
      floor: 95,
      unmeasured: [],
      belowFloor: [],
      quiet: true,
      json,
    });
    const finding = judged.findings.find((line) => line.startsWith('harness/program.mjs:'));
    // The suffix is the point: the number alone sent a reader hunting a machine they
    // could not reproduce, and this is the machine that took the measurement.
    expect(finding).toContain('lines not executed: 6');
    expect(finding).toContain('1 process(es) recorded it');
    // The summary is written where the caller asked, and its keys are absolute paths, which
    // is the shape `coverage-gate.mjs` reads.
    expect(JSON.parse(readFileSync(json, 'utf8'))).toHaveProperty('total');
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

  it('walks a subdirectory inside the harness rather than stopping at the top level', () => {
    expect(harnessPrograms(deep)).toEqual(['harness/nested/child.mjs']);
  });

  it('answers an empty list for a root that has no harness directory at all', () => {
    // The command is pointed at a checkout, and a checkout without a `harness/` is a
    // checkout this tool must not throw on: the report would then be a stack trace
    // rather than the sentence "nothing measured anything".
    expect(harnessPrograms(join(root, 'no-harness-here'))).toEqual([]);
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
    // A vitest flag written without the separator is dropped rather than forwarded: the
    // two vocabularies are only unambiguous after `--`.
    expect(passthrough(['run', '--reporter=dot', 'tests/a.test.ts'])).toEqual(['tests/a.test.ts']);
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

  it("inherits the child's output when it is not told to be quiet", async () => {
    // `--coverage:harness` is a command a human runs, so the suite's output has to reach
    // the terminal; the same call with `quiet: true` is the one CI takes.
    const code = await runCovered([process.execPath, '-e', ''], { dumps: join(root, 'dumps-inherit'), quiet: false });
    expect(code).toBe(0);
    expect(readdirSync(join(root, 'dumps-inherit')).length).toBeGreaterThan(0);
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
    const judged = await report({ dumps: dumpsSolo, root: solo, floor: 95, quiet: true });
    expect(judged.summary.total.functions).toBe(50);
  });

  it('says what the measurement was taken on, because the number is shaped by the machine', async () => {
    // The record in `BELOW_FLOOR` is the runner's number: on a workstation the same 48
    // suites enter the same functions and execute more statements inside them. A run
    // judged against a record from another machine needs to be able to say so, so the
    // environment is printed with the table rather than kept in a commit message.
    expect(environmentLabel()).toContain(process.version);
    expect(environmentLabel()).toMatch(/\d+ cpu\(s\)$/);

    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await report({ dumps: dumpsOne, root, floor: 95, quiet: false });
    } finally {
      spy.mockRestore();
    }
    expect(written.join('')).toContain(`env: ${environmentLabel()}`);
  });

  it('keeps a quiet verdict off stderr, because a quiet run answers with its exit code', async () => {
    // A case that calls `main` with a fixture root and the repository's own debt lists
    // produces findings about the repository — the lists name programs the fixture has
    // never heard of. Until this was separated, `pnpm coverage:harness` printed those
    // sentences from *inside* the suite measuring it: the gate's log said
    // "harness/manager-node.mjs: no such program. Remove the entry." while the gate's
    // own verdict was green, and a reader had no way to tell which run was speaking.
    const said: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      said.push(String(chunk));
      return true;
    });
    let code: number;
    try {
      code = await main(['report', '--dumps', dumpsSolo], { root: solo, quiet: true });
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(1);
    expect(said.join('')).toBe('');
  });

  it('says the findings on stderr when nobody asked for quiet, so a human can act on them', async () => {
    const said: string[] = [];
    const quietOut = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      said.push(String(chunk));
      return true;
    });
    let code: number;
    try {
      code = await main(['report', '--dumps', dumpsSolo], { root: solo, quiet: false });
    } finally {
      spy.mockRestore();
      quietOut.mockRestore();
    }
    expect(code).toBe(1);
    // The fixture's own shortfall, and every recorded debt the fixture does not contain:
    // both are findings, and a run a human reads is where they belong.
    expect(said.join('')).toContain('harness/program.mjs: ');
    expect(said.join('')).toContain('functions 50.00% < 95%');
    expect(said.join('')).toContain('there is no such program');
  });

  it('prints the table and the debts unless it is told to be quiet', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      // Two programs, so the table sorts more than one row: `render` orders by the
      // worst dimension, and a one-row table never asks the comparator anything.
      await report({ dumps: dumpsBoth, root, floor: 95, quiet: false });
    } finally {
      spy.mockRestore();
    }
    const output = written.join('');
    expect(output).toContain('harness/program.mjs');
    expect(output).toContain('harness/caller.mjs');
    expect(output).toContain('total');
    // Two programs, nothing below the floor: the second process called the function the
    // first one left alone, which is the merge doing what a merge is for.
    expect(output).toContain('2 program(s) measured; 0 below 95%.');
    // The path and the count, so a reader of the log knows what was measured.
    expect(output).toContain(`dumps: ${dumpsBoth} (2 file(s))`);
  });

  it('prints the debts it is carrying, one line each', async () => {
    // The table says how many programs are below the floor; the debt lines say which
    // ones and by how much. A run that printed the first and not the second would be a
    // summary of a list nobody can act on.
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await report({
        dumps: dumpsOne,
        root,
        floor: 95,
        quiet: false,
        belowFloor: [{ file: 'harness/program.mjs', measured: { functions: 50 }, roadmap: 'IT-999' }],
      });
    } finally {
      spy.mockRestore();
    }
    const output = written.join('');
    expect(output).toContain('  debt: harness/program.mjs: ');
    expect(output).toContain('IT-999');
  });

  it('names an empty dump directory instead of blaming every program', async () => {
    // A gate pointed at nothing is a different fact from a harness nothing loads, and
    // the first CI run of this gate reported the second because the report could not
    // tell them apart: it read an empty path and produced thirty findings about
    // programs that had in fact run. One sentence, naming the path, is the whole fix.
    const empty = join(root, 'dumps-that-were-never-written');
    const code = await main(['report', '--dumps', empty], { root: solo, quiet: true, unmeasured: [], belowFloor: [] });
    expect(code).toBe(1);

    const judged = await report({ dumps: empty, root: solo, floor: 95, quiet: true });
    expect(judged.findings).toHaveLength(1);
    expect(judged.findings[0]).toContain(empty);
    expect(judged.findings[0]).toContain('holds no V8 dumps');
    // And it says what to do about it, rather than only that something is wrong.
    expect(judged.findings[0]).toContain('NODE_V8_COVERAGE');
    expect(judged.summary.files).toEqual([]);
  });

  it('says the empty directory once, from the caller that prints findings and not from the judge', async () => {
    // The sentence is a finding. `report` wrote it and then returned it, so `main`
    // printed it a second time: one verdict, two lines, and a log where a reader counts
    // findings could count this one twice. A judge returns; the caller prints.
    const empty = join(root, 'dumps-never-written-again');
    const said: string[] = [];
    const quietOut = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      said.push(String(chunk));
      return true;
    });
    let code: number;
    try {
      code = await main(['report', '--dumps', empty], { root: solo, quiet: false, unmeasured: [], belowFloor: [] });
    } finally {
      spy.mockRestore();
      quietOut.mockRestore();
    }
    expect(code).toBe(1);
    expect(said.join('').split('holds no V8 dumps')).toHaveLength(2);
  });

  it('refuses to judge a run whose suite failed, and says which code it was', async () => {
    // A red suite is not a coverage measurement: the run stopped where the failure was,
    // and every number after that point is a number about a different run.
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await main(['run', '--', 'tests/no-such-suite.test.ts'], {
        dumps: join(root, 'failed-dumps'),
        json: join(root, 'failed-summary.json'),
        quiet: true,
      });
      expect(code).not.toBe(0);
    } finally {
      spy.mockRestore();
    }
  }, 120_000);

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

  it('resolves every default from the arguments, from the caller, or from the constants', () => {
    // The three sources, in the order they win. Written as a value rather than as an
    // `if` inside the command: a default that only runs when nobody passes a flag is a
    // branch no case can reach without reading whatever directory the repository has.
    expect(plan([])).toEqual({
      mode: 'run',
      dumps: DUMPS,
      json: REPORT,
      root: PACKAGE_ROOT,
      floor: FLOOR,
      quiet: false,
      passthrough: [],
    });

    expect(plan(['report', '--dumps', '/d', '--json', '/j', '--floor', '90', '--', 'tests/a.test.ts'])).toMatchObject({
      mode: 'report',
      dumps: '/d',
      json: '/j',
      floor: 90,
      passthrough: ['tests/a.test.ts'],
    });

    expect(plan([], { dumps: '/base', json: '/base.json', floor: 70, root: '/r', quiet: true })).toMatchObject({
      dumps: '/base',
      json: '/base.json',
      floor: 70,
      root: '/r',
      quiet: true,
    });
  });

  it('answers 0 when every program is accounted for and above the floor', async () => {
    // The one arrangement where the gate says nothing at all: one program measured, and
    // the debt lists empty because the case is about the exit code, not about the repo.
    const code = await main(['report', '--dumps', dumpsSolo], {
      root: solo,
      floor: 40,
      quiet: true,
      unmeasured: [],
      belowFloor: [],
    });
    expect(code).toBe(0);
  });

  it('is a program when the shell starts it, and then it exits with the verdict', async () => {
    // The entry guard is a branch, and a branch that only runs when the file is the
    // entry point can only be covered by starting the file. `tsx` is how the package's
    // own script starts it, so this is the arrangement `pnpm coverage:harness` uses.
    const json = join(root, 'cli-summary.json');
    const code = await runCovered(
      [
        process.execPath,
        join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        join(PACKAGE_ROOT, 'harness', 'coverage.ts'),
        'report',
        '--dumps',
        dumpsSolo,
        '--json',
        json,
      ],
      { dumps: join(root, 'cli-dumps'), quiet: true },
    );
    // Exit 1, not 0: the child judges the *package's* programs against dumps from one
    // fixture, which is the same partial report the cases above refuse. What this case
    // establishes is that the file runs as a program and reports a verdict at all.
    expect(code).toBe(1);
    expect(JSON.parse(readFileSync(json, 'utf8'))).toHaveProperty('total');
  }, 120_000);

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
