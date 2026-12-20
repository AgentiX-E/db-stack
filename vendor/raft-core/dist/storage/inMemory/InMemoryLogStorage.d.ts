import { LogEntry } from "../../log/LogEntry";
import { LogStorage, LogStorageMeta } from "../interfaces/LogStorage";
/**
 * In-memory LogStorage implementation for tests and ephemeral runs.
 */
export declare class InMemoryLogStorage implements LogStorage {
    private entries;
    private snapshotIndex;
    private snapshotTerm;
    private lastIndex;
    private lastTerm;
    private isOpenFlag;
    /** Opens storage handle. */
    open(): Promise<void>;
    /** Closes storage handle. */
    close(): Promise<void>;
    /** Returns true when storage is open. */
    isOpen(): boolean;
    /** Reads cached metadata for snapshot boundary and log tail. */
    readMeta(): Promise<LogStorageMeta>;
    /** Appends entries and updates tail metadata. */
    append(entries: LogEntry[]): Promise<void>;
    /** Reads single entry by index, excluding compacted region. */
    getEntry(index: number): Promise<LogEntry | null>;
    /** Reads inclusive range of entries, throwing on missing indices. */
    getEntries(from: number, to: number): Promise<LogEntry[]>;
    /** Truncates entries starting at provided index. */
    truncateFrom(index: number): Promise<void>;
    /** Compacts entries up to index and updates snapshot boundary metadata. */
    compact(upToIndex: number, term: number): Promise<void>;
    /** Resets storage to provided snapshot boundary and clears retained entries. */
    reset(snapshotIndex: number, snapshotTerm: number): Promise<void>;
    /** Throws when storage handle is not open. */
    private ensureOpen;
}
//# sourceMappingURL=InMemoryLogStorage.d.ts.map