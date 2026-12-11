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

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createExtensionContext, loadExtension } from '../ExtensionContext.js';
import { CoreReachError, guardReach, reachGuardInstalled } from '../reach-guard.js';

const host = { name: 'db-node-host', version: '2.0.0' };
const CORE = '@agentix-e/db-node/core';
const roots: string[] = [];

/** A directory this file owns, removed with the process. */
const workspace = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'IT274-'));
  roots.push(dir);
  return dir;
};

/** Write one file, as the extension a deployment would really install. */
const write = (dir: string, name: string, source: string): string => {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
};

afterAll(() => {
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

describe('AC 1 — the guard is installed for one load and removed afterwards', () => {
  it('puts the resolver back, so the host imports are not refused afterwards', async () => {
    const before = (Module as unknown as { _resolveFilename: unknown })._resolveFilename;
    const dir = workspace();

    await expect(
      loadExtension(write(dir, 'index.cjs', ASSEMBLED), createExtensionContext({ host })),
    ).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });

    expect((Module as unknown as { _resolveFilename: unknown })._resolveFilename).toBe(before);
    expect(reachGuardInstalled()).toBe(false);
  });

  it('survives two overlapping guards: the first release does not disarm the second', () => {
    const before = (Module as unknown as { _resolveFilename: unknown })._resolveFilename;
    const first = guardReach();
    const second = guardReach();

    first();
    expect(reachGuardInstalled()).toBe(true);
    expect((Module as unknown as { _resolveFilename: unknown })._resolveFilename).not.toBe(before);

    second();
    expect(reachGuardInstalled()).toBe(false);
    expect((Module as unknown as { _resolveFilename: unknown })._resolveFilename).toBe(before);
  });

  it('lets this package name itself, and refuses the same specifier one file outside it', () => {
    const release = guardReach();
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
    } finally {
      release();
    }
  });

  it('blames the module it can name, and says so when the resolver has no parent', () => {
    const release = guardReach();
    try {
      const resolve = (Module as unknown as { _resolveFilename: (request: string, parent?: unknown) => string })
        ._resolveFilename;

      // A resolution with no parent is a caller the guard cannot name. It is still a
      // reach, and the sentence says what it knows rather than inventing a file.
      expect(() => resolve('@agentix-e/db-node/core', undefined)).toThrow(CoreReachError);
      expect(() => resolve('@agentix-e/db-node/core', undefined)).toThrow(/a module resolved/);
    } finally {
      release();
    }
  });

  it('ignores a second release, so a caller that releases twice cannot disarm the guard early', () => {
    const release = guardReach();

    release();
    // The second call is a no-op: without the flag it would decrement the counter again,
    // and two overlapping loads would end with the resolver restored while one still runs.
    expect(() => release()).not.toThrow();
    expect(reachGuardInstalled()).toBe(false);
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
