import { describe, it, expect } from 'vitest';
import { InMemoryRateLimiter } from './InMemoryRateLimiter.js';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';

/**
 * A rate-limit window is a duration: `now - windowStart`. `Date.now()` is not a
 * duration source — an NTP correction or a VM migration can step it backwards.
 * When the host clock moves back, `now - windowStart` turns negative, so the
 * window never appears to expire and a key that exhausted its quota is refused
 * forever: a fail-closed denial of service. The advertised `resetMs` also
 * inflates, telling clients to retry long after the window actually rolled.
 *
 * These cases inject a controlled epoch source so the clamp is exercised
 * without sleeping or touching the host clock. The watermark is pinned with a
 * real check at the peak before the source steps back — a clamp can only hold
 * a maximum it has actually observed.
 */
describe('InMemoryRateLimiter wall-clock rollback', () => {
  const cfg = { maxRequests: 2, windowMs: 1_000 };

  it('RL.1 opens a fresh window after the elapsed time passes the configured window', () => {
    let t = 10_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const limiter = new InMemoryRateLimiter({ clock });

    expect(limiter.check('k', cfg).allowed).toBe(true); // count 1
    expect(limiter.check('k', cfg).allowed).toBe(true); // count 2
    expect(limiter.check('k', cfg).allowed).toBe(false); // quota exhausted

    t = 10_001_001; // real time passes the 1 s window
    expect(limiter.check('k', cfg).allowed).toBe(true); // window rolled
  });

  it('RL.2 does not resurrect an exhausted window after a backwards step', () => {
    let t = 20_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const limiter = new InMemoryRateLimiter({ clock });

    expect(limiter.check('k', cfg).allowed).toBe(true); // count 1 @ 20_000_000
    expect(limiter.check('k', cfg).allowed).toBe(true); // count 2 @ 20_000_000
    expect(limiter.check('k', cfg).allowed).toBe(false); // exhausted @ 20_000_000

    // The watermark is observed at a real peak past the window, then the host
    // clock steps back to before the window began. Under Date.now() the next
    // check computes 19_999_000 - 20_000_000 = -1_000, which is never >=
    // windowMs, so the window never rolls and the key is refused forever. The
    // clamp holds at 20_001_200 (1.2 s elapsed), so the window rolls on time.
    t = 20_001_200;
    limiter.check('other', cfg); // a real observation lifts the watermark
    t = 19_999_000;
    expect(limiter.check('k', cfg).allowed).toBe(true); // not permanently blocked
  });

  it('RL.3 advertises a resetMs derived from clamped elapsed, not a negative gap', () => {
    let t = 30_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const limiter = new InMemoryRateLimiter({ clock });

    limiter.check('k', cfg); // windowStart = 30_000_000
    limiter.check('k', cfg); // count 2

    // 200 ms into the window, observed, then the clock jumps back before the
    // window start. Under Date.now() elapsed = -99_900 and resetMs becomes
    // windowMs - (-99_900) = 1_099_900 — a wildly inflated retry hint. The
    // clamp keeps elapsed at 200 ms, so resetMs = 1_000 - 200 = 800.
    t = 30_000_200;
    limiter.check('other', cfg); // observe the peak
    t = 29_900_100;
    const r = limiter.check('k', cfg);
    expect(r.allowed).toBe(false);
    expect(r.resetMs).toBe(800);
  });

  it('RL.4 negative guard: a forward-only clock behaves like the wall clock', () => {
    let t = 40_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const limiter = new InMemoryRateLimiter({ clock });

    expect(limiter.check('k', cfg)).toEqual({ allowed: true, remaining: 1, resetMs: 1_000 });
    expect(limiter.check('k', cfg)).toEqual({ allowed: true, remaining: 0, resetMs: 1_000 });
    const blocked = limiter.check('k', cfg);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.resetMs).toBe(1_000);

    t += 400;
    const mid = limiter.check('k', cfg);
    expect(mid.allowed).toBe(false);
    expect(mid.resetMs).toBe(600);
  });
});
