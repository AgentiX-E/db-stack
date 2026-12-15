/**
 * The replicated register a decision is made against.
 *
 * One instance per replica. It holds the values a set of keys has been ordered to, and
 * it computes the answer to a `cas` from its own state — not from the caller's. That is
 * the difference between an ordered decision and three clients agreeing by luck: two
 * members can propose against the same expectation, both entries commit, and exactly one
 * of them changes the value, on every replica, in the same position.
 *
 * The register is fed by the apply path, never by the client. A member that proposes a
 * decision learns its outcome here, when its own replica applies the entry, so a
 * decision cannot be observed as taken before it is durable.
 *
 * @module consensus/decisions/DecisionRegister
 */

import type { DecisionOutcome } from '@agentix-e/db-extension';

import { decisionPayload, decodeDecision, sameValue, type DecisionCommand } from './DecisionCommand';

/** The part of a committed entry the register reads. */
export interface DecisionEntryView {
  readonly index: number;
  readonly data: Buffer | string;
}

/** A decision waiting for its own entry to be applied. */
export interface PendingDecision<T> {
  readonly outcome: Promise<DecisionOutcome<T>>;
  /**
   * Stop waiting.
   *
   * The promise is left unsettled on purpose. The caller is already on its error path
   * — the propose or the wait failed — and rejecting here would surface as an unhandled
   * rejection inside the handler of the error that caused it, which is a second failure
   * report for one failure.
   */
  abandon(): void;
}

/** What the register has done, for a status endpoint and for a test. */
export interface DecisionRegisterState {
  /** Keys that have been ordered at least once. */
  readonly keys: number;
  /** Highest log index this register has consumed. */
  readonly appliedIndex: number;
  /** Entries that carried the marker and could not be read. */
  readonly discarded: number;
  /** Proposals still waiting for their entry. */
  readonly waiting: number;
}

/** A decision that never got an answer. */
export class DecisionTimeoutError extends Error {
  readonly code = 'E_DECISION_TIMEOUT';

  constructor(
    readonly decisionId: string,
    readonly timeoutMs: number,
  ) {
    super(`no outcome for decision ${decisionId} within ${timeoutMs}ms — the entry may not have been applied here`);
    this.name = 'DecisionTimeoutError';
  }
}

/**
 * The register.
 *
 * Not thread-safe by construction, because it does not have to be: the apply path of a
 * replica is serialised by the group above it, and a register read by two proposals at
 * once only decides who proposed first in the log, which is not a question this class
 * answers.
 */
export class DecisionRegister {
  readonly #values = new Map<string, unknown>();
  readonly #waiters = new Map<string, { settle(outcome: DecisionOutcome<unknown>): void }>();
  #appliedThrough = 0;
  #discarded = 0;

  /**
   * Offer a committed entry to the register.
   *
   * Returns `true` when the entry was a decision and must not reach the engine, `false`
   * when it was an ordinary command. The boolean is the whole integration: a host wraps
   * its apply handler with this call and passes everything else through, and the engine
   * never learns that decisions exist.
   *
   * Determinism is the only requirement. Every replica sees the same entries in the same
   * order and this function depends on nothing else — no clock, no identifier of its own,
   * no I/O — so the answer is the same everywhere without being agreed on separately.
   */
  absorb(entry: DecisionEntryView): boolean {
    // `String` gives a Buffer its text and a string itself: one path, two input types.
    const data = String(entry.data);
    const decoded = decodeDecision(data);
    if (decoded === 'marker') return false;

    // A replay is answered without being counted twice: after a restart Raft hands the
    // register entries it has already consumed, and an entry that was refused once must
    // not read as refused twice in the counters an operator looks at.
    if (entry.index > 0) {
      if (entry.index <= this.#appliedThrough) return true;
      this.#appliedThrough = entry.index;
    }

    if (decoded === 'version' || decoded === 'shape') {
      // It carries the marker, so it is not the engine's; and it cannot be read, so no
      // replica can produce an answer from it. Consuming it keeps every replica in step,
      // and the proposer's wait times out naming the decision — the only place the truth
      // about who asked is still available.
      this.#discarded += 1;
      return true;
    }

    this.#settle(decoded);
    return true;
  }

  /**
   * Offer a proposed payload, for a host whose apply handler receives the JSON the
   * consensus layer wrote rather than an `ApplyEntry`.
   *
   * The unwrapping is not a guess: the wrapper is recognised by the entry type the client
   * half proposes under, and anything else is left alone — an engine's own command that
   * happens to carry a `data` field is still the engine's.
   */
  absorbProposed(proposed: string, index: number): boolean {
    const inner = decisionPayload(proposed);
    return inner !== null && this.absorb({ index, data: inner });
  }

  /** Wait for the outcome of a decision this member is about to propose. */
  expect<T>(id: string, timeoutMs: number): PendingDecision<T> {
    // The executor runs synchronously, so both handles exist before anything can call
    // them; there is no window in which a caller sees an unassigned one.
    let settle!: (outcome: DecisionOutcome<T>) => void;
    let fail!: (error: Error) => void;
    const outcome = new Promise<DecisionOutcome<T>>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const timer = setTimeout(() => {
      this.#waiters.delete(id);
      fail(new DecisionTimeoutError(id, timeoutMs));
    }, timeoutMs);
    // A pending decision must not hold the process open: the timer ends a wait, it does
    // not keep a node alive.
    timer.unref();
    const release = (): void => clearTimeout(timer);
    this.#waiters.set(id, {
      settle: (settled) => {
        release();
        // The register holds one answer per entry; the type parameter is the caller's
        // reading of it, not a second value.
        settle(settled as DecisionOutcome<T>);
      },
    });
    return {
      outcome,
      abandon: () => {
        this.#waiters.delete(id);
        release();
      },
    };
  }

  /** The value this replica has ordered for a key, as of its last applied entry. */
  value(key: string): unknown {
    return this.#values.get(key);
  }

  /** What the register has consumed. */
  state(): DecisionRegisterState {
    return {
      keys: this.#values.size,
      appliedIndex: this.#appliedThrough,
      discarded: this.#discarded,
      waiting: this.#waiters.size,
    };
  }

  /**
   * The register as bytes, for a snapshot that will outlive the log.
   *
   * Without this the register would be a function of a log that Raft is allowed to
   * compact: a node that installs a snapshot would come back with no values, and the next
   * first decision on a key would compare against `undefined` and take a budget that was
   * already spent. The register therefore travels with whatever the engine serialises.
   */
  encode(): string {
    return JSON.stringify({ version: 1, values: [...this.#values.entries()] });
  }

  /** Replace the register with a snapshot's contents. */
  decode(encoded: string): void {
    const parsed: unknown = JSON.parse(encoded);
    if (parsed === null || typeof parsed !== 'object') throw new Error('decision snapshot: not an object');
    const record = parsed as { version?: unknown; values?: unknown };
    if (record.version !== 1) throw new Error(`decision snapshot: unsupported version ${String(record.version)}`);
    if (!Array.isArray(record.values)) throw new Error('decision snapshot: values is not an array');
    const restored = new Map<string, unknown>();
    for (const pair of record.values) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
        throw new Error('decision snapshot: values holds an entry that is not [key, value]');
      }
      restored.set(pair[0], pair[1]);
    }
    this.#values.clear();
    for (const [key, value] of restored) this.#values.set(key, value);
  }

  /** Decide one entry and hand the answer to its waiter, if this member has one. */
  #settle(command: DecisionCommand): void {
    // `attempts` is one because the log compares once, at this position. A caller that
    // loses the race asks again, and the store above counts those retries; counting them
    // here as well would report a contention that the log itself never saw.
    const outcome: DecisionOutcome<unknown> =
      command.op === 'read'
        ? { applied: true, value: this.#values.get(command.key), attempts: 1 }
        : this.#compareAndSet(command);
    const waiter = this.#waiters.get(command.id);
    if (waiter === undefined) return;
    this.#waiters.delete(command.id);
    waiter.settle(outcome);
  }

  #compareAndSet(command: DecisionCommand): DecisionOutcome<unknown> {
    const current = this.#values.get(command.key);
    // `expectPresent` is what separates "expect the key to be absent" from "expect the
    // key to hold null". Both are decisions; only one of them is a first write.
    const matches = command.expectPresent ? sameValue(current, command.expect) : current === undefined;
    if (!matches) return { applied: false, value: current, attempts: 1 };
    this.#values.set(command.key, command.next);
    return { applied: true, value: command.next, attempts: 1 };
  }
}
