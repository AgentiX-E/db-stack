import { describe, it, expect } from 'vitest';
import { InMemoryAlertRuleManager } from '../impl/InMemoryAlertRuleManager.js';
import type { AlertRule } from '../interfaces/index.js';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';

/**
 * An alert silence window is a duration: `silencedUntil = now + durationMs`
 * and `now < silencedUntil` decides whether the alert is suppressed. `Date.now()`
 * is not a duration source — a backwards step shrinks `now`, so a window that
 * genuinely elapsed in real time looks still-open and a real fault is suppressed
 * forever. These cases inject a controlled epoch source and pin the watermark
 * with a real observation at the peak before the source steps back.
 */
describe('InMemoryAlertRuleManager wall-clock rollback', () => {
  const rule: AlertRule = {
    id: 'cpu',
    name: 'cpu-high',
    metric: 'cpu',
    condition: 'gt',
    threshold: 80,
    durationMs: 60_000,
    severity: 'warning',
    enabled: true,
  };

  it('fires an alert whose silence window elapsed across a backwards step', async () => {
    let t = 1_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const mgr = new InMemoryAlertRuleManager(clock);
    await mgr.createRule(rule);

    await mgr.silenceRule('cpu', 1_000); // silenced until 1_001_000
    expect(mgr.evaluateSnapshot({ cpu: 95 })).toHaveLength(0);

    // Real time advances 1.5 s past the 1 s window, then the host clock steps
    // back to before the window was opened. Under Date.now() the check becomes
    // 950_000 < 1_001_000, so the alert is silenced forever despite the fault.
    t = 1_001_500;
    mgr.evaluateSnapshot({ cpu: 95 }); // observe the peak, lifting the watermark
    t = 950_000;
    expect(mgr.evaluateSnapshot({ cpu: 95 })).toHaveLength(1);
  });

  it('keeps a freshly opened silence window active across a backwards step', async () => {
    let t = 1_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const mgr = new InMemoryAlertRuleManager(clock);
    await mgr.createRule(rule);

    // Silence opens at 1_000_000 and should last until 1_000_500. A backwards
    // step immediately after must not shorten it and fire a false alert.
    await mgr.silenceRule('cpu', 500);
    t = 999_000;
    expect(mgr.evaluateSnapshot({ cpu: 95 })).toHaveLength(0);
  });
});
