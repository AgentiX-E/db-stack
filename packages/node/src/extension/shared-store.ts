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
export class SharedStore {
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
