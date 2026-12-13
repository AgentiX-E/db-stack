/**
 * IT-178-A — follower read barrier with closed timestamps.
 *
 * The blueprint (K-42) requires two distinct follower-read modes:
 *   - `strong` reads must observe a leader ReadIndex confirmed by quorum and a
 *     replica appliedIndex that has caught up to it; a lagging replica is
 *     refused with the named `E_FOLLOWER_BEHIND`, never served optimistically.
 *   - `bounded_stale` reads may be served from any replica once the group's
 *     closed timestamp covers the query's required timestamp, without a
 *     ReadIndex round trip.
 *
 * Every signal arrives through an injected port. The barrier knows nothing
 * about Raft internals, SQL, or a particular engine — it compares numbers a
 * host supplies. With no port registered the gate refuses by name
 * (`E_CAPABILITY_GAP`); it never silently degrades to an unsafe serve.
 *
 * These tests use real in-memory state objects behind the ports, no mock and
 * no weakened assertion.
 */

import { describe, it, expect } from 'vitest';
import {
  FollowerReadBarrier,
  type ReadMode,
  type FollowerReadRequest,
  type FollowerReadRejectReason,
  type IFollowerReadSignals,
} from '../../multiraft/FollowerReadBarrier';

/** A real, mutable group-state object the signal ports read from. */
class GroupSignals implements IFollowerReadSignals {
  readonly readIndices = new Map<string, { index: number; quorumConfirmed: boolean }>();
  readonly applied = new Map<string, number>();
  readonly closed = new Map<string, number>();

  setReadIndex(groupId: string, index: number, quorumConfirmed: boolean): void {
    this.readIndices.set(groupId, { index, quorumConfirmed });
  }
  setApplied(groupId: string, nodeId: string, index: number): void {
    this.applied.set(`${groupId}/${nodeId}`, index);
  }
  setClosed(groupId: string, ts: number): void {
    this.closed.set(groupId, ts);
  }
  readIndex(groupId: string): { index: number; quorumConfirmed: boolean } | undefined {
    return this.readIndices.get(groupId);
  }
  appliedIndex(groupId: string, nodeId: string): number | undefined {
    return this.applied.get(`${groupId}/${nodeId}`);
  }
  closedTimestamp(groupId: string): number | undefined {
    return this.closed.get(groupId);
  }
}

function request(mode: ReadMode, over: Partial<FollowerReadRequest> = {}): FollowerReadRequest {
  return { queryId: 'q-1', groupId: 'G0000', nodeId: 'n-replica', mode, ...over };
}

function strongSignals(): GroupSignals {
  const signals = new GroupSignals();
  signals.setReadIndex('G0000', 100, true);
  signals.setApplied('G0000', 'n-replica', 100);
  return signals;
}

describe('IT-178-A FollowerReadBarrier', () => {
  describe('strong mode', () => {
    it('allows a caught-up replica when quorum confirmed the ReadIndex', async () => {
      const barrier = new FollowerReadBarrier(strongSignals());
      const verdict = await barrier.decide(request('strong'));
      expect(verdict.allowed).toBe(true);
      expect(verdict.mode).toBe('strong');
      expect(verdict.reason).toBeUndefined();
      expect(verdict.witness?.readIndex).toBe(100);
      expect(verdict.witness?.appliedIndex).toBe(100);
    });

    it('refuses with E_QUORUM_UNCONFIRMED when the ReadIndex lacks quorum', async () => {
      const signals = strongSignals();
      signals.setReadIndex('G0000', 100, false);
      const verdict = await new FollowerReadBarrier(signals).decide(request('strong'));
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_QUORUM_UNCONFIRMED');
      expect(verdict.witness).toBeUndefined();
    });

    it('refuses with E_FOLLOWER_BEHIND when appliedIndex trails the ReadIndex', async () => {
      const signals = strongSignals();
      signals.setApplied('G0000', 'n-replica', 99);
      const verdict = await new FollowerReadBarrier(signals).decide(request('strong'));
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_FOLLOWER_BEHIND');
      expect(verdict.detail).toMatch(/appliedIndex=99/);
      expect(verdict.detail).toMatch(/readIndex=100/);
    });

    it('refuses with E_FOLLOWER_BEHIND when the replica has no applied signal', async () => {
      const signals = new GroupSignals();
      signals.setReadIndex('G0000', 100, true);
      const verdict = await new FollowerReadBarrier(signals).decide(request('strong'));
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_FOLLOWER_BEHIND');
    });

    it('refuses with E_CAPABILITY_GAP when the ReadIndex signal is absent', async () => {
      const signals = new GroupSignals();
      signals.setApplied('G0000', 'n-replica', 100);
      const verdict = await new FollowerReadBarrier(signals).decide(request('strong'));
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_CAPABILITY_GAP');
      expect(verdict.detail).toMatch(/readIndex/i);
    });

    it('allows an appliedIndex exactly equal to the ReadIndex (boundary)', async () => {
      const verdict = await new FollowerReadBarrier(strongSignals()).decide(request('strong'));
      expect(verdict.allowed).toBe(true);
    });

    it('routes signals by groupId, not by a single global slot', async () => {
      const signals = new GroupSignals();
      signals.setReadIndex('G0000', 50, true);
      signals.setApplied('G0000', 'n-replica', 50);
      signals.setReadIndex('G0001', 900, true);
      signals.setApplied('G0001', 'n-replica', 1);
      const ok = await new FollowerReadBarrier(signals).decide(request('strong', { groupId: 'G0000' }));
      const lag = await new FollowerReadBarrier(signals).decide(request('strong', { groupId: 'G0001' }));
      expect(ok.allowed).toBe(true);
      expect(lag.reason).toBe('E_FOLLOWER_BEHIND');
    });
  });

  describe('bounded_stale mode', () => {
    /**
     * The node's own clock, stated rather than waited for.
     *
     * Until IT-304 these cases passed `nowMs` on the request and expected the bound to
     * be derived from it — which was the defect the barrier had: a duration converted
     * with a caller's clock is a different bound per caller. The instant below is the
     * node's, injected, so the arithmetic these cases assert is unchanged and the clock
     * the arithmetic uses is the one the proof is stamped by.
     */
    const NODE_NOW = 1200;

    function staleSignals(closedTs: number): GroupSignals {
      const signals = new GroupSignals();
      signals.setClosed('G0000', closedTs);
      return signals;
    }

    function barrierAt(closedTs: number): FollowerReadBarrier {
      return new FollowerReadBarrier(staleSignals(closedTs), { now: () => NODE_NOW });
    }

    it('allows a read whose minTs is covered by the closed timestamp', async () => {
      const verdict = await barrierAt(1000).decide(request('bounded_stale', { minTs: 950 }));
      expect(verdict.allowed).toBe(true);
      expect(verdict.mode).toBe('bounded_stale');
      expect(verdict.witness?.closedTs).toBe(1000);
      expect(verdict.witness?.requiredTs).toBe(950);
    });

    it('derives requiredTs from the node clock when minTs is absent', async () => {
      const verdict = await barrierAt(1000).decide(request('bounded_stale', { maxStaleMs: 250 }));
      expect(verdict.allowed).toBe(true);
      expect(verdict.witness?.requiredTs).toBe(950);
      expect(verdict.witness?.nowMs).toBe(NODE_NOW);
    });

    it('does not derive requiredTs from a clock the caller states', async () => {
      // The seam IT-304 closed: a caller's `nowMs` is reported as skew and never used
      // as the bound. `requiredTs` is the node's answer, whichever clock asked.
      const verdict = await barrierAt(1000).decide(request('bounded_stale', { nowMs: 1200, maxStaleMs: 250 }));
      expect(verdict.witness?.requiredTs).toBe(950);
      expect(verdict.witness?.clockSkewMs).toBe(0);

      const behind = await barrierAt(1000).decide(request('bounded_stale', { nowMs: 200, maxStaleMs: 250 }));
      expect(behind.witness?.requiredTs).toBe(950);
      expect(behind.witness?.clockSkewMs).toBe(-1000);
    });

    it('refuses with E_STALE_BOUND_EXCEEDED when closedTs predates minTs', async () => {
      const verdict = await barrierAt(900).decide(request('bounded_stale', { minTs: 950 }));
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
      expect(verdict.detail).toMatch(/closedTs=900/);
    });

    it('refuses with E_STALE_BOUND_EXCEEDED when closedTs is older than maxStaleMs', async () => {
      const verdict = await barrierAt(800).decide(request('bounded_stale', { maxStaleMs: 250 }));
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_STALE_BOUND_EXCEEDED');
      expect(verdict.detail).toMatch(/maxStaleMs/);
    });

    it('allows a closedTs exactly at the stale boundary (inclusive)', async () => {
      const verdict = await barrierAt(950).decide(request('bounded_stale', { maxStaleMs: 250 }));
      expect(verdict.allowed).toBe(true);
    });

    it('refuses with E_NO_CLOSED_TS when the group has no closed timestamp', async () => {
      const verdict = await new FollowerReadBarrier(new GroupSignals()).decide(
        request('bounded_stale', { minTs: 950 }),
      );
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_NO_CLOSED_TS');
    });

    it('refuses with E_CAPABILITY_GAP when neither minTs nor a stale window is supplied', async () => {
      const verdict = await barrierAt(1000).decide(request('bounded_stale'));
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toBe('E_CAPABILITY_GAP');
    });

    it('does not consult ReadIndex or appliedIndex in bounded_stale mode', async () => {
      const signals = strongSignals();
      signals.setClosed('G0000', 1000);
      const verdict = await new FollowerReadBarrier(signals, { now: () => NODE_NOW }).decide(
        request('bounded_stale', { minTs: 950 }),
      );
      expect(verdict.allowed).toBe(true);
      expect(verdict.witness?.readIndex).toBeUndefined();
      expect(verdict.witness?.appliedIndex).toBeUndefined();
    });
  });

  describe('capability gaps and defaults', () => {
    it('refuses by name with no signals at all (never a silent unsafe serve)', async () => {
      const strongVerdict = await new FollowerReadBarrier(new GroupSignals()).decide(request('strong'));
      const staleVerdict = await new FollowerReadBarrier(new GroupSignals()).decide(
        request('bounded_stale', { minTs: 1, nowMs: 2 }),
      );
      expect(strongVerdict.reason).toBe('E_CAPABILITY_GAP');
      expect(staleVerdict.reason).toBe('E_NO_CLOSED_TS');
    });

    it('accepts an optional port subset: a stale-only signal service serves bounded reads only', async () => {
      const signals = new GroupSignals();
      signals.setClosed('G0000', 500);
      const barrier = new FollowerReadBarrier(signals);
      const stale = await barrier.decide(request('bounded_stale', { minTs: 400, nowMs: 600 }));
      const strong = await barrier.decide(request('strong'));
      expect(stale.allowed).toBe(true);
      expect(strong.reason).toBe('E_CAPABILITY_GAP');
    });

    it('names every refusal reason as a stable wire value', () => {
      const reasons: FollowerReadRejectReason[] = [
        'E_FOLLOWER_BEHIND',
        'E_QUORUM_UNCONFIRMED',
        'E_STALE_BOUND_EXCEEDED',
        'E_NO_CLOSED_TS',
        'E_CAPABILITY_GAP',
      ];
      expect(new Set(reasons).size).toBe(5);
    });
  });
});
