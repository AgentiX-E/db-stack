/**
 * IT-150 — AdaptiveElectionTimeout.recalculate is a documented public API.
 *
 * cluster/docs/api-reference.md lists `recalculate(): void` on the public
 * AdaptiveElectionTimeout class, and the class is re-exported from the package
 * root. The implementation declared it `private`, so an operator following the
 * reference cannot call it without a TypeScript error. This case calls it
 * directly — it must compile and it must recompute the tick on demand.
 */

import { describe, it, expect, vi } from 'vitest';
import { AdaptiveElectionTimeout } from '../../consensus/opt/AdaptiveElectionTimeout';

describe('IT-150 — recalculate is public', () => {
  it('recomputes the tick when called directly with a ready RTT sample', () => {
    const onChange = vi.fn();
    const aet = new AdaptiveElectionTimeout(
      {
        baseElectionTick: 10,
        tickIntervalMs: 10,
        rttMultiplier: 2,
        minTick: 1,
        maxTick: 100,
      },
      onChange,
    );

    // avgRTT = 50 → 50/10*2 = 10 ticks. No start()/timer: the caller drives it.
    aet.recordRtt(50);
    aet.recalculate();

    expect(aet.getRecommendedTick()).toBe(10);
    expect(onChange).not.toHaveBeenCalled(); // unchanged tick → no callback
  });

  it('fires onChange when a direct recalculate changes the tick', () => {
    const onChange = vi.fn();
    const aet = new AdaptiveElectionTimeout(
      {
        baseElectionTick: 1,
        tickIntervalMs: 10,
        rttMultiplier: 2,
        minTick: 1,
        maxTick: 100,
      },
      onChange,
    );

    // avgRTT = 200 → 200/10*2 = 40 ticks, from a base of 1.
    aet.recordRtt(200);
    aet.recalculate();

    expect(aet.getRecommendedTick()).toBe(40);
    expect(onChange).toHaveBeenCalledWith(40, 1);
  });
});
