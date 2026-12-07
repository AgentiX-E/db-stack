/**
 * `IWalStorage` over the log this node already has.
 *
 * `WalStreamer` is the bridge between a Raft log and external consumers — CDC
 * relays, audit projections, a downstream warehouse. Its contract says `IWalStorage`,
 * and until now the only implementations were the ones in its own tests: a host
 * that wanted to stream its log had to write a WAL reader itself, against an
 * interface with eleven methods, seven of which it must never call.
 *
 * This is that reader. It exposes the entries raft is persisting as a read-only
 * view, and refuses the writes by name rather than pretending: a component that was
 * handed the log to *read* and silently appended to it would be a second writer on a
 * log whose every index is decided by consensus.
 *
 * The source is three functions, not a transport and not a storage engine. Anything
 * that can answer "entries from here", "where are the bounds" and "what snapshot do
 * you have" can back this — a `RaftAdapter`, a group manager, a test double — which
 * is what keeps the middleware independent of which engine produced the log.
 *
 * @module stream/RaftLogWalStorage
 */

import type { ApplyEntry } from '../interfaces/IShardReplica';
import type { LogEntry, OperationResult, SnapshotMeta } from '../interfaces/types';
import type { IWalStorage } from '../interfaces/wal/IWalStorage';

/**
 * One entry as the source hands it over.
 *
 * `timestamp` is optional because a Raft log need not record one: consensus orders
 * entries, and wall-clock time is not part of that order. A source that does keep
 * one should pass it; one that does not leaves the field out, and the view reports
 * `0`, which reads as "not recorded" rather than as an event in 1970.
 */
export interface RaftLogSourceEntry extends ApplyEntry {
  readonly timestamp?: number;
}

/** Where the entries come from. Three reads, no writes, no lifecycle. */
export interface RaftLogSource {
  /**
   * Entries from `fromIndex`, ascending, at most `limit`.
   *
   * Past the head the answer is an empty array: "nothing there yet" is a fact a
   * stream has to be able to act on, and an exception would make every poll a
   * try/catch around a normal condition.
   */
  readEntries(fromIndex: number, limit: number): Promise<readonly RaftLogSourceEntry[]>;
  /** The retained range, or `null` when the log holds nothing. */
  readBounds(): Promise<{ readonly firstIndex: number; readonly lastIndex: number } | null>;
  /** The snapshot this node is holding, or `null` when it has none. */
  readSnapshotMeta(): Promise<{ readonly lastIncludedIndex: number; readonly lastIncludedTerm: number } | null>;
}

/** The one refusal this view produces, worded once. */
const READ_ONLY = 'this view of the Raft log is read-only: consensus decides every index';

/**
 * A read-only {@link IWalStorage} over a live Raft log.
 *
 * `length()` counts what is retained, not the last index: a log that has been
 * compacted to 40 001 has a length of one, and a stream that asked for its length to
 * size a batch would otherwise be told 40 001 and read an empty range.
 *
 * `close()` releases nothing. The log belongs to the node, not to this view, and a
 * CDC relay stopping must not take the node's log with it.
 */
export class RaftLogWalStorage implements IWalStorage {
  constructor(
    private readonly source: RaftLogSource,
    /** Stamped into snapshot metadata; the source does not carry a group name. */
    private readonly groupId: string = 'default',
  ) {}

  async append(): Promise<OperationResult<number>> {
    return { success: false, error: READ_ONLY };
  }

  async appendBatch(): Promise<OperationResult<number[]>> {
    return { success: false, error: READ_ONLY };
  }

  async truncate(): Promise<OperationResult> {
    return { success: false, error: READ_ONLY };
  }

  async deleteFrom(): Promise<OperationResult> {
    return { success: false, error: READ_ONLY };
  }

  async storeSnapshot(): Promise<OperationResult> {
    // A snapshot is a position consensus agreed to truncate at; a reader that took
    // one would be telling the node its own log can be cut.
    return { success: false, error: READ_ONLY };
  }

  async read(index: number): Promise<OperationResult<LogEntry | null>> {
    if (!Number.isSafeInteger(index) || index < 1) {
      return { success: false, error: `index ${String(index)} is not a log position` };
    }
    const entries = await this.source.readEntries(index, 1);
    const entry = entries[0];
    return { success: true, data: entry === undefined ? null : toLogEntry(entry) };
  }

  async readRange(startIndex: number, endIndex: number): Promise<OperationResult<LogEntry[]>> {
    if (!Number.isSafeInteger(startIndex) || !Number.isSafeInteger(endIndex) || startIndex < 1) {
      return { success: false, error: `[${String(startIndex)}, ${String(endIndex)}) is not a log range` };
    }
    if (endIndex <= startIndex) return { success: true, data: [] };
    const entries = await this.source.readEntries(startIndex, endIndex - startIndex);
    return { success: true, data: entries.map(toLogEntry) };
  }

  async lastEntry(): Promise<OperationResult<LogEntry | null>> {
    const bounds = await this.source.readBounds();
    if (bounds === null) return { success: true, data: null };
    const entries = await this.source.readEntries(bounds.lastIndex, 1);
    const entry = entries[0];
    return { success: true, data: entry === undefined ? null : toLogEntry(entry) };
  }

  async length(): Promise<OperationResult<number>> {
    const bounds = await this.source.readBounds();
    // A compacted log's first index is not 1, so the count is the width of the
    // retained range and not the position of its end.
    return { success: true, data: bounds === null ? 0 : bounds.lastIndex - bounds.firstIndex + 1 };
  }

  async latestSnapshot(): Promise<OperationResult<SnapshotMeta | null>> {
    const meta = await this.source.readSnapshotMeta();
    return {
      success: true,
      data: meta === null ? null : { ...meta, groupId: this.groupId },
    };
  }

  async close(): Promise<void> {
    // The log outlives this view. Closing it here would mean a stopped relay could
    // end the node's log, which is the one thing a reader must never be able to do.
  }
}

/**
 * The three reads a `RaftAdapter` already answers, as a source.
 *
 * Structural on purpose: naming the adapter's class here would put the WAL view
 * behind the consensus layer, and every engine that has its own log reader would
 * have to construct a `RaftAdapter` to stream. A group, a manager or a test double
 * satisfies this by shape.
 */
export interface RaftLogAdapterView {
  getLogBounds(): Promise<{
    readonly firstIndex: number;
    readonly lastIndex: number;
    readonly lastTerm: number;
  } | null>;
  getLogEntries(fromIndex: number, limit?: number): Promise<readonly ApplyEntry[]>;
  refreshSnapshotMeta(): Promise<{
    readonly lastIncludedIndex: number;
    readonly lastIncludedTerm: number;
    readonly observedAt: number;
  } | null>;
}

/** {@link RaftLogSource} over a live adapter, with the snapshot re-read per call. */
export function adapterLogSource(adapter: RaftLogAdapterView): RaftLogSource {
  return {
    readEntries: (fromIndex, limit) => adapter.getLogEntries(fromIndex, limit),
    readBounds: async () => {
      const bounds = await adapter.getLogBounds();
      return bounds === null ? null : { firstIndex: bounds.firstIndex, lastIndex: bounds.lastIndex };
    },
    // Refreshed rather than cached: the snapshot boundary is the answer to "has this
    // entry been compacted away", and a stale boundary would make a stream replay
    // entries the node no longer holds — or skip a range it still does.
    readSnapshotMeta: async () => {
      const meta = await adapter.refreshSnapshotMeta();
      return meta === null
        ? null
        : { lastIncludedIndex: meta.lastIncludedIndex, lastIncludedTerm: meta.lastIncludedTerm };
    },
  };
}

/** One entry, in the shape `IWalStorage` promises. */
function toLogEntry(entry: RaftLogSourceEntry): LogEntry {
  return {
    index: entry.index,
    term: entry.term,
    command: entry.command,
    // `data` is `Buffer | string`; the WAL contract carries it as `unknown`, so the
    // bytes survive unchanged rather than being decoded into a shape this layer
    // cannot know the consumer wants.
    data: entry.data,
    // Reading is not an event: a timestamp taken here would differ on every poll of
    // the same entry, and a consumer that de-duplicated on it would see a new one.
    timestamp: entry.timestamp ?? 0,
  };
}
