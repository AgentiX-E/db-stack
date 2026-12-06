/**
 * IT-164 RED: the merge compaction strategy must honour keepUncompacted.
 *
 * Written contract (src/snapshot/ISnapshotManager.ts:56):
 *   keepUncompacted: "Minimum snapshots to keep uncompacted. Default: 3"
 *
 * `selective` selected `min(eligible - keepUncompacted, maxMergeCount)` but
 * `merge` selected `min(maxMergeCount, eligible)` with no lower-bound reserve,
 * so a large maxMergeCount compacted past the documented floor. Real files on
 * a temp directory, no mocks.
 */

import { describe, it, expect } from 'vitest';
import { SnapshotManager } from '../../snapshot/SnapshotManager.js';
import type { SnapshotMeta } from '../../interfaces/types.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

function meta(index: number): SnapshotMeta {
  return { lastIncludedIndex: index, lastIncludedTerm: 1, groupId: 'default' };
}

describe('IT-164 merge compaction keeps the uncompacted floor', () => {
  it('never compacts below keepUncompacted even when maxMergeCount is large', async () => {
    const dir = path.join(os.tmpdir(), `it164-merge-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const manager = new SnapshotManager({
      storageDir: dir,
      compact: {
        strategy: 'merge',
        maxMergeCount: 8,
        minAgeMs: 0,
        keepUncompacted: 3,
      },
      autoPruneEvery: 0,
    });
    await manager.init();

    try {
      for (let i = 1; i <= 10; i++) {
        await manager.createSnapshot(Buffer.alloc(32, 0x41), meta(i * 10));
      }

      await manager.compact();

      const uncompacted = (await manager.listSnapshots()).filter((s) => !s.compacted);
      // merge took min(8, 10)=8 candidates, leaving only 2 uncompacted — one
      // below the documented floor of 3.
      expect(uncompacted.length).toBeGreaterThanOrEqual(3);
    } finally {
      await manager.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
