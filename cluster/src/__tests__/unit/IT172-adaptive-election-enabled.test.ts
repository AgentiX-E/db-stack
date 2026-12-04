/**
 * IT-172 — AdaptiveElectionConfig.enabled is documented with default false
 * but the algorithm runs unconditionally.
 *
 * Contract (interfaces/types.ts:204-228): `enabled: boolean`, DEFAULT
 * `enabled: false`. The implementation never read `enabled`: an operator who
 * explicitly set `enabled: false` still got periodic recalculation. Under the
 * agreed semantic the default is true (randomised/adaptive election is the Raft
 * availability baseline, matching etcd/Consul) and `enabled: false` is a real
 * opt-out, so the config is honest and backward compatible.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DEFAULT_ADAPTIVE_ELECTION_CONFIG } from '../../interfaces/types';
import { AdaptiveElectionTimeout } from '../../consensus/opt/AdaptiveElectionTimeout';

describe('IT-172: AdaptiveElectionConfig.enabled is honest and honored', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('documents enabled=true as the backward-compatible default', () => {
    expect(DEFAULT_ADAPTIVE_ELECTION_CONFIG.enabled).toBe(true);
  });

  it('opt-out (enabled=false) does not run periodic recalculation', () => {
    const aet = new AdaptiveElectionTimeout({
      enabled: false,
      baseElectionTick: 10,
      tickIntervalMs: 10,
      rttMultiplier: 2,
      minTick: 1,
      maxTick: 100,
    });
    aet.recordRtt(100); // would move the tick to 20 if recalculation ran
    aet.start();
    vi.advanceTimersByTime(1000);
    expect(aet.getRecommendedTick()).toBe(10); // unchanged
    expect(aet.getConfig().enabled).toBe(false);
    aet.stop();
  });

  it('enabled=true (default) still recalculates', () => {
    const aet = new AdaptiveElectionTimeout({
      baseElectionTick: 10,
      tickIntervalMs: 10,
      rttMultiplier: 2,
      minTick: 1,
      maxTick: 100,
    });
    expect(aet.getConfig().enabled).toBe(true);
    aet.recordRtt(100);
    aet.start();
    vi.advanceTimersByTime(1000);
    expect(aet.getRecommendedTick()).toBeGreaterThan(10);
    aet.stop();
  });
});
