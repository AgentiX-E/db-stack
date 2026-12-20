import { Snapshot, SnapshotMetaData, SnapshotStorage } from "../interfaces/SnapshotStorage";
/**
 * Disk-backed snapshot storage with CRC-protected binary format.
 */
export declare class DiskSnapshotStorage implements SnapshotStorage {
    private readonly filePath;
    private readonly tmpPath;
    private readonly dirPath;
    private isOpenFlag;
    constructor(dirPath: string);
    /** Opens storage directory and performs temp-file recovery. */
    open(): Promise<void>;
    /** Closes this storage handle. */
    close(): Promise<void>;
    /** Returns true when storage is open. */
    isOpen(): boolean;
    /** Reads snapshot metadata only, or null when snapshot is absent. */
    readMetadata(): Promise<SnapshotMetaData | null>;
    /** Atomically saves full snapshot payload to disk. */
    save(snapshot: Snapshot): Promise<void>;
    /** Loads full snapshot payload from disk. */
    load(): Promise<Snapshot | null>;
    /** Encodes snapshot payload to binary format with CRC. */
    private encode;
    /** Decodes snapshot payload from binary format and validates integrity. */
    private decode;
    /** Resolves leftover temp files after interrupted writes. */
    private recover;
    /** Best-effort directory fsync for rename durability. */
    private fsyncDir;
    /** Returns true when path exists. */
    private fileExists;
    /** Throws when storage handle is not open. */
    private ensureOpen;
}
//# sourceMappingURL=DiskSnapshotStorage.d.ts.map