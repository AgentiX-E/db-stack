/**
 * IT-324 — the rehearsal, the horizon and the decimal log position, judged by mutants.
 *
 * The node mutation run on `9c0b4c0` reported 256 verdicts that were not detections in
 * the node target. Fifty-five of them sat in `BackupManager.ts`, and reading them one
 * at a time produced three groups rather than fifty-five separate guesses:
 *
 *   - **the rehearsal order** — `verifyLogHorizon` sorts completed snapshots before
 *     choosing the oldest. Every mutant that dropped, inverted or confused that sort
 *     survived because every case had one snapshot, so no comparator was ever asked a
 *     question. The cases here seed two records in reverse listing order, and two
 *     that share a timestamp, so the comparator's three answers each have a witness.
 *   - **the rehearsal's refusals** — a tampered artefact, a drill that throws and a
 *     source that offers no drill at all returned early without their fields being
 *     asserted. A verdict that was returned and never read is a verdict a mutant can
 *     empty. Each field is checked here, including the sentence that says *why*.
 *   - **the boundary of the horizon** — `targetTime` exactly at `now - horizon` is
 *     reachable, chosen snapshot exactly at the horizon is reachable, and a target
 *     one millisecond before it is refused with the sentence that names the horizon.
 *     None of the three was pinned, so `<=` and `<` were the same test.
 *
 * The decimal branch of `compareLsn` and the checksum-less record are judged here for
 * the same reason: both are decisions an operator relies on whose mutants survived
 * because no case put a boundary value in front of them.
 *
 * @module @agentix-e/db-node/backup/__tests__
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BackupManager, compareLsn, completedOldestFirst } from '../impl/BackupManager.js';
import { DirectoryBackupSource } from '../impl/DirectoryBackupSource.js';
import { InMemoryStorageBackend } from '../impl/InMemoryStorageBackend.js';
import { inventoryKey, serializeRecord } from '../impl/inventory.js';
import { RetentionPolicyEvaluator } from '../impl/RetentionPolicyEvaluator.js';
import type { IBackupSource } from '../interfaces/index.js';
import type { BackupMetadata } from '../../core/types.js';

const HOUR = 60 * 60 * 1000;

let root: string;
let dataDir: string;
let workDir: string;
let storage: InMemoryStorageBackend;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'it324-backup-'));
  dataDir = join(root, 'data');
  workDir = join(root, 'work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(dataDir, 'table.bin'), 'alpha');
  storage = new InMemoryStorageBackend();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The sha256 the manager records for an artefact. */
function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

interface SeedOptions {
  createdAt: string;
  content?: string;
  state?: BackupMetadata['state'];
  checksum?: string | null;
  location?: string;
}

/**
 * Put a record and its artefact in the bucket, in the order the caller calls this.
 *
 * `InMemoryStorageBackend.list()` walks its insertion map, so seeding in a chosen order
 * is how a case controls the order `readInventory` sees — which is the one part of the
 * comparator a map that happens to be sorted in memory cannot test.
 */
async function seed(id: string, options: SeedOptions): Promise<BackupMetadata> {
  const content = options.content ?? `artifact-${id}`;
  const location = options.location ?? `backups/full/${id}.artifact`;
  const artifactPath = join(root, `${id}.artifact`);
  writeFileSync(artifactPath, content);
  await storage.upload(artifactPath, location);

  const snapshot: BackupMetadata = {
    snapshotId: id,
    type: 'full',
    state: options.state ?? 'completed',
    createdAt: options.createdAt,
    sizeBytes: Buffer.byteLength(content),
    fileCount: 1,
    location,
    ...(options.checksum === null ? {} : { checksum: options.checksum ?? digest(content) }),
  };
  const recordPath = join(root, `${id}.json`);
  writeFileSync(recordPath, serializeRecord(snapshot));
  await storage.upload(recordPath, inventoryKey('backups', id));
  return snapshot;
}

/** A source that answers the horizon and rehearses the artefact it receives. */
function source(options: {
  declaredMs?: number | null;
  drill?: (artifactPath: string) => Promise<{ actualHorizonMs: number }>;
  onRestore?: () => void;
  plain?: boolean;
}): IBackupSource {
  if (options.plain === true) {
    return {
      name: 'plain',
      whole: true,
      async capture(destination) {
        writeFileSync(destination, 'alpha');
        return { bytes: 5, files: 1 };
      },
      async restore() {
        options.onRestore?.();
      },
      ...(options.declaredMs === undefined ? {} : { logHorizon: async () => options.declaredMs! }),
      ...(options.drill === undefined ? {} : { replayDrill: options.drill }),
    };
  }
  const directory = new DirectoryBackupSource(dataDir);
  return {
    name: directory.name,
    whole: directory.whole,
    capture: (destination) => directory.capture(destination),
    restore: async (artifactPath) => {
      options.onRestore?.();
      await directory.restore(artifactPath);
    },
    ...(options.declaredMs === undefined ? {} : { logHorizon: async () => options.declaredMs! }),
    ...(options.drill === undefined ? {} : { replayDrill: options.drill }),
  };
}

function manager(backupSource: IBackupSource, clock?: () => Date): BackupManager {
  return new BackupManager(
    backupSource,
    storage,
    new RetentionPolicyEvaluator({ maxFullSnapshots: 100, maxTotalBytes: 0 }),
    { workDir, ...(clock === undefined ? {} : { clock }) },
  );
}

function horizonStagingFiles(): string[] {
  return readdirSync(workDir).filter((name) => name.endsWith('.horizon.artifact'));
}

// ── compareLsn: the decimal and non-decimal boundaries ──────────────────

describe('IT-324: compareLsn decides when a position is decimal and when it is not', () => {
  it('orders plain decimal offsets by value, including equal values written differently', () => {
    expect(compareLsn('9', '10')).toBe(-1);
    expect(compareLsn('10', '9')).toBe(1);
    expect(compareLsn('010', '10')).toBe(0);
  });

  it('orders text that merely starts or ends in digits lexically, never as a decimal', () => {
    // Each of these matches an unanchored decimal pattern. Treating any one of them as
    // a decimal would call `BigInt` on a string that is not a number and throw, so the
    // answer is the factual one: a lexical comparison of the two strings.
    expect(compareLsn('9x', '10')).toBe(1);
    expect(compareLsn('9', '10x')).toBe(1);
    expect(compareLsn('x9', '10')).toBe(1);
    expect(compareLsn('9', '1x9')).toBe(1);
  });
});

describe('IT-324: the completed order is decided by time and then by id', () => {
  const snapshot = (id: string, createdAt: string, state: BackupMetadata['state'] = 'completed'): BackupMetadata => ({
    snapshotId: id,
    type: 'full',
    state,
    createdAt,
    sizeBytes: 1,
    fileCount: 1,
    location: `backups/full/${id}.artifact`,
  });

  it('sorts completed snapshots oldest first, breaking the tie by id, in either input order', () => {
    const snapshots = [
      snapshot('snap-a-newest', '2026-01-03T00:00:00.000Z'),
      snapshot('snap-z-oldest', '2026-01-01T00:00:00.000Z'),
      snapshot('tie-z', '2026-01-02T00:00:00.000Z'),
      snapshot('tie-a', '2026-01-02T00:00:00.000Z'),
      snapshot('snap-m', '2026-01-02T12:00:00.000Z'),
      snapshot('draft', '2025-12-31T00:00:00.000Z', 'in-progress'),
    ];
    const expected = ['snap-z-oldest', 'tie-a', 'tie-z', 'snap-m', 'snap-a-newest'];
    expect(completedOldestFirst(snapshots).map((item) => item.snapshotId)).toEqual(expected);
    expect(completedOldestFirst([...snapshots].reverse()).map((item) => item.snapshotId)).toEqual(expected);
    expect(completedOldestFirst([snapshots[2]!, snapshots[3]!]).map((item) => item.snapshotId)).toEqual([
      'tie-a',
      'tie-z',
    ]);
    expect(completedOldestFirst([snapshots[3]!, snapshots[2]!]).map((item) => item.snapshotId)).toEqual([
      'tie-a',
      'tie-z',
    ]);
  });
});

// ── verifyLogHorizon: which snapshot is chosen ──────────────────────────

describe('IT-324: verifyLogHorizon chooses the oldest completed snapshot', () => {
  it('rehearses the oldest snapshot even when the listing presents the newest first', async () => {
    await seed('snap-a-newer', { createdAt: '2026-01-02T00:00:00.000Z', content: 'newer' });
    await seed('snap-z-older', { createdAt: '2026-01-01T00:00:00.000Z', content: 'older' });
    const rehearsed: string[] = [];
    const verdict = await manager(
      source({
        declaredMs: 1_000,
        drill: async (artifactPath) => {
          // The drill reports the horizon the artifact it was handed deserves.
          const bytes = readFileSync(artifactPath, 'utf8');
          rehearsed.push(bytes);
          return { actualHorizonMs: bytes === 'older' ? 1_000 : 5_000 };
        },
      }),
    ).verifyLogHorizon();

    expect(rehearsed).toEqual(['older']);
    expect(verdict).toEqual({
      checked: true,
      declaredMs: 1_000,
      actualMs: 1_000,
      consistent: true,
    });
  });

  it('breaks a timestamp tie by snapshot id, not by listing order', async () => {
    await seed('snap-z', { createdAt: '2026-01-01T00:00:00.000Z', content: 'z' });
    await seed('snap-a', { createdAt: '2026-01-01T00:00:00.000Z', content: 'a' });
    const rehearsed: string[] = [];
    await manager(
      source({
        declaredMs: 10,
        drill: async (artifactPath) => {
          const bytes = readFileSync(artifactPath, 'utf8');
          rehearsed.push(bytes);
          return { actualHorizonMs: 10 };
        },
      }),
    ).verifyLogHorizon();

    expect(rehearsed).toEqual(['a']);
  });

  it('breaks a timestamp tie when the listing order matches the id order', async () => {
    await seed('snap-a', { createdAt: '2026-01-01T00:00:00.000Z', content: 'a' });
    await seed('snap-z', { createdAt: '2026-01-01T00:00:00.000Z', content: 'z' });
    const rehearsed: string[] = [];
    await manager(
      source({
        declaredMs: 10,
        drill: async (artifactPath) => {
          const bytes = readFileSync(artifactPath, 'utf8');
          rehearsed.push(bytes);
          return { actualHorizonMs: 10 };
        },
      }),
    ).verifyLogHorizon();

    expect(rehearsed).toEqual(['a']);
  });

  it('ignores an older snapshot that is not completed', async () => {
    await seed('snap-draft', {
      createdAt: '2025-12-31T00:00:00.000Z',
      content: 'draft',
      state: 'in-progress',
    });
    await seed('snap-done', { createdAt: '2026-01-01T00:00:00.000Z', content: 'done' });
    const rehearsed: string[] = [];
    const verdict = await manager(
      source({
        declaredMs: 100,
        drill: async (artifactPath) => {
          const bytes = readFileSync(artifactPath, 'utf8');
          rehearsed.push(bytes);
          return { actualHorizonMs: bytes === 'done' ? 100 : 999 };
        },
      }),
    ).verifyLogHorizon();

    expect(rehearsed).toEqual(['done']);
    expect(verdict.consistent).toBe(true);
    expect(verdict.actualMs).toBe(100);
  });
});

// ── verifyLogHorizon: the fields of every verdict ───────────────────────

describe('IT-324: every verifyLogHorizon verdict states all five fields', () => {
  it('names the mismatch and both measured numbers', async () => {
    await seed('snap-one', { createdAt: '2026-01-01T00:00:00.000Z' });
    const verdict = await manager(
      source({ declaredMs: 7_200_000, drill: async () => ({ actualHorizonMs: 3_600_000 }) }),
    ).verifyLogHorizon();

    expect(verdict).toEqual({
      checked: true,
      declaredMs: 7_200_000,
      actualMs: 3_600_000,
      consistent: false,
      reason: 'the rehearsal reached 3600000 ms of the declared 7200000 ms',
    });
    expect(horizonStagingFiles()).toEqual([]);
  });

  it('never calls a drill consistent when the source declared no horizon', async () => {
    await seed('snap-no-declared', { createdAt: '2026-01-01T00:00:00.000Z' });
    const verdict = await manager(source({ drill: async () => ({ actualHorizonMs: 100 }) })).verifyLogHorizon();

    expect(verdict.checked).toBe(true);
    expect(verdict.declaredMs).toBeNull();
    expect(verdict.actualMs).toBe(100);
    expect(verdict.consistent).toBe(false);
    expect(verdict.reason).toBe('the rehearsal reached 100 ms of the declared null ms');
  });

  it('reports a source without a drill with every field populated', async () => {
    await seed('snap-no-drill', { createdAt: '2026-01-01T00:00:00.000Z' });
    const verdict = await manager(source({ declaredMs: 1_000 })).verifyLogHorizon();

    expect(verdict).toEqual({
      checked: false,
      declaredMs: null,
      actualMs: null,
      consistent: false,
      reason: 'the source does not offer a replay drill, so the declared horizon was not checked',
    });
  });

  it('reports an empty bucket with every field populated', async () => {
    const verdict = await manager(
      source({ declaredMs: 1_000, drill: async () => ({ actualHorizonMs: 1_000 }) }),
    ).verifyLogHorizon();

    expect(verdict).toEqual({
      checked: false,
      declaredMs: null,
      actualMs: null,
      consistent: false,
      reason: 'no completed snapshot to rehearse',
    });
  });

  it('refuses to rehearse a tampered artefact, naming the size the record expects', async () => {
    const snapshot = await seed('snap-tampered', {
      createdAt: '2026-01-01T00:00:00.000Z',
      content: 'original',
    });
    const tamperedPath = join(root, 'tampered.artifact');
    writeFileSync(tamperedPath, 'much-longer-tampered-content');
    await storage.delete(snapshot.location);
    await storage.upload(tamperedPath, snapshot.location);

    let drillCalled = false;
    const verdict = await manager(
      source({
        declaredMs: 10,
        drill: async () => {
          drillCalled = true;
          return { actualHorizonMs: 10 };
        },
      }),
    ).verifyLogHorizon();

    expect(drillCalled).toBe(false);
    expect(verdict.checked).toBe(false);
    expect(verdict.declaredMs).toBeNull();
    expect(verdict.actualMs).toBeNull();
    expect(verdict.consistent).toBe(false);
    expect(verdict.reason).toMatch(/is \d+ bytes, the snapshot recorded 8/);
    expect(horizonStagingFiles()).toEqual([]);
  });

  it('turns a drill that throws into an unchecked verdict and still removes the staged file', async () => {
    await seed('snap-drill-throws', { createdAt: '2026-01-01T00:00:00.000Z' });
    const verdict = await manager(
      source({
        declaredMs: 10,
        drill: async () => {
          throw new Error('the drill engine refused to replay');
        },
      }),
    ).verifyLogHorizon();

    expect(verdict).toEqual({
      checked: false,
      declaredMs: null,
      actualMs: null,
      consistent: false,
      reason: 'the drill engine refused to replay',
    });
    expect(horizonStagingFiles()).toEqual([]);
  });
});

// ── retentionWindows: the interval the policy declared ──────────────────

describe('IT-324: retentionWindows carries the declared snapshot interval', () => {
  it('reports keepRecent, snapshotInterval and the horizon together', async () => {
    const backupManager = new BackupManager(
      source({ declaredMs: 7 * 24 * HOUR }),
      storage,
      new RetentionPolicyEvaluator(
        { maxFullSnapshots: 100, maxTotalBytes: 0, keepRecent: 'P1D' },
        { snapshotIntervalMs: HOUR },
      ),
      { workDir },
    );

    await expect(backupManager.retentionWindows()).resolves.toMatchObject({
      keepRecentMs: 24 * HOUR,
      snapshotIntervalMs: HOUR,
      logHorizonMs: 7 * 24 * HOUR,
      replayWindowMs: 24 * HOUR,
    });
  });
});

// ── restore: a record that carries no checksum ──────────────────────────

describe('IT-324: an artefact whose record predates checksums is still restorable', () => {
  it('skips the digest when the record states none, and keeps the size check', async () => {
    await seed('snap-no-checksum', {
      createdAt: '2026-01-01T00:00:00.000Z',
      content: 'bravo',
      checksum: null,
    });
    let restores = 0;
    const result = await manager(source({ plain: true, onRestore: () => (restores += 1) })).restoreFromSnapshot(
      'snap-no-checksum',
    );

    expect(result).toMatchObject({ success: true, recoveryPoint: 'snap-no-checksum', artefacts: 1 });
    expect(restores).toBe(1);
  });
});

// ── pitr targetTime: the edges of the log horizon ───────────────────────

describe('IT-324: pitr targetTime is inclusive at the log horizon and exclusive before it', () => {
  it('accepts a target exactly at now - horizon and a snapshot exactly at the horizon', async () => {
    const horizon = HOUR;
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    let current = now - horizon;
    const mutable = (): Date => new Date(current);
    const backupManager = manager(source({ declaredMs: horizon }), mutable);
    const created = await backupManager.createBackup({ type: 'full' });
    expect(created.success).toBe(true);
    const snapshots = await backupManager.listBackups({});
    const snapshotId = snapshots[0]!.snapshotId;

    current = now;
    const result = await backupManager.pitr({ targetTime: new Date(now - horizon).toISOString() });

    expect(result).toMatchObject({ success: true, recoveryPoint: snapshotId });
  });

  it('refuses a target one millisecond before now - horizon with the horizon sentence', async () => {
    const horizon = HOUR;
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    let current = now - horizon;
    const mutable = (): Date => new Date(current);
    const backupManager = manager(source({ declaredMs: horizon }), mutable);
    await backupManager.createBackup({ type: 'full' });

    current = now;
    const result = await backupManager.pitr({ targetTime: new Date(now - horizon - 1).toISOString() });

    expect(result.success).toBe(false);
    expect(result.error).toContain('no retained snapshot can replay forward to it');
  });

  it('refuses a chosen snapshot older than the horizon with the replay sentence', async () => {
    const horizon = HOUR;
    const created = Date.parse('2026-06-01T10:00:00.000Z');
    let current = created;
    const mutable = (): Date => new Date(current);
    const backupManager = manager(source({ declaredMs: horizon }), mutable);
    await backupManager.createBackup({ type: 'full' });

    // The clock moves two horizons forward: the log's oldest reachable point is one
    // horizon before now, which is later than the snapshot that is still retained.
    current = created + 2 * horizon;
    const result = await backupManager.pitr({ targetTime: new Date(current).toISOString() });

    expect(result.success).toBe(false);
    expect(result.error).toContain('its replay cannot reach');
  });

  it('breaks a same-timestamp, same-depth tie by snapshot id', async () => {
    await seed('snap-z', { createdAt: '2026-01-01T00:00:00.000Z', content: 'z' });
    await seed('snap-a', { createdAt: '2026-01-01T00:00:00.000Z', content: 'a' });
    const result = await manager(source({ plain: true })).pitr({
      targetTime: '2026-01-01T00:00:00.000Z',
    });

    expect(result).toMatchObject({ success: true, recoveryPoint: 'snap-a' });
  });

  it('does not invent a horizon for a pre-epoch target when the source has none', async () => {
    const epochMinusOneDay = '1969-12-31T00:00:00.000Z';
    await seed('snap-epoch', { createdAt: epochMinusOneDay, content: 'alpha' });
    const result = await manager(source({ plain: true })).pitr({ targetTime: epochMinusOneDay });

    expect(result).toMatchObject({ success: true, recoveryPoint: 'snap-epoch' });
  });
});
