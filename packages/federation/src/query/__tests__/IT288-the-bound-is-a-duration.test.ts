/**
 * IT-288 — a staleness bound is a duration, and the router was comparing it to a log position.
 *
 * `bounded_stale` came into the router as "the group's closed timestamp must cover the
 * query's `minLsn`". Those are two different quantities. A closed timestamp is an instant
 * (epoch milliseconds, minus a margin); `minLsn` is a position in a log, and the same
 * interface documents it as the session's last observed write for `read_your_writes`.
 * Comparing them is not a strictness setting — it is a unit error, and it failed in the
 * direction that serves wrong answers:
 *
 *   - a timestamp is ~1.7e12 and an LSN is four or five digits, so `closedTs >= minLsn`
 *     held for **any** node, however old its state;
 *   - and the level could not be asked for at all without a `minLsn`, so a caller who
 *     stated a bound in time got `E_CAPABILITY_GAP` instead.
 *
 * The cluster package decides this level in time (`FollowerReadBarrier` takes a clock and
 * a `maxStaleMs`; IT-178, and IT-304 for which clock). These cases put the router back on
 * that footing, and the last one holds the two implementations to the same answer for the
 * same numbers — which is the cross-check IT-179 claimed and could not make while the
 * units differed. "The same numbers" now includes the clock: both sides are told it, so a
 * disagreement is about the comparison and never about which instant each one read.
 */

import { describe, it, expect } from 'vitest';

import { FollowerReadBarrier } from '../../../../cluster/src/multiraft/FollowerReadBarrier';
import type { IFollowerReadSignals } from '../../../../cluster/src/multiraft/FollowerReadBarrier';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import { evaluateBoundedStaleSignal } from '../FollowerReadGate.js';
import type { FederatedNode, FederatedQuery, FollowerReadGate } from '../types.js';

/** An instant far from zero, so a value in LSN space cannot pass for a timestamp by accident. */
const NOW = 1_767_000_000_000;
const SECOND = 1_000;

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

function gateOf(closedTs: Record<string, number>): FollowerReadGate {
  return (_queryId, nodeId) => (closedTs[nodeId] === undefined ? undefined : { closedTs: closedTs[nodeId] });
}

/** A router whose clock is a number, so the required instant is arithmetic rather than a race. */
function routerAt(nowMs: number, closedTs: Record<string, number>): FederatedQueryRouter {
  const router = new FederatedQueryRouter({ nowMs: () => nowMs });
  router.setFollowerReadGate(gateOf(closedTs));
  for (const id of Object.keys(closedTs)) router.registerNode(node(id));
  return router;
}

describe('IT-288 the bound is a duration, not a log position', () => {
  it('serves a node inside the bound, and states the instant it required', () => {
    const router = routerAt(NOW, { n1: NOW - SECOND });
    const verdict = router.getConsistencyVerdict(query({ maxStaleMs: 5 * SECOND }));

    expect(verdict.satisfied).toBe(true);
    expect(verdict.eligibleNodeIds).toEqual(['n1']);
    // The verdict carries the instant the read had to beat, so a caller can log the
    // requirement rather than only the outcome.
    expect(verdict.requiredTs).toBe(NOW - 5 * SECOND);
    expect(verdict.reason).toBeUndefined();
  });

  it('refuses a node whose closed timestamp is older than the bound, naming both numbers', () => {
    const router = routerAt(NOW, { n1: NOW - 60 * SECOND });
    const verdict = router.getConsistencyVerdict(query({ maxStaleMs: 5 * SECOND }));

    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(verdict.blockedNodeIds).toEqual(['n1']);
    // The requirement is called what it is. It used to be printed as `minLsn=`, which
    // was the unit error showing through the message a caller had to debug from.
    expect(verdict.detail).toContain(`requiredTs=${NOW - 5 * SECOND}`);
    expect(verdict.detail).toContain(`closedTs=${NOW - 60 * SECOND}`);
  });

  it('does not serve a minute-old state to a query that also carried a session log position', () => {
    // The defect in one case: `minLsn` is four digits and a timestamp is sixteen, so the
    // comparison was satisfied by arithmetic rather than by freshness, and this read —
    // sixty seconds stale under a five-second bound — was served.
    const router = routerAt(NOW, { n1: NOW - 60 * SECOND });
    const verdict = router.getConsistencyVerdict(query({ maxStaleMs: 5 * SECOND, minLsn: 12_500 }));

    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
  });

  it('refuses a bound that was not stated, and names the field rather than the level', () => {
    const router = routerAt(NOW, { n1: NOW });
    const verdict = router.getConsistencyVerdict(query({ minLsn: 12_500 }));

    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_CAPABILITY_GAP');
    expect(verdict.detail).toContain('maxStaleMs');
    // A caller who passed a log position is told why it is not one, instead of being
    // left to infer it from a refusal about a field they never heard of.
    expect(verdict.detail).toContain('minLsn');
  });

  it('refuses a bound that is not a duration', () => {
    for (const maxStaleMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const router = routerAt(NOW, { n1: NOW });
      const verdict = router.getConsistencyVerdict(query({ maxStaleMs }));
      expect(verdict.satisfied, `maxStaleMs=${String(maxStaleMs)}`).toBe(false);
      expect(verdict.reason, `maxStaleMs=${String(maxStaleMs)}`).toBe('E_CAPABILITY_GAP');
    }
  });

  it('refuses by name when no gate is registered, before asking about the bound', () => {
    const router = new FederatedQueryRouter({ nowMs: () => NOW });
    router.registerNode(node('n1'));
    const verdict = router.getConsistencyVerdict(query({ maxStaleMs: 5 * SECOND }));
    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_CAPABILITY_GAP');
    expect(verdict.detail).toContain('gate');
  });
});

describe('IT-288 the router and the cluster barrier agree, for the same numbers', () => {
  it('matches allow and refuse across the boundary, in milliseconds', async () => {
    // The boundary is the point of the comparison: an implementation that used `>` where
    // the other used `>=` would agree everywhere except exactly at `now - maxStaleMs`,
    // which is the one instant a bound is defined by.
    const cases: ReadonlyArray<{ closedTs: number; maxStaleMs: number }> = [
      { closedTs: NOW, maxStaleMs: SECOND },
      { closedTs: NOW - SECOND, maxStaleMs: SECOND },
      { closedTs: NOW - SECOND - 1, maxStaleMs: SECOND },
      { closedTs: NOW - 3_600 * SECOND, maxStaleMs: 5 * SECOND },
      { closedTs: 0, maxStaleMs: 0 },
    ];

    for (const { closedTs, maxStaleMs } of cases) {
      const local = evaluateBoundedStaleSignal('q', 'n1', { closedTs }, NOW - maxStaleMs);
      // The barrier's clock is the node's, and this comparison is about the same numbers on
      // both sides — so the node's clock is stated too. Until IT-304 the barrier derived its
      // bound from `nowMs` on the request, and this case could compare the two
      // implementations by passing the instant; now that a duration is measured on the
      // judge's clock, the instant has to be given to the judge instead.
      const barrier = new FollowerReadBarrier({ closedTimestamp: () => closedTs } as IFollowerReadSignals, {
        now: () => NOW,
      });
      const remote = await barrier.decide({
        queryId: 'q',
        groupId: 'G',
        nodeId: 'n1',
        mode: 'bounded_stale',
        nowMs: NOW,
        maxStaleMs,
      });

      const label = `closedTs=${closedTs} maxStaleMs=${maxStaleMs}`;
      expect(local.allowed, label).toBe(remote.allowed);
      expect(local.allowed ? undefined : local.reason, label).toBe(remote.reason);
    }
  });

  it('answers E_NO_CLOSED_TS on both sides when the node has never reported one', async () => {
    const local = evaluateBoundedStaleSignal('q', 'n1', undefined, NOW);
    const barrier = new FollowerReadBarrier({ closedTimestamp: () => undefined } as IFollowerReadSignals, {
      now: () => NOW,
    });
    const remote = await barrier.decide({
      queryId: 'q',
      groupId: 'G',
      nodeId: 'n1',
      mode: 'bounded_stale',
      nowMs: NOW,
      maxStaleMs: SECOND,
    });
    expect(local.allowed).toBe(false);
    expect(local.allowed ? undefined : local.reason).toBe('E_NO_CLOSED_TS');
    expect(remote.allowed).toBe(false);
    expect(remote.reason).toBe('E_NO_CLOSED_TS');
  });
});
