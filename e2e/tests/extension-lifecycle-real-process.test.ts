/**
 * E2E — the extension lifecycle on three real processes behind a real mTLS control plane.
 *
 * What only a process boundary can show
 * -------------------------------------
 * The in-process suites drive `ExtensionLifecycleManager` directly. This suite
 * drives the shipping control surface (C-54 … C-66) over HTTPS against three
 * separate node processes, each with its own install root, its own manager and a
 * rollout ledger that lives in a file every process opens:
 *
 *   - every write endpoint is gated by a SuperAdmin principal read from the
 *     client certificate's subject (CN); a peer node's certificate is refused
 *     with `403 E_SUPERADMIN_REQUIRED`, and a caller with no certificate or a
 *     certificate from another CA never completes the handshake;
 *   - `install` downloads a real gzipped tarball from a real HTTP npm registry
 *     stub, verifies its sha512 integrity, unpacks it under the slot directory
 *     and sends the configured bearer token on the packument and the same-origin
 *     tarball, never on a refusal it reports;
 *   - the full lifecycle on one process — install, load, start, restart (active
 *     and standby), stop, unload, uninstall — runs the hook order the contract
 *     names and releases every resource it registered;
 *   - a rolling update opens one shared confirmation ledger, collects each
 *     node's report from a different process, promotes only when the policy is
 *     satisfied (all / quorum), switches the previous version out on the node
 *     that promotes, and fails without partial promotion when a node cannot load
 *     or cannot activate the new version.
 *
 * Acceptance criteria:
 *   EXT.1  write endpoints refuse a non-SuperAdmin certificate and an unverified
 *          client; reads are allowed with any trusted node certificate
 *   EXT.2  install fetches from the registry with credentials and checks them
 *   EXT.3  load / start / restart / stop / unload / uninstall follow the hook
 *          order and hold and release exactly the resources each scope opened
 *   EXT.4  state conflicts answer 409, unknown slots 404, bad versions 400
 *   EXT.5  a three-node rolling update with policy `all` promotes only after all
 *          three processes reported, and each node promotes itself on re-entry
 *   EXT.6  a `quorum` rollout advances on a majority, including a confirmation
 *          posted through C-66 by another node
 *   EXT.7  a version whose `load` fails stops the rollout at the failure
 *          threshold; a version whose `activate` fails marks the rollout failed
 *          and keeps the previous version serving
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { request as httpsRequest } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EXTENSION_PACKAGE_NAME, buildExtensionReleases } from '../harness/extension-lifecycle-fixtures.mjs';
import { ChildNode, makeCertificates, makeTempDir, removeTempDir } from '../harness/support';

const HARNESS_DIR = join(import.meta.dirname, '..', 'harness');
const NODE_IDS = ['ext-1', 'ext-2', 'ext-3'] as const;
const SLOT = 'billing';
const REGISTRY_TOKEN = 'registry-token-for-e2e';

type CertBundle = ReturnType<typeof makeCertificates>['nodes'][number];

interface TraceEntry {
  node: string | null;
  version: string;
  event: string;
  slot?: string;
  phase?: string;
  loaded?: string | null;
  activated?: string | null;
  resource?: string;
}

interface TestNode {
  readonly nodeId: string;
  readonly cert: CertBundle;
  readonly child: ChildNode;
  readonly port: number;
  readonly traceFile: string;
  readonly rootDirectory: string;
}

interface ResourceView {
  name: string;
  kind: string;
  phase: string;
  version: string;
}

interface SlotSnapshot {
  slotId: string;
  state: string;
  version?: string;
  activeVersion?: string;
  standbyVersion?: string;
  installedVersions: string[];
  resources: ResourceView[];
  busy: boolean;
}

interface RolloutVerdict {
  slotId: string;
  version: string;
  policy: string;
  phase: string;
  nodes: string[];
  confirmed: string[];
  failed: Array<{ nodeId: string; reason?: string }>;
  missing: string[];
  ready: boolean;
  reason?: string;
}

interface RolloutOutcome {
  slotId: string;
  version: string;
  verdict: RolloutVerdict;
  promoted: boolean;
  snapshot: SlotSnapshot;
}

interface ControlAnswer {
  status: number;
  body: any;
}

interface RegistryRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface Registry {
  url: string;
  requests: RegistryRequest[];
  close(): Promise<void>;
}

const dirs: string[] = [];
const nodes: TestNode[] = [];
let certs: ReturnType<typeof makeCertificates>;
let registry: Registry;

/** Every `require`/hook trace entry one process wrote, oldest first. */
function traceOf(node: TestNode): TraceEntry[] {
  if (!existsSync(node.traceFile)) return [];
  return readFileSync(node.traceFile, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as TraceEntry);
}

/** The trace entries written since a previous call, so one step can be asserted alone. */
function traceSince(node: TestNode, mark: number): Array<[string, string]> {
  return traceOf(node)
    .slice(mark)
    .map((entry) => [`${entry.version}:${entry.event}`, entry.node ?? '']);
}

function countOf(node: TestNode): number {
  return traceOf(node).length;
}

/** One HTTPS exchange against a node's control plane, authenticated with a node certificate. */
function callTls(
  port: number,
  cert: { key?: string; cert?: string; ca: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<ControlAnswer> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        servername: 'localhost',
        ca: cert.ca,
        ...(cert.key === undefined ? {} : { key: cert.key }),
        ...(cert.cert === undefined ? {} : { cert: cert.cert }),
        rejectUnauthorized: true,
        headers:
          payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) },
      },
      (res) => {
        res.on('error', reject);
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: Number(res.statusCode), body: text.length === 0 ? null : JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Call any node with the SuperAdmin certificate (the first node's certificate). */
function asAdmin(node: TestNode, method: string, path: string, body?: unknown): Promise<ControlAnswer> {
  return callTls(node.port, certs.nodes[0]!, method, path, body);
}

/** Call a node with its own certificate, whose subject is that node's CN. */
function asSelf(node: TestNode, method: string, path: string, body?: unknown): Promise<ControlAnswer> {
  return callTls(node.port, node.cert, method, path, body);
}

function nodeById(nodeId: string): TestNode {
  const found = nodes.find((node) => node.nodeId === nodeId);
  if (found === undefined) throw new Error(`unknown test node ${nodeId}`);
  return found;
}

function snapshotOf(body: any): SlotSnapshot {
  return body as SlotSnapshot;
}

function resourceKeys(snapshot: SlotSnapshot): string[] {
  return snapshot.resources.map((resource) => `${resource.version}/${resource.phase}/${resource.name}`).sort();
}

/**
 * One local npm registry stub over HTTP.
 *
 * It answers the packument and tarballs from `buildExtensionReleases`, computes
 * the integrity of the bytes it actually serves, and records the Authorization
 * header of every request so a suite can assert what the host sent and where.
 * Any request without the configured bearer token is refused with 401.
 */
async function startRegistry(token: string): Promise<Registry> {
  const requests: RegistryRequest[] = [];
  let releases: ReturnType<typeof buildExtensionReleases> | null = null;
  let base = '';
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = decodeURIComponent(url.pathname);
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    requests.push({ method: req.method ?? '', path, authorization });
    if (authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && path === `/${EXTENSION_PACKAGE_NAME}`) {
      const payload = Buffer.from(JSON.stringify(releases!.packument));
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.method === 'GET' && path.startsWith('/tarballs/')) {
      const version = path.slice('/tarballs/'.length).replace(/\.tgz$/u, '');
      const release = releases!.releases.get(version);
      if (release === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'no such version' }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(release.bytes.length),
      });
      res.end(release.bytes);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
  releases = buildExtensionReleases(
    (version) => `${base}/tarballs/${version}.tgz`,
    (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  );
  return {
    url: base,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

/** Spawn one lifecycle node process and wait for its control plane to report its port. */
async function spawnLifecycleNode(
  nodeId: string,
  cert: CertBundle,
  env: { readonly rootDirectory: string; readonly traceFile: string; readonly rolloutFile: string },
): Promise<TestNode> {
  const child = spawn(process.execPath, [join(HARNESS_DIR, 'extension-lifecycle-node.mjs')], {
    env: {
      ...process.env,
      EXTENSION_LIFECYCLE_NODE_CONFIG: JSON.stringify({
        nodeId,
        rootDirectory: env.rootDirectory,
        registries: [
          { name: 'main', url: registry.url, scope: '@acme', auth: { type: 'bearer', token: REGISTRY_TOKEN } },
          { name: 'locked', url: registry.url, auth: { type: 'bearer', token: 'wrong-token' } },
        ],
        defaultRegistry: 'main',
        rolloutFile: env.rolloutFile,
        traceFile: env.traceFile,
        tls: { key: cert.key, cert: cert.cert, ca: cert.ca },
        superAdminPrincipal: 'raft-node-1',
      }),
      LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const node = new ChildNode(`extension-${nodeId}`, child);
  const ready = await node.waitForType('ready', 60_000);
  const data = ready.data as { port: number; nodeId: string };
  return { nodeId, cert, child: node, port: data.port, traceFile: env.traceFile, rootDirectory: env.rootDirectory };
}

beforeAll(async () => {
  certs = makeCertificates(NODE_IDS.length);
  const dir = makeTempDir('extension-lifecycle');
  dirs.push(dir);
  registry = await startRegistry(REGISTRY_TOKEN);
  const rolloutFile = join(dir, 'rollouts.json');
  for (const [index, nodeId] of NODE_IDS.entries()) {
    const nodeDir = join(dir, nodeId);
    const spawned = await spawnLifecycleNode(nodeId, certs.nodes[index]!, {
      rootDirectory: join(nodeDir, 'extensions'),
      traceFile: join(nodeDir, 'trace.log'),
      rolloutFile,
    });
    nodes.push(spawned);
  }
}, 180_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.child.terminate().catch(() => undefined)));
  await registry?.close().catch(() => undefined);
  for (const dir of dirs) removeTempDir(dir);
});

describe('the extension lifecycle on real processes', () => {
  it('EXT.1: the SuperAdmin gate reads the certificate subject and refuses everyone else', async () => {
    // A trusted node certificate that is not the SuperAdmin may read.
    const listed = await asSelf(nodeById('ext-2'), 'GET', '/control/extension-slots');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([]);

    // ... and may not write.
    const refused = await asSelf(nodeById('ext-2'), 'POST', `/control/extensions/${SLOT}/install`, {
      version: '1.0.0',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('E_SUPERADMIN_REQUIRED');

    // The same certificate that is refused on install is the one the suite uses
    // as the SuperAdmin elsewhere: the gate keys on the subject, not the CA.
    const readBySubject = await asSelf(nodeById('ext-1'), 'GET', '/control/extension-slots');
    expect(readBySubject.status).toBe(200);

    // A caller presenting no client certificate cannot complete the handshake.
    await expect(
      callTls(nodeById('ext-1').port, { ca: certs.caPem }, 'GET', '/control/extension-slots'),
    ).rejects.toThrow();

    // Nor can one signed by another CA.
    await expect(
      callTls(
        nodeById('ext-1').port,
        { key: certs.rogue.key, cert: certs.rogue.cert, ca: certs.caPem },
        'GET',
        '/control/extension-slots',
      ),
    ).rejects.toThrow();

    // A refused write left no slot behind anywhere.
    expect((await asAdmin(nodeById('ext-1'), 'GET', '/control/extension-slots')).body).toEqual([]);
  }, 30_000);

  it('EXT.2: install downloads a real tarball with registry credentials and rejects a 401', async () => {
    const node = nodeById('ext-1');
    const before = registry.requests.length;
    const installed = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/install`, {
      version: '1.0.0',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(installed.status).toBe(200);
    const snapshot = snapshotOf(installed.body);
    expect(snapshot.state).toBe('installed');
    expect(snapshot.version).toBe('1.0.0');
    expect(snapshot.installedVersions).toEqual(['1.0.0']);
    expect(snapshot.resources).toEqual([]);
    // Install runs no hooks.
    expect(traceOf(node)).toEqual([]);

    // Both the packument and the tarball carried the bearer token.
    const fetched = registry.requests.slice(before);
    expect(fetched.map((entry) => entry.path)).toEqual([`/${EXTENSION_PACKAGE_NAME}`, '/tarballs/1.0.0.tgz']);
    for (const entry of fetched) expect(entry.authorization).toBe(`Bearer ${REGISTRY_TOKEN}`);

    // The tarball was unpacked under this node's own root, and its manifest is real.
    const manifestPath = join(node.rootDirectory, SLOT, '1.0.0', 'package.json');
    expect(existsSync(manifestPath)).toBe(true);
    expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toMatchObject({
      name: EXTENSION_PACKAGE_NAME,
      version: '1.0.0',
    });

    // Reinstalling the same version is a no-op: no second download.
    const requestsAfterInstall = registry.requests.length;
    const again = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/install`, {
      version: '1.0.0',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(again.status).toBe(200);
    expect(registry.requests.length).toBe(requestsAfterInstall);

    // A registry configured with the wrong token answers 401; the install fails
    // and the refusal names the status without echoing the credential.
    const locked = await asAdmin(node, 'POST', '/control/extensions/billing-locked/install', {
      version: '1.0.0',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'locked',
    });
    expect(locked.status).toBe(500);
    expect(locked.body.code).toBe('E_HANDLER_FAILED');
    expect(locked.body.detail).toContain('401');
    expect(JSON.stringify(locked.body)).not.toContain('wrong-token');
    expect(registry.requests.at(-1)?.authorization).toBe('Bearer wrong-token');

    // An unconfigured registry name is the caller's mistake, so it is a 400.
    const unknownRegistry = await asAdmin(node, 'POST', '/control/extensions/billing-locked/install', {
      version: '1.0.0',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'nowhere',
    });
    expect(unknownRegistry.status).toBe(400);
    expect(unknownRegistry.body.code).toBe('E_PROTOCOL');
  }, 30_000);

  it('EXT.3: load, start, restart, stop, unload and uninstall run the hook order and release resources', async () => {
    const node = nodeById('ext-1');
    const slotPath = `/control/extensions/${SLOT}`;

    // load: beforeLoad → load → afterLoad, with the standby pool held.
    let mark = countOf(node);
    const loaded = await asAdmin(node, 'POST', `${slotPath}/load`, { version: '1.0.0' });
    expect(loaded.status).toBe(200);
    expect(snapshotOf(loaded.body)).toMatchObject({
      state: 'loaded',
      version: '1.0.0',
      standbyVersion: '1.0.0',
      installedVersions: ['1.0.0'],
    });
    expect(resourceKeys(snapshotOf(loaded.body))).toEqual(['1.0.0/load/standby-pool']);
    expect(traceSince(node, mark)).toEqual([
      ['1.0.0:beforeLoad', 'ext-1'],
      ['1.0.0:load', 'ext-1'],
      ['1.0.0:afterLoad', 'ext-1'],
    ]);

    // Uninstalling a loaded version would strand its standby scope.
    const uninstallLoaded = await asAdmin(node, 'POST', `${slotPath}/uninstall`, { version: '1.0.0' });
    expect(uninstallLoaded.status).toBe(409);
    expect(uninstallLoaded.body.code).toBe('E_CONFLICT');

    // start: beforeStart → activate → afterStart; the standby scope stays held.
    mark = countOf(node);
    const started = await asAdmin(node, 'POST', `${slotPath}/start`, { version: '1.0.0' });
    expect(started.status).toBe(200);
    expect(snapshotOf(started.body)).toMatchObject({
      state: 'active',
      activeVersion: '1.0.0',
      standbyVersion: '1.0.0',
    });
    expect(resourceKeys(snapshotOf(started.body))).toEqual(['1.0.0/load/standby-pool', '1.0.0/start/serving-timer']);
    expect(traceSince(node, mark)).toEqual([
      ['1.0.0:beforeStart', 'ext-1'],
      ['1.0.0:activate', 'ext-1'],
      ['1.0.0:afterStart', 'ext-1'],
    ]);

    // Starting the already-active version is an idempotent answer with no hooks.
    mark = countOf(node);
    const startedAgain = await asAdmin(node, 'POST', `${slotPath}/start`, { version: '1.0.0' });
    expect(startedAgain.status).toBe(200);
    expect(traceSince(node, mark)).toEqual([]);

    // restart on the active version: stop hooks, release, then start hooks.
    mark = countOf(node);
    const restarted = await asAdmin(node, 'POST', `${slotPath}/restart`);
    expect(restarted.status).toBe(200);
    expect(snapshotOf(restarted.body)).toMatchObject({ state: 'active', activeVersion: '1.0.0' });
    expect(traceSince(node, mark)).toEqual([
      ['1.0.0:beforeStop', 'ext-1'],
      ['1.0.0:deactivate', 'ext-1'],
      ['1.0.0:afterStop', 'ext-1'],
      ['1.0.0:release:serving-timer', 'ext-1'],
      ['1.0.0:beforeStart', 'ext-1'],
      ['1.0.0:activate', 'ext-1'],
      ['1.0.0:afterStart', 'ext-1'],
    ]);
    expect(resourceKeys(snapshotOf(restarted.body))).toEqual(['1.0.0/load/standby-pool', '1.0.0/start/serving-timer']);

    // stop: beforeStop → deactivate → afterStop, then release the start scope.
    mark = countOf(node);
    const stopped = await asAdmin(node, 'POST', `${slotPath}/stop`, { version: '1.0.0' });
    expect(stopped.status).toBe(200);
    expect(snapshotOf(stopped.body)).toMatchObject({
      state: 'loaded',
      version: '1.0.0',
      standbyVersion: '1.0.0',
    });
    expect(snapshotOf(stopped.body).activeVersion).toBeUndefined();
    expect(resourceKeys(snapshotOf(stopped.body))).toEqual(['1.0.0/load/standby-pool']);
    expect(traceSince(node, mark)).toEqual([
      ['1.0.0:beforeStop', 'ext-1'],
      ['1.0.0:deactivate', 'ext-1'],
      ['1.0.0:afterStop', 'ext-1'],
      ['1.0.0:release:serving-timer', 'ext-1'],
    ]);

    // restart on a standby version: unload hooks, then load hooks.
    mark = countOf(node);
    const restartedStandby = await asAdmin(node, 'POST', `${slotPath}/restart`, { version: '1.0.0' });
    expect(restartedStandby.status).toBe(200);
    expect(snapshotOf(restartedStandby.body)).toMatchObject({ state: 'loaded', standbyVersion: '1.0.0' });
    expect(traceSince(node, mark)).toEqual([
      ['1.0.0:beforeUnload', 'ext-1'],
      ['1.0.0:unload', 'ext-1'],
      ['1.0.0:afterUnload', 'ext-1'],
      ['1.0.0:release:standby-pool', 'ext-1'],
      ['1.0.0:beforeLoad', 'ext-1'],
      ['1.0.0:load', 'ext-1'],
      ['1.0.0:afterLoad', 'ext-1'],
    ]);

    // A version nobody installed is the caller's mistake.
    const unknownVersion = await asAdmin(node, 'POST', `${slotPath}/load`, { version: '9.9.9' });
    expect(unknownVersion.status).toBe(400);
    expect(unknownVersion.body.code).toBe('E_PROTOCOL');

    // unload the standby version, then uninstall it.
    mark = countOf(node);
    const unloaded = await asAdmin(node, 'POST', `${slotPath}/unload`, { version: '1.0.0' });
    expect(unloaded.status).toBe(200);
    expect(snapshotOf(unloaded.body)).toMatchObject({ state: 'installed', installedVersions: ['1.0.0'] });
    expect(snapshotOf(unloaded.body).resources).toEqual([]);
    expect(traceSince(node, mark)).toEqual([
      ['1.0.0:beforeUnload', 'ext-1'],
      ['1.0.0:unload', 'ext-1'],
      ['1.0.0:afterUnload', 'ext-1'],
      ['1.0.0:release:standby-pool', 'ext-1'],
    ]);

    const uninstalled = await asAdmin(node, 'POST', `${slotPath}/uninstall`, { version: '1.0.0' });
    expect(uninstalled.status).toBe(200);
    expect(snapshotOf(uninstalled.body)).toMatchObject({ state: 'absent', installedVersions: [] });
    expect(existsSync(join(node.rootDirectory, SLOT, '1.0.0'))).toBe(false);

    // State conflicts with two versions installed: start while another serves,
    // unload while active, stop while nothing is loaded.
    const reinstallFirst = await asAdmin(node, 'POST', `${slotPath}/install`, {
      version: '1.0.0',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(reinstallFirst.status).toBe(200);
    const installSecond = await asAdmin(node, 'POST', `${slotPath}/install`, {
      version: '2.0.0',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(installSecond.status).toBe(200);
    expect(snapshotOf(installSecond.body).installedVersions).toEqual(['1.0.0', '2.0.0']);

    // start on an installed version loads it first, then starts it.
    mark = countOf(node);
    const startedFirst = await asAdmin(node, 'POST', `${slotPath}/start`, { version: '1.0.0' });
    expect(startedFirst.status).toBe(200);
    expect(snapshotOf(startedFirst.body)).toMatchObject({ state: 'active', activeVersion: '1.0.0' });
    expect(traceSince(node, mark)).toEqual([
      ['1.0.0:beforeLoad', 'ext-1'],
      ['1.0.0:load', 'ext-1'],
      ['1.0.0:afterLoad', 'ext-1'],
      ['1.0.0:beforeStart', 'ext-1'],
      ['1.0.0:activate', 'ext-1'],
      ['1.0.0:afterStart', 'ext-1'],
    ]);

    mark = countOf(node);
    const startConflict = await asAdmin(node, 'POST', `${slotPath}/start`, { version: '2.0.0' });
    expect(startConflict.status).toBe(409);
    expect(startConflict.body.code).toBe('E_CONFLICT');
    expect(traceSince(node, mark)).toEqual([]);

    const unloadActive = await asAdmin(node, 'POST', `${slotPath}/unload`, { version: '1.0.0' });
    expect(unloadActive.status).toBe(409);
    const stopUnloaded = await asAdmin(node, 'POST', `${slotPath}/stop`, { version: '2.0.0' });
    expect(stopUnloaded.status).toBe(409);

    const stopFirst = await asAdmin(node, 'POST', `${slotPath}/stop`, { version: '1.0.0' });
    expect(stopFirst.status).toBe(200);
    const unloadFirst = await asAdmin(node, 'POST', `${slotPath}/unload`, { version: '1.0.0' });
    expect(unloadFirst.status).toBe(200);
    const uninstallFirst = await asAdmin(node, 'POST', `${slotPath}/uninstall`, { version: '1.0.0' });
    expect(uninstallFirst.status).toBe(200);
    expect(snapshotOf(uninstallFirst.body)).toMatchObject({
      state: 'installed',
      version: '2.0.0',
      installedVersions: ['2.0.0'],
    });
    const uninstallSecond = await asAdmin(node, 'POST', `${slotPath}/uninstall`, { version: '2.0.0' });
    expect(uninstallSecond.status).toBe(200);
    expect(snapshotOf(uninstallSecond.body)).toMatchObject({ state: 'absent', installedVersions: [] });
  }, 60_000);

  it('EXT.4: unknown slots answer 404 and malformed bodies answer 400', async () => {
    const node = nodeById('ext-1');
    expect((await asAdmin(node, 'GET', '/control/extensions/nope')).status).toBe(404);
    expect((await asAdmin(node, 'GET', '/control/extensions/nope')).body.code).toBe('E_NOT_FOUND');
    expect((await asAdmin(node, 'POST', '/control/extensions/nope/stop', { version: '1.0.0' })).status).toBe(404);
    expect((await asAdmin(node, 'POST', '/control/extensions/nope/load', { version: '1.0.0' })).status).toBe(404);

    const malformed = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/install`, {});
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('E_PROTOCOL');

    const malformedStop = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/stop`, { version: 7 });
    expect(malformedStop.status).toBe(400);
    expect(malformedStop.body.code).toBe('E_PROTOCOL');

    // The lifecycle suite left the slot known but empty; a read of it is a snapshot.
    const listed = await asAdmin(node, 'GET', `/control/extensions/${SLOT}`);
    expect(listed.status).toBe(200);
    expect(snapshotOf(listed.body)).toMatchObject({ slotId: SLOT, state: 'absent', installedVersions: [] });
  }, 30_000);

  it('EXT.5: a three-node rolling update promotes only after every node reported', async () => {
    // Start 1.0.0 on all three nodes so each has a version to switch away from.
    for (const node of nodes) {
      const installed = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/install`, {
        version: '1.0.0',
        packageName: EXTENSION_PACKAGE_NAME,
        registry: 'main',
      });
      expect(installed.status, `${node.nodeId} install`).toBe(200);
      const started = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/start`, { version: '1.0.0' });
      expect(started.status, `${node.nodeId} start`).toBe(200);
      expect(resourceKeys(snapshotOf(started.body))).toEqual(['1.0.0/load/standby-pool', '1.0.0/start/serving-timer']);
    }

    const first = nodeById('ext-1');
    const second = nodeById('ext-2');
    const third = nodeById('ext-3');
    const marks = new Map(nodes.map((node) => [node.nodeId, countOf(node)]));

    // First confirmation: nothing promoted on ext-1.
    const one = await asAdmin(first, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '2.0.0',
      nodes: [...NODE_IDS],
      policy: 'all',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(one.status).toBe(200);
    const firstOutcome = one.body as RolloutOutcome;
    expect(firstOutcome.promoted).toBe(false);
    expect(firstOutcome.verdict).toMatchObject({
      slotId: SLOT,
      version: '2.0.0',
      policy: 'all',
      phase: 'collecting',
      confirmed: ['ext-1'],
      missing: ['ext-2', 'ext-3'],
      failed: [],
      ready: false,
    });
    expect(firstOutcome.snapshot.activeVersion).toBe('1.0.0');
    expect(firstOutcome.snapshot.standbyVersion).toBe('2.0.0');
    expect(resourceKeys(firstOutcome.snapshot)).toEqual([
      '1.0.0/load/standby-pool',
      '1.0.0/start/serving-timer',
      '2.0.0/load/standby-pool',
    ]);
    expect(traceSince(first, marks.get('ext-1')!)).toEqual([
      ['2.0.0:beforeLoad', 'ext-1'],
      ['2.0.0:load', 'ext-1'],
      ['2.0.0:afterLoad', 'ext-1'],
    ]);

    // Another process reads the same verdict from the shared ledger.
    const readBySecond = await asAdmin(second, 'GET', `/control/extensions/${SLOT}/rollouts/2.0.0`);
    expect(readBySecond.status).toBe(200);
    expect(readBySecond.body).toMatchObject({ phase: 'collecting', confirmed: ['ext-1'], ready: false });

    // Second confirmation: still not enough under `all`.
    const two = await asAdmin(second, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '2.0.0',
      nodes: [...NODE_IDS],
      policy: 'all',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(two.status).toBe(200);
    expect((two.body as RolloutOutcome).promoted).toBe(false);
    expect((two.body as RolloutOutcome).verdict).toMatchObject({
      phase: 'collecting',
      confirmed: ['ext-1', 'ext-2'],
      missing: ['ext-3'],
    });
    expect(snapshotOf((two.body as RolloutOutcome).snapshot).activeVersion).toBe('1.0.0');

    // Third confirmation reaches the policy and promotes on the node that reported.
    const three = await asAdmin(third, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '2.0.0',
      nodes: [...NODE_IDS],
      policy: 'all',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(three.status).toBe(200);
    const thirdOutcome = three.body as RolloutOutcome;
    expect(thirdOutcome.promoted).toBe(true);
    expect(thirdOutcome.verdict).toMatchObject({
      phase: 'promoted',
      confirmed: ['ext-1', 'ext-2', 'ext-3'],
      missing: [],
      ready: true,
    });
    expect(thirdOutcome.snapshot).toMatchObject({
      state: 'active',
      activeVersion: '2.0.0',
      standbyVersion: '2.0.0',
    });
    // The previous version's resources are gone; only the new version's remain.
    expect(resourceKeys(thirdOutcome.snapshot)).toEqual(['2.0.0/load/standby-pool', '2.0.0/start/serving-timer']);
    // Load 2.0.0 in standby, start it, then stop and unload 1.0.0 — in that order.
    expect(traceSince(third, marks.get('ext-3')!)).toEqual([
      ['2.0.0:beforeLoad', 'ext-3'],
      ['2.0.0:load', 'ext-3'],
      ['2.0.0:afterLoad', 'ext-3'],
      ['2.0.0:beforeStart', 'ext-3'],
      ['2.0.0:activate', 'ext-3'],
      ['2.0.0:afterStart', 'ext-3'],
      ['1.0.0:beforeStop', 'ext-3'],
      ['1.0.0:deactivate', 'ext-3'],
      ['1.0.0:afterStop', 'ext-3'],
      ['1.0.0:release:serving-timer', 'ext-3'],
      ['1.0.0:beforeUnload', 'ext-3'],
      ['1.0.0:unload', 'ext-3'],
      ['1.0.0:afterUnload', 'ext-3'],
      ['1.0.0:release:standby-pool', 'ext-3'],
    ]);

    // The two nodes that already loaded 2.0.0 promote themselves on re-entry.
    for (const node of [first, second]) {
      const promoted = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
        version: '2.0.0',
        nodes: [...NODE_IDS],
        policy: 'all',
        packageName: EXTENSION_PACKAGE_NAME,
        registry: 'main',
      });
      expect(promoted.status, `${node.nodeId} promote`).toBe(200);
      const outcome = promoted.body as RolloutOutcome;
      expect(outcome.promoted).toBe(true);
      expect(outcome.verdict.phase).toBe('promoted');
      expect(outcome.snapshot).toMatchObject({ activeVersion: '2.0.0', standbyVersion: '2.0.0' });
      expect(resourceKeys(outcome.snapshot)).toEqual(['2.0.0/load/standby-pool', '2.0.0/start/serving-timer']);
    }
    // The re-entry start hooks ran once; the load hooks did not run a second time.
    expect(traceSince(first, marks.get('ext-1')!)).toEqual([
      ['2.0.0:beforeLoad', 'ext-1'],
      ['2.0.0:load', 'ext-1'],
      ['2.0.0:afterLoad', 'ext-1'],
      ['2.0.0:beforeStart', 'ext-1'],
      ['2.0.0:activate', 'ext-1'],
      ['2.0.0:afterStart', 'ext-1'],
      ['1.0.0:beforeStop', 'ext-1'],
      ['1.0.0:deactivate', 'ext-1'],
      ['1.0.0:afterStop', 'ext-1'],
      ['1.0.0:release:serving-timer', 'ext-1'],
      ['1.0.0:beforeUnload', 'ext-1'],
      ['1.0.0:unload', 'ext-1'],
      ['1.0.0:afterUnload', 'ext-1'],
      ['1.0.0:release:standby-pool', 'ext-1'],
    ]);

    // Every process is now serving 2.0.0 with only its own resources.
    for (const node of nodes) {
      const snapshot = await asAdmin(node, 'GET', `/control/extensions/${SLOT}`);
      expect(snapshot.status).toBe(200);
      expect(snapshotOf(snapshot.body)).toMatchObject({ state: 'active', activeVersion: '2.0.0' });
      expect(resourceKeys(snapshotOf(snapshot.body))).toEqual(['2.0.0/load/standby-pool', '2.0.0/start/serving-timer']);
    }

    const listedRollouts = await asAdmin(first, 'GET', `/control/extensions/${SLOT}/rollouts`);
    expect(listedRollouts.status).toBe(200);
    expect(listedRollouts.body).toHaveLength(1);
    expect(listedRollouts.body[0]).toMatchObject({ version: '2.0.0', phase: 'promoted', ready: true });
  }, 90_000);

  it('EXT.6: a quorum rollout accepts a confirmation posted through C-66 and promotes', async () => {
    const first = nodeById('ext-1');
    const second = nodeById('ext-2');
    const third = nodeById('ext-3');
    const marks = new Map(nodes.map((node) => [node.nodeId, countOf(node)]));

    // One node loads 2.1.0; a majority of three is two, so it stays collecting.
    const one = await asAdmin(first, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '2.1.0',
      nodes: [...NODE_IDS],
      policy: 'quorum',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(one.status).toBe(200);
    expect((one.body as RolloutOutcome).promoted).toBe(false);
    expect((one.body as RolloutOutcome).verdict).toMatchObject({
      policy: 'quorum',
      phase: 'collecting',
      confirmed: ['ext-1'],
      missing: ['ext-2', 'ext-3'],
    });

    // A node that is not a target of the rollout is refused by the ledger.
    const unknownNode = await asAdmin(second, 'POST', `/control/extensions/${SLOT}/rollouts/2.1.0/report`, {
      nodeId: 'ext-9',
      ok: true,
    });
    expect(unknownNode.status).toBe(400);
    expect(unknownNode.body.code).toBe('E_PROTOCOL');

    // A malformed report is a 400; a report for a rollout nobody opened is a 409.
    const malformed = await asAdmin(second, 'POST', `/control/extensions/${SLOT}/rollouts/2.1.0/report`, {
      nodeId: 'ext-2',
      ok: 'yes',
    });
    expect(malformed.status).toBe(400);
    const unknownRollout = await asAdmin(second, 'POST', `/control/extensions/${SLOT}/rollouts/9.9.9/report`, {
      nodeId: 'ext-2',
      ok: true,
    });
    expect(unknownRollout.status).toBe(409);
    const unknownSlot = await asAdmin(second, 'POST', '/control/extensions/nope/rollouts/1.0.0/report', {
      nodeId: 'ext-2',
      ok: true,
    });
    expect(unknownSlot.status).toBe(404);

    // Recording the decisive confirmation through C-66 reaches the policy.
    const reported = await asAdmin(second, 'POST', `/control/extensions/${SLOT}/rollouts/2.1.0/report`, {
      nodeId: 'ext-2',
      ok: true,
    });
    expect(reported.status).toBe(200);
    expect(reported.body).toMatchObject({
      phase: 'ready',
      confirmed: ['ext-1', 'ext-2'],
      missing: ['ext-3'],
      ready: true,
    });
    // The report recorded a confirmation; it did not start anything on ext-2.
    expect(traceSince(second, marks.get('ext-2')!)).toEqual([]);

    // A ready ledger is observed by the third process.
    const seenByThird = await asAdmin(third, 'GET', `/control/extensions/${SLOT}/rollouts/2.1.0`);
    expect(seenByThird.status).toBe(200);
    expect(seenByThird.body).toMatchObject({ phase: 'ready', ready: true, confirmed: ['ext-1', 'ext-2'] });

    // ext-2 loads and starts 2.1.0, then promotes it in the same call.
    const promotedBySecond = await asAdmin(second, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '2.1.0',
      nodes: [...NODE_IDS],
      policy: 'quorum',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(promotedBySecond.status).toBe(200);
    const secondOutcome = promotedBySecond.body as RolloutOutcome;
    expect(secondOutcome.promoted).toBe(true);
    expect(secondOutcome.verdict).toMatchObject({ phase: 'promoted', ready: true });
    expect(secondOutcome.snapshot).toMatchObject({ activeVersion: '2.1.0' });
    expect(traceSince(second, marks.get('ext-2')!)).toEqual([
      ['2.1.0:beforeLoad', 'ext-2'],
      ['2.1.0:load', 'ext-2'],
      ['2.1.0:afterLoad', 'ext-2'],
      ['2.1.0:beforeStart', 'ext-2'],
      ['2.1.0:activate', 'ext-2'],
      ['2.1.0:afterStart', 'ext-2'],
      ['2.0.0:beforeStop', 'ext-2'],
      ['2.0.0:deactivate', 'ext-2'],
      ['2.0.0:afterStop', 'ext-2'],
      ['2.0.0:release:serving-timer', 'ext-2'],
      ['2.0.0:beforeUnload', 'ext-2'],
      ['2.0.0:unload', 'ext-2'],
      ['2.0.0:afterUnload', 'ext-2'],
      ['2.0.0:release:standby-pool', 'ext-2'],
    ]);

    // First and third promote on re-entry; third had never installed 2.1.0.
    for (const node of [first, third]) {
      const promoted = await asAdmin(node, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
        version: '2.1.0',
        nodes: [...NODE_IDS],
        policy: 'quorum',
        packageName: EXTENSION_PACKAGE_NAME,
        registry: 'main',
      });
      expect(promoted.status, `${node.nodeId} promote`).toBe(200);
      const outcome = promoted.body as RolloutOutcome;
      expect(outcome.promoted).toBe(true);
      expect(outcome.snapshot.activeVersion).toBe('2.1.0');
      expect(resourceKeys(outcome.snapshot)).toEqual(['2.1.0/load/standby-pool', '2.1.0/start/serving-timer']);
    }
    // Third downloaded and loaded 2.1.0 before promoting it.
    expect(traceSince(third, marks.get('ext-3')!)).toEqual([
      ['2.1.0:beforeLoad', 'ext-3'],
      ['2.1.0:load', 'ext-3'],
      ['2.1.0:afterLoad', 'ext-3'],
      ['2.1.0:beforeStart', 'ext-3'],
      ['2.1.0:activate', 'ext-3'],
      ['2.1.0:afterStart', 'ext-3'],
      ['2.0.0:beforeStop', 'ext-3'],
      ['2.0.0:deactivate', 'ext-3'],
      ['2.0.0:afterStop', 'ext-3'],
      ['2.0.0:release:serving-timer', 'ext-3'],
      ['2.0.0:beforeUnload', 'ext-3'],
      ['2.0.0:unload', 'ext-3'],
      ['2.0.0:afterUnload', 'ext-3'],
      ['2.0.0:release:standby-pool', 'ext-3'],
    ]);

    // A promoted rollout refuses further reports.
    const closed = await asAdmin(first, 'POST', `/control/extensions/${SLOT}/rollouts/2.0.0/report`, {
      nodeId: 'ext-2',
      ok: true,
    });
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe('E_CONFLICT');

    const rollouts = await asAdmin(first, 'GET', `/control/extensions/${SLOT}/rollouts`);
    expect(rollouts.body.map((entry: RolloutVerdict) => entry.version)).toEqual(['2.0.0', '2.1.0']);
    for (const entry of rollouts.body as RolloutVerdict[]) expect(entry.phase).toBe('promoted');
  }, 90_000);

  it('EXT.7: a failed load and a failed activation fail the rollout without promoting', async () => {
    const first = nodeById('ext-1');
    const second = nodeById('ext-2');
    const third = nodeById('ext-3');

    // 3.0.0 loads but its `load` hook refuses the schema.
    const markFirst = countOf(first);
    const loadFailure = await asAdmin(first, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '3.0.0',
      nodes: [...NODE_IDS],
      policy: 'quorum',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(loadFailure.status).toBe(409);
    expect(loadFailure.body.code).toBe('E_CONFLICT');
    expect(loadFailure.body.detail).toContain('could not load "billing@3.0.0"');
    expect(loadFailure.body.detail).toContain('billing storage schema is not supported');

    // The failed load released what beforeLoad opened and left 2.1.0 serving.
    expect(traceSince(first, markFirst)).toEqual([
      ['3.0.0:beforeLoad', 'ext-1'],
      ['3.0.0:load', 'ext-1'],
      ['3.0.0:release:standby-pool', 'ext-1'],
    ]);
    const afterFailure = await asAdmin(first, 'GET', `/control/extensions/${SLOT}`);
    expect(snapshotOf(afterFailure.body)).toMatchObject({ activeVersion: '2.1.0', standbyVersion: '2.1.0' });
    expect(resourceKeys(snapshotOf(afterFailure.body))).toEqual([
      '2.1.0/load/standby-pool',
      '2.1.0/start/serving-timer',
    ]);

    // One refusal out of three still leaves quorum possible.
    const partial = await asAdmin(first, 'GET', `/control/extensions/${SLOT}/rollouts/3.0.0`);
    expect(partial.status).toBe(200);
    expect(partial.body).toMatchObject({ phase: 'collecting', confirmed: [], missing: ['ext-2', 'ext-3'] });
    expect(partial.body.failed).toHaveLength(1);
    expect(partial.body.failed[0].nodeId).toBe('ext-1');
    expect(partial.body.failed[0].reason).toContain('schema is not supported');

    // The second refusal makes quorum impossible: the ledger moves to failed.
    const secondFailure = await asAdmin(second, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '3.0.0',
      nodes: [...NODE_IDS],
      policy: 'quorum',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(secondFailure.status).toBe(409);
    const failedVerdict = await asAdmin(second, 'GET', `/control/extensions/${SLOT}/rollouts/3.0.0`);
    expect(failedVerdict.body).toMatchObject({ phase: 'failed', confirmed: [], missing: ['ext-3'], ready: false });
    expect(failedVerdict.body.failed.map((entry: { nodeId: string }) => entry.nodeId)).toEqual(['ext-1', 'ext-2']);

    // The third node is refused before loading anything.
    const markThird = countOf(third);
    const thirdAttempt = await asAdmin(third, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '3.0.0',
      nodes: [...NODE_IDS],
      policy: 'quorum',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(thirdAttempt.status).toBe(409);
    expect(thirdAttempt.body.detail).toContain('already failed');
    expect(traceSince(third, markThird)).toEqual([]);
    expect(existsSync(join(third.rootDirectory, SLOT, '3.0.0'))).toBe(false);

    // 4.0.0 loads cleanly and fails in `activate`, so promotion itself fails.
    const markActivate = countOf(first);
    const activateFailure = await asAdmin(first, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '4.0.0',
      nodes: ['ext-1'],
      policy: 'all',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(activateFailure.status).toBe(409);
    expect(activateFailure.body.code).toBe('E_CONFLICT');
    expect(activateFailure.body.detail).toContain('promoting "billing@4.0.0" failed');
    expect(activateFailure.body.detail).toContain('refused to activate');
    expect(traceSince(first, markActivate)).toEqual([
      ['4.0.0:beforeLoad', 'ext-1'],
      ['4.0.0:load', 'ext-1'],
      ['4.0.0:afterLoad', 'ext-1'],
      ['4.0.0:beforeStart', 'ext-1'],
      ['4.0.0:activate', 'ext-1'],
      ['4.0.0:release:serving-timer', 'ext-1'],
    ]);

    // 2.1.0 is still serving, 4.0.0 remains loaded in standby, and the failed
    // activation released the serving scope it had opened before throwing.
    const stillServing = await asAdmin(first, 'GET', `/control/extensions/${SLOT}`);
    expect(snapshotOf(stillServing.body)).toMatchObject({
      state: 'active',
      activeVersion: '2.1.0',
      standbyVersion: '4.0.0',
    });
    expect(resourceKeys(snapshotOf(stillServing.body))).toEqual([
      '2.1.0/load/standby-pool',
      '2.1.0/start/serving-timer',
      '4.0.0/load/standby-pool',
    ]);

    const failedActivation = await asAdmin(first, 'GET', `/control/extensions/${SLOT}/rollouts/4.0.0`);
    expect(failedActivation.status).toBe(200);
    expect(failedActivation.body).toMatchObject({ phase: 'failed', confirmed: ['ext-1'], ready: false });
    expect(failedActivation.body.reason).toContain('refused to activate');

    // A failed rollout stays failed: re-entering refuses without running hooks.
    const markAgain = countOf(first);
    const again = await asAdmin(first, 'POST', `/control/extensions/${SLOT}/rolling-update`, {
      version: '4.0.0',
      nodes: ['ext-1'],
      policy: 'all',
      packageName: EXTENSION_PACKAGE_NAME,
      registry: 'main',
    });
    expect(again.status).toBe(409);
    expect(again.body.detail).toContain('already failed');
    expect(traceSince(first, markAgain)).toEqual([]);
  }, 90_000);
});
