/**
 * IT-375 — the maintenance executor's survivors, asked as operator questions.
 *
 * `InMemoryMaintenanceExecutor` arrived at 96.03 % targeted mutation: 121 killed
 * and five live edits that no named case objected to. Each survivor is a
 * statement about what a maintenance run reports it did — the page bound of a
 * full VACUUM, the message an operator reads, whether a dry-run touched a
 * table, and whether a REINDEX left unrelated indexes alone.
 */

import { describe, expect, it } from 'vitest';

import { InMemoryMaintenanceExecutor } from '../impl/InMemoryMaintenanceExecutor.js';

describe('IT-375 — the maintenance executor states each answer it gives', () => {
  it('a full VACUUM compacts to 85 % of the pages rather than clamping them to the floor', async () => {
    const executor = new InMemoryMaintenanceExecutor({ pageCount: 20, pageSize: 4096 });
    const result = await executor.vacuum({ target: 'shard-1', full: true });

    const stats = await executor.getStorageStats('shard-1');
    // 20 * 0.85 = 17 — above the floor of 10, so the floor must not run here.
    expect(stats.pageCount).toBe(17);
    expect(stats.fileSizeBytes).toBe(17 * 4096);
    expect(result.message).toBe('Full VACUUM completed on shard-1');
  });

  it('a full VACUUM never compacts below the ten-page floor', async () => {
    const executor = new InMemoryMaintenanceExecutor({ pageCount: 8, pageSize: 4096 });
    await executor.vacuum({ target: 'shard-1', full: true });

    const stats = await executor.getStorageStats('shard-1');
    expect(stats.pageCount).toBe(10);
    expect(stats.fileSizeBytes).toBe(10 * 4096);
  });

  it('an incremental VACUUM says it was incremental', async () => {
    const executor = new InMemoryMaintenanceExecutor();
    const result = await executor.vacuum({ target: 'shard-1' });

    expect(result.message).toBe('VACUUM completed on shard-1');
    expect(result.details).toMatchObject({ dryRun: false, full: false });
  });

  it('a reindex dry-run on a bare index target reports isTable false', async () => {
    const executor = new InMemoryMaintenanceExecutor();
    const result = await executor.reindex({ target: 'idx_users_email', dryRun: true });

    expect(result.details).toMatchObject({ dryRun: true, isTable: false });
  });

  it('a reindex names the index it rebuilt', async () => {
    const executor = new InMemoryMaintenanceExecutor();
    const result = await executor.reindex({ target: 'idx_users_email' });

    expect(result.message).toBe('REINDEX index idx_users_email completed');
    expect(result.details).toMatchObject({ dryRun: false, isTable: false });
  });

  it('a table reindex touches only indexes of that table', async () => {
    const executor = new InMemoryMaintenanceExecutor(undefined, [
      { indexName: 'idx_a', tableName: 'thing', pageCount: 100, fragmentationRatio: 0.8 },
      { indexName: 'idx_b', tableName: 'other', pageCount: 100, fragmentationRatio: 0.8 },
    ]);

    await executor.reindex({ target: 'thing', isTable: true });

    const rows = await executor.getIndexFragmentation('*');
    const a = rows.find((row) => row.indexName === 'idx_a');
    const b = rows.find((row) => row.indexName === 'idx_b');
    expect(a?.fragmentationRatio).toBeLessThan(0.8);
    expect(b).toEqual({
      indexName: 'idx_b',
      tableName: 'other',
      pageCount: 100,
      fragmentationRatio: 0.8,
    });
  });

  it('a reindex reduces only the matching index and leaves the rest untouched', async () => {
    const executor = new InMemoryMaintenanceExecutor(undefined, [
      { indexName: 'idx_a', tableName: 'thing', pageCount: 100, fragmentationRatio: 0.8 },
      { indexName: 'idx_b', tableName: 'other', pageCount: 100, fragmentationRatio: 0.8 },
    ]);

    await executor.reindex({ target: 'idx_a' });

    const rows = await executor.getIndexFragmentation('*');
    const a = rows.find((row) => row.indexName === 'idx_a');
    const b = rows.find((row) => row.indexName === 'idx_b');
    expect(a?.fragmentationRatio).toBeLessThan(0.8);
    expect(a?.pageCount).toBeLessThan(100);
    expect(b).toEqual({
      indexName: 'idx_b',
      tableName: 'other',
      pageCount: 100,
      fragmentationRatio: 0.8,
    });
  });
});
