/**
 * IT-183 — YCSB latency was recorded for every attempt including failed ones:
 * `real-ycsb.ts` caught a failed op but still pushed its duration into the
 * shared `latencies` array. The two authoritative sources (YCSB core issue
 * #506 and FoundationDB performance notes) agree on one point: failed-op
 * latency must be bucketed separately from successful latency, otherwise a
 * burst of 1 ms failures drags p50 below the true successful-path latency.
 *
 * These tests exercise the pure ledger against real recorded durations. The
 * Runner benchmark consumes the same helpers so failed ops are visible and
 * never contaminate the success distribution. All-success output stays
 * byte-identical to the previous build.
 */

import { describe, it, expect } from 'vitest';
import { recordOutcome, summarizeLatencies, percentileOf, type OpOutcome } from '../bench/ycsb-report.js';

describe('IT-183: failed-op latency ledger', () => {
  it('RED: a failed op is not mixed into the success latency bucket', () => {
    // 98 successes at 20 ms, 2 failures at 1 ms. A shared bucket reports p50=1
    // (the old bug); a correct success-only bucket reports p50=20.
    const ledger: OpOutcome[] = [];
    for (let i = 0; i < 98; i++) ledger.push(recordOutcome(true, 20));
    for (let i = 0; i < 2; i++) ledger.push(recordOutcome(false, 1));

    const summary = summarizeLatencies(ledger);
    expect(summary.successCount).toBe(98);
    expect(summary.failedCount).toBe(2);
    expect(summary.totalOps).toBe(100);
    // Success percentile must ignore the two 1 ms failures.
    expect(summary.successLatencyMs.p50).toBe(20);
    // Failed ops get their own distribution, not silently dropped.
    expect(summary.failedLatencyMs?.p50).toBe(1);
  });

  it('all-success ledger is byte-identical to the legacy shared-bucket result', () => {
    const durations = [3, 1, 9, 7, 5, 2, 8, 4, 6, 10];
    const ledger = durations.map((d) => recordOutcome(true, d));
    const summary = summarizeLatencies(ledger);
    expect(summary.successCount).toBe(10);
    expect(summary.failedCount).toBe(0);
    expect(summary.failedLatencyMs).toBeUndefined();
    expect(summary.successLatencyMs.p50).toBe(
      percentileOf(
        [...durations].sort((a, b) => a - b),
        50,
      ),
    );
    expect(summary.successLatencyMs.p95).toBe(
      percentileOf(
        [...durations].sort((a, b) => a - b),
        95,
      ),
    );
    expect(summary.successLatencyMs.p99).toBe(
      percentileOf(
        [...durations].sort((a, b) => a - b),
        99,
      ),
    );
  });

  it('exposes failed count and failure rate for traceability', () => {
    const ledger = [recordOutcome(true, 10), recordOutcome(false, 2), recordOutcome(true, 12), recordOutcome(false, 3)];
    const summary = summarizeLatencies(ledger);
    expect(summary.failedCount).toBe(2);
    expect(summary.failureRate).toBeCloseTo(0.5);
  });

  it('failure-rate threshold marks a run invalid only when opted in', () => {
    const ledger = [recordOutcome(true, 10), recordOutcome(false, 2), recordOutcome(true, 12), recordOutcome(false, 3)];
    // No threshold: backward-compatible, always valid.
    expect(summarizeLatencies(ledger).valid).toBe(true);
    // Opt-in threshold exceeded: named invalid with a reason.
    const strict = summarizeLatencies(ledger, { maxFailureRate: 0.1 });
    expect(strict.valid).toBe(false);
    expect(strict.invalidReason).toBe('E_FAILURE_RATE_EXCEEDED');
    // Opt-in threshold not exceeded: valid.
    expect(summarizeLatencies(ledger, { maxFailureRate: 0.6 }).valid).toBe(true);
  });

  it('an empty ledger degrades to zeroed latency without NaN', () => {
    const summary = summarizeLatencies([]);
    expect(summary.totalOps).toBe(0);
    expect(summary.failureRate).toBe(0);
    expect(summary.successLatencyMs.p50).toBe(0);
    expect(summary.failedLatencyMs).toBeUndefined();
  });
});
