"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LogManager = void 0;
const LogEntry_1 = require("./LogEntry");
const Error_1 = require("../util/Error");
const EventBus_1 = require("../events/EventBus");
/**
 * Storage-backed Raft log manager with in-memory metadata cache.
 *
 * @remarks
 * Enforces index/term consistency and coordinates append/truncate/compact behaviors
 * used by leader replication and follower conflict resolution.
 */
class LogManager {
    constructor(logStorage, eventBus = new EventBus_1.NoOpEventBus(), nodeId = null) {
        this.logStorage = logStorage;
        this.eventBus = eventBus;
        this.nodeId = nodeId;
        this.lastIndex = 0;
        this.lastTerm = 0;
        this.snapshotIndex = 0;
        this.snapshotTerm = 0;
        this.initialized = false;
    }
    /**
     * Initializes in-memory metadata from persistent log storage.
     */
    async initialize() {
        if (this.initialized) {
            return;
        }
        await this.safeStorage(async () => {
            const meta = await this.logStorage.readMeta();
            this.lastIndex = meta.lastIndex;
            this.lastTerm = meta.lastTerm;
            this.snapshotIndex = meta.snapshotIndex;
            this.snapshotTerm = meta.snapshotTerm;
            this.initialized = true;
        }, 'initialize');
    }
    /**
     * Appends a single validated entry at the next expected index.
     *
     * @param entry Entry to append.
     * @returns Appended entry index.
     * @throws LogInconsistencyError When entry index is not contiguous.
     */
    async appendEntry(entry) {
        this.ensureInitialized();
        (0, LogEntry_1.validateLogEntry)(entry);
        if (entry.index !== this.lastIndex + 1) {
            throw new Error_1.LogInconsistencyError(`Entry index ${entry.index} does not match expected index ${this.lastIndex + 1}`);
        }
        await this.safeStorage(async () => {
            await this.logStorage.append([entry]);
            this.lastIndex = entry.index;
            this.lastTerm = entry.term;
        }, `appendEntry (${entry.index})`);
        if (this.nodeId) {
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: 'LogAppended',
                entries: [entry],
                term: entry.term,
            });
        }
        return entry.index;
    }
    /**
     * Appends a contiguous sequence of validated entries.
     *
     * @param entries Entries to append.
     * @returns Updated last log index.
     * @throws LogInconsistencyError When sequence indices are not contiguous.
     */
    async appendEntries(entries) {
        this.ensureInitialized();
        if (entries.length === 0) {
            return this.lastIndex;
        }
        for (let i = 0; i < entries.length; i++) {
            const expectedIndex = this.lastIndex + 1 + i;
            if (entries[i].index !== expectedIndex) {
                throw new Error_1.LogInconsistencyError(`Entry index ${entries[i].index} does not match expected index ${expectedIndex}`);
            }
        }
        for (const entry of entries) {
            (0, LogEntry_1.validateLogEntry)(entry);
        }
        const lastEntry = entries[entries.length - 1];
        await this.safeStorage(async () => {
            await this.logStorage.append(entries);
            this.lastIndex = lastEntry.index;
            this.lastTerm = lastEntry.term;
        }, `appendEntries (${entries.length} entries)`);
        if (this.nodeId) {
            this.eventBus.emit({
                eventId: crypto.randomUUID(),
                timestamp: performance.now(),
                wallTime: Date.now(),
                nodeId: this.nodeId,
                type: 'LogAppended',
                entries: entries,
                term: lastEntry.term,
            });
        }
        return this.lastIndex;
    }
    /**
     * Reads a single entry by index.
     *
     * @param index Log index to read.
     * @returns Entry if present in retained log range, otherwise null.
     */
    async getEntry(index) {
        this.ensureInitialized();
        if (index <= this.snapshotIndex || index > this.lastIndex) {
            return null;
        }
        return await this.safeStorage(async () => {
            return await this.logStorage.getEntry(index);
        }, `getEntry (${index})`);
    }
    /**
     * Reads entries in an inclusive index range.
     *
     * @param fromIndex Inclusive start index.
     * @param toIndex Inclusive end index.
     * @returns Entries in the requested range.
     * @throws LogInconsistencyError When range is invalid for retained log bounds.
     */
    async getEntries(fromIndex, toIndex) {
        this.ensureInitialized();
        if (fromIndex <= this.snapshotIndex || toIndex > this.lastIndex || fromIndex > toIndex) {
            throw new Error_1.LogInconsistencyError(`Invalid index range: from ${fromIndex} to ${toIndex}`);
        }
        return await this.safeStorage(async () => {
            return await this.logStorage.getEntries(fromIndex, toIndex);
        }, `getEntries (${fromIndex} to ${toIndex})`);
    }
    /**
     * Returns first retained log index after snapshot compaction.
     *
     * @returns First retained index.
     * @throws LogInconsistencyError When both log and snapshot are empty.
     */
    getFirstIndex() {
        this.ensureInitialized();
        if (this.lastIndex === 0 && this.snapshotIndex === 0) {
            throw new Error_1.LogInconsistencyError('No log entries found');
        }
        return this.snapshotIndex + 1;
    }
    /**
     * Returns term at given index, including snapshot boundary index.
     *
     * @param index Index to inspect.
     * @returns Term if known, otherwise null.
     */
    async getTermAtIndex(index) {
        this.ensureInitialized();
        if (index === this.snapshotIndex) {
            return this.snapshotTerm;
        }
        const entry = await this.getEntry(index);
        return entry ? entry.term : null;
    }
    /**
     * Checks whether local log has an entry with matching index and term.
     *
     * @param index Candidate index.
     * @param term Candidate term.
     * @returns True when index/term pair matches local state.
     */
    async hasMatchingEntry(index, term) {
        this.ensureInitialized();
        if (index === 0) {
            return true;
        }
        if (index === this.snapshotIndex) {
            return this.snapshotTerm === term;
        }
        if (index < this.snapshotIndex) {
            return false;
        }
        const entry = await this.getEntry(index);
        return entry !== null && entry.term === term;
    }
    /**
     * Returns the last retained log entry.
     *
     * @returns Last entry when present outside snapshot boundary, otherwise null.
     */
    async getLastEntry() {
        this.ensureInitialized();
        if (this.lastIndex === 0) {
            return null;
        }
        if (this.lastIndex === this.snapshotIndex) {
            return null;
        }
        return await this.getEntry(this.lastIndex);
    }
    /** Returns current last retained log index. */
    getLastIndex() {
        this.ensureInitialized();
        return this.lastIndex;
    }
    /** Returns term associated with current last retained log index. */
    getLastTerm() {
        this.ensureInitialized();
        return this.lastTerm;
    }
    /**
     * Truncates entries starting at the provided index.
     *
     * @param index First index to remove.
     * @throws LogInconsistencyError When index is outside valid retained range.
     */
    async deleteEntriesFrom(index) {
        this.ensureInitialized();
        if (index <= this.snapshotIndex) {
            throw new Error_1.LogInconsistencyError(`Cannot delete from index ${index} as it is less than or equal to snapshot index ${this.snapshotIndex}`);
        }
        if (index > this.lastIndex) {
            throw new Error_1.LogInconsistencyError(`Cannot delete from index ${index} as it is beyond last index ${this.lastIndex}`);
        }
        await this.safeStorage(async () => {
            await this.logStorage.truncateFrom(index);
            const meta = await this.logStorage.readMeta();
            this.lastIndex = meta.lastIndex;
            this.lastTerm = meta.lastTerm;
        }, `deleteEntriesFrom (${index})`);
    }
    /**
     * Clears all retained entries after the snapshot boundary.
     */
    async clear() {
        this.ensureInitialized();
        if (this.lastIndex <= this.snapshotIndex) {
            return;
        }
        await this.deleteEntriesFrom(this.snapshotIndex + 1);
    }
    /**
     * Reads all retained entries from a starting index to current last index.
     *
     * @param index Inclusive starting index.
     * @returns Entries from index to lastIndex, or empty array when index is ahead.
     */
    async getEntriesFromIndex(index) {
        this.ensureInitialized();
        if (index <= this.snapshotIndex) {
            throw new Error_1.LogInconsistencyError(`Invalid fromIndex: ${index} is less than or equal to snapshot index ${this.snapshotIndex}`);
        }
        if (index > this.lastIndex) {
            return [];
        }
        return await this.getEntries(index, this.lastIndex);
    }
    /**
     * Applies leader entries from a previous index, resolving conflicts by truncation.
     *
     * @param prevLogIndex Previous index preceding incoming entries.
     * @param entries Incoming entries from leader.
     * @returns Updated last index after reconciliation.
     */
    async appendEntriesFrom(prevLogIndex, entries) {
        this.ensureInitialized();
        if (entries.length === 0) {
            return this.lastIndex;
        }
        let truncateFromIndex = null;
        for (const newEntry of entries) {
            const existing = await this.getEntry(newEntry.index);
            if (existing === null) {
                break;
            }
            if (existing.term !== newEntry.term) {
                truncateFromIndex = newEntry.index;
                break;
            }
        }
        if (truncateFromIndex !== null) {
            if (this.nodeId) {
                this.eventBus.emit({
                    eventId: crypto.randomUUID(),
                    timestamp: performance.now(),
                    wallTime: Date.now(),
                    nodeId: this.nodeId,
                    type: 'LogConflictResolved',
                    newEntries: entries,
                    truncatedFromIndex: truncateFromIndex,
                    term: entries[0].term,
                });
            }
            await this.deleteEntriesFrom(truncateFromIndex);
        }
        const toAppend = entries.filter(e => e.index > this.lastIndex);
        if (toAppend.length === 0) {
            return this.lastIndex;
        }
        return await this.appendEntries(toAppend);
    }
    /**
     * Validates whether local log matches leader previous log reference.
     *
     * @param prevLogIndex Previous log index from leader request.
     * @param prevLogTerm Previous log term from leader request.
     * @returns True when previous log reference is consistent.
     */
    async matchesPrevLog(prevLogIndex, prevLogTerm) {
        this.ensureInitialized();
        if (prevLogIndex === 0) {
            return prevLogTerm === 0;
        }
        if (prevLogIndex === this.snapshotIndex) {
            return this.snapshotTerm === prevLogTerm;
        }
        const entry = await this.getEntry(prevLogIndex);
        if (!entry) {
            return false;
        }
        return entry.term === prevLogTerm;
    }
    /**
     * Computes conflict hint for AppendEntries rejection optimization.
     *
     * @param prevLogIndex Candidate previous index from leader.
     * @returns Conflict index/term pair for leader backtracking.
     */
    async getConflictInfo(prevLogIndex) {
        this.ensureInitialized();
        if (prevLogIndex > this.lastIndex) {
            return { conflictIndex: this.lastIndex + 1, conflictTerm: 0 };
        }
        const entryConflict = await this.getEntry(prevLogIndex);
        if (!entryConflict) {
            return { conflictIndex: this.lastIndex + 1, conflictTerm: 0 };
        }
        const conflictTerm = entryConflict.term;
        let conflictIndex = prevLogIndex;
        while (conflictIndex > this.snapshotIndex + 1) {
            const entry = await this.getEntry(conflictIndex - 1);
            if (!entry || entry.term !== conflictTerm) {
                break;
            }
            conflictIndex--;
        }
        return { conflictIndex, conflictTerm };
    }
    /**
     * Appends a command entry at the next log index.
     *
     * @param command Command payload.
     * @param term Term for the new entry.
     * @returns Appended index.
     */
    async appendCommand(command, term) {
        const idx = this.lastIndex + 1;
        const entry = {
            index: idx,
            term: term,
            type: LogEntry_1.LogEntryType.COMMAND,
            command: command
        };
        await this.appendEntry(entry);
        return idx;
    }
    /**
     * Compacts retained log entries up to and including the provided index.
     *
     * @param index Last index to compact into snapshot boundary.
     * @param term Term at compacted index.
     * @throws LogInconsistencyError When index exceeds current last index.
     */
    async discardEntriesUpTo(index, term) {
        this.ensureInitialized();
        if (index <= this.snapshotIndex) {
            return;
        }
        if (index > this.lastIndex) {
            throw new Error_1.LogInconsistencyError(`Cannot discard up to index ${index} as it is beyond last index ${this.lastIndex}`);
        }
        await this.safeStorage(async () => {
            await this.logStorage.compact(index, term);
            const meta = await this.logStorage.readMeta();
            this.snapshotIndex = meta.snapshotIndex;
            this.snapshotTerm = meta.snapshotTerm;
            this.lastIndex = meta.lastIndex;
            this.lastTerm = meta.lastTerm;
        }, `discardEntriesUpTo (${index})`);
    }
    /**
     * Resets log state to snapshot boundary after receiving a newer snapshot.
     *
     * @param snapshotIndex Snapshot last included index.
     * @param snapshotTerm Snapshot last included term.
     */
    async resetToSnapshot(snapshotIndex, snapshotTerm) {
        this.ensureInitialized();
        await this.safeStorage(async () => {
            await this.logStorage.reset(snapshotIndex, snapshotTerm);
            this.snapshotIndex = snapshotIndex;
            this.snapshotTerm = snapshotTerm;
            this.lastIndex = snapshotIndex;
            this.lastTerm = snapshotTerm;
        }, `resetToSnapshot (${snapshotIndex})`);
    }
    /** Returns current snapshot boundary index tracked by the log manager. */
    getSnapshotIndex() {
        this.ensureInitialized();
        return this.snapshotIndex;
    }
    /**
     * Appends a configuration-change entry at the next log index.
     *
     * @param config Cluster configuration payload.
     * @param term Term for the new entry.
     * @returns Appended index.
     */
    async appendConfigEntry(config, term) {
        const idx = this.lastIndex + 1;
        const entry = {
            index: idx,
            term: term,
            type: LogEntry_1.LogEntryType.CONFIG,
            config: config
        };
        await this.appendEntry(entry);
        return idx;
    }
    /**
     * Returns the most recent configuration entry from retained log.
     *
     * @returns Last configuration entry, or null when none exists.
     */
    async getLastConfigEntry() {
        this.ensureInitialized();
        for (let i = this.lastIndex; i > this.snapshotIndex; i--) {
            const entry = await this.getEntry(i);
            if (entry && entry.type === LogEntry_1.LogEntryType.CONFIG && entry.config) {
                return entry.config;
            }
        }
        return null;
    }
    /**
     * Appends a no-op entry for leader term establishment.
     *
     * @param term Term for the no-op entry.
     * @returns Appended index.
     */
    async appendNoOpEntry(term) {
        const idx = this.lastIndex + 1;
        const entry = {
            index: idx,
            term: term,
            type: LogEntry_1.LogEntryType.NOOP
        };
        await this.appendEntry(entry);
        return idx;
    }
    /**
     * Wraps storage operations and normalizes unexpected errors as StorageError.
     *
     * @param fn Operation to execute.
     * @param context Human-readable operation context.
     * @returns Result of the operation.
     */
    async safeStorage(fn, context) {
        try {
            return await fn();
        }
        catch (err) {
            if (err instanceof Error_1.StorageError || err instanceof Error_1.LogInconsistencyError) {
                throw err;
            }
            throw new Error_1.StorageError(`Storage operation failed in context: ${context}`, err);
        }
    }
    /** Ensures initialize has run before log operations are used. */
    ensureInitialized() {
        if (!this.initialized) {
            throw new Error_1.StorageError('LogManager is not initialized');
        }
    }
}
exports.LogManager = LogManager;
//# sourceMappingURL=LogManager.js.map