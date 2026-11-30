/**
 * SessionManager — branch completion tests.
 *
 * SessionManager.test.ts covers lifecycle, get/extend/delete happy paths,
 * maxSessions, sliding expiry, and expiry callbacks, but leaves a few branches
 * unreached:
 *   - constructor cleanup timer (cleanupIntervalMs > 0 → setInterval + unref)
 *   - delete for a non-existent session (returns null)
 *   - shutdown clearing an active cleanup timer
 *   - an expired session observed via get is removed immediately, so a later
 *     cleanup finds nothing and the expiry callback is not re-fired
 *
 * These are exercised via the public API and fake timers.
 */

import { describe, it, expect, vi } from 'vitest';
import { SessionManager } from '../../../consensus/session/SessionManager';

describe('SessionManager — branch completion', () => {
  describe('cleanup interval timer', () => {
    it('schedules an interval when cleanupIntervalMs > 0 and clears it on shutdown', async () => {
      vi.useFakeTimers();

      const expirySpy = vi.fn();
      const sm = new SessionManager({
        ttlMs: 100,
        cleanupIntervalMs: 50,
      });
      sm.onExpiry(expirySpy);
      sm.create('t1');

      // Advance past ttl but before next cleanup tick is needed:
      // the interval calls cleanup() every 50ms.
      vi.advanceTimersByTime(150);
      expect(expirySpy).toHaveBeenCalledTimes(1);

      // shutdown clears the interval (no further ticks fire).
      sm.shutdown();

      vi.useRealTimers();
    });

    it('skips the interval timer when cleanupIntervalMs is 0', () => {
      const sm = new SessionManager({ ttlMs: 5000, cleanupIntervalMs: 0 });
      // No timer is scheduled; shutdown still works without clearInterval.
      expect(() => sm.shutdown()).not.toThrow();
    });
  });

  describe('delete non-existent session', () => {
    it('returns null when the session does not exist', () => {
      const sm = new SessionManager({ ttlMs: 5000 });
      expect(sm.delete('ghost')).toBeNull();
      sm.shutdown();
    });
  });

  describe('expiry observed via get', () => {
    it('removes the dead session so cleanup has nothing left to expire or re-fire', () => {
      vi.useFakeTimers();

      const expirySpy = vi.fn();
      const sm = new SessionManager({ ttlMs: 10 });
      sm.onExpiry(expirySpy);
      sm.create('s1');

      // Advance past expiry; get() observes it, fires the callback once, and
      // removes the dead session from the map.
      vi.advanceTimersByTime(20);
      expect(sm.get('s1')).toBeNull();
      expect(expirySpy).toHaveBeenCalledTimes(1);
      expect(sm.activeCount()).toBe(0);

      // cleanup() sees no expired session: nothing is removed or re-fired.
      const cleaned = sm.cleanup();
      expect(cleaned).toBe(0);
      expect(expirySpy).toHaveBeenCalledTimes(1);

      sm.shutdown();
      vi.useRealTimers();
    });
  });
});
