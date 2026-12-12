/**
 * The wire half: one site's decision log, asked from another datacenter.
 *
 * The transport is the deployment's — mutual TLS over TCP, an HTTP gateway, a message bus —
 * and this class is everything above it that must not vary: what a question looks like, what
 * an answer means, and what is refused. That split is deliberate. A transport that had to
 * get the payload right would get it right in one deployment and wrong in the next, and the
 * two places the mistakes land are the two this file exists to close:
 *
 *   **Absence is not `null`.** `JSON.stringify(undefined)` is `undefined`, so a decision on a
 *   key that has never been written loses its expectation in every encoding that does not
 *   state it. `expectPresent` is that statement: `false` means "the log holds nothing for
 *   this key", and a log that compares it against `null` refuses the *first* decision on a
 *   key — which is the decision a budget makes.
 *
 *   **A lost comparison answers with the winner.** "Answer with the committed value" is the
 *   remedy in the issue, and it is half the rule: the error path has to answer too. The reply
 *   therefore states what the log holds on both branches — `valuePresent` plus `value` — and a
 *   reply that omits the statement is refused here rather than becoming `undefined` and a
 *   retry against nothing. A comparison may be lost to *absence* (two callers creating one
 *   key), and `valuePresent: false` is how the sender says so; an omitted field cannot.
 *
 * A malformed reply is a wire fault, not a refusal to order, and it gets its own code. A
 * caller that retried it as `E_NOT_ORDERED` would retry a bug forever.
 *
 * @module decisions/RemoteDecisionLog
 */

import type { DecisionOutcome, IDecisionLog } from '@agentix-e/db-extension';

/** The code a malformed or incomplete reply carries. Distinct from a refusal to order. */
export const DECISION_WIRE_ERROR = 'E_DECISION_WIRE';

/**
 * A reply that does not say what the contract says.
 *
 * The message names the field, because the operator's next step is to look at the process
 * that produced it, and "malformed reply" does not say which of two processes to open.
 */
export class DecisionWireError extends Error {
  /** The code a transport's logs and a suite both grep for. */
  readonly code = DECISION_WIRE_ERROR;

  constructor(message: string, options?: { cause?: unknown }) {
    super(`${DECISION_WIRE_ERROR}: ${message}`, options);
    this.name = 'DecisionWireError';
  }
}

/** A read, as it travels. */
export interface DecisionReadRequest {
  readonly op: 'read';
  readonly key: string;
}

/**
 * A comparison, as it travels.
 *
 * `expectPresent` is required rather than optional-with-a-default: a sender that forgot it
 * would be a sender whose first decision on a key silently compares against a value it never
 * held, and the default would have to be one of the two answers — either of which is wrong
 * for the other case.
 */
export interface DecisionCasRequest {
  readonly op: 'cas';
  readonly key: string;
  readonly expectPresent: boolean;
  /** Omitted exactly when `expectPresent` is `false`. A held `null` travels as `null`. */
  readonly expect?: unknown;
  readonly next: unknown;
}

export type DecisionRequest = DecisionReadRequest | DecisionCasRequest;

/** A read answered: whether the log holds anything for the key, and what. */
export interface DecisionReadReply {
  readonly found: boolean;
  /** Present when `found`; a held `null` is present and `null`. */
  readonly value?: unknown;
}

/** A comparison answered: whether this caller's value won, and what the log holds now. */
export interface DecisionCasReply {
  readonly applied: boolean;
  /**
   * Whether the log holds anything after the comparison.
   *
   * Required, and the mirror of `expectPresent` on the way out. A lost comparison can lose
   * to *nothing* — two callers race to create a key and one of them finds it absent — and
   * "the log holds nothing" has no JSON spelling: an omitted field and a field set to
   * `undefined` are the same six bytes on the wire. Stating presence is the only way the
   * retry computes against absence instead of against the word `null`.
   */
  readonly valuePresent: boolean;
  /** The committed value — `next` when applied, the winner (or nothing) when not. */
  readonly value?: unknown;
  /** Comparisons this caller's proposal took. Defaults to one when the site does not say. */
  readonly attempts?: number;
}

/**
 * The one call the routing layer makes on the wire, and the whole of what it needs.
 *
 * The transport owns framing, authentication and reachability; its rejections are the
 * "cannot reach that site" facts that {@link import('./RoutedDecisionLog').RoutedDecisionLog}
 * turns into `E_NOT_ORDERED`. Returning `unknown` is the contract, not laziness: a transport
 * that parsed and typed its own replies could not be refused here, and this class is the
 * place where "the site answered something that is not an answer" has to be caught.
 *
 * It must also **reject** whatever is not an answer. A transport that handed back an error
 * body as though it were a reply would make a refusal indistinguishable from a wire fault, and
 * the caller would then retry a bug instead of retrying the site. The status code is the
 * transport's to read; interpreting the body is this class's.
 */
export interface DecisionTransport {
  call(site: string, request: DecisionRequest): Promise<unknown>;
}

/** `value` is present, whatever it is — `undefined` is absent from JSON, `null` is a value. */
function hasValue(reply: Record<string, unknown>): boolean {
  return 'value' in reply;
}

function asRecord(reply: unknown, what: string): Record<string, unknown> {
  if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
    // `JSON.stringify(undefined)` is `undefined`, and a template renders that as the word —
    // which is more useful than an empty line where the offending value was.
    throw new DecisionWireError(`${what} reply is not an object: ${JSON.stringify(reply)}`);
  }
  return reply as Record<string, unknown>;
}

/** A read reply, validated. */
export function decodeDecisionReadReply(reply: unknown): DecisionReadReply {
  const record = asRecord(reply, 'read');
  if (typeof record.found !== 'boolean') {
    throw new DecisionWireError(`read reply has no boolean 'found' (got ${JSON.stringify(record.found)})`);
  }
  if (record.found === false) return { found: false };
  if (!hasValue(record)) {
    // A log cannot hold `undefined` — `undefined` *is* absence on this port — so "found" with
    // no value is a reply that lost a field, not a log holding nothing.
    throw new DecisionWireError("read reply says 'found: true' and carries no 'value'");
  }
  return { found: true, value: record.value };
}

/** A comparison reply, validated. */
export function decodeDecisionCasReply(reply: unknown): DecisionCasReply {
  const record = asRecord(reply, 'cas');
  if (typeof record.applied !== 'boolean') {
    throw new DecisionWireError(`cas reply has no boolean 'applied' (got ${JSON.stringify(record.applied)})`);
  }
  if (typeof record.valuePresent !== 'boolean') {
    // Not inferable from `'value' in reply`: the whole point of the field is that absence is
    // a fact the sender states, because JSON cannot state it by leaving the field out.
    throw new DecisionWireError(`cas reply has no boolean 'valuePresent' (got ${JSON.stringify(record.valuePresent)})`);
  }
  // Both branches need the answer: the winner when the comparison was lost, and the value
  // that was written when it was won. A reply without it would make the retry compute
  // against `undefined`, which is a fresh budget.
  if (record.valuePresent && !hasValue(record)) {
    throw new DecisionWireError("cas reply says 'valuePresent: true' and carries no 'value'");
  }
  if (!record.valuePresent && hasValue(record)) {
    throw new DecisionWireError("cas reply says 'valuePresent: false' and carries a 'value'");
  }
  // The `typeof` clause narrows `record.attempts` to a number; `Number.isInteger` alone
  // cannot, because it takes `unknown`. It is also a second statement of a rule the integer
  // check already makes for every non-number — a mutant that deletes it survives, and that
  // survivor is a duplicate clause rather than a missing test.
  if (
    record.attempts !== undefined &&
    (typeof record.attempts !== 'number' || !Number.isInteger(record.attempts) || record.attempts < 1)
  ) {
    throw new DecisionWireError(`cas reply has a non-positive integer 'attempts': ${JSON.stringify(record.attempts)}`);
  }
  return {
    applied: record.applied,
    valuePresent: record.valuePresent,
    ...(record.valuePresent ? { value: record.value } : {}),
    ...(record.attempts === undefined ? {} : { attempts: record.attempts }),
  };
}

/**
 * One site's log, over a transport.
 *
 * The link is bound to a site rather than taking one per call: a link that could be asked
 * about any site would be a link whose caller can route a key by accident, and the ring is
 * the only place ownership is decided.
 */
export class RemoteDecisionLog implements IDecisionLog {
  readonly #transport: DecisionTransport;
  readonly #site: string;

  constructor(transport: DecisionTransport, site: string) {
    this.#transport = transport;
    this.#site = site;
  }

  /** The site this link reaches. On the instance so a refusal can name it without a lookup. */
  get site(): string {
    return this.#site;
  }

  async read<T>(key: string): Promise<T | undefined> {
    const reply = decodeDecisionReadReply(
      await this.#transport.call(this.#site, { op: 'read', key } satisfies DecisionReadRequest),
    );
    return reply.found ? (reply.value as T) : undefined;
  }

  async compareAndSet<T>(key: string, expect: T | undefined, next: T): Promise<DecisionOutcome<T>> {
    // The branch is the whole encoding of "absent" versus "null", and it is written once
    // here so no caller has to remember it.
    const request: DecisionCasRequest =
      expect === undefined
        ? { op: 'cas', key, expectPresent: false, next }
        : { op: 'cas', key, expectPresent: true, expect, next };
    const reply = decodeDecisionCasReply(await this.#transport.call(this.#site, request));
    return {
      applied: reply.applied,
      value: reply.valuePresent ? (reply.value as T) : undefined,
      attempts: reply.attempts ?? 1,
    };
  }
}
