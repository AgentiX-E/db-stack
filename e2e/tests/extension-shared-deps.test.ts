/**
 * E2E — what an extension is handed, measured on real installs and real processes.
 *
 * The premise is issue #1: two extensions may legally depend on two releases of one
 * package, and the installer nests the second copy. Everything below is a real npm
 * operation and a real child process:
 *
 *   S1  the split app resolves two copies of one package, at two versions
 *   S2  a row written through the host's store is read by the other extension;
 *       the same write through the module scope is invisible across copies
 *   S4  one copy's error is not an `instanceof` the other copy's class, and the
 *       branded check still recognises it
 *   S3b a host-supplied store carries a row between two processes
 *   S3c a store that is already following hears the other process write
 *   S5  an extension that imports the core package is refused before evaluation
 *   S6  the duplicate registration is reported to the caller that lost
 *   S8  the split layout is named at boot; the pinned layout starts and reports
 *       which extension declares what and which version it now runs
 *
 * The second host process also answers the half of S3 the store can answer today:
 * `Symbol.for` is per-process, so a row written by one process is not visible to the
 * other — a store that crosses processes is the host-supplied layer, not this one.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import https from 'node:https';

import { HOST_CONTRACT, buildExtensionFixtures, copiesOf, declarationsOf } from '../harness/extension-fixtures.mjs';
import { makeCertificates, makeTempDir, removeTempDir, stopProcess } from '../harness/support';

const HOST = join(import.meta.dirname, '..', 'harness', 'extension-host.mjs');

interface Ready {
  port: number;
  loaded: Array<{ name: string; version: string }>;
  refused: Array<{ name: string; code: string; via?: 'specifier' | 'reach' | null; message: string }>;
  duplicate: { refused: boolean; code?: string; message?: string };
  diagnosis: { ok: boolean; code?: string; message: string; duplicates: unknown[] };
}

interface Host {
  child: ChildProcess;
  ready: Ready;
}

let dir: string;
let certs: ReturnType<typeof makeCertificates>;
let apps: ReturnType<typeof buildExtensionFixtures>;

interface HostOptions {
  rogues?: string[];
  extensions?: string[];
  store?: { kind: 'file'; path: string };
  hot?: { slot: string; old: { name: string; version: string }; new: { name: string; version: string } };
  /** Read the declaration from the installed copies' manifests instead of the config. */
  declarationSource?: 'manifest';
  /** State a contract to the loader, as a host that has declared one does. */
  contract?: boolean;
  /** The port the host should bind; zero asks the OS for a free one. */
  port?: number;
}

/** The configuration both the starting helper and the bind-failure case hand over. */
function hostConfig(app: string, options: HostOptions = {}): Record<string, unknown> {
  return {
    port: options.port ?? 0,
    app,
    extensions: options.extensions ?? ['ext-writer', 'ext-reader'],
    rogues: options.rogues ?? [],
    store: options.store,
    hot: options.hot,
    declarationSource: options.declarationSource,
    cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
    evidence: declarationsOf(app),
    ...(options.contract ? { contract: HOST_CONTRACT } : {}),
    // The natural boot call passes nothing at all: what refuses a split then is the
    // `novadb` block the copies publish, which is the claim S11 measures.
    ...(options.declarationSource === 'manifest'
      ? {}
      : {
          declarations: {
            '@acme/kit': { singleton: true, moduleScopeState: ['put', 'get', 'open'] },
          },
        }),
  };
}

/** Spawn one host, wait for its `ready` line, and return both. */
function startHost(app: string, options: HostOptions = {}): Promise<Host> {
  const config = hostConfig(app, options);
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, EXTENSION_HOST_CONFIG: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });

  return new Promise<Host>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`extension host did not start: ${tail.join(' | ')}`));
    }, 30_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: Ready & { message?: string } };
      if (typed.type === 'ready' && typed.data) {
        clearTimeout(timer);
        resolve({ child, ready: typed.data });
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`extension host failed: ${typed.data?.message}`));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`extension host exited with ${code}: ${tail.join(' | ')}`));
    });
  });
}

/** One mutual-TLS GET against a host, parsed as JSON. */
function call(port: number, path: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      {
        host: '127.0.0.1',
        port,
        path,
        ca: certs.caPem,
        cert: certs.nodes[1]!.cert,
        key: certs.nodes[1]!.key,
        minVersion: 'TLSv1.3',
        // The generated leaf carries `localhost` as a DNS name; the socket is
        // opened on 127.0.0.1, so the name is what has to be checked.
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

describe('Shared dependencies across real installs and real processes', () => {
  let split: Host;
  let pinned: Host;

  beforeAll(async () => {
    dir = makeTempDir('ext-shared');
    certs = makeCertificates(2);
    apps = buildExtensionFixtures(dir);
    [split, pinned] = await Promise.all([
      // Both hosts state a contract, and every fixture declares it except `ext-alien`:
      // the positive path is "a real install of a package that declares what the host
      // serves loads", and the negative one is the rogue in that same list.
      startHost(apps.split, {
        rogues: ['ext-rogue', 'ext-deep', 'ext-template', 'ext-renamed', 'ext-aliased', 'ext-resolve', 'ext-alien'],
        contract: true,
      }),
      startHost(apps.pinned, { contract: true }),
    ]);
  }, 180_000);

  afterAll(() => {
    for (const host of [split, pinned]) {
      if (host?.child.exitCode === null) host.child.send?.({ cmd: 'stop' });
    }
    if (dir) removeTempDir(dir);
  });

  it('S1 — the split install resolves two copies of one package, at two versions', () => {
    const copies = copiesOf(apps.split);

    expect(copies.map((copy) => copy.version).sort()).toEqual(['1.0.0', '2.0.0']);
    expect(copies.map((copy) => copy.path)).toContain(
      join(apps.split, 'node_modules', '@acme', 'ext-writer', 'node_modules', '@acme', 'kit'),
    );
  });

  it('S2 — the host store is one object; the module scope is one per copy', async () => {
    const written = await call(split.ready.port, '/write?i=1');
    expect(written.entries).toBe(1);

    const read = await call(split.ready.port, '/read?i=1');
    expect(read.row).toEqual({ i: 1, by: '2.0.0' });
    expect(read.version).toBe('1.0.0');

    const moduleWritten = await call(split.ready.port, '/module-write?i=2');
    expect(moduleWritten.entries).toBe(1);

    const moduleRead = await call(split.ready.port, '/module-read?i=2');
    expect(moduleRead.row).toBeUndefined();

    const state = await call(split.ready.port, '/state');
    expect(state.writers).toEqual(['1.0.0', '2.0.0']);
    expect(state.entries).toBe(1);
  });

  it('S2b — each copy opened its own pool, which is the cost being avoided', async () => {
    const pools = await call(split.ready.port, '/pools');

    expect((pools.writer as { id: string }).id).toBe('2.0.0');
    expect((pools.reader as { id: string }).id).toBe('1.0.0');
  });

  it('S4 — an error from one copy is branded for both, and an instance of neither', async () => {
    const identity = await call(split.ready.port, '/identity');

    expect(identity.faultFrom).toBe('2.0.0');
    expect(identity.judgedBy).toBe('1.0.0');
    expect(identity.instanceof).toBe(false);
    expect(identity.branded).toBe(true);
  });

  it('S5 — an extension that imports the core package is refused before evaluation', () => {
    const rogue = split.ready.refused.find((entry) => entry.name === 'ext-rogue');

    expect(rogue?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(rogue?.message).toContain('@agentix-e/db-node/core');
    // The fixture does not install the core package, so a loader that evaluated it
    // first would have failed with MODULE_NOT_FOUND instead of the guard's code.
    expect(rogue?.message).not.toContain('MODULE_NOT_FOUND');
  });

  it('S9 — an extension with two files is refused, and the file that crossed is named', () => {
    const deep = split.ready.refused.find((entry) => entry.name === 'ext-deep');

    expect(deep?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    // The entry is `index.js` and the specifier is in `bridge.js`. A one-file guard
    // reports nothing here, which is the shape the issue measured as loaded.
    expect(deep?.message).toMatch(/bridge\.js imports '@agentix-e\/db-node\/core'/);
    expect(deep?.message).not.toContain('MODULE_NOT_FOUND');
  });

  it('S10 — a template literal with no interpolation is a specifier, and is refused', () => {
    const template = split.ready.refused.find((entry) => entry.name === 'ext-template');

    expect(template?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(template?.message).toContain("imports '@agentix-e/db-node/core'");
    expect(template?.message).not.toContain('MODULE_NOT_FOUND');
  });

  it('S15a — a createRequire binding is refused, and is named as a resolution at run time', () => {
    // The reach is at module scope in a real install: if the guard let it through, the
    // module would evaluate, build a second `ProviderRegistry`, and report `via` here.
    const renamed = split.ready.refused.find((entry) => entry.name === 'ext-renamed');

    expect(renamed?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    // IT-274: the sentence changed because the mechanism did. The reach is refused when
    // it is resolved, not when a string is read, so the message says what happened.
    expect(renamed?.message).toMatch(/ext-renamed\/index\.js resolved '@agentix-e\/db-node\/core' at run time/);
    expect(renamed?.via).toBe('reach');
    expect(renamed?.message).not.toContain('MODULE_NOT_FOUND');
  });

  it('S15b — an aliased require is refused, so the callee’s name is not the rule', () => {
    const aliased = split.ready.refused.find((entry) => entry.name === 'ext-aliased');

    expect(aliased?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(aliased?.message).toContain("resolved '@agentix-e/db-node/core' at run time");
  });

  it('S15c — require.resolve is refused, where the literal is an argument to a method', () => {
    const resolve = split.ready.refused.find((entry) => entry.name === 'ext-resolve');

    expect(resolve?.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(resolve?.message).toContain("resolved '@agentix-e/db-node/core' at run time");
  });

  it('S15d — no rogue reports having loaded, which is the state the refusals exist for', () => {
    // `E_LOADED` is what the harness records for an extension that was activated instead
    // of refused, and it is the only signal in this suite that a guard has a hole: the
    // shape would otherwise pass every other assertion by never appearing in the list.
    const rogues = split.ready.refused.map((entry) => entry.name);

    expect(rogues).toEqual([
      'ext-rogue',
      'ext-deep',
      'ext-template',
      'ext-renamed',
      'ext-aliased',
      'ext-resolve',
      'ext-alien',
    ]);
    expect(split.ready.refused.filter((entry) => entry.code === 'E_LOADED')).toEqual([]);
  });

  it('S12 — an extension built against another contract is refused before evaluation', () => {
    // The package is installed, resolvable and syntactically fine: what refuses it is
    // one field of its manifest. The refusal happens before `importModule`, so the
    // module never runs in the process that serves the other extensions — which is the
    // difference between a check and a report.
    const alien = split.ready.refused.find((entry) => entry.name === 'ext-alien');

    expect(alien?.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
    expect(alien?.message).toContain('acme.sidecar@1.0.0');
    expect(alien?.message).toContain('db-node.host@1.0.0');
    expect(split.ready.loaded.map((entry) => entry.name)).not.toContain('ext-alien');
  });

  it('S6 — the second registration is refused, and the caller learns why', async () => {
    const duplicate = await call(split.ready.port, '/duplicate');

    expect(duplicate.refused).toBe(true);
    expect(duplicate.code).toBe('E_PROVIDER_DUPLICATE');
    expect(duplicate.summary).toEqual([
      { token: 'e2e.copies.probe', name: 'ext-writer', engineType: 'custom', shadowed: false },
    ]);
  });

  it('S8 — the split layout is named at boot, with both paths and both ranges', () => {
    const diagnosis = split.ready.diagnosis;

    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
    expect(diagnosis.message).toContain(join(apps.split, 'node_modules', '@acme', 'kit'));
    expect(diagnosis.message).toContain(
      join(apps.split, 'node_modules', '@acme', 'ext-writer', 'node_modules', '@acme', 'kit'),
    );
    expect(diagnosis.message).toContain('declared by @acme/ext-reader ^1.0.0');
    expect(diagnosis.message).toContain('declared by @acme/ext-writer ^2.0.0');
    expect(diagnosis.message).toContain('at risk: process-unique identity, shared state (put, get, open)');
  });

  it('S8b — the pinned layout starts, and says what it now runs', () => {
    const diagnosis = pinned.ready.diagnosis;

    expect(diagnosis.ok).toBe(true);
    expect(diagnosis.message).toBe('no shared dependency is installed twice (1 package(s) observed)');

    // The remedy is not neutral: the reader still declares ^1.0.0 and now runs 2.0.0.
    const evidence = declarationsOf(apps.pinned);
    const reader = evidence.find((row) => row.declaredBy === '@acme/ext-reader');
    expect(reader?.declaredRange).toBe('^1.0.0');
    expect(reader?.version).toBe('2.0.0');
  });

  it('S11 — a split install is refused with no declaration argument, because the copies declare', async () => {
    // The natural boot call: nothing supplied, the shipped probe resolving from the
    // host's directory and from each extension's, and the `novadb` block in the two
    // copies' manifests as the only thing that can refuse.
    const host = await startHost(apps.split, { declarationSource: 'manifest' });
    const single = await startHost(apps.pinned, { declarationSource: 'manifest' });

    try {
      const { diagnosis } = host.ready;

      expect(diagnosis.ok).toBe(false);
      expect(diagnosis.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
      expect(diagnosis.message).toContain(join(apps.split, 'node_modules', '@acme', 'kit'));
      expect(diagnosis.message).toContain(
        join(apps.split, 'node_modules', '@acme', 'ext-writer', 'node_modules', '@acme', 'kit'),
      );
      // Merged from the manifests and sorted, which is why the order differs from the
      // order they declare.
      expect(diagnosis.message).toContain('at risk: process-unique identity, shared state (get, open, put)');

      // The same reader, on the layout npm collapsed: one copy, nothing to refuse.
      expect(single.ready.diagnosis.ok).toBe(true);
      expect(single.ready.diagnosis.message).toContain('no shared dependency is installed twice');
    } finally {
      for (const one of [host, single]) {
        if (one.child.exitCode === null) one.child.send?.({ cmd: 'stop' });
      }
    }
  }, 120_000);

  it('S12 — two hosts in one process do not share a row, and one host keeps its rows across a version', async () => {
    const tenants = await call(pinned.ready.port, '/tenants');

    expect(tenants.aScope).toBe('process');
    expect(tenants.bScope).toBe('process');
    expect(tenants.aRead).toEqual({ by: 'tenant-a' });
    expect(tenants.bRead).toBeNull();
    // Same host, two versions: one cell, so a hot upgrade does not lose its rows.
    expect(tenants.sameHost).toBe('kept');
  });

  it('S3b — a host-supplied store carries a row between two processes', async () => {
    // One store directory, two hosts, two mutual-TLS sockets. The first writes and
    // flushes; the second hydrates from the same bytes at boot. Nothing is shared in
    // module scope and nothing is mocked: the agreement is the directory the shipped
    // backend reads.
    const path = join(dir, 'shared-store');
    const first = await startHost(apps.pinned, { store: { kind: 'file', path } });

    try {
      const written = await call(first.ready.port, '/write?i=7');
      expect(written.entries).toBe(1);

      const second = await startHost(apps.pinned, { store: { kind: 'file', path } });
      try {
        const state = await call(second.ready.port, '/state');

        expect(state.rows).toEqual({ 'row:7': { i: 7, by: '2.0.0' } });
        expect(state.entries).toBe(1);
      } finally {
        if (second.child.exitCode === null) second.child.send?.({ cmd: 'stop' });
      }
    } finally {
      if (first.child.exitCode === null) first.child.send?.({ cmd: 'stop' });
    }
  }, 120_000);

  it('S3c — a store that is already following hears the other process write', async () => {
    // S3b reads what the other process left behind. This one is the live half: both
    // hosts are up, the second is following the directory, and the row arrives without
    // a restart — a real inotify event, read by the shipped backend, applied to the
    // local cell, and answered over mutual TLS.
    const path = join(dir, 'live-store');
    const first = await startHost(apps.pinned, { store: { kind: 'file', path } });
    const second = await startHost(apps.pinned, { store: { kind: 'file', path } });

    try {
      const written = await call(first.ready.port, '/write?i=9');
      expect(written.entries).toBe(1);

      // The feed is asynchronous by nature; the assertion is a bound on the property,
      // not a pause that happens to be long enough.
      const deadline = Date.now() + 10_000;
      let state = await call(second.ready.port, '/state');
      while (!(state.keys as string[]).includes('row:9')) {
        if (Date.now() > deadline) throw new Error(`the follower never saw row:9: ${JSON.stringify(state.keys)}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
        state = await call(second.ready.port, '/state');
      }

      expect(state.rows).toEqual({ 'row:9': { i: 9, by: '2.0.0' } });
      expect(state.entries).toBe(1);
    } finally {
      for (const host of [first, second]) {
        if (host.child.exitCode === null) host.child.send?.({ cmd: 'stop' });
      }
    }
  }, 120_000);

  it('S7 — a slot hands over from one live release to the next, and refuses to drop a held one', async () => {
    const host = await startHost(apps.hot, {
      extensions: [],
      hot: {
        slot: 'hot',
        old: { name: 'ext-hot-old', version: '1.0.0' },
        new: { name: 'ext-hot-new', version: '2.0.0' },
      },
    });

    try {
      const handover = (await call(host.ready.port, '/handover')) as Record<string, any>;

      // Both releases ran in this process: each marked the store with its version.
      expect(handover.writers).toEqual(['1.0.0', '2.0.0']);
      expect(handover.oldPing).toBe('1.0.0');
      expect(handover.newPing).toBe('2.0.0');

      expect(handover.first).toMatchObject({ toVersion: '1.0.0', state: 'active', deferred: false });
      expect(handover.second).toMatchObject({
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        state: 'active',
        deferred: true,
      });

      // The old release still has a live reference, so the retire is refused…
      expect(handover.blocked).toEqual({ slotId: 'hot', reloaded: false, reason: 'E_REFERENCES_LIVE' });
      // …and succeeds once it drains.
      expect(handover.retired).toEqual({ slotId: 'hot', reloaded: true });

      expect(handover.list).toEqual([
        { slotId: 'hot', version: '1.0.0', state: 'revoked' },
        { slotId: 'hot', version: '2.0.0', state: 'active' },
      ]);
      expect(handover.resolved).toEqual({ slotId: 'hot', version: '2.0.0', state: 'active' });
    } finally {
      if (host.child.exitCode === null) host.child.send?.({ cmd: 'stop' });
    }
  }, 120_000);

  it('S3 — the default store does not cross a process boundary, and nothing pretends it does', async () => {
    // Two hosts, two mutual-TLS sockets, one Symbol.for key — and two cells, because
    // `globalThis` is per-process. This is the boundary the host-supplied store has
    // to cross; the harness records it rather than implying otherwise.
    const written = await call(split.ready.port, '/write?i=99');
    expect(written.entries).toBe(2);

    const state = await call(pinned.ready.port, '/state');

    expect(state.entries).toBe(0);
    // Each copy records its own version when it activates — that is the one thing
    // the store does per process. Nothing else crossed.
    expect(state.writers).toEqual(['2.0.0']);
    // And the store says which scope it is: per process, so a budget kept in it is one
    // budget per process (S14's half that a single process can answer).
    expect(state.scope).toBe('process');
  });

  it('S97 — an unknown route answers 404, and a handover this host was not given answers 404 by name', async () => {
    // Both are refusals on the host's HTTP surface, reached over mutual TLS like every
    // other answer: a route the switch does not own and the handover route on a host
    // whose configuration names no hot slot. Without the second arm the route would
    // dereference an absent configuration inside the request instead of answering it.
    expect(await call(pinned.ready.port, '/not-a-route')).toEqual({ error: 'not found' });
    expect(await call(pinned.ready.port, '/handover')).toEqual({ error: 'not configured for a handover' });
  });

  it('S99 — a host started without its configuration names the variable and exits 2', async () => {
    // The boot refusal is the same one every process in the harness carries: no
    // configuration is an operator error, and the exit status tells the supervisor
    // not to restart it while the variable name is the next edit.
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== 'EXTENSION_HOST_CONFIG'),
    );
    const child = spawn(process.execPath, [HOST], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const stderr: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.once('exit', (status) => resolve(status)));
    expect(code).toBe(2);
    expect(stderr.join('')).toContain('EXTENSION_HOST_CONFIG');
  });

  it('S98 — a host whose port is already bound reports the bind failure and stops cleanly', async () => {
    // A real port held by a real socket. The listener emits `error`, the program turns
    // it into a named message instead of an unhandled exception, and the stop command
    // still ends the process with status 0 so its verdict is not lost.
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    const child = spawn(process.execPath, [HOST], {
      env: { ...process.env, EXTENSION_HOST_CONFIG: JSON.stringify(hostConfig(apps.pinned, { port })) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    try {
      const message = await new Promise<{ type?: string; data?: { message?: string } }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('extension host reported neither ready nor error')), 30_000);
        child.on('message', (raw) => {
          const typed = raw as { type?: string; data?: { message?: string } };
          if (typed.type !== 'error' && typed.type !== 'ready') return;
          clearTimeout(timer);
          resolve(typed);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`extension host exited early with ${String(code)}`));
        });
      });
      expect(message.type).toBe('error');
      expect(message.data?.message).toContain('EADDRINUSE');
      await stopProcess(child);
      expect(child.exitCode).toBe(0);
    } finally {
      await stopProcess(child);
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
