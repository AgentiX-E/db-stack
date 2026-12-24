/**
 * IT-274 — the guard reads the reach, not the spelling.
 *
 * IT-268 answered the cases issue #3 measured and left the one issue #4 measured: a name
 * the program **assembles**. `['@agentix-e', 'db-node'].join('/')` is not any literal, so
 * the scanner reported no mention, the extension was admitted, and it built a
 * `ProviderRegistry` the host never consults. That is the boundary of every scanner, and
 * the fix is not a better pattern — it is to ask the question where it is decidable, at
 * the moment a module is resolved.
 *
 * These cases are real files in a real directory, evaluated by the real loader. The core
 * package is **not** installed beside them, which is deliberate: a refusal and a
 * `MODULE_NOT_FOUND` are different answers, and a case that could not tell them apart
 * would pass for the wrong reason on a machine where the package happens to be present.
 *
 * The four shapes:
 *
 *   - **assembled**, through `createRequire` inside a CommonJS extension — the shape
 *     issue #4 reported as `ownHas: true`, `hostHas: false`;
 *   - **late**, reached from inside `activate` rather than at module scope, so a check
 *     that only ran at load time would miss it;
 *   - **as data**, a bare string the module never resolves — admitted, because a value is
 *     not a reach;
 *   - **as an import statement**, refused statically before evaluation, because Node would
 *     resolve it in a loader this guard cannot see.
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createExtensionContext, loadExtension } from '../ExtensionContext.js';
import { CoreReachError, guardReach, guardedRoots, reachGuardInstalled, releaseReachGuard } from '../reach-guard.js';

const host = { name: 'db-node-host', version: '2.0.0' };
const CORE = '@agentix-e/db-node/core';
/** The package's own name, which is what the second installation declares. */
const CORE_PACKAGE_ROOT = '@agentix-e/db-node';
const roots: string[] = [];

/**
 * A directory this file owns, removed with the process — with the core package installed
 * beside the extension, because the guard now decides on the *resolution*.
 *
 * IT-279 changed what absence means: a `require` of a package nothing provides answers
 * `MODULE_NOT_FOUND`, which is the truth and is measured in IT-279. What these cases are
 * about is the reach that *does* resolve — to a second installation, which is the shape a
 * deployment has when the host and its extensions share one tree.
 */
const workspace = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'IT274-'));
  roots.push(dir);
  // The temp root can sit inside this package when the harness routes `TMPDIR` into the
  // repository, and a workspace without a manifest would adopt this package as its root.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'it274-workspace' }));
  const installed = join(dir, 'node_modules', '@agentix-e', 'db-node');
  mkdirSync(join(installed, 'core'), { recursive: true });
  writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: CORE_PACKAGE_ROOT, version: '2.0.0' }));
  writeFileSync(join(installed, 'core', 'index.js'), 'exports.ProviderRegistry = class ProviderRegistry {};\n');
  return dir;
};

/** Write one file, as the extension a deployment would really install. */
const write = (dir: string, name: string, source: string): string => {
  const file = join(dir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, source);
  return file;
};

afterAll(() => {
  releaseReachGuard();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/**
 * An extension whose reach is assembled at run time, at module scope.
 *
 * The marker file is the proof that evaluation stopped where the refusal happened: it is
 * written after the reach, so a case that only asserted the code could not tell a refusal
 * from a module that ran to the end and failed later.
 */
const ASSEMBLED = `'use strict';
const { createRequire } = require('node:module');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const load = createRequire(__filename);
const scope = ['@agentix-e', 'db-node'].join('/');
const core = load(scope + '/core');

writeFileSync(join(__dirname, 'evaluated.marker'), 'reached the end');
exports.activate = () => ({ distinct: typeof core.ProviderRegistry === 'function' });
`;

/** The same reach, moved inside `activate`: a check that only ran at load time misses it. */
const LATE = `'use strict';
const { createRequire } = require('node:module');

exports.activate = () => {
  const load = createRequire(__filename);
  const scope = ['@agentix-e', 'db-node'].join('/');
  const core = load(scope + '/core');
  return { distinct: typeof core.ProviderRegistry === 'function' };
};
`;

/** A value: the module holds the name and never resolves it. */
const AS_DATA = `'use strict';
exports.activate = () => ({ peer: '@agentix-e/db-node', range: '^2.0.0' });
`;

describe('AC 1/2 — a reach is refused wherever it is spelled, and a value is admitted', () => {
  it('refuses a name assembled from parts, before the module reaches its next statement', async () => {
    const dir = workspace();
    const entry = write(dir, 'index.cjs', ASSEMBLED);

    const attempt = loadExtension(entry, createExtensionContext({ host }));

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
    await expect(attempt).rejects.toMatchObject({ reach: { specifier: CORE, via: 'reach' } });
    await expect(attempt).rejects.toThrow(/resolved '@agentix-e\/db-node\/core' at run time/);
    // The reach threw where it stood: everything after it in the module never ran.
    expect(existsSync(join(dir, 'evaluated.marker'))).toBe(false);
  });

  it('refuses a reach made inside activate, and calls it the reach rather than a failed activation', async () => {
    const dir = workspace();
    const entry = write(dir, 'index.cjs', LATE);

    const attempt = loadExtension(entry, createExtensionContext({ host }));

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
    await expect(attempt).rejects.toMatchObject({ reach: { via: 'reach' } });
    // Not `E_EXTENSION_ACTIVATE_FAILED`: the extension ran, and what it did was reach.
    await expect(attempt).rejects.not.toThrow(/failed to activate/);
  });

  it('admits an extension that returns the name as a value', async () => {
    const dir = workspace();
    const entry = write(dir, 'index.cjs', AS_DATA);

    const loaded = await loadExtension(entry, createExtensionContext({ host }));

    expect(loaded.activation).toEqual({ peer: '@agentix-e/db-node', range: '^2.0.0' });
  });

  it('refuses an import statement before evaluation, and says it was an import', async () => {
    const dir = workspace();
    const entry = write(dir, 'index.cjs', `import('${CORE}');\n`);

    const attempt = loadExtension(entry, createExtensionContext({ host }));

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
    await expect(attempt).rejects.toMatchObject({ reach: { specifier: CORE, via: 'specifier' } });
  });
});

describe('AC 1 — the guard is installed for the process, and asks who is calling', () => {
  it('S49: stays installed after the load, because a closure runs after the load has returned', async () => {
    const dir = workspace();
    const entry = write(dir, 'index.cjs', LATE);

    await expect(loadExtension(entry, createExtensionContext({ host }))).rejects.toMatchObject({
      code: 'E_EXTENSION_IMPORTS_CORE',
    });

    // Issue #5 measured the window this replaced: the resolver was restored in a `finally`,
    // so `() => load('@agentix-e/db-node/core')` handed back from `activate` ran unguarded.
    expect(reachGuardInstalled()).toBe(true);
  });

  it('S49: patches the resolver once, however many loads install it', async () => {
    const dir = workspace();
    await expect(loadExtension(write(dir, 'a.cjs', LATE), createExtensionContext({ host }))).rejects.toMatchObject({
      code: 'E_EXTENSION_IMPORTS_CORE',
    });
    const patched = (Module as unknown as { _resolveFilename: unknown })._resolveFilename;

    await expect(loadExtension(write(dir, 'b.cjs', LATE), createExtensionContext({ host }))).rejects.toMatchObject({
      code: 'E_EXTENSION_IMPORTS_CORE',
    });

    // One patch, not one per load: the second install found the resolver already wrapped, so
    // the identity of the patched function did not change and the release cannot be counted
    // twice by two loads that both think they installed it.
    expect((Module as unknown as { _resolveFilename: unknown })._resolveFilename).toBe(patched);
    expect(reachGuardInstalled()).toBe(true);
  });

  it('releases one root of two without disarming the guard for the other', () => {
    const dir = workspace();
    // Each extension carries its own manifest: the test temp root can sit inside the
    // repository, and a root without a manifest would adopt the checkout's `package.json`
    // as the package it belongs to.
    const one = join(dir, 'one');
    const two = join(dir, 'two');
    mkdirSync(one, { recursive: true });
    mkdirSync(two, { recursive: true });
    writeFileSync(join(one, 'package.json'), JSON.stringify({ name: 'ext-one' }));
    writeFileSync(join(two, 'package.json'), JSON.stringify({ name: 'ext-two' }));
    const first = guardReach(write(one, 'index.cjs', AS_DATA));
    const second = guardReach(write(two, 'index.cjs', AS_DATA));

    first();
    // The other root still held: a guard released by the first load to finish would be a
    // window for the second one, which is the defect this counting replaced.
    expect(guardedRoots()).not.toContain(realpathSync(one));
    expect(guardedRoots()).toContain(realpathSync(two));
    expect(reachGuardInstalled()).toBe(true);

    second();
    expect(guardedRoots()).not.toContain(realpathSync(two));

    // Releasing twice is the same as releasing once: a caller that unwinds twice must not
    // restore the resolver under a load that is still running.
    expect(() => second()).not.toThrow();
  });

  it('S46: lets the host name itself, and admits a caller it cannot attribute', () => {
    const release = guardReach(write(workspace(), 'index.cjs', AS_DATA));
    try {
      // The guard's boundary is a path prefix, not a list of files: a module inside the
      // package may resolve it, which is what the host's own code does. The extension in
      // the case above is outside, and that is the difference the guard is asked about.
      //
      // What this asserts is the guard's answer and not the loader's: the target may not be
      // built in this run, and `MODULE_NOT_FOUND` is then the truth about a `dist` this
      // checkout never produced. Either way the refusal must not be the guard's — asking for
      // an artefact CI does not build is how a case passes on one machine and fails on the
      // one that decides.
      const load = createRequire(import.meta.url);
      let thrown: unknown;
      try {
        load('@agentix-e/db-node/extension');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).not.toBeInstanceOf(CoreReachError);

      // No parent is no attribution, and the contract is about extensions: an extension
      // always resolves from a file, so a caller the guard cannot name is not one.
      const resolve = (Module as unknown as { _resolveFilename: (request: string, parent?: unknown) => string })
        ._resolveFilename;
      let unattributed: unknown;
      try {
        resolve('@agentix-e/db-node/core', undefined);
      } catch (error) {
        unattributed = error;
      }
      expect(unattributed).not.toBeInstanceOf(CoreReachError);
    } finally {
      release();
    }
  });

  it('does not refuse a package whose name merely starts the same way', async () => {
    const dir = workspace();
    const entry = write(
      dir,
      'index.cjs',
      `'use strict';\ntry { require('@agentix-e/db-node-compat'); } catch (error) { exports.code = error.code ?? null; }\nexports.activate = () => 'reached';\n`,
    );

    const loaded = await loadExtension(entry, createExtensionContext({ host }));

    // A missing module is the resolver's answer, not this guard's: the case is that the
    // prefix match did not fire, and `MODULE_NOT_FOUND` is how that shows.
    expect(loaded.activation).toBe('reached');
  });
});
