/**
 * IT-300 — the instant that had not arrived yet.
 *
 * Issue #11 measured a `bounded_stale` read served from a member that had been dead for 1.6 s,
 * because that member's clock was three seconds ahead. The reader copies the page's instant
 * (`closedTs`, stated on the member's clock) and stamps the arrival from this process's clock
 * (`observedAt`); the ledger checked both numbers and never the relation between them, so
 * `closedTs = observedAt + 60_000` passed every check. The gate then compares that instant
 * against `now - maxStaleMs`, which is this process's clock — and an instant from the future is
 * ahead of every bound for as long as the skew lasts.
 *
 * Both docstrings promise the opposite in as many words:
 *
 * > the same fact proves less as wall time advances and the read refuses. The failure mode is a
 * > refusal, never a stale answer presented as a fresh one.
 *
 * The fix is one comparison in `observe`, where both clocks first meet in one place: a fact can
 * prove at most the instant it arrived. Clamped, not rejected, because a member whose clock is
 * ahead is still saying something true — "everything committed before my instant is applied" —
 * and the most it can prove on our clock is "as of arrival". Rejecting it would refuse a healthy
 * node over a skew of milliseconds and would need a tolerance no reader can choose.
 *
 * Clamping also removes the residue the record measured: `observe` keeps the largest instant it
 * has ever held, so a future instant used to outlive its own cause and answer `not-newer` to
 * every honest fact that followed. A clamped instant is never ahead of the clock it was held at,
 * so it ages out like any other proof and the next honest fact moves past it.
 *
 * What this does not change: `controlTimestampReader` still returns the page's instant exactly as
 * stated. The regression guard for that is here too, because "fix it in the reader" is the
 * tempting one-line alternative — and it would leave every host that builds facts from its own
 * transport unguarded, while making the skew invisible, since a reader has no report.
 */

import { describe, expect, it } from 'vitest';

import {
  ClosedTimestampLedger,
  controlTimestampReader,
  type ClosedTimestampFact,
  type MemberStatusPort,
} from '../index.js';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import type { FederatedNode, FederatedQuery } from '../types.js';

const NOW = 1_767_000_000_000;
const SECOND = 1_000;
/** The skew the record measured, rounded: a clock three seconds ahead. */
const SKEW = 3 * SECOND;

function fact(nodeId: string, over: Partial<ClosedTimestampFact> = {}): ClosedTimestampFact {
  return { nodeId, closedTs: NOW - SECOND, closedIndex: 42, observedAt: NOW, marginMs: 40, ...over };
}

function node(id: string): FederatedNode {
  return {
    id,
    host: 'localhost',
    port: 5432,
    role: 'replica',
    health: 'healthy',
    shardIds: ['shard-0'],
    weight: 1,
    capabilities: ['read'],
    region: 'us-east-1',
  };
}

function query(over: Partial<FederatedQuery> = {}): FederatedQuery {
  return {
    id: 'q-future',
    sql: 'SELECT v FROM t WHERE k = $1',
    intent: 'read',
    consistency: 'bounded_stale',
    targetShards: [],
    timeoutMs: 5_000,
    ...over,
  };
}

/** A router whose own clock is `at`, so the bound is arithmetic rather than elapsed time. */
function routerAt(ledger: ClosedTimestampLedger, at: number, members: readonly string[]): FederatedQueryRouter {
  const router = new FederatedQueryRouter({ nowMs: () => at });
  router.setFollowerReadGate(ledger.gate);
  for (const id of members) router.registerNode(node(id));
  return router;
}

describe('IT-300 a fact proves at most the instant it arrived', () => {
  it('caps an instant from the future at its arrival, and says so', () => {
    const ledger = new ClosedTimestampLedger();
    const stated = NOW + 60 * SECOND;

    expect(ledger.observe(fact('n2', { closedTs: stated, observedAt: NOW }))).toEqual({
      outcome: 'stored',
      clamped: { statedClosedTs: stated, usedClosedTs: NOW },
    });

    // The held fact is the member's fact with one number made defensible: the position it
    // covers and the margin it assumed are the member's own and are not this process's to edit.
    expect(ledger.snapshot()).toEqual([
      { nodeId: 'n2', closedTs: NOW, closedIndex: 42, observedAt: NOW, marginMs: 40 },
    ]);
    // And the gate hands the router the capped instant, not the stated one.
    expect(ledger.gate('q-future', 'n2')).toEqual({ closedTs: NOW });
  });

  it('then refuses the read once the bound passes it, like any other proof that ages', () => {
    const ledger = new ClosedTimestampLedger();
    ledger.observe(fact('n2', { closedTs: NOW + 60 * SECOND, observedAt: NOW }));

    // At arrival the clamped fact covers a 500 ms bound: `requiredTs` is NOW − 500.
    const atArrival = routerAt(ledger, NOW, ['n2']).getConsistencyVerdict(query({ maxStaleMs: 500 }));
    expect(atArrival.satisfied).toBe(true);
    expect(atArrival.eligibleNodeIds).toEqual(['n2']);

    // A second and a half later the member has been gone for 1.5 s and the same fact proves
    // nothing: this is the verdict the record could not get, from the same fact.
    const later = routerAt(ledger, NOW + 1_500, ['n2']).getConsistencyVerdict(query({ maxStaleMs: 500 }));
    expect(later.satisfied).toBe(false);
    expect(later.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(later.blockedNodeIds).toEqual(['n2']);
  });

  it('does not hold a capped instant above the node’s next honest report', () => {
    const ledger = new ClosedTimestampLedger();
    ledger.observe(fact('n2', { closedTs: NOW + SKEW, observedAt: NOW }));
    expect(ledger.signal('n2')).toEqual({ closedTs: NOW });

    // The same node, 1.5 s later, reporting an instant its clock can defend. `observe` keeps
    // the maximum, so this only advances if the capped value is not ahead of it — which is the
    // half of the defect that survived wall time passing the skew. An honest fact is stored as
    // stated, and the ledger moves on rather than holding the skew.
    expect(ledger.observe(fact('n2', { closedTs: NOW + 1_500, observedAt: NOW + 2_000 }))).toEqual({
      outcome: 'stored',
    });
    expect(ledger.signal('n2')).toEqual({ closedTs: NOW + 1_500 });
  });

  it('leaves a fact that states its own arrival uncapped, and reports nothing', () => {
    const ledger = new ClosedTimestampLedger();
    // Exactly the boundary: a member that states the instant it arrived is defensible as it
    // stands, and a report that named it would put every leader — whose margin is 0 and whose
    // instant is its `now` — in the clamped list on every round.
    expect(ledger.observe(fact('n1', { closedTs: NOW, observedAt: NOW }))).toEqual({ outcome: 'stored' });
    expect(ledger.observe(fact('n3', { closedTs: NOW - SECOND, observedAt: NOW }))).toEqual({ outcome: 'stored' });
    expect(ledger.snapshot().map((held) => held.closedTs)).toEqual([NOW, NOW - SECOND]);
  });

  it('names the clamp in the round, and still counts the node as one that answered', () => {
    const ledger = new ClosedTimestampLedger();
    const stated = NOW + 60 * SECOND;
    const facts = new Map([
      ['n1', fact('n1')],
      ['n2', fact('n2', { closedTs: stated, observedAt: NOW })],
    ]);

    return ledger
      .refresh(['n1', 'n2'], (nodeId) => Promise.resolve(facts.get(nodeId) ?? null))
      .then((report) => {
        // The node answered and its fact is held: it is not `rejected`, which is the answer for
        // a number that cannot be compared at all. It is `observed`, and the conversion is named
        // beside it so an operator sees a clock that is wrong instead of inferring one.
        expect([...report.observed].sort()).toEqual(['n1', 'n2']);
        expect(report.rejected).toEqual([]);
        expect(report.failed).toEqual([]);
        expect(report.missing).toEqual([]);
        expect(report.clamped).toEqual([{ nodeId: 'n2', statedClosedTs: stated, usedClosedTs: NOW, observedAt: NOW }]);
      });
  });

  it('leaves the reader a copy of the page, so the guard is one place rather than two', async () => {
    const port: MemberStatusPort = {
      status: async () => ({
        groups: [
          {
            groupId: '7',
            term: 1,
            leaderId: 1,
            commitIndex: 9,
            closedTimestamp: { closedTs: NOW + 60 * SECOND, closedIndex: 9, marginMs: 40 },
          },
        ],
      }),
    };
    const reader = controlTimestampReader(port, { groupId: '7', now: () => NOW });

    // As stated. A reader that clamped would make the skew invisible in every report and would
    // protect only the hosts that happen to use this reader.
    expect(await reader('n2')).toEqual({
      nodeId: 'n2',
      closedTs: NOW + 60 * SECOND,
      closedIndex: 9,
      observedAt: NOW,
      marginMs: 40,
    });
  });
});
