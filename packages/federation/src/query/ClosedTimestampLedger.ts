/**
 * The closed timestamps the router does not have to ask for one query at a time.
 *
 * `FollowerReadGate` is a synchronous question — `(queryId, nodeId) => signal` — and the
 * fact behind it arrives from a socket. Those two do not fit together directly, so until
 * this file the router could only be told by a host that already had the numbers in
 * memory, and in practice it was told by nobody: no suite ever carried a member's closed
 * timestamp across a network into a `bounded_stale` decision.
 *
 * The seam is a ledger, not a call. A reader — the host's, over whatever transport its
 * engine speaks, or the harness's over a cluster control plane — fills it, and the gate
 * reads it without waiting. `refresh()` is one round of that filling, and it is the only
 * place a failure can happen, so a node that cannot be reached is a named entry in the
 * report rather than an exception that hides the nodes that answered.
 *
 * **Why a cache is sound, and why it never expires.** A node's closed timestamp is
 * monotonic: a fact observed at `T` is still true at `T' > T`, because the promise is
 * about what is already applied and applying only moves forward. So the ledger keeps the
 * largest `closedTs` each node has ever reported and needs no expiry. An old fact cannot
 * serve a read that a newer one would refuse: the required instant is computed from the
 * *query's* clock, so as wall time advances the same fact proves less, and the read
 * refuses. The failure mode is a refusal — never a stale answer dressed as a fresh one.
 *
 * **And why a fact proves at most the instant it arrived.** That sentence was false for an
 * instant from the future, and issue #11 measured what it cost: a member whose clock ran three
 * seconds ahead, a `bounded_stale` read served from it 1.6 seconds after it had stopped, and no
 * entry in any report saying so. `closedTs` is stated on the member's clock; `observedAt` is
 * this process's clock at arrival; the bound is arithmetic on this process's clock. An instant
 * ahead of `now` is therefore ahead of `now - maxStaleMs` for the whole skew, and for
 * `maxStaleMs` after it — the bound proving itself, from a member that may not exist.
 *
 * So `observe` caps `closedTs` at `observedAt`: the most a fact can prove on our clock is "as
 * of the moment it got here". Capped rather than rejected, because a member whose clock is
 * ahead is still saying something true, and the honest conversion of its claim is the arrival;
 * a rejection would refuse a healthy node over a few milliseconds of drift, and would need a
 * tolerance the ledger has no way to choose. The correction is named in the report rather than
 * swallowed, so a wrong clock is visible as a wrong clock instead of as a fact that is merely
 * less useful than it looked.
 *
 * Capping also ends the residue: the held value is never ahead of the clock it was held at, so
 * it ages out like any other proof and the node's next honest report moves past it. Keeping the
 * maximum of two instants, one of which was from the future, kept the skew alive after its
 * cause was corrected — `not-newer` for every honest fact that followed.
 *
 * What the ledger does not do: it does not poll, schedule, retry or own a timer. A router
 * that polls on a clock is a router with a background task and no way for a host to stop
 * it, and the cadence is a deployment decision the host already makes for its own
 * health checks.
 *
 * @module @agentix-e/db-federation/impl
 */

import type { FollowerReadGate, FollowerReadSignal } from './types.js';

/**
 * One node's freshness as that node stated it.
 *
 * `observedAt` is *this* process's clock at the moment the fact arrived, not the remote
 * node's clock: the age a reader can act on is its own age for the fact, and mixing two
 * clocks is how a distributed system acquires an opinion it cannot defend. The remote
 * node's own instant is already inside `closedTs`.
 */
export interface ClosedTimestampFact {
  /** The node the fact belongs to, as the router names it. */
  readonly nodeId: string;
  /** Every write committed before this instant is applied on that node. */
  readonly closedTs: number;
  /** The log position the claim covers. */
  readonly closedIndex: number;
  /** This process's clock when the fact arrived. */
  readonly observedAt: number;
  /** The margin the reporting node subtracted, carried so a reader can see the assumption. */
  readonly marginMs: number;
}

/**
 * How the host tells the ledger what a node can prove, right now.
 *
 * One call per node, and `null` for "this node answered and cannot prove anything" —
 * which is different from a rejection and must not be turned into one: a follower that
 * has never heard from its leader is a fact about the cluster, not a transport fault. A
 * rejection is the transport's own answer and is reported as `failed`.
 */
export type ClosedTimestampReader = (nodeId: string) => Promise<ClosedTimestampFact | null>;

/** What one `refresh` round did, node by node. */
export interface RefreshReport {
  /**
   * Nodes whose fact arrived and was accepted: stored, or already held at least as good.
   *
   * A node that reported the instant the ledger already had is observed, not rejected —
   * the fact is in the ledger either way, which is what this list is about.
   */
  readonly observed: readonly string[];
  /** Nodes that answered "nothing to prove". */
  readonly missing: readonly string[];
  /**
   * Nodes that stated something the ledger could not compare, and what was wrong with it.
   *
   * Apart from `failed` because nothing failed to arrive, and apart from `observed`
   * because storing a `NaN` would make a node look fresh while proving nothing. A round
   * that counted these as observations would report a healthy cadence over a ledger that
   * cannot serve one read.
   */
  readonly rejected: readonly { readonly nodeId: string; readonly field: string; readonly reason: string }[];
  /**
   * Nodes the reader could not reach, with the reason it gave.
   *
   * `code` is the error's own `code` when it carried one — a refusal this package raises
   * (`E_CONTROL_PAGE_UNRECOGNIZED`), or the socket's (`ECONNREFUSED`). Carried apart from
   * the message because the message is prose and the code is what a dashboard can count.
   */
  readonly failed: readonly { readonly nodeId: string; readonly reason: string; readonly code?: string }[];
  /**
   * Nodes whose instant was ahead of the clock it arrived on, and the instant that was used.
   *
   * Apart from `rejected`, which is a number the ledger could not compare at all: these facts
   * are held and can serve reads, at the newest instant this process can defend. Reported so a
   * clock that is wrong is visible — a member that answers every round but is never the freshest
   * one is otherwise indistinguishable from a member that is simply behind.
   */
  readonly clamped: readonly ClampedFact[];
}

/** One fact whose stated instant had not arrived yet when it did. */
export interface ClampedFact {
  /** The node the fact belongs to. */
  readonly nodeId: string;
  /** The instant the member stated, on its own clock. */
  readonly statedClosedTs: number;
  /** The instant the ledger proves: the arrival, on this process's clock. */
  readonly usedClosedTs: number;
  /** This process's clock at arrival, which is now also the fact's `closedTs`. */
  readonly observedAt: number;
}

/** What `observe` did with the fact it was handed. */
export type ObserveResult =
  | {
      readonly outcome: 'stored';
      readonly clamped?: { readonly statedClosedTs: number; readonly usedClosedTs: number };
    }
  | { readonly outcome: 'not-newer'; readonly heldClosedTs: number }
  | { readonly outcome: 'malformed'; readonly field: string; readonly reason: string };

/**
 * The first field that is not a fact, and why.
 *
 * Checked before anything is compared. `NaN` compares false against everything, so a
 * malformed instant would otherwise be stored as though it were the newest one — compared
 * against by every query and never replaced by a good fact, because no good fact is
 * `>` it.
 */
function malformedField(fact: ClosedTimestampFact): { field: string; reason: string } | null {
  if (typeof fact.nodeId !== 'string' || fact.nodeId.length === 0) {
    return { field: 'nodeId', reason: 'nodeId is not a non-empty string' };
  }
  if (!Number.isFinite(fact.closedTs)) {
    return { field: 'closedTs', reason: 'closedTs is not a finite number' };
  }
  if (!Number.isSafeInteger(fact.closedIndex) || fact.closedIndex < 0) {
    return { field: 'closedIndex', reason: 'closedIndex is not a non-negative integer' };
  }
  if (!Number.isFinite(fact.observedAt)) {
    return { field: 'observedAt', reason: 'observedAt is not a finite number' };
  }
  if (!Number.isFinite(fact.marginMs) || fact.marginMs < 0) {
    return { field: 'marginMs', reason: 'marginMs is not a finite non-negative number' };
  }
  return null;
}

/**
 * The facts, keyed by node, with the router's verdict path reading them synchronously.
 *
 * Not thread-safe on purpose: JavaScript has no shared-memory concurrency here, and a
 * lock would be a claim about a hazard this runtime does not have.
 */
export class ClosedTimestampLedger {
  private readonly facts = new Map<string, ClosedTimestampFact>();

  /**
   * Record one fact, and say what happened to it.
   *
   * A malformed fact is refused rather than stored — and refused quietly, because a
   * reader with one broken node must not lose the good facts from the others. Every
   * rejection here is a shape error (`NaN`, a negative margin, a non-integer index): a
   * fact that cannot be compared cannot be allowed to sit in a map that is compared
   * against on every query.
   *
   * The three answers exist because the caller has to tell them apart: a node that
   * restated an instant the ledger already had is healthy, and a node that stated a
   * `NaN` is not, and a boolean cannot carry that difference to `refresh`'s report.
   */
  observe(fact: ClosedTimestampFact): ObserveResult {
    const problem = malformedField(fact);
    if (problem !== null) return { outcome: 'malformed', ...problem };

    // A fact proves at most the instant it arrived. `closedTs` is stated on the member's clock
    // and `observedAt` on this one, and the bound the gate applies is `now - maxStaleMs` on this
    // one — so their relation is the only thing that says whether the member's instant is an
    // instant this process has reached (issue #11).
    //
    // Capped, not rejected: a member whose clock runs ahead still states something true, and the
    // newest instant its claim can be defended at on our clock is the arrival. A rejection would
    // refuse a healthy node for a few milliseconds of drift and would need a tolerance the ledger
    // cannot pick; the correction is reported instead.
    const clamped =
      fact.closedTs > fact.observedAt ? { statedClosedTs: fact.closedTs, usedClosedTs: fact.observedAt } : undefined;
    const defensible = clamped === undefined ? fact : { ...fact, closedTs: clamped.usedClosedTs };

    const current = this.facts.get(defensible.nodeId);
    if (current !== undefined) {
      // Monotonic in the instant: a lower one is a message from a node that has fallen
      // behind its own earlier report, and rewinding would make the ledger prove less
      // than it already could.
      if (defensible.closedTs < current.closedTs) {
        return { outcome: 'not-newer', heldClosedTs: current.closedTs };
      }
      // An equal instant is fresh evidence — the node is still there, and it still has
      // that much applied — so `observedAt` moves forward and the fact is rewritten.
      if (defensible.closedTs === current.closedTs && defensible.observedAt <= current.observedAt) {
        return { outcome: 'not-newer', heldClosedTs: current.closedTs };
      }
    }
    this.facts.set(defensible.nodeId, defensible);
    return clamped === undefined ? { outcome: 'stored' } : { outcome: 'stored', clamped };
  }

  /** The signal for one node, or `undefined` when nothing is known about it. */
  signal(nodeId: string): FollowerReadSignal | undefined {
    const fact = this.facts.get(nodeId);
    return fact === undefined ? undefined : { closedTs: fact.closedTs };
  }

  /**
   * The gate a router is registered with: `router.setFollowerReadGate(ledger.gate)`.
   *
   * A bound property rather than a method, so a host can pass `ledger.gate` directly. The
   * query id is not needed: the fact is a property of the node, not of the question, and a
   * ledger that filtered by query would be inventing a per-query fact nothing produces.
   */
  readonly gate: FollowerReadGate = (_queryId: string, nodeId: string): FollowerReadSignal | undefined =>
    this.signal(nodeId);

  /**
   * One round of reading every node once.
   *
   * Sequential rather than parallel, deliberately: a host may hand this a reader that
   * opens one connection at a time, and a round that fired N concurrent requests would
   * make a fleet of nodes look like a burst. The cost is bounded by the deployment's node
   * count, not by the query rate, because this is called on a cadence and not per read.
   */
  async refresh(nodes: readonly string[], reader: ClosedTimestampReader): Promise<RefreshReport> {
    const observed: string[] = [];
    const missing: string[] = [];
    const rejected: { nodeId: string; field: string; reason: string }[] = [];
    const failed: { nodeId: string; reason: string; code?: string }[] = [];
    const clamped: ClampedFact[] = [];

    for (const nodeId of nodes) {
      let fact: ClosedTimestampFact | null;
      try {
        fact = await reader(nodeId);
      } catch (error) {
        // One unreachable node is not a failed round: reporting the round as an exception
        // would discard the facts the other nodes already delivered.
        const code = (error as { code?: unknown } | null)?.code;
        failed.push({
          nodeId,
          reason: String((error as { message?: unknown })?.message ?? error),
          ...(typeof code === 'string' ? { code } : {}),
        });
        continue;
      }
      if (fact === null) {
        missing.push(nodeId);
        continue;
      }
      const result = this.observe(fact);
      if (result.outcome === 'malformed') {
        rejected.push({ nodeId, field: result.field, reason: result.reason });
        continue;
      }
      // The node answered, and its fact is in the ledger: it belongs in `observed` whether or
      // not the instant had to be capped. The cap is named beside it rather than instead of it,
      // because the two answer different questions — "is this member usable" and "was its clock
      // right".
      if (result.outcome === 'stored' && result.clamped !== undefined) {
        clamped.push({ nodeId, ...result.clamped, observedAt: fact.observedAt });
      }
      observed.push(nodeId);
    }

    return { observed, missing, rejected, failed, clamped };
  }

  /** Every fact currently held, ordered by node, for a status page or a test. */
  snapshot(): readonly ClosedTimestampFact[] {
    return [...this.facts.values()].sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  }
}
