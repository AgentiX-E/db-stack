import { describe, it, expect } from 'vitest';
import { InMemoryCircuitBreaker } from '../impl/InMemoryCircuitBreaker.js';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';

/**
 * A circuit breaker that opens on failure must recover when enough real time
 * has passed. Recovery is a *duration*: `now - lastFailureTime >= timeoutMs`.
 * `Date.now()` is not a duration source — an NTP correction or a VM migration
 * can step it backwards, making the subtraction negative and pinning the
 * breaker in `open` forever. Every caller then sees a fallback or an error even
 * though the underlying service has recovered. These cases inject a controlled
 * epoch source so the clamp is exercised without sleeping or touching the host
 * clock, and pin the watermark with a real observation at the peak before the
 * source steps back — a clamp can only hold a maximum it has observed.
 */
describe('InMemoryCircuitBreaker wall-clock rollback', () => {
  it('recovers to half-open after a backwards step does not erase elapsed time', () => {
    let t = 1_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const cb = new InMemoryCircuitBreaker('svc', {
      failureThreshold: 1,
      timeoutMs: 500,
      clock,
    });

    cb.onFailure(); // records lastFailureTime = clock.now() = 1_000_000, opens
    expect(cb.getState()).toBe('open');

    // Real time advances 600 ms past the 500 ms timeout, then the host clock
    // steps back to before the failure. Under Date.now() the subtraction is
    // 950_000 - 1_000_000 = -50_000, which is never >= 500: the circuit stays
    // open forever and never probes the recovered service again.
    t = 1_000_600;
    clock.now(); // a live component observes the peak, lifting the watermark
    t = 950_000;
    expect(cb.getState()).toBe('half-open');
  });

  it('keeps the last-failure stamp from moving backwards', () => {
    let t = 1_000_000;
    const clock: MonotonicClock = createMonotonicClock(() => t);
    const cb = new InMemoryCircuitBreaker('svc', {
      failureThreshold: 5,
      timeoutMs: 500,
      clock,
    });

    cb.onFailure(); // stamp 1_000_000
    t = 2_000_000;
    cb.onFailure(); // stamp 2_000_000 (peak)
    t = 1_500_000; // backwards step
    cb.onFailure(); // must not rewind the stamp

    // The stamp is pinned to the high-water mark, never the stepped-back value.
    expect((cb as unknown as { lastFailureTime: number }).lastFailureTime).toBe(2_000_000);
  });
});
