/**
 * IT-235 — the boot path, in the order a refusal has to happen.
 *
 * Three things were true and separate: a host could build a context, it could load
 * extensions, and it could diagnose a split install. Nothing put them in one place,
 * so the diagnosis was available and unrun, and the order it must run in was a
 * sentence in a document rather than a line of code.
 *
 * The order is the whole content of this module:
 *
 *   1. resolve the shared packages **from the host and from each extension**, because
 *      that is where a nested copy lives;
 *   2. refuse to start if one that declares state is installed twice — before any
 *      extension is evaluated, because an extension's `activate` is where a second
 *      pool gets opened;
 *   3. build the one context, and load the extensions in the order they were given.
 *
 * Everything here is a port: the probe, the module I/O, the store. Nothing names an
 * engine, a registry implementation, or a transport.
 *
 * @module @agentix-e/db-node/extension/host
 */

import { dirname } from 'node:path';

import type { CopyDiagnosis, SharedDeclaration } from '../health/diagnose-copies.js';
import type { CopySubject, ICopyProbe } from '../health/copy-evidence.js';
import { assertInstalledCopies } from '../health/copy-evidence.js';
import type { ProviderRegistry } from '../core/provider.js';
import type { ExtensionContext, ExtensionIdentity, IExtensionIo } from './ExtensionContext.js';
import { createExtensionContext, loadExtension } from './ExtensionContext.js';
import type { ExtensionRegistry } from './ExtensionRegistry.js';
import type { IExtensionStore } from './shared-store.js';

/** One extension the host will load, in the order it should activate. */
export interface ExtensionToLoad {
  readonly name: string;
  readonly entry: string;
}

export interface ExtensionHostOptions {
  /** The host process's identity. */
  readonly host: ExtensionIdentity;
  /** Extensions to load, in activation order. */
  readonly extensions: readonly ExtensionToLoad[];
  /**
   * The shared packages to resolve. Empty or omitted means no diagnosis runs, and
   * `copies` on the result is `null` — which is different from a clean diagnosis.
   */
  readonly sharedPackages?: readonly string[];
  /** What those packages declare about themselves. */
  readonly declarations?: Readonly<Record<string, SharedDeclaration>>;
  /** Where to resolve from. Defaults to the host's cwd plus each extension's directory. */
  readonly subjects?: readonly CopySubject[];
  /** Treat any split as fatal, not only a split of a package that declares state. */
  readonly failOnAnySplit?: boolean;
  /** The resolver. Node's own when omitted. */
  readonly probe?: ICopyProbe;
  /** The module I/O the loader uses. Real filesystem and import when omitted. */
  readonly io?: Partial<IExtensionIo>;
  /** The host's provider registry, or a new one. */
  readonly providers?: ProviderRegistry;
  /** The host's extension registry, or a new one. */
  readonly registry?: ExtensionRegistry;
  /** The store to hand out, or the process store. */
  readonly store?: IExtensionStore;
}

/** A loaded extension, named as the host named it rather than by its path. */
export interface StartedExtension {
  readonly name: string;
  readonly entry: string;
  readonly module: unknown;
  readonly activation: unknown;
}

export interface ExtensionHost {
  /** The single context every extension was handed. */
  readonly context: ExtensionContext;
  readonly started: readonly StartedExtension[];
  /** The boot diagnosis, or `null` when no shared packages were declared. */
  readonly copies: CopyDiagnosis | null;
}

/**
 * Diagnose the layout, then load.
 *
 * A failing extension aborts the boot rather than being reported and skipped: an
 * extension is loaded because the host needs what it registers, and a host that
 * serves with half of them is the failure mode the `shadowed` field was added to
 * expose. The error names the extension and keeps the cause, so the operator gets
 * the same text they would get from `loadExtension` alone.
 */
export async function startExtensionHost(options: ExtensionHostOptions): Promise<ExtensionHost> {
  const packages = options.sharedPackages ?? [];
  const copies =
    packages.length === 0
      ? null
      : await assertInstalledCopies({
          packages,
          subjects: options.subjects ?? subjectsOf(options),
          declarations: options.declarations ?? {},
          failOnAnySplit: options.failOnAnySplit === true,
          ...(options.probe === undefined ? {} : { probe: options.probe }),
        });

  const context = createExtensionContext({
    host: options.host,
    ...(options.providers === undefined ? {} : { providers: options.providers }),
    ...(options.registry === undefined ? {} : { extensions: options.registry }),
    ...(options.store === undefined ? {} : { store: options.store }),
  });

  const started: StartedExtension[] = [];
  for (const extension of options.extensions) {
    const loaded = await loadExtension(extension.entry, context, options.io ?? {});
    started.push({
      name: extension.name,
      entry: extension.entry,
      module: loaded.module,
      activation: loaded.activation,
    });
  }

  return { context, started, copies };
}

/**
 * The default subjects: the host's working directory, then one per extension.
 *
 * `process.cwd()` is the host's install root — the place `npm ls` would be run — and
 * an extension's own directory is where a nested copy of a shared package lives. Both
 * are needed: the host sees the hoisted copy, the extension sees the one the
 * installer nested for it, and the split is the difference between them.
 */
function subjectsOf(options: ExtensionHostOptions): CopySubject[] {
  return [
    { declaredBy: options.host.name, dir: process.cwd() },
    ...options.extensions.map((extension) => ({ declaredBy: extension.name, dir: dirname(extension.entry) })),
  ];
}
