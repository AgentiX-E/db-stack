/**
 * IT-396 — the extension lifecycle on the control plane.
 *
 * Two halves are asserted together. The adapter is driven directly against a
 * real lifecycle manager and a real temporary directory, so every translation
 * between a lifecycle refusal and an HTTP answer is observed as a class rather
 * than described. The listener is then exercised over HTTP to prove the
 * SuperAdmin gate is default-deny, that `authorize` is never consulted for a
 * SuperAdmin route, and that an operator can walk install, load, start, stop,
 * unload, rolling update and uninstall through the surface.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { createExtensionContext } from '../../extension/ExtensionContext.js';
import { releaseReachGuard } from '../../extension/reach-guard.js';
import { ExtensionLifecycleError, ExtensionLifecycleManager } from '../../extension/ExtensionLifecycleManager.js';
import {
  ExtensionDownloadError,
  type DownloadedExtension,
  type ExtensionDownloader,
  type ExtensionDownloadOptions,
  type ExtensionPackageRef,
} from '../../extension/ExtensionDownloader.js';
import { ExtensionRolloutCoordinator } from '../../extension/ExtensionRolloutCoordinator.js';
import { SuperAdminGate } from '../../auth/identity/SuperAdminGate.js';
import { extensionLifecyclePort } from '../adapters.js';
import { ControlServer } from '../server/ControlServer.js';
import { PortConflictError, PortRejectionError } from '../server/PortRejection.js';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'it396-control-lifecycle-'));
  roots.push(directory);
  return directory;
}

afterAll(async () => {
  releaseReachGuard();
  for (const directory of roots) await rm(directory, { recursive: true, force: true });
});

const servers: ControlServer[] = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
});

/** A downloader that writes a minimal module and lets a case fail chosen versions. */
class FixtureDownloader implements ExtensionDownloader {
  readonly downloads: ExtensionPackageRef[] = [];
  readonly removed: string[] = [];
  readonly errors = new Map<string, ExtensionDownloadError>();
  readonly sources = new Map<string, string>();

  async download(ref: ExtensionPackageRef, options: ExtensionDownloadOptions): Promise<DownloadedExtension> {
    this.downloads.push(ref);
    const failure = this.errors.get(`${ref.slotId}@${ref.version}`) ?? this.errors.get(ref.version);
    if (failure !== undefined) throw failure;
    const directory = join(options.rootDirectory, ref.slotId, ref.version);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'index.mjs'),
      this.sources.get(ref.version) ?? 'export function activate() { return 1; }',
      'utf8',
    );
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
    await rm(directory, { recursive: true, force: true });
  }
}

interface LifecycleFixture {
  readonly manager: ExtensionLifecycleManager;
  readonly port: ReturnType<typeof extensionLifecyclePort>;
  readonly downloader: FixtureDownloader;
  readonly coordinator: ExtensionRolloutCoordinator;
}

async function fixture(
  options: { readonly nodeId?: string; readonly downloader?: FixtureDownloader } = {},
): Promise<LifecycleFixture> {
  const context = createExtensionContext({ host: { name: 'it-396-control', version: '3.4.0' } });
  const downloader = options.downloader ?? new FixtureDownloader();
  const coordinator = new ExtensionRolloutCoordinator();
  const manager = new ExtensionLifecycleManager({
    nodeId: options.nodeId ?? 'node-1',
    context,
    rootDirectory: await makeRoot(),
    downloader,
    coordinator,
  });
  return { manager, port: extensionLifecyclePort({ manager }), downloader, coordinator };
}

interface Answer {
  readonly status: number;
  readonly json: unknown;
}

function call(port: number, method: string, path: string, body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        ...(payload === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, json });
        });
      },
    );
    request.on('error', reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

async function listening(options: ConstructorParameters<typeof ControlServer>[0]): Promise<ControlServer> {
  const server = new ControlServer(options);
  await server.start();
  servers.push(server);
  return server;
}

const ROOT_GATE = new SuperAdminGate({ isSuperAdmin: (principalId) => principalId === 'root' });
const READ_SCOPE = (): readonly ['read'] => ['read'];

describe('extensionLifecyclePort translations', () => {
  it('lists, reads and returns null for slots the manager has never seen', async () => {
    const { port } = await fixture();
    expect(port.list!()).toEqual([]);
    expect(port.get!('missing')).toBeNull();
    for (const action of [
      () => port.load!('missing', '1.0.0'),
      () => port.start!('missing', '1.0.0'),
      () => port.stop!('missing', '1.0.0'),
      () => port.unload!('missing', '1.0.0'),
      () => port.restart!('missing', '1.0.0'),
      () => port.uninstall!('missing', '1.0.0'),
    ]) {
      await expect(action()).resolves.toBeNull();
    }
    expect(port.rollouts!('missing')).toBeNull();
    expect(port.rollout!('missing', '1.0.0')).toBeNull();
    // A rollout opened in the shared coordinator for a slot this node has never
    // touched stays invisible through the port.
    const opened = await fixture();
    opened.coordinator.open({ slotId: 'ghost', version: '1.0.0', nodes: ['node-1'] });
    expect(opened.port.rollout!('ghost', '1.0.0')).toBeNull();
    expect(opened.port.rollouts!('ghost')).toBeNull();

    // install is how a slot comes to exist, so it is not gated on prior knowledge.
    const installed = await port.install!('billing', { version: '1.0.0' });
    expect(installed).toMatchObject({ slotId: 'billing', state: 'installed', version: '1.0.0' });
    expect(port.list!()).toHaveLength(1);
    expect(port.get!('billing')).toEqual(installed);

    const loaded = await port.load!('billing', '1.0.0');
    expect(loaded).toMatchObject({ state: 'loaded', standbyVersion: '1.0.0' });
    const started = await port.start!('billing', '1.0.0');
    expect(started).toMatchObject({ state: 'active', activeVersion: '1.0.0' });
    const restarted = await port.restart!('billing');
    expect(restarted).toMatchObject({ state: 'active', activeVersion: '1.0.0' });
    const stopped = await port.stop!('billing', '1.0.0');
    expect(stopped).toMatchObject({ state: 'loaded', standbyVersion: '1.0.0' });
    const unloaded = await port.unload!('billing', '1.0.0');
    expect(unloaded).toMatchObject({ state: 'installed' });
    const removed = await port.uninstall!('billing', '1.0.0');
    expect(removed).toMatchObject({ state: 'absent', installedVersions: [] });

    // An uninstall that names a version the slot does not have is a caller mistake.
    await expect(port.uninstall!('billing', '9.9.9')).rejects.toBeInstanceOf(PortRejectionError);
  });

  it('translates lifecycle state conflicts to conflict and unknown versions to rejection', async () => {
    const { port } = await fixture();
    await port.install!('billing', { version: '1.0.0' });
    await port.install!('billing', { version: '2.0.0' });
    await expect(port.load!('billing', '9.9.9')).rejects.toBeInstanceOf(PortRejectionError);
    await port.start!('billing', '1.0.0');
    // A second version cannot start while the first serves, and the active
    // version cannot be unloaded or installed over.
    await expect(port.start!('billing', '2.0.0')).rejects.toMatchObject({
      message: expect.stringContaining('is serving "1.0.0"'),
    });
    await expect(port.start!('billing', '2.0.0')).rejects.toBeInstanceOf(PortConflictError);
    await expect(port.unload!('billing', '1.0.0')).rejects.toBeInstanceOf(PortConflictError);
    await expect(port.uninstall!('billing', '1.0.0')).rejects.toBeInstanceOf(PortConflictError);
  });

  it('maps an in-progress slot to conflict rather than a rejection', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const slow: ExtensionDownloader = {
      async download(ref): Promise<DownloadedExtension> {
        await gate;
        return {
          slotId: ref.slotId,
          version: ref.version,
          packageName: ref.slotId,
          directory: await makeRoot(),
          entry: join(await makeRoot(), 'index.mjs'),
        };
      },
    };
    const context = createExtensionContext({ host: { name: 'it-396-control', version: '3.4.0' } });
    const manager = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory: await makeRoot(),
      downloader: slow,
    });
    const port = extensionLifecyclePort({ manager });
    const installing = port.install!('billing', { version: '1.0.0' });
    await expect(port.load!('billing', '1.0.0')).rejects.toMatchObject({
      message: 'another lifecycle action for slot "billing" is already in progress',
    });
    await expect(port.load!('billing', '1.0.0')).rejects.toBeInstanceOf(PortConflictError);
    open();
    await expect(installing).resolves.toMatchObject({ state: 'installed' });
  });

  it('leaves a hook failure as a node failure instead of a client refusal', async () => {
    const downloader = new FixtureDownloader();
    downloader.sources.set('1.0.0', "export function activate() { throw new Error('broken hook'); }");
    const { port } = await fixture({ downloader });
    await port.install!('billing', { version: '1.0.0' });
    await expect(port.start!('billing', '1.0.0')).rejects.toBeInstanceOf(ExtensionLifecycleError);
    await expect(port.start!('billing', '1.0.0')).rejects.toMatchObject({ code: 'E_LIFECYCLE_HOOK_FAILED' });
  });

  it('maps download refusals by whether the request or the node is at fault', async () => {
    const missing = new FixtureDownloader();
    missing.errors.set('1.0.0', new ExtensionDownloadError('E_EXTENSION_PACKAGE_NOT_FOUND', 'no such package'));
    const missingFixture = await fixture({ downloader: missing });
    await expect(missingFixture.port.install!('billing', { version: '1.0.0' })).rejects.toBeInstanceOf(
      PortRejectionError,
    );

    for (const code of ['E_EXTENSION_VERSION_NOT_FOUND', 'E_EXTENSION_REGISTRY_NOT_FOUND'] as const) {
      const downloader = new FixtureDownloader();
      downloader.errors.set('1.0.0', new ExtensionDownloadError(code, `refused with ${code}`));
      const scoped = await fixture({ downloader });
      await expect(scoped.port.install!('billing', { version: '1.0.0' })).rejects.toBeInstanceOf(PortRejectionError);
    }

    const corrupt = new FixtureDownloader();
    corrupt.errors.set('1.0.0', new ExtensionDownloadError('E_EXTENSION_INTEGRITY_MISMATCH', 'digest mismatch'));
    const corruptFixture = await fixture({ downloader: corrupt });
    await expect(corruptFixture.port.install!('billing', { version: '1.0.0' })).rejects.toBeInstanceOf(
      ExtensionDownloadError,
    );

    // A non-lifecycle error is rethrown untouched.
    const exploding: ExtensionDownloader = {
      download: () => {
        throw new RangeError('unexpected');
      },
    };
    const context = createExtensionContext({ host: { name: 'it-396-control', version: '3.4.0' } });
    const direct = new ExtensionLifecycleManager({
      nodeId: 'node-1',
      context,
      rootDirectory: await makeRoot(),
      downloader: exploding,
    });
    const directPort = extensionLifecyclePort({ manager: direct });
    await expect(directPort.install!('billing', { version: '1.0.0' })).rejects.toBeInstanceOf(RangeError);
  });

  it('maps rollout refusals, filters rollouts per slot and reports confirmations', async () => {
    const { port, coordinator } = await fixture();
    await port.install!('billing', { version: '1.0.0' });
    await port.start!('billing', '1.0.0');

    const opened = await port.rollingUpdate!('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(opened).toMatchObject({ slotId: 'billing', version: '2.0.0', promoted: false });
    expect(port.rollout!('billing', '2.0.0')).toMatchObject({ phase: 'collecting' });
    expect(port.rollout!('billing', '9.9.9')).toBeNull();

    // Another slot's rollout is not part of this slot's ledger.
    coordinator.open({ slotId: 'audit', version: '2.0.0', nodes: ['node-1'] });
    const rollouts = await port.rollouts!('billing');
    expect(rollouts!.map((verdict) => verdict.slotId)).toEqual(['billing']);

    // An unknown node is the caller's mistake.
    await expect(port.reportRollout!('billing', '2.0.0', { nodeId: 'node-9', ok: true })).rejects.toBeInstanceOf(
      PortRejectionError,
    );
    const ready = await port.reportRollout!('billing', '2.0.0', { nodeId: 'node-2', ok: true });
    expect(ready).toMatchObject({ phase: 'ready', confirmed: ['node-1', 'node-2'] });

    const promoted = await port.rollingUpdate!('billing', { version: '2.0.0', nodes: ['node-1', 'node-2'] });
    expect(promoted).toMatchObject({ promoted: true });

    // A closed ledger and an unopened ledger are both conflicts with node state.
    await expect(port.reportRollout!('billing', '2.0.0', { nodeId: 'node-2', ok: true })).rejects.toBeInstanceOf(
      PortConflictError,
    );
    await expect(port.reportRollout!('billing', '9.9.9', { nodeId: 'node-1', ok: true })).rejects.toBeInstanceOf(
      PortConflictError,
    );

    // An invalid target from the coordinator is the caller's mistake.
    await expect(port.rollingUpdate!('billing', { version: '3.0.0', nodes: [] })).rejects.toBeInstanceOf(
      PortRejectionError,
    );

    // A rollout already marked failed is a conflict with node state.
    coordinator.open({ slotId: 'billing', version: '4.0.0', nodes: ['node-1'] });
    coordinator.fail('billing', '4.0.0', 'operator cancelled');
    await expect(port.rollingUpdate!('billing', { version: '4.0.0', nodes: ['node-1'] })).rejects.toBeInstanceOf(
      PortConflictError,
    );
  });
});

describe('the lifecycle surface over HTTP', () => {
  it('refuses every SuperAdmin route when no gate, no principal or a non-SuperAdmin principal is present', async () => {
    const { port } = await fixture();
    const install = { version: '1.0.0' };

    const noGate = await listening({
      port: 0,
      capabilities: { extensionLifecycle: port },
      authorize: READ_SCOPE,
    });
    const ungated = await call(noGate.port!, 'POST', '/control/extensions/billing/install', install);
    expect(ungated.status).toBe(403);
    expect(ungated.json).toMatchObject({ code: 'E_SUPERADMIN_REQUIRED', status: 403 });
    expect((ungated.json as { detail: string }).detail).toContain('no SuperAdmin gate configured');

    // Plain HTTP carries no client certificate subject, so the default
    // principal is null and the gate cannot be asked about anyone.
    const noPrincipal = await listening({
      port: 0,
      capabilities: { extensionLifecycle: port },
      authorize: READ_SCOPE,
      superAdmin: ROOT_GATE,
    });
    const anonymous = await call(noPrincipal.port!, 'POST', '/control/extensions/billing/install', install);
    expect(anonymous.status).toBe(403);
    expect((anonymous.json as { detail: string }).detail).toContain('requires an authenticated principal');

    const consulted: string[] = [];
    const notRoot = await listening({
      port: 0,
      capabilities: { extensionLifecycle: port },
      authorize: (_peer, route) => {
        consulted.push(route.id);
        return ['read', 'admin', 'superadmin'];
      },
      superAdmin: ROOT_GATE,
      principal: () => 'alice',
    });
    const refused = await call(notRoot.port!, 'POST', '/control/extensions/billing/install', install);
    expect(refused.status).toBe(403);
    expect((refused.json as { detail: string }).detail).toContain('"alice" is not one');
    // A SuperAdmin route is decided by the gate, never by `authorize`.
    expect(consulted).toEqual([]);
  });

  it('walks the whole lifecycle through the surface and reports every refusal with its status', async () => {
    const { port } = await fixture();
    const server = await listening({
      port: 0,
      capabilities: { extensionLifecycle: port },
      authorize: READ_SCOPE,
      superAdmin: ROOT_GATE,
      principal: () => 'root',
    });
    const base = '/control/extensions/billing';

    expect((await call(server.port!, 'GET', '/control/extension-slots')).json).toEqual([]);
    expect((await call(server.port!, 'GET', '/control/extensions/nope')).status).toBe(404);

    const installed = await call(server.port!, 'POST', `${base}/install`, {
      version: '1.0.0',
      packageName: '@agentix-e/billing',
      registry: 'primary',
      entry: 'index.mjs',
    });
    expect(installed.status).toBe(200);
    expect(installed.json).toMatchObject({ slotId: 'billing', state: 'installed', version: '1.0.0' });
    expect((await call(server.port!, 'GET', '/control/extension-slots')).json).toHaveLength(1);
    expect((await call(server.port!, 'GET', base)).status).toBe(200);

    // Unknown version: the adapter rejects the request with 400.
    const unknownVersion = await call(server.port!, 'POST', `${base}/load`, { version: '9.9.9' });
    expect(unknownVersion.status).toBe(400);
    expect(unknownVersion.json).toMatchObject({ code: 'E_PROTOCOL', status: 400 });

    expect((await call(server.port!, 'POST', `${base}/load`, { version: '1.0.0' })).json).toMatchObject({
      state: 'loaded',
    });
    expect((await call(server.port!, 'POST', `${base}/start`, { version: '1.0.0' })).json).toMatchObject({
      state: 'active',
      activeVersion: '1.0.0',
    });
    // Unloading the serving version is a state conflict: 409.
    const unloadingActive = await call(server.port!, 'POST', `${base}/unload`, { version: '1.0.0' });
    expect(unloadingActive.status).toBe(409);
    expect(unloadingActive.json).toMatchObject({ code: 'E_CONFLICT', status: 409 });

    expect((await call(server.port!, 'POST', `${base}/restart`, {})).json).toMatchObject({ state: 'active' });
    expect((await call(server.port!, 'POST', `${base}/stop`, { version: '1.0.0' })).json).toMatchObject({
      state: 'loaded',
    });
    expect((await call(server.port!, 'POST', `${base}/unload`, { version: '1.0.0' })).json).toMatchObject({
      state: 'installed',
    });

    // A rolling update that needs a second node stays collecting, then reports
    // and promotes through the surface.
    const opened = await call(server.port!, 'POST', `${base}/rolling-update`, {
      version: '2.0.0',
      nodes: ['node-1', 'node-2'],
      policy: 'quorum',
    });
    expect(opened.status).toBe(200);
    expect(opened.json).toMatchObject({ promoted: false, verdict: { phase: 'collecting', policy: 'quorum' } });
    expect((await call(server.port!, 'GET', `${base}/rollouts`)).json).toHaveLength(1);
    expect((await call(server.port!, 'GET', `${base}/rollouts/2.0.0`)).json).toMatchObject({
      phase: 'collecting',
    });
    expect((await call(server.port!, 'GET', `${base}/rollouts/9.9.9`)).status).toBe(404);

    const reported = await call(server.port!, 'POST', `${base}/rollouts/2.0.0/report`, {
      nodeId: 'node-2',
      ok: true,
      reason: 'loaded',
    });
    expect(reported.status).toBe(200);
    expect(reported.json).toMatchObject({ phase: 'ready' });

    const promoted = await call(server.port!, 'POST', `${base}/rolling-update`, {
      version: '2.0.0',
      nodes: ['node-1', 'node-2'],
      policy: 'quorum',
    });
    expect(promoted.json).toMatchObject({ promoted: true, snapshot: { activeVersion: '2.0.0' } });

    // A report on a closed ledger is a conflict.
    const closed = await call(server.port!, 'POST', `${base}/rollouts/2.0.0/report`, {
      nodeId: 'node-2',
      ok: true,
    });
    expect(closed.status).toBe(409);
    expect(closed.json).toMatchObject({ code: 'E_CONFLICT' });

    // Promotion retired 1.0.0, so it can be removed straight away, and the
    // newly active version can be stopped and unloaded.
    expect((await call(server.port!, 'POST', `${base}/uninstall`, { version: '1.0.0' })).json).toMatchObject({
      installedVersions: ['2.0.0'],
    });
    expect((await call(server.port!, 'POST', `${base}/stop`, { version: '2.0.0' })).status).toBe(200);
    expect((await call(server.port!, 'POST', `${base}/unload`, { version: '2.0.0' })).status).toBe(200);
  });

  it('reports a node-side failure through the listener as 500 after the adapter lets it through', async () => {
    const downloader = new FixtureDownloader();
    downloader.sources.set('1.0.0', "export function activate() { throw new Error('hook exploded'); }");
    const { port } = await fixture({ downloader });
    const server = await listening({
      port: 0,
      capabilities: { extensionLifecycle: port },
      authorize: READ_SCOPE,
      superAdmin: ROOT_GATE,
      principal: () => 'root',
    });
    await call(server.port!, 'POST', '/control/extensions/billing/install', { version: '1.0.0' });
    const failed = await call(server.port!, 'POST', '/control/extensions/billing/start', { version: '1.0.0' });
    expect(failed.status).toBe(500);
    expect(failed.json).toMatchObject({ code: 'E_HANDLER_FAILED', status: 500 });
  });
});
