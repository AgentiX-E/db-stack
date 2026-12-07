/**
 * PeerFilter — the decision a partition leaves behind.
 *
 * Acceptance criteria:
 *   AC-PF1  a block is visible to `isBlocked`, attributable through `reasonOf` and
 *           reported in `snapshot()` order regardless of insertion order
 *   AC-PF2  re-blocking with the same reason is inert; a new reason is a change
 *   AC-PF3  `unblock` reports whether it removed anything
 *   AC-PF4  a malformed peer id or an empty reason is refused rather than stored
 *   AC-PF5  `version` only moves when the decision moves
 */

import { describe, expect, it } from 'vitest';

import { PeerFilter } from '../../consensus/transport/PeerFilter';

describe('PeerFilter', () => {
  it('reports a block by id, reason and snapshot order', () => {
    const filter = new PeerFilter();
    filter.block(3, 'partition-2');
    filter.block(2, 'partition-1');

    expect(filter.isBlocked(2)).toBe(true);
    expect(filter.reasonOf(2)).toBe('partition-1');
    expect(filter.reasonOf(9)).toBeNull();
    expect(filter.snapshot()).toEqual([
      { peerId: 2, reason: 'partition-1' },
      { peerId: 3, reason: 'partition-2' },
    ]);
  });

  it('treats an identical re-block as already applied and a new reason as a change', () => {
    const filter = new PeerFilter();
    filter.block(2, 'partition-1');
    const before = filter.version;

    filter.block(2, 'partition-1');
    expect(filter.version).toBe(before);

    filter.block(2, 'partition-7');
    expect(filter.version).toBe(before + 1);
    expect(filter.reasonOf(2)).toBe('partition-7');
  });

  it('reports whether unblock removed anything', () => {
    const filter = new PeerFilter();
    filter.block(2, 'partition-1');

    expect(filter.unblock(2)).toBe(true);
    expect(filter.unblock(2)).toBe(false);
    expect(filter.isBlocked(2)).toBe(false);
  });

  it('refuses a peer id that is not a safe non-negative integer', () => {
    const filter = new PeerFilter();
    expect(() => filter.block(-1, 'why')).toThrow(RangeError);
    expect(() => filter.block(1.5, 'why')).toThrow(RangeError);
    expect(() => filter.block(Number.NaN, 'why')).toThrow(RangeError);
    expect(filter.snapshot()).toEqual([]);
  });

  it('refuses a block with no reason to report later', () => {
    const filter = new PeerFilter();
    expect(() => filter.block(2, '')).toThrow(RangeError);
    expect(() => filter.block(2, '   ')).toThrow(RangeError);
    expect(filter.isBlocked(2)).toBe(false);
  });
});
