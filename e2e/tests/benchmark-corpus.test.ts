/**
 * E2E — the public benchmark corpus and its regression gate.
 *
 * Acceptance criteria covered:
 *   BC-1  the committed corpus validates, fixes workload parameters and requires a
 *         threshold for every workload it names
 *   BC-2  a passing run yields no failures; every violated metric, missing result or
 *         wrong degradation marker is named
 *   BC-3  history validation/append keeps finite metrics and caps points per
 *         workload; an absent history starts empty
 *   BC-4  the chart and Markdown summary render thresholds and latest points, and
 *         the CLI appends a real run file end to end
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { evaluateCorpus, loadCorpus, renderCorpusGate, validateCorpus, type BenchmarkCorpus } from '../bench/corpus';
import {
  appendHistory,
  loadHistory,
  renderHistoryChart,
  renderHistoryMarkdown,
  validateHistory,
  type HistoryFile,
} from '../bench/history';
import { SCAN_AS_READ, type Workload, type YcsbResultRow } from '../bench/ycsb-report';
import { makeTempDir, removeTempDir } from '../harness/support';

const E2E_DIR = resolve(import.meta.dirname, '..');
const CORPUS_PATH = join(E2E_DIR, 'bench/corpus.json');

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function row(workload: Workload, overrides: Partial<YcsbResultRow> = {}): YcsbResultRow {
  return {
    workload,
    description: `workload ${workload}`,
    operations: 100,
    throughputOpsPerSec: 100,
    latencyMs: { p50: 1, p95: 2, p99: 3, max: 4 },
    ...(workload === 'E' ? { degraded: SCAN_AS_READ } : {}),
    failedOps: 0,
    failureRate: 0,
    ...overrides,
  };
}

function passingRun(corpus: BenchmarkCorpus): YcsbResultRow[] {
  return corpus.workloads.map((workload) => row(workload));
}

describe('benchmark corpus validation (BC-1)', () => {
  it('loads and validates the committed corpus', () => {
    const corpus = loadCorpus(CORPUS_PATH);
    expect(corpus.version).toBe(1);
    expect(corpus.name).toBe('db-stack-ycsb-core-v1');
    expect(corpus.nodes).toBeGreaterThanOrEqual(3);
    expect(corpus.workloads).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(Object.keys(corpus.thresholds.workloads).sort()).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(corpus.thresholds.maxFailureRate).toBeGreaterThan(0);
    expect(corpus.thresholds.maxFailureRate).toBeLessThanOrEqual(1);
  });

  it('round-trips through validateCorpus and rejects every malformed field', () => {
    const base = clone(JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as Record<string, unknown>);
    expect(validateCorpus(base).workloads).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);

    const reject = (mutate: (value: Record<string, unknown>) => void, pattern: RegExp): void => {
      const value = clone(base);
      mutate(value);
      expect(() => validateCorpus(value)).toThrow(pattern);
    };

    expect(() => validateCorpus(null)).toThrow(/expected an object/);
    expect(() => validateCorpus([])).toThrow(/expected an object/);
    reject((v) => (v.version = 2), /version: expected 1/);
    reject((v) => (v.name = ''), /name: expected a non-empty string/);
    reject((v) => (v.description = 7), /description: expected a string/);
    reject((v) => (v.seed = -1), /seed: expected a non-negative integer/);
    reject((v) => (v.seed = 1.5), /seed: expected a non-negative integer/);
    reject((v) => (v.nodes = 2), /nodes: expected an integer >= 3/);
    reject((v) => (v.records = 0), /records: expected an integer >= 1/);
    reject((v) => (v.operations = 1.5), /operations: expected an integer >= 1/);
    reject((v) => (v.threads = 0), /threads: expected an integer >= 1/);
    reject((v) => (v.workloads = []), /workloads: expected a non-empty array/);
    reject((v) => (v.workloads = ['Z']), /unknown workload Z/);
    reject((v) => (v.workloads = ['A', 'A']), /duplicate workload A/);
    reject((v) => (v.thresholds = []), /thresholds: expected an object/);
    reject((v) => ((v.thresholds as Record<string, unknown>).maxFailureRate = 0), /maxFailureRate/);
    reject((v) => ((v.thresholds as Record<string, unknown>).maxFailureRate = 2), /maxFailureRate/);
    reject((v) => ((v.thresholds as Record<string, unknown>).maxFailureRate = '0.1'), /maxFailureRate/);
    reject((v) => ((v.thresholds as Record<string, unknown>).workloads = []), /expected an object/);
    reject((v) => {
      const thresholds = v.thresholds as Record<string, Record<string, unknown>>;
      delete thresholds.workloads!['F'];
    }, /expected thresholds for/);
    reject((v) => {
      const thresholds = v.thresholds as Record<string, Record<string, unknown>>;
      thresholds.workloads!['Z'] = { minThroughputOpsPerSec: 1, maxP95LatencyMs: 1 };
    }, /expected thresholds for/);
    reject((v) => {
      const thresholds = v.thresholds as Record<string, Record<string, Record<string, unknown>>>;
      thresholds.workloads!['A']!.minThroughputOpsPerSec = 0;
    }, /minThroughputOpsPerSec/);
    reject((v) => {
      const thresholds = v.thresholds as Record<string, Record<string, Record<string, unknown>>>;
      thresholds.workloads!['A']!.maxP95LatencyMs = Number.NaN;
    }, /maxP95LatencyMs/);
    reject((v) => {
      const thresholds = v.thresholds as Record<string, Record<string, unknown>>;
      thresholds.workloads!['A'] = null;
    }, /thresholds.workloads.A: expected an object/);
  });

  it('loads a corpus from disk and reports missing or invalid JSON paths', () => {
    const dir = makeTempDir('corpus');
    try {
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, '{ not json');
      expect(() => loadCorpus(bad)).toThrow(/invalid JSON/);
      expect(() => loadCorpus(join(dir, 'missing.json'))).toThrow(/ENOENT|no such file/);
    } finally {
      removeTempDir(dir);
    }
  });
});

describe('corpus regression gate (BC-2)', () => {
  const corpus = loadCorpus(CORPUS_PATH);

  it('passes a complete run and renders a PASS verdict', () => {
    const result = evaluateCorpus(corpus, passingRun(corpus));
    expect(result).toEqual({ ok: true, checks: expect.any(Array), failures: [] });
    expect(result.checks).toHaveLength(corpus.workloads.length * 4);
    expect(renderCorpusGate(result, corpus)).toContain('PASS');
    expect(renderCorpusGate(result, corpus)).toContain(corpus.name);
  });

  it('names every failed metric and structural problem', () => {
    const missing = evaluateCorpus(
      corpus,
      passingRun(corpus).filter((r) => r.workload !== 'C'),
    );
    expect(missing.ok).toBe(false);
    expect(missing.failures).toContain('workload C: missing result');

    const duplicate = evaluateCorpus(corpus, [...passingRun(corpus), row('A')]);
    expect(duplicate.failures).toContain('workload A: duplicate result row');

    const unexpected = evaluateCorpus(corpus, [...passingRun(corpus), row('Z' as Workload)]);
    expect(unexpected.failures).toContain('workload Z: result is not part of corpus db-stack-ycsb-core-v1');

    const invalid = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) =>
        r.workload === 'A' ? { ...r, valid: false, invalidReason: 'E_FAILURE_RATE_EXCEEDED' as const } : r,
      ),
    );
    expect(invalid.failures).toContain('workload A: run marked invalid (E_FAILURE_RATE_EXCEEDED)');

    const slow = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) =>
        r.workload === 'B' ? { ...r, latencyMs: { p50: 1, p95: 99999, p99: 99999, max: 99999 } } : r,
      ),
    );
    expect(slow.failures.some((f) => f.includes('workload B: p95 99999 ms exceeds'))).toBe(true);

    const slowThroughput = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) => (r.workload === 'C' ? { ...r, throughputOpsPerSec: 1 } : r)),
    );
    expect(slowThroughput.failures.some((f) => f.includes('workload C: throughput 1 ops/s is below'))).toBe(true);

    const failing = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) => (r.workload === 'D' ? { ...r, failedOps: 50, failureRate: 0.5 } : r)),
    );
    expect(failing.failures.some((f) => f.includes('workload D: failure rate 0.5000 exceeds'))).toBe(true);

    const noAccounting = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) => {
        if (r.workload !== 'A') return r;
        const { failedOps: _ignored, ...rest } = r;
        return rest as YcsbResultRow;
      }),
    );
    expect(noAccounting.failures).toContain('workload A: failedOps accounting is missing');

    const zeroOps = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) => (r.workload === 'A' ? { ...r, operations: 0 } : r)),
    );
    expect(zeroOps.failures).toContain('workload A: operations count is invalid');
  });

  it('requires the degraded marker to follow the workload', () => {
    const unflagged = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) => {
        if (r.workload !== 'E') return r;
        const { degraded: _ignored, ...rest } = r;
        return rest as YcsbResultRow;
      }),
    );
    expect(unflagged.failures).toContain('workload E: degradation marker is none, expected scan-as-read');

    const falselyMarked = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) => (r.workload === 'A' ? { ...r, degraded: SCAN_AS_READ } : r)),
    );
    expect(falselyMarked.failures).toContain('workload A: degradation marker is scan-as-read, expected none');
  });

  it('reports missing p95 and throughput metrics', () => {
    const noP95 = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) =>
        r.workload === 'A' ? { ...r, latencyMs: { p50: 1, p95: Number.NaN, p99: 1, max: 1 } } : r,
      ),
    );
    expect(noP95.failures).toContain('workload A: p95 latency is missing');

    const noThroughput = evaluateCorpus(
      corpus,
      passingRun(corpus).map((r) => (r.workload === 'A' ? { ...r, throughputOpsPerSec: Number.NaN } : r)),
    );
    expect(noThroughput.failures).toContain('workload A: throughput is missing');

    const failedChecks = renderCorpusGate(noP95, corpus);
    expect(failedChecks).toContain('FAIL');
    expect(failedChecks).toContain('p95 latency is missing');
  });

  it('skips a threshold lookup for a workload absent from the map defensively', () => {
    const synthetic: BenchmarkCorpus = { ...corpus, thresholds: { ...corpus.thresholds, workloads: {} } };
    const result = evaluateCorpus(synthetic, passingRun(corpus));
    expect(result.ok).toBe(false);
    expect(result.failures).toHaveLength(corpus.workloads.length);
  });
});

describe('benchmark history (BC-3)', () => {
  it('validates history documents and refuses malformed points', () => {
    expect(validateHistory({ version: 1, points: [] })).toEqual({ version: 1, points: [] });
    const point = {
      timestamp: '2026-12-17T00:00:00Z',
      workload: 'A',
      throughputOpsPerSec: 10,
      p95LatencyMs: 2,
      failureRate: 0,
    };
    expect(validateHistory({ version: 1, points: [point] }).points).toHaveLength(1);
    expect(validateHistory({ version: 1, points: [{ ...point, runId: '42' }] }).points[0]!.runId).toBe('42');

    const reject = (raw: unknown, pattern: RegExp): void => {
      expect(() => validateHistory(raw)).toThrow(pattern);
    };
    reject(null, /expected an object/);
    reject([], /expected an object/);
    reject({ version: 2, points: [] }, /version: expected 1/);
    reject({ version: 1, points: {} }, /points: expected an array/);
    reject({ version: 1, points: [null] }, /points\[0\]: expected an object/);
    reject({ version: 1, points: [{ ...point, timestamp: '' }] }, /timestamp: expected a non-empty string/);
    reject({ version: 1, points: [{ ...point, workload: 'Z' }] }, /workload: expected one of A-F/);
    reject({ version: 1, points: [{ ...point, p95LatencyMs: Number.NaN }] }, /metrics must be finite/);
    reject({ version: 1, points: [{ ...point, throughputOpsPerSec: '1' }] }, /metrics must be finite/);
    reject({ version: 1, points: [{ ...point, runId: 5 }] }, /runId: expected a string/);
  });

  it('appends runs, derives failure rates and caps points per workload', () => {
    const empty = appendHistory(null, {
      timestamp: '2026-12-17T00:00:00Z',
      results: [row('A')],
    });
    expect(empty).toEqual({
      version: 1,
      points: [
        {
          timestamp: '2026-12-17T00:00:00Z',
          workload: 'A',
          throughputOpsPerSec: 100,
          p95LatencyMs: 2,
          failureRate: 0,
        },
      ],
    });

    const withRun = appendHistory(empty, {
      timestamp: '2026-12-17T01:00:00Z',
      runId: 'run-2',
      results: [
        // failureRate omitted: derived from failedOps / operations
        { ...row('A'), failedOps: 1, operations: 10, failureRate: undefined },
        row('B'),
      ],
    });
    expect(withRun.points.filter((p) => p.workload === 'A')).toHaveLength(2);
    expect(withRun.points.find((p) => p.workload === 'A' && p.runId === 'run-2')!.failureRate).toBe(0.1);
    expect(withRun.points.find((p) => p.workload === 'B')!.failureRate).toBe(0);

    let capped = empty;
    for (let i = 0; i < 4; i++) {
      capped = appendHistory(capped, { timestamp: `2026-12-17T0${i}:00:00Z`, results: [row('A')] }, 2);
    }
    expect(capped.points).toHaveLength(2);
    expect(capped.points.map((p) => p.timestamp)).toEqual(['2026-12-17T02:00:00Z', '2026-12-17T03:00:00Z']);

    expect(() => appendHistory(empty, { timestamp: '', results: [] })).toThrow(/timestamp/);
    expect(() => appendHistory(empty, { timestamp: 't', results: [] }, 0)).toThrow(/maxPoints/);
    expect(() =>
      appendHistory(empty, {
        timestamp: 't',
        results: [{ ...row('A'), throughputOpsPerSec: Number.NaN }],
      }),
    ).toThrow(/metrics must be finite/);
    expect(() =>
      appendHistory(empty, {
        timestamp: 't',
        results: [{ ...row('A'), latencyMs: { p50: 1, p95: Number.NaN, p99: 1, max: 1 } }],
      }),
    ).toThrow(/metrics must be finite/);
    expect(() =>
      appendHistory(empty, {
        timestamp: 't',
        results: [{ ...row('A'), failureRate: Number.NaN }],
      }),
    ).toThrow(/metrics must be finite/);
  });

  it('loads absent and existing history files and refuses invalid JSON', () => {
    const dir = makeTempDir('history');
    try {
      const missing = join(dir, 'missing.json');
      expect(loadHistory(missing)).toEqual({ version: 1, points: [] });

      const good = join(dir, 'history.json');
      writeFileSync(
        good,
        JSON.stringify({
          version: 1,
          points: [
            {
              timestamp: '2026-12-17T00:00:00Z',
              workload: 'A',
              throughputOpsPerSec: 10,
              p95LatencyMs: 2,
              failureRate: 0,
            },
          ],
        }),
      );
      expect(loadHistory(good).points).toHaveLength(1);

      const bad = join(dir, 'bad.json');
      writeFileSync(bad, 'not json');
      expect(() => loadHistory(bad)).toThrow(/invalid JSON/);
    } finally {
      removeTempDir(dir);
    }
  });
});

describe('benchmark history rendering and CLI (BC-4)', () => {
  const corpus = loadCorpus(CORPUS_PATH);
  const thresholds = {
    workloads: Object.fromEntries(
      Object.entries(corpus.thresholds.workloads).map(([workload, threshold]) => [
        workload,
        {
          maxP95LatencyMs: threshold.maxP95LatencyMs,
          minThroughputOpsPerSec: threshold.minThroughputOpsPerSec,
        },
      ]),
    ),
  };

  it('renders an SVG chart with thresholds even when no history exists', () => {
    const empty: HistoryFile = { version: 1, points: [] };
    const svg = renderHistoryChart(empty, thresholds);
    expect(svg).toContain('<svg');
    expect(svg).toContain('A p95 ms (limit 1000)');
    expect(svg).toContain('stroke-dasharray');
    expect(svg).toContain('no history yet');
    expect(svg).not.toContain('<polyline');

    const history = appendHistory(null, {
      timestamp: '2026-12-17T00:00:00Z',
      results: [row('A', { latencyMs: { p50: 1, p95: 10, p99: 20, max: 30 } })],
    });
    const withPoint = renderHistoryChart(history, thresholds);
    expect(withPoint).toContain('<polyline');
    expect(withPoint).toContain('<circle');
    expect(withPoint).toContain('latest 10.00 ms');

    const single = renderHistoryChart(history);
    expect(single).toContain('A p95 ms');
    expect(single).not.toContain('(limit');
  });

  it('renders a Markdown summary with pass and fail statuses', () => {
    const empty = renderHistoryMarkdown({ version: 1, points: [] }, thresholds);
    expect(empty).toContain('| A | — | — | — | — | — | no data |');

    const history = appendHistory(null, {
      timestamp: '2026-12-17T00:00:00Z',
      runId: '77',
      results: [
        row('A', { latencyMs: { p50: 1, p95: 10, p99: 20, max: 30 }, throughputOpsPerSec: 50 }),
        row('B', { latencyMs: { p50: 1, p95: 9000, p99: 9000, max: 9000 }, throughputOpsPerSec: 50 }),
      ],
    });
    const markdown = renderHistoryMarkdown(history, thresholds);
    expect(markdown).toContain('## Nightly YCSB history');
    expect(markdown).toContain('2026-12-17T00:00:00Z (77)');
    expect(markdown).toContain('| pass |');
    expect(markdown).toContain('| FAIL |');

    const withoutThresholds = renderHistoryMarkdown(history);
    expect(withoutThresholds).toContain('| n/a |');
    const lowThroughput = renderHistoryMarkdown(
      appendHistory(null, {
        timestamp: 't',
        results: [row('A', { throughputOpsPerSec: 1 })],
      }),
      thresholds,
    );
    expect(lowThroughput).toContain('| FAIL |');
  });

  it('runs the history CLI against a real run file', () => {
    const dir = makeTempDir('history-cli');
    try {
      const runPath = join(dir, 'run.json');
      writeFileSync(
        runPath,
        JSON.stringify({
          generatedAt: '2026-12-17T00:00:00Z',
          results: [row('A')],
        }),
      );
      const tsxCli = join(E2E_DIR, 'node_modules/tsx/dist/cli.mjs');
      if (!existsSync(tsxCli)) throw new Error(`tsx CLI not found at ${tsxCli}`);
      const historyPath = join(dir, 'history.json');
      const chartPath = join(dir, 'history.svg');
      const summaryPath = join(dir, 'history.md');
      const result = spawnSync(
        process.execPath,
        [
          tsxCli,
          join(E2E_DIR, 'bench/history-cli.ts'),
          '--run',
          runPath,
          '--history',
          historyPath,
          '--chart',
          chartPath,
          '--summary',
          summaryPath,
          '--corpus',
          CORPUS_PATH,
          '--run-id',
          'run-cli',
        ],
        { cwd: E2E_DIR, encoding: 'utf8', timeout: 60_000 },
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(existsSync(historyPath)).toBe(true);
      expect(existsSync(chartPath)).toBe(true);
      expect(readFileSync(chartPath, 'utf8')).toContain('<svg');
      expect(readFileSync(summaryPath, 'utf8')).toContain('| A |');
      expect(JSON.parse(readFileSync(historyPath, 'utf8')).points[0].runId).toBe('run-cli');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);
});
