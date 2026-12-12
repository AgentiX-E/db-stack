/**
 * A replica that speaks SQL, over a real SQLite database.
 *
 * Why the harness needs one
 * -------------------------
 * `RaftGroup.read()` and `RaftGroupManager.proposeRead()` answer through a replica's
 * optional `query()` port. Until this file existed, that port had no implementation
 * anywhere in the tree: every cluster harness either installed an engine read handler
 * (which makes the SQL path refuse by design) or drove `RaftAdapter` directly, so the
 * SQL branch was measured only against a fake group. IT-282 named that gap; IT-284 is
 * the measurement.
 *
 * This is not a stub. The rows come back from `better-sqlite3` executing the statement
 * the test wrote, against a table the apply loop filled from committed entries, in a
 * process the test does not control. A harness that returned canned rows would prove
 * the wiring and say nothing about a real engine behind the port.
 *
 * Applies are idempotent by index, because raft re-sends: an entry whose index is at or
 * below the watermark is a replay, and applying it twice would be the defect the
 * `EngineBackedReplica` suppresses in its own way.
 */

import Database from 'better-sqlite3';

export class SqlReplica {
  /**
   * @param {object} options
   * @param {number} options.shardId  The shard this replica serves.
   * @param {string} options.file     SQLite database file for this replica's state.
   */
  constructor(options) {
    this._shardId = options.shardId;
    this.db = new Database(options.file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this._applied = 0;
    /** Applies are serialized: a caller that forgets to await still gets in-order state. */
    this.tail = Promise.resolve();
  }

  shardId() {
    return this._shardId;
  }

  lastAppliedIndex() {
    return this._applied;
  }

  async getAppliedIndex() {
    return this._applied;
  }

  async apply(entry) {
    const run = this.tail.then(() => this.applyOnce(entry));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  applyOnce(entry) {
    const index = entry.index;
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new Error(`apply index ${index} is not a safe non-negative integer`);
    }
    if (index <= this._applied) return undefined;

    const command = decodeCommand(entry.data);
    if (command.op === 'put') {
      this.db
        .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(command.key, command.value);
    } else if (command.op === 'del') {
      this.db.prepare('DELETE FROM kv WHERE key = ?').run(command.key);
    }
    // A forward jump is normal: raft applies CONFIG and NOOP entries without calling
    // the application, so the watermark steps over indexes that carry no state.
    this._applied = index;
    return undefined;
  }

  /**
   * The SQL read port. Deliberately *not* called `query`: `EngineBackedReplica.query()`
   * takes the engine's opaque bytes, and a port that reused the name would be
   * indistinguishable from it by feature detection — the defect the multi-process suite
   * caught when an engine-backed shard reported itself as SQL-capable.
   *
   * The middleware never inspects the statement or the rows; it hands them through,
   * which is what makes this port engine-agnostic.
   */
  async sqlQuery(sql, params) {
    return this.db.prepare(sql).all(...(params ?? []));
  }

  async snapshot(boundaryIndex) {
    const rows = this.db.prepare('SELECT key, value FROM kv ORDER BY key').all();
    return Buffer.from(
      JSON.stringify({
        applied: boundaryIndex ?? this._applied,
        rows,
      }),
      'utf8',
    );
  }

  async restore(snapshot) {
    const envelope = JSON.parse(snapshot.toString('utf8'));
    const replace = this.db.transaction((rows) => {
      this.db.prepare('DELETE FROM kv').run();
      const insert = this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)');
      for (const row of rows) insert.run(row.key, row.value);
    });
    replace(envelope.rows ?? []);
    this._applied = Number(envelope.applied ?? 0);
  }

  async dataSize() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM kv').get().n;
  }

  close() {
    this.db.close();
  }
}

/** The one command shape the harness proposes, decoded in one place. */
function decodeCommand(data) {
  const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.op !== 'string') {
    throw new Error(`unrecognised command ${text}`);
  }
  if (parsed.op !== 'put' && parsed.op !== 'del') return { op: parsed.op };
  if (typeof parsed.key !== 'string') throw new Error(`command ${parsed.op} carries no string key`);
  return { op: parsed.op, key: parsed.key, value: String(parsed.value ?? '') };
}
