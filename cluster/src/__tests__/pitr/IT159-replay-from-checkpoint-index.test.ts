/**
 * IT-159 — restore() must replay WAL by index above the checkpoint, not by
 * timestamp above the checkpoint's wall-clock stamp.
 *
 * Contract (PITRManager.ts JSDoc): "3. Replay all WAL entries from checkpoint
 * index → target timestamp." A checkpoint covers everything through its
 * snapshotIndex; WAL entries with index > snapshotIndex survived the trim and
 * must be replayed, even if a low clock stamped them at or before the
 * checkpoint's own timestamp.
 */

import { describe, it, expect } from 'vitest';
import { PITRManager } from '../../pitr/PITRManager';
import type { WALEntry } from '../../pitr/PITRManager';

describe('IT-159: restore replays from checkpoint index', () => {
  it('replays a WAL entry whose index is above the checkpoint but timestamp is below it', async () => {
    // A fixed clock: the checkpoint is stamped at T, while a later-index WAL
    // entry carries an earlier timestamp (clock skew / out-of-order stamp).
    const T = 1_000_000;
    const pitr = new PITRManager({}, { clock: { now: () => T } });
    pitr.enable('s1');

    const entry: WALEntry = {
      entryId: 'wal-11',
      shardId: 's1',
      index: 11,
      term: 1,
      data: 'x=1',
      timestamp: T - 1000,
    };
    pitr.recordWAL(entry);
    // Checkpoint covers index 10; the trim keeps index 11.
    pitr.createCheckpoint('s1', 10, 1, Buffer.from('base=1'));

    expect(pitr.getWALCount('s1')).toBe(1);

    const result = await pitr.restore('s1', T + 2000);
    expect(result.walEntriesReplayed).toBe(1);
    expect(result.restoredData).toContain('x=1');
  });

  it('CONTROL: still replays a normal post-checkpoint WAL entry', async () => {
    let now = 1_000_000;
    const pitr = new PITRManager({}, { clock: { now: () => now } });
    pitr.enable('s2');

    pitr.createCheckpoint('s2', 10, 1, Buffer.from('base=1'));
    now = 1_000_100;
    pitr.recordWAL({
      entryId: 'wal-11',
      shardId: 's2',
      index: 11,
      term: 1,
      data: 'y=2',
      timestamp: now,
    });

    const result = await pitr.restore('s2', now + 1000);
    expect(result.walEntriesReplayed).toBe(1);
    expect(result.restoredData).toContain('y=2');
  });
});
