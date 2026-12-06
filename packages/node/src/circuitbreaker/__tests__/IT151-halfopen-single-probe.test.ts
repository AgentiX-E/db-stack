/**
 * IT-151 — half-open admits exactly one trial at a time.
 *
 * node/docs/circuitbreaker/api/circuit-breaker.md: "Half-open admits one trial
 * at a time; a second concurrent call is refused rather than queued, because
 * the point of the state is to test the dependency with the smallest possible
 * load." The old call() read half-open and executed `fn` for every concurrent
 * caller, so a burst of calls on recovery hammered the recovering dependency.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryCircuitBreaker } from '../impl/InMemoryCircuitBreaker';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function halfOpenBreaker(): InMemoryCircuitBreaker {
  const cb = new InMemoryCircuitBreaker('it151', {
    failureThreshold: 1,
    successThreshold: 2,
    timeoutMs: 1,
  });
  cb.onFailure(); // open
  return cb;
}

describe('IT-151 — half-open single probe', () => {
  it('refuses a second concurrent call while the first probe is in flight', async () => {
    const cb = halfOpenBreaker();
    await new Promise((r) => setTimeout(r, 5)); // open -> half-open
    expect(cb.getState()).toBe('half-open');

    let executions = 0;
    const gate = deferred<string>();
    const fn = () => {
      executions++;
      return gate.promise;
    };

    const first = cb.call(fn);
    // The second call arrives while the first probe has not resolved. It must be
    // refused immediately, never queued behind the probe.
    await expect(cb.call(fn)).rejects.toThrow(/half-open probe|OPEN|in flight/i);
    expect(executions).toBe(1);

    gate.resolve('ok');
    await expect(first).resolves.toBe('ok');
  });

  it('CONTROL: a new probe is allowed again after the first completes', async () => {
    const cb = halfOpenBreaker();
    await new Promise((r) => setTimeout(r, 5));

    await expect(cb.call(async () => 'one')).resolves.toBe('one');
    // Still half-open (successThreshold 2): a sequential second probe is fine.
    expect(cb.getState()).toBe('half-open');
    await expect(cb.call(async () => 'two')).resolves.toBe('two');
    expect(cb.getState()).toBe('closed');
  });

  it('CONTROL: a refused concurrent probe can use the fallback', async () => {
    const cb = halfOpenBreaker();
    await new Promise((r) => setTimeout(r, 5));

    const gate = deferred<string>();
    const first = cb.call(() => gate.promise);
    const fallback = await cb.call(
      () => Promise.resolve('should-not-run'),
      () => Promise.resolve('fallback'),
    );
    expect(fallback).toBe('fallback');

    gate.resolve('ok');
    await first;
  });
});
