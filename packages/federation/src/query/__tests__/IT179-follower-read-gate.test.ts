/**
 * IT-179-C — wire the follower read barrier into the query router's single
 * consistency verdict seam.
 *
 * The router already owns the one consistency gate (`getConsistencyVerdict`).
 * This iteration adds an optional, engine-agnostic follower-read signal port:
 *   - `bounded_stale` reads are served only when the group closed timestamp
 *     covers the query's required LSN, else a named refusal;
 *   - `strong` reads additionally require a quorum-confirmed ReadIndex and an
 *     appliedIndex that caught up, else a named refusal;
 *   - with no port registered, behaviour is byte-for-byte the historical one.
 *
 * The pure evaluator is cross-checked against the cluster barrier primitive
 * so the two layers cannot drift apart in their named semantics. No module
 * mock: signal sources are real in-memory objects.
 */

import { describe, it, expect } from 'vitest';
import { FederatedQueryRouter } from '../FederatedQueryRouter.js';
import { evaluateStrongSignal, evaluateBoundedStaleSignal } from '../FollowerReadGate.js';
import type { FollowerReadDecision } from '../FollowerReadGate.js';
import type { FederatedNode, FederatedQuery, FollowerReadGate, FollowerReadSignal } from '../types.js';
import { FollowerReadBarrier } from '../../../../cluster/src/multiraft/FollowerReadBarrier';
import type { IFollowerReadSignals } from '../../../../cluster/src/multiraft/FollowerReadBarrier';

/** Read the named reason off a decision, narrowing the discriminated union. */
function reasonOf(decision: FollowerReadDecision): string | undefined {
  return decision.allowed ? undefined : decision.reason;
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

/**
 * An instant far from zero, and one second in milliseconds.
 *
 * The `bounded_stale` cases below were written in small integers — a closed timestamp of
 * 1 000 against a requirement of 50 — and that is exactly why the unit error survived
 * them: any two small numbers compare the way the case expected. IT-288 moved the level
 * to the clock, and these cases now use the scale the level is decided on.
 */
const NOW = 1_767_000_000_000;
const SECOND = 1_000;

/** A router whose clock is the anchor above, so every bounded-stale case is repeatable. */
function routerAt(nowMs = NOW): FederatedQueryRouter {
  return new FederatedQueryRouter({ nowMs: () => nowMs });
}

function query(over: Partial<FederatedQuery> = {}): FederatedQuery {
  return {
    id: 'q-1',
    sql: 'SELECT v FROM t WHERE k = $1',
    intent: 'read',
    consistency: 'strong',
    targetShards: [],
    timeoutMs: 5000,
    ...over,
  };
}

/** A real signal source backed by in-memory maps. */
function signalSource(map: Record<string, FollowerReadSignal>): FollowerReadGate {
  return (_queryId, nodeId) => map[nodeId];
}

describe('IT-179-C FollowerReadGate evaluator', () => {
  it('agrees with the cluster barrier on a caught-up strong read', async () => {
    const signal: FollowerReadSignal = {
      readIndex: { index: 100, quorumConfirmed: true },
      appliedIndex: 100,
    };
    const local = evaluateStrongSignal('q', 'n1', signal);
    const barrier = new FollowerReadBarrier({
      readIndex: () => signal.readIndex,
      appliedIndex: () => signal.appliedIndex,
    } as IFollowerReadSignals);
    const remote = await barrier.decide({
      queryId: 'q',
      groupId: 'G',
      nodeId: 'n1',
      mode: 'strong',
    });
    expect(local.allowed).toBe(remote.allowed);
    expect(reasonOf(local)).toBe(remote.reason);
  });

  it('agrees with the cluster barrier on a lagging strong read', async () => {
    const signal: FollowerReadSignal = {
      readIndex: { index: 100, quorumConfirmed: true },
      appliedIndex: 99,
    };
    const local = evaluateStrongSignal('q', 'n1', signal);
    const barrier = new FollowerReadBarrier({
      readIndex: () => signal.readIndex,
      appliedIndex: () => signal.appliedIndex,
    } as IFollowerReadSignals);
    const remote = await barrier.decide({
      queryId: 'q',
      groupId: 'G',
      nodeId: 'n1',
      mode: 'strong',
    });
    expect(local.allowed).toBe(remote.allowed);
    expect(reasonOf(local)).toBe('E_FOLLOWER_BEHIND');
    expect(reasonOf(local)).toBe(remote.reason);
  });

  it('agrees with the cluster barrier on a quorum-unconfirmed strong read', async () => {
    const signal: FollowerReadSignal = {
      readIndex: { index: 100, quorumConfirmed: false },
      appliedIndex: 100,
    };
    const local = evaluateStrongSignal('q', 'n1', signal);
    const barrier = new FollowerReadBarrier({
      readIndex: () => signal.readIndex,
      appliedIndex: () => signal.appliedIndex,
    } as IFollowerReadSignals);
    const remote = await barrier.decide({
      queryId: 'q',
      groupId: 'G',
      nodeId: 'n1',
      mode: 'strong',
    });
    expect(reasonOf(local)).toBe('E_QUORUM_UNCONFIRMED');
    expect(reasonOf(local)).toBe(remote.reason);
  });

  it('agrees with the cluster barrier on bounded-stale coverage and breach', async () => {
    const covered = evaluateBoundedStaleSignal('q', 'n1', { closedTs: 1000 }, 950);
    const breached = evaluateBoundedStaleSignal('q', 'n1', { closedTs: 900 }, 950);
    const barrier = new FollowerReadBarrier({ closedTimestamp: () => 900 } as IFollowerReadSignals);
    const remote = await barrier.decide({
      queryId: 'q',
      groupId: 'G',
      nodeId: 'n1',
      mode: 'bounded_stale',
      minTs: 950,
    });
    expect(covered.allowed).toBe(true);
    expect(breached.allowed).toBe(remote.allowed);
    expect(reasonOf(breached)).toBe('E_STALE_BOUND_EXCEEDED');
    expect(reasonOf(breached)).toBe(remote.reason);
  });

  it('names missing signals as capability gaps', () => {
    expect(reasonOf(evaluateStrongSignal('q', 'n1', undefined))).toBe('E_CAPABILITY_GAP');
    expect(reasonOf(evaluateStrongSignal('q', 'n1', { appliedIndex: 5 }))).toBe('E_CAPABILITY_GAP');
    expect(reasonOf(evaluateStrongSignal('q', 'n1', { readIndex: { index: 5, quorumConfirmed: true } }))).toBe(
      'E_FOLLOWER_BEHIND',
    );
    expect(reasonOf(evaluateBoundedStaleSignal('q', 'n1', undefined, 10))).toBe('E_NO_CLOSED_TS');
  });
});

describe('IT-179-C router integration', () => {
  it('keeps the historical strong path byte-identical when no gate is registered', () => {
    const router = new FederatedQueryRouter(undefined, (id) =>
      id === 'n1' ? { appliedLsn: 100, lagMs: 0 } : { appliedLsn: 10, lagMs: 900 },
    );
    router.registerNode(node('n1'));
    router.registerNode(node('n2'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'strong', minLsn: 50 }));
    expect(verdict.gateActive).toBe(true);
    expect(verdict.eligibleNodeIds).toEqual(['n1']);
    expect(verdict.blockedNodeIds).toEqual(['n2']);
    expect(verdict.reason).toBeUndefined();
  });

  it('refuses bounded_stale by name when no gate is registered', () => {
    const router = routerAt();
    router.registerNode(node('n1'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'bounded_stale', maxStaleMs: SECOND }));
    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_CAPABILITY_GAP');
    expect(verdict.eligibleNodeIds).toEqual([]);
  });

  it('serves bounded_stale only from nodes whose closed timestamp covers the instant asked for', () => {
    const router = routerAt();
    router.setFollowerReadGate(
      signalSource({
        n1: { closedTs: NOW - SECOND },
        n2: { closedTs: NOW - 60 * SECOND },
      }),
    );
    router.registerNode(node('n1'));
    router.registerNode(node('n2'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'bounded_stale', maxStaleMs: 5 * SECOND }));
    expect(verdict.gateActive).toBe(true);
    expect(verdict.satisfied).toBe(true);
    expect(verdict.eligibleNodeIds).toEqual(['n1']);
    expect(verdict.blockedNodeIds).toEqual(['n2']);
  });

  it('names the stale-bound breach through the verdict reason', () => {
    const router = routerAt();
    router.setFollowerReadGate(signalSource({ n1: { closedTs: NOW - 60 * SECOND } }));
    router.registerNode(node('n1'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'bounded_stale', maxStaleMs: 5 * SECOND }));
    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(verdict.detail).toContain(`closedTs=${NOW - 60 * SECOND}`);
  });

  it('tightens strong reads with a registered follower gate', () => {
    const router = new FederatedQueryRouter(undefined, () => ({ appliedLsn: 100, lagMs: 0 }));
    router.setFollowerReadGate(
      signalSource({
        n1: { readIndex: { index: 100, quorumConfirmed: true }, appliedIndex: 100 },
        n2: { readIndex: { index: 100, quorumConfirmed: true }, appliedIndex: 90 },
      }),
    );
    router.registerNode(node('n1'));
    router.registerNode(node('n2'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'strong', minLsn: 50 }));
    expect(verdict.eligibleNodeIds).toEqual(['n1']);
    expect(verdict.blockedNodeIds).toEqual(['n2']);
  });

  it('blocks strong reads when the follower gate is lagging behind', () => {
    const router = new FederatedQueryRouter();
    router.setFollowerReadGate(
      signalSource({ n1: { readIndex: { index: 100, quorumConfirmed: true }, appliedIndex: 90 } }),
    );
    router.registerNode(node('n1'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'strong' }));
    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_FOLLOWER_BEHIND');
  });

  it('does not change eventual reads even with a gate registered', () => {
    const router = new FederatedQueryRouter();
    router.setFollowerReadGate(signalSource({ n1: { closedTs: 0 } }));
    router.registerNode(node('n1'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'eventual' }));
    expect(verdict.gateActive).toBe(false);
    expect(verdict.eligibleNodeIds).toEqual(['n1']);
  });

  it('a bounded_stale query without a duration is refused by name', () => {
    const router = routerAt();
    router.setFollowerReadGate(signalSource({ n1: { closedTs: NOW } }));
    router.registerNode(node('n1'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'bounded_stale' }));
    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('E_CAPABILITY_GAP');
    // The field it names is the one a caller has to supply. It used to be `minLsn`,
    // which is the quantity the level does not use (IT-288).
    expect(verdict.detail).toContain('maxStaleMs');
  });

  it('names the no-eligible-node case when the gate has no nodes to decide', () => {
    const router = routerAt();
    router.setFollowerReadGate(signalSource({}));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'bounded_stale', maxStaleMs: SECOND }));
    expect(verdict.satisfied).toBe(false);
    expect(verdict.reason).toBe('no-eligible-node');
    expect(verdict.detail).toMatch(/no nodes registered/i);
  });

  it('aggregates multiple named blockers into the verdict detail', () => {
    const router = routerAt();
    router.setFollowerReadGate(
      signalSource({
        n1: { closedTs: NOW - 60 * SECOND },
        n2: { closedTs: NOW - 120 * SECOND },
      }),
    );
    router.registerNode(node('n1'));
    router.registerNode(node('n2'));
    const verdict = router.getConsistencyVerdict(query({ consistency: 'bounded_stale', maxStaleMs: 5 * SECOND }));
    expect(verdict.blockedNodeIds).toEqual(['n1', 'n2']);
    expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
    expect(verdict.detail).toMatch(/n1:/);
    expect(verdict.detail).toMatch(/n2:/);
  });
});
