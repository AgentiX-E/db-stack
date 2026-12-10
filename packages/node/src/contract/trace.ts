/**
 * The decision trace — the last N decisions this process made, and how to read them.
 *
 * A decision id is only useful if someone kept the decision it identifies. `/verify`
 * let two hosts compare ids, and `/control/decisions` is what turns that comparison
 * into a diagnosis: the refusing host can be asked *why*, with the candidate set it
 * ranked, the priority each candidate was given and the key that separated them.
 *
 * The buffer is bounded on purpose. An unbounded trace is a memory leak that only
 * appears in the deployments long enough to need it, and a decision is diagnostic
 * evidence with a short useful life — the deployment it describes has usually changed
 * by the time a reader asks about a thousand of them. What the buffer drops, it counts
 * (`dropped`), because "the decision you are asking about is older than this buffer" is
 * a different answer from "no such decision", and a reader acts on them differently.
 *
 * The ordinal is assigned here and never derived from a clock: ids are compared across
 * hosts, and a timestamp would make two identical traces differ.
 *
 * @module @agentix-e/db-node/contract
 */

import type { Decision } from '@agentix-e/db-specs';

/** One recorded decision, with the token it was made for. */
export interface TraceEntry {
  /** 1-based position in this process's sequence; stable for the life of the buffer. */
  readonly ordinal: number;
  /** The interface token the decision was made for, e.g. `health.probe`. */
  readonly token: string;
  readonly decision: Decision;
}

/** The default number of decisions a trace keeps. */
export const DEFAULT_TRACE_CAPACITY = 128;

/** The largest page a caller may ask for, so one request cannot ask for everything. */
export const MAX_TRACE_PAGE = 500;

/**
 * A bounded, insertion-ordered record of decisions.
 *
 * `recent()` answers "what just happened", newest first — the direction an operator
 * reads a log. `since()` answers "what happened after the cursor I last saw", oldest
 * first, which is what a follower needs: paging backwards through a log reverses the
 * narrative and loses the ordering the trace exists to preserve.
 */
export class DecisionTrace {
  private readonly entries: TraceEntry[] = [];

  private nextOrdinal = 1;

  private droppedCount = 0;

  constructor(private readonly capacity: number = DEFAULT_TRACE_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError('a decision trace keeps a positive whole number of decisions');
    }
  }

  /** Record one decision. Returns the entry, so a caller can print its ordinal. */
  record(token: string, decision: Decision): TraceEntry {
    const entry: TraceEntry = { ordinal: this.nextOrdinal, token, decision };
    this.nextOrdinal += 1;
    this.entries.push(entry);
    while (this.entries.length > this.capacity) {
      this.entries.shift();
      this.droppedCount += 1;
    }
    return entry;
  }

  /** The newest `limit` decisions, newest first. */
  recent(limit: number = this.entries.length): readonly TraceEntry[] {
    const page = Math.min(Math.max(1, Math.trunc(limit)), MAX_TRACE_PAGE);
    return [...this.entries].reverse().slice(0, page);
  }

  /** Decisions with an ordinal strictly greater than `cursor`, oldest first. */
  since(cursor: number, limit: number = this.entries.length): readonly TraceEntry[] {
    const page = Math.min(Math.max(1, Math.trunc(limit)), MAX_TRACE_PAGE);
    return this.entries.filter((entry) => entry.ordinal > cursor).slice(0, page);
  }

  /** One decision by its deterministic id, or `null`. */
  get(decisionId: string): TraceEntry | null {
    return this.entries.find((entry) => entry.decision.decisionId === decisionId) ?? null;
  }

  /** How many decisions are held. */
  get size(): number {
    return this.entries.length;
  }

  /** How many decisions fell out of the buffer. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** How many decisions the buffer holds at most. */
  get limit(): number {
    return this.capacity;
  }

  /** The highest ordinal recorded, or `0` when nothing has been. */
  get lastOrdinal(): number {
    return this.nextOrdinal - 1;
  }
}
