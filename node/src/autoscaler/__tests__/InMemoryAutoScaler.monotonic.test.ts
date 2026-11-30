/**
 * InMemoryAutoScaler — monotonic timing regression tests.
 *
 * The scale-up/down cooldowns are durations: they decide whether the scaler
 * may act now, not what time it should display. `Date.now()` is not a
 * duration source — an NTP correction or a VM migration can step it backwards,
 * leaving `now < scaleUpUntil` (or `scaleDownUntil`) true forever and freezing
 * scaling. The cases below inject a controllable epoch source through the
 * clock seam so the clamped timing domain is exercised without sleeping or
 * touching the host clock. Returned action timestamps are display values and
 * are not the subject of these duration tests.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryAutoScaler } from '../impl/InMemoryAutoScaler.js';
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

function policy(overrides: Partial<ScalingPolicy> = {}): ScalingPolicy {
  return {
    id: 'monotonic',
    name: 'Monotonic',
    strategy: 'custom',
    minNodes: 1,
    maxNodes: 20,
    cpuTarget: 0.8,
    scaleUpCooldownMs: 0,
    scaleDownCooldownMs: 0,
    predictiveScaling: false,
    overProvisionFactor: 1.0,
    evaluationIntervalMs: 0,
    ...overrides,
  };
}

function highLoad(): AutoScalerMetrics {
  return { cpu: 0.95, qps: 100, latencyP95: 50, connectionCount: 20, currentNodeCount: 3 };
}

function lowLoad(): AutoScalerMetrics {
  return { cpu: 0.1, qps: 10, latencyP95: 50, connectionCount: 2, currentNodeCount: 5 };
}

describe('InMemoryAutoScaler — monotonic durations', () => {
  it('expires the scale-up cooldown on clamped time after the source steps backwards', async () => {
    const anchor = Date.now();
    const source = new SteppableClock(anchor);
    const scaler = new InMemoryAutoScaler({ clock: source });
    scaler.registerPolicy(policy({ scaleUpCooldownMs: 5_000 }));

    expect((await scaler.evaluate(highLoad()))?.action).toBe('scale_up');
    expect(scaler.getCooldownState().scaleUpUntil).toBe(anchor + 5_000);

    // While the source is behind its high-water mark the deadline still holds.
    source.stepTo(anchor - 600_000);
    expect(await scaler.evaluate(highLoad())).toBeNull();

    // Past the stamped deadline on the source, the next scale must be allowed
    // even though the host wall clock has barely moved.
    source.stepTo(anchor + 6_000);
    expect((await scaler.evaluate(highLoad()))?.action).toBe('scale_up');
  });

  it('expires the scale-down cooldown on clamped time after the source steps backwards', async () => {
    const anchor = Date.now();
    const source = new SteppableClock(anchor);
    const scaler = new InMemoryAutoScaler({ clock: source });
    scaler.registerPolicy(policy({ scaleDownCooldownMs: 5_000 }));

    expect((await scaler.evaluate(lowLoad()))?.action).toBe('scale_down');
    expect(scaler.getCooldownState().scaleDownUntil).toBe(anchor + 5_000);

    source.stepTo(anchor - 600_000);
    expect(await scaler.evaluate(lowLoad())).toBeNull();

    source.stepTo(anchor + 6_000);
    expect((await scaler.evaluate(lowLoad()))?.action).toBe('scale_down');
  });

  it('stamps forceScale cooldowns on the clamped domain, not the host clock', async () => {
    // The source starts well ahead of the host clock: raw Date.now() would
    // stamp a deadline far in the past relative to the injected source.
    const anchor = Date.now() + 1_000_000;
    const source = new SteppableClock(anchor);
    const scaler = new InMemoryAutoScaler({ clock: source });
    scaler.registerPolicy(policy({ scaleUpCooldownMs: 5_000 }));

    await scaler.forceScale('scale_up', 1, 'manual');
    expect(scaler.getCooldownState().scaleUpUntil).toBe(anchor + 5_000);

    source.stepTo(anchor + 6_000);
    expect((await scaler.evaluate(highLoad()))?.action).toBe('scale_up');
  });
});
