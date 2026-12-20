import { LogEntry, Command } from './LogEntry';
import { LogStorage } from '../storage/interfaces/LogStorage';
import { RaftEventBus } from '../events/RaftEvents';
import { NodeId } from '../core/Config';
import { ClusterConfig } from '../config/ClusterConfig';
/**
 * Log management contract for append, query, truncation, and compaction operations.
 */
export interface LogManagerInterface {
    initialize(): Promise<void>;
    appendEntry(entry: LogEntry): Promise<number>;
    appendEntries(entries: LogEntry[]): Promise<number>;
    getEntry(index: number): Promise<LogEntry | null>;
    getEntries(fromIndex: number, toIndex: number): Promise<LogEntry[]>;
    getFirstIndex(): number;
    getTermAtIndex(index: number): Promise<number | null>;
    hasMatchingEntry(index: number, term: number): Promise<boolean>;
    getLastEntry(): Promise<LogEntry | null>;
    getLastIndex(): number;
    getLastTerm(): number;
    deleteEntriesFrom(index: number): Promise<void>;
    clear(): Promise<void>;
    discardEntriesUpTo(index: number, term: number): Promise<void>;
}
/**
 * Storage-backed Raft log manager with in-memory metadata cache.
 *
 * @remarks
 * Enforces index/term consistency and coordinates append/truncate/compact behaviors
 * used by leader replication and follower conflict resolution.
 */
export declare class LogManager implements LogManagerInterface {
    private readonly logStorage;
    private readonly eventBus;
    private readonly nodeId;
    private lastIndex;
    private lastTerm;
    private snapshotIndex;
    private snapshotTerm;
    private initialized;
    constructor(logStorage: LogStorage, eventBus?: RaftEventBus, nodeId?: NodeId | null);
    /**
     * Initializes in-memory metadata from persistent log storage.
     */
    initialize(): Promise<void>;
    /**
     * Appends a single validated entry at the next expected index.
     *
     * @param entry Entry to append.
     * @returns Appended entry index.
     * @throws LogInconsistencyError When entry index is not contiguous.
     */
    appendEntry(entry: LogEntry): Promise<number>;
    /**
     * Appends a contiguous sequence of validated entries.
     *
     * @param entries Entries to append.
     * @returns Updated last log index.
     * @throws LogInconsistencyError When sequence indices are not contiguous.
     */
    appendEntries(entries: LogEntry[]): Promise<number>;
    /**
     * Reads a single entry by index.
     *
     * @param index Log index to read.
     * @returns Entry if present in retained log range, otherwise null.
     */
    getEntry(index: number): Promise<LogEntry | null>;
    /**
     * Reads entries in an inclusive index range.
     *
     * @param fromIndex Inclusive start index.
     * @param toIndex Inclusive end index.
     * @returns Entries in the requested range.
     * @throws LogInconsistencyError When range is invalid for retained log bounds.
     */
    getEntries(fromIndex: number, toIndex: number): Promise<LogEntry[]>;
    /**
     * Returns first retained log index after snapshot compaction.
     *
     * @returns First retained index.
     * @throws LogInconsistencyError When both log and snapshot are empty.
     */
    getFirstIndex(): number;
    /**
     * Returns term at given index, including snapshot boundary index.
     *
     * @param index Index to inspect.
     * @returns Term if known, otherwise null.
     */
    getTermAtIndex(index: number): Promise<number | null>;
    /**
     * Checks whether local log has an entry with matching index and term.
     *
     * @param index Candidate index.
     * @param term Candidate term.
     * @returns True when index/term pair matches local state.
     */
    hasMatchingEntry(index: number, term: number): Promise<boolean>;
    /**
     * Returns the last retained log entry.
     *
     * @returns Last entry when present outside snapshot boundary, otherwise null.
     */
    getLastEntry(): Promise<LogEntry | null>;
    /** Returns current last retained log index. */
    getLastIndex(): number;
    /** Returns term associated with current last retained log index. */
    getLastTerm(): number;
    /**
     * Truncates entries starting at the provided index.
     *
     * @param index First index to remove.
     * @throws LogInconsistencyError When index is outside valid retained range.
     */
    deleteEntriesFrom(index: number): Promise<void>;
    /**
     * Clears all retained entries after the snapshot boundary.
     */
    clear(): Promise<void>;
    /**
     * Reads all retained entries from a starting index to current last index.
     *
     * @param index Inclusive starting index.
     * @returns Entries from index to lastIndex, or empty array when index is ahead.
     */
    getEntriesFromIndex(index: number): Promise<LogEntry[]>;
    /**
     * Applies leader entries from a previous index, resolving conflicts by truncation.
     *
     * @param prevLogIndex Previous index preceding incoming entries.
     * @param entries Incoming entries from leader.
     * @returns Updated last index after reconciliation.
     */
    appendEntriesFrom(prevLogIndex: number, entries: LogEntry[]): Promise<number>;
    /**
     * Validates whether local log matches leader previous log reference.
     *
     * @param prevLogIndex Previous log index from leader request.
     * @param prevLogTerm Previous log term from leader request.
     * @returns True when previous log reference is consistent.
     */
    matchesPrevLog(prevLogIndex: number, prevLogTerm: number): Promise<boolean>;
    /**
     * Computes conflict hint for AppendEntries rejection optimization.
     *
     * @param prevLogIndex Candidate previous index from leader.
     * @returns Conflict index/term pair for leader backtracking.
     */
    getConflictInfo(prevLogIndex: number): Promise<{
        conflictIndex: number;
        conflictTerm: number;
    }>;
    /**
     * Appends a command entry at the next log index.
     *
     * @param command Command payload.
     * @param term Term for the new entry.
     * @returns Appended index.
     */
    appendCommand(command: Command, term: number): Promise<number>;
    /**
     * Compacts retained log entries up to and including the provided index.
     *
     * @param index Last index to compact into snapshot boundary.
     * @param term Term at compacted index.
     * @throws LogInconsistencyError When index exceeds current last index.
     */
    discardEntriesUpTo(index: number, term: number): Promise<void>;
    /**
     * Resets log state to snapshot boundary after receiving a newer snapshot.
     *
     * @param snapshotIndex Snapshot last included index.
     * @param snapshotTerm Snapshot last included term.
     */
    resetToSnapshot(snapshotIndex: number, snapshotTerm: number): Promise<void>;
    /** Returns current snapshot boundary index tracked by the log manager. */
    getSnapshotIndex(): number;
    /**
     * Appends a configuration-change entry at the next log index.
     *
     * @param config Cluster configuration payload.
     * @param term Term for the new entry.
     * @returns Appended index.
     */
    appendConfigEntry(config: ClusterConfig, term: number): Promise<number>;
    /**
     * Returns the most recent configuration entry from retained log.
     *
     * @returns Last configuration entry, or null when none exists.
     */
    getLastConfigEntry(): Promise<ClusterConfig | null>;
    /**
     * Appends a no-op entry for leader term establishment.
     *
     * @param term Term for the no-op entry.
     * @returns Appended index.
     */
    appendNoOpEntry(term: number): Promise<number>;
    /**
     * Wraps storage operations and normalizes unexpected errors as StorageError.
     *
     * @param fn Operation to execute.
     * @param context Human-readable operation context.
     * @returns Result of the operation.
     */
    private safeStorage;
    /** Ensures initialize has run before log operations are used. */
    private ensureInitialized;
}
//# sourceMappingURL=LogManager.d.ts.map