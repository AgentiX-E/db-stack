/**
 * Tests for SqliteNodeStorage and all four sub-storage implementations.
 *
 * Verifies:
 *   1. SqliteMetaStorage: term/vote read/write
 *   2. SqliteLogStorage: append, read, range, truncate, compact, reset
 *   3. SqliteSnapshotStorage: save, load, metadata
 *   4. SqliteConfigStorage: read/write voters and learners
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SqliteStorage } from '../../consensus/storage/SqliteStorage';
import {
  SqliteNodeStorage,
  SqliteMetaStorage,
  SqliteLogStorage,
  SqliteSnapshotStorage,
  SqliteConfigStorage,
} from '../../consensus/storage/SqliteNodeStorage';
import { LogEntryType } from '../../raft-core/index.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// A directory unique to this file and this run. Fixed, name-derived paths under a
// shared tmp root let concurrent suites delete each other's databases, which
// surfaced as `Cannot open database because the directory does not exist`.
fs.mkdirSync(os.tmpdir(), { recursive: true });
const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-nodestorage-'));
/**
 * Monotonic suffix for per-test databases.
 *
 * These paths used to be built from `Date.now()`, which is millisecond-resolution:
 * two `beforeEach` calls in the same tick produced the same directory, the second
 * test opened the first test's database and read state it had just written. It
 * showed up as an unrelated-looking failure ("should return null when no data
 * stored") and only under coverage, where the timing shifts. A counter cannot
 * collide, by construction.
 */
let dbSeq = 0;

function tempDbPath(name: string): string {
  dbSeq += 1;
  const dir = path.join(RUN_DIR, `${name}-${dbSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'raft.db');
}

describe('SqliteMetaStorage', () => {
  let sqlite: SqliteStorage;
  let meta: SqliteMetaStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('meta');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
    meta = new SqliteMetaStorage(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('should return null when no data stored', async () => {
    const data = await meta.read();
    expect(data).toBeNull();
  });

  it('should write and read term/votedFor', async () => {
    await meta.write(5, 'node-2');
    const data = await meta.read();
    expect(data).not.toBeNull();
    expect(data!.term).toBe(5);
    expect(data!.votedFor).toBe('node-2');
  });

  it('should overwrite previous values', async () => {
    await meta.write(3, 'node-1');
    await meta.write(7, 'node-2');
    const data = await meta.read();
    expect(data!.term).toBe(7);
    expect(data!.votedFor).toBe('node-2');
  });

  it('should write null votedFor', async () => {
    await meta.write(10, null);
    const data = await meta.read();
    expect(data!.term).toBe(10);
    expect(data!.votedFor).toBeNull();
  });

  it('should report isOpen correctly', () => {
    expect(meta.isOpen()).toBe(true);
    sqlite.close();
    expect(meta.isOpen()).toBe(false);
  });

  it('AC-D2 — a write whose vote cannot be encoded leaves the term it was written with', async () => {
    await meta.write(7, 'node-1');

    // The second of the two writes is refused: the term has already been handed to
    // SQLite when the vote fails to encode (`Buffer.from` takes a string, not the
    // object a caller passed by mistake). Written as two commits, the database is
    // left at term 8 with the vote of term 7 — a vote that belongs to a term the
    // node never held, which is the one thing Raft's persistence rules forbid.
    const unencodable = { note: 'not a node id' } as unknown as string;
    await expect(meta.write(8, unencodable)).rejects.toThrow(TypeError);

    const data = await meta.read();
    expect(data).toEqual({ term: 7, votedFor: 'node-1' });
  });
});

describe('SqliteLogStorage', () => {
  let sqlite: SqliteStorage;
  let log: SqliteLogStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('log');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
    log = new SqliteLogStorage(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('should return empty meta on fresh storage', async () => {
    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(0);
    expect(meta.snapshotTerm).toBe(0);
    expect(meta.lastIndex).toBe(0);
    expect(meta.lastTerm).toBe(0);
  });

  it('should append and read entries', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'set', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'set', payload: 'b' } },
    ]);

    const e1 = await log.getEntry(1);
    expect(e1).not.toBeNull();
    expect(e1!.index).toBe(1);
    expect(e1!.term).toBe(1);
    expect(e1!.command?.payload).toBe('a');

    const e2 = await log.getEntry(2);
    expect(e2).not.toBeNull();
    expect(e2!.command?.payload).toBe('b');
  });

  it('should read a range of entries', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'x' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'y' } },
      { index: 3, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'z' } },
    ]);

    const entries = await log.getEntries(1, 2);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.index).toBe(1);
    expect(entries[1]!.index).toBe(2);
  });

  it('should truncate from a given index', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
      { index: 3, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'c' } },
    ]);

    await log.truncateFrom(2);

    const e1 = await log.getEntry(1);
    expect(e1).not.toBeNull();
    const e2 = await log.getEntry(2);
    expect(e2).toBeNull();
    const e3 = await log.getEntry(3);
    expect(e3).toBeNull();
  });

  it('should compact logs up to an index', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
      { index: 3, term: 2, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'c' } },
    ]);

    await log.compact(2, 1);

    // Entries <= 2 should be removed
    const e1 = await log.getEntry(1);
    expect(e1).toBeNull();
    const e3 = await log.getEntry(3);
    expect(e3).not.toBeNull();

    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(2);
    expect(meta.snapshotTerm).toBe(1);
  });

  it('should preserve lastIndex == snapshotIndex when compaction empties the log', async () => {
    // Regression: when compaction removes every on-disk row, a naive
    // getLastIndex() returns 0, corrupting the raft-core invariant that
    // lastIndex >= snapshotIndex. This caused the AppendEntries
    // LogInconsistencyError ("Entry index X does not match expected index 1").
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
      { index: 3, term: 2, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'c' } },
    ]);

    // Compaction covers the entire retained log, leaving the table empty.
    await log.compact(3, 2);

    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(3);
    expect(meta.snapshotTerm).toBe(2);
    expect(meta.lastIndex).toBe(3);
    expect(meta.lastTerm).toBe(2);
  });

  it('should preserve lastIndex == snapshotIndex when reset empties the log', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
    ]);

    await log.reset(5, 3);

    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(5);
    expect(meta.snapshotTerm).toBe(3);
    expect(meta.lastIndex).toBe(5);
    expect(meta.lastTerm).toBe(3);
  });

  it('should report lastIndex from surviving tail when not fully compacted', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
      { index: 3, term: 2, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'c' } },
    ]);

    // Partial compaction: index 3 survives, so lastIndex reflects it.
    await log.compact(2, 1);

    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(2);
    expect(meta.lastIndex).toBe(3);
    expect(meta.lastTerm).toBe(2);
  });

  it('should reset logs to snapshot boundary', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
    ]);

    await log.reset(5, 3);

    const e1 = await log.getEntry(1);
    expect(e1).toBeNull();

    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(5);
    expect(meta.snapshotTerm).toBe(3);
  });

  it('AC-D4 — a reset that cannot encode its term leaves the log and the old boundary intact', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
    ]);

    // The second of the two metadata writes fails. `reset` used to truncate the log
    // *first* and write metadata afterwards, so this same failure left a node with
    // no entries and no boundary: every acknowledged write gone, and nothing on
    // disk saying where the node had been. The metadata now lands before anything
    // is removed, and as one unit, so the failure leaves both untouched.
    const unencodable = {
      toString() {
        throw new Error('the term cannot be written');
      },
    } as unknown as number;
    await expect(log.reset(9, unencodable)).rejects.toThrow('the term cannot be written');

    expect(await log.getEntry(1)).not.toBeNull();
    expect(await log.getEntry(2)).not.toBeNull();
    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(0);
    expect(meta.snapshotTerm).toBe(0);
  });

  it('AC-D5 — a compaction that cannot encode its term leaves the snapshot boundary unchanged', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'a' } },
      { index: 2, term: 1, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'b' } },
      { index: 3, term: 2, type: LogEntryType.COMMAND, command: { type: 'cmd', payload: 'c' } },
    ]);

    // Index and term name one boundary. The term was written first and the index
    // second, so a failure between them left a boundary whose term belonged to a
    // position the index did not name — and nothing removed, which only made the
    // mismatch harder to see.
    const unencodable = {
      toString() {
        throw new Error('the index cannot be written');
      },
    } as unknown as number;
    await expect(log.compact(unencodable, 2)).rejects.toThrow('the index cannot be written');

    const meta = await log.readMeta();
    expect(meta.snapshotIndex).toBe(0);
    expect(meta.snapshotTerm).toBe(0);
    expect(meta.lastIndex).toBe(3);
  });

  it('should write NOOP and CONFIG entry types', async () => {
    await log.append([
      { index: 1, term: 1, type: LogEntryType.NOOP },
      {
        index: 2,
        term: 1,
        type: LogEntryType.CONFIG,
        config: { voters: [{ id: '1', address: 'addr1' }], learners: [] },
      },
    ]);

    const e1 = await log.getEntry(1);
    expect(e1!.type).toBe(LogEntryType.NOOP);

    const e2 = await log.getEntry(2);
    expect(e2!.type).toBe(LogEntryType.CONFIG);
  });

  it('AC 33.40 — a CONFIG entry keeps its configuration through storage', async () => {
    // Asserting only the type is what let this pass while the payload was dropped:
    // raft-core validates the configuration on the *receiving* side, so an entry that
    // came back as `config: undefined` made every AppendEntries carrying it fail, and
    // no membership change could ever replicate.
    const config = {
      voters: [
        { id: '1', address: '10.0.0.1:7001' },
        { id: '2', address: '10.0.0.2:7002' },
      ],
      learners: [{ id: '3', address: '10.0.0.3:7003' }],
    };
    await log.append([{ index: 1, term: 1, type: LogEntryType.CONFIG, config }]);

    const read = await log.getEntry(1);

    expect(read!.config).toEqual(config);
  });

  it('AC 33.41 — the range read the leader replicates with carries the configuration too', async () => {
    const config = { voters: [{ id: '1', address: 'a:1' }], learners: [] };
    await log.append([
      { index: 1, term: 1, type: LogEntryType.COMMAND, command: { type: 'SET', payload: { k: 1 } } },
      { index: 2, term: 1, type: LogEntryType.CONFIG, config },
    ]);

    const entries = await log.getEntries(1, 2);

    expect(entries).toHaveLength(2);
    expect(entries[1]!.config).toEqual(config);
    // The command beside it is untouched: one payload column, two shapes.
    expect(entries[0]!.command).toMatchObject({ type: 'SET' });
    expect(entries[0]!.config).toBeUndefined();
  });

  it('AC 33.42 — a CONFIG entry without a configuration is refused, not persisted unreadable', async () => {
    await expect(log.append([{ index: 1, term: 1, type: LogEntryType.CONFIG } as any])).rejects.toThrow(
      /CONFIG entry at index 1 without its configuration/,
    );

    // Nothing was written: an unreadable row would be worse than a failed append.
    expect(await log.getEntry(1)).toBeNull();
  });

  it('AC 33.43 — a legacy CONFIG row with no payload fails loudly on read', async () => {
    // Rows written before the payload was persisted cannot be replayed. Fabricating an
    // empty configuration would be *applied* — a node would rewrite its membership to
    // nobody — so the read names the row and says what to do about it.
    sqlite.appendLogEntry(1, 1, 1, null);

    await expect(log.getEntry(1)).rejects.toThrow(/CONFIG entry with no configuration stored/);
  });

  it('AC 33.44 — a CONFIG row whose payload is not a configuration is refused', async () => {
    sqlite.appendLogEntry(1, 1, 1, Buffer.from('not json'));
    await expect(log.getEntry(1)).rejects.toThrow(/payload is not valid JSON/);

    sqlite.appendLogEntry(2, 1, 1, Buffer.from(JSON.stringify({ config: { voters: 'nope' } })));
    await expect(log.getEntry(2)).rejects.toThrow(/not a configuration/);
  });

  it('AC 33.45 — a configuration stored without the envelope is still readable', async () => {
    // The reader accepts both shapes, so a row written by hand (or by an older writer
    // that wrapped nothing) is not silently a corrupt entry.
    sqlite.appendLogEntry(1, 1, 1, Buffer.from(JSON.stringify({ voters: [{ id: '1' }], learners: [] })));

    const read = await log.getEntry(1);

    expect(read!.config).toEqual({ voters: [{ id: '1' }], learners: [] });
  });
});

describe('SqliteSnapshotStorage', () => {
  let sqlite: SqliteStorage;
  let snap: SqliteSnapshotStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('snap');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
    snap = new SqliteSnapshotStorage(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('should return null when no snapshot exists', async () => {
    const meta = await snap.readMetadata();
    expect(meta).toBeNull();
  });

  it('should save and load a snapshot', async () => {
    await snap.save({
      lastIncludedIndex: 10,
      lastIncludedTerm: 3,
      data: Buffer.from('state-data'),
      config: { voters: [{ id: '1', address: 'node1:5001' }], learners: [] },
    });

    const loaded = await snap.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.lastIncludedIndex).toBe(10);
    expect(loaded!.lastIncludedTerm).toBe(3);
    expect(loaded!.data.toString()).toBe('state-data');
    expect(loaded!.config.voters).toHaveLength(1);
  });

  it('should overwrite existing snapshot', async () => {
    await snap.save({
      lastIncludedIndex: 5,
      lastIncludedTerm: 2,
      data: Buffer.from('old'),
      config: { voters: [], learners: [] },
    });

    await snap.save({
      lastIncludedIndex: 20,
      lastIncludedTerm: 4,
      data: Buffer.from('new'),
      config: { voters: [{ id: '2', address: 'node2:5002' }], learners: [] },
    });

    const loaded = await snap.load();
    expect(loaded!.lastIncludedIndex).toBe(20);
    expect(loaded!.data.toString()).toBe('new');
  });

  it('should read metadata correctly', async () => {
    await snap.save({
      lastIncludedIndex: 15,
      lastIncludedTerm: 5,
      data: Buffer.from('data'),
      config: { voters: [], learners: [] },
    });

    const meta = await snap.readMetadata();
    expect(meta).not.toBeNull();
    expect(meta!.lastIncludedIndex).toBe(15);
    expect(meta!.lastIncludedTerm).toBe(5);
  });

  it('AC-D1 — a save that fails part-way leaves the previous snapshot whole', async () => {
    await snap.save({
      lastIncludedIndex: 5,
      lastIncludedTerm: 2,
      data: Buffer.from('old'),
      config: { voters: [], learners: [] },
    });

    // The failure is forced on the *last* of the four writes: the index, the term
    // and the payload have already been handed to SQLite when the configuration
    // encoder throws. Written as four independent commits — which is what this
    // used to do — the database is left claiming index 24 around a payload that
    // stops at 5, and a restart installs state from 5 while Raft discards the log
    // up to 24. A real `SIGKILL` during the save produced exactly that.
    const unserialisable = {
      voters: [{ id: '1', address: 1n as unknown as string }],
      learners: [],
    };
    await expect(
      snap.save({
        lastIncludedIndex: 24,
        lastIncludedTerm: 4,
        data: Buffer.from('new'),
        config: unserialisable,
      }),
    ).rejects.toThrow(/BigInt/);

    const meta = await snap.readMetadata();
    const loaded = await snap.load();
    // Either the whole snapshot is new or the whole snapshot is old. What must
    // never hold is the pair disagreeing: that is the tear.
    expect(meta!.lastIncludedIndex).toBe(loaded!.lastIncludedIndex);
    expect(loaded!.lastIncludedIndex).toBe(5);
    expect(loaded!.data.toString()).toBe('old');
    expect(loaded!.lastIncludedTerm).toBe(2);
  });
});

describe('SqliteStorage.runAtomically', () => {
  let sqlite: SqliteStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('atomic');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('refuses to run against a closed database', () => {
    const closed = new SqliteStorage({ file: path.join(path.dirname(dbPath), 'closed.db'), maxLogSize: 0 });
    expect(() => closed.runAtomically(() => 1)).toThrow('Database not open');
  });

  it('rolls back every write in the unit when one of them fails', () => {
    expect(() =>
      sqlite.runAtomically(() => {
        sqlite.setKv('first', Buffer.from('1'));
        sqlite.setKv('second', Buffer.from('2'));
        throw new Error('boom');
      }),
    ).toThrow('boom');

    expect(sqlite.getKv('first')).toBeNull();
    expect(sqlite.getKv('second')).toBeNull();
  });

  it('joins an enclosing batch and leaves the flush to its owner', () => {
    sqlite.beginBatch();
    expect(
      sqlite.runAtomically(() => {
        sqlite.setKv('inner', Buffer.from('value'));
        return 'done';
      }),
    ).toBe('done');
    // The row is readable immediately — same handle, same transaction — and the
    // batch owner's `endBatch` is what makes it durable.
    expect(sqlite.getKv('inner')!.toString()).toBe('value');
    sqlite.endBatch();
    expect(sqlite.getKv('inner')!.toString()).toBe('value');
  });
});

describe('SqliteConfigStorage', () => {
  let sqlite: SqliteStorage;
  let config: SqliteConfigStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('config');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
    config = new SqliteConfigStorage(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('should return null when no config stored', async () => {
    const data = await config.read();
    expect(data).toBeNull();
  });

  it('should write and read voters and learners', async () => {
    await config.write(
      [
        { id: '1', address: 'node1:5001' },
        { id: '2', address: 'node2:5002' },
      ],
      [{ id: '3', address: 'node3:5003' }],
    );

    const data = await config.read();
    expect(data).not.toBeNull();
    expect(data!.voters).toHaveLength(2);
    expect(data!.learners).toHaveLength(1);
    expect(data!.voters[0]!.id).toBe('1');
    expect(data!.learners[0]!.id).toBe('3');
  });

  it('AC-D3 — a configuration that fails on the learner row leaves the previous membership whole', async () => {
    await config.write([{ id: '1', address: 'node1:5001' }], [{ id: '2', address: 'node2:5002' }]);

    // The voter row lands, then the learner row cannot be encoded. Two commits
    // would leave a membership that never existed — the old learners beside new
    // voters — and a node restarting on it would either count a quorum that was
    // never agreed or refuse the one that was.
    const unencodable = [{ id: '3', address: 1n as unknown as string }];
    await expect(config.write([{ id: '9', address: 'node9:5009' }], unencodable)).rejects.toThrow(/BigInt/);

    const data = await config.read();
    expect(data).toEqual({
      voters: [{ id: '1', address: 'node1:5001' }],
      learners: [{ id: '2', address: 'node2:5002' }],
    });
  });

  it('should overwrite previously stored config', async () => {
    await config.write([{ id: 'old', address: 'old:5001' }], []);
    await config.write([{ id: 'new', address: 'new:5001' }], []);

    const data = await config.read();
    expect(data!.voters).toHaveLength(1);
    expect(data!.voters[0]!.id).toBe('new');
  });
});

describe('SqliteNodeStorage (aggregate)', () => {
  let sqlite: SqliteStorage;
  let nodeStorage: SqliteNodeStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('node');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
    nodeStorage = new SqliteNodeStorage(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('should expose all four sub-storages', () => {
    expect(nodeStorage.meta).toBeInstanceOf(SqliteMetaStorage);
    expect(nodeStorage.log).toBeInstanceOf(SqliteLogStorage);
    expect(nodeStorage.snapshot).toBeInstanceOf(SqliteSnapshotStorage);
    expect(nodeStorage.config).toBeInstanceOf(SqliteConfigStorage);
  });

  it('should report isOpen correctly', () => {
    expect(nodeStorage.isOpen()).toBe(true);
    sqlite.close();
    expect(nodeStorage.isOpen()).toBe(false);
  });

  it('should support full round-trip: meta + log + snapshot + config', async () => {
    // Meta
    await nodeStorage.meta.write(10, 'leader-1');
    const meta = await nodeStorage.meta.read();
    expect(meta!.term).toBe(10);

    // Log
    await nodeStorage.log.append([
      { index: 1, term: 10, type: LogEntryType.COMMAND, command: { type: 'set', payload: 'value1' } },
      { index: 2, term: 10, type: LogEntryType.COMMAND, command: { type: 'set', payload: 'value2' } },
    ]);

    // Snapshot
    await nodeStorage.snapshot.save({
      lastIncludedIndex: 2,
      lastIncludedTerm: 10,
      data: Buffer.from('snap-data'),
      config: { voters: [{ id: '1', address: 'node1:5001' }], learners: [] },
    });

    // Config
    await nodeStorage.config.write(
      [
        { id: '1', address: 'node1:5001' },
        { id: '2', address: 'node2:5002' },
      ],
      [],
    );

    // Verify all
    const loadedSnap = await nodeStorage.snapshot.load();
    expect(loadedSnap!.lastIncludedIndex).toBe(2);

    const configData = await nodeStorage.config.read();
    expect(configData!.voters).toHaveLength(2);
  });
});

describe('SqliteNodeStorage — delegated open/close + defensive branches', () => {
  let sqlite: SqliteStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('deleg');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('invokes each sub-storage open/close (no-op delegates)', async () => {
    const meta = new SqliteMetaStorage(sqlite);
    const log = new SqliteLogStorage(sqlite);
    const snap = new SqliteSnapshotStorage(sqlite);
    const config = new SqliteConfigStorage(sqlite);
    const node = new SqliteNodeStorage(sqlite);

    await meta.open();
    await meta.close();
    await log.open();
    await log.close();
    await snap.open();
    await snap.close();
    await config.open();
    await config.close();
    await node.open();
    await node.close();

    // isOpen reflects the underlying SqliteStorage db handle.
    expect(meta.isOpen()).toBe(true);
    expect(log.isOpen()).toBe(true);
    expect(snap.isOpen()).toBe(true);
    expect(config.isOpen()).toBe(true);
    expect(node.isOpen()).toBe(true);
  });

  it('meta.read returns null when term is not a number', async () => {
    const meta = new SqliteMetaStorage(sqlite);
    await meta.write(1, 'node-1');
    // Corrupt the term to a non-numeric string.
    sqlite.setKv('node_term', Buffer.from('not-a-number'));
    expect(await meta.read()).toBeNull();
  });

  it('meta.read treats empty votedFor as null', async () => {
    const meta = new SqliteMetaStorage(sqlite);
    await meta.write(3, null);
    const r = await meta.read();
    expect(r!.term).toBe(3);
    expect(r!.votedFor).toBeNull();
  });

  it('log.append is a no-op for an empty array', async () => {
    const log = new SqliteLogStorage(sqlite);
    await log.append([]);
    expect((await log.readMeta()).lastIndex).toBe(0);
  });

  it('log.getEntry falls back to raw utf-8 payload on invalid JSON', async () => {
    const log = new SqliteLogStorage(sqlite);
    // Insert a COMMAND row whose data is not valid JSON.
    sqlite.appendLogEntry(1, 1, 0, Buffer.from('corrupt-json'));
    const entry = await log.getEntry(1);
    expect(entry).not.toBeNull();
    expect(entry!.command!.type).toBe('command');
    expect(entry!.command!.payload).toBe('corrupt-json');
  });

  it('snapshot.load returns null when snapshot index is absent', async () => {
    const snap = new SqliteSnapshotStorage(sqlite);
    expect(await snap.load()).toBeNull();
  });

  it('snapshot.load returns null when snapshot index is non-positive', async () => {
    const snap = new SqliteSnapshotStorage(sqlite);
    sqlite.setKv('snapshot_index', Buffer.from('0'));
    expect(await snap.load()).toBeNull();
  });

  it('snapshot.load defaults data to an empty buffer when absent', async () => {
    const snap = new SqliteSnapshotStorage(sqlite);
    sqlite.setKv('snapshot_index', Buffer.from('5'));
    // No snap term, no data, no config → fall back to defaults.
    const s = await snap.load();
    expect(s).not.toBeNull();
    expect(s!.lastIncludedIndex).toBe(5);
    expect(s!.lastIncludedTerm).toBe(0);
    expect(s!.data.length).toBe(0);
  });

  it('snapshot.load uses an empty config when config JSON is corrupt', async () => {
    const snap = new SqliteSnapshotStorage(sqlite);
    sqlite.setKv('snapshot_index', Buffer.from('3'));
    sqlite.setKv('snapshot_config', Buffer.from('not-json'));
    const s = await snap.load();
    expect(s!.config).toEqual({ voters: [], learners: [] });
  });

  it('config.read returns null when voters buffer is absent', async () => {
    const config = new SqliteConfigStorage(sqlite);
    expect(await config.read()).toBeNull();
  });

  it('config.read falls back to empty voters/learners on corrupt JSON', async () => {
    const config = new SqliteConfigStorage(sqlite);
    sqlite.setKv('config_voters', Buffer.from('corrupt'));
    sqlite.setKv('config_learners', Buffer.from('also-corrupt'));
    const r = await config.read();
    expect(r).not.toBeNull();
    expect(r!.voters).toEqual([]);
    expect(r!.learners).toEqual([]);
  });
});

describe('SqliteNodeStorage — nullish/fallback branches', () => {
  let sqlite: SqliteStorage;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath('nullish');
    sqlite = new SqliteStorage({ file: dbPath, maxLogSize: 0 });
    sqlite.open();
  });

  afterEach(() => {
    sqlite.close();
    try {
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('snapshot.readMetadata defaults lastIncludedTerm to 0 when term absent', async () => {
    const snap = new SqliteSnapshotStorage(sqlite);
    sqlite.setKv('snapshot_index', Buffer.from('7'));
    // No snapshot_term → lastIncludedTerm falls back to 0.
    const meta = await snap.readMetadata();
    expect(meta).not.toBeNull();
    expect(meta!.lastIncludedIndex).toBe(7);
    expect(meta!.lastIncludedTerm).toBe(0);
  });

  it('log.getEntry falls back to "command" when parsed type is absent', async () => {
    const log = new SqliteLogStorage(sqlite);
    // COMMAND row with valid JSON lacking a "type" field.
    const json = JSON.stringify({ payload: 'x' });
    sqlite.appendLogEntry(1, 1, 0, Buffer.from(json));
    const entry = await log.getEntry(1);
    expect(entry!.command!.type).toBe('command');
  });

  it('log.getEntry falls back to the whole object when payload is absent', async () => {
    const log = new SqliteLogStorage(sqlite);
    const json = JSON.stringify({ type: 'set' });
    sqlite.appendLogEntry(1, 1, 0, Buffer.from(json));
    const entry = await log.getEntry(1);
    // payload is missing → `parsed.payload ?? parsed` returns the full object.
    expect(entry!.command!.payload).toEqual({ type: 'set' });
  });
});
