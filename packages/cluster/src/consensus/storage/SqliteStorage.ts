/**
 * SqliteStorage — Raft log persistence backed by better-sqlite3
 *
 * Implements the @agentix-e/db-raft-core Storage interface using SQLite for durable
 * Raft log storage. Supports:
 *   - Raft log append/truncate with raft_log table
 *   - Metadata persistence via raft_kv table (hardState, snapshot info, etc.)
 *   - Snapshot-based log compaction (truncate before snapshotIndex)
 *   - Auto-compaction when log length exceeds maxLogSize
 *   - WAL mode for concurrent read performance
 *
 * Usage in RaftAdapter:
 *   const storage = new SqliteStorage({ file: '/path/to/raft.db' });
 *   storage.open();
 *   const config = { ...RaftConfig, storage };
 *
 * Tables:
 *   raft_log: (index INTEGER, term INTEGER, type INTEGER, data BLOB)
 *   raft_kv:  (key TEXT PRIMARY KEY, value BLOB)
 *
 * @module consensus/SqliteStorage
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { crc32 } from '../helpers/crc32';

import { Mutex } from 'async-mutex';

import pino from 'pino';
import { getErrorMessage } from '../helpers/errorUtils';
import { describeStorageFailure } from './describeStorageFailure';
import { resolveLogLevel } from '../../observability/logLevel';
const logger = pino({ level: resolveLogLevel() });

// ──────────────────────────────────────────
//  Open handle accounting
// ──────────────────────────────────────────

/**
 * Live better-sqlite3 handles owned by this module.
 *
 * A leaked handle is invisible to assertions: the process keeps running, the
 * suite stays green, and the failure only shows up at teardown as
 * `terminate called after throwing an instance of 'Napi::Error'` (exit 134) —
 * no stack, no test name. Exposing the count makes "the middleware does not
 * leak storage" a property a test can assert, which is the only form in which
 * it can be kept true.
 */
let openHandleCount = 0;

/**
 * How many SQLite handles this module currently holds open.
 *
 * Every open should be matched by a close; suites assert this returns to its
 * starting value. Deliberately no reset: a reset would let a leak be cleared
 * rather than fixed.
 */
export function openSqliteHandleCount(): number {
  return openHandleCount;
}

// ──────────────────────────────────────────
//  Types
// ──────────────────────────────────────────

export interface SqliteStorageOptions {
  /** Path to the SQLite database file */
  file: string;
  /** Additional PRAGMA statements */
  pragmas?: Record<string, string | number | boolean>;
  /** Journal mode (default: WAL) */
  journalMode?: string;
  /** Synchronous mode (default: NORMAL) */
  synchronous?: string | number;
  /** WAL autocheckpoint interval (default: 1000) */
  walAutocheckpoint?: number;
  /** Busy timeout in ms (default: 5000) */
  busyTimeout?: number;
  /** Enable foreign keys (default: false) */
  foreignKeys?: boolean;
  /** Callback after database is opened */
  onOpen?: (db: Database.Database) => void;
  /** Maximum log entries before auto-triggering compaction (default: 10000, 0 = no limit) */
  maxLogSize?: number;
}

/**
 * Configuration for log compaction behavior.
 */
export interface CompactionConfig {
  /** Number of log entries before triggering compaction (0 = use constructor default) */
  threshold: number;
  /** Target number of entries after compaction */
  compactTarget: number;
}

export interface RaftLogEntry {
  index: number;
  term: number;
  type: number;
  data: Buffer | null;
}

export interface RaftSnapshotMeta {
  snapshotIndex: number;
  snapshotTerm: number;
  hardState?: { term: number; vote?: string; commit: number };
}

export interface StorageStats {
  minIndex: number;
  lastIndex: number;
  lastTerm: number;
  snapshotIndex: number;
  hardState?: { term: number; vote?: string; commit: number };
  entryCount: number;
  fileSize: number;
}

// ──────────────────────────────────────────
//  SqliteStorage
// ──────────────────────────────────────────

export class SqliteStorage {
  private db: Database.Database | null = null;
  private filePath: string;
  private opts: Required<SqliteStorageOptions>;

  // Prepared statements (lazily initialized)
  private stmtInsertLog: Database.Statement | null = null;
  private stmtGetLog: Database.Statement | null = null;
  private stmtGetLogRange: Database.Statement | null = null;
  private stmtDeleteLogsBefore: Database.Statement | null = null;
  private stmtDeleteLogsFrom: Database.Statement | null = null;
  private stmtLastLog: Database.Statement | null = null;
  private stmtMinLogIndex: Database.Statement | null = null;
  private stmtCountLogs: Database.Statement | null = null;
  private stmtGetKv: Database.Statement | null = null;
  private stmtSetKv: Database.Statement | null = null;
  private stmtDeleteKv: Database.Statement | null = null;
  private stmtScanKv: Database.Statement | null = null;
  private stmtTruncateLogs: Database.Statement | null = null;

  // ── Pre-truncation safety hook (for PITR integration) ────────
  /** Called before any truncation/compaction to flush PITR WAL. */
  private preTruncationHook?: () => Promise<void>;

  /** When true, fsync is deferred (used during batch writes). */
  private _batchMode: boolean = false;

  // ── Compaction Configuration ──────────────────
  private compactionConfig?: CompactionConfig;

  // ── Group Commit (E5-WAL2) ────────────────────
  /** Pending group commit queue — collects callbacks. */
  private groupCommitQueue: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  /** Mutex to serialize group commit queue access. */
  private _groupCommitMutex = new Mutex();
  /** Group commit timer (flushes batch after maxDelayMs). */
  private groupCommitTimer: ReturnType<typeof setTimeout> | null = null;
  /** Maximum delay before a group commit flush (default: 10ms). */
  private readonly groupCommitMaxDelayMs: number = 10;
  /** Maximum entries in a single group commit batch (default: 50). */
  private readonly groupCommitMaxBatch: number = 50;

  /**
   * Enter batch mode: fsync is deferred for all individual operations.
   * Call endBatch() to trigger fsync once after all writes.
   */
  beginBatch(): void {
    this._batchMode = true;
  }

  /**
   * Exit batch mode and trigger a single fsync for the entire batch.
   */
  endBatch(): void {
    this._batchMode = false;
    this.fsync();
  }

  /**
   * Run `work` as one durable unit: either every write it makes lands, or none do.
   *
   * `setKv` commits *and* fsyncs each call on its own, which is right for a single
   * row and wrong for a set of rows that only mean something together. A snapshot
   * is exactly that set — its index, its term, its payload and its configuration
   * describe one state — and a crash between two of those writes leaves a database
   * that claims a position its payload does not cover. That is not hypothetical:
   * a node killed with `SIGKILL` during a snapshot save came back with metadata at
   * index 24 wrapped around a payload that stopped at 16, and the log entries in
   * between were already compacted away, so the node could neither serve nor
   * recover. SQLite gives the all-or-nothing part; this method adds the single
   * fsync that makes the unit durable before the caller is told it is.
   *
   * Nested calls join the outer unit and leave the fsync to it.
   */
  runAtomically<T>(work: () => T): T {
    if (!this.db) throw new Error('Database not open');
    const previous = this._batchMode;
    this._batchMode = true;
    try {
      const result = this.db.transaction(work)();
      // One flush for the whole unit. `fsync` does not look at `_batchMode`, so
      // it runs here — before the flag is restored — without a second commit.
      if (!previous) this.fsync();
      return result;
    } finally {
      this._batchMode = previous;
    }
  }

  /**
   * Register a callback to be invoked before any log truncation or compaction.
   * Used by PITR to ensure WAL is flushed before entries are removed.
   */
  setPreTruncationHook(hook: () => Promise<void>): void {
    this.preTruncationHook = hook;
  }

  /**
   * Configure log compaction behavior.
   *
   * @param cfg - Compaction configuration
   *   - threshold: log entries before triggering compact (0 = use maxLogSize)
   *   - compactTarget: target entries after compact
   */
  setCompactionConfig(cfg: CompactionConfig): void {
    this.compactionConfig = cfg;
  }

  /**
   * Get the current compaction configuration, if set.
   */
  getCompactionConfig(): CompactionConfig | undefined {
    return this.compactionConfig;
  }

  constructor(opts: SqliteStorageOptions) {
    this.filePath = path.resolve(opts.file);
    this.opts = {
      file: this.filePath,
      pragmas: opts.pragmas ?? {},
      journalMode: opts.journalMode ?? 'WAL',
      synchronous: opts.synchronous ?? 'FULL',
      walAutocheckpoint: opts.walAutocheckpoint ?? 1000,
      busyTimeout: opts.busyTimeout ?? 5000,
      foreignKeys: opts.foreignKeys ?? false,
      onOpen: opts.onOpen ?? (null as any),
      maxLogSize: opts.maxLogSize ?? 10000,
    };
  }

  /**
   * Open the SQLite database and create tables if needed.
   * Must be called before any other method.
   *
   * Idempotent. Calling it twice used to build a second better-sqlite3 database
   * and assign it over the first, so the original handle was reachable from
   * nowhere and could never be closed; the node then ran on a handle while the
   * log file it thought it owned was still held by the orphan. Re-opening after
   * `close()` is supported and reuses the same file.
   */
  open(): void {
    if (this.db) return;

    // A recursive mkdir is already a no-op for a directory that exists, so the
    // `existsSync` guard that used to stand here answered the same question
    // twice — and the two answers could disagree, in the direction that loses
    // the race rather than the open.
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });

    // The constructor is inside the guarded block: "unable to open database file"
    // is the most common way this fails (a path that is a directory, a read-only
    // mount, a full filesystem) and it used to escape the block that adds the
    // path and the free space to the message.
    try {
      this.db = new Database(this.filePath);
      openHandleCount += 1;

      // Apply PRAGMAs
      this.db.pragma(`journal_mode = ${this.opts.journalMode}`);
      this.db.pragma(`synchronous = ${this.opts.synchronous}`);
      this.db.pragma(`wal_autocheckpoint = ${this.opts.walAutocheckpoint}`);
      this.db.pragma(`busy_timeout = ${this.opts.busyTimeout}`);
      this.db.pragma(`foreign_keys = ${this.opts.foreignKeys ? 'ON' : 'OFF'}`);

      // Custom PRAGMAs
      for (const [key, value] of Object.entries(this.opts.pragmas)) {
        this.db.pragma(`${key} = ${value}`);
      }

      // Create tables
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS raft_log (
          entry_index INTEGER PRIMARY KEY,
          term INTEGER NOT NULL,
          type INTEGER NOT NULL DEFAULT 0,
          data BLOB,
          checksum INTEGER DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS raft_kv (
          key TEXT PRIMARY KEY,
          value BLOB NOT NULL
        );
      `);

      // Older builds created raft_log with fewer columns: the N-1 shape predates
      // `checksum`, and the N-2 shape predates `type` as well. Every prepared
      // statement below selects both, so each missing column is added before
      // anything is prepared. Asking the table description covers every
      // generation in one pass; swallowing the ALTER's error used to hide a
      // schema that was two generations old.
      const logColumns = new Set(
        (this.db.pragma('table_info(raft_log)') as Array<{ name: string }>).map((column) => column.name),
      );
      if (!logColumns.has('type')) {
        this.db.exec('ALTER TABLE raft_log ADD COLUMN type INTEGER NOT NULL DEFAULT 0');
      }
      if (!logColumns.has('checksum')) {
        this.db.exec('ALTER TABLE raft_log ADD COLUMN checksum INTEGER DEFAULT 0');
      }

      // Initialize prepared statements
      this.initStatements();

      // Call onOpen callback
      if (this.opts.onOpen) {
        this.opts.onOpen(this.db);
      }
    } catch (err: unknown) {
      // A callback that throws used to leave the storage half open: the handle
      // existed, no caller could reach it, the file stayed locked, and the
      // process held a descriptor for a database nobody could use. Undo the
      // open, so that a failed `open()` leaves the object exactly as it was.
      const handle = this.db;
      this.db = null;
      if (handle) {
        // Only an open that got as far as a handle owns the counter and the
        // statements; a constructor failure leaves both untouched.
        openHandleCount -= 1;
        this.resetStatements();
        try {
          handle.close();
        } catch {
          // The handle may be unusable already; the original error is the one
          // that explains the failure.
        }
      }
      // A driver-level I/O failure says "disk I/O error" and nothing else. Every
      // other error here is the caller's (`onOpen` a hook that threw) and is
      // rethrown untouched, so its message stays exactly what the caller wrote.
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && code.startsWith('SQLITE_')) {
        throw new Error(describeStorageFailure(this.filePath, err), { cause: err });
      }
      throw err;
    }
  }

  /**
   * Close the database connection.
   *
   * Idempotent, and it returns the object to the pre-open state so `open()` can
   * bring it back. The prepared statements are dropped with the handle: they
   * belong to it, and leaving them behind made a re-opened storage use statement
   * objects bound to a database that no longer existed.
   */
  close(): void {
    if (this.db) {
      try {
        this.checkpoint('PASSIVE');
      } catch {
        // Best-effort checkpoint
      }
      this.db.close();
      this.db = null;
      openHandleCount -= 1;
    }
    this.resetStatements();
  }

  /** Drop every prepared statement. They are owned by a handle, not by this object. */
  private resetStatements(): void {
    this.stmtInsertLog = null;
    this.stmtGetLog = null;
    this.stmtGetLogRange = null;
    this.stmtDeleteLogsBefore = null;
    this.stmtDeleteLogsFrom = null;
    this.stmtLastLog = null;
    this.stmtMinLogIndex = null;
    this.stmtCountLogs = null;
    this.stmtGetKv = null;
    this.stmtSetKv = null;
    this.stmtDeleteKv = null;
    this.stmtScanKv = null;
    this.stmtTruncateLogs = null;
  }

  /**
   * Force a WAL checkpoint.
   */
  checkpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): void {
    if (!this.db) throw new Error('Database not open');
    this.db.pragma(`wal_checkpoint(${mode})`);
  }

  /**
   * Fsync: force durability by checkpointing WAL to main database
   * and syncing to disk.
   *
   * GAP-3: This closes the fsync gap. After every write/append
   * operation, this method is called to ensure data is persisted
   * to disk before returning.
   *
   * Strategy:
   *   1. Checkpoint WAL to main database
   *   2. fsync the main database file to disk
   */
  fsync(): void {
    if (!this.db) throw new Error('Database not open');
    try {
      // Checkpoint to flush WAL to main database
      this.db.pragma('wal_checkpoint(TRUNCATE)');

      // Also sync the main database file
      const dbPath = this.filePath;
      const fd = fs.openSync(dbPath, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err: unknown) {
      logger.error(`[SqliteStorage] fsync failed: ${getErrorMessage(err)}`);
    }
  }

  // ── Group Commit (E5-WAL2) ──────────────────────────

  /**
   * Request an fsync via the group commit mechanism.
   * Returns a Promise that resolves when the group fsync is complete.
   *
   * Group commit batches multiple fsync requests into a single
   * durable checkpoint, reducing fsync frequency while preserving
   * durability guarantees.
   */
  async requestFsync(): Promise<void> {
    let _resolve!: () => void;
    let _reject!: (err: Error) => void;
    const p = new Promise<void>((res, rej) => {
      _resolve = res;
      _reject = rej;
    });
    await this._groupCommitMutex.runExclusive(() => {
      this.groupCommitQueue.push({ resolve: _resolve, reject: _reject });
    });
    this.scheduleGroupCommit();
    return p;
  }

  /**
   * Schedule the group commit to fire after maxDelayMs,
   * or immediately if we've reached max batch size.
   */
  private scheduleGroupCommit(): void {
    // Queue-length check is best-effort here; flushGroupCommit acquires
    // the mutex for the atomic swap. Checking length without the mutex
    // is safe because the real atomicity is in flushGroupCommit. Worst
    // case: we schedule a timer slightly early or late.
    if (this.groupCommitQueue.length >= this.groupCommitMaxBatch) {
      // A full batch does not wait. The timer armed for an earlier request stays
      // armed and fires into the queue this flush has already emptied, where the
      // flush finds nothing to do — so cancelling it here was a second statement
      // of the same rule, and one no test could falsify: with it and without it,
      // a burst of fifty is one sync.
      this.flushGroupCommit();
      return;
    }

    if (!this.groupCommitTimer) {
      this.groupCommitTimer = setTimeout(() => {
        this.groupCommitTimer = null;
        this.flushGroupCommit();
      }, this.groupCommitMaxDelayMs);
      this.groupCommitTimer.unref();
    }
  }

  /**
   * Flush all pending group commit entries with a single fsync.
   */
  private async flushGroupCommit(): Promise<void> {
    // Taking the queue and emptying it is one step, so `runExclusive` answers
    // with the batch it took. Declaring an empty array outside and assigning it
    // inside was the same exchange written twice, and the copy outside the
    // mutex was a value no caller could ever see.
    const batch = await this._groupCommitMutex.runExclusive(() => {
      const taken = this.groupCommitQueue;
      this.groupCommitQueue = [];
      return taken;
    });

    if (batch.length === 0) return;

    try {
      // Single fsync for the entire batch
      this.fsync();
      // Resolve all queued callbacks
      for (const entry of batch) {
        entry.resolve();
      }
    } catch (err: unknown) {
      // Reject all queued callbacks
      for (const entry of batch) {
        entry.reject(new Error(`Group fsync failed: ${getErrorMessage(err)}`));
      }
    }
  }

  // ── Write-Ahead Fsync & Crash Recovery (E5-WAL2) ──

  /**
   * Perform a write-ahead fsync: flush the WAL file BEFORE checkpoint.
   * This ensures the WAL (which contains recently committed transactions)
   * is on disk before the main database, preventing partial page writes
   * on crash.
   */
  fsyncWAL(): void {
    if (!this.db) throw new Error('Database not open');
    // Opened rather than checked and then opened: a checkpoint can remove the WAL
    // between the two calls, and the failure that produced was an error line about
    // a database that was fine. A WAL that is not there is the ordinary case after
    // a truncating checkpoint, so it returns quietly; every other reason is logged.
    const walPath = this.filePath + '-wal';
    let fd: number;
    try {
      fd = fs.openSync(walPath, 'r');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error(`[SqliteStorage] WAL fsync failed: ${getErrorMessage(err)}`);
      }
      return;
    }
    try {
      fs.fsyncSync(fd);
    } catch (err: unknown) {
      logger.error(`[SqliteStorage] WAL fsync failed: ${getErrorMessage(err)}`);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Recover from a potential crash: validate and repair the database.
   * Runs integrity_check and attempts WAL recovery.
   *
   * On startup, this should be called before the storage is used.
   */
  async recoverFromCrash(): Promise<{ ok: boolean; message: string }> {
    if (!this.db) throw new Error('Database not open');
    try {
      // Run integrity check
      const integrityResult = this.db.pragma('integrity_check') as Array<{ integrity_check: string }>;
      const integrityOk = integrityResult.every((r) => r.integrity_check === 'ok');

      if (!integrityOk) {
        const failures = integrityResult.filter((r) => r.integrity_check !== 'ok').map((r) => r.integrity_check);
        logger.error({ failures }, '[SqliteStorage] Integrity check failed');

        // Attempt WAL checkpoint to recover
        this.db.pragma('wal_checkpoint(TRUNCATE)');
        const retryResult = this.db.pragma('integrity_check') as Array<{ integrity_check: string }>;
        const retryOk = retryResult.every((r) => r.integrity_check === 'ok');

        if (!retryOk) {
          return { ok: false, message: `Integrity check failed after recovery: ${failures.join(', ')}` };
        }
        return { ok: true, message: 'Recovered via WAL checkpoint' };
      }

      return { ok: true, message: 'Integrity check passed' };
    } catch (err: unknown) {
      logger.error(`[SqliteStorage] Crash recovery failed: ${getErrorMessage(err)}`);
      return { ok: false, message: `Crash recovery error: ${getErrorMessage(err)}` };
    }
  }

  /**
   * Run VACUUM to reclaim space.
   */
  vacuum(): void {
    if (!this.db) throw new Error('Database not open');
    this.db.exec('VACUUM');
  }

  /**
   * Execute a PRAGMA statement.
   */
  pragma(name: string, value?: any): any {
    if (!this.db) throw new Error('Database not open');
    if (value === undefined) return this.db.pragma(name);
    return this.db.pragma(`${name} = ${value}`);
  }

  /**
   * Get storage statistics.
   */
  stats(): StorageStats {
    if (!this.db) throw new Error('Database not open');

    // The four readings below already have accessors, and the accessors already
    // answer absence with zero. Reading the statements a second time here meant
    // the same rule — "an empty table is zero, not null" — was stated twice, in
    // two places that a test could only reach one of.
    const minIndex = this.getMinIndex();
    const entryCount = this.countLogs();
    const lastIndex = this.getLastIndex();
    const lastTerm = this.getTerm(lastIndex);

    const snapshotIndex = this.getSnapshotIndex();
    const hardState = this.meta<{ term: number; vote?: string; commit: number }>('hard_state');

    let fileSize = 0;
    try {
      fileSize = fs.statSync(this.filePath).size;
    } catch {
      // File may not exist yet
    }

    return {
      minIndex,
      lastIndex,
      lastTerm,
      snapshotIndex,
      hardState,
      entryCount,
      fileSize,
    };
  }

  // ──────────────────────────────────────────
  //  @agentix-e/db-raft-core Storage interface
  // ──────────────────────────────────────────

  /**
   * Initialize the storage with a Raft node's initial state.
   * Called by @agentix-e/db-raft-core after node creation.
   */
  async initialState(id: string): Promise<any> {
    if (!this.db) throw new Error('Database not open');

    // Read hard_state (persisted by persistReady), log entries, and snapshot
    // to reconstruct the full initial state for @agentix-e/db-raft-core bootstrap.
    const result: any = {};

    // 1. Hard state: term, vote, commit
    const hardState = this.meta<{ term: number; vote?: string; commit: number }>('hard_state');
    if (hardState) {
      result.hardState = hardState;
    }

    // 2. Snapshot metadata
    const meta = this.meta<RaftSnapshotMeta>('snapshot_meta');
    if (meta) {
      result.snapshotIndex = meta.snapshotIndex;
      result.snapshotTerm = meta.snapshotTerm;
      if (meta.hardState) {
        result.hardState = meta.hardState;
      }
    }

    // 3. Log entries
    const lastIdx = this.getLastIndex();
    if (lastIdx > 0) {
      const minIdx = this.getMinIndex();
      result.lastIndex = lastIdx;
      result.entries = this.getLogEntries(minIdx, lastIdx + 1);
      // @agentix-e/db-raft-core expects entries in the Ready format:
      //   { index: string, term: string, type: number, data: Uint8Array|null }
      const toBase64 = (buf: Buffer | null | undefined): string | undefined =>
        buf ? Buffer.from(buf).toString('base64') : undefined;
      result.entries = result.entries.map((e: RaftLogEntry) => ({
        index: String(e.index),
        term: String(e.term),
        entryType: e.type,
        data: toBase64(e.data),
      }));
    }

    // Every branch above writes into `result` only when there is something to
    // write, so the empty outcome is already `{}`. The ternary that used to
    // stand here returned `{}` from both of its arms.
    return result;
  }

  /**
   * Persist a Raft ready state (called after each Ready cycle).
   * Stores hardState, snapshot, and log entries.
   */
  async persistReady(id: string, ready: any): Promise<void> {
    if (!this.db) throw new Error('Database not open');

    const txn = this.db.transaction(() => {
      // Persist hard state
      if (ready.hardState) {
        this.setKv('hard_state', Buffer.from(JSON.stringify(ready.hardState)));
      }

      // Persist snapshot metadata
      if (ready.snapshot) {
        const meta: RaftSnapshotMeta = {
          snapshotIndex: ready.snapshot.index ?? 0,
          snapshotTerm: ready.snapshot.term ?? 0,
          hardState: ready.snapshot.hardState,
        };
        this.setKv('snapshot_meta', Buffer.from(JSON.stringify(meta)));
      }

      // Append new log entries. An absent list is no entries and an empty list
      // is no entries: the loop states both, so the length comparison that used
      // to stand in the condition was a second way of saying it.
      if (ready.entries) {
        for (const entry of ready.entries) {
          const index = Number(entry.index);
          const term = Number(entry.term);
          const type = Number(entry.type || 0);
          const data =
            entry.data instanceof Uint8Array
              ? Buffer.from(entry.data)
              : entry.data
                ? Buffer.from(String(entry.data))
                : null;

          this.appendLogEntry(index, term, type, data);
        }
      }

      // Persist committed entries
      if (ready.committedEntries && ready.committedEntries.length > 0) {
        this.setKv('committed_count', Buffer.from(String(ready.committedEntries.length)));
      }
    });

    this._batchMode = true;
    txn();
    this._batchMode = false;
    this.fsync();

    // Auto-compaction: the configured threshold overrides maxLogSize when it is
    // non-zero (0 means "use the constructor default", per CompactionConfig).
    const threshold = this.compactionConfig?.threshold || this.opts.maxLogSize;
    if (threshold > 0) {
      const count = this.countLogs();
      if (count > threshold) {
        const snapshotIdx = this.getSnapshotIndex();
        if (snapshotIdx > 0) {
          await this.compactLogs(snapshotIdx);
        }
      }
    }
  }

  // ──────────────────────────────────────────
  //  Log operations
  // ──────────────────────────────────────────

  /**
   * Append a single log entry. Skips fsync in batch mode — the outer
   * batch (e.g., persistReady transaction) triggers fsync once at the end.
   */
  appendLogEntry(index: number, term: number, type: number = 0, data: Buffer | null = null): void {
    if (!this.db) throw new Error('Database not open');
    const chk = data ? crc32.unsigned(data) : 0;
    this.stmtInsertLog!.run(index, term, type, data, chk);
    if (!this._batchMode) {
      this.fsync();
    }
  }

  /**
   * Get a log entry by index.
   */
  getLogEntry(index: number): RaftLogEntry | null {
    if (!this.db) throw new Error('Database not open');
    const row = this.stmtGetLog!.get(index) as any;
    if (!row) return null;
    return {
      index: row.entry_index,
      term: row.term,
      type: row.type,
      data: row.data,
    };
  }

  /**
   * Get log entries from lo (inclusive) to hi (exclusive).
   */
  getLogEntries(lo: number, hi: number): RaftLogEntry[] {
    if (!this.db) throw new Error('Database not open');
    const rows = this.stmtGetLogRange!.all(lo, hi) as any[];
    return rows.map((r) => ({
      index: r.entry_index,
      term: r.term,
      type: r.type,
      data: r.data,
    }));
  }

  /**
   * Get all log entries from fromIndex onward.
   *
   * A range that is empty is empty: the query answers nothing when `fromIndex`
   * is past the last index, so the early return that used to stand here was the
   * SQL statement's own answer, written a second time in TypeScript.
   */
  getLogsSince(fromIndex: number): RaftLogEntry[] {
    return this.getLogEntries(fromIndex, this.getLastIndex() + 1);
  }

  /**
   * Delete all log entries with index <= snapshotIndex.
   * This compacts the log after a snapshot.
   */
  async truncateLogsBefore(snapshotIndex: number): Promise<void> {
    if (!this.db) throw new Error('Database not open');
    await this.preTruncationHook?.();
    this.stmtDeleteLogsBefore!.run(snapshotIndex);
    this.fsync();
  }

  /**
   * Delete all log entries with index >= fromIndex (for rollback).
   */
  async truncateLogsFrom(fromIndex: number): Promise<void> {
    if (!this.db) throw new Error('Database not open');
    await this.preTruncationHook?.();
    this.stmtDeleteLogsFrom!.run(fromIndex);
    this.fsync();
  }

  /**
   * Delete all log entries (full truncation).
   */
  async truncateAllLogs(): Promise<void> {
    if (!this.db) throw new Error('Database not open');
    await this.preTruncationHook?.();
    this.stmtTruncateLogs!.run();
    this.fsync();
  }

  /**
   * Get the last log index.
   */
  getLastIndex(): number {
    if (!this.db) return 0;
    const row = this.stmtLastLog!.get() as any;
    return row?.lastIndex ?? 0;
  }

  /**
   * Get the minimum (oldest) log index.
   *
   * `MIN(entry_index)` over an empty table is one row holding `null`, so there is
   * no row to be missing: the accessor that used to be written `row?.minIndex`
   * asked a question SQL had already answered, and the optional chain could only
   * ever be taken for a statement that did not return what it declares.
   */
  getMinIndex(): number {
    if (!this.db) return 0;
    const row = this.stmtMinLogIndex!.get() as { minIndex: number | null };
    return row.minIndex ?? 0;
  }

  /**
   * Get the term for a given log index.
   */
  getTerm(index: number): number {
    const entry = this.getLogEntry(index);
    return entry?.term ?? 0;
  }

  /**
   * Count total log entries.
   *
   * `COUNT(*)` is likewise one row with zero in it, never no row at all.
   */
  countLogs(): number {
    if (!this.db) return 0;
    const row = this.stmtCountLogs!.get() as { count: number };
    return row.count ?? 0;
  }

  // ──────────────────────────────────────────
  //  Key-Value metadata store
  // ──────────────────────────────────────────

  /**
   * Set a key-value pair in the metadata store with fsync.
   * Skips fsync in batch mode (e.g., inside persistReady transaction).
   */
  setKv(key: string, value: Buffer): void {
    if (!this.db) throw new Error('Database not open');
    this.stmtSetKv!.run(key, value);
    if (!this._batchMode) {
      this.fsync();
    }
  }

  /**
   * Get a value from the metadata store by key.
   */
  getKv(key: string): Buffer | null {
    if (!this.db) return null;
    const row = this.stmtGetKv!.get(key) as any;
    return row?.value ?? null;
  }

  /**
   * Delete a key from the metadata store.
   */
  deleteKv(key: string): void {
    if (!this.db) throw new Error('Database not open');
    this.stmtDeleteKv!.run(key);
  }

  /**
   * Scan all keys with a given prefix in the metadata store.
   */
  scanKv(prefix: string): Array<{ key: string; value: Buffer }> {
    if (!this.db) return [];
    const rows = this.stmtScanKv!.all(`${prefix}%`) as any[];
    return rows.map((r: any) => ({ key: r.key, value: r.value }));
  }

  // ──────────────────────────────────────────
  //  Snapshot & Compaction
  // ──────────────────────────────────────────

  /**
   * Get the current snapshot index from metadata.
   */
  getSnapshotIndex(): number {
    const index = this.getKv('snapshot_index');
    if (index) {
      return Number(index.toString());
    }
    // Also check snapshot_meta. A metadata row that is absent is absent: the
    // question the `if` used to ask is the same one `?.` asks, and this way the
    // answer is a value rather than a branch two readers had to repeat.
    return this.meta<RaftSnapshotMeta>('snapshot_meta')?.snapshotIndex ?? 0;
  }

  /**
   * Set the snapshot index in metadata.
   */
  setSnapshotIndex(index: number): void {
    this.setKv('snapshot_index', Buffer.from(String(index)));
  }

  /**
   * Compact logs: delete applied entries up to snapshotIndex and store the
   * snapshot metadata. When compactTarget is configured, keep up to that many
   * of the newest applied entries as a tail, subject to the safety boundary
   * that no entry beyond snapshotIndex may be removed.
   */
  async compactLogs(snapshotIndex: number): Promise<number> {
    if (!this.db) throw new Error('Database not open');

    // Flush PITR WAL before compaction (pre-truncation safety)
    await this.preTruncationHook?.();

    // By default the whole applied prefix is removed (index <= snapshotIndex).
    // compactTarget narrows that deletion to leave a bounded tail; it can only
    // reduce the effective index, never push it past the applied boundary.
    let effectiveIndex = snapshotIndex;
    const target = this.compactionConfig?.compactTarget ?? 0;
    // Stryker disable next-line ConditionalExpression,EqualityOperator -- with a
    // target of zero the branch computes min(snapshotIndex, lastIndex), which
    // deletes the same prefix as snapshotIndex because no entry lies past the
    // last index; a negative target is documented as inactive and taking the
    // branch would only widen the bound past every existing entry, again
    // deleting the same prefix. Both mutants are equivalent.
    if (target > 0) {
      effectiveIndex = Math.min(snapshotIndex, this.getLastIndex() - target);
    }

    const before = this.countLogs();
    this.setSnapshotIndex(snapshotIndex);
    await this.truncateLogsBefore(effectiveIndex);
    const after = this.countLogs();

    logger.info(`[SqliteStorage] Compacted logs at index ${snapshotIndex}: ${before} → ${after} entries`);

    return after;
  }

  /**
   * Verify CRC32 checksum for a given log entry.
   * Returns true if checksum is valid, false if corrupted.
   */
  verifyLogChecksum(index: number): boolean {
    if (!this.db) throw new Error('Database not open');
    const row = this.stmtGetLog!.get(index) as any;
    if (!row) return false;
    if (!row.checksum && row.checksum !== 0) return true; // No checksum stored
    const expected = row.data ? crc32.unsigned(row.data) : 0;
    return Number(row.checksum) === expected;
  }

  /**
   * Verify CRC32 checksums for a range of log entries [lo, hi).
   * Returns list of corrupted entry indices.
   */
  verifyLogChecksums(lo: number, hi: number): number[] {
    if (!this.db) throw new Error('Database not open');
    const corrupted: number[] = [];
    const rows = this.stmtGetLogRange!.all(lo, hi) as any[];
    for (const row of rows) {
      if (!row.checksum && row.checksum !== 0) continue;
      const expected = row.data ? crc32.unsigned(row.data) : 0;
      if (Number(row.checksum) !== expected) {
        corrupted.push(row.entry_index);
      }
    }
    return corrupted;
  }

  /**
   * Get the raw better-sqlite3 Database instance.
   * Use with caution — prefer the storage API methods.
   */
  getDb(): Database.Database | null {
    return this.db;
  }

  /**
   * Whether a live database handle is held.
   *
   * Cheap and synchronous, so callers (health checks, shutdown paths, tests)
   * can ask before invoking a method that would otherwise throw.
   */
  get isOpen(): boolean {
    return this.db !== null;
  }

  // ──────────────────────────────────────────
  //  Private helpers
  // ──────────────────────────────────────────

  /**
   * A metadata row, decoded.
   *
   * Three readers — `stats()`, `initialState()` and `getSnapshotIndex()` — each
   * asked the same three questions: is the row there, is it JSON, and what is it
   * if it is. Written three times, the "is the row there" guard in each copy
   * could not be falsified: a mutant that dropped it threw inside the adjacent
   * `try` and answered the same thing. One copy answers once. A row that is
   * absent and a row that is corrupt are both *absent*, which is what the three
   * callers already did with their `catch` blocks.
   */
  private meta<T>(key: string): T | undefined {
    const buf = this.getKv(key);
    // Stryker disable next-line ConditionalExpression -- a null buffer throws in
    // the adjacent try and the catch answers the same undefined.
    if (!buf) return undefined;
    // Stryker disable BlockStatement -- an empty catch falls off the function and returns undefined exactly as the explicit return does
    try {
      return JSON.parse(buf.toString()) as T;
    } catch {
      return undefined;
    }
    // Stryker restore BlockStatement
  }

  private initStatements(): void {
    // One assertion, not a branch: the only caller has just assigned the handle,
    // and a guard for a state this class cannot be in is a branch no test can
    // reach — the one it replaced turned a programming error into a storage that
    // silently had no statements.
    const db = this.db!;
    this.stmtInsertLog = db.prepare(
      'INSERT OR REPLACE INTO raft_log (entry_index, term, type, data, checksum) VALUES (?, ?, ?, ?, ?)',
    );
    this.stmtGetLog = db.prepare('SELECT entry_index, term, type, data, checksum FROM raft_log WHERE entry_index = ?');
    this.stmtGetLogRange = db.prepare(
      'SELECT entry_index, term, type, data, checksum FROM raft_log WHERE entry_index >= ? AND entry_index < ? ORDER BY entry_index ASC',
    );
    this.stmtDeleteLogsBefore = db.prepare('DELETE FROM raft_log WHERE entry_index <= ?');
    this.stmtDeleteLogsFrom = db.prepare('DELETE FROM raft_log WHERE entry_index >= ?');
    this.stmtLastLog = db.prepare('SELECT entry_index AS lastIndex FROM raft_log ORDER BY entry_index DESC LIMIT 1');
    this.stmtMinLogIndex = db.prepare('SELECT MIN(entry_index) AS minIndex FROM raft_log');
    this.stmtCountLogs = db.prepare('SELECT COUNT(*) AS count FROM raft_log');
    this.stmtTruncateLogs = db.prepare('DELETE FROM raft_log');

    this.stmtGetKv = db.prepare('SELECT value FROM raft_kv WHERE key = ?');
    this.stmtSetKv = db.prepare('INSERT OR REPLACE INTO raft_kv (key, value) VALUES (?, ?)');
    this.stmtDeleteKv = db.prepare('DELETE FROM raft_kv WHERE key = ?');
    this.stmtScanKv = db.prepare('SELECT key, value FROM raft_kv WHERE key LIKE ? ORDER BY key');
  }
}
