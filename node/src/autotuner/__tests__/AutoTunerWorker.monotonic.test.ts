/**
 * AutoTunerWorker — monotonic timing regression tests.
 *
 * The re-tuning cooldown is a duration: it decides whether a recommendation
 * may be applied now, not what time it should display. `Date.now()` is not a
 * duration source — an NTP correction or a VM migration can step it backwards,
 * making `now - appliedAt` negative so the parameter is skipped forever. These
 * cases inject a controllable epoch source through the config seam so the
 * clamped timing domain is exercised without sleeping or touching the host
 * clock. The stored `appliedAt` is the domain's stamp, not a display value.
 */

import { describe, it, expect } from 'vitest';
import { AutoTunerWorker } from '../impl/AutoTunerWorker.js';
import type { IAutoTuner } from '../interfaces/index.js';
import type { TuningRecommendation } from '../interfaces/types.js';
import type { MonotonicClock } from '../../core/index.js';

/** A fake epoch source whose reading can be stepped in either direction. */
class SteppableClock implements MonotonicClock {
  constructor(private value: number) {}

  now(): number {
    return this.value;
  }

  stepTo(value: number): void {
    this.value = value;
  }
}

/** A tuner that always proposes one stable, high-confidence recommendation. */
class StubTuner implements IAutoTuner {
  async analyze(): Promise<TuningRecommendation[]> {
    return [
      {
        parameter: 'max_connections',
        currentValue: 100,
        recommendedValue: 120,
        confidence: 0.9,
        reason: 'monotonic test',
      },
    ];
  }

  async apply(): Promise<void> {
    // No external state: the worker's appliedHistory is what we assert on.
  }

  getHistory(): TuningRecommendation[] {
    return [];
  }

  configure(): void {
    // Not used by this stub.
  }
}

describe('AutoTunerWorker — monotonic durations', () => {
  it('re-applies a parameter after a backward step and forward recovery', async () => {
    const anchor = Date.now();
    const source = new SteppableClock(anchor);
    const worker = new AutoTunerWorker(new StubTuner(), {
      clock: source,
      cooldownMs: 5_000,
      minConfidence: 0,
      smoothingAlpha: 1,
    });
    worker.feedMetrics({ cpu: 0.9, latency: 100, qps: 1_000 });

    expect((await worker.runAnalysis()).length).toBe(1);
    expect(worker.getAppliedHistory()[0]!.appliedAt).toBeGreaterThanOrEqual(anchor);

    // While the source is behind its high-water mark the cooldown still holds.
    source.stepTo(anchor - 600_000);
    expect((await worker.runAnalysis()).length).toBe(0);

    // Once the source moves past the stamped cooldown, the same parameter must
    // be eligible again even though the host wall clock has not advanced.
    source.stepTo(anchor + 6_000);
    expect((await worker.runAnalysis()).length).toBe(1);
    expect(worker.getAppliedHistory().filter((h) => h.parameter === 'max_connections').length).toBe(2);
  });
});
