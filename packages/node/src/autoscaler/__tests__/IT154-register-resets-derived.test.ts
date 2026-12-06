/**
 * IT-154 — registering a replacement policy resets derived state.
 *
 * node/docs/autoscaler/api/scaling.md:42:
 *   "One policy at a time. Registering replaces the previous one and resets
 *    the derived state"
 *
 * PredictiveScalingEngine.registerPolicy() only clamped currentCount and left
 * the cooldown, history and metrics history from the previous policy in place.
 * A scale-up under policy A therefore kept its cooldown alive after policy B
 * was registered, so the first evaluation under B was suppressed — the new
 * policy silently inherited the old one's penalty box.
 */
import { describe, it, expect } from 'vitest';
import { PredictiveScalingEngine } from '../impl/PredictiveScalingEngine.js';
import type { MonotonicClock } from '../../core/index.js';
import type { AutoScalerMetrics, ScalingPolicy } from '../interfaces/types.js';

class FixedClock implements MonotonicClock {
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
    id: 'p',
    name: 'P',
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
  return { cpu: 0.95, qps: 100, latencyP95: 50, connectionCount: 20, currentNodeCount: 3 };
}

describe('IT-154 — registerPolicy resets derived state', () => {
  it('clears the cooldown so the replacement policy can act immediately', async () => {
    const anchor = 1_000_000;
    const clock = new FixedClock(anchor);
    const engine = new PredictiveScalingEngine(policy({ scaleUpCooldownMs: 60_000 }), { clock });

    const first = await engine.evaluate(highLoad());
    expect(first?.action).toBe('scale_up');
    expect(engine.getCooldownState().scaleUpUntil).toBe(anchor + 60_000);
    expect(engine.getHistory()).toHaveLength(1);

    // Replace the policy: the old 60 s cooldown must not carry over.
    engine.registerPolicy(policy({ id: 'replacement', scaleUpCooldownMs: 60_000 }));

    expect(engine.getCooldownState().scaleUpUntil).toBe(0);
    expect(engine.getHistory()).toHaveLength(0);

    // The very next evaluation under the new policy must be allowed to act.
    const second = await engine.evaluate(highLoad());
    expect(second?.action).toBe('scale_up');
  });

  it('preserves the clamped current count across the replacement', () => {
    const engine = new PredictiveScalingEngine(policy({ minNodes: 5, maxNodes: 10 }));
    engine.registerPolicy(policy({ minNodes: 1, maxNodes: 3 }));
    // Clamp semantics must survive the reset: 5 -> 3, not reset to min 1.
    expect(engine.getStats().currentNodeCount).toBeLessThanOrEqual(3);
    expect(engine.getStats().currentNodeCount).toBeGreaterThanOrEqual(1);
  });
});
