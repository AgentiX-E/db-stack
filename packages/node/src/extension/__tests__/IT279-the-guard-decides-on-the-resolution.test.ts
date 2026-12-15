/**
 * IT-279 — the guard decides on the resolution, and on who is asking.
 *
 * Issue #5 measured two reaches that survive a predicate on a request string, and both were
 * inside the contract the docs stated:
 *
 *   - **the same package named by a path** — `load('../../@agentix-e/db-node/dist/core/
 *     index.js')` — which a comparison against the package's *name* cannot see;
 *   - **a `require` from a closure `activate` returned**, which ran after the resolver had
 *     been restored.
 *
 * The four shapes below are the answers, and each one is decided by a different fact:
 *
 *   - **what was resolved** — an absolute path, and a `../` that resolves to the same file;
 *   - **which package it belongs to** — a *second installation* resolves a path no copy of
 *     this module owns, and its manifest is what names it;
 *   - **who is asking** — the package admits itself, a deployment's own code is outside every
 *     extension root, and a sibling directory that merely starts with an extension's name is
 *     a different extension.
 *
 * These cases drive `Module._resolveFilename` with a parent object, which is what the guard
 * patches, because the question is about the *decision* and not about the artefact: a unit
 * run builds nothing, so a case that asserted a module loaded would pass on the machine where
 * `pnpm build` had run and fail on the runner (gate rule 16).
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import {
  CoreReachError,
  extensionRootOf,
  guardReach,
  guardedRoots,
  reachGuardInstalled,
  releaseReachGuard,
} from '../reach-guard.js';
import { createExtensionContext, loadExtension } from '../ExtensionContext.js';

/** The package root, as the test sees it: this file lives two levels inside it. */
const PACKAGE_ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));

/** A module inside the package that a path can point at, without building anything. */
const INSIDE = join(PACKAGE_ROOT, 'src', 'extension', 'core-name.ts');

const roots: string[] = [];

/**
 * A scratch directory outside this package's own root. The guard admits a caller inside
 * its own package; when the suite setup's `tmpdir()` fallback is `<package>/.tmp`, the
 * fixtures belong beside the package instead.
 */
const SCRATCH_BASE: string = (() => {
  const candidate = realpathSync(tmpdir());
  const repositoryRoot = dirname(dirname(PACKAGE_ROOT));
  if (!candidate.startsWith(`${repositoryRoot}${sep}`)) return candidate;
  // Outside the repository as well as the package: a workspace manifest or the
  // repository's own package.json above the fixture would become its extension root.
  const fallback = process.platform === 'win32' ? join(homedir(), 'AppData', 'Local', 'Temp') : '/tmp';
  return realpathSync(fallback);
})();

const workspace = (): string => {
  const dir = mkdtempSync(join(SCRATCH_BASE, 'IT279-'));
  roots.push(dir);
  return dir;
};

const write = (file: string, text: string): string => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

/**
 * One resolution, made from a real module.
 *
 * `createRequire` rather than a hand-built `{ filename }` parent, because that is the parent
 * Node itself passes: a plain object has no module identity, and the resolver answers a
 * *relative* request from one with `MODULE_NOT_FOUND` — a difference this case found on a
 * runner after passing on the machine it was written on.
 *
 * The file is realpath'd first so the parent matches the roots the guard registered, which are
 * real paths: a temporary directory reached through a symlink is one directory as given and
 * another as resolved.
 */
const resolveFrom = (request: string, from: string): string => createRequire(realpathSync(from)).resolve(request);

/** A resolution with no parent at all, which is the caller the guard cannot attribute. */
const resolveUnattributed = (request: string): string =>
  (Module as unknown as { _resolveFilename: (r: string, p?: unknown) => string })._resolveFilename(request, undefined);

/** What a resolution answered: the path, or the error it threw. */
function attempt(request: string, from: string): { resolved?: string; threw?: unknown } {
  try {
    return { resolved: resolveFrom(request, from) };
  } catch (threw) {
    return { threw };
  }
}

beforeEach(() => {
  // Each case starts from no roots, so its assertion is about the roots it registered and
  // not about the order the file happened to run in.
  releaseReachGuard();
});

afterAll(() => {
  releaseReachGuard();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('AC 1 — the same package named three ways is one reach', () => {
  it('refuses an absolute path to a file inside the package', () => {
    const root = workspace();
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      const { threw } = attempt(INSIDE, from);

      // The request *is* the path here, so the message prints it once: the second half of
      // the sentence is for the case where a name resolved somewhere the reader cannot see.
      expect(threw).toBeInstanceOf(CoreReachError);
      expect((threw as CoreReachError).specifier).toBe(INSIDE);
      expect((threw as CoreReachError).message).toBe(`${from} resolved '${INSIDE}' at run time`);
    } finally {
      release();
    }
  });

  it('refuses a relative path, including a `..` that leaves the extension', () => {
    // The target is built inside the case's own workspace rather than computed across trees:
    // the claim is "a `..` that leaves the extension root is still a reach", and a relative
    // path from a temporary directory to this checkout is a claim about where CI clones the
    // repository, which is not what this case is about.
    const root = workspace();
    const second = join(root, 'second');
    write(join(second, 'package.json'), JSON.stringify({ name: '@agentix-e/db-node', version: '2.0.0' }));
    const target = write(join(second, 'dist', 'core', 'index.js'), 'exports.x = 1;\n');
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      const escape = '../second/dist/core/index.js';

      const { threw } = attempt(escape, from);

      expect(threw).toBeInstanceOf(CoreReachError);
      // The request is what the author deletes and the target is what the operator reads:
      // a relative path is unreadable without the file it resolved from.
      expect((threw as CoreReachError).specifier).toBe(escape);
      expect((threw as CoreReachError).target).toBe(realpathSync(target));
      expect((threw as CoreReachError).message).toBe(
        `${from} resolved '${escape}' at run time, which is ${realpathSync(target)}`,
      );
    } finally {
      release();
    }
  });

  it('refuses a second installation, which is a path no copy of this module owns', () => {
    const root = workspace();
    const second = workspace();
    write(join(second, 'package.json'), JSON.stringify({ name: '@agentix-e/db-node', version: '2.0.0' }));
    const copy = write(join(second, 'dist', 'core', 'index.js'), 'exports.x = 1;\n');
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      const { threw } = attempt(copy, from);

      // Nothing about this file is inside this module's own root: the manifest's `name` is
      // what makes it the core package, and reaching it is a second registry either way.
      expect(threw).toBeInstanceOf(CoreReachError);
      expect((threw as CoreReachError).target).toBe(realpathSync(copy));
    } finally {
      release();
    }
  });

  it('admits a file of another package, so the name check is not "any nested package"', () => {
    const root = workspace();
    const other = workspace();
    write(join(other, 'package.json'), JSON.stringify({ name: '@acme/kit', version: '1.0.0' }));
    const file = write(join(other, 'index.js'), 'exports.x = 1;\n');
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      expect(attempt(file, from).resolved).toBe(realpathSync(file));
    } finally {
      release();
    }
  });

  it('admits a manifest that cannot be read, rather than treating it as the package', () => {
    const root = workspace();
    const broken = workspace();
    write(join(broken, 'package.json'), '{ this is not json');
    const file = write(join(broken, 'index.js'), 'exports.x = 1;\n');
    write(join(broken, 'nested', 'index.js'), '');
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      // A manifest the guard cannot parse names nothing, and "cannot read" is not evidence
      // that this is the package. The second call is the cached verdict.
      expect(attempt(file, from).resolved).toBe(realpathSync(file));
      expect(attempt(file, from).resolved).toBe(realpathSync(file));
    } finally {
      release();
    }
  });

  it('admits a manifest that parses but declares nothing, and one that parses to null', () => {
    const root = workspace();
    const nameless = workspace();
    write(join(nameless, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    const fileA = write(join(nameless, 'a.js'), '');
    const nullManifest = workspace();
    write(join(nullManifest, 'package.json'), 'null');
    const fileB = write(join(nullManifest, 'b.js'), '');
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      // Neither manifest names a package, so neither is evidence that this is the core one.
      expect(attempt(fileA, from).resolved).toBe(realpathSync(fileA));
      expect(attempt(fileB, from).resolved).toBe(realpathSync(fileB));
    } finally {
      release();
    }
  });

  it('walks to the filesystem root once and answers `no package` there', () => {
    const root = workspace();
    const loose = workspace();
    const file = write(join(loose, 'a', 'b', 'c.js'), 'exports.x = 1;\n');
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      expect(attempt(file, from).resolved).toBe(realpathSync(file));
    } finally {
      release();
    }
  });
});

describe('AC 2 — the guard asks who is calling', () => {
  it('S46: admits the package resolving itself, so the host never pays for the guard', () => {
    const root = workspace();
    const release = guardReach(write(join(root, 'index.cjs'), ''));
    try {
      // A module inside the package is the host: it may resolve the package, which is what
      // makes a permanent patch safe for the code that installed it.
      const from = fileURLToPath(import.meta.url);
      expect(attempt(INSIDE, from).resolved).toBe(INSIDE);
    } finally {
      release();
    }
  });

  it('admits the deployment, which is outside every extension root', () => {
    const root = workspace();
    const application = workspace();
    const from = write(join(application, 'server.cjs'), '');
    const release = guardReach(write(join(root, 'index.cjs'), ''));
    try {
      expect(attempt(INSIDE, from).resolved).toBe(INSIDE);
    } finally {
      release();
    }
  });

  it('does not treat a sibling directory with the same prefix as the extension', () => {
    const root = workspace();
    const from = write(join(root, 'ext', 'index.cjs'), '');
    const sibling = write(join(root, 'ext-compat', 'index.cjs'), '');
    const release = guardReach(from);
    try {
      // A prefix test without the separator would refuse `ext-compat` for `ext`'s reach:
      // two extensions, one guard.
      expect(attempt(INSIDE, sibling).resolved).toBe(INSIDE);
    } finally {
      release();
    }
  });

  it('admits a caller it cannot attribute, because an extension always has a file', () => {
    const root = workspace();
    const release = guardReach(write(join(root, 'index.cjs'), ''));
    try {
      const nothing = ((): { resolved?: string; threw?: unknown } => {
        try {
          return { resolved: resolveUnattributed(INSIDE) };
        } catch (threw) {
          return { threw };
        }
      })();

      // No parent is not "an extension that hid its file": a resolution with no parent has no
      // extension root to belong to, and refusing it would refuse a caller the guard cannot
      // name. The request is a source file of this checkout, not a built package, so what the
      // case asserts is the guard's decision and the path it returned.
      expect(nothing.threw).toBeUndefined();
      expect(nothing.resolved).toBe(INSIDE);
    } finally {
      release();
    }
  });
});

describe('AC 3 — the guard is a lifetime, and its roots are counted', () => {
  it('reports the roots it attributes to, and forgets one at a time', () => {
    const root = workspace();
    const one = guardReach(write(join(root, 'one', 'index.cjs'), ''));
    const two = guardReach(write(join(root, 'two', 'index.cjs'), ''));

    expect(guardedRoots()).toEqual([realpathSync(join(root, 'one')), realpathSync(join(root, 'two'))]);

    one();
    expect(guardedRoots()).toEqual([realpathSync(join(root, 'two'))]);
    expect(reachGuardInstalled()).toBe(true);

    two();
    expect(guardedRoots()).toEqual([]);
    expect(reachGuardInstalled()).toBe(false);
  });

  it('adds one root twice and releases it once, so a reload does not disarm the guard', () => {
    const entry = write(join(workspace(), 'index.cjs'), '');
    const first = guardReach(entry);
    guardReach(entry);

    expect(guardedRoots()).toHaveLength(1);

    first();
    // The second registration still holds the root: an extension loaded twice is one root,
    // and the first release must not restore the resolver under the second load.
    expect(guardedRoots()).toHaveLength(1);
    expect(reachGuardInstalled()).toBe(true);
  });

  it('survives a release that arrives after the guard was put back', () => {
    const release = guardReach(write(join(workspace(), 'index.cjs'), ''));

    // A host shutting down releases everything, and the load that is still unwinding releases
    // its own root afterwards. The root is already forgotten, and that must be a no-op rather
    // than a second restore of a resolver that is already Node's.
    releaseReachGuard();
    expect(() => release()).not.toThrow();
    expect(reachGuardInstalled()).toBe(false);
  });

  it('is a no-op to release when nothing is installed', () => {
    releaseReachGuard();

    expect(reachGuardInstalled()).toBe(false);
    expect(() => releaseReachGuard()).not.toThrow();
  });
});

describe('AC 4 — the root an extension is attributed to', () => {
  it('is the nearest manifest above the entry', () => {
    const root = workspace();
    write(join(root, 'app', 'package.json'), JSON.stringify({ name: '@acme/app' }));
    const entry = write(join(root, 'app', 'node_modules', '@acme', 'ext', 'package.json'), JSON.stringify({}));
    const file = write(join(root, 'app', 'node_modules', '@acme', 'ext', 'index.js'), '');

    expect(extensionRootOf(file)).toBe(realpathSync(dirname(entry)));
  });

  it('is the entry’s own directory when nothing above it has a manifest', () => {
    const loose = workspace();
    const file = write(join(loose, 'a', 'b', 'index.js'), '');

    // No manifest anywhere above, up to the filesystem root — which is its own parent, and
    // the one condition that stops the walk. A single-file extension is rooted where it
    // lives, which is the only directory the guard can name.
    expect(extensionRootOf(file)).toBe(realpathSync(dirname(file)));
  });
});

describe('AC 5 — the refusal a load reports names the path once, and both when there are two', () => {
  /** A workspace with the package installed beside the extension, as a deployment has it. */
  const installed = (): { dir: string; core: string } => {
    const dir = workspace();
    const core = join(dir, 'node_modules', '@agentix-e', 'db-node');
    write(join(core, 'package.json'), JSON.stringify({ name: '@agentix-e/db-node', version: '2.0.0' }));
    write(join(core, 'core.js'), 'exports.ProviderRegistry = class ProviderRegistry {};\n');
    return { dir, core };
  };

  it('prints the request alone when the request was the path', async () => {
    const { dir, core } = installed();
    const target = join(core, 'core.js');
    const entry = write(
      join(dir, 'index.cjs'),
      `'use strict';\nconst load = require('node:module').createRequire(__filename);\nload(${JSON.stringify(target)});\nexports.activate = () => 'unreachable';\n`,
    );

    const attempt = loadExtension(entry, createExtensionContext({ host: { name: 'it279', version: '1.0.0' } }));

    await expect(attempt).rejects.toMatchObject({ code: 'E_EXTENSION_IMPORTS_CORE' });
    await expect(attempt).rejects.toThrow(
      new RegExp(`resolved '${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' at run time`),
    );
    // One path, not the same path twice: the second half of the sentence is for a name that
    // resolved somewhere the reader cannot see.
    await expect(attempt).rejects.not.toThrow(/the file it reached/);
  });

  it('prints the request and the file it reached when the request was a name', async () => {
    const { dir } = installed();
    const entry = write(
      join(dir, 'index.cjs'),
      "'use strict';\nconst load = require('node:module').createRequire(__filename);\nload('@agentix-e/db-node/core');\nexports.activate = () => 'unreachable';\n",
    );

    const attempt = loadExtension(entry, createExtensionContext({ host: { name: 'it279', version: '1.0.0' } }));

    // The name is what the author deletes, and the path is which copy they reached: a second
    // installation is a real deployment shape, and the request alone cannot say which.
    await expect(attempt).rejects.toThrow(/the file it reached: .*node_modules/);
  });
});
