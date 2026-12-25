/**
 * IT-396 — the extension lifecycle manager.
 *
 * The manager is driven against real ESM modules written into temporary
 * install directories and imported through the real loader guard, so the hook
 * order, the resource scopes and the failure cleanup are observed on real
 * module namespaces rather than a stubbed module object. A small fixture
 * downloader records what was asked of it and writes a module whose hooks log
 * into a process-global log and follow a per-case plan.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { createExtensionContext } from '../ExtensionContext.js';
import {
  ExtensionDownloadError,
  type ExtensionDownloader,
  type ExtensionFetch,
  type ExtensionPackageRef,
  type ExtensionDownloadOptions,
  type DownloadedExtension,
} from '../ExtensionDownloader.js';
import { ExtensionLifecycleError, ExtensionLifecycleManager } from '../ExtensionLifecycleManager.js';
import type { ExtensionLifecycleErrorCode, ExtensionLifecycleEventType } from '../ExtensionLifecycleManager.js';
import { ExtensionResourceTracker } from '../ExtensionResourceTracker.js';
import {
  ExtensionRolloutCoordinator,
  ExtensionRolloutError,
  type ExtensionRolloutVerdict,
} from '../ExtensionRolloutCoordinator.js';
import { ExtensionLoadError } from '../ExtensionContext.js';
import { releaseReachGuard } from '../reach-guard.js';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'it396-lifecycle-'));
  roots.push(directory);
  return directory;
}

afterAll(async () => {
  releaseReachGuard();
  for (const directory of roots) await rm(directory, { recursive: true, force: true });
});

interface Plan {
  readonly fail?: readonly string[];
  readonly failRelease?: readonly string[];
  readonly resources?: Readonly<Record<string, readonly (string | { readonly name: string; readonly kind: string })[]>>;
}

function resetLog(): string[] {
  const log: string[] = [];
  (globalThis as Record<string, unknown>)['__it396Log'] = log;
  (globalThis as Record<string, unknown>)['__it396Plan'] = {};
  return log;
}

function logOf(): string[] {
  return ((globalThis as Record<string, unknown>)['__it396Log'] as string[] | undefined) ?? [];
}

function planOf(plan: Plan): void {
  (globalThis as Record<string, unknown>)['__it396Plan'] = plan;
}

/** The module source the fixture downloader writes for each version. */
function moduleSource(version: string, slot: string): string {
  return `const VERSION = ${JSON.stringify(version)};
const SLOT = ${JSON.stringify(slot)};
const state = () => globalThis.__it396Plan ?? {};
const log = (line) => { (globalThis.__it396Log ??= []).push(line); };
const key = (hook) => hook + '@' + VERSION;
const check = (hook) => {
  const fails = state().fail ?? [];
  if (fails.includes(hook) || fails.includes(key(hook))) throw new Error('hook failed: ' + key(hook));
};
const track = (phase, scope) => {
  const entries = (state().resources ?? {})[phase] ?? [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    const kind = typeof entry === 'string' ? (phase === 'load' ? 'pool' : 'timer') : entry.kind;
    scope.resources.register({
      name,
      kind,
      release: () => {
        const releaseKey = phase + ':' + name + '@' + VERSION;
        log('release:' + releaseKey);
        if ((state().failRelease ?? []).includes(releaseKey)) throw new Error('release failed: ' + releaseKey);
      },
    });
  }
};
const need = (value, label) => { if (!value) throw new Error('missing ' + label); };
const checkContext = (context) => { need(context && context.host, 'context'); };
const checkScope = (scope, phase) => {
  need(scope && scope.resources, 'scope');
  if (scope.phase !== phase) throw new Error('wrong scope phase ' + scope.phase);
  if (scope.slotId !== SLOT || scope.version !== VERSION) throw new Error('wrong scope target');
};
const checkActivation = (activation) => { need(activation && activation.version === VERSION, 'activation'); };
export async function beforeLoad(context, scope) { checkContext(context); checkScope(scope, 'load'); check('beforeLoad'); log(key('beforeLoad')); track('load', scope); }
export async function load(context, scope) { checkContext(context); checkScope(scope, 'load'); check('load'); log(key('load')); return { version: VERSION, slot: SLOT }; }
export async function afterLoad(context, scope, loaded) { checkContext(context); checkScope(scope, 'load'); need(loaded && loaded.version === VERSION, 'loaded'); check('afterLoad'); log(key('afterLoad') + ':' + loaded.version); }
export async function beforeStart(context, scope) { checkContext(context); checkScope(scope, 'start'); check('beforeStart'); log(key('beforeStart')); track('start', scope); }
export function activate(context) { checkContext(context); check('activate'); log(key('activate')); return { version: VERSION }; }
export async function afterStart(context, scope, activation) { checkContext(context); checkScope(scope, 'start'); checkActivation(activation); check('afterStart'); log(key('afterStart') + ':' + activation.version); }
export async function beforeStop(context, scope, activation) { checkContext(context); checkScope(scope, 'start'); checkActivation(activation); check('beforeStop'); log(key('beforeStop') + ':' + activation.version); }
export async function deactivate(context, activation) { checkContext(context); log(key('deactivate') + ':' + (activation && activation.version)); checkActivation(activation); check('deactivate'); }
export async function afterStop(context, scope) { checkContext(context); checkScope(scope, 'start'); check('afterStop'); log(key('afterStop')); }
export async function beforeUnload(context, scope) { checkContext(context); checkScope(scope, 'load'); check('beforeUnload'); log(key('beforeUnload')); }
export async function unload(context, scope) { checkContext(context); checkScope(scope, 'load'); check('unload'); log(key('unload')); }
export async function afterUnload(context, scope) { checkContext(context); checkScope(scope, 'load'); check('afterUnload'); log(key('afterUnload')); }
`;
}

class FixtureDownloader implements ExtensionDownloader {
  readonly downloads: ExtensionPackageRef[] = [];
  readonly removed: string[] = [];
  readonly failFor = new Set<string>();
  failRemove: Error | undefined;
  readonly sources = new Map<string, string>();

  async download(ref: ExtensionPackageRef, options: ExtensionDownloadOptions): Promise<DownloadedExtension> {
    this.downloads.push(ref);
    if (this.failFor.has(`${ref.slotId}@${ref.version}`) || this.failFor.has(ref.version)) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_PACKAGE_NOT_FOUND',
        `the registry has no package "${ref.packageName ?? ref.slotId}@${ref.version}"`,
      );
    }
    const directory = join(options.rootDirectory, ref.slotId, ref.version);
    await mkdir(directory, { recursive: true });
    const source =
      this.sources.get(`${ref.slotId}@${ref.version}`) ??
      this.sources.get(ref.version) ??
      moduleSource(ref.version, ref.slotId);
    await writeFile(join(directory, 'index.mjs'), source, 'utf8');
    return {
      slotId: ref.slotId,
      version: ref.version,
      packageName: ref.packageName ?? ref.slotId,
      directory,
      entry: join(directory, 'index.mjs'),
    };
  }

  async remove(directory: string): Promise<void> {
    this.removed.push(directory);
    if (this.failRemove !== undefined) throw this.failRemove;
    await rm(directory, { recursive: true, force: true });
  }
}

interface Harness {
  readonly manager: ExtensionLifecycleManager;
  readonly downloader: FixtureDownloader;
  readonly context: ReturnType<typeof createExtensionContext>;
  readonly rootDirectory: string;
}

async function harness(options: { readonly nodeId?: string; readonly now?: () => number } = {}): Promise<Harness> {
  const rootDirectory = await makeRoot();
  const context = createExtensionContext({ host: { name: 'it-396-host', version: '3.4.0' } });
  const downloader = new FixtureDownloader();
  const manager = new ExtensionLifecycleManager({
    nodeId: options.nodeId ?? 'node-1',
    context,
    rootDirectory,
    downloader,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { manager, downloader, context, rootDirectory };
}

async function rejection(promise: Promise<unknown>): Promise<ExtensionLifecycleError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ExtensionLifecycleError);
    const lifecycle = error as ExtensionLifecycleError;
    expect(lifecycle.name).toBe('ExtensionLifecycleError');
    return lifecycle;
  }
  throw new Error('expected a lifecycle refusal');
}

async function codeOf(promise: Promise<unknown>): Promise<ExtensionLifecycleErrorCode> {
  return (await rejection(promise)).code;
}

async function failed(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

function eventTypes(events: readonly { readonly type: string }[]): ExtensionLifecycleEventType[] {
  return events.map((event) => event.type as ExtensionLifecycleEventType);
}

beforeEach(() => {
  resetLog();
});

describe('ExtensionLifecycleManager defaults and observation', () => {
  it('starts empty and exposes nodeId, snapshots, resources, events and rollouts', async () => {
    const { manager } = await harness();
    expect(manager.nodeId).toBe('node-1');
    expect(manager.snapshot('billing')).toBeNull();
    expect(manager.list()).toEqual([]);
    expect(manager.resources()).toEqual([]);
    expect(manager.events()).toEqual([]);
    expect(manager.rollout('billing', '1.0.0')).toBeNull();
    expect(manager.rollouts()).toEqual([]);
  });

  it('constructs the default npm downloader from registries and its fetch', async () => {
    const rootDirectory = await makeRoot();
    const context = createExtensionContext({ host: { name: 'defaults', version: '1.0.0' } });
    // Constructing without a fetch or a default registry is valid.
    const manager = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      registries: [{ url: 'https://registry.example' }],
    });
    expect(manager.list()).toEqual([]);
    expect(() => new ExtensionLifecycleManager({ nodeId: 'node-1', context, rootDirectory })).toThrow(
      /at least one npm registry/,
    );

    const called: string[] = [];
    const withFetch = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      registries: [{ name: 'primary', url: 'https://registry.example' }],
      defaultRegistry: 'primary',
      fetch: async (url) => {
        called.push(url);
        return {
          status: 404,
          ok: false,
          json: async () => ({}),
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      },
    });
    await expect(withFetch.install('billing', { version: '1.0.0' })).rejects.toMatchObject({
      code: 'E_EXTENSION_PACKAGE_NOT_FOUND',
    });
    expect(called).toEqual(['https://registry.example/billing']);
  });

  it('wires the default downloader into install and reports the package refusal', async () => {
    const rootDirectory = await makeRoot();
    const context = createExtensionContext({ host: { name: 'defaults', version: '1.0.0' } });
    const manager = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      registries: [{ url: 'https://registry.example' }],
      fetch: async () => ({
        status: 404,
        ok: false,
        json: async () => ({}),
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
    });
    try {
      await manager.install('billing', { version: '1.0.0' });
      throw new Error('expected the install to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionDownloadError);
      expect((error as ExtensionDownloadError).code).toBe('E_EXTENSION_PACKAGE_NOT_FOUND');
    }
    const snapshot = manager.snapshot('billing')!;
    expect(snapshot).toStrictEqual({
      slotId: 'billing',
      state: 'absent',
      installedVersions: [],
      resources: [],
      busy: false,
    });
    const events = manager.events();
    expect(eventTypes(events)).toEqual(['install_started', 'install_failed']);
    expect(events[1]!.details).toStrictEqual({
      reason: 'the registry has no package "billing"',
    });
  });

  it('uses injected now, tracker, io and coordinator', async () => {
    const rootDirectory = await makeRoot();
    const context = createExtensionContext({ host: { name: 'injected', version: '1.0.0' } });
    const tracker = new ExtensionResourceTracker();
    const coordinator = new ExtensionRolloutCoordinator();
    const manager = new ExtensionLifecycleManager({
      nodeId: 'node-9',
      context,
      rootDirectory,
      downloader: new FixtureDownloader(),
      tracker,
      coordinator,
      now: () => 42,
      io: {},
    });
    expect(manager.resources()).toEqual([]);
    expect(manager.rollouts()).toEqual([]);
    // A lifecycle event carries the injected clock.
    await manager.install('billing', { version: '1.0.0' }).catch(() => undefined);
    const withInjections = new ExtensionLifecycleManager({
      nodeId: 'node-9',
      context,
      rootDirectory: await makeRoot(),
      downloader: new FixtureDownloader(),
      tracker: new ExtensionResourceTracker({ now: () => 7 }),
      now: () => 99,
      io: {},
    });
    await withInjections.install('billing', { version: '1.0.0' });
    expect(withInjections.events()[0]).toMatchObject({ type: 'install_started', timestamp: 99, nodeId: 'node-9' });
  });

  it('builds a default tracker with and without an injected clock', async () => {
    const context = createExtensionContext({ host: { name: 'clock', version: '1.0.0' } });
    const fixed = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory: await makeRoot(),
      downloader: new FixtureDownloader(),
      now: () => 1234,
    });
    await fixed.install('billing', { version: '1.0.0' });
    planOf({ resources: { load: ['pool'] } });
    await fixed.load('billing', '1.0.0');
    expect(fixed.resources('billing', '1.0.0')).toEqual([
      { name: 'pool', kind: 'pool', phase: 'load', registeredAt: 1234, version: '1.0.0' },
    ]);
    expect(fixed.list()[0]!.resources).toHaveLength(1);

    const defaulted = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory: await makeRoot(),
      downloader: new FixtureDownloader(),
    });
    await defaulted.install('billing', { version: '1.0.0' });
    planOf({ resources: { load: ['pool'] } });
    await defaulted.load('billing', '1.0.0');
    expect(defaulted.resources('billing', '1.0.0')[0]!.registeredAt).toBeGreaterThan(0);
  });
});

describe('ExtensionLifecycleManager install and full lifecycle', () => {
  it('installs a version, forwards optional fields, and is idempotent on replay', async () => {
    const { manager, downloader } = await harness();
    const snapshot = await manager.install('billing', {
      version: '1.0.0',
      packageName: '@agentix-e/billing',
      registry: 'primary',
      entry: 'dist/index.js',
    });
    expect(snapshot).toStrictEqual({
      slotId: 'billing',
      state: 'installed',
      version: '1.0.0',
      installedVersions: ['1.0.0'],
      resources: [],
      busy: false,
    });
    expect(downloader.downloads).toEqual([
      {
        slotId: 'billing',
        version: '1.0.0',
        packageName: '@agentix-e/billing',
        registry: 'primary',
        entry: 'dist/index.js',
      },
    ]);
    expect(eventTypes(manager.events())).toEqual(['install_started', 'installed']);
    expect(manager.events()[1]).toStrictEqual({
      type: 'installed',
      timestamp: expect.any(Number),
      slotId: 'billing',
      version: '1.0.0',
      nodeId: 'node-1',
      details: {
        directory: expect.stringContaining(join('billing', '1.0.0')),
        packageName: '@agentix-e/billing',
      },
    });

    const again = await manager.install('billing', { version: '1.0.0' });
    expect(again).toEqual(snapshot);
    expect(downloader.downloads).toHaveLength(1);
    expect(eventTypes(manager.events())).toEqual(['install_started', 'installed']);

    // A minimal request forwards only the fields it carries.
    await manager.install('billing', { version: '1.1.0' });
    expect(downloader.downloads[1]).toStrictEqual({ slotId: 'billing', version: '1.1.0' });
    expect(manager.snapshot('billing')!.installedVersions).toEqual(['1.0.0', '1.1.0']);
  });

  it('reports an install failure and keeps the slot absent', async () => {
    const { manager, downloader } = await harness();
    downloader.failFor.add('1.0.0');
    const error = await failed(manager.install('billing', { version: '1.0.0' }));
    expect(error).toBeInstanceOf(ExtensionDownloadError);
    expect((error as ExtensionDownloadError).code).toBe('E_EXTENSION_PACKAGE_NOT_FOUND');
    const snapshot = manager.snapshot('billing')!;
    expect(snapshot.state).toBe('absent');
    expect(eventTypes(manager.events())).toEqual(['install_started', 'install_failed']);
  });

  it('runs load, start, stop and unload hooks in order and tracks resources per phase', async () => {
    const { manager } = await harness();
    const log = resetLog();
    planOf({ resources: { load: ['pool'], start: [{ name: 'timer', kind: 'timer' }] } });
    await manager.install('billing', { version: '1.0.0' });

    const loaded = await manager.load('billing', '1.0.0');
    expect(loaded.state).toBe('loaded');
    expect(loaded.version).toBe('1.0.0');
    expect(loaded.standbyVersion).toBe('1.0.0');
    expect(loaded.activeVersion).toBeUndefined();
    expect(loaded.resources).toEqual([
      { name: 'pool', kind: 'pool', phase: 'load', registeredAt: expect.any(Number), version: '1.0.0' },
    ]);
    expect(log).toEqual(['beforeLoad@1.0.0', 'load@1.0.0', 'afterLoad@1.0.0:1.0.0']);

    // Loading again is a no-op.
    await expect(manager.load('billing', '1.0.0')).resolves.toEqual(loaded);
    expect(log).toHaveLength(3);

    const active = await manager.start('billing', '1.0.0');
    expect(active.state).toBe('active');
    expect(active.activeVersion).toBe('1.0.0');
    expect(active.standbyVersion).toBe('1.0.0');
    expect(active.resources.map((resource) => `${resource.phase}:${resource.name}`)).toEqual([
      'load:pool',
      'start:timer',
    ]);
    expect(log.slice(3)).toEqual(['beforeStart@1.0.0', 'activate@1.0.0', 'afterStart@1.0.0:1.0.0']);

    // Starting an active version is a no-op.
    await expect(manager.start('billing', '1.0.0')).resolves.toEqual(active);
    expect(log).toHaveLength(6);

    const stopped = await manager.stop('billing', '1.0.0');
    expect(stopped.state).toBe('loaded');
    expect(stopped.activeVersion).toBeUndefined();
    expect(stopped.standbyVersion).toBe('1.0.0');
    expect(stopped.resources.map((resource) => resource.name)).toEqual(['pool']);
    expect(log.slice(6)).toEqual([
      'beforeStop@1.0.0:1.0.0',
      'deactivate@1.0.0:1.0.0',
      'afterStop@1.0.0',
      'release:start:timer@1.0.0',
    ]);

    // Stopping an already stopped version is a no-op.
    await expect(manager.stop('billing', '1.0.0')).resolves.toEqual(stopped);
    expect(log).toHaveLength(10);

    const unloaded = await manager.unload('billing', '1.0.0');
    expect(unloaded.state).toBe('installed');
    expect(unloaded.standbyVersion).toBeUndefined();
    expect(unloaded.resources).toEqual([]);
    expect(log.slice(10)).toEqual([
      'beforeUnload@1.0.0',
      'unload@1.0.0',
      'afterUnload@1.0.0',
      'release:load:pool@1.0.0',
    ]);

    // Unloading an already unloaded version is a no-op.
    await expect(manager.unload('billing', '1.0.0')).resolves.toEqual(unloaded);
    expect(log).toHaveLength(14);
    expect(eventTypes(manager.events())).toEqual([
      'install_started',
      'installed',
      'load_started',
      'loaded',
      'start_started',
      'started',
      'stop_started',
      'stopped',
      'unload_started',
      'unloaded',
    ]);
    expect(manager.events().map((event) => event.details)).toStrictEqual([
      {},
      { directory: expect.stringContaining(join('billing', '1.0.0')), packageName: 'billing' },
      {},
      {},
      {},
      {},
      {},
      { released: ['timer'] },
      {},
      { released: ['pool'] },
    ]);
    expect(manager.events().map((event) => event.version)).toEqual(Array.from({ length: 10 }, () => '1.0.0'));
    expect(manager.events().map((event) => event.nodeId)).toEqual(Array.from({ length: 10 }, () => 'node-1'));
  });

  it('starts an installed version by loading it first and skips optional hooks', async () => {
    const { manager, downloader } = await harness();
    const log = resetLog();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.install('billing', { version: '1.0.0' });
    const active = await manager.start('billing', '1.0.0');
    expect(active.state).toBe('active');
    expect(log).toEqual([
      'beforeLoad@1.0.0',
      'load@1.0.0',
      'afterLoad@1.0.0:1.0.0',
      'beforeStart@1.0.0',
      'activate@1.0.0',
      'afterStart@1.0.0:1.0.0',
    ]);

    // A module that exports only activate still runs the whole lifecycle.
    downloader.sources.set(
      '2.0.0',
      "export function activate() { (globalThis.__it396Log ??= []).push('plain-activate'); return 7; }",
    );
    await manager.install('billing', { version: '2.0.0' });
    await manager.stop('billing', '1.0.0');
    await manager.unload('billing', '1.0.0');
    log.length = 0;
    await manager.start('billing', '2.0.0');
    await manager.stop('billing', '2.0.0');
    await manager.unload('billing', '2.0.0');
    expect(log).toEqual(['plain-activate']);
    expect(manager.snapshot('billing')!.installedVersions).toEqual(['1.0.0', '2.0.0']);
  });

  it('uninstalls through the downloader and through rm when the downloader has no remove', async () => {
    const { manager, downloader, rootDirectory } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    const directory = join(rootDirectory, 'billing', '1.0.0');
    expect(existsSync(join(directory, 'index.mjs'))).toBe(true);

    const removed = await manager.uninstall('billing', '1.0.0');
    expect(removed).toEqual({
      slotId: 'billing',
      state: 'absent',
      installedVersions: [],
      resources: [],
      busy: false,
    });
    expect(downloader.removed).toEqual([directory]);
    expect(existsSync(directory)).toBe(false);
    expect(eventTypes(manager.events()).at(-1)).toBe('uninstalled');

    // A downloader without `remove` falls back to rm.
    const bareRoot = await makeRoot();
    const bareManager = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context: createExtensionContext({ host: { name: 'bare', version: '1.0.0' } }),
      rootDirectory: bareRoot,
      downloader: { download: (ref, options) => downloader.download(ref, options) },
      now: () => 5,
    });
    await bareManager.install('billing', { version: '1.0.0' });
    const bareDirectory = join(bareRoot, 'billing', '1.0.0');
    await bareManager.uninstall('billing', '1.0.0');
    expect(existsSync(bareDirectory)).toBe(false);
  });

  it('reports a failed removal and keeps the version installed', async () => {
    const { manager, downloader } = await harness();
    downloader.failRemove = new Error('disk busy');
    await manager.install('billing', { version: '1.0.0' });
    const rejected = await failed(manager.uninstall('billing', '1.0.0'));
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toBe('disk busy');
    expect(manager.snapshot('billing')!.installedVersions).toEqual(['1.0.0']);
    expect(eventTypes(manager.events()).at(-1)).toBe('uninstall_failed');
    expect(manager.events().at(-1)!.details).toStrictEqual({ reason: 'disk busy' });
    const started = manager.events().find((event) => event.type === 'uninstall_started')!;
    expect(started.details).toStrictEqual({
      directory: expect.stringContaining(join('billing', '1.0.0')),
    });
  });

  it('refuses actions on unknown slots and versions', async () => {
    const { manager } = await harness();
    expect(await codeOf(manager.load('missing', '1.0.0'))).toBe('E_LIFECYCLE_UNKNOWN_SLOT');
    await manager.install('billing', { version: '1.0.0' });
    expect(await codeOf(manager.load('billing', '9.9.9'))).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(await codeOf(manager.start('billing', '9.9.9'))).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(await codeOf(manager.stop('billing', '9.9.9'))).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(await codeOf(manager.unload('billing', '9.9.9'))).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(await codeOf(manager.uninstall('billing', '9.9.9'))).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(await codeOf(manager.restart('billing', '9.9.9'))).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(await codeOf(manager.stop('billing', '1.0.0'))).toBe('E_LIFECYCLE_STATE');
  });
});

describe('ExtensionLifecycleManager resources and restart', () => {
  it('releases a serving scope on restart and registers fresh resources on the new scope', async () => {
    let clock = 1_000;
    const { manager } = await harness({ now: () => (clock += 1) });
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    const before = manager.resources('billing', '1.0.0');
    expect(before.map((resource) => `${resource.phase}:${resource.name}`)).toEqual(['load:pool', 'start:timer']);
    const poolBefore = before.find((resource) => resource.name === 'pool')!;
    const timerBefore = before.find((resource) => resource.name === 'timer')!;

    const log = resetLog();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    const restarted = await manager.restart('billing');
    expect(log).toEqual([
      'beforeStop@1.0.0:1.0.0',
      'deactivate@1.0.0:1.0.0',
      'afterStop@1.0.0',
      'release:start:timer@1.0.0',
      'beforeStart@1.0.0',
      'activate@1.0.0',
      'afterStart@1.0.0:1.0.0',
    ]);
    expect(restarted.state).toBe('active');
    expect(restarted.activeVersion).toBe('1.0.0');
    const after = manager.resources('billing', '1.0.0');
    expect(after.map((resource) => `${resource.phase}:${resource.name}`)).toEqual(['load:pool', 'start:timer']);
    const poolAfter = after.find((resource) => resource.name === 'pool')!;
    const timerAfter = after.find((resource) => resource.name === 'timer')!;
    // The standby scope was not touched; the serving resource is a new object.
    expect(poolAfter.registeredAt).toBe(poolBefore.registeredAt);
    expect(timerAfter.registeredAt).toBeGreaterThan(timerBefore.registeredAt);
    expect(eventTypes(manager.events()).slice(-4)).toEqual(['stop_started', 'stopped', 'start_started', 'started']);
  });

  it('restarts a standby-only version through unload and load', async () => {
    let clock = 2_000;
    const { manager } = await harness({ now: () => (clock += 1) });
    planOf({ resources: { load: ['pool'] } });
    await manager.install('catalog', { version: '1.0.0' });
    await manager.load('catalog', '1.0.0');
    const before = manager.resources('catalog', '1.0.0')[0]!;

    const log = resetLog();
    planOf({ resources: { load: ['pool'] } });
    const restarted = await manager.restart('catalog', '1.0.0');
    expect(log).toEqual([
      'beforeUnload@1.0.0',
      'unload@1.0.0',
      'afterUnload@1.0.0',
      'release:load:pool@1.0.0',
      'beforeLoad@1.0.0',
      'load@1.0.0',
      'afterLoad@1.0.0:1.0.0',
    ]);
    expect(restarted.state).toBe('loaded');
    const after = manager.resources('catalog', '1.0.0')[0]!;
    expect(after.registeredAt).toBeGreaterThan(before.registeredAt);
  });

  it('refuses to restart an installed version that is neither loaded nor active, or an empty slot', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    expect(await codeOf(manager.restart('billing'))).toBe('E_LIFECYCLE_STATE');
    await manager.uninstall('billing', '1.0.0');
    expect(await codeOf(manager.restart('billing'))).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(await codeOf(manager.restart('missing'))).toBe('E_LIFECYCLE_UNKNOWN_SLOT');
  });

  it('keeps the active version while a new standby is loaded, then replaces an idle standby', async () => {
    const { manager } = await harness();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
      await manager.install('billing', { version });
    }
    await manager.load('billing', '1.0.0');
    await manager.start('billing', '1.0.0');

    const log = resetLog();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    const preloaded = await manager.load('billing', '2.0.0');
    expect(preloaded.state).toBe('active');
    expect(preloaded.activeVersion).toBe('1.0.0');
    expect(preloaded.standbyVersion).toBe('2.0.0');
    expect(preloaded.resources.map((resource) => `${resource.version}:${resource.phase}:${resource.name}`)).toEqual([
      '1.0.0:load:pool',
      '1.0.0:start:timer',
      '2.0.0:load:pool',
    ]);
    expect(log).toEqual(['beforeLoad@2.0.0', 'load@2.0.0', 'afterLoad@2.0.0:2.0.0']);

    // Loading a third version unloads the idle standby (2.0.0) but not the active one.
    log.length = 0;
    const replaced = await manager.load('billing', '3.0.0');
    expect(replaced.standbyVersion).toBe('3.0.0');
    expect(replaced.activeVersion).toBe('1.0.0');
    expect(log).toEqual([
      'beforeUnload@2.0.0',
      'unload@2.0.0',
      'afterUnload@2.0.0',
      'release:load:pool@2.0.0',
      'beforeLoad@3.0.0',
      'load@3.0.0',
      'afterLoad@3.0.0:3.0.0',
    ]);
    expect(replaced.resources.map((resource) => `${resource.version}:${resource.phase}`)).toEqual([
      '1.0.0:load',
      '1.0.0:start',
      '3.0.0:load',
    ]);

    // A forward reference guard: the active version cannot start twice at once.
    expect(await codeOf(manager.start('billing', '3.0.0'))).toBe('E_LIFECYCLE_STATE');
    // Stopping the active version leaves the standby version as the slot's state.
    const stopped = await manager.stop('billing', '1.0.0');
    expect(stopped.activeVersion).toBeUndefined();
    expect(stopped.standbyVersion).toBe('3.0.0');
    expect(stopped.state).toBe('loaded');
    expect(stopped.version).toBe('3.0.0');
    // The stopped version still holds its standby scope, so it must be unloaded
    // before uninstall.
    expect(await codeOf(manager.uninstall('billing', '1.0.0'))).toBe('E_LIFECYCLE_STATE');
    const unloaded = await manager.unload('billing', '1.0.0');
    expect(unloaded.resources.map((resource) => `${resource.version}:${resource.phase}`)).toEqual(['3.0.0:load']);
    const active = await manager.start('billing', '3.0.0');
    expect(active.activeVersion).toBe('3.0.0');
  });

  it('refuses to unload an active version and to start a second version at once', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.install('billing', { version: '2.0.0' });
    await manager.start('billing', '1.0.0');
    expect(await codeOf(manager.unload('billing', '1.0.0'))).toBe('E_LIFECYCLE_STATE');
    expect(await codeOf(manager.uninstall('billing', '1.0.0'))).toBe('E_LIFECYCLE_STATE');
    expect(await codeOf(manager.start('billing', '2.0.0'))).toBe('E_LIFECYCLE_STATE');
    // Loading while active is allowed and does not run the load hooks twice for
    // a version that is already in standby.
    const log = resetLog();
    await manager.load('billing', '1.0.0');
    expect(log).toEqual([]);
  });

  it('refuses uninstall of a loaded version and reports unload of a version that was never loaded', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.load('billing', '1.0.0');
    expect(await codeOf(manager.uninstall('billing', '1.0.0'))).toBe('E_LIFECYCLE_STATE');
    await manager.stop('billing', '1.0.0');
    expect(await codeOf(manager.uninstall('billing', '1.0.0'))).toBe('E_LIFECYCLE_STATE');
  });
});

describe('ExtensionLifecycleManager failure cleanup', () => {
  it('releases load resources and runs unload when afterLoad fails, reporting release failures', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    const log = resetLog();
    planOf({ fail: ['afterLoad'], failRelease: ['load:pool@1.0.0'], resources: { load: ['pool'] } });
    const error = await rejection(manager.load('billing', '1.0.0'));
    expect(error.code).toBe('E_LIFECYCLE_HOOK_FAILED');
    expect(error.phase).toBe('load');
    expect(error.hook).toBe('afterLoad');
    expect(error.slotId).toBe('billing');
    expect(error.version).toBe('1.0.0');
    expect(error.message).toContain('hook "afterLoad" failed during load');
    expect(error.cause).toBeInstanceOf(Error);
    expect(log).toEqual(['beforeLoad@1.0.0', 'load@1.0.0', 'unload@1.0.0', 'release:load:pool@1.0.0']);
    expect(manager.snapshot('billing')).toMatchObject({ state: 'installed', resources: [] });
    const events = manager.events();
    expect(eventTypes(events).slice(-2)).toEqual(['resource_release_failed', 'load_failed']);
    expect(events.at(-2)!.details).toStrictEqual({
      phase: 'load',
      failures: [{ name: 'pool', message: 'release failed: load:pool@1.0.0' }],
    });
    expect(events.at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "afterLoad" failed during load: hook failed: afterLoad@1.0.0',
    });
  });

  it('swallows a failing unload while cleaning a failed load', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    planOf({ fail: ['afterLoad', 'unload'], resources: { load: ['pool'] } });
    const error = await rejection(manager.load('billing', '1.0.0'));
    expect(error.hook).toBe('afterLoad');
    expect(manager.snapshot('billing')).toMatchObject({ state: 'installed', resources: [] });
  });

  it('releases resources when beforeLoad or load fails without calling unload', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });

    resetLog();
    const beforeCount = manager.events().length;
    planOf({ fail: ['beforeLoad'] });
    let error = await rejection(manager.load('billing', '1.0.0'));
    expect(error.hook).toBe('beforeLoad');
    expect(error.phase).toBe('load');
    expect(logOf()).toEqual([]);
    expect(manager.snapshot('billing')).toMatchObject({ state: 'installed', resources: [] });
    expect(eventTypes(manager.events().slice(beforeCount))).toEqual(['load_started', 'load_failed']);

    resetLog();
    const loadCount = manager.events().length;
    planOf({ fail: ['load'], resources: { load: ['pool'] } });
    error = await rejection(manager.load('billing', '1.0.0'));
    expect(error.hook).toBe('load');
    expect(error.phase).toBe('load');
    expect(logOf()).toEqual(['beforeLoad@1.0.0', 'release:load:pool@1.0.0']);
    expect(manager.snapshot('billing')).toMatchObject({ state: 'installed', resources: [] });
    expect(eventTypes(manager.events().slice(loadCount))).toEqual(['load_started', 'load_failed']);
    expect(manager.events().at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "load" failed during load: hook failed: load@1.0.0',
    });
  });

  it('propagates loader refusals for a module that imports the core or exports no activate', async () => {
    const { manager, downloader } = await harness();
    downloader.sources.set(
      'bad-core',
      "import { ProviderRegistry } from '@agentix-e/db-node/core';\nexport function activate() {}",
    );
    downloader.sources.set('bad-plain', 'export const value = 1;');
    await manager.install('billing', { version: 'bad-core' });
    await manager.install('billing', { version: 'bad-plain' });

    for (const [version, expected] of [
      ['bad-core', 'E_EXTENSION_IMPORTS_CORE'],
      ['bad-plain', 'E_EXTENSION_NO_ACTIVATE'],
    ] as const) {
      const error = await failed(manager.load('billing', version));
      expect(error).toBeInstanceOf(ExtensionLoadError);
      expect((error as ExtensionLoadError).code).toBe(expected);
      expect(eventTypes(manager.events()).at(-1)).toBe('load_failed');
      expect(manager.resources('billing', version)).toEqual([]);
    }
  });

  it('releases the serving scope when beforeStart, activate or afterStart fails', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });

    // The first start implicitly loads the version, so the load scope exists
    // when the serving scope fails.
    resetLog();
    planOf({ fail: ['beforeStart'], resources: { load: ['pool'] } });
    let error = await rejection(manager.start('billing', '1.0.0'));
    expect(error.hook).toBe('beforeStart');
    expect(error.phase).toBe('start');
    expect(logOf()).toEqual(['beforeLoad@1.0.0', 'load@1.0.0', 'afterLoad@1.0.0:1.0.0']);
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['start_started', 'start_failed']);
    expect(manager.events().at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "beforeStart" failed during start: hook failed: beforeStart@1.0.0',
    });
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded' });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
    expect(manager.resources('billing', '1.0.0').map((resource) => resource.name)).toEqual(['pool']);

    resetLog();
    planOf({ fail: ['activate'], resources: { start: ['timer'] } });
    error = await rejection(manager.start('billing', '1.0.0'));
    expect(error.hook).toBe('activate');
    expect(error.phase).toBe('start');
    expect(error.message).toBe(
      'extension "billing@1.0.0" hook "activate" failed during start: hook failed: activate@1.0.0',
    );
    expect(logOf()).toEqual(['beforeStart@1.0.0', 'release:start:timer@1.0.0']);
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['start_started', 'start_failed']);
    expect(manager.events().at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "activate" failed during start: hook failed: activate@1.0.0',
    });
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded' });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
    expect(manager.resources('billing', '1.0.0').map((resource) => resource.name)).toEqual(['pool']);

    resetLog();
    planOf({ fail: ['afterStart'], resources: { start: ['timer'] }, failRelease: ['start:timer@1.0.0'] });
    error = await rejection(manager.start('billing', '1.0.0'));
    expect(error.hook).toBe('afterStart');
    expect(error.phase).toBe('start');
    expect(logOf()).toEqual([
      'beforeStart@1.0.0',
      'activate@1.0.0',
      'deactivate@1.0.0:1.0.0',
      'release:start:timer@1.0.0',
    ]);
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded' });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['resource_release_failed', 'start_failed']);
    expect(manager.events().at(-2)!.details).toStrictEqual({
      phase: 'start',
      failures: [{ name: 'timer', message: 'release failed: start:timer@1.0.0' }],
    });
    expect(manager.events().at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "afterStart" failed during start: hook failed: afterStart@1.0.0',
    });
  });

  it('swallows a failing deactivate while cleaning a failed start', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    planOf({ fail: ['afterStart', 'deactivate'], resources: { load: ['pool'], start: ['timer'] } });
    const error = await rejection(manager.start('billing', '1.0.0'));
    expect(error.hook).toBe('afterStart');
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded' });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
    expect(manager.resources('billing', '1.0.0').map((resource) => resource.name)).toEqual(['pool']);
  });

  it('names a non-Error hook failure in the hook refusal', async () => {
    const { manager, downloader } = await harness();
    downloader.sources.set('1.0.0', "export function activate() { throw 'plain string'; }");
    await manager.install('billing', { version: '1.0.0' });
    const error = await rejection(manager.start('billing', '1.0.0'));
    expect(error.code).toBe('E_LIFECYCLE_HOOK_FAILED');
    expect(error.hook).toBe('activate');
    expect(error.message).toContain('plain string');
  });

  it('releases the serving scope when stop fails and clears the active version', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.start('billing', '1.0.0');
    resetLog();
    planOf({
      fail: ['deactivate'],
      resources: { load: ['pool'], start: ['timer'] },
      failRelease: ['start:timer@1.0.0'],
    });
    const error = await rejection(manager.stop('billing', '1.0.0'));
    expect(error.code).toBe('E_LIFECYCLE_HOOK_FAILED');
    expect(error.hook).toBe('deactivate');
    expect(error.phase).toBe('stop');
    expect(logOf()).toEqual(['beforeStop@1.0.0:1.0.0', 'deactivate@1.0.0:1.0.0', 'release:start:timer@1.0.0']);
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded' });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
    expect(manager.resources('billing', '1.0.0').map((resource) => resource.name)).toEqual(['pool']);
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['resource_release_failed', 'stop_failed']);
    expect(manager.events().at(-2)!.details).toStrictEqual({
      phase: 'start',
      failures: [{ name: 'timer', message: 'release failed: start:timer@1.0.0' }],
    });
    expect(manager.events().at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "deactivate" failed during stop: hook failed: deactivate@1.0.0',
    });
    // The next start can run the lifecycle again.
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    expect((await manager.start('billing', '1.0.0')).state).toBe('active');
  });

  it('releases standby resources when unload fails and removes the runtime', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    planOf({ resources: { load: ['pool'] } });
    await manager.load('billing', '1.0.0');
    resetLog();
    planOf({ fail: ['unload'], resources: { load: ['pool'] }, failRelease: ['load:pool@1.0.0'] });
    const error = await rejection(manager.unload('billing', '1.0.0'));
    expect(error.hook).toBe('unload');
    expect(error.phase).toBe('unload');
    // The failing hook throws before it logs its own line.
    expect(logOf()).toEqual(['beforeUnload@1.0.0', 'release:load:pool@1.0.0']);
    expect(manager.snapshot('billing')).toMatchObject({ state: 'installed' });
    expect(manager.snapshot('billing')!.standbyVersion).toBeUndefined();
    expect(manager.resources('billing', '1.0.0')).toEqual([]);
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['resource_release_failed', 'unload_failed']);
    expect(manager.events().at(-2)!.details).toStrictEqual({
      phase: 'load',
      failures: [{ name: 'pool', message: 'release failed: load:pool@1.0.0' }],
    });
    expect(manager.events().at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "unload" failed during unload: hook failed: unload@1.0.0',
    });

    // After a failed unload the version is no longer considered loaded, so a
    // fresh load runs the hooks again.
    resetLog();
    planOf({ resources: { load: ['pool'] } });
    await manager.load('billing', '1.0.0');
    expect(logOf()).toEqual(['beforeLoad@1.0.0', 'load@1.0.0', 'afterLoad@1.0.0:1.0.0']);
  });

  it('cleans a failed load cleanly when the module has no unload hook', async () => {
    const { manager, downloader } = await harness();
    downloader.sources.set(
      '1.0.0',
      `export function load() { return { version: '1.0.0' }; }
export async function afterLoad() { throw new Error('after load failed'); }
export function activate() { return { version: '1.0.0' }; }`,
    );
    await manager.install('billing', { version: '1.0.0' });
    const error = await rejection(manager.load('billing', '1.0.0'));
    expect(error.code).toBe('E_LIFECYCLE_HOOK_FAILED');
    expect(error.phase).toBe('load');
    expect(error.hook).toBe('afterLoad');
    expect(error.message).toContain('after load failed');
    expect(manager.snapshot('billing')).toMatchObject({ state: 'installed', resources: [] });
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['load_started', 'load_failed']);
  });

  it('cleans a failed start cleanly when the module has no deactivate hook', async () => {
    const { manager, downloader } = await harness();
    downloader.sources.set(
      '1.0.0',
      `export function activate() { return { version: '1.0.0' }; }
export async function afterStart() { throw new Error('after start failed'); }`,
    );
    await manager.install('billing', { version: '1.0.0' });
    await manager.load('billing', '1.0.0');
    const error = await rejection(manager.start('billing', '1.0.0'));
    expect(error.code).toBe('E_LIFECYCLE_HOOK_FAILED');
    expect(error.phase).toBe('start');
    expect(error.hook).toBe('afterStart');
    expect(error.message).toContain('after start failed');
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded', resources: [] });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['start_started', 'start_failed']);
  });

  it('reports a release failure while stopping successfully', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.start('billing', '1.0.0');
    resetLog();
    planOf({ failRelease: ['start:timer@1.0.0'] });
    const stopped = await manager.stop('billing', '1.0.0');
    expect(stopped.state).toBe('loaded');
    expect(stopped.activeVersion).toBeUndefined();
    expect(logOf()).toEqual([
      'beforeStop@1.0.0:1.0.0',
      'deactivate@1.0.0:1.0.0',
      'afterStop@1.0.0',
      'release:start:timer@1.0.0',
    ]);
    expect(manager.resources('billing', '1.0.0').map((resource) => resource.name)).toEqual(['pool']);
    expect(eventTypes(manager.events()).slice(-2)).toEqual(['resource_release_failed', 'stopped']);
    expect(manager.events().at(-2)!.details).toStrictEqual({
      phase: 'start',
      failures: [{ name: 'timer', message: 'release failed: start:timer@1.0.0' }],
    });
    expect(manager.events().at(-1)!.details).toStrictEqual({ released: [] });
  });

  it('refuses a second action on a busy slot and clears the busy flag afterwards', async () => {
    const { manager, downloader } = await harness();
    let releaseGate!: () => void;
    (globalThis as Record<string, unknown>)['__it396Gate'] = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    downloader.sources.set(
      '1.0.0',
      `export async function load() { (globalThis.__it396Log ??= []).push('blocked'); await globalThis.__it396Gate; }
export function activate() {}`,
    );
    await manager.install('billing', { version: '1.0.0' });
    const pending = manager.load('billing', '1.0.0');
    for (let attempt = 0; attempt < 100 && !logOf().includes('blocked'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(logOf()).toEqual(['blocked']);
    expect(manager.snapshot('billing')!.busy).toBe(true);
    expect(manager.list()[0]!.busy).toBe(true);
    expect(await codeOf(manager.start('billing', '1.0.0'))).toBe('E_LIFECYCLE_IN_PROGRESS');
    expect(await codeOf(manager.install('billing', { version: '2.0.0' }))).toBe('E_LIFECYCLE_IN_PROGRESS');
    const busy = await rejection(manager.load('billing', '1.0.0'));
    expect(busy.slotId).toBe('billing');
    expect(busy.message).toBe('another lifecycle action for slot "billing" is already in progress');
    releaseGate();
    const loaded = await pending;
    expect(loaded.busy).toBe(false);
    expect(manager.snapshot('billing')!.busy).toBe(false);
  });
});

describe('ExtensionLifecycleManager rolling updates', () => {
  it('loads a new version in standby, promotes it after confirmation, and retires the old one', async () => {
    const { manager, downloader } = await harness();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    const downloadsBefore = downloader.downloads.length;

    const log = resetLog();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    const result = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1'] });
    expect(result.promoted).toBe(true);
    expect(result.verdict).toMatchObject({
      slotId: 'billing',
      version: '2.0.0',
      policy: 'all',
      phase: 'promoted',
      confirmed: ['node-1'],
      missing: [],
      ready: true,
    });
    expect(result.snapshot).toMatchObject({
      state: 'active',
      version: '2.0.0',
      activeVersion: '2.0.0',
      standbyVersion: '2.0.0',
      installedVersions: ['1.0.0', '2.0.0'],
    });
    // The new version starts before the old one stops and unloads.
    expect(log).toEqual([
      'beforeLoad@2.0.0',
      'load@2.0.0',
      'afterLoad@2.0.0:2.0.0',
      'beforeStart@2.0.0',
      'activate@2.0.0',
      'afterStart@2.0.0:2.0.0',
      'beforeStop@1.0.0:1.0.0',
      'deactivate@1.0.0:1.0.0',
      'afterStop@1.0.0',
      'release:start:timer@1.0.0',
      'beforeUnload@1.0.0',
      'unload@1.0.0',
      'afterUnload@1.0.0',
      'release:load:pool@1.0.0',
    ]);
    expect(downloader.downloads).toHaveLength(downloadsBefore + 1);
    expect(manager.resources('billing', '1.0.0')).toEqual([]);
    expect(manager.resources('billing', '2.0.0').map((resource) => `${resource.phase}:${resource.name}`)).toEqual([
      'load:pool',
      'start:timer',
    ]);
    expect(eventTypes(manager.events()).slice(-4)).toEqual([
      'stopped',
      'unload_started',
      'unloaded',
      'rollout_promoted',
    ]);
    const rollouts = manager.events().filter((event) => event.type.startsWith('rollout_'));
    expect(eventTypes(rollouts)).toEqual(['rollout_opened', 'rollout_reported', 'rollout_promoted']);
    expect(rollouts.map((event) => event.details)).toStrictEqual([
      { nodes: ['node-1'], policy: 'all' },
      { nodeId: 'node-1', ok: true },
      { confirmed: 1 },
    ]);
    expect(manager.rollout('billing', '2.0.0')!.phase).toBe('promoted');
    expect(manager.rollouts()).toHaveLength(1);

    // Replaying against a promoted rollout is a no-op that reports promoted.
    const replay = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1'] });
    expect(replay.promoted).toBe(true);
    expect(replay.snapshot.activeVersion).toBe('2.0.0');
    expect(downloader.downloads).toHaveLength(downloadsBefore + 1);
  });

  it('collects confirmations from other nodes and promotes once the policy is met', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');

    const first = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(first.promoted).toBe(false);
    expect(first.verdict.phase).toBe('collecting');
    expect(first.verdict.confirmed).toEqual(['node-1']);
    expect(first.snapshot.activeVersion).toBe('1.0.0');
    expect(first.snapshot.standbyVersion).toBe('2.0.0');

    const reported = manager.reportRollout('billing', '2.0.0', 'node-2', true);
    expect(reported.phase).toBe('ready');
    expect(manager.snapshot('billing')!.activeVersion).toBe('1.0.0');
    expect(manager.events().at(-1)).toMatchObject({ type: 'rollout_reported' });
    expect(manager.events().at(-1)!.details).toStrictEqual({ nodeId: 'node-2', ok: true });

    // Re-entering the rollout sees the ready verdict and promotes.
    const promoted = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(promoted.promoted).toBe(true);
    expect(promoted.verdict.phase).toBe('promoted');
    expect(promoted.snapshot.activeVersion).toBe('2.0.0');
    expect(promoted.snapshot.installedVersions).toEqual(['1.0.0', '2.0.0']);

    // A report for a rollout that was never opened is refused by the
    // coordinator, and a finished rollout refuses new confirmations.
    expect(() => manager.reportRollout('billing', '3.0.0', 'node-1', false, 'bad')).toThrow(ExtensionRolloutError);
    try {
      manager.reportRollout('billing', '3.0.0', 'node-1', false, 'bad');
    } catch (error) {
      expect((error as ExtensionRolloutError).code).toBe('E_ROLLOUT_UNKNOWN');
    }
    try {
      manager.reportRollout('billing', '2.0.0', 'node-2', true);
    } catch (error) {
      expect((error as ExtensionRolloutError).code).toBe('E_ROLLOUT_CLOSED');
    }
  });

  it('reports a node refusal with its reason', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    const verdict = manager.reportRollout('billing', '2.0.0', 'node-2', false, 'disk full');
    expect(verdict.phase).toBe('failed');
    expect(verdict.failed).toEqual([{ nodeId: 'node-2', reason: 'disk full' }]);
    expect(manager.events().at(-1)).toMatchObject({ type: 'rollout_reported' });
    expect(manager.events().at(-1)!.details).toStrictEqual({
      nodeId: 'node-2',
      ok: false,
      reason: 'disk full',
    });
    try {
      manager.reportRollout('billing', '2.0.0', 'node-9', true);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionRolloutError);
      expect((error as ExtensionRolloutError).code).toBe('E_ROLLOUT_CLOSED');
    }
  });

  it('follows a quorum policy and promotes when the majority confirms', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    const result = await manager.rollingUpdate('billing', {
      version: '2.0.0',
      nodes: ['node-1', 'node-2', 'node-3'],
      policy: 'quorum',
    });
    expect(result.verdict.policy).toBe('quorum');
    expect(result.promoted).toBe(false);
    expect(manager.events().find((event) => event.type === 'rollout_opened')!.details).toStrictEqual({
      nodes: ['node-1', 'node-2', 'node-3'],
      policy: 'quorum',
    });
    expect(result.verdict.phase).toBe('collecting');
    const ready = manager.reportRollout('billing', '2.0.0', 'node-2', true);
    expect(ready.phase).toBe('ready');
    const promoted = await manager.rollingUpdate('billing', {
      version: '2.0.0',
      nodes: ['node-1', 'node-2', 'node-3'],
      policy: 'quorum',
    });
    expect(promoted.promoted).toBe(true);
    expect(promoted.snapshot.activeVersion).toBe('2.0.0');
  });

  it('fails the rollout when this node cannot load the new version', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    planOf({ fail: ['load@2.0.0'] });
    const error = await rejection(manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] }));
    expect(error.code).toBe('E_LIFECYCLE_ROLLOUT_FAILED');
    expect(error.message).toContain('could not load "billing@2.0.0"');
    expect(error.cause).toBeInstanceOf(ExtensionLifecycleError);
    expect(manager.rollout('billing', '2.0.0')).toMatchObject({ phase: 'failed' });
    expect(manager.snapshot('billing')!.activeVersion).toBe('1.0.0');
    expect(
      manager
        .events()
        .slice(-2)
        .map((event) => event.type),
    ).toEqual(['rollout_reported', 'rollout_failed']);
    const tail = manager.events().slice(-2);
    expect(tail[0]!.details).toStrictEqual({
      nodeId: 'node-1',
      ok: false,
      reason: 'extension "billing@2.0.0" hook "load" failed during load: hook failed: load@2.0.0',
    });
    expect(tail[1]!.details).toStrictEqual({
      nodeId: 'node-1',
      reason: 'extension "billing@2.0.0" hook "load" failed during load: hook failed: load@2.0.0',
    });

    // Another call reports the already failed rollout without a reason.
    const again = await rejection(manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] }));
    expect(again.code).toBe('E_LIFECYCLE_ROLLOUT_FAILED');
    expect(again.message).toBe('the rollout for "billing@2.0.0" already failed');
  });

  it('leaves a quorum rollout collecting when one node fails but the majority is still reachable', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    planOf({ fail: ['load@2.0.0'] });
    const error = await rejection(
      manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2', 'node-3'], policy: 'quorum' }),
    );
    expect(error.code).toBe('E_LIFECYCLE_ROLLOUT_FAILED');
    expect(manager.rollout('billing', '2.0.0')!.phase).toBe('collecting');
  });

  it('reports an externally failed rollout with its reason', async () => {
    const coordinator = new ExtensionRolloutCoordinator();
    const rootDirectory = await makeRoot();
    const context = createExtensionContext({ host: { name: 'external', version: '1.0.0' } });
    const manager = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      downloader: new FixtureDownloader(),
      coordinator,
    });
    coordinator.open({ slotId: 'billing', version: '2.0.0', nodes: ['node-1'] });
    coordinator.fail('billing', '2.0.0', 'operator cancelled');
    const error = await rejection(manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1'] }));
    expect(error.message).toBe('the rollout for "billing@2.0.0" already failed: operator cancelled');
    expect(error.version).toBe('2.0.0');
    expect(error.code).toBe('E_LIFECYCLE_ROLLOUT_FAILED');
  });

  it('marks the rollout failed when promotion fails and releases what the old version held', async () => {
    const { manager } = await harness();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    resetLog();
    planOf({
      fail: ['beforeStop@1.0.0'],
      resources: { load: ['pool'], start: ['timer'] },
      failRelease: ['load:pool@1.0.0'],
    });
    const error = await rejection(manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1'] }));
    expect(error.code).toBe('E_LIFECYCLE_ROLLOUT_FAILED');
    expect(error.message).toContain('promoting "billing@2.0.0" failed');
    expect(error.cause).toBeInstanceOf(ExtensionLifecycleError);
    expect((error.cause as ExtensionLifecycleError).hook).toBe('beforeStop');
    const verdict = manager.rollout('billing', '2.0.0')!;
    expect(verdict.phase).toBe('failed');
    expect(verdict.reason).toContain('beforeStop');
    // The new version is serving; the old version's resources are all released.
    expect(manager.snapshot('billing')).toMatchObject({ activeVersion: '2.0.0', standbyVersion: '2.0.0' });
    expect(manager.resources('billing', '1.0.0')).toEqual([]);
    expect(manager.resources('billing', '2.0.0').map((resource) => `${resource.phase}:${resource.name}`)).toEqual([
      'load:pool',
      'start:timer',
    ]);
    const types = eventTypes(manager.events());
    expect(types).toContain('stop_failed');
    expect(types).toContain('resource_release_failed');
    expect(types.at(-1)).toBe('rollout_failed');
    expect(manager.events().at(-1)!.details).toStrictEqual({ reason: expect.stringContaining('beforeStop') });
    const release = manager
      .events()
      .filter((event) => event.type === 'resource_release_failed')
      .at(-1)!;
    expect(release.details).toStrictEqual({
      phase: 'unload',
      failures: [{ name: 'pool', message: 'release failed: load:pool@1.0.0' }],
    });
  });

  it('joins a rollout another node already promoted and applies the local half', async () => {
    const coordinator = new ExtensionRolloutCoordinator();
    const context = createExtensionContext({ host: { name: 'two-nodes', version: '1.0.0' } });
    const rootA = await makeRoot();
    const rootB = await makeRoot();
    const downloaderA = new FixtureDownloader();
    const downloaderB = new FixtureDownloader();
    const managerA = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory: rootA,
      downloader: downloaderA,
      coordinator,
    });
    const managerB = new ExtensionLifecycleManager({
      nodeId: 'node-2',
      context,
      rootDirectory: rootB,
      downloader: downloaderB,
      coordinator,
    });
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    for (const manager of [managerA, managerB]) {
      await manager.install('billing', { version: '1.0.0' });
      await manager.start('billing', '1.0.0');
    }

    const first = await managerA.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(first.promoted).toBe(false);
    expect(first.verdict.phase).toBe('collecting');
    expect(managerA.snapshot('billing')!.activeVersion).toBe('1.0.0');
    expect(managerA.snapshot('billing')!.standbyVersion).toBe('2.0.0');

    const second = await managerB.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(second.promoted).toBe(true);
    expect(second.verdict.phase).toBe('promoted');
    expect(managerB.snapshot('billing')!.activeVersion).toBe('2.0.0');
    expect(managerB.snapshot('billing')!.installedVersions).toEqual(['1.0.0', '2.0.0']);

    // Node A already loaded 2.0.0 in standby; joining the promoted rollout
    // promotes it locally without downloading again.
    const join = await managerA.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(join.promoted).toBe(true);
    expect(join.snapshot.activeVersion).toBe('2.0.0');
    expect(managerA.snapshot('billing')!.installedVersions).toEqual(['1.0.0', '2.0.0']);

    // A node with no local copy installs and loads the promoted version as it joins.
    const rootC = await makeRoot();
    const managerC = new ExtensionLifecycleManager({
      nodeId: 'node-3',
      context,
      rootDirectory: rootC,
      downloader: new FixtureDownloader(),
      coordinator,
    });
    const fresh = await managerC.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(fresh.promoted).toBe(true);
    expect(fresh.snapshot).toMatchObject({ state: 'active', activeVersion: '2.0.0', installedVersions: ['2.0.0'] });
    expect(eventTypes(managerC.events())).toEqual([
      'install_started',
      'installed',
      'load_started',
      'loaded',
      'start_started',
      'started',
    ]);
  });
});

describe('ExtensionLifecycleManager optional fields and error metadata', () => {
  it('omits optional error fields unless they are provided', () => {
    const bare = new ExtensionLifecycleError('E_LIFECYCLE_UNKNOWN_SLOT', 's', 'gone');
    expect(Object.hasOwn(bare, 'version')).toBe(false);
    expect(Object.hasOwn(bare, 'phase')).toBe(false);
    expect(Object.hasOwn(bare, 'hook')).toBe(false);
    const full = new ExtensionLifecycleError('E_LIFECYCLE_HOOK_FAILED', 's', 'boom', {
      cause: 'why',
      version: '1.0.0',
      phase: 'start',
      hook: 'activate',
    });
    expect(full.version).toBe('1.0.0');
    expect(full.phase).toBe('start');
    expect(full.hook).toBe('activate');
    expect(full.cause).toBe('why');
  });

  it('treats a non-function hook export as absent', async () => {
    const { manager, downloader } = await harness();
    const log = resetLog();
    downloader.sources.set(
      '1.0.0',
      `export const load = 42;
export const beforeStart = 'not a function';
export function activate() { (globalThis.__it396Log ??= []).push('activated'); return 1; }`,
    );
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    expect(log).toEqual(['activated']);
  });

  it('selects the default registry in the constructed npm downloader', async () => {
    const rootDirectory = await makeRoot();
    const context = createExtensionContext({ host: { name: 'registries', version: '1.0.0' } });
    const called: string[] = [];
    const fetch: ExtensionFetch = async (url) => {
      called.push(url);
      return {
        status: 404,
        ok: false,
        json: async () => ({}),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const byName = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      registries: [
        { name: 'first', url: 'https://first.example' },
        { name: 'second', url: 'https://second.example' },
      ],
      defaultRegistry: 'second',
      fetch,
    });
    await expect(byName.install('billing', { version: '1.0.0' })).rejects.toMatchObject({
      code: 'E_EXTENSION_PACKAGE_NOT_FOUND',
    });
    expect(called).toEqual(['https://second.example/billing']);

    called.length = 0;
    const byUrl = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      registries: [
        { name: 'first', url: 'https://first.example' },
        { name: 'second', url: 'https://second.example' },
      ],
      defaultRegistry: 'https://second.example',
      fetch,
    });
    await expect(byUrl.install('billing', { version: '1.0.0' })).rejects.toMatchObject({
      code: 'E_EXTENSION_PACKAGE_NOT_FOUND',
    });
    expect(called).toEqual(['https://second.example/billing']);
  });

  it('uses injected module io instead of the filesystem loader', async () => {
    const rootDirectory = await makeRoot();
    const context = createExtensionContext({ host: { name: 'io', version: '1.0.0' } });
    const log: string[] = [];
    const seen: string[] = [];
    const manager = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      downloader: new FixtureDownloader(),
      io: {
        readSource: async (entry) => {
          seen.push(entry);
          return 'export function activate() { return 1; }';
        },
        importModule: async () => ({
          activate: () => {
            log.push('io-activate');
            return 3;
          },
        }),
      },
    });
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    expect(log).toEqual(['io-activate']);
    expect(seen).toEqual([
      join(rootDirectory, 'billing', '1.0.0', 'index.mjs'),
      join(rootDirectory, 'billing', '1.0.0', 'package.json'),
    ]);
  });

  it('names every refusal with its message, version and code', async () => {
    const { manager } = await harness();
    const missing = await rejection(manager.load('missing', '1.0.0'));
    expect(missing.code).toBe('E_LIFECYCLE_UNKNOWN_SLOT');
    expect(missing.message).toBe('no lifecycle record exists for slot "missing"');
    expect(Object.hasOwn(missing, 'version')).toBe(false);
    expect(Object.hasOwn(missing, 'phase')).toBe(false);
    expect(Object.hasOwn(missing, 'hook')).toBe(false);

    await manager.install('billing', { version: '1.0.0' });
    await manager.install('billing', { version: '2.0.0' });
    const unknown = await rejection(manager.load('billing', '9.9.9'));
    expect(unknown.code).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(unknown.message).toBe('slot "billing" has no installed version "9.9.9"');
    expect(unknown.version).toBe('9.9.9');

    const stopUnloaded = await rejection(manager.stop('billing', '1.0.0'));
    expect(stopUnloaded.code).toBe('E_LIFECYCLE_STATE');
    expect(stopUnloaded.message).toBe(
      '"1.0.0" is neither active nor loaded on slot "billing", so there is nothing to stop',
    );
    expect(stopUnloaded.version).toBe('1.0.0');

    const restartUnloaded = await rejection(manager.restart('billing', '1.0.0'));
    expect(restartUnloaded.code).toBe('E_LIFECYCLE_STATE');
    expect(restartUnloaded.message).toBe('"1.0.0" is installed on slot "billing" but neither loaded nor active');
    expect(restartUnloaded.version).toBe('1.0.0');

    await manager.start('billing', '1.0.0');
    const unloadActive = await rejection(manager.unload('billing', '1.0.0'));
    expect(unloadActive.code).toBe('E_LIFECYCLE_STATE');
    expect(unloadActive.message).toBe('"1.0.0" is active on slot "billing"; stop it before unloading');
    expect(unloadActive.version).toBe('1.0.0');

    const uninstallLoaded = await rejection(manager.uninstall('billing', '1.0.0'));
    expect(uninstallLoaded.code).toBe('E_LIFECYCLE_STATE');
    expect(uninstallLoaded.message).toBe(
      '"1.0.0" is still loaded or active on slot "billing"; stop and unload it before uninstalling',
    );
    expect(uninstallLoaded.version).toBe('1.0.0');

    const startSecond = await rejection(manager.start('billing', '2.0.0'));
    expect(startSecond.code).toBe('E_LIFECYCLE_STATE');
    expect(startSecond.message).toBe(
      'slot "billing" is serving "1.0.0"; stop it or use rollingUpdate to switch to "2.0.0"',
    );
    expect(startSecond.version).toBe('2.0.0');

    await manager.stop('billing', '1.0.0');
    await manager.unload('billing', '1.0.0');
    const emptyRestart = await rejection(
      (async () => {
        await manager.install('catalog', { version: '1.0.0' });
        await manager.uninstall('catalog', '1.0.0');
        return manager.restart('catalog');
      })(),
    );
    expect(emptyRestart.code).toBe('E_LIFECYCLE_UNKNOWN_VERSION');
    expect(emptyRestart.message).toBe('slot "catalog" has no installed version to restart');
  });

  it('promotes a rollout of the version that is already active without stopping it', async () => {
    const { manager } = await harness();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    const log = resetLog();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    const result = await manager.rollingUpdate('billing', { version: '1.0.0', nodes: ['node-1'] });
    expect(result.promoted).toBe(true);
    expect(result.snapshot.activeVersion).toBe('1.0.0');
    expect(result.verdict.phase).toBe('promoted');
    expect(log).toEqual([]);
  });
});

describe('ExtensionLifecycleManager residual branches', () => {
  it('uninstalls through rm when the version directory is already gone', async () => {
    const rootDirectory = await makeRoot();
    const context = createExtensionContext({ host: { name: 'bare-missing', version: '1.0.0' } });
    const inner = new FixtureDownloader();
    const manager = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory,
      downloader: { download: (ref, options) => inner.download(ref, options) },
    });
    await manager.install('billing', { version: '1.0.0' });
    rmSync(join(rootDirectory, 'billing', '1.0.0'), { recursive: true, force: true });
    const snapshot = await manager.uninstall('billing', '1.0.0');
    expect(snapshot).toStrictEqual({
      slotId: 'billing',
      state: 'absent',
      installedVersions: [],
      resources: [],
      busy: false,
    });
  });

  it('clears the active version when restart cannot stop it', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.start('billing', '1.0.0');
    resetLog();
    planOf({ fail: ['beforeStop'], resources: { load: ['pool'], start: ['timer'] } });
    const error = await rejection(manager.restart('billing'));
    expect(error.hook).toBe('beforeStop');
    expect(error.phase).toBe('stop');
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded' });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
  });

  it('does not promote a second entry while the rollout is still collecting', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    const first = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(first.promoted).toBe(false);
    const second = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(second.promoted).toBe(false);
    expect(second.verdict.phase).toBe('collecting');
    expect(manager.snapshot('billing')!.activeVersion).toBe('1.0.0');
    expect(manager.snapshot('billing')!.standbyVersion).toBe('2.0.0');
  });

  it('loads a version after the idle standby was unloaded while another stays active', async () => {
    const { manager } = await harness();
    for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
      await manager.install('billing', { version });
    }
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.start('billing', '1.0.0');
    await manager.load('billing', '2.0.0');
    await manager.unload('billing', '2.0.0');
    expect(manager.snapshot('billing')).toMatchObject({ activeVersion: '1.0.0' });
    expect(manager.snapshot('billing')!.standbyVersion).toBeUndefined();
    const log = resetLog();
    planOf({ resources: { load: ['pool'] } });
    const loaded = await manager.load('billing', '3.0.0');
    expect(loaded.standbyVersion).toBe('3.0.0');
    expect(log).toEqual(['beforeLoad@3.0.0', 'load@3.0.0', 'afterLoad@3.0.0:3.0.0']);
  });

  it('stops cleanly when the stop hook fails without a release failure', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.start('billing', '1.0.0');
    resetLog();
    planOf({ fail: ['afterStop'], resources: { load: ['pool'], start: ['timer'] } });
    const error = await rejection(manager.stop('billing', '1.0.0'));
    expect(error.hook).toBe('afterStop');
    expect(error.phase).toBe('stop');
    expect(manager.events().at(-1)!.type).toBe('stop_failed');
    expect(manager.events().at(-2)!.type).not.toBe('resource_release_failed');
    expect(manager.events().at(-1)!.details).toStrictEqual({
      reason: 'extension "billing@1.0.0" hook "afterStop" failed during stop: hook failed: afterStop@1.0.0',
    });
    expect(manager.snapshot('billing')).toMatchObject({ state: 'loaded' });
    expect(manager.snapshot('billing')!.activeVersion).toBeUndefined();
  });

  it('fails promotion without a release failure event when all release calls succeed', async () => {
    const { manager } = await harness();
    planOf({ resources: { load: ['pool'], start: ['timer'] } });
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    resetLog();
    planOf({ fail: ['beforeStop@1.0.0'], resources: { load: ['pool'], start: ['timer'] } });
    const error = await rejection(manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1'] }));
    expect(error.code).toBe('E_LIFECYCLE_ROLLOUT_FAILED');
    const types = eventTypes(manager.events());
    expect(types).not.toContain('resource_release_failed');
    expect(types.at(-1)).toBe('rollout_failed');
    // The failed promotion removed the old runtime, so the old version can be uninstalled.
    const removed = await manager.uninstall('billing', '1.0.0');
    expect(removed).toMatchObject({ state: 'active', activeVersion: '2.0.0', installedVersions: ['2.0.0'] });
  });
});

describe('ExtensionLifecycleManager replay and unload failures', () => {
  it('keeps a newer standby untouched when replaying an already promoted version', async () => {
    const { manager } = await harness();
    await manager.install('billing', { version: '1.0.0' });
    await manager.start('billing', '1.0.0');
    const promoted = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1'] });
    expect(promoted.promoted).toBe(true);
    planOf({ resources: { load: ['pool'] } });
    await manager.install('billing', { version: '3.0.0' });
    await manager.load('billing', '3.0.0');
    const log = resetLog();
    const replay = await manager.rollingUpdate('billing', { version: '2.0.0', nodes: ['node-1'] });
    expect(replay.promoted).toBe(true);
    expect(replay.snapshot.activeVersion).toBe('2.0.0');
    expect(replay.snapshot.standbyVersion).toBe('3.0.0');
    expect(log).toEqual([]);
  });

  it('names beforeUnload and afterUnload hook failures with the unload phase', async () => {
    for (const hook of ['beforeUnload', 'unload', 'afterUnload'] as const) {
      const { manager } = await harness();
      await manager.install('billing', { version: '1.0.0' });
      planOf({ resources: { load: ['pool'] } });
      await manager.load('billing', '1.0.0');
      planOf({ fail: [hook], resources: { load: ['pool'] } });
      const error = await rejection(manager.unload('billing', '1.0.0'));
      expect(error.code).toBe('E_LIFECYCLE_HOOK_FAILED');
      expect(error.hook).toBe(hook);
      expect(error.phase).toBe('unload');
      expect(error.message).toBe(
        `extension "billing@1.0.0" hook "${hook}" failed during unload: hook failed: ${hook}@1.0.0`,
      );
    }
  });

  it('names beforeStop and afterStop hook failures with the stop phase', async () => {
    for (const hook of ['beforeStop', 'afterStop'] as const) {
      const { manager } = await harness();
      await manager.install('billing', { version: '1.0.0' });
      planOf({ resources: { load: ['pool'], start: ['timer'] } });
      await manager.start('billing', '1.0.0');
      planOf({ fail: [hook], resources: { load: ['pool'], start: ['timer'] } });
      const error = await rejection(manager.stop('billing', '1.0.0'));
      expect(error.code).toBe('E_LIFECYCLE_HOOK_FAILED');
      expect(error.hook).toBe(hook);
      expect(error.phase).toBe('stop');
      expect(error.message).toBe(
        `extension "billing@1.0.0" hook "${hook}" failed during stop: hook failed: ${hook}@1.0.0`,
      );
    }
  });
});
