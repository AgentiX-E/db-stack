/**
 * E2E — the copy that is installed and will not answer, on a real install and a real process.
 *
 * Issue #8 measured the one shape #7's fix did not reach: a `package.json` truncated by an
 * interrupted install. Node reads that file to interpret any request for the package, so both
 * `@acme/kit/package.json` and `@acme/kit` fail; the probe answered `null`, whose meaning is
 * "not installed"; the subject was dropped from the evidence; and a layout with two copies on
 * disk booted green with `no shared dependency is installed twice (1 package(s) observed)`.
 *
 * The apps here are what `npm install` produced. The only edit is the truncated file, and S75
 * restores those bytes — the control that makes "unreadable" the only difference between a
 * refused boot and a clean one.
 *
 *   S73  the diagnosis refuses, names the truncated manifest and the copy's directory
 *   S74  the boot call (`assertInstalledCopies`, which is what `startExtensionHost` makes)
 *        throws the same code in the same process
 *   S75  repair the manifest and the same layout is a named split instead
 *   S76  the pinned layout passes the same assertion — the control for S74
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildExtensionFixtures, copiesOf } from '../harness/extension-fixtures.mjs';
import { makeCertificates, makeTempDir, removeTempDir } from '../harness/support';

const HOST = join(import.meta.dirname, '..', 'harness', 'extension-host.mjs');

interface Host {
  child: ChildProcess;
  ready: {
    diagnosis: {
      ok: boolean;
      code?: string;
      message: string;
      unknown: Array<{ packageName: string; path: string; reason: string }>;
    };
    copiesRefusal: { refused: boolean; code?: string; message?: string };
    refused: Array<{ name: string; code: string; message: string }>;
  };
}

let dir: string;
let apps: ReturnType<typeof buildExtensionFixtures>;
let certs: ReturnType<typeof makeCertificates>;
/** The nested copy of the shared package: the one `ext-writer` resolves, and the one truncated. */
let nested: string;
let originalManifest: string;

/**
 * One host, one mutual-TLS socket, `declarationSource: 'manifest'` — the natural boot call,
 * where nothing but the installed copies can refuse. `assertCopies` additionally makes the
 * host run the call `startExtensionHost` runs and report its refusal instead of dying on it,
 * so both halves of the fix are measured in the process they happen in.
 */
function startHost(app: string): Promise<Host> {
  // `NODE_PATH` points at pnpm's shadow store in a vitest process, where every package
  // resolves from every directory — the layout under test cannot be observed under it.
  const env = { ...process.env };
  delete env['NODE_PATH'];
  const config = {
    port: 0,
    app,
    extensions: ['ext-writer', 'ext-reader'],
    declarationSource: 'manifest',
    assertCopies: true,
    cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
  };
  const child = spawn(process.execPath, [HOST], {
    env: { ...env, EXTENSION_HOST_CONFIG: JSON.stringify(config) },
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
      reject(new Error(`the host did not start: ${tail.join(' | ')}`));
    }, 60_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: Host['ready'] & { message?: string } };
      if (typed.type === 'ready' && typed.data) {
        clearTimeout(timer);
        resolve({ child, ready: typed.data });
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`the host failed: ${typed.data?.message}`));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the host exited with ${code}: ${tail.join(' | ')}`));
    });
  });
}

function stop(host: Host | undefined): void {
  if (host?.child.exitCode === null) host.child.send?.({ cmd: 'stop' });
}

describe('a copy that will not answer for its manifest', () => {
  beforeAll(() => {
    dir = makeTempDir('ext-unreadable');
    certs = makeCertificates(2);
    apps = buildExtensionFixtures(dir);
    const copies = copiesOf(apps.split);
    nested = copies.find((copy) => copy.path.includes(`${join('ext-writer', 'node_modules')}`))!.path;
    originalManifest = readFileSync(join(nested, 'package.json'), 'utf8');
    // The shape an interrupted `npm` leaves: the file is there, and it ends mid-object.
    writeFileSync(join(nested, 'package.json'), '{ "name": "@acme/kit", "version": "2.0.0",');
  }, 300_000);

  afterAll(() => {
    if (dir) removeTempDir(dir);
  });

  it('S73 — the diagnosis refuses, names the file and the copy, and counts nothing it did not read', async () => {
    const host = await startHost(apps.split);

    try {
      const { diagnosis } = host.ready;

      expect(diagnosis.ok).toBe(false);
      expect(diagnosis.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
      // The claim in the old message — "1 package(s) observed" — is what the issue measured.
      expect(diagnosis.message).not.toContain('no shared dependency is installed twice');
      expect(diagnosis.message).toContain('1 could not be read, so how many are installed is unknown');
      expect(diagnosis.message).toContain(`the copy at ${nested} did not answer for its manifest`);
      expect(diagnosis.message).toContain(join(nested, 'package.json'));

      // An unknown count is reported as an unknown count, not as a duplicate with one copy.
      expect(diagnosis.unknown).toEqual([
        {
          packageName: '@acme/kit',
          path: nested,
          reason: expect.stringContaining('ERR_INVALID_PACKAGE_CONFIG'),
        },
      ]);
      // And the state is visible in the other half of the process: the extension that
      // declared this copy could not be loaded from it either.
      expect(host.ready.refused.map((entry) => entry.name)).toContain('ext-writer');
    } finally {
      stop(host);
    }
  }, 120_000);

  it('S74 — the boot call throws the same code, which is the half that stops a process', async () => {
    const host = await startHost(apps.split);

    try {
      expect(host.ready.copiesRefusal.refused).toBe(true);
      expect(host.ready.copiesRefusal.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
      expect(host.ready.copiesRefusal.message).toContain(nested);
      expect(host.ready.copiesRefusal.message).toContain('did not answer for its manifest');
    } finally {
      stop(host);
    }
  }, 120_000);

  it('S76 — the pinned layout passes the same assertion, so the refusal is about the layout', async () => {
    // The control for S74. `assertInstalledCopies` is only useful if it can answer yes: a
    // function that refused every layout would pass S73 and S74 and break every deployment.
    const host = await startHost(apps.pinned);

    try {
      expect(host.ready.copiesRefusal).toEqual({ refused: false });
      expect(host.ready.diagnosis.ok).toBe(true);
      expect(host.ready.diagnosis.unknown).toEqual([]);
      expect(host.ready.diagnosis.message).toContain('no shared dependency is installed twice');
    } finally {
      stop(host);
    }
  }, 120_000);

  it('S75 — the same layout, one file repaired, is refused as a named split instead', async () => {
    writeFileSync(join(nested, 'package.json'), originalManifest);

    const host = await startHost(apps.split);

    try {
      const { diagnosis, copiesRefusal } = host.ready;

      // The refusal stays — a split is still a split — and changes its reason, which is
      // the whole point: the difference between the two boots is one file's bytes.
      expect(diagnosis.ok).toBe(false);
      expect(diagnosis.unknown).toEqual([]);
      expect(diagnosis.message).toContain('1 shared package(s) are installed more than once');
      expect(diagnosis.message).toContain(`@acme/kit 1.0.0  ${join(apps.split, 'node_modules', '@acme', 'kit')}`);
      expect(diagnosis.message).toContain(`@acme/kit 2.0.0  ${nested}`);

      expect(copiesRefusal.refused).toBe(true);
      expect(copiesRefusal.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
      expect(copiesRefusal.message).toContain('are installed more than once');
    } finally {
      stop(host);
    }
  }, 120_000);

  it('S79 — one broken directory resolved by every subject is one unknown copy', async () => {
    // Issue #9, on the boot path. The pinned layout gives the app one copy at its root and
    // two extensions that resolve it, so the same broken directory is seen by three
    // subjects — the ordinary deployment, not an exotic one. The evidence holds one row per
    // subject by design; the number in the refusal is a count of directories, because an
    // operator who reads "2 could not be read" goes looking for a second one.
    const [copy] = copiesOf(apps.pinned);
    const manifest = readFileSync(join(copy!.path, 'package.json'), 'utf8');
    writeFileSync(join(copy!.path, 'package.json'), '{ "name": "@acme/kit", "version": "1.0.0",');

    const host = await startHost(apps.pinned);

    try {
      const { diagnosis, copiesRefusal } = host.ready;

      expect(diagnosis.ok).toBe(false);
      expect(copiesRefusal.refused).toBe(true);
      expect(copiesRefusal.code).toBe('E_SHARED_DEP_MULTIPLE_COPIES');
      expect(diagnosis.unknown).toEqual([
        {
          packageName: '@acme/kit',
          path: copy!.path,
          reason: expect.stringContaining('ERR_INVALID_PACKAGE_CONFIG'),
        },
      ]);
      expect(diagnosis.message).toContain('1 could not be read, so how many are installed is unknown');
      // One paragraph, not three: the same file and the same resolver answer, once.
      expect(diagnosis.message.split('did not answer for its manifest')).toHaveLength(2);
    } finally {
      stop(host);
      writeFileSync(join(copy!.path, 'package.json'), manifest);
    }
  }, 120_000);
});
