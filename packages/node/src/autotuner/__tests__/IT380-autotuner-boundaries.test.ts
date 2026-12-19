/**
 * IT-380 — the autotuner's threshold edges, reason text and apply bookkeeping.
 *
 * The mutation gate found ten surviving mutants in `InMemoryAutoTuner`: three
 * `>` thresholds a `>=` would widen, two reason templates a blank string
 * satisfies, a `>=` confidence bar a `>` would narrow, and four branches of
 * `apply` whose effects no test read back. Each case below pins one of them,
 * so a change in any of those comparisons fails a named assertion.
 */
import { describe, it, expect } from 'vitest';
import { InMemoryAutoTuner } from '../impl/InMemoryAutoTuner.js';
import type { AutoScalerMetrics, TuningRecommendation } from '../interfaces/types.js';

function metrics(overrides: Partial<AutoScalerMetrics>): AutoScalerMetrics {
  return { cpu: 0, qps: 0, latency: 0, connectionCount: 0, ...overrides };
}

function parameterOf(recs: TuningRecommendation[], parameter: string): TuningRecommendation | undefined {
  return recs.find((r) => r.parameter === parameter);
}

describe('IT-380: InMemoryAutoTuner threshold edges', () => {
  it('treats CPU exactly at 0.7 as below the recommendation threshold', async () => {
    const tuner = new InMemoryAutoTuner();
    const recs = await tuner.analyze(metrics({ cpu: 0.7 }));
    expect(parameterOf(recs, 'max_connections')).toBeUndefined();
  });

  it('treats latency exactly at 100 ms as below the recommendation threshold', async () => {
    const tuner = new InMemoryAutoTuner();
    const recs = await tuner.analyze(metrics({ latency: 100 }));
    expect(parameterOf(recs, 'query_timeout_ms')).toBeUndefined();
  });

  it('treats QPS exactly at 5000 as below the recommendation threshold', async () => {
    const tuner = new InMemoryAutoTuner();
    const recs = await tuner.analyze(metrics({ qps: 5000 }));
    expect(parameterOf(recs, 'pool_size')).toBeUndefined();
  });

  it('names the measured latency in the reason text', async () => {
    const tuner = new InMemoryAutoTuner();
    const recs = await tuner.analyze(metrics({ latency: 120 }));
    const timeout = parameterOf(recs, 'query_timeout_ms');
    expect(timeout?.reason).toBe('Latency at 120ms exceeds threshold');
  });

  it('names the measured QPS in the reason text', async () => {
    const tuner = new InMemoryAutoTuner();
    const recs = await tuner.analyze(metrics({ qps: 6000 }));
    const pool = parameterOf(recs, 'pool_size');
    expect(pool?.reason).toBe('QPS at 6000 suggests pool increase');
  });
});

describe('IT-380: InMemoryAutoTuner apply bookkeeping', () => {
  it('applies a recommendation whose confidence exactly equals minConfidence', async () => {
    const tuner = new InMemoryAutoTuner();
    tuner.configure({ learningRate: 0.1, minConfidence: 0.7 });
    await tuner.apply({
      parameter: 'query_timeout_ms',
      currentValue: 5000,
      recommendedValue: 10000,
      confidence: 0.7,
      reason: 'at the confidence bar',
    });
    expect(tuner.getHistory()).toHaveLength(1);
    expect(tuner.getAppliedHistory()).toHaveLength(1);
  });

  it('records an externally applied recommendation without touching an unapplied one for another parameter', async () => {
    const tuner = new InMemoryAutoTuner();
    await tuner.analyze(metrics({ cpu: 0.9 }));
    const before = tuner.getHistory();
    expect(before).toHaveLength(1);
    expect(before[0]!.parameter).toBe('max_connections');
    expect(before[0]!.applied).toBe(false);

    const external: TuningRecommendation = {
      parameter: 'pool_size',
      currentValue: 10,
      recommendedValue: 14,
      confidence: 0.9,
      reason: 'operator requested a larger pool',
    };
    await tuner.apply(external);

    const after = tuner.getHistory();
    expect(after).toHaveLength(2);
    const cpu = after.find((r) => r.parameter === 'max_connections');
    expect(cpu?.applied).toBe(false);
    const pool = after.find((r) => r.parameter === 'pool_size');
    expect(pool).toEqual({ ...external, applied: true });
    expect(tuner.getAppliedHistory()).toEqual([{ ...external, applied: true }]);
  });
});
