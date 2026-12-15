/**
 * IT-285 — the ESM half is a hook, not a version floor.
 *
 * `docs/extension/README.md` said the ESM half was out of reach because "Node offers no
 * per-load ESM hook that can be removed again (`module.register` is process-wide and
 * permanent)". Three facts made that sentence wrong, and issue #6 measured all three:
 *
 *   - `module.registerHooks()` exists from **v22.15 / v23.5**, is synchronous, runs in the
 *     main thread, and its `resolve` hook fires for `import()` *and* `require` — including
 *     `require.resolve`;
 *   - permanence of a registration is not permanence of its **effect**: the resolver patch
 *     this module already installs is permanent too, and what makes that safe is the caller
 *     check rather than the lifetime;
 *   - it closes the case. A computed `import()` in a `.mjs` extension — and the same line in
 *     a `.cjs` extension, which the docs' "the CJS half is enforced" sentence implied was
 *     covered — is refused by one hook asking the two questions the guard already asks.
 *
 * These cases drive the hook directly rather than importing a module: the question is the
 * decision (who is asking, what was resolved), and a unit run builds nothing, so a case that
 * asserted a real load would pass on a machine where `pnpm build` had run and fail on the
 * runner.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const PACKAGE_ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
/** A file inside this package: what a reach to the package resolves to. */
const CORE_FILE = join(PACKAGE_ROOT, 'dist', 'core', 'index.js');
const CORE_URL = pathToFileURL(CORE_FILE).href;

type NextResolve = (specifier: string, context: { parentURL?: string }) => { url: string; format?: string | null };
type Hook = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: NextResolve,
) => { url: string; format?: string | null; shortCircuit?: boolean };

/** The `registerHooks` surface, narrowed to the one member this module calls. */
interface HooksLoader {
  registerHooks?: (hooks: { resolve?: Hook }) => void;
}

const roots: string[] = [];
/** The hook the module registered, captured instead of installed into this process. */
let hook: Hook | undefined;
let registered = 0;
const original = (Module as unknown as HooksLoader).registerHooks;

/**
 * Where the temporary extension trees live.
 *
 * `tmpdir()` is routed by the suite setup to the fastest scratch filesystem; on a
 * machine with a small `/dev/shm` that fallback is `<package>/.tmp`, which is inside
 * this package's own root — and the guard admits every caller inside its own package,
 * so a fixture there is not an extension as far as the guard is concerned. Move to a
 * sibling of the package only when that happens, so the test keeps measuring the
 * guard rather than the scratch filesystem.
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
  const dir = mkdtempSync(join(SCRATCH_BASE, 'IT285-'));
  roots.push(dir);
  return dir;
};

const write = (file: string, text: string): string => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

/** One extension root, with a manifest so the guard attributes its files to it. */
function extension(name: string): string {
  const dir = join(workspace(), name);
  write(join(dir, 'package.json'), JSON.stringify({ name: '@acme/' + name, version: '1.0.0' }));
  return realpathSync(write(join(dir, 'index.mjs'), 'export const activate = () => undefined;\n'));
}

/** A file outside every extension root: the deployment's own application. */
function application(): string {
  const dir = join(workspace(), 'app');
  return realpathSync(write(join(dir, 'server.mjs'), 'export const started = true;\n'));
}

const urlOf = (file: string): string => pathToFileURL(file).href;
/** `nextResolve` as Node calls it: the target the specifier names, resolved for real. */
const resolvingTo =
  (url: string): NextResolve =>
  () => ({ url, format: 'module' });

let guardReach: (entry: string) => () => void;
let releaseReachGuard: () => void;
let esmGuardInstalled: () => boolean;
let CoreReachError: new (...args: never[]) => Error;
let entryA: string;
let entryB: string;
let appFile: string;

beforeAll(async () => {
  // A spy rather than a real registration: this file must not install a process-wide hook
  // into the worker every other suite shares. The module under test is imported *after* the
  // substitution, so its feature detection sees the function a 22.15+ runtime has.
  (Module as unknown as HooksLoader).registerHooks = (hooks) => {
    registered += 1;
    hook = hooks.resolve;
  };
  const guard = await import('../reach-guard.js');
  guardReach = guard.guardReach;
  releaseReachGuard = guard.releaseReachGuard;
  esmGuardInstalled = guard.esmGuardInstalled;
  CoreReachError = guard.CoreReachError as unknown as new (...args: never[]) => Error;

  entryA = extension('ext-a');
  entryB = extension('ext-b');
  appFile = application();
  guardReach(entryA);
});

afterAll(() => {
  releaseReachGuard();
  (Module as unknown as HooksLoader).registerHooks = original;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('IT-285 · the hook is installed once, and asks the guard’s two questions', () => {
  it('IT-285.1 registers exactly one resolve hook, and reports that it did', () => {
    expect(registered).toBe(1);
    expect(typeof hook).toBe('function');
    expect(esmGuardInstalled()).toBe(true);
  });

  it('IT-285.2 refuses a computed import() made from inside an extension', () => {
    // The case issue #6 measured as `loaded: true, sameModule: false`: a second copy of the
    // package, and a registry the host never consults.
    const failure = (() => {
      try {
        hook!('@agentix-e/db-node/core', { parentURL: urlOf(entryA) }, resolvingTo(CORE_URL));
      } catch (error) {
        return error as Error & { code?: string; specifier?: string; target?: string; from?: string };
      }
      return undefined;
    })();

    expect(failure).toBeInstanceOf(CoreReachError);
    expect(failure?.code).toBe('E_EXTENSION_REACH');
    expect(failure?.specifier).toBe('@agentix-e/db-node/core');
    expect(failure?.target).toBe(CORE_FILE);
    expect(failure?.from).toBe(entryA);
  });

  it('IT-285.3 admits the package resolving itself', () => {
    // The host's own modules live inside the package; a hook that refused them would refuse
    // the host that installed it.
    const from = join(PACKAGE_ROOT, 'dist', 'extension', 'reach-guard.js');
    expect(hook!('@agentix-e/db-node/core', { parentURL: urlOf(from) }, resolvingTo(CORE_URL)).url).toBe(CORE_URL);
  });

  it('IT-285.4 admits the deployment’s own application', () => {
    expect(hook!('@agentix-e/db-node/core', { parentURL: urlOf(appFile) }, resolvingTo(CORE_URL)).url).toBe(CORE_URL);
  });

  it('IT-285.5 admits a resolution with no caller, and one that is not a file', () => {
    // No `parentURL` is a loader-internal resolution nothing can be blamed for. `node:fs` is
    // a specifier an extension may import, and it has no path to compare.
    expect(hook!('@agentix-e/db-node/core', {}, resolvingTo(CORE_URL)).url).toBe(CORE_URL);
    const nodeUrl = 'node:fs';
    expect(hook!('node:fs', { parentURL: urlOf(entryA) }, resolvingTo(nodeUrl)).url).toBe(nodeUrl);
  });

  it('IT-285.6 does not attribute a sibling whose name starts with a registered root', () => {
    // `ext-a` is registered; `ext-ab` is a different directory, and one that has not been
    // loaded yet. A prefix test without the separator would refuse the second extension for
    // the first one's reach — the defect `insideExtension` already carries a test for on the
    // CommonJS side, asked here of the hook.
    const sibling = extension('ext-ab');
    const failure = (() => {
      try {
        hook!('@agentix-e/db-node/core', { parentURL: urlOf(sibling) }, resolvingTo(CORE_URL));
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();
    expect(failure).toBeUndefined();
  });

  it('IT-285.7 refuses a second extension loaded after the first', () => {
    guardReach(entryB);
    const failure = (() => {
      try {
        hook!('@agentix-e/db-node/core', { parentURL: urlOf(entryB) }, resolvingTo(CORE_URL));
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();
    expect(failure).toBeInstanceOf(CoreReachError);
    // One registration for the process, whatever the number of extensions.
    expect(registered).toBe(1);
  });
});

describe('IT-285 · release stops the decision, not the registration', () => {
  it('IT-285.8 admits everything after release, and still reports the hook', () => {
    releaseReachGuard();
    expect(hook!('@agentix-e/db-node/core', { parentURL: urlOf(entryA) }, resolvingTo(CORE_URL)).url).toBe(CORE_URL);
    // The registration cannot be removed — that is the fact the old documentation used to
    // argue the case was unfixable — so the honest answer is "installed, not deciding".
    expect(esmGuardInstalled()).toBe(true);
  });

  it('IT-285.9 re-arms on the next registration', () => {
    guardReach(entryA);
    const failure = (() => {
      try {
        hook!('@agentix-e/db-node/core', { parentURL: urlOf(entryA) }, resolvingTo(CORE_URL));
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();
    expect(failure).toBeInstanceOf(CoreReachError);
  });
});

describe('IT-285 · a runtime without registerHooks is a version matrix, not a claim', () => {
  it('IT-285.10 installs nothing and says so on a Node that lacks the hook', async () => {
    // Node 20 has no `registerHooks`. The CommonJS half is unchanged there, and the honest
    // answer to "is my process covered on both halves" is `false` rather than a sentence
    // that says neither half is complete.
    vi.resetModules();
    delete (Module as unknown as HooksLoader).registerHooks;
    const guard = await import('../reach-guard.js');
    const dir = extension('ext-old-node');
    guard.guardReach(dir);
    expect(guard.esmGuardInstalled()).toBe(false);
    // The resolver patch is still installed: the half Node 20 does have.
    expect(guard.reachGuardInstalled()).toBe(true);
    guard.releaseReachGuard();
  });
});
