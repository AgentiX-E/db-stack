/**
 * IT-179 — ExtensionRegistry: slot resolution, a two-version lease, and hot reload.
 *
 * The registry is pure logic. It never reads a file or a database: the host supplies
 * the currently configured version through an IExtensionConfigSource port and the
 * liveness of old-version references through an IReferenceGuard port. A missing
 * config source must fail closed with a named error; a missing guard simply means
 * "no old references are live", and no port is consulted at all for an empty slot.
 *
 * Hot reload is encoded as a state transition: registering a new version over an
 * active one promotes the new version to `active` and demotes the old one to
 * `retiring`, leaving the old references free to drain. `retire` finalizes that
 * lease by moving the old version to `revoked` only once the guard stops reporting
 * live references.
 */

import { describe, it, expect } from 'vitest';
import {
  ExtensionRegistry,
  type IExtensionConfigSource,
  type IReferenceGuard,
  type SlotInfo,
} from '../ExtensionRegistry.js';

/** A real, Map-backed config source — the host's view of the active version. */
class MemoryConfigSource implements IExtensionConfigSource {
  readonly versions = new Map<string, string>();

  version(slotId: string): string | undefined {
    return this.versions.get(slotId);
  }
}

/** A real, Set-backed guard — the host's view of which old references are live. */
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

const findSlot = (registry: ExtensionRegistry, slotId: string, version: string): SlotInfo | undefined =>
  registry.list().find((info) => info.slotId === slotId && info.version === version);

describe('IT-179: ExtensionRegistry capability gaps and validation', () => {
  it('refuses registration with a named error when no config source is registered', () => {
    const registry = new ExtensionRegistry();

    expect(() => registry.register('pool-a', 'v1')).toThrow(/E_CAPABILITY_GAP: config source is not registered/);
  });

  it('rejects an empty slotId', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());

    expect(() => registry.register('', 'v1')).toThrow('invalid slotId');
  });

  it('rejects an empty version', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());

    expect(() => registry.register('pool-a', '')).toThrow('invalid version');
  });
});

describe('IT-179: ExtensionRegistry slot resolution', () => {
  it('registers into an empty slot without consulting a guard', () => {
    const config = new MemoryConfigSource();
    const registry = new ExtensionRegistry(config);

    const result = registry.register('pool-a', 'v1');

    expect(result).toEqual({ slotId: 'pool-a', toVersion: 'v1', state: 'active', deferred: false });
    expect(result.fromVersion).toBeUndefined();
    expect(registry.resolve('pool-a')).toEqual({ slotId: 'pool-a', version: 'v1', state: 'active' });
  });

  it('uses the version reported by the config source when the registry has no active lease', () => {
    const config = new MemoryConfigSource();
    config.versions.set('pool-a', 'v0');
    const registry = new ExtensionRegistry(config);

    const result = registry.register('pool-a', 'v1');

    expect(result.fromVersion).toBe('v0');
    expect(result.toVersion).toBe('v1');
    expect(result.state).toBe('active');
    expect(result.deferred).toBe(false);
    expect(findSlot(registry, 'pool-a', 'v0')?.state).toBe('retiring');
  });

  it('does not defer a first registration, because nothing was leased in this process', () => {
    // The config source says v0 is configured and the guard says v0 is in use — but
    // this registry never handed out a v0 lease, so there is nothing here to drain.
    // Reporting a deferral would tell the host to wait for a reference it does not own.
    const config = new MemoryConfigSource();
    config.versions.set('pool-a', 'v0');
    const guard = new MemoryGuard();
    guard.mark('pool-a', 'v0');
    const registry = new ExtensionRegistry(config, guard);

    const result = registry.register('pool-a', 'v0');

    expect(result.deferred).toBe(false);
    // Nothing was retired, so there is no `fromVersion` — the release was activated,
    // not handed over, and a host that reads `fromVersion` must not see a lie.
    expect(result.fromVersion).toBeUndefined();
    expect(registry.list()).toEqual([{ slotId: 'pool-a', version: 'v0', state: 'active' }]);
  });

  it('promotes a new version and defers the old one when references are live', () => {
    const config = new MemoryConfigSource();
    const guard = new MemoryGuard();
    const registry = new ExtensionRegistry(config, guard);
    registry.register('pool-a', 'v1');
    guard.mark('pool-a', 'v1');

    const result = registry.register('pool-a', 'v2');

    expect(result).toEqual({
      slotId: 'pool-a',
      fromVersion: 'v1',
      toVersion: 'v2',
      state: 'active',
      deferred: true,
    });
    expect(registry.resolve('pool-a')).toEqual({ slotId: 'pool-a', version: 'v2', state: 'active' });
    expect(findSlot(registry, 'pool-a', 'v1')?.state).toBe('retiring');
  });

  it('promotes a new version without deferral when the guard reports drained references', () => {
    const config = new MemoryConfigSource();
    const guard = new MemoryGuard();
    const registry = new ExtensionRegistry(config, guard);
    registry.register('pool-a', 'v1');

    const result = registry.register('pool-a', 'v2');

    expect(result.deferred).toBe(false);
    expect(findSlot(registry, 'pool-a', 'v1')?.state).toBe('retiring');
  });

  it('treats an absent guard as "no old references are live"', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());
    registry.register('pool-a', 'v1');

    const result = registry.register('pool-a', 'v2');

    expect(result.deferred).toBe(false);
    expect(result.fromVersion).toBe('v1');
  });

  it('is idempotent when re-registering the active version', () => {
    const config = new MemoryConfigSource();
    const guard = new MemoryGuard();
    const registry = new ExtensionRegistry(config, guard);
    registry.register('pool-a', 'v1');
    guard.mark('pool-a', 'v1');
    const before = registry.list();

    const result = registry.register('pool-a', 'v1');

    expect(result.state).toBe('active');
    expect(result.deferred).toBe(false);
    expect(result.fromVersion).toBeUndefined();
    expect(registry.list()).toEqual(before);
  });

  it('returns undefined when resolving an unknown slot', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());

    expect(registry.resolve('missing')).toBeUndefined();
  });
});

describe('IT-179: ExtensionRegistry retire and hot reload', () => {
  it('refuses to retire when there is no retiring version', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());
    registry.register('pool-a', 'v1');

    expect(registry.retire('pool-a')).toEqual({ slotId: 'pool-a', reloaded: false, reason: 'no-retiring-version' });
  });

  it('refuses to retire an unknown slot', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());

    expect(registry.retire('missing')).toEqual({ slotId: 'missing', reloaded: false, reason: 'no-retiring-version' });
  });

  it('refuses to retire while references are live and keeps the version retiring', () => {
    const config = new MemoryConfigSource();
    const guard = new MemoryGuard();
    const registry = new ExtensionRegistry(config, guard);
    registry.register('pool-a', 'v1');
    guard.mark('pool-a', 'v1');
    registry.register('pool-a', 'v2');

    expect(registry.retire('pool-a')).toEqual({ slotId: 'pool-a', reloaded: false, reason: 'E_REFERENCES_LIVE' });
    expect(findSlot(registry, 'pool-a', 'v1')?.state).toBe('retiring');
    expect(registry.resolve('pool-a')?.version).toBe('v2');
  });

  it('revokes the retiring version once references drain', () => {
    const config = new MemoryConfigSource();
    const guard = new MemoryGuard();
    const registry = new ExtensionRegistry(config, guard);
    registry.register('pool-a', 'v1');
    guard.mark('pool-a', 'v1');
    registry.register('pool-a', 'v2');
    guard.clear('pool-a', 'v1');

    expect(registry.retire('pool-a')).toEqual({ slotId: 'pool-a', reloaded: true });
    expect(findSlot(registry, 'pool-a', 'v1')?.state).toBe('revoked');
    expect(registry.resolve('pool-a')).toEqual({ slotId: 'pool-a', version: 'v2', state: 'active' });
    expect(registry.retire('pool-a')).toEqual({ slotId: 'pool-a', reloaded: false, reason: 'no-retiring-version' });
  });

  it('retires without a guard when there is a retiring version', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());
    registry.register('pool-a', 'v1');
    registry.register('pool-a', 'v2');

    expect(registry.retire('pool-a')).toEqual({ slotId: 'pool-a', reloaded: true });
    expect(findSlot(registry, 'pool-a', 'v1')?.state).toBe('revoked');
  });

  it('revokes the previous retiring version when a third version registers', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());
    registry.register('pool-a', 'v1');
    registry.register('pool-a', 'v2');

    const result = registry.register('pool-a', 'v3');

    expect(result.fromVersion).toBe('v2');
    expect(findSlot(registry, 'pool-a', 'v1')?.state).toBe('revoked');
    expect(findSlot(registry, 'pool-a', 'v2')?.state).toBe('retiring');
  });
});

describe('IT-179: ExtensionRegistry listing', () => {
  it('lists leases in stable order by slotId', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());
    registry.register('zeta', 'v1');
    registry.register('alpha', 'v1');
    registry.register('mid', 'v1');
    registry.register('alpha', 'v2');

    expect(registry.list().map((info) => `${info.slotId}:${info.version}:${info.state}`)).toEqual([
      'alpha:v1:retiring',
      'alpha:v2:active',
      'mid:v1:active',
      'zeta:v1:active',
    ]);
  });

  it('keeps revoked leases visible in the listing', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());
    registry.register('pool-a', 'v1');
    registry.register('pool-a', 'v2');
    registry.retire('pool-a');

    expect(registry.list().map((info) => `${info.version}:${info.state}`)).toEqual(['v1:revoked', 'v2:active']);
  });

  it('returns snapshots so callers cannot mutate registry state', () => {
    const registry = new ExtensionRegistry(new MemoryConfigSource());
    registry.register('pool-a', 'v1');

    const resolved = registry.resolve('pool-a');
    resolved!.state = 'revoked';
    registry.list()[0]!.version = 'tampered';

    expect(registry.resolve('pool-a')).toEqual({ slotId: 'pool-a', version: 'v1', state: 'active' });
  });
});
