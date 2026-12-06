/**
 * IT-179 lane C — load-aware Multi-Raft leader balancing.
 *
 * Leader placement is a pure decision, decoupled from leader election: the
 * balancer reads a snapshot of groups and per-node load signals through an
 * injected port and returns the transfers a host should execute. It never
 * performs a transfer itself and never touches consensus state.
 *
 * These tests use real in-memory signal objects behind the port; there are no
 * mock modules and no behaviour-faking stubs.
 */

import { describe, it, expect } from 'vitest';
import {
  planLeaderTransfers,
  LeaderBalancer,
  type GroupLeaderInfo,
  type ILeaderLoadSource,
  type LeaderBalancerConfig,
  type LeaderTransfer,
} from '../../multiraft/LeaderBalancer';

/** A real, mutable load-signal source backed by a Map. */
class MapLoadSource implements ILeaderLoadSource {
  readonly loads = new Map<string, number | undefined>();
  readonly queries: string[] = [];

  set(nodeId: string, load: number | undefined): this {
    this.loads.set(nodeId, load);
    return this;
  }

  load(nodeId: string): number | undefined {
    this.queries.push(nodeId);
    return this.loads.get(nodeId);
  }
}

function group(groupId: string, leaderId: string, followerIds: string[]): GroupLeaderInfo {
  return { groupId, leaderId, followerIds };
}

function pairs(transfers: LeaderTransfer[]): Array<[string, string, string]> {
  return transfers.map((t) => [t.groupId, t.fromNodeId, t.toNodeId]);
}

/** Three groups with deltas 20, 50 and 35 and distinct target nodes. */
function threeImbalancedGroups(): GroupLeaderInfo[] {
  return [group('g-a', 'n1', ['n2']), group('g-b', 'n3', ['n4']), group('g-c', 'n5', ['n6'])];
}

function threeGroupSource(): MapLoadSource {
  return new MapLoadSource().set('n1', 100).set('n2', 80).set('n3', 100).set('n4', 50).set('n5', 100).set('n6', 65);
}

describe('IT-179 LeaderBalancer', () => {
  describe('no work and safe defaults', () => {
    it('returns no transfers for an empty group list', () => {
      expect(planLeaderTransfers([], {}, new MapLoadSource())).toEqual([]);
    });

    it('returns no transfers when no node has a load signal', () => {
      const groups = [group('g-1', 'n1', ['n2', 'n3'])];
      expect(planLeaderTransfers(groups, {}, new MapLoadSource())).toEqual([]);
    });

    it('treats a missing load port as a safe no-op instead of assuming idle nodes', () => {
      const groups = [group('g-1', 'n1', ['n2'])];
      const withoutPort = planLeaderTransfers(groups, {}, undefined as unknown as ILeaderLoadSource);
      expect(withoutPort).toEqual([]);
    });

    it('skips a group whose leader has no signal', () => {
      const source = new MapLoadSource().set('n2', 0);
      expect(planLeaderTransfers([group('g-1', 'n1', ['n2'])], {}, source)).toEqual([]);
    });
  });

  describe('imbalance threshold', () => {
    it('proposes a transfer when the best follower is below the leader by more than maxImbalance', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 50);
      const transfers = planLeaderTransfers([group('g-1', 'n1', ['n2'])], { maxImbalance: 10 }, source);
      expect(pairs(transfers)).toEqual([['g-1', 'n1', 'n2']]);
    });

    it('proposes nothing when the delta equals maxImbalance exactly', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 90);
      expect(planLeaderTransfers([group('g-1', 'n1', ['n2'])], { maxImbalance: 10 }, source)).toEqual([]);
    });

    it('uses a default maxImbalance of 10', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 90).set('n3', 100).set('n4', 89.9);
      const groups = [group('g-1', 'n1', ['n2']), group('g-2', 'n3', ['n4'])];
      expect(pairs(planLeaderTransfers(groups, {}, source))).toEqual([['g-2', 'n3', 'n4']]);
    });
  });

  describe('eligible followers', () => {
    it('skips followers without a signal and never assumes they are idle', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', undefined).set('n3', 80);
      const transfers = planLeaderTransfers([group('g-1', 'n1', ['n2', 'n3'])], { maxImbalance: 10 }, source);
      expect(pairs(transfers)).toEqual([['g-1', 'n1', 'n3']]);
    });

    it('ignores nodes that are not listed as followers', () => {
      const source = new MapLoadSource().set('n1', 100).set('n-outside', 0);
      expect(planLeaderTransfers([group('g-1', 'n1', ['n2'])], { maxImbalance: 10 }, source)).toEqual([]);
      expect(source.queries).not.toContain('n-outside');
    });

    it('treats non-finite leader and follower loads as absent signals', () => {
      const groups = [
        group('g-nan-leader', 'nan-node', ['n2']),
        group('g-inf-leader', 'inf-node', ['n2']),
        group('g-finite-leader', 'n1', ['nan-follower', 'inf-follower', 'ninf-follower']),
      ];
      const source = new MapLoadSource()
        .set('nan-node', Number.NaN)
        .set('inf-node', Number.POSITIVE_INFINITY)
        .set('n1', 100)
        .set('nan-follower', Number.NaN)
        .set('inf-follower', Number.POSITIVE_INFINITY)
        .set('ninf-follower', Number.NEGATIVE_INFINITY);
      expect(planLeaderTransfers(groups, { maxImbalance: 10 }, source)).toEqual([]);
    });

    it('selects the least-loaded eligible follower', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 70).set('n3', 40).set('n4', 60);
      const transfers = planLeaderTransfers([group('g-1', 'n1', ['n2', 'n3', 'n4'])], { maxImbalance: 10 }, source);
      expect(pairs(transfers)).toEqual([['g-1', 'n1', 'n3']]);
    });
  });

  describe('ordering and per-tick limits', () => {
    it('sorts candidates by descending load delta', () => {
      const transfers = planLeaderTransfers(threeImbalancedGroups(), { maxImbalance: 10 }, threeGroupSource());
      expect(pairs(transfers)).toEqual([
        ['g-b', 'n3', 'n4'],
        ['g-c', 'n5', 'n6'],
        ['g-a', 'n1', 'n2'],
      ]);
    });

    it('breaks equal-delta ties by groupId lexicographically', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 60).set('n3', 100).set('n4', 60);
      const groups = [group('g-b', 'n3', ['n4']), group('g-a', 'n1', ['n2'])];
      expect(pairs(planLeaderTransfers(groups, { maxImbalance: 10 }, source))).toEqual([
        ['g-a', 'n1', 'n2'],
        ['g-b', 'n3', 'n4'],
      ]);
    });

    it('caps proposals at maxTransfersPerTick', () => {
      const transfers = planLeaderTransfers(
        threeImbalancedGroups(),
        { maxImbalance: 10, maxTransfersPerTick: 2 },
        threeGroupSource(),
      );
      expect(pairs(transfers)).toEqual([
        ['g-b', 'n3', 'n4'],
        ['g-c', 'n5', 'n6'],
      ]);
    });

    it('treats a zero per-tick cap as no transfers', () => {
      expect(
        planLeaderTransfers(threeImbalancedGroups(), { maxImbalance: 10, maxTransfersPerTick: 0 }, threeGroupSource()),
      ).toEqual([]);
    });

    it('allows all candidates when no cap is configured', () => {
      const transfers = planLeaderTransfers(threeImbalancedGroups(), { maxImbalance: 10 }, threeGroupSource());
      expect(transfers).toHaveLength(3);
    });
  });

  describe('stampede avoidance', () => {
    it('keeps only one transfer per target node, with the lowest groupId winning a tie', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 100).set('n-hot', 10).set('n-mid', 50);
      const groups = [group('g-b', 'n2', ['n-hot', 'n-mid']), group('g-a', 'n1', ['n-hot', 'n-mid'])];
      expect(pairs(planLeaderTransfers(groups, { maxImbalance: 10 }, source))).toEqual([['g-a', 'n1', 'n-hot']]);
    });

    it('proposes at most one transfer per group even when several followers qualify', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 20).set('n3', 30).set('n4', 40);
      const transfers = planLeaderTransfers([group('g-1', 'n1', ['n2', 'n3', 'n4'])], { maxImbalance: 10 }, source);
      expect(pairs(transfers)).toEqual([['g-1', 'n1', 'n2']]);
    });

    it('deduplicates repeated entries for the same group', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 20);
      const duplicated = [group('g-1', 'n1', ['n2']), group('g-1', 'n1', ['n2'])];
      expect(pairs(planLeaderTransfers(duplicated, { maxImbalance: 10 }, source))).toEqual([['g-1', 'n1', 'n2']]);
    });
  });

  describe('validation and stateful facade', () => {
    it('throws invalid groupId for an empty group id', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 20);
      expect(() => planLeaderTransfers([group('', 'n1', ['n2'])], { maxImbalance: 10 }, source)).toThrow(
        'invalid groupId',
      );
    });

    it('LeaderBalancer retains its config and load source across plans', () => {
      const source = new MapLoadSource().set('n1', 100).set('n2', 80).set('n3', 100).set('n4', 80);
      const balancer = new LeaderBalancer({ maxImbalance: 5, maxTransfersPerTick: 1 }, source);
      expect(pairs(balancer.plan([group('g-1', 'n1', ['n2'])]))).toEqual([['g-1', 'n1', 'n2']]);
      expect(pairs(balancer.plan([group('g-2', 'n3', ['n4'])]))).toEqual([['g-2', 'n3', 'n4']]);
      expect(balancer.plan([])).toEqual([]);
      expect(source.queries).toEqual(['n1', 'n2', 'n3', 'n4']);
    });
  });
});
