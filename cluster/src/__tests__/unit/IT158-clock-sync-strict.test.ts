/**
 * IT-158 — synchronized() is strictly below the offset threshold.
 *
 * ClockCompensator.ts:15 (Algorithm): "synchronized() returns true when
 * maxAbsOffset < maxAllowedOffsetMs".
 *
 * The implementation used `<=`, so a peer whose offset was exactly at the
 * allowed bound was reported as synchronized and failover could proceed on a
 * clock that had reached, not stayed within, the safe limit.
 */

import { describe, it, expect } from 'vitest';
import { ClockCompensator } from '../../ha/ClockCompensator.js';

describe('IT-158: synchronized uses a strict bound', () => {
  it('reports out-of-sync when the offset equals maxAllowedOffsetMs', () => {
    const base = 1_700_000_000_000;
    const c = new ClockCompensator({ maxAllowedOffsetMs: 500 });
    // offset = remote - local + max(0, (local - remote)/2) = 500 + 0 = 500.
    c.estimateOffsetForPeer('dc-west', base + 500, base);

    expect(c.synchronized()).toBe(false);
  });

  it('still reports synchronized strictly inside the bound', () => {
    const base = 1_700_000_000_000;
    const c = new ClockCompensator({ maxAllowedOffsetMs: 500 });
    c.estimateOffsetForPeer('dc-west', base + 400, base);

    expect(c.synchronized()).toBe(true);
  });
});
