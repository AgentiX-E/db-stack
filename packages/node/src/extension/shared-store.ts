/**
 * IT-229 — the one object two copies of a package can agree on.
 *
 * A module-scope `Map` is per-copy: `require` resolves to an absolute path and the
 * module cache is keyed by that path, so two copies are two module scopes and two
 * maps. There is no cross-copy state, no shared `instanceof`, and no warning —
 * the first symptom is a number that is wrong.
 *
 * The escape is `Symbol.for`, which registers its key in a process-global symbol
 * registry. Two copies that ask for the same key compute the *same* symbol, so the
 * cell they reach on `globalThis` is the same object. That is what makes this a
 * shared store rather than a store that happens to be reached from two files.
 *
 * A module-scope `Symbol()` would give two different keys and reproduce the bug in
 * a subtler shape. The same reasoning is why `InterfaceToken` is keyed by a string
 * namespace rather than a symbol.
 *
 * @module @agentix-e/db-node/extension/shared-store
 */

import type { ExtensionStorePort } from '@agentix-e/db-extension';

/** Process-wide key. Versioned: a future shape must not read the current one. */
export const SHARED_STORE_KEY: symbol = Symbol.for('@agentix-e/db-node/shared-store.v1');

interface StoreCell {
  readonly entries: Map<string, unknown>;
  readonly writers: Set<string>;
}

/**
 * The cell on `globalThis`, created on first use by whichever copy gets there first.
 *
 * Kept as a function rather than a module constant on purpose: a module constant is
 * exactly the thing two copies would each own a copy of.
 */
function cellFor(key: symbol): StoreCell {
  const holder = globalThis as unknown as Record<symbol, StoreCell | undefined>;
  let cell = holder[key];
  if (cell === undefined) {
    cell = { entries: new Map<string, unknown>(), writers: new Set<string>() };
    holder[key] = cell;
  }
  return cell;
}

/**
 * Rows shared by every copy of this package in the process.
 *
 * Deliberately a plain key/value surface: the store cannot know what an engine
 * keeps in it, and a typed accessor per capability would make this package the
 * arbiter of what an extension may share.
 */
export class SharedStore implements IExtensionStore {
  private readonly cell: StoreCell;

  constructor(key: symbol = SHARED_STORE_KEY) {
    this.cell = cellFor(key);
  }

  /** Number of rows currently held. */
  get size(): number {
    return this.cell.entries.size;
  }

  /** The package versions that have written through this store, in stable order. */
  get writers(): string[] {
    return [...this.cell.writers].sort();
  }

  /** Read a row. Returns `undefined` for a key that was never written. */
  get<T>(key: string): T | undefined {
    return this.cell.entries.get(key) as T | undefined;
  }

  /** Write a row and return this store, so writers can chain. */
  set<T>(key: string, value: T): this {
    this.cell.entries.set(key, value);
    return this;
  }

  /** Whether a row exists, without materialising its value. */
  has(key: string): boolean {
    return this.cell.entries.has(key);
  }

  /** Remove a row; `false` when there was nothing to remove. */
  delete(key: string): boolean {
    return this.cell.entries.delete(key);
  }

  /** Every key held, in stable order. */
  keys(): string[] {
    return [...this.cell.entries.keys()].sort();
  }

  /**
   * Record that a copy at this version wrote through the store.
   *
   * Two live versions are normal during a handover, and the interesting question
   * afterwards is not "which version is installed" but "which versions actually
   * reached this row". Each copy records its own.
   */
  markWriter(version: string): this {
    this.cell.writers.add(version);
    return this;
  }

  /** Drop every row and every writer. A restarted host must not count the old ones. */
  clear(): void {
    this.cell.entries.clear();
    this.cell.writers.clear();
  }
}

/** The process-wide store. Pass a key only to isolate a test from the default one. */
export function sharedStore(key: symbol = SHARED_STORE_KEY): SharedStore {
  return new SharedStore(key);
}

// ══════════════════════════════════════════════════════════════════════
//  The port, and the one implementation that leaves the process
// ══════════════════════════════════════════════════════════════════════

/**
 * What an extension may assume about the store it is handed.
 *
 * The shape is defined once, in the contract package, so an extension author types
 * against `@agentix-e/db-extension` and never has to import this package — which the
 * loader refuses, because a second import is a second registry. This alias exists so
 * the host's own code keeps one name per concept.
 *
 * Synchronous does **not** mean per-process. `MirroredStore` below implements this
 * interface over a backend the host supplies, so a deployment that needs rows to
 * agree across nodes keeps the same read/write shape and takes on replication as a
 * host concern.
 */
export type IExtensionStore = ExtensionStorePort;

/**
 * The host-supplied half of a store that crosses a process boundary.
 *
 * These are the only operations that cannot be answered locally, so they are the
 * only ones a host implements. `load` is called once at boot (and again on
 * reconnect); `put` and `remove` are called after the local cell changed, so the
 * backend never has to be read before a write. `watch` is optional because polling
 * or a cluster log replay are equally valid ways to learn about a remote change,
 * and a backend that has neither is still a valid write-through sink.
 *
 * Nothing here names a transport. A cluster can back it with a replicated log, a
 * single node with a file, a test with a `Map`.
 */
export interface IStoreBackend {
  /** Every row the shared location holds, as of now. */
  load(): Promise<Readonly<Record<string, unknown>>>;
  /** Persist one row. Called after the local cell changed. */
  put(key: string, value: unknown): Promise<void>;
  /** Remove one row. Called after the local cell changed. */
  remove(key: string): Promise<void>;
  /**
   * Learn about a row that changed elsewhere. Returns the unsubscribe function.
   *
   * `baseline` is what `load` last returned. A feed needs a starting point, and the
   * only place that knows the right one is the caller that just read the store: a
   * backend that reads the shared location again to seed itself loses every write that
   * landed between the two reads — the row is in its baseline and is therefore never
   * reported as a change. Passing the rows closes that window; omitting them is
   * allowed, and asks the backend to take its own snapshot.
   */
  watch?(
    onChange: (key: string, value: unknown | undefined) => void,
    baseline?: Readonly<Record<string, unknown>>,
  ): () => void;
}

/** One write that the backend refused, kept rather than thrown out of a synchronous setter. */
export interface StoreWriteFailure {
  readonly operation: 'put' | 'remove';
  readonly key: string;
  readonly error: unknown;
}

/**
 * A store that reads and writes locally and replicates through a backend.
 *
 * Three decisions are worth stating, because each one is a place a mirrored store
 * usually goes wrong.
 *
 * **A synchronous setter cannot report a remote failure.** `set` returns the store,
 * so the row is written locally first and the backend call is queued; a rejected
 * write is recorded in `failures` with its key and its error, and `flush` is how a
 * caller waits for the queue and then decides. Silently swallowing it would make the
 * local row and the shared row disagree with nothing to look at.
 *
 * **Hydration does not overwrite what this process wrote.** A row written before
 * `hydrate` is a boot value this process is responsible for; it is pushed back to the
 * backend instead of being replaced by whatever the backend held. Any other row is
 * taken from the backend, which is the point of hydrating.
 *
 * **A change that arrives from the backend is applied locally and not echoed.** The
 * remote value is written straight into the cell; `set` is not called, so the queue
 * cannot grow with the traffic it is trying to carry.
 */
export class MirroredStore implements IExtensionStore {
  readonly #local: SharedStore;
  readonly #backend: IStoreBackend;
  readonly #queue: Promise<void>[] = [];
  readonly #failures: StoreWriteFailure[] = [];
  /** Keys this store wrote, so hydration can tell a boot value from a stale one. */
  readonly #written = new Set<string>();
  #unsubscribe: (() => void) | null = null;

  constructor(local: SharedStore, backend: IStoreBackend) {
    this.#local = local;
    this.#backend = backend;
  }

  get size(): number {
    return this.#local.size;
  }

  get writers(): readonly string[] {
    return this.#local.writers;
  }

  /** Writes the backend refused. Read it after `flush`; it is never cleared implicitly. */
  get failures(): readonly StoreWriteFailure[] {
    return this.#failures;
  }

  /** Backend calls that have been queued and not yet settled. */
  get pendingWrites(): number {
    return this.#queue.length;
  }

  get<T>(key: string): T | undefined {
    return this.#local.get<T>(key);
  }

  set<T>(key: string, value: T): this {
    this.#local.set(key, value);
    this.#written.add(key);
    this.#enqueue('put', key, () => this.#backend.put(key, value));
    return this;
  }

  has(key: string): boolean {
    return this.#local.has(key);
  }

  delete(key: string): boolean {
    const removed = this.#local.delete(key);
    this.#written.delete(key);
    if (removed) this.#enqueue('remove', key, () => this.#backend.remove(key));
    return removed;
  }

  keys(): readonly string[] {
    return this.#local.keys();
  }

  markWriter(version: string): this {
    this.#local.markWriter(version);
    return this;
  }

  clear(): void {
    const held = this.#local.keys();
    this.#local.clear();
    for (const key of held) {
      this.#written.delete(key);
      this.#enqueue('remove', key, () => this.#backend.remove(key));
    }
  }

  /**
   * Take the shared rows, push this process's boot values, and start following.
   *
   * Returns how many rows the backend contributed, which is the number a host
   * wants in its startup log: zero is a legitimate answer (a fresh deployment) and
   * it is different from "hydration was never called".
   */
  async hydrate(): Promise<number> {
    const rows = await this.#backend.load();
    let applied = 0;
    for (const [key, value] of Object.entries(rows)) {
      if (this.#written.has(key)) continue;
      this.#local.set(key, value);
      applied += 1;
    }
    for (const key of this.#written) {
      // Read at call time, so a value replaced between queueing and flushing is the
      // one that reaches the backend rather than the one that was there at boot.
      this.#enqueue('put', key, () => this.#backend.put(key, this.#local.get(key)));
    }
    // The rows just read are the feed's baseline: a backend that re-read them would
    // silently absorb anything written since `load`, and the local cell would miss it.
    this.#follow(rows);
    return applied;
  }

  /** Wait for every queued backend call, including ones queued while waiting. */
  async flush(): Promise<void> {
    while (this.#queue.length > 0) {
      const batch = this.#queue.splice(0, this.#queue.length);
      await Promise.all(batch);
    }
  }

  /** Stop following remote changes. Local rows and pending writes are untouched. */
  close(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  #follow(baseline?: Readonly<Record<string, unknown>>): void {
    if (this.#backend.watch === undefined) return;
    this.#unsubscribe?.();
    // Called through the backend, never as a detached function: a backend is an
    // object with state and `watch` may be a method of it.
    this.#unsubscribe = this.#backend.watch((key, value) => {
      if (value === undefined) this.#local.delete(key);
      else this.#local.set(key, value);
      this.#written.delete(key);
    }, baseline);
  }

  #enqueue(operation: 'put' | 'remove', key: string, run: () => Promise<void>): void {
    // `then(run)` rather than `run()` so a backend that throws synchronously is
    // the same failure as one that rejects, and the setter never throws.
    const task = Promise.resolve()
      .then(run)
      .catch((error: unknown) => {
        this.#failures.push({ operation, key, error });
      });
    this.#queue.push(task);
  }
}
