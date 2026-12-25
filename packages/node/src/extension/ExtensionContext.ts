/**
 * IT-229 — the context an extension is given, and the one import it may not make.
 *
 * `packages/node` is the host: it constructs the registries, decides which engines
 * are wired, and owns the process store. An extension is a module that is *handed*
 * those objects. It is never allowed to build its own, because a second
 * `ProviderRegistry` built from a second copy of this package shares nothing with
 * the host's: `get()` returns a different provider, `start()` starts a second set
 * of pools, and nothing anywhere says so.
 *
 * The rule is enforced in two places, because the reach has two halves and one mechanism
 * covers one of them. A literal in import position is refused **before evaluation** — the
 * import is one line in one file, Node resolves it in a loader this module cannot see, and
 * `findCoreImport` reads the graph for it. Everything else — a renamed `require`, an
 * aliased binding, `createRequire`, `require.resolve`, a name assembled from parts, a path
 * to the package, a resolution made from a closure months later — is refused **at
 * resolution**, by `guardReach`, because a computed specifier is a value and a value is only
 * decidable when something tries to resolve it. A string that is never resolved is a value:
 * it is admitted, which is the half issue #4 measured in the other direction.
 *
 * Nothing here knows what an engine is. The context carries objects and a string
 * key/value store; the loader takes its file access and its module import as ports,
 * so a test can drive it without a filesystem and a host can drive it with one.
 *
 * @module @agentix-e/db-node/extension/ExtensionContext
 */

import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ExtensionHostIdentity } from '@agentix-e/db-extension';
import type { CompatibilityLevel, ContractId } from '@agentix-e/db-specs';

import { compatibilityOf } from '../contract/adjudicator.js';
import type { ContractOffer } from '../contract/adjudicator.js';
import type { ProviderRegistry } from '../core/provider.js';
import { ProviderRegistry as Registry } from '../core/provider.js';
import { CORE_PACKAGE } from './core-name.js';
import { CoreReachError, guardReach } from './reach-guard.js';
import { ExtensionRegistry } from './ExtensionRegistry.js';
import type { IExtensionStore } from './shared-store.js';
import { sharedStore } from './shared-store.js';

/**
 * The package an extension may not import to construct its own registries.
 *
 * Re-exported from its own module because the runtime guard needs the same string and
 * must not import this one: the loader installs that guard, so a constant here would make
 * the two modules import each other.
 */
export { CORE_PACKAGE } from './core-name.js';

/**
 * The contract a host offers its extensions, plus what it does about one that says
 * nothing.
 *
 * `allowUndeclared` is not a tolerance knob: it is the migration sentence a host writes
 * when it knows its fleet predates the declaration, and it is read here rather than
 * configured at the loader so that the answer travels with the context an extension can
 * also read. The default — absent, therefore false — is `FAIL_CLOSED`'s
 * `onMissingManifest: REJECTED`.
 */
export interface HostContractOffer extends ContractOffer {
  readonly allowUndeclared?: boolean;
}

/** Who is loading, and who is being loaded. Named once, in the contract package. */
export type ExtensionIdentity = ExtensionHostIdentity;

/**
 * Everything an extension is allowed to reach the host through.
 *
 * `providers` and `extensions` are the host's single instances — by construction,
 * because the host built them before handing the context out. `store` is the
 * process-wide store by default, so two copies of this package reach the same cell;
 * a host that needs rows to agree across processes passes a `MirroredStore` backed
 * by its own transport, and the extension's code does not change.
 *
 * `contract` is what the host offers, so an extension can compare its own manifest
 * declaration with the host's without being told what the answer is.
 */
export interface ExtensionContext {
  readonly host: ExtensionIdentity;
  readonly providers: ProviderRegistry;
  readonly extensions: ExtensionRegistry;
  readonly store: IExtensionStore;
  readonly contract?: HostContractOffer;
}

export interface ExtensionContextOptions {
  /** The host process's identity, reported in diagnostics. */
  readonly host: ExtensionIdentity;
  /** The host's provider registry. A new one is constructed when omitted. */
  readonly providers?: ProviderRegistry;
  /** The host's extension registry. A new one is constructed when omitted. */
  readonly extensions?: ExtensionRegistry;
  /** The store to share. The process store is used when omitted. */
  readonly store?: IExtensionStore;
  /**
   * The contract this host offers. Omitted means the host states no contract, and
   * `loadExtension` checks none — a host that has not said what it implements has
   * nothing to refuse a declaration against.
   */
  readonly contract?: HostContractOffer;
}

/**
 * Build the context a host hands to every extension it loads.
 *
 * Omitting a registry is supported so a single-node test can stand a host up in
 * three lines, but a production host passes the instances it already owns: the
 * point of the context is that there is exactly one of each.
 */
export function createExtensionContext(options: ExtensionContextOptions): ExtensionContext {
  return {
    host: { name: options.host.name, version: options.host.version },
    providers: options.providers ?? new Registry(),
    extensions: options.extensions ?? new ExtensionRegistry(),
    store: options.store ?? sharedStore(storeKeyFor(options.host)),
    ...(options.contract === undefined ? {} : { contract: options.contract }),
  };
}

/**
 * The key the process store is held under, derived from the host's identity.
 *
 * The default store used to be one symbol for the whole process, so two hosts in it — a
 * gateway serving two tenants, a test running two hosts in one worker — read each
 * other's rows: `tenant-a` writes `row:1`, `tenant-b` reads it. `sharedStore(key)` could
 * already isolate them, but a boundary that depends on remembering an argument is not a
 * boundary, and the context is already given the identity it needs.
 *
 * `Symbol.for` keeps the cross-copy property that is the point of the store: two copies
 * of this package compute the same symbol for the same host and reach the same cell.
 *
 * The version is deliberately not part of the key: a hot upgrade replaces the code but
 * not the process, and a store that changed cell halfway through an upgrade would be a
 * store that lost its rows to a deploy. A host that wants separate cells per version
 * passes its own store.
 */

/**
 * The cell prefix every host's store key starts with.
 *
 * A constant rather than the description of another symbol: the key is read by another
 * copy of this package, so its spelling is an interface, and an interface written as a
 * fallback for a value that cannot be missing is an interface nobody has to notice.
 */
const STORE_KEY_PREFIX = 'db-node/shared-store';

export function storeKeyFor(host: ExtensionIdentity): symbol {
  return Symbol.for(`${STORE_KEY_PREFIX}/${host.name}`);
}

// ══════════════════════════════════════════════════════════════════════
//  Loading
// ══════════════════════════════════════════════════════════════════════

export type ExtensionLoadErrorCode =
  | 'E_EXTENSION_IMPORTS_CORE'
  | 'E_EXTENSION_UNREADABLE'
  | 'E_EXTENSION_GRAPH_TOO_LARGE'
  | 'E_EXTENSION_CONTRACT_MISMATCH'
  | 'E_EXTENSION_NO_ACTIVATE'
  | 'E_EXTENSION_ACTIVATE_FAILED';

/** A load that was refused, with the code an operator greps for. */
export class ExtensionLoadError extends Error {
  constructor(
    readonly code: ExtensionLoadErrorCode,
    readonly extension: string,
    detail: string,
    options?: { cause?: unknown; reach?: CoreImport },
  ) {
    super(`${code}: ${detail}`, options);
    this.name = 'ExtensionLoadError';
    // Structural rather than parsed out of the sentence: a caller that has to decide what
    // to do about a refusal should not be reading prose, and the suite that asserts which
    // guard fired should not be asserting on wording.
    if (options?.reach !== undefined) this.reach = options.reach;
  }

  /** The reach this load was refused for, when the refusal was one. */
  readonly reach?: CoreImport;
}

/** The two side effects loading needs, as ports. */
export interface IExtensionIo {
  /** Read a module's source text, or `null` when it cannot be read. */
  readSource(entry: string): Promise<string | null>;
  /** Evaluate a module and return its namespace. */
  importModule(entry: string): Promise<unknown>;
}

const nodeIo: IExtensionIo = {
  readSource: async (entry) => {
    try {
      return await readFile(entry, 'utf8');
    } catch {
      return null;
    }
  },
  importModule: async (entry) => import(pathToFileURL(entry).href),
};

const isCoreSpecifier = (specifier: string): boolean =>
  specifier === CORE_PACKAGE || specifier.startsWith(`${CORE_PACKAGE}/`);

/**
 * What a module's text says about the modules it names.
 *
 * Two answers from one pass, because the guard needs both and the second one is the
 * reason the guard was wrong: `specifiers` is what the graph walk follows, and
 * `coreMentions` is every literal that names the core package wherever it appears.
 */
export interface ModuleScan {
  /**
   * Literals in import position — after `from`, after `import`, or as the first
   * argument of a call. The graph walk follows these, because a `./bridge.js` in a log
   * line is a path, not a dependency.
   */
  readonly specifiers: readonly string[];
  /**
   * Every literal whose whole value is the core package or a subpath of it.
   *
   * Wider than `specifiers` on purpose, and **an observation rather than a verdict**:
   * these are the literals a reader would point at, and the guard no longer refuses them.
   * Refusing the name refused a compatibility report, a version string and an error
   * message along with the reach — and could still be stepped around, because a name
   * assembled from four literals is not any of these. What a module *reached* is decided
   * when something resolves it (`guardReach`); what this answers is what a scanner can
   * honestly see, which is why it stays.
   */
  readonly coreMentions: readonly string[];
}

/**
 * Read a module's text for the two things the import guard asks about.
 *
 * Deliberately not a parser. The scanner walks the text, skips comments, and reads
 * every string literal; whether a literal sits in import position decides only whether
 * the graph walk follows it.
 *
 * A template literal is a string literal when it has no `${`. The first version of this
 * scanner skipped every backtick, which is right for interpolation and wrong for the
 * static case: ``import(`@acme/core`)`` names a module as plainly as quotes do, and it
 * loaded — one character of syntax was the whole guard. A literal that *does*
 * interpolate is still out of scope, because a specifier computed at runtime is out of
 * scope for every scanner, and pretending otherwise would be a claim this cannot keep.
 *
 * A string that merely looks like an import, in a comment or a variable, is not a
 * specifier — which is the difference between a guard and a grep. A string that *is* the
 * core package's name is a finding in either place, because the module holding it can
 * hand it to anything.
 */
/**
 * The identifier that starts at `index`, or `null` when no identifier does.
 *
 * Anchored on purpose: the call site has already established that the character is an
 * identifier start, and the anchor is what makes that precondition load-bearing — a
 * caller that hands it whitespace gets `null` rather than the next identifier along.
 */
export function identifierAt(source: string, index: number): string | null {
  const match = /^[A-Za-z0-9_$]+/.exec(source.slice(index));
  return match === null ? null : match[0];
}

export function scanModule(source: string): ModuleScan {
  const specifiers: string[] = [];
  const coreMentions: string[] = [];
  // Nothing has been read yet, and `undefined` says exactly that. It used to be `''`,
  // which is a token the scanner can never emit — a sentinel written as a value that
  // could have been a token is a comparison that cannot be told from a typo.
  let prev: string | undefined;
  let prevPrev: string | undefined;
  let index = 0;

  const push = (token: string): void => {
    prevPrev = prev;
    prev = token;
  };

  while (index < source.length) {
    const char = source[index]!;

    if (char === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index);
      index = newline === -1 ? source.length : newline;
      continue;
    }

    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }

    if (char === '"' || char === "'" || char === '`') {
      let cursor = index + 1;
      let value = '';
      let interpolated = false;
      while (cursor < source.length) {
        const current = source[cursor]!;
        if (current === '\\') {
          value += source[cursor + 1] ?? '';
          cursor += 2;
          continue;
        }
        if (current === char) break;
        // A template literal with an expression in it is not a static specifier, and
        // the scanner cannot resolve one: it is skipped, and the skip is recorded.
        if (char === '`' && current === '$' && source[cursor + 1] === '{') interpolated = true;
        value += current;
        cursor += 1;
      }
      // Written as the one condition that can be false: `interpolated` is only ever set
      // for a template literal, so `char !== '`'` could not fail where `!interpolated`
      // held, and saying both made a conjunct that could not decide anything.
      if (!interpolated) {
        const afterFrom = prev === 'from' || prev === 'import';
        const afterCall = prev === '(' && (prevPrev === 'require' || prevPrev === 'import');
        if (afterFrom || afterCall) specifiers.push(value);
        // Position is not consulted here: a literal that *is* the core package's name is
        // a reach from wherever it stands, because the module holding it can hand it to
        // anything — including a `require` this scanner has no name for.
        if (isCoreSpecifier(value)) coreMentions.push(value);
      }
      // A string is a value, not a keyword: nothing read before it may continue into what
      // follows. Clearing the history says that once; pushing a marker token said it with
      // a string that read like a token the scanner could have found.
      prev = undefined;
      prevPrev = undefined;
      index = cursor + 1;
      continue;
    }

    if (/[A-Za-z_$]/.test(char)) {
      const token = identifierAt(source, index) as string;
      push(token);
      index += token.length;
      continue;
    }

    if (!/\s/.test(char)) push(char);
    index += 1;
  }

  return { specifiers, coreMentions };
}

/**
 * How far the guard follows an extension's own modules.
 *
 * The numbers are a bound on work, not a statement about extensions: 256 files and 16
 * levels of relative imports is far past what a plugin needs, and a graph larger than
 * that is refused rather than scanned partially — a guard that gives up quietly is a
 * guard that reports green about the half it read.
 */
const MAX_GRAPH_FILES = 256;
const MAX_GRAPH_DEPTH = 16;

/**
 * The suffixes a relative specifier is tried with.
 *
 * The empty string comes first: a specifier that already names a file is used as it is,
 * and one that does not is tried the way Node's ESM resolver would. Only a specifier the
 * extension itself wrote is followed — a bare package name is that package's business,
 * and its own imports are not this guard's to police.
 */
const RELATIVE_SUFFIXES = ['', '.js', '.mjs', '.cjs', '/index.js', '/index.mjs', '/index.cjs'];

/** The module that reached the core package, and the specifier it used. */
export interface CoreImport {
  readonly file: string;
  readonly specifier: string;
  /**
   * Which of the two guards caught it.
   *
   * `specifier` is a literal in import position, refused before evaluation because Node
   * would resolve it in a loader the runtime guard cannot see. `reach` is a resolution the
   * runtime caught — a `require`, a renamed binding, `createRequire`, `require.resolve`,
   * or a name the program assembled — refused at the moment the module would have loaded.
   * Two sentences because they are two different conversations with the extension author.
   */
  readonly via: 'specifier' | 'reach';
  /**
   * The file the request resolved to.
   *
   * The request is what the author deletes; this is what an operator needs when the same name
   * resolves to a *second installation* of the package, which is a path no reader could have
   * guessed. The static half resolves nothing, so it records the request here — the sentence
   * prints one path either way, and a field that meant "resolved" in one branch and "absent"
   * in the other would be two shapes for one answer.
   */
  readonly target: string;
}

/**
 * Walk the extension's own module graph and return the first import of the core package.
 *
 * The guard used to read one file, and one file is not the shape of an extension: an
 * entry that requires `./bridge.js` and lets *that* module reach the core package loaded
 * successfully and built its own registry, which is precisely what
 * `E_EXTENSION_IMPORTS_CORE` exists to prevent. Following the relative imports is what
 * makes the refusal about the program rather than about its first line.
 *
 * This is the **static half** of the guard, and IT-274 narrowed it to what it can
 * honestly see. Its first version decided by the two tokens before the literal
 * (`require(`, `import(`) and missed a renamed callee; its second refused any literal
 * equal to the package's name and therefore refused data, while still missing a name
 * assembled from parts. What a module *reached* is not a fact about its text, so this walk
 * now answers one question — is there a literal in import position — and `guardReach`
 * answers the other at resolution, where the specifier is a value. `via` says which of the
 * two fired, because the two have different repairs: remove the import, or stop resolving
 * the package.
 *
 * Three boundaries are deliberate. A **bare specifier** is not followed: a dependency
 * that imports the core package is that dependency's business, and it cannot hand the
 * extension a registry the extension does not import. A path **outside the extension's
 * own package** — a nested install, or a `../` that leaves the package — is not followed,
 * for the same reason one level down. And a module that **cannot be read** is skipped
 * rather than refused: an extension whose own files are missing fails at evaluation with
 * a message from Node that is better than anything invented here.
 *
 * That second boundary is stated as "outside the package" rather than as "inside
 * `node_modules`" because an installed extension *is* inside `node_modules`: the first
 * version of this walk skipped every path containing that segment, so it read the entry
 * and nothing else for every real install, and passed only for fixtures that lived in a
 * temporary directory. The e2e suite — real `npm pack`, real install, real process —
 * measured it as `MODULE_NOT_FOUND` where a refusal was promised.
 *
 * Exceeding the bound is a refusal, not a truncation: `E_EXTENSION_GRAPH_TOO_LARGE` names
 * the file it stopped at, because "we checked what we had time for" is not a guarantee.
 */
export async function findCoreImport(
  entry: string,
  readSource: (file: string) => Promise<string | null>,
): Promise<CoreImport | null> {
  const visited = new Set<string>();
  const queue: { readonly file: string; readonly depth: number }[] = [{ file: entry, depth: 0 }];
  const root = await extensionRoot(entry, readSource);

  while (queue.length > 0) {
    const { file, depth } = queue.shift()!;
    if (visited.has(file)) continue;
    if (visited.size >= MAX_GRAPH_FILES) {
      throw new ExtensionLoadError(
        'E_EXTENSION_GRAPH_TOO_LARGE',
        entry,
        `${entry} reaches more than ${MAX_GRAPH_FILES} modules through its own relative imports ` +
          `(stopped at ${file}), so the import guard cannot vouch for all of it`,
      );
    }
    visited.add(file);

    const source = await readSource(file);
    if (source === null) continue;

    const scan = scanModule(source);
    // Only a literal in import position is refused here. A bare string that happens to be
    // the package's name is a value — a compatibility report, an error message — and the
    // runtime guard is what decides whether anything was reached. This is the half issue
    // #4 measured in the other direction: the mention rule refused data and could still be
    // stepped around by four literals and a `join`.
    const specifier = scan.specifiers.find((candidate) => isCoreSpecifier(candidate));
    if (specifier !== undefined) return { file, specifier, via: 'specifier', target: specifier };

    for (const specifier of scan.specifiers) {
      if (!specifier.startsWith('.')) continue;
      if (depth >= MAX_GRAPH_DEPTH) {
        throw new ExtensionLoadError(
          'E_EXTENSION_GRAPH_TOO_LARGE',
          entry,
          `${entry} nests relative imports more than ${MAX_GRAPH_DEPTH} levels deep (at ${file}), ` +
            'so the import guard cannot vouch for the bottom of the graph',
        );
      }
      const next = await resolveRelative(specifier, file, root, readSource);
      if (next !== null) queue.push({ file: next, depth: depth + 1 });
    }
  }

  return null;
}

/** Depth cap for the package-root walk; an entry deeper than this has no package root. */
const MAX_ROOT_DEPTH = 8;

/**
 * The extension's own package directory — the nearest ancestor with a manifest.
 *
 * This is the boundary the walk is bounded by. The entry is usually `<root>/index.js`,
 * but a built package's entry is `<root>/dist/index.js` and may legitimately reach
 * `../lib/…`, so the root cannot be `dirname(entry)`. It is also not "the directory
 * outside `node_modules`": that is where an installed extension lives, and treating it
 * as out of bounds is what made the guard read one file in every real install.
 *
 * Exported because the load path asks the same question for a different reason: the
 * contract an extension implements is declared in the manifest at this root, and a
 * second implementation of "where does this package end" would be a second answer.
 */
export async function extensionRoot(
  entry: string,
  readSource: (file: string) => Promise<string | null>,
): Promise<string> {
  let current = dirname(entry);
  for (let depth = 0; depth < MAX_ROOT_DEPTH; depth += 1) {
    if ((await readSource(join(current, 'package.json'))) !== null) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirname(entry);
}

/** The file a relative specifier names, or `null` when it names nothing readable here. */
async function resolveRelative(
  specifier: string,
  fromFile: string,
  root: string,
  readSource: (file: string) => Promise<string | null>,
): Promise<string | null> {
  const base = resolve(dirname(fromFile), specifier);
  const inside = relative(root, base);
  // Two ways out of the package, and both are somebody else's module graph: a path that
  // climbs above the root, and a nested install under it.
  if (inside === '' || inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) return null;
  if (inside.split(sep).includes('node_modules')) return null;
  for (const suffix of RELATIVE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if ((await readSource(candidate)) !== null) return candidate;
  }
  return null;
}

export interface LoadedExtension {
  /** The module namespace, so a host can read other exports it documents. */
  readonly module: unknown;
  /** What `activate(context)` returned. */
  readonly activation: unknown;
  /**
   * Release the resources this activation opened by calling the extension's optional
   * `deactivate(context, activation)` export.
   *
   * Idempotent: a second call is a no-op, so a host may wire it into both an upgrade
   * orchestrator and its own shutdown path without calling `deactivate` twice. The
   * module namespace itself stays in Node's ESM cache for the lifetime of the process —
   * JavaScript has no module unload — which is why release means "close what was
   * opened", not "remove the code".
   */
  dispose(): Promise<void>;
}

/** What a manifest says about the contract it implements, or why it cannot be read. */
type DeclaredContract = { readonly offer: ContractOffer } | { readonly invalid: string };

const COMPATIBILITY_LEVELS: readonly string[] = ['exact', 'backward', 'forward', 'none'];

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * Read `stack.contract` out of an extension's manifest.
 *
 * The neutral `stack` block is the contract of record; `novadb` is its legacy alias and
 * is read only as a fallback while the deprecation window is open (`stack ?? novadb`).
 * Three answers, and the difference between the last two is the point: `null` is a
 * manifest that declares nothing, and `{ invalid }` is one that declares something the
 * host cannot parse. Both end in a refusal by default, but they are different sentences
 * to an operator — one is a package that predates the field, the other is a package
 * whose field is wrong, and only the second is a bug in the extension.
 */
function declaredContract(manifest: unknown): DeclaredContract | null {
  if (typeof manifest !== 'object' || manifest === null) return { invalid: 'is not a JSON object' };
  const declarations = manifest as { stack?: unknown; novadb?: unknown };
  const block = declarations.stack ?? declarations.novadb;
  if (typeof block !== 'object' || block === null) return null;
  const contract = (block as { contract?: unknown }).contract;
  if (contract === undefined) return null;
  if (typeof contract !== 'object' || contract === null) {
    return { invalid: 'declares a stack.contract that is not an object' };
  }

  const fields = contract as Record<string, unknown>;
  const contractId = fields['contractId'];
  const version = fields['contractVersion'];
  const level = fields['compatibilityLevel'];
  if (!isNonEmptyString(contractId)) {
    return { invalid: 'declares a stack.contract whose contractId is not a non-empty string' };
  }
  if (!isNonEmptyString(version)) {
    return { invalid: `declares a stack.contract whose contractVersion is not a non-empty string` };
  }
  if (!isNonEmptyString(level) || !COMPATIBILITY_LEVELS.includes(level)) {
    return {
      invalid: `declares a stack.contract whose compatibilityLevel is not one of ${COMPATIBILITY_LEVELS.join(', ')}`,
    };
  }

  return {
    offer: {
      contractId: contractId as ContractId,
      contractVersion: version,
      compatibilityLevel: level as CompatibilityLevel,
    },
  };
}

/** `name@version` when the manifest says both, otherwise the entry it was read from. */
function identify(manifest: unknown, entry: string): string {
  const named = manifest as { name?: unknown; version?: unknown };
  return isNonEmptyString(named.name) && isNonEmptyString(named.version) ? `${named.name}@${named.version}` : entry;
}

/**
 * Refuse an extension whose manifest declares a contract this host does not serve.
 *
 * This is the other half of `IT-246`: the runtime already reads the manifests at the
 * resolved copies to diagnose a split install, and the same bytes say which contract
 * the package implements. Reading them here means the answer arrives **before** the
 * module is evaluated, so an extension built against a different contract never reaches
 * its first side effect, never registers a provider, and never has to be un-registered.
 *
 * A host that states no contract checks nothing: it has not said what it implements, so
 * there is nothing for a declaration to disagree with. That is not a loophole, it is the
 * only honest reading — and it keeps every existing host working while the declaration
 * is rolled out.
 */
async function assertContractAccepted(
  entry: string,
  context: ExtensionContext,
  readSource: (file: string) => Promise<string | null>,
): Promise<void> {
  const offer = context.contract;
  if (offer === undefined) return;

  const root = await extensionRoot(entry, readSource);
  const manifestPath = join(root, 'package.json');
  const text = await readSource(manifestPath);
  const offered = `${offer.contractId}@${offer.contractVersion} (${offer.compatibilityLevel})`;

  if (text === null) {
    throw new ExtensionLoadError(
      'E_EXTENSION_CONTRACT_MISMATCH',
      entry,
      `no readable manifest at ${manifestPath}, so the contract ${entry} implements cannot be read; ` +
        `the host offers ${offered} and refuses an extension it cannot check`,
    );
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (cause) {
    throw new ExtensionLoadError(
      'E_EXTENSION_CONTRACT_MISMATCH',
      entry,
      // `JSON.parse` throws a `SyntaxError` and nothing else, so there is no second
      // shape of cause to report — a branch for one would be a line no test can reach.
      `${manifestPath} is not valid JSON (${(cause as Error).message}), so the ` +
        `contract ${entry} implements cannot be read; the host offers ${offered}`,
      { cause },
    );
  }

  const declared = declaredContract(manifest);
  if (declared === null) {
    if (offer.allowUndeclared === true) return;
    throw new ExtensionLoadError(
      'E_EXTENSION_CONTRACT_MISMATCH',
      entry,
      `${identify(manifest, entry)} ${compatibilityOf(offer, null).detail}`,
    );
  }
  if ('invalid' in declared) {
    throw new ExtensionLoadError('E_EXTENSION_CONTRACT_MISMATCH', entry, `${manifestPath} ${declared.invalid}`);
  }

  const verdict = compatibilityOf(offer, declared.offer);
  if (!verdict.compatible) {
    throw new ExtensionLoadError(
      'E_EXTENSION_CONTRACT_MISMATCH',
      entry,
      `${identify(manifest, entry)} ${verdict.detail}`,
    );
  }
}

/**
 * The clause that says how a module reached the core package.
 *
 * Two sentences rather than one, because the two cases have different repairs: an import
 * is removed, and a bare string is usually a value the extension should have taken from
 * the context it was handed. A single sentence covering both would have to say "names",
 * which is true of the mention and vague about the import — and the import is the case an
 * author can fix without being told twice.
 */
function describeReach(reach: CoreImport): string {
  if (reach.via === 'specifier') return `imports '${reach.specifier}'`;
  // The two spellings of one reach: when the request was the path there is nothing more to
  // say, and when it was a name the file it resolved to is the only way to tell which copy
  // was reached.
  const reachedFile = reach.target === reach.specifier ? '' : ` (the file it reached: ${reach.target})`;
  return (
    `resolved '${reach.specifier}' at run time${reachedFile}, which is how a renamed \`require\`, an aliased ` +
    'binding, `createRequire`, `require.resolve`, a name assembled from parts, a path and a second installation ' +
    'all reach it'
  );
}

/**
 * Refuse the extension, or evaluate it and hand back its module namespace.
 *
 * The order matters and is asserted: the source is read and the specifiers are
 * scanned *before* `importModule`, so a refused extension is never evaluated and
 * never reaches its first side effect. The contract check sits between the two, for
 * the same reason and with the same claim: a mismatched declaration is a refusal, not
 * a warning that arrives after the extension has registered half of what it owns.
 *
 * What this deliberately stops short of is calling `activate`: a host that drives the
 * lifecycle contract runs `beforeLoad`/`load`/`afterLoad` first, then decides when to
 * start. `loadExtension` is the shorthand that imports and activates in one call.
 */
export async function importExtension(
  entry: string,
  context: ExtensionContext,
  io: Partial<IExtensionIo> = {},
): Promise<Record<string, unknown>> {
  const readSource = io.readSource ?? nodeIo.readSource;
  const importModule = io.importModule ?? nodeIo.importModule;

  const source = await readSource(entry);
  if (source === null) {
    throw new ExtensionLoadError(
      'E_EXTENSION_UNREADABLE',
      entry,
      `${entry} could not be read, so it could not be checked for imports of ${CORE_PACKAGE}`,
    );
  }

  // The entry is read once: it was read above to answer "is this file there at all", and
  // the graph walk starts from the same bytes.
  const sources = new Map<string, string | null>([[entry, source]]);
  const readOnce = async (file: string): Promise<string | null> => {
    const known = sources.get(file);
    if (known !== undefined) return known;
    const text = await readSource(file);
    sources.set(file, text);
    return text;
  };
  const reach = await findCoreImport(entry, readOnce);
  if (reach !== null) throw refusal(entry, reach);

  // After the import guard, because "this extension builds its own registry" is the
  // more specific defect and naming it is more useful than naming a version mismatch
  // the same package may also have. Before evaluation, because that is the whole point.
  await assertContractAccepted(entry, context, readOnce);

  // From here on — and for the rest of the process, which is the part IT-279 changed —
  // every CommonJS resolution of the core package made *from this extension's root* is
  // refused, whatever the module calls it. The static rule above sees import statements and
  // nothing else, which is exactly the half Node resolves in a loader this cannot reach; the
  // other half is a `require` whose argument is a value, and a value is only decidable at the
  // moment it is resolved.
  //
  // Nothing is released on the way out, because the guard is not a property of this call: an
  // extension that returns `{ reach: () => load('@agentix-e/db-node/core') }` reaches after
  // `activate` has returned, and a resolver restored at the end of the load would admit it.
  // What keeps that from refusing the host is the caller check — the host's own modules are
  // inside the package and the deployment's application is outside every extension root.
  guardReach(entry);

  const module = await evaluate(entry, importModule);
  // A null module has no `activate` export either: one guard rejects both
  // shapes, and after it `module` is narrowed to the module object.
  if (module === null || typeof module['activate'] !== 'function') {
    throw new ExtensionLoadError(
      'E_EXTENSION_NO_ACTIVATE',
      entry,
      `${entry} exports no activate(context) function, so the host has nothing to hand its context to`,
    );
  }
  return module;
}

/**
 * Refuse the extension, or activate it with the host's context.
 *
 * Importing and activating are two halves so that a host driving the lifecycle
 * contract can run `beforeLoad`/`load`/`afterLoad` before anything is activated;
 * this function is the shorthand that does both back to back.
 */
export async function loadExtension(
  entry: string,
  context: ExtensionContext,
  io: Partial<IExtensionIo> = {},
): Promise<LoadedExtension> {
  const module = await importExtension(entry, context, io);
  const activate = module['activate'];

  try {
    const activation = await (activate as (given: ExtensionContext) => unknown)(context);
    const deactivate = module['deactivate'];
    let disposed = false;
    const dispose = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      if (typeof deactivate === 'function') {
        await (deactivate as (given: ExtensionContext, activated: unknown) => unknown)(context, activation);
      }
    };
    return { module, activation, dispose };
  } catch (cause) {
    // A reach inside `activate` is still a reach: the extension is doing its own requiring
    // late, which is the shape a load-time check would miss.
    if (cause instanceof CoreReachError) throw refusal(entry, reached(cause));
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ExtensionLoadError('E_EXTENSION_ACTIVATE_FAILED', entry, `${entry} failed to activate: ${reason}`, {
      cause,
    });
  }
}

/** Evaluate a module, turning a reach the runtime caught into the load error for it. */
async function evaluate(
  entry: string,
  importModule: (file: string) => Promise<unknown>,
): Promise<Record<string, unknown> | null> {
  try {
    return (await importModule(entry)) as Record<string, unknown> | null;
  } catch (cause) {
    if (cause instanceof CoreReachError) throw refusal(entry, reached(cause));
    throw cause;
  }
}

/** The reach a runtime refusal describes, in the shape the loader reports. */
function reached(cause: CoreReachError): CoreImport {
  return { file: cause.from, specifier: cause.specifier, via: 'reach', target: cause.target };
}

/** The refusal both guards produce, worded once. */
function refusal(entry: string, reach: CoreImport): ExtensionLoadError {
  return new ExtensionLoadError(
    'E_EXTENSION_IMPORTS_CORE',
    entry,
    `${reach.file} ${describeReach(reach)} — an extension takes its registries ` +
      'and its shared store from the context it is given; constructing its own gives it a second registry that ' +
      "shares nothing with the host's, and nothing reports the difference",
    { reach },
  );
}
