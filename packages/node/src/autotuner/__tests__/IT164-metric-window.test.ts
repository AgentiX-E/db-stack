/**
 * IT-164 RED: metricWindowSize must bound the EMA window.
 *
 * Written contract (docs/autotuner/api/tuning.md:42,56 and README.md:58,72):
 *   getSmoothedMetrics() = "The EMA over the window, which is what an analysis sees"
 *   metricWindowSize    = "Samples the smoothed value is computed over" (default 10)
 *
 * The implementation pushed raw samples into `metricHistory` and trimmed that
 * array to `metricWindowSize`, but computed `this.smoothed` from an unbounded
 * EMA that never read the window. A window of 1 therefore still returned the
 * historical blend (0.7) after cpu:1 then cpu:0 instead of the lone latest
 * sample (0). This test observes the written contract, with no mocks.
 */

import { describe, it, expect } from 'vitest';
import { AutoTunerWorker } from '../impl/AutoTunerWorker.js';
import { InMemoryAutoTuner } from '../impl/InMemoryAutoTuner.js';
import type { AutoScalerMetrics } from '../interfaces/types.js';

function m(cpu: number): AutoScalerMetrics {
  return { cpu, latency: cpu * 100, qps: cpu * 1000 };
}

describe('IT-164 metricWindowSize bounds the EMA', () => {
  it('window of 1 returns only the latest sample, not an unbounded EMA', () => {
    const worker = new AutoTunerWorker(new InMemoryAutoTuner(), {
      metricWindowSize: 1,
      smoothingAlpha: 0.3,
    });

    worker.feedMetrics(m(1));
    worker.feedMetrics(m(0));

    // The window holds exactly one sample (cpu=0), so the smoothed value the
    // analysis sees must be 0. The unbounded EMA returned 0.7.
    expect(worker.getSmoothedMetrics().cpu).toBe(0);
  });

  it('a late spike cannot survive beyond a small window', () => {
    const worker = new AutoTunerWorker(new InMemoryAutoTuner(), {
      metricWindowSize: 2,
      smoothingAlpha: 0.5,
    });

    // Twenty high samples, then a single low sample. With a window of 2 the
    // old spike must be gone from what an analysis reads.
    for (let i = 0; i < 20; i++) worker.feedMetrics(m(1));
    worker.feedMetrics(m(0));
    worker.feedMetrics(m(0));

    expect(worker.getSmoothedMetrics().cpu).toBe(0);
  });
});
