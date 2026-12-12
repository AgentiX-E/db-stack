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
import type { ProviderHostContract, ProviderRegistry } from '../core/provider.js';
import type { ExtensionContext, ExtensionIdentity, HostContractOffer, IExtensionIo } from './ExtensionContext.js';
import { createExtensionContext, loadExtension } from './ExtensionContext.js';
import type { ExtensionRegistry } from './ExtensionRegistry.js';
import type { IExtensionStore } from './shared-store.js';
import { CORE_PACKAGE } from './core-name.js';
import { ownPackageRoot } from './own-root.js';

/**
 * What the boot path does when a member's store cannot leave its process, or cannot
 * order a decision.
 *
 * `warn` is the default and the pre-IT-268 behaviour: the host starts, and
 * `W_SHARED_STORE_PROCESS_LOCAL` says what the deployment now has. `require-shared` is the
 * deployment's own answer — a member of a cluster that authorises a budget has no business
 * running on a store that multiplies it, so the boot is refused instead of described.
 *
 * `require-decisions` is the third answer, and it is the one issue #4 measured the need
 * for: a shared store converges rows and cannot order a decision, so three members over
 * one `MirroredStore` authorise 180 against a cap of 60 while every row agrees. The gate
 * asks for the capability rather than for the scope, because scope was never the claim
 * that had to hold.
 */
export type StorePolicy = 'warn' | 'require-shared' | 'require-decisions';

/** The codes a boot can refuse with, as distinct from the codes a load can. */
export type ExtensionHostErrorCode = 'E_SHARED_STORE_PROCESS_LOCAL' | 'E_SHARED_STORE_NOT_ORDERED';

/**
 * A boot the host's own policy refused.
 *
 * Separate from `ExtensionLoadError` because the subject is different: no extension is at
 * fault, and the file the operator has to open is the host's, not the extension's.
 */
export class ExtensionHostError extends Error {
  constructor(
    readonly code: ExtensionHostErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'ExtensionHostError';
  }
}

/**
 * What the host is a member of, if anything.
 *
 * Deliberately two strings: this module knows nothing about Raft, quorums or
 * datacenters, and a host that is a member of a cluster or a federation says so in its
 * own vocabulary. The only thing the boot path does with it is decide whether a
 * process-scoped store is a promise it can keep.
 */
export interface StoreMembership {
  readonly kind: 'cluster' | 'federation';
  readonly name: string;
}

/** One extension the host will load, in the order it should activate. */
export interface ExtensionToLoad {
  readonly name: string;
  readonly entry: string;
}

/**
 * The contract the host serves, in both of the vocabularies that ask.
 *
 * One object rather than two options because a host that stated its offer to the loader
 * and its epoch to the registry would be two statements about one thing, and the failure
 * that produces is silent: extensions judged against `db-node.host@2.0.0` while every
 * registration they make is stamped at another epoch, so a decision refuses a set that
 * the loader just admitted. `ProviderHostContract` already extends `ContractOffer` for
 * the same reason, and this adds the one field the loader reads: whether an extension
 * that declares nothing may still be loaded.
 */
export interface ExtensionHostContract extends ProviderHostContract {
  /** Load an extension whose manifest declares no contract. Off unless stated. */
  readonly allowUndeclared?: boolean;
}

export interface ExtensionHostOptions {
  /** The host process's identity. */
  readonly host: ExtensionIdentity;
  /** Extensions to load, in activation order. */
  readonly extensions: readonly ExtensionToLoad[];
  /**
   * The contract this host serves.
   *
   * Two consumers, and the order between them is the point: the registry is told
   * **before** the first extension is evaluated, so the registrations an `activate`
   * makes are stamped with the host's version and epoch, and the loader is told before
   * that, so a declaration this host does not serve is refused while it is still a
   * `package.json` rather than an `activate` that has already opened a pool.
   *
   * Omitted means the host states nothing: no declaration is checked and no epoch is
   * imposed. That is the pre-IT-249 behaviour and it is kept for the hosts that have
   * not declared one yet — the same reading `createExtensionContext` has always had.
   */
  readonly contract?: ExtensionHostContract;

  /**
   * The shared packages to resolve. **Omitted means `[CORE_PACKAGE]`**, because a host that
   * loads extensions can hold two copies of this package and the diagnosis is the only thing
   * that reports it; an explicit `[]` turns the diagnosis off, and `copies` is then `null` —
   * which is different from a clean diagnosis and is why the default is not "empty".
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
  /**
   * The cluster or federation this host belongs to, when it belongs to one.
   *
   * Presence is what makes the store's scope a question worth answering: a budget kept
   * in a process-scoped store is one budget per member, and every member's boot
   * diagnosis is green while that is true.
   */
  readonly memberOf?: StoreMembership;
  /**
   * What to do about a member whose store is process-scoped. Defaults to `warn`.
   *
   * `require-shared` turns the warning into a refusal, after the store is known and
   * before any extension is evaluated: the budget is read and registered in `activate`,
   * so a host that refuses this has to refuse before the first one runs.
   */
  readonly storePolicy?: StorePolicy;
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
  /** `process` or `shared` — what the rows the extensions see are shared across. */
  readonly storeScope: 'process' | 'shared';
  /**
   * Refusals that did not stop the boot.
   *
   * `W_SHARED_STORE_PROCESS_LOCAL` is the one this version produces: the host says it is
   * a member of a cluster or a federation, and the store it hands out is per process. The
   * row is not wrong — it is per member, exactly as documented — but a deployment
   * configured for 60 grants one 60 per member, and nothing else on the boot path says
   * so.
   */
  readonly warnings: readonly string[];
}

/** The warning a member of a cluster gets when its store cannot leave the process. */
export const PROCESS_LOCAL_STORE = 'W_SHARED_STORE_PROCESS_LOCAL';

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
  // The package every extension is refused at run time is the package a host can silently
  // hold twice: `copies` reporting `null` while two registries exist is the state issue #6
  // measured as opt-in. The default names it; `[]` remains the way to say "do not look".
  const packages = options.sharedPackages ?? [CORE_PACKAGE];
  const copies =
    packages.length === 0
      ? null
      : await assertInstalledCopies({
          packages,
          subjects: options.subjects ?? subjectsOf(options),
          declarations: options.declarations ?? {},
          failOnAnySplit: options.failOnAnySplit === true,
          // Passed through even when absent. The context and the diagnosis both read
          // "undefined" as "use the default", so a spread whose only effect is to
          // omit the property is a branch no test can distinguish — the mutation gate
          // reported five of them as survivors before this line was written plainly.
          probe: options.probe,
        });

  const context = createExtensionContext({
    host: options.host,
    providers: options.providers,
    extensions: options.registry,
    store: options.store,
    contract: options.contract,
  });

  // Before the first extension is evaluated, and after the context exists: `activate`
  // is where a provider is registered, and a registration made before the registry knew
  // the host's contract is stamped `0.0.0`/epoch 0 — a row that the adjudicator will
  // later refuse as foreign. `bindContract` refuses a second, different contract, which
  // is how a registry that was constructed with one and a host that booted with another
  // stop here rather than after the first decision.
  if (options.contract !== undefined) context.providers.bindContract(options.contract);

  // After the store exists and before the first `activate`. A member that will not run on
  // a process-scoped store has to say so while the claim is still a configuration: the
  // budget is read in `activate`, so a refusal after the first extension ran would be a
  // refusal of something the host had already registered.
  if (options.storePolicy === 'require-shared' && options.memberOf !== undefined && context.store.scope === 'process') {
    throw new ExtensionHostError(
      'E_SHARED_STORE_PROCESS_LOCAL',
      `${options.host.name} is a member of ${options.memberOf.kind} '${options.memberOf.name}' and requires a ` +
        'shared store, but the one it was handed is process-scoped — every member would authorise its own ' +
        "budget; pass a MirroredStore, or boot with storePolicy 'warn' to accept one budget per member",
    );
  }

  // The stronger gate, and the one a budget actually needs. A shared store is a promise
  // about rows: three members over one `MirroredStore` still authorise 180, because the
  // decision each one took was computed from its own cell and the register then picked one
  // of three equal values. `decide` is the capability that closes it, so the refusal is
  // stated in those terms — a member that requires ordered decisions and was handed a store
  // that has none is refused before `activate`, not at its first grant.
  if (options.storePolicy === 'require-decisions' && context.store.decide === undefined) {
    throw new ExtensionHostError(
      'E_SHARED_STORE_NOT_ORDERED',
      `${options.host.name} requires ordered decisions (storePolicy 'require-decisions') and the store it was ` +
        `handed cannot take one: it has no decision log, so a read-modify-write of two members' rows converges ` +
        'as values and multiplies as decisions. Pass a MirroredStore constructed with an IDecisionLog — a ' +
        "cluster's consensus-backed log — or boot with storePolicy 'require-shared' to accept rows that agree " +
        'while decisions do not',
    );
  }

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

  const warnings: string[] = [];
  if (options.memberOf !== undefined && context.store.scope === 'process') {
    warnings.push(
      `${PROCESS_LOCAL_STORE}: ${options.host.name} is a member of ${options.memberOf.kind} ` +
        `'${options.memberOf.name}', and the store it hands out is process-scoped — every member counts ` +
        'its own copy of every row, so a budget of 60 is 60 per member; pass a MirroredStore to share one',
    );
  }

  return { context, started, copies, storeScope: context.store.scope, warnings };
}

/**
 * The default subjects: where the host lives, where it was started, then one per extension.
 *
 * Two directories name the host, and issue #7 is why both are needed. `ownPackageRoot()` is
 * the install root — the directory the host's own copy of a shared package is in — and it is
 * the fact the reach guard already uses to decide who may name the package. `process.cwd()` is
 * where an operator would run `npm ls`, which is the same directory for `npm start` in the app
 * directory and a different one for a systemd unit, a container `ENTRYPOINT`, a cron job, a
 * supervisor, or `node /opt/host/main.js`. The previous version treated the second as the
 * definition of the first, so a host started anywhere else had no copy at all: measured as
 * `copiesSeen=0, ok=true` on a deployment with two real copies.
 *
 * Both are kept rather than one replacing the other: a host that is started from the app it
 * serves sees the app's copy, and a host that is not sees its own — and a layout where those
 * are two different copies is exactly the split this reports.
 */
function subjectsOf(options: ExtensionHostOptions): CopySubject[] {
  const declaredBy = options.host.name;
  // One directory, one question: `npm start` in the app directory makes these the same
  // directory, and asking twice would resolve the same copy twice for one answer.
  const hostDirs = [...new Set([ownPackageRoot(), process.cwd()])];
  return [
    ...hostDirs.map((dir) => ({ declaredBy, dir })),
    ...options.extensions.map((extension) => ({ declaredBy: extension.name, dir: dirname(extension.entry) })),
  ];
}
