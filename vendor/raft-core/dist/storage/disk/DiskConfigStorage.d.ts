import { ClusterMember } from "../../config/ClusterConfig";
import { ConfigStorage, ConfigStorageData } from "../interfaces/ConfigStorage";
/**
 * Disk-backed committed cluster configuration storage.
 */
export declare class DiskConfigStorage implements ConfigStorage {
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
    /** Reads commmitted configuration from disk, or returns null when not present. */
    read(): Promise<ConfigStorageData | null>;
    /** Atomically writes committed configuration payload. */
    write(voters: ClusterMember[], learners: ClusterMember[]): Promise<void>;
    /** Encodes config payload with versioned header and CRC. */
    private encode;
    /** Decodes and validates config payload from binary format. */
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
//# sourceMappingURL=DiskConfigStorage.d.ts.map