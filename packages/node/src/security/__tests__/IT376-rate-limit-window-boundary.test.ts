import { describe, it, expect } from 'vitest';
import { InMemoryRateLimiter } from '../impl/InMemoryRateLimiter.js';
import { createMonotonicClock } from '../../core/index.js';

/**
 * The window has two comparisons that decide when work is allowed again: the
 * expiry test `elapsed >= windowMs` and the quota test `count >= maxRequests`.
 * Both sit on an equality boundary — a request arriving exactly when the window
 * closes must be the first of a fresh window, not a refusal against a window
 * that has already run its full length.
 */
describe('InMemoryRateLimiter window boundary', () => {
  it('RB.1 treats a window elapsed exactly at windowMs as expired', () => {
    let time = 1_000_000;
    const limiter = new InMemoryRateLimiter({
      clock: createMonotonicClock(() => time),
    });
    const config = { maxRequests: 1, windowMs: 1_000 };

    expect(limiter.check('k', config)).toEqual({
      allowed: true,
      remaining: 0,
      resetMs: 1_000,
    });
    expect(limiter.check('k', config)).toEqual({
      allowed: false,
      remaining: 0,
      resetMs: 1_000,
    });

    time += 1_000;
    expect(limiter.check('k', config)).toEqual({
      allowed: true,
      remaining: 0,
      resetMs: 1_000,
    });
  });

  it('RB.2 keeps a window open one millisecond before its end', () => {
    let time = 2_000_000;
    const limiter = new InMemoryRateLimiter({
      clock: createMonotonicClock(() => time),
    });
    const config = { maxRequests: 1, windowMs: 1_000 };

    expect(limiter.check('k', config).allowed).toBe(true);
    time += 999;
    expect(limiter.check('k', config)).toEqual({
      allowed: false,
      remaining: 0,
      resetMs: 1,
    });
  });

  it('RB.3 reset forgets an exhausted window immediately', () => {
    const limiter = new InMemoryRateLimiter({
      clock: createMonotonicClock(() => 3_000_000),
    });
    const config = { maxRequests: 1, windowMs: 60_000 };

    expect(limiter.check('tenant-a', config).allowed).toBe(true);
    expect(limiter.check('tenant-a', config).allowed).toBe(false);
    limiter.reset('tenant-a');
    expect(limiter.check('tenant-a', config).allowed).toBe(true);
    // Resetting one key leaves another window untouched.
    expect(limiter.check('tenant-b', config).allowed).toBe(true);
    expect(limiter.check('tenant-b', config).allowed).toBe(false);
    limiter.reset('tenant-a');
    expect(limiter.check('tenant-b', config).allowed).toBe(false);
  });
});
