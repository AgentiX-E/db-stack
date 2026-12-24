/**
 * IT-326 — the reach guard's remaining branches and its lifetimes.
 *
 * The node mutation report left 48 survivors and one NoCoverage mutant in `reach-guard.ts`,
 * and the largest single cause was structural: IT-285 drives the ESM hook through a
 * `registerHooks` substitution, and its dynamic import is invisible to the static include
 * derivation, so the hook half (`hookingResolve`, `fileOfUrl`, `installEsModuleHook`) had no
 * suite in the mutation run at all. IT-285 is now named in the mutation config; this suite
 * judges the branches that remain once it runs:
 *
 *   - an error that is named for the log: `CoreReachError.name` as well as `.code`;
 *   - a URL that cannot become a path: a `file:` URL with a remote host makes
 *     `fileURLToPath` throw, and the guard has to treat it as a non-file rather than failing
 *     the resolution;
 *   - the host's own package under a registered root: self-admission has to win over
 *     extension attribution, because the host may sit inside a root it registered;
 *   - registration arithmetic: a root held twice needs two releases, a stale release closure
 *     is a no-op, and `releaseReachGuard` forgets every root at once;
 *   - the manifest verdict is cached per directory, so changing the file does not change the
 *     answer the process already made.
 *
 * The hook cases drive the captured hook directly, for the same reason IT-285 does: the
 * question is the decision, and a real `import()` would depend on a built package.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const PACKAGE_ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
const OWN_FILE = join(PACKAGE_ROOT, 'src', 'extension', 'core-name.ts');
const CORE_URL = pathToFileURL(join(PACKAGE_ROOT, 'dist', 'core', 'index.js')).href;

type NextResolve = (specifier: string, context: { parentURL?: string }) => { url: string; format?: string | null };
type Hook = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: NextResolve,
) => { url: string; format?: string | null; shortCircuit?: boolean };

interface HooksLoader {
  registerHooks?: (hooks: { resolve?: Hook }) => void;
}

type Guard = typeof import('../reach-guard.js');

const roots: string[] = [];
let hook: Hook | undefined;
let guard: Guard;

const originalRegisterHooks = (Module as unknown as HooksLoader).registerHooks;

/**
 * A scratch directory outside this package's own root. The guard admits a caller inside
 * its own package, so when the suite setup routes `tmpdir()` to `<package>/.tmp` (a
 * machine with a small `/dev/shm`) an extension fixture has to move to a sibling of the
 * package to remain an extension.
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
  const dir = mkdtempSync(join(SCRATCH_BASE, 'IT326-'));
  roots.push(dir);
  return dir;
};

const write = (file: string, text: string): string => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

const extension = (name: string): string => {
  const dir = join(workspace(), name);
  write(join(dir, 'package.json'), JSON.stringify({ name: '@acme/' + name, version: '1.0.0' }));
  return realpathSync(write(join(dir, 'index.mjs'), 'export const activate = () => undefined;\n'));
};

const urlOf = (file: string): string => pathToFileURL(file).href;
const resolvingTo =
  (url: string): NextResolve =>
  () => ({ url, format: 'module' });

beforeAll(async () => {
  // Capture the hook instead of installing it into the shared worker. Importing after the
  // substitution makes `installEsModuleHook` see the same surface Node 22.15+ has.
  (Module as unknown as HooksLoader).registerHooks = (hooks) => {
    hook = hooks.resolve;
  };
  guard = await import('../reach-guard.js');
});

afterAll(() => {
  guard.releaseReachGuard();
  (Module as unknown as HooksLoader).registerHooks = originalRegisterHooks;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('IT-326 · the error names itself and the guard keeps its own package', () => {
  it('IT-326.1 carries the class name as well as the code an operator greps for', () => {
    const error = new guard.CoreReachError('@agentix-e/db-node/core', '/copy/core.js', '/ext/index.cjs');

    expect(error.name).toBe('CoreReachError');
    expect(error.code).toBe('E_EXTENSION_REACH');
    expect(error.message).toBe("/ext/index.cjs resolved '@agentix-e/db-node/core' at run time, which is /copy/core.js");
  });

  it('IT-326.2 admits the package resolving itself even when the package is a registered root', () => {
    // A root is the nearest manifest above an entry. An entry inside this package therefore
    // registers PACKAGE_ROOT, which puts the host's own files inside an extension root; the
    // self-admission check runs first so the host can still require its own modules.
    const release = guard.guardReach(fileURLToPath(import.meta.url));
    try {
      expect(guard.guardedRoots()).toContain(PACKAGE_ROOT);
      expect(createRequire(fileURLToPath(import.meta.url)).resolve(OWN_FILE)).toBe(OWN_FILE);
    } finally {
      release();
    }
  });
});

describe('IT-326 · the hook answers on URLs that are not files', () => {
  it('IT-326.3 treats an unattributable file URL as no caller, rather than failing the resolve', () => {
    const entry = extension('ext-url');
    const release = guard.guardReach(entry);
    try {
      // `fileURLToPath` throws for a remote host on POSIX; a caller URL the guard cannot turn
      // into a path is a caller it cannot attribute, and the loader keeps its own error.
      const remoteParent = { parentURL: 'file://remote.invalid' + urlOf(entry) };
      expect(hook!('@agentix-e/db-node/core', remoteParent, resolvingTo(CORE_URL)).url).toBe(CORE_URL);
    } finally {
      release();
    }
  });

  it('IT-326.4 treats a resolved URL that is not a file as nothing to refuse', () => {
    const entry = extension('ext-target-url');
    const release = guard.guardReach(entry);
    try {
      const remoteTarget = 'file://remote.invalid/core.js';
      expect(hook!('@agentix-e/db-node/core', { parentURL: urlOf(entry) }, resolvingTo(remoteTarget)).url).toBe(
        remoteTarget,
      );
      // The package's own file under a registered root is admitted by the caller check first;
      // the hook asks the same self-admission question as the CommonJS resolver.
      const packageRelease = guard.guardReach(fileURLToPath(import.meta.url));
      try {
        expect(
          hook!('@agentix-e/db-node/core', { parentURL: urlOf(fileURLToPath(import.meta.url)) }, resolvingTo(CORE_URL))
            .url,
        ).toBe(CORE_URL);
      } finally {
        packageRelease();
      }
    } finally {
      release();
    }
  });

  it('IT-326.5 skips a manifest path that is a directory and keeps walking', () => {
    const outer = workspace();
    write(join(outer, 'package.json'), JSON.stringify({ name: '@acme/kit', version: '1.0.0' }));
    const entry = join(outer, 'ext', 'index.cjs');
    // `package.json` exists as a directory here: `readFileSync` throws EISDIR, which is "no
    // manifest to read" rather than a reason to stop the walk at the extension directory.
    mkdirSync(join(outer, 'ext', 'package.json'), { recursive: true });
    write(entry, '');

    expect(guard.extensionRootOf(entry)).toBe(realpathSync(outer));
  });
});

describe('IT-326 · holds and releases are counted, and a release is one event', () => {
  it('IT-326.6 decrements one hold at a time and disarms after the last hold', () => {
    const entry = write(join(workspace(), 'ext', 'index.cjs'), '');
    const first = guard.guardReach(entry);
    const second = guard.guardReach(entry);
    try {
      expect(guard.guardedRoots()).toHaveLength(1);
      first();
      // One hold remains: the root stays and the resolver stays patched.
      expect(guard.guardedRoots()).toHaveLength(1);
      expect(guard.reachGuardInstalled()).toBe(true);
      second();
      expect(guard.guardedRoots()).toEqual([]);
      expect(guard.reachGuardInstalled()).toBe(false);
    } finally {
      first();
      second();
    }
  });

  it('IT-326.7 a stale release closure does not release a later registration of the same root', () => {
    const entry = write(join(workspace(), 'ext', 'index.cjs'), '');
    const releaseFirst = guard.guardReach(entry);
    releaseFirst();
    const releaseSecond = guard.guardReach(entry);
    try {
      // One hold is active. The first closure already released its own hold; calling it
      // again must not decrement the newer hold on the same root.
      releaseFirst();
      expect(guard.guardedRoots()).toHaveLength(1);
      expect(guard.reachGuardInstalled()).toBe(true);
      releaseSecond();
      expect(guard.guardedRoots()).toEqual([]);
    } finally {
      releaseSecond();
    }
  });

  it('IT-326.8 releaseReachGuard forgets every root even when no release closure ran', () => {
    const entry = write(join(workspace(), 'ext', 'index.cjs'), '');
    const release = guard.guardReach(entry);
    try {
      expect(guard.guardedRoots()).toHaveLength(1);
      guard.releaseReachGuard();
      expect(guard.guardedRoots()).toEqual([]);
      expect(guard.reachGuardInstalled()).toBe(false);
    } finally {
      release();
    }
  });
});

describe('IT-326 · the manifest verdict is remembered per directory', () => {
  it('IT-326.9 a later manifest edit does not change the verdict the process already made', () => {
    const ext = workspace();
    const other = workspace();
    const entry = write(join(ext, 'index.cjs'), '');
    const manifest = write(join(other, 'package.json'), JSON.stringify({ name: '@acme/kit', version: '1.0.0' }));
    const file = write(join(other, 'index.js'), 'exports.x = 1;\n');
    const release = guard.guardReach(entry);
    try {
      const from = realpathSync(entry);
      const requireFrom = createRequire(from);
      expect(requireFrom.resolve(file)).toBe(realpathSync(file));

      // The directory was judged `@acme/kit`; rewriting it to the core name does not turn the
      // cached verdict into a refusal, because the guard's question is about the directory
      // it already answered for.
      write(manifest, JSON.stringify({ name: '@agentix-e/db-node', version: '2.0.0' }));
      expect(requireFrom.resolve(file)).toBe(realpathSync(file));
    } finally {
      release();
    }
  });
});

describe('IT-326 · the hook is installed from inside a test body, not only a hook', () => {
  it('IT-326.10 registers once on a fresh module, reports it, and refuses from the captured hook', async () => {
    const original = (Module as unknown as HooksLoader).registerHooks;
    let captured: Hook | undefined;
    let registrations = 0;
    (Module as unknown as HooksLoader).registerHooks = (hooks) => {
      registrations += 1;
      captured = hooks.resolve;
    };
    try {
      vi.resetModules();
      const fresh = await import('../reach-guard.js');
      const entry = extension('ext-fresh');
      const release = fresh.guardReach(entry);
      try {
        expect(registrations).toBe(1);
        expect(typeof captured).toBe('function');
        expect(fresh.esmGuardInstalled()).toBe(true);
        expect(fresh.reachGuardInstalled()).toBe(true);

        const second = fresh.guardReach(extension('ext-fresh-two'));
        try {
          expect(registrations).toBe(1);
          const failure = (() => {
            try {
              captured!('@agentix-e/db-node/core', { parentURL: urlOf(entry) }, resolvingTo(CORE_URL));
            } catch (error) {
              return error as Error;
            }
            return undefined;
          })();
          expect(failure).toBeInstanceOf(fresh.CoreReachError);
        } finally {
          second();
        }
      } finally {
        release();
      }
    } finally {
      (Module as unknown as HooksLoader).registerHooks = original;
    }
  });
});

describe('IT-326 · a package nested under this package is not this package', () => {
  it('IT-326.12 refuses a reach from a nested package whose nearest manifest is another one', () => {
    // The directory prefix alone would admit any fixture a harness places under this
    // package's root; the manifest says which package the caller actually belongs to.
    const nested = mkdtempSync(join(PACKAGE_ROOT, '.tmp-nested-'));
    roots.push(nested);
    write(join(nested, 'package.json'), JSON.stringify({ name: 'it326-nested-package', version: '1.0.0' }));
    const installed = join(nested, 'node_modules', '@agentix-e', 'db-node');
    write(join(installed, 'package.json'), JSON.stringify({ name: '@agentix-e/db-node', version: '2.0.0' }));
    write(join(installed, 'core', 'index.js'), 'exports.x = 1;\n');
    const entry = write(join(nested, 'index.cjs'), '');

    const release = guard.guardReach(entry);
    try {
      let thrown: unknown;
      try {
        createRequire(entry).resolve('@agentix-e/db-node/core');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ code: 'E_EXTENSION_REACH', specifier: '@agentix-e/db-node/core' });
    } finally {
      release();
    }
  });
});

describe('IT-326 · a manifest that is valid JSON but not an object names no package', () => {
  it('IT-326.10 ignores a manifest holding JSON null while resolving from an extension', () => {
    const ext = workspace();
    const entry = write(join(ext, 'index.cjs'), '');
    const other = workspace();
    write(join(other, 'package.json'), 'null');
    const target = write(join(other, 'index.js'), 'exports.x = 1;\n');
    const release = guard.guardReach(entry);
    try {
      const requireFrom = createRequire(entry);
      expect(requireFrom.resolve(target)).toBe(realpathSync(target));
    } finally {
      release();
    }
  });
});

describe('IT-326 · the manifest name is read only when it is a string', () => {
  it('IT-326.11 accepts a string name and refuses every other JSON shape', () => {
    expect(guard.nameIn('{"name":"@acme/ext"}')).toBe('@acme/ext');
    expect(guard.nameIn('{"name":123}')).toBeNull();
    expect(guard.nameIn('{"name":null}')).toBeNull();
    expect(guard.nameIn('{"version":"1.0.0"}')).toBeNull();
    expect(guard.nameIn('null')).toBeNull();
    expect(guard.nameIn('[]')).toBeNull();
    expect(guard.nameIn('not json')).toBeNull();
  });
});
