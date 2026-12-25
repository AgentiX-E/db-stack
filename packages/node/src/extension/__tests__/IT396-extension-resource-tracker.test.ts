/**
 * IT-396 — the per-scope resource tracker behind the lifecycle contract.
 *
 * These cases pin the answers an extension author relies on when a hook fails:
 * a duplicate registration and a registration on a released scope are refused
 * with a code, closing a scope releases newest-first, a throwing release is
 * recorded instead of stopping the rest, and asking for the same
 * `(slot, version, phase)` after a release yields a fresh open scope.
 */

import { describe, expect, it } from 'vitest';

import {
  ExtensionResourceError,
  ExtensionResourceTracker,
  type ExtensionTrackedResource,
} from '../ExtensionResourceTracker.js';

describe('ExtensionResourceTracker', () => {
  it('tracks one scope per slot, version and phase, with a host clock', () => {
    let tick = 100;
    const tracker = new ExtensionResourceTracker({ now: () => (tick += 1) });
    const scope = tracker.scope('billing', '1.0.0', 'load');
    expect(tracker.scope('billing', '1.0.0', 'load')).toBe(scope);

    scope.register({ name: 'pool', kind: 'pool', release: () => undefined });
    scope.register({ name: 'timer', kind: 'timer', release: () => undefined });

    expect(scope.list()).toEqual([
      { name: 'pool', kind: 'pool', phase: 'load', registeredAt: 101 },
      { name: 'timer', kind: 'timer', phase: 'load', registeredAt: 102 },
    ]);
    expect(scope.size).toBe(2);

    const tracked: readonly ExtensionTrackedResource[] = tracker.list('billing', '1.0.0');
    expect(tracked).toEqual([
      { name: 'pool', kind: 'pool', phase: 'load', registeredAt: 101, version: '1.0.0' },
      { name: 'timer', kind: 'timer', phase: 'load', registeredAt: 102, version: '1.0.0' },
    ]);
    expect(tracker.size).toBe(2);
  });

  it('defaults its clock to Date.now and filters list by slot and version', () => {
    const tracker = new ExtensionResourceTracker();
    tracker.scope('a', '1.0.0', 'start').register({ name: 'r', kind: 'handle', release: () => undefined });
    tracker.scope('a', '2.0.0', 'start').register({ name: 'r', kind: 'handle', release: () => undefined });
    tracker.scope('b', '1.0.0', 'load').register({ name: 'r', kind: 'handle', release: () => undefined });

    expect(tracker.list('a')).toHaveLength(2);
    expect(tracker.list('a', '1.0.0')).toHaveLength(1);
    expect(tracker.list(undefined, '1.0.0')).toHaveLength(2);
    expect(tracker.list('a', '1.0.0')[0]!.registeredAt).toBeGreaterThan(0);
    expect(tracker.list('missing')).toEqual([]);
  });

  it('refuses a duplicate resource name and a registration on a closed scope', async () => {
    const tracker = new ExtensionResourceTracker();
    const scope = tracker.scope('billing', '1.0.0', 'start');
    scope.register({ name: 'pool', kind: 'pool', release: () => undefined });

    expect(() => scope.register({ name: 'pool', kind: 'handle', release: () => undefined })).toThrow(
      ExtensionResourceError,
    );
    try {
      scope.register({ name: 'pool', kind: 'handle', release: () => undefined });
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionResourceError);
      const refusal = error as ExtensionResourceError;
      expect(refusal.code).toBe('E_RESOURCE_DUPLICATE');
      expect(refusal.resourceName).toBe('pool');
      expect(refusal.slotId).toBe('billing');
      expect(refusal.message).toContain('already registered');
    }

    await tracker.release('billing', '1.0.0', 'start');
    expect(() => scope.register({ name: 'other', kind: 'other', release: () => undefined })).toThrow(
      /released start scope/,
    );
    try {
      scope.register({ name: 'other', kind: 'other', release: () => undefined });
    } catch (error) {
      expect((error as ExtensionResourceError).code).toBe('E_RESOURCE_SCOPE_CLOSED');
      expect((error as ExtensionResourceError).resourceName).toBe('other');
    }
  });

  it('releases one named resource and reports whether it was held', async () => {
    const released: string[] = [];
    const tracker = new ExtensionResourceTracker();
    const scope = tracker.scope('s', '1', 'load');
    scope.register({ name: 'a', kind: 'pool', release: () => void released.push('a') });
    scope.register({ name: 'b', kind: 'timer', release: () => void released.push('b') });

    await expect(scope.release('a')).resolves.toBe(true);
    await expect(scope.release('a')).resolves.toBe(false);
    expect(released).toEqual(['a']);
    expect(scope.size).toBe(1);
  });

  it('closes a scope newest-first and records failures without stopping the rest', async () => {
    const order: string[] = [];
    const tracker = new ExtensionResourceTracker();
    const scope = tracker.scope('s', '1', 'load');
    scope.register({
      name: 'first',
      kind: 'pool',
      release: () => {
        order.push('first');
      },
    });
    scope.register({
      name: 'broken',
      kind: 'handle',
      release: () => {
        order.push('broken');
        throw new Error('handle already closed');
      },
    });
    scope.register({
      name: 'string',
      kind: 'timer',
      release: () => {
        order.push('string');
        // eslint-disable-next-line no-throw-literal
        throw 'not an error object';
      },
    });
    scope.register({
      name: 'last',
      kind: 'subscription',
      release: () => {
        order.push('last');
      },
    });

    const result = await scope.releaseAll();
    expect(order).toEqual(['last', 'string', 'broken', 'first']);
    expect(result.released).toEqual(['last', 'first']);
    expect(result.failures).toEqual([
      { name: 'string', message: 'not an error object' },
      { name: 'broken', message: 'handle already closed' },
    ]);
    expect(scope.size).toBe(0);
    await expect(scope.releaseAll()).resolves.toEqual({ released: [], failures: [] });
  });

  it('releases a scope by key and hands out a fresh open scope afterwards', async () => {
    const tracker = new ExtensionResourceTracker();
    const first = tracker.scope('s', '1', 'start');
    let released = 0;
    first.register({ name: 'pool', kind: 'pool', release: () => void (released += 1) });

    const result = await tracker.release('s', '1', 'start');
    expect(result.released).toEqual(['pool']);
    expect(released).toBe(1);

    const fresh = tracker.scope('s', '1', 'start');
    expect(fresh).not.toBe(first);
    expect(fresh.size).toBe(0);
    fresh.register({ name: 'pool', kind: 'pool', release: () => void (released += 1) });
    expect(fresh.size).toBe(1);
    await expect(tracker.release('missing', '1', 'start')).resolves.toEqual({ released: [], failures: [] });
  });

  it('releases the serving scope before the standby scope for one version', async () => {
    const order: string[] = [];
    const tracker = new ExtensionResourceTracker();
    tracker.scope('s', '1', 'load').register({ name: 'standby', kind: 'pool', release: () => void order.push('load') });
    tracker
      .scope('s', '1', 'start')
      .register({ name: 'serving', kind: 'timer', release: () => void order.push('start') });

    const result = await tracker.releaseAll('s', '1');
    expect(order).toEqual(['start', 'load']);
    expect(result).toEqual({ released: ['serving', 'standby'], failures: [] });
    expect(tracker.size).toBe(0);
  });

  it('carries a cause and an optional resource name on the error', () => {
    const cause = new Error('root');
    const withName = new ExtensionResourceError('E_RESOURCE_DUPLICATE', 's', 'dup', {
      cause,
      resourceName: 'pool',
    });
    expect(withName.cause).toBe(cause);
    expect(withName.resourceName).toBe('pool');
    expect(withName.name).toBe('ExtensionResourceError');

    const withoutName = new ExtensionResourceError('E_RESOURCE_SCOPE_CLOSED', 's', 'closed');
    expect(withoutName.resourceName).toBeUndefined();
    expect(Object.hasOwn(withoutName, 'resourceName')).toBe(false);
    expect(withoutName.cause).toBeUndefined();
  });
});
