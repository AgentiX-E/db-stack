/**
 * Cross-group unique log position `(groupId, lsn)`.
 *
 * A single Raft group identifies a log entry by its numeric index alone. Once
 * the cluster runs multiple consensus groups, two groups legitimately hold the
 * same numeric index, so a bare index is no longer a unique position for dedup
 * keys, CDC checkpoints or snapshot metadata. This value object adds the group
 * id as a separate dimension and never folds it into the fencing token, which
 * remains `{term, index}`.
 *
 * The empty group id denotes a legacy single-group deployment: its string form
 * is the bare lsn so persisted keys are byte-for-byte unchanged when no group
 * dimension is supplied.
 */

/** A non-negative, integer log position within one consensus group. */
function assertLsn(lsn: number): void {
  if (!Number.isSafeInteger(lsn) || lsn < 0) {
    throw new Error(`invalid lsn: expected a non-negative safe integer, got ${String(lsn)}`);
  }
}

export class GroupPosition {
  readonly groupId: string;
  readonly lsn: number;

  constructor(groupId: string, lsn: number) {
    if (typeof groupId !== 'string' || groupId.includes('|')) {
      throw new Error('invalid group id: must be a string without the "|" separator');
    }
    assertLsn(lsn);
    this.groupId = groupId;
    this.lsn = lsn;
  }

  /** Structural equality on both dimensions. */
  equals(other: GroupPosition): boolean {
    return this.groupId === other.groupId && this.lsn === other.lsn;
  }
}

/**
 * Total order: group id first (lexicographic), then lsn (numeric).
 * Suitable for `Array.prototype.sort` and for ordered dedup keys.
 */
export function compareGroupPosition(a: GroupPosition, b: GroupPosition): number {
  if (a.groupId < b.groupId) return -1;
  if (a.groupId > b.groupId) return 1;
  return a.lsn - b.lsn;
}

/**
 * Stable persisted form. A legacy (empty) group id yields the bare lsn so old
 * single-group keys stay byte-identical; a named group yields `groupId|lsn`.
 */
export function formatGroupPosition(position: GroupPosition): string {
  return position.groupId === '' ? String(position.lsn) : `${position.groupId}|${position.lsn}`;
}

/** Inverse of {@link formatGroupPosition}; rejects malformed input by name. */
export function parseGroupPosition(value: string): GroupPosition {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('invalid group position: expected a non-empty string');
  }
  if (!value.includes('|')) {
    // Legacy single-group form: a bare non-negative integer.
    if (!/^\d+$/.test(value)) {
      throw new Error(`invalid group position: expected a bare lsn, got "${value}"`);
    }
    const lsn = Number(value);
    assertLsn(lsn);
    return new GroupPosition('', lsn);
  }
  const separator = value.indexOf('|');
  const groupId = value.slice(0, separator);
  const lsnPart = value.slice(separator + 1);
  if (groupId.length === 0 || !/^\d+$/.test(lsnPart)) {
    throw new Error(`invalid group position: expected "groupId|lsn", got "${value}"`);
  }
  const lsn = Number(lsnPart);
  assertLsn(lsn);
  return new GroupPosition(groupId, lsn);
}
