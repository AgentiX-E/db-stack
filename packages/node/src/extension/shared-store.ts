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
 * One scope up, the same question has a harder answer: two *processes* share no
 * registry, so agreement has to come from the rows themselves. `MirroredStore` carries
 * that, and the part of it that decides which of two writes wins is the stamp — see
 * `RowStamp` below.
 *
 * @module @agentix-e/db-node/extension/shared-store
 */

import type { DecisionOutcome, ExtensionStorePort, IDecisionLog } from '@agentix-e/db-extension';

/** Process-wide key. Versioned: a future shape must not read the current one. */
export const SHARED_STORE_KEY: symbol = Symbol.for('@agentix-e/db-node/shared-store.v1');

// ══════════════════════════════════════════════════════════════════════
//  Stamps — how two writes for one key are ordered without a log
// ══════════════════════════════════════════════════════════════════════

/**
 * When a row was written, and by whom.
 *
 * `wall` and `logical` are the hybrid-logical-clock pair: the physical millisecond,
 * and a counter that advances when the millisecond does not. `by` is the writer's
 * identity, and it is the last component of the order rather than a decoration —
 * two writers that write inside the same millisecond and at the same counter value
 * are genuinely concurrent, and something has to break the tie.
 *
 * `wall` is a `bigint` and travels as a decimal string, because a millisecond count
 * in a JSON number is exact today and would not stay exact in a format a peer writes.
 */
export interface RowStamp {
  /** Milliseconds since the epoch. */
  readonly wall: bigint;
  /** Counter that advances when the wall clock does not. */
  readonly logical: number;
  /** The writer that produced this stamp. */
  readonly by: string;
}

/** A stamp, as a value: `bigint` has no JSON form. */
export const rowStamp = (wall: bigint, logical: number, by: string): RowStamp => ({ wall, logical, by });

/**
 * Total order over stamps; `undefined` is the smallest possible stamp.
 *
 * `undefined` is what a row written before stamps existed carries, and it has to lose
 * to everything: a backend upgraded in place must not keep winning ties forever.
 */
export function compareRowStamps(a: RowStamp | undefined, b: RowStamp | undefined): number {
  if (a === undefined) return b === undefined ? 0 : -1;
  if (b === undefined) return 1;
  if (a.wall < b.wall) return -1;
  if (a.wall > b.wall) return 1;
  if (a.logical < b.logical) return -1;
  if (a.logical > b.logical) return 1;
  if (a.by < b.by) return -1;
  if (a.by > b.by) return 1;
  return 0;
}

/**
 * The two questions a store asks a clock.
 *
 * `observe` is the half that is easy to leave out and impossible to leave out: a store
 * that applies a peer's stamp and then issues a lower one of its own has just lost its
 * own next write everywhere. Observing first is what makes "the next stamp is greater
 * than anything this store has seen" true, which is the only property the store needs.
 *
 * A wall clock alone cannot provide it — clocks are wrong, and two writers are allowed
 * to write in the same millisecond — so the logical counter is what carries the order
 * when the physical one cannot.
 */
export interface RowClock {
  /** A stamp greater than every stamp this clock issued or observed. */
  next(): RowStamp;
  /** Advance past a stamp seen in a row that arrived from elsewhere. */
  observe(stamp: RowStamp): void;
}

/**
 * The default clock: a hybrid-logical clock over `Date.now()`.
 *
 * `now` is injectable so a test can freeze or reverse it; a test that cannot freeze
 * the wall clock cannot say anything about the logical counter, which is the part that
 * has to work when the wall clock is useless.
 */
export function stampClock(writer: string, now: () => number = Date.now): RowClock {
  let wall = 0n;
  let logical = -1;

  return {
    next(): RowStamp {
      const current = BigInt(Math.floor(now()));
      if (current > wall) {
        wall = current;
        logical = 0;
      } else {
        // Same millisecond, or a clock that went backwards: the counter is the only
        // thing that can still make this stamp greater than the last one.
        logical += 1;
      }
      return rowStamp(wall, logical, writer);
    },
    observe(stamp: RowStamp): void {
      if (compareRowStamps(stamp, rowStamp(wall, logical, writer)) > 0) {
        wall = stamp.wall;
        logical = stamp.logical;
      }
    },
  };
}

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
  /** Rows shared by every copy of this package in this process, and by nothing else. */
  readonly scope = 'process' as const;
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
 * One write that lost, with both values.
 *
 * `resolution` says which side the store kept: `remote` when the incoming row's stamp
 * was greater and the local value was displaced, `local` when the incoming row was
 * refused. Either way two writers wrote one key without seeing each other, which is
 * the fact a caller cannot recover afterwards — the losing value exists only here.
 */
export interface StoreConflict {
  readonly key: string;
  readonly resolution: 'local' | 'remote';
  readonly local: { readonly value: unknown; readonly stamp: RowStamp | undefined };
  readonly remote: { readonly value: unknown; readonly stamp: RowStamp | undefined };
}

/** Marker that separates a stamped row from a value that merely looks like an object. */
const ROW_MARKER = '$novadb.row';

/** What the backend carries: the value, or the absence of one, plus the stamp. */
interface RowEnvelope {
  readonly '$novadb.row': 1;
  readonly wall: string;
  readonly logical: number;
  readonly by: string;
  readonly value?: unknown;
  readonly deleted?: true;
}

const DECIMAL = /^\d+$/u;

/**
 * Whether a value is an envelope this build wrote.
 *
 * The check is strict on purpose. A row that is *nearly* an envelope — a wall that is a
 * number rather than a decimal string, a missing writer — is refused rather than read
 * with a default, because the default would be a stamp that wins or loses against
 * every peer for reasons nobody can see.
 */
function isEnvelope(value: unknown): value is RowEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record[ROW_MARKER] === 1 &&
    typeof record['wall'] === 'string' &&
    DECIMAL.test(record['wall']) &&
    typeof record['logical'] === 'number' &&
    Number.isInteger(record['logical']) &&
    record['logical'] >= 0 &&
    typeof record['by'] === 'string' &&
    (record['deleted'] === true || Object.hasOwn(record, 'value'))
  );
}

/**
 * A row as this store decides about it, whatever shape it arrived in.
 *
 * `undefined` is this package's name for "no value" — `set` turns it into a delete — so a
 * row that carries one is a tombstone however its flag was set. Reading it the other way
 * would let a malformed row plant a key that `has` reports and `get` cannot answer.
 */
function asTombstone(row: StoreRow): StoreRow {
  return row.deleted || row.value === undefined ? { ...row, deleted: true } : row;
}

/**
 * A backend value as a row.
 *
 * Three shapes are legal: an envelope; a bare value, which is what a store written
 * before stamps existed holds; and `undefined`, which is a backend saying the row is
 * gone. Only the first carries a stamp, and only a stamped row can outrank a stamped
 * row — which is what stops a bare copy of an old row from resurrecting a deletion.
 */
function decodeRow(key: string, raw: unknown): StoreRow {
  if (isEnvelope(raw)) {
    const stamp = rowStamp(BigInt(raw.wall), raw.logical, raw.by);
    return asTombstone({
      key,
      value: raw.deleted === true ? undefined : raw.value,
      stamp,
      deleted: raw.deleted === true,
    });
  }
  return asTombstone({ key, value: raw, stamp: undefined, deleted: raw === undefined });
}

/**
 * Whether two row values say the same thing.
 *
 * Structural, because the two writers that matter here are two processes that serialise
 * the same object into different key orders. Depth-bounded rather than cycle-detecting:
 * a value deeper than a document is not a row a shared store is meant to carry, and the
 * bounded version answers `false` instead of throwing inside a feed callback.
 */
function sameValue(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 16 || typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index], depth + 1));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left)
    .filter((key) => left[key] !== undefined)
    .sort();
  const other = Object.keys(right)
    .filter((key) => right[key] !== undefined)
    .sort();
  return (
    keys.length === other.length &&
    keys.every((key, index) => key === other[index] && sameValue(left[key], right[key], depth + 1))
  );
}

/** One row a store believes, with the write that decided it. */
export interface StoreRow {
  readonly key: string;
  readonly value: unknown;
  /**
   * The write this store accepted for the key, or `undefined` for a row that predates
   * stamps in this backend — a boot value, adopted because there was nothing to compare.
   */
  readonly stamp: RowStamp | undefined;
  /** A tombstone: the store believes the key is absent, and this is the write that said so. */
  readonly deleted: boolean;
}

/**
 * A store that can say what it believes.
 *
 * What a replication transport needs, and the difference between it and reading the shared
 * location: a record on the location is a write before the receiving store has decided
 * about it, so a sender that pushes the location can carry a loser back and pay a tick per
 * divergence. A snapshot is one row per key — the row this store would answer `get` with.
 */
export interface IStoreSnapshot {
  snapshot(): readonly StoreRow[];
}

/**
 * A store that can take a peer's belief.
 *
 * The receiving half of `IStoreSnapshot`, and the reason it is an interface of its own:
 * a transport that only pushes depends on one side, a transport that only pulls on the
 * other, and neither should have to name the class that implements both.
 *
 * The contract is deliberately narrow. An implementation may not decide a peer's row by
 * a rule of its own — a receiver with a second set of acceptance rules is a receiver that
 * disagrees with its own hydration, and the disagreement shows up as a row that
 * oscillates between two sites rather than as an error.
 */
export interface IStoreAdoption {
  /**
   * Apply a peer's rows, by the same rules this store applies to its own backend.
   *
   * Returns how many rows were adopted. A refused row is not an error — it is a row the
   * peer was behind on — and the refusal is reported through the conflict log when it
   * represents a write this store made.
   */
  adopt(rows: readonly StoreRow[]): number;
}

/** How a mirrored store is configured. Every field has a defensible default. */
export interface MirroredStoreOptions {
  /** The order rows are applied in. Defaults to an HLC over the wall clock. */
  readonly clock?: RowClock;
  /**
   * Who this store is, as far as stamps are concerned. Must be unique among the writers
   * of one backend; the default is process-wide and randomised so two processes can
   * never collide.
   */
  readonly writer?: string;
  /** Called for every write that lost, in addition to being kept in `conflicts`. */
  readonly onConflict?: (conflict: StoreConflict) => void;
  /** How many conflicts to keep. Older ones are dropped and counted; default 64. */
  readonly maxConflicts?: number;
  /**
   * The log that orders decisions, when this deployment has one.
   *
   * Present is what makes `decide` exist on the store, and its absence is a fact rather
   * than a default: a register can converge rows, and no register can order a decision.
   * A cluster passes a decision log over its consensus group; a single host that takes no
   * decisions passes nothing and loses nothing it had.
   */
  readonly log?: IDecisionLog;
  /**
   * How many comparisons one `decide` may make before it reports the decision as lost.
   *
   * Not a retry count for a failure — a lost comparison is a normal outcome under
   * contention, and 8 is enough that a burst of 180 concurrent grants settles without any
   * of them being told "no" for no reason. A deployment that would rather refuse than
   * queue lowers it to 1, which is exactly "first writer wins, everyone else is refused".
   */
  readonly decisionAttempts?: number;
}

const DEFAULT_MAX_CONFLICTS = 64;
const DEFAULT_DECISION_ATTEMPTS = 8;

/** The code an implementation uses when it cannot order anything right now. */
export const NOT_ORDERED = 'E_NOT_ORDERED';

/**
 * A decision this store could not take an order for.
 *
 * Two causes, and they are one class because the caller's answer is the same: retry
 * where the deployment says ordering happens, or refuse the decision. The `cause` is the
 * implementation's own error — a follower's refusal, a transport's timeout — kept rather
 * than flattened, because the operator needs to know which.
 *
 * The two fields a caller acts on are **forwarded** rather than left one level down, and
 * issue #5 measured why: a retry loop has to read `leaderId` to reach the member that
 * orders, and `site` to reach the datacenter that owns the key. Both used to live only on
 * the `cause`, which is a cast at best — and in prose at worst, because the cluster and the
 * federation each ship a refusal under a name of their own. Read from the refusing error
 * rather than passed in, because the store is engine-agnostic: it does not know which
 * package refused, only that a refusal may name where the ordering happens.
 */
export class DecisionNotOrderedError extends Error {
  /** The code an implementation and a caller both grep for. */
  readonly code = NOT_ORDERED;

  /** The member that orders this deployment, when the refusal named one. */
  readonly leaderId: number | null;

  /** The site that owns the key, when the refusal named one. */
  readonly site: string | null;

  constructor(
    readonly key: string,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(`${NOT_ORDERED}: ${detail}`, options);
    this.name = 'DecisionNotOrderedError';
    const leaderId = refusalField(options?.cause, 'leaderId');
    const site = refusalField(options?.cause, 'site');
    this.leaderId = typeof leaderId === 'number' ? leaderId : null;
    this.site = typeof site === 'string' ? site : null;
  }
}

/**
 * One field of a refusal, when it has one.
 *
 * `undefined` for a cause that is not an object, which the constructor turns into `null`: a
 * refusal that named nothing and a refusal carried as a string are the same fact for a
 * retry loop, and "absent" is `null` rather than "the field is the string 'null'".
 */
function refusalField(cause: unknown, name: string): unknown {
  return typeof cause === 'object' && cause !== null ? (cause as Record<string, unknown>)[name] : undefined;
}

/**
 * A store that reads and writes locally and replicates through a backend.
 *
 * Four decisions are worth stating, because each one is a place a mirrored store
 * usually goes wrong.
 *
 * **A synchronous setter cannot report a remote failure.** `set` returns the store,
 * so the row is written locally first and the backend call is queued; a rejected
 * write is recorded in `failures` with its key and its error, and `flush` is how a
 * caller waits for the queue and then decides. Silently swallowing it would make the
 * local row and the shared row disagree with nothing to look at.
 *
 * **A row is applied because of its stamp, not because it arrived.** Two datacenters
 * that each accept a write for one key are the case this exists for: applying whatever
 * the feed delivers last makes each of them hold the *other's* value, which is the one
 * outcome that never converges. With a stamp the order is total, so every store that
 * sees both rows keeps the same one — and the loser is reported.
 *
 * **A delete is a write.** `delete` stores a tombstone with a stamp of its own. A
 * backend that simply drops the row cannot say when it was dropped, so a peer's older
 * copy comes back on the next hydration, and the store has a resurrection bug instead
 * of a delete. `prune` is the other half: a tombstone can be dropped once every writer
 * is past it.
 *
 * **Hydration does not overwrite a newer row this process wrote.** A row written before
 * `hydrate` is a boot value this process is responsible for; if the backend's row is
 * newer it wins, and otherwise the boot value is pushed back. Either way the comparison
 * is the stamp, so "who is newer" is answered rather than assumed.
 *
 * **A peer's snapshot is decided by the same rules as the backend.** `adopt` takes rows a
 * transport carried from another store and hands them to the one decision procedure
 * `hydrate` uses. A second procedure would be a second opinion about which of two writes
 * wins — and the two would drift, with the drift showing up as a key that flips between
 * two sites forever instead of as a failing test.
 *
 * **A row is not a decision, and this class says so.** Everything above orders *values*:
 * two writes to one key, and a total order that picks one. That is the wrong tool for a
 * budget, and issue #4 measured it: three members that each read `0`, each compute `60`
 * and each write `60` have written one row, so the register converges, reports no
 * conflict, and the deployment has authorised 180. `decide` is the other path — it exists
 * only when the deployment passed an `IDecisionLog`, and it never computes from `get`.
 */
export class MirroredStore implements IExtensionStore, IStoreSnapshot, IStoreAdoption {
  /** Rows the host replicated: a write by one member is a row the others read. */
  readonly scope = 'shared' as const;
  readonly #local: SharedStore;
  readonly #backend: IStoreBackend;
  readonly #clock: RowClock;
  readonly #writer: string;
  readonly #maxConflicts: number;
  readonly #onConflict: ((conflict: StoreConflict) => void) | undefined;
  readonly #queue: Promise<void>[] = [];
  readonly #failures: StoreWriteFailure[] = [];
  /** Keys whose local state this process is responsible for: values and tombstones. */
  readonly #written = new Set<string>();
  /** The stamp of the row this store holds for a key, written here or applied from a peer. */
  readonly #stamps = new Map<string, RowStamp>();
  readonly #conflicts: StoreConflict[] = [];
  #conflictsDropped = 0;
  #unsubscribe: (() => void) | null = null;
  readonly #log: IDecisionLog | undefined;
  readonly #decisionAttempts: number;

  /**
   * Take one ordered decision about a key, or `undefined` when this store has no log.
   *
   * Defined only when the store was constructed with an `IDecisionLog`, because the
   * property *is* the capability: a host's `storePolicy: 'require-decisions'` asks whether
   * the store it is about to hand out has this, and an answer computed from anything else
   * — a flag, a scope, a version — would be a second spelling of the same question with a
   * way to disagree with this one.
   */
  readonly decide?: <T>(key: string, compute: (current: T | undefined) => T) => Promise<DecisionOutcome<T>>;

  constructor(local: SharedStore, backend: IStoreBackend, options: MirroredStoreOptions = {}) {
    this.#local = local;
    this.#backend = backend;
    // A pid is not unique across hosts and not stable across restarts, but this only has
    // to break a tie between two writers that wrote in the same millisecond at the same
    // counter value — and it must never repeat, or that tie has no answer.
    this.#writer = options.writer ?? `store-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
    this.#clock = options.clock ?? stampClock(this.#writer);
    this.#maxConflicts = options.maxConflicts ?? DEFAULT_MAX_CONFLICTS;
    this.#onConflict = options.onConflict;
    this.#log = options.log;
    this.#decisionAttempts = options.decisionAttempts ?? DEFAULT_DECISION_ATTEMPTS;
    if (this.#log !== undefined) this.decide = (key, compute) => this.#takeDecision(key, compute);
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

  /** The writes that lost, newest last. Bounded by `maxConflicts`. */
  get conflicts(): readonly StoreConflict[] {
    return this.#conflicts;
  }

  /** Conflicts that were older than the bound and were dropped rather than kept. */
  get conflictsDropped(): number {
    return this.#conflictsDropped;
  }

  /** The identity this store stamps its writes with. */
  get writer(): string {
    return this.#writer;
  }

  /**
   * Read the row this process holds.
   *
   * A **cell read**, and the sentence belongs here rather than only in the docs: the cell
   * is filled by `hydrate`, by the backend's feed, and by this process's own writes, and
   * nothing about a `get` asks the shared location what it holds now. That is the right
   * answer for a read and the wrong input for a decision — three members that each `get`
   * a budget, each compute a grant and each `set` the total have authorised three budgets
   * and written one row. `decide` is the call that reads through the log; `hydrate` is the
   * call that refreshes the cell; `get` is neither.
   */
  get<T>(key: string): T | undefined {
    return this.#local.get<T>(key);
  }

  /**
   * Write a row, stamped.
   *
   * `undefined` is a delete rather than a value: it has no JSON form, so a backend
   * would either drop the field or refuse the row, and both of those read as a
   * tombstone on the way back. A caller that means "an empty value" writes `null`.
   */
  set<T>(key: string, value: T): this {
    if (value === undefined) {
      this.delete(key);
      return this;
    }
    const stamp = this.#stamp(key);
    this.#local.set(key, value);
    this.#enqueuePut(key, stamp);
    return this;
  }

  has(key: string): boolean {
    return this.#local.has(key);
  }

  /** Remove a row by writing a tombstone. `false` when there was nothing to remove. */
  delete(key: string): boolean {
    const removed = this.#local.delete(key);
    if (!removed) return false;
    const stamp = this.#stamp(key);
    this.#enqueuePut(key, stamp);
    return true;
  }

  keys(): readonly string[] {
    return this.#local.keys();
  }

  markWriter(version: string): this {
    this.#local.markWriter(version);
    return this;
  }

  /** Remove every row, by tombstone, so a peer copy cannot put them back. */
  clear(): void {
    const held = this.#local.keys();
    this.#local.clear();
    for (const key of held) {
      const stamp = this.#stamp(key);
      this.#enqueuePut(key, stamp);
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
    for (const [key, raw] of Object.entries(rows)) {
      if (this.#accept(key, raw)) applied += 1;
    }
    for (const [key, stamp] of [...this.#stamps]) {
      if (!this.#written.has(key)) continue;
      // A boot value this process is responsible for: it goes back under the stamp it was
      // written with, whether or not the backend had heard of it.
      this.#enqueuePut(key, stamp);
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

  /**
   * Drop the tombstones every writer is already past.
   *
   * A tombstone has to outlive the slowest writer that could still hold the row it
   * replaced; past that horizon it is a row nobody will ever compare against. The
   * horizon is a stamp rather than a duration because only the caller knows the
   * deployment's clock skew — `rowStamp(now - skew, 0, writer)` is the usual answer.
   *
   * Returns how many tombstones were removed. A removal the backend refused is counted
   * in `failures` and not in the return value.
   */
  async prune(before: RowStamp): Promise<number> {
    const rows = await this.#backend.load();
    const doomed: string[] = [];
    for (const [key, raw] of Object.entries(rows)) {
      const row = decodeRow(key, raw);
      if (!row.deleted || row.stamp === undefined) continue;
      if (compareRowStamps(row.stamp, before) >= 0) continue;
      doomed.push(key);
    }
    if (doomed.length === 0) return 0;

    const failures = this.#failures.length;
    for (const key of doomed) this.#enqueue('remove', key, () => this.#backend.remove(key));
    await this.flush();
    return doomed.length - (this.#failures.length - failures);
  }

  /**
   * What this store believes, one row per key, with the stamp that decided it.
   *
   * A transport has two things it can send: the shared location, which holds records
   * before the receiving store has decided about any of them, and this store's own belief.
   * Pushing the location re-sends rows the receiver has already superseded — it refuses
   * them, which is right, but the deployment pays a tick per divergence. Pushing this list
   * sends the row this store would answer `get` with.
   *
   * A tombstone is a row: the store believes the key is absent, and the stamp is why. A
   * transport that dropped it would let a peer's older value come back, which is the
   * resurrection `delete` writes a tombstone to prevent.
   *
   * Sorted by key, because two stores that believe the same thing should produce the same
   * list: the order is not part of the claim, but a list ordered by insertion history is a
   * diff nobody can read.
   */
  snapshot(): readonly StoreRow[] {
    const keys = new Set([...this.#local.keys(), ...this.#stamps.keys()]);
    return (
      [...keys]
        // Two answers, not three: the keys come from a `Set`, so no two of them are equal
        // and a comparator that reported "same" would be a branch nothing can reach.
        .sort((left, right) => (left < right ? -1 : 1))
        .map((key) => ({
          key,
          value: this.#local.get(key),
          stamp: this.#stamps.get(key),
          deleted: !this.#local.has(key),
        }))
    );
  }

  /**
   * Take a peer's rows, decided the way this store decides its own.
   *
   * A snapshot says what another store believes; this is what makes that belief usable.
   * Each row goes through `#decide`, the procedure `hydrate` uses, so a peer cannot win a
   * key here that it would lose through the backend — the two paths are one path.
   *
   * An adopted row is also written to this store's own backend, because the row arrived
   * from outside the cluster: without that write the other members of this cluster never
   * see it, and the next hydration from the shared location would undo the adoption in
   * the only way it can — by finding an older row and refusing it.
   *
   * A row with no stamp is adopted but not forwarded. It is a value written before stamps
   * existed, its sender's own boot value; forwarding it would put a row on the wire that
   * every receiver has to special-case, and inventing a stamp for it would claim an order
   * nobody performed.
   *
   * Returns how many rows were adopted. Refusals are not failures: a refused row is one
   * the peer was behind on, and `conflicts` holds the writes this store made that it
   * displaced or that displaced it.
   */
  adopt(rows: readonly StoreRow[]): number {
    let adopted = 0;
    for (const row of rows) {
      if (!this.#decide(asTombstone(row))) continue;
      adopted += 1;
      const stamp = row.stamp;
      if (stamp === undefined) continue;
      this.#enqueuePut(row.key, stamp);
    }
    return adopted;
  }

  /** Stop following remote changes. Local rows and pending writes are untouched. */
  close(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  /**
   * Read through the log, compute, compare and set — until the decision stands or the
   * attempt budget is spent.
   *
   * `compute` is called again after a lost comparison, with the value that won, so it has
   * to be a function of its argument and nothing else. A `compute` that read `get` would
   * be a decision computed from the cell, which is the defect: the loop would then compare
   * and set on the *log's* value while computing from another, and the two would agree
   * only until the first member wrote.
   *
   * The comparison is a value rather than a predicate because the log may be across a
   * transport, and the retry lives here rather than in the log because "how patient this
   * caller is" is the caller's policy — one deployment refuses a contended grant and
   * another queues it, on the same log.
   */
  async #takeDecision<T>(key: string, compute: (current: T | undefined) => T): Promise<DecisionOutcome<T>> {
    let current = (await this.#readOrdered<T>(key)) as T | undefined;
    for (let attempt = 1; attempt <= this.#decisionAttempts; attempt += 1) {
      const next = compute(current);
      const outcome = await this.#order(key, current, next);
      if (outcome.applied) return { applied: true, value: outcome.value, attempts: attempt };
      current = outcome.value as T | undefined;
    }
    return { applied: false, value: current, attempts: this.#decisionAttempts };
  }

  /** `log.read`, with a refusal to order reported as this store's own error. */
  async #readOrdered<T>(key: string): Promise<T | undefined> {
    try {
      return await (this.#log as IDecisionLog).read<T>(key);
    } catch (cause) {
      throw this.#notOrdered(key, cause);
    }
  }

  /** One comparison, with the same treatment of a log that cannot order. */
  async #order<T>(key: string, expect: T | undefined, next: T): Promise<DecisionOutcome<T>> {
    try {
      return await (this.#log as IDecisionLog).compareAndSet<T>(key, expect, next);
    } catch (cause) {
      throw this.#notOrdered(key, cause);
    }
  }

  /**
   * The error a caller sees when the log refused to order.
   *
   * Only a refusal is translated. A transport failure is the transport's to report, and
   * wrapping it would hide the one detail an operator needs; `E_NOT_ORDERED` is the code
   * an implementation uses for "I am not the place where ordering happens", which is a
   * different sentence and the one a caller can act on.
   */
  #notOrdered(key: string, cause: unknown): unknown {
    if (typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === NOT_ORDERED) {
      return new DecisionNotOrderedError(
        key,
        `this store was asked to order a decision about '${key}' and its log refused: ${refusalText(cause)}`,
        { cause },
      );
    }
    return cause;
  }

  #follow(baseline?: Readonly<Record<string, unknown>>): void {
    if (this.#backend.watch === undefined) return;
    this.#unsubscribe?.();
    // Called through the backend, never as a detached function: a backend is an
    // object with state and `watch` may be a method of it.
    this.#unsubscribe = this.#backend.watch((key, value) => {
      // No echo: the row is written straight into the cell, so the queue cannot grow
      // with the traffic it is trying to carry.
      this.#accept(key, value);
    }, baseline);
  }

  /** Stamp a row this process is about to write, and take responsibility for it. */
  #stamp(key: string): RowStamp {
    const stamp = this.#clock.next();
    this.#stamps.set(key, stamp);
    this.#written.add(key);
    return stamp;
  }

  /**
   * The row to send for a key, as the write that produced it left it.
   *
   * Called when the write is made, not when the write reaches the backend: the stamp and
   * the value are one row, and building them at two moments produces a row no store ever
   * held. The shape that separates them is a write queued here and superseded by a peer
   * before the flush — a queue that re-read the cell would publish the *peer's* value under
   * this store's older stamp, and a reader that never saw the peer's stamp would inherit an
   * order nobody performed.
   */
  #record(key: string, stamp: RowStamp): Record<string, unknown> {
    const envelope = { '$novadb.row': 1 as const, wall: stamp.wall.toString(), logical: stamp.logical, by: stamp.by };
    return this.#local.has(key)
      ? { ...envelope, value: this.#local.get(key) }
      : { ...envelope, deleted: true as const };
  }

  /**
   * Queue one write, as the row it is.
   *
   * Every write goes through here so there is one answer to "what does this write publish",
   * and it is answered before the queue can be overtaken by anything.
   */
  #enqueuePut(key: string, stamp: RowStamp): void {
    const row = this.#record(key, stamp);
    this.#enqueue('put', key, () => this.#backend.put(key, row));
  }

  /**
   * Apply a row from the backend, or refuse it because a greater stamp is held.
   *
   * `#decide` is the whole rule; this is the shape the feed and the loader hand it.
   */
  #accept(key: string, raw: unknown): boolean {
    return this.#decide(decodeRow(key, raw));
  }

  /**
   * Decide one row: apply it, refuse it, and say which.
   *
   * The single procedure both `hydrate` and `adopt` go through. A second one — however
   * similar — would be a second answer to "which of two writes wins", and two answers
   * drift; the symptom is a key that flips between two sites on every tick, which looks
   * like a transport bug and is not.
   *
   * The row is a `StoreRow`, the type a transport already carries, rather than a private
   * shape of this method's own: the decision is about a row, and a type that only exists
   * to be passed here is a second spelling of the same four fields.
   *
   * The refusal is not silence: if the row disagrees with a value this process wrote,
   * two writers wrote one key without seeing each other, and the value that was
   * refused is the only record of it.
   */
  #decide(row: StoreRow): boolean {
    const { key } = row;
    const tombstone = row.deleted || row.value === undefined;
    const held = this.#stamps.get(key);
    const newer = compareRowStamps(row.stamp, held) > 0;
    // A row written before stamps existed, and a key this store has no stamp for: there
    // is nothing to compare, so it is adopted — and any stamped write beats it later.
    const adopt = row.stamp === undefined && held === undefined;

    if (!newer && !adopt) {
      const disagrees = this.#disagrees(key, row, tombstone);
      if (disagrees && held !== undefined) {
        // Read repair. The shared row now holds something this store has already
        // superseded — a peer wrote before it saw the newer row, or a store that was
        // behind re-put an old value. Leaving it there is what makes the *next* reader
        // resurrect it, so the winner is written back. The repair is skipped when the
        // row says the same thing, which is what keeps a backend's echo of this store's
        // own write from starting a repair loop.
        const winner = held;
        this.#enqueuePut(key, winner);
      }
      if (this.#written.has(key) && disagrees) {
        this.#noteConflict(key, 'local', { value: this.#local.get(key), stamp: held }, row);
      }
      return false;
    }

    const displaced = this.#written.has(key) && this.#disagrees(key, row, tombstone);
    const local = { value: this.#local.get(key), stamp: held };
    if (tombstone) this.#local.delete(key);
    else this.#local.set(key, row.value);
    if (row.stamp === undefined) {
      this.#stamps.delete(key);
    } else {
      this.#stamps.set(key, row.stamp);
      // The rule the whole order rests on: the next stamp this store issues is greater
      // than anything it has applied, so its own next write cannot lose to a row it has
      // already seen.
      this.#clock.observe(row.stamp);
    }
    this.#written.delete(key);
    if (displaced) this.#noteConflict(key, 'remote', local, row);
    return true;
  }

  /** Whether an incoming row says something different from what is held. */
  #disagrees(key: string, row: StoreRow, tombstone: boolean): boolean {
    if (!this.#local.has(key)) return !tombstone;
    if (tombstone) return true;
    return !sameValue(this.#local.get(key), row.value);
  }

  #noteConflict(
    key: string,
    resolution: 'local' | 'remote',
    local: { readonly value: unknown; readonly stamp: RowStamp | undefined },
    row: StoreRow,
  ): void {
    const conflict: StoreConflict = {
      key,
      resolution,
      local,
      remote: { value: row.value, stamp: row.stamp },
    };
    // One write is one conflict however often the feed replays it. Comparing against the
    // kept log rather than a second unbounded set is what keeps this bounded too.
    const seen = this.#conflicts.some(
      (kept) =>
        kept.key === key &&
        kept.resolution === resolution &&
        compareRowStamps(kept.remote.stamp, conflict.remote.stamp) === 0,
    );
    if (seen) return;

    this.#conflicts.push(conflict);
    if (this.#conflicts.length > this.#maxConflicts) {
      this.#conflicts.shift();
      this.#conflictsDropped += 1;
    }
    this.#onConflict?.(conflict);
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

/**
 * What a refusal said, whichever shape it was thrown in.
 *
 * An `Error` is the usual case, and a transport written in a hurry throws a plain object
 * with a `message` — which `String(cause)` renders as `[object Object]`, losing the only
 * detail an operator could act on.
 */
function refusalText(cause: object): string {
  if (cause instanceof Error) return cause.message;
  const message = (cause as { message?: unknown }).message;
  return typeof message === 'string' ? message : String(cause);
}
