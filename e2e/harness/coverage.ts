/**
 * The `.mjs` half of the harness, measured.
 *
 * `pnpm --filter @agentix-e/db-e2e coverage` instruments the `harness` tree's `.ts` files — the
 * in-process half, imported by the suites, so vitest's own report can name it. The
 * other half is the ~7 000 lines of `.mjs` programs in this directory: each is
 * spawned as its own OS process, so vitest never loads it, and a file that never
 * appears in a coverage report is a file no gate can fail. That was the largest gap
 * between "gated" and "measured" in this repository, and it was invisible precisely
 * because the report was green.
 *
 * Node writes a V8 coverage dump for a process when that process exits, if
 * `NODE_V8_COVERAGE` names a directory. Every spawn in `support.ts` passes
 * `{ ...process.env }`, so the children inherit the variable for free — the
 * measurement costs a variable, not a change to the harness. Two consequences are
 * worth stating, because they are the difference between a number and a guess:
 *
 *   1. **`kill('SIGKILL')` writes nothing.** The exit hooks never run. Suites that
 *      crash a node on purpose are therefore not contributing that child's coverage,
 *      which is correct — the code it executed is measured by the children that
 *      *were* allowed to exit — but it does mean a file loaded only by deliberately
 *      killed children is *unmeasured* rather than 0 %, and the gate says which.
 *   2. **A process that is still alive at the end of the run wrote nothing either.**
 *      Suites end with `terminate()` (`stop` over IPC, then `process.exit(0)`), so
 *      the harness has to keep doing that: a teardown that escalates to `SIGKILL`
 *      before the child answers costs the measurement, not just the tidiness.
 *
 * The rule this gate applies is the one `check-script-coverage.mjs` applies to the
 * gate scripts, for the same reason: a coverage report names the files that were
 * *loaded*, so a suite can lose all coverage of a program and the report gets
 * shorter instead of redder. So a program is either measured and above the floor,
 * or it is listed in `UNMEASURED` with a reason and a roadmap id, and an entry that
 * is no longer true fails the gate.
 *
 * Usage:
 *   tsx harness/coverage.ts run            # run every suite under coverage, then judge it
 *   tsx harness/coverage.ts report         # judge the dumps an earlier run left behind
 */

import { spawn } from 'node:child_process';
import { cpus } from 'node:os';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse } from 'acorn';
import convert from 'ast-v8-to-istanbul';
import libCoverage from 'istanbul-lib-coverage';
import type { CoverageMap } from 'istanbul-lib-coverage';

/** One or more trailing separators, for normalising a directory before a prefix test. */
const TRAILING_SEPARATORS = new RegExp(`${sep}+$`);

/** The package root: `harness/` and `coverage/` live beside it. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every dimension this report prints, in the order the table prints it. */
export type Dimension = 'lines' | 'statements' | 'functions' | 'branches';
export const DIMENSIONS: readonly Dimension[] = ['lines', 'statements', 'functions', 'branches'];

/**
 * The dimensions the floor and the ratchet judge — every one but `branches`.
 *
 * V8 reports *block* coverage per function only for the functions a process had compiled
 * when it wrote its dump, and `ast-v8-to-istanbul` can only count a branch from a block
 * record. Which functions a child had compiled by then depends on how the machine
 * scheduled it, so the merged branch count depends on the environment that merged it.
 * Measured on one runner, one commit, one suite set, two runs: thirteen of thirty
 * programs moved on `branches` alone — `cdc-relay.mjs` 65.62 % → 57.81 %,
 * `sql-replica.mjs` 69.69 % → 36.36 %, `change-writer.mjs` 45.45 % → 50.00 % — while
 * every one of their `lines`, `statements` and `functions` numbers was identical to two
 * decimals. And `published-probes.mjs` read 100 % in the first run and 0 % in the second,
 * because the one occurrence that carried block coverage was not in the second. A
 * dimension that reads two values for one commit is not a measurement, and a gate that
 * judges it fails on the schedule rather than on the code. Branch discipline is measured
 * where it is reproducible: vitest's own v8 coverage over the packages, and Stryker over
 * their branches. The number stays in the table because a reader wants it, and it is not
 * argued about here because this instrument cannot settle the argument.
 */
export const JUDGED: readonly Dimension[] = ['lines', 'statements', 'functions'];

/**
 * How far below its record a judged dimension may read before the gate calls it erosion.
 *
 * Branch coverage was excluded from `JUDGED` because it moved by tens of points between
 * runs; the dimensions that remain still move, by a little. Four runner runs at one commit
 * produced one such move: `manager-node.mjs` read `statements 88.50 %` and then `87.93 %`,
 * with its lines and functions unchanged — one scenario finishing a statement earlier on a
 * busier machine. A ratchet that fails on that is a ratchet that fails on the scheduler, so
 * the comparison keeps a one-point band and calls a drop *beyond* it erosion. The band does
 * not accumulate: the record does not move, so two runs each one point lower would read two
 * points down and trip it.
 */
export const TOLERANCE = 1;

/** The floor, and the same number every package's coverage gate uses. */
export const FLOOR = 95;

/**
 * Programs no suite loads, and why.
 *
 * A debt list, not an allowlist: `check` fails when an entry is paid, so the only
 * way to keep a line here is to keep the reason true.
 */
export const UNMEASURED: ReadonlyArray<{ file: string; reason: string; roadmap: string }> = [
  {
    file: 'harness/blackhole.mjs',
    reason:
      'it freezes its own event loop with `Atomics.wait` the moment it listens — that freeze is the ' +
      'condition the connect timeout exists for, so no stop handler and no exit hook can ever run. ' +
      'The behaviour is one `listen(backlog)` call and one `Atomics.wait`; what varies is the client',
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/pg-rls-client.mjs',
    reason:
      'it needs `DBSTACK_PG_URL`, and the coverage job has no PostgreSQL. It is measured in the ' +
      'host-infrastructure job, which supplies a real server, so the number exists — just not in this report',
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/extension-fixtures.mjs',
    reason:
      'it is the one program in this directory that suites *import* rather than spawn, so V8 records the ' +
      'text Vitest rewrote before Node ran it — five times the size of the file on disk when measured — and ' +
      'every offset in that record addresses the rewritten module. Attributing it to the file is how a ' +
      'function every suite calls (`buildExtensionFixtures`) reads as never called, so the record is not ' +
      'used. A program is measured once a suite spawns it instead of importing it',
    roadmap: 'IT-2026-12-12i',
  },
];

/**
 * Measured and below the floor, with the numbers recorded: a ratchet.
 *
 * One entry per program, holding only the judged dimensions that are short — so a
 * dimension that reaches the floor has to leave the record, and the record tightens
 * itself as the campaign lands. A dimension may not fall below its recorded value: a
 * debt that grows silently is the defect this table exists to make loud. `branches` is
 * absent from every entry on purpose: `JUDGED` says why, and a number this instrument
 * cannot reproduce is not a number a ratchet can hold.
 *
 * **The numbers are measured on the CI runner, because that is where the gate runs.**
 * They were first recorded on a 32-core workstation, and the first CI run of this gate
 * then reported twenty-two programs as having fallen — at the same commit, over the
 * same 48 suites, over the same **299** dumps, with every program's `functions` count
 * identical and its `statements` and `branches` lower. So the same processes entered
 * the same functions and executed less inside them: the same scenarios complete less on
 * a slower machine, because a scenario that waits for a convergence takes the paths it
 * reaches in the time it has. Pinning a workstation to two cores and setting `CI=true`
 * both reproduce the workstation's number, so the difference is the runner's speed
 * rather than its configuration.
 *
 * The consequence is worth stating rather than hiding: this record is a number about an
 * environment, so `report` prints the environment beside the table. A workstation
 * measures above the record and passes; the runner is where erosion is caught.
 *
 * **Two runs on that runner then narrowed the problem to one dimension.** At one commit,
 * over the same 52 suites and 340 dumps, `lines`, `statements` and `functions` were
 * identical to two decimals for all thirty programs, and `branches` moved for thirteen of
 * them — by −33.33 points on `sql-replica.mjs` and +13.33 on `raft-node.mjs`, with
 * `published-probes.mjs` reading 100 % and then 0 %. Every one of those programs had the
 * same functions executing; what differed is which of them had been compiled when each
 * child wrote its dump, because V8 only reports block coverage for compiled functions.
 * So `branches` is printed and not judged (`JUDGED`), and the entries below hold the three
 * dimensions that repeat.
 *
 * **A record is also a number about a *scope*, so only a full `run` can judge one.** A
 * program is measured by the suites that load it, and `run -- tests/a.test.ts` measures
 * every other program not at all — so a subset reports the programs it did load at fewer
 * counts. Measured on one file, unchanged: `extension-fixtures.mjs` reads 51.61 % branches
 * over one suite, 67.74 % over four, and 68.75 % over the five that import it locally. Nothing
 * eroded; four children stopped importing it. Use a subset to see which branches a change
 * touched, and the sweep to judge the number — a red on a subset says the scope was narrow,
 * not that the debt grew.
 */
export const BELOW_FLOOR: ReadonlyArray<{
  file: string;
  measured: Partial<Record<Dimension, number>>;
  roadmap: string;
}> = [
  {
    file: 'harness/audit-reader.mjs',
    measured: { lines: 77.77, statements: 76.66, functions: 88.88 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/audit-writer.mjs',
    measured: { lines: 75.0, statements: 75.0, functions: 80.0 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/cdc-relay.mjs',
    measured: { lines: 85.86, statements: 85.14, functions: 86.66 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/cdc-sink-server.mjs',
    measured: { lines: 89.79, statements: 87.27, functions: 88.88 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/change-writer.mjs',
    measured: { lines: 76.66, statements: 74.28, functions: 66.66 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/contract-member.mjs',
    measured: { lines: 87.83, statements: 87.01, functions: 92.3 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    // IT-2026-12-12i's first program. AC-C36 drives the whole frame set through the socket
    // C-02 reports (health, role, apply, applyBatch, query, verdict, position, snapshot) and
    // AC-C37 the two states no request can reach — a node started without its configuration
    // and a supervisor's SIGTERM/SIGINT — which took functions from 36.84 % to 78.94 %.
    // What is left is `main()`'s fatal handler, reached only by a process that fails while
    // booting its face, and the harness has no way to make that happen honestly.
    file: 'harness/control-node.mjs',
    measured: { lines: 93.18, statements: 88.46, functions: 78.94 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/decision-log-server.mjs',
    measured: { lines: 90.38, statements: 89.83, functions: 93.33 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/differential-worker.mjs',
    measured: { lines: 88.37, statements: 87.5, functions: 87.5 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    // IT-2026-12-13g drove the frames this program answers but no case had ever sent:
    // `applyBatch` (AC-E13), the batch refusal (AC-E14), the whole surface once more after
    // a crash-and-restart (AC-E15), a supervisor's SIGTERM (AC-E16) and a boot that cannot
    // create its data directory (AC-E17). What remains is four statements and three
    // functions, each structurally out of reach from a test: `appendBatch` and
    // `getLastWrittenIndex` on the outbox are required by `IOutboxWriter` but no component
    // calls the latter (the interface says so) and this build never takes the batch path
    // into it; the `!msg.cmd` guard answers only a message the harness never sends, and the
    // `catch` around the message handler has nothing in the handler that can throw.
    //
    // **Recorded from the runner's full sweep**, not from the two suites that reach this
    // program: at the same commit the runner read 91.66 / 90.47 over 54 suites and 380 dumps
    // and a two-suite local run read 95.00 / 93.65. The difference is the same one this file
    // documents for `branches` — a scenario that waits for a convergence takes the paths it
    // reaches in the time it has — and the record is a number about the environment the gate
    // runs in.
    file: 'harness/edge-node.mjs',
    measured: { lines: 91.66, statements: 90.47, functions: 84.21 },
    roadmap: 'IT-2026-12-12i',
  },
  { file: 'harness/edge-source.mjs', measured: { lines: 89.28, statements: 86.66 }, roadmap: 'IT-2026-12-12i' },
  {
    file: 'harness/extension-budget-member.mjs',
    measured: { lines: 81.81, statements: 81.66, functions: 92.85 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/extension-datacenter.mjs',
    measured: { lines: 91.3, statements: 90.81, functions: 88.0 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    // IT-296 paid two of the three dimensions off. The three answers the copy probe can give
    // are a boot-path branch, and S73–S76 are the first suites to make the host report the
    // call `startExtensionHost` makes — the arm that answers "clean" included, which is
    // `refused: false` on a pinned layout. What remains is one unreached function.
    file: 'harness/extension-host.mjs',
    measured: { functions: 94.11 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/extension-member.mjs',
    measured: { lines: 91.48, statements: 90.38, functions: 85.71 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    // IT-2026-12-13i: AC-E26..E28 drove the three ways this supervisor meets an operator
    // when the deployment will not start — no configuration, a face whose bind fails, and a
    // SIGTERM that has to take the face with it — and the record is raised to what the
    // runner then measured, because a debt that improves without the record moving protects
    // nothing. What remains is the two arms of `ask()` that answer a face which hangs or
    // answers `error`, and this supervisor hardcodes the only reload options a face can
    // refuse, so neither can be produced through its endpoints.
    file: 'harness/face-supervisor.mjs',
    measured: { lines: 88.09, statements: 86.59, functions: 88.88 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/federation-decision-member.mjs',
    measured: { lines: 85.39, statements: 84.53, functions: 90.0 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/federation-decision-site.mjs',
    measured: { lines: 84.34, statements: 83.2 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/federation-gateway.mjs',
    measured: { lines: 88.27, statements: 86.75, functions: 84.61 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/fence-writer.mjs',
    measured: { lines: 89.28, statements: 87.09, functions: 83.33 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/fenced-store.mjs',
    measured: { lines: 84.93, statements: 83.11, functions: 84.61 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/jwks-provider.mjs',
    measured: { lines: 89.47, statements: 87.8, functions: 87.5 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/manager-node.mjs',
    // Tightened when IT-287 landed: the program's six copies of one guard and two copies
    // of one refusal shape became one of each, so the arms a suite cannot reach were
    // deleted rather than diluted. The number rose because the code has fewer decisions,
    // not because the record moved to meet the code.
    measured: { lines: 92.45, statements: 88.5, functions: 75.0 },
    roadmap: 'IT-2026-12-12i',
  },
  // Re-recorded at IT-294: one of its two records is a transform (see `addressesFile`),
  // and dropping it is what this number is — the program as a spawned child measures it.
  {
    file: 'harness/published-probes.mjs',
    measured: { lines: 93.18, statements: 93.61, functions: 76.92 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/raft-node.mjs',
    measured: { lines: 85.62, statements: 85.29, functions: 91.66 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/reply-void.mjs',
    measured: { lines: 88.33, statements: 89.23, functions: 92.85 },
    roadmap: 'IT-2026-12-12i',
  },
  {
    file: 'harness/sql-replica.mjs',
    measured: { lines: 86.66, statements: 82.0, functions: 75.0 },
    roadmap: 'IT-2026-12-12i',
  },
];

/* -------------------------------------------------------------------------- */
/* V8 dumps                                                                   */
/* -------------------------------------------------------------------------- */

export interface V8Range {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

export interface V8Function {
  readonly functionName: string;
  // Mutable, because it is handed to the converter, whose own declaration takes the
  // shape Node writes rather than a readonly view of it.
  readonly ranges: V8Range[];
  readonly isBlockCoverage: boolean;
}

export interface V8Script {
  readonly scriptId: string;
  readonly url: string;
  readonly functions: V8Function[];
}

export interface V8Dump {
  readonly result: readonly V8Script[];
}

/**
 * A record whose offsets address a text that is not the file on disk.
 *
 * `span` is the last offset the record names and `size` the file's length in bytes, so the
 * two numbers a reader needs to see the discrepancy are the two the line carries.
 */
export interface Drift {
  readonly file: string;
  readonly span: number;
  readonly size: number;
}

/** The last byte a record names: the length of the text the engine ran, in effect. */
export function spanOf(occurrence: V8Script): number {
  let end = 0;
  for (const fn of occurrence.functions)
    for (const range of fn.ranges) if (range.endOffset > end) end = range.endOffset;
  return end;
}

/**
 * Every dump in a directory, in name order.
 *
 * The order matters only for reproducibility: the summary is a merge, so the order
 * of the merge cannot change a count. It can change the *bytes* of the report, and
 * a report whose bytes move between two runs of the same commit is a report nobody
 * can diff.
 */
export function readDumps(directory: string): V8Dump[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')) as V8Dump);
}

/**
 * The harness programs a set of dumps saw, each with every script occurrence.
 *
 * A program appears once per process that loaded it, and the merge is what makes
 * "covered here, missed there" read as covered: coverage is a property of the
 * suite, not of a process. Non-`file:` URLs (Node's internal scripts), anything
 * outside the harness directory, and the `.ts` half — already measured by vitest —
 * are dropped here rather than filtered later, so nothing downstream has to know
 * which half it is looking at.
 */
export function scriptsUnder(dumps: readonly V8Dump[], harnessDir: string): Map<string, V8Script[]> {
  // Trailing separators are normalised away so the boundary test has one spelling and
  // one branch, rather than a ternary whose false side is unreachable in practice.
  const boundary = `${harnessDir.replace(TRAILING_SEPARATORS, '')}${sep}`;
  const seen = new Map<string, V8Script[]>();
  for (const dump of dumps) {
    for (const script of dump.result) {
      if (!script.url.startsWith('file://') || !script.url.endsWith('.mjs')) continue;
      const file = fileURLToPath(script.url);
      if (!file.startsWith(boundary)) continue;
      const occurrences = seen.get(file);
      if (occurrences) occurrences.push(script);
      else seen.set(file, [script]);
    }
  }
  return seen;
}

/**
 * Whether a V8 record can be about the file on disk.
 *
 * V8 reports byte offsets into the text the engine actually ran, and the conversion
 * attributes them to AST nodes parsed from the file. Those are the same text for a program
 * a suite *spawns* — every program in this directory but one — and different for a program a
 * runner *transforms* first: Vitest rewrites ESM into its own module shape before Node sees
 * it, and `extension-fixtures.mjs` is recorded at 157 313 bytes against 28 962 on disk. The
 * conversion then attributes each node to whatever sits at that offset in the *other* text,
 * which is how `buildExtensionFixtures` — called by every suite that imports this file —
 * came to be reported as never called, and how its branch count came to be the lowest in
 * the tree.
 *
 * The test is one comparison rather than a tolerance: a faithful record cannot be *longer*
 * than the file it describes. A few bytes shorter is normal — V8's last range stops before a
 * trailing comment — so only the impossible direction is refused.
 */
export function addressesFile(occurrence: V8Script, size: number): boolean {
  return spanOf(occurrence) <= size;
}

/**
 * The istanbul map for the programs a run measured.
 *
 * Each occurrence is converted on its own and merged, which is the standard way to
 * combine V8 dumps from several processes: the counters are summed, so a line
 * executed in any process counts as executed and a branch taken anywhere counts as
 * taken. Merging the *ranges* first would be equivalent and cheaper; merging the
 * counters keeps the conversion input identical to what a single process would
 * produce, which is the input `ast-v8-to-istanbul` is tested against.
 *
 * The AST is parsed from the file on disk, and `addressesFile` is what keeps that
 * honest: an occurrence whose offsets address a longer text is dropped rather than
 * attributed, and `onDrift` is told, so a program that reaches the run through a
 * transform is reported as unmeasurable instead of measured wrongly.
 */
export async function coverageOf(
  scripts: Map<string, V8Script[]>,
  options: { read?: (file: string) => string; onDrift?: (drift: Drift) => void } = {},
): Promise<CoverageMap> {
  const read = options.read ?? ((file: string) => readFileSync(file, 'utf8'));
  const map = libCoverage.createCoverageMap({});
  for (const [file, occurrences] of [...scripts].sort(([a], [b]) => a.localeCompare(b))) {
    const code = read(file);
    const size = Buffer.byteLength(code, 'utf8');
    const usable = occurrences.filter((occurrence) => {
      if (addressesFile(occurrence, size)) return true;
      options.onDrift?.({ file, span: spanOf(occurrence), size });
      return false;
    });
    if (usable.length === 0) continue;
    const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    for (const occurrence of usable) {
      // `ast` is acorn's Program, which is the ESTree shape the converter walks. The
      // cast is for the vendored `@types/estree` copy the converter declares its own
      // `Options` against: two copies of the same interfaces, nominally distinct.
      map.merge(
        await convert({ code, coverage: { url: occurrence.url, functions: occurrence.functions }, ast: ast as never }),
      );
    }
  }
  return map;
}

/* -------------------------------------------------------------------------- */
/* The report                                                                 */
/* -------------------------------------------------------------------------- */

export interface FileSummary {
  readonly total: number;
  readonly covered: number;
  readonly skipped: number;
  readonly pct: number;
}

export interface Row {
  readonly path: string;
  readonly lines: number;
  readonly statements: number;
  readonly functions: number;
  readonly branches: number;
}

export interface Summary {
  /** Percentages over every measured file, plus how many files that was. */
  readonly total: Row & { readonly files: number };
  readonly files: readonly Row[];
  /** The shape vitest and `coverage-gate.mjs` already read, keyed by absolute path. */
  readonly jsonSummary: Record<string, unknown>;
}

function percentage(covered: number, total: number): number {
  return total === 0 ? 100 : (100 * covered) / total;
}

/**
 * Percentages from a coverage map, in both shapes this repository reads.
 *
 * The per-file floor is the point: a package total hides its own worst files, which
 * is why `coverage-gate.mjs` refuses to accept an average, and the same argument
 * holds here — one unexercised branch in `federation-gateway.mjs` is a gap whatever
 * the aggregate says.
 */
export function summarise(map: CoverageMap, root: string): Summary {
  const jsonSummary: Record<string, unknown> = {};
  const files: Row[] = [];
  const covered: Record<Dimension, number> = { lines: 0, statements: 0, functions: 0, branches: 0 };
  const total: Record<Dimension, number> = { lines: 0, statements: 0, functions: 0, branches: 0 };

  for (const file of [...map.files()].sort()) {
    const entry = map.fileCoverageFor(file).toSummary() as Record<Dimension, FileSummary>;
    jsonSummary[file] = entry;
    files.push({
      path: relative(root, file).split(sep).join('/'),
      lines: entry.lines.pct,
      statements: entry.statements.pct,
      functions: entry.functions.pct,
      branches: entry.branches.pct,
    });
    for (const dimension of DIMENSIONS) {
      covered[dimension] += entry[dimension].covered;
      total[dimension] += entry[dimension].total;
    }
  }

  const totals: Record<Dimension, FileSummary> = {} as Record<Dimension, FileSummary>;
  for (const dimension of DIMENSIONS) {
    totals[dimension] = {
      total: total[dimension],
      covered: covered[dimension],
      skipped: 0,
      pct: percentage(covered[dimension], total[dimension]),
    };
  }
  jsonSummary.total = totals;

  return {
    total: {
      path: 'total',
      files: files.length,
      lines: totals.lines.pct,
      statements: totals.statements.pct,
      functions: totals.functions.pct,
      branches: totals.branches.pct,
    },
    files,
    jsonSummary,
  };
}

/**
 * The lines a run left unexecuted, as ranges a reader can open in an editor.
 *
 * A finding that says "lines 94.93 % < 95 %" leaves the operator to work out which
 * line, on which machine, and the only machine that can answer is the one that took
 * the measurement — so a gate that is red on a runner and green on a workstation
 * sends its reader hunting a number they cannot reproduce. The ranges come from the
 * statement map, which is what the percentage is computed from, so the two agree by
 * construction rather than by intention.
 *
 * Consecutive lines are collapsed: the answer to "what should I cover" is a block of
 * code, and a list of twelve individual line numbers reads as twelve problems.
 */
export function missedLines(map: CoverageMap, file: string): string[] {
  if (!map.files().includes(file)) return [];
  const data = map.fileCoverageFor(file).data;
  const lines = new Set<number>();
  // Built from the span map rather than from the counters: every span has a line, and a
  // missing count is a statement that never ran. Reading it the other way round — counter
  // ids looked up in the map — needs a guard for an id the two records cannot disagree on.
  for (const [id, span] of Object.entries(data.statementMap)) if (data.s[id] === 0) lines.add(span.start.line);
  return lineRanges([...lines]);
}

/** Line numbers as the ranges a reader opens: `1,2,3,7` is `1-3, 7`. */
export function lineRanges(lines: readonly number[]): string[] {
  const sorted = [...lines].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const first = sorted[index] as number;
    let last = first;
    // A range grows while the next line is the next statement: `1,2,3` is one place to
    // look, and `1,2,4` is two.
    while (index + 1 < sorted.length && (sorted[index + 1] as number) === last + 1) {
      index += 1;
      last = sorted[index] as number;
    }
    ranges.push(last === first ? String(first) : `${first}-${last}`);
  }
  return ranges;
}

/**
 * Every `.mjs` program in the harness, as paths relative to the package root.
 *
 * Read from disk, not from the report, because the question the gate asks is what
 * *should* be measured. A list built from the report would always agree with the
 * report.
 */
export function harnessPrograms(root = PACKAGE_ROOT): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.mjs')) found.push(relative(root, path).split(sep).join('/'));
    }
  };
  const harness = join(root, 'harness');
  if (existsSync(harness)) walk(harness);
  return found;
}

/** The lowest of a file's four percentages: what the row is judged by when sorting. */
function floorDistance(row: Row): number {
  return Math.min(...DIMENSIONS.map((dimension) => row[dimension]));
}

/** The table, and the rows that are below the floor at the end of it. */
export function render(summary: Summary, floor = FLOOR): string {
  const rows = [...summary.files].sort((a, b) => floorDistance(a) - floorDistance(b) || a.path.localeCompare(b.path));
  const width = Math.max(...rows.map((row) => row.path.length), 'total'.length);
  const line = (name: string, pcts: Record<Dimension, number>): string =>
    `${name.padEnd(width)}  ${DIMENSIONS.map((dimension) => pcts[dimension].toFixed(2).padStart(7)).join('  ')}`;
  const header = `${'file'.padEnd(width)}  ${DIMENSIONS.map((dimension) => dimension.padStart(7)).join('  ')}`;
  const under = rows.filter((row) => JUDGED.some((dimension) => row[dimension] < floor));
  return [
    header,
    '-'.repeat(header.length),
    line('total', summary.total),
    ...rows.map((row) => line(row.path, row)),
    '',
    `${summary.files.length} program(s) measured; ${under.length} below ${floor}%.`,
  ].join('\n');
}

/* -------------------------------------------------------------------------- */
/* The judgement                                                              */
/* -------------------------------------------------------------------------- */

/**
 * What the gate decides, as a function of what was measured.
 *
 * `rows` and `files` are the two halves of the question — what the run saw, and
 * what is on disk — and everything below is decided from them, so a case can write
 * a row instead of producing one.
 */
export function check(
  rows: readonly Row[],
  files: readonly string[],
  options: {
    floor?: number;
    unmeasured?: ReadonlyArray<{ file: string; reason: string; roadmap: string }>;
    belowFloor?: ReadonlyArray<{ file: string; measured: Partial<Record<Dimension, number>>; roadmap: string }>;
    /**
     * What to add to a finding about a file that is short: the lines, and how many
     * processes recorded it. Optional because `check` is a pure function over rows and
     * a case can judge a table it wrote by hand, which has no coverage map behind it.
     */
    explain?: (file: string) => string;
  } = {},
): { findings: string[]; debt: string[] } {
  const floor = options.floor ?? FLOOR;
  const unmeasured = options.unmeasured ?? UNMEASURED;
  const belowFloor = options.belowFloor ?? BELOW_FLOOR;

  const measured = new Map(rows.map((row) => [row.path, row]));
  const listed = new Map(unmeasured.map((entry) => [entry.file, entry]));
  const excused = new Map(belowFloor.map((entry) => [entry.file, entry]));
  const findings: string[] = [];
  const debt: string[] = [];

  for (const file of files) {
    const row = measured.get(file);
    if (!row) {
      const entry = listed.get(file);
      if (!entry) {
        findings.push(
          `${file}: no suite loads it, so nothing measured it. A program that never runs in an ` +
            `acceptance run is the failure this gate exists to name.`,
        );
      } else {
        debt.push(`${file}: unmeasured (${entry.roadmap}) — ${entry.reason}`);
      }
      continue;
    }

    if (listed.has(file)) {
      findings.push(`${file}: is listed as unmeasured and appears in the report. The debt is paid — delete the entry.`);
      continue;
    }

    const short = JUDGED.filter((dimension) => row[dimension] < floor);
    const entry = excused.get(file);
    if (short.length === 0) {
      if (entry) {
        findings.push(
          `${file}: now meets the floor on every judged dimension (${JUDGED.map((d) => `${d} ${row[d].toFixed(2)}`).join(', ')}). ` +
            `Delete its entry from BELOW_FLOOR — a paid debt that stays on the books hides the next one.`,
        );
      }
      continue;
    }
    if (!entry) {
      findings.push(
        `${file}: ${short.map((dimension) => `${dimension} ${row[dimension].toFixed(2)}%`).join(', ')} < ${floor}%` +
          (options.explain?.(file) ?? ''),
      );
      continue;
    }

    // A dimension that left the short list has been paid, and its number has to leave
    // the record with it: a ratchet nobody tightens is a floor nobody raised.
    const paid = JUDGED.filter((dimension) => entry.measured[dimension] !== undefined && row[dimension] >= floor);
    // Recorded dimensions only: a program can be short on a dimension the record does
    // not mention, which is a debt that was never written down — reported below.
    const grew = short.flatMap((dimension) => {
      const recorded = entry.measured[dimension];
      return recorded !== undefined && row[dimension] + TOLERANCE < recorded ? [{ dimension, recorded }] : [];
    });
    if (grew.length > 0) {
      findings.push(
        `${file}: ${grew
          .map(
            (change) =>
              `${change.dimension} fell from the recorded ${change.recorded.toFixed(2)}% to ${row[change.dimension].toFixed(2)}%`,
          )
          .join(', ')} — more than the ${TOLERANCE}-point band, so a debt grew.` + (options.explain?.(file) ?? ''),
      );
      continue;
    }
    if (paid.length > 0) {
      findings.push(
        `${file}: reached the floor on ${paid.join(', ')} — remove ${paid.length === 1 ? 'that dimension' : 'those dimensions'} ` +
          `from its BELOW_FLOOR entry.`,
      );
      continue;
    }
    debt.push(
      `${file}: ${short.map((dimension) => `${dimension} ${row[dimension].toFixed(2)}%`).join(', ')} — ${entry.roadmap}`,
    );
  }

  for (const entry of unmeasured)
    if (!files.includes(entry.file))
      findings.push(`${entry.file}: listed as unmeasured and there is no such program. Remove the entry.`);
  for (const entry of belowFloor)
    if (!files.includes(entry.file))
      findings.push(`${entry.file}: recorded below the floor and there is no such program. Remove the entry.`);

  return { findings, debt };
}

/* -------------------------------------------------------------------------- */
/* Running a suite under coverage                                             */
/* -------------------------------------------------------------------------- */

/**
 * Where the dumps go, and where the report goes, unless a caller says otherwise.
 *
 * The dumps live **outside** `coverage/` on purpose: vitest's own reporter cleans that
 * directory at the start of every `--coverage` run, so a dump directory inside it would
 * be deleted by the very run that is supposed to consume it — measured: `pnpm coverage`
 * followed by `report` read zero programs.
 */
export const DUMPS = join(PACKAGE_ROOT, '.v8');
export const REPORT = join(PACKAGE_ROOT, 'coverage', 'harness-mjs-summary.json');
const VITEST = join(PACKAGE_ROOT, 'node_modules', 'vitest', 'vitest.mjs');

/**
 * The command a `run` starts: this package's own vitest, over whatever the caller
 * passed after `--`.
 */
export function coveredCommand(args: readonly string[]): string[] {
  return [process.execPath, VITEST, 'run', ...args];
}

/**
 * Spawn a command with `NODE_V8_COVERAGE` pointing at `dumps`, and wait for it.
 *
 * An inherited `NODE_V8_COVERAGE` is *overridden* rather than respected: a coverage
 * run that contributes to an ancestor's report produces a number that is a property
 * of the caller. `check-script-coverage.mjs` learned this the expensive way — the
 * same commit read 94.74 % in CI and 96.36 % locally, and one of the two was a merge.
 */
export async function runCovered(
  command: readonly string[],
  options: { dumps: string; cwd?: string; quiet?: boolean },
): Promise<number> {
  const [file, ...args] = command;
  if (file === undefined) throw new Error('runCovered: no command');
  rmSync(options.dumps, { recursive: true, force: true });
  mkdirSync(options.dumps, { recursive: true });
  const child = spawn(file, args, {
    cwd: options.cwd ?? PACKAGE_ROOT,
    stdio: options.quiet ? 'ignore' : 'inherit',
    env: { ...process.env, NODE_V8_COVERAGE: options.dumps },
  });
  return new Promise<number>((resolveExit, reject) => {
    child.once('error', reject);
    // A signal is not a result: the suites are the measurement, and a run that was
    // killed measured a prefix of itself, so a child that exited without a code is a
    // failure (`2`) rather than the `null` Node reports.
    child.once('exit', (code) => resolveExit(code ?? 2));
  });
}

/**
 * What the measurement was taken on.
 *
 * Printed beside the table because these numbers are shaped by the machine that took
 * them: the same suite on a slower runner enters the same functions and executes fewer
 * statements inside them (see `BELOW_FLOOR`). A run that fails against a record made on
 * a different machine is a run whose operator needs this line first.
 */
export function environmentLabel(): string {
  return `node ${process.version} ${process.platform} ${process.arch}, ${cpus().length} cpu(s)`;
}

/* -------------------------------------------------------------------------- */
/* The command                                                                */
/* -------------------------------------------------------------------------- */

/** The value of `--name value`, if it is there. */
export function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

/** The flags that take a value, which is the value this tool eats rather than vitest. */
const VALUED_FLAGS = new Set(['--dumps', '--json', '--floor']);

/**
 * What vitest is given: everything after `--`.
 *
 * Without the separator, the mode word and this tool's own flags are dropped and
 * everything else is passed through — so `tsx harness/coverage.ts run tests/a.ts`
 * works, and a vitest flag has to be written `-- --reporter=dot`, because `--` is
 * the only place where the two vocabularies cannot collide.
 */
export function passthrough(argv: readonly string[]): string[] {
  const separator = argv.indexOf('--');
  if (separator !== -1) return argv.slice(separator + 1);
  const rest: string[] = [];
  // `for … of` rather than an index, because an index out of range is a branch no
  // argument list can produce, and `noUncheckedIndexedAccess` would ask for a guard
  // that can never run.
  let skipValue = false;
  for (const arg of argv) {
    if (skipValue) {
      skipValue = false;
      continue;
    }
    if (arg === 'run' || arg === 'report') continue;
    if (VALUED_FLAGS.has(arg)) {
      skipValue = true;
      continue;
    }
    if (arg.startsWith('--')) continue;
    rest.push(arg);
  }
  return rest;
}

/** What the command needs once the arguments have been read. */
export interface Plan {
  readonly mode: 'run' | 'report';
  readonly dumps: string;
  readonly json: string;
  readonly root: string;
  readonly floor: number;
  readonly quiet: boolean;
  readonly passthrough: string[];
}

/**
 * The arguments, as a plan with every default resolved.
 *
 * Reading and doing are separate here because a default is a branch, and a branch
 * that only runs when nobody passes a flag is a branch no case can reach: to cover
 * "the caller passed no `--dumps`" the tool would have to read whatever directory
 * the repository happens to have. Written this way the defaults are data, and a case
 * can ask for them.
 */
export function plan(argv: readonly string[], base: Partial<Plan> = {}): Plan {
  return {
    mode: argv[0] === 'report' ? 'report' : 'run',
    dumps: flag(argv, '--dumps') ?? base.dumps ?? DUMPS,
    json: flag(argv, '--json') ?? base.json ?? REPORT,
    root: base.root ?? PACKAGE_ROOT,
    floor: Number(flag(argv, '--floor') ?? base.floor ?? FLOOR),
    quiet: base.quiet ?? false,
    passthrough: passthrough(argv),
  };
}

/** The two debt lists, which are data so that a case can hand over its own. */
export interface Debts {
  readonly unmeasured?: ReadonlyArray<{ file: string; reason: string; roadmap: string }>;
  readonly belowFloor?: ReadonlyArray<{ file: string; measured: Partial<Record<Dimension, number>>; roadmap: string }>;
}

/** What the judgement needs: no defaults, so the plan is the only place they live. */
export interface Judgement extends Debts {
  readonly dumps: string;
  readonly root: string;
  readonly floor: number;
  readonly json?: string;
  readonly quiet?: boolean;
}

/**
 * Read the dumps, judge them, and say what was found.
 *
 * The findings are returned, never written: this function judges, and printing a
 * verdict is the job of the thing that has a terminal — `main`, which prints unless
 * it was told to be quiet. When it also wrote the sentences, one verdict could reach
 * a log twice, and a suite that judged a fixture against the repository's debt lists
 * printed its findings inside the run that was measuring the harness.
 *
 * `quiet` still suppresses the table, because the table is only ever for a human
 * reading a terminal.
 */
export async function report(options: Judgement): Promise<{ summary: Summary; findings: string[]; debt: string[] }> {
  const dumps = readDumps(options.dumps);
  // No dumps is not "no suite loads anything": it is a gate pointed at a directory
  // nothing wrote to, and reporting it as thirty unmeasured programs would blame the
  // harness for the arrangement. CI measured exactly that on its first run — the
  // report read an empty path and every finding named a program.
  if (dumps.length === 0) {
    const finding =
      `${options.dumps} holds no V8 dumps, so nothing was measured and nothing can be judged. ` +
      'Set NODE_V8_COVERAGE for the run that is supposed to write them.';
    // Returned, not written: this is a finding, and findings are the caller's to print.
    // It used to be both, so `main` printed one verdict twice — a log where a reader
    // counts findings counted this one twice.
    const empty = summarise(await coverageOf(new Map()), options.root);
    return { summary: empty, findings: [finding], debt: [] };
  }

  const scripts = scriptsUnder(dumps, join(options.root, 'harness'));
  // A record that addresses another text is named rather than converted: a program whose
  // number would be about a file that is not this one is the measurement defect
  // `addressesFile` exists for, and a reader needs the two byte counts to see it.
  const drift: Drift[] = [];
  const map = await coverageOf(scripts, {
    onDrift: (record) => drift.push(record),
  });
  const summary = summarise(map, options.root);
  // The number of processes that recorded a program is part of the diagnosis: a file
  // whose coverage fell between two runs of the same commit is either a runtime that
  // instrumented it differently or a child whose dump never arrived, and the count is
  // what tells those two apart.
  const explain = (file: string): string => {
    const absolute = join(options.root, file);
    // A file is short on a judged dimension only when some statement did not run, so this
    // list is never empty at a call site. The sentence is built without a branch for the
    // empty case: a branch no run can take is a branch no case can cover.
    const lines = missedLines(map, absolute);
    const processes = scripts.get(absolute)?.length ?? 0;
    return ` — lines not executed: ${lines.join(', ')}; ${processes} process(es) recorded it`;
  };
  const { findings, debt } = check(summary.files, harnessPrograms(options.root), {
    floor: options.floor,
    unmeasured: options.unmeasured,
    belowFloor: options.belowFloor,
    explain,
  });

  if (!options.quiet) {
    // The path and the count, because a gate that cannot say what it read is the blind
    // spot this whole file exists to close.
    process.stdout.write(`dumps: ${options.dumps} (${dumps.length} file(s))\n`);
    process.stdout.write(`env: ${environmentLabel()}\n`);
    process.stdout.write(`${render(summary, options.floor)}\n`);
    for (const line of debt) process.stdout.write(`  debt: ${line}\n`);
    for (const record of drift)
      process.stdout.write(
        `  drift: ${relative(options.root, record.file).split(sep).join('/')}: ` +
          `${record.span} bytes measured against ${record.size} on disk, so its offsets name other nodes\n`,
      );
  }
  if (options.json !== undefined) {
    mkdirSync(dirname(options.json), { recursive: true });
    writeFileSync(options.json, `${JSON.stringify(summary.jsonSummary, null, 2)}\n`);
  }
  return { summary, findings, debt };
}

/**
 * `run` executes the suites and then judges them; `report` judges what a previous
 * run left behind, which is how CI collects one number from a job whose suites are
 * separate steps.
 */
export async function main(argv: readonly string[], base: Partial<Plan> & Debts = {}): Promise<number> {
  const resolved = plan(argv, base);

  if (resolved.mode === 'run') {
    const code = await runCovered(coveredCommand(resolved.passthrough), {
      dumps: resolved.dumps,
      quiet: resolved.quiet,
    });
    if (code !== 0) {
      process.stderr.write(`harness coverage: the suite exited with ${code}; not judging a partial run\n`);
      return code;
    }
  }

  const { findings } = await report({
    dumps: resolved.dumps,
    root: resolved.root,
    floor: resolved.floor,
    json: resolved.json,
    quiet: resolved.quiet,
    unmeasured: base.unmeasured,
    belowFloor: base.belowFloor,
  });
  if (findings.length === 0) return 0;
  // A quiet run answers with its exit code. The findings are still returned and still
  // decide that code — what is suppressed is the sentence, and the reason is that a
  // quiet caller is a program rather than a person: a case that judges a fixture root
  // against the repository's debt lists produces findings naming files the fixture
  // never had, and while this wrote them to stderr, `pnpm coverage:harness` printed
  // those sentences from inside the suite measuring it. The gate's log said
  // "no such program. Remove the entry." about a program that was measured, while the
  // gate's own verdict was green.
  if (!resolved.quiet) for (const finding of findings) process.stderr.write(`harness coverage: ${finding}\n`);
  return 1;
}

/** Whether this module was started as the program. */
export function isEntryPoint(entry: string | undefined, moduleUrl = import.meta.url): boolean {
  return entry ? moduleUrl === pathToFileURL(resolve(entry)).href : false;
}

if (isEntryPoint(process.argv[1])) process.exitCode = await main(process.argv.slice(2));
