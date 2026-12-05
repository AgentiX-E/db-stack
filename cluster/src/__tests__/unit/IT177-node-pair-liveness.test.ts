/**
 * IT-177-B — node-pair coalesced liveness batches.
 *
 * The blueprint (K-43) requires liveness probes to be batched per ordered
 * node pair `(from, to)` rather than per Raft group, so the number of batches
 * per tick is O(1) in the number of groups. Each batch carries tuples of
 * `(groupId, term, commitIndex, token)`; the receiver demultiplexes by
 * groupId and rejects unknown groups and duplicate tuples by name.
 *
 * These tests are pure-data driven: no sockets, no timer, no mock. They pin
 * the compression invariant and the negative cases the design document asserts.
 */

import { describe, it, expect } from 'vitest';
import { batchHeartbeats, demultiplex, type HeartbeatTuple } from '../../multiraft/NodePairLiveness';

function tuple(groupId: string, index = 1, term = 1, token = 't'): HeartbeatTuple {
  return { groupId, term, commitIndex: index, token };
}

describe('IT-177-B NodePairLiveness', () => {
  it('produces one batch per ordered node pair regardless of group count', () => {
    const few = batchHeartbeats(5, [tuple('G0000'), tuple('G0001'), tuple('G0002')]);
    const manyTuples = Array.from({ length: 1024 }, (_, i) => tuple(`G${String(i).padStart(4, '0')}`));
    const many = batchHeartbeats(5, manyTuples);
    // 5 nodes => 5 * 4 = 20 ordered pairs in both cases.
    expect(few).toHaveLength(20);
    expect(many).toHaveLength(20);
  });

  it('packs every tuple into exactly one pair batch', () => {
    const tuples = [tuple('G0000'), tuple('G0001'), tuple('G0002')];
    const batches = batchHeartbeats(3, tuples);
    const total = batches.reduce((sum, b) => sum + b.tuples.length, 0);
    // Each tuple is present once per ordered pair: (n-1) copies.
    expect(total).toBe(tuples.length * (3 - 1));
  });

  it('demultiplexes a batch back to per-group state', () => {
    const batches = batchHeartbeats(3, [tuple('G0000', 41, 2, 'a'), tuple('G0001', 7, 1, 'b')]);
    const view = demultiplex(batches, { G0000: 1, G0001: 1 });
    expect(view.get('G0000')).toEqual({ term: 2, commitIndex: 41, token: 'a' });
    expect(view.get('G0001')).toEqual({ term: 1, commitIndex: 7, token: 'b' });
  });

  it('rejects a tuple for an unknown group by name', () => {
    const batches = batchHeartbeats(2, [tuple('GHOST')]);
    expect(() => demultiplex(batches, { G0000: 1 })).toThrow(/unknown group/i);
  });

  it('rejects a duplicate tuple within a demultiplex view by name', () => {
    // Two different node pairs carry a conflicting token for the same group;
    // the newer commitIndex wins but a stale token at the same index is a fault.
    const batches = batchHeartbeats(3, [
      { ...tuple('G0000', 41, 2, 'a'), from: 'n0', to: 'n1' },
      { ...tuple('G0000', 41, 2, 'b'), from: 'n0', to: 'n2' },
    ]);
    expect(() => demultiplex(batches, { G0000: 1 })).toThrow(/conflicting tuple/i);
  });

  it('keeps the monotonic latest tuple for a group', () => {
    const batches = batchHeartbeats(3, [
      { ...tuple('G0000', 40, 2, 'a'), from: 'n0', to: 'n1' },
      { ...tuple('G0000', 41, 2, 'b'), from: 'n0', to: 'n2' },
    ]);
    const view = demultiplex(batches, { G0000: 1 });
    expect(view.get('G0000')).toEqual({ term: 2, commitIndex: 41, token: 'b' });
  });

  it('uses zero tuples for a node set smaller than two', () => {
    expect(batchHeartbeats(1, [tuple('G0000')])).toEqual([]);
  });

  it('rejects an invalid node count by name', () => {
    expect(() => batchHeartbeats(0, [])).toThrow(/invalid node count/i);
    expect(() => batchHeartbeats(-1, [])).toThrow(/invalid node count/i);
    expect(() => batchHeartbeats(2.5, [])).toThrow(/invalid node count/i);
  });
});
