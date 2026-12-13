/**
 * IT-298 — the reason that does not move when the members do.
 *
 * Issue #8's last observation, measured while checking IT-290: `ConsistencyVerdict.reason` was
 * the **first** blocked node's reason in registration order. The same query over the same facts
 * named `E_NO_CLOSED_TS` on one run and `E_STALE_BOUND_EXCEEDED` on the next, depending on which
 * member the election had made leader and therefore which one the deployment registered first.
 * `detail` carried every node's comparison, so nothing was lost — but an operator diffing two
 * boots of one deployment saw two different sentences for one state.
 *
 * The rule now is a vote: the reason most blocked nodes gave, ties broken by the reason's own
 * name. These cases hold that against the property that made it necessary — the answer is the
 * same when the same nodes are registered in another order — and against the shapes where one
 * node's answer was already unambiguous.
 */

import { describe, expect, it } from 'vitest';

import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import type { FederatedNode, FederatedQuery, FollowerReadGate } from '../types.js';

const NOW = 1_767_000_000_000;
const SECOND = 1_000;
const MAX_STALE = 5 * SECOND;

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

function boundedStaleQuery(): FederatedQuery {
  return {
    id: 'q-298',
    sql: 'SELECT v FROM t WHERE k = $1',
    intent: 'read',
    consistency: 'bounded_stale',
    targetShards: [],
    timeoutMs: 5_000,
    maxStaleMs: MAX_STALE,
  };
}

/**
 * A router whose nodes are registered in the order given.
 *
 * The gate is a table, and a node absent from it has never reported a closed timestamp — the
 * second of the two reasons these cases mix.
 */
function routerOver(ids: readonly string[], closedTs: Readonly<Record<string, number>>): FederatedQueryRouter {
  const gate: FollowerReadGate = (_queryId, nodeId) =>
    closedTs[nodeId] === undefined ? undefined : { closedTs: closedTs[nodeId] };
  const router = new FederatedQueryRouter({ nowMs: () => NOW });
  router.setFollowerReadGate(gate);
  for (const id of ids) router.registerNode(node(id));
  return router;
}

const STALE = NOW - 60 * SECOND;

describe('the reason a level was refused', () => {
  it('names the reason most blocked nodes gave, not the first one registered', () => {
    const verdict = routerOver(['n1', 'n2', 'n3'], { n1: STALE, n2: STALE }).getConsistencyVerdict(boundedStaleQuery());

    expect(verdict.satisfied).toBe(false);
    expect(verdict.blockedNodeIds).toEqual(['n1', 'n2', 'n3']);
    // Two nodes are behind and one has never reported. The majority is the answer, and the
    // first registered node is one of the two — so a first-wins rule would agree by luck here.
    expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
    // Nothing is lost: the detail still names every node and its own reason.
    expect(verdict.detail).toContain('n1:');
    expect(verdict.detail).toContain('n3:');
  });

  it('gives the same reason when the same members are registered in another order', () => {
    // The measurement the issue reported: the election decides which member is registered
    // first, and the sentence a caller logs must not follow it.
    const closedTs = { n1: STALE, n2: STALE };
    const forwards = routerOver(['n1', 'n2', 'n3'], closedTs).getConsistencyVerdict(boundedStaleQuery());
    const backwards = routerOver(['n3', 'n2', 'n1'], closedTs).getConsistencyVerdict(boundedStaleQuery());

    expect(forwards.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(backwards.reason).toBe(forwards.reason);
    // The blocked set is the same; only the order it is listed in follows registration.
    expect([...backwards.blockedNodeIds].sort()).toEqual([...forwards.blockedNodeIds].sort());
  });

  it('breaks a tie by the reason’s own name, so an even split is still one answer', () => {
    // Two behind, two never reported: no majority exists, and the rule has to answer anyway.
    const closedTs = { n1: STALE, n2: STALE };
    const first = routerOver(['n1', 'n2', 'n3', 'n4'], closedTs).getConsistencyVerdict(boundedStaleQuery());
    const reversed = routerOver(['n4', 'n3', 'n2', 'n1'], closedTs).getConsistencyVerdict(boundedStaleQuery());

    // `E_NO_CLOSED_TS` sorts before `E_STALE_BOUND_EXCEEDED`, and both sides of the tie are
    // represented on both registrations, so the label cannot depend on which came first.
    expect(first.reason).toBe('E_NO_CLOSED_TS');
    expect(reversed.reason).toBe(first.reason);
  });

  it('keeps the single-node answer a single node gave', () => {
    const behind = routerOver(['n1'], { n1: STALE }).getConsistencyVerdict(boundedStaleQuery());
    const silent = routerOver(['n1'], {}).getConsistencyVerdict(boundedStaleQuery());

    expect(behind.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(silent.reason).toBe('E_NO_CLOSED_TS');
  });

  it('states no reason at all when a node is eligible', () => {
    // The control: a satisfied verdict is not a refused one with a quieter label.
    const verdict = routerOver(['n1', 'n2'], { n1: NOW, n2: STALE }).getConsistencyVerdict(boundedStaleQuery());

    expect(verdict.satisfied).toBe(true);
    expect(verdict.reason).toBeUndefined();
    expect(verdict.eligibleNodeIds).toEqual(['n1']);
  });
});
