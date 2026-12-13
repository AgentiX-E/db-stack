/**
 * IT-289 — the closed timestamp crosses the wire, and the ledger is where it lands.
 *
 * IT-287 gave the cluster a fact (`ClosedTimestampTracker`) and IT-288 gave the router a
 * unit (`maxStaleMs`). Both were measured, and between them the fact still had no route to
 * the decision: `setFollowerReadGate()` takes a synchronous callback, the fact arrives from
 * a socket, and no code in the package owned the gap. A `bounded_stale` query against a
 * live federation therefore could not be served from a member's own proof at all — the host
 * would have had to invent one.
 *
 * These cases hold the two halves together. The first five are the ledger as arithmetic and
 * as a failure boundary; the last three register its gate on a real router and ask the real
 * question three times — served while the fact is fresh, refused when the bound tightens
 * past it, and served again after a round of reading brings a newer fact. That last
 * sequence is the feature: a fact that only ever increases, a requirement computed from the
 * caller's clock, and a refusal that is the honest answer in between.
 */

import { describe, it, expect } from 'vitest';

import {
  ClosedTimestampLedger,
  type ClosedTimestampFact,
  type ClosedTimestampReader,
} from '../ClosedTimestampLedger.js';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import type { FederatedNode, FederatedQuery } from '../types.js';

const NOW = 1_767_000_000_000;
const SECOND = 1_000;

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
    weight: 0.5,
    capabilities: ['read'],
    region: 'us-east-1',
  };
}

function query(over: Partial<FederatedQuery> = {}): FederatedQuery {
  return {
    id: 'q-1',
    sql: 'SELECT v FROM t WHERE k = $1',
    intent: 'read',
    consistency: 'bounded_stale',
    targetShards: [],
    timeoutMs: 5_000,
    ...over,
  };
}

describe('IT-289 the ledger keeps the fact the router reads', () => {
  it('answers the gate for a node it has heard from, and says nothing about one it has not', () => {
    const ledger = new ClosedTimestampLedger();
    expect(ledger.observe(fact('n1'))).toEqual({ outcome: 'stored' });

    expect(ledger.gate('q-1', 'n1')).toEqual({ closedTs: NOW - SECOND });
    // Absence is absence: not a zero, and not a refusal. The router turns "no signal" into
    // `E_NO_CLOSED_TS` itself, and a gate that answered `{ closedTs: 0 }` would make a
    // never-observed node indistinguishable from one whose proof is the epoch.
    expect(ledger.gate('q-1', 'n2')).toBeUndefined();
    expect(ledger.signal('n2')).toBeUndefined();
  });

  it('never rewinds, and treats an equal instant as fresh evidence', () => {
    const ledger = new ClosedTimestampLedger();
    ledger.observe(fact('n1', { closedTs: NOW - SECOND, observedAt: NOW }));

    // A node that reports an instant older than its own earlier report has fallen behind
    // itself; keeping it would make the ledger prove less than it already could. The answer
    // carries what is held, because "not newer" is only useful next to what it was
    // compared with.
    expect(ledger.observe(fact('n1', { closedTs: NOW - 2 * SECOND, observedAt: NOW + SECOND }))).toEqual({
      outcome: 'not-newer',
      heldClosedTs: NOW - SECOND,
    });
    expect(ledger.signal('n1')).toEqual({ closedTs: NOW - SECOND });

    // The same instant later is the leader still being there with that much applied.
    expect(ledger.observe(fact('n1', { closedTs: NOW - SECOND, observedAt: NOW + SECOND }))).toEqual({
      outcome: 'stored',
    });
    expect(ledger.snapshot()[0]!.observedAt).toBe(NOW + SECOND);

    // The same instant earlier is a message that arrived out of order, and it is ignored.
    expect(ledger.observe(fact('n1', { closedTs: NOW - SECOND, observedAt: NOW }))).toEqual({
      outcome: 'not-newer',
      heldClosedTs: NOW - SECOND,
    });

    // A newer instant moves the proof forward.
    expect(ledger.observe(fact('n1', { closedTs: NOW, observedAt: NOW + 2 * SECOND }))).toEqual({
      outcome: 'stored',
    });
    expect(ledger.signal('n1')).toEqual({ closedTs: NOW });
  });

  it('refuses a fact it cannot compare, names the field, and keeps the ones it can', () => {
    const ledger = new ClosedTimestampLedger();
    ledger.observe(fact('good'));

    // Each answer names the field that is not a fact, because "the ledger would not take it"
    // is not a report an operator can act on and a field name is.
    const broken: [string, ClosedTimestampFact][] = [
      ['closedTs', fact('n1', { closedTs: Number.NaN })],
      ['closedIndex', fact('n1', { closedIndex: -1 })],
      ['closedIndex', fact('n1', { closedIndex: 1.5 })],
      ['observedAt', fact('n1', { observedAt: Number.NaN })],
      ['marginMs', fact('n1', { marginMs: -1 })],
      ['nodeId', fact('n1', { nodeId: '' })],
    ];
    for (const [field, malformed] of broken) {
      const result = ledger.observe(malformed);
      expect(result.outcome).toBe('malformed');
      expect(result.outcome === 'malformed' && result.field).toBe(field);
    }

    // A `null` where a number belongs is the same refusal: it is what a page that meant
    // "unknown" writes, and it is not an instant.
    expect(ledger.observe(fact('n1', { closedTs: null as unknown as number })).outcome).toBe('malformed');

    // One node's malformed answer costs the others nothing: this is a map, not a ledger of
    // the last thing said.
    expect(ledger.snapshot().map((entry) => entry.nodeId)).toEqual(['good']);
  });

  it('reports a round node by node: observed, nothing to prove, and unreachable', async () => {
    const ledger = new ClosedTimestampLedger();
    const reader: ClosedTimestampReader = async (nodeId) => {
      if (nodeId === 'n1') return fact('n1');
      if (nodeId === 'n2') return null;
      throw new Error(`no route to ${nodeId}`);
    };

    const report = await ledger.refresh(['n3', 'n1', 'n2'], reader);

    // A node that failed is reported before the ones that answered, and does not abort the
    // round: the facts from n1 are still in the ledger, which is the whole point of
    // isolating the failure to a row.
    expect(report.failed).toEqual([{ nodeId: 'n3', reason: 'no route to n3' }]);
    expect(report.observed).toEqual(['n1']);
    expect(report.missing).toEqual(['n2']);
    expect(report.rejected).toEqual([]);
    expect(ledger.signal('n1')).toEqual({ closedTs: NOW - SECOND });
    expect(ledger.signal('n2')).toBeUndefined();
    expect(ledger.signal('n3')).toBeUndefined();

    // A reader is a host's callback and may reject with something that is not an `Error`.
    // The report still has to carry a reason, so the value's own string form becomes one.
    const bare = await ledger.refresh(['n4'], async () =>
      Promise.reject({ message: undefined, toString: () => 'link reset' }),
    );
    expect(bare.failed).toEqual([{ nodeId: 'n4', reason: 'link reset' }]);
  });

  it('reports a fact it refused for its shape as rejected, not as an observation', async () => {
    const ledger = new ClosedTimestampLedger();
    const report = await ledger.refresh(['n1', 'n2'], async (nodeId) =>
      nodeId === 'n1' ? fact('n1') : fact('n2', { closedTs: Number.NaN }),
    );

    // The round is not a failure and the node is not missing: it answered, and the answer
    // was not a fact. Counting it as `observed` would report a healthy cadence over a
    // ledger that holds nothing for that node — and the read that follows would be refused
    // for a reason nobody could see in the round.
    expect(report.rejected).toEqual([{ nodeId: 'n2', field: 'closedTs', reason: 'closedTs is not a finite number' }]);
    expect(report.observed).toEqual(['n1']);
    expect(report.failed).toEqual([]);
    expect(ledger.signal('n2')).toBeUndefined();
  });

  it('lists what it holds in node order, so a status page is stable', () => {
    const ledger = new ClosedTimestampLedger();
    ledger.observe(fact('n2'));
    ledger.observe(fact('n1'));

    expect(ledger.snapshot().map((entry) => entry.nodeId)).toEqual(['n1', 'n2']);
  });

  it('serves a bounded_stale read from a fact, refuses it when the bound tightens, and recovers', async () => {
    const ledger = new ClosedTimestampLedger();
    const router = new FederatedQueryRouter({ nowMs: () => NOW });
    router.setFollowerReadGate(ledger.gate);
    router.registerNode(node('n1'));

    // Nothing has been read yet: the router must say the fact is missing, by name.
    const before = router.getConsistencyVerdict(query({ maxStaleMs: 5 * SECOND }));
    expect(before.satisfied).toBe(false);
    expect(before.reason).toBe('E_NO_CLOSED_TS');

    await ledger.refresh(['n1'], async () => fact('n1', { closedTs: NOW - SECOND }));
    const inside = router.getConsistencyVerdict(query({ maxStaleMs: 5 * SECOND }));
    expect(inside.satisfied).toBe(true);
    expect(inside.requiredTs).toBe(NOW - 5 * SECOND);

    // The same fact, a tighter bound: the proof has not changed, the requirement has, and
    // the answer follows the requirement.
    const outside = router.getConsistencyVerdict(query({ maxStaleMs: 500 }));
    expect(outside.satisfied).toBe(false);
    expect(outside.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(outside.detail).toContain(`closedTs=${NOW - SECOND}`);
    expect(outside.detail).toContain(`requiredTs=${NOW - 500}`);

    // And one more round of reading closes the window, without touching the router's wiring.
    await ledger.refresh(['n1'], async () => fact('n1', { closedTs: NOW, observedAt: NOW + SECOND }));
    expect(router.getConsistencyVerdict(query({ maxStaleMs: 500 })).satisfied).toBe(true);
  });

  it('keeps a node that never answers out of the eligible set while its peer serves', async () => {
    const ledger = new ClosedTimestampLedger();
    const router = new FederatedQueryRouter({ nowMs: () => NOW });
    router.setFollowerReadGate(ledger.gate);
    router.registerNode(node('n1'));
    router.registerNode(node('n2'));

    // n2's control plane is unreachable: its fact never arrives, and the round says so.
    await ledger.refresh(['n1', 'n2'], async (nodeId) => (nodeId === 'n1' ? fact('n1') : null));
    const verdict = router.getConsistencyVerdict(query({ maxStaleMs: 5 * SECOND }));

    expect(verdict.satisfied).toBe(true);
    expect(verdict.eligibleNodeIds).toEqual(['n1']);
    // The node with no fact is neither served nor silently dropped: it is named as blocked.
    expect(verdict.blockedNodeIds).toEqual(['n2']);
  });
});
