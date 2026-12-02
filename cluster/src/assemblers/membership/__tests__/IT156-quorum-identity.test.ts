/**
 * IT-156 — holdsQuorumOf is about the voters before had, by identity.
 *
 * docs/assemblers.md:84: "Whether `after` still holds a majority of the voters
 * `before` had." The comparison is against the previous configuration because
 * those are the replicas the other members still believe in until the change
 * commits. Counting only the number of voters in `after` lets a wholesale
 * replacement of every member pass as "still holding quorum", which is exactly
 * the split-brain the joint-consensus gate exists to prevent.
 */
import { describe, expect, it } from 'vitest';
import { holdsQuorumOf } from '../quorum.js';
import type { ClusterMember } from '../../interfaces/index.js';

const member = (id: string, role: ClusterMember['role']): ClusterMember => ({ id, role });

describe('IT-156 — holdsQuorumOf counts overlapping voters', () => {
  it('rejects a configuration that replaces every voter by identity', () => {
    const before = [member('n1', 'leader'), member('n2', 'follower'), member('n3', 'follower')];
    const replaced = [member('n4', 'follower'), member('n5', 'follower')];

    // Two voters in `after` is a majority by count, but none of them is a
    // voter `before` had — no overlap with what the others still believe.
    expect(holdsQuorumOf(before, replaced)).toBe(false);
  });

  it('accepts a real majority of the original voters', () => {
    const before = [member('n1', 'leader'), member('n2', 'follower'), member('n3', 'follower')];
    const overlap = [member('n1', 'leader'), member('n2', 'follower'), member('n9', 'follower')];

    expect(holdsQuorumOf(before, overlap)).toBe(true);
  });
});
