import { NodeId } from "../../core/Config";
import { MetaData, MetaStorage } from "../interfaces/MetaStorage";
/**
 * Disk-backed persistent term/vote storage.
 */
export declare class DiskMetaStorage implements MetaStorage {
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
    /** Reads persisted term and vote, or null when absent. */
    read(): Promise<MetaData | null>;
    /** Atomically writes term and vote to disk. */
    write(term: number, votedFor: NodeId | null): Promise<void>;
    /** Encodes term/vote payload with versioned header and CRC. */
    private encode;
    /** Decodes and validates term/vote payload from binary format. */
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
//# sourceMappingURL=DiskMetaStorage.d.ts.map