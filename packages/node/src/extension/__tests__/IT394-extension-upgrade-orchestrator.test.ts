/**
 * IT-394 — the two-version lease plus the upgrade orchestration over it.
 *
 * The registry owns the lease; the orchestrator reduces a handover to one call
 * over host callbacks: register, load, wait for old references, retire, and
 * automatic rollback when the load fails. Every branch here is a documented
 * outcome an operator can observe.
 */

import { describe, expect, it, vi } from 'vitest';
import { ExtensionRegistry, type IExtensionConfigSource, type IReferenceGuard } from '../ExtensionRegistry.js';
import {
  ExtensionUpgradeError,
  ExtensionUpgradeOrchestrator,
  type ExtensionUpgradeEvent,
} from '../ExtensionUpgradeOrchestrator.js';

class MemoryConfig implements IExtensionConfigSource {
  readonly versions = new Map<string, string>();
  version(slotId: string): string | undefined {
    return this.versions.get(slotId);
  }
}

class MemoryGuard implements IReferenceGuard {
  private readonly live = new Set<string>();
  private static key(slotId: string, version: string): string {
    return `${slotId}\u0000${version}`;
  }
  mark(slotId: string, version: string): void {
    this.live.add(MemoryGuard.key(slotId, version));
  }
  clear(slotId: string, version: string): void {
    this.live.delete(MemoryGuard.key(slotId, version));
  }
  inUse(slotId: string, version: string): boolean {
    return this.live.has(MemoryGuard.key(slotId, version));
  }
}

function registryWithGuard(): { registry: ExtensionRegistry; guard: MemoryGuard; config: MemoryConfig } {
  const config = new MemoryConfig();
  const guard = new MemoryGuard();
  config.versions.set('billing', '1.0.0');
  return { registry: new ExtensionRegistry(config, guard), guard, config };
}

const types = (events: readonly ExtensionUpgradeEvent[]): string[] => events.map((event) => event.type);

describe('IT-394 · ExtensionRegistry rollback and reference visibility', () => {
  it('reports no references in use when no guard was supplied', () => {
    const registry = new ExtensionRegistry(new MemoryConfig());
    expect(registry.inUse('billing', '1.0.0')).toBe(false);
  });

  it('reports what the guard reports and defaults retire to the same question', () => {
    const { registry, guard, config } = registryWithGuard();
    expect(registry.register('billing', '2.0.0').fromVersion).toBe('1.0.0');
    expect(registry.inUse('billing', '1.0.0')).toBe(false);
    guard.mark('billing', '1.0.0');
    expect(registry.inUse('billing', '1.0.0')).toBe(true);
    expect(registry.retire('billing')).toEqual({
      slotId: 'billing',
      reloaded: false,
      reason: 'E_REFERENCES_LIVE',
    });
    guard.clear('billing', '1.0.0');
    expect(registry.retire('billing').reloaded).toBe(true);
    expect(config.versions.get('billing')).toBe('1.0.0');
  });

  it('refuses rollback when there is no retiring version', () => {
    const { registry } = registryWithGuard();
    expect(registry.rollback('missing')).toEqual({
      slotId: 'missing',
      rolledBack: false,
      reason: 'no-retiring-version',
    });
    registry.register('billing', '2.0.0');
    registry.retire('billing');
    expect(registry.rollback('billing').rolledBack).toBe(false);
  });

  it('swaps active and retiring on rollback and can swap back', () => {
    const { registry, guard } = registryWithGuard();
    registry.register('billing', '2.0.0');
    guard.mark('billing', '2.0.0');

    expect(registry.rollback('billing')).toEqual({
      slotId: 'billing',
      rolledBack: true,
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
    });
    expect(registry.resolve('billing')).toEqual({ slotId: 'billing', version: '1.0.0', state: 'active' });
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '2.0.0', state: 'retiring' },
      { slotId: 'billing', version: '1.0.0', state: 'active' },
    ]);
    expect(registry.retire('billing').reason).toBe('E_REFERENCES_LIVE');
    guard.clear('billing', '2.0.0');
    expect(registry.retire('billing').reloaded).toBe(true);
    expect(registry.resolve('billing')?.version).toBe('1.0.0');
  });

  it('rolls back again when a second handover left another retiring version', () => {
    const { registry } = registryWithGuard();
    registry.register('billing', '2.0.0');
    registry.register('billing', '3.0.0');
    expect(registry.rollback('billing').toVersion).toBe('2.0.0');
    expect(registry.resolve('billing')?.version).toBe('2.0.0');
  });

  it('returns the current lease without disturbing history when the active version is registered again', () => {
    const { registry } = registryWithGuard();
    registry.register('billing', '2.0.0');
    expect(registry.register('billing', '2.0.0')).toEqual({
      slotId: 'billing',
      toVersion: '2.0.0',
      state: 'active',
      deferred: false,
    });
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '1.0.0', state: 'retiring' },
      { slotId: 'billing', version: '2.0.0', state: 'active' },
    ]);
  });

  it('reports a first registration as not deferred even when the configured version is in use', () => {
    const config = new MemoryConfig();
    config.versions.set('billing', '1.0.0');
    const guard = new MemoryGuard();
    guard.mark('billing', '1.0.0');
    const registry = new ExtensionRegistry(config, guard);
    expect(registry.register('billing', '2.0.0')).toEqual({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      state: 'active',
      deferred: false,
    });
  });

  it('answers no configured version without a config source', () => {
    const registry = new ExtensionRegistry();
    expect(registry.configuredVersion('billing')).toBeUndefined();
  });

  it('lists leases ordered by slot id and keeps oldest-first order inside one slot', () => {
    const config = new MemoryConfig();
    config.versions.set('zeta', '1.0.0');
    config.versions.set('alpha', '1.0.0');
    const registry = new ExtensionRegistry(config);
    registry.register('zeta', '2.0.0');
    registry.register('zeta', '3.0.0');
    registry.register('alpha', '2.0.0');
    expect(registry.list()).toEqual([
      { slotId: 'alpha', version: '1.0.0', state: 'retiring' },
      { slotId: 'alpha', version: '2.0.0', state: 'active' },
      { slotId: 'zeta', version: '1.0.0', state: 'revoked' },
      { slotId: 'zeta', version: '2.0.0', state: 'retiring' },
      { slotId: 'zeta', version: '3.0.0', state: 'active' },
    ]);
  });

  it('reports missing slots on retire as well as rollback', () => {
    const { registry } = registryWithGuard();
    expect(registry.retire('missing')).toEqual({ slotId: 'missing', reloaded: false, reason: 'no-retiring-version' });
    registry.register('billing', '2.0.0');
    registry.retire('billing');
    expect(registry.retire('billing')).toEqual({ slotId: 'billing', reloaded: false, reason: 'no-retiring-version' });
  });
});

describe('IT-394 · ExtensionUpgradeOrchestrator validation and no-op', () => {
  it('rejects an empty slotId or version before touching the registry', async () => {
    const { registry } = registryWithGuard();
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    await expect(orchestrator.upgrade({ slotId: '', version: '2.0.0' })).rejects.toThrow('invalid slotId');
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '' })).rejects.toThrow('invalid version');
  });

  it('returns completed without loading when the version is already active', async () => {
    const { registry } = registryWithGuard();
    registry.register('billing', '1.0.0');
    let loads = 0;
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        loads += 1;
      },
    });
    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '1.0.0' });
    expect(loads).toBe(0);
    expect(stats).toMatchObject({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '1.0.0',
      phase: 'completed',
      loaded: false,
      retired: false,
      reason: 'already-active',
    });
    expect(types(stats.events)).toEqual(['upgrade_started']);
    expect(stats.events[0]!.details).toStrictEqual({ alreadyActive: true });
    expect(stats.events[0]!.version).toBe('1.0.0');
    expect('pendingVersion' in stats).toBe(false);
  });
});

describe('IT-394 · ExtensionUpgradeOrchestrator handover', () => {
  it('registers, loads and retires immediately when no old reference is live', async () => {
    const { registry } = registryWithGuard();
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
    });
    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(stats).toMatchObject({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      phase: 'completed',
      loaded: true,
      retired: true,
    });
    expect(types(stats.events)).toEqual(['upgrade_started', 'version_registered', 'version_loaded', 'version_retired']);
    expect(stats.events[1]!.details).toStrictEqual({ fromVersion: '1.0.0', deferred: false });
    expect(stats.events[2]!.version).toBe('2.0.0');
    expect('pendingVersion' in stats).toBe(false);
    expect('reason' in stats).toBe(false);
    expect(stats.durationMs).toBeGreaterThanOrEqual(0);
    expect(stats.durationMs).toBeLessThan(1_000);
    expect(registry.resolve('billing')?.version).toBe('2.0.0');
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '1.0.0', state: 'revoked' },
      { slotId: 'billing', version: '2.0.0', state: 'active' },
    ]);
    expect(stats.events[3]!.details).toStrictEqual({ previousVersion: '1.0.0', polls: 1 });
  });

  it('waits for live references to drain using the injected sleep', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    let sleepCalls = 0;
    const releaseAt = 3;
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
      retirePollMs: 10,
      retireTimeoutMs: 100,
      sleep: async () => {
        sleepCalls += 1;
        if (sleepCalls === releaseAt) guard.clear('billing', '1.0.0');
      },
    });
    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(stats.retired).toBe(true);
    expect(sleepCalls).toBe(releaseAt);
    expect(stats.events.find((event) => event.type === 'version_retired')?.details).toEqual({
      previousVersion: '1.0.0',
      polls: releaseAt + 1,
    });
  });

  it('returns a pending retire at timeout and finalizes it later', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    let sleeps = 0;
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
      retirePollMs: 5,
      retireTimeoutMs: 10,
      sleep: async () => {
        sleeps += 1;
      },
    });
    const retireSpy = vi.spyOn(registry, 'retire');
    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(retireSpy).toHaveBeenCalledTimes(2);
    retireSpy.mockRestore();
    expect(stats).toMatchObject({
      phase: 'retiring',
      loaded: true,
      retired: false,
      pendingVersion: '1.0.0',
      reason: 'E_EXTENSION_RETIRE_TIMEOUT',
    });
    expect(sleeps).toBe(1);
    expect(stats.events.find((event) => event.type === 'retire_pending')?.details).toStrictEqual({
      reason: 'E_EXTENSION_RETIRE_TIMEOUT',
    });
    expect(types(stats.events)).toContain('retire_pending');
    expect(registry.resolve('billing')?.version).toBe('2.0.0');

    expect(orchestrator.retire('billing')).toStrictEqual({
      slotId: 'billing',
      retired: false,
      reason: 'E_REFERENCES_LIVE',
    });
    expect(orchestrator.getEvents()[0]!.details).toStrictEqual({ reason: 'E_REFERENCES_LIVE' });
    expect('version' in orchestrator.getEvents()[0]!).toBe(false);
    expect(types(orchestrator.getEvents())).toEqual(['retire_pending']);

    guard.clear('billing', '1.0.0');
    expect(orchestrator.retire('billing', '2.0.0')).toStrictEqual({ slotId: 'billing', retired: true });
    expect(orchestrator.getEvents()[0]!.version).toBe('2.0.0');
    expect(types(orchestrator.getEvents())).toEqual(['version_retired']);
    expect(orchestrator.retire('billing')).toStrictEqual({
      slotId: 'billing',
      retired: false,
      reason: 'no-retiring-version',
    });
  });

  it('honours a per-call retire timeout override and the default sleep', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
      retirePollMs: 1,
      retireTimeoutMs: 50,
    });
    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' }, { retireTimeoutMs: 0 });
    expect(stats).toMatchObject({
      phase: 'retiring',
      retired: false,
      pendingVersion: '1.0.0',
    });
  });

  it('sleeps on the real timer through the default poll interval', async () => {
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { registry, guard } = registryWithGuard();
      guard.mark('billing', '1.0.0');
      const orchestrator = new ExtensionUpgradeOrchestrator({
        registry,
        load: async () => undefined,
        retireTimeoutMs: 210,
      });
      const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
      // Two 100ms polls followed by the deadline poll: the default timer path.
      expect(timeout.mock.calls.filter((call) => call[1] === 100).length).toBeGreaterThanOrEqual(2);
      expect(stats.phase).toBe('retiring');
    } finally {
      timeout.mockRestore();
    }
  });

  it('completes a first registration with nothing to retire', async () => {
    const config = new MemoryConfig();
    const registry = new ExtensionRegistry(config);
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    const stats = await orchestrator.upgrade({ slotId: 'fresh', version: '1.0.0' });
    expect(stats).toMatchObject({
      slotId: 'fresh',
      toVersion: '1.0.0',
      phase: 'completed',
      loaded: true,
      retired: false,
    });
    expect(stats.fromVersion).toBeUndefined();
    expect('fromVersion' in stats).toBe(false);
    expect('pendingVersion' in stats).toBe(false);
    expect('reason' in stats).toBe(false);
    expect(types(stats.events)).toEqual(['upgrade_started', 'version_registered', 'version_loaded']);
    expect(stats.events[1]!.details).toStrictEqual({ deferred: false });
    expect(registry.resolve('fresh')?.version).toBe('1.0.0');
  });

  it('uses the config source version as the retiring one when no lease existed', async () => {
    const { registry } = registryWithGuard();
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(stats).toMatchObject({ fromVersion: '1.0.0', phase: 'completed', retired: true });
  });

  it('returns a copy of the event trail', async () => {
    const { registry } = registryWithGuard();
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    expect(orchestrator.getEvents()).toEqual([]);
    await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    const first = orchestrator.getEvents();
    first.pop();
    expect(orchestrator.getEvents()).toHaveLength(4);
  });
});

describe('IT-394 · ExtensionUpgradeOrchestrator failure and rollback', () => {
  it('restores the previous active version and throws a typed error when load fails', async () => {
    const { registry } = registryWithGuard();
    const cause = new Error('syntax error in extension');
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        throw cause;
      },
    });
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' })).rejects.toMatchObject({
      name: 'ExtensionUpgradeError',
      code: 'E_EXTENSION_LOAD_FAILED',
      slotId: 'billing',
      version: '2.0.0',
      message: expect.stringContaining('syntax error in extension'),
      cause,
    });
    expect(registry.resolve('billing')?.version).toBe('1.0.0');
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '2.0.0', state: 'retiring' },
      { slotId: 'billing', version: '1.0.0', state: 'active' },
    ]);
    expect(types(orchestrator.getEvents())).toEqual([
      'upgrade_started',
      'version_registered',
      'rollback_completed',
      'upgrade_failed',
    ]);
    expect(orchestrator.getEvents()[2]!.details).toStrictEqual({ fromVersion: '2.0.0', automatic: true });
    expect(orchestrator.getEvents()[3]!.details).toStrictEqual({ reason: 'syntax error in extension' });
  });

  it('wraps a non-Error throw from load', async () => {
    const { registry } = registryWithGuard();
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        // eslint-disable-next-line no-throw-literal -- pins the non-Error branch
        throw 'plain refusal';
      },
    });
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' })).rejects.toBeInstanceOf(
      ExtensionUpgradeError,
    );
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' })).rejects.toThrow('plain refusal');
  });

  it('does not undo a lease the load callback changed itself', async () => {
    const { registry } = registryWithGuard();
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        registry.register('billing', '3.0.0');
        throw new Error('failed after switching');
      },
    });
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' })).rejects.toBeInstanceOf(
      ExtensionUpgradeError,
    );
    expect(registry.resolve('billing')?.version).toBe('3.0.0');
    expect(types(orchestrator.getEvents())).toEqual(['upgrade_started', 'version_registered', 'upgrade_failed']);
  });

  it('throws without a rollback when the failed load was a first registration', async () => {
    const registry = new ExtensionRegistry(new MemoryConfig());
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        throw new Error('refused');
      },
    });
    await expect(orchestrator.upgrade({ slotId: 'fresh', version: '1.0.0' })).rejects.toMatchObject({
      code: 'E_EXTENSION_LOAD_FAILED',
    });
    expect(registry.resolve('fresh')?.version).toBe('1.0.0');
    expect(types(orchestrator.getEvents())).toEqual(['upgrade_started', 'version_registered', 'upgrade_failed']);
  });

  it('withdraws an active version through rollback and reports when there is nothing to roll back', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
      retireTimeoutMs: 0,
      sleep: async () => undefined,
    });
    await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });

    const absent = orchestrator.rollback('other');
    expect(absent).toMatchObject({ slotId: 'other', rolledBack: false, reason: 'no-retiring-version' });
    expect(types(absent.events)).toEqual(['rollback_started']);
    expect('version' in absent.events[0]!).toBe(false);

    const rolled = orchestrator.rollback('billing');
    expect(rolled).toMatchObject({
      slotId: 'billing',
      rolledBack: true,
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
    });
    expect(types(rolled.events)).toEqual(['rollback_started', 'rollback_completed']);
    expect(rolled.events[1]!.version).toBe('1.0.0');
    expect(rolled.events[1]!.details).toStrictEqual({ fromVersion: '2.0.0' });
    expect(registry.resolve('billing')?.version).toBe('1.0.0');
  });
});
