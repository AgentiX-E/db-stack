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

export interface YcsbResultRow {
  workload: Workload;
  description: string;
  operations: number;
  throughputOpsPerSec: number;
  latencyMs: YcsbLatency;
  degraded?: string;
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
