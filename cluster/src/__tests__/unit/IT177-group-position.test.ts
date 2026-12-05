/**
 * IT-177-A — cross-group unique position `(groupId, lsn)`.
 *
 * The blueprint (K-39) requires a group-dimension position so two Raft groups
 * can hold the same numeric log index without colliding in dedup keys, CDC
 * checkpoints or snapshot metadata. The fencing token stays `{term, index}`;
 * the group id is carried separately, never folded into the token.
 *
 * These tests are pure-data driven: no engine, no transport, no mock. They pin
 * the semantic cases the design document asserts — cross-group uniqueness,
 * same-group ordering, stable string form, and a comparator usable for total
 * ordering — plus the compatibility case that a missing group falls back to
 * the legacy single-group position byte-for-byte.
 */

import { describe, it, expect } from 'vitest';
import {
  GroupPosition,
  compareGroupPosition,
  formatGroupPosition,
  parseGroupPosition,
} from '../../multiraft/GroupPosition';

describe('IT-177-A GroupPosition', () => {
  it('treats the same lsn in two groups as distinct positions', () => {
    const a = new GroupPosition('G0000', 41);
    const b = new GroupPosition('G0001', 41);
    expect(a.equals(b)).toBe(false);
    expect(formatGroupPosition(a)).not.toBe(formatGroupPosition(b));
  });

  it('orders by group id first, then lsn, as a total order', () => {
    const positions = [
      new GroupPosition('G0001', 1),
      new GroupPosition('G0000', 100),
      new GroupPosition('G0000', 2),
      new GroupPosition('G0001', 0),
    ];
    const sorted = [...positions].sort(compareGroupPosition).map(formatGroupPosition);
    expect(sorted).toEqual(['G0000|2', 'G0000|100', 'G0001|0', 'G0001|1']);
  });

  it('round-trips through a stable string form', () => {
    const p = new GroupPosition('group-a', 2 ** 32 + 9);
    expect(parseGroupPosition(formatGroupPosition(p)).equals(p)).toBe(true);
  });

  it('rejects a malformed position string by name', () => {
    expect(() => parseGroupPosition('not-a-position')).toThrow(/invalid group position/i);
    expect(() => parseGroupPosition('G0000|abc')).toThrow(/invalid group position/i);
    expect(() => parseGroupPosition('G0000|-1')).toThrow(/invalid group position/i);
    expect(() => parseGroupPosition('|5')).toThrow(/invalid group position/i);
  });

  it('keeps the legacy single-group form byte-identical when group is omitted', () => {
    // A group id of '' denotes the legacy single-group deployment. Its string
    // form must remain the bare lsn so persisted dedup keys do not change.
    const legacy = new GroupPosition('', 41);
    expect(formatGroupPosition(legacy)).toBe('41');
    expect(parseGroupPosition('41').equals(legacy)).toBe(true);
  });

  it('rejects a negative or non-integer lsn', () => {
    expect(() => new GroupPosition('G0000', -1)).toThrow(/lsn/i);
    expect(() => new GroupPosition('G0000', 1.5)).toThrow(/lsn/i);
  });

  it('compares equal positions as zero', () => {
    expect(compareGroupPosition(new GroupPosition('G0000', 7), new GroupPosition('G0000', 7))).toBe(0);
  });

  it('rejects a group id containing the separator', () => {
    expect(() => new GroupPosition('G0|G1', 1)).toThrow(/invalid group id/i);
  });

  it('rejects an empty parse input by name', () => {
    expect(() => parseGroupPosition('')).toThrow(/invalid group position/i);
    expect(() => parseGroupPosition(undefined as unknown as string)).toThrow(/invalid group position/i);
  });
});
