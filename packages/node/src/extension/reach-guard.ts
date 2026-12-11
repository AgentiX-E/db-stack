/**
 * IT-274 — the guard that reads the reach, not the spelling.
 *
 * IT-268 taught the static scanner to treat any literal equal to the core package's name
 * as a reach, because deciding by the two tokens before the literal missed a renamed
 * `require`, an aliased binding, a `createRequire` call and `require.resolve`. That closed
 * the cases issue #3 measured and opened the one issue #4 measured: a name the program
 * **assembles** — `['@agentix-e', 'db-node'].join('/')` — is not any literal, so the
 * scanner reported no mention, the extension was admitted, and it built a `ProviderRegistry`
 * the host never consults (`ownHas: true`, `hostHas: false`).
 *
 * That is not a hole in the scanner's implementation; it is the boundary of every scanner.
 * The contract is "an extension cannot reach the core package", and text matching can only
 * ever approximate it. So this module moves the enforcement to the one place where the
 * question is decidable: **the moment a module is resolved**, where the specifier is a
 * value rather than a word.
 *
 * Node resolves a CommonJS `require`, an aliased binding, `createRequire` and
 * `require.resolve` through `Module._resolveFilename`, so patching that one function
 * catches every spelling at once — assembled, concatenated, read from a file. The patch is
 * installed around one extension's load and removed afterwards, because the host's own
 * imports are legitimate and a permanent patch would refuse them too.
 *
 * Three boundaries are deliberate and stated:
 *
 *   - **A literal in import position is still refused statically**, before evaluation, by
 *     `findCoreImport`. The runtime guard cannot see an ESM `import` statement — Node
 *     resolves it in a different loader — so the two mechanisms cover different halves and
 *     neither is redundant.
 *   - **A specifier computed at run time for an ESM `import()` is out of reach.** Node
 *     offers no per-load hook that can be removed again (`module.register` is process-wide
 *     and permanent), so this module does not claim it. The contract is stated as it is in
 *     `docs/extension/README.md`, with the residual risk named.
 *   - **A value is not a reach.** Now that the runtime decides, a bare string that happens
 *     to be the package's name — a compatibility report, an error message, a migration
 *     table — is admitted, because nothing about holding a string resolves a module. That
 *     is the other half of issue #4, and the reason `findCoreImport` no longer refuses a
 *     mention.
 *
 * @module @agentix-e/db-node/extension/reach-guard
 */

import Module from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CORE_PACKAGE } from './core-name.js';

/**
 * The package this module belongs to.
 *
 * Two levels up from `dist/extension/reach-guard.js` — and from
 * `src/extension/reach-guard.ts` under the test runner, which is the same two levels. A
 * module inside the package may resolve the package by name; nothing outside it may, and
 * "inside" is answered by a path prefix rather than by a list of files.
 */
const OWN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The resolver this module patches, as the type Node does not publish. */
interface ModuleResolver {
  _resolveFilename(request: string, parent: NodeModule | undefined, ...rest: unknown[]): string;
}

/**
 * A reach the runtime caught, before it becomes a load error.
 *
 * Its own class rather than a code on an `Error`, because the loader has to tell it from
 * every other failure a module can produce — a missing dependency, a syntax error — and
 * `instanceof` is the one check a thrown value cannot fake by accident.
 */
export class CoreReachError extends Error {
  constructor(
    readonly specifier: string,
    readonly from: string | undefined,
  ) {
    super(`${from ?? 'a module'} resolved '${specifier}' at run time`);
    this.name = 'CoreReachError';
  }
}

const isCoreSpecifier = (specifier: unknown): boolean =>
  typeof specifier === 'string' && (specifier === CORE_PACKAGE || specifier.startsWith(`${CORE_PACKAGE}/`));

/** Whether a module lives inside this package, which is allowed to name it. */
const insideOwnPackage = (file: string | undefined): boolean =>
  file !== undefined && (file === OWN_ROOT || file.startsWith(`${OWN_ROOT}${sep}`));

let depth = 0;
let saved: ModuleResolver['_resolveFilename'] | null = null;

/**
 * Refuse every resolution of the core package from outside it, until the returned
 * function is called.
 *
 * Reentrant by a counter rather than by a boolean: two loads that overlap — a host loading
 * an extension while another load is in flight — must not have the first release restore
 * the resolver under the second. The last release puts Node's own function back, which is
 * the only arrangement under which "the guard was removed" is a fact rather than a hope.
 */
export function guardReach(): () => void {
  const resolver = Module as unknown as ModuleResolver;
  if (depth === 0) {
    saved = resolver._resolveFilename;
    // The previous resolver is captured by the closure rather than read back from the
    // module-level `saved` at call time: the two are the same function, and reading it back
    // would be an optional call nothing can ever see fail.
    resolver._resolveFilename = guardedBy(resolver._resolveFilename);
  }
  depth += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    depth -= 1;
    if (depth === 0) {
      resolver._resolveFilename = saved as ModuleResolver['_resolveFilename'];
      saved = null;
    }
  };
}

/** The patch: one comparison, then Node's own resolver. */
function guardedBy(previous: ModuleResolver['_resolveFilename']): ModuleResolver['_resolveFilename'] {
  return function guarded(this: unknown, request: string, parent: NodeModule | undefined, ...rest: unknown[]): string {
    if (isCoreSpecifier(request) && !insideOwnPackage(parent?.filename)) {
      throw new CoreReachError(request, parent?.filename);
    }
    return previous.apply(this, [request, parent, ...rest]);
  };
}

/**
 * Whether the runtime guard is installed. Exported for the case that asserts it is
 * removed again — a guard that leaks is a guard that refuses the host's own imports.
 */
export function reachGuardInstalled(): boolean {
  return depth > 0;
}
