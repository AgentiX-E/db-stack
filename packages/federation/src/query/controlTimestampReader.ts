/**
 * The reader a host no longer has to write: a member's status page, reduced to a fact.
 *
 * `bounded_stale` needs a member's closed timestamp, and the only place a federation can
 * get one is that member's control plane — `GroupSummary.closedTimestamp` on the document
 * `@agentix-e/db-node/control` declares (C-02). Between that field and a
 * `ClosedTimestampReader` sat a parse: which group row, which fields, whose clock becomes
 * `observedAt`, and what an unrecognised document means. It is small, it is the same in
 * every deployment, and it was written three times inside this repository before it was
 * written here — by IT-287's suite, by IT-289's, and by S62's, each slightly differently.
 *
 * **Why a port and not a URL.** Addresses, TLS, authentication and retry are deployment
 * facts that this package must not pretend to know; the *shape* of the page is the
 * contract. So the port is one question — "what did this member answer?" — and this file
 * owns everything after the bytes have arrived, which is the part that must not drift
 * between deployments.
 *
 * **The three answers, and why one of them throws.** A page that is not a status document
 * is a refusal (`E_CONTROL_PAGE_UNRECOGNIZED`) because the alternative is worse: treated
 * as "nothing to prove", a wrong URL or a load balancer's error page becomes a member that
 * looks merely behind, and the read is refused for staleness forever with nothing in the
 * report pointing at the actual fault. This is the same lesson as issue #8, one layer up.
 * A page that *is* a status document and carries no row for the group is `null` — the
 * documented "answered, cannot prove" — and the router names that member as blocked.
 *
 * **What it does not do.** It does not validate the numbers. `ClosedTimestampLedger`
 * owns the shape of a fact and reports a malformed one as `rejected`, with the field; a
 * second validator here would be a second definition of a fact, and the first one to
 * drift would be whichever a test does not run. It also does not choose a node: which box
 * answers for a member — the leader, a follower, a read replica — is a routing decision
 * the deployment already made, and passing a follower's page is how a fact that a
 * follower can actually defend is obtained.
 *
 * @module @agentix-e/db-federation/impl
 */

import type { ClosedTimestampFact, ClosedTimestampReader } from './ClosedTimestampLedger.js';

/**
 * One member's control page, as the transport that reached it delivered it.
 *
 * The answer is the parsed JSON of `GET /control/status`, untyped on purpose: a
 * deployment may front its control plane with a proxy that rewrites, and a port that
 * insisted on `GroupSummary[]` would be checked by the compiler at exactly the boundary
 * where nothing checks anything at runtime.
 */
export interface MemberStatusPort {
  /** The status document of the node that answers for `member`. May throw, or reject. */
  status(member: string): Promise<unknown>;
}

/** The two refusals this reader can raise, and nothing else. */
export type ControlTimestampRefusalCode = 'E_CONTROL_PAGE_UNRECOGNIZED' | 'E_GROUP_AMBIGUOUS';

/**
 * A page this reader will not read a fact out of.
 *
 * Thrown rather than returned as `null`: `refresh` records a throw as one node's `failed`
 * entry and keeps going, which is the reporting an operator needs when a member is
 * pointed at the wrong endpoint. The `code` is stable for a caller that logs it; the
 * message names the member and the field, for the caller that reads it.
 */
export class ControlTimestampRefusal extends Error {
  readonly code: ControlTimestampRefusalCode;

  constructor(code: ControlTimestampRefusalCode, message: string) {
    super(message);
    this.name = 'ControlTimestampRefusal';
    this.code = code;
  }
}

export interface ControlTimestampReaderOptions {
  /**
   * The group whose row answers for this member.
   *
   * Given when a node hosts more than one group, which is the normal case for a cluster
   * that serves several shards. Matched after `String(...)`, because a control plane on
   * the wire numbers its groups and a configuration names them.
   */
  readonly groupId?: string;
  /** The clock `observedAt` is taken from. Defaults to `Date.now`. */
  readonly now?: () => number;
}

interface GroupRow {
  readonly groupId?: unknown;
  readonly closedTimestamp?: unknown;
}

/** A document that is not an object cannot be a status page, and saying so is the point. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unrecognized(member: string, detail: string): ControlTimestampRefusal {
  return new ControlTimestampRefusal(
    'E_CONTROL_PAGE_UNRECOGNIZED',
    `the status document for member ${JSON.stringify(member)} ${detail}; this reader reads the ` +
      `groups[] array of GET /control/status (C-02)`,
  );
}

/** The rows of a page, refusing anything that is not a status document. */
function groupsOf(member: string, document: unknown): readonly GroupRow[] {
  if (!isObject(document)) throw unrecognized(member, 'is not a JSON object');
  const groups = document['groups'];
  if (!Array.isArray(groups)) throw unrecognized(member, 'has no groups[] array');
  for (const row of groups) {
    if (!isObject(row)) throw unrecognized(member, 'has a groups[] entry that is not an object');
  }
  return groups as readonly GroupRow[];
}

/**
 * The row that answers for this member, or `null` when the page carries none.
 *
 * Ambiguity is a refusal, not a guess: a node hosting three groups has three rows, and
 * returning the first would report one shard's freshness as another's — the kind of
 * answer that is wrong only for the queries nobody watches.
 */
function rowFor(member: string, groups: readonly GroupRow[], groupId: string | undefined): GroupRow | null {
  if (groupId !== undefined) {
    return groups.find((row) => String(row.groupId) === groupId) ?? null;
  }
  if (groups.length === 1) return groups[0]!;
  if (groups.length === 0) return null;
  throw new ControlTimestampRefusal(
    'E_GROUP_AMBIGUOUS',
    `member ${JSON.stringify(member)} hosts ${groups.length} groups and no groupId was configured, so ` +
      `which one speaks for the member is unknown`,
  );
}

/**
 * A `ClosedTimestampReader` over any member that publishes the control contract.
 *
 * ```ts
 * const reader = controlTimestampReader({
 *   status: async (member) => {
 *     const response = await fetch(`https://${member}:9600/control/status`);
 *     return response.json();
 *   },
 * }, { groupId: '7' });
 * ```
 *
 * `observedAt` is stamped when the document arrives, from this process's clock: the age a
 * router can act on is its own age for the evidence, and the member's own instant is
 * already inside `closedTs` minus `marginMs`.
 */
export function controlTimestampReader(
  port: MemberStatusPort,
  options: ControlTimestampReaderOptions = {},
): ClosedTimestampReader {
  const now = options.now ?? Date.now;
  const groupId = options.groupId;

  return async (member: string): Promise<ClosedTimestampFact | null> => {
    const groups = groupsOf(member, await port.status(member));
    const row = rowFor(member, groups, groupId);
    // The member answered about itself and has nothing to say for this group: no row, or a
    // row without a proof. Both are the documented `null` — "answered, cannot prove" — and
    // both leave the router naming the member rather than the round failing.
    if (row === null) return null;
    const stated = row.closedTimestamp;
    if (stated === undefined) return null;
    if (!isObject(stated)) {
      throw unrecognized(member, 'carries a closedTimestamp that is not an object');
    }

    // Field by field, unchecked: the ledger decides whether these four numbers are a fact,
    // and reports the one that is not as `rejected` with its name. `closedTs` and the rest
    // are read through the fact's own type, so a page that states a string reaches the
    // ledger as a string and is refused there rather than made into `0` here.
    const fact = {
      nodeId: member,
      closedTs: stated['closedTs'],
      closedIndex: stated['closedIndex'],
      observedAt: now(),
      marginMs: stated['marginMs'],
    } as ClosedTimestampFact;
    return fact;
  };
}
