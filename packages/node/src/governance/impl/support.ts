/**
 * Validation and write-ordering shared by the two registries.
 *
 * Three rules are implemented here rather than in each registry, because all
 * three are about the *declaration* and not about what is being declared: an
 * identifier a URL can carry, a document that survives a restart, and a limit
 * that is a real quantity.
 *
 * @module @agentix-e/db-node/governance
 */

import { GovernanceError } from '../errors.js';

/** A first segment that starts with a letter or digit, then URL-safe characters. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Beyond this a scope path is not a name, it is a payload. */
const MAX_SCOPE_LENGTH = 256;

/** Beyond this a view id is not an identifier either. */
const MAX_VIEW_ID_LENGTH = 128;

/** How deep a policy document may nest before it is refused as a structure, not a policy. */
const MAX_POLICY_DEPTH = 32;

/**
 * Refuse an identifier a path segment cannot carry.
 *
 * The grammar is the one the route can deliver: no `/` (which would be another
 * segment), no leading `.` or `-` (which would look like a relative path in a
 * log), no spaces (which a caller would have to encode, and which no two clients
 * encode the same way). An id that fails here would be storable but unreachable:
 * a view registered as `order items` can never be replaced, because no request
 * can name it.
 */
export function assertIdentifier(value: unknown, subject: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GovernanceError(`${subject} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new GovernanceError(`${subject} "${value}" is longer than ${maxLength} characters`);
  }
  if (!IDENTIFIER.test(value)) {
    throw new GovernanceError(
      `${subject} "${value}" is not an identifier: use letters, digits, dot, underscore, colon or hyphen, ` +
        'and start with a letter or digit, so the name can be addressed by a URL path',
    );
  }
  return value;
}

/** A view id, validated against the path-segment grammar. */
export function assertViewId(value: unknown): string {
  return assertIdentifier(value, 'view id', MAX_VIEW_ID_LENGTH);
}

/**
 * A scope path: identifiers joined by `/`, with no empty segment.
 *
 * `a//b` and `/a` are refused rather than normalised. Normalising would make two
 * spellings of one scope, and then `PUT /control/quotas/a/b` and
 * `PUT /control/quotas//a/b` would be two declarations of the same limits, only
 * one of which a later `GET` would show.
 */
export function assertScope(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GovernanceError('scope must be a non-empty string');
  }
  if (value.length > MAX_SCOPE_LENGTH) {
    throw new GovernanceError(`scope "${value}" is longer than ${MAX_SCOPE_LENGTH} characters`);
  }
  const segments = value.split('/');
  for (const segment of segments) {
    assertIdentifier(segment, `scope "${value}" has a segment`, MAX_VIEW_ID_LENGTH);
  }
  return value;
}

/**
 * The scope itself, then each ancestor, nearest first.
 *
 * `a/b/c` becomes `['a/b/c', 'a/b', 'a']`. This is the order both `resolve` and
 * `admit` need: the first declared entry is the nearest declaration, and every
 * entry after it is a ceiling the subtree still has to respect.
 */
export function ancestorsOf(scope: string): readonly string[] {
  const segments = scope.split('/');
  const out: string[] = [];
  for (let take = segments.length; take > 0; take -= 1) out.push(segments.slice(0, take).join('/'));
  return out;
}

/**
 * Refuse a limit that is not a quantity.
 *
 * Non-negative safe integers only. `-1` is not "unlimited" and `1.5` is not
 * "one and a half units of concurrency"; both would be accepted by arithmetic
 * and then behave in ways no operator intended, and a value above
 * `MAX_SAFE_INTEGER` cannot be counted without losing exactness.
 */
export function assertLimit(value: unknown, field: string, subject: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new GovernanceError(`${subject}: "${field}" must be a non-negative integer, received ${describe(value)}`);
  }
  return value;
}

/**
 * Refuse a policy document that would not come back unchanged.
 *
 * The check is a JSON round-trip with a depth bound, because that is precisely
 * the trip the document is about to take: `put` accepts it, the store writes it,
 * a restart reads it, `list` returns it. Anything that changes on that trip is a
 * policy the operator did not declare:
 *
 *   - a `Date` comes back as a string,
 *   - a function or `undefined` disappears from its key,
 *   - a `BigInt` throws inside `JSON.stringify` *after* the in-memory map was
 *     already updated,
 *   - a cycle is not a document at all.
 *
 * The depth bound is a refusal rather than a guard against a stack overflow:
 * thirty-two levels of nesting in a row filter is already a structure nobody
 * reads, and `JSON.stringify`'s own recursion limit differs between runtimes.
 */
export function assertJsonDocument(value: unknown, subject: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GovernanceError(`${subject}: the policy must be a JSON object, received ${describe(value)}`);
  }
  walk(value, 0, subject, '');
}

function walk(value: unknown, depth: number, subject: string, path: string): void {
  if (depth > MAX_POLICY_DEPTH) {
    throw new GovernanceError(`${subject}: the policy nests more than ${MAX_POLICY_DEPTH} levels deep at "${path}"`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new GovernanceError(`${subject}: the policy holds ${describe(value)} at "${path}", which is not JSON`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      walk(value[index], depth + 1, subject, `${path}[${index}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new GovernanceError(
        `${subject}: the policy holds ${describeClass(value)} at "${path}"; only plain objects survive a restart`,
      );
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      walk(entry, depth + 1, subject, path.length === 0 ? key : `${path}.${key}`);
    }
    return;
  }
  throw new GovernanceError(`${subject}: the policy holds a ${typeof value} at "${path}", which is not JSON`);
}

/** A value as an operator would write it, for a refusal message. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  if (value === undefined) return 'undefined';
  return typeof value;
}

/** What kind of object this is, for a refusal message an operator can act on. */
function describeClass(value: object): string {
  const name = (value.constructor as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' && name.length > 0 ? `a ${name} instance` : 'an instance with no constructor';
}

/** A fresh copy, so no caller holds a reference to what the registry holds. */
export function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Runs writes one at a time, in call order.
 *
 * Two `put` calls that overlap would otherwise race: the first would serialise
 * the map as it looked before the second changed it, and whichever `save`
 * finished last would decide what the node believes after a restart. Serialising
 * costs one promise chain and gives the store a total order, which is the only
 * thing that makes "the last accepted declaration wins" true.
 *
 * A failed write does not poison the chain: the queue continues with the next
 * job, because the failure has already been reported to the caller that caused
 * it, and dropping every later write would turn one bad declaration into a
 * frozen control plane.
 */
export class WriteQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run(work: () => Promise<void>): Promise<void> {
    const job = this.tail.then(work);
    this.tail = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }
}
