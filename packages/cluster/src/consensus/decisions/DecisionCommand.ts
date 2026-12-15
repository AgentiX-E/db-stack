/**
 * The wire form of a decision, and the equality a decision is made with.
 *
 * A decision travels as an ordinary replicated log entry. That is the whole point: the
 * comparison happens once, at a position in the log, and every replica computes the same
 * answer from the same state. A client that read, compared in its own process and then
 * wrote would be doing the same thing three times and calling it atomicity.
 *
 * Nothing here knows what a key means. A key is a string, a value is JSON, and the entry
 * is opaque to the engine — which is why the same register works over any storage the
 * group replicates.
 *
 * @module consensus/decisions/DecisionCommand
 */

/** Marks an entry as a decision rather than an engine command. */
export const DECISION_MARKER = '__dbDecision';

/** Envelope version. Bumped only for a layout change that older readers cannot parse. */
export const DECISION_VERSION = 1;

/**
 * The entry type a decision is proposed with.
 *
 * `type` is carried through the outbox so a CDC consumer can filter; a decision is not a
 * data change, and a consumer that replays every entry into a remote engine must be able
 * to skip these by reading a field rather than by parsing the payload.
 */
export const DECISION_ENTRY_TYPE = 'extension-decision';

/** `read` observes; `cas` orders. */
export type DecisionOperation = 'read' | 'cas';

/**
 * One decision, as it is written to the log.
 *
 * `expectPresent` is explicit because JSON cannot tell an absent field from one whose
 * value is `undefined`. The contract's rule — a missing key compares against `undefined`
 * — would otherwise turn every first decision into a comparison against `null`, which is
 * a different value and a different answer.
 */
export interface DecisionCommand {
  readonly id: string;
  readonly op: DecisionOperation;
  readonly key: string;
  /** True when the caller named an expected value, including `null`. */
  readonly expectPresent: boolean;
  readonly expect?: unknown;
  readonly next?: unknown;
}

/**
 * Canonical JSON for equality.
 *
 * Object key order is not part of a value, but `JSON.stringify` treats it as if it were:
 * `{a:1,b:2}` and `{b:2,a:1}` are the same row and different strings. A CAS that compared
 * strings would refuse a write that matches, and the caller would see a conflict that
 * does not exist. Sorting is applied at every depth, because a nested row has the same
 * problem one level down.
 */
export function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`);
  return `{${fields.join(',')}}`;
}

/** Whether two decision values are the same value. */
export function sameValue(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right);
}

/** The entry payload for a decision. */
export function encodeDecision(command: DecisionCommand): string {
  return JSON.stringify({
    [DECISION_MARKER]: DECISION_VERSION,
    id: command.id,
    op: command.op,
    key: command.key,
    expectPresent: command.expectPresent,
    ...(command.expectPresent ? { expect: command.expect } : {}),
    // JSON.stringify omits an undefined value, which is exactly the shape a read has.
    next: command.next,
  });
}

/**
 * The decision envelope inside a proposed entry, for a host whose apply handler is handed
 * the payload consensus proposed rather than an `ApplyEntry`.
 *
 * A group decodes the entry before the application sees it, so `DecisionReplica` receives
 * the inner data. A host driving the adapter directly is handed the proposed JSON — the
 * wrapper with `msgId`, `command` and `data` — and would otherwise have to know that the
 * envelope is one level down. That knowledge belongs here, next to the format, rather than
 * in every such host.
 */
export function decisionPayload(proposed: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(proposed);
  } catch {
    return null;
  }
  // JSON yields objects, arrays, strings, numbers, booleans or null. Arrays and null
  // are not envelopes; reading a property from any remaining primitive yields undefined.
  if (parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.command !== DECISION_ENTRY_TYPE && record.type !== DECISION_ENTRY_TYPE) return null;
  return typeof record.data === 'string' ? record.data : null;
}

/** Why an entry that carries the marker was not a decision after all. */
export type DecisionDecodeFailure = 'marker' | 'version' | 'shape';

/**
 * Read a decision back, or say why the entry is not one.
 *
 * The two answers are deliberately different. A payload with no marker is an ordinary
 * engine command and belongs to the engine; a payload *with* the marker but a shape this
 * reader cannot honour is a decision that has been corrupted or written by a version this
 * build does not know. Passing the second to the engine would hand SQL parsing a decision
 * envelope; the register consumes it, counts it, and lets the proposer time out naming
 * the entry — which is the only place the truth is still available.
 */
export function decodeDecision(data: string): DecisionCommand | DecisionDecodeFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return 'marker';
  }
  if (parsed === null || Array.isArray(parsed)) return 'marker';
  const record = parsed as Record<string, unknown>;
  const marker = record[DECISION_MARKER];
  if (marker === undefined) return 'marker';
  if (marker !== DECISION_VERSION) return 'version';
  const { id, op, key } = record;
  if (typeof id !== 'string' || (op !== 'read' && op !== 'cas') || typeof key !== 'string') return 'shape';
  const expectPresent = record.expectPresent === true;
  if (expectPresent && !('expect' in record)) return 'shape';
  if (op === 'cas' && !('next' in record)) return 'shape';
  return {
    id,
    op,
    key,
    expectPresent,
    expect: record.expect,
    next: record.next,
  };
}
