import { describe, it, expect } from 'vitest';
import { InMemoryCircuitBreaker } from '../impl/InMemoryCircuitBreaker.js';

/**
 * A clock the case advances by hand.
 *
 * `timeoutMs: 1` against the wall clock made four cases depend on how fast the
 * machine was: on a fast host the timeout had not elapsed when the assertion
 * ran, on a slower one it had, and the first CI run of the iteration that added
 * this comment failed exactly there. Time is an input the breaker accepts, so
 * the case owns it instead of racing it.
 */
function testClock(start = 1_000): { clock: { now: () => number }; advance: (ms: number) => void } {
  let current = start;
  return {
    clock: { now: () => current },
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe('InMemoryCircuitBreaker', () => {
  it('starts in closed state', () => {
    const cb = new InMemoryCircuitBreaker('test');
    expect(cb.getState()).toBe('closed');
  });

  it('opens after failure threshold reached', () => {
    const cb = new InMemoryCircuitBreaker('test', {
      failureThreshold: 3,
      timeoutMs: 60000,
    });
    cb.onFailure();
    expect(cb.getState()).toBe('closed');
    cb.onFailure();
    expect(cb.getState()).toBe('closed');
    cb.onFailure();
    expect(cb.getState()).toBe('open');
  });

  it('throws when calling while open without fallback', async () => {
    const cb = new InMemoryCircuitBreaker('test', {
      failureThreshold: 1,
      timeoutMs: 60000,
    });
    cb.onFailure();
    await expect(cb.call(() => Promise.resolve('ok'))).rejects.toThrow('OPEN');
  });

  it('returns fallback when circuit is open', async () => {
    const cb = new InMemoryCircuitBreaker('test', {
      failureThreshold: 1,
      timeoutMs: 60000,
    });
    cb.onFailure();
    const result = await cb.call(
      () => Promise.resolve('real'),
      () => Promise.resolve('fallback'),
    );
    expect(result).toBe('fallback');
  });

  it('transitions from open to half-open after timeout', () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('test', {
      failureThreshold: 1,
      timeoutMs: 1,
      clock,
    });
    cb.onFailure();
    expect(cb.getState()).toBe('open');
    advance(1);
    expect(cb.getState()).toBe('half-open');
  });

  it('closes from half-open on success', () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('test', {
      failureThreshold: 1,
      successThreshold: 1,
      timeoutMs: 1,
      clock,
    });
    cb.onFailure();
    advance(1);
    expect(cb.getState()).toBe('half-open');
    cb.onSuccess();
    expect(cb.getState()).toBe('closed');
  });

  it('call() transitions half-open to closed on successful execution', async () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('test', {
      failureThreshold: 1,
      successThreshold: 1,
      timeoutMs: 1,
      clock,
    });
    cb.onFailure(); // open the circuit
    advance(1); // let timeoutMs elapse
    expect(cb.getState()).toBe('half-open');

    // A successful call while half-open must hit the `currentState === 'half-open'`
    // branch and close the circuit.
    const result = await cb.call(async () => 'ok');
    expect(result).toBe('ok');
    expect(cb.getState()).toBe('closed');
  });

  it('reset restores closed state and clears failures', () => {
    const cb = new InMemoryCircuitBreaker('test', {
      failureThreshold: 1,
      timeoutMs: 60000,
    });
    cb.onFailure();
    expect(cb.getState()).toBe('open');
    cb.reset();
    expect(cb.getState()).toBe('closed');
    expect(() => cb.reset()).not.toThrow();
  });

  it('returns function result when closed', async () => {
    const cb = new InMemoryCircuitBreaker('test');
    const result = await cb.call(() => Promise.resolve(42));
    expect(result).toBe(42);
  });

  it('calls fallback on function failure', async () => {
    const cb = new InMemoryCircuitBreaker('test');
    const result = await cb.call(
      () => Promise.reject(new Error('fail')),
      () => Promise.resolve('fallback'),
    );
    expect(result).toBe('fallback');
  });

  it('rethrows error without fallback on function failure', async () => {
    const cb = new InMemoryCircuitBreaker('test');
    await expect(cb.call(() => Promise.reject(new Error('db error')))).rejects.toThrow('db error');
  });

  it('has the correct name property', () => {
    const cb = new InMemoryCircuitBreaker('my-service');
    expect(cb.name).toBe('my-service');
  });

  it('succeeds with zero threshold test configuration', async () => {
    const cb = new InMemoryCircuitBreaker('zero', {
      failureThreshold: 1,
      timeoutMs: 60000,
    });
    // Immediately open
    cb.onFailure();
    // half-open after 1ms timeout
    const cb2 = new InMemoryCircuitBreaker('zero-fast', {
      failureThreshold: 1,
      timeoutMs: 0,
    });
    cb2.onFailure();
    expect(cb2.getState()).toBe('open');
  });

  it('onSuccess in closed state decrements failure count', () => {
    const cb = new InMemoryCircuitBreaker('decrement', {
      failureThreshold: 3,
      timeoutMs: 60000,
    });
    (cb as any).failureCount = 2;
    cb.onSuccess();
    expect(cb.getState()).toBe('closed');
    expect((cb as any).failureCount).toBe(1);
  });

  it('onSuccess in closed state floors failure count at zero', () => {
    const cb = new InMemoryCircuitBreaker('floor', {
      failureThreshold: 3,
      timeoutMs: 60000,
    });
    (cb as any).failureCount = 0;
    cb.onSuccess();
    expect((cb as any).failureCount).toBe(0);
  });

  // IT-142: successThreshold is a documented, configured contract — half-open
  // closes only after that many consecutive successes. Before the fix, onSuccess
  // closed on the first success and the config was dead.
  it('stays half-open until successThreshold consecutive successes are reached', () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('threshold', {
      failureThreshold: 1,
      successThreshold: 3,
      timeoutMs: 1,
      clock,
    });
    cb.onFailure();
    advance(1);
    expect(cb.getState()).toBe('half-open');

    cb.onSuccess();
    expect(cb.getState()).toBe('half-open');
    cb.onSuccess();
    expect(cb.getState()).toBe('half-open');
    cb.onSuccess();
    expect(cb.getState()).toBe('closed');
  });

  it('resets the success streak when a call fails during half-open', () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('streak', {
      failureThreshold: 2,
      successThreshold: 2,
      timeoutMs: 1,
      clock,
    });
    cb.onFailure(); // 1 of 2
    cb.onFailure(); // 2 of 2, the circuit opens
    advance(1);
    expect(cb.getState()).toBe('half-open');

    cb.onSuccess(); // streak = 1
    cb.onFailure(); // a failed probe reopens the circuit and clears the streak
    expect(cb.getState()).toBe('open');
    advance(1);
    expect(cb.getState()).toBe('half-open');
    cb.onSuccess(); // streak restarts at 1, not carried over
    expect(cb.getState()).toBe('half-open');
  });

  it('honours successThreshold through call()', async () => {
    const { clock, advance } = testClock();
    const cb = new InMemoryCircuitBreaker('call-threshold', {
      failureThreshold: 1,
      successThreshold: 2,
      timeoutMs: 1,
      clock,
    });
    cb.onFailure();
    advance(1); // half-open
    expect(cb.getState()).toBe('half-open');

    await cb.call(() => Promise.resolve('first'));
    expect(cb.getState()).toBe('half-open');
    await cb.call(() => Promise.resolve('second'));
    expect(cb.getState()).toBe('closed');
  });
});
