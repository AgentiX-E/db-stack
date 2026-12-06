/**
 * IT-182 — the YCSB runner reported workload E as "Short ranges (95/5
 * scan/insert)" with no degradation marker, while README.md states that E is a
 * degraded scan-as-read measure. A reader cross-comparing those numbers with a
 * native range-scan engine would draw a false conclusion.
 *
 * These tests exercise the pure reporting helpers against real result values.
 * The Runner's real-cluster benchmark consumes the same helpers so the emitted
 * JSON and Markdown carry the marker.
 */

import { describe, it, expect } from 'vitest';
import { annotateDegradation, degradedReasonOf, renderYcsbTable, type YcsbResultRow } from '../bench/ycsb-report.js';

function row(workload: YcsbResultRow['workload']): YcsbResultRow {
  const base = {
    workload,
    description: `mix ${workload}`,
    operations: 100,
    throughputOpsPerSec: 1000,
    latencyMs: { p50: 1, p95: 2, p99: 3, max: 4 },
  };
  // Mirror the runner: workload E is annotated before it reaches the renderer.
  return annotateDegradation(base, workload) as YcsbResultRow;
}

describe('IT-182: honest YCSB workload-E reporting', () => {
  it('RED: workload E is annotated as scan-as-read', () => {
    const annotated = annotateDegradation({ base: true }, 'E');
    expect(annotated.degraded).toBe('scan-as-read');
  });

  it('the other workloads carry no degraded marker', () => {
    for (const w of ['A', 'B', 'C', 'D', 'F'] as const) {
      expect(degradedReasonOf(w)).toBeUndefined();
      expect(annotateDegradation({}, w)).not.toHaveProperty('degraded');
    }
  });

  it('the degraded reason explains why E is not comparable', () => {
    const reason = degradedReasonOf('E');
    expect(reason).toContain('range-scan');
    expect(reason).toContain('single-key read');
  });

  it('the Markdown table emits a footnote only for degraded workloads', () => {
    const table = renderYcsbTable([row('A'), row('E')]);
    expect(table).toContain('scan-as-read');
    expect(table).toContain('Workload E');
    expect(table).not.toContain('Workload A:');
  });

  it('a table with no degraded workloads has no footnote section', () => {
    const table = renderYcsbTable([row('A'), row('B')]);
    expect(table).not.toContain('scan-as-read');
  });

  it('annotation is additive: existing fields survive unchanged', () => {
    const annotated = annotateDegradation({ workload: 'E', operations: 42 }, 'E');
    expect(annotated.workload).toBe('E');
    expect(annotated.operations).toBe(42);
  });
});
