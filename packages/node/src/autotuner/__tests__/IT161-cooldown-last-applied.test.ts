/**
 * IT-161 — the cooldown is measured from the previous decision, not the first.
 *
 * Contract (docs/autotuner/api/tuning.md:54,62): "How long before the same
 * parameter may be re-tuned" and "The cooldown stops the tuner from re-deciding
 * before the previous decision has been measured." The worker used .find() (the
 * earliest applied record) instead of the latest, so a third analysis shortly
 * after a legitimate second apply was allowed through.
 */

import { describe, it, expect } from 'vitest';
import { AutoTunerWorker } from '../impl/AutoTunerWorker.js';
import type { IAutoTuner } from '../interfaces/index.js';
import type { TuningRecommendation } from '../interfaces/types.js';
import type { MonotonicClock } from '../../core/index.js';

class SteppableClock implements MonotonicClock {
  constructor(private value: number) {}
  now(): number {
    return this.value;
  }
  stepTo(value: number): void {
    this.value = value;
  }
}

class StubTuner implements IAutoTuner {
  async analyze(): Promise<TuningRecommendation[]> {
    return [
      {
        parameter: 'max_connections',
        currentValue: 100,
        recommendedValue: 120,
        confidence: 0.9,
        reason: 'cooldown test',
      },
    ];
  }
  async apply(): Promise<void> {}
  getHistory(): TuningRecommendation[] {
    return [];
  }
  configure(): void {}
}

describe('IT-161: cooldown uses the most recent application', () => {
  it('refuses a re-tune shortly after the second apply', async () => {
    const anchor = Date.parse('2026-03-01T00:00:00.000Z');
    const clock = new SteppableClock(anchor);
    const worker = new AutoTunerWorker(new StubTuner(), {
      clock,
      cooldownMs: 5000,
      minConfidence: 0,
      smoothingAlpha: 1,
    });
    worker.feedMetrics({ cpu: 0.9, latency: 100, qps: 1000 });

    // t0: first apply.
    expect((await worker.runAnalysis()).length).toBe(1);
    // t0+6000: legitimate re-apply (past cooldown).
    clock.stepTo(anchor + 6000);
    expect((await worker.runAnalysis()).length).toBe(1);
    // t0+6500: only 500ms after the previous decision — must be refused.
    clock.stepTo(anchor + 6500);
    expect((await worker.runAnalysis()).length).toBe(0);
  });
});
