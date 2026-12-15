/**
 * The site half: a decision log that routes a key to the datacenter that owns it.
 *
 * `IDecisionLog` is a port with two calls, and a federation is the case that makes its
 * shape matter. A budget is not a row any site may decide alone: if `dc-b` orders a grant
 * against its own copy of the budget, the deployment has two orders and no reconciliation
 * between them. So every site asks the *owner* — one place, one order — and the only thing
 * that may travel is the question.
 *
 * Three rules, and each one is a defect when left out:
 *
 *   1. **Ownership is a function of the key and the site list, nothing else.** Two members
 *      that compute different owners for the same key produce two orders for one budget.
 *      {@link RingDecisionSites} sorts the ring for exactly that reason: a deployment that
 *      lists `['dc-b', 'dc-a']` must not route where one that lists `['dc-a', 'dc-b']` does
 *      not.
 *   2. **An unreachable owner is a refusal, not a local decision.** The tempting fallback —
 *      decide here while the owner is down — is the 180 this stack exists to prevent,
 *      arriving during an incident when nobody is watching. The request fails with
 *      `E_NOT_ORDERED` and names the site, because "retry where ordering happens" is
 *      actionable and "something went wrong" is not.
 *   3. **The owner answers with what its log decided.** A failed comparison carries the
 *      committed value, so a caller retries against the truth rather than its own proposal.
 *      The routed log does not reinterpret that answer; {@link RemoteDecisionLog} preserves
 *      it across the wire, and `MirroredStore.decide` retries on it.
 *
 * What this does not do is replicate the log. Each site's log is authoritative for the keys
 * the ring assigns it, and a key's history lives where it was decided. Moving ownership — a
 * site added, a site retired — is a migration, and a migration that copies a budget is a
 * migration that has to say what happens to grants in flight. That is a separate answer and
 * this module does not pretend to have it: a ring change here changes *where new decisions
 * are asked*, and a deployment that changes the ring while one is in flight must drain
 * first.
 *
 * @module decisions/RoutedDecisionLog
 */

import type { DecisionOutcome, IDecisionLog } from '@agentix-e/db-extension';

/** The contract's refusal code. Spelled once, asserted by name in the suites. */
export const NOT_ORDERED = 'E_NOT_ORDERED';

/**
 * This member cannot have the decision ordered where it belongs, and says where.
 *
 * One class rather than two — "the site is down" and "the site refused" have the same
 * answer for the caller (retry there, or refuse the decision) and different diagnoses for
 * the operator, which is what `cause` is for. `site` is on the error rather than inside the
 * message because a retry loop wants to read it, and parsing prose is not reading.
 */
export class DecisionNotOrderedAtSiteError extends Error {
  /** The code the store, the extension and the operator all grep for. */
  readonly code = NOT_ORDERED;

  constructor(
    /** The key whose owner could not order this decision. */
    readonly key: string,
    /** The site the ring names as owner. Named even when it was never reached. */
    readonly site: string,
    options?: { cause?: unknown },
  ) {
    const because = describeCause(options?.cause);
    super(`not ordered: site '${site}' owns '${key}' and did not answer${because}`, options);
    this.name = 'DecisionNotOrderedAtSiteError';
  }
}

/**
 * What a cause says, in one clause.
 *
 * Three cases, because a transport is free to throw all three and the operator needs to see
 * whichever one happened: nothing at all (no route was held), something that carries a
 * message, and something that does not — some transports reject with the frame they failed on
 * rather than an `Error`, and `String(that)` is `[object Object]`, which explains nothing.
 * An `Error` is the second case, which is why it has no branch of its own.
 */
function describeCause(cause: unknown): string {
  if (cause === undefined) return ': this member holds no route to it';
  // One clause for an `Error` and for a thrown frame object, because they answer the same
  // question — what does it say. `cause !== null` is load-bearing rather than defensive:
  // `typeof null` is `'object'`, and reading `message` from it throws inside an error
  // constructor, which turns a refusal into a `TypeError` at the moment it is reported.
  // The property read works on primitives too (it answers `undefined`), so a `typeof`
  // guard in front of it would state a rule the `typeof message === 'string'` check
  // already answers for every non-object.
  if (cause !== null && typeof (cause as { message?: unknown }).message === 'string') {
    return `: ${(cause as { message: string }).message}`;
  }
  return `: ${String(cause)}`;
}

/**
 * Where a key is decided, and how this member reaches that place.
 *
 * Two calls rather than one `logFor(key)` because they answer different questions and fail
 * differently: `siteOf` is pure placement — a disagreement there is a configuration fault,
 * while `linkFor` returning `undefined` is a *reachability* fact that changes during an
 * incident and must not change placement. Collapsing them into one call would let a member
 * whose route is down compute a different owner.
 *
 * A deployment supplies this; the package supplies {@link RingDecisionSites} for the common
 * case and nothing that reads a config file, because where a site is and how to reach it is
 * the deployment's knowledge, not the library's.
 */
export interface DecisionSiteDirectory {
  /** The site that orders decisions for `key`. Must be a pure function of the key. */
  siteOf(key: string): string;
  /**
   * This member's log at `site`, or `undefined` when it has no route to it right now.
   *
   * `undefined` is a refusal to *ask*, never a licence to decide locally: the routed log
   * turns it into `E_NOT_ORDERED` naming the site.
   */
  linkFor(site: string): IDecisionLog | undefined;
}

/**
 * FNV-1a over the UTF-8 bytes of a key, as an unsigned 32-bit integer.
 *
 * Not a cryptographic hash and deliberately so: this decides placement, not security, and
 * the property that matters is that it is stable across processes, platforms and Node
 * versions. `charCodeAt` rather than `codePointAt` because a key is bytes on the wire in
 * every case that reaches here, and hashing UTF-16 units would give two machines different
 * owners for a key containing an astral character.
 */
/** UTF-8, once. A `TextEncoder` per call would allocate for a hash that is asked per request. */
const UTF8 = new TextEncoder();

export function decisionRingIndex(key: string, ringSize: number): number {
  let hash = 0x811c9dc5;
  for (const byte of UTF8.encode(key)) {
    hash ^= byte;
    // FNV prime, multiplied in 32-bit space. `Math.imul` keeps the product exact where `*`
    // would lose the low bits to float precision above 2^53.
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % ringSize;
}

/**
 * The ring a set of site ids describes, in the one order every member must agree on.
 *
 * Sorted and de-duplicated. A directory built from a discovery service that returned sites
 * in connection order would otherwise assign a key to `dc-b` on one member and `dc-a` on
 * another — two owners for one budget, which is the defect wearing a different hat.
 */
export function decisionSiteRing(sites: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(sites)].sort());
}

export interface RingDecisionSitesOptions {
  /** Every site that may own a decision. Order is irrelevant; duplicates are ignored. */
  readonly sites: readonly string[];
  /**
   * The logs this member can reach, by site id.
   *
   * A site without a link is a configured owner this member cannot ask — during a partition
   * that is every site but its own. Absence is not an error at construction; it is the
   * refusal the first decision for that site reports.
   */
  readonly links?: Readonly<Record<string, IDecisionLog>>;
}

/**
 * The common directory: a hash ring over site ids, plus the links this member holds.
 *
 * Placement is a property of the *set* of sites, which is why it is stated here rather than
 * derived per call: two members reading the same site list route the same key to the same
 * place without coordinating, and a key whose owner is `dc-a` stays there until the set
 * changes. A changed set moves keys — see the module note on migrations.
 */
export class RingDecisionSites implements DecisionSiteDirectory {
  readonly #ring: readonly string[];
  readonly #links: ReadonlyMap<string, IDecisionLog>;

  constructor(options: RingDecisionSitesOptions) {
    this.#ring = decisionSiteRing(options.sites);
    if (this.#ring.length === 0) {
      // A directory with no sites cannot order anything, and every decision would fail at
      // call time with a message about a ring of size zero. Refusing at construction names
      // the fault once, where the deployment is being assembled.
      throw new Error('a decision site directory needs at least one site');
    }
    this.#links = new Map(Object.entries(options.links ?? {}));
  }

  /** The sites this ring is built from, sorted — the placement's whole input. */
  get sites(): readonly string[] {
    return this.#ring;
  }

  siteOf(key: string): string {
    return this.#ring[decisionRingIndex(key, this.#ring.length)] as string;
  }

  linkFor(site: string): IDecisionLog | undefined {
    return this.#links.get(site);
  }
}

/**
 * `IDecisionLog` over a directory: read and compare where the key is owned.
 *
 * A decorator rather than a store: the store does not learn that it is in a federation, and
 * an engine does not learn that a decision crossed a datacenter. The two calls are the whole
 * of the surface, so a deployment can put this in front of a local log, a remote one, or a
 * test double, and the store's behaviour does not change.
 */
export class RoutedDecisionLog implements IDecisionLog {
  readonly #directory: DecisionSiteDirectory;

  constructor(directory: DecisionSiteDirectory) {
    this.#directory = directory;
  }

  /** The value the owner's log holds for `key`, read through the owner. */
  async read<T>(key: string): Promise<T | undefined> {
    const { site, log } = this.#owner(key);
    try {
      return await log.read<T>(key);
    } catch (cause) {
      throw this.#refusal(key, site, cause);
    }
  }

  /** Order `next` for `key` exactly when the owner's log holds `expect`. */
  async compareAndSet<T>(key: string, expect: T | undefined, next: T): Promise<DecisionOutcome<T>> {
    const { site, log } = this.#owner(key);
    try {
      return await log.compareAndSet<T>(key, expect, next);
    } catch (cause) {
      throw this.#refusal(key, site, cause);
    }
  }

  /**
   * The site and log for a key, or a refusal that names the site.
   *
   * Placement itself can throw — a directory backed by a control plane may be mid-update —
   * and that failure is reported as "no route", because the caller's answer is the same and
   * a decision taken without an owner is the one thing that must not happen.
   */
  #owner(key: string): { site: string; log: IDecisionLog } {
    let site: string;
    try {
      site = this.#directory.siteOf(key);
    } catch (cause) {
      throw new DecisionNotOrderedAtSiteError(key, '<unknown>', { cause });
    }
    let log: IDecisionLog | undefined;
    try {
      log = this.#directory.linkFor(site);
    } catch (cause) {
      throw new DecisionNotOrderedAtSiteError(key, site, { cause });
    }
    if (log === undefined) throw new DecisionNotOrderedAtSiteError(key, site);
    return { site, log };
  }

  /**
   * A failure as this member's refusal, unless it already is one.
   *
   * Re-wrapping a `DecisionNotOrderedAtSiteError` would produce a message that names the
   * site twice and a `cause` chain that hides the original diagnosis, so a nested routed log
   * — a regional router over a site router — reports the innermost answer unchanged.
   */
  #refusal(key: string, site: string, cause: unknown): Error {
    if (cause instanceof DecisionNotOrderedAtSiteError) return cause;
    return new DecisionNotOrderedAtSiteError(key, site, { cause });
  }
}
