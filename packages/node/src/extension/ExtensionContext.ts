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
 * The rule is enforced where it is cheapest — before the module is evaluated. The
 * import is one line in one file and it is statically visible, so `loadExtension`
 * reads the source, scans the specifiers, and refuses the extension that names the
 * core package. A comment that mentions the package is not an import, and a
 * package whose name merely starts the same way is a different package; both are
 * asked about below.
 *
 * Nothing here knows what an engine is. The context carries objects and a string
 * key/value store; the loader takes its file access and its module import as ports,
 * so a test can drive it without a filesystem and a host can drive it with one.
 *
 * @module @agentix-e/db-node/extension/ExtensionContext
 */

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import type { ExtensionHostIdentity } from '@agentix-e/db-extension';

import type { ProviderRegistry } from '../core/provider.js';
import { ProviderRegistry as Registry } from '../core/provider.js';
import { ExtensionRegistry } from './ExtensionRegistry.js';
import type { IExtensionStore } from './shared-store.js';
import { sharedStore } from './shared-store.js';

/** The package an extension may not import to construct its own registries. */
export const CORE_PACKAGE = '@agentix-e/db-node';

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
 */
export interface ExtensionContext {
  readonly host: ExtensionIdentity;
  readonly providers: ProviderRegistry;
  readonly extensions: ExtensionRegistry;
  readonly store: IExtensionStore;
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
    store: options.store ?? sharedStore(),
  };
}

// ══════════════════════════════════════════════════════════════════════
//  Loading
// ══════════════════════════════════════════════════════════════════════

export type ExtensionLoadErrorCode =
  'E_EXTENSION_IMPORTS_CORE' | 'E_EXTENSION_UNREADABLE' | 'E_EXTENSION_NO_ACTIVATE' | 'E_EXTENSION_ACTIVATE_FAILED';

/** A load that was refused, with the code an operator greps for. */
export class ExtensionLoadError extends Error {
  constructor(
    readonly code: ExtensionLoadErrorCode,
    readonly extension: string,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${detail}`, options);
    this.name = 'ExtensionLoadError';
  }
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
 * The module specifiers a source text names.
 *
 * Deliberately not a parser: an import statement is one line and its specifier is a
 * string literal in a handful of fixed positions, so the scanner walks the text,
 * skips comments and template literals, and reads a string only when the token
 * before it is `from`, `import`, or the `(` of `require(`/`import(`.
 *
 * Two consequences are worth stating. A specifier inside a template literal
 * interpolation is not seen; that shape cannot be a static import, and a dynamic
 * one built at runtime is out of scope for every scanner. And a string that merely
 * looks like an import, in a comment or a variable, is not a specifier — which is
 * the difference between a guard and a grep.
 */
export function scanModuleSpecifiers(source: string): string[] {
  const found: string[] = [];
  let prev = '';
  let prevPrev = '';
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
      while (cursor < source.length) {
        const current = source[cursor]!;
        if (current === '\\') {
          value += source[cursor + 1] ?? '';
          cursor += 2;
          continue;
        }
        if (current === char) break;
        value += current;
        cursor += 1;
      }
      if (char !== '`') {
        const afterFrom = prev === 'from' || prev === 'import';
        const afterCall = prev === '(' && (prevPrev === 'require' || prevPrev === 'import');
        if (afterFrom || afterCall) found.push(value);
      }
      // A string is a value, not a keyword: `from` must not continue into it.
      push('#string');
      index = cursor + 1;
      continue;
    }

    if (/[A-Za-z_$]/.test(char)) {
      let cursor = index;
      while (cursor < source.length && /[A-Za-z0-9_$]/.test(source[cursor]!)) cursor += 1;
      push(source.slice(index, cursor));
      index = cursor;
      continue;
    }

    if (!/\s/.test(char)) push(char);
    index += 1;
  }

  return found;
}

export interface LoadedExtension {
  /** The module namespace, so a host can read other exports it documents. */
  readonly module: unknown;
  /** What `activate(context)` returned. */
  readonly activation: unknown;
}

/**
 * Refuse the extension, or activate it with the host's context.
 *
 * The order matters and is asserted: the source is read and the specifiers are
 * scanned *before* `importModule`, so a refused extension is never evaluated and
 * never reaches its first side effect.
 */
export async function loadExtension(
  entry: string,
  context: ExtensionContext,
  io: Partial<IExtensionIo> = {},
): Promise<LoadedExtension> {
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

  for (const specifier of scanModuleSpecifiers(source)) {
    if (!isCoreSpecifier(specifier)) continue;
    throw new ExtensionLoadError(
      'E_EXTENSION_IMPORTS_CORE',
      entry,
      `${entry} imports '${specifier}' — an extension takes its registries and its shared store from the ` +
        'context it is given; constructing its own gives it a second registry that shares nothing with the ' +
        "host's, and nothing reports the difference",
    );
  }

  const module = (await importModule(entry)) as Record<string, unknown> | null;
  const activate = module?.['activate'];
  if (typeof activate !== 'function') {
    throw new ExtensionLoadError(
      'E_EXTENSION_NO_ACTIVATE',
      entry,
      `${entry} exports no activate(context) function, so the host has nothing to hand its context to`,
    );
  }

  try {
    const activation = await (activate as (given: ExtensionContext) => unknown)(context);
    return { module, activation };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ExtensionLoadError('E_EXTENSION_ACTIVATE_FAILED', entry, `${entry} failed to activate: ${reason}`, {
      cause,
    });
  }
}
