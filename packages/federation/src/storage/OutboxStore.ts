/**
 * OutboxStore — Durable LMDB-backed outbox for cross-DC replication.
 *
 * Design principles:
 *   1. Entries are written BEFORE returning to caller (crash-safe, WAL consistency)
 *   2. O(1) ACK/delivery tracking via msgId → index in separate databases
 *   3. At-least-once delivery: retry with dedup on the receiving side
 *   4. Dead letter queue: entries that spend their retry budget (a time window,
 *      default 60 s from the first failure, with exponential backoff) move there
 *      instead of blocking the head of the queue
 *   5. Backpressure detection via LMDB map utilization (>80% triggers warning)
 *
 * Storage layout
 * --------------
 * All indexes live in ONE LMDB environment (`outbox.lmdb`) as named
 * sub-databases:
 *
 *   main        entry:<seq>          → OutboxEntry
 *   pending     pending:<seq, 16 digits>  → seq     (FIFO delivery queue)
 *   delivery    delivered:<id>       → deliveredAt    (O(1) dedup / ACK)
 *   seq         seq                  → last sequence number
 *   dead-letter dlq:<id>             → OutboxEntry + deadAt
 *   msgid-seq   <entryId|msgId>      → seq            (reverse index for O(1) ACK)
 *
 * The previous layout opened six independent `lmdb` environments. Each
 * environment commits and fsyncs on its own, so a single `add()` performed
 * three separate write transactions (main / pending / reverse index) plus the
 * sequence bump — roughly 4 fsyncs per entry — and, worse, a crash between
 * them could leave an entry present in `main` but absent from `pending`
 * (durably persisted yet invisible to the delivery loop). One environment plus
 * one `transactionSync` per operation makes the write atomic across every
 * index and reduces it to a single fsync.
 *
 * Scope:
 *   - Federation OutboxStore is simpler: flat pending queue, no per-DC index
 *   - Multi-DC routing is handled at the MultiLeaderReplication layer, not in the store
 *   - No per-peer outbox work partitioning — the store is a shared durable queue
 */

import type { IOutboxStore } from '../interfaces/outbox/IOutboxStore';
import { deriveRetention, type RetentionWindows } from './retention';
import type { OutboxEntry, OutboxEntryInput, OutboxStatus } from '../interfaces/outbox/OutboxEntry';
import type { OutboxStats } from '../interfaces/types';
import { open, type Database, type RootDatabase } from 'lmdb';
import * as path from 'path';
import * as fs from 'fs';
import { createMonotonicClock, type MonotonicClock } from '../core/MonotonicClock';

/**
 * Key of the pending index.
 *
 * The sequence is zero-padded to sixteen digits because LMDB iterates keys
 * *lexicographically*: with `pending:entry:<seq>` the queue came back as
 * 1, 10, 11, …, 19, 2, 20 — so `fetchOldestPending` was not FIFO for any
 * backlog of ten entries or more, and the peer applied changes out of the
 * order the log had assigned them. The padding makes the key order and the
 * sequence order the same order. Entries written by an older build keep their
 * `pending:entry:<seq>` keys; they still fall inside the range and still carry
 * the right sequence, so they drain correctly, just after the padded ones.
 */
function pendingKey(seq: number): string {
  return `pending:${String(seq).padStart(16, '0')}`;
}

/** The sequence inside a `entry:<seq>` key. */
function seqOfEntryId(entryKey: string): number {
  const seq = Number(entryKey.slice('entry:'.length));
  if (!Number.isInteger(seq) || seq <= 0) {
    throw new Error(`"${entryKey}" is not an outbox entry key`);
  }
  return seq;
}

/**
 * Read one numeric field from a runtime stats object.
 *
 * LMDB types `getStats()` as `{}` while returning page counters at runtime, so
 * the field is read through reflection and narrowed instead of asserting a
 * shape the dependency does not publish.
 */
function readStatNumber(stats: object, key: string): number | undefined {
  const value: unknown = Reflect.get(stats, key);
  return typeof value === 'number' ? value : undefined;
}

export interface OutboxStoreConfig {
  /** Path to the LMDB data directory */
  dataDir: string;
  /** Entry TTL (ms) before auto-housekeeping — default 14 days */
  ttlMs?: number;
  /**
   * The same window under the name {@link deriveRetention} returns.
   *
   * `ttlMs` came first and keeps its meaning; this alias exists so a caller can
   * spread a derived set of windows straight into the configuration instead of
   * translating one field and silently leaving it at its default. `ttlMs` wins
   * when both are given, because the older name is the one already in use.
   */
  entryTtlMs?: number;
  /**
   * How long an entry may keep failing before the store gives up on it.
   * Default 60 000 ms, measured from its **first failure**.
   *
   * This is the budget that matters. The count below used to be the only one,
   * and a count is a time budget in disguise: with the pipeline's default 20 ms
   * pump interval, `maxRetries: 3` gave a peer **sixty milliseconds** of absence
   * before changes started moving to the dead-letter queue. Sixty milliseconds
   * is not an outage, it is a garbage-collection pause — an acceptance run lost
   * nine changes to one.
   */
  retryWindowMs?: number;
  /**
   * An optional hard cap on failed attempts.
   *
   * Off by default, and it stays useful for a caller that wants "three strikes"
   * semantics on a fast link — but it is no longer how an outage is survived,
   * because a count cannot know how much time the failures represent.
   */
  maxRetries?: number;
  /** First backoff after a failure — default 50 ms. `0` retries every tick. */
  retryBackoffMs?: number;
  /** Ceiling on the backoff — default 2 000 ms. */
  retryBackoffMaxMs?: number;
  /**
   * How long the receiving peer remembers a `msgId`, in milliseconds.
   *
   * Default 30 minutes, from {@link deriveRetention}. The store does not use it
   * — the peer's dedup ring does — but it is the window every retry of this
   * store's entries has to fit inside, so a budget longer than it is refused at
   * construction rather than discovered as a duplicated change on the peer.
   */
  dedupMs?: number;
  /** Dead letter TTL (ms) before auto-cleanup — default 7 days */
  deadLetterTtlMs?: number;
  /** Main LMDB map size — default 1GB */
  mapSize?: number;
  /**
   * Epoch source for the retry budget; defaults to the host clock.
   *
   * The source is wrapped in a monotonic clock, so even an injected one cannot
   * step the budget backwards. The timestamps stay in the epoch-millisecond
   * domain; only the reading is clamped.
   */
  clock?: MonotonicClock;
}

/** An outbox entry a target gave up on, with the moment it was parked. */
export type DeadLetterEntry = OutboxEntry & { deadAt?: number };
export class OutboxStore implements IOutboxStore {
  /** Single LMDB environment — every index below is a named sub-database. */
  private readonly root: RootDatabase;
  /** Main entry storage: entry:<seq> → OutboxEntry */
  private readonly mainDb: Database<OutboxEntry, string>;
  /** O(1) delivery index: delivered:<id> → timestamp */
  private readonly deliveryDb: Database<number, string>;
  /** Sequence counter database */
  private readonly seqDb: Database<number, string>;
  /** Dead letter queue: dlq:<id> → OutboxEntry */
  private readonly deadLetterDb: Database<DeadLetterEntry, string>;
  /** Pending index for O(1) ordered fetch: pending:<seq, 16 digits> → seq */
  private readonly pendingDb: Database<number, string>;
  /** entryId → seq and msgId → seq reverse index for O(1) ACK lookup */
  private readonly msgIdToSeqDb: Database<number, string>;

  private readonly ttlMs: number;
  /**
   * The windows this store runs with, resolved once.
   *
   * Every duration below is read from here rather than from a literal, so
   * `getRetention()` cannot report something the store does not do.
   */
  private readonly retention: RetentionWindows;
  /** `null` means "no attempt cap": the retry window decides. */
  private readonly maxRetries: number | null;
  private readonly retryBackoffMs: number;
  private readonly mapSize: number;
  /** Non-decreasing epoch clock for every retry-budget timestamp. */
  private readonly clock: MonotonicClock;

  constructor(config: OutboxStoreConfig) {
    this.clock = createMonotonicClock(config.clock?.now.bind(config.clock) ?? Date.now);
    // First, before the directory exists. A store whose entry TTL is shorter
    // than its retry budget prunes entries that are still being retried, and a
    // store whose budget outlives the peer's dedup window makes every retry a
    // new change; both are configuration errors, and neither is worth an empty
    // LMDB file on disk.
    this.retention = deriveRetention({
      dedupMs: config.dedupMs,
      retryWindowMs: config.retryWindowMs,
      retryBackoffMaxMs: config.retryBackoffMaxMs,
      deadLetterTtlMs: config.deadLetterTtlMs,
      entryTtlMs: config.ttlMs ?? config.entryTtlMs,
    });
    this.ttlMs = this.retention.entryTtlMs;
    // Not `?? 3`. A default cap of three attempts, on a pump that retries the head
    // of the queue once per cycle, is a default of "sixty milliseconds of outage".
    this.maxRetries = config.maxRetries ?? null;
    this.retryBackoffMs = config.retryBackoffMs ?? 50;
    this.mapSize = config.mapSize ?? 1024 * 1024 * 1024;

    fs.mkdirSync(config.dataDir, { recursive: true });

    this.root = open({
      path: path.join(config.dataDir, 'outbox.lmdb'),
      mapSize: this.mapSize,
    });

    this.mainDb = this.root.openDB({ name: 'main' }) as Database<OutboxEntry, string>;
    this.deliveryDb = this.root.openDB({ name: 'delivery' }) as Database<number, string>;
    this.seqDb = this.root.openDB({ name: 'seq' }) as Database<number, string>;
    this.deadLetterDb = this.root.openDB({ name: 'dead-letter' }) as Database<DeadLetterEntry, string>;
    this.pendingDb = this.root.openDB({ name: 'pending' }) as Database<number, string>;
    this.msgIdToSeqDb = this.root.openDB({ name: 'msgid-seq' }) as Database<number, string>;
  }

  /**
   * Add a new outbox entry.
   * The entry is persisted to LMDB before the promise resolves (crash-safe).
   *
   * The write is a single transaction covering the entry, its pending-queue
   * slot and the reverse index, so an entry can never be durable in one index
   * and missing from another. Callers that need to amortise the commit cost
   * over many entries should use `addBatch()`.
   */
  async add(entry: OutboxEntryInput): Promise<OutboxEntry> {
    return this._insert([entry])[0]!;
  }

  /** Persist N entries atomically in a single LMDB write transaction. */
  private _insert(partials: OutboxEntryInput[]): OutboxEntry[] {
    const created: OutboxEntry[] = [];

    this.root.transactionSync(() => {
      let seq = this._readSeq();
      const now = Date.now();
      for (const partial of partials) {
        seq += 1;
        const id = `entry:${seq}`;
        const full: OutboxEntry = {
          ...partial,
          id,
          status: 'pending',
          createdAt: partial.createdAt ?? now,
          lastAttemptAt: null,
          attemptCount: 0,
          lastError: null,
          firstFailedAt: null,
          nextAttemptAt: null,
        };

        this.mainDb.putSync(id, full);
        this.pendingDb.putSync(pendingKey(seq), seq);
        this._indexById(full, seq);
        created.push(full);
      }
      this.seqDb.putSync('seq', seq);
    });

    return created;
  }

  /**
   * Record both the entry id and (when present) the caller-visible message id
   * in the reverse index, so an ACK by either identifier stays O(1).
   */
  private _indexById(entry: OutboxEntry, seq: number): void {
    this.msgIdToSeqDb.putSync(entry.id, seq);
    const msgId = entry.msgId;
    if (typeof msgId === 'string' && msgId.length > 0) {
      this.msgIdToSeqDb.putSync(msgId, seq);
    }
  }

  /**
   * Add a batch of outbox entries in a single LMDB write transaction.
   *
   * D3 optimization: reduces LMDB transaction overhead by batching N entries
   * into one write transaction. Maintains same crash-safe guarantees as add().
   *
   * @param entries — Array of partial entries to persist
   * @returns Array of created OutboxEntry with assigned IDs
   */
  addBatch(entries: OutboxEntryInput[]): OutboxEntry[] {
    if (entries.length === 0) return [];
    return this._insert(entries);
  }

  /**
   * Atomically fetch pending entries and flush them.
   * Combines fetchOldestPending + markDelivered into a single operation
   * for throughput optimization.
   *
   * @param count — Max entries to fetch and flush
   * @returns Array of flushed entries
   */
  fetchAndFlush(count: number): OutboxEntry[] {
    const entries = this.fetchOldestPendingSync(count);
    const flushed: OutboxEntry[] = [];

    this.root.transactionSync(() => {
      for (const entry of entries) {
        // The delivered marker is read by housekeeping's expiry comparison, so
        // it must be stamped in the same clamped domain as that comparison.
        this.deliveryDb.putSync(`delivered:${entry.id}`, this.clock.now());
        entry.status = 'delivered';
        entry.lastAttemptAt = Date.now();
        this.mainDb.putSync(entry.id, entry);
        this.pendingDb.removeSync(pendingKey(seqOfEntryId(entry.id)));
        flushed.push(entry);
      }
    });

    return flushed;
  }

  /**
   * Synchronous version of fetchOldestPending.
   * Used internally by fetchAndFlush for atomic batching.
   */
  private fetchOldestPendingSync(count: number): OutboxEntry[] {
    const entries: OutboxEntry[] = [];
    const range = this.pendingDb.getRange({
      start: 'pending:',
      end: 'pending:\xff',
    });

    for (const item of range) {
      if (entries.length >= count) break;
      const seq = item.value as number;
      const entryKey = `entry:${seq}`;
      const entry = this.mainDb.get(entryKey) as OutboxEntry | undefined;
      if (entry && entry.status === 'pending') {
        entries.push(entry);
      }
    }

    return entries;
  }

  /**
   * Fetch the oldest pending entries.
   *
   * The pending index is keyed by a zero-padded sequence, so iteration order is
   * sequence order — this used to say "sorts by entry ID … to maintain FIFO"
   * while doing neither: the keys were `pending:entry:<seq>`, keys iterate
   * lexicographically, and the result was 1, 10, 11, 19, 2, 20 for any backlog
   * of ten or more. A pipeline shipping a burst therefore handed the peer its
   * changes out of order, which the acceptance run measured as `0/0000000A`
   * arriving before `0/00000002`.
   *
   * Accepts an optional `limit` to cap the number of entries scanned from the
   * pending index, preventing unbounded memory usage for large queues.
   */
  async fetchOldestPending(count: number, limit?: number): Promise<OutboxEntry[]> {
    const entries: OutboxEntry[] = [];
    const range = this.pendingDb.getRange({
      start: 'pending:',
      end: 'pending:\xff',
    });
    let scanned = 0;

    for (const item of range) {
      if (entries.length >= count) break;
      if (limit !== undefined && scanned >= limit) break;
      scanned++;
      const seq = item.value as number;
      const entryKey = `entry:${seq}`;
      const entry = this.mainDb.get(entryKey) as OutboxEntry | undefined;
      if (entry && entry.status === 'pending') {
        entries.push(entry);
      }
    }

    return entries;
  }

  /**
   * Mark an outbox entry as delivered (O(1) via deliveryDb index).
   * Also updates the main entry for backward compatibility.
   */
  async markDelivered(entryId: string): Promise<void> {
    this.root.transactionSync(() => {
      // Expired in housekeeping against a clamped `now`, so stamp it clamped.
      this.deliveryDb.putSync(`delivered:${entryId}`, this.clock.now());

      const seq = this.msgIdToSeqDb.get(entryId) as number | undefined;
      if (seq !== undefined) {
        const entryKey = `entry:${seq}`;
        const existing = this.mainDb.get(entryKey) as OutboxEntry | undefined;
        if (existing) {
          existing.status = 'delivered';
          existing.lastAttemptAt = Date.now();
          this.mainDb.putSync(entryKey, existing);
          this.pendingDb.removeSync(pendingKey(seq));
          return;
        }
      }

      // Fallback: O(n) scan for entries written before the reverse index existed
      for (const item of this.mainDb.getRange({
        start: 'entry:',
        end: 'entry:\xff',
      })) {
        const entry = item.value as OutboxEntry;
        if (entry?.id === entryId) {
          entry.status = 'delivered';
          entry.lastAttemptAt = Date.now();
          this.mainDb.putSync(item.key as string, entry);
          this.pendingDb.removeSync(pendingKey(seqOfEntryId(item.key as string)));
          return;
        }
      }
    });
  }

  /**
   * Check if an entry has been delivered (O(1) via deliveryDb index).
   */
  isDelivered(entryId: string): boolean {
    return this._readSync(this.deliveryDb, `delivered:${entryId}`) !== undefined;
  }

  /**
   * Get the count of currently pending entries.
   */
  async getPendingCount(): Promise<number> {
    let count = 0;
    for (const _ of this.pendingDb.getRange({
      start: 'pending:',
      end: 'pending:\xff',
    })) {
      count++;
    }
    return count;
  }

  /**
   * Per-target backlog: how many entries a target still owns, and when the
   * oldest of them was created.
   *
   * `oldestCreatedAt` is what replication lag means. `lastSuccessAt` is not:
   * `now - lastSuccessAt` grows on a channel that has nothing to send, so a
   * target that delivered one write and then sat idle for five minutes
   * reported itself critical. Lag is a property of the queue, and the queue is
   * here — one ordered pass over the pending index answers it for every target
   * at once, which is also cheaper than the `fetchOldestPending(100_000)` scan
   * `getStatus()` used to do to answer the count alone.
   */
  getPendingStats(): Record<string, { count: number; oldestCreatedAt: number | null }> {
    const stats: Record<string, { count: number; oldestCreatedAt: number | null }> = {};

    for (const item of this.pendingDb.getRange({
      start: 'pending:',
      end: 'pending:\xff',
    })) {
      const seq = item.value as number;
      const entry = this.mainDb.get(`entry:${seq}`) as OutboxEntry | undefined;
      if (!entry || entry.status !== 'pending') continue;

      for (const peerId of entry.targetPeerIds) {
        const slot = (stats[peerId] ??= { count: 0, oldestCreatedAt: null });
        slot.count++;
        if (slot.oldestCreatedAt === null || entry.createdAt < slot.oldestCreatedAt) {
          slot.oldestCreatedAt = entry.createdAt;
        }
      }
    }

    return stats;
  }

  /**
   * Get outbox store statistics.
   */
  async getStats(): Promise<OutboxStats> {
    const pendingCount = await this.getPendingCount();
    let deliveredCount = 0;
    for (const _ of this.deliveryDb.getRange({
      start: 'delivered:',
      end: 'delivered:\xff',
    })) {
      deliveredCount++;
    }
    const totalEntries = pendingCount + deliveredCount;

    // Find oldest pending timestamp
    let oldestPendingTimestamp: number | null = null;
    for (const item of this.pendingDb.getRange({
      start: 'pending:',
      end: 'pending:\xff',
      limit: 1,
    })) {
      const seq = item.value as number;
      const entry = this.mainDb.get(`entry:${seq}`) as OutboxEntry | undefined;
      if (entry) {
        oldestPendingTimestamp = entry.createdAt;
      }
    }

    return {
      totalEntries,
      pendingCount,
      deliveredCount,
      oldestPendingTimestamp,
    };
  }

  // ──────────────────────────────────────────
  //  Retry & Dead Letter (AC 40.4, 40.5)
  // ──────────────────────────────────────────

  /**
   * Mark an entry delivery attempt as failed.
   * Increments retry count. If the retry budget is spent, moves to dead letter queue.
   * Returns true if the entry was moved to dead letter, false otherwise.
   *
   * The budget is **time**, not attempts. `maxRetries` used to be the only unit,
   * with a default of 3, and the pipeline retries the head of the queue once per
   * pump cycle — so the default budget was three cycles, sixty milliseconds at the
   * default 20 ms interval. A peer that was restarting came back to a dead-letter
   * queue. The window is measured from the first failure, and `nextAttemptAt`
   * makes the retries exponential rather than one per tick, because a hot loop is
   * not a retry policy either: fifty connection attempts a second at a peer that
   * is down is load, not persistence.
   */
  markFailed(entryId: string, error?: string): boolean {
    const seq = this.msgIdToSeqDb.get(entryId) as number | undefined;
    if (seq === undefined) {
      // Fallback scan
      for (const item of this.mainDb.getRange({
        start: 'entry:',
        end: 'entry:\xff',
      })) {
        const entry = item.value as OutboxEntry;
        if (entry?.id === entryId) {
          return this._markFailed(entry, item.key as string, error);
        }
      }
      return false;
    }

    const entryKey = `entry:${seq}`;
    const entry = this.mainDb.get(entryKey) as OutboxEntry | undefined;
    if (!entry) return false;

    return this._markFailed(entry, entryKey, error);
  }

  private _markFailed(entry: OutboxEntry, entryKey: string, error?: string): boolean {
    // Both ends of the budget come from the same clamped domain. A backwards
    // step in the host clock would otherwise make `spentMs` negative and keep
    // this entry (and the whole FIFO behind it) pending forever.
    const now = this.clock.now();
    entry.attemptCount = (entry.attemptCount ?? 0) + 1;
    entry.lastAttemptAt = now;
    entry.lastError = error ?? null;
    entry.firstFailedAt = entry.firstFailedAt ?? now;

    // Two units of budget, and only one of them is a count.
    const spentMs = now - entry.firstFailedAt;
    const outOfTime = spentMs >= this.retention.retryWindowMs;
    const outOfAttempts = this.maxRetries !== null && entry.attemptCount >= this.maxRetries;

    if (outOfTime || outOfAttempts) {
      // Move to dead letter queue
      this.deadLetterDb.putSync(`dlq:${entry.id}`, {
        ...entry,
        status: 'failed' as OutboxStatus,
        deadAt: now,
      });
      // Remove from main + pending + reverse index
      this.mainDb.removeSync(entryKey);
      this.pendingDb.removeSync(pendingKey(seqOfEntryId(entryKey)));
      this.msgIdToSeqDb.removeSync(entry.id);
      const msgId = entry.msgId;
      if (typeof msgId === 'string' && msgId.length > 0) {
        this.msgIdToSeqDb.removeSync(msgId);
      }
      return true; // moved to dead letter
    }

    // Still pending: it keeps its place at the head of the queue, and the queue
    // waits for it. The backoff is what stops the wait from being a busy loop.
    entry.nextAttemptAt = now + this.backoffFor(entry.attemptCount);
    this.mainDb.putSync(entryKey, entry);
    return false; // still pending
  }

  /**
   * How long to wait before the next attempt, given how many have failed.
   *
   * Doubling from `retryBackoffMs`, capped at `retryBackoffMaxMs`. The exponent is
   * clamped at 20 because `2 ** 1000` is `Infinity` and the cap would then be the
   * only thing standing between the arithmetic and a `NaN` — and the clamp is
   * cheaper to reason about than the overflow, however large the attempt count.
   */
  private backoffFor(attemptCount: number): number {
    if (this.retryBackoffMs <= 0) return 0;
    const doublings = Math.min(attemptCount - 1, 20);
    return Math.min(this.retention.retryBackoffMaxMs, this.retryBackoffMs * 2 ** doublings);
  }

  /**
   * Retry a dead letter entry by re-inserting it into the main queue.
   */
  retryDeadLetter(entryId: string): boolean {
    const deadKey = `dlq:${entryId}`;
    const deadEntry = this.deadLetterDb.get(deadKey) as DeadLetterEntry | undefined;
    if (!deadEntry) return false;

    this.root.transactionSync(() => {
      // Re-insert with fresh seq and reset counters
      const seq = this._readSeq() + 1;
      const newKey = `entry:${seq}`;
      const revived: OutboxEntry = {
        ...deadEntry,
        id: newKey,
        status: 'pending',
        attemptCount: 0,
        lastAttemptAt: null,
        lastError: null,
        // A revived entry gets a fresh budget. Carrying `firstFailedAt` over would
        // dead-letter it again on its very first new failure, which would make the
        // one recovery path an operator has refuse to work.
        firstFailedAt: null,
        nextAttemptAt: null,
        createdAt: Date.now(),
      };

      this.mainDb.putSync(newKey, revived);
      this.pendingDb.putSync(pendingKey(seq), seq);
      this._indexById(revived, seq);
      this.seqDb.putSync('seq', seq);

      // Remove from dead letter
      this.deadLetterDb.removeSync(deadKey);
    });
    return true;
  }

  /**
   * Revive every dead letter, or every dead letter for one target.
   *
   * Returns the number revived — the count is the whole point. `retryFailed()`
   * on the replication engine used to answer `0` unconditionally while
   * scheduling a tick, so an operator who asked "did anything come back?" got
   * the same answer from an empty queue and from a thousand recovered entries.
   *
   * Each revive goes through `retryDeadLetter()`, which gives the entry a fresh
   * retry budget and a queue slot at the tail. Re-applying an old value is safe
   * because the receiver resolves every inbound key by HLC, so a revived entry
   * cannot overwrite a newer value that overtook it.
   */
  retryDeadLetters(targetPeerId?: string): number {
    const dead = this.getDeadLetterEntries().filter(
      (entry) => targetPeerId === undefined || entry.targetPeerIds.includes(targetPeerId),
    );

    let revived = 0;
    for (const entry of dead) {
      if (this.retryDeadLetter(entry.id)) revived++;
    }
    return revived;
  }

  /**
   * Get all dead letter entries.
   */
  getDeadLetterEntries(): DeadLetterEntry[] {
    const entries: DeadLetterEntry[] = [];
    for (const item of this.deadLetterDb.getRange({
      start: 'dlq:',
      end: 'dlq:\xff',
    })) {
      entries.push(item.value as DeadLetterEntry);
    }
    // LMDB iterates keys lexicographically, so entry:10 sorted before entry:2.
    // The contract is "newest last": order by dead-letter time, with the entry
    // sequence as a stable tiebreaker when two entries share a clock reading.
    entries.sort((a, b) => {
      const byTime = (a.deadAt ?? 0) - (b.deadAt ?? 0);
      return byTime !== 0 ? byTime : seqOfEntryId(a.id) - seqOfEntryId(b.id);
    });
    return entries;
  }

  /**
   * Get dead letter stats.
   */
  getDeadLetterStats(): { count: number } {
    const entries = this.getDeadLetterEntries();
    return { count: entries.length };
  }

  // ──────────────────────────────────────────
  //  Backpressure (AC 41.4)
  // ──────────────────────────────────────────

  /**
   * Check if LMDB map utilization exceeds 80%.
   */
  isCapacityExceeded(): boolean {
    try {
      const stats: object = this.root.getStats();
      const pageSize = readStatNumber(stats, 'pageSize') ?? 4096;
      const lastPageNumber = readStatNumber(stats, 'lastPageNumber');
      const usedBytes = lastPageNumber ? lastPageNumber * pageSize : 0;
      const mapSize = readStatNumber(stats, 'mapSize') ?? this.mapSize;
      return usedBytes / mapSize > 0.8;
    } catch {
      return false;
    }
  }

  // ──────────────────────────────────────────
  //  Housekeeping
  // ──────────────────────────────────────────

  /**
   * Remove entries older than ttlMs from the deliveryDb and dead letter queue.
   *
   * Returns what it deleted. The deletion is the last moment an entry can be
   * lost from the outbox, so it is the one place that must be reportable rather
   * than silent: a pruning that removes a thousand dead letters looks exactly
   * like a pruning that removed none, and only one of those is news.
   */
  housekeeping(): { delivered: number; deadLettered: number } {
    // Both expiry comparisons read stamps that this store wrote from the
    // clamped clock (`deliveryDb` above, `deadAt` in `_markFailed`). Reading
    // `now` from the raw wall clock after a backward step would move the
    // cutoffs into the past and never expire either index again.
    const now = this.clock.now();
    const cutoff = now - this.ttlMs;
    const removed = { delivered: 0, deadLettered: 0 };

    this.root.transactionSync(() => {
      // Clean up delivered entries
      for (const item of this.deliveryDb.getRange({
        start: 'delivered:',
        end: 'delivered:\xff',
      })) {
        const ts = item.value as number;
        if (ts < cutoff) {
          const entryId = (item.key as string).slice('delivered:'.length);
          this.deliveryDb.removeSync(item.key as string);
          // Clean up reverse index
          this.msgIdToSeqDb.removeSync(entryId);
          removed.delivered++;
        }
      }

      // Clean up dead letter entries
      const dlCutoff = now - this.retention.deadLetterTtlMs;
      for (const item of this.deadLetterDb.getRange({
        start: 'dlq:',
        end: 'dlq:\xff',
      })) {
        const entry = item.value as DeadLetterEntry;
        if (entry.deadAt && entry.deadAt < dlCutoff) {
          this.deadLetterDb.removeSync(item.key as string);
          removed.deadLettered++;
        }
      }
    });

    return removed;
  }

  /**
   * The windows this store runs with.
   *
   * Returned as a copy: the derivation is pure, so a caller that wants to build
   * a peer's dedup ring from the sender's budget asks here instead of repeating
   * the arithmetic — and a caller cannot change what the store already uses.
   */
  getRetention(): RetentionWindows {
    return { ...this.retention };
  }

  /**
   * Close the LMDB environment (all sub-databases included).
   */
  close(): void {
    this.root.close();
  }

  // ──────────────────────────────────────────
  //  Internal helpers
  // ──────────────────────────────────────────

  /** Current sequence number (call inside a write transaction). */
  private _readSeq(): number {
    return this._readSync(this.seqDb, 'seq') ?? 0;
  }

  /**
   * Read a key without awaiting.
   *
   * `lmdb` exposes `getSync` at runtime but does not declare it on `Database`,
   * so the call is read through reflection. The pinned 3.x driver always
   * provides the method; a driver without it fails loudly here rather than
   * silently falling back to an asynchronous read this path cannot await.
   */
  private _readSync<T>(db: Database<T, string>, key: string): T | undefined {
    const sync = Reflect.get(db, 'getSync');
    return Reflect.apply(sync, db, [key]) as T | undefined;
  }
}
