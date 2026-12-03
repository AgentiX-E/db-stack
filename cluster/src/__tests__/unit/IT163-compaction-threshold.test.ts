/**
 * IT-163 — CompactionConfig.threshold is documented but never used to trigger.
 *
 * Contract (SqliteStorage.ts:93,197): "Number of log entries before triggering
 * compaction (0 = use constructor default)" and "threshold: log entries before
 * triggering compact (0 = use maxLogSize)". persistReady() only compared the log
 * count against opts.maxLogSize, so a CompactionConfig threshold of 3 never
 * triggered compaction when maxLogSize was large.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SqliteStorage } from '../../consensus/storage/SqliteStorage';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

describe('IT-163: compaction threshold triggers compaction', () => {
  let dir: string;
  let storage: SqliteStorage;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it163-compaction-'));
    storage = new SqliteStorage({ file: path.join(dir, 'raft.db'), maxLogSize: 10000 });
    storage.open();
  });

  afterEach(() => {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('compacts once the configured threshold is exceeded', async () => {
    storage.setCompactionConfig({ threshold: 3, compactTarget: 2 });
    for (let i = 1; i <= 6; i++) {
      storage.appendLogEntry(i, 1, 0, Buffer.from(`e${i}`));
    }
    storage.setSnapshotIndex(4);
    const before = storage.countLogs();

    // persistReady triggers the auto-compaction check with no entries/snapshot
    // of its own; the existing snapshot index at 4 is what compaction uses.
    await storage.persistReady('node', {});

    expect(before).toBe(6);
    expect(storage.countLogs()).toBeLessThan(before);
  });

  it('threshold 0 falls back to maxLogSize and does not compact early (CONTROL)', async () => {
    storage.setCompactionConfig({ threshold: 0, compactTarget: 2 });
    for (let i = 1; i <= 5; i++) {
      storage.appendLogEntry(i, 1, 0, Buffer.from(`e${i}`));
    }
    storage.setSnapshotIndex(3);

    await storage.persistReady('node', {});

    // 5 logs < maxLogSize 10000: no compaction regardless of threshold 0.
    expect(storage.countLogs()).toBe(5);
  });
});

describe('IT-163: compactTarget keeps a bounded tail of applied logs', () => {
  let dir: string;
  let storage: SqliteStorage;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it163-compacttarget-'));
    storage = new SqliteStorage({ file: path.join(dir, 'raft.db'), maxLogSize: 10000 });
    storage.open();
  });

  afterEach(() => {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('retains up to compactTarget entries within the applied boundary', async () => {
    storage.setCompactionConfig({ threshold: 0, compactTarget: 2 });
    for (let i = 1; i <= 6; i++) {
      storage.appendLogEntry(i, 1, 0, Buffer.from(`e${i}`));
    }
    // All entries are applied (snapshotIndex 6); the target keeps the last 2.
    const remaining = await storage.compactLogs(6);

    expect(remaining).toBe(2);
    expect(storage.getLogEntry(5)).not.toBeNull();
    expect(storage.getLogEntry(6)).not.toBeNull();
    expect(storage.getLogEntry(4)).toBeNull();
  });
});
