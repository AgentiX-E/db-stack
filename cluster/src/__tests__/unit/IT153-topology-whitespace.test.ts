/**
 * IT-153 — a whitespace-only member id is refused at construction.
 *
 * docs/assemblers.md states that "Duplicate ids, two leaders and a
 * whitespace-only id are refused at construction or on addNode". addNode
 * checked `id.trim() === ''`, but the constructor accepted members with a
 * blank id, so rollout and scaling treated a whitespace id as a real member —
 * exactly the permissive fake that hides a membership bug from the quorum math.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryClusterTopology } from '../../assemblers/membership/InMemoryClusterTopology';

describe('IT-153: topology constructor refuses a whitespace id', () => {
  it('rejects a whitespace-only id in the initial members', () => {
    expect(
      () =>
        new InMemoryClusterTopology({
          members: [
            { id: '  ', role: 'follower' },
            { id: 'node-1', role: 'leader' },
          ],
        }),
    ).toThrow();
  });

  it('CONTROL: accepts a valid id set with one leader', () => {
    const topology = new InMemoryClusterTopology({
      members: [
        { id: 'node-1', role: 'leader' },
        { id: 'node-2', role: 'follower' },
      ],
    });
    expect(topology.readCount).toBe(0);
  });
});
