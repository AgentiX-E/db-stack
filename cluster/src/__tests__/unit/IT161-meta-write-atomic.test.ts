/**
 * IT-161 — meta.write persists (term, votedFor) atomically.
 *
 * Contract (docs/api-reference.md:965-966): "write(term, votedFor) persists the
 * pair atomically." The implementation issued two independent setKv calls, each
 * committing and fsyncing on its own, so a failure between them left the term
 * advanced while the vote stayed stale — a half-written vote that disagrees with
 * its term after restart.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SqliteStorage } from '../../consensus/storage/SqliteStorage';
import { SqliteMetaStorage } from '../../consensus/storage/SqliteNodeStorage';

fs.mkdirSync(os.tmpdir(), { recursive: true });
const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'it161-meta-atomic-'));
let seq = 0;

describe('IT-161: SqliteMetaStorage.write is atomic', () => {
  let sqlite: SqliteStorage;
  let meta: SqliteMetaStorage;
  let dbPath: string;

  beforeEach(() => {
    seq += 1;
    const dir = path.join(RUN_DIR, `meta-${seq}`);
    fs.mkdirSync(dir, { recursive: true });
    dbPath = path.join(dir, 'raft.db');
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
    vi.restoreAllMocks();
  });

  it('rolls back the term write when the vote write fails', async () => {
    await meta.write(3, 'node-1');
    expect((await meta.read())!.term).toBe(3);

    let calls = 0;
    const original = sqlite.setKv.bind(sqlite);
    vi.spyOn(sqlite, 'setKv').mockImplementation((key: string, value: Buffer) => {
      calls += 1;
      // Fail on the second setKv of this write (the votedFor leg).
      if (calls === 2) throw new Error('disk full');
      return original(key, value);
    });

    await expect(meta.write(5, 'node-2')).rejects.toThrow('disk full');

    const after = await meta.read();
    // Neither leg of the failed write may be visible.
    expect(after!.term).toBe(3);
    expect(after!.votedFor).toBe('node-1');
  });

  it('a successful write persists both legs (CONTROL)', async () => {
    await meta.write(8, 'node-3');
    expect(await meta.read()).toEqual({ term: 8, votedFor: 'node-3' });
  });
});
