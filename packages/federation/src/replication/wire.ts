/**
 * wire — what a peer can say about an object, a number, a clock and an entry,
 * read the same way by every frame family.
 *
 * Why this file exists
 * --------------------
 * Three decoders carried their own copy of "an entry is four strings and a
 * clock": the anti-entropy codec, the bootstrap codec and the heartbeat codec.
 * Each copy was a place where a different subset of the checks had been
 * forgotten, and a mutation run scored all three separately — so a rule stated
 * once was judged three times, and the judgement of one copy said nothing about
 * the other two. The rule lives here now: a frame that refuses a `null` entry in
 * one family refuses it in all of them, and a mutation run has one place to ask
 * instead of three.
 *
 * Why there is no `typeof` before `Number.isInteger`
 * --------------------------------------------------
 * `Number.isInteger` and `Number.isFinite` answer `false` for every non-number,
 * so `typeof value === 'number' && Number.isInteger(value)` states the same rule
 * twice — and the two copies that joined the clauses with `&&` refused a string
 * only because the arithmetic predicate already had. A peer that sends `"5"`
 * for a sequence number is refused by the predicate here, which is the half that
 * cannot be fooled; the `typeof` clause was the half a mutant could remove
 * without changing a single answer.
 */

import type { DataEntry } from './AntiEntropy';

/**
 * True when `value` is an object that can carry named fields.
 *
 * `typeof null` is `"object"`, so this is two clauses in every copy that reads a
 * peer's value: four copies of it stood in the three codecs, and a mutation run
 * scored each one separately. Stated once, it is `false` for a number, a string,
 * `null` and `undefined`, which is what every reader below needs to continue.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * A JSON object, or `null` for anything else.
 *
 * The payload is bytes from a peer this build did not write, so every reader
 * starts here rather than at `JSON.parse`. An empty payload is not a special
 * case: `JSON.parse('')` throws and the catch answers the same `null`, which is
 * why the length check that used to stand in front of the try was a second
 * statement of a rule the try already enforces.
 *
 * An array is refused by name. The field checks every caller performs would
 * refuse one anyway — a page is not a list — but this function's contract is
 * "an object", and a caller that enumerates its keys has no field check to fall
 * back on. The rule is stated here because this is where it is true.
 */
export function readObject(payload: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
    if (!isRecord(parsed) || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** True when `value` is an integer. `Number.isInteger` is the whole predicate. */
export function isInteger(value: unknown): value is number {
  return Number.isInteger(value);
}

/**
 * True when `value` is an integer at or above `min`.
 *
 * One predicate for every count on the wire: a chunk index, a total, a log
 * position, a depth, a sequence number and a leaf count. `min` is what separates
 * them — a sequence starts at one, an index at zero — and keeping the two apart
 * is why the callers pass a number rather than repeating the comparison.
 */
export function isIntegerAtLeast(value: unknown, min: number): value is number {
  return isInteger(value) && value >= min;
}

/**
 * True when `value` is a cursor: a string, or `null` for "from the beginning".
 *
 * A page's cursor has three readers — the type check here, the comparison with
 * the page's last key and the comparison with `null` — and this function is the
 * one that gives the value a type. Written inline it was a clause the suite never
 * distinguished from the comparisons that followed it.
 */
export function isCursor(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/**
 * True when `value` is a finite number.
 *
 * `Infinity` is the value JSON *text* can carry and `JSON.stringify` cannot
 * write: `{"sentAt":1e999}` parses to `Infinity`, and a send time of `Infinity`
 * makes `now - lastSeen > timeout` false for ever, so a peer that became silent
 * is never declared silent. `Number.isFinite` is the whole predicate; a
 * `typeof` clause in front of it only re-states it.
 */
export function isFiniteNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

/** A clock as a peer encodes it, or `null` when any field is not one. */
export function readClock(raw: unknown): DataEntry['hlc'] | null {
  if (!isRecord(raw)) return null;
  const { wallTime, logical, nodeId } = raw;
  if (!isFiniteNumber(wallTime)) return null;
  if (!isInteger(logical)) return null;
  if (typeof nodeId !== 'string') return null;
  return { wallTime, logical, nodeId };
}

/**
 * An entry as a peer encodes it, or `null` when any field is not one.
 *
 * The alternative — filling a missing field with a default — turns a damaged
 * frame into a write: an entry with no clock would be applied at the epoch and
 * lose every comparison it takes part in, which is a value deleted rather than a
 * frame refused.
 */
export function readEntry(raw: unknown): DataEntry | null {
  if (!isRecord(raw)) return null;
  const { key, value, nodeId, hlc: rawClock } = raw;
  if (typeof key !== 'string' || typeof value !== 'string') return null;
  if (typeof nodeId !== 'string') return null;
  const hlc = readClock(rawClock);
  if (!hlc) return null;
  return { key, value, hlc, nodeId };
}
