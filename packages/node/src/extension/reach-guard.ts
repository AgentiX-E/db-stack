/**
 * IT-279 — the guard decides on the resolution, and on who is asking.
 *
 * Three rounds of the same mistake, and this is the one that stops making it. IT-268 read
 * the *callee* of a `require`; IT-274 read the *reach* — any literal equal to the core
 * package's name, then any resolution of it. Issue #5 measured what a predicate on a
 * request string still leaves open, and both cases are inside the contract the docs state:
 *
 *   - **the same package named by a path.** `load('../../@agentix-e/db-node/dist/core/
 *     index.js')` is a literal `require` of the package by every meaning that matters, and
 *     a comparison against the package's *name* cannot see it;
 *   - **the guard was a window.** The resolver was patched for the duration of one load and
 *     restored afterwards, so a `require` from a closure `activate` returned ran with no
 *     guard at all — and a lazy `require` is idiomatic rather than adversarial.
 *
 * Both produced the state the refusal exists to prevent: a second `ProviderRegistry` the
 * host never consults. So the question moved twice, and both moves are here:
 *
 *   - **decide on the result.** `_resolveFilename` returns the file the request resolved
 *     to. That is the answer to "did this reach the package", and a request string is not.
 *   - **decide on who is asking.** The guard is installed for the process, and it refuses a
 *     resolution of the package by a module inside an extension's own root. The host admits
 *     itself, the deployment's application is outside every extension root and is admitted,
 *     and an extension is refused whenever it resolves the package — which is the contract,
 *     stated as what an extension *can* do rather than what it did during one call.
 *
 * "The package" is therefore two things, and the second one is why issue #5's harness
 * needed a second installation to measure anything: the copy this module belongs to, and
 * any copy whose nearest manifest is named `@agentix-e/db-node`. A deployment that installs
 * the host and its extensions into one tree can hold both, and reaching the other copy is
 * a second registry with extra steps.
 *
 * Three boundaries remain deliberate and stated:
 *
 *   - **A literal in import position is still refused statically**, before evaluation, by
 *     `findCoreImport`. Node resolves an ESM `import` in a loader this cannot patch, so the
 *     two mechanisms cover different halves and neither is redundant.
 *   - **A specifier computed at run time for an ESM `import()` is refused on Node 22.15+.**
 *     `module.registerHooks()` (v22.15 / v23.5) installs a synchronous, in-thread `resolve`
 *     hook that sees both `import()` and `require`, which is the same question this module
 *     already asks of the CommonJS resolver. The registration is process-wide and cannot be
 *     removed — neither can the `_resolveFilename` patch — so `releaseReachGuard()` turns the
 *     hook into a pass-through rather than pretending it was uninstalled. On Node 20 the
 *     hook does not exist and the ESM half stays a documented gap; `esmGuardInstalled()`
 *     answers which of the two a process has.
 *   - **A value is not a reach.** A bare string that happens to be the package's name — a
 *     compatibility report, an error message, a migration table — is admitted, because
 *     nothing about holding a string resolves a module.
 *
 * One case the caller check does not cover is named rather than hidden: a *dependency* of an
 * extension that the installer hoisted out of the extension's tree resolves the package from
 * its own files, which are outside every extension root. That is the same boundary the
 * bundled-extension note describes, and the boot diagnosis already reports the two copies.
 *
 * @module @agentix-e/db-node/extension/reach-guard
 */

import { readFileSync, realpathSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CORE_PACKAGE } from './core-name.js';
import { ownPackageRoot } from './own-root.js';

/**
 * The package this module belongs to.
 *
 * Two levels up, which `ownPackageRoot` states once for the two modules that need it: the
 * guard asks "may this caller name the package?", and the layout diagnosis asks "which copy
 * does the host itself see?". Both are the same fact, and issue #7 measured what a second
 * answer costs — the diagnosis's copy of it was `process.cwd()`.
 */
const OWN_ROOT = ownPackageRoot();

/** The resolver this module patches, as the type Node does not publish. */
interface ModuleResolver {
  _resolveFilename(request: string, parent: NodeModule | undefined, ...rest: unknown[]): string;
}

/**
 * A reach the runtime caught, before it becomes a load error.
 *
 * Its own class rather than a code on an `Error`, because the loader has to tell it from
 * every other failure a module can produce — a missing dependency, a syntax error — and
 * `instanceof` is the one check a thrown value cannot fake by accident. The `code` is for
 * the case that arrives *after* the load: an extension that reaches from a closure months
 * into the deployment's life is refused by this class in the extension's own call, with no
 * loader left to translate it.
 *
 * `specifier` is the request and `target` is what it resolved to, because they are two
 * different repairs: the request is the line the author deletes, and the target is how an
 * operator learns *which copy* was reached when the same name resolves to a second
 * installation.
 */
export class CoreReachError extends Error {
  /** The code an operator greps for when the refusal arrives outside a load. */
  readonly code = 'E_EXTENSION_REACH';

  constructor(
    readonly specifier: string,
    readonly target: string,
    /** The module that made the request. Always known: the guard only refuses a caller it
     * could name, which is the whole of "decide on who is asking". */
    readonly from: string,
  ) {
    super(
      `${from} resolved '${specifier}' at run time` +
        // Two spellings, one sentence: a request that *is* the path needs no second path
        // printed, and a request that resolves elsewhere cannot be understood without it.
        (target === specifier ? '' : `, which is ${target}`),
    );
    this.name = 'CoreReachError';
  }
}

/**
 * A path through its real path, or as given when nothing is there to resolve.
 *
 * `realpathSync` throws `ENOENT` for an entry that only exists in a test's `readSource` port,
 * and the guard has no business refusing a load for a reason the loader's own IO accepts.
 */
function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The root of the extension an entry belongs to.
 *
 * Its package root when it has one — that is where its dependencies and its own files live,
 * and the two together are the module graph the extension owns. A file with no `package.json`
 * above it before the filesystem root is rooted at its own directory, which is the shape a
 * single-file extension has.
 *
 * The real path rather than the path as given: Node resolves a `require` through the real
 * path, so a fixture installed through a symlink would otherwise be attributed to a
 * directory no resolution is ever made from — and the guard would admit it for a reason that
 * has nothing to do with the extension. A loader driven by ports can be handed an entry no
 * filesystem holds, and the root is then the path as given: the loader's IO is a port, and a
 * guard that insisted on a directory would be an IO the port cannot satisfy.
 */
export function extensionRootOf(entry: string): string {
  const start = dirname(tryRealpath(entry));
  return nearestManifest(start)?.dir ?? start;
}

/**
 * The nearest manifest at or above a directory, with the directory it is in.
 *
 * Iterative rather than recursive because the walk is bounded by the filesystem, and with an
 * explicit end rather than `for (;;)`: the root is its own parent, which is the one condition
 * that stops it. Returning the text as well as the directory keeps this the only walk in the
 * module — a second one is a second answer to "which package is this file in".
 */
function nearestManifest(from: string): { dir: string; text: string } | undefined {
  let dir: string | undefined = from;
  while (dir !== undefined) {
    const text = readManifest(join(dir, 'package.json'));
    if (text !== undefined) return { dir, text };
    const parent = dirname(dir);
    dir = parent === dir ? undefined : parent;
  }
  return undefined;
}

/**
 * The roots the guard attributes resolutions to, as real paths, each with the number of
 * registrations holding it.
 *
 * Counted rather than set: the same extension can be loaded twice — a retry, a hot reload of
 * one version — and the first release must not restore the resolver under the second load.
 */
const roots = new Map<string, number>();

/** The resolver that was there before this module patched it, when it is patched. */
let saved: ModuleResolver['_resolveFilename'] | null = null;

/**
 * The `module.registerHooks` surface, as the type Node does not publish here.
 *
 * The synchronous hook is the one that sees every resolution: the asynchronous
 * `module.register()` the package used to name is the one that does not, and it is
 * deprecated in favour of this.
 */
interface ModuleHooks {
  registerHooks?: (hooks: { resolve?: ResolveHook }) => void;
}

interface ResolveContext {
  readonly parentURL?: string;
  readonly conditions?: readonly string[];
}

interface ResolveResult {
  readonly url: string;
  readonly format?: string | null;
  readonly shortCircuit?: boolean;
}

type ResolveHook = (
  specifier: string,
  context: ResolveContext,
  nextResolve: (specifier: string, context: ResolveContext) => ResolveResult,
) => ResolveResult;

/** Whether this process's loader carries the hook. `false` on Node 20, by absence. */
let hookRegistered = false;

/**
 * Whether the hook is asked to decide.
 *
 * A registration cannot be removed, so "released" means "the hook calls `nextResolve` and
 * asks nothing" — the same lifetime the resolver patch has, with the same safety argument:
 * the caller check, not the install, is what keeps the deployment's own code working.
 */
let hookActive = false;

/**
 * Install the ESM resolve hook, once per process.
 *
 * The hook asks exactly what `guardedBy` asks — who is resolving, and what the resolution
 * landed in — because a second rule with its own definition of "an extension" would be a
 * second answer to the only question that matters. `nextResolve` runs first, so a specifier
 * that does not resolve stays the loader's error rather than becoming a reach.
 */
function installEsModuleHook(): void {
  hookActive = true;
  if (hookRegistered) return;
  const loader = Module as unknown as ModuleHooks;
  const register = loader.registerHooks;
  if (typeof register !== 'function') return;
  register.call(Module, { resolve: hookingResolve });
  hookRegistered = true;
}

/** The hook itself: resolve, then decide on the caller and on the target. */
function hookingResolve(
  specifier: string,
  context: ResolveContext,
  nextResolve: (specifier: string, context: ResolveContext) => ResolveResult,
): ResolveResult {
  const resolved = nextResolve(specifier, context);
  if (!hookActive) return resolved;
  const from = fileOfUrl(context.parentURL);
  if (from === undefined || insideOwnPackage(from) || !insideExtension(from)) return resolved;
  const target = fileOfUrl(resolved.url);
  if (target !== undefined && isPackage(target)) throw new CoreReachError(specifier, target, from);
  return resolved;
}

/**
 * The file a URL names, or `undefined` for every scheme that is not a file.
 *
 * An `import()` of `node:fs` is not a reach and has no path to resolve, and a `data:` URL is
 * not a module an extension reaches *from*. Both are answered here rather than at each call
 * site, so the hook has one shape of question.
 */
function fileOfUrl(url: string | undefined): string | undefined {
  if (url === undefined || !url.startsWith('file:')) return undefined;
  try {
    return fileURLToPath(url);
  } catch {
    return undefined;
  }
}

/**
 * Refuse every resolution of the core package made from inside an extension, until the
 * returned function is called.
 *
 * Installed for the **process**, not for one load, because the contract is about what an
 * extension can do and a closure it returned outlives the call that returned it. What makes
 * that safe is the caller check: the host admits itself, and the deployment's own code is
 * outside every extension root, so a permanent patch refuses nobody who was allowed. The
 * release exists for a host that unloads an extension for good, and for the suites that
 * have to leave the process as they found it.
 *
 * Counted per root: loading the same extension twice holds its root twice and needs two
 * releases, and releasing one root of two leaves the patch installed — the same fact the
 * module-level counter used to encode, now stated in the thing that is actually counted.
 */
export function guardReach(entry: string): () => void {
  const root = extensionRootOf(entry);
  roots.set(root, (roots.get(root) ?? 0) + 1);
  if (saved === null) {
    const resolver = Module as unknown as ModuleResolver;
    saved = resolver._resolveFilename;
    // The previous resolver is captured by the closure rather than read back from the
    // module-level `saved` at call time: the two are the same function, and reading it back
    // would be an optional call nothing can ever see fail.
    resolver._resolveFilename = guardedBy(saved);
  }
  // Armed on every registration, and installed once: a second extension loaded after a
  // release has to make both halves decide again.
  installEsModuleHook();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const held = (roots.get(root) ?? 0) - 1;
    // `held > 0` is the second load still holding the root; anything else closes it, which
    // keeps a release from leaving a zero-counted root behind for a later load to inherit.
    if (held > 0) roots.set(root, held);
    else roots.delete(root);
    if (roots.size === 0) releaseReachGuard();
  };
}

/** Put Node's resolver back and forget every extension. For shutdown, and for a suite. */
export function releaseReachGuard(): void {
  if (saved === null) return;
  (Module as unknown as ModuleResolver)._resolveFilename = saved;
  saved = null;
  roots.clear();
  // The registration stays — Node cannot remove it — and stops deciding. That is the same
  // arrangement the resolver patch has: what makes a permanent install safe is the caller
  // check, and a released guard has no roots left to attribute a caller to.
  hookActive = false;
}

/** The patch: resolve, then decide on the result and on the caller. */
function guardedBy(previous: ModuleResolver['_resolveFilename']): ModuleResolver['_resolveFilename'] {
  return function guarded(this: unknown, request: string, parent: NodeModule | undefined, ...rest: unknown[]): string {
    const resolved = previous.apply(this, [request, parent, ...rest]);
    const from = parent?.filename;
    // Three questions, in the order that costs least: the package admits itself first — a host
    // that happens to sit inside a registered root still has to require its own files — then
    // whether the caller is an extension at all, and only then what was resolved.
    if (from !== undefined && !insideOwnPackage(from) && insideExtension(from) && isPackage(resolved)) {
      throw new CoreReachError(request, resolved, from);
    }
    return resolved;
  };
}

/**
 * Whether a module lives inside this package, which is allowed to name it.
 *
 * A prefix with the separator, and no equality case: this is asked about the file a resolution
 * was made from, which is never the directory itself.
 */
function insideOwnPackage(file: string | undefined): boolean {
  return file !== undefined && file.startsWith(`${OWN_ROOT}${sep}`);
}

/**
 * Whether a module belongs to an extension, which is not allowed to reach the package.
 *
 * The separator is load-bearing: `ext` and `ext-compat` are two extensions, and a prefix test
 * without it would refuse the second one for the first one's reach.
 */
function insideExtension(file: string): boolean {
  for (const root of roots.keys()) if (file.startsWith(`${root}${sep}`)) return true;
  return false;
}

/** Whether a resolved file is the core package, in this installation or another one. */
function isPackage(file: string): boolean {
  return insideOwnPackage(file) || packageNameOf(file) === CORE_PACKAGE;
}

/** Manifest names, by directory. An extension resolves a handful of modules, not thousands. */
const names = new Map<string, string | null>();

/** The name of the nearest manifest above a file, or `null` when there is none. */
function packageNameOf(file: string): string | null {
  const start = dirname(file);
  const known = names.get(start);
  if (known !== undefined) return known;
  const manifest = nearestManifest(start);
  const name = manifest === undefined ? null : nameIn(manifest.text);
  names.set(start, name);
  return name;
}

/**
 * A manifest's text, or `undefined` when there is none to read.
 *
 * `undefined` rather than `null` because "no file here, keep walking" and "a file whose name
 * cannot be read" are different answers, and the second one stops the walk: a manifest that
 * exists is the package's manifest even when it is unreadable.
 */
function readManifest(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** The `name` a manifest declares, or `null` when it declares none this module can trust. */
function nameIn(text: string): string | null {
  try {
    const name = (JSON.parse(text) as { name?: unknown } | null)?.name;
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

/**
 * Whether the runtime guard is installed. Exported for the case that asserts it survives the
 * load that installed it — a guard that is a window is the defect issue #5 measured.
 */
export function reachGuardInstalled(): boolean {
  return saved !== null;
}

/**
 * Whether this process's loader carries the ESM resolve hook.
 *
 * `false` on Node 20, where `registerHooks` does not exist. The distinction is worth an
 * export rather than a version check at every call site: an operator deciding whether their
 * extensions are covered on both halves needs the answer about *this* process.
 */
export function esmGuardInstalled(): boolean {
  return hookRegistered;
}

/** The extension roots the guard attributes resolutions to, in the order they were added. */
export function guardedRoots(): readonly string[] {
  return [...roots.keys()];
}
