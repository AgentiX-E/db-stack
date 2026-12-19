/**
 * IT-382 — the threshold autoscaler's residual mutation decisions.
 *
 * The first targeted run of `InMemoryAutoScaler` left 52 survivors at 69.94 %:
 * unasserted reason and trigger fields, cooldown and threshold comparison
 * edges, node accounting in `configure` and `forceScale`, the counter
 * directions, and the evaluation-interval statistics including its 256-entry
 * window. These cases pin each of those decisions against an injected clock so
 * boundaries and averages are exact rather than tolerant.
 */
import { describe, it, expect } from 'vitest';
import { InMemoryAutoScaler } from '../impl/InMemoryAutoScaler.js';
import type { MonotonicClock } from '../../core/index.js';
import type { AutoScalerMetrics, ScalingPolicy } from '../interfaces/types.js';

class StepClock implements MonotonicClock {
  constructor(private value: number) {}

  now(): number {
    return this.value;
  }

  set(value: number): void {
    this.value = value;
  }
}

function metrics(overrides: Partial<AutoScalerMetrics> = {}): AutoScalerMetrics {
  return { cpu: 0.5, qps: 0, latencyP95: 0, connectionCount: 0, ...overrides };
}

function policy(overrides: Partial<ScalingPolicy> = {}): ScalingPolicy {
  return {
    id: 'it382',
    name: 'IT-382',
    strategy: 'custom',
    minNodes: 1,
    maxNodes: 10,
    cpuTarget: 0.8,
    scaleUpCooldownMs: 0,
    scaleDownCooldownMs: 0,
    predictiveScaling: false,
    overProvisionFactor: 1,
    evaluationIntervalMs: 0,
    ...overrides,
  };
}

describe('IT-382: configure clamping and monotonic timestamps', () => {
  it('clamps both current and peak nodes into the new range', async () => {
    const scaler = new InMemoryAutoScaler();
    scaler.configure(5, 10, 0.8, 0.2);

    expect(scaler.getStats().currentNodeCount).toBe(5);
    expect(scaler.getStats().peakNodeCount).toBe(5);

    await scaler.evaluate(metrics({ currentNodeCount: 8 }));
    scaler.configure(1, 3, 0.8, 0.2);

    expect(scaler.getStats().currentNodeCount).toBe(3);
    expect(scaler.getStats().peakNodeCount).toBe(5);
  });

  it('keeps the clamped domain when the injected clock steps backwards', async () => {
    const clock = new StepClock(1_000);
    const scaler = new InMemoryAutoScaler({ clock });

    const first = await scaler.forceScale('scale_up', 1, 'first');
    clock.set(500);
    const second = await scaler.forceScale('scale_down', 1, 'second');

    expect(first.timestamp).toBe(1_000);
    expect(second.timestamp).toBe(1_000);
    expect(scaler.getStats().lastActionAt).toBe(1_000);
  });
});

describe('IT-382: threshold edges, triggers and reasons', () => {
  it('triggers on CPU alone with the exact trigger and target', async () => {
    const scaler = new InMemoryAutoScaler();
    scaler.configure(1, 100, 0.8, 0.2);

    const action = await scaler.evaluate(metrics({ cpu: 0.9, qps: 0, currentNodeCount: 3 }));

    expect(action).not.toBeNull();
    expect(action!.action).toBe('scale_up');
    expect(action!.amount).toBe(17);
    expect(action!.triggeredBy).toEqual(['cpu']);
    expect(action!.targetCount).toBe(20);
    expect(action!.reason).toBe('CPU at 90% exceeding threshold 80%');
  });

  it('treats QPS exactly at 10000 as a QPS scale-up trigger', async () => {
    const scaler = new InMemoryAutoScaler();
    scaler.configure(1, 100, 0.8, 0);

    const action = await scaler.evaluate(metrics({ cpu: 0.5, qps: 10_000, currentNodeCount: 2 }));

    expect(action?.action).toBe('scale_up');
    expect(action?.triggeredBy).toEqual(['qps']);
  });

  it('reports QPS alone above the trigger and omits CPU below the threshold', async () => {
    const scaler = new InMemoryAutoScaler();
    scaler.configure(1, 100, 0.8, 0);

    const action = await scaler.evaluate(metrics({ cpu: 0.5, qps: 12_000, currentNodeCount: 2 }));

    expect(action?.action).toBe('scale_up');
    expect(action?.triggeredBy).toEqual(['qps']);
  });

  it('does not list CPU at exactly the scale-up threshold', async () => {
    const scaler = new InMemoryAutoScaler();
    scaler.configure(1, 100, 0.8, 0);

    const action = await scaler.evaluate(metrics({ cpu: 0.8, qps: 12_000, currentNodeCount: 2 }));

    expect(action?.action).toBe('scale_up');
    expect(action?.triggeredBy).toEqual(['qps']);
  });

  it('reports the scale-down reason percentage, trigger and target', async () => {
    const scaler = new InMemoryAutoScaler();
    scaler.configure(1, 100, 0.8, 0.2);
    await scaler.evaluate(metrics({ cpu: 0.5, qps: 0, currentNodeCount: 5 }));

    const action = await scaler.evaluate(metrics({ cpu: 0.1, qps: 0, currentNodeCount: 5 }));

    expect(action?.action).toBe('scale_down');
    expect(action?.amount).toBe(1);
    expect(action?.triggeredBy).toEqual(['cpu']);
    expect(action?.targetCount).toBe(4);
    expect(action?.reason).toBe('CPU at 10% below threshold 20%');
  });

  it('allows a scale-down at the exact end of the cooldown window', async () => {
    const clock = new StepClock(0);
    const scaler = new InMemoryAutoScaler({ clock });
    scaler.registerPolicy(policy({ cpuTarget: 0.8, scaleDownCooldownMs: 1_000 }));

    const first = await scaler.evaluate(metrics({ cpu: 0.1, currentNodeCount: 2 }));
    expect(first?.action).toBe('scale_down');
    expect(scaler.getCooldownState().scaleDownUntil).toBe(1_000);

    clock.set(1_000);
    const second = await scaler.evaluate(metrics({ cpu: 0.1, currentNodeCount: 2 }));

    expect(second?.action).toBe('scale_down');
    expect(scaler.getStats().totalScaleDowns).toBe(2);
  });
});

describe('IT-382: forced scaling bookkeeping', () => {
  it('records a forceScale none with its trigger and policy label', async () => {
    const scaler = new InMemoryAutoScaler();
    const action = await scaler.forceScale('none', 5, 'hold');

    expect(action.triggeredBy).toEqual(['manual']);
    expect(action.policy).toBe('override');
    expect(scaler.getHistory()).toHaveLength(1);
    expect(scaler.getHistory()[0]!.action).toEqual(action);
  });

  it('records forceScale directions with exact fields, counters and cooldowns', async () => {
    const clock = new StepClock(5);
    const scaler = new InMemoryAutoScaler({ clock });
    scaler.registerPolicy(policy({ scaleUpCooldownMs: 100, scaleDownCooldownMs: 200 }));

    const up = await scaler.forceScale('scale_up', 1, 'grow');
    expect(up.triggeredBy).toEqual(['manual']);
    expect(up.policy).toBe('override');
    expect(scaler.getStats().totalScaleUps).toBe(1);
    expect(scaler.getStats().totalScaleDowns).toBe(0);
    expect(scaler.getCooldownState().scaleUpUntil).toBe(105);
    expect(scaler.getCooldownState().scaleDownUntil).toBe(0);

    const down = await scaler.forceScale('scale_down', 1, 'shrink');
    expect(down.triggeredBy).toEqual(['manual']);
    expect(down.policy).toBe('override');
    expect(scaler.getStats().totalScaleUps).toBe(1);
    expect(scaler.getStats().totalScaleDowns).toBe(1);
    expect(scaler.getCooldownState().scaleUpUntil).toBe(105);
    expect(scaler.getCooldownState().scaleDownUntil).toBe(205);
  });
});

describe('IT-382: policy registration resets intervals', () => {
  it('uses the registered cpuTarget and clears the interval history', async () => {
    const clock = new StepClock(100);
    const scaler = new InMemoryAutoScaler({ clock });

    await scaler.evaluate(metrics());
    clock.set(300);
    await scaler.evaluate(metrics());
    expect(scaler.getStats().averageEvaluationIntervalMs).toBe(200);

    scaler.registerPolicy(policy({ cpuTarget: 0.5, maxNodes: 100, minNodes: 1 }));
    expect(scaler.getStats().averageEvaluationIntervalMs).toBe(0);

    const action = await scaler.evaluate(metrics({ cpu: 0.6, qps: 0, currentNodeCount: 1 }));
    expect(action?.action).toBe('scale_up');
  });
});

describe('IT-382: evaluation interval statistics', () => {
  it('reports zero before any evaluation interval exists', () => {
    expect(new InMemoryAutoScaler().getStats().averageEvaluationIntervalMs).toBe(0);
  });

  it('averages the exact gaps between consecutive evaluations', async () => {
    const clock = new StepClock(100);
    const scaler = new InMemoryAutoScaler({ clock });

    await scaler.evaluate(metrics());
    clock.set(200);
    await scaler.evaluate(metrics());
    clock.set(400);
    await scaler.evaluate(metrics());

    const stats = scaler.getStats();
    expect(stats.averageEvaluationIntervalMs).toBe(150);
    expect(scaler.getCooldownState().lastEvaluationAt).toBe(400);
  });

  it('keeps only the most recent 256 intervals', async () => {
    const clock = new StepClock(0);
    const scaler = new InMemoryAutoScaler({ clock });

    for (let k = 1; k <= 300; k++) {
      clock.set(k * k);
      await scaler.evaluate(metrics());
    }

    expect(scaler.getStats().averageEvaluationIntervalMs).toBe(344);
  });

  it('clears evaluation intervals on reset', async () => {
    const clock = new StepClock(10);
    const scaler = new InMemoryAutoScaler({ clock });

    await scaler.evaluate(metrics());
    clock.set(30);
    await scaler.evaluate(metrics());
    expect(scaler.getStats().averageEvaluationIntervalMs).toBe(20);

    scaler.reset();
    expect(scaler.getStats().averageEvaluationIntervalMs).toBe(0);
  });
});
