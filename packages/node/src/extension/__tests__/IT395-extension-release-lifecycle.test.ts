/**
 * IT-395 — extension release lifecycle, manifest watching and upgrade concurrency.
 *
 * The three pieces here are the host-side gaps IT-394 left around the in-process
 * lease: a loaded module can now release what its activation opened, a host can
 * follow a shared release manifest instead of writing its own polling loop, and
 * a slot refuses a second upgrade while one is already in flight. The cases pin
 * the callbacks, the event trail and the refusals, not a filesystem or a signal.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { loadExtension, createExtensionContext, type IExtensionIo } from '../ExtensionContext.js';
import {
  ExtensionReleaseManifestError,
  ExtensionReleaseWatcher,
  parseExtensionReleaseManifest,
} from '../ExtensionReleaseWatcher.js';
import { ExtensionRegistry, type IExtensionConfigSource, type IReferenceGuard } from '../ExtensionRegistry.js';
import {
  ExtensionUpgradeError,
  ExtensionUpgradeOrchestrator,
  type ExtensionUpgradeEvent,
} from '../ExtensionUpgradeOrchestrator.js';
import { releaseReachGuard } from '../reach-guard.js';

const host = { name: 'it-395-host', version: '3.3.0' };

class MemoryConfig implements IExtensionConfigSource {
  readonly versions = new Map<string, string>();
  version(slotId: string): string | undefined {
    return this.versions.get(slotId);
  }
}

class MemoryGuard implements IReferenceGuard {
  private readonly live = new Set<string>();
  mark(slotId: string, version: string): void {
    this.live.add(`${slotId}\u0000${version}`);
  }
  clear(slotId: string, version: string): void {
    this.live.delete(`${slotId}\u0000${version}`);
  }
  inUse(slotId: string, version: string): boolean {
    return this.live.has(`${slotId}\u0000${version}`);
  }
}

function registryWithGuard(): { registry: ExtensionRegistry; guard: MemoryGuard; config: MemoryConfig } {
  const config = new MemoryConfig();
  config.versions.set('billing', '1.0.0');
  const guard = new MemoryGuard();
  return { registry: new ExtensionRegistry(config, guard), guard, config };
}

const types = (events: readonly ExtensionUpgradeEvent[]): string[] => events.map((event) => event.type);

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

afterAll(() => releaseReachGuard());

describe('IT-395 · loadExtension release lifecycle', () => {
  it('calls deactivate with the exact context and activation once', async () => {
    const context = createExtensionContext({ host });
    const calls: Array<{ context: unknown; activation: unknown }> = [];
    const activation = { opened: 'pool' };
    const io: Partial<IExtensionIo> = {
      readSource: async () => 'export function activate() {}\n',
      importModule: async () => ({
        activate: () => activation,
        deactivate: (given: unknown, activated: unknown) => {
          calls.push({ context: given, activation: activated });
        },
      }),
    };

    const loaded = await loadExtension('/app/ext/it395.js', context, io);
    expect(loaded.activation).toBe(activation);

    await loaded.dispose();
    await loaded.dispose();

    expect(calls).toEqual([{ context, activation }]);
  });

  it('resolves dispose as a no-op when the module exports no deactivate', async () => {
    const io: Partial<IExtensionIo> = {
      readSource: async () => 'export function activate() {}\n',
      importModule: async () => ({ activate: () => ({ ok: true }) }),
    };

    const loaded = await loadExtension('/app/ext/it395-nodeactivate.js', createExtensionContext({ host }), io);

    expect(loaded.activation).toEqual({ ok: true });
    await expect(loaded.dispose()).resolves.toBeUndefined();
    await expect(loaded.dispose()).resolves.toBeUndefined();
  });

  it('propagates a release failure and still treats the activation as released', async () => {
    let calls = 0;
    const io: Partial<IExtensionIo> = {
      readSource: async () => 'export function activate() {}\n',
      importModule: async () => ({
        activate: () => ({ ok: true }),
        deactivate: async () => {
          calls += 1;
          throw new Error('pool close refused');
        },
      }),
    };

    const loaded = await loadExtension('/app/ext/it395-failing.js', createExtensionContext({ host }), io);

    await expect(loaded.dispose()).rejects.toThrow('pool close refused');
    await expect(loaded.dispose()).resolves.toBeUndefined();
    expect(calls).toBe(1);
  });
});

describe('IT-395 · ExtensionRegistry retiring re-registration', () => {
  it('swaps the leases when the retiring version is registered again', () => {
    const { registry, guard } = registryWithGuard();
    registry.register('billing', '2.0.0');
    guard.mark('billing', '2.0.0');

    expect(registry.register('billing', '1.0.0')).toEqual({
      slotId: 'billing',
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
      state: 'active',
      deferred: true,
    });
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '2.0.0', state: 'retiring' },
      { slotId: 'billing', version: '1.0.0', state: 'active' },
    ]);
    expect(registry.resolve('billing')).toEqual({ slotId: 'billing', version: '1.0.0', state: 'active' });

    guard.clear('billing', '2.0.0');
    expect(registry.retire('billing')).toEqual({ slotId: 'billing', reloaded: true });
    expect(registry.resolve('billing')?.version).toBe('1.0.0');
  });

  it('is not deferred when no reference to the previous active version is live', () => {
    const { registry } = registryWithGuard();
    registry.register('billing', '2.0.0');

    expect(registry.register('billing', '1.0.0')).toEqual({
      slotId: 'billing',
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
      state: 'active',
      deferred: false,
    });
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '2.0.0', state: 'retiring' },
      { slotId: 'billing', version: '1.0.0', state: 'active' },
    ]);
  });

  it('can swap back to the version that was just made retiring without duplicates', () => {
    const { registry } = registryWithGuard();
    registry.register('billing', '2.0.0');
    registry.register('billing', '1.0.0');

    expect(registry.register('billing', '2.0.0')).toEqual({
      slotId: 'billing',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      state: 'active',
      deferred: false,
    });
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '1.0.0', state: 'retiring' },
      { slotId: 'billing', version: '2.0.0', state: 'active' },
    ]);
  });
});

describe('IT-395 · ExtensionUpgradeOrchestrator disposers and entry', () => {
  it('validates a registered disposer key before storing it', () => {
    const { registry } = registryWithGuard();
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });

    expect(() => orchestrator.registerDisposer('', '1.0.0', () => undefined)).toThrow('invalid slotId');
    expect(() => orchestrator.registerDisposer('billing', '', () => undefined)).toThrow('invalid version');
  });

  it('refuses an upgrade without a slot id or version before touching a lease', async () => {
    const { registry } = registryWithGuard();
    let loads = 0;
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        loads += 1;
      },
    });

    await expect(orchestrator.upgrade({ slotId: '', version: '2.0.0' })).rejects.toThrow('invalid slotId');
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '' })).rejects.toThrow('invalid version');
    expect(loads).toBe(0);
    expect(orchestrator.getEvents()).toEqual([]);
    expect(registry.resolve('billing')).toBeUndefined();
    expect(registry.list()).toEqual([]);
  });

  it('does not dispose a disposer keyed by the string "undefined" when no lease is evicted', async () => {
    const { registry } = registryWithGuard();
    const disposed: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    orchestrator.registerDisposer('billing', 'undefined', () => {
      disposed.push('undefined');
    });

    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });

    expect(stats.phase).toBe('completed');
    expect(disposed).toEqual([]);
    expect(types(stats.events)).not.toContain('version_disposed');
  });

  it('passes the declared entry to the loader only when one was supplied', async () => {
    const { registry } = registryWithGuard();
    const calls: unknown[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async (slotId, version, options) => {
        calls.push([slotId, version, options]);
      },
    });

    await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    await orchestrator.upgrade({ slotId: 'billing', version: '3.0.0' }, { entry: '/srv/ext/billing/3/index.js' });

    expect(calls).toEqual([
      ['billing', '2.0.0', undefined],
      ['billing', '3.0.0', { entry: '/srv/ext/billing/3/index.js' }],
    ]);
  });

  it('disposes the previous version from the loader result after the handover', async () => {
    const { registry } = registryWithGuard();
    const disposed: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async (_slotId, version) => ({
        dispose: () => {
          disposed.push(version);
        },
      }),
    });

    await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(disposed).toEqual([]);

    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '3.0.0' });
    expect(disposed).toEqual(['2.0.0']);
    expect(types(stats.events)).toEqual([
      'upgrade_started',
      'version_registered',
      'version_loaded',
      'version_retired',
      'version_disposed',
    ]);
    expect(stats.events[4]!.version).toBe('2.0.0');
    expect(stats).toMatchObject({ phase: 'completed', retired: true });
  });

  it('disposes a boot-registered version once it retires and awaits the release', async () => {
    const { registry } = registryWithGuard();
    let released: string | undefined;
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    orchestrator.registerDisposer('billing', '1.0.0', async () => {
      await Promise.resolve();
      released = '1.0.0';
    });

    const stats = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });

    expect(released).toBe('1.0.0');
    expect(stats.events.at(-1)?.type).toBe('version_disposed');
    expect(stats.events.at(-1)?.version).toBe('1.0.0');
  });

  it('reports a release failure as an event and keeps the handover completed', async () => {
    for (const slot of ['billing', 'ledger']) {
      const config = new MemoryConfig();
      config.versions.set(slot, '1.0.0');
      const registry = new ExtensionRegistry(config);
      const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
      orchestrator.registerDisposer(slot, '1.0.0', () => {
        // eslint-disable-next-line no-throw-literal -- pins the non-Error branch
        throw slot === 'billing' ? new Error('close failed') : 'plain close refusal';
      });

      const stats = await orchestrator.upgrade({ slotId: slot, version: '2.0.0' });

      expect(stats).toMatchObject({ phase: 'completed', loaded: true, retired: true });
      expect(types(stats.events)).toEqual([
        'upgrade_started',
        'version_registered',
        'version_loaded',
        'version_retired',
        'dispose_failed',
      ]);
      expect(stats.events[4]!.details).toStrictEqual({
        reason: slot === 'billing' ? 'close failed' : 'plain close refusal',
      });
    }
  });

  it('releases a boot disposer once even when its version is loaded again without a new one', async () => {
    const { registry } = registryWithGuard();
    const disposed: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
    });
    orchestrator.registerDisposer('billing', '1.0.0', () => {
      disposed.push('boot:1.0.0');
    });

    const first = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(first.phase).toBe('completed');
    expect(disposed).toEqual(['boot:1.0.0']);

    expect((await orchestrator.upgrade({ slotId: 'billing', version: '1.0.0' })).phase).toBe('completed');
    expect(disposed).toEqual(['boot:1.0.0']);

    const third = await orchestrator.upgrade({ slotId: 'billing', version: '3.0.0' });
    expect(third.phase).toBe('completed');
    expect(disposed).toEqual(['boot:1.0.0']);
    expect(types(third.events)).not.toContain('version_disposed');
  });

  it('disposes the retiring version when a third version evicts it', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    const disposed: string[] = [];
    const withinLoad: string[][] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        withinLoad.push([...disposed]);
      },
      retireTimeoutMs: 0,
      sleep: async () => undefined,
    });
    orchestrator.registerDisposer('billing', '1.0.0', () => {
      disposed.push('1.0.0');
    });

    const first = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(first).toMatchObject({ phase: 'retiring', pendingVersion: '1.0.0' });
    expect(disposed).toEqual([]);

    const second = await orchestrator.upgrade({ slotId: 'billing', version: '3.0.0' });

    expect(withinLoad).toEqual([[], ['1.0.0']]);
    expect(disposed).toEqual(['1.0.0']);
    expect(second).toMatchObject({ phase: 'completed', fromVersion: '2.0.0', retired: true });
    expect(types(second.events)).toContain('version_disposed');
    expect(registry.resolve('billing')?.version).toBe('3.0.0');
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '1.0.0', state: 'revoked' },
      { slotId: 'billing', version: '2.0.0', state: 'revoked' },
      { slotId: 'billing', version: '3.0.0', state: 'active' },
    ]);
  });

  it('keeps the boot disposer of a version that becomes active again in a swap back', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    const disposed: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async (_slotId, version) => ({
        dispose: () => {
          disposed.push(`load:${version}`);
        },
      }),
      retireTimeoutMs: 0,
      sleep: async () => undefined,
    });
    orchestrator.registerDisposer('billing', '1.0.0', () => {
      disposed.push('boot:1.0.0');
    });

    const first = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(first).toMatchObject({ phase: 'retiring', pendingVersion: '1.0.0' });
    expect(disposed).toEqual([]);

    const back = await orchestrator.upgrade({ slotId: 'billing', version: '1.0.0' });

    expect(back).toMatchObject({ phase: 'completed', fromVersion: '2.0.0', retired: true });
    expect(disposed).toEqual(['load:2.0.0']);
    expect(registry.resolve('billing')?.version).toBe('1.0.0');
    expect(registry.list()).toEqual([
      { slotId: 'billing', version: '2.0.0', state: 'revoked' },
      { slotId: 'billing', version: '1.0.0', state: 'active' },
    ]);
  });

  it('disposes the retiring version when retire finalizes it after a timeout', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    const disposed: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
      retireTimeoutMs: 0,
      sleep: async () => undefined,
    });
    orchestrator.registerDisposer('billing', '1.0.0', () => {
      disposed.push('1.0.0');
    });

    const pending = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    expect(pending.phase).toBe('retiring');
    expect(disposed).toEqual([]);

    guard.clear('billing', '1.0.0');
    const result = orchestrator.retire('billing', '2.0.0');
    expect(result).toStrictEqual({ slotId: 'billing', retired: true });
    expect(disposed).toEqual(['1.0.0']);

    await flush();
    expect(types(orchestrator.getEvents())).toEqual(['version_retired', 'version_disposed']);
    expect(orchestrator.getEvents()[1]!.version).toBe('1.0.0');
  });

  it('retires only the named slot when another slot also has a retiring lease', async () => {
    const config = new MemoryConfig();
    config.versions.set('alpha', 'a0');
    config.versions.set('billing', 'b0');
    const guard = new MemoryGuard();
    guard.mark('alpha', 'a0');
    guard.mark('billing', 'b0');
    const registry = new ExtensionRegistry(config, guard);
    const disposed: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => undefined,
      retireTimeoutMs: 0,
      sleep: async () => undefined,
    });
    orchestrator.registerDisposer('alpha', 'a0', () => {
      disposed.push('alpha@a0');
    });
    orchestrator.registerDisposer('billing', 'b0', () => {
      disposed.push('billing@b0');
    });

    expect((await orchestrator.upgrade({ slotId: 'alpha', version: 'a1' })).phase).toBe('retiring');
    expect((await orchestrator.upgrade({ slotId: 'billing', version: 'b1' })).phase).toBe('retiring');
    expect(disposed).toEqual([]);

    guard.clear('billing', 'b0');
    const result = orchestrator.retire('billing');
    await flush();

    expect(result).toStrictEqual({ slotId: 'billing', retired: true });
    expect(disposed).toEqual(['billing@b0']);
    expect(types(orchestrator.getEvents())).toEqual(['version_retired', 'version_disposed']);
    expect(orchestrator.getEvents()[1]).toMatchObject({ slotId: 'billing', version: 'b0' });
  });

  it('locates the retiring version past revoked history on the same slot', async () => {
    const { registry, guard } = registryWithGuard();
    guard.mark('billing', '1.0.0');
    guard.mark('billing', '2.0.0');
    const disposed: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async (_slotId, version) => ({
        dispose: () => {
          disposed.push(`load:${version}`);
        },
      }),
      retireTimeoutMs: 0,
      sleep: async () => undefined,
    });

    expect((await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' })).phase).toBe('retiring');
    expect((await orchestrator.upgrade({ slotId: 'billing', version: '3.0.0' })).phase).toBe('retiring');
    expect(disposed).toEqual([]);

    guard.clear('billing', '2.0.0');
    const result = orchestrator.retire('billing');
    await flush();

    expect(result).toStrictEqual({ slotId: 'billing', retired: true });
    expect(disposed).toEqual(['load:2.0.0']);
    expect(types(orchestrator.getEvents())).toEqual(['version_retired', 'version_disposed']);
    expect(orchestrator.getEvents()[1]).toMatchObject({ version: '2.0.0' });
  });

  it('refuses a concurrent upgrade for the same slot and releases the guard afterwards', async () => {
    const config = new MemoryConfig();
    config.versions.set('billing', '1.0.0');
    config.versions.set('ledger', '1.0.0');
    const registry = new ExtensionRegistry(config);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let loads = 0;
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        loads += 1;
        await gate;
      },
    });

    const first = orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '3.0.0' })).rejects.toMatchObject({
      name: 'ExtensionUpgradeError',
      code: 'E_EXTENSION_UPGRADE_IN_PROGRESS',
      slotId: 'billing',
      version: '3.0.0',
      message:
        'E_EXTENSION_UPGRADE_IN_PROGRESS: slot "billing" version "3.0.0" — another upgrade for slot "billing" is already in progress',
    });
    const other = orchestrator.upgrade({ slotId: 'ledger', version: '2.0.0' });
    expect(loads).toBe(2);

    release();
    const [firstStats, otherStats] = await Promise.all([first, other]);
    expect(firstStats).toMatchObject({ phase: 'completed', fromVersion: '1.0.0', retired: true });
    expect(otherStats).toMatchObject({ phase: 'completed', loaded: true, retired: true });

    await expect(orchestrator.upgrade({ slotId: 'billing', version: '3.0.0' })).resolves.toMatchObject({
      phase: 'completed',
      toVersion: '3.0.0',
    });
  });

  it('clears the in-flight guard when the load throws', async () => {
    const { registry } = registryWithGuard();
    let attempt = 0;
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('first load failed');
      },
    });

    await expect(orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' })).rejects.toBeInstanceOf(
      ExtensionUpgradeError,
    );
    await expect(orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' })).resolves.toMatchObject({
      phase: 'completed',
      toVersion: '2.0.0',
    });
  });
});

describe('IT-395 · parseExtensionReleaseManifest', () => {
  it('parses slots sorted by id and resolves each entry beside the manifest', () => {
    const manifest = parseExtensionReleaseManifest(
      JSON.stringify({
        slots: {
          zeta: { version: '2.0.0', entry: 'zeta/index.js' },
          alpha: { version: '1.5.0', entry: 'alpha/index.js' },
          gamma: { version: '3.0.0', entry: '/opt/gamma/index.js' },
        },
      }),
      '/srv/releases/manifest.json',
    );

    expect(Object.keys(manifest.slots)).toEqual(['alpha', 'gamma', 'zeta']);
    expect(manifest.slots['alpha']).toEqual({ version: '1.5.0', entry: '/srv/releases/alpha/index.js' });
    expect(manifest.slots['gamma']).toEqual({ version: '3.0.0', entry: '/opt/gamma/index.js' });
    expect(manifest.slots['zeta']).toEqual({ version: '2.0.0', entry: '/srv/releases/zeta/index.js' });
  });

  it('accepts an empty slots object', () => {
    expect(parseExtensionReleaseManifest('{"slots":{}}', '/srv/manifest.json')).toEqual({ slots: {} });
  });

  it.each([
    ['not json', '{'],
    ['an array', '[]'],
    ['a null object', 'null'],
    ['no slots object', JSON.stringify({ releases: {} })],
    ['slots is an array', JSON.stringify({ slots: [] })],
  ])('rejects %s as invalid', (_label, text) => {
    expect(() => parseExtensionReleaseManifest(text, '/srv/manifest.json')).toThrow(ExtensionReleaseManifestError);
    try {
      parseExtensionReleaseManifest(text, '/srv/manifest.json');
    } catch (error) {
      const failure = error as ExtensionReleaseManifestError;
      expect(failure).toBeInstanceOf(ExtensionReleaseManifestError);
      expect(failure.name).toBe('ExtensionReleaseManifestError');
      expect(failure.code).toBe('E_EXTENSION_MANIFEST_INVALID');
      expect(failure.path).toBe('/srv/manifest.json');
      if (text === '{') {
        expect(
          failure.message.startsWith('E_EXTENSION_MANIFEST_INVALID: /srv/manifest.json — is not valid JSON ('),
        ).toBe(true);
        expect(failure.cause).toBeInstanceOf(SyntaxError);
      } else {
        expect(failure.message).toBe(
          'E_EXTENSION_MANIFEST_INVALID: /srv/manifest.json — must be a JSON object with a "slots" object',
        );
        expect('cause' in failure).toBe(false);
      }
    }
  });

  it('names an empty slot id in the invalid manifest error', () => {
    try {
      parseExtensionReleaseManifest(
        JSON.stringify({ slots: { '': { version: '1.0.0', entry: 'a.js' } } }),
        '/srv/m.json',
      );
      expect.unreachable('an empty slot id must be rejected');
    } catch (error) {
      const failure = error as ExtensionReleaseManifestError;
      expect(failure.message).toBe('E_EXTENSION_MANIFEST_INVALID: /srv/m.json — contains an empty slot id');
      expect(failure.code).toBe('E_EXTENSION_MANIFEST_INVALID');
      expect('cause' in failure).toBe(false);
    }
  });

  it.each([
    ['missing release', { billing: null }],
    ['missing version', { billing: { entry: 'a.js' } }],
    ['empty version', { billing: { version: '', entry: 'a.js' } }],
    ['non-string version', { billing: { version: 2, entry: 'a.js' } }],
    ['missing entry', { billing: { version: '1.0.0' } }],
    ['empty entry', { billing: { version: '1.0.0', entry: '' } }],
    ['null entry', { billing: { version: '1.0.0', entry: null } }],
  ])('rejects a slot with %s', (_label, slots) => {
    expect(() => parseExtensionReleaseManifest(JSON.stringify({ slots }), '/srv/manifest.json')).toThrow(
      ExtensionReleaseManifestError,
    );
    try {
      parseExtensionReleaseManifest(JSON.stringify({ slots }), '/srv/manifest.json');
    } catch (error) {
      const failure = error as ExtensionReleaseManifestError;
      expect(failure.message).toBe(
        'E_EXTENSION_MANIFEST_INVALID: /srv/manifest.json — slot "billing" must have non-empty string "version" and "entry" fields',
      );
      expect(failure.path).toBe('/srv/manifest.json');
    }
  });
});

describe('IT-395 · ExtensionReleaseWatcher', () => {
  function harness(
    initial: string,
    options: { manifest?: string; intervalMs?: number; load?: () => Promise<void> } = {},
  ) {
    const config = new MemoryConfig();
    config.versions.set('billing', '1.0.0');
    const registry = new ExtensionRegistry(config);
    const loads: Array<{ slotId: string; version: string; entry?: string }> = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async (slotId, version, loadOptions) => {
        loads.push({ slotId, version, ...(loadOptions?.entry === undefined ? {} : { entry: loadOptions.entry }) });
        if (options.load) await options.load();
      },
    });
    let text = initial;
    let reads = 0;
    const readFile = async (path: string): Promise<string> => {
      expect(path).toBe(options.manifest ?? '/srv/releases/manifest.json');
      reads += 1;
      return text;
    };
    const events: string[] = [];
    const watcher = new ExtensionReleaseWatcher({
      manifest: options.manifest ?? '/srv/releases/manifest.json',
      registry,
      orchestrator,
      readFile,
      ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
      onChange: (event) => {
        events.push(event.type);
      },
    });
    return {
      registry,
      loads,
      watcher,
      events,
      setText: (next: string) => {
        text = next;
      },
      reads: () => reads,
      initial,
    };
  }

  it('starts a manifest, applies the changed slot with its entry and records events', async () => {
    const h = harness(JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }));

    const result = await h.watcher.start();

    expect(result).toMatchObject({ path: '/srv/releases/manifest.json', changed: true });
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({
      slotId: 'billing',
      version: '2.0.0',
      entry: '/srv/releases/billing/2.js',
      action: 'upgraded',
      phase: 'completed',
    });
    expect(h.loads).toEqual([{ slotId: 'billing', version: '2.0.0', entry: '/srv/releases/billing/2.js' }]);
    expect(h.registry.resolve('billing')?.version).toBe('2.0.0');
    expect(h.events).toEqual(['manifest_applied', 'slot_upgraded']);
    expect(h.watcher.isRunning()).toBe(true);
    expect(h.watcher.getEvents().map((event) => event.type)).toEqual(['manifest_applied', 'slot_upgraded']);
    expect(h.watcher.getEvents()[0]!.details).toEqual({
      path: '/srv/releases/manifest.json',
      slots: ['billing'],
    });
    expect(h.watcher.getEvents()[1]).toMatchObject({ slotId: 'billing', version: '2.0.0' });
    const [appliedEvent, upgradedEvent] = h.watcher.getEvents();
    expect(Object.keys(appliedEvent!)).toEqual(['type', 'timestamp', 'details']);
    expect(Object.keys(upgradedEvent!)).toEqual(['type', 'timestamp', 'slotId', 'version', 'details']);
    expect(upgradedEvent!.details).toEqual({ phase: 'completed' });

    h.watcher.stop();
    h.watcher.stop();
    expect(h.watcher.isRunning()).toBe(false);
  });

  it('skips a poll whose manifest text was already applied unless forced', async () => {
    const h = harness(JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }));
    await h.watcher.start();
    const readsAfterStart = h.reads();

    expect(await h.watcher.refresh()).toEqual({
      path: '/srv/releases/manifest.json',
      changed: false,
      outcomes: [],
    });
    expect(h.loads).toHaveLength(1);

    const forced = await h.watcher.refresh(true);
    expect(forced.changed).toBe(true);
    expect(forced.outcomes[0]).toMatchObject({
      action: 'skipped',
      reason: 'already-active',
      version: '2.0.0',
    });
    expect(h.loads).toHaveLength(1);
    expect(h.events.at(-1)).toBe('slot_skipped');
    const skippedEvent = h.watcher.getEvents().at(-1)!;
    expect(skippedEvent).toMatchObject({ slotId: 'billing', version: '2.0.0' });
    expect(skippedEvent.details).toEqual({ reason: 'already-active' });
    expect(h.reads()).toBeGreaterThan(readsAfterStart);
    h.watcher.stop();
  });

  it('records a failed slot, leaves the previous version active and retries only when forced', async () => {
    let failing = true;
    const h = harness(JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }), {
      load: async () => {
        if (failing) throw new Error('module refused');
      },
    });

    const first = await h.watcher.start();
    expect(first.outcomes[0]).toMatchObject({
      slotId: 'billing',
      version: '2.0.0',
      action: 'failed',
      reason: 'E_EXTENSION_LOAD_FAILED: slot "billing" version "2.0.0" — module refused',
    });
    expect(h.events).toEqual(['manifest_applied', 'slot_failed']);
    const failedEvent = h.watcher.getEvents().at(-1)!;
    expect(failedEvent).toMatchObject({ slotId: 'billing', version: '2.0.0' });
    expect(failedEvent.details).toEqual({ reason: first.outcomes[0]!.reason });
    expect(h.registry.resolve('billing')?.version).toBe('1.0.0');

    expect((await h.watcher.refresh()).changed).toBe(false);
    expect(h.loads).toHaveLength(1);

    failing = false;
    const retried = await h.watcher.refresh(true);
    expect(retried.outcomes[0]).toMatchObject({ action: 'upgraded', phase: 'completed' });
    expect(h.registry.resolve('billing')?.version).toBe('2.0.0');
    expect(h.loads).toHaveLength(2);
    h.watcher.stop();
  });

  it('records a non-Error failure reason from the loader', async () => {
    const h = harness(JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }), {
      load: async () => {
        // eslint-disable-next-line no-throw-literal -- pins the non-Error branch
        throw 'plain refusal';
      },
    });

    const result = await h.watcher.refresh();
    expect(result.outcomes[0]!.reason).toContain('plain refusal');
    expect(h.events).toEqual(['manifest_applied', 'slot_failed']);
  });

  it('rejects an unreadable manifest without starting the timer', async () => {
    const readFile = async (): Promise<string> => {
      throw new Error('ENOENT');
    };
    const registry = new ExtensionRegistry(new MemoryConfig());
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    const events: string[] = [];
    const watcher = new ExtensionReleaseWatcher({
      manifest: '/srv/releases/missing.json',
      registry,
      orchestrator,
      readFile,
      onChange: (event) => events.push(event.type),
    });

    const failure = await watcher.start().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExtensionReleaseManifestError);
    const error = failure as ExtensionReleaseManifestError;
    expect(error.code).toBe('E_EXTENSION_MANIFEST_UNREADABLE');
    expect(error.path).toBe('/srv/releases/missing.json');
    expect(error.message).toBe(
      'E_EXTENSION_MANIFEST_UNREADABLE: /srv/releases/missing.json — could not be read (ENOENT)',
    );
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toBe('ENOENT');
    expect(watcher.isRunning()).toBe(false);
    expect(events).toEqual(['manifest_rejected']);
    const rejected = watcher.getEvents()[0]!;
    expect(rejected.details).toEqual({
      path: '/srv/releases/missing.json',
      code: 'E_EXTENSION_MANIFEST_UNREADABLE',
      reason: error.message,
    });
    expect(Object.keys(rejected)).toEqual(['type', 'timestamp', 'details']);
  });

  it('rejects invalid JSON, records the rejection and applies a corrected manifest later', async () => {
    const h = harness('{ not json');

    const failure = await h.watcher.refresh().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExtensionReleaseManifestError);
    const error = failure as ExtensionReleaseManifestError;
    expect(error.code).toBe('E_EXTENSION_MANIFEST_INVALID');
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(
      error.message.startsWith('E_EXTENSION_MANIFEST_INVALID: /srv/releases/manifest.json — is not valid JSON ('),
    ).toBe(true);
    expect(h.events).toEqual(['manifest_rejected']);
    const rejected = h.watcher.getEvents()[0]!;
    expect(rejected).toMatchObject({ type: 'manifest_rejected' });
    expect(rejected.details).toEqual({
      path: '/srv/releases/manifest.json',
      code: 'E_EXTENSION_MANIFEST_INVALID',
      reason: error.message,
    });
    expect(Object.keys(rejected)).toEqual(['type', 'timestamp', 'details']);
    expect(h.registry.resolve('billing')).toBeUndefined();
    expect(h.registry.configuredVersion('billing')).toBe('1.0.0');

    h.setText(JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }));
    const result = await h.watcher.refresh();
    expect(result.outcomes[0]).toMatchObject({ action: 'upgraded', phase: 'completed' });
    expect(h.events).toEqual(['manifest_rejected', 'manifest_applied', 'slot_upgraded']);
  });

  it('serializes concurrent refresh calls in arrival order', async () => {
    const config = new MemoryConfig();
    config.versions.set('billing', '1.0.0');
    const registry = new ExtensionRegistry(config);
    const loads: string[] = [];
    const orchestrator = new ExtensionUpgradeOrchestrator({
      registry,
      load: async (_slotId, version) => {
        loads.push(version);
      },
    });
    const texts = [
      JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'a.js' } } }),
      JSON.stringify({ slots: { billing: { version: '3.0.0', entry: 'b.js' } } }),
    ];
    let readIndex = 0;
    let releaseSecond!: () => void;
    const secondReadGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const readFile = async (): Promise<string> => {
      const index = Math.min(readIndex, texts.length - 1);
      readIndex += 1;
      if (index === 1) await secondReadGate;
      return texts[index]!;
    };
    const watcher = new ExtensionReleaseWatcher({
      manifest: '/srv/concurrent.json',
      registry,
      orchestrator,
      readFile,
    });

    const first = watcher.refresh();
    const second = watcher.refresh();
    releaseSecond();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.outcomes[0]).toMatchObject({ version: '2.0.0', action: 'upgraded' });
    expect(secondResult.outcomes[0]).toMatchObject({ version: '3.0.0', action: 'upgraded' });
    expect(loads).toEqual(['2.0.0', '3.0.0']);
    expect(registry.resolve('billing')?.version).toBe('3.0.0');
  });

  it('reads the manifest from disk with the default reader', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'it395-watcher-'));
    try {
      const manifest = join(dir, 'manifest.json');
      writeFileSync(manifest, JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }));
      const config = new MemoryConfig();
      config.versions.set('billing', '1.0.0');
      const registry = new ExtensionRegistry(config);
      const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
      const watcher = new ExtensionReleaseWatcher({ manifest, registry, orchestrator });

      const result = await watcher.refresh();

      expect(result.changed).toBe(true);
      expect(result.outcomes[0]).toMatchObject({
        slotId: 'billing',
        version: '2.0.0',
        entry: join(dir, 'billing/2.js'),
        action: 'upgraded',
      });
      expect(registry.resolve('billing')?.version).toBe('2.0.0');

      const eventsAfterApply = watcher.getEvents().length;
      const second = await watcher.refresh();
      expect(second).toEqual({ path: manifest, changed: false, outcomes: [] });
      expect(watcher.getEvents()).toHaveLength(eventsAfterApply);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a non-Error manifest read failure by its own text', async () => {
    const readFile = async (): Promise<string> => {
      // eslint-disable-next-line no-throw-literal -- pins the non-Error branch
      throw 'disk said no';
    };
    const registry = new ExtensionRegistry(new MemoryConfig());
    const orchestrator = new ExtensionUpgradeOrchestrator({ registry, load: async () => undefined });
    const watcher = new ExtensionReleaseWatcher({
      manifest: '/srv/releases/unreadable.json',
      registry,
      orchestrator,
      readFile,
    });

    const failure = await watcher.refresh().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExtensionReleaseManifestError);
    const error = failure as ExtensionReleaseManifestError;
    expect(error.code).toBe('E_EXTENSION_MANIFEST_UNREADABLE');
    expect(error.message).toBe(
      'E_EXTENSION_MANIFEST_UNREADABLE: /srv/releases/unreadable.json — could not be read (disk said no)',
    );
    expect(error.cause).toBe('disk said no');
  });

  it('records a non-Error orchestrator failure by its own text', async () => {
    const registry = new ExtensionRegistry(new MemoryConfig());
    const watcher = new ExtensionReleaseWatcher({
      manifest: '/srv/releases/non-error.json',
      registry,
      orchestrator: {
        upgrade: async () => {
          // eslint-disable-next-line no-throw-literal -- pins the non-Error branch
          throw 'orchestrator refused';
        },
      } as unknown as ExtensionUpgradeOrchestrator,
      readFile: async () => JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }),
    });

    const result = await watcher.refresh();

    expect(result.outcomes[0]).toMatchObject({ action: 'failed', reason: 'orchestrator refused' });
  });

  it('polls the manifest on the configured interval and does not duplicate timers', async () => {
    vi.useFakeTimers();
    try {
      const h = harness(JSON.stringify({ slots: { billing: { version: '2.0.0', entry: 'billing/2.js' } } }), {
        intervalMs: 20,
      });

      await h.watcher.start();
      expect(vi.getTimerCount()).toBe(1);
      expect(h.loads).toHaveLength(1);
      await h.watcher.start();
      expect(vi.getTimerCount()).toBe(1);
      expect(h.loads).toHaveLength(1);

      h.setText(JSON.stringify({ slots: { billing: { version: '3.0.0', entry: 'billing/3.js' } } }));
      await vi.advanceTimersByTimeAsync(20);

      expect(h.loads).toHaveLength(2);
      expect(h.loads[1]).toMatchObject({ version: '3.0.0', entry: '/srv/releases/billing/3.js' });

      h.setText('{ broken');
      await vi.advanceTimersByTimeAsync(20);
      expect(h.events.at(-1)).toBe('manifest_rejected');
      expect(h.registry.resolve('billing')?.version).toBe('3.0.0');

      h.watcher.stop();
      expect(h.watcher.isRunning()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clamps the interval to 1 ms and defaults it to 500 ms', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      const clamped = harness(JSON.stringify({ slots: {} }), { intervalMs: 0 });
      await clamped.watcher.start();
      expect(setSpy).toHaveBeenLastCalledWith(expect.any(Function), 1);
      clamped.watcher.stop();

      const fallback = harness(JSON.stringify({ slots: {} }));
      await fallback.watcher.start();
      expect(setSpy).toHaveBeenLastCalledWith(expect.any(Function), 500);
      fallback.watcher.stop();
    } finally {
      setSpy.mockRestore();
    }
  });

  it('tolerates a timer handle without unref', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(7 as unknown as ReturnType<typeof setInterval>);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
    try {
      const h = harness(JSON.stringify({ slots: {} }));
      await expect(h.watcher.start()).resolves.toMatchObject({ changed: true });
      expect(h.watcher.isRunning()).toBe(true);
      expect(setSpy).toHaveBeenCalledTimes(1);
      h.watcher.stop();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(clearSpy).toHaveBeenCalledWith(7);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('clears only the timer it installed', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    try {
      const h = harness(JSON.stringify({ slots: {} }));
      h.watcher.stop();
      expect(clearSpy).not.toHaveBeenCalled();
      await h.watcher.start();
      h.watcher.stop();
      h.watcher.stop();
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearSpy.mockRestore();
    }
  });
});
