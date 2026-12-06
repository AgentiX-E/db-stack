/**
 * YCSB reporting helpers — honest, testable presentation of benchmark results.
 *
 * The engine-agnostic node protocol exposes point read/write only. Workload E
 * ("short ranges") is therefore executed as scan-as-read: each `scan` maps to a
 * single-key `read`. Those numbers are useful as a relative regression signal
 * but are NOT comparable to a native range-scan engine. The README already says
 * E is degraded; this module makes every emitted artifact say the same thing so
 * a reader cannot quote an E number without its caveat.
 */

export type Workload = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

/** The short reason string stored on a degraded result row. */
export const SCAN_AS_READ = 'scan-as-read';

/** Long explanation emitted as a Markdown footnote for a degraded workload. */
export function degradedReasonOf(workload: Workload): string | undefined {
  if (workload !== 'E') return undefined;
  return (
    'E is scan-as-read: the engine-agnostic node protocol has no range-scan ' +
    'command, so each scan is mapped to a single-key read. These numbers are ' +
    'not comparable to a native range-scan implementation.'
  );
}

/** Add a `degraded` marker to a workload E result; leave other rows untouched. */
export function annotateDegradation<T extends Record<string, unknown>>(
  result: T,
  workload: Workload,
): T & { degraded?: string } {
  const reason = degradedReasonOf(workload);
  if (reason === undefined) return { ...result };
  return { ...result, degraded: SCAN_AS_READ };
}

export interface YcsbLatency {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

// ── Failed-op latency ledger (IT-183) ──────────────────────────────────────
// The two authoritative YCSB sources (core issue #506; FoundationDB
// performance notes) agree that failed-op latency must be bucketed apart from
// successful latency. YCSB core additionally counts failed attempts towards
// the throughput denominator, so an `OpOutcome` records both the outcome and
// the measured duration; the runner feeds one per attempt.

/** One attempted operation: whether it succeeded and its measured duration. */
export interface OpOutcome {
  ok: boolean;
  durationMs: number;
}

/** Record one attempt. Kept as a function so the runner and tests share one shape. */
export function recordOutcome(ok: boolean, durationMs: number): OpOutcome {
  return { ok, durationMs };
}

/** Nearest-rank percentile over an already sorted array (legacy-compatible). */
export function percentileOf(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

function latencyOf(sorted: number[]): YcsbLatency {
  return {
    p50: percentileOf(sorted, 50),
    p95: percentileOf(sorted, 95),
    p99: percentileOf(sorted, 99),
    max: sorted.length === 0 ? 0 : sorted[sorted.length - 1]!,
  };
}

export interface LatencySummaryOptions {
  /** Optional health threshold: a run failing more than this fraction is invalid. */
  maxFailureRate?: number;
}

export interface LatencySummary {
  totalOps: number;
  successCount: number;
  failedCount: number;
  failureRate: number;
  successLatencyMs: YcsbLatency;
  /** Absent when there were no failures, keeping all-success output unchanged. */
  failedLatencyMs?: YcsbLatency;
  valid: boolean;
  /** Present only when `valid` is false and a threshold was configured. */
  invalidReason?: 'E_FAILURE_RATE_EXCEEDED';
}

/**
 * Bucket a run's attempts into success/failed latency distributions.
 * Failed attempts count towards `totalOps` (YCSB core throughput semantics)
 * but never enter `successLatencyMs`. `failureRate` is opt-in gated: without
 * `maxFailureRate` a run is always valid, so existing all-success numbers are
 * byte-identical to the previous build.
 */
export function summarizeLatencies(ledger: OpOutcome[], options: LatencySummaryOptions = {}): LatencySummary {
  const success: number[] = [];
  const failed: number[] = [];
  for (const outcome of ledger) {
    (outcome.ok ? success : failed).push(outcome.durationMs);
  }
  success.sort((a, b) => a - b);
  failed.sort((a, b) => a - b);

  const totalOps = ledger.length;
  const failureRate = totalOps === 0 ? 0 : failed.length / totalOps;

  const summary: LatencySummary = {
    totalOps,
    successCount: success.length,
    failedCount: failed.length,
    failureRate,
    successLatencyMs: latencyOf(success),
    valid: true,
  };
  if (failed.length > 0) {
    summary.failedLatencyMs = latencyOf(failed);
  }
  if (options.maxFailureRate !== undefined && failureRate > options.maxFailureRate) {
    summary.valid = false;
    summary.invalidReason = 'E_FAILURE_RATE_EXCEEDED';
  }
  return summary;
}

export interface YcsbResultRow {
  workload: Workload;
  description: string;
  operations: number;
  throughputOpsPerSec: number;
  latencyMs: YcsbLatency;
  degraded?: string;
  /** Failed-op accounting (IT-183). Absent on legacy callers. */
  failedOps?: number;
  failureRate?: number;
  failedLatencyMs?: YcsbLatency;
  valid?: boolean;
  invalidReason?: 'E_FAILURE_RATE_EXCEEDED';
}

/**
 * Render the Markdown results table. A footnote section is appended only when
 * at least one row carries a degraded marker, so workloads without E stay
 * byte-identical to the previous output.
 */
export function renderYcsbTable(results: YcsbResultRow[]): string {
  const header = '| Workload | Mix | Ops | Throughput (ops/s) | p50 | p95 | p99 |';
  const divider = '|----------|-----|----:|-------------------:|----:|----:|----:|';
  const rows = results.map(
    (r) =>
      `| ${r.workload} | ${r.description} | ${r.operations} | ${r.throughputOpsPerSec} | ` +
      `${r.latencyMs.p50} ms | ${r.latencyMs.p95} ms | ${r.latencyMs.p99} ms |`,
  );
  const lines = [header, divider, ...rows];

  const degraded = results.filter((r) => r.degraded !== undefined);
  if (degraded.length > 0) {
    lines.push('');
    for (const r of degraded) {
      lines.push(`- Workload ${r.workload}: ${degradedReasonOf(r.workload)}`);
    }
  }
  return lines.join('\n');
}
