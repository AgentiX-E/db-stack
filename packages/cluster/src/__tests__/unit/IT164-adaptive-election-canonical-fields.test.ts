/**
 * IT-164 RED: the canonical AdaptiveElectionConfig fields must be consumed.
 *
 * Written contract (src/interfaces/types.ts:204-218):
 *   AdaptiveElectionConfig { windowSize: number; multiplier: number; ... }
 *   rttMultiplier?: number  — "Compatibility alias for multiplier"
 *   rttSampleWindow?        — "RTT sample window size for moving average"
 *
 * The implementation only ever read the optional aliases `rttMultiplier` and
 * `rttSampleWindow`, so callers using the documented canonical fields saw them
 * silently ignored: `multiplier: 4` behaved as 2, `windowSize: 2` behaved as 10.
 * Both tests drive the public API with no mocks.
 */

import { describe, it, expect } from 'vitest';
import { AdaptiveElectionTimeout } from '../../consensus/opt/AdaptiveElectionTimeout';

describe('IT-164 canonical adaptive-election fields are honoured', () => {
  it('canonical multiplier drives the recommended tick', () => {
    const aet = new AdaptiveElectionTimeout({
      baseElectionTick: 10,
      tickIntervalMs: 10,
      multiplier: 4, // canonical field, no alias supplied
      minTick: 1,
      maxTick: 100,
      recalculationIntervalMs: 100,
    });

    aet.recordRtt(100); // avg 100ms → 100/10 = 10 ticks → *4 = 40
    aet.recalculate();

    // The alias was absent, so the old code used the hardcoded default of 2 → 20.
    expect(aet.getRecommendedTick()).toBe(40);
  });

  it('canonical windowSize bounds the RTT sample window', () => {
    const aet = new AdaptiveElectionTimeout({ windowSize: 2 });
    for (let i = 0; i < 10; i++) aet.recordRtt(100);

    // The old code read only rttSampleWindow (?? 10), keeping 10 samples.
    expect(aet.getSampleCount()).toBe(2);
  });
});
