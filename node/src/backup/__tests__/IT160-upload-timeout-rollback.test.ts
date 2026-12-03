/**
 * IT-160 — an upload that finishes after the budget is taken back.
 *
 * Contract (docs/backup/architecture.md:53): "any failure ──► success: false;
 * anything uploaded is taken back". BM.26 already pins that the over-budget
 * upload is refused; this case pins the other half — that the artefact the slow
 * bucket accepted does not survive a `success: false`. A caller told the backup
 * failed must not find a snapshot afterwards (docs/backup/README.md:45-46).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { BackupManager } from '../impl/BackupManager.js';
import { DirectoryBackupSource } from '../impl/DirectoryBackupSource.js';
import { InMemoryStorageBackend } from '../impl/InMemoryStorageBackend.js';
import { RetentionPolicyEvaluator } from '../impl/RetentionPolicyEvaluator.js';
import type { IStorageBackend } from '../interfaces/index.js';

let root: string;
let dataDir: string;
let workDir: string;
let storage: InMemoryStorageBackend;

function passthrough(overrides: Partial<IStorageBackend>): IStorageBackend {
  return {
    name: 'passthrough',
    upload: storage.upload.bind(storage),
    download: storage.download.bind(storage),
    list: storage.list.bind(storage),
    delete: storage.delete.bind(storage),
    health: storage.health.bind(storage),
    getUsageBytes: storage.getUsageBytes.bind(storage),
    ...overrides,
  };
}

function movableClock(): { skew: { ms: number }; clock: () => Date } {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const skew = { ms: 0 };
  return { skew, clock: () => new Date(start + skew.ms) };
}

function manager(backend: IStorageBackend, clock: () => Date): BackupManager {
  return new BackupManager(
    new DirectoryBackupSource(dataDir),
    backend,
    new RetentionPolicyEvaluator({ maxFullSnapshots: 100, maxTotalBytes: 0 }),
    { workDir, clock },
  );
}

describe('IT-160: over-budget upload leaves no artefact', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'it160-backup-'));
    dataDir = join(root, 'source');
    workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(dataDir, 'table.bin'), 'payload');
    storage = new InMemoryStorageBackend();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('removes an artefact uploaded just after the deadline', async () => {
    const { skew, clock } = movableClock();
    const slowBucket = passthrough({
      upload: async (sourcePath: string, destKey: string) => {
        skew.ms = 40;
        await storage.upload(sourcePath, destKey);
      },
    });
    const result = await manager(slowBucket, clock).createBackup({ type: 'full', timeoutMs: 1 });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/the upload finished after the 1 ms budget/);
    // The artefact the slow bucket accepted must be taken back, otherwise a
    // caller told "failed" can still find a snapshot in the bucket.
    expect(await storage.list('backups/')).toEqual([]);
  });
});
