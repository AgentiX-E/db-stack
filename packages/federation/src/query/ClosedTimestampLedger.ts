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
  /** Nodes whose fact arrived and was accepted. */
  readonly observed: readonly string[];
  /** Nodes that answered "nothing to prove". */
  readonly missing: readonly string[];
  /** Nodes the reader could not reach, with the reason it gave. */
  readonly failed: readonly { readonly nodeId: string; readonly reason: string }[];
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
   * Record one fact, and say whether it changed the answer.
   *
   * A malformed fact is refused rather than stored — and refused quietly, because a
   * reader with one broken node must not lose the good facts from the others. Every
   * rejection here is a shape error (`NaN`, a negative margin, a non-integer index): a
   * fact that cannot be compared cannot be allowed to sit in a map that is compared
   * against on every query.
   */
  observe(fact: ClosedTimestampFact): boolean {
    if (typeof fact.nodeId !== 'string' || fact.nodeId.length === 0) return false;
    if (!Number.isFinite(fact.closedTs)) return false;
    if (!Number.isSafeInteger(fact.closedIndex) || fact.closedIndex < 0) return false;
    if (!Number.isFinite(fact.observedAt)) return false;
    if (!Number.isFinite(fact.marginMs) || fact.marginMs < 0) return false;

    const current = this.facts.get(fact.nodeId);
    if (current !== undefined) {
      // Monotonic in the instant: a lower one is a message from a node that has fallen
      // behind its own earlier report, and rewinding would make the ledger prove less
      // than it already could.
      if (fact.closedTs < current.closedTs) return false;
      // An equal instant is fresh evidence — the node is still there, and it still has
      // that much applied — so `observedAt` moves forward and the fact is rewritten.
      if (fact.closedTs === current.closedTs && fact.observedAt <= current.observedAt) return false;
    }
    this.facts.set(fact.nodeId, fact);
    return true;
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
    const failed: { nodeId: string; reason: string }[] = [];

    for (const nodeId of nodes) {
      let fact: ClosedTimestampFact | null;
      try {
        fact = await reader(nodeId);
      } catch (error) {
        // One unreachable node is not a failed round: reporting the round as an exception
        // would discard the facts the other nodes already delivered.
        failed.push({ nodeId, reason: String((error as { message?: unknown })?.message ?? error) });
        continue;
      }
      if (fact === null) {
        missing.push(nodeId);
        continue;
      }
      this.observe(fact);
      observed.push(nodeId);
    }

    return { observed, missing, failed };
  }

  /** Every fact currently held, ordered by node, for a status page or a test. */
  snapshot(): readonly ClosedTimestampFact[] {
    return [...this.facts.values()].sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  }
}
