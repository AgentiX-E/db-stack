/**
 * The published contract an extension author codes against.
 *
 * An extension is loaded by a host, and the host's implementation package is one an
 * extension **may not import**: a second import is a second module scope, a second
 * registry and a second store, and the loader refuses the module before evaluating
 * it. That refusal is only reasonable if the things an extension legitimately needs
 * are available somewhere else — this package.
 *
 * Three properties are deliberate:
 *
 *   - **no runtime code.** Every export is a type. The package installs nothing and
 *     evaluates nothing, so an extension cannot accidentally take a dependency on a
 *     behaviour.
 *   - **no workspace dependencies.** The contract cannot drift from a package it
 *     imports, because it imports none. The host's own types extend these, which
 *     makes the host the side that has to keep up — the correct direction.
 *   - **no engine vocabulary.** Nothing here mentions an interface token, a registry
 *     implementation or a transport. The context a host hands over carries those, and
 *     their types live with the host.
 *
 * ```ts
 * import type { ExtensionModule, ExtensionStorePort } from '@agentix-e/db-extension';
 *
 * interface HostContext {
 *   readonly host: ExtensionHostIdentity;
 *   readonly store: ExtensionStorePort;
 * }
 *
 * export const ext: ExtensionModule<HostContext> = {
 *   activate(context) {
 *     context.store.set('ext.ready', context.host.version);
 *     return { slot: 'ext.ready' };
 *   },
 * };
 * ```
 *
 * @module @agentix-e/db-extension
 */

/** Who is loading, and who is being loaded. */
export interface ExtensionHostIdentity {
  readonly name: string;
  readonly version: string;
}

/**
 * The key/value surface an extension may rely on, and nothing more.
 *
 * Synchronous by design: an extension reads and writes while a function of its own
 * is running, and an `await` on every access would turn a cache lookup into a
 * scheduling decision, putting a remote store's latency into a code path the
 * extension author never wrote.
 *
 * Synchronous does not mean per-process. A host that needs rows to agree across
 * nodes backs this port with a transport; the extension's code does not change.
 *
 * `T` is the value type the caller reads as. It is a convenience, not a guarantee:
 * the store holds what other copies put in it.
 */
export interface ExtensionStorePort {
  /**
   * What the rows are shared across: this process, or the hosts that use it.
   *
   * `process` is the default store: two copies of a package inside one process reach the
   * same cell, and nothing crosses a process boundary — so a budget of 60 kept in it is
   * 60 per member of a cluster, not 60 for the cluster. `shared` is a store a host backed
   * with a transport, where a row written by one member is a row the others read. The
   * distinction is on the port because a caller that cannot see it will read a number
   * that is too large and never learn why.
   */
  readonly scope: "process" | "shared";
  /** Number of rows currently held. */
  readonly size: number;
  /** The package versions that have written through this store, in stable order. */
  readonly writers: readonly string[];
  /** Read a row. Returns `undefined` for a key that was never written. */
  get<T>(key: string): T | undefined;
  /** Write a row and return this store, so writers can chain. */
  set<T>(key: string, value: T): this;
  /** Whether a row exists, without materialising its value. */
  has(key: string): boolean;
  /** Remove a row; `false` when there was nothing to remove. */
  delete(key: string): boolean;
  /** Every key held, in stable order. */
  keys(): readonly string[];
  /** Record that a copy at this version wrote through the store. */
  markWriter(version: string): this;
  /** Drop every row and every writer. A restarted host must not count the old ones. */
  clear(): void;
}

/**
 * What an extension module exports.
 *
 * `activate` is called once, with the host's context, before the host serves its
 * first request. What it returns is recorded and handed back to the host, which is
 * how an extension exposes the slot it took without a second registry.
 *
 * Generic over the context because the context carries the host's own registries,
 * whose types are implementation detail and cannot live in a package that must stay
 * dependency-free. A host publishes the context type it hands out; an author writes
 * `ExtensionModule<ThatContext>`.
 */
export interface ExtensionModule<TContext> {
  activate(context: TContext): unknown;
}
