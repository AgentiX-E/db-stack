/**
 * The public YCSB corpus and its regression gate.
 *
 * A benchmark result without a committed corpus is an anecdote: the record count,
 * operation mix, thread count and failure budget live in a workflow input and can
 * drift between nights. The corpus fixes the workload definition in the
 * repository, and this module turns a run's JSON rows into pass/fail checks
 * against the per-workload thresholds.
 *
 * The thresholds are deliberately collapse gates (an order of magnitude of
 * headroom over the local loopback baseline) because the numbers are produced on
 * shared GitHub-hosted runners; a tighter budget belongs in a dedicated
 * performance suite with a controlled machine. A gate that flakes is a gate that
 * gets muted, and a muted gate catches nothing.
 */

import { readFileSync } from 'node:fs';
import { SCAN_AS_READ, type Workload, type YcsbResultRow } from './ycsb-report.js';

export const CORPUS_VERSION = 1;
export const WORKLOADS: readonly Workload[] = ['A', 'B', 'C', 'D', 'E', 'F'];

export interface WorkloadThreshold {
  minThroughputOpsPerSec: number;
  maxP95LatencyMs: number;
}

export interface BenchmarkCorpus {
  version: number;
  name: string;
  description?: string;
  seed: number;
  nodes: number;
  records: number;
  operations: number;
  threads: number;
  workloads: Workload[];
  thresholds: {
    maxFailureRate: number;
    workloads: Record<string, WorkloadThreshold>;
  };
}

export interface CorpusGateCheck {
  workload: Workload;
  metric: 'failureRate' | 'p95LatencyMs' | 'throughputOpsPerSec' | 'degraded';
  actual: number | string;
  limit: number | string;
  ok: boolean;
}

export interface CorpusGateResult {
  ok: boolean;
  checks: CorpusGateCheck[];
  failures: string[];
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`corpus ${where}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function positiveInteger(value: unknown, where: string, min = 1): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`corpus ${where}: expected an integer >= ${min}`);
  }
  return value;
}

function positiveNumber(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`corpus ${where}: expected a finite number > 0`);
  }
  return value;
}

/** Validate a parsed corpus document, refusing drift before a run starts. */
export function validateCorpus(raw: unknown): BenchmarkCorpus {
  const value = record(raw, 'root');
  if (value.version !== CORPUS_VERSION) {
    throw new Error(`corpus version: expected ${CORPUS_VERSION}, got ${String(value.version)}`);
  }
  if (typeof value.name !== 'string' || value.name.trim() === '') {
    throw new Error('corpus name: expected a non-empty string');
  }
  if (value.description !== undefined && typeof value.description !== 'string') {
    throw new Error('corpus description: expected a string when present');
  }
  if (typeof value.seed !== 'number' || !Number.isInteger(value.seed) || value.seed < 0) {
    throw new Error('corpus seed: expected a non-negative integer');
  }
  const nodes = positiveInteger(value.nodes, 'nodes', 3);
  const records = positiveInteger(value.records, 'records');
  const operations = positiveInteger(value.operations, 'operations');
  const threads = positiveInteger(value.threads, 'threads');

  if (!Array.isArray(value.workloads) || value.workloads.length === 0) {
    throw new Error('corpus workloads: expected a non-empty array');
  }
  const workloads: Workload[] = [];
  for (const item of value.workloads) {
    if (typeof item !== 'string' || !WORKLOADS.includes(item as Workload)) {
      throw new Error(`corpus workloads: unknown workload ${String(item)}`);
    }
    if (workloads.includes(item as Workload)) {
      throw new Error(`corpus workloads: duplicate workload ${item}`);
    }
    workloads.push(item as Workload);
  }

  const thresholds = record(value.thresholds, 'thresholds');
  const maxFailureRate = thresholds.maxFailureRate;
  if (
    typeof maxFailureRate !== 'number' ||
    !Number.isFinite(maxFailureRate) ||
    maxFailureRate <= 0 ||
    maxFailureRate > 1
  ) {
    throw new Error('corpus thresholds.maxFailureRate: expected a finite number in (0, 1]');
  }
  const perWorkload = record(thresholds.workloads, 'thresholds.workloads');
  const names = Object.keys(perWorkload).sort();
  const expected = [...workloads].sort();
  if (names.length !== expected.length || names.some((name, i) => name !== expected[i])) {
    throw new Error(
      `corpus thresholds.workloads: expected thresholds for ${expected.join(', ')}; found ${names.join(', ') || 'none'}`,
    );
  }
  const parsedThresholds: Record<string, WorkloadThreshold> = {};
  for (const name of names) {
    const entry = record(perWorkload[name], `thresholds.workloads.${name}`);
    parsedThresholds[name] = {
      minThroughputOpsPerSec: positiveNumber(
        entry.minThroughputOpsPerSec,
        `thresholds.workloads.${name}.minThroughputOpsPerSec`,
      ),
      maxP95LatencyMs: positiveNumber(entry.maxP95LatencyMs, `thresholds.workloads.${name}.maxP95LatencyMs`),
    };
  }

  return {
    version: CORPUS_VERSION,
    name: value.name,
    ...(value.description !== undefined ? { description: value.description } : {}),
    seed: value.seed,
    nodes,
    records,
    operations,
    threads,
    workloads,
    thresholds: { maxFailureRate, workloads: parsedThresholds },
  };
}

/** Load and validate a corpus file from disk. */
export function loadCorpus(path: string): BenchmarkCorpus {
  const text = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`corpus ${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return validateCorpus(parsed);
}

/**
 * Evaluate a run against a corpus.
 *
 * The gate requires a result for every workload in the corpus: a missing row means
 * the run did not measure it, which is a regression in coverage as much as a slow
 * number is a regression in performance.
 */
export function evaluateCorpus(corpus: BenchmarkCorpus, results: readonly YcsbResultRow[]): CorpusGateResult {
  const checks: CorpusGateCheck[] = [];
  const failures: string[] = [];
  const byWorkload = new Map<string, YcsbResultRow>();
  for (const row of results) {
    if (byWorkload.has(row.workload)) {
      failures.push(`workload ${row.workload}: duplicate result row`);
      continue;
    }
    byWorkload.set(row.workload, row);
  }
  for (const row of results) {
    if (!corpus.workloads.includes(row.workload)) {
      failures.push(`workload ${row.workload}: result is not part of corpus ${corpus.name}`);
    }
  }

  for (const workload of corpus.workloads) {
    const row = byWorkload.get(workload);
    if (!row) {
      failures.push(`workload ${workload}: missing result`);
      continue;
    }
    const threshold = corpus.thresholds.workloads[workload];
    if (!threshold) {
      failures.push(`workload ${workload}: no threshold configured`);
      continue;
    }

    const expectedDegraded = workload === 'E' ? SCAN_AS_READ : undefined;
    const degradedOk = row.degraded === expectedDegraded;
    checks.push({
      workload,
      metric: 'degraded',
      actual: row.degraded ?? 'none',
      limit: expectedDegraded ?? 'none',
      ok: degradedOk,
    });
    if (!degradedOk) {
      failures.push(
        `workload ${workload}: degradation marker is ${row.degraded ?? 'none'}, expected ${expectedDegraded ?? 'none'}`,
      );
    }

    if (row.valid === false) {
      failures.push(`workload ${workload}: run marked invalid (${row.invalidReason ?? 'no reason'})`);
    }

    if (typeof row.failedOps !== 'number' || !Number.isFinite(row.failedOps) || row.failedOps < 0) {
      failures.push(`workload ${workload}: failedOps accounting is missing`);
    } else if (typeof row.operations !== 'number' || !Number.isFinite(row.operations) || row.operations <= 0) {
      failures.push(`workload ${workload}: operations count is invalid`);
    } else {
      const failureRate = row.failedOps / row.operations;
      const ok = failureRate <= corpus.thresholds.maxFailureRate;
      checks.push({
        workload,
        metric: 'failureRate',
        actual: failureRate,
        limit: corpus.thresholds.maxFailureRate,
        ok,
      });
      if (!ok) {
        failures.push(
          `workload ${workload}: failure rate ${failureRate.toFixed(4)} exceeds ${corpus.thresholds.maxFailureRate}`,
        );
      }
    }

    const p95 = row.latencyMs?.p95;
    if (typeof p95 !== 'number' || !Number.isFinite(p95) || p95 < 0) {
      failures.push(`workload ${workload}: p95 latency is missing`);
    } else {
      const ok = p95 <= threshold.maxP95LatencyMs;
      checks.push({
        workload,
        metric: 'p95LatencyMs',
        actual: p95,
        limit: threshold.maxP95LatencyMs,
        ok,
      });
      if (!ok) {
        failures.push(`workload ${workload}: p95 ${p95} ms exceeds ${threshold.maxP95LatencyMs} ms`);
      }
    }

    const throughput = row.throughputOpsPerSec;
    if (typeof throughput !== 'number' || !Number.isFinite(throughput) || throughput < 0) {
      failures.push(`workload ${workload}: throughput is missing`);
    } else {
      const ok = throughput >= threshold.minThroughputOpsPerSec;
      checks.push({
        workload,
        metric: 'throughputOpsPerSec',
        actual: throughput,
        limit: threshold.minThroughputOpsPerSec,
        ok,
      });
      if (!ok) {
        failures.push(
          `workload ${workload}: throughput ${throughput} ops/s is below ${threshold.minThroughputOpsPerSec} ops/s`,
        );
      }
    }
  }

  return { ok: failures.length === 0, checks, failures };
}

/** Render the gate verdict for the benchmark report and CI step summary. */
export function renderCorpusGate(result: CorpusGateResult, corpus?: BenchmarkCorpus): string {
  const lines: string[] = [];
  lines.push(`### Regression gate${corpus ? ` — ${corpus.name}` : ''}: ${result.ok ? 'PASS' : 'FAIL'}`);
  if (result.failures.length > 0) {
    for (const failure of result.failures) lines.push(`- FAIL: ${failure}`);
  } else {
    const passing = result.checks.length;
    lines.push(`${passing} checks passed (failure rate, p95 latency, throughput, degradation marker).`);
  }
  return lines.join('\n');
}
