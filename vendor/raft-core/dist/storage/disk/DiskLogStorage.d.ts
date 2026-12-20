import { LogEntry } from "../../log/LogEntry";
import { LogStorage, LogStorageMeta } from "../interfaces/LogStorage";
/**
 * Disk-backed write-ahead log storage with CRC-protected records.
 */
export declare class DiskLogStorage implements LogStorage {
    private readonly walPath;
    private readonly tmpWalPath;
    private readonly dirPath;
    private snapshotIndex;
    private snapshotTerm;
    private lastIndex;
    private lastTerm;
    private offsetIndex;
    private readonly lock;
    private isOpenFlag;
    constructor(dirPath: string);
    /** Opens storage directory, recovers temp files, and scans WAL. */
    open(): Promise<void>;
    /** Closes this storage handle and clears in-memory offset index. */
    close(): Promise<void>;
    /** Returns true when storage is open. */
    isOpen(): boolean;
    /** Reads cached metadata for snapshot boundary and log tail. */
    readMeta(): Promise<LogStorageMeta>;
    /** Appends one or more entries to WAL atomically under lock. */
    append(entries: LogEntry[]): Promise<void>;
    /** Reads one log entry by index from WAL offset index. */
    getEntry(index: number): Promise<LogEntry | null>;
    /** Reads inclusive range of entries, throwing if any index is missing. */
    getEntries(from: number, to: number): Promise<LogEntry[]>;
    /** Truncates WAL from index onward and updates cached tail metadata. */
    truncateFrom(index: number): Promise<void>;
    /** Compacts WAL up to index by rewriting WAL with new snapshot header. */
    compact(upToIndex: number, term: number): Promise<void>;
    /** Resets WAL to snapshot boundary without retained entries. */
    reset(snapshotIndex: number, snapshotTerm: number): Promise<void>;
    /** Builds WAL file header. */
    private buildHeader;
    /** Parses and validates WAL file header. */
    private parseHeader;
    /** Serializes one log entry into CRC-protected WAL record format. */
    private serializeRecord;
    /** Reads, validates, and deserializes one record at the given WAL offset. */
    private readRecord;
    /** Loads WAL metadata/index and truncates any torn trailing record. */
    private loadAndScan;
    /** Resolves leftover temp WAL files after interrupted writes. */
    private recover;
    /** Best-effort directory fsync for rename durability. */
    private fsyncDir;
    /** Returns true when path exists. */
    private fileExists;
    /** Throws when storage handle is not open. */
    private ensureOpen;
}
//# sourceMappingURL=DiskLogStorage.d.ts.map