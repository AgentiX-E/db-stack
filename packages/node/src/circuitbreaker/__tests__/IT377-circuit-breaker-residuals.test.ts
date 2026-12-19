/**
 * InMemoryCircuitBreaker — residual decisions the mutation run left open.
 *
 * Four questions the existing suites never asked: whether two concurrent calls
 * are allowed while the circuit is closed, whether a successful `call()` eases
 * the failure count the same way a direct `onSuccess()` does, whether a failing
 * `call()` is what opens the circuit, and whether the counters an operator can
 * read through `getStats()` move with the decisions they describe.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryCircuitBreaker } from '../impl/InMemoryCircuitBreaker.js';

function testClock(start = 1_000): { clock: { now: () => number }; advance: (ms: number) => void } {
  let current = start;
  return {
    clock: { now: () => current },
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('InMemoryCircuitBreaker — state, counters and the probe slot', () => {
  it('lets a second concurrent call through while the circuit is closed', async () => {
    const cb = new InMemoryCircuitBreaker('closed-concurrent', { failureThreshold: 3, timeoutMs: 60_000 });
    const first = deferred<string>();
    const inFlight = cb.call(() => first.promise);

    // With the half-open guard applied to every state the second call would be
    // refused as "a half-open probe is in flight" even though nothing is open.
    await expect(cb.call(() => Promise.resolve('second'))).resolves.toBe('second');
    expect(cb.getStats().halfOpenProbeInFlight).toBe(false);

    first.resolve('first');
    await expect(inFlight).resolves.toBe('first');
  });

  it('does not score a closed-state call success as a half-open recovery', async () => {
    const cb = new InMemoryCircuitBreaker('closed-success', { failureThreshold: 3, timeoutMs: 60_000 });
    await expect(cb.call(() => Promise.reject(new Error('one')))).rejects.toThrow('one');
    await expect(cb.call(() => Promise.reject(new Error('two')))).rejects.toThrow('two');
    expect(cb.getStats().failureCount).toBe(2);

    await expect(cb.call(() => Promise.resolve('ok'))).resolves.toBe('ok');
    // Closed-state failures are counted; a success in closed stays code 0 and
    // does not consume the half-open recovery streak.
    expect(cb.getStats().failureCount).toBe(2);
    expect(cb.getStats().successCount).toBe(0);

    // The third failure therefore opens the circuit.
    await expect(cb.call(() => Promise.reject(new Error('three')))).rejects.toThrow('three');
    expect(cb.getStats().failureCount).toBe(3);
    expect(cb.getState()).toBe('open');
  });

  it('opens the circuit when call() itself fails up to the threshold', async () => {
    const cb = new InMemoryCircuitBreaker('opens-from-call', { failureThreshold: 2, timeoutMs: 60_000 });
    await expect(cb.call(() => Promise.reject(new Error('first')))).rejects.toThrow('first');
    expect(cb.getState()).toBe('closed');
    await expect(cb.call(() => Promise.reject(new Error('second')))).rejects.toThrow('second');
    expect(cb.getState()).toBe('open');
  });

  it('reports the state, counters and probe slot through getStats()', async () => {
    const { clock, advance } = testClock(5_000);
    const cb = new InMemoryCircuitBreaker('stats', {
      failureThreshold: 1,
      successThreshold: 1,
      timeoutMs: 100,
      clock,
    });
    expect(cb.getStats()).toEqual({
      state: 'closed',
      failureCount: 0,
      successCount: 0,
      callCount: 0,
      halfOpenProbeInFlight: false,
      lastFailureTime: 0,
    });

    await cb.call(() => Promise.resolve('counted'));
    expect(cb.getStats().callCount).toBe(1);

    await expect(cb.call(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
    const opened = cb.getStats();
    expect(opened.state).toBe('open');
    expect(opened.failureCount).toBe(1);
    expect(opened.lastFailureTime).toBe(5_000);
    expect(opened.callCount).toBe(2);

    advance(100);
    const probe = deferred<string>();
    const inFlight = cb.call(() => probe.promise);
    expect(cb.getStats().state).toBe('half-open');
    expect(cb.getStats().halfOpenProbeInFlight).toBe(true);
    probe.resolve('recovered');
    await expect(inFlight).resolves.toBe('recovered');
    expect(cb.getStats()).toMatchObject({
      state: 'closed',
      failureCount: 0,
      halfOpenProbeInFlight: false,
      callCount: 3,
    });

    cb.reset();
    expect(cb.getStats()).toEqual({
      state: 'closed',
      failureCount: 0,
      successCount: 0,
      callCount: 0,
      halfOpenProbeInFlight: false,
      lastFailureTime: 0,
    });
  });

  it('keeps the failure count when onSuccess() is called while the circuit is open', () => {
    const cb = new InMemoryCircuitBreaker('open-on-success', { failureThreshold: 2, timeoutMs: 60_000 });
    cb.onFailure();
    cb.onFailure();
    expect(cb.getState()).toBe('open');

    cb.onSuccess();
    // Open is not closed: a stray success must not ease the count that keeps it open.
    expect(cb.getStats().failureCount).toBe(2);
    expect(cb.getState()).toBe('open');
  });

  it('clears an in-flight half-open probe on reset() so the next probe is not refused', async () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('reset-slot', {
      failureThreshold: 1,
      successThreshold: 1,
      timeoutMs: 10,
      clock,
    });
    cb.onFailure();
    advance(10);
    const stuck = deferred<string>();
    const probe = cb.call(() => stuck.promise);
    expect(cb.getStats().halfOpenProbeInFlight).toBe(true);

    cb.reset();
    expect(cb.getStats().halfOpenProbeInFlight).toBe(false);

    // After reset the breaker opens again; its next half-open probe must be
    // allowed rather than refused because a pre-reset probe was still pending.
    cb.onFailure();
    advance(10);
    await expect(cb.call(() => Promise.resolve('fresh'))).resolves.toBe('fresh');
    expect(cb.getState()).toBe('closed');

    stuck.resolve('stale');
    await probe;
  });

  it('a call started while closed cannot release a half-open probe that started later', async () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('stale-release', {
      failureThreshold: 1,
      successThreshold: 1,
      timeoutMs: 10,
      clock,
    });

    // A slow call starts while the circuit is closed.
    const slowClosed = deferred<string>();
    const closedCall = cb.call(() => slowClosed.promise);

    // While it is still in flight the circuit opens and its timeout elapses.
    cb.onFailure();
    advance(10);
    expect(cb.getState()).toBe('half-open');

    // The half-open probe owns the single slot.
    const slowProbe = deferred<string>();
    const probeCall = cb.call(() => slowProbe.promise);
    expect(cb.getStats().halfOpenProbeInFlight).toBe(true);

    // The older closed-state call now settles. It must not clear the slot that
    // belongs to the probe started after it.
    slowClosed.resolve('old');
    await expect(closedCall).resolves.toBe('old');
    expect(cb.getStats().halfOpenProbeInFlight).toBe(true);
    await expect(cb.call(() => Promise.resolve('intruder'))).rejects.toThrow('has a half-open probe in flight');

    slowProbe.resolve('recovered');
    await expect(probeCall).resolves.toBe('recovered');
    expect(cb.getState()).toBe('closed');
  });
});
