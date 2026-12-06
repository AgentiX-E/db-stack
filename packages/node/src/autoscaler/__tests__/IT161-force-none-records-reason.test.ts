/**
 * IT-161 — forceScale('none') records the action and carries the reason.
 *
 * Contract (docs/autoscaler/api/scaling.md:41): "forceScale(direction, amount,
 * reason) ... Records the action like any other, with the reason carried into it"
 * and (:43) "getHistory(): Every action with the metrics that produced it and the
 * cooldown state after it". The 'none' branch returned early with a hardcoded
 * reason and no history entry. The sibling InMemoryAutoScaler records 'none'.
 */

import { describe, it, expect } from 'vitest';
import { PredictiveScalingEngine } from '../impl/PredictiveScalingEngine';

describe('IT-161: forceScale none is recorded with its reason', () => {
  it('records a none action with the caller-supplied reason', async () => {
    const engine = new PredictiveScalingEngine();
    const action = await engine.forceScale('none', 5, 'operator hold');

    expect(action.reason).toBe('operator hold');
    expect(engine.getHistory()).toHaveLength(1);
    expect(engine.getHistory()[0]!.action.action).toBe('none');
    expect(engine.getHistory()[0]!.action.reason).toBe('operator hold');
  });

  it('a scale direction still records once (CONTROL)', async () => {
    const engine = new PredictiveScalingEngine();
    await engine.forceScale('scale_up', 2, 'load spike');
    expect(engine.getHistory()).toHaveLength(1);
  });
});
