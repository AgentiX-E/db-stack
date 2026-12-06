/**
 * IT-163 — TuningConfig.learningRate is documented but never consumed.
 *
 * Contract (docs/autotuner/api/tuning.md:28,70): "The learning rate scales how
 * far a recommendation moves a parameter" and "`learningRate` scales the move".
 * InMemoryAutoTuner stored learningRate in configure() but analyze() hard-coded
 * every recommendedValue, so two different learning rates produced identical
 * recommendations for the same metrics.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryAutoTuner } from '../impl/InMemoryAutoTuner.js';
import type { AutoScalerMetrics } from '../interfaces/types.js';

const metrics: AutoScalerMetrics = {
  cpu: 0.9,
  qps: 1000,
  latencyP95: 200,
  latency: 200,
  connectionCount: 50,
} as AutoScalerMetrics;

async function recommendationFor(learningRate: number): Promise<number | undefined> {
  const tuner = new InMemoryAutoTuner();
  tuner.configure({ learningRate, minConfidence: 0.5 });
  const recs = await tuner.analyze(metrics);
  return recs.find((r) => r.parameter === 'max_connections')?.recommendedValue;
}

describe('IT-163: learningRate scales the recommendation move', () => {
  it('a higher learning rate moves a parameter further', async () => {
    const low = await recommendationFor(0.05);
    const high = await recommendationFor(0.2);

    // Both differ from the default 0.1 baseline, and the higher rate moves more.
    expect(low).toBeDefined();
    expect(high).toBeDefined();
    expect(high!).toBeGreaterThan(low!);
  });

  it('the default 0.1 baseline keeps the documented example (CONTROL)', async () => {
    const tuner = new InMemoryAutoTuner();
    const recs = await tuner.analyze(metrics);
    const cpu = recs.find((r) => r.parameter === 'max_connections');
    expect(cpu?.currentValue).toBe(100);
    expect(cpu?.recommendedValue).toBe(150);
  });
});
