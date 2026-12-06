/**
 * PredictiveScalingEngine — monotonic timing regression tests.
 *
 * The evaluation-interval guard and the scale-up/down cooldowns are durations:
 * they decide whether the engine may act now, not what time it should display.
 * `Date.now()` is not a duration source — an NTP correction or a VM migration
 * can step it backwards, leaving `elapsed` negative (so the interval guard
 * never clears) or `now < scaleUpUntil` true forever (so cooldowns never
 * expire). These cases inject a controllable epoch source so the engine's
 * clamped timing domain is exercised without sleeping or touching the host
 * clock. The returned action timestamps are display values and stay outside
 * this scope.
 */

import { describe, it, expect } from 'vitest';
import { PredictiveScalingEngine } from '../impl/PredictiveScalingEngine.js';
import type { MonotonicClock } from '../../core/index.js';
import type { AutoScalerMetrics, ScalingPolicy } from '../interfaces/types.js';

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

function policy(overrides: Partial<ScalingPolicy> = {}): Partial<ScalingPolicy> {
  return {
    id: 'monotonic',
    name: 'Monotonic',
    strategy: 'custom',
    minNodes: 1,
    maxNodes: 20,
    cpuTarget: 0.7,
    scaleUpCooldownMs: 0,
    scaleDownCooldownMs: 0,
    predictiveScaling: false,
    overProvisionFactor: 1.0,
    evaluationIntervalMs: 0,
    ...overrides,
  };
}

function highLoad(): AutoScalerMetrics {
  return {
    cpu: 0.95,
    qps: 100,
    latencyP95: 50,
    connectionCount: 20,
    currentNodeCount: 3,
  };
}

describe('PredictiveScalingEngine — monotonic durations', () => {
  it('expires the scale-up cooldown on clamped time after the source steps backwards', async () => {
    const anchor = Date.now();
    const source = new SteppableClock(anchor);
    const engine = new PredictiveScalingEngine(policy({ scaleUpCooldownMs: 5_000 }), { clock: source });

    const first = await engine.evaluate(highLoad());
    expect(first?.action).toBe('scale_up');
    expect(engine.getCooldownState().scaleUpUntil).toBe(anchor + 5_000);

    // A ten-minute NTP-style backward step must not advance the cooldown.
    source.stepTo(anchor - 600_000);
    expect(await engine.evaluate(highLoad())).toBeNull();

    // Moving past the stamped deadline on the source must now allow the next
    // scale, even though the wall clock has not moved.
    source.stepTo(anchor + 6_000);
    const second = await engine.evaluate(highLoad());
    expect(second?.action).toBe('scale_up');
  });

  it('clears the evaluation-interval guard after a backward step and forward recovery', async () => {
    const anchor = Date.now();
    const source = new SteppableClock(anchor);
    const engine = new PredictiveScalingEngine(policy({ evaluationIntervalMs: 10_000 }), { clock: source });

    expect((await engine.evaluate(highLoad()))?.action).toBe('scale_up');

    // While the source is behind its high-water mark the guard still holds.
    source.stepTo(anchor - 600_000);
    expect(await engine.evaluate(highLoad())).toBeNull();

    // Once the source regains and exceeds the watermark by more than one
    // interval, the guard must clear rather than staying true forever.
    source.stepTo(anchor + 11_000);
    expect((await engine.evaluate(highLoad()))?.action).toBe('scale_up');
  });
});
