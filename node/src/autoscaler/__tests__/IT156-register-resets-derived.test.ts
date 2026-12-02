/**
 * IT-156 — registering a replacement InMemoryAutoScaler policy resets derived state.
 *
 * node/docs/autoscaler/api/scaling.md:42:
 *   "One policy at a time. Registering replaces the previous one and resets
 *    the derived state"
 *
 * InMemoryAutoScaler.registerPolicy() clamped currentNodes through configure()
 * but left the cooldown, history and counters from the previous policy. After
 * a scale-up under policy A, registering policy B kept A's cooldown alive, so
 * B's first evaluation was silently suppressed. The sibling
 * PredictiveScalingEngine was fixed for the same contract in IT-154.
 */
import { describe, it, expect } from 'vitest';
import { InMemoryAutoScaler } from '../impl/InMemoryAutoScaler.js';
import type { MonotonicClock } from '../../core/index.js';
import type { AutoScalerMetrics, ScalingPolicy } from '../interfaces/types.js';

class FixedClock implements MonotonicClock {
  constructor(private value: number) {}
  now(): number {
    return this.value;
  }
}

function policy(overrides: Partial<ScalingPolicy> = {}): ScalingPolicy {
  return {
    id: 'p',
    name: 'P',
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

describe('IT-156 — registerPolicy resets derived state', () => {
  it('clears the cooldown so the replacement policy can act immediately', async () => {
    const anchor = 1_000_000;
    const scaler = new InMemoryAutoScaler({ clock: new FixedClock(anchor) });
    scaler.registerPolicy(policy({ scaleUpCooldownMs: 60_000 }));

    const first = await scaler.evaluate(highLoad());
    expect(first?.action).toBe('scale_up');
    expect(scaler.getCooldownState().scaleUpUntil).toBe(anchor + 60_000);
    expect(scaler.getHistory()).toHaveLength(1);

    scaler.registerPolicy(policy({ id: 'replacement', scaleUpCooldownMs: 60_000 }));

    expect(scaler.getCooldownState().scaleUpUntil).toBe(0);
    expect(scaler.getHistory()).toHaveLength(0);

    const second = await scaler.evaluate(highLoad());
    expect(second?.action).toBe('scale_up');
  });

  it('preserves the clamped current node count', () => {
    const scaler = new InMemoryAutoScaler();
    scaler.registerPolicy(policy({ minNodes: 5, maxNodes: 10 }));
    scaler.registerPolicy(policy({ minNodes: 1, maxNodes: 3 }));
    expect(scaler.getStats().currentNodeCount).toBeLessThanOrEqual(3);
    expect(scaler.getStats().currentNodeCount).toBeGreaterThanOrEqual(1);
  });
});
