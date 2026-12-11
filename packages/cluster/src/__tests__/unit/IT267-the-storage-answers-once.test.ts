/**
 * IT-267 — the storage's own answers, asked of one statement at a time.
 *
 * `SqliteStorage.ts` is the only file in this package whose failure mode is a
 * silently corrupted log, and it carried 42 mutation survivors. Read one at a
 * time they were not forty-two questions. Seven were the same rule stated twice
 * — `stats()` reading four statements the class already had accessors for, a
 * `MIN()` that "might" return no row, a `COUNT(*)` that "might" return no row, an
 * empty range written both in SQL and in TypeScript, a timer cancelled for a
 * flush that already returns early, an `existsSync` before a recursive mkdir —
 * and the second copy of each could not be falsified. The rest are the branches
 * nobody had asked: an open that never got a handle, a hook that throws a value
 * that is not an `Error` or carries a code that is not SQLite's, the fsync count
 * of a unit of work, and the empty database that four readers answer.
 *
 * Every measurement is taken from the real filesystem: `fs` is wrapped rather
 * than replaced, so a sync that is counted is a sync that happened.
 *
 * Acceptance criteria: AC 39.1 – AC 39.11.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import pino from 'pino';
import { SqliteStorage, openSqliteHandleCount } from '../../consensus/storage/SqliteStorage';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('pino', () => ({
  default: vi.fn(() => mockLogger),
}));

/**
 * Which file the storage opened for a durability operation, and how often.
 *
 * `fsync()` opens the main database file and `fsyncWAL()` opens the `-wal` file,
 * so a path counted here is a sync that reached the kernel. Wrapping rather than
 * replacing keeps every call real: only a skipped call moves these numbers.
 */
const probe = vi.hoisted(() => ({ opens: [] as string[], fsyncs: 0 }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    openSync: (p: string, flags: string) => {
      probe.opens.push(String(p));
      return actual.openSync(p, flags);
    },
    fsyncSync: (fd: number) => {
      probe.fsyncs += 1;
      return actual.fsyncSync(fd);
    },
  };
});

function tmpDb(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sqlite-it267-${label}-`));
  return path.join(dir, 'raft.db');
}

function cleanup(dbPath: string): void {
  try {
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function countSyncs(file: string): number {
  return probe.opens.filter((opened) => opened === file).length;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('AC 39.1 — an open that fails leaves nothing behind', () => {
  let p: string;
  beforeEach(() => {
    p = tmpDb('open');
  });
  afterEach(() => {
    cleanup(p);
  });

  it('a handle that was never created does not decrement the count', () => {
    const before = openSqliteHandleCount();
    // A directory is the shortest path to a constructor that throws: SQLite says
    // SQLITE_CANTOPEN and better-sqlite3 never hands back a handle.
    const storage = new SqliteStorage({ file: path.dirname(p) });

    expect(() => storage.open()).toThrow(/could not use/);

    expect(openSqliteHandleCount()).toBe(before);
    expect(storage.isOpen).toBe(false);
  });

  it('a hook that throws a value which is not an Error rethrows that value', () => {
    const before = openSqliteHandleCount();
    // `null` on purpose. A rejection is a value, not a class, and the storage is
    // asked to hand back exactly what the hook threw — so the case has to throw
    // the one value the rule about Error objects exists to discourage.
    const refusal = (): never => {
      // eslint-disable-next-line no-throw-literal
      throw null;
    };
    const storage = new SqliteStorage({ file: p, onOpen: refusal });

    let caught: unknown = 'nothing was thrown';
    try {
      storage.open();
    } catch (thrown: unknown) {
      caught = thrown;
    }

    // Identity, not shape: `null` is a value a caller can reject with, and the
    // storage's job is to hand it back rather than to describe it.
    expect(caught).toBeNull();
    expect(storage.isOpen).toBe(false);
    expect(openSqliteHandleCount()).toBe(before);
  });

  it('an error carrying a code that is not SQLite’s is handed back untouched', () => {
    const refusal = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const storage = new SqliteStorage({
      file: p,
      onOpen: () => {
        throw refusal;
      },
    });

    let caught: unknown;
    try {
      storage.open();
    } catch (thrown: unknown) {
      caught = thrown;
    }

    // The diagnosis is for the driver's I/O failures. Anything else is the
    // caller's own error, and a wrapper would replace the message they wrote
    // with a paragraph about free space.
    expect(caught).toBe(refusal);
    expect(storage.isOpen).toBe(false);
  });
});

describe('AC 39.2 — a unit of work is one sync', () => {
  let p: string;
  beforeEach(() => {
    p = tmpDb('atomic');
    probe.opens.length = 0;
    probe.fsyncs = 0;
    mockLogger.error.mockClear();
  });
  afterEach(() => {
    cleanup(p);
  });

  it('five writes inside runAtomically are one sync', () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    probe.opens.length = 0;

    storage.runAtomically(() => {
      for (let i = 1; i <= 5; i += 1) storage.setKv(`k${i}`, Buffer.from(String(i)));
    });

    expect(countSyncs(p)).toBe(1);
    // And it never tries to sync *inside* its own transaction. The batch flag is
    // what keeps the checkpoint out: a checkpoint there is refused by SQLite
    // ("database table is locked") and the refusal is reported, not thrown — so
    // the count alone cannot see it and the log can.
    expect(mockLogger.error).not.toHaveBeenCalled();
    storage.close();
  });

  it('a nested unit joins the outer one instead of syncing twice', () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    probe.opens.length = 0;

    storage.runAtomically(() => {
      storage.setKv('outer', Buffer.from('1'));
      storage.runAtomically(() => storage.setKv('inner', Buffer.from('2')));
    });

    expect(countSyncs(p)).toBe(1);
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(storage.getKv('outer')!.toString()).toBe('1');
    expect(storage.getKv('inner')!.toString()).toBe('2');
    storage.close();
  });

  it('a unit that threw still leaves the next write syncing', () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    probe.opens.length = 0;

    expect(() =>
      storage.runAtomically(() => {
        storage.setKv('rolled', Buffer.from('1'));
        throw new Error('boom');
      }),
    ).toThrow('boom');

    storage.setKv('after', Buffer.from('2'));

    // Batch mode is restored on the way out, whatever the unit did: a flag left
    // set would make every later write silent about durability, for ever.
    expect(countSyncs(p)).toBe(1);
    expect(storage.getKv('rolled')).toBeNull();
    expect(storage.getKv('after')!.toString()).toBe('2');
    storage.close();
  });
});

describe('AC 39.3 — the group commit batches, and only batches', () => {
  let p: string;
  beforeEach(() => {
    p = tmpDb('group');
    probe.opens.length = 0;
    probe.fsyncs = 0;
  });
  afterEach(() => {
    cleanup(p);
  });

  it('a request below the batch size waits for the timer rather than syncing alone', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    probe.opens.length = 0;

    const first = storage.requestFsync();
    await wait(2);
    const second = storage.requestFsync();
    await Promise.all([first, second]);

    // Two callers inside one window share one flush. A flush per caller would be
    // the behaviour the mechanism exists to avoid.
    expect(countSyncs(p)).toBe(1);
    storage.close();
  });

  it('a burst of fifty is one sync, and the timer armed before it syncs nothing', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    probe.opens.length = 0;

    await Promise.all(Array.from({ length: 50 }, () => storage.requestFsync()));
    expect(countSyncs(p)).toBe(1);

    // The first request armed a timer for a queue the full batch has already
    // taken. When it fires there is nothing to flush, and a flush with nothing
    // to flush must not touch the disk.
    await wait(40);
    expect(countSyncs(p)).toBe(1);
    storage.close();
  });
});

describe('AC 39.4 — what an empty database answers', () => {
  let p: string;
  beforeEach(() => {
    p = tmpDb('empty');
    probe.opens.length = 0;
    probe.fsyncs = 0;
  });
  afterEach(() => {
    cleanup(p);
  });

  it('stats answers numbers and no hard state', () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();

    const stats = storage.stats();

    expect(stats.minIndex).toBe(0);
    expect(stats.lastIndex).toBe(0);
    expect(stats.lastTerm).toBe(0);
    expect(stats.entryCount).toBe(0);
    expect(stats.snapshotIndex).toBe(0);
    expect(stats.hardState).toBeUndefined();
    expect(stats.fileSize).toBeGreaterThan(0);
    storage.close();
  });

  it('getSnapshotIndex answers 0 when no snapshot was ever stored', () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();

    expect(storage.getSnapshotIndex()).toBe(0);
    expect(storage.getMinIndex()).toBe(0);
    expect(storage.countLogs()).toBe(0);
    expect(storage.getLastIndex()).toBe(0);
    expect(storage.getTerm(7)).toBe(0);
    expect(storage.getLogEntry(7)).toBeNull();
    expect(storage.getLogsSince(1)).toEqual([]);
    storage.close();
  });

  it('initialState on an empty log is an empty state, not a rejection', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();

    await expect(storage.initialState('node-1')).resolves.toEqual({});
    storage.close();
  });

  it('a closed storage refuses to describe itself, rather than answering zero', () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    storage.close();

    // The accessors answer absence with zero because an empty log is a fact. A
    // closed handle is not an empty log: answering zeros there would report a
    // node with no log and no snapshot, which is a different claim about a
    // different state.
    expect(() => storage.stats()).toThrow('Database not open');
    expect(() => storage.checkpoint()).toThrow('Database not open');
    expect(storage.getKv('hard_state')).toBeNull();
    expect(storage.scanKv('')).toEqual([]);
    expect(storage.getLastIndex()).toBe(0);
  });
});

describe('AC 39.5 — what persistReady stores', () => {
  let p: string;
  beforeEach(() => {
    p = tmpDb('ready');
    probe.opens.length = 0;
    probe.fsyncs = 0;
    mockLogger.error.mockClear();
  });
  afterEach(() => {
    cleanup(p);
  });

  it('three entries are one sync, not three', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    probe.opens.length = 0;

    await storage.persistReady('node-1', {
      entries: [1, 2, 3].map((i) => ({ index: i, term: 1, type: 0, data: null })),
    });

    expect(storage.countLogs()).toBe(3);
    expect(countSyncs(p)).toBe(1);
    // Three appends inside one transaction: no append may checkpoint, and the
    // one sync at the end is the transaction's.
    expect(mockLogger.error).not.toHaveBeenCalled();
    storage.close();
  });

  it('an entry with no payload is stored as no payload', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();

    await storage.persistReady('node-1', {
      entries: [{ index: 1, term: 1, type: 0, data: null }],
    });

    expect(storage.getLogEntry(1)!.data).toBeNull();
    storage.close();
  });

  it('a snapshot that names no index is stored at index zero', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();

    await storage.persistReady('node-1', { snapshot: { hardState: { term: 3, commit: 0 } } });

    const state = await storage.initialState('node-1');
    expect(storage.getSnapshotIndex()).toBe(0);
    expect(state.snapshotIndex).toBe(0);
    expect(state.snapshotTerm).toBe(0);
    storage.close();
  });

  it('a ready with an empty list of committed entries records no count', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();

    await storage.persistReady('node-1', { committedEntries: [] });

    // An empty list is not a batch of zero: writing "0" would claim a commit
    // cycle happened when the caller said none did.
    expect(storage.getKv('committed_count')).toBeNull();
    storage.close();
  });

  it('a ready with nothing in it is accepted', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();

    // A Ready cycle with no hard state, no snapshot, no entries and no commits
    // is a legal cycle — the absence of a list is not a list to iterate.
    await expect(storage.persistReady('node-1', {})).resolves.toBeUndefined();
    expect(storage.countLogs()).toBe(0);
    storage.close();
  });
});

describe('AC 39.6 — compaction without a hook', () => {
  let p: string;
  beforeEach(() => {
    p = tmpDb('compact');
  });
  afterEach(() => {
    cleanup(p);
  });

  it('compacts with no hook registered, and keeps nothing at or below the index', async () => {
    const storage = new SqliteStorage({ file: p });
    storage.open();
    for (let i = 1; i <= 5; i += 1) storage.appendLogEntry(i, 1, 0, null);

    const remaining = await storage.compactLogs(3);

    expect(remaining).toBe(2);
    expect(storage.getMinIndex()).toBe(4);
    expect(storage.getSnapshotIndex()).toBe(3);
    storage.close();
  });
});

describe('AC 39.7 — the handle is where the object says it is', () => {
  let p: string;
  beforeEach(() => {
    p = tmpDb('open-flag');
  });
  afterEach(() => {
    cleanup(p);
  });

  it('isOpen answers before the open, after it, and after the close', () => {
    const storage = new SqliteStorage({ file: p });
    expect(storage.isOpen).toBe(false);

    storage.open();
    expect(storage.isOpen).toBe(true);
    expect(storage.getDb()).not.toBeNull();

    storage.close();
    expect(storage.isOpen).toBe(false);
    expect(storage.getDb()).toBeNull();
  });
});

describe('AC 39.8 — the logger is constructed at the level the process asked for', () => {
  it('a freshly loaded module hands pino a level, not an empty configuration', async () => {
    // The construction is module-level, so a mutant there is only judged by a
    // test that runs the module's first line. Reloading it here puts that line
    // inside the case rather than in whatever import happened to run first.
    vi.resetModules();
    const fresh = (await import('pino')).default as unknown as { mock: { calls: unknown[][] } };
    await import('../../consensus/storage/SqliteStorage');

    expect(fresh.mock.calls.length).toBeGreaterThan(0);
    const options = fresh.mock.calls.at(-1)![0] as { level?: unknown };
    expect(typeof options.level).toBe('string');
    expect(String(options.level).length).toBeGreaterThan(0);
  });
});
